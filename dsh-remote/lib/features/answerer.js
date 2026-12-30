/**
 * Фича «ответчик»: вопрос человека уходит в транспорт мессенджера.
 *
 * Подключается к каркасу одной строкой в `lib/features.js`. Транспорта пока нет
 * (его объявит задача 003), поэтому фича заявляет его в `needs`: каркас пропустит
 * её с предупреждением, и вопрос спокойно уйдёт в GUI — поведение DSH не меняется.
 *
 * Состояние режима (`~/.dsh/remote-control/state.json`) появится в задаче 005;
 * пока источник пустой, значит режим выключен, и это тот же безопасный путь.
 */

import { createAnswerer, detectMirrorMode } from "../answerer.js";
import { resolveChannel } from "../store.js";
import { resolveLanguage } from "../i18n.js";
import { createRegistry } from "../domain/registry.js";

/** Имя сервиса транспорта: его объявит задача 003 (`dsh-remote/lib/transport`). */
export const TRANSPORT_SERVICE = "remoteTransport";

/** Имя сервиса состояния: его объявляет фича commands (005). */
export const STATE_SERVICE = "remoteStore";

/**
 * Динамический транспорт ответчика (038): активный канал выбирается НА КАЖДОЙ
 * отправке из `state.bindings.transport` + реестра, а не кэшируется в apply.
 * Иначе после `/remote connect` ответчик оставался бы на прежнем канале.
 *
 * Подписки на ответы собираются со всех известных каналов (фасад + реестр):
 * фасад сам переподписывает подписчиков при `set()`, а каналы, появившиеся позже
 * (relay после live-connect), подхватываются в `sync()` перед отправкой.
 */
