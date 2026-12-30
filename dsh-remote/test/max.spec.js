/**
 * Тесты MAX-транспорта: только фейковый `fetch`, без сети и реальных задержек.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { checkTransport } from "../lib/transport/base.js";
import { MAX_CAPS, createMaxTransport, findPairingUpdate, maxApiRequest, maxPollForCode } from "../lib/transport/max.js";
import { createAnswerer } from "../lib/answerer.js";
import { createRegistry } from "../lib/domain/registry.js";

const TOKEN = "max-test-token";

/** Ответ MAX API. */
function response(body, status = 200) {
  return {
    ok: status < 400,
    status,
    async json() {
      return body;
    },
  };
}

/**
 * Фейковый fetch по маршрутам `"METHOD /path"`.
 *
 * `getUpdates` по умолчанию после первой пачки «висит», пока не отменят через
 * signal: так поллинг не крутится вхолостую и тест успевает проверить эффекты.
 */
function fakeFetch(routes = {}) {
  const calls = [];
  let firstUpdates = true;
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const method = init.method ?? "GET";
    const key = `${method} ${parsed.pathname}`;
    calls.push({ key, url: parsed, init, body: init.body === undefined ? null : JSON.parse(init.body) });
    if (parsed.pathname === "/updates") {
      if (firstUpdates && Array.isArray(routes.updates)) {
        firstUpdates = false;
        const batch = routes.updates;
        routes.updates = null;
        return response({ updates: batch, marker: 101 });
      }
      return new Promise((resolve, reject) => {
        init.signal?.addEventListener?.("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        }, { once: true });
      });
    }
    const handler = routes[key] ?? routes[parsed.pathname];
    if (typeof handler === "function") return handler(parsed, init);
    return response({ ok: true, message: { body: { mid: "mid.1" } } });
  };
  return { fetch: fetchImpl, calls };
}

