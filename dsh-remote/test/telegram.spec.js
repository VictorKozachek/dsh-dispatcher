/**
 * Тесты Telegram-транспорта на фейковом `fetch`.
 *
 * Реального Bot API здесь нет: `fetch` инжектируется, время и `sleep` — тоже,
 * поэтому сценарий «вопрос → кнопка → ответ», 429, 409, дедуп и остановка цикла
 * проверяются быстро и без сети. Форма апдейтов — из отчёта
 * `docs/research/messengers.md` §1.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { apply } from "../lib/index.js";
import { createTelegramTransport, TelegramError } from "../lib/transport/telegram.js";
import { createAnswerer } from "../lib/answerer.js";
import { createRegistry } from "../lib/domain/registry.js";
import { checkTransport } from "../lib/transport/base.js";
import { telegramFeature } from "../lib/features/telegram.js";

const TOKEN = "123456:TEST-TOKEN";
const SHORT = "a1b2c3d4";

/** Микрозадачи + макрозадачи: цикл успевает обработать апдейт. */
async function settle(times = 3) {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function abortError() {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

/** Ответ «как от fetch»: `{status, body}`; хендлер может вернуть ошибку. */
function response(body, status = 200) {
  return { body, status };
}

/**
 * Обёртка над ожиданием с уважением к `signal`: без неё `stop()` не смог бы
 * дождаться цикла, ведь «зависший» опрос в тесте иначе не отменить.
 */
function withAbort(promise, signal) {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Фейковый `fetch`: маршруты по имени метода, журнал вызовов, отмена по `signal`. */
function fakeFetch(routes = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const method = url.split("/").pop();
    const payload = init.body === undefined ? {} : JSON.parse(init.body);
    const call = { method, payload, url };
    calls.push(call);
    const count = calls.filter((item) => item.method === method).length;
    const route = routes[method];
    const result = await withAbort(
      Promise.resolve(
        route === undefined
          ? response({ ok: true, result: { message_id: 100 + count, username: "test_bot" } })
          : route(call, count),
      ),
      init.signal,
    );
    if (result instanceof Error) throw result;
    const status = result.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() {
        return result.body ?? { ok: true, result: {} };
      },
    };
  };
  return { fetch, calls };
}

/**
 * Транспорт с фейковым API. `getUpdates` всегда «висит», пока тест не решит
 * ответить — так цикл не крутится вхолостую и тесты детерминированы.
 */
function setup({ routes = {}, caps, options = {} } = {}) {
  const sleeps = [];
  const logs = [];
  const polls = [];
  const offsets = [];
  const api = fakeFetch({
    sendMessage: (call, count) => response({ ok: true, result: { message_id: 100 + count } }),
    editMessageText: () => response({ ok: true, result: true }),
    editMessageReplyMarkup: () => response({ ok: true, result: true }),
    answerCallbackQuery: () => response({ ok: true, result: true }),
    getMe: () => response({ ok: true, result: { username: "test_bot", id: 42 } }),
    getUpdates: () => new Promise((resolve) => polls.push(resolve)),
    ...routes,
  });

  const transport = createTelegramTransport({
    token: TOKEN,
    chatId: 42,
    allowedUserIds: [7],
    fetch: api.fetch,
    jitter: () => 0,
    now: () => 1_000,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (message) => logs.push(message),
    persistOffset: (offset) => offsets.push(offset),
    ...(caps === undefined ? {} : { caps }),
    ...options,
  });

  // `calls` — журнал фейкового fetch: тесты смотрят именно на реальные вызовы.
  return { transport, api, calls: api.calls, sleeps, logs, polls, offsets };
}

/** Вопрос в том виде, в каком его отдаёт домен (задача 002). */
function question(overrides = {}) {
  return {
    shortId: SHORT,
    title: "Деплой",
    body: "Продолжать деплой?",
    options: [{ id: "o1", label: "Да" }, { id: "o2", label: "Нет" }],
    ...overrides,
  };
}

/** Апдейт с нажатой кнопкой. */
function callbackUpdate({ updateId = 10, data = `q:${SHORT}:o1`, from = 7, chat = 42 } = {}) {
  return {
    update_id: updateId,
    callback_query: { id: `cb${updateId}`, from: { id: from }, message: { chat: { id: chat } }, data },
  };
}

/** Апдейт со свободным текстом. */
function textUpdate({ updateId = 11, text = "свой ответ", from = 7, chat = 42, replyTo } = {}) {
  return {
    update_id: updateId,
    message: {
      from: { id: from },
      chat: { id: chat },
      text,
      ...(replyTo === undefined ? {} : { reply_to_message: { message_id: replyTo } }),
    },
  };
}

test("транспорт соответствует контракту 003", () => {
  const { transport } = setup();
  assert.deepEqual(checkTransport(transport), { ok: true, missing: [] });
  assert.equal(transport.id, "telegram");
  assert.equal(transport.caps.maxText, 4096);
});

test("без токена или chatId транспорт не создаётся", () => {
  assert.throws(() => createTelegramTransport({ chatId: 42 }), /токен/);
  assert.throws(() => createTelegramTransport({ token: TOKEN }), /chatId/);
});

test("отправка вопроса: HTML, кнопки по одной в ряд, callback_data из хелперов", async () => {
  const { transport, calls } = setup();
  const sent = await transport.sendQuestion(question({ body: "a < b & c" }));

  const send = calls.find((call) => call.method === "sendMessage");
  assert.equal(send.payload.chat_id, 42);
  assert.equal(send.payload.parse_mode, "HTML");
  assert.match(send.payload.text, /a &lt; b &amp; c/, "HTML экранируется целиком");
  assert.match(send.payload.text, /Деплой/, "заголовок вопроса в тексте");
  assert.match(send.payload.text, /▸/, "шапка «откуда» из present (006)");
  assert.deepEqual(send.payload.reply_markup.inline_keyboard, [
    [{ text: "Да", callback_data: `q:${SHORT}:o1` }],
    [{ text: "Нет", callback_data: `q:${SHORT}:o2` }],
    [{ text: "Другой ответ…", callback_data: `q:${SHORT}:free` }],
  ], "варианты по одному в ряд + свободный ответ последним");
  assert.equal(sent.messageId, 101);
});

test("длинный текст усечён под caps.maxText с маркером", async () => {
  const { transport, calls } = setup({ caps: { maxText: 80 } });
  await transport.sendQuestion(question({ title: "", body: "слово ".repeat(40).trim(), options: [{ id: "o1", label: "Да" }] }));

  const sends = calls.filter((call) => call.method === "sendMessage");
  assert.equal(sends.length, 1, "present (006) усекает, а не шлёт несколько сообщений");
  assert.ok(sends[0].payload.text.length <= 80, `длина ${sends[0].payload.text.length} > 80`);
  assert.match(sends[0].payload.text, /…обрезано/);
  assert.ok(sends[0].payload.reply_markup.inline_keyboard.length >= 1, "кнопки в том же сообщении");
});

test("полный цикл: вопрос → кнопка → ответ в onAnswer, «часики» погашены", async () => {
  const { transport, calls, polls } = setup();
  const received = [];
  transport.onAnswer((answer) => received.push(answer));

  await transport.sendQuestion(question());
  await transport.start();

  polls.shift()(response({ ok: true, result: [callbackUpdate()] }));
  await settle();

  const ack = calls.find((call) => call.method === "answerCallbackQuery");
  assert.equal(ack.payload.callback_query_id, "cb10");
  assert.deepEqual(received, [{ shortId: SHORT, optionIds: ["o1"], answeredBy: "7" }]);
  await transport.stop();
});

test("свободный текст на reply: ответ уходит с текстом", async () => {
  const { transport, polls } = setup();
  const received = [];
  transport.onAnswer((answer) => received.push(answer));

  const sent = await transport.sendQuestion(question());
  await transport.start();

  polls.shift()(response({ ok: true, result: [textUpdate({ replyTo: sent.messageId })] }));
  await settle();

  assert.deepEqual(received, [{ shortId: SHORT, text: "свой ответ", answeredBy: "7" }]);
  await transport.stop();
});

test("свободный текст без reply и без единственного вопроса — игнор", async () => {
  const { transport, logs, polls } = setup();
  const received = [];
  transport.onAnswer((answer) => received.push(answer));

  await transport.sendQuestion(question({ shortId: "aaaa1111" }));
  await transport.sendQuestion(question({ shortId: "bbbb2222" }));
  await transport.start();

  polls.shift()(response({ ok: true, result: [textUpdate({ text: "непонятно куда" })] }));
  await settle();

  assert.deepEqual(received, []);
  assert.match(logs.join("\n"), /свободный текст без открытого вопроса/);
  await transport.stop();
});

test("allowlist: чужой from.id и чужой чат игнорируются", async () => {
  const { transport, logs, polls } = setup();
  const received = [];
  transport.onAnswer((answer) => received.push(answer));
  await transport.sendQuestion(question());
  await transport.start();

  polls.shift()(response({
    ok: true,
    result: [
      callbackUpdate({ updateId: 20, from: 99 }),
      callbackUpdate({ updateId: 21, chat: 999 }),
      textUpdate({ updateId: 22, from: 99 }),
    ],
  }));
  await settle();

  assert.deepEqual(received, []);
  assert.match(logs.join("\n"), /чужой апдейт/);
  await transport.stop();
});

test("дедуп: повторный update_id не даёт второго ответа, offset растёт", async () => {
  const { transport, polls, offsets } = setup();
  const received = [];
  transport.onAnswer((answer) => received.push(answer));
  await transport.sendQuestion(question());
  await transport.start();

  polls.shift()(response({ ok: true, result: [callbackUpdate({ updateId: 10 })] }));
  await settle(4);
  polls.shift()(response({ ok: true, result: [callbackUpdate({ updateId: 10 })] }));
  await settle(4);

  assert.equal(received.length, 1, "второй раз тот же апдейт проигнорирован");
  assert.equal(transport.lastUpdateId, 10);
  assert.equal(transport.offset, 11);
  assert.deepEqual(offsets, [11], "offset сохранён для рестарта");
  await transport.stop();
});

test("offset из хранилища продолжает нумерацию после рестарта", async () => {
  const { transport, calls, polls } = setup({ options: { loadOffset: () => 50 } });
  await transport.sendQuestion(question());
  await transport.start();
  await settle();

  const firstPoll = calls.find((call) => call.method === "getUpdates");
  assert.equal(firstPoll.payload.offset, 50, "продолжаем с сохранённого offset");
  assert.deepEqual(firstPoll.payload.allowed_updates, ["message", "callback_query"]);
  assert.ok(firstPoll.payload.timeout >= 25 && firstPoll.payload.timeout <= 50);

  polls.shift()(response({ ok: true, result: [] }));
  await settle();
  await transport.stop();
});

test("429: ждём retry_after и повторяем запрос", async () => {
  let attempts = 0;
  const { transport, sleeps, polls } = setup({
    routes: {
      getUpdates: () => {
        attempts += 1;
        if (attempts === 1) {
          return response({ ok: false, description: "Too Many Requests", parameters: { retry_after: 2 } }, 429);
        }
        return new Promise((resolve) => polls.push(resolve));
      },
    },
  });
  const received = [];
  transport.onAnswer((answer) => received.push(answer));
  await transport.sendQuestion(question());
  await transport.start();
  await settle();

  assert.deepEqual(sleeps, [2000], "ждём ровно retry_after (+джиттер 0)");
  assert.equal(attempts, 2, "запрос повторён");

  polls.shift()(response({ ok: true, result: [callbackUpdate({ updateId: 30 })] }));
  await settle();
  assert.equal(received.length, 1);
  await transport.stop();
});

test("сетевая ошибка: backoff, затем успешный опрос", async () => {
  let attempts = 0;
  const { transport, sleeps, polls } = setup({
    routes: {
      getUpdates: () => {
        attempts += 1;
        if (attempts === 1) throw new TypeError("fetch failed");
        return new Promise((resolve) => polls.push(resolve));
      },
    },
  });
  await transport.start();
  await settle();

  assert.equal(attempts, 2, "сеть повторили");
  assert.deepEqual(sleeps, [500], "первый backoff — 500 мс");

  polls.shift()(response({ ok: true, result: [] }));
  await settle();
  await transport.stop();
});

test("409 Conflict: внятная ошибка «второй поллер» и остановка цикла", async () => {
  const { transport, logs } = setup({
    routes: {
      getUpdates: () => response(
        { ok: false, description: "Conflict: terminated by other getUpdates request" },
        409,
      ),
    },
  });
  await transport.start();
  await settle();

  assert.ok(transport.lastError instanceof TelegramError);
  assert.equal(transport.lastError.code, 409);
  assert.match(transport.lastError.message, /второй поллер/i);
  assert.equal(transport.polling, false, "цикл остановлен, повторять бессмысленно");
  assert.match(logs.join("\n"), /409/);

  await transport.stop();
});

test("stop() останавливает цикл, даже если опрос висит", async () => {
  const { transport, api } = setup();
  await transport.start();
  await settle();
  const before = api.calls.length;

  await transport.stop();
  await settle();

  assert.equal(transport.polling, false);
  assert.equal(api.calls.length, before, "после stop новых запросов нет");
});

test("closeQuestion: правка текста, кнопки сняты", async () => {
  const { transport, calls } = setup();
  const sent = await transport.sendQuestion(question());

  await transport.closeQuestion(question(), "Да");

  const edit = calls.find((call) => call.method === "editMessageText");
  assert.equal(edit.payload.chat_id, 42);
  assert.equal(edit.payload.message_id, sent.messageId);
  assert.match(edit.payload.text, /✅ <b>Отвечено<\/b>: Да/);
  assert.deepEqual(edit.payload.reply_markup, { inline_keyboard: [] });
});

test("071: closeQuestion answered-in-gui даёт ровно «✅ Отвечено в GUI»", async () => {
  const { transport, calls } = setup();
  await transport.sendQuestion(question());
  await transport.closeQuestion(question(), "answered-in-gui");
  const edit = calls.find((call) => call.method === "editMessageText");
  assert.match(edit.payload.text, /✅ <b>Отвечено в GUI<\/b>/);
  assert.doesNotMatch(edit.payload.text, /answered-in-gui/);
});

test("073: closeQuestion answered-in-messenger даёт текст «передано в сессию»", async () => {
  const { transport, calls } = setup();
  await transport.sendQuestion(question());
  await transport.closeQuestion(question(), "answered-in-messenger");
  const edit = calls.find((call) => call.method === "editMessageText");
  assert.match(edit.payload.text, /✅ <b>Отвечено \(передано в сессию\)<\/b>/);
});

test("closeQuestion без текста — editMessageReplyMarkup", async () => {
  const { transport, calls } = setup();
  await transport.sendQuestion(question());
  await transport.closeQuestion(question(), "   ");

  assert.ok(calls.some((call) => call.method === "editMessageReplyMarkup"));
  assert.equal(calls.some((call) => call.method === "editMessageText"), false);
});

test("служебная причина закрытия не выдаётся за ответ человека", async () => {
  const { transport, calls } = setup();
  await transport.sendQuestion(question());

  await transport.closeQuestion(question(), "aborted");

  const edit = calls.find((call) => call.method === "editMessageText");
  assert.ok(edit, "сообщение правится текстом «снят»");
  assert.match(edit.payload.text, /⌛ вопрос снят/i);
  assert.deepEqual(edit.payload.reply_markup, { inline_keyboard: [] });
});

test("ошибка правки не ломает ответ", async () => {
  const { transport, logs } = setup({
    routes: {
      editMessageText: () => response({ ok: false, description: "message can't be edited" }, 400),
    },
  });
  await transport.sendQuestion(question());

  await assert.doesNotReject(() => transport.closeQuestion(question(), "Да"));
  assert.match(logs.join("\n"), /правку сообщения/);
});

test("healthCheck: getMe и состояние цикла", async () => {
  const { transport, polls } = setup();
  await transport.start();
  polls.shift()(response({ ok: true, result: [callbackUpdate({ updateId: 77 })] }));
  await settle();

  const health = await transport.healthCheck();
  assert.equal(health.ok, true);
  assert.match(health.detail, /@test_bot/);
  assert.equal(health.polling, true);
  assert.equal(health.lastUpdateId, 77);
  assert.equal(health.chatId, "42");

  await transport.stop();
});

test("healthCheck не пропускает токен в текст ошибки", async () => {
  const { transport } = setup({
    routes: {
      getMe: () => new TypeError(`connect ECONNREFUSED for ${TOKEN}`),
    },
  });

  const health = await transport.healthCheck();
  assert.equal(health.ok, false);
  assert.equal(health.detail.includes(TOKEN), false, "токен вырезан");
  assert.match(health.detail, /<token>/);
});

test("чужой или битый callback_data игнорируется", async () => {
  const { transport, logs, polls } = setup();
  const received = [];
  transport.onAnswer((answer) => received.push(answer));
  await transport.sendQuestion(question());
  await transport.start();

  polls.shift()(response({ ok: true, result: [callbackUpdate({ updateId: 40, data: "чужое:1:2" })] }));
  await settle();

  assert.deepEqual(received, []);
  assert.match(logs.join("\n"), /callback_data не разобрал/);
  await transport.stop();
});

test("повторный start не поднимает второй цикл", async () => {
  const { transport, calls } = setup();
  await transport.start();
  await transport.start();
  await settle();

  assert.equal(calls.filter((call) => call.method === "getUpdates").length, 1);
  await transport.stop();
});

test("отписка onAnswer прекращает доставку", async () => {
  const { transport, polls } = setup();
  const received = [];
  const off = transport.onAnswer((answer) => received.push(answer));
  await transport.sendQuestion(question());
  await transport.start();

  off();
  polls.shift()(response({ ok: true, result: [callbackUpdate({ updateId: 60 })] }));
  await settle();

  assert.deepEqual(received, []);
  await transport.stop();
});

// --- фича: старт/стоп по состоянию -----------------------------------------

/** `deps` каркаса (задача 001): логгер, `get`, `onDispose`. */
function fakeDeps({ services = {} } = {}) {
  const logs = [];
  const disposers = [];
  return {
    logs,
    disposers,
    deps: {
      logger: {
        debug: (message) => logs.push(`debug: ${message}`),
        info: (message) => logs.push(`info: ${message}`),
        warn: (message) => logs.push(`warn: ${message}`),
        error: (message) => logs.push(`error: ${message}`),
      },
      get: (name) => (Object.hasOwn(services, name) ? services[name] : null),
      onDispose: (disposer) => disposers.push(disposer),
    },
  };
}

test("плагин: async apply -> remoteTransport -> answerer подписан (needs не пропущен)", async (t) => {
  const polls = [];
  const provided = [];
  const effects = [];
  const hooks = new Map();

  let disposedFlag = false;
  const fetchImpl = async (url, init = {}) => {
    const method = url.split("/").pop();
    if (method === "getUpdates") {
      return new Promise((resolve, reject) => {
        polls.push(resolve);
        init.signal?.addEventListener?.("abort", () => reject(abortError()), { once: true });
      });
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, result: { message_id: 100, username: "test_bot" } };
      },
    };
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  // Как cordis: `provide` делает сервис видимым для `ctx.get` (иначе answerer
  // со своим `needs: [remoteTransport]` его не увидит).
  const services = new Map();
  const ctx = {
    provide: (name, service) => {
      services.set(name, service);
      provided.push({ name, service });
    },
    on: (event, handler, options) => {
      const list = hooks.get(event) ?? [];
      if (options?.prepend === true) list.unshift({ handler, options });
      else list.push({ handler, options });
      hooks.set(event, list);
      return () => {};
    },
    effect: (execute) => {
      const disposable = execute();
      effects.push(disposable);
      return () => disposable?.();
    },
    get: (name) => {
      if (name === "credentials") {
        // Асинхронный CredentialProvider: resolve ждёт и только потом отдаёт значение.
        return {
          resolve: async () => ({ value: "123456:TEST-TOKEN", source: "file" }),
        };
      }
      return services.get(name) ?? null;
    },
    logger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
  };

  // Состояние и журнал — во временном каталоге: тест не должен трогать ~/.dsh.
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-remote-plugin-"));
  const previousState = process.env.DSH_REMOTE_STATE;
  process.env.DSH_REMOTE_STATE = path.join(stateDir, "state.json");
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    if (previousState === undefined) delete process.env.DSH_REMOTE_STATE;
    else process.env.DSH_REMOTE_STATE = previousState;
  });

  await apply(ctx, {
    telegram: { tokenRef: "tg", chatId: 42, allowedUserIds: [7], pollTimeoutSec: 25 },
  });

  // Команды (005) регистрируют фасад и состояние, reliability (008) и панель (009) — свои сервисы.
  const transportEntries = provided.filter((entry) => entry.name === "remoteTransport");
  assert.equal(transportEntries.length, 1, "транспорт зарегистрирован ровно один раз");
  assert.ok(provided.some((entry) => entry.name === "remoteStore"), "состояние зарегистрировано как сервис");
  assert.ok(provided.some((entry) => entry.name === "remoteReliability"), "устойчивость зарегистрирована");
  assert.ok(provided.some((entry) => entry.name === "remotePanel"), "панель зарегистрирована рядом");
  const facade = transportEntries[0].service;
  assert.equal(facade.current?.polling, true, "поллинг запущен после async-привязки");
  const transport = facade.current;

  // Главное: ответчик не пропущен — его needs увидел сервис, подписка встала.
  const listeners = hooks.get("user-questions/request") ?? [];
  assert.equal(listeners.length, 1, "answerer подписался после появления remoteTransport");
  assert.equal(listeners[0].options?.prepend, true, "и стоит первым");

  for (const effect of effects) effect?.();
  await settle(4);
  assert.equal(transport.polling, false, "выгрузка плагина останавливает поллинг");
  assert.equal(disposedFlag, false);
});

