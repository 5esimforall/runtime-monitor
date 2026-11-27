// @ts-check
import {
  DEFAULT_SAMPLE_MS,
  FPS_WINDOW_SIZE,
  MODULE_ID,
  SETTINGS
} from "./constants.mjs";
import {
  FailedAssetTracker,
  SocketTracker,
  WaterfallTracker,
  classifyFrames,
  parseHookAttribution,
  scanCanvasLoad
} from "./models.mjs";
import {readLibWrapperChains} from "./probes.mjs";
import {DeepSampler} from "./sampler.mjs";
import {buildSnapshot, buildSummary} from "./snapshot.mjs";

/** @typedef {import('../../types/api.d.ts').CanvasLoadSummary} CanvasLoadSummary */
/** @typedef {import('../../types/api.d.ts').FrameStatsSummary} FrameStatsSummary */
/** @typedef {import('../../types/api.d.ts').HookGroupSummary} HookGroupSummary */
/** @typedef {import('../../types/api.d.ts').RuntimeSnapshotEnvelope} RuntimeSnapshotEnvelope */
/** @typedef {import('../../types/api.d.ts').RuntimeSummary} RuntimeSummary */
/** @typedef {import('../../types/api.d.ts').WrapperProbeResult} WrapperProbeResult */
/** @typedef {import('./probes.mjs').HooksProbeHandle} HooksProbeHandle */

/**
 * Default wall clock for monotonic timing.
 * @returns {number}
 */
function defaultPerfNow() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

/**
 * Read a Foundry setting safely with a fallback when settings are not yet initialized.
 * @template T
 * @param {string} namespace
 * @param {string} key
 * @param {T} fallback
 * @returns {T}
 */
function safeGetSetting(namespace, key, fallback) {
  try {
    if (typeof globalThis.game?.settings?.get !== "function") return fallback;
    const value = globalThis.game.settings.get(namespace, key);
    return value === undefined ? fallback : /** @type {T} */ (value);
  } catch {
    return fallback;
  }
}

/**
 * Default environment adapter reading Foundry V13 globals safely.
 */
function createDefaultEnv() {
  return {
    getModuleVersion: () => String(globalThis.game?.modules?.get(MODULE_ID)?.version ?? "0.1.0"),
    getFoundryMeta: () => {
      const g = globalThis.game;
      const roleNum = g?.user?.role;
      const roleNames = globalThis.CONST?.USER_ROLE_NAMES;
      const userRole = roleNum !== undefined && roleNames && roleNames[roleNum]
        ? String(roleNames[roleNum])
        : (g?.user?.isGM ? "GAMEMASTER" : "PLAYER");
      return {
        foundryVersion: String(g?.version ?? ""),
        systemId: String(g?.system?.id ?? ""),
        worldId: String(g?.world?.id ?? ""),
        userRole
      };
    },
    getActiveModules: () => {
      const modules = globalThis.game?.modules;
      if (!modules) return [];
      /** @type {Array<{ id: string; title: string; version: string }>} */
      const active = [];
      for (const mod of modules.values()) {
        if (mod?.active) {
          active.push({
            id: mod.id,
            title: String(mod.title || mod.id),
            version: String(mod.version || "")
          });
        }
      }
      return active;
    },
    getCanvasEnv: () => {
      const noCanvas = Boolean(safeGetSetting("core", "noCanvas", false));
      const maxFPS = Number(safeGetSetting("core", "maxFPS", 60));
      const performanceMode = Number(safeGetSetting("core", "performanceMode", 2));
      const cv = globalThis.canvas;
      return {
        noCanvas,
        canvasReady: Boolean(cv && cv.initialized !== false && cv.ready !== false),
        maxFPS,
        performanceMode,
        canvas: cv,
        scene: cv?.scene ?? null
      };
    },
    getLibWrapperEnv: () => ({
      modules: globalThis.game?.modules,
      libWrapper: /** @type {Record<string, unknown> | undefined} */ (/** @type {Record<string, unknown>} */ (globalThis).libWrapper)
    }),
    getPeerModule: (/** @type {string} */ id) => globalThis.game?.modules?.get(id),
    getDefaultSampleMs: () => {
      const sec = Number(safeGetSetting(MODULE_ID, SETTINGS.DEFAULT_SAMPLE_SECONDS, 15));
      return Number.isFinite(sec) && sec > 0 ? sec * 1000 : DEFAULT_SAMPLE_MS;
    },
    saveDataToFile: (/** @type {string} */ data, /** @type {string} */ type, /** @type {string} */ filename) => {
      if (typeof globalThis.foundry?.utils?.saveDataToFile === "function") {
        globalThis.foundry.utils.saveDataToFile(data, type, filename);
        return true;
      }
      return false;
    },
    notifyInfo: (/** @type {string} */ msg) => {
      globalThis.ui?.notifications?.info?.(msg);
    },
    notifyWarn: (/** @type {string} */ msg) => {
      globalThis.ui?.notifications?.warn?.(msg);
    },
    requestAnimationFrameFn: (/** @type {FrameRequestCallback} */ cb) => (
      typeof globalThis.requestAnimationFrame === "function"
        ? globalThis.requestAnimationFrame(cb)
        : Number(globalThis.setTimeout(() => cb(defaultPerfNow()), 16))
    ),
    cancelAnimationFrameFn: (/** @type {number} */ id) => {
      if (typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(id);
      } else {
        globalThis.clearTimeout(id);
      }
    }
  };
}

