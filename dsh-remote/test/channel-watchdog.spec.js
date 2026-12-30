import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createChannelWatchdog } from "../lib/channel-watchdog.js";
import { createStore } from "../lib/store.js";
import { createRemoteCommands } from "../lib/commands.js";
import { panelSnapshot } from "../lib/panel.js";
import { PanelService } from "../lib/host-channel.js";

function clock(start = 0) {
  return { now: () => start, advance: (ms) => { start += ms; } };
}
function fakeTransport({ failStart = false } = {}) {
  const calls = [];
  return {
    id: "fake",
    calls,
    async stop() { calls.push("stop"); },
    async start() { calls.push("start"); if (failStart) throw new Error("start failed"); },
  };
}
function setup(overrides = {}) {
  const time = clock();
  const transport = fakeTransport();
  const events = [];
  const watchdog = createChannelWatchdog({
    transport,
    now: time.now,
    autostart: false,
    onEvent: (event) => events.push(event),
    ...overrides,
  });
  return { time, transport, events, watchdog };
}

test("086: тишина в апдейтах перезапускает транспорт и пишет channel.stall", async () => {
  const { time, transport, events, watchdog } = setup({ silenceMs: 10 * 60 * 1000 });
  time.advance(9 * 60 * 1000);
  assert.equal(await watchdog.tick(), "ok", "девять минут — ещё не тишина");
  time.advance(61 * 1000);
  assert.equal(await watchdog.tick(), "restarted");
  assert.deepEqual(transport.calls, ["stop", "start"]);
  assert.equal(events.some((e) => e.event === "channel.stall"), true);
  assert.equal(events.some((e) => e.event === "channel.restart" && e.attempt === 1), true);
});

test("086: серия ошибок перезапускает, успешный апдейт сбрасывает счётчики", async () => {
  const { transport, events, watchdog } = setup({ errorLimit: 3 });
  for (let index = 0; index < 2; index += 1) assert.equal(watchdog.noteError(new Error("429")), null);
  assert.equal(await watchdog.noteError(new Error("429")), "restarted");
  assert.deepEqual(transport.calls, ["stop", "start"]);
  assert.equal(watchdog.status().consecutiveErrors, 0);
  assert.equal(events.filter((e) => e.event === "channel.restart").length, 1);
  watchdog.noteUpdate();
  assert.equal(watchdog.status().lastUpdateMinutes, 0);
});

test("086: после трёх неудачных перезапусков канал failed и status честный", async () => {
  const time = clock();
  const transport = fakeTransport({ failStart: true });
  const events = [];
  const watchdog = createChannelWatchdog({ transport, now: time.now, autostart: false, errorLimit: 1, maxRestarts: 3, silenceMs: 10 * 60 * 1000, onEvent: (e) => events.push(e) });
  time.advance(11 * 60 * 1000);
  assert.equal(await watchdog.tick(), "error");
  assert.equal(watchdog.status().restarts, 1);
  assert.equal(await watchdog.tick(), "error");
  assert.equal(await watchdog.tick(), "failed");
  assert.equal(watchdog.status().failed, true);
  assert.equal(watchdog.status().lastError, "start failed");
  assert.equal(events.filter((e) => e.event === "channel.failed").length, 1);
  assert.equal(await watchdog.tick(), "failed", "бесконечных попыток нет");
});

test("086: при pending/доставке перезапуск откладывается", async () => {
  const { time, transport, watchdog } = setup({ silenceMs: 10 * 60 * 1000, isBusy: () => true });
  time.advance(11 * 60 * 1000);
  assert.equal(await watchdog.tick(), "busy");
  assert.deepEqual(transport.calls, [], "во время доставки канал не трогаем");
});

test("086: статус показывает последний апдейт, перезапуски и ошибку", async () => {
  const { time, watchdog } = setup({ errorLimit: 5 });
  time.advance(3 * 60 * 1000);
  watchdog.noteUpdate();
  watchdog.noteError(new Error("502 bad gateway"));
  const status = watchdog.status();
  assert.equal(status.lastUpdateMinutes, 0);
  assert.equal(status.restarts, 0);
  assert.equal(status.lastError, "502 bad gateway");
  assert.equal(status.consecutiveErrors, 1);
  assert.equal(status.failed, false);
});