/** Дать транспорту обработать пачку обновлений. */
const settle = async (times = 6) => {
  for (let index = 0; index < times; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

function question(overrides = {}) {
  return {
    shortId: "a1b2c3d4",
    title: "Деплой",
    body: "Продолжать деплой?",
    options: [
      { id: "o1", label: "Да" },
      { id: "o2", label: "Нет" },
    ],
    ...overrides,
  };
}

function setup(t, overrides = {}) {
  const clock = { value: 0 };
  const sleeps = [];
  const { fetch, calls } = fakeFetch(overrides.routes);
  const transport = createMaxTransport({
    token: TOKEN,
    chatId: 42,
    allowedUserIds: [7],
    fetch,
    now: () => clock.value,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.value += ms;
    },
    jitter: (ms) => ms,
    log: () => {},
    ...overrides.options,
  });
  t.after(() => {
    void transport.stop?.();
  });
  return { transport, calls, clock, sleeps };
}

test("checkTransport проходит; caps соответствуют MAX", () => {
  const { transport } = setup(test, { options: { caps: undefined } });
  assert.deepEqual(checkTransport(transport), { ok: true, missing: [] });
  assert.equal(transport.id, "max");
  assert.equal(transport.caps.maxText, 4000);
  assert.equal(transport.caps.maxOptions, MAX_CAPS.maxOptions);
  assert.equal(transport.caps.inlineButtons, true);
});

test("sendQuestion: POST /messages с кнопками по одной в ряд и payload q:<short>:<option>", async (t) => {
  const { transport, calls } = setup(t);

  const sent = await transport.sendQuestion(question());

  const call = calls.find((item) => item.key === "POST /messages");
  assert.ok(call, "запрос ушёл");
  assert.equal(call.init.headers.authorization, TOKEN, "токен в заголовке, не в query");
  assert.equal(call.url.searchParams.get("chat_id"), "42");
  assert.equal(call.body.format, "html");
  assert.match(call.body.text, /Деплой/);
  assert.deepEqual(call.body.attachments[0].payload.buttons.map((row) => row[0].payload), [
    "q:a1b2c3d4:o1",
    "q:a1b2c3d4:o2",
    "q:a1b2c3d4:free",
  ]);
  assert.equal(sent.messageId, "mid.1");
});

test("sendQuestion: текст усечён под 4000 и экранирован", async (t) => {
  const { transport, calls } = setup(t);

  await transport.sendQuestion(question({ body: "a & b < c ".repeat(600) }));

  const call = calls.find((item) => item.key === "POST /messages");
  assert.ok(call.body.text.length <= 4000, `длина ${call.body.text.length}`);
  assert.match(call.body.text, /…/, "текст обрезан маркером");
  assert.match(call.body.text, /&amp;/);
  assert.equal(call.body.text.includes("a & b < c"), false, "спецсимволы экранированы");
  assert.equal(/&[a-z]*$/.test(call.body.text), false, "сущность не разорвана");
});

test("sendQuestion: длинный code fence не рвёт <pre> и caps.maxText", async (t) => {
  const { transport, calls } = setup(t);
  const body = `\`\`\`js\n${"A".repeat(3990)}\n\`\`\``;

  await transport.sendQuestion(question({ body, options: [], allowFreeText: true }));

  const call = calls.find((item) => item.key === "POST /messages");
  const text = call.body.text;
  assert.ok(text.length <= 4000, `длина ${text.length}`);
  assert.equal((text.match(/<pre>/g) ?? []).length, (text.match(/<\/pre>/g) ?? []).length, "<pre> закрыт");
  assert.equal((text.match(/<code>/g) ?? []).length, (text.match(/<\/code>/g) ?? []).length, "<code> закрыт");
  assert.match(text, /…/, "маркер усечения на месте");
  assert.match(text, /Ответьте текстом/i, "подсказка не обрезана");
  assert.ok(text.lastIndexOf("</pre>") < text.lastIndexOf("ответьте текстом"), "подсказка вне <pre>");
  assert.equal(text.includes("A".repeat(3990)), false, "тело усечено");
});

test("нажатие кнопки: message_callback -> /answers и один ответ подписчику", async (t) => {
  const updates = [{
    type: "message_callback",
    timestamp: 1000,
    callback: { callback_id: "cb1", payload: "q:a1b2c3d4:o2", user: { user_id: 7 }, chat: { chat_id: 42 } },
  }];
  const { transport, calls } = setup(t, { routes: { updates } });

  await transport.sendQuestion(question());
  const answers = [];
  transport.onAnswer((answer) => answers.push(answer));
  await transport.start();
  await settle();
  await transport.stop();

  assert.deepEqual(answers, [{ shortId: "a1b2c3d4", optionIds: ["o2"], answeredBy: "7" }]);
  const call = calls.find((item) => item.key === "POST /answers");
  assert.ok(call, "нажатие подтверждено одним запросом");
  assert.equal(call.url.searchParams.get("callback_id"), "cb1");
  // Документация MAX: тело /answers — NewMessageBody в поле `message`.
  assert.match(call.body.message.text, /✅ Отвечено: Нет/);
  assert.equal(call.body.message.format, "html");
  assert.deepEqual(call.body.message.attachments, []);
  assert.equal(call.body.text, undefined, "плоского text в теле нет");
});

test("061: «Другой ответ» не удаляет вопрос и просит текст", async (t) => {
  const updates = [
    {
      type: "message_callback",
      timestamp: 1000,
      callback: { callback_id: "cb-free", payload: "q:a1b2c3d4:free", user: { user_id: 7 }, chat: { chat_id: 42 } },
    },
    {
      type: "message_created",
      timestamp: 1001,
      message: {
        sender: { user_id: 7 },
        chat: { chat_id: 42 },
        body: { text: "свой ответ" },
      },
    },
  ];
  const { transport, calls } = setup(t, { routes: { updates } });

  await transport.sendQuestion(question());
  const answers = [];
  transport.onAnswer((answer) => answers.push(answer));
  await transport.start();
  await settle();
  await transport.stop();

  assert.deepEqual(answers.map((answer) => ({ optionIds: answer.optionIds, text: answer.text })), [
    { optionIds: ["free"], text: undefined },
    { optionIds: [], text: "свой ответ" },
  ]);
  const callback = calls.find((item) => item.key === "POST /answers");
  assert.ok(callback, "нажатие подтверждено");
  assert.match(callback.body.message.text, /Напишите ответ текстом/);
  const messages = calls.filter((item) => item.key === "POST /messages");
  assert.equal(messages.length, 2, "вопрос + приглашение");
  assert.match(messages[1].body.text, /Деплой/);
  assert.match(messages[1].body.text, /Напишите ответ текстом/);
  assert.equal(messages[1].body.attachments, undefined, "у приглашения нет кнопок");
});

test("061: «Показать ещё» сохраняет вопрос для следующего текста", async (t) => {
  const updates = [
    {
      type: "message_callback",
      timestamp: 1000,
      callback: { callback_id: "cb-more", payload: "q:a1b2c3d4:more", user: { user_id: 7 }, chat: { chat_id: 42 } },
    },
    {
      type: "message_created",
      timestamp: 1001,
      message: { sender: { user_id: 7 }, chat: { chat_id: 42 }, body: { text: "после раскрытия" } },
    },
  ];
  const { transport, calls } = setup(t, { routes: { updates } });

  await transport.sendQuestion(question());
  const answers = [];
  transport.onAnswer((answer) => answers.push(answer));
  await transport.start();
  await settle();
  await transport.stop();

  assert.equal(answers.length, 2, "more + текст");
  assert.deepEqual(answers[1].text, "после раскрытия");
  assert.equal(calls.filter((item) => item.key === "POST /answers").length, 0, "more не подтверждается как ответ");
});

test("061: реальный вариант по-прежнему удаляет запись вопроса", async (t) => {
  const updates = [
    {
      type: "message_callback",
      timestamp: 1000,
      callback: { callback_id: "cb-o1", payload: "q:a1b2c3d4:o1", user: { user_id: 7 }, chat: { chat_id: 42 } },
    },
    {
      type: "message_created",
      timestamp: 1001,
      message: { sender: { user_id: 7 }, chat: { chat_id: 42 }, body: { text: "лишний текст" } },
    },
  ];
  const { transport } = setup(t, { routes: { updates } });

  await transport.sendQuestion(question());
  const answers = [];
  transport.onAnswer((answer) => answers.push(answer));
  await transport.start();
  await settle();
  await transport.stop();

  assert.equal(answers.length, 1, "текст после варианта игнорируется");
  assert.deepEqual(answers[0].optionIds, ["o1"]);
});

test("061: текст реплаем на приглашение находит вопрос", async (t) => {
  let messageNumber = 0;
  const updates = [
    {
      type: "message_callback",
      timestamp: 1000,
      callback: { callback_id: "cb-free2", payload: "q:a1b2c3d4:free", user: { user_id: 7 }, chat: { chat_id: 42 } },
    },
    {
      type: "message_created",
      timestamp: 1001,
      message: {
        sender: { user_id: 7 },
        chat: { chat_id: 42 },
        body: { text: "ответ на приглашение" },
        link: { type: "reply", mid: "mid.2" },
      },
    },
  ];
  const { transport } = setup(t, {
    routes: {
      updates,
      "POST /messages": () => {
        messageNumber += 1;
        return response({ ok: true, message: { body: { mid: `mid.${messageNumber}` } } });
      },
    },
  });

  await transport.sendQuestion(question());
  const answers = [];
  transport.onAnswer((answer) => answers.push(answer));
  await transport.start();
  await settle();
  await transport.stop();

  assert.deepEqual(answers.at(-1), { shortId: "a1b2c3d4", optionIds: [], text: "ответ на приглашение", answeredBy: "7" });
});

test("054 legacy: message_callback с update_type -> ответ и /answers", async (t) => {
  const updates = [{
    update_type: "message_callback",
    type: null,
    timestamp: 1000,
    callback: { callback_id: "legacy-cb1", payload: "q:a1b2c3d4:o2", user: { user_id: 7 }, timestamp: 1000 },
    message: { body: { text: "⌛ ждёт ответа" }, recipient: { chat_id: 42 } },
  }];
  const { transport, calls } = setup(t, { routes: { updates } });

  await transport.sendQuestion(question());
  const answers = [];
  transport.onAnswer((answer) => answers.push(answer));
  await transport.start();
  await settle();
  await transport.stop();

  assert.deepEqual(answers, [{ shortId: "a1b2c3d4", optionIds: ["o2"], answeredBy: "7" }]);
  const call = calls.find((item) => item.key === "POST /answers");
  assert.ok(call, "legacy-нажатие подтверждено");
  assert.equal(call.url.searchParams.get("callback_id"), "legacy-cb1");
});

test("054 legacy: message_created с update_type -> свободный текст", async (t) => {
  const updates = [{
    update_type: "message_created",
    type: null,
    timestamp: 2000,
    message: {
      body: { text: "да, пришло" },
      sender: { user_id: 7 },
      recipient: { chat_id: 42 },
    },
  }];
  const { transport, calls } = setup(t, { routes: { updates } });

  await transport.sendQuestion(question());
  const answers = [];
  transport.onAnswer((answer) => answers.push(answer));
  await transport.start();
  await settle();
  await transport.stop();

  assert.deepEqual(answers, [{ shortId: "a1b2c3d4", optionIds: [], text: "да, пришло", answeredBy: "7" }]);
  assert.equal(calls.filter((item) => item.key === "POST /answers").length, 0, "текст не требует /answers");
});

test("054 legacy: дедуп по update_type", async (t) => {
  const update = {
    update_type: "message_callback",
    callback: { callback_id: "legacy-cb2", payload: "q:a1b2c3d4:o1", user: { user_id: 7 } },
    message: { recipient: { chat_id: 42 } },
  };
  const { transport, calls } = setup(t, { routes: { updates: [update, update] } });

  await transport.sendQuestion(question());
  const answers = [];
  transport.onAnswer((answer) => answers.push(answer));
  await transport.start();
  await settle();
  await transport.stop();

  assert.equal(answers.length, 1, "дубль отброшен");
  assert.equal(calls.filter((item) => item.key === "POST /answers").length, 1);
});

test("054 legacy: неизвестный тип апдейта логируется, а не теряется молча", async (t) => {
  const logs = [];
  const updates = [{
    update_type: "message_edited",
    message: { body: { text: "x" }, sender: { user_id: 7 }, recipient: { chat_id: 42 } },
  }];
  const { transport, calls } = setup(t, { routes: { updates }, options: { log: (line) => logs.push(line) } });

  await transport.sendQuestion(question());
  await transport.start();
  await settle();
  await transport.stop();

  const joined = logs.join("\n");
  assert.match(joined, /max: неизвестный тип апдейта message_edited/);
  assert.equal(joined.includes("message_edited — бот подключён"), false);
  assert.equal(calls.filter((item) => item.key === "POST /answers").length, 0);
});

test("дедуп: одно и то же обновление не обрабатывается дважды", async (t) => {
  const update = {
    type: "message_callback",
    timestamp: 1000,
    callback: { callback_id: "cb1", payload: "q:a1b2c3d4:o1", user: { user_id: 7 }, chat: { chat_id: 42 } },
  };
  const { transport, calls } = setup(t, { routes: { updates: [update, update] } });

  await transport.sendQuestion(question());
  const answers = [];
  transport.onAnswer((answer) => answers.push(answer));
  await transport.start();
  await settle();
  await transport.stop();

  assert.equal(answers.length, 1, "дубль отброшен");
  assert.equal(calls.filter((item) => item.key === "POST /answers").length, 1);
});

test("свободный текст: message_created с reply на сообщение вопроса", async (t) => {
  const updates = [{
    type: "message_created",
    timestamp: 2000,
    message: {
      sender: { user_id: 7 },
      chat: { chat_id: 42 },
      body: { mid: "mid.2", text: "  своим текстом  " },
      link: { type: "reply", mid: "mid.1" },
    },
  }];
  const { transport, calls } = setup(t, { routes: { updates } });

  await transport.sendQuestion(question());
  const answers = [];
  transport.onAnswer((answer) => answers.push(answer));
  await transport.start();
  await settle();
  await transport.stop();

  assert.deepEqual(answers, [{ shortId: "a1b2c3d4", optionIds: [], text: "своим текстом", answeredBy: "7" }]);
  assert.equal(calls.filter((item) => item.key === "POST /answers").length, 0, "текст не требует /answers");
});

test("allowlist: чужой отправитель не доходит до ответчика", async (t) => {
  const updates = [{
    type: "message_callback",
    timestamp: 3000,
    callback: { callback_id: "cb9", payload: "q:a1b2c3d4:o1", user: { user_id: 99 }, chat: { chat_id: 42 } },
  }];
  const { transport, calls } = setup(t, { routes: { updates } });

  await transport.sendQuestion(question());
  const answers = [];
  transport.onAnswer((answer) => answers.push(answer));
  await transport.start();
  await settle();
  await transport.stop();

  assert.deepEqual(answers, []);
  assert.equal(calls.filter((item) => item.key === "POST /answers").length, 0);
});

test("троттлинг: два сообщения подряд ждут 500 мс на фейковых часах", async (t) => {
  const { transport, sleeps } = setup(t);

  await transport.sendQuestion(question({ shortId: "aaaaaaaa" }));
  await transport.sendQuestion(question({ shortId: "bbbbbbbb" }));

  assert.ok(sleeps.includes(500), `пауза между отправками: ${JSON.stringify(sleeps)}`);
});

test("429: ретраит с backoff, потом отправляет", async (t) => {
  let attempts = 0;
  const { transport, sleeps } = setup(t, {
    routes: {
      "POST /messages": () => {
        attempts += 1;
        return response({ code: 429, message: "too many" }, attempts === 1 ? 429 : 200);
      },
    },
  });

  await transport.sendQuestion(question());

  assert.equal(attempts, 2, "первая попытка 429, вторая успешна");
  assert.ok(sleeps.length >= 1, "была пауза backoff");
});

test("сеть: падение fetch ретраится, затем ошибка с понятным текстом", async (t) => {
  const transport = createMaxTransport({
    token: TOKEN,
    chatId: 42,
    fetch: async () => {
      throw new Error("network down");
    },
    now: () => 0,
    sleep: async () => {},
    jitter: (ms) => ms,
    maxAttempts: 2,
    log: () => {},
  });

  await assert.rejects(() => transport.sendQuestion(question()), /network down/);
});

test("marker переживает перезапуск: сохранён и передан в следующем GET /updates", async (t) => {
  const saved = [];
  const { transport, calls } = setup(t, {
    routes: { updates: [] },
    options: { persistMarker: (marker) => saved.push(marker), pollTimeoutSec: 1 },
  });

  await transport.start();
  await settle();
  await transport.stop();
  assert.deepEqual(saved, [101], "marker из ответа сохранён");

  const second = setup(t, { options: { marker: 101, persistMarker: () => {} } });
  await second.transport.start();
  await settle();
  await second.transport.stop();
  const updateCall = second.calls.find((item) => item.key === "GET /updates");
  assert.equal(updateCall.url.searchParams.get("marker"), "101");
  assert.equal(calls.length > 0, true);
});

test("webhook без туннеля: внятная ошибка, а не молчание", async () => {
  const transport = createMaxTransport({
    token: TOKEN,
    chatId: 42,
    webhookUrl: "https://example.com/hook",
    fetch: async () => response({}),
    log: () => {},
  });

  await assert.rejects(() => transport.start(), /HTTPS:443/);
});

test("healthCheck: GET /me и текст ошибки без токена", async (t) => {
  const okSetup = setup(t, { routes: { "GET /me": () => response({ name: "MAX bot" }) } });
  assert.deepEqual(await okSetup.transport.healthCheck(), { ok: true, detail: "бот MAX MAX bot на связи" });

  const bad = createMaxTransport({
    token: TOKEN,
    chatId: 42,
    fetch: async () => response({ message: `unauthorized ${TOKEN}` }, 401),
    log: () => {},
    sleep: async () => {},
    now: () => 0,
  });
  const health = await bad.healthCheck();
  assert.equal(health.ok, false);
  assert.equal(health.detail.includes(TOKEN), false, "токен не печатается");
});

test("closeQuestion правит сообщение без кнопок, editQuestion сохраняет кнопки", async (t) => {
  const { transport, calls } = setup(t);
  await transport.sendQuestion(question());

  assert.equal(await transport.editQuestion(question(), "⏳ осталось 5 минут"), true);
  await transport.closeQuestion(question(), "Да");

  const puts = calls.filter((item) => item.key === "PUT /messages");
  assert.equal(puts.length, 2);
  assert.equal(puts[0].body.attachments[0].type, "inline_keyboard", "напоминание сохраняет кнопки");
  assert.deepEqual(puts[1].body.attachments, [], "закрытие снимает кнопки");
  assert.match(puts[1].body.text, /✅ Отвечено: Да/);
});

test("071: closeQuestion answered-in-gui даёт ровно «✅ Отвечено в GUI»", async (t) => {
  const { transport, calls } = setup(t);
  await transport.sendQuestion(question());
  await transport.closeQuestion(question(), "answered-in-gui");
  const put = calls.filter((item) => item.key === "PUT /messages").at(-1);
  assert.equal(put.body.text, "✅ Отвечено в GUI");
  assert.deepEqual(put.body.attachments, []);
});

test("073: closeQuestion answered-in-messenger даёт «✅ Отвечено (передано в сессию)»", async (t) => {
  const { transport, calls } = setup(t);
  await transport.sendQuestion(question());
  await transport.closeQuestion(question(), "answered-in-messenger");
  const put = calls.filter((item) => item.key === "PUT /messages").at(-1);
  assert.equal(put.body.text, "✅ Отвечено (передано в сессию)");
  assert.deepEqual(put.body.attachments, []);
});

test("фича max: webhook в конфиге даёт ошибку в лог, транспорт не поднимается", async () => {
  const { maxFeature } = await import("../lib/features/max.js");
  const errors = [];
  const deps = {
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (message) => errors.push(message),
    },
    get: () => null,
    onDispose: () => {},
  };
  const ctx = { get: () => null, provide: () => {} };

  await maxFeature.apply(ctx, { max: { webhookUrl: "https://example.com/hook" } }, deps);

  assert.equal(errors.length, 1);
  assert.match(errors[0], /webhook недоступен/);
});

