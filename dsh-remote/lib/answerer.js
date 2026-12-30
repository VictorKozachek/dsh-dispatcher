/**
 * Ответчик waterfall'а `user-questions/request`: вопрос человека уходит в
 * транспорт (мессенджер), ответ возвращается в ту же сессию результатом
 * инструмента `ask_user_question`.
 *
 * Как это работает по шагам:
 *   1. `attach(ctx)` вешает слушатель с `{ prepend: true }`. Мост `api-remotes`,
 *      который отдаёт вопрос браузеру, регистрируется раньше любого плагина
 *      профиля; без `prepend` наш слушатель оказался бы «внутри» цепочки и
 *      вызывался бы только после `next()` из GUI, то есть никогда
 *      (см. `docs/research/waterfall-order.md`).
 *   2. Слушатель спрашивает реестр режима. Выключен — `return next()`: вопрос
 *      рисует GUI, поведение DSH не меняется.
 *   3. Включён — создаются `RemoteQuestion`, уходят в `transport.sendQuestion`,
 *      а слушатель ждёт ответ **без таймаута** (TTL, напоминания и протухание —
 *      задача 008). Ответы приходят событием `transport.onAnswer` и разносятся по
 *      вопросам коротким `shortId`; забрали вопрос — `next()` не зовём.
 *   4. `request.signal` абортнут — сообщения закрываются (`closeQuestion`),
 *      вопросы получают статус `cancelled`, а промис **отклоняется**: DSH
 *      превратит это в `ASK_ABORTED` (`UserQuestionService.ask`). Глотать ошибку
 *      нельзя — иначе инструмент «ответится» отменой молча.
 *
 * Ответ на один вопрос принимается ровно один раз: второе нажатие кнопки
 * находит вопрос уже закрытым и просто пишет строку в лог.
 *
 * Контракт транспорта, который использует ответчик (реализация — задача 003):
 *   - `sendQuestion(question)` → Promise<void> | void — доставить сообщение;
 *   - `closeQuestion(question, reason)` → снять кнопки/пометить сообщение;
 *   - `onAnswer(handler)` → функция отписки; `handler({ shortId, optionIds, text, answeredBy })`.
 * Терпимость к форме события (см. `normalizeAnswerEvent`) — чтобы транспорт мог
 * прислать один `optionId` или `custom` вместо `text`, не ломая ответчик.
 */

import { randomUUID } from "node:crypto";

import { ANSWERED_ELSEWHERE, createBroker } from "./broker.js";
import { t } from "./i18n.js";
import { createQuestions } from "./domain/question.js";
import { FREE_TEXT_OPTION, MORE_OPTION, resolveContext } from "./present.js";

/** 079: свежий present после /remote reload; статический — fallback. */
function resolveContextHot(options) {
  const active = globalThis.__dshRemotePresent;
  return (typeof active?.resolveContext === "function" ? active.resolveContext : resolveContext)(options);
}

const noopLog = () => {};

/** Ошибка «вопрос снят»: DSH по аборту `signal` превращает её в `ASK_ABORTED`. */
function abortError(cause) {
  const error = new Error("удалённый вопрос снят: запрос абортнут");
  error.name = "AbortError";
  if (cause !== undefined) error.cause = cause;
  return error;
}

/**
 * Событие ответа транспорта → один вид.
 *
 * Основная форма: `{ shortId, optionIds: string[], text?, answeredBy? }`.
 * Принимаем и `optionId` (одна кнопка), и `custom` вместо `text`: транспорт
 * пишется отдельной задачей, и разъезжаться на синонимах ему незачем.
 */
function normalizeAnswerEvent(event) {
  if (event === null || typeof event !== "object") return null;
  if (typeof event.shortId !== "string" || event.shortId === "") return null;

  const raw = Array.isArray(event.optionIds)
    ? event.optionIds
    : Array.isArray(event.optionId)
      ? event.optionId
      : typeof event.optionId === "string"
        ? [event.optionId]
        : [];
  const optionIds = raw.filter((id) => typeof id === "string" && id !== "");
  const text = typeof event.text === "string"
    ? event.text
    : typeof event.custom === "string"
      ? event.custom
      : "";

  return {
    shortId: event.shortId,
    optionIds,
    text,
    answeredBy: typeof event.answeredBy === "string" ? event.answeredBy : undefined,
  };
}

/**
 * Ответ транспорта в терминах домена: `optionIds` → метки вариантов.
 *
 * Одиночный вопрос + свободный текст: текст заменяет выбор — так же поступает
 * GUI DSH (`packages/client/ui-user-questions/src/client/QuestionComposer.tsx:219`),
 * иначе в ответ уехало бы два взаимоисключающих значения.
 */
function choiceFor(question, event) {
  // Служебные кнопки представления (006): «Другой ответ…» ждёт свободный текст
  // (его принесёт следующее сообщение), «Показать ещё» — раскрытие вариантов.
  // Это не ответ, поэтому вопрос остаётся открытым и не получает ошибку.
  if (event.optionIds.length === 1 && event.optionIds[0] === FREE_TEXT_OPTION) return { awaitingText: true };
  if (event.optionIds.length === 1 && event.optionIds[0] === MORE_OPTION) return { showMore: true };

  // 044: быстрая кнопка — это не вариант вопроса, а готовый свободный ответ.
  // В сессию уходит человекочитаемый текст, а не наш внутренний id `qN`.
  const quick = Array.isArray(question.quickReplies) ? question.quickReplies : [];
  if (quick.length > 0 && event.optionIds.length === 1) {
    const match = quick.find((item) => item.id === event.optionIds[0]);
    if (match !== undefined) return { choice: { selected: [], custom: match.text } };
  }

  const labels = new Map(question.options.map((option) => [option.id, option.label]));
  const selected = [];
  for (const id of event.optionIds) {
    const label = labels.get(id);
    if (label === undefined) return { error: `неизвестный вариант ${id}` };
    if (!selected.includes(label)) selected.push(label);
  }

  const custom = event.text.trim();
  if (selected.length === 0 && custom === "") return { error: "пустой ответ" };

  return {
    choice: {
      selected: question.multiSelect || custom === "" ? selected : [],
      ...(custom === "" ? {} : { custom }),
    },
  };
}

/** Сводка ответа для правки сообщения: выбранные варианты и/или текст. */
function answerSummary(question) {
  const selected = Array.isArray(question?.answer?.selected) ? question.answer.selected : [];
  const custom = typeof question?.answer?.custom === "string" ? question.answer.custom : "";
  const parts = [...selected, ...(custom === "" ? [] : [custom])];
  return parts.join(", ");
}

/**
 * Ответчик.
 *
 * @param {object} options
 * @param {object} options.transport — транспорт мессенджера (контракт в шапке файла).
 * @param {object} options.registry — реестр режима (`domain/registry.js`).
 * @param {(message: string) => void} [options.log] — лог плагина.
 * @param {() => number} [options.now] — часы (мс epoch), в тестах подменяются.
 * @returns {{attach: (ctx: object) => () => void, handler: Function, dispose: (reason?: string) => void}}
 */
/**
 * 063: полное зеркало только если хост даёт settle+cancel и подтверждает
 * forwarded-событие resolved (`capabilities.resolvedEvent`). Наличие ctx.on
 * само по себе ничего не доказывает — cordis даёт его всегда.
 */