export function createBindingTransport({ facade, registry, store, log = () => {} }) {
  const subscribers = new Set();
  const subscriptions = new Map();
  /** shortId → канал, который реально доставил вопрос (для close/edit после switch). */
  const deliveredVia = new Map();
  let warnedMissingChannel = false;
  const bindingId = () => {
    try {
      const binding = store?.read?.().bindings ?? null;
      return typeof binding?.transport === "string" && binding.transport !== "" ? binding.transport : null;
    } catch {
      return null;
    }
  };
  const active = () => {
    const id = bindingId();
    if (id !== null) {
      const bound = registry?.get?.(id) ?? null;
      if (bound !== null) return bound;
      // Fail-closed: привязка есть, канала нет — не подставляем чужой фасад
      // (это может быть старый/отключённый канал). Если ensure положил нужный
      // канал только в фасад (current.id совпадает) — берём его.
      if (facade?.current?.id === id) return facade;
      if (!warnedMissingChannel) {
        warnedMissingChannel = true;
        log(`answerer: привязка ${id}, но канал не поднят — вопрос уйдёт в GUI (fail-closed)`);
      }
      return null;
    }
    return facade ?? null;
  };

  /** Канал, который доставил вопрос: deliveries/answeredVia, иначе активный. */
  const channelForQuestion = (question) => {
    const ids = [];
    if (typeof question?.answeredVia === "string") ids.push(question.answeredVia);
    for (const delivery of Array.isArray(question?.deliveries) ? question.deliveries : []) {
      if (typeof delivery?.transport === "string") ids.push(delivery.transport);
    }
    for (const id of ids) {
      const channel = registry?.get?.(id) ?? null;
      if (channel !== null) return channel;
      if (facade?.current?.id === id) return facade.current;
    }
    const key = question?.shortId;
    if (typeof key === "string" && deliveredVia.has(key)) return deliveredVia.get(key);
    return active();
  };
  const sync = () => {
    // 066: подписываемся на настоящие транспорты, а не на фасад и его же
    // current одновременно — иначе один ответ приходит дважды (фасад «telegram»
    // + реальный «max»). Set дедуплицирует ссылки на один объект.
    const candidates = new Set();
    const add = (channel) => {
      if (channel !== null && channel !== undefined && typeof channel.onAnswer === "function") candidates.add(channel);
    };
    add(facade?.current ?? null);
    try {
      for (const channel of registry?.values?.() ?? []) add(channel);
    } catch {
      /* реестр недоступен */
    }
    for (const [channel, off] of subscriptions) {
      if (candidates.has(channel)) continue;
      try {
        off?.();
      } catch {
        /* уже отписан */
      }
      subscriptions.delete(channel);
    }
    for (const channel of candidates) {
      if (subscriptions.has(channel)) continue;
      let off = null;
      try {
        off = channel.onAnswer((event) => {
          // 038: сохранить реальный канал-источник (ответчик подписан на прокси,
          // и без этого answeredVia после переключения стал бы «текущим»).
          const payload = event !== null && typeof event === "object"
            ? { ...event, __sourceTransport: channel }
            : event;
          for (const handler of [...subscribers]) handler(payload);
        });
      } catch (error) {
        log(`answerer: подписка на канал ${channel.id ?? "?"} не удалась (${error?.message ?? error})`);
      }
      subscriptions.set(channel, off);
    }
  };

  return {
    get id() {
      return active()?.id ?? "binding";
    },
    get caps() {
      return active()?.caps ?? facade?.caps ?? {};
    },
    async start() {
      sync();
      return active()?.start?.() ?? false;
    },
    async stop() {
      return active()?.stop?.();
    },
    sendQuestion(question, options) {
      sync();
      const channel = active();
      if (channel === null || typeof channel.sendQuestion !== "function") {
        throw new Error("канал не поднят: /remote connect");
      }
      const remember = () => {
        if (typeof question?.shortId === "string") deliveredVia.set(question.shortId, channel);
      };
      const sent = channel.sendQuestion(question, options);
      if (sent !== null && typeof sent?.then === "function") {
        return sent.then((result) => {
          remember();
          return result;
        });
      }
      remember();
      return sent;
    },
    closeQuestion(question, summary) {
      const channel = channelForQuestion(question);
      if (channel === null) return undefined;
      const result = channel.closeQuestion?.(question, summary);
      if (typeof question?.shortId === "string") deliveredVia.delete(question.shortId);
      return result;
    },
    editQuestion(question, text) {
      // Правка идёт в канал, который доставил вопрос, даже если привязка уже
      // переключилась (TTL/напоминание старого вопроса).
      return channelForQuestion(question)?.editQuestion?.(question, text);
    },
    rejectUnknown(payload) {
      // 089: подсказка на клик по снятому вопросу. У неизвестного вопроса нет
      // записи о доставке, поэтому выбираем активный канал привязки.
      return channelForQuestion(payload?.question ?? null)?.rejectUnknown?.(payload) ?? false;
    },
    healthCheck() {
      return active()?.healthCheck?.() ?? { ok: false, detail: "канал не поднят" };
    },
    onAnswer(handler) {
      subscribers.add(handler);
      sync();
      return () => {
        subscribers.delete(handler);
      };
    },
  };
}