test("фича telegram заявляет имя и не требует сервисов", () => {
  assert.equal(telegramFeature.name, "telegram");
  assert.deepEqual(telegramFeature.needs, []);
  assert.equal(typeof telegramFeature.apply, "function");
});

test("выгрузка во время credentials.resolve: поллинг не поднимается", async () => {
  let releaseResolve;
  const provided = [];
  const ctx = {
    provide: (name, service) => provided.push({ name, service }),
    get: (name) => (name === "credentials"
      ? {
        resolve: () => new Promise((resolve) => {
          releaseResolve = resolve;
        }),
      }
      : null),
  };
  const { deps, disposers } = fakeDeps();

  const pending = telegramFeature.apply(
    ctx,
    { telegram: { tokenRef: "tg", chatId: 42, allowedUserIds: [7] } },
    deps,
  );
  await settle(2);

  // Плагин выгружают, пока резолв токена висит.
  for (const dispose of disposers) dispose();
  releaseResolve({ value: "123456:TEST-TOKEN", source: "file" });
  await pending;

  assert.deepEqual(provided, [], "сервис не регистрируется после выгрузки");
});

test("фича telegram без привязки спит: ни транспорта, ни сети, ни сервиса", () => {
  const ctx = {
    provide: () => assert.fail("без привязки сервис не регистрируется"),
  };
  const { deps, logs, disposers } = fakeDeps();

  assert.doesNotThrow(() => telegramFeature.apply(ctx, {}, deps));

  assert.match(logs.join("\n"), /привязки нет/);
  assert.equal(disposers.length, 1, "только флаг выгрузки — транспорт не создавался");
});

