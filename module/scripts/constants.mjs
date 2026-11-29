// @ts-check
/** @typedef {import('../../types/api.d.ts').MonitorTab} MonitorTab */
/** @typedef {import('../../types/api.d.ts').CapStatus} CapStatus */
/** @typedef {import('../../types/api.d.ts').FrameSource} FrameSource */
/** @typedef {import('../../types/api.d.ts').SamplerStatus} SamplerStatus */
/** @typedef {import('../../types/api.d.ts').HookAttributionSource} HookAttributionSource */

export const MODULE_ID = "runtime-monitor";
export const LOCALE_PREFIX = "RUNTIMEMONITOR.";

/** @type {readonly MonitorTab[]} */
export const MONITOR_TABS = Object.freeze([
  "startup",
  "hooks",
  "canvas",
  "socket",
  "assets",
  "sampler"
]);

export const DEFAULT_SAMPLE_MS = 15_000;
export const SAMPLE_MIN_MS = 5_000;
export const SAMPLE_MAX_MS = 60_000;
export const SAMPLE_PRESETS_SECONDS = Object.freeze([15, 30]);

export const MAX_SCENE_RUNS = 10;
export const MAX_SOCKET_CHANNELS = 256;
export const MAX_FAILED_ASSETS = 200;
export const MAX_LONGTASKS = 100;
export const FPS_WINDOW_SIZE = 120;
export const SCHEMA_VERSION = 1;

export const UI_REFRESH_MS = 500;
export const MAX_SNAPSHOT_HOOKS = 200;
export const MAX_TOP_SAMPLER_ITEMS = 25;
export const DROP_SPIKE_MULTIPLIER = 2;

export const WATERFALL_PHASES = Object.freeze([
  "init",
  "i18nInit",
  "setup",
  "canvasInit",
  "loadTextures",
  "canvasDraw",
  "canvasReady",
  "ready",
  "canvasTearDown"
]);

export const ASSET_KINDS = Object.freeze([
  "texture",
  "audio",
  "media",
  "script",
  "style",
  "other"
]);

/** @type {readonly CapStatus[]} */
export const CAP_STATUSES = Object.freeze([
  "no-canvas",
  "idle",
  "uncapped",
  "capped",
  "below-cap"
]);

/** @type {readonly FrameSource[]} */
export const FRAME_SOURCES = Object.freeze([
  "ticker",
  "raf",
  "none"
]);

/** @type {Readonly<Record<number, string>>} */
export const PERFORMANCE_MODE_LABELS = Object.freeze({
  0: "LOW",
  1: "MED",
  2: "HIGH",
  3: "MAX"
});

/** @type {readonly SamplerStatus[]} */
export const SAMPLER_STATUSES = Object.freeze([
  "idle",
  "sampling",
  "completed"
]);

export const WRAPPER_STATES = Object.freeze(["ok", "absent", "unreadable"]);

/** @type {readonly HookAttributionSource[]} */
export const ATTRIBUTION_SOURCES = Object.freeze(["stack", "pre-monitor", "unknown"]);

export const SOCKET_SCOPES = Object.freeze(["core", "module", "other"]);

export const SETTINGS = Object.freeze({
  DEFAULT_SAMPLE_SECONDS: "defaultSampleSeconds",
  WORKBENCH_MENU: "workbench",
  OPEN_KEYBINDING: "open"
});

export const CORE_SOCKET_CHANNELS = new Set([
  "modifyDocument",
  "userActivity",
  "pullToScene",
  "shareImage",
  "pause",
  "worldTime",
  "playAudio",
  "progress",
  "session",
  "manageUsers",
  "getFiles",
  "deleteFiles",
  "createFolder",
  "uploadFile",
  "showEntry",
  "resetWorld",
  "ping"
]);