test("086: после failed и успешного апдейта пишется channel.recovered", async () => {
  const time = clock();
  const transport = fakeTransport({ failStart: true });
  const events = [];
  const watchdog = createChannelWatchdog({
    transport, now: time.now, autostart: false, errorLimit: 1, maxRestarts: 1, silenceMs: 10 * 60 * 1000, onEvent: (e) => events.push(e),
  });
  time.advance(11 * 60 * 1000);
  await watchdog.tick();
  assert.equal(watchdog.status().failed, true);
  watchdog.noteUpdate();
  assert.equal(watchdog.status().failed, false);
  assert.equal(events.some((e) => e.event === "channel.recovered"), true);
});

test("086: неудачные перезапуски идут с backoff, а не сразу", async () => {
  const time = clock();
  const transport = fakeTransport({ failStart: true });
  const delays = [];
  const watchdog = createChannelWatchdog({
    transport,
    now: time.now,
    autostart: false,
    silenceMs: 10 * 60 * 1000,
    maxRestarts: 3,
    sleep: async (ms) => { delays.push(ms); },
  });
  time.advance(11 * 60 * 1000);
  assert.equal(await watchdog.tick(), "error");
  assert.deepEqual(delays, [1_000]);
  assert.equal(await watchdog.tick(), "error");
  assert.deepEqual(delays, [1_000, 2_000]);
  assert.equal(await watchdog.tick(), "failed");
  assert.equal(watchdog.status().restarts, 3);
});

test("086 feature: pending из remoteReliability откладывает перезапуск", async () => {
  const { channelWatchdogFeature, CHANNEL_WATCHDOG_SERVICE } = await import("../lib/features/channel-watchdog.js");
  let clockValue = 0;
  const transport = fakeTransport();
  const services = new Map([["remoteTransport", transport], ["remoteReliability", { pendingList: () => [{ shortId: "x" }] }]]);
  const provided = new Map();
  const ctx = { provide: (name, value) => provided.set(name, value), get: (name) => services.get(name) ?? null };
  const deps = {
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    get: (name) => services.get(name) ?? null,
    onDispose: (fn) => { services.set("dispose", fn); },
  };
  await channelWatchdogFeature.apply(ctx, { channel: { silenceMinutes: 1 } }, deps);
  const watchdog = provided.get(CHANNEL_WATCHDOG_SERVICE);
  assert.ok(watchdog);
  // Подменяем часы сторожу нельзя (он создан с Date.now), поэтому проверяем
  // статус и busy через публичный isBusy-эффект: pending непуст → tick busy.
  assert.equal(await watchdog.tick(clockValue + 120_000), "busy");
  assert.deepEqual(transport.calls, [], "pending не даёт перезапустить канал");
});

test("086 feature: активная отправка (isSending) откладывает перезапуск", async () => {
  const { channelWatchdogFeature, CHANNEL_WATCHDOG_SERVICE } = await import("../lib/features/channel-watchdog.js");
  const transport = fakeTransport();
  const services = new Map([
    ["remoteTransport", transport],
    ["remoteReliability", { pendingList: () => [], isSending: () => true }],
  ]);
  const provided = new Map();
  const ctx = { provide: (name, value) => provided.set(name, value), get: (name) => services.get(name) ?? null };
  const deps = {
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    get: (name) => services.get(name) ?? null,
    onDispose: () => {},
  };
  await channelWatchdogFeature.apply(ctx, { channel: { silenceMinutes: 1 } }, deps);
  const watchdog = provided.get(CHANNEL_WATCHDOG_SERVICE);
  assert.equal(await watchdog.tick(Date.now() + 120_000), "busy");
  assert.deepEqual(transport.calls, []);
});