test("фича telegram без токена в credentials спит с предупреждением", async () => {
  const ctx = {
    provide: () => assert.fail("без токена сервис не регистрируется"),
    get: (name) => (name === "credentials" ? { resolve: async () => undefined } : null),
  };
  const { deps, logs, disposers } = fakeDeps();

  await telegramFeature.apply(ctx, { telegram: { tokenRef: "tg", chatId: 42 } }, deps);

  assert.match(logs.join("\n"), /токена нет в ctx.credentials/);
  assert.equal(disposers.length, 1, "только флаг выгрузки — транспорт не создавался");
});

test("фича telegram без chatId спит с предупреждением", async () => {
  const ctx = {
    provide: () => assert.fail("без chatId сервис не регистрируется"),
    get: (name) => (name === "credentials" ? { resolve: async () => ({ value: "123456:TEST-TOKEN", source: "file" }) } : null),
  };
  const { deps, logs } = fakeDeps();

  await telegramFeature.apply(ctx, { telegram: { tokenRef: "tg" } }, deps);

  assert.match(logs.join("\n"), /нет chatId/);
});

// --- регрессии по ревью 004 -------------------------------------------------

/** Элемент `AskUserQuestionItem` для ответчика (задача 002). */
function askItem(overrides = {}) {
  return {
    id: "q1",
    question: "Продолжать деплой?",
    options: [{ label: "Да" }, { label: "Нет" }],
    ...overrides,
  };
}

