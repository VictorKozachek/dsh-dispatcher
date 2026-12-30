/**
 * Сводка доставки по рабочему журналу (задача 090).
 *
 * Панель уже показывает историю вопросов (070), а здесь — агрегаты за окно
 * времени (сутки и неделя): доставка/ошибки, ответы (мессенджер/GUI),
 * несопоставленные и отклонённые ответы с причинами, снятые/протухшие вопросы и
 * перезапуски канала. Разбивка по проектам — по полю `workspace`, которое
 * журнал пишет с 076/081.
 *
 * Только чтение: журнал (`log.jsonl` + ротации) читается через
 * `readJournalEntries` из `journal-read.js`, наружу отдаются одни числа,
 * коды и причины. Тексты ответов, ошибок и токены в снимок не попадают.
 *
 * Семантика счёта (важно для ручной сверки):
 * - «доставлено вопросов» — уникальные `shortId`, у которых был `question.sent`
 *   (повторная доставка одного вопроса не удваивает счётчик);
 * - «ошибок доставки» — события `question.error`, кроме ошибки закрытия
 *   сообщения (`close-failed`); коды группируются как в истории (code/status);
 * - «отвечено» — уникальные `shortId` с окончательным ответом
 *   (`answer.from_transport`, `answer.from_gui`, `question.closed` с причиной
 *   `answered-in-*`); «мессенджер» и «GUI» — подмножества по источнику;
 * - «не сопоставлено» / «отклонено» / «протухло/снято» — события
 *   `answer.unmatched`, `answer.rejected`, а для снятия — `question.expired` и
 *   `question.closed` с причиной, не начинающейся на `answered-in-`, с
 *   разбивкой по причинам;
 * - «перезапуски канала» — события `channel.stall`, `channel.restart`,
 *   `channel.failed`.
 */

import { HISTORY_ROTATED, parseDetail, readJournalEntries } from "./journal-read.js";

/** Окно по умолчанию — сутки. */
export const SUMMARY_HOURS = 24;

/** Второе окно переключателя — неделя. */
export const SUMMARY_WEEK_HOURS = 7 * 24;

/** Окна, которые панель отдаёт браузеру: сутки и неделя. */
export const SUMMARY_WINDOWS = Object.freeze([
  { key: "24h", hours: SUMMARY_HOURS },
  { key: "7d", hours: SUMMARY_WEEK_HOURS },
]);

const HOUR_MS = 60 * 60 * 1000;