test("091: серия из 5 ошибок даёт один channel.stall, успешный апдейт — один channel.recovered", async () => {
  const { time, events, watchdog } = setup();
  for (let index = 0; index < 4; index += 1) {
    assert.equal(watchdog.noteError(new Error("fetch failed")), null);
  }
  assert.equal(events.filter((event) => event.event === "channel.stall").length, 0, "порог ещё не достигнут");
  assert.equal(await watchdog.noteError(new Error("fetch failed")), "restarted");

  const stalls = events.filter((event) => event.event === "channel.stall");
  assert.equal(stalls.length, 1, "на серию — один stall, а не на каждую попытку");
  assert.equal(stalls[0].errors, 5);
  assert.equal(stalls[0].downMinutes, 0);
  assert.equal(typeof stalls[0].downSince, "number");

  time.advance(3 * 60 * 1000);
  watchdog.noteUpdate();
  const recovered = events.filter((event) => event.event === "channel.recovered");
  assert.equal(recovered.length, 1, "на возврат — один recovered");
  assert.equal(recovered[0].downMinutes, 3);
  assert.equal(recovered[0].restarts, 1, "перезапуск в серии посчитан");
  assert.equal(watchdog.status().down, false);
});

test("091: повторная серия — новый след stall/recovered", async () => {
  const { events, watchdog } = setup();
  const failSeries = async () => {
    for (let index = 0; index < 4; index += 1) watchdog.noteError(new Error("fetch failed"));
    await watchdog.noteError(new Error("fetch failed"));
    watchdog.noteUpdate();
  };
  await failSeries();
  await failSeries();
  assert.equal(events.filter((event) => event.event === "channel.stall").length, 2);
  assert.equal(events.filter((event) => event.event === "channel.recovered").length, 2);
});

test("091: status показывает недоступность во время серии и восстановление после", async () => {
  const { time, watchdog } = setup();
  for (let index = 0; index < 4; index += 1) watchdog.noteError(new Error("fetch failed"));
  await watchdog.noteError(new Error("fetch failed"));
  time.advance(2 * 60 * 1000);
  let status = watchdog.status();
  assert.equal(status.down, true);
  assert.equal(status.downMinutes, 2);
  assert.equal(status.restartsInSeries, 1);
  assert.equal(status.recoveredAt, null);

  watchdog.noteUpdate();
  time.advance(5 * 60 * 1000);
  status = watchdog.status();
  assert.equal(status.down, false);
  assert.equal(status.downMinutes, 0);
  assert.equal(status.recoveredMinutesAgo, 5);
  assert.equal(status.recoveredDownMinutes, 2);
  assert.equal(status.recoveredRestarts, 1);
});

test("091: после 3 неудачных перезапусков channel.failed и один след серии", async () => {
  const time = clock();
  const transport = fakeTransport({ failStart: true });
  const events = [];
  const watchdog = createChannelWatchdog({
    transport, now: time.now, autostart: false, errorLimit: 1, maxRestarts: 3, silenceMs: 10 * 60 * 1000, onEvent: (e) => events.push(e),
  });
  time.advance(11 * 60 * 1000);
  assert.equal(await watchdog.tick(), "error");
  assert.equal(await watchdog.tick(), "error");
  assert.equal(await watchdog.tick(), "failed");
  assert.equal(events.filter((event) => event.event === "channel.stall").length, 1);
  assert.equal(events.filter((event) => event.event === "channel.failed").length, 1);
  assert.equal(watchdog.status().failed, true);
  assert.equal(watchdog.status().down, true);

  time.advance(4 * 60 * 1000);
  watchdog.noteUpdate();
  assert.equal(events.filter((event) => event.event === "channel.recovered").length, 1);
  assert.equal(watchdog.status().failed, false);
  assert.equal(watchdog.status().down, false);
});

