// @ts-check
import {
  DEFAULT_SAMPLE_MS,
  MAX_LONGTASKS,
  MAX_TOP_SAMPLER_ITEMS,
  SAMPLE_MAX_MS,
  SAMPLE_MIN_MS
} from "./constants.mjs";
import {classifyFrames, roundMs} from "./models.mjs";

/** @typedef {import('../../types/api.d.ts').SamplerStatus} SamplerStatus */
/** @typedef {import('../../types/api.d.ts').FrameSource} FrameSource */
/** @typedef {import('../../types/api.d.ts').SocketChannelStat} SocketChannelStat */

/**
 * Clamp requested deep sampling duration into `[SAMPLE_MIN_MS, SAMPLE_MAX_MS]`
 * (`[5_000, 60_000]` ms), falling back to `DEFAULT_SAMPLE_MS` (`15_000` ms).
 * @param {unknown} durationMs
 * @returns {number}
 */
export function clampSampleDuration(durationMs) {
  const num = Number(durationMs);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_SAMPLE_MS;
  return Math.min(SAMPLE_MAX_MS, Math.max(SAMPLE_MIN_MS, Math.round(num)));
}

/**
 * Deeply freeze an object tree so `lastReport` remains strictly immutable.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (!value || typeof value !== "object") return value;
  Object.freeze(value);
  for (const prop of Object.values(value)) {
    if (prop && typeof prop === "object" && !Object.isFrozen(prop)) {
      deepFreeze(prop);
    }
  }
  return value;
}

/**
 * Default wall clock.
 * @returns {number}
 */
function defaultNow() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

/**
 * Timed deep sampler state machine: `idle` -> `sampling` -> `completed`.
 * Enforces a single anti-forget auto-stop timer, optional `PerformanceObserver("longtask")`
 * (capped at 100 entries and disconnected on stop), bounded frame spike metrics,
 * and socket burst deltas, producing an immutable frozen `lastReport`.
 */
export class DeepSampler {
  /** @type {SamplerStatus} */
  #status = "idle";
  #sessionSeq = 0;
  #startedAt = 0;
  #targetDurationMs = DEFAULT_SAMPLE_MS;
  /** @type {ReturnType<typeof setTimeout> | null} */
  #timer = null;
  /** @type {PerformanceObserver | null} */
  #longTaskObserver = null;
  #longTaskSupported = false;
  /** @type {Array<{ name: string; startTime: number; duration: number }>} */
  #longTasks = [];
  /** @type {number[]} */
  #tickerSamples = [];
  /** @type {number[]} */
  #rafSamples = [];
  /** @type {Map<string, { hookName: string; moduleId: string | null; calls: number; asyncCalls: number; totalMs: number; maxMs: number }>} */
  #hookStats = new Map();
  /** @type {Map<string, { moduleId: string; calls: number; asyncCalls: number; totalMs: number; maxMs: number }>} */
  #moduleStats = new Map();
  /** @type {Map<string, { inCount: number; outCount: number; inBytesEst: number; outBytesEst: number; maxPayloadEst: number; scope: string; moduleId: string | null }>} */
  #socketBaseline = new Map();
  /** @type {Map<string, { channel: string; scope: string; moduleId: string | null; inCount: number; outCount: number; bytesEst: number; maxPayloadEst: number }>} */
  #socketBursts = new Map();
  /** @type {Readonly<Record<string, unknown>> | null} */
  #lastReport = null;

  #now;
  #setTimeout;
  #clearTimeout;
  #PerfObserver;
  #getSocketSnapshot;
  #getCanvasConfig;
  #onStart;
  #onStop;
  #onUpdate;

