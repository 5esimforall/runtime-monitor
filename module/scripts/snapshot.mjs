// @ts-check
import {MAX_SNAPSHOT_HOOKS, MODULE_ID, MONITOR_TABS, SCHEMA_VERSION} from "./constants.mjs";
import {buildClientEnvironment} from "./models.mjs";

/** @typedef {import('../../types/api.d.ts').MonitorTab} MonitorTab */
/** @typedef {import('../../types/api.d.ts').MonitorFocusTarget} MonitorFocusTarget */
/** @typedef {import('../../types/api.d.ts').RuntimeSummary} RuntimeSummary */
/** @typedef {import('../../types/api.d.ts').RuntimeSnapshotEnvelope} RuntimeSnapshotEnvelope */
/** @typedef {import('../../types/api.d.ts').WaterfallRun} WaterfallRun */
/** @typedef {import('../../types/api.d.ts').HookGroupSummary} HookGroupSummary */
/** @typedef {import('../../types/api.d.ts').WrapperProbeResult} WrapperProbeResult */
/** @typedef {import('../../types/api.d.ts').FrameStatsSummary} FrameStatsSummary */
/** @typedef {import('../../types/api.d.ts').CanvasLoadSummary} CanvasLoadSummary */
/** @typedef {import('../../types/api.d.ts').ClientEnvironmentSummary} ClientEnvironmentSummary */
/** @typedef {import('../../types/api.d.ts').SocketChannelStat} SocketChannelStat */
/** @typedef {import('../../types/api.d.ts').FailedAssetRecord} FailedAssetRecord */
/** @typedef {import('../../types/api.d.ts').SamplerStatus} SamplerStatus */

/**
 * Normalize an incoming workbench focus target:
 * - Omitted `tab` with `moduleId` or `hookName` defaults to `"hooks"`.
 * - Unknown `tab` falls back to `"startup"`.
 * @param {MonitorFocusTarget | null | undefined} [focus]
 * @returns {{ tab: MonitorTab; moduleId: string | null; hookName: string | null }}
 */
export function normalizeFocusTarget(focus) {
  const raw = focus && typeof focus === "object" ? focus : {};
  const moduleId = typeof raw.moduleId === "string" && raw.moduleId.trim() ? raw.moduleId.trim() : null;
  const hookName = typeof raw.hookName === "string" && raw.hookName.trim() ? raw.hookName.trim() : null;

  /** @type {MonitorTab} */
  let tab = "startup";
  const rawTab = /** @type {unknown} */ (raw.tab);
  if (rawTab === undefined || rawTab === null || rawTab === "") {
    tab = moduleId || hookName ? "hooks" : "startup";
  } else if (typeof rawTab === "string" && MONITOR_TABS.includes(/** @type {MonitorTab} */ (rawTab))) {
    tab = /** @type {MonitorTab} */ (rawTab);
  } else {
    tab = "startup";
  }

  return {tab, moduleId, hookName};
}

/**
 * @typedef {object} SummaryBuildInput
 * @property {number | null} readyMs
 * @property {number | null} lastSceneSwitchMs
 * @property {number | null} [latencyMs]
 * @property {boolean} [softwareRenderer]
 * @property {FrameStatsSummary} frames
 * @property {number} activeModules
 * @property {number} hookCount
 * @property {number} contendedHooks
 * @property {number} failedAssets
 * @property {number} socketEventsTotal
 * @property {{ state: SamplerStatus; remainingMs: number }} sampling
 * @property {number} errorModuleCount
 */

/**
 * Build a lightweight synchronous `RuntimeSummary` projection without triggering
 * full PIXI stage traversal or deep array cloning.
 * @param {SummaryBuildInput} input
 * @returns {RuntimeSummary}
 */
export function buildSummary(input) {
  const failedAssets = Math.max(0, Number(input.failedAssets) || 0);
  const errorModuleCount = Math.max(0, Number(input.errorModuleCount) || 0);
  const capStatus = input.frames?.capStatus ?? "no-canvas";
  const softwareRenderer = Boolean(input.softwareRenderer);
  const status = failedAssets > 0 || errorModuleCount > 0 || capStatus === "below-cap" || softwareRenderer
    ? "warn"
    : "ok";
  const latencyRaw = input.latencyMs;
  const latencyNum = latencyRaw === null || latencyRaw === undefined ? NaN : Number(latencyRaw);
  const latencyMs = Number.isFinite(latencyNum) && latencyNum >= 0 ? Math.round(latencyNum) : null;

  return {
    status,
    readyMs: typeof input.readyMs === "number" && Number.isFinite(input.readyMs) ? input.readyMs : null,
    lastSceneSwitchMs: typeof input.lastSceneSwitchMs === "number" && Number.isFinite(input.lastSceneSwitchMs)
      ? input.lastSceneSwitchMs
      : null,
    latencyMs,
    fpsAvg: Number(input.frames?.fpsAvg) || 0,
    capFps: Number(input.frames?.capFps) || 0,
    capStatus,
    activeModules: Math.max(0, Number(input.activeModules) || 0),
    hookCount: Math.max(0, Number(input.hookCount) || 0),
    contendedHooks: Math.max(0, Number(input.contendedHooks) || 0),
    failedAssets,
    socketEventsTotal: Math.max(0, Number(input.socketEventsTotal) || 0),
    sampling: {
      state: input.sampling?.state ?? "idle",
      remainingMs: Math.max(0, Math.round(Number(input.sampling?.remainingMs) || 0))
    },
    errorModuleCount
  };
}

