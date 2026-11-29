import test from "node:test";
import assert from "node:assert/strict";
import {RuntimeController} from "../module/scripts/controller.mjs";
import {buildSnapshot, buildSummary, normalizeFocusTarget} from "../module/scripts/snapshot.mjs";

test("normalizeFocusTarget derives hooks tab for moduleId/hookName and falls back unknown tab to startup", () => {
  assert.deepEqual(normalizeFocusTarget(), {tab: "startup", moduleId: null, hookName: null});
  assert.deepEqual(normalizeFocusTarget({}), {tab: "startup", moduleId: null, hookName: null});
  assert.deepEqual(normalizeFocusTarget({moduleId: "slow-mod"}), {tab: "hooks", moduleId: "slow-mod", hookName: null});
  assert.deepEqual(normalizeFocusTarget({hookName: "updateActor"}), {tab: "hooks", moduleId: null, hookName: "updateActor"});
  assert.deepEqual(normalizeFocusTarget({tab: "socket", moduleId: "net-mod"}), {tab: "socket", moduleId: "net-mod", hookName: null});
  assert.deepEqual(
    normalizeFocusTarget({tab: /** @type {any} */ ("nonexistent"), moduleId: "slow-mod"}),
    {tab: "startup", moduleId: "slow-mod", hookName: null}
  );
});

test("buildSummary produces lightweight status and flags warn on errors, failed assets, below-cap frames, or software renderer, while idle stays ok", () => {
  const ok = buildSummary({
    readyMs: 420,
    lastSceneSwitchMs: 110,
    latencyMs: 25,
    softwareRenderer: false,
    frames: {
      active: true,
      source: "ticker",
      fpsAvg: 60,
      fpsMin: 58,
      p95FrameMs: 17,
      maxFrameMs: 18,
      dropSpikes: 0,
      mainThreadP95Ms: 17,
      mainThreadMaxMs: 18,
      mainThreadSpikes: 0,
      capFps: 60,
      performanceMode: 2,
      capStatus: "capped"
    },
    activeModules: 14,
    hookCount: 40,
    contendedHooks: 5,
    failedAssets: 0,
    socketEventsTotal: 12,
    sampling: {state: "idle", remainingMs: 0},
    errorModuleCount: 0
  });
  assert.equal(ok.status, "ok");
  assert.equal(ok.readyMs, 420);
  assert.equal(ok.latencyMs, 25);
  assert.equal(ok.contendedHooks, 5);

  const idleOk = buildSummary({
    ...ok,
    frames: {...ok.frames, active: false, source: "none", fpsAvg: 0, capStatus: "idle"}
  });
  assert.equal(idleOk.status, "ok");

  const warnAssets = buildSummary({...ok, failedAssets: 1});
  assert.equal(warnAssets.status, "warn");

  const warnErrors = buildSummary({...ok, errorModuleCount: 2});
  assert.equal(warnErrors.status, "warn");

  const warnFps = buildSummary({...ok, frames: {...ok.frames, capStatus: "below-cap"}});
  assert.equal(warnFps.status, "warn");

  const warnSoftware = buildSummary({...ok, softwareRenderer: true});
  assert.equal(warnSoftware.status, "warn");
});