// --- регрессии по ревью 011 -------------------------------------------------

test("quiet reasons: служебные причины закрывают сообщение молчаливой пометкой", async (t) => {
  const { transport, calls } = setup(t);
  await transport.sendQuestion(question());

  await transport.closeQuestion(question(), "send-failed");

  const put = calls.filter((item) => item.key === "PUT /messages").at(-1);
  assert.equal(put.body.text, "⌛ ждёт ответа", "не «✅ Отвечено: send-failed»");
});

test("троттлинг /answers: серия кликов идёт с паузой 500 мс", async (t) => {
  const updates = [
    {
      type: "message_callback",
      timestamp: 1,
      callback: { callback_id: "cb1", payload: "q:aaaaaaaa:o1", user: { user_id: 7 }, chat: { chat_id: 42 } },
    },
    {
      type: "message_callback",
      timestamp: 2,
      callback: { callback_id: "cb2", payload: "q:bbbbbbbb:o1", user: { user_id: 7 }, chat: { chat_id: 42 } },
    },
  ];
  const { transport, sleeps, calls } = setup(t, { routes: { updates } });
  await transport.sendQuestion(question({ shortId: "aaaaaaaa" }));
  await transport.sendQuestion(question({ shortId: "bbbbbbbb" }));

  await transport.start();
  await settle();
  await transport.stop();

  assert.equal(calls.filter((item) => item.key === "POST /answers").length, 2, "оба клика подтверждены");
  assert.ok(sleeps.includes(500), `ответы идут через очередь: ${JSON.stringify(sleeps)}`);
});

