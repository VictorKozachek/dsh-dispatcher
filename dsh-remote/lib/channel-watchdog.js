/**
 * 086: сторож канала.
 *
 * Поллер может «зависнуть»: сеть, 429, смена токена, тихая ошибка цикла. Тогда
 * вопросы перестают приходить, а `/remote status` всё ещё говорит «канал поднят».
 * Сторож смотрит на два независимых сигнала — давно не было ни апдейтов, ни
 * успешных запросов (тишина) и серия ошибок поллинга — и перезапускает транспорт.
 *
 * 091: у серии недоступности ровно один человеческий след. Пока серия идёт,
 * журнал получает один `channel.stall` (в начале серии, а не на каждую попытку) с
 * её началом, длительностью и числом ошибок/перезапусков. Возврат любого
 * успешного сигнала (апдейт или успешный healthCheck) закрывает серию одним
 * `channel.recovered {downMinutes, restarts}`. Повторная серия — новый след.
 *
 * Состояние в памяти: после рестарта процесса его не нужно восстанавливать,
 * сторож начинает отсчёт заново. Перезапуск не делается, пока канал занят
 * доставкой вопроса (`isBusy`), и после `maxRestarts` неудач канал помечается
 * failed — бесконечных попыток нет.
 */

export const CHANNEL_WATCHDOG_DEFAULTS = Object.freeze({
  silenceMs: 10 * 60 * 1000,
  errorLimit: 5,
  maxRestarts: 3,
});

