// @ts-check
import {
  ASSET_KINDS,
  CORE_SOCKET_CHANNELS,
  DROP_SPIKE_MULTIPLIER,
  FPS_WINDOW_SIZE,
  MAX_FAILED_ASSETS,
  MAX_SCENE_RUNS,
  MAX_SOCKET_CHANNELS
} from "./constants.mjs";

/** @typedef {import('../../types/api.d.ts').WaterfallPhase} WaterfallPhase */
/** @typedef {import('../../types/api.d.ts').WaterfallModuleHookStat} WaterfallModuleHookStat */
/** @typedef {import('../../types/api.d.ts').WaterfallRun} WaterfallRun */
/** @typedef {import('../../types/api.d.ts').HookEntryRecord} HookEntryRecord */
/** @typedef {import('../../types/api.d.ts').HookGroupSummary} HookGroupSummary */
/** @typedef {import('../../types/api.d.ts').WrapperProbeResult} WrapperProbeResult */
/** @typedef {import('../../types/api.d.ts').FrameStatsSummary} FrameStatsSummary */
/** @typedef {import('../../types/api.d.ts').FrameSource} FrameSource */
/** @typedef {import('../../types/api.d.ts').CanvasLoadSummary} CanvasLoadSummary */
/** @typedef {import('../../types/api.d.ts').ClientEnvironmentSummary} ClientEnvironmentSummary */
/** @typedef {import('../../types/api.d.ts').SocketChannelStat} SocketChannelStat */
/** @typedef {import('../../types/api.d.ts').FailedAssetRecord} FailedAssetRecord */
/** @typedef {import('../../types/api.d.ts').CapStatus} CapStatus */