/** HTML-строка валидна для Telegram: сущности целые, теги сбалансированы. */
function assertValidHtml(text, limit) {
  assert.ok(text.length <= limit, `сообщение длиннее ${limit}: ${JSON.stringify(text)}`);
  assert.equal(/&(?!(amp|lt|gt);)/.test(text), false, `оборванная сущность: ${JSON.stringify(text)}`);
  const open = (text.match(/<(b|i)>/g) ?? []).length;
  const close = (text.match(/<\/(b|i)>/g) ?? []).length;
  assert.equal(open, close, `теги не сбалансированы: ${JSON.stringify(text)}`);
}

test("HTML-спецсимволы экранируются целиком, сущности не рвутся", async () => {
  const { transport, calls } = setup({ caps: { maxText: 400 } });

  await transport.sendQuestion({
    shortId: SHORT,
    title: "Заголовок с < > &",
    body: "xxxxxxxxxxxxxxxxxx&xxxxxxxxxxxxxxxxxx",
    detail: "хвост & < >",
    options: [{ id: "o1", label: "Да" }],
  });

  const sends = calls.filter((call) => call.method === "sendMessage");
  assert.equal(sends.length, 1);
  assertValidHtml(sends[0].payload.text, 400);
  assert.match(sends[0].payload.text, /Заголовок с &lt; &gt; &amp;/);
  assert.match(sends[0].payload.text, /хвост &amp; &lt; &gt;/, "detail тоже экранирован");
});