test("091: /remote status говорит «недоступен N мин» и «восстановлен N мин назад»", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "channel-status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ file: path.join(dir, "state.json") });
  let channel = { lastUpdateMinutes: 2, restarts: 0, lastError: "fetch failed", down: true, downMinutes: 7, restartsInSeries: 2, recoveredAt: null, recoveredMinutesAgo: null, recoveredDownMinutes: null, recoveredRestarts: 0 };
  const ctx = {
    commands: { register: () => () => {} },
    get: (name) => (name === "remoteChannelWatchdog" ? { status: () => channel } : null),
  };
  const remote = createRemoteCommands({ ctx, store, log: () => {} });
  const invocation = { rawInput: "status", agent: { id: "a", session: { id: "s" } }, signal: new AbortController().signal };

  let result = await remote.handler(invocation);
  assert.equal(result.kind, "success");
  assert.match(result.text, /канал: недоступен 7 мин, попыток 2, последняя ошибка: fetch failed/);

  channel = { ...channel, down: false, downMinutes: 0, recoveredAt: 1_000, recoveredMinutesAgo: 4, recoveredDownMinutes: 7, recoveredRestarts: 2 };
  result = await remote.handler(invocation);
  assert.equal(result.kind, "success");
  assert.match(result.text, /канал: восстановлен 4 мин назад \(был недоступен 7 мин, попыток 2\)/);
});

test("091: панель отдаёт состояние серии канала, не протекая текстом ошибки", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "channel-panel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "state.json");
  const logFile = path.join(dir, "log.jsonl");
  const status = {
    down: true,
    downMinutes: 7,
    restartsInSeries: 2,
    failed: false,
    lastUpdateMinutes: 2,
    lastError: "/Users/secret/path fetch failed",
    recoveredAt: null,
    recoveredMinutesAgo: null,
    recoveredDownMinutes: null,
    recoveredRestarts: 0,
  };
  const snapshot = panelSnapshot({ stateFile, logFile, channelPresent: true, watchdog: status });
  assert.equal(snapshot.status.watchdog.down, true);
  assert.equal(snapshot.status.watchdog.downMinutes, 7);
  assert.equal(snapshot.status.watchdog.restartsInSeries, 2);
  assert.equal(JSON.stringify(snapshot.status).includes("secret"), false, "lastError и пути в панель не едут");

  const recovered = panelSnapshot({
    stateFile,
    logFile,
    channelPresent: true,
    watchdog: { ...status, down: false, downMinutes: 0, recoveredAt: 1_000, recoveredMinutesAgo: 4, recoveredDownMinutes: 7, recoveredRestarts: 2 },
  });
  assert.equal(recovered.status.watchdog.down, false);
  assert.equal(recovered.status.watchdog.recoveredMinutesAgo, 4);
  assert.equal(recovered.status.watchdog.recoveredDownMinutes, 7);
  assert.equal(recovered.status.watchdog.recoveredRestarts, 2);

  const service = new PanelService({ stateFile, logFile, settings: {}, channelPresent: true, now: () => 2_000, logger: () => {}, watchdog: () => status });
  const serviceSnapshot = await service.snapshot({});
  assert.equal(serviceSnapshot.status.watchdog.down, true);
  assert.equal(serviceSnapshot.status.watchdog.downMinutes, 7);
});

function loadClientInternals() {
  const source = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  let factory = null;
  const window = { __ModuleLoader__: { load: (spec) => { factory = spec.factory; } } };
  // eslint-disable-next-line no-new-func
  new Function("window", source)(window);
  const React = {
    createElement: () => null,
    useState: (initial) => [initial, () => {}],
    useCallback: (fn) => fn,
    useEffect: () => {},
  };
  return factory((name) => (name === "react" ? React : {}));
}

test("091: панель рисует «канал недоступен N мин» и «восстановлен N мин назад»", () => {
  const { statusLines } = loadClientInternals().__internals;
  const ru = { minutes: "{n} мин", minutesAgo: "{n} мин назад" };
  const t = (key) => ru[key] ?? key;

  const downLines = statusLines({ status: { channel: true, watchdog: { down: true, downMinutes: 5 } } }, t);
  const down = downLines.find((line) => line.key === "channel");
  assert.ok(down, "строка о канале есть");
  assert.equal(down.label, "channelDown", "во время серии — «канал недоступен»");
  assert.equal(down.value, "5 мин");

  const recoveredLines = statusLines({ status: { channel: true, watchdog: { down: false, recoveredMinutesAgo: 3 } } }, t);
  const recovered = recoveredLines.find((line) => line.key === "channelRecovered");
  assert.ok(recovered, "строка о восстановлении есть");
  assert.equal(recovered.label, "channelRecovered");
  assert.equal(recovered.value, "3 мин назад");
});
