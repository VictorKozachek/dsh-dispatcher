/**
 * Панель: сводка доставки за сутки/неделю и по проектам (задача 090).
 *
 * Журнал читается как есть (JSONL + ротации), суммы сверяются с ручным
 * подсчётом фикстуры из двух проектов. Проверяем окна 24 ч и 7 дней, разбивку
 * по `workspace`, read-only чтение, пустой/отсутствующий журнал и то, что в
 * снимок не утекают токены и тексты ошибок.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { panelSnapshot } from "../lib/panel.js";
import { buildDeliverySummary, readDeliverySummary } from "../lib/journal-summary.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, "..");

const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-panel-summary-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Строка журнала: событие на `minutesAgo` минут раньше NOW. */
function ev(event, minutesAgo, fields = {}) {
  return JSON.stringify({
    ts: new Date(NOW - minutesAgo * MINUTE).toISOString(),
    level: "info",
    event,
    ...fields,
  });
}

/**
 * Фикстура из двух проектов и трёх окон:
 * - за сутки: 23 события (alpha: 8, beta: 15 с учётом rejected без shortId),
 * - старше суток, но в неделе: ещё 6 событий,
 * - старше недели: 2 события, которые не должны попасть ни в одно окно.
 *
 * Ручной подсчёт за 24 ч:
 * - доставлено вопросов: a1, b1, b3 = 3;
 * - ошибок доставки: 1 (код 400 у a2; текст ошибки с токеном не показывается);
 * - отвечено: 2 (a1 — мессенджер, b1 — GUI);
 * - не сопоставлено: 1 (optionId);
 * - отклонено: 2 (expired + already-answered);
 * - протухло/снято: 2 (ttl — expired, send-failed — cancelled);
 * - канал: stall 1, restart 1, failed 1;
 * - проекты: beta (3 вопроса) выше alpha (2 вопроса).
 */
function fixtureLines() {
  return [
    // alpha: вопрос a1 отвечен из мессенджера
    ev("question.send", 120, { shortId: "a1aaaaaa", workspace: "alpha" }),
    ev("question.sent", 119, { shortId: "a1aaaaaa", workspace: "alpha", detail: { messageId: "m1" } }),
    ev("answer.received", 118, { shortId: "a1aaaaaa", workspace: "alpha", detail: { optionIds: ["o1"], customLength: 0 } }),
    ev("answer.from_transport", 117, { shortId: "a1aaaaaa", workspace: "alpha", transport: "max" }),
    ev("question.closed", 116, { shortId: "a1aaaaaa", workspace: "alpha", detail: { reason: "answered-in-messenger" } }),
    // alpha: вопрос a2 — ошибка доставки и снятие (send-failed)
    ev("question.send", 110, { shortId: "a2bbbbbb", workspace: "alpha" }),
    ev("question.error", 109, {
      shortId: "a2bbbbbb",
      workspace: "alpha",
      detail: { status: 400, code: "", message: "Authorization: Bearer super-secret-token" },
    }),
    ev("question.closed", 108, { shortId: "a2bbbbbb", workspace: "alpha", detail: { reason: "send-failed" } }),
    // beta: вопрос b1 отвечен из GUI
    ev("question.send", 60, { shortId: "b1cccccc", workspace: "beta" }),
    ev("question.sent", 59, { shortId: "b1cccccc", workspace: "beta", detail: { messageId: "m2" } }),
    ev("answer.received", 58, { shortId: "b1cccccc", workspace: "beta", detail: { optionIds: ["o1"], customLength: 0 } }),
    ev("answer.from_gui", 57, { shortId: "b1cccccc", workspace: "beta" }),
    ev("question.closed", 56, { shortId: "b1cccccc", workspace: "beta", detail: { reason: "answered-in-gui" } }),
    // beta: вопрос b2 — не сопоставлен, отклонён, протух
    ev("question.send", 50, { shortId: "b2dddddd", workspace: "beta" }),
    ev("answer.unmatched", 49, { shortId: "b2dddddd", workspace: "beta", detail: { reason: "optionId", optionIds: ["o9"] } }),
    ev("answer.rejected", 48, { shortId: "b2dddddd", workspace: "beta", detail: { reason: "expired" } }),
    ev("question.expired", 47, { shortId: "b2dddddd", workspace: "beta", detail: { reason: "ttl" } }),
    // beta: вопрос b3 доставлен, но без ответа
    ev("question.send", 40, { shortId: "b3eeeeee", workspace: "beta" }),
    ev("question.sent", 39, { shortId: "b3eeeeee", workspace: "beta", detail: { messageId: "m3" } }),
    // beta: отклонённый ответ без shortId (повторный клик)
    ev("answer.rejected", 30, { workspace: "beta", detail: { reason: "already-answered" } }),
    // канал: перезапуски
    ev("channel.stall", 20, { detail: { errors: 5 } }),
    ev("channel.restart", 19, { detail: { attempt: 1, reason: "errors" } }),
    ev("channel.failed", 18, { detail: { reason: "errors" } }),
    // старше суток, но в пределах недели
    ev("question.send", 48 * 60, { shortId: "0ld1f0f0", workspace: "alpha" }),
    ev("question.sent", 48 * 60 - 1, { shortId: "0ld1f0f0", workspace: "alpha" }),
    ev("answer.from_gui", 48 * 60 - 2, { shortId: "0ld1f0f0", workspace: "alpha" }),
    ev("question.send", 50 * 60, { shortId: "0ld2e0e0", workspace: "beta" }),
    ev("question.sent", 50 * 60 - 1, { shortId: "0ld2e0e0", workspace: "beta" }),
    ev("channel.stall", 60 * 60, {}),
    // старше недели
    ev("question.send", 8 * 24 * 60, { shortId: "anc1d0d0d", workspace: "alpha" }),
    ev("question.sent", 8 * 24 * 60 - 1, { shortId: "anc1d0d0d", workspace: "alpha" }),
  ];
}