test("полный цикл: ответчик + telegram — ответ правит сообщение и снимает кнопки", async () => {
  const { transport, calls, polls } = setup();
  const registry = createRegistry({ readState: () => ({ global: true }) });
  const answerer = createAnswerer({ transport, registry, log: () => {}, now: () => 1_000 });
  answerer.attach({ on: () => () => {}, get: () => null });

  const pending = answerer.handler(
    { questions: [askItem()], agent: { id: "s1" } },
    () => assert.fail("next() звать нельзя: вопрос забрали"),
  );
  await settle();
  await transport.start();
  // shortId вопроса генерирует домен, поэтому берём его из отправленного сообщения.
  const [sentShortId] = transport.messages.keys();
  polls.shift()(response({ ok: true, result: [callbackUpdate({ updateId: 90, data: `q:${sentShortId}:o1` })] }));

  const result = await pending;
  await settle(4);

  assert.deepEqual(result, { answers: [{ id: "q1", selected: ["Да"] }] });
  const edit = calls.find((call) => call.method === "editMessageText");
  assert.ok(edit, "сообщение правится на «Отвечено»");
  assert.match(edit.payload.text, /✅ <b>Отвечено<\/b>: Да/);
  assert.deepEqual(edit.payload.reply_markup, { inline_keyboard: [] }, "кнопки сняты");
  assert.equal(transport.messages.has(sentShortId), false, "закрытая запись снята из карты");
  await transport.stop();
});

