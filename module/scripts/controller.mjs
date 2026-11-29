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
  buildClientEnvironment,
  classifyFrames,
  parseHookAttribution,
  scanCanvasLoad
} from "./models.mjs";
import {readLibWrapperChains} from "./probes.mjs";
import {DeepSampler} from "./sampler.mjs";
import {buildSnapshot, buildSummary} from "./snapshot.mjs";

/** @typedef {import('../../types/api.d.ts').CanvasLoadSummary} CanvasLoadSummary */
/** @typedef {import('../../types/api.d.ts').ClientEnvironmentSummary} ClientEnvironmentSummary */
/** @typedef {import('../../types/api.d.ts').FrameSource} FrameSource */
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
    const g = typeof game !== "undefined" ? game : undefined;
    if (typeof g?.settings?.get !== "function") return fallback;
    const settings = /** @type {{ get(namespace: string, key: string): unknown }} */ (/** @type {unknown} */ (g.settings));
    const value = settings.get(namespace, key);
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
    getModuleVersion: () => String((typeof game !== "undefined" ? game?.modules?.get(MODULE_ID)?.version : undefined) ?? "0.2.0"),
    getFoundryMeta: () => {
      const g = typeof game !== "undefined" ? game : undefined;
      const roleNum = g?.user?.role;
      const roleNames = /** @type {Readonly<Record<string, string>> | undefined} */ (
        typeof CONST !== "undefined" ? CONST?.USER_ROLE_NAMES : undefined
      );
      const userRole = roleNum !== undefined && roleNames && roleNames[String(roleNum)]
        ? String(roleNames[String(roleNum)])
        : (g?.user?.isGM ? "GAMEMASTER" : "PLAYER");
      return {
        foundryVersion: String(g?.version ?? ""),
        systemId: String(g?.system?.id ?? ""),
        worldId: String(g?.world?.id ?? ""),
        userRole
      };
    },
    getActiveModules: () => {
      const modules = typeof game !== "undefined" ? game?.modules : undefined;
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
      const cv = typeof canvas !== "undefined" ? canvas : undefined;
      const rawCacheMem = typeof foundry !== "undefined"
        ? foundry?.canvas?.TextureLoader?.approximateTotalMemoryUsage
        : undefined;
      return {
        noCanvas,
        canvasReady: Boolean(cv && cv.initialized !== false && cv.ready !== false),
        maxFPS,
        performanceMode,
        canvas: cv,
        scene: cv?.scene ?? null,
        textureCacheMemoryBytes: typeof rawCacheMem === "number" && Number.isFinite(rawCacheMem) ? rawCacheMem : null
      };
    },
    getClientEnvironment: () => {
      const cv = typeof canvas !== "undefined" ? canvas : undefined;
      const g = typeof game !== "undefined" ? game : undefined;
      const latencyMs = typeof g?.time?.averageLatency === "number" ? g.time.averageLatency : null;

      const renderer = /** @type {(PIXI.IRenderer<HTMLCanvasElement> & { gl?: PIXI.IRenderingContext; context?: { gl?: PIXI.IRenderingContext } }) | undefined} */ (
        cv?.app?.renderer
      );
      const gl = renderer?.gl ?? renderer?.context?.gl ?? null;
      let gpuRenderer = null;
      let maxTextureSize = null;
      if (gl) {
        try {
          const supportCls = typeof foundry !== "undefined"
            ? foundry?.applications?.sidebar?.apps?.SupportDetails
            : undefined;
          if (typeof supportCls?.getWebGLRendererInfo === "function") {
            gpuRenderer = supportCls.getWebGLRendererInfo(gl) ?? null;
          } else if (typeof gl.getExtension === "function" && typeof gl.getParameter === "function") {
            const ext = gl.getExtension("WEBGL_debug_renderer_info");
            if (ext && ext.UNMASKED_RENDERER_WEBGL !== undefined) {
              gpuRenderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? "") || null;
            } else if (gl.RENDERER !== undefined) {
              gpuRenderer = String(gl.getParameter(gl.RENDERER) ?? "") || null;
            }
          }
        } catch {
          gpuRenderer = null;
        }
        try {
          if (typeof gl.getParameter === "function" && gl.MAX_TEXTURE_SIZE !== undefined) {
            const sz = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE));
            if (Number.isFinite(sz) && sz > 0) maxTextureSize = sz;
          }
        } catch {
          maxTextureSize = null;
        }
      }

      const webGL2 = typeof cv?.supported?.webGL2 === "boolean" ? cv.supported.webGL2 : null;
      const softwareRenderer = Boolean(g?.issues?.usabilityIssues && "hardwareAccel" in g.issues.usabilityIssues);
      const win = globalThis.window;
      const viewport = win && typeof win.innerWidth === "number" && typeof win.innerHeight === "number"
        ? {width: win.innerWidth, height: win.innerHeight}
        : null;
      const devicePixelRatio = win && typeof win.devicePixelRatio === "number" ? win.devicePixelRatio : null;

      return buildClientEnvironment({
        latencyMs,
        gpuRenderer,
        maxTextureSize,
        webGL2,
        softwareRenderer,
        viewport,
        devicePixelRatio
      });
    },
    getLibWrapperEnv: () => ({
      modules: typeof game !== "undefined" ? game?.modules : undefined,
      libWrapper: /** @type {Record<string, unknown> | undefined} */ (/** @type {Record<string, unknown>} */ (globalThis).libWrapper)
    }),
    getPeerModule: (/** @type {string} */ id) => (typeof game !== "undefined" ? game?.modules?.get(id) : undefined),
    getDefaultSampleMs: () => {
      const sec = Number(safeGetSetting(MODULE_ID, SETTINGS.DEFAULT_SAMPLE_SECONDS, 15));
      return Number.isFinite(sec) && sec > 0 ? sec * 1000 : DEFAULT_SAMPLE_MS;
    },
    saveDataToFile: (/** @type {string} */ data, /** @type {string} */ type, /** @type {string} */ filename) => {
      const saveFn = typeof foundry !== "undefined" ? foundry?.utils?.saveDataToFile : undefined;
      if (typeof saveFn === "function") {
        saveFn(data, type, filename);
        return true;
      }
      return false;
    },
    notifyInfo: (/** @type {string} */ msg) => {
      (typeof ui !== "undefined" ? ui : undefined)?.notifications?.info?.(msg);
    },
    notifyWarn: (/** @type {string} */ msg) => {
      (typeof ui !== "undefined" ? ui : undefined)?.notifications?.warn?.(msg);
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
  #hasCustomClientEnv;
  #now;
  #waterfall;
  #socketTracker;
  #failedAssetTracker;
  #sampler;
  /** @type {HooksProbeHandle | null} */
  #hooksProbe = null;
  /** @type {number[]} */
  #tickerSamples = [];
  /** @type {number[]} */
  #rafSamples = [];
  /** @type {number | null} */
  #rafId = null;
  #lastFrameAt = 0;
  /** @type {{ add?(fn: (...args: unknown[]) => void, context?: unknown, priority?: number): void; remove?(fn: (...args: unknown[]) => void, context?: unknown): void; elapsedMS?: number } | null} */
  #tickerRef = null;
  /** @type {(() => void) | null} */
  #tickerCallback = null;
  #lastTickerAt = 0;
  #workbenchOpen = false;
  /** @type {CanvasLoadSummary | null} */
  #lastCanvasLoad = null;
  /** @type {Map<string, number>} */
  #moduleErrors = new Map();
  /** @type {Set<() => void>} */
  #subscribers = new Set();
  #readyCompletionQueued = false;
  #canvasReadyCompletionQueued = false;

  /**
   * @param {object} [options]
   * @param {Partial<ReturnType<typeof createDefaultEnv>>} [options.env]
   * @param {() => number} [options.now]
   * @param {() => number} [options.wallNow]
   * @param {typeof setTimeout} [options.setTimeoutFn]
   * @param {typeof clearTimeout} [options.clearTimeoutFn]
   * @param {typeof PerformanceObserver} [options.PerformanceObserverClass]
   */
  constructor(options = {}) {
    this.#env = {...createDefaultEnv(), ...(options.env ?? {})};
    this.#hasCustomClientEnv = typeof options.env?.getClientEnvironment === "function";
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
    return this.#rafId !== null || this.#tickerRef !== null;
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
   * @param {boolean} [isAsync]
   */
  onHookCall(record, durationMs, isAsync = false) {
    if (this.#waterfall.isActive()) {
      const attrId = record.moduleId ?? record.attributionSource ?? "unknown";
      this.#waterfall.recordHookCall(attrId, durationMs, isAsync);
    }
    if (this.#sampler.isActive()) {
      const modId = record.moduleId ?? (record.attributionSource === "pre-monitor" ? "pre-monitor" : null);
      this.#sampler.recordHook(record.hookName, modId, durationMs, isAsync);
    }
  }

  /**
   * Handle aggregate Hook group execution completion from `Hooks.call` / `Hooks.callAll`.
   * Used to close `init`/`setup`/`canvasReady`/`ready` phases cleanly after all listeners run.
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
    } else if (hookName === "canvasReady") {
      this.#completeCanvasReadyPhase();
    }
  }

  #completeCanvasReadyPhase() {
    const endAt = this.#now();
    this.#waterfall.endPhase("canvasReady", endAt);
    if (!this.#waterfall.isBootActive()) {
      this.#waterfall.finishRun(endAt, "scene");
    }
    this.#notifySubscribers();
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
        this.#detachTicker();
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
        this.#syncFrameLoop();
        if (!this.#canvasReadyCompletionQueued) {
          this.#canvasReadyCompletionQueued = true;
          queueMicrotask(() => {
            this.#canvasReadyCompletionQueued = false;
            this.#completeCanvasReadyPhase();
          });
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
    const hasTicker = this.#tickerSamples.length > 0;
    const primarySamples = hasTicker ? this.#tickerSamples : this.#rafSamples;
    /** @type {FrameSource} */
    const source = hasTicker ? "ticker" : (this.#rafSamples.length > 0 ? "raf" : "none");
    return classifyFrames(primarySamples, {
      ...cfg,
      active: this.isFrameLoopRunning(),
      source,
      mainThreadSamples: this.#rafSamples
    });
  }

  /** @returns {ClientEnvironmentSummary} */
  getClientEnvironment() {
    const canvasCfg = this.#env.getCanvasEnv();
    const rawEnv = typeof this.#env.getClientEnvironment === "function"
      ? this.#env.getClientEnvironment()
      : {};
    return buildClientEnvironment(
      this.#hasCustomClientEnv
        ? {
          noCanvas: canvasCfg.noCanvas,
          maxFPS: canvasCfg.maxFPS,
          performanceMode: canvasCfg.performanceMode,
          ...rawEnv
        }
        : {
          ...rawEnv,
          noCanvas: canvasCfg.noCanvas,
          maxFPS: canvasCfg.maxFPS,
          performanceMode: canvasCfg.performanceMode
        }
    );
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
      scene: cfg.scene,
      cacheTextureMemoryBytes: "textureCacheMemoryBytes" in cfg ? cfg.textureCacheMemoryBytes : undefined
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
    const peer = /** @type {{ active?: boolean; api?: { open?: (payload?: Record<string, unknown>) => unknown } } | undefined} */ (
      this.#env.getPeerModule(id)
    );
    return Boolean(peer?.active && typeof peer.api?.open === "function");
  }

  /**
   * Open a peer module with an optional focus payload if active.
   * @param {string} id
   * @param {Record<string, unknown>} [payload]
   * @returns {Promise<unknown> | false}
   */
  openPeer(id, payload) {
    const peer = /** @type {{ active?: boolean; api?: { open?: (payload?: Record<string, unknown>) => Promise<unknown> | unknown } } | undefined} */ (
      this.#env.getPeerModule(id)
    );
    if (!peer?.active || typeof peer.api?.open !== "function") return false;
    return /** @type {Promise<unknown>} */ (peer.api.open(payload));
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
    const clientEnv = this.getClientEnvironment();

    return buildSummary({
      readyMs: this.#waterfall.getReadyMs(),
      lastSceneSwitchMs: this.#waterfall.getLastSceneSwitchMs(),
      latencyMs: clientEnv.latencyMs,
      softwareRenderer: clientEnv.softwareRenderer,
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
    const clientEnv = this.getClientEnvironment();
    const contendedHooks = hookGroups.filter(g => g.contended).length;
    const hookCount = hookGroups.reduce((acc, g) => acc + g.count, 0);

    const summary = buildSummary({
      readyMs: this.#waterfall.getReadyMs(),
      lastSceneSwitchMs: this.#waterfall.getLastSceneSwitchMs(),
      latencyMs: clientEnv.latencyMs,
      softwareRenderer: clientEnv.softwareRenderer,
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
      environment: clientEnv,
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
   * Tear down active sampling timers, `rAF` loop, and PIXI ticker listener.
   */
  dispose() {
    this.#workbenchOpen = false;
    this.#sampler.dispose();
    this.#stopFrameLoop();
    this.#detachTicker();
    this.#subscribers.clear();
  }

  #syncFrameLoop() {
    if (this.#workbenchOpen || this.#sampler.isActive()) {
      this.#startFrameLoop();
      this.#attachTicker();
    } else {
      this.#stopFrameLoop();
      this.#detachTicker();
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
        this.#rafSamples.push(delta);
        if (this.#rafSamples.length > FPS_WINDOW_SIZE) {
          this.#rafSamples.shift();
        }
        if (this.#sampler.isActive()) {
          this.#sampler.recordFrame(delta, "raf");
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

  #attachTicker() {
    const cfg = this.#env.getCanvasEnv();
    const ticker = cfg.noCanvas || !cfg.canvasReady ? null : cfg.canvas?.app?.ticker;
    if (!ticker || typeof ticker.add !== "function" || typeof ticker.remove !== "function") {
      if (this.#tickerRef) this.#detachTicker();
      return;
    }
    if (this.#tickerRef === ticker && this.#tickerCallback) return;
    if (this.#tickerRef && this.#tickerRef !== ticker) {
      this.#detachTicker();
    }

    this.#lastTickerAt = this.#now();
    const onTick = () => {
      if (!this.#workbenchOpen && !this.#sampler.isActive()) {
        this.#detachTicker();
        return;
      }
      const current = this.#now();
      const wallDelta = current - this.#lastTickerAt;
      this.#lastTickerAt = current;
      const elapsed = typeof ticker.elapsedMS === "number" ? ticker.elapsedMS : NaN;
      const delta = Number.isFinite(elapsed) && elapsed > 0 && elapsed < 5000 ? elapsed : wallDelta;
      if (delta > 0 && delta < 5000) {
        this.#tickerSamples.push(delta);
        if (this.#tickerSamples.length > FPS_WINDOW_SIZE) {
          this.#tickerSamples.shift();
        }
        if (this.#sampler.isActive()) {
          this.#sampler.recordFrame(delta, "ticker");
        }
      }
    };

    const priority = (typeof PIXI !== "undefined" ? PIXI?.UPDATE_PRIORITY?.LOW : undefined) ?? -25;
    try {
      ticker.add(onTick, this, priority);
      this.#tickerRef = ticker;
      this.#tickerCallback = onTick;
    } catch {
      this.#tickerRef = null;
      this.#tickerCallback = null;
    }
  }

  #detachTicker() {
    if (!this.#tickerRef || !this.#tickerCallback) {
      this.#tickerRef = null;
      this.#tickerCallback = null;
      return;
    }
    try {
      this.#tickerRef.remove?.(this.#tickerCallback, this);
    } catch {
      // Ignore teardown errors when canvas ticker is already destroyed.
    }
    this.#tickerRef = null;
    this.#tickerCallback = null;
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