test("bot_started: id запоминаются, а не только логируются", async (t) => {
  const updates = [
    { type: "bot_started", timestamp: 1, user: { user_id: 777 }, chat: { chat_id: 4242 } },
    { type: "message_callback", timestamp: 2, callback: { callback_id: "cb1", payload: "q:a1b2c3d4:o1", user: { user_id: 777 }, chat: { chat_id: 4242 } } },
  ];
  const { transport } = setup(t, { routes: { updates }, options: { allowedUserIds: [] } });
  await transport.sendQuestion(question());

  await transport.start();
  await settle();
  await transport.stop();

  assert.deepEqual(transport.detected, { chatId: 4242, userId: 777 });
});

test("после рестарта editMessage/clearButtons правят по сохранённым id", async (t) => {
  const { transport, calls } = setup(t);

  assert.equal(await transport.editMessage({ chatId: 42, messageId: "mid.77" }, "⏳ осталось 5 минут"), true);
  assert.equal(await transport.clearButtons({ chatId: 42, messageId: "mid.77" }), true);
  const puts = calls.filter((item) => item.key === "PUT /messages");
  assert.equal(puts.length, 2);
  assert.equal(puts[0].url.searchParams.get("message_id"), "mid.77");
  assert.deepEqual(puts[1].body.attachments, []);
});

test("после рестарта editQuestion/closeQuestion работают по question.messageId", async (t) => {
  const { transport, calls } = setup(t);
  const restored = { shortId: "cccccccc", messageId: "mid.88" };

  assert.equal(await transport.editQuestion(restored, "⌛ ждёт ответа"), true);
  await transport.closeQuestion(restored, "expired");

  const puts = calls.filter((item) => item.key === "PUT /messages");
  assert.equal(puts.length, 2, "правка и закрытие по id из состояния");
  assert.equal(puts[0].url.searchParams.get("message_id"), "mid.88");
});