export function createChannelWatchdog({
  transport = null,
  now = () => Date.now(),
  silenceMs = CHANNEL_WATCHDOG_DEFAULTS.silenceMs,
  errorLimit = CHANNEL_WATCHDOG_DEFAULTS.errorLimit,
  maxRestarts = CHANNEL_WATCHDOG_DEFAULTS.maxRestarts,
  isBusy = () => false,
  onEvent = () => {},
  log = () => {},
  setInterval: setIntervalImpl = globalThis.setInterval,
  clearInterval: clearIntervalImpl = globalThis.clearInterval,
  intervalMs = 60_000,
  sleep = async () => {},
  backoffMs = 1_000,
  autostart = true,
} = {}) {
  if (typeof now !== "function") throw new TypeError("channel-watchdog: now ждёт функцию");
  if (!Number.isFinite(silenceMs) || silenceMs <= 0) throw new TypeError("channel-watchdog: silenceMs > 0");
  if (!Number.isInteger(errorLimit) || errorLimit < 1) throw new TypeError("channel-watchdog: errorLimit >= 1");
  if (!Number.isInteger(maxRestarts) || maxRestarts < 1) throw new TypeError("channel-watchdog: maxRestarts >= 1");

  const startedAt = now();
  let lastUpdateAt = null;
  let lastPollOkAt = startedAt;
  let consecutiveErrors = 0;
  let restarts = 0;
  let failed = false;
  let lastError = null;
  let lastRestartAt = null;
  let timer = null;
  let restarting = false;

  // 091: одна серия недоступности — один stall и один recovered.
  let firstErrorAt = null;
  let seriesStartedAt = null;
  let down = false;
  let seriesRestarts = 0;
  let recoveredAt = null;
  let recoveredDownMinutes = null;
  let recoveredRestarts = 0;

  function emit(event, detail = {}) {
    try {
      onEvent({ event, at: now(), ...detail });
    } catch (error) {
      log(`сторож канала: журнал упал (${error?.message ?? error})`);
    }
  }

  function minutesSince(start, at) {
    if (!Number.isFinite(start)) return 0;
    return Math.max(0, Math.floor((at - start) / 60_000));
  }

  /**
   * Начать серию недоступности: ровно один `channel.stall` на серию.
   * Повторные ошибки/тики, пока серия открыта, событие не дублируют.
   */
  function noteStall(detail = {}, at = now(), downSince = null) {
    if (down) return false;
    down = true;
    seriesStartedAt = Number.isFinite(downSince) ? downSince : (firstErrorAt ?? at);
    seriesRestarts = 0;
    recoveredAt = null;
    recoveredDownMinutes = null;
    recoveredRestarts = 0;
    emit("channel.stall", {
      errors: consecutiveErrors,
      downSince: seriesStartedAt,
      downMinutes: minutesSince(seriesStartedAt, at),
      restarts: seriesRestarts,
      ...detail,
    });
    return true;
  }

  /**
   * Закрыть серию (если она была) одним `channel.recovered` с её длительностью и
   * числом попыток перезапуска. Возврат канала подтверждается только успешным
   * сигналом — апдейтом или healthCheck, а не самим фактом вызова start().
   */
  function noteRecovered(at = now(), source = "update") {
    if (!down && !failed) return false;
    const start = Number.isFinite(seriesStartedAt) ? seriesStartedAt : (firstErrorAt ?? at);
    const downMinutes = minutesSince(start, at);
    const restartsInSeries = seriesRestarts;
    down = false;
    failed = false;
    consecutiveErrors = 0;
    firstErrorAt = null;
    seriesStartedAt = null;
    seriesRestarts = 0;
    recoveredAt = at;
    recoveredDownMinutes = downMinutes;
    recoveredRestarts = restartsInSeries;
    emit("channel.recovered", { downMinutes, restarts: restartsInSeries, source });
    return true;
  }

  function noteUpdate(at = now()) {
    lastUpdateAt = at;
    lastPollOkAt = at;
    consecutiveErrors = 0;
    if (!noteRecovered(at, "update")) firstErrorAt = null;
  }

  function notePollOk(at = now()) {
    lastPollOkAt = at;
    consecutiveErrors = 0;
    if (!noteRecovered(at, "poll")) firstErrorAt = null;
  }

  function noteError(error, at = now()) {
    lastError = error?.message ?? String(error ?? "unknown");
    if (firstErrorAt === null) firstErrorAt = at;
    consecutiveErrors += 1;
    if (consecutiveErrors >= errorLimit && !failed) {
      if (!down) noteStall({ errors: consecutiveErrors }, at, firstErrorAt);
      return requestRestart("errors", { at });
    }
    return null;
  }

  function silentMinutes(at = now()) {
    return Math.floor((at - lastPollOkAt) / 60_000);
  }

  function isSilent(at = now()) {
    return at - lastPollOkAt >= silenceMs;
  }

  async function restart(reason, detail = {}) {
    if (failed || restarting) return "skipped";
    if (typeof transport?.stop !== "function" || typeof transport?.start !== "function") {
      failed = true;
      emit("channel.failed", { reason, lastError: lastError ?? "нет stop/start", restarts });
      return "failed";
    }
    if (isBusy()) return "busy";
    restarting = true;
    if (down) seriesRestarts += 1;
    try {
      await transport.stop();
      await transport.start();
      restarts += 1;
      lastRestartAt = now();
      consecutiveErrors = 0;
      lastPollOkAt = lastRestartAt;
      emit("channel.restart", { attempt: restarts, reason, lastError, ...detail });
      return "restarted";
    } catch (error) {
      restarts += 1;
      lastError = error?.message ?? String(error);
      emit("channel.restart", { attempt: restarts, reason, lastError, failed: true, ...detail });
      if (restarts >= maxRestarts) {
        failed = true;
        emit("channel.failed", { reason, lastError, restarts });
        return "failed";
      }
      // Backoff между попытками: 1s, 2s, … не долбим платформу сразу.
      try {
        await sleep(Math.min(30_000, backoffMs * restarts));
      } catch {
        /* сон не должен ломать сторож */
      }
      return "error";
    } finally {
      restarting = false;
    }
  }

  function requestRestart(reason, detail = {}) {
    if (failed) return Promise.resolve("skipped");
    return restart(reason, detail);
  }

  async function tick(at = now()) {
    if (failed) return "failed";
    if (isBusy()) return "busy";
    if (isSilent(at)) {
      const silent = silentMinutes(at);
      if (!down) noteStall({ silentMinutes: silent }, at, lastPollOkAt + silenceMs);
      return restart("silence", { silentMinutes: silent });
    }
    if (consecutiveErrors >= errorLimit) {
      if (!down) noteStall({ errors: consecutiveErrors }, at, firstErrorAt ?? at);
      return restart("errors", { errors: consecutiveErrors });
    }
    return "ok";
  }

  function status(at = now()) {
    const seriesStart = down ? (Number.isFinite(seriesStartedAt) ? seriesStartedAt : at) : null;
    return {
      startedAt,
      lastUpdateAt,
      lastUpdateMinutes: lastUpdateAt === null ? null : Math.floor((at - lastUpdateAt) / 60_000),
      lastPollOkAt,
      silentMinutes: silentMinutes(at),
      restarts,
      lastRestartAt,
      lastError,
      consecutiveErrors,
      failed,
      // 091: человеку в status/панели — «недоступен N мин» / «восстановлен N мин назад».
      down,
      downMinutes: down ? minutesSince(seriesStart, at) : 0,
      downSince: seriesStart,
      restartsInSeries: down ? seriesRestarts : 0,
      recoveredAt,
      recoveredMinutesAgo: recoveredAt === null ? null : Math.max(0, Math.floor((at - recoveredAt) / 60_000)),
      recoveredDownMinutes,
      recoveredRestarts,
    };
  }

  function start() {
    if (timer !== null) return;
    timer = setIntervalImpl(() => { void tick(); }, intervalMs);
    timer?.unref?.();
  }

  function stop() {
    if (timer === null) return;
    clearIntervalImpl(timer);
    timer = null;
  }

  if (autostart) start();

  return { noteUpdate, notePollOk, noteError, tick, restart, status, start, stop, isSilent };
}