test("аборт во время отправки: сообщение закрывается после завершения sendMessage", async () => {
  let releaseSend;
  const { transport, calls } = setup({
    routes: {
      sendMessage: () => new Promise((resolve) => {
        releaseSend = resolve;
      }),
    },
  });
  const registry = createRegistry({ readState: () => ({ global: true }) });
  const answerer = createAnswerer({ transport, registry, log: () => {}, now: () => 1_000 });
  answerer.attach({ on: () => () => {}, get: () => null });

  const controller = new AbortController();
  const pending = answerer.handler(
    { questions: [askItem()], agent: { id: "s1" }, signal: controller.signal },
    () => assert.fail("next() звать нельзя"),
  );
  await settle();
  controller.abort();
  await assert.rejects(pending, (error) => error.name === "AbortError");

  assert.equal(calls.some((call) => call.method === "editMessageReplyMarkup"), false, "править пока нечего");
  // Запись заводится до отправки; shortId вопроса генерирует домен.
  const [shortId] = transport.messages.keys();
  assert.ok(shortId !== undefined, "запись ждёт завершения отправки");

  releaseSend(response({ ok: true, result: { message_id: 500 } }));
  await settle(6);

  const edit = calls.find((call) => call.method === "editMessageText");
  assert.ok(edit, "сообщение закрыто, когда отправка завершилась");
  assert.equal(edit.payload.message_id, 500);
  assert.match(edit.payload.text, /⌛ вопрос снят/i);
  assert.deepEqual(edit.payload.reply_markup, { inline_keyboard: [] }, "кнопки сняты");
  assert.equal(transport.messages.has(shortId), false, "открытых записей не осталось");
});

test("stop с открытым вопросом закрывает сообщение, а не оставляет кнопки", async () => {
  const { transport, calls } = setup();
  await transport.start();
  await settle();
  await transport.sendQuestion(question());

  await transport.stop();

  const edit = calls.find((call) => call.method === "editMessageReplyMarkup");
  assert.ok(edit, "сообщение закрыто при остановке");
  assert.deepEqual(edit.payload.reply_markup, { inline_keyboard: [] }, "кнопки сняты");
  assert.equal(transport.messages.size, 0, "записей не осталось");
});

test("вопрос из одних пробелов уходит заглушкой, а не молчанием", async () => {
  const { transport, calls } = setup();

  await transport.sendQuestion(question({ title: "", body: "   ", detail: "", options: [] }));

  const sends = calls.filter((call) => call.method === "sendMessage");
  assert.equal(sends.length, 1, "сообщение всё равно отправлено");
  assert.match(sends[0].payload.text, /\(пустой вопрос\)/);
});

test("зависшая правка сообщения не задерживает ответ сессии", async () => {
  const { transport, polls } = setup();
  let closeCalls = 0;
  const wrapper = {
    sendQuestion: (item) => transport.sendQuestion(item),
    closeQuestion: () => {
      closeCalls += 1;
      return new Promise(() => {
        /* правка «висит» — ответ не должен её ждать */
      });
    },
    onAnswer: (handler) => transport.onAnswer(handler),
  };
  const registry = createRegistry({ readState: () => ({ global: true }) });
  const answerer = createAnswerer({ transport: wrapper, registry, log: () => {}, now: () => 1_000 });
  answerer.attach({ on: () => () => {}, get: () => null });

  const pending = answerer.handler(
    { questions: [askItem()], agent: { id: "s1" } },
    () => assert.fail("next() звать нельзя"),
  );
  await settle();
  await transport.start();
  const [shortId] = transport.messages.keys();
  polls.shift()(response({ ok: true, result: [callbackUpdate({ updateId: 91, data: `q:${shortId}:o1` })] }));

  const result = await pending;

  assert.deepEqual(result.answers, [{ id: "q1", selected: ["Да"] }], "ответ пришёл, несмотря на зависшую правку");
  assert.equal(closeCalls, 1, "правку всё же попросили");
  await transport.stop();
});