test("фича max: marker читается и пишется через состояние (переживает перезапуск)", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-max-marker-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "state.json");

  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, init });
    const parsed = new URL(url);
    if (parsed.pathname === "/updates") {
      if (calls.filter((item) => new URL(item.url).pathname === "/updates").length === 1) {
        return { ok: true, status: 200, async json() { return { updates: [], marker: 77 }; } };
      }
      return new Promise((resolve, reject) => {
        init.signal?.addEventListener?.("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        }, { once: true });
      });
    }
    return { ok: true, status: 200, async json() { return { ok: true }; } };
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { maxFeature } = await import("../lib/features/max.js");
  const previous = process.env.DSH_REMOTE_STATE;
  process.env.DSH_REMOTE_STATE = stateFile;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_REMOTE_STATE;
    else process.env.DSH_REMOTE_STATE = previous;
  });

  const makeCtx = () => {
    const provided = new Map();
    return {
      provided,
      ctx: {
        provide: (name, service) => provided.set(name, service),
        get: (name) => (name === "credentials" ? { resolve: async () => ({ value: TOKEN, source: "file" }) } : provided.get(name) ?? null),
      },
    };
  };
  const makeDeps = () => {
    const disposers = [];
    return {
      disposers,
      deps: {
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        get: () => null,
        onDispose: (disposer) => disposers.push(disposer),
      },
    };
  };

  const first = makeCtx();
  const firstDeps = makeDeps();
  await maxFeature.apply(first.ctx, { max: { chatId: 42 } }, firstDeps.deps);
  await settle();
  for (const dispose of [...firstDeps.disposers].reverse()) await dispose?.();

  const markerPath = path.join(dir, "max-marker.json");
  assert.equal(fs.existsSync(markerPath), true, "файл marker появился рядом с состоянием");
  assert.equal(JSON.parse(fs.readFileSync(markerPath, "utf8")).marker, 77);

  const second = makeCtx();
  const secondDeps = makeDeps();
  await maxFeature.apply(second.ctx, { max: { chatId: 42 } }, secondDeps.deps);
  await settle();
  for (const dispose of [...secondDeps.disposers].reverse()) await dispose?.();

  const updateCalls = calls.filter((item) => new URL(item.url).pathname === "/updates");
  assert.equal(new URL(updateCalls.at(-1).url).searchParams.get("marker"), "77", "рестарт продолжил с marker");
});

// --- регрессии по второму ревью 011 -----------------------------------------

test("clearButtons не трогает текст: recover сохраняет «сессия перезапущена»", async (t) => {
  const { transport, calls } = setup(t);

  await transport.editMessage({ chatId: 42, messageId: "mid.9" }, "сессия перезапущена, вопрос снят");
  await transport.clearButtons({ chatId: 42, messageId: "mid.9" });

  const puts = calls.filter((item) => item.key === "PUT /messages");
  assert.equal(puts.length, 2);
  assert.equal(puts[1].body.text, undefined, "второй запрос текст не меняет");
  assert.deepEqual(puts[1].body.attachments, [], "но снимает кнопки");
});

test("clearButtons с явным текстом: human-summary после рестарта", async (t) => {
  const { transport, calls } = setup(t);

  await transport.closeQuestion({ shortId: "dddddddd", messageId: "mid.10" }, "Да");

  const put = calls.filter((item) => item.key === "PUT /messages").at(-1);
  assert.match(put.body.text, /✅ Отвечено: Да/);
  assert.deepEqual(put.body.attachments, []);
});

test("closeQuestion после рестарта: quiet-причина даёт «⌛», а не human-текст", async (t) => {
  const { transport, calls } = setup(t);

  await transport.closeQuestion({ shortId: "eeeeeeee", messageId: "mid.11" }, "send-failed");

  const put = calls.filter((item) => item.key === "PUT /messages").at(-1);
  assert.equal(put.body.text, "⌛ ждёт ответа");
});

test("editQuestion после рестарта сохраняет кнопки из вопроса", async (t) => {
  const { transport, calls } = setup(t);
  const restored = {
    shortId: "ffffffff",
    messageId: "mid.12",
    options: [{ id: "o1", label: "Да" }, { id: "o2", label: "Нет" }],
  };

  assert.equal(await transport.editQuestion(restored, "⏳ осталось 5 минут"), true);

  const put = calls.filter((item) => item.key === "PUT /messages").at(-1);
  assert.match(put.body.text, /осталось 5 минут/);
  assert.equal(put.body.attachments?.[0]?.type, "inline_keyboard");
  assert.deepEqual(
    put.body.attachments[0].payload.buttons.map((row) => row[0].payload),
    ["q:ffffffff:o1", "q:ffffffff:o2", "q:ffffffff:free"],
  );
});

test("GET /updates не передаёт types (формат массива в GET не документирован)", async (t) => {
  const { transport, calls } = setup(t, { routes: { updates: [] } });

  await transport.start();
  await settle();
  await transport.stop();

  const call = calls.find((item) => item.key === "GET /updates");
  assert.ok(call);
  assert.equal(call.url.searchParams.has("types"), false, "типы фильтруются на клиенте");
  assert.equal(call.url.searchParams.get("timeout"), "30");
});

test("marker пишется атомарно: битый файл не ломает старт, запись заменяет его", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-max-marker2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "state.json");
  const markerPath = path.join(dir, "max-marker.json");
  fs.writeFileSync(markerPath, '{"marker": 12'); // битый / частичный файл

  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    calls.push({ url, parsed, init });
    if (parsed.pathname === "/updates") {
      if (calls.filter((item) => item.parsed.pathname === "/updates").length === 1) {
        return { ok: true, status: 200, async json() { return { updates: [], marker: 99 }; } };
      }
      return new Promise((resolve, reject) => {
        init.signal?.addEventListener?.("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        }, { once: true });
      });
    }
    return { ok: true, status: 200, async json() { return { ok: true }; } };
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const previous = process.env.DSH_REMOTE_STATE;
  process.env.DSH_REMOTE_STATE = stateFile;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_REMOTE_STATE;
    else process.env.DSH_REMOTE_STATE = previous;
  });

  const { maxFeature } = await import("../lib/features/max.js");
  const provided = new Map();
  const ctx = {
    provide: (name, service) => provided.set(name, service),
    get: (name) => (name === "credentials" ? { resolve: async () => ({ value: TOKEN, source: "file" }) } : provided.get(name) ?? null),
  };
  const disposers = [];
  const deps = {
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    get: () => null,
    onDispose: (disposer) => disposers.push(disposer),
  };

  await maxFeature.apply(ctx, { max: { chatId: 42 } }, deps);
  await settle();
  for (const dispose of [...disposers].reverse()) await dispose?.();

  const first = calls.find((item) => item.parsed.pathname === "/updates");
  assert.equal(first.parsed.searchParams.has("marker"), false, "битый marker не используется");
  assert.equal(JSON.parse(fs.readFileSync(markerPath, "utf8")).marker, 99, "файл заменён валидным");
});

// --- регрессии по ревью тестировщика 011 ------------------------------------