export function detectMirrorMode(host) {
  const hasSettle = typeof host?.settle === "function";
  const hasCancel = typeof host?.cancel === "function";
  const hasResolved = host?.capabilities?.resolvedEvent === true
    || host?.resolvedEvent === true
    || host?.supportsResolvedEvent === true;
  return hasSettle && hasCancel && hasResolved ? "full" : "notify";
}

export function createAnswerer({
  transport = null,
  transports = null,
  registry,
  log = noopLog,
  now = Date.now,
  deliver = null,
  deliverFor = null,
  reliability = null,
  /** 015: канал проекта: `(workspace, transportId) => {chatId, threadId, source}`. */
  channelOf = null,
  /** Гибридный режим (013): `{enabled, waitMs}` или функция, отдающая его. */
  hybrid = null,
  /** 031: метрики (только числа). */
  metrics = null,
  /** 044: быстрые ответы для вопросов без вариантов. */
  quickReplies = undefined,
  /** 046: язык сообщений (строка или функция, чтобы читать состояние на каждый вопрос). */
  lang = null,
  /** 051: рабочий журнал (log.jsonl), необязателен. */
  journal = null,
  /** 063: mirror `{enabled, mode:full|notify|none, settle, cancel, host}` или функция. */
  mirror = null,
  /** 013: доставка позднего ответа; по умолчанию `sessionController.prompt`. */
  steer = null,
  /** 013: таймеры инжектируются, тесты не ждут реальные 20 секунд. */
  setTimeout: setTimeoutImpl = setTimeout,
  clearTimeout: clearTimeoutImpl = clearTimeout,
} = {}) {
  /** Счётчики гибрида для журнала и `/remote status`. */
  const stats = { hybridHanded: 0, hybridPhoneAnswers: 0 };

  /** 076: контекст выполнения, один на запрос, для аддитивных полей журнала. */
  const journalContexts = new Map();
  function maskJournalSession(value) {
    if (typeof value !== "string" || value === "") return null;
    return `${value.replace(/^(?:session|agent|sess)-/, "").slice(0, 8)}…`;
  }
  function journalWorkspace(value) {
    if (typeof value !== "string" || value === "") return null;
    const trimmed = value.replace(/[\\/]+$/, "");
    const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
    return index >= 0 ? trimmed.slice(index + 1) : trimmed;
  }
  function journalContextFor(shortId) {
    return typeof shortId === "string" ? journalContexts.get(shortId) ?? null : null;
  }

  /** 051: запись в журнал; ошибка журнала не должна ронять вопрос. */
  function journalEvent(event, fields = {}) {
    const base = journalContextFor(fields?.shortId);
    const enriched = base === null ? fields : { ...base, ...fields };
    try {
      journal?.record?.(event, enriched);
    } catch {
      /* журнал не должен ронять плагин */
    }
  }

  /** Текущая конфигурация гибрида: функция вызывается на каждый вопрос. */
  function hybridConfig() {
    let value = hybrid;
    if (typeof value === "function") {
      try {
        value = value();
      } catch (error) {
        log(`гибрид: конфиг не прочитан (${error?.message ?? error})`);
        value = null;
      }
    }
    if (value === null || typeof value !== "object") return { enabled: false, waitMs: 20_000 };
    return {
      enabled: value.enabled === true,
      waitMs: Number.isFinite(value.waitMs) && value.waitMs > 0 ? Math.floor(value.waitMs) : 20_000,
    };
  }

  /** 063: текущая конфигурация mirror; ошибка конфига — обычный режим. */
  function mirrorConfig() {
    let value = mirror;
    if (typeof value === "function") {
      try {
        value = value();
      } catch (error) {
        log(`mirror: конфиг не прочитан (${error?.message ?? error})`);
        value = null;
      }
    }
    if (value === null || typeof value !== "object" || value.enabled !== true) return { mode: "none" };
    const settle = typeof value.settle === "function" ? value.settle : null;
    const cancel = typeof value.cancel === "function" ? value.cancel : null;
    // full требует и settle, и cancel; иначе честно notify.
    const mode = value.mode === "full" && settle !== null && cancel !== null ? "full" : "notify";
    return { mode, settle, cancel, host: value.host ?? null };
  }

  /** Отправить поздний ответ в сессию как уточнение (`steer`). */
  async function steerLateAnswer(question, normalized, signal) {
    const text = normalized.text !== undefined && normalized.text !== ""
      ? normalized.text
      : (question.answer?.selected ?? []).join(", ");
    const body = `ответ человека на вопрос ${question.questionId ?? question.shortId} из мессенджера: ${text}`;
    if (typeof steer === "function") {
      await steer({ question, text: body, sessionId: question.sessionId, signal });
      return;
    }
    const controller = context?.get?.("sessionController");
    if (controller === null || controller === undefined || typeof controller.prompt !== "function") {
      throw new Error("sessionController недоступен");
    }
    // Контракт DSH: prompt(request, signal); requestId — новый uuid, signal —
    // свежий контроллер (сигнал исходного запроса после next() уже может быть
    // aborted, как в 008 applyLateAnswer).
    await controller.prompt({
      requestId: randomUUID(),
      sessionId: question.sessionId,
      mode: "steer",
      content: [{ type: "text", text: body }],
    }, new AbortController().signal);
  }
  /**
   * Каналы (012): один транспорт — прежний путь, несколько — брокер с гонкой.
   * Ответчик не знает платформ: только список реализаций контракта.
   */
  const channels = (Array.isArray(transports) && transports.length > 0 ? transports : (transport === null ? [] : [transport]))
    .filter((item) => item !== null && typeof item === "object");
  const useBroker = channels.length > 1;
  const broker = useBroker ? createBroker({ transports: channels, deliverFor, log, metrics }) : null;
  const primary = channels[0] ?? null;
  /**
   * Доставка вопроса: по умолчанию — транспорт, но 008 подставляет сюда
   * `reliability.deliver` с повторами. Сигнал `'give-up'` означает «за
   * `connectTimeoutMs` не доставили» — тогда вопрос достаётся GUI через `next()`.
   */
  /** Параметры отправки с учётом канала проекта (015). */
  const sendOptionsFor = (question) => ({
    ...(question.chatId === null || question.chatId === undefined ? {} : { chatId: question.chatId }),
    ...(question.threadId === null || question.threadId === undefined ? {} : { threadId: question.threadId }),
  });

  const sendOne = typeof deliver === "function"
    // У доставки через reliability сигнал есть (она умеет отменять отправку).
    ? async (question, signal) => deliver({ question, signal, ...sendOptionsFor(question) })
    // Прямой транспорт исторически сигнал не отменяет: аборт ждёт завершения
    // sendMessage и закрывает сообщение по факту (тест 004).
    : async (question) => primary.sendQuestion(question, sendOptionsFor(question));

  /**
   * Доставить вопрос во все каналы (012). Возвращает `true`, если доставили
   * хотя бы в один: ошибка одного канала не должна блокировать второй.
   */
  async function publishAll(question, signal, channelFor = null) {
    const publication = await broker.publish(question, {
      signal,
      chatId: question.chatId ?? undefined,
      threadId: question.threadId ?? undefined,
      ...(channelFor === null ? {} : { channelFor }),
    });
    return publication;
  }
  /** Открытые вопросы по короткому id: ждём ответа транспорта. */
  const pending = new Map();
  /** Метка «вопрос ушёл в GUI»: гонка ожиданий завершается этим значением. */
  const HYBRID_GUI = Symbol("hybrid-gui");
  /** Таймеры гибрида по shortId: ответ на один вопрос не снимает чужие. */
  const hybridTimers = new Map();
  /** Все вопросы этой пачки: поздний ответ проигравшего канала ищем здесь. */
  const known = new Map();
  /** Контекст плагина: из него берём cwd сессии для scope воркспейса. */
  let context = null;
  let disposed = false;

  /**
   * cwd сессии — для выбора scope «воркспейс». Маркировка шапки — задача 006.
   *
   * `ctx.sessions.get(id)` отдаёт `Session`, и рабочий каталог лежит в
   * `session.header.cwd` (так же его читает agent-instructions): поля `cwd` или
   * `workspace` сверху нет, поэтому читать их — молча получить null.
   */
  function workspaceOf(sessionId) {
    if (typeof sessionId !== "string" || sessionId === "") return null;
    try {
      const sessions = context?.get?.("sessions");
      const session = sessions?.get?.(sessionId);
      const cwd = session?.header?.cwd;
      return typeof cwd === "string" && cwd !== "" ? cwd : null;
    } catch {
      return null;
    }
  }

  /**
   * Снять вопросы: статус `cancelled` и закрытие сообщений (best effort).
   *
   * `attempted` — для каких вопросов отправка уже началась: у неотправленных
   * закрывать нечего, им достаточно статуса (аборт во время отправки, ошибка
   * доставки). Начатая отправка могла дойти до сервера, поэтому её закрываем.
   */
  /** Вопросы, снятые недавно: их поздние ответы уходят в сессию как `steer`. */
  const recentlyClosed = new Map();
  const rememberClosed = (question) => {
    recentlyClosed.set(question.shortId, question);
    if (recentlyClosed.size > 50) {
      const oldest = recentlyClosed.keys().next().value;
      recentlyClosed.delete(oldest);
    }
  };

  async function closeQuestions(questions, reason, attempted = null, onCloseError = null) {
    for (const question of questions) {
      pending.delete(question.shortId);
      rememberClosed(question);
      reliability?.unwatch?.(question.shortId);
      // Уже отвеченный или закрытый вопрос второй раз не закрываем: сообщение в
      // мессенджере и так снято, а лишний closeQuestion — ложный сигнал транспорту.
      if (!question.cancel(reason, now())) continue;
      // 084: снятие вопроса видно в журнале ровно один раз — по факту `cancel`,
      // а не по вызову: уже отвеченный вопрос снятым не считается. Для аборта
      // событие пишется и тогда, когда правка сообщения ниже не удалась
      // (`question.closeFailed` добавится отдельно): вопрос-то снят.
      if (reason === "aborted") {
        journalEvent("question.expired", { shortId: question.shortId, detail: { reason: "aborted" } });
      }
      if (attempted !== null && !attempted.has(question)) continue;
      try {
        let closed = true;
        if (useBroker && (question.deliveries?.length ?? 0) > 0) {
          // 012: в мультиканале одиночный `transport` — пустой фасад, поэтому
          // закрываем через брокер, иначе сообщения остаются с кнопками.
          const outcome = await broker.closeAll(question, { winner: null, summary: reason });
          closed = outcome?.ok !== false;
        } else {
          // 084: `false` — транспорт не смог править сообщение; это не повод
          // считать вопрос снятым молча.
          closed = (await primary?.closeQuestion?.(question, reason)) !== false;
        }
        if (!closed) throw new Error("канал не смог снять сообщение");
      } catch (error) {
        log(`вопрос ${question.shortId}: закрыть сообщение не удалось (${error?.message ?? error})`);
        try {
          if (typeof onCloseError !== "function") {
            // 084: неудача правки видна в журнале; ответ и сессия при этом не
            // страдают — закрытие сообщения уже best effort.
            journalEvent("question.closeFailed", {
              shortId: question.shortId,
              detail: { reason, message: String(error?.message ?? error) },
            });
          } else {
            onCloseError(question, error);
          }
        } catch {
          /* диагностика не должна ломать закрытие */
        }
      }
    }
  }

  /** Правка сообщения после ответа: в фоне, ошибка не мешает ответу. */
  async function closeMessage(question) {
    try {
      if (useBroker && (question.deliveries?.length ?? 0) > 0) {
        const winner = broker.transportOf(question.answeredVia ?? "");
        await broker.closeAll(question, { winner, summary: answerSummary(question) });
        return;
      }
      await primary?.closeQuestion?.(question, answerSummary(question));
    } catch (error) {
      log(`вопрос ${question.shortId}: закрыть сообщение не удалось (${error?.message ?? error})`);
    }
  }

  /**
   * Ответ транспорта: разнести по ожидающим вопросам, разбудить слушатель и
   * поправить сообщение в мессенджере.
   *
   * Слушатель будим **до** правки: медленный (или зависший) editMessageText не
   * должен задерживать ответ сессии. Правка — украшение, ответ — смысл.
   */
  /** Доставить поздний (гибридный) ответ; при сбое — пометить и не закрывать. */
  async function settleLate(entry, normalized) {
    try {
      await steerLateAnswer(entry.question, normalized, entry.signal);
    } catch (error) {
      entry.steerFailed = true;
      log(`гибрид: поздний ответ ${entry.question.shortId} не доставлен в сессию (${error?.message ?? error}) — сообщение не закрываю`);
      return;
    }
    pending.delete(entry.question.shortId);
    reliability?.unwatch?.(entry.question.shortId);
    stats.hybridPhoneAnswers += 1;
    log(`гибрид: ответ на ${entry.question.shortId} из мессенджера доставлен steer-ом`);
    void closeMessage(entry.question);
  }

  /** 085/089: не спамить подсказками на одно сообщение (LRU по chat/сообщению). */
  const rejectedHints = new Map();
  function rejectHint(event, reason, question = null, sourceTransport = null) {
    // 089: якорь — сообщение (или сам вопрос, если транспорт не дал id
    // сообщения). Иначе каждый клик с новым callback_id слал бы новую подсказку.
    const chatKey = event?.chatId ?? "";
    const anchor = event?.messageId
      ?? (typeof event?.shortId === "string" && event.shortId !== "unknown" ? event.shortId : null)
      ?? event?.callbackId
      ?? "";
    const key = anchor === "" ? null : `${chatKey}:${anchor}`;
    if (key !== null && rejectedHints.has(key)) return false;
    if (key !== null) {
      rejectedHints.set(key, reason);
      if (rejectedHints.size > 200) rejectedHints.delete(rejectedHints.keys().next().value);
    }
    // 089: у неизвестного/снятого вопроса нет `question.sourceTransport`, а
    // `primary` в штатной сборке — прокси привязки; подсказка обязана уйти в
    // канал, откуда пришёл клик, иначе человек снова её не увидит.
    const source = sourceTransport ?? question?.sourceTransport ?? null;
    const target = typeof source?.rejectUnknown === "function"
      ? source
      : (source === null ? primary : null);
    journalEvent("answer.rejected", {
      transport: source?.id ?? null,
      shortId: event?.shortId ?? null,
      detail: { reason },
    });
    const text = t(`answer.rejected.${reason}`);
    const payload = { ...(event ?? {}), text, userText: typeof event?.text === "string" ? event.text : "", question };
    try {
      if (typeof target?.rejectUnknown === "function") {
        void Promise.resolve(target.rejectUnknown(payload)).catch(() => {});
      }
    } catch {
      /* подсказка не должна ронять ответчик */
    }
    return true;
  }

  function onTransportAnswer(event, sourceTransport = null) {
    let incoming = event;
    // 037: свободный текст без reply. Транспорт обычно проставляет shortId
    // (force_reply), но если при одном открытом вопросе его нет — роутинг
    // однозначен: ответ адресован этому вопросу, иначе человек ждёт вечно.
    if (event !== null && typeof event === "object"
      && (typeof event.shortId !== "string" || event.shortId === "")
      && pending.size === 1) {
      const only = pending.keys().next().value;
      incoming = { ...event, shortId: only };
      log(`ответ транспорта без shortId: единственный открытый вопрос ${only} — принимаю`);
    }
    const normalized = normalizeAnswerEvent(incoming);
    if (normalized === null) {
      log("ответ транспорта: событие без shortId — игнор");
      journalEvent("answer.unmatched", {
        transport: sourceTransport?.id ?? null,
        detail: { reason: "shortId", optionIds: Array.isArray(event?.optionIds) ? event.optionIds : [] },
      });
      // 089: клик/текст без shortId — тот же путь, что и неизвестный вопрос:
      // человек не должен остаться без подсказки.
      rejectHint(event, "unknown", null, sourceTransport);
      return;
    }
    // 066: повторный ответ на уже отвеченный вопрос — duplicate, и это не
    // second answer.received. Первое событие по-прежнему received.
    const knownBefore = known.get(normalized.shortId);
    if (knownBefore?.status !== "answered") {
      journalEvent("answer.received", {
        transport: sourceTransport?.id ?? null,
        shortId: normalized.shortId,
        detail: { optionIds: normalized.optionIds, customLength: normalized.text.length },
      });
    }
    const entry = pending.get(normalized.shortId);
    if (entry !== undefined && entry.mirrorGui === true) {
      journalEvent("answer.dropped", {
        transport: sourceTransport?.id ?? null,
        shortId: normalized.shortId,
        detail: { reason: "gui" },
      });
      return;
    }
    if (entry !== undefined && entry.hybridGui === true) {
      // Вопрос уже показан в GUI: ответ из мессенджера — не результат
      // инструмента, а уточнение к сессии. Принимаем один раз и шлём steer.
      if (entry.steerFailed === true && entry.lateAnswer !== undefined) {
        void settleLate(entry, entry.lateAnswer);
        return;
      }
      const lateParsed = choiceFor(entry.question, normalized);
      if (lateParsed.error !== undefined || lateParsed.awaitingText === true || lateParsed.showMore === true) return;
      if (!entry.question.accept(lateParsed.choice, { answeredBy: normalized.answeredBy, now: now() })) return;
      // Гибридный поздний ответ тоже знает свой канал: по нему closeAll
      // определяет победителя и закрывает остальные пометкой.
      entry.question.answeredVia = sourceTransport?.id ?? entry.question.answeredVia ?? null;
      entry.lateAnswer = normalized;
      log(`гибрид: ответ на ${normalized.shortId} пришёл из мессенджера после ухода в GUI — отправляю steer`);
      // Сначала доставляем steer, и только потом закрываем сообщение: если
      // доставка упала, вопрос не должен выглядеть отвеченным/потерянным.
      void settleLate(entry, normalized);
      return;
    }
    if (entry === undefined) {
      // 063: ответ канала после mirror-settle/GUI — dropped, не unmatched.
      const closedMirror = recentlyClosed.get(normalized.shortId);
      if (closedMirror?.mirrorSettled === true || closedMirror?.mirrorGui === true) {
        const reason = closedMirror.mirrorSettled === true ? "settled" : "gui";
        journalEvent("answer.dropped", {
          transport: sourceTransport?.id ?? null,
          shortId: normalized.shortId,
          detail: { reason },
        });
        if (reason === "gui" && closedMirror.mirrorGuiNotified !== true) {
          try {
            closedMirror.mirrorGuiNotified = true;
            void Promise.resolve(primary?.closeQuestion?.(closedMirror, "answered-in-gui")).catch(() => {});
          } catch {
            /* подсказка не должна ронять ответчик */
          }
        }
        return;
      }
      const knownQuestion = known.get(normalized.shortId);
      if (knownQuestion !== undefined && knownQuestion.status === "answered") {
        if (knownQuestion.mirrorNotify === true) {
          // 073: повторный клик после ответа канала — dropped, не duplicate.
          journalEvent("answer.dropped", {
            transport: sourceTransport?.id ?? null,
            shortId: normalized.shortId,
            detail: { reason: "already-answered" },
          });
          return;
        }
        // 066: повтор/второй проход того же события — duplicate, не unmatched.
        journalEvent("answer.duplicate", {
          transport: sourceTransport?.id ?? null,
          shortId: normalized.shortId,
          detail: { reason: "duplicate", answeredVia: knownQuestion.answeredVia ?? null },
        });
        log(`ответ на ${normalized.shortId} из канала ${sourceTransport?.id ?? "?"} проигнорирован:`
          + ` вопрос уже отвечен в ${knownQuestion.answeredVia ?? "другом канале"}`);
        rejectHint(event, "already-answered", knownQuestion, sourceTransport);
        return;
      }
      journalEvent("answer.unmatched", {
        transport: sourceTransport?.id ?? null,
        shortId: normalized.shortId,
        detail: { reason: knownQuestion === undefined ? "shortId" : "closed", optionIds: normalized.optionIds },
      });
      const rejectReason = knownQuestion?.status === "expired" || knownQuestion?.status === "cancelled"
        ? "expired"
        : "unknown";
      rejectHint(event, rejectReason, knownQuestion ?? recentlyClosed.get(normalized.shortId) ?? null, sourceTransport);
      // Поздний ответ: вопрос уже снят (TTL/аборт/перезапуск). Это не игнор —
      // карточка требует, чтобы ответ дошёл до сессии через `steer`.
      const closedQuestion = recentlyClosed.get(normalized.shortId);
      if (closedQuestion?.mirrorSettled === true || closedQuestion?.mirrorGui === true) {
        journalEvent("answer.dropped", {
          transport: sourceTransport?.id ?? null,
          shortId: normalized.shortId,
          detail: { reason: closedQuestion.mirrorSettled === true ? "settled" : "gui" },
        });
        return;
      }
      if (closedQuestion === undefined || typeof reliability?.applyLateAnswer !== "function") {
        log(`ответ на ${normalized.shortId}: вопроса нет (уже отвечен или закрыт) — игнор`);
        return;
      }
      const labels = new Map((closedQuestion.options ?? []).map((option) => [option.id, option.label]));
      const selected = normalized.optionIds.map((id) => labels.get(id)).filter((label) => label !== undefined);
      const answer = { selected, ...(normalized.text === "" ? {} : { custom: normalized.text }) };
      void Promise.resolve(reliability.applyLateAnswer({ question: closedQuestion, answer, text: normalized.text }))
        .then((outcome) => log(`поздний ответ ${normalized.shortId}: ${outcome}`))
        .catch((error) => log(`поздний ответ ${normalized.shortId}: не доставлен (${error?.message ?? error})`));
      return;
    }
    const parsed = choiceFor(entry.question, normalized);
    if (parsed.awaitingText === true) {
      log(`вопрос ${normalized.shortId}: «Другой ответ…» — ждём свободный текст`);
      return;
    }
    if (parsed.showMore === true) {
      log(`вопрос ${normalized.shortId}: «Показать ещё» — раскрытие вариантов пока не поддержано транспортом`);
      return;
    }
    if (parsed.error !== undefined) {
      log(`ответ на ${normalized.shortId} отклонён: ${parsed.error}`);
      journalEvent("answer.unmatched", {
        transport: sourceTransport?.id ?? null,
        shortId: normalized.shortId,
        detail: { reason: "optionId", optionIds: normalized.optionIds },
      });
      rejectHint(event, "unknown", entry.question, sourceTransport);
      return;
    }
    if (!entry.question.accept(parsed.choice, { answeredBy: normalized.answeredBy, now: now() })) return;
    try {
      metrics?.inc?.("questions.answered");
      const createdAt = entry.question.createdAt ?? null;
      if (Number.isFinite(createdAt)) metrics?.observeLatency?.(Math.max(0, now() - createdAt));
    } catch {
      /* метрики не должны ронять ответ */
    }
    entry.question.answeredVia = sourceTransport?.id ?? entry.question.answeredVia ?? null;
    pending.delete(normalized.shortId);
    reliability?.unwatch?.(normalized.shortId);
    if (entry.hybridTimer !== null && entry.hybridTimer !== undefined) {
      try {
        clearTimeoutImpl(entry.hybridTimer);
      } catch {
        /* таймер уже сработал */
      }
      hybridTimers.delete(normalized.shortId);
      entry.hybridTimer = null;
    }
    entry.resolve(entry.question);
    if (entry.question.mirrorNotify === true) {
      journalEvent("answer.from_transport", {
        transport: sourceTransport?.id ?? null,
        shortId: normalized.shortId,
        detail: { mode: "notify", delivered: "tool-result" },
      });
      journalEvent("question.closed", {
        transport: sourceTransport?.id ?? null,
        shortId: normalized.shortId,
        detail: { reason: "answered-in-messenger" },
      });
      try {
        void Promise.resolve(primary?.closeQuestion?.(entry.question, "answered-in-messenger")).catch(() => {});
      } catch {
        /* закрытие не должно ронять ответ */
      }
    } else {
      void closeMessage(entry.question);
    }
  }

  /** 075: маска id как в context.resolve — уникальная часть, 8 символов. */
  function maskSessionId(value) {
    if (typeof value !== "string" || value === "") return null;
    const unique = value.replace(/^(?:session|agent|sess)-/, "");
    return `${unique.slice(0, 8)}…`;
  }

  /** 075: basename воркспейса без полного пути. */
  function workspaceBasename(value) {
    if (typeof value !== "string" || value === "") return null;
    const trimmed = value.replace(/[\\/]+$/, "");
    const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
    return index >= 0 ? trimmed.slice(index + 1) : trimmed;
  }

  /**
   * Слушатель waterfall'а.
   *
   * `next()` зовём только в двух случаях: режим выключен (поведение DSH не
   * меняется) и транспорт не смог доставить вопрос. После доставки в мессенджер
   * `next()` не зовём никогда: кадр, ушедший в GUI, из плагина не снять.
   */
  async function handler(request, next) {
    const items = Array.isArray(request?.questions) ? request.questions : [];
    if (items.length === 0) return next(); // пустой запрос — ошибка ядра, не наша
    const sessionId = typeof request?.agent?.id === "string" ? request.agent.id : null;
    const workspace = workspaceOf(sessionId);
    // 075: ранние выходы ответчика не должны быть слепым пятном. Одно событие
    // на запрос (не на вопрос пачки), только факты и маскированные id.
    const skipped = (reason, decision = null, preset = null) => {
      const contradiction = decision !== null
        && decision.enabled !== true
        && decision.scope === "global"
        && decision.global === true;
      journalEvent("question.skipped", {
        sessionId: maskJournalSession(sessionId),
        workspace: journalWorkspace(workspace),
        preset,
        detail: {
          reason,
          scope: decision?.scope ?? null,
          sessionId: maskJournalSession(sessionId),
          workspace: journalWorkspace(workspace),
          preset,
          ...(contradiction ? { level: "warn", contradiction: "global-enabled-but-mode-disabled" } : {}),
        },
      });
    };
    if (request?.signal?.aborted) {
      skipped("aborted");
      throw abortError();
    }

    // Маркировка (006): роль и задачу, которую ведёт эта сессия. Ошибки чтения
    // контекста не должны мешать вопросу — тогда просто без задачи.
    let questionContext = { role: null, sessionTitle: null, taskId: null, branch: null, worktree: null };
    try {
      const resolved = resolveContextHot({ sessionId, ctx: context, log, journal });
      questionContext = {
        role: resolved.role ?? null,
        sessionTitle: resolved.sessionTitle ?? null,
        taskId: resolved.taskId ?? null,
        branch: resolved.branch ?? null,
        worktree: resolved.worktree ?? null,
      };
    } catch (error) {
      log(`вопрос: контекст сессии не прочитан (${error?.message ?? error})`);
    }
    // 076: контекст выполнения считается один раз на запрос; события пачки
    // получают его через shortId, а не пересчитывают путь/id каждый раз.
    const requestJournalContext = {
      sessionId: maskJournalSession(sessionId),
      workspace: journalWorkspace(workspace),
      preset: questionContext.role,
    };
    let decision = { enabled: false, scope: null };
    try {
      decision = registry?.resolve?.({ sessionId, workspace }) ?? decision;
    } catch (error) {
      log(`реестр режима: ${error?.message ?? error} — считаю режим выключенным`);
    }
    if (useBroker && channels.some((item) => typeof item.sendQuestion !== "function" && typeof deliverFor !== "function")) {
      log("ответчик: не все каналы умеют sendQuestion — отдаю GUI");
      skipped("broker-unsupported", decision, questionContext.role);
      return next();
    }
    if (!decision.enabled) {
      log(`вопрос ${sessionId ?? "(без агента)"}: режим выключен — отдаю GUI (next)`);
      skipped("mode-disabled", decision, questionContext.role);
      return next();
    }
    if (typeof deliver !== "function" && !useBroker && typeof primary?.sendQuestion !== "function") {
      log("вопрос: транспорт не умеет sendQuestion — отдаю GUI (next)");
      skipped("no-transport", decision, questionContext.role);
      return next();
    }
    const mirrorState = mirrorConfig();
    const mirrorFull = mirrorState.mode === "full" && typeof mirrorState.settle === "function";
    const mirrorNotify = mirrorState.mode === "notify";
    const callId = request?.callId ?? request?.toolCallId ?? request?.id ?? null;
    let mirrorGuiPromise = null;
    let mirrorGuiWon = false;
    let mirrorCancelCalled = false;

    // 015: канал проекта — свой для каждого транспорта; нет канала —
    // общий чат этого транспорта.
    const channelFor = (transportId) => {
      if (typeof channelOf !== "function") return { chatId: null, threadId: null };
      try {
        const resolved = channelOf(workspace, transportId) ?? {};
        return { chatId: resolved.chatId ?? null, threadId: resolved.threadId ?? null, source: resolved.source ?? null };
      } catch (error) {
        log(`вопрос: канал проекта не определён (${error?.message ?? error})`);
        return { chatId: null, threadId: null };
      }
    };

    const questions = [];
    try {
      // 037: createQuestions даёт нумерацию «вопрос i/n»; 044 quickReplies и
      // 046 lang передаются в общий контекст пачки.
      const questionLang = typeof lang === "function" ? lang() : lang;
      const primaryChannel = channelFor(primary?.id ?? null);
      const createdList = createQuestions(items, {
        // 078: контекст передаём целиком — явный список терял sessionTitle.
        ...questionContext,
        sessionId,
        workspace,
        quickReplies,
        lang: questionLang,
        chatId: primaryChannel.chatId,
        threadId: primaryChannel.threadId,
        now: now(),
        log,
      });
      for (const created of createdList) {
        known.set(created.shortId, created);
        if (known.size > 200) known.delete(known.keys().next().value);
        questions.push(created);
        journalContexts.set(created.shortId, requestJournalContext);
        if (journalContexts.size > 200) journalContexts.delete(journalContexts.keys().next().value);
        try {
          metrics?.inc?.("questions.asked");
        } catch {
          /* метрики не должны ронять вопрос */
        }
      }
    } catch (error) {
      log(`вопрос: разобрать запрос не удалось (${error?.message ?? error}) — отдаю GUI`);
      return next();
    }

    /** Ответы, которыми TTL закрыл вопрос (empty/default-first). */
    const expiredAnswers = new Map();

    /**
     * 037: регистрируем ожидание ровно в момент публикации вопроса. Раньше
     * pending/markOpen/TTL создавались для всей пачки сразу — второй вопрос
     * висел «открытым» и под TTL до отправки, а его ответ мог разрешиться
     * раньше времени. Теперь вызывается по одному вопросу в цикле публикации.
     */
    function registerWaiting(question) {
      // 037: TTL отсчитывается от публикации, а не от создания пачки. Иначе
      // второй вопрос, прождавший долгий ответ на первый, был бы уже просрочен
      // в момент отправки и человек не успел бы ответить; latency тоже считаем
      // от публикации.
      const ttlMs = Math.max(1, question.expiresAt - question.createdAt);
      question.createdAt = now();
      question.expiresAt = question.createdAt + ttlMs;
      question.markOpen(now());
      // `catch`-заглушка: если вопрос снимают (аборт, ошибка отправки), промис
      // остаётся неразрешённым, но не должен шуметь как необработанный отказ.
      const waited = new Promise((resolve, reject) => {
        pending.set(question.shortId, { question, resolve, reject, signal: request?.signal ?? null, mirrorFull, mirrorNotify });
      });
      waited.catch(() => {});

      // TTL-сторож (008): по истечении вопрос получает исход из конфига. Abort
      // отклоняет ожидание (DSH получит ASK_ABORTED), empty/default-first
      // отдают ответ — иначе сессия ждала бы вечно: таймаута в DSH нет.
      reliability?.watch?.(question, {
        sessionId: question.sessionId,
        onExpire: (info) => {
          try {
            metrics?.inc?.("questions.expired");
          } catch {
            /* метрики не должны ронять TTL */
          }
          const entry = pending.get(question.shortId);
          if (entry === undefined) return;
          pending.delete(question.shortId);
          rememberClosed(question);
          if (info?.kind === "abort") {
            if (mirrorFull && !mirrorCancelCalled) {
              mirrorCancelCalled = true;
              try {
                void Promise.resolve(mirrorState.cancel?.(request?.agent ?? { id: question.sessionId }, callId, "ttl")).catch(() => {});
              } catch {
                /* отмена GUI не должна ронять TTL */
              }
            }
            entry.reject(info.error ?? abortError("вопрос истёк по TTL"));
            return;
          }
          expiredAnswers.set(question.shortId, info.answer);
          entry.resolve(question);
        },
      });
      return waited;
    }

    // Аборт слушаем ДО отправки: иначе аборт во время sendQuestion оставил бы
    // handler ждать зависший send (а если send после аборта бросит — мы бы ушли в
    // send-failed и позвали next(), вместо ASK_ABORTED).
    let onAbort = null;
    const aborted = new Promise((_, reject) => {
      const fail = () => reject(abortError());
      if (request?.signal === undefined) return;
      if (request.signal.aborted) {
        fail();
        return;
      }
      if (typeof request.signal.addEventListener !== "function") return;
      onAbort = fail;
      request.signal.addEventListener("abort", fail, { once: true });
    });
    /** Гонка с отменой не должна оставлять необработанный отказ. */
    aborted.catch(() => {});

    /** Для каких вопросов отправка началась: у неотправленного закрывать нечего. */
    const attempted = new Set();

    /**
     * Гибрид (013): если ответа нет `waitMs`, отдаём вопрос в GUI через `next()`.
     * Таймер на каждый вопрос: ответ на один не снимает чужие.
     */
    const hybridState = hybridConfig();
    let guiResolver = null;
    let guiRequested = false;
    const guiRace = new Promise((resolve) => {
      guiResolver = resolve;
    });
    const cleanupHybrid = () => {
      for (const [shortId, timer] of hybridTimers.entries()) {
        try {
          clearTimeoutImpl(timer);
        } catch {
          /* таймер уже сработал */
        }
        hybridTimers.delete(shortId);
      }
    };

    /**
     * 037: пачка публикуется последовательно, поэтому таймер взводим на каждый
     * вопрос сразу после его отправки. Ответ на предыдущий вопрос к этому
     * моменту уже получен, а гибрид для ещё не отправленного вопроса не тикает.
     */
    /** Снять таймеры, ожидания и TTL-сторожа пачки (успех, GUI, аборт, сбой). */
    function cleanupBatch() {
      cleanupHybrid();
      for (const question of questions) pending.delete(question.shortId);
      reliability?.unwatch?.(questions.map((question) => question.shortId));
    }

    function armHybrid(question) {
      if (hybridState.enabled !== true) return;
      const timer = setTimeoutImpl(() => {
        hybridTimers.delete(question.shortId);
        const waitingEntry = pending.get(question.shortId);
        if (waitingEntry === undefined) return; // уже ответили
        waitingEntry.hybridTimer = null;
        const stillOpen = questions.filter((item) => pending.has(item.shortId));
        const anyAnswered = questions.some((item) => item.status === "answered");
        if (anyAnswered) {
          // Пачка уже частично отвечена: DSH вернул бы GUI весь запрос вместе
          // с отвеченным вопросом, поэтому GUI не зовём — вопрос остаётся
          // обычным ожиданием, его ответ идёт в результат, не в steer.
          log(`гибрид: вопрос ${question.shortId} остался в мессенджере — пачка уже частично отвечена, GUI не зовём`);
          return;
        }
        if (guiRequested) return; // next() уже звали
        waitingEntry.hybridGui = true;
        // Метрика — по числу вопросов, отданных в GUI, а не по числу таймеров.
        stats.hybridHanded += stillOpen.length;
        for (const item of stillOpen) {
          const itemEntry = pending.get(item.shortId);
          if (itemEntry !== undefined) itemEntry.hybridGui = true;
        }
        log(`гибрид: ответа нет ${hybridState.waitMs} мс — отдаю вопросы в GUI (${stillOpen.length})`);
        guiResolver?.(HYBRID_GUI);
      }, hybridState.waitMs);
      timer?.unref?.();
      hybridTimers.set(question.shortId, timer);
      const waitingEntry = pending.get(question.shortId);
      if (waitingEntry !== undefined) waitingEntry.hybridTimer = timer;
    }

    // 072: режим известен до публикации — представление должно сразу знать,
    // что это notify-уведомление (без приглашения печатать текст).
    if (mirrorNotify) {
      for (const question of questions) question.mirrorNotify = true;
    }
    let currentQuestion = null;
    try {
      try {
        for (let index = 0; index < questions.length; index += 1) {
          const question = questions[index];
          currentQuestion = question;
          attempted.add(question);
          const waited = registerWaiting(question);
          journalEvent("question.send", {
            transport: primary?.id ?? null,
            shortId: question.shortId,
            detail: {
              chatId: question.chatId ?? null,
              options: Array.isArray(question.options) ? question.options.length : 0,
              quickReplies: Array.isArray(question.quickReplies) ? question.quickReplies.length : 0,
            },
          });
          if (useBroker) {
            const publication = await Promise.race([publishAll(question, request?.signal, channelFor), aborted]);
            if (!publication.anyDelivered) {
              // Ни один канал не принял вопрос — он достаётся GUI, как в 008.
              log(`вопрос ${question.shortId}: ни один канал не доставил — отдаю GUI (next)`);
              journalEvent("question.error", {
                transport: primary?.id ?? null,
                shortId: question.shortId,
                detail: { status: "undelivered", failed: publication.failed ?? [] },
              });
              cleanupBatch();
              await closeQuestions(questions, "undelivered", attempted);
              return next();
            }
            // 012: доставки переживают рестарт (state.questions[].deliveries).
            reliability?.noteDeliveries?.(question);
            const winner = Array.isArray(publication.delivered) ? publication.delivered[0] : null;
            journalEvent("question.sent", {
              transport: winner?.transport ?? primary?.id ?? null,
              shortId: question.shortId,
              detail: {
                messageId: winner?.messageId ?? null,
                keyboard: (question.options?.length ?? 0) > 0 || (question.quickReplies?.length ?? 0) > 0,
              },
            });
          } else {
            const sent = await Promise.race([sendOne(question, request?.signal), aborted]);
            const outcome = sent;
            // 038: запомнить, какой канал реально доставил вопрос — после смены
            // привязки закрывать/править его нужно в этом канале.
            if (typeof question.addDelivery === "function"
              && !(Array.isArray(question.deliveries) && question.deliveries.length > 0)) {
              try {
                question.addDelivery({
                  transport: primary?.id ?? null,
                  messageId: sent?.messageId ?? null,
                  chatId: question.chatId ?? null,
                });
              } catch (error) {
                log(`вопрос ${question.shortId}: доставка не записана (${error?.message ?? error})`);
              }
            }
            if (outcome === "give-up") {
              try {
                metrics?.inc?.("deliveries.failed");
                metrics?.transportError?.(primary?.id ?? "other");
              } catch {
                /* метрики не должны ронять доставку */
              }
              // Недоставка за отведённое время: вопрос достаётся GUI, сессия не висит.
              log(`вопрос ${question.shortId}: не доставлен — отдаю GUI (next)`);
              journalEvent("question.error", {
                transport: primary?.id ?? null,
                shortId: question.shortId,
                detail: { status: "give-up" },
              });
              cleanupBatch();
              await closeQuestions(questions, "undelivered", attempted);
              return next();
            }
            try {
              metrics?.inc?.("deliveries.sent");
            } catch {
              /* метрики не должны ронять доставку */
            }
            journalEvent("question.sent", {
              transport: primary?.id ?? null,
              shortId: question.shortId,
              detail: {
                messageId: sent?.messageId ?? null,
                keyboard: (question.options?.length ?? 0) > 0 || (question.quickReplies?.length ?? 0) > 0,
              },
            });
          }

          // 063: mirror. Full — вопрос уже в канале, теперь отдаём его и в GUI
          // (next()); notify — GUI источник истины, канал лишь уведомление.
          if (mirrorNotify) {
            for (const item of questions) {
              item.mirrorNotify = true;
              const itemEntry = pending.get(item.shortId);
              if (itemEntry !== undefined) itemEntry.mirrorNotify = true;
            }
            journalEvent("question.mirror.published", { shortId: question.shortId, detail: { mode: "notify", targets: [primary?.id ?? null] } });
            cleanupHybrid();
            // 073: гонка «ответ GUI» vs «ответ канала» — первый завершает tool-call.
            const guiPromise = Promise.resolve().then(() => next()).catch((error) => {
              log(`mirror notify: next() не ответил (${error?.message ?? error})`);
              return undefined;
            });
            let winner;
            try {
              winner = await Promise.race([waited, guiPromise, aborted]);
            } catch (error) {
              for (const item of questions) item.mirrorGui = true;
              await closeQuestions(questions, "answered-in-gui", attempted, (item, closeError) => {
                journalEvent("question.error", {
                  shortId: item.shortId,
                  detail: { status: "close-failed", message: String(closeError?.message ?? closeError) },
                });
              });
              throw error;
            }
            if (winner === question) {
              // Ответ канала уже принят и закрыт в onTransportAnswer; поздний
              // GUI-ответ — безвредный дубль.
              guiPromise.then(() => {
                journalEvent("answer.dropped", {
                  shortId: question.shortId,
                  detail: { reason: "already-answered", source: "gui" },
                });
              }).catch(() => {});
              const answer = expiredAnswers.get(question.shortId) ?? question.toAnswer();
              return { answers: [answer] };
            }
            // GUI ответил первым: закрыть сообщения канала.
            for (const item of questions) item.mirrorGui = true;
            await closeQuestions(questions, "answered-in-gui", attempted, (item, closeError) => {
              journalEvent("question.error", {
                shortId: item.shortId,
                detail: { status: "close-failed", message: String(closeError?.message ?? closeError) },
              });
            });
            const targets = [...new Set(questions.flatMap((item) => (item.deliveries ?? []).map((delivery) => delivery.transport)).filter((id) => typeof id === "string" && id !== ""))];
            journalEvent("answer.from_gui", { shortId: question.shortId, detail: { mode: "notify", targets: targets.length === 0 ? [primary?.id ?? null] : targets } });
            return winner;

          }
          if (mirrorFull && mirrorGuiPromise === null && typeof next === "function") {
            mirrorGuiPromise = Promise.resolve()
              .then(() => next())
              .catch((error) => {
                log(`mirror: next() не ответил (${error?.message ?? error})`);
                return undefined;
              });
            journalEvent("question.mirror.published", { shortId: question.shortId, detail: { mode: "full", targets: [primary?.id ?? null] } });
          }

          // 037: дождались ответа на текущий — только теперь публикуем следующий.
          armHybrid(question);
          const races = [waited, aborted, guiRace];
          if (mirrorGuiPromise !== null) races.push(mirrorGuiPromise);
          const answered = await Promise.race(races);
          if (mirrorGuiPromise !== null && answered !== question
            && answered !== HYBRID_GUI
            && !(answered !== null && typeof answered === "object" && typeof answered.shortId === "string")) {
            // GUI ответил первым: гасим сообщения, поздние ответы канала — dropped.
            mirrorGuiWon = true;
            for (const item of questions) {
              item.mirrorGui = true;
              const itemEntry = pending.get(item.shortId);
              if (itemEntry !== undefined) itemEntry.mirrorGui = true;
            }
            cleanupHybrid();
            await closeQuestions(questions, "answered-in-gui", attempted);
            for (const item of questions) item.mirrorGuiNotified = true;
            journalEvent("answer.from_gui", { shortId: questions[0]?.shortId, detail: { mode: "full", targets: [primary?.id ?? null] } });
            return answered;
          }
          if (answered === HYBRID_GUI || guiRequested) {
            // pending оставляем: поздний ответ из мессенджера должен уйти
            // steer-ом, а не потеряться (как и до 037); снимаем только таймеры.
            cleanupHybrid();
            return next();
          }
        }
      } catch (error) {
        if (error?.name === "AbortError") {
          try {
            metrics?.inc?.("questions.cancelled", questions.length);
          } catch {
            /* метрики не должны ронять аборт */
          }
          cleanupBatch();
          await closeQuestions(questions, "aborted", attempted);
          if (mirrorFull && !mirrorCancelCalled) {
            mirrorCancelCalled = true;
            try {
              await mirrorState.cancel?.(request?.agent ?? { id: sessionId }, callId, "aborted");
            } catch (cancelError) {
              log(`mirror: cancel не удался (${cancelError?.message ?? cancelError})`);
            }
          }
          throw error;
        }
        log(`вопрос: доставить не удалось (${error?.message ?? error}) — снимаю и отдаю GUI`);
        journalEvent("question.error", {
          transport: primary?.id ?? null,
          shortId: currentQuestion?.shortId ?? null,
          detail: { status: error?.status ?? 0, code: error?.code ?? "", message: error?.message ?? String(error) },
        });
        try {
          metrics?.inc?.("questions.cancelled", questions.length);
        } catch {
          /* метрики не должны ронять отправку */
        }
        cleanupBatch();
        await closeQuestions(questions, "send-failed", attempted);
        return next();
      }
    } finally {
      if (onAbort !== null) {
        try {
          request.signal.removeEventListener("abort", onAbort);
        } catch {
          /* сигнал мог быть уже снят вместе с запросом */
        }
      }
    }

    cleanupBatch();
    const result = {
      answers: questions.map((question) => expiredAnswers.get(question.shortId) ?? question.toAnswer()),
    };
    if (mirrorFull && mirrorGuiWon !== true) {
      try {
        journalEvent("answer.from_transport", { shortId: questions[0]?.shortId, detail: { mode: "full", targets: [primary?.id ?? null] } });
        await mirrorState.settle?.(request?.agent ?? { id: sessionId }, callId, result);
        for (const question of questions) {
          question.mirrorSettled = true;
          rememberClosed(question);
        }
        journalEvent("answer.settled", { detail: { mode: "full", callId } });
      } catch (error) {
        log(`mirror: settle не удался (${error?.message ?? error})`);
      }
    }
    log(`вопросов ${questions.length}: ответ получен (${decision.scope})`);
    return result;
  }

  /**
   * Подписать ответчик на контекст плагина: слушатель waterfall'а + ответы
   * транспорта. Возвращает функцию отписки (её отдаём в `deps.onDispose`).
   */
  function attach(ctx) {
    context = ctx ?? null;
    if (disposed) {
      log("ответчик: плагин уже выгружен — подписка не нужна");
      return () => {};
    }
    const subscribable = channels.filter((item) => typeof item.onAnswer === "function");
    if (subscribable.length === 0) {
      log("ответчик не подписан: ни у одного транспорта нет onAnswer — вопрос уходит в GUI");
      return () => {};
    }

    let offAnswers = [];
    let offRequest = null;
    try {
      offAnswers = subscribable.map((channel) => channel.onAnswer((event) => onTransportAnswer(
        event,
        // 038: прокси динамического канала передаёт реальный источник ответа.
        event !== null && typeof event === "object" && event.__sourceTransport !== undefined
          ? event.__sourceTransport
          : channel,
      )));
    } catch (error) {
      log(`ответчик не подписан: транспорт не отдал onAnswer (${error?.message ?? error})`);
      for (const off of offAnswers) {
        try {
          off?.();
        } catch {
          /* уже отписан */
        }
      }
      return () => {};
    }
    try {
      offRequest = ctx?.on?.("user-questions/request", handler, { prepend: true });
      log("ответчик подписан на user-questions/request (prepend)");
    } catch (error) {
      log(`ответчик не подписан на вопрос: ${error?.message ?? error}`);
    }

    return function detach() {
      try {
        if (typeof offRequest === "function") offRequest();
      } catch (error) {
        log(`ответчик: отписка от вопроса не удалась (${error?.message ?? error})`);
      }
      for (const off of offAnswers) {
        try {
          off?.();
        } catch (error) {
          log(`ответчик: отписка от ответов не удалась (${error?.message ?? error})`);
        }
      }
      dispose("detached");
    };
  }

  /**
   * Выгрузка плагина: открытые вопросы снимаются, их ожидания отклоняются —
   * висящих промисов не остаётся.
   */
  function dispose(reason = "disposed") {
    disposed = true;
    // 034: снять вопросы с TTL-сторожа и из состояния восстановления: иначе
    // после выгрузки плагина recoverOrphans закрывал бы уже закрытые сообщения
    // второй раз. Идемпотентно: pending очищается, повторный вызов — no-op.
    const stats = { cancelled: 0, closed: 0 };
    for (const shortId of pending.keys()) reliability?.unwatch?.(shortId);
    for (const entry of pending.values()) {
      const question = entry.question;
      question.cancel(reason, now());
      stats.cancelled += 1;
      try {
        // 012: в мультиканале закрываем все доставки через брокер (одиночный
        // `transport` — пустой фасад, и кнопки остались бы в обоих каналах).
        const closing = useBroker && (question.deliveries?.length ?? 0) > 0
          ? broker.closeAll(question, { winner: null, summary: reason })
          : primary?.closeQuestion?.(question, reason);
        if (closing !== null && typeof closing?.then === "function") {
          closing.catch(() => {});
        }
        stats.closed += 1;
      } catch (error) {
        log(`вопрос ${question.shortId}: закрыть сообщение не удалось (${error?.message ?? error})`);
      }
      entry.reject(abortError(reason));
    }
    pending.clear();
    return stats;
  }

  /**
   * 038: снять открытые вопросы, доставленные в канал, который отключаем (до
   * transport.stop). Закрываем сообщения в том же канале, ожидания отклоняем.
   */
  async function cancelChannel(transportId, reason = "канал отключён") {
    let cancelled = 0;
    for (const [shortId, entry] of [...pending.entries()]) {
      const question = entry.question;
      const deliveries = Array.isArray(question?.deliveries) ? question.deliveries : [];
      const via = question?.answeredVia;
      if (via !== transportId && !deliveries.some((delivery) => delivery?.transport === transportId)) continue;
      pending.delete(shortId);
      rememberClosed(question);
      reliability?.unwatch?.(shortId);
      if (!question.cancel(reason, now())) continue;
      try {
        const closing = useBroker && (question.deliveries?.length ?? 0) > 0
          ? broker.closeAll(question, { winner: null, summary: reason })
          : primary?.closeQuestion?.(question, reason);
        if (closing !== null && typeof closing?.then === "function") closing.catch(() => {});
      } catch (error) {
        log(`вопрос ${shortId}: закрыть сообщение при отключении канала не удалось (${error?.message ?? error})`);
      }
      entry.reject(abortError(reason));
      cancelled += 1;
    }
    return cancelled;
  }

  return { attach, handler, dispose, stats, cancelChannel, pending, known };
}
