export type MonitorTab = "startup" | "hooks" | "canvas" | "socket" | "assets" | "sampler";

export interface MonitorFocusTarget {
  tab?: MonitorTab;
  moduleId?: string;
  hookName?: string;
}

export type HookAttributionSource = "stack" | "pre-monitor" | "unknown";

export type SamplerStatus = "idle" | "sampling" | "completed";

export type CapStatus = "no-canvas" | "idle" | "uncapped" | "capped" | "below-cap";

export type FrameSource = "ticker" | "raf" | "none";

export interface WaterfallPhase {
  name:
    | "init"
    | "i18nInit"
    | "setup"
    | "canvasInit"
    | "loadTextures"
    | "canvasDraw"
    | "canvasReady"
    | "ready"
    | "canvasTearDown";
  startMs: number;
  endMs: number | null;
  durationMs: number | null;
  concurrent: boolean;
}

export interface WaterfallModuleHookStat {
  moduleId: string;
  hookCount: number;
  asyncCount: number;
  totalMs: number;
  maxMs: number;
}

export interface WaterfallRun {
  id: "boot" | `scene-${number}`;
  kind: "boot" | "scene";
  sceneId: string | null;
  sceneName: string | null;
  startedAt: number;
  finishedAt: number | null;
  totalMs: number | null;
  phases: WaterfallPhase[];
  moduleHooks: WaterfallModuleHookStat[];
}

export interface HookEntryRecord {
  hookName: string;
  id: number;
  fnName: string;
  once: boolean;
  order: number;
  moduleId: string | null;
  attributionSource: HookAttributionSource;
  calls: number;
  asyncCalls: number;
  totalMs: number;
  maxMs: number;
}

export interface HookGroupSummary {
  hookName: string;
  count: number;
  moduleCount: number;
  contended: boolean;
  totalMs: number;
  maxMs: number;
  entries: HookEntryRecord[];
}

export interface WrapperProbeResult {
  state: "ok" | "absent" | "unreadable";
  chains: Array<{
    target: string;
    contended: boolean;
    wrappers: Array<{ moduleId: string; mode: string; order: number }>;
  }>;
}

export interface FrameStatsSummary {
  active: boolean;
  source: FrameSource;
  fpsAvg: number;
  fpsMin: number;
  p95FrameMs: number;
  maxFrameMs: number;
  dropSpikes: number;
  mainThreadP95Ms: number;
  mainThreadMaxMs: number;
  mainThreadSpikes: number;
  capFps: number;
  performanceMode: number;
  capStatus: CapStatus;
}

export interface CanvasLoadSummary {
  available: boolean;
  reason?: string;
  sceneId: string | null;
  sceneName: string | null;
  layerPlaceables: Record<string, number>;
  totalPlaceables: number;
  displayObjects: number;
  activeFilters: number;
  blurFilters: number;
  lightSources: number;
  darknessSources: number;
  visionSources: number;
  approxTextureMemoryBytes: number;
  cacheTextureMemoryBytes: number | null;
}

export interface ClientEnvironmentSummary {
  latencyMs: number | null;
  gpuRenderer: string | null;
  maxTextureSize: number | null;
  webGL2: boolean | null;
  softwareRenderer: boolean;
  performanceMode: number;
  maxFPS: number;
  noCanvas: boolean;
  viewport: { width: number; height: number } | null;
  devicePixelRatio: number | null;
}

export interface SocketChannelStat {
  channel: string;
  scope: "core" | "module" | "other";
  moduleId: string | null;
  inCount: number;
  outCount: number;
  inBytesEst: number;
  outBytesEst: number;
  maxPayloadEst: number;
  lastSeenAt: number;
}

export interface FailedAssetRecord {
  url: string;
  kind: "texture" | "audio" | "media" | "script" | "style" | "other";
  count: number;
  firstAt: number;
  lastAt: number;
  sceneId: string | null;
  sceneName: string | null;
  sourceHint: string | null;
  reason: string;
}

export interface RuntimeSummary {
  status: "ok" | "warn";
  readyMs: number | null;
  lastSceneSwitchMs: number | null;
  latencyMs: number | null;
  fpsAvg: number;
  capFps: number;
  capStatus: CapStatus;
  activeModules: number;
  hookCount: number;
  contendedHooks: number;
  failedAssets: number;
  socketEventsTotal: number;
  sampling: { state: SamplerStatus; remainingMs: number };
  errorModuleCount: number;
}

export interface RuntimeSnapshotEnvelope {
  schemaVersion: 1;
  producer: "runtime-monitor";
  moduleVersion: string;
  exportedAt: string;
  foundryVersion: string;
  systemId: string;
  worldId: string;
  userRole: string;
  data: {
    summary: RuntimeSummary;
    environment: ClientEnvironmentSummary;
    activeModules: Array<{ id: string; title: string; version: string }>;
    waterfall: { boot: WaterfallRun | null; scenes: WaterfallRun[] };
    hooks: HookGroupSummary[];
    wrappers: WrapperProbeResult;
    canvas: { frames: FrameStatsSummary; load: CanvasLoadSummary | null };
    socketChannels: SocketChannelStat[];
    failedAssets: FailedAssetRecord[];
    lastSampling: Record<string, unknown> | null;
    moduleErrors: Record<string, number>;
  };
}

export interface RuntimeMonitorApi {
  open(focus?: MonitorFocusTarget): Promise<unknown>;
  snapshot(): RuntimeSnapshotEnvelope;
  summary(): RuntimeSummary;
}