test("allowlist пуст: fail-closed — ни один ответ не принимается", async (t) => {
  const updates = [
    { type: "bot_started", timestamp: 1, user: { user_id: 7 }, chat: { chat_id: 42 } },
    {
      type: "message_callback",
      timestamp: 2,
      callback: { callback_id: "cb1", payload: "q:a1b2c3d4:o1", user: { user_id: 7 }, chat: { chat_id: 42 } },
    },
  ];
  const { transport, calls } = setup(t, { routes: { updates }, options: { allowedUserIds: [] } });
  await transport.sendQuestion(question());
  const answers = [];
  transport.onAnswer((answer) => answers.push(answer));

  await transport.start();
  await settle();
  await transport.stop();

  assert.equal(answers.length, 0, "без allowlist отвечать нельзя");
  assert.equal(calls.filter((item) => item.key === "POST /answers").length, 0);
  assert.deepEqual(transport.detected, { chatId: 42, userId: 7 }, "служебное событие привязки всё равно видно");
});

test("allowlist пуст: свободный текст тоже игнорируется", async (t) => {
  const updates = [{
    type: "message_created",
    timestamp: 1,
    message: { sender: { user_id: 7 }, chat: { chat_id: 42 }, body: { mid: "m2", text: "ответ" }, link: { type: "reply", mid: "mid.1" } },
  }];
  const { transport } = setup(t, { routes: { updates }, options: { allowedUserIds: [] } });
  await transport.sendQuestion(question());
  const answers = [];
  transport.onAnswer((answer) => answers.push(answer));

  await transport.start();
  await settle();
  await transport.stop();

  assert.equal(answers.length, 0);
});

test("чужой чат игнорируется, даже если отправитель в allowlist", async (t) => {
  const updates = [{
    type: "message_callback",
    timestamp: 1,
    callback: { callback_id: "cb1", payload: "q:a1b2c3d4:o1", user: { user_id: 7 }, chat: { chat_id: 999 } },
  }];
  const { transport, calls } = setup(t, { routes: { updates } }); // allowlist [7], chatId 42
  await transport.sendQuestion(question());
  const answers = [];
  transport.onAnswer((answer) => answers.push(answer));

  await transport.start();
  await settle();
  await transport.stop();

  assert.deepEqual(answers, []);
  assert.equal(calls.filter((item) => item.key === "POST /answers").length, 0);
});

test("401 с токеном в теле ответа: токен не попадает в текст ошибки", async (t) => {
  const { transport } = setup(t, {
    routes: {
      "POST /messages": () => response({ message: `bad token ${TOKEN}` }, 401),
    },
  });

  await assert.rejects(
    () => transport.sendQuestion(question()),
    (error) => {
      assert.equal(error.message.includes(TOKEN), false, `утечка токена: ${error.message}`);
      assert.match(error.message, /<token>/);
      return true;
    },
  );
});

test("checkTransport делегирует в base: контракт проверяется, а не штампуется", (t) => {
  const { transport } = setup(t);
  assert.deepEqual(transport.checkTransport(), checkTransport(transport));
  const broken = { ...transport };
  delete broken.sendQuestion;
  assert.equal(checkTransport(broken).ok, false);
});

test("answered-elsewhere: проигравший канал получает пометку, а не «✅ Отвечено»", async (t) => {
  const { transport, calls } = setup(t);
  await transport.sendQuestion(question());

  await transport.closeQuestion(question(), "answered-elsewhere");

  const put = calls.filter((item) => item.key === "PUT /messages").at(-1);
  assert.equal(put.body.text, "Отвечено в другом канале");
  assert.deepEqual(put.body.attachments, []);
});

test("answered-elsewhere после рестарта (без записи) — тоже пометка", async (t) => {
  const { transport, calls } = setup(t);

  await transport.closeQuestion({ shortId: "abababab", messageId: "mid.77" }, "answered-elsewhere");

  const put = calls.filter((item) => item.key === "PUT /messages").at(-1);
  assert.equal(put.body.text, "Отвечено в другом канале");
});


// --- 050: pairing MAX — таймауты, диагностика, v1/v2 ------------------------

const CODE = "123456";

/** Часы+сон: сон двигает часы, тесты не ждут реальные секунды. */
function fakeClock(start = 0) {
  let clock = start;
  const sleeps = [];
  return {
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    sleeps,
    get clock() { return clock; },
    advance: (ms) => { clock += ms; },
  };
}

function pairingSetup(responses, { deadline = 5_000, signal, stats } = {}) {
  const clock = fakeClock();
  const calls = [];
  const logs = [];
  const impl = async (url, init = {}) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (next === undefined) return response({ updates: [] });
    if (typeof next === "function") return next(url, init);
    return next;
  };
  return {
    clock, calls, logs,
    run: () => maxPollForCode({
      token: TOKEN,
      code: CODE,
      deadline: clock.clock + deadline,
      pollTimeoutSec: 0,
      apiBase: "https://platform-api2.max.ru",
      fetch: impl,
      now: clock.now,
      sleep: clock.sleep,
      signal,
      log: (line) => logs.push(line),
      stats,
    }),
  };
}

test("050: pairing находит код в схеме v2 и логирует типы без секретов", async () => {
  const setup = pairingSetup([response({
    marker: 10,
    updates: [{ type: "message_created", message: { sender: { user_id: 7 }, recipient: { chat_id: 42 }, body: { text: CODE } } }],
  })]);
  const match = await setup.run();

  assert.equal(match.chatId, 42);
  assert.equal(match.userId, 7);
  assert.equal(match.marker, 10);
  const log = setup.logs.join("\n");
  assert.match(log, /updates=1/);
  assert.match(log, /types=message_created/);
  assert.match(log, /code=yes/);
  assert.equal(log.includes(TOKEN), false, "токен не в логе");
  assert.equal(log.includes(CODE), false, "текст сообщения не в логе");
});

test("050: pairing находит код в схеме v1 (другая вложенность)", async () => {
  const setup = pairingSetup([response({
    updates: [{ update_type: "message_new", message: { chat: { chat_id: 9 }, sender: { user_id: 5 }, body: { text: `код ${CODE}` } } }],
  })]);
  const match = await setup.run();
  assert.deepEqual({ chatId: match.chatId, userId: match.userId }, { chatId: 9, userId: 5 });
});

test("054 legacy: pairing находит код в update_type-схеме", async () => {
  const setup = pairingSetup([response({
    marker: 54,
    updates: [{
      update_type: "message_created",
      type: null,
      message: { body: { text: `код ${CODE}` }, sender: { user_id: 7 }, recipient: { chat_id: 549732759 } },
    }],
  })]);
  const match = await setup.run();

  assert.equal(match.chatId, 549732759);
  assert.equal(match.userId, 7);
  assert.equal(match.marker, 54);
  assert.match(setup.logs.join("\n"), /types=message_created/);
});

test("050: pairing терпим к вложенному update_type и message.created", async () => {
  const setup = pairingSetup([response({
    updates: [
      { update: { update_type: "message_created", message: { created: true, chat: { chat_id: 11 }, sender: { user_id: 12 }, body: { text: CODE } } } },
    ],
  })]);
  const match = await setup.run();
  assert.deepEqual({ chatId: match.chatId, userId: match.userId }, { chatId: 11, userId: 12 });
});