test("end-to-end: ответчик кладёт шапку с задачей и ролью в сообщение", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-remote-e2e-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, ".kanban", "tasks"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".kanban", "tasks", "006.md"),
    '---\nid: "006"\nstatus: in-progress\nowner: session-e2e\n---\n',
  );

  const { transport, calls } = setup();
  const hooks = new Map();
  const ctx = {
    get: (name) => (name === "sessions" ? { get: () => ({ header: { cwd: dir, agentPreset: "worker" } }) } : null),
    on: (event, handler, options) => {
      hooks.set(event, (hooks.get(event) ?? []).concat([{ handler, options }]));
      return () => {};
    },
  };
  const registry = createRegistry({ readState: () => ({ global: true }) });
  const answerer = createAnswerer({ transport, registry, log: () => {}, now: () => 42 });
  answerer.attach(ctx);

  const controller = new AbortController();
  const pending = answerer.handler(
    {
      questions: [askItem({ options: [{ label: "Да" }] })],
      agent: { id: "session-e2e" },
      signal: controller.signal,
    },
    () => assert.fail("next() звать нельзя"),
  );
  await settle();

  const send = calls.find((call) => call.method === "sendMessage");
  assert.match(send.payload.text, /▸ dsh-remote-e2e\S* · task 006 · worker · /, "шапка «откуда» с задачей и ролью");
  assert.deepEqual(
    send.payload.reply_markup.inline_keyboard.map((row) => row[0].text),
    ["Да", "Другой ответ…"],
    "вариант и свободный ответ",
  );

  // Завершаем ожидание, чтобы тест не оставлял висящий промис.
  controller.abort();
  await assert.rejects(pending, (error) => error.name === "AbortError");
});