/** Метка времени события: число или ISO-строка; иначе null. */
function timeOf(entry) {
  const raw = entry?.ts;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** Примитив из detail; вложенные объекты и массивы не пропускаем. */
function scalar(value) {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : undefined;
}

/** Код ошибки доставки — как в `journal-read.js`: code, иначе status, иначе null. */
function errorCodeOf(detail) {
  const code = scalar(detail?.code);
  if (code !== undefined && code !== null && String(code).trim() !== "") return String(code).trim();
  const status = scalar(detail?.status);
  if (status !== undefined && status !== null) {
    const text = String(status).trim();
    if (text !== "" && text !== "0") return text;
  }
  return null;
}

/** Причина события: непустая строка, иначе запасное слово. */
function reasonOf(detail, fallback = "unknown") {
  const reason = scalar(detail?.reason);
  if (reason !== undefined && reason !== null && String(reason).trim() !== "") return String(reason).trim();
  return fallback;
}

/** Инкремент счётчика в Map. */
function bump(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/** Map → отсортированный список `{<field>, count}`: чаще — выше, при равенстве по имени. */
function ranked(map, field) {
  return [...map.entries()]
    .map(([key, count]) => ({ [field]: key, count }))
    .sort((left, right) => right.count - left.count || String(left[field]).localeCompare(String(right[field])));
}

/** Сумма счётчиков Map. */
function totalOf(map) {
  let total = 0;
  for (const count of map.values()) total += count;
  return total;
}

/** Причина окончательного ответа (`answered-in-*`) → источник. */
function answerSource(reason) {
  if (reason === "answered-in-messenger") return "messenger";
  if (reason === "answered-in-gui") return "gui";
  return null;
}

/**
 * Числа по уже отфильтрованным событиям одного окна. Возвращает также
 * уникальные `shortId` вопросов — они нужны для сортировки проектов.
 */
function aggregate(entries) {
  const delivered = new Set();
  const answered = new Set();
  const fromMessenger = new Set();
  const fromGui = new Set();
  const questions = new Set();
  const errorsByCode = new Map();
  const unmatchedByReason = new Map();
  const rejectedByReason = new Map();
  const closedByReason = new Map();
  let errors = 0;
  let expired = 0;
  let cancelled = 0;
  let stall = 0;
  let restart = 0;
  let failed = 0;
  let synthetic = 0;

  function questionKey(entry) {
    if (typeof entry.shortId === "string" && entry.shortId !== "") return entry.shortId;
    // Событие без shortId (например, ответ без привязки) всё равно должно
    // посчитаться — даём ему локальный ключ, чтобы не склеивать с чужими.
    synthetic += 1;
    return `#${synthetic}`;
  }

  function markAnswered(entry, source) {
    const key = questionKey(entry);
    answered.add(key);
    if (source === "messenger") fromMessenger.add(key);
    else if (source === "gui") fromGui.add(key);
  }

  for (const entry of entries) {
    const event = typeof entry.event === "string" ? entry.event : "";
    const detail = entry.detail ?? parseDetail(entry.detail) ?? {};
    if ((event.startsWith("question.") || event.startsWith("answer."))
      && typeof entry.shortId === "string" && entry.shortId !== "") {
      questions.add(entry.shortId);
    }
    switch (event) {
      case "question.sent":
        delivered.add(questionKey(entry));
        break;
      case "question.error": {
        const code = errorCodeOf(detail);
        // Ошибка закрытия сообщения (после ответа) — не ошибка доставки.
        if (code === "close-failed") break;
        errors += 1;
        bump(errorsByCode, code ?? "unknown");
        break;
      }
      case "answer.from_transport":
        markAnswered(entry, "messenger");
        break;
      case "answer.from_gui":
        markAnswered(entry, "gui");
        break;
      case "answer.unmatched":
        bump(unmatchedByReason, reasonOf(detail));
        break;
      case "answer.rejected":
        bump(rejectedByReason, reasonOf(detail));
        break;
      case "question.expired":
        expired += 1;
        bump(closedByReason, reasonOf(detail));
        break;
      case "question.closed": {
        const reason = reasonOf(detail);
        const source = answerSource(reason);
        if (source !== null) {
          markAnswered(entry, source);
        } else {
          cancelled += 1;
          bump(closedByReason, reason);
        }
        break;
      }
      case "channel.stall":
        stall += 1;
        break;
      case "channel.restart":
        restart += 1;
        break;
      case "channel.failed":
        failed += 1;
        break;
      default:
        break;
    }
  }

  return {
    questions,
    delivery: {
      delivered: delivered.size,
      errors,
      errorsByCode: ranked(errorsByCode, "code"),
    },
    answered: {
      total: answered.size,
      messenger: fromMessenger.size,
      gui: fromGui.size,
    },
    unmatched: {
      total: totalOf(unmatchedByReason),
      byReason: ranked(unmatchedByReason, "reason"),
    },
    rejected: {
      total: totalOf(rejectedByReason),
      byReason: ranked(rejectedByReason, "reason"),
    },
    closed: {
      total: expired + cancelled,
      expired,
      cancelled,
      byReason: ranked(closedByReason, "reason"),
    },
    channel: { stall, restart, failed },
  };
}

/**
 * Собрать сводку за окно по уже прочитанным событиям.
 *
 * @param entries - события (`readJournalEntries().entries` или свой список).
 * @param options - `{now, hours}`; окно — `[now - hours, now]`.
 * @returns `{hours, from, to, events, delivery, answered, unmatched, rejected, closed, channel, projects}`.
 */
export function buildDeliverySummary(entries, { now = Date.now(), hours = SUMMARY_HOURS } = {}) {
  const to = Number.isFinite(now) ? now : Date.now();
  const span = Number.isFinite(hours) && hours > 0 ? hours : SUMMARY_HOURS;
  const from = to - span * HOUR_MS;
  const inWindow = (Array.isArray(entries) ? entries : []).filter((entry) => {
    const ts = timeOf(entry);
    return ts !== null && ts >= from && ts <= to;
  });

  const overall = aggregate(inWindow);

  // Разбивка по проектам: только события с `workspace`; события без проекта
  // остаются в общей сводке и в проекты не приписываются.
  const grouped = new Map();
  for (const entry of inWindow) {
    const workspace = typeof entry.project === "string" && entry.project !== "" ? entry.project : null;
    if (workspace === null) continue;
    const list = grouped.get(workspace);
    if (list === undefined) grouped.set(workspace, [entry]);
    else list.push(entry);
  }
  const projects = [...grouped.entries()]
    .map(([workspace, list]) => {
      const part = aggregate(list);
      return {
        workspace,
        questions: part.questions.size,
        delivery: part.delivery,
        answered: part.answered,
        unmatched: part.unmatched,
        rejected: part.rejected,
        closed: part.closed,
      };
    })
    // Сортировка по числу вопросов (больше — выше), равенство — по имени.
    .sort((left, right) => right.questions - left.questions || left.workspace.localeCompare(right.workspace));

  return {
    hours: span,
    from,
    to,
    events: inWindow.length,
    delivery: overall.delivery,
    answered: overall.answered,
    unmatched: overall.unmatched,
    rejected: overall.rejected,
    closed: overall.closed,
    channel: overall.channel,
    projects,
  };
}

/** Привести окна к списку `{key, hours}`; битые значения — окна по умолчанию. */
function normalizeWindows(windows) {
  if (!Array.isArray(windows) || windows.length === 0) return SUMMARY_WINDOWS;
  const result = [];
  const seen = new Set();
  for (const item of windows) {
    const hours = Number.isFinite(item?.hours) && item.hours > 0 ? item.hours : null;
    const key = typeof item?.key === "string" && item.key !== "" ? item.key : null;
    if (hours === null || key === null || seen.has(key)) continue;
    seen.add(key);
    result.push({ key, hours });
  }
  return result.length > 0 ? result : SUMMARY_WINDOWS;
}

/**
 * Сводка для панели: прочитать журнал (с ротациями) и посчитать окна.
 *
 * Читаем один раз с максимальным окном, а окна поменьше отбираем из тех же
 * событий — так неделя и сутки стоят одного чтения файлов.
 *
 * @param logFile - путь `log.jsonl`.
 * @param options - `{now, windows, rotated, logger}`.
 * @returns `{windows: {24h, 7d}, skipped, unreadable}`.
 */
export function readDeliverySummary(logFile, {
  now = Date.now(),
  windows = SUMMARY_WINDOWS,
  rotated = HISTORY_ROTATED,
  logger = () => {},
} = {}) {
  const list = normalizeWindows(windows);
  const maxHours = Math.max(...list.map((window) => window.hours));
  const current = Number.isFinite(now) ? now : Date.now();
  const read = readJournalEntries(logFile, { now: current, hours: maxHours, rotated, logger });
  const summaries = {};
  for (const window of list) {
    summaries[window.key] = buildDeliverySummary(read.entries, { now: current, hours: window.hours });
  }
  return { windows: summaries, skipped: read.skipped, unreadable: read.unreadable };
}