  /**
   * @param {object} [options]
   * @param {() => number} [options.now]
   * @param {typeof setTimeout} [options.setTimeoutFn]
   * @param {typeof clearTimeout} [options.clearTimeoutFn]
   * @param {typeof PerformanceObserver} [options.PerformanceObserverClass]
   * @param {() => SocketChannelStat[]} [options.getSocketSnapshot]
   * @param {() => { noCanvas?: boolean; canvasReady?: boolean; maxFPS?: number; performanceMode?: number }} [options.getCanvasConfig]
   * @param {() => void} [options.onStart]
   * @param {(report: Readonly<Record<string, unknown>>) => void} [options.onStop]
   * @param {() => void} [options.onUpdate]
   */
  constructor(options = {}) {
    this.#now = options.now ?? defaultNow;
    this.#setTimeout = options.setTimeoutFn ?? globalThis.setTimeout.bind(globalThis);
    this.#clearTimeout = options.clearTimeoutFn ?? globalThis.clearTimeout.bind(globalThis);
    this.#PerfObserver = options.PerformanceObserverClass ?? globalThis.PerformanceObserver;
    this.#getSocketSnapshot = options.getSocketSnapshot ?? (() => []);
    this.#getCanvasConfig = options.getCanvasConfig ?? (() => ({}));
    this.#onStart = options.onStart ?? null;
    this.#onStop = options.onStop ?? null;
    this.#onUpdate = options.onUpdate ?? null;
  }

  /** @returns {SamplerStatus} */
  get status() {
    return this.#status;
  }

  /** @returns {Readonly<Record<string, unknown>> | null} */
  get lastReport() {
    return this.#lastReport;
  }

  /** @returns {boolean} */
  isActive() {
    return this.#status === "sampling";
  }