function writeFixture(t) {
  const dir = tempDir(t);
  const logFile = path.join(dir, "log.jsonl");
  fs.writeFileSync(logFile, fixtureLines().join("\n") + "\n");
  return { dir, logFile };
}

test("090: сводка за 24 часа совпадает с ручным подсчётом фикстуры", (t) => {
  const { logFile } = writeFixture(t);
  const snap = panelSnapshot({
    stateFile: path.join(path.dirname(logFile), "state.json"),
    logFile,
    now: () => NOW,
    workspaces: [],
  });
  const s = snap.summary.windows["24h"];
  assert.equal(s.events, 23);
  assert.deepEqual(s.delivery, { delivered: 3, errors: 1, errorsByCode: [{ code: "400", count: 1 }] });
  assert.deepEqual(s.answered, { total: 2, messenger: 1, gui: 1 });
  assert.deepEqual(s.unmatched, { total: 1, byReason: [{ reason: "optionId", count: 1 }] });
  assert.deepEqual(s.rejected, {
    total: 2,
    byReason: [
      { reason: "already-answered", count: 1 },
      { reason: "expired", count: 1 },
    ],
  });
  assert.deepEqual(s.closed, {
    total: 2,
    expired: 1,
    cancelled: 1,
    byReason: [
      { reason: "send-failed", count: 1 },
      { reason: "ttl", count: 1 },
    ],
  });
  assert.deepEqual(s.channel, { stall: 1, restart: 1, failed: 1 });
});

test("090: разбивка по проектам и сортировка по числу вопросов", (t) => {
  const { logFile } = writeFixture(t);
  const snap = panelSnapshot({
    stateFile: path.join(path.dirname(logFile), "state.json"),
    logFile,
    now: () => NOW,
    workspaces: [],
  });
  const projects = snap.summary.windows["24h"].projects;
  assert.deepEqual(projects.map((project) => project.workspace), ["beta", "alpha"], "beta (3 вопроса) выше alpha (2)");

  const beta = projects[0];
  assert.equal(beta.questions, 3, "b1, b2, b3");
  assert.deepEqual(beta.delivery, { delivered: 2, errors: 0, errorsByCode: [] });
  assert.deepEqual(beta.answered, { total: 1, messenger: 0, gui: 1 });
  assert.equal(beta.unmatched.total, 1);
  assert.equal(beta.rejected.total, 2);
  assert.deepEqual(beta.closed, { total: 1, expired: 1, cancelled: 0, byReason: [{ reason: "ttl", count: 1 }] });

  const alpha = projects[1];
  assert.equal(alpha.questions, 2, "a1, a2");
  assert.deepEqual(alpha.delivery, { delivered: 1, errors: 1, errorsByCode: [{ code: "400", count: 1 }] });
  assert.deepEqual(alpha.answered, { total: 1, messenger: 1, gui: 0 });
  assert.equal(alpha.unmatched.total, 0);
  assert.equal(alpha.rejected.total, 0);
  assert.deepEqual(alpha.closed, { total: 1, expired: 0, cancelled: 1, byReason: [{ reason: "send-failed", count: 1 }] });
});