/**
 * Clone a JSON-serializable object safely.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function cloneData(value) {
  if (value === null || value === undefined) return value;
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(value);
    } catch {
      // Fall back to JSON cloning if a nested object holds non-cloneables.
    }
  }
  return JSON.parse(JSON.stringify(value));
}

/**
 * @typedef {object} SnapshotBuildInput
 * @property {string} moduleVersion
 * @property {string} foundryVersion
 * @property {string} systemId
 * @property {string} worldId
 * @property {string} userRole
 * @property {number} [exportedAtMs]
 * @property {RuntimeSummary} summary
 * @property {Partial<ClientEnvironmentSummary>} [environment]
 * @property {Array<{ id: string; title: string; version: string }>} activeModules
 * @property {{ boot: WaterfallRun | null; scenes: WaterfallRun[] }} waterfall
 * @property {HookGroupSummary[]} hooks
 * @property {WrapperProbeResult} wrappers
 * @property {{ frames: FrameStatsSummary; load: CanvasLoadSummary | null }} canvas
 * @property {SocketChannelStat[]} socketChannels
 * @property {FailedAssetRecord[]} failedAssets
 * @property {Record<string, unknown> | null} lastSampling
 * @property {Record<string, number>} moduleErrors
 */

/**
 * Assemble the cross-module `schemaVersion: 1` diagnostic snapshot envelope.
 * @param {SnapshotBuildInput} input
 * @returns {RuntimeSnapshotEnvelope}
 */
export function buildSnapshot(input) {
  const exportedAtMs = Number.isFinite(Number(input.exportedAtMs)) ? Number(input.exportedAtMs) : Date.now();
  const activeModules = (Array.isArray(input.activeModules) ? input.activeModules : [])
    .filter(m => m && typeof m.id === "string")
    .map(m => ({
      id: m.id,
      title: typeof m.title === "string" && m.title ? m.title : m.id,
      version: typeof m.version === "string" ? m.version : ""
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const hooks = (Array.isArray(input.hooks) ? input.hooks : [])
    .slice(0, MAX_SNAPSHOT_HOOKS)
    .map(group => ({
      ...group,
      entries: group.entries.map(entry => ({...entry}))
    }));

  /** @type {Record<string, number>} */
  const moduleErrors = {};
  if (input.moduleErrors && typeof input.moduleErrors === "object") {
    for (const [id, count] of Object.entries(input.moduleErrors)) {
      const n = Number(count);
      if (id && Number.isFinite(n) && n > 0) moduleErrors[id] = n;
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    producer: MODULE_ID,
    moduleVersion: String(input.moduleVersion || "0.2.0"),
    exportedAt: new Date(exportedAtMs).toISOString(),
    foundryVersion: String(input.foundryVersion || ""),
    systemId: String(input.systemId || ""),
    worldId: String(input.worldId || ""),
    userRole: String(input.userRole || "PLAYER"),
    data: {
      summary: {...input.summary, sampling: {...input.summary.sampling}},
      environment: buildClientEnvironment(input.environment ?? {}),
      activeModules,
      waterfall: {
        boot: input.waterfall?.boot ? cloneData(input.waterfall.boot) : null,
        scenes: Array.isArray(input.waterfall?.scenes) ? cloneData(input.waterfall.scenes) : []
      },
      hooks,
      wrappers: cloneData(input.wrappers ?? {state: "absent", chains: []}),
      canvas: {
        frames: {...input.canvas.frames},
        load: input.canvas?.load ? cloneData(input.canvas.load) : null
      },
      socketChannels: Array.isArray(input.socketChannels) ? input.socketChannels.map(c => ({...c})) : [],
      failedAssets: Array.isArray(input.failedAssets) ? input.failedAssets.map(a => ({...a})) : [],
      lastSampling: input.lastSampling ? cloneData(input.lastSampling) : null,
      moduleErrors
    }
  };
}