export const answererFeature = {
  name: "answerer",
  needs: [TRANSPORT_SERVICE],
  apply(ctx, config, deps) {
    // Состояние — сервис `remoteStore` (005). Без него режим считаем выключенным:
    // лучше отдать вопрос в GUI, чем увести его в мессенджер «на всякий случай».
    const store = deps.get(STATE_SERVICE);
    const registry = createRegistry({
      readState: () => {
        try {
          const state = typeof store?.read === "function" ? store.read() : null;
          return state?.enabled ?? {};
        } catch (error) {
          deps.logger.warn(`answerer: состояние не прочитано (${error?.message ?? error})`);
          return {};
        }
      },
      log: (message) => deps.logger.debug(message),
    });

    // Устойчивость (008): доставка с повторами и TTL-сторож живут в отдельной
    // фиче; здесь только передаём их ответчику.
    const reliability = deps.get("remoteReliability");

    // Два канала одновременно (012): список из config.transports, транспорты
    // берём из реестра. Один канал — прежний путь через фасад.
    const requested = Array.isArray(config?.transports) ? config.transports.filter((id) => typeof id === "string") : null;
    const transportRegistry = deps.get("remoteTransports");
    let transports = null;
    if (requested !== null && requested.length > 1 && transportRegistry !== null) {
      const missing = requested.filter((id) => transportRegistry.get(id) === undefined);
      if (missing.length > 0) {
        // Не молчим: иначе два канала в конфиге тихо превратятся в один.
        deps.logger.warn(`answerer: каналы из config.transports не найдены: ${missing.join(", ")} — работаю с тем, что есть`);
      }
      transports = requested.map((id) => transportRegistry.get(id) ?? null).filter((transport) => transport !== null);
      if (transports.length <= 1) transports = null;
    }

    // 038: в обычном режиме публикуем в АКТИВНЫЙ канал из `state.bindings`, а не
    // в «последний поднятый» фасад: иначе relay-конфиг, смонтированный позже
    // telegram, перетирал бы фасад и вопросы уходили бы не туда.
    const bindingTransportId = (() => {
      try {
        const binding = store?.read?.().bindings ?? null;
        return typeof binding?.transport === "string" && binding.transport !== "" ? binding.transport : null;
      } catch {
        return null;
      }
    })();
    const serviceTransport = deps.get(TRANSPORT_SERVICE);
    // В обычном режиме — динамический транспорт по привязке: `/remote connect`
    // может сменить канал уже после apply, и ответчик обязан это увидеть.
    const activeTransport = transports === null
      ? createBindingTransport({
        facade: serviceTransport,
        registry: transportRegistry,
        store,
        log: (message) => deps.logger.debug(message),
      })
      : serviceTransport;
    if (bindingTransportId !== null) {
      deps.logger.debug(`answerer: активный канал из привязки — ${bindingTransportId} (динамически)`);
    }

    // 012: у каждого канала — своя доставка reliability (повторы/backoff/give-up).
    const deliverFor = deps.get("remoteReliabilityDeliver");
    // 063: feature-detect возможностей хоста. settle + событие (ctx.on) — полное
    // зеркало; без settle — деградация B (GUI источник истины, канал уведомляет).
    const userQuestions = deps.get("userQuestions") ?? ctx?.get?.("userQuestions") ?? null;
    const mirrorCaps = detectMirrorMode(userQuestions);
    // Гибрид (013): ждём ответ в мессенджере `hybrid.waitMs`, потом отдаём в GUI.
    const answerer = createAnswerer({
      transport: activeTransport,
      deliverFor,
      // 015: канал проекта — свой чат/топик, иначе общий чат привязки.
      channelOf: (workspace, transportId) => resolveChannel(store?.read?.() ?? {}, workspace, transportId),
      transports,
      hybrid: () => (store?.read?.().hybrid ?? { enabled: false }),
      mirror: () => {
        const enabled = store?.read?.().mirror?.enabled === true;
        return {
          enabled,
          mode: enabled ? mirrorCaps : "none",
          settle: userQuestions?.settle ?? null,
          cancel: userQuestions?.cancel ?? null,
          host: userQuestions,
        };
      },
      registry,
      quickReplies: config?.quickReplies,
      // 056: журнал мог не попасть в общий реестр (или deps.get вернул null) —
      // страховка через ctx.get, как у транспорта.
      journal: deps.get("remoteJournal") ?? ctx?.get?.("remoteJournal") ?? null,
      lang: () => resolveLanguage({ explicit: store?.read?.().lang ?? config?.lang ?? null }),
      reliability,
      metrics: deps.get("remoteMetrics") ?? null,
      deliver: reliability === null ? null : (argument) => reliability.deliver(argument),
      log: (message) => deps.logger.debug(message),
    });

    deps.onDispose(answerer.attach(ctx), "closers");
    // Метрика гибрида доступна командам (`/remote status`) как сервис.
    try {
      ctx.provide?.("remoteAnswerer", {
        stats: answerer.stats,
        // 038: до остановки прежнего канала снять его открытые вопросы.
        cancelChannel: (transportId, reason) => answerer.cancelChannel(transportId, reason),
      });
    } catch (error) {
      deps.logger.debug(`answerer: сервис статистики не зарегистрирован (${error?.message ?? error})`);
    }
    // Метрика режима видна в логе при выгрузке: сколько ушло в GUI и сколько
    // потом ответили из телефона.
    deps.onDispose(() => {
      const stats = answerer.stats ?? {};
      if (stats.hybridHanded > 0 || stats.hybridPhoneAnswers > 0) {
        deps.logger.info(`гибрид: в GUI отдано ${stats.hybridHanded}, ответов из мессенджера после GUI ${stats.hybridPhoneAnswers}`);
      }
    });
  },
};