test("090: окно 24 часа vs 7 дней — старое попадает только в неделю", (t) => {
  const { logFile } = writeFixture(t);
  const read = readDeliverySummary(logFile, { now: NOW });
  const day = read.windows["24h"];
  const week = read.windows["7d"];
  assert.equal(read.skipped, 0);
  assert.equal(read.unreadable, false);
  assert.equal(day.hours, 24);
  assert.equal(week.hours, 168);

  assert.equal(day.events, 23);
  assert.equal(week.events, 29, "плюс 6 событий старше суток");
  assert.equal(day.delivery.delivered, 3);
  assert.equal(week.delivery.delivered, 5, "0ld1f0f0 и 0ld2e0e0 добавились");
  assert.equal(day.delivery.errors, 1);
  assert.equal(week.delivery.errors, 1);
  assert.deepEqual(day.answered, { total: 2, messenger: 1, gui: 1 });
  assert.deepEqual(week.answered, { total: 3, messenger: 1, gui: 2 });
  assert.deepEqual(day.channel, { stall: 1, restart: 1, failed: 1 });
  assert.deepEqual(week.channel, { stall: 2, restart: 1, failed: 1 });
  assert.deepEqual(week.projects.map((project) => project.workspace), ["beta", "alpha"]);
  assert.deepEqual(week.projects.map((project) => project.questions), [4, 3]);
  assert.equal(JSON.stringify(week).includes("anc1d0d0d"), false, "старше недели не считается");
});

test("090: окно отсекает события за границами [now - hours, now]", () => {
  const entries = [
    { ts: NOW - 24 * HOUR - 1, event: "question.sent", shortId: "old11111", project: "alpha", detail: {} },
    { ts: NOW - 24 * HOUR, event: "question.sent", shortId: "edge1111", project: "alpha", detail: {} },
    { ts: NOW, event: "question.sent", shortId: "now11111", project: "alpha", detail: {} },
    { ts: NOW + 1, event: "question.sent", shortId: "future11", project: "alpha", detail: {} },
  ];
  const summary = buildDeliverySummary(entries, { now: NOW, hours: 24 });
  assert.equal(summary.events, 2, "ровно граница включена, будущее — нет");
  assert.equal(summary.delivery.delivered, 2);
});

test("090: сводка читает ротации журнала, как история 070", (t) => {
  const dir = tempDir(t);
  const logFile = path.join(dir, "log.jsonl");
  fs.writeFileSync(`${logFile}.1`, [
    ev("question.send", 120, { shortId: "a1aaaaaa", workspace: "alpha" }),
    ev("question.sent", 119, { shortId: "a1aaaaaa", workspace: "alpha" }),
  ].join("\n") + "\n");
  fs.writeFileSync(logFile, [
    ev("answer.from_transport", 118, { shortId: "a1aaaaaa", workspace: "alpha" }),
    ev("question.closed", 117, { shortId: "a1aaaaaa", workspace: "alpha", detail: { reason: "answered-in-messenger" } }),
  ].join("\n") + "\n");

  const read = readDeliverySummary(logFile, { now: NOW });
  assert.equal(read.windows["24h"].delivery.delivered, 1, "question.sent из .1 учтён");
  assert.deepEqual(read.windows["24h"].answered, { total: 1, messenger: 1, gui: 0 });
  assert.deepEqual(read.windows["24h"].projects.map((project) => project.workspace), ["alpha"]);
});

test("090: только чтение — журнал и каталог не меняются", (t) => {
  const { dir, logFile } = writeFixture(t);
  const beforeText = fs.readFileSync(logFile, "utf8");
  const beforeStat = fs.statSync(logFile);
  const beforeFiles = fs.readdirSync(dir).sort();

  const snap = panelSnapshot({ stateFile: path.join(dir, "state.json"), logFile, now: () => NOW, workspaces: [] });
  assert.equal(snap.summary.windows["7d"].delivery.delivered, 5);

  const afterStat = fs.statSync(logFile);
  assert.equal(fs.readFileSync(logFile, "utf8"), beforeText, "содержимое журнала не изменилось");
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, "панель не переписывала журнал");
  assert.equal(afterStat.size, beforeStat.size);
  assert.deepEqual(fs.readdirSync(dir).sort(), beforeFiles, "новых файлов (состояние/ротации) не создано");
});