test("050: пустые апдейты — null, статистика и понятный итог", async () => {
  const stats = { polls: 0, updates: 0, types: new Set(), codeSeen: 0, host: null };
  const setup = pairingSetup([], { deadline: 1_000, stats });
  const match = await setup.run();

  assert.equal(match, null);
  assert.equal(stats.updates, 0);
  assert.equal(stats.polls, 1);
  assert.ok(setup.logs.some((line) => /updates=0/.test(line)));
});

test("050: 401 не крутит цикл и пробрасывает статус", async () => {
  const setup = pairingSetup([response({ message: "unauthorized" }, 401)]);
  await assert.rejects(setup.run(), (error) => error.status === 401);
  assert.equal(setup.calls.length, 1, "после 401 повторов нет");
});

test("050: 429 уважает retry_after и затем получает код", async () => {
  const rateLimited = {
    ok: false,
    status: 429,
    headers: { get: (name) => (name === "retry-after" ? "2" : null) },
    async json() { return { message: "too many requests" }; },
  };
  const setup = pairingSetup([rateLimited, response({
    updates: [{ type: "message_created", message: { sender: { user_id: 1 }, recipient: { chat_id: 2 }, body: { text: CODE } } }],
  })], { deadline: 10_000 });
  const match = await setup.run();

  assert.equal(match.chatId, 2);
  assert.ok(setup.clock.sleeps.includes(2_000), `пауза по retry_after: ${setup.clock.sleeps}`);
  assert.ok(setup.logs.some((line) => /429 rate limit/.test(line)));
});