test("фича telegram: config + токен в окружении без ctx.credentials", async (t) => {
  /** getUpdates висит, пока не отменят: транспорт должен подняться и не мешать тесту. */
  const hangingTelegramFetch = async (url, init = {}) => {
    const method = url.split("/").pop();
    if (method === "getUpdates") {
      return new Promise((resolve, reject) => {
        init.signal?.addEventListener?.("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        }, { once: true });
      });
    }
    return { ok: true, status: 200, async json() { return { ok: true, result: { message_id: 1, username: "test_bot" } }; } };
  };
  const tokenRef = "DSH_REMOTE_TEST_TOKEN";
  const previous = process.env[tokenRef];
  process.env[tokenRef] = "123456:TEST-TOKEN";
  t.after(() => {
    if (previous === undefined) delete process.env[tokenRef];
    else process.env[tokenRef] = previous;
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = hangingTelegramFetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const provided = [];
  const ctx = {
    provide: (name, service) => provided.push({ name, service }),
    // ctx.credentials нет вовсе — токен должен прийти из окружения.
    get: () => null,
  };
  const { deps } = fakeDeps();

  await telegramFeature.apply(ctx, { telegram: { tokenRef, chatId: 42, allowedUserIds: [7] } }, deps);

  const entry = provided.find((item) => item.name === "remoteTransport");
  assert.ok(entry, "транспорт поднят из env-fallback");
  assert.equal(entry.service.polling, true);
  await entry.service.stop();
});

test("вопрос без вариантов: быстрые ответы кнопками вместо force_reply", async (t) => {
  const { transport, calls } = setup();
  t.after(() => transport.stop());

  await transport.sendQuestion({ shortId: "a1b2c3d4", body: "Продолжать?", options: [], allowFreeText: true });

  const send = calls.find((call) => call.method === "sendMessage");
  assert.equal(send.payload.reply_markup.force_reply, undefined, "кнопки и force_reply не конфликтуют");
  const quick = send.payload.reply_markup.inline_keyboard.flat();
  assert.deepEqual(quick.map((button) => button.text), ["Да", "Нет", "Отложить", "Решай сам"]);

  // Пустой конфиг quickReplies выключает кнопки — остаётся поле ввода.
  await transport.sendQuestion({ shortId: "c1b2c3d4", body: "Напиши слово", options: [], allowFreeText: true, quickReplies: [] });
  const free = calls.filter((call) => call.method === "sendMessage").at(-1);
  assert.deepEqual(
    free.payload.reply_markup,
    { force_reply: true, input_field_placeholder: "Ответьте текстом…", selective: true },
    "без набора — запрос ввода",
  );

  // Вопрос с вариантами — по-прежнему кнопки, без force_reply.
  await transport.sendQuestion({ shortId: "b1b2c3d4", body: "Выбери", options: [{ id: "o1", label: "Да" }] });
  const withButtons = calls.filter((call) => call.method === "sendMessage").at(-1);
  assert.ok(withButtons.payload.reply_markup.inline_keyboard.length > 0, "варианты — кнопками");
  assert.equal(withButtons.payload.reply_markup.force_reply, undefined, "force_reply только для свободного ответа");
});

test("055: Telegram по-прежнему режет текст по 4096", async () => {
  const { transport, calls } = setup();
  await transport.sendQuestion(question({ body: "y".repeat(5000), options: [], allowFreeText: false }));
  const send = calls.find((call) => call.method === "sendMessage");
  assert.ok(send, "sendMessage ушёл");
  assert.ok(send.payload.text.length <= 4096, `длина ${send.payload.text.length}`);
});

test("085: rejectUnknown отвечает на callback и не правит текст человека", async () => {
  const { transport, calls } = setup();
  assert.equal(await transport.rejectUnknown({ callbackId: "cb-1", chatId: 42, text: "Этот вопрос уже снят" }), true);
  const answer = calls.filter((call) => call.method === "answerCallbackQuery").at(-1);
  assert.equal(answer.payload.callback_query_id, "cb-1");
  assert.match(answer.payload.text, /уже снят/);

  assert.equal(await transport.rejectUnknown({ chatId: 42, messageId: 77, text: "Этот вопрос уже снят", userText: "мой ответ" }), true);
  const sent = calls.filter((call) => call.method === "sendMessage").at(-1);
  assert.match(sent.payload.text, /уже снят/);
  assert.equal(calls.some((call) => call.method === "editMessageText" && call.payload.message_id === 77), false, "чужое сообщение не правим");
});

test("089: клик по неизвестному shortId доходит до ответчика с метаданными", async () => {
  const { transport, polls } = setup();
  const received = [];
  transport.onAnswer((answer) => received.push(answer));
  await transport.start();
  polls.shift()(response({ ok: true, result: [callbackUpdate({ data: "q:deadbeef:o1" })] }));
  await settle();
  assert.equal(received.length, 1);
  assert.equal(received[0].shortId, "deadbeef");
  assert.equal(received[0].callbackId, "cb10");
  assert.equal(received[0].chatId, 42);
  await transport.stop();
});

/** Журнал без файла: только события, как их видит ответчик. */
function hintJournal() {
  const events = [];
  return { events, record: (event, fields = {}) => { events.push({ event, ...fields }); return true; } };
}

test("089: Telegram — клик по неизвестному shortId: подсказка и answer.rejected", async () => {
  const { transport, calls, polls } = setup();
  const journal = hintJournal();
  const answerer = createAnswerer({
    transport,
    registry: createRegistry({ readState: () => ({ global: true }) }),
    journal,
    log: () => {},
  });
  answerer.attach({ on: () => () => {}, get: () => null });
  await transport.start();
  polls.shift()(response({ ok: true, result: [callbackUpdate({ updateId: 200, data: "q:deadbeef:o1" })] }));
  await settle(6);

  const hint = calls.filter((call) => call.method === "answerCallbackQuery").at(-1);
  assert.ok(hint, "подсказка отправлена в callback");
  assert.match(hint.payload.text, /уже снят/i);
  const rejected = journal.events.find((item) => item.event === "answer.rejected");
  assert.ok(rejected, "answer.rejected записан");
  assert.equal(rejected.detail.reason, "unknown");
  assert.equal(rejected.transport, "telegram");
  const unmatched = journal.events.find((item) => item.event === "answer.unmatched");
  assert.equal(unmatched.detail.reason, "shortId");
  await transport.stop();
});

test("089: Telegram — повторный клик по тому же вопросу не спамит подсказкой", async () => {
  const { transport, calls, polls } = setup();
  const journal = hintJournal();
  const answerer = createAnswerer({
    transport,
    registry: createRegistry({ readState: () => ({ global: true }) }),
    journal,
    log: () => {},
  });
  answerer.attach({ on: () => () => {}, get: () => null });
  await transport.start();
  polls.shift()(response({
    ok: true,
    result: [
      callbackUpdate({ updateId: 201, data: "q:deadbeef:o1" }),
      callbackUpdate({ updateId: 202, data: "q:deadbeef:o1" }),
    ],
  }));
  await settle(6);

  const hints = calls.filter((call) => call.method === "answerCallbackQuery" && /уже снят/i.test(call.payload.text ?? ""));
  assert.equal(hints.length, 1, "подсказка одна на вопрос, хотя кликов два");
  assert.equal(journal.events.filter((item) => item.event === "answer.rejected").length, 1);
  await transport.stop();
});

test("089: Telegram — текст реплаем на снятый вопрос: подсказка в чат и answer.rejected", async () => {
  const { transport, calls, polls } = setup();
  const journal = hintJournal();
  const answerer = createAnswerer({
    transport,
    registry: createRegistry({ readState: () => ({ global: true }) }),
    journal,
    log: () => {},
  });
  answerer.attach({ on: () => () => {}, get: () => null });
  await transport.start();
  polls.shift()(response({
    ok: true,
    result: [textUpdate({ updateId: 203, text: "мой поздний ответ", replyTo: 999 })],
  }));
  await settle(6);

  const hint = calls.filter((call) => call.method === "sendMessage").at(-1);
  assert.ok(hint, "подсказка отправлена в чат");
  assert.match(hint.payload.text, /уже снят/i);
  assert.equal(hint.payload.chat_id, 42);
  const rejected = journal.events.find((item) => item.event === "answer.rejected");
  assert.ok(rejected, "answer.rejected записан");
  assert.equal(rejected.detail.reason, "unknown");
  assert.equal(rejected.transport, "telegram");
  await transport.stop();
});