const SKIP_STACK_PATTERNS = [
  /\/modules\/runtime-monitor\/scripts\/probes\.mjs(?:[?:#\s)]|$)/i,
  /\/modules\/event-trace\/scripts\/attribution\.mjs(?:[?:#\s)]|$)/i,
  /\/runtime-monitor\/module\/scripts\/probes\.mjs(?:[?:#\s)]|$)/i,
  /\/event-trace\/module\/scripts\/attribution\.mjs(?:[?:#\s)]|$)/i
];

const MODULE_FRAME_RE = /(?:^|[\s(@/])modules\/([^/?#:\s)]+)\//;
const SYSTEM_FRAME_RE = /(?:^|[\s(@/])systems\/([^/?#:\s)]+)\//;
const CORE_FRAME_RE = /(?:^|[\s(@/])(?:client|common)\/[^/\s)]+|(?:^|[\s(@/])scripts\/(?:foundry|greensock|pixi)[^/\s)]*|(?:^|[\s(@/])foundry(?:\.min)?\.m?js/i;

const CACHE_BUST_KEYS = /^(?:\d{5,}|_|t|ts|cb|cachebust|bust|rand|r)$/i;

/**
 * Round a millisecond or float reading to two decimal places.
 * @param {number} value
 * @returns {number}
 */
export function roundMs(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

/**
 * Round to one decimal place.
 * @param {number} value
 * @returns {number}
 */
function round1(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10) / 10;
}

/**
 * Default monotonic clock helper.
 * @returns {number}
 */
function defaultNow() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

/**
 * Determine whether a normalized stack frame line belongs to an observer wrapper
 * that must be skipped during Hook registration attribution.
 * @param {string} line
 * @returns {boolean}
 */
export function shouldSkipAttributionFrame(line) {
  const normalized = line.replaceAll("\\", "/");
  return SKIP_STACK_PATTERNS.some(pattern => pattern.test(normalized));
}

/**
 * @typedef {object} HookAttributionResult
 * @property {"module" | "system" | "core" | "unknown"} kind
 * @property {string | null} id
 * @property {string | null} moduleId
 * @property {"stack" | "unknown"} attributionSource
 * @property {string | null} frame
 */

/**
 * Parse a JS stack trace from Chromium, Firefox, Safari, or Node to attribute
 * a Hook registration to a module, game system, Foundry core, or unknown.
 * @param {string | null | undefined} stack
 * @returns {HookAttributionResult}
 */
export function parseHookAttribution(stack) {
  if (typeof stack !== "string" || !stack.trim()) {
    return {kind: "unknown", id: null, moduleId: null, attributionSource: "unknown", frame: null};
  }

  /** @type {string | null} */
  let firstCoreFrame = null;
  const lines = stack.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const normalized = line.replaceAll("\\", "/");
    if (shouldSkipAttributionFrame(normalized)) continue;

    const moduleMatch = MODULE_FRAME_RE.exec(normalized);
    const systemMatch = SYSTEM_FRAME_RE.exec(normalized);

    if (moduleMatch && (!systemMatch || moduleMatch.index <= systemMatch.index)) {
      const id = safeDecode(moduleMatch[1]);
      return {kind: "module", id, moduleId: id, attributionSource: "stack", frame: line};
    }

    if (systemMatch) {
      const id = safeDecode(systemMatch[1]);
      return {kind: "system", id, moduleId: id, attributionSource: "stack", frame: line};
    }

    if (!firstCoreFrame && CORE_FRAME_RE.test(normalized)) {
      firstCoreFrame = line;
    }
  }

  if (firstCoreFrame) {
    return {kind: "core", id: "core", moduleId: "core", attributionSource: "stack", frame: firstCoreFrame};
  }

  return {kind: "unknown", id: null, moduleId: null, attributionSource: "unknown", frame: null};
}

/**
 * Safely decode URI path components.
 * @param {string} value
 * @returns {string}
 */
function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * @typedef {object} InternalWaterfallRun
 * @property {"boot" | `scene-${number}`} id
 * @property {"boot" | "scene"} kind
 * @property {string | null} sceneId
 * @property {string | null} sceneName
 * @property {number} startedAt
 * @property {number | null} finishedAt
 * @property {number | null} totalMs
 * @property {WaterfallPhase[]} phases
 * @property {Map<string, WaterfallModuleHookStat>} moduleHooks
 */

/**
 * Recompute concurrency flags across phases in a run.
 * Overlapping phases `[startA, endA)` and `[startB, endB)` both get `concurrent: true`,
 * while sequential phases touching only at boundary `endA === startB` do not.
 * @param {WaterfallPhase[]} phases
 */
function recomputePhaseConcurrency(phases) {
  for (const phase of phases) phase.concurrent = false;
  for (let i = 0; i < phases.length; i++) {
    const a = phases[i];
    const aStart = a.startMs;
    const aEnd = a.endMs ?? Number.POSITIVE_INFINITY;
    for (let j = i + 1; j < phases.length; j++) {
      const b = phases[j];
      const bStart = b.startMs;
      const bEnd = b.endMs ?? Number.POSITIVE_INFINITY;
      if (aStart < bEnd && bStart < aEnd) {
        a.concurrent = true;
        b.concurrent = true;
      }
    }
  }
}

/**
 * Clone an internal waterfall run into a plain public `WaterfallRun`.
 * @param {InternalWaterfallRun} run
 * @returns {WaterfallRun}
 */
function serializeWaterfallRun(run) {
  const moduleHooks = Array.from(run.moduleHooks.values(), stat => ({...stat}))
    .sort((a, b) => b.totalMs - a.totalMs || b.hookCount - a.hookCount || a.moduleId.localeCompare(b.moduleId));
  return {
    id: run.id,
    kind: run.kind,
    sceneId: run.sceneId,
    sceneName: run.sceneName,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    totalMs: run.totalMs,
    phases: run.phases.map(phase => ({...phase})),
    moduleHooks
  };
}

/**
 * Tracks startup (`boot`) and a bounded ring buffer of recent scene switch waterfalls.
 * Concurrent phases are tracked with relative timestamps; `totalMs` always reflects
 * wall-clock span rather than the sum of overlapping phase durations.
 */
export class WaterfallTracker {
  #maxSceneRuns;
  #now;
  /** @type {InternalWaterfallRun | null} */
  #boot = null;
  /** @type {InternalWaterfallRun[]} */
  #scenes = [];
  #sceneSeq = 0;

  /**
   * @param {object} [options]
   * @param {number} [options.maxSceneRuns]
   * @param {() => number} [options.now]
   */
  constructor({maxSceneRuns = MAX_SCENE_RUNS, now = defaultNow} = {}) {
    this.#maxSceneRuns = Math.max(1, Number(maxSceneRuns) || MAX_SCENE_RUNS);
    this.#now = now;
  }

  /**
   * Start or reset the boot waterfall run.
   * @param {number} [at]
   * @returns {WaterfallRun}
   */
  startBoot(at = this.#now()) {
    this.#boot = {
      id: "boot",
      kind: "boot",
      sceneId: null,
      sceneName: null,
      startedAt: roundMs(at),
      finishedAt: null,
      totalMs: null,
      phases: [],
      moduleHooks: new Map()
    };
    return serializeWaterfallRun(this.#boot);
  }

  /**
   * Start a new scene-switch waterfall run, evicting the oldest if beyond capacity.
   * Any unfinished previous scene run is closed cleanly first.
   * @param {{ id?: string | null; name?: string | null } | null} [scene]
   * @param {number} [at]
   * @returns {WaterfallRun}
   */
  startScene(scene = null, at = this.#now()) {
    const activeScene = this.#activeScene();
    if (activeScene) this.#finishInternalRun(activeScene, at);

    this.#sceneSeq += 1;
    /** @type {InternalWaterfallRun} */
    const run = {
      id: `scene-${this.#sceneSeq}`,
      kind: "scene",
      sceneId: typeof scene?.id === "string" ? scene.id : null,
      sceneName: typeof scene?.name === "string" ? scene.name : null,
      startedAt: roundMs(at),
      finishedAt: null,
      totalMs: null,
      phases: [],
      moduleHooks: new Map()
    };
    this.#scenes.push(run);
    while (this.#scenes.length > this.#maxSceneRuns) {
      this.#scenes.shift();
    }
    return serializeWaterfallRun(run);
  }

  /**
   * Begin a phase span on the target or currently active run.
   * @param {WaterfallPhase["name"]} phaseName
   * @param {number} [at]
   * @param {"boot" | "scene"} [runKind]
   */
  beginPhase(phaseName, at = this.#now(), runKind) {
    const run = this.#resolveRun(runKind);
    if (!run || run.finishedAt !== null) return;
    const existing = run.phases.find(p => p.name === phaseName && p.endMs === null);
    if (existing) return;

    const startMs = Math.max(0, roundMs(at - run.startedAt));
    run.phases.push({
      name: phaseName,
      startMs,
      endMs: null,
      durationMs: null,
      concurrent: false
    });
    recomputePhaseConcurrency(run.phases);
  }

  /**
   * End an open phase span on the target or currently active run.
   * @param {WaterfallPhase["name"]} phaseName
   * @param {number} [at]
   * @param {"boot" | "scene"} [runKind]
   */
  endPhase(phaseName, at = this.#now(), runKind) {
    const run = this.#resolveRun(runKind);
    if (!run) return;
    let target = null;
    for (let i = run.phases.length - 1; i >= 0; i--) {
      if (run.phases[i].name === phaseName && run.phases[i].endMs === null) {
        target = run.phases[i];
        break;
      }
    }
    if (!target) return;

    const endMs = Math.max(target.startMs, roundMs(at - run.startedAt));
    target.endMs = endMs;
    target.durationMs = roundMs(endMs - target.startMs);
    recomputePhaseConcurrency(run.phases);
  }

  /**
   * Finish the active run, closing any open phases and computing wall-clock `totalMs`.
   * @param {number} [at]
   * @param {"boot" | "scene"} [runKind]
   * @returns {WaterfallRun | null}
   */
  finishRun(at = this.#now(), runKind) {
    const run = this.#resolveRun(runKind);
    if (!run) return null;
    this.#finishInternalRun(run, at);
    return serializeWaterfallRun(run);
  }

  /**
   * Update scene metadata on the currently active run (e.g. when `canvasReady` provides scene info).
   * @param {{ id?: string | null; name?: string | null } | null} scene
   * @param {"boot" | "scene"} [runKind]
   */
  setSceneMeta(scene, runKind) {
    const run = this.#resolveRun(runKind);
    if (!run || !scene) return;
    if (typeof scene.id === "string") run.sceneId = scene.id;
    if (typeof scene.name === "string") run.sceneName = scene.name;
  }

  /**
   * Accumulate hook timing attributed to a module/package during active runs.
   * @param {string | null | undefined} moduleId
   * @param {number} durationMs
   * @param {boolean} [isAsync]
   */
  recordHookCall(moduleId, durationMs, isAsync = false) {
    const id = typeof moduleId === "string" && moduleId ? moduleId : "unknown";
    const dt = Math.max(0, roundMs(durationMs));
    const activeRuns = this.#activeRuns();
    for (const run of activeRuns) {
      let stat = run.moduleHooks.get(id);
      if (!stat) {
        stat = {moduleId: id, hookCount: 0, asyncCount: 0, totalMs: 0, maxMs: 0};
        run.moduleHooks.set(id, stat);
      }
      stat.hookCount += 1;
      if (isAsync) stat.asyncCount += 1;
      stat.totalMs = roundMs(stat.totalMs + dt);
      stat.maxMs = Math.max(stat.maxMs, dt);
    }
  }

  /** @returns {boolean} */
  isBootActive() {
    return Boolean(this.#boot && this.#boot.finishedAt === null);
  }

  /** @returns {boolean} */
  isActive() {
    return this.isBootActive() || Boolean(this.#activeScene());
  }

  /** @returns {WaterfallRun | null} */
  getBoot() {
    return this.#boot ? serializeWaterfallRun(this.#boot) : null;
  }

  /** @returns {WaterfallRun[]} */
  getScenes() {
    return this.#scenes.map(serializeWaterfallRun);
  }

  /** @returns {number | null} */
  getReadyMs() {
    return this.#boot?.totalMs ?? null;
  }

  /** @returns {number | null} */
  getLastSceneSwitchMs() {
    for (let i = this.#scenes.length - 1; i >= 0; i--) {
      if (this.#scenes[i].totalMs !== null) return this.#scenes[i].totalMs;
    }
    return null;
  }

  /** @returns {InternalWaterfallRun | null} */
  #activeScene() {
    for (let i = this.#scenes.length - 1; i >= 0; i--) {
      if (this.#scenes[i].finishedAt === null) return this.#scenes[i];
    }
    return null;
  }

  /** @returns {InternalWaterfallRun[]} */
  #activeRuns() {
    /** @type {InternalWaterfallRun[]} */
    const list = [];
    if (this.#boot && this.#boot.finishedAt === null) list.push(this.#boot);
    for (const scene of this.#scenes) {
      if (scene.finishedAt === null) list.push(scene);
    }
    return list;
  }

  /**
   * @param {"boot" | "scene"} [runKind]
   * @returns {InternalWaterfallRun | null}
   */
  #resolveRun(runKind) {
    if (runKind === "boot") return this.#boot;
    if (runKind === "scene") return this.#activeScene() ?? this.#scenes.at(-1) ?? null;
    return this.#activeScene() ?? (this.isBootActive() ? this.#boot : null);
  }

  /**
   * @param {InternalWaterfallRun} run
   * @param {number} at
   */
  #finishInternalRun(run, at) {
    if (run.finishedAt !== null) return;
    const endAt = Math.max(run.startedAt, roundMs(at));
    const endOffset = Math.max(0, roundMs(endAt - run.startedAt));
    for (const phase of run.phases) {
      if (phase.endMs === null) {
        const clampedEnd = Math.max(phase.startMs, endOffset);
        phase.endMs = clampedEnd;
        phase.durationMs = roundMs(clampedEnd - phase.startMs);
      }
    }
    recomputePhaseConcurrency(run.phases);
    run.finishedAt = endAt;
    run.totalMs = roundMs(endAt - run.startedAt);
  }
}

/**
 * Aggregate individual hook listener records by `hookName` and mark contention
 * when more than one module/package or more than one callback is attached.
 * @param {Iterable<HookEntryRecord>} entries
 * @param {Map<string, { totalMs: number; maxMs: number; calls: number }>} [groupCallTotals]
 * @returns {HookGroupSummary[]}
 */
export function aggregateHookGroups(entries, groupCallTotals) {
  /** @type {Map<string, HookEntryRecord[]>} */
  const byHook = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.hookName !== "string") continue;
    let group = byHook.get(entry.hookName);
    if (!group) {
      group = [];
      byHook.set(entry.hookName, group);
    }
    group.push({...entry});
  }

  /** @type {HookGroupSummary[]} */
  const groups = [];
  for (const [hookName, list] of byHook.entries()) {
    list.sort((a, b) => a.order - b.order);
    const moduleIds = new Set();
    let entriesTotal = 0;
    let maxMs = 0;
    for (const entry of list) {
      if (entry.moduleId) moduleIds.add(entry.moduleId);
      entriesTotal += Number(entry.totalMs) || 0;
      if ((Number(entry.maxMs) || 0) > maxMs) maxMs = Number(entry.maxMs) || 0;
    }
    const callStat = groupCallTotals?.get(hookName);
    const totalMs = roundMs(Math.max(entriesTotal, Number(callStat?.totalMs) || 0));
    maxMs = roundMs(Math.max(maxMs, Number(callStat?.maxMs) || 0));

    groups.push({
      hookName,
      count: list.length,
      moduleCount: moduleIds.size,
      contended: moduleIds.size > 1 || list.length > 1,
      totalMs,
      maxMs,
      entries: list
    });
  }

  groups.sort((a, b) => (
    b.totalMs - a.totalMs
    || Number(b.contended) - Number(a.contended)
    || b.count - a.count
    || a.hookName.localeCompare(b.hookName)
  ));
  return groups;
}

/**
 * Normalize an external `libWrapper` read-only probe result safely.
 * Never throws; malformed or unreadable payloads collapse to `state: "unreadable"`.
 * @param {unknown} raw
 * @returns {WrapperProbeResult}
 */
export function normalizeWrapperProbe(raw) {
  try {
    if (raw === null || raw === undefined || raw === false) {
      return {state: "absent", chains: []};
    }
    if (typeof raw !== "object") {
      return {state: "unreadable", chains: []};
    }

    const record = /** @type {Record<string, unknown>} */ (raw);
    if (record.state === "absent" || record.absent === true) {
      return {state: "absent", chains: []};
    }
    if (record.state === "unreadable") {
      return {state: "unreadable", chains: []};
    }
    if (record.state !== undefined && record.state !== "ok") {
      return {state: "unreadable", chains: []};
    }
    if (!Array.isArray(record.chains)) {
      return {state: "unreadable", chains: []};
    }

    /** @type {WrapperProbeResult["chains"]} */
    const chains = [];
    for (const item of record.chains) {
      if (!item || typeof item !== "object") return {state: "unreadable", chains: []};
      const chain = /** @type {Record<string, unknown>} */ (item);
      if (typeof chain.target !== "string" || !chain.target.trim()) {
        return {state: "unreadable", chains: []};
      }
      if (!Array.isArray(chain.wrappers)) {
        return {state: "unreadable", chains: []};
      }

      /** @type {Array<{ moduleId: string; mode: string; order: number }>} */
      const wrappers = [];
      for (let i = 0; i < chain.wrappers.length; i++) {
        const wRaw = chain.wrappers[i];
        if (!wRaw || typeof wRaw !== "object") return {state: "unreadable", chains: []};
        const w = /** @type {Record<string, unknown>} */ (wRaw);
        const moduleId = typeof w.moduleId === "string" && w.moduleId.trim()
          ? w.moduleId.trim()
          : (typeof w.module === "string" && w.module.trim() ? w.module.trim() : null);
        if (!moduleId) return {state: "unreadable", chains: []};

        const mode = typeof w.mode === "string" && w.mode.trim()
          ? w.mode.trim()
          : (typeof w.type === "string" && w.type.trim() ? w.type.trim() : "WRAPPER");
        const orderNum = Number(w.order ?? w.priority ?? i);
        const order = Number.isFinite(orderNum) ? orderNum : i;
        wrappers.push({moduleId, mode, order});
      }

      wrappers.sort((a, b) => a.order - b.order);
      const distinctModules = new Set(wrappers.map(w => w.moduleId));
      chains.push({
        target: chain.target.trim(),
        contended: wrappers.length > 1 || distinctModules.size > 1,
        wrappers
      });
    }

    chains.sort((a, b) => (
      Number(b.contended) - Number(a.contended)
      || b.wrappers.length - a.wrappers.length
      || a.target.localeCompare(b.target)
    ));
    return {state: "ok", chains};
  } catch {
    return {state: "unreadable", chains: []};
  }
}

/**
 * Resolve Foundry's effective FPS cap matching `Canvas#_configurePerformanceMode`:
 * `performanceMode === 3 (MAX)` paired with `maxFPS === 60` yields effective cap `0` (uncapped).
 * @param {number} rawMaxFps
 * @param {number} performanceMode
 * @returns {number}
 */
export function resolveEffectiveFpsCap(rawMaxFps, performanceMode) {
  const fps = Number(rawMaxFps);
  const mode = Number(performanceMode);
  if (!Number.isFinite(fps) || fps <= 0) return 0;
  if (mode === 3 && fps === 60) return 0;
  return fps;
}

/**
 * Filter positive finite frame intervals within the rolling window.
 * @param {unknown} samples
 * @returns {number[]}
 */
function filterFrameSamples(samples) {
  return (Array.isArray(samples) ? samples : [])
    .slice(-FPS_WINDOW_SIZE)
    .filter(v => typeof v === "number" && Number.isFinite(v) && v > 0);
}

/**
 * Compute avg, P95, and max duration (ms) for a list of positive intervals.
 * @param {number[]} valid
 * @returns {{ avgMs: number; p95Ms: number; maxMs: number }}
 */
function summarizeIntervalStats(valid) {
  if (!valid.length) return {avgMs: 0, p95Ms: 0, maxMs: 0};
  let sum = 0;
  let maxMs = 0;
  for (const ms of valid) {
    sum += ms;
    if (ms > maxMs) maxMs = ms;
  }
  const sorted = [...valid].sort((a, b) => a - b);
  const p95Idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return {
    avgMs: sum / valid.length,
    p95Ms: roundMs(sorted[p95Idx]),
    maxMs: roundMs(maxMs)
  };
}

/**
 * Summarize main-thread rAF intervals independently from canvas ticker FPS.
 * @param {number[]} samples
 * @returns {{ mainThreadP95Ms: number; mainThreadMaxMs: number; mainThreadSpikes: number }}
 */
function summarizeMainThreadSamples(samples) {
  if (!samples.length) {
    return {mainThreadP95Ms: 0, mainThreadMaxMs: 0, mainThreadSpikes: 0};
  }
  const {avgMs, p95Ms, maxMs} = summarizeIntervalStats(samples);
  const threshold = Math.max(1000 / 60, avgMs) * DROP_SPIKE_MULTIPLIER;
  return {
    mainThreadP95Ms: p95Ms,
    mainThreadMaxMs: maxMs,
    mainThreadSpikes: samples.filter(ms => ms > threshold).length
  };
}

/**
 * Classify frame timings against Foundry's `core.maxFPS`, `core.performanceMode`, and `core.noCanvas`.
 * Distinguishes unmeasured idle state (`capStatus: "idle"`) from real frame drops (`"below-cap"`).
 * @param {number[]} samples Frame delta durations in milliseconds.
 * @param {object} [options]
 * @param {boolean} [options.noCanvas]
 * @param {boolean} [options.canvasReady]
 * @param {number} [options.maxFPS]
 * @param {number} [options.performanceMode]
 * @param {boolean} [options.active]
 * @param {FrameSource} [options.source]
 * @param {number[]} [options.mainThreadSamples]
 * @returns {FrameStatsSummary}
 */
export function classifyFrames(samples, options = {}) {
  const noCanvas = Boolean(options.noCanvas);
  const canvasReady = options.canvasReady !== false;
  const rawMaxFps = options.maxFPS ?? 60;
  const performanceMode = Number.isFinite(Number(options.performanceMode))
    ? Number(options.performanceMode)
    : 2;
  const capFps = resolveEffectiveFpsCap(rawMaxFps, performanceMode);
  const active = Boolean(options.active);
  const explicitSource = options.source === "ticker" || options.source === "raf" || options.source === "none"
    ? options.source
    : undefined;

  if (noCanvas || !canvasReady) {
    return {
      active,
      source: "none",
      fpsAvg: 0,
      fpsMin: 0,
      p95FrameMs: 0,
      maxFrameMs: 0,
      dropSpikes: 0,
      mainThreadP95Ms: 0,
      mainThreadMaxMs: 0,
      mainThreadSpikes: 0,
      capFps,
      performanceMode,
      capStatus: "no-canvas"
    };
  }

  const valid = filterFrameSamples(samples);
  if (!valid.length) {
    const mtValid = Array.isArray(options.mainThreadSamples) ? filterFrameSamples(options.mainThreadSamples) : [];
    const mtStats = summarizeMainThreadSamples(mtValid);
    return {
      active,
      source: explicitSource ?? "none",
      fpsAvg: 0,
      fpsMin: 0,
      p95FrameMs: 0,
      maxFrameMs: 0,
      dropSpikes: 0,
      ...mtStats,
      capFps,
      performanceMode,
      capStatus: "idle"
    };
  }

  const source = explicitSource && explicitSource !== "none" ? explicitSource : "raf";
  const mtValid = Array.isArray(options.mainThreadSamples)
    ? filterFrameSamples(options.mainThreadSamples)
    : (source === "raf" ? valid : []);
  const mtStats = summarizeMainThreadSamples(mtValid);

  const {avgMs: avgFrameMs, p95Ms: p95FrameMs, maxMs: maxFrameMs} = summarizeIntervalStats(valid);
  const fpsAvg = round1(1000 / avgFrameMs);
  const fpsMin = round1(1000 / maxFrameMs);

  const targetFrameMs = capFps > 0 ? 1000 / capFps : Math.max(1000 / 60, avgFrameMs);
  const spikeThreshold = targetFrameMs * DROP_SPIKE_MULTIPLIER;
  const dropSpikes = valid.filter(ms => ms > spikeThreshold).length;

  /** @type {CapStatus} */
  let capStatus;
  if (capFps === 0) {
    capStatus = "uncapped";
  } else if (fpsAvg >= capFps * 0.9 && dropSpikes === 0) {
    capStatus = "capped";
  } else {
    capStatus = "below-cap";
  }

  return {
    active,
    source,
    fpsAvg,
    fpsMin,
    p95FrameMs,
    maxFrameMs,
    dropSpikes,
    ...mtStats,
    capFps,
    performanceMode,
    capStatus
  };
}

/**
 * Bounded shallow byte-size estimator with depth <= 4, node budget <= 64,
 * and WeakSet cycle guard. Never invokes `JSON.stringify` on arbitrary Foundry objects.
 * @param {unknown} value
 * @param {object} [options]
 * @param {number} [options.maxDepth]
 * @param {number} [options.maxNodes]
 * @returns {number}
 */
export function estimatePayloadBytes(value, {maxDepth = 4, maxNodes = 64} = {}) {
  const depthLimit = Math.min(4, Math.max(0, Math.floor(maxDepth)));
  const nodeLimit = Math.min(64, Math.max(1, Math.floor(maxNodes)));
  const seen = new WeakSet();
  let nodes = 0;
  let bytes = 0;

  /**
   * @param {unknown} current
   * @param {number} depth
   */
  const visit = (current, depth) => {
    if (nodes >= nodeLimit) return;
    nodes += 1;

    if (current === null || current === undefined) {
      bytes += 4;
      return;
    }

    switch (typeof current) {
      case "boolean":
        bytes += 4;
        return;
      case "number":
      case "symbol":
        bytes += 8;
        return;
      case "bigint":
        bytes += 16;
        return;
      case "string":
        bytes += 2 + current.length * 2;
        return;
      case "function":
        bytes += 32;
        return;
      case "object":
        break;
      default:
        bytes += 8;
        return;
    }

    if (seen.has(current)) {
      bytes += 8;
      return;
    }
    seen.add(current);

    if (current instanceof ArrayBuffer) {
      bytes += current.byteLength;
      return;
    }
    if (ArrayBuffer.isView(current)) {
      bytes += current.byteLength;
      return;
    }
    if (typeof Blob !== "undefined" && current instanceof Blob) {
      bytes += current.size;
      return;
    }
    if (current instanceof Date || current instanceof RegExp) {
      bytes += 24;
      return;
    }

    if (depth >= depthLimit) {
      bytes += 16;
      return;
    }

    if (Array.isArray(current)) {
      bytes += 4;
      for (let i = 0; i < current.length && nodes < nodeLimit; i++) {
        visit(current[i], depth + 1);
      }
      return;
    }

    if (current instanceof Map) {
      bytes += 8;
      for (const [k, v] of current.entries()) {
        if (nodes >= nodeLimit) break;
        visit(k, depth + 1);
        if (nodes >= nodeLimit) break;
        visit(v, depth + 1);
      }
      return;
    }

    if (current instanceof Set) {
      bytes += 8;
      for (const item of current.values()) {
        if (nodes >= nodeLimit) break;
        visit(item, depth + 1);
      }
      return;
    }

    bytes += 8;
    let keys;
    try {
      keys = Object.keys(current);
    } catch {
      return;
    }
    const obj = /** @type {Record<string, unknown>} */ (current);
    for (const key of keys) {
      if (nodes >= nodeLimit) break;
      bytes += 2 + key.length * 2;
      let prop;
      try {
        prop = obj[key];
      } catch {
        prop = undefined;
      }
      visit(prop, depth + 1);
    }
  };

  visit(value, 0);
  return Math.max(0, Math.round(bytes));
}

/**
 * Normalize a static asset URL: strip Foundry `getCacheBustURL` / cache-buster
 * query parameters for deduplication, and strip same-origin scheme/host/port
 * to keep local paths relative and avoid leaking host addresses.
 * @param {string | null | undefined} rawUrl
 * @param {object} [options]
 * @param {string} [options.origin]
 * @returns {string}
 */
export function normalizeAssetUrl(rawUrl, options = {}) {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith("data:")) {
    const comma = trimmed.indexOf(",");
    const prefix = comma > 0 ? trimmed.slice(0, comma) : "data:";
    return `${prefix},[omitted]`;
  }

  const origin = options.origin
    ?? (typeof globalThis.location?.origin === "string" && globalThis.location.origin !== "null"
      ? globalThis.location.origin
      : "http://localhost");

  try {
    const parsed = new URL(trimmed, origin);
    for (const key of [...parsed.searchParams.keys()]) {
      if (CACHE_BUST_KEYS.test(key)) {
        parsed.searchParams.delete(key);
      }
    }
    const search = parsed.searchParams.toString();
    const suffix = `${search ? `?${search}` : ""}${parsed.hash}`;
    if (parsed.origin === origin) {
      return `${parsed.pathname}${suffix}`;
    }
    return `${parsed.origin}${parsed.pathname}${suffix}`;
  } catch {
    return trimmed.replace(/[?&](?:\d{5,}|_|t|ts|cb|cachebust|bust|rand|r)=[^&#]*/gi, "")
      .replace(/[?&]$/, "");
  }
}

/**
 * Classify a Foundry socket channel into core, module, or other.
 * @param {string} channel
 * @returns {{ scope: "core" | "module" | "other"; moduleId: string | null }}
 */
export function classifySocketChannel(channel) {
  if (typeof channel !== "string" || !channel) {
    return {scope: "other", moduleId: null};
  }
  if (channel.startsWith("module.")) {
    const rest = channel.slice("module.".length);
    const moduleId = rest.split(/[./\s]/)[0] || null;
    return {scope: "module", moduleId};
  }
  if (CORE_SOCKET_CHANNELS.has(channel) || channel.startsWith("core.")) {
    return {scope: "core", moduleId: null};
  }
  return {scope: "other", moduleId: null};
}

/**
 * Tracks Socket.IO incoming/outgoing traffic per channel with a 256-channel LRU cap.
 */
export class SocketTracker {
  #maxChannels;
  #now;
  /** @type {Map<string, SocketChannelStat>} */
  #channels = new Map();
  #totalEvents = 0;

  /**
   * @param {object} [options]
   * @param {number} [options.maxChannels]
   * @param {() => number} [options.now]
   */
  constructor({maxChannels = MAX_SOCKET_CHANNELS, now = () => Date.now()} = {}) {
    this.#maxChannels = Math.max(1, Number(maxChannels) || MAX_SOCKET_CHANNELS);
    this.#now = now;
  }

  /**
   * Record one socket incoming or outgoing event.
   * @param {"in" | "out"} direction
   * @param {string} channel
   * @param {unknown} [args]
   * @param {number} [at]
   * @returns {{ channel: string; scope: "core" | "module" | "other"; moduleId: string | null; direction: "in" | "out"; bytes: number; lastSeenAt: number }}
   */
  record(direction, channel, args, at = this.#now()) {
    const key = typeof channel === "string" && channel ? channel : "(unknown)";
    const bytes = estimatePayloadBytes(args);
    const {scope, moduleId} = classifySocketChannel(key);
    this.#totalEvents += 1;

    let stat = this.#channels.get(key);
    if (stat) {
      // Refresh LRU ordering by re-inserting at the tail.
      this.#channels.delete(key);
      this.#channels.set(key, stat);
    } else {
      while (this.#channels.size >= this.#maxChannels) {
        const oldestKey = this.#channels.keys().next().value;
        if (oldestKey === undefined) break;
        this.#channels.delete(oldestKey);
      }
      stat = {
        channel: key,
        scope,
        moduleId,
        inCount: 0,
        outCount: 0,
        inBytesEst: 0,
        outBytesEst: 0,
        maxPayloadEst: 0,
        lastSeenAt: at
      };
      this.#channels.set(key, stat);
    }

    if (direction === "in") {
      stat.inCount += 1;
      stat.inBytesEst += bytes;
    } else {
      stat.outCount += 1;
      stat.outBytesEst += bytes;
    }
    if (bytes > stat.maxPayloadEst) stat.maxPayloadEst = bytes;
    stat.lastSeenAt = at;

    return {channel: key, scope, moduleId, direction, bytes, lastSeenAt: at};
  }

  /** @returns {SocketChannelStat[]} */
  list() {
    return Array.from(this.#channels.values(), stat => ({...stat}))
      .sort((a, b) => (
        (b.inCount + b.outCount) - (a.inCount + a.outCount)
        || (b.inBytesEst + b.outBytesEst) - (a.inBytesEst + a.outBytesEst)
        || a.channel.localeCompare(b.channel)
      ));
  }

  /** @returns {number} */
  totalEvents() {
    return this.#totalEvents;
  }

  /** @returns {number} */
  size() {
    return this.#channels.size;
  }

  clear() {
    this.#channels.clear();
    this.#totalEvents = 0;
  }
}

/**
 * Tracks deduplicated failed static asset loads within the session (max 200 entries).
 */
export class FailedAssetTracker {
  #maxEntries;
  #now;
  #origin;
  /** @type {Map<string, FailedAssetRecord>} */
  #entries = new Map();

  /**
   * @param {object} [options]
   * @param {number} [options.maxEntries]
   * @param {() => number} [options.now]
   * @param {string} [options.origin]
   */
  constructor({maxEntries = MAX_FAILED_ASSETS, now = () => Date.now(), origin} = {}) {
    this.#maxEntries = Math.max(1, Number(maxEntries) || MAX_FAILED_ASSETS);
    this.#now = now;
    this.#origin = origin;
  }

  /**
   * Record a failed static asset load.
   * @param {object} input
   * @param {string} input.url
   * @param {FailedAssetRecord["kind"]} [input.kind]
   * @param {number} [input.at]
   * @param {string | null} [input.sceneId]
   * @param {string | null} [input.sceneName]
   * @param {string | null} [input.sourceHint]
   * @param {string} [input.reason]
   * @returns {FailedAssetRecord | null}
   */
  record(input) {
    const normalizedUrl = normalizeAssetUrl(input?.url, {origin: this.#origin});
    if (!normalizedUrl) return null;
    const kind = ASSET_KINDS.includes(input?.kind ?? "other")
      ? /** @type {FailedAssetRecord["kind"]} */ (input.kind)
      : "other";
    const key = `${kind}:${normalizedUrl}`;
    const at = Number.isFinite(Number(input?.at)) ? Number(input.at) : this.#now();

    let record = this.#entries.get(key);
    if (record) {
      this.#entries.delete(key);
      this.#entries.set(key, record);
      record.count += 1;
      record.lastAt = at;
      if (input.sceneId !== undefined) record.sceneId = input.sceneId ?? null;
      if (input.sceneName !== undefined) record.sceneName = input.sceneName ?? null;
      if (input.sourceHint) record.sourceHint = input.sourceHint;
      if (input.reason) record.reason = input.reason;
    } else {
      while (this.#entries.size >= this.#maxEntries) {
        const oldestKey = this.#entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.#entries.delete(oldestKey);
      }
      record = {
        url: normalizedUrl,
        kind,
        count: 1,
        firstAt: at,
        lastAt: at,
        sceneId: input?.sceneId ?? null,
        sceneName: input?.sceneName ?? null,
        sourceHint: input?.sourceHint ?? null,
        reason: input?.reason || "failed"
      };
      this.#entries.set(key, record);
    }
    return {...record};
  }

  /** @returns {FailedAssetRecord[]} */
  list() {
    return Array.from(this.#entries.values(), item => ({...item}))
      .sort((a, b) => b.lastAt - a.lastAt || b.count - a.count || a.url.localeCompare(b.url));
  }

  /** @returns {number} */
  count() {
    return this.#entries.size;
  }

  clear() {
    this.#entries.clear();
  }
}

/**
 * Count elements in a Set, Map, Array, or generic Iterable safely.
 * @param {unknown} collection
 * @returns {number}
 */
function countCollection(collection) {
  if (!collection || typeof collection !== "object") return 0;
  if ("size" in collection && typeof collection.size === "number") return collection.size;
  if (Array.isArray(collection)) return collection.length;
  if (Symbol.iterator in collection) {
    let n = 0;
    for (const _item of /** @type {Iterable<unknown>} */ (collection)) n += 1;
    return n;
  }
  return 0;
}

/**
 * Detect whether a PIXI filter represents a blur filter without coupling to third-party packages.
 * @param {Record<string, unknown>} filter
 * @returns {boolean}
 */
function isBlurFilter(filter) {
  const ctorName = typeof filter.constructor?.name === "string" ? filter.constructor.name : "";
  if (/blur/i.test(ctorName)) return true;
  return filter.blur !== undefined || filter.blurX !== undefined;
}

/**
 * Extract texture backing dimensions safely for approximate RGBA8 byte estimation.
 * @param {unknown} tex
 * @param {Set<object>} seenTextures
 * @returns {number}
 */
function textureBytes(tex, seenTextures) {
  if (!tex || typeof tex !== "object") return 0;
  const t = /** @type {Record<string, unknown>} */ (tex);
  const base = /** @type {Record<string, unknown>} */ (
    (t.baseTexture && typeof t.baseTexture === "object" ? t.baseTexture : null)
    ?? (t.source && typeof t.source === "object" ? t.source : null)
    ?? t
  );
  if (seenTextures.has(base)) return 0;
  seenTextures.add(base);
  const w = Number(base.realWidth ?? base.pixelWidth ?? base.width ?? t.width ?? 0);
  const h = Number(base.realHeight ?? base.pixelHeight ?? base.height ?? t.height ?? 0);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return 0;
  return Math.round(w * h * 4);
}

/**
 * Normalize an optional non-negative byte count, or return `null` when unavailable.
 * @param {unknown} raw
 * @returns {number | null}
 */
function normalizeOptionalBytes(raw) {
  if (raw === null || raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/**
 * Normalize client hardware/WebGL/network baseline fields for reports and UI.
 * @param {Partial<ClientEnvironmentSummary>} [input]
 * @returns {ClientEnvironmentSummary}
 */
export function buildClientEnvironment(input = {}) {
  const latencyRaw = input.latencyMs;
  const latencyNum = latencyRaw === null || latencyRaw === undefined ? NaN : Number(latencyRaw);
  const latencyMs = Number.isFinite(latencyNum) && latencyNum >= 0 ? Math.round(latencyNum) : null;

  const gpuRenderer = typeof input.gpuRenderer === "string" && input.gpuRenderer.trim()
    ? input.gpuRenderer.trim()
    : null;

  const maxTexRaw = input.maxTextureSize;
  const maxTexNum = maxTexRaw === null || maxTexRaw === undefined ? NaN : Number(maxTexRaw);
  const maxTextureSize = Number.isFinite(maxTexNum) && maxTexNum > 0 ? Math.round(maxTexNum) : null;

  const webGL2 = typeof input.webGL2 === "boolean" ? input.webGL2 : null;
  const softwareRenderer = Boolean(
    input.softwareRenderer || (gpuRenderer && /swiftshader/i.test(gpuRenderer))
  );

  const perfRaw = Number(input.performanceMode);
  const performanceMode = Number.isFinite(perfRaw) ? perfRaw : 2;
  const fpsRaw = Number(input.maxFPS);
  const maxFPS = Number.isFinite(fpsRaw) ? fpsRaw : 60;
  const noCanvas = Boolean(input.noCanvas);

  let viewport = null;
  if (input.viewport && typeof input.viewport === "object") {
    const w = Number(input.viewport.width);
    const h = Number(input.viewport.height);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      viewport = {width: Math.round(w), height: Math.round(h)};
    }
  }

  const dprRaw = input.devicePixelRatio;
  const dprNum = dprRaw === null || dprRaw === undefined ? NaN : Number(dprRaw);
  const devicePixelRatio = Number.isFinite(dprNum) && dprNum > 0 ? Math.round(dprNum * 100) / 100 : null;

  return {
    latencyMs,
    gpuRenderer,
    maxTextureSize,
    webGL2,
    softwareRenderer,
    performanceMode,
    maxFPS,
    noCanvas,
    viewport,
    devicePixelRatio
  };
}

/**
 * On-demand non-recursive DFS scan of the Foundry PIXI canvas stage and layers.
 * Checks `core.noCanvas`, `canvas.initialized`, and `canvas.ready` before traversing.
 * @param {object} [env]
 * @param {boolean} [env.noCanvas]
 * @param {typeof canvas} [env.canvas]
 * @param {{ id?: string | null; name?: string | null } | null} [env.scene]
 * @param {number | null} [env.cacheTextureMemoryBytes]
 * @returns {CanvasLoadSummary}
 */
export function scanCanvasLoad(env = {}) {
  const noCanvas = Boolean(env.noCanvas);
  const cv = env.canvas;
  const scene = env.scene ?? cv?.scene ?? null;
  const sceneId = typeof scene?.id === "string" ? scene.id : null;
  const sceneName = typeof scene?.name === "string" ? scene.name : null;
  const cacheTextureMemoryBytes = normalizeOptionalBytes(
    "cacheTextureMemoryBytes" in env
      ? env.cacheTextureMemoryBytes
      : (typeof foundry !== "undefined" ? foundry?.canvas?.TextureLoader?.approximateTotalMemoryUsage : undefined)
  );

  if (noCanvas || !cv) {
    return {
      available: false,
      reason: "no-canvas",
      sceneId,
      sceneName,
      layerPlaceables: {},
      totalPlaceables: 0,
      displayObjects: 0,
      activeFilters: 0,
      blurFilters: 0,
      lightSources: 0,
      darknessSources: 0,
      visionSources: 0,
      approxTextureMemoryBytes: 0,
      cacheTextureMemoryBytes
    };
  }

  const stage = cv.stage;
  if (cv.initialized === false || cv.ready === false || !stage) {
    return {
      available: false,
      reason: "canvas-not-ready",
      sceneId,
      sceneName,
      layerPlaceables: {},
      totalPlaceables: 0,
      displayObjects: 0,
      activeFilters: 0,
      blurFilters: 0,
      lightSources: 0,
      darknessSources: 0,
      visionSources: 0,
      approxTextureMemoryBytes: 0,
      cacheTextureMemoryBytes
    };
  }

  /** @type {Record<string, number>} */
  const layerPlaceables = {};
  let totalPlaceables = 0;
  if (Array.isArray(cv.layers)) {
    for (let i = 0; i < cv.layers.length; i++) {
      /** @type {{ name?: string; options?: { name?: string }; placeables?: unknown[] } | undefined} */
      const layer = cv.layers[i];
      if (!layer || !Array.isArray(layer.placeables)) continue;
      /** @type {string} */
      const ctorName = typeof layer.constructor?.name === "string" ? layer.constructor.name : "";
      const name = String(layer.options?.name ?? layer.name ?? (ctorName && ctorName !== "Object" ? ctorName : `layer-${i}`));
      const count = layer.placeables.length;
      layerPlaceables[name] = count;
      totalPlaceables += count;
    }
  }

  let displayObjects = 0;
  let activeFilters = 0;
  let blurFilters = 0;
  let approxTextureMemoryBytes = 0;

  /** @type {Set<object>} */
  const visitedNodes = new Set();
  /** @type {Set<object>} */
  const seenTextures = new Set();
  /** @type {unknown[]} */
  const stack = [stage];

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object" || visitedNodes.has(node)) continue;
    visitedNodes.add(node);
    displayObjects += 1;

    const record = /** @type {Record<string, unknown>} */ (node);
    if (Array.isArray(record.filters)) {
      for (const filter of record.filters) {
        if (!filter || typeof filter !== "object") continue;
        const f = /** @type {Record<string, unknown>} */ (filter);
        if (f.enabled === false) continue;
        activeFilters += 1;
        if (isBlurFilter(f)) blurFilters += 1;
      }
    }

    if (record.texture) {
      approxTextureMemoryBytes += textureBytes(record.texture, seenTextures);
    }

    if (Array.isArray(record.children)) {
      for (let i = record.children.length - 1; i >= 0; i--) {
        stack.push(record.children[i]);
      }
    }
  }

  return {
    available: true,
    sceneId,
    sceneName,
    layerPlaceables,
    totalPlaceables,
    displayObjects,
    activeFilters,
    blurFilters,
    lightSources: countCollection(cv.effects?.lightSources),
    darknessSources: countCollection(cv.effects?.darknessSources),
    visionSources: countCollection(cv.effects?.visionSources),
    approxTextureMemoryBytes,
    cacheTextureMemoryBytes
  };
}