test("090: пустой и отсутствующий журнал — пустая сводка без ошибок", (t) => {
  const dir = tempDir(t);
  const empty = path.join(dir, "empty.jsonl");
  fs.writeFileSync(empty, "");

  for (const logFile of [empty, path.join(dir, "missing", "log.jsonl"), undefined]) {
    const read = readDeliverySummary(logFile, { now: NOW });
    assert.equal(read.unreadable, false);
    assert.equal(read.skipped, 0);
    for (const key of ["24h", "7d"]) {
      const summary = read.windows[key];
      assert.equal(summary.events, 0);
      assert.deepEqual(summary.projects, []);
      assert.deepEqual(summary.delivery, { delivered: 0, errors: 0, errorsByCode: [] });
      assert.deepEqual(summary.answered, { total: 0, messenger: 0, gui: 0 });
      assert.deepEqual(summary.unmatched, { total: 0, byReason: [] });
      assert.deepEqual(summary.rejected, { total: 0, byReason: [] });
      assert.deepEqual(summary.closed, { total: 0, expired: 0, cancelled: 0, byReason: [] });
      assert.deepEqual(summary.channel, { stall: 0, restart: 0, failed: 0 });
    }
  }

  const snap = panelSnapshot({ stateFile: path.join(dir, "state.json"), logFile: empty, now: () => NOW, workspaces: [] });
  assert.equal(snap.summary.windows["24h"].events, 0);
  assert.equal(snap.summary.windows["7d"].events, 0);
});

test("090: в сводку не попадают тексты ответов, ошибок и токены", (t) => {
  const { logFile } = writeFixture(t);
  const read = readDeliverySummary(logFile, { now: NOW });
  const rendered = JSON.stringify(read);
  assert.equal(rendered.includes("super-secret-token"), false, "текст ошибки Authorization не утёк");
  assert.equal(rendered.includes("Bearer"), false);
  assert.equal(rendered.includes("optionIds"), false, "варианты ответа не нужны сводке");
  assert.equal(rendered.includes("m1"), false, "messageId тоже не нужен");
  // Причины и коды, наоборот, видны — по ним и строится сводка.
  assert.match(rendered, /"code":"400"/);
  assert.match(rendered, /"reason":"optionId"/);
});

test("090: битые строки журнала не ломают сводку и считаются в skipped", (t) => {
  const { dir, logFile } = writeFixture(t);
  fs.appendFileSync(logFile, "not-json\n[]\n");
  const read = readDeliverySummary(logFile, { now: NOW });
  assert.equal(read.skipped, 2);
  assert.equal(read.windows["24h"].delivery.delivered, 3);
  assert.equal(panelSnapshot({ stateFile: path.join(dir, "state.json"), logFile, now: () => NOW, workspaces: [] }).summary.skipped, 2);
});

/** Словарь подписей панели (как в `client.js`, русская локаль). */
const RU = {
  summary: "сводка",
  summaryNone: "пока нет событий",
  summary24h: "24 ч",
  summary7d: "7 дней",
  summaryDelivered: "доставлено",
  summaryDeliveryErrors: "ошибок доставки",
  summaryAnswered: "отвечено",
  summaryFromMessenger: "из мессенджера",
  summaryFromGui: "из GUI",
  summaryUnmatched: "не сопоставлено",
  summaryRejected: "отклонено",
  summaryClosed: "протухло/снято",
  summaryChannel: "перезапуски канала",
  summaryProjects: "по проектам",
  summaryProjectsNone: "нет данных по проектам",
  summaryQuestions: "вопросов",
};
const t = (key) => RU[key] ?? key;