test("buildSnapshot generates valid schemaVersion: 1 envelope with all required fields and caps hooks", () => {
  const manyHooks = Array.from({length: 250}, (_, idx) => ({
    hookName: `hook-${idx}`,
    count: 1,
    moduleCount: 1,
    contended: false,
    totalMs: idx,
    maxMs: idx,
    entries: [{
      hookName: `hook-${idx}`,
      id: idx + 1,
      fnName: "fn",
      once: false,
      order: idx,
      moduleId: "mod-a",
      attributionSource: /** @type {const} */ ("stack"),
      calls: 1,
      asyncCalls: 0,
      totalMs: idx,
      maxMs: idx
    }]
  }));

  const summary = buildSummary({
    readyMs: 300,
    lastSceneSwitchMs: null,
    latencyMs: 18,
    frames: {
      active: false,
      source: "none",
      fpsAvg: 0,
      fpsMin: 0,
      p95FrameMs: 0,
      maxFrameMs: 0,
      dropSpikes: 0,
      mainThreadP95Ms: 0,
      mainThreadMaxMs: 0,
      mainThreadSpikes: 0,
      capFps: 60,
      performanceMode: 2,
      capStatus: "idle"
    },
    activeModules: 1,
    hookCount: 250,
    contendedHooks: 0,
    failedAssets: 0,
    socketEventsTotal: 0,
    sampling: {state: "idle", remainingMs: 0},
    errorModuleCount: 0
  });

  const env = buildSnapshot({
    moduleVersion: "0.1.0",
    foundryVersion: "13.351",
    systemId: "dnd5e",
    worldId: "test-world",
    userRole: "GAMEMASTER",
    exportedAtMs: Date.UTC(2026, 10, 27, 12, 0, 0),
    summary,
    environment: {
      latencyMs: 18,
      gpuRenderer: "Apple M3",
      maxTextureSize: 16384,
      webGL2: true,
      softwareRenderer: false,
      performanceMode: 2,
      maxFPS: 60,
      noCanvas: false
    },
    activeModules: [{id: "b-mod", title: "B", version: "1.0.0"}, {id: "a-mod", title: "A", version: "2.0.0"}],
    waterfall: {boot: null, scenes: []},
    hooks: manyHooks,
    wrappers: {state: "absent", chains: []},
    canvas: {
      frames: {
        active: false,
        source: "none",
        fpsAvg: 0,
        fpsMin: 0,
        p95FrameMs: 0,
        maxFrameMs: 0,
        dropSpikes: 0,
        mainThreadP95Ms: 0,
        mainThreadMaxMs: 0,
        mainThreadSpikes: 0,
        capFps: 60,
        performanceMode: 2,
        capStatus: "no-canvas"
      },
      load: null
    },
    socketChannels: [],
    failedAssets: [],
    lastSampling: null,
    moduleErrors: {"bad-mod": 3}
  });

  assert.equal(env.schemaVersion, 1);
  assert.equal(env.producer, "runtime-monitor");
  assert.equal(env.moduleVersion, "0.1.0");
  assert.equal(env.exportedAt, "2026-11-27T12:00:00.000Z");
  assert.equal(env.foundryVersion, "13.351");
  assert.equal(env.systemId, "dnd5e");
  assert.equal(env.worldId, "test-world");
  assert.equal(env.userRole, "GAMEMASTER");
  assert.equal(env.data.summary.status, "ok");
  assert.equal(env.data.summary.latencyMs, 18);
  assert.equal(env.data.environment.gpuRenderer, "Apple M3");
  assert.equal(env.data.hooks.length, 200);
  assert.deepEqual(env.data.activeModules.map(m => m.id), ["a-mod", "b-mod"]);
  assert.deepEqual(env.data.moduleErrors, {"bad-mod": 3});
});

test("RuntimeController summary() avoids canvas stage traversal while snapshot() scans on demand and stays ok when idle", () => {
  let stageAccessed = 0;
  let gpuName = "Apple M3";
  const controller = new RuntimeController({
    env: {
      getModuleVersion: () => "0.1.0",
      getFoundryMeta: () => ({foundryVersion: "13.351", systemId: "dnd5e", worldId: "w1", userRole: "PLAYER"}),
      getActiveModules: () => [{id: "runtime-monitor", title: "RM", version: "0.1.0"}],
      getCanvasEnv: () => ({
        noCanvas: false,
        canvasReady: true,
        maxFPS: 60,
        performanceMode: 2,
        scene: {id: "sc1", name: "Town"},
        textureCacheMemoryBytes: 512000,
        canvas: /** @type {any} */ ({
          initialized: true,
          ready: true,
          layers: [],
          get stage() {
            stageAccessed += 1;
            return {children: []};
          }
        })
      }),
      getClientEnvironment: () => ({
        latencyMs: 32,
        gpuRenderer: gpuName,
        maxTextureSize: 16384,
        webGL2: true
      }),
      getLibWrapperEnv: () => ({modules: new Map()}),
      getPeerModule: () => undefined,
      getDefaultSampleMs: () => 15_000,
      saveDataToFile: () => false,
      notifyInfo: () => {},
      notifyWarn: () => {},
      requestAnimationFrameFn: () => 1,
      cancelAnimationFrameFn: () => {}
    }
  });

  const sum = controller.summary();
  assert.equal(sum.status, "ok");
  assert.equal(sum.capStatus, "idle");
  assert.equal(sum.latencyMs, 32);
  assert.equal(sum.activeModules, 1);
  assert.equal(stageAccessed, 0);

  gpuName = "Google SwiftShader";
  assert.equal(controller.summary().status, "warn");

  const snap = controller.snapshot();
  assert.equal(stageAccessed, 1);
  assert.equal(snap.schemaVersion, 1);
  assert.equal(snap.data.canvas.load?.available, true);
  assert.equal(snap.data.canvas.load?.displayObjects, 1);
  assert.equal(snap.data.canvas.load?.cacheTextureMemoryBytes, 512000);
  assert.equal(snap.data.environment.softwareRenderer, true);
  controller.dispose();
});