  /**
   * Return live sampler status and remaining countdown in ms.
   * @returns {{ state: SamplerStatus; durationMs: number; remainingMs: number; elapsedMs: number; startedAt: number | null }}
   */
  getState() {
    if (this.#status !== "sampling") {
      return {
        state: this.#status,
        durationMs: this.#targetDurationMs,
        remainingMs: 0,
        elapsedMs: 0,
        startedAt: this.#startedAt || null
      };
    }
    const elapsedMs = Math.max(0, roundMs(this.#now() - this.#startedAt));
    const remainingMs = Math.max(0, Math.round(this.#targetDurationMs - elapsedMs));
    return {
      state: this.#status,
      durationMs: this.#targetDurationMs,
      remainingMs,
      elapsedMs,
      startedAt: this.#startedAt
    };
  }

  /**
   * Start a timed deep sampling session. If already sampling, leaves the running
   * session intact without leaking timers.
   * @param {number} [durationMs]
   * @returns {ReturnType<DeepSampler["getState"]>}
   */
  start(durationMs = DEFAULT_SAMPLE_MS) {
    if (this.#status === "sampling") {
      return this.getState();
    }

    this.#targetDurationMs = clampSampleDuration(durationMs);
    this.#startedAt = roundMs(this.#now());
    this.#status = "sampling";
    this.#sessionSeq += 1;

    this.#longTasks = [];
    this.#tickerSamples = [];
    this.#rafSamples = [];
    this.#hookStats.clear();
    this.#moduleStats.clear();
    this.#socketBaseline.clear();
    this.#socketBursts.clear();

    for (const ch of this.#getSocketSnapshot()) {
      this.#socketBaseline.set(ch.channel, {
        inCount: ch.inCount,
        outCount: ch.outCount,
        inBytesEst: ch.inBytesEst,
        outBytesEst: ch.outBytesEst,
        maxPayloadEst: ch.maxPayloadEst,
        scope: ch.scope,
        moduleId: ch.moduleId
      });
    }

    this.#startLongTaskObserver();
    this.#timer = this.#setTimeout(() => {
      this.stop("timeout");
    }, this.#targetDurationMs);

    this.#onStart?.();
    this.#onUpdate?.();
    return this.getState();
  }

  /**
   * Stop an active sampling session (`"manual"` or `"timeout"`), clear timers,
   * disconnect `longtask` observers, and freeze `lastReport`.
   * @param {"manual" | "timeout"} [reason]
   * @returns {Readonly<Record<string, unknown>> | null}
   */
  stop(reason = "manual") {
    if (this.#status !== "sampling") {
      return this.#lastReport;
    }

    if (this.#timer !== null) {
      this.#clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#stopLongTaskObserver();

    const endedAt = roundMs(this.#now());
    const durationMs = Math.max(0, roundMs(endedAt - this.#startedAt));

    const hooks = Array.from(this.#hookStats.values(), entry => ({...entry}))
      .sort((a, b) => b.totalMs - a.totalMs || b.calls - a.calls || a.hookName.localeCompare(b.hookName))
      .slice(0, MAX_TOP_SAMPLER_ITEMS);

    const moduleHooks = Array.from(this.#moduleStats.values(), entry => ({...entry}))
      .sort((a, b) => b.totalMs - a.totalMs || b.calls - a.calls || a.moduleId.localeCompare(b.moduleId))
      .slice(0, MAX_TOP_SAMPLER_ITEMS);

    const hasTicker = this.#tickerSamples.length > 0;
    const primarySamples = hasTicker ? this.#tickerSamples : this.#rafSamples;
    /** @type {FrameSource} */
    const frameSource = hasTicker ? "ticker" : (this.#rafSamples.length > 0 ? "raf" : "none");
    const canvasCfg = this.#getCanvasConfig();
    const frameSummary = classifyFrames(primarySamples, {
      ...canvasCfg,
      active: true,
      source: frameSource,
      mainThreadSamples: this.#rafSamples
    });

    const longTaskTotalMs = roundMs(this.#longTasks.reduce((acc, item) => acc + item.duration, 0));
    const longTaskMaxMs = roundMs(this.#longTasks.reduce((acc, item) => Math.max(acc, item.duration), 0));

    const socketBursts = this.#finalizeSocketBursts();

    const report = deepFreeze({
      id: `sample-${this.#sessionSeq}`,
      reason,
      startedAt: this.#startedAt,
      endedAt,
      durationMs,
      targetDurationMs: this.#targetDurationMs,
      hooks,
      moduleHooks,
      frames: {
        source: frameSummary.source,
        count: primarySamples.length,
        fpsAvg: frameSummary.fpsAvg,
        fpsMin: frameSummary.fpsMin,
        p95FrameMs: frameSummary.p95FrameMs,
        maxFrameMs: frameSummary.maxFrameMs,
        dropSpikes: frameSummary.dropSpikes,
        mainThreadP95Ms: frameSummary.mainThreadP95Ms,
        mainThreadMaxMs: frameSummary.mainThreadMaxMs,
        mainThreadSpikes: frameSummary.mainThreadSpikes,
        capFps: frameSummary.capFps,
        capStatus: frameSummary.capStatus
      },
      longTasks: {
        supported: this.#longTaskSupported,
        count: this.#longTasks.length,
        totalMs: longTaskTotalMs,
        maxMs: longTaskMaxMs,
        entries: this.#longTasks.map(item => ({...item}))
      },
      socketBursts
    });

    this.#lastReport = report;
    this.#status = "completed";
    this.#onStop?.(report);
    this.#onUpdate?.();
    return report;
  }

  /**
   * Record a hook callback timing sample while sampling is active.
   * @param {string} hookName
   * @param {string | null | undefined} moduleId
   * @param {number} durationMs
   * @param {boolean} [isAsync]
   */
  recordHook(hookName, moduleId, durationMs, isAsync = false) {
    if (this.#status !== "sampling") return;
    const mod = typeof moduleId === "string" && moduleId ? moduleId : "unknown";
    const dt = Math.max(0, roundMs(durationMs));
    const key = `${hookName}\0${mod}`;

    let hookStat = this.#hookStats.get(key);
    if (!hookStat) {
      hookStat = {hookName, moduleId: moduleId ?? null, calls: 0, asyncCalls: 0, totalMs: 0, maxMs: 0};
      this.#hookStats.set(key, hookStat);
    }
    hookStat.calls += 1;
    if (isAsync) hookStat.asyncCalls += 1;
    hookStat.totalMs = roundMs(hookStat.totalMs + dt);
    if (dt > hookStat.maxMs) hookStat.maxMs = dt;

    let modStat = this.#moduleStats.get(mod);
    if (!modStat) {
      modStat = {moduleId: mod, calls: 0, asyncCalls: 0, totalMs: 0, maxMs: 0};
      this.#moduleStats.set(mod, modStat);
    }
    modStat.calls += 1;
    if (isAsync) modStat.asyncCalls += 1;
    modStat.totalMs = roundMs(modStat.totalMs + dt);
    if (dt > modStat.maxMs) modStat.maxMs = dt;
  }

  /**
   * Record one frame interval (ms) from either `"ticker"` or `"raf"` during active sampling.
   * @param {number} deltaMs
   * @param {"ticker" | "raf"} [source]
   */
  recordFrame(deltaMs, source = "raf") {
    if (this.#status !== "sampling") return;
    if (typeof deltaMs !== "number" || !Number.isFinite(deltaMs) || deltaMs <= 0) return;
    if (source === "ticker") this.#tickerSamples.push(deltaMs);
    else this.#rafSamples.push(deltaMs);
  }

  /**
   * Record one socket event delta during active sampling.
   * @param {{ channel: string; scope: string; moduleId: string | null; direction: "in" | "out"; bytes: number }} ev
   */
  recordSocketEvent(ev) {
    if (this.#status !== "sampling" || !ev?.channel) return;
    let burst = this.#socketBursts.get(ev.channel);
    if (!burst) {
      burst = {
        channel: ev.channel,
        scope: ev.scope || "other",
        moduleId: ev.moduleId ?? null,
        inCount: 0,
        outCount: 0,
        bytesEst: 0,
        maxPayloadEst: 0
      };
      this.#socketBursts.set(ev.channel, burst);
    }
    if (ev.direction === "in") burst.inCount += 1;
    else burst.outCount += 1;
    const bytes = Math.max(0, Number(ev.bytes) || 0);
    burst.bytesEst += bytes;
    if (bytes > burst.maxPayloadEst) burst.maxPayloadEst = bytes;
  }

  /**
   * Dispose any pending timer and observer on teardown.
   */
  dispose() {
    if (this.#timer !== null) {
      this.#clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#stopLongTaskObserver();
  }

  #startLongTaskObserver() {
    this.#longTaskSupported = false;
    const PerfObs = this.#PerfObserver;
    if (
      typeof PerfObs !== "function"
      || !Array.isArray(PerfObs.supportedEntryTypes)
      || !PerfObs.supportedEntryTypes.includes("longtask")
    ) {
      return;
    }

    try {
      this.#longTaskObserver = new PerfObs(list => {
        if (this.#status !== "sampling") return;
        for (const entry of list.getEntries()) {
          if (this.#longTasks.length >= MAX_LONGTASKS) break;
          this.#longTasks.push({
            name: String(entry.name || "self"),
            startTime: roundMs(entry.startTime),
            duration: roundMs(entry.duration)
          });
        }
      });
      this.#longTaskObserver.observe({entryTypes: ["longtask"]});
      this.#longTaskSupported = true;
    } catch {
      this.#longTaskObserver = null;
      this.#longTaskSupported = false;
    }
  }

  #stopLongTaskObserver() {
    if (!this.#longTaskObserver) return;
    try {
      this.#longTaskObserver.disconnect();
    } catch {
      // Ignore disconnect errors in partial environments.
    }
    this.#longTaskObserver = null;
  }

  /**
   * Merge direct socket burst events with baseline-diffed snapshot counts so both
   * event-stream recording and baseline deltas work accurately.
   */
  #finalizeSocketBursts() {
    if (this.#socketBursts.size > 0) {
      return Array.from(this.#socketBursts.values(), item => ({...item}))
        .sort((a, b) => (b.inCount + b.outCount) - (a.inCount + a.outCount) || b.bytesEst - a.bytesEst)
        .slice(0, MAX_TOP_SAMPLER_ITEMS);
    }

    /** @type {Array<{ channel: string; scope: string; moduleId: string | null; inCount: number; outCount: number; bytesEst: number; maxPayloadEst: number }>} */
    const diffs = [];
    for (const current of this.#getSocketSnapshot()) {
      const base = this.#socketBaseline.get(current.channel);
      const inCount = Math.max(0, current.inCount - (base?.inCount ?? 0));
      const outCount = Math.max(0, current.outCount - (base?.outCount ?? 0));
      const bytesEst = Math.max(
        0,
        (current.inBytesEst - (base?.inBytesEst ?? 0)) + (current.outBytesEst - (base?.outBytesEst ?? 0))
      );
      if (inCount === 0 && outCount === 0) continue;
      diffs.push({
        channel: current.channel,
        scope: current.scope,
        moduleId: current.moduleId,
        inCount,
        outCount,
        bytesEst,
        maxPayloadEst: current.maxPayloadEst
      });
    }
    diffs.sort((a, b) => (b.inCount + b.outCount) - (a.inCount + a.outCount) || b.bytesEst - a.bytesEst);
    return diffs.slice(0, MAX_TOP_SAMPLER_ITEMS);
  }
}