/**
 * Coordinates lifecycle waterfall, runtime probes, timed deep sampling,
 * on-demand canvas scanning, and UI subscriptions.
 */
export class RuntimeController {
  #env;
  #now;
  #waterfall;
  #socketTracker;
  #failedAssetTracker;
  #sampler;
  /** @type {HooksProbeHandle | null} */
  #hooksProbe = null;
  /** @type {number[]} */
  #frameSamples = [];
  /** @type {number | null} */
  #rafId = null;
  #lastFrameAt = 0;
  #workbenchOpen = false;
  /** @type {CanvasLoadSummary | null} */
  #lastCanvasLoad = null;
  /** @type {Map<string, number>} */
  #moduleErrors = new Map();
  /** @type {Set<() => void>} */
  #subscribers = new Set();
  #readyCompletionQueued = false;

  /**
   * @param {object} [options]
   * @param {ReturnType<typeof createDefaultEnv>} [options.env]
   * @param {() => number} [options.now]
   * @param {() => number} [options.wallNow]
   * @param {typeof setTimeout} [options.setTimeoutFn]
   * @param {typeof clearTimeout} [options.clearTimeoutFn]
   * @param {typeof PerformanceObserver} [options.PerformanceObserverClass]
   */
  constructor(options = {}) {
    this.#env = {...createDefaultEnv(), ...(options.env ?? {})};
    this.#now = options.now ?? defaultPerfNow;
    const wallNow = options.wallNow ?? (() => Date.now());

    this.#waterfall = new WaterfallTracker({now: this.#now});
    this.#waterfall.startBoot(this.#now());

    this.#socketTracker = new SocketTracker({now: wallNow});
    this.#failedAssetTracker = new FailedAssetTracker({now: wallNow});

    this.#sampler = new DeepSampler({
      now: this.#now,
      setTimeoutFn: options.setTimeoutFn,
      clearTimeoutFn: options.clearTimeoutFn,
      PerformanceObserverClass: options.PerformanceObserverClass,
      getSocketSnapshot: () => this.#socketTracker.list(),
      getCanvasConfig: () => this.#env.getCanvasEnv(),
      onStart: () => {
        this.#syncFrameLoop();
        this.#notifySubscribers();
      },
      onStop: () => {
        this.#syncFrameLoop();
        this.#notifySubscribers();
      },
      onUpdate: () => this.#notifySubscribers()
    });
  }

  get waterfall() {
    return this.#waterfall;
  }

  get socketTracker() {
    return this.#socketTracker;
  }

  get failedAssetTracker() {
    return this.#failedAssetTracker;
  }

  get sampler() {
    return this.#sampler;
  }

  /** @returns {boolean} */
  isMeasuringHooks() {
    return this.#waterfall.isActive() || this.#sampler.isActive();
  }

  /** @returns {boolean} */
  isFrameLoopRunning() {
    return this.#rafId !== null;
  }

  /**
   * Attach the Hooks probe handle for reading entries and groups.
   * @param {HooksProbeHandle} probe
   */
  attachHooksProbe(probe) {
    this.#hooksProbe = probe;
  }

  /**
   * Handle one Hook callback execution timing from `probes.mjs`.
   * @param {{ hookName: string; moduleId: string | null; attributionSource: string }} record
   * @param {number} durationMs
   */
  onHookCall(record, durationMs) {
    if (this.#waterfall.isActive()) {
      const attrId = record.moduleId ?? record.attributionSource ?? "unknown";
      this.#waterfall.recordHookCall(attrId, durationMs);
    }
    if (this.#sampler.isActive()) {
      this.#sampler.recordHook(record.hookName, record.moduleId, durationMs);
    }
  }

  /**
   * Handle aggregate Hook group execution completion from `Hooks.call` / `Hooks.callAll`.
   * Used to close `init`/`setup`/`ready` phases cleanly after all listeners run.
   * @param {string} hookName
   * @param {number} _durationMs
   */
  onHookGroupCall(hookName, _durationMs) {
    if (hookName === "ready" && this.#waterfall.isBootActive()) {
      this.#waterfall.endPhase("ready", this.#now(), "boot");
      this.#waterfall.finishRun(this.#now(), "boot");
      this.#notifySubscribers();
    } else if (hookName === "canvasInit") {
      this.#waterfall.endPhase("canvasInit", this.#now());
      this.#waterfall.beginPhase("loadTextures", this.#now());
    }
  }

  /**
   * Record Foundry lifecycle transitions for boot and scene switch waterfalls.
   * @param {"init" | "i18nInit" | "setup" | "canvasTearDown" | "canvasInit" | "canvasDraw" | "canvasReady" | "ready"} phase
   * @param {{ id?: string | null; name?: string | null } | null} [scene]
   */
  onLifecyclePhase(phase, scene = null) {
    const t = this.#now();
    switch (phase) {
      case "init":
        if (!this.#waterfall.getBoot()) this.#waterfall.startBoot(t);
        this.#waterfall.beginPhase("init", t, "boot");
        break;
      case "i18nInit":
        this.#waterfall.endPhase("init", t, "boot");
        this.#waterfall.beginPhase("i18nInit", t, "boot");
        break;
      case "setup":
        this.#waterfall.endPhase("i18nInit", t, "boot");
        this.#waterfall.beginPhase("setup", t, "boot");
        break;
      case "canvasTearDown":
        if (!this.#waterfall.isBootActive()) {
          this.#waterfall.startScene(scene, t);
          this.#waterfall.beginPhase("canvasTearDown", t, "scene");
        }
        break;
      case "canvasInit":
        this.#waterfall.endPhase("setup", t, "boot");
        this.#waterfall.endPhase("canvasTearDown", t, "scene");
        if (!this.#waterfall.isBootActive() && !this.#waterfall.isActive()) {
          this.#waterfall.startScene(scene, t);
        } else if (scene) {
          this.#waterfall.setSceneMeta(scene);
        }
        this.#waterfall.beginPhase("canvasInit", t);
        break;
      case "canvasDraw":
        this.#waterfall.endPhase("canvasInit", t);
        this.#waterfall.endPhase("loadTextures", t);
        if (scene) this.#waterfall.setSceneMeta(scene);
        this.#waterfall.beginPhase("canvasDraw", t);
        break;
      case "canvasReady":
        this.#waterfall.endPhase("loadTextures", t);
        this.#waterfall.endPhase("canvasDraw", t);
        this.#waterfall.endPhase("canvasInit", t);
        if (scene) this.#waterfall.setSceneMeta(scene);
        this.#waterfall.beginPhase("canvasReady", t);
        this.#waterfall.endPhase("canvasReady", t);
        if (!this.#waterfall.isBootActive()) {
          this.#waterfall.finishRun(t, "scene");
        }
        break;
      case "ready":
        this.#waterfall.endPhase("setup", t, "boot");
        this.#waterfall.beginPhase("ready", t, "boot");
        if (!this.#readyCompletionQueued) {
          this.#readyCompletionQueued = true;
          queueMicrotask(() => {
            this.#readyCompletionQueued = false;
            if (this.#waterfall.isBootActive()) {
              const endAt = this.#now();
              this.#waterfall.endPhase("ready", endAt, "boot");
              this.#waterfall.finishRun(endAt, "boot");
              this.#notifySubscribers();
            }
          });
        }
        break;
    }
    this.#notifySubscribers();
  }

  /**
   * Record an attributed error from Foundry's `Hooks.on("error", ...)` callback.
   * @param {string} _location
   * @param {unknown} error
   * @param {Record<string, unknown>} [data]
   */
  recordHookError(_location, error, data) {
    let moduleId = null;
    if (data && typeof data.fn === "function" && this.#hooksProbe) {
      moduleId = this.#hooksProbe.lookupAttributionByFn(data.fn)?.moduleId ?? null;
    }
    if (!moduleId && error && typeof error === "object" && "stack" in error) {
      moduleId = parseHookAttribution(/** @type {{ stack?: string }} */ (error).stack).moduleId;
    }
    const key = moduleId || "unknown";
    this.#moduleErrors.set(key, (this.#moduleErrors.get(key) ?? 0) + 1);
    this.#notifySubscribers();
  }

  /**
   * Toggle whether the workbench window is open; cancels idle `rAF` immediately when closed
   * and no deep sampling session is active.
   * @param {boolean} open
   */
  setWorkbenchOpen(open) {
    this.#workbenchOpen = Boolean(open);
    this.#syncFrameLoop();
  }

  /** @returns {boolean} */
  isWorkbenchOpen() {
    return this.#workbenchOpen;
  }

  /**
   * Start a timed deep sampling session using explicit ms or configured client default.
   * @param {number} [durationMs]
   */
  startSampling(durationMs) {
    const ms = durationMs ?? this.#env.getDefaultSampleMs();
    return this.#sampler.start(ms);
  }

  /**
   * Stop an active deep sampling session immediately.
   */
  stopSampling() {
    return this.#sampler.stop("manual");
  }

  /**
   * Subscribe to state updates for open workbench windows.
   * @param {() => void} listener
   * @returns {() => void}
   */
  subscribe(listener) {
    this.#subscribers.add(listener);
    return () => {
      this.#subscribers.delete(listener);
    };
  }

  /** @returns {HookGroupSummary[]} */
  getHooksSummary() {
    return this.#hooksProbe ? this.#hooksProbe.getGroups(true) : [];
  }

  /** @returns {WrapperProbeResult} */
  getWrapperSummary() {
    return readLibWrapperChains(this.#env.getLibWrapperEnv());
  }

  /** @returns {FrameStatsSummary} */
  getFrameSummary() {
    const cfg = this.#env.getCanvasEnv();
    return classifyFrames(this.#frameSamples, {
      ...cfg,
      active: this.#rafId !== null
    });
  }

  /**
   * Trigger an on-demand non-recursive canvas load scan and cache its result.
   * @returns {CanvasLoadSummary}
   */
  refreshCanvasLoad() {
    const cfg = this.#env.getCanvasEnv();
    const summary = scanCanvasLoad({
      noCanvas: cfg.noCanvas,
      canvas: cfg.canvas,
      scene: cfg.scene
    });
    this.#lastCanvasLoad = summary;
    this.#notifySubscribers();
    return summary;
  }

  /** @returns {CanvasLoadSummary | null} */
  getLastCanvasLoad() {
    return this.#lastCanvasLoad;
  }

  /**
   * Check whether a peer module (such as `event-trace`) is active and exposes `api.open`.
   * @param {string} id
   * @returns {boolean}
   */
  hasPeerOpener(id) {
    const peer = this.#env.getPeerModule(id);
    return Boolean(peer?.active && typeof peer.api?.open === "function");
  }

  /**
   * Open a peer module with an optional focus payload if active.
   * @param {string} id
   * @param {Record<string, unknown>} [payload]
   * @returns {Promise<unknown> | false}
   */
  openPeer(id, payload) {
    const peer = this.#env.getPeerModule(id);
    if (!peer?.active || typeof peer.api?.open !== "function") return false;
    return peer.api.open(payload);
  }

  /** @returns {Record<string, number>} */
  getModuleErrors() {
    /** @type {Record<string, number>} */
    const out = {};
    for (const [id, count] of this.#moduleErrors.entries()) {
      out[id] = count;
    }
    return out;
  }

  /**
   * Lightweight synchronous health summary without stage traversal.
   * @returns {RuntimeSummary}
   */
  summary() {
    const hookGroups = this.getHooksSummary();
    const contendedHooks = hookGroups.filter(g => g.contended).length;
    const hookCount = hookGroups.reduce((acc, g) => acc + g.count, 0);
    const activeModules = this.#env.getActiveModules().length;
    const sampleState = this.#sampler.getState();

    return buildSummary({
      readyMs: this.#waterfall.getReadyMs(),
      lastSceneSwitchMs: this.#waterfall.getLastSceneSwitchMs(),
      frames: this.getFrameSummary(),
      activeModules,
      hookCount,
      contendedHooks,
      failedAssets: this.#failedAssetTracker.count(),
      socketEventsTotal: this.#socketTracker.totalEvents(),
      sampling: {
        state: sampleState.state,
        remainingMs: sampleState.remainingMs
      },
      errorModuleCount: this.#moduleErrors.size
    });
  }

  /**
   * Full `schemaVersion: 1` diagnostic snapshot, triggering an on-demand canvas scan.
   * @returns {RuntimeSnapshotEnvelope}
   */
  snapshot() {
    const canvasLoad = this.refreshCanvasLoad();
    const meta = this.#env.getFoundryMeta();
    const hookGroups = this.getHooksSummary();
    const activeModules = this.#env.getActiveModules();
    const frames = this.getFrameSummary();
    const sampleState = this.#sampler.getState();
    const contendedHooks = hookGroups.filter(g => g.contended).length;
    const hookCount = hookGroups.reduce((acc, g) => acc + g.count, 0);

    const summary = buildSummary({
      readyMs: this.#waterfall.getReadyMs(),
      lastSceneSwitchMs: this.#waterfall.getLastSceneSwitchMs(),
      frames,
      activeModules: activeModules.length,
      hookCount,
      contendedHooks,
      failedAssets: this.#failedAssetTracker.count(),
      socketEventsTotal: this.#socketTracker.totalEvents(),
      sampling: {
        state: sampleState.state,
        remainingMs: sampleState.remainingMs
      },
      errorModuleCount: this.#moduleErrors.size
    });

    return buildSnapshot({
      moduleVersion: this.#env.getModuleVersion(),
      foundryVersion: meta.foundryVersion,
      systemId: meta.systemId,
      worldId: meta.worldId,
      userRole: meta.userRole,
      summary,
      activeModules,
      waterfall: {
        boot: this.#waterfall.getBoot(),
        scenes: this.#waterfall.getScenes()
      },
      hooks: hookGroups,
      wrappers: this.getWrapperSummary(),
      canvas: {
        frames,
        load: canvasLoad
      },
      socketChannels: this.#socketTracker.list(),
      failedAssets: this.#failedAssetTracker.list(),
      lastSampling: this.#sampler.lastReport ? {...this.#sampler.lastReport} : null,
      moduleErrors: this.getModuleErrors()
    });
  }

  /**
   * Export diagnostic snapshot JSON via Foundry `saveDataToFile` when available.
   * @returns {{ json: string; filename: string; downloaded: boolean; envelope: RuntimeSnapshotEnvelope }}
   */
  exportSnapshot() {
    const envelope = this.snapshot();
    const json = JSON.stringify(envelope, null, 2);
    const stamp = envelope.exportedAt.replace(/[:.]/g, "-");
    const filename = `runtime-monitor-snapshot-${stamp}.json`;
    const downloaded = this.#env.saveDataToFile(json, "application/json", filename);
    return {json, filename, downloaded, envelope};
  }

  /**
   * Get environment helper methods (used by workbench for notifications/sampling presets).
   */
  get env() {
    return this.#env;
  }

  /**
   * Tear down active sampling timers and `rAF` frame loops.
   */
  dispose() {
    this.#workbenchOpen = false;
    this.#sampler.dispose();
    this.#stopFrameLoop();
    this.#subscribers.clear();
  }

  #syncFrameLoop() {
    if (this.#workbenchOpen || this.#sampler.isActive()) {
      this.#startFrameLoop();
    } else {
      this.#stopFrameLoop();
    }
  }

  #startFrameLoop() {
    if (this.#rafId !== null) return;
    this.#lastFrameAt = this.#now();
    const tick = (/** @type {number} */ ts) => {
      if (!this.#workbenchOpen && !this.#sampler.isActive()) {
        this.#rafId = null;
        return;
      }
      const current = Number.isFinite(ts) ? ts : this.#now();
      const delta = current - this.#lastFrameAt;
      this.#lastFrameAt = current;
      if (delta > 0 && delta < 5000) {
        this.#frameSamples.push(delta);
        if (this.#frameSamples.length > FPS_WINDOW_SIZE) {
          this.#frameSamples.shift();
        }
        if (this.#sampler.isActive()) {
          this.#sampler.recordFrame(delta);
        }
      }
      this.#rafId = this.#env.requestAnimationFrameFn(tick);
    };
    this.#rafId = this.#env.requestAnimationFrameFn(tick);
  }

  #stopFrameLoop() {
    if (this.#rafId === null) return;
    this.#env.cancelAnimationFrameFn(this.#rafId);
    this.#rafId = null;
  }

  #notifySubscribers() {
    for (const listener of this.#subscribers) {
      try {
        listener();
      } catch {
        // Ignore subscriber UI refresh failures.
      }
    }
  }
}