/** Загрузить клиентский бандл с подставным React (как в panel-history.spec.js). */
function loadClient() {
  const source = fs.readFileSync(path.join(pluginDir, "lib", "client.js"), "utf8");
  let factory = null;
  const window = { __ModuleLoader__: { load: (spec) => { factory = spec.factory; } } };
  const slots = [];
  let cursor = 0;
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => {
      const index = cursor;
      cursor += 1;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], (value) => { slots[index] = value; }];
    },
    useCallback: (fn) => fn,
    useEffect: () => {},
  };
  // eslint-disable-next-line no-new-func
  new Function("window", source)(window);
  assert.equal(typeof factory, "function", "client.js зарегистрировал фабрику");
  const client = factory((name) => (name === "react" ? React : {}));
  return {
    ...client.__internals,
    render: (props) => {
      cursor = 0;
      return client.__internals.SummaryBlock(props);
    },
  };
}

/** Текст из дерева элементов подставного React. */
function flatText(node) {
  if (node === null || node === undefined || node === false || node === true) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flatText).filter((part) => part !== "").join(" ");
  if (typeof node === "object") return flatText(node.children);
  return "";
}

/** Все элементы дерева (в порядке появления). */
function flatNodes(node, found = []) {
  if (node === null || node === undefined) return found;
  if (Array.isArray(node)) {
    for (const item of node) flatNodes(item, found);
    return found;
  }
  if (typeof node !== "object") return found;
  found.push(node);
  flatNodes(node.children, found);
  return found;
}

test("090: блок сводки рисует счётчики, проекты и переключает окно", (ctx) => {
  const { logFile } = writeFixture(ctx);
  const summary = {
    windows: readDeliverySummary(logFile, { now: NOW }).windows,
    skipped: 0,
    unreadable: false,
  };
  const client = loadClient();

  let tree = client.render({ summary, t });
  let text = flatText(tree);
  assert.match(text, /сводка/);
  assert.match(text, /доставлено: 3/);
  assert.match(text, /ошибок доставки: 1 \(400: 1\)/);
  assert.match(text, /отвечено: 2 \(из мессенджера: 1, из GUI: 1\)/);
  assert.match(text, /не сопоставлено: 1 \(optionId: 1\)/);
  assert.match(text, /отклонено: 2 \(already-answered: 1, expired: 1\)/);
  assert.match(text, /протухло\/снято: 2 \(send-failed: 1, ttl: 1\)/);
  assert.match(text, /перезапуски канала: stall 1 · restart 1 · failed 1/);
  assert.match(text, /по проектам/);
  assert.ok(text.indexOf("beta:") >= 0 && text.indexOf("alpha:") >= 0, "оба проекта в блоке");
  assert.ok(text.indexOf("beta:") < text.indexOf("alpha:"), "beta (3 вопроса) выше alpha (2)");
  assert.match(text, /beta: вопросов 3 · доставлено 2 · ошибок доставки 0 · отвечено 1 · не сопоставлено 1 · отклонено 2 · протухло\/снято 1/);

  const buttons = flatNodes(tree).filter((node) => typeof node.props?.onClick === "function");
  assert.equal(buttons.length, 2, "переключатель окон");
  assert.equal(buttons[0].props.label, "24 ч");
  assert.equal(buttons[1].props.label, "7 дней");
  assert.equal(buttons[0].props.primary, true);
  assert.equal(buttons[1].props.primary, false);

  buttons[1].props.onClick();
  tree = client.render({ summary, t });
  text = flatText(tree);
  assert.match(text, /доставлено: 5/, "неделя: плюс старые доставки");
  assert.match(text, /отвечено: 3 \(из мессенджера: 1, из GUI: 2\)/);
  assert.match(text, /перезапуски канала: stall 2 · restart 1 · failed 1/);
  assert.match(text, /beta: вопросов 4 · доставлено 3/);
  const after = flatNodes(tree).filter((node) => typeof node.props?.onClick === "function");
  assert.equal(after[1].props.primary, true);
  assert.equal(after[0].props.primary, false);

  after[0].props.onClick();
  text = flatText(client.render({ summary, t }));
  assert.match(text, /доставлено: 3/, "переключились обратно на сутки");
});

test("090: пустая сводка в панели — «пока нет событий»", () => {
  const client = loadClient();
  const empty = buildDeliverySummary([], { now: NOW, hours: 24 });
  const summary = { windows: { "24h": empty, "7d": { ...empty, hours: 168 } }, skipped: 0, unreadable: false };
  const text = flatText(client.render({ summary, t }));
  assert.match(text, /сводка/);
  assert.match(text, /пока нет событий/);
  assert.equal(text.includes("по проектам"), false, "пустая сводка не рисует пустую разбивку");
});