test("050: дедлайн pairing возвращает null, а не висит; отмена — AbortError", async () => {
  const clock = fakeClock();
  const controller = new AbortController();
  const pending = maxPollForCode({
    token: TOKEN,
    code: CODE,
    deadline: clock.clock + 60_000,
    pollTimeoutSec: 0,
    apiBase: "https://platform-api2.max.ru",
    fetch: async () => response({ updates: [] }),
    now: clock.now,
    sleep: clock.sleep,
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(pending, (error) => error.name === "AbortError");
});

test("050: у каждого HTTP-запроса есть таймаут", async () => {
  const hanging = async (url, init = {}) => new Promise((_, reject) => {
    init.signal?.addEventListener("abort", () => {
      const error = new Error("timeout");
      error.name = "TimeoutError";
      reject(error);
    });
  });
  await assert.rejects(
    maxApiRequest({ token: TOKEN, path: "/updates", apiBase: "https://platform-api2.max.ru", fetch: hanging, timeoutMs: 20 }),
    (error) => error.code === "MAX_TIMEOUT",
  );
});

test("050: findPairingUpdate не зависит от одной формы", () => {
  assert.deepEqual(
    findPairingUpdate([{ message: { recipient: { chat_id: 1 }, sender: { user_id: 2 }, body: { text: CODE } } }], CODE).match,
    { chatId: 1, userId: 2 },
  );
  assert.deepEqual(
    findPairingUpdate([{ chat_id: 3, user: { user_id: 4 }, text: CODE }], CODE).match,
    { chatId: 3, userId: 4 },
  );
  assert.equal(findPairingUpdate([{ message: { body: { text: "нет кода" } } }], CODE).match, null);
});

test("050: 5xx даёт backoff, а не молчаливый цикл", async () => {
  const setup = pairingSetup([
    response({ message: "server error" }, 500),
    response({ updates: [{ type: "message_created", message: { sender: { user_id: 1 }, recipient: { chat_id: 2 }, body: { text: CODE } } }] }),
  ], { deadline: 20_000 });
  const match = await setup.run();
  assert.equal(match.chatId, 2);
  assert.ok(setup.logs.some((line) => /backoff/.test(line)), "backoff залогирован");
  assert.ok(setup.clock.sleeps.length >= 1);
});

test("050: таймаут запроса сохраняется в статистике как MAX_TIMEOUT", async () => {
  const clock = fakeClock();
  const stats = { polls: 0, updates: 0, types: new Set(), codeSeen: 0, host: null };
  const hanging = async () => {
    const error = new Error("timeout");
    error.name = "TimeoutError";
    throw error;
  };
  const result = await maxPollForCode({
    token: TOKEN,
    code: CODE,
    deadline: clock.clock + 1_000,
    pollTimeoutSec: 0,
    apiBase: "https://platform-api2.max.ru",
    fetch: hanging,
    now: clock.now,
    sleep: clock.sleep,
    stats,
  });
  assert.equal(result, null);
  assert.equal(stats.lastError?.code, "MAX_TIMEOUT");
});

test("051: pairing пишет pairing.poll/code в журнал без текста", async () => {
  const events = [];
  const journal = { record: (event, fields = {}) => { events.push({ event, ...fields }); return true; } };
  const clock = fakeClock();
  const result = await maxPollForCode({
    token: TOKEN,
    code: CODE,
    deadline: clock.clock + 5_000,
    pollTimeoutSec: 0,
    apiBase: "https://platform-api2.max.ru",
    fetch: async () => response({
      updates: [{ type: "message_created", message: { sender: { user_id: 7 }, recipient: { chat_id: 42 }, body: { text: CODE } } }],
    }),
    now: clock.now,
    sleep: clock.sleep,
    journal,
  });
  assert.equal(result.chatId, 42);
  assert.deepEqual(events.map((entry) => entry.event), ["pairing.poll", "pairing.code"]);
  assert.equal(events[0].transport, "max");
  assert.equal(JSON.stringify(events).includes(CODE), false, "код не в журнале");
});

// 055: серверный лимит MAX — 4000; регресс на границы и длинный <pre>.
test("055: MAX не отправляет text длиннее 4000 на границах 3999/4000/4001", async (t) => {
  for (const size of [3999, 4000, 4001]) {
    const { transport, calls } = setup(t);
    await transport.sendQuestion(question({ body: "x".repeat(size), options: [], allowFreeText: false }));
    const call = calls.find((item) => item.key === "POST /messages");
    assert.ok(call, `запрос для ${size}`);
    assert.ok(call.body.text.length <= 4000, `вход ${size}: длина ${call.body.text.length}`);
  }
});

test("055: вопрос 5700 символов режется по 4000 и не рвёт <pre>", async (t) => {
  const { transport, calls } = setup(t);
  const body = `\`\`\`js\n${"Z".repeat(5700)}\n\`\`\``;

  await transport.sendQuestion(question({ body, options: [], allowFreeText: true }));

  const call = calls.find((item) => item.key === "POST /messages");
  const text = call.body.text;
  assert.ok(text.length <= 4000, `длина ${text.length}`);
  assert.equal((text.match(/<pre>/g) ?? []).length, (text.match(/<\/pre>/g) ?? []).length, "<pre> закрыт");
  assert.equal((text.match(/<code>/g) ?? []).length, (text.match(/<\/code>/g) ?? []).length, "<code> закрыт");
  assert.match(text, /…/, "маркер усечения на месте");
  assert.match(text, /Ответьте текстом/i, "подсказка не обрезана");
  assert.equal(text.includes("Z".repeat(5700)), false, "тело усечено");
});

test("085: rejectUnknown MAX отвечает на callback текстом", async (t) => {
  const { transport, calls } = setup(t);
  assert.equal(await transport.rejectUnknown({ callbackId: "cb-9", chatId: 42, text: "Вопрос снят" }), true);
  const answer = calls.find((call) => call.key === "POST /answers");
  assert.ok(answer);
  assert.equal(answer.url.searchParams.get("callback_id"), "cb-9");
  assert.match(answer.body.message.text, /Вопрос снят/);
});

test("089: MAX-колбэк по неизвестному shortId доходит до ответчика с метаданными", async (t) => {
  const updates = [{
    type: "message_callback",
    timestamp: 1000,
    callback: { callback_id: "cb-dead", payload: "q:deadbeef:o1", user: { user_id: 7 }, chat: { chat_id: 42 } },
  }];
  const { transport } = setup(t, { routes: { updates } });
  const answers = [];
  transport.onAnswer((answer) => answers.push(answer));
  await transport.start();
  await settle();
  await transport.stop();
  assert.equal(answers.length, 1);
  assert.equal(answers[0].shortId, "deadbeef");
  assert.equal(answers[0].callbackId, "cb-dead");
  assert.equal(answers[0].chatId, 42);
});

/** Журнал без файла: только события, как их видит ответчик. */
function hintJournal() {
  const events = [];
  return { events, record: (event, fields = {}) => { events.push({ event, ...fields }); return true; } };
}

test("089: MAX — клик по неизвестному shortId: подсказка и answer.rejected", async (t) => {
  const updates = [{
    type: "message_callback",
    timestamp: 1000,
    callback: {
      callback_id: "cb-dead",
      payload: "q:deadbeef:o1",
      user: { user_id: 7 },
      chat: { chat_id: 42 },
      message: { body: { mid: "mid.dead" } },
    },
  }];
  const { transport, calls } = setup(t, { routes: { updates } });
  const journal = hintJournal();
  const answerer = createAnswerer({
    transport,
    registry: createRegistry({ readState: () => ({ global: true }) }),
    journal,
    log: () => {},
  });
  answerer.attach({ on: () => () => {}, get: () => null });
  await transport.start();
  await settle();
  await transport.stop();

  const hint = calls.find((call) => call.key === "POST /answers");
  assert.ok(hint, "подсказка отправлена в callback");
  assert.match(hint.body.message.text, /уже снят/i);
  assert.equal(hint.url.searchParams.get("callback_id"), "cb-dead");
  const rejected = journal.events.find((item) => item.event === "answer.rejected");
  assert.ok(rejected, "answer.rejected записан");
  assert.equal(rejected.detail.reason, "unknown");
  assert.equal(rejected.transport, "max");
  const unmatched = journal.events.find((item) => item.event === "answer.unmatched");
  assert.equal(unmatched.detail.reason, "shortId");
});

test("089: MAX — повторный клик по тому же сообщению не спамит подсказкой", async (t) => {
  const callback = (callbackId, timestamp) => ({
    type: "message_callback",
    timestamp,
    callback: {
      callback_id: callbackId,
      payload: "q:deadbeef:o1",
      user: { user_id: 7 },
      chat: { chat_id: 42 },
      message: { body: { mid: "mid.dead" } },
    },
  });
  const { transport, calls } = setup(t, {
    routes: { updates: [callback("cb-one", 1000), callback("cb-two", 1001)] },
  });
  const journal = hintJournal();
  const answerer = createAnswerer({
    transport,
    registry: createRegistry({ readState: () => ({ global: true }) }),
    journal,
    log: () => {},
  });
  answerer.attach({ on: () => () => {}, get: () => null });
  await transport.start();
  await settle();
  await transport.stop();

  const hints = calls.filter((call) => call.key === "POST /answers");
  assert.equal(hints.length, 1, "подсказка одна на сообщение, хотя кликов два");
  assert.equal(journal.events.filter((item) => item.event === "answer.rejected").length, 1);
});

test("089: MAX — текст реплаем на снятый вопрос: подсказка в чат и answer.rejected", async (t) => {
  const updates = [{
    type: "message_created",
    timestamp: 1000,
    message: {
      sender: { user_id: 7 },
      chat: { chat_id: 42 },
      body: { mid: "m-late", text: "мой поздний ответ" },
      link: { type: "reply", mid: "mid.dead" },
    },
  }];
  const { transport, calls } = setup(t, { routes: { updates } });
  const journal = hintJournal();
  const answerer = createAnswerer({
    transport,
    registry: createRegistry({ readState: () => ({ global: true }) }),
    journal,
    log: () => {},
  });
  answerer.attach({ on: () => () => {}, get: () => null });
  await transport.start();
  await settle();
  await transport.stop();

  const hint = calls.filter((call) => call.key === "POST /messages").at(-1);
  assert.ok(hint, "подсказка отправлена в чат");
  assert.match(hint.body.text, /уже снят/i);
  assert.equal(hint.url.searchParams.get("chat_id"), "42");
  const rejected = journal.events.find((item) => item.event === "answer.rejected");
  assert.ok(rejected, "answer.rejected записан");
  assert.equal(rejected.detail.reason, "unknown");
  assert.equal(rejected.transport, "max");
});

test("089: MAX — ответ на снятый вопрос без reply не превращается в подсказку", async (t) => {
  const updates = [{
    type: "message_created",
    timestamp: 1000,
    message: {
      sender: { user_id: 7 },
      chat: { chat_id: 42 },
      body: { mid: "m-chat", text: "просто болтовня" },
    },
  }];
  const { transport, calls } = setup(t, { routes: { updates } });
  const journal = hintJournal();
  const answerer = createAnswerer({
    transport,
    registry: createRegistry({ readState: () => ({ global: true }) }),
    journal,
    log: () => {},
  });
  answerer.attach({ on: () => () => {}, get: () => null });
  await transport.start();
  await settle();
  await transport.stop();

  assert.equal(calls.some((call) => call.key === "POST /messages" && /снят/i.test(call.body?.text ?? "")), false);
  assert.equal(journal.events.some((item) => item.event === "answer.rejected"), false);
});
