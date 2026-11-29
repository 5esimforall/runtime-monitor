import test from "node:test";
import assert from "node:assert/strict";
import {
  FailedAssetTracker,
  SocketTracker,
  WaterfallTracker,
  aggregateHookGroups,
  buildClientEnvironment,
  classifyFrames,
  estimatePayloadBytes,
  normalizeAssetUrl,
  normalizeWrapperProbe,
  parseHookAttribution,
  scanCanvasLoad
} from "../module/scripts/models.mjs";

test("parseHookAttribution identifies module, system, core, unknown and skips sibling observers", () => {
  const chromeMod = [
    "Error",
    "    at wrappedOn (http://localhost:30000/modules/runtime-monitor/scripts/probes.mjs:250:31)",
    "    at etOn (http://localhost:30000/modules/event-trace/scripts/attribution.mjs:44:12)",
    "    at registerHooks (http://localhost:30000/modules/midi-qol/scripts/setup.mjs:18:9)"
  ].join("\n");
  assert.deepEqual(parseHookAttribution(chromeMod), {
    kind: "module",
    id: "midi-qol",
    moduleId: "midi-qol",
    attributionSource: "stack",
    frame: "at registerHooks (http://localhost:30000/modules/midi-qol/scripts/setup.mjs:18:9)"
  });

  // Reverse observer order: event-trace inner, runtime-monitor outer.
  const reverseObservers = [
    "wrappedOn@http://localhost:30000/modules/event-trace/scripts/attribution.mjs:12:5",
    "wrappedOn@http://localhost:30000/modules/runtime-monitor/scripts/probes.mjs?v=1:22:3",
    "init@https://foundry.example.com/systems/dnd5e/dnd5e.mjs:100:4"
  ].join("\n");
  const sysAttr = parseHookAttribution(reverseObservers);
  assert.equal(sysAttr.kind, "system");
  assert.equal(sysAttr.id, "dnd5e");
  assert.equal(sysAttr.moduleId, "dnd5e");
  assert.equal(sysAttr.attributionSource, "stack");

  // Own runtime-monitor hooks from scripts/main.mjs still attribute to runtime-monitor.
  const ownMain = [
    "Error",
    "    at wrappedOn (http://localhost:30000/modules/runtime-monitor/scripts/probes.mjs:250:31)",
    "    at bootstrapRuntimeMonitor (http://localhost:30000/modules/runtime-monitor/scripts/main.mjs:62:14)"
  ].join("\n");
  const ownAttr = parseHookAttribution(ownMain);
  assert.equal(ownAttr.kind, "module");
  assert.equal(ownAttr.moduleId, "runtime-monitor");

  // Node file URLs and skipping node_modules false positives.
  const nodeMod = [
    "Error",
    "    at Object.<anonymous> (file:///srv/foundry/node_modules/socket.io-client/dist/index.js:10:2)",
    "    at setup (file:///srv/foundry/Data/modules/custom-pack/scripts/init.mjs:7:1)"
  ].join("\n");
  assert.equal(parseHookAttribution(nodeMod).moduleId, "custom-pack");

  // Core only stack.
  const coreStack = [
    "Error",
    "    at wrappedOn (http://localhost:30000/modules/runtime-monitor/scripts/probes.mjs:250:31)",
    "    at Game.setupGame (http://localhost:30000/client/game.mjs:727:12)"
  ].join("\n");
  const coreAttr = parseHookAttribution(coreStack);
  assert.equal(coreAttr.kind, "core");
  assert.equal(coreAttr.moduleId, "core");
  assert.equal(coreAttr.attributionSource, "stack");

  // Unknown stack fallback.
  assert.deepEqual(parseHookAttribution("Error\n    at eval (<anonymous>:1:1)"), {
    kind: "unknown",
    id: null,
    moduleId: null,
    attributionSource: "unknown",
    frame: null
  });
  assert.equal(parseHookAttribution(null).kind, "unknown");
});

test("WaterfallTracker handles concurrent phases, wall-clock totalMs, ring buffer cap, and module hook totals", () => {
  let nowMs = 1000;
  const tracker = new WaterfallTracker({maxSceneRuns: 10, now: () => nowMs});

  tracker.startBoot(1000);
  tracker.beginPhase("init", 1000, "boot");
  tracker.recordHookCall("mod-a", 12);
  nowMs = 1050;
  tracker.endPhase("init", 1050, "boot");

  // Sequential boundary [50, 100] should NOT mark concurrent with [0, 50].
  tracker.beginPhase("setup", 1050, "boot");
  nowMs = 1100;
  tracker.endPhase("setup", 1100, "boot");

  // Overlapping phases [100, 180] and [120, 200] MUST be marked concurrent and total wall-clock is 200ms (not 50+50+80+80=260).
  tracker.beginPhase("canvasInit", 1100, "boot");
  tracker.beginPhase("ready", 1120, "boot");
  tracker.recordHookCall("mod-b", 45);
  tracker.recordHookCall("mod-a", 5, true);
  tracker.endPhase("canvasInit", 1180, "boot");
  tracker.endPhase("ready", 1200, "boot");
  const boot = tracker.finishRun(1200, "boot");

  assert.equal(boot.totalMs, 200);
  assert.equal(boot.phases.find(p => p.name === "init")?.concurrent, false);
  assert.equal(boot.phases.find(p => p.name === "setup")?.concurrent, false);
  assert.equal(boot.phases.find(p => p.name === "canvasInit")?.concurrent, true);
  assert.equal(boot.phases.find(p => p.name === "ready")?.concurrent, true);
  assert.deepEqual(boot.moduleHooks, [
    {moduleId: "mod-b", hookCount: 1, asyncCount: 0, totalMs: 45, maxMs: 45},
    {moduleId: "mod-a", hookCount: 2, asyncCount: 1, totalMs: 17, maxMs: 12}
  ]);
  assert.equal(tracker.getReadyMs(), 200);

  // Scene ring buffer retains last 10 of 12 runs.
  for (let i = 1; i <= 12; i++) {
    const t0 = 2000 + i * 100;
    tracker.startScene({id: `sc-${i}`, name: `Scene ${i}`}, t0);
    tracker.beginPhase("canvasTearDown", t0, "scene");
    tracker.endPhase("canvasTearDown", t0 + 15, "scene");
    tracker.beginPhase("canvasReady", t0 + 15, "scene");
    tracker.finishRun(t0 + 40 + i, "scene");
  }
  const scenes = tracker.getScenes();
  assert.equal(scenes.length, 10);
  assert.equal(scenes[0].id, "scene-3");
  assert.equal(scenes[9].id, "scene-12");
  assert.equal(tracker.getLastSceneSwitchMs(), 52);
});

test("aggregateHookGroups computes multi-module and multi-callback contention", () => {
  const entries = [
    {hookName: "ready", id: 1, fnName: "a", once: true, order: 2, moduleId: "mod-a", attributionSource: /** @type {const} */ ("stack"), calls: 1, asyncCalls: 0, totalMs: 10, maxMs: 10},
    {hookName: "ready", id: 2, fnName: "b", once: true, order: 1, moduleId: "mod-b", attributionSource: /** @type {const} */ ("stack"), calls: 1, asyncCalls: 1, totalMs: 5, maxMs: 5},
    {hookName: "sameModTwice", id: 3, fnName: "c1", once: false, order: 3, moduleId: "mod-a", attributionSource: /** @type {const} */ ("stack"), calls: 0, asyncCalls: 0, totalMs: 0, maxMs: 0},
    {hookName: "sameModTwice", id: 4, fnName: "c2", once: false, order: 4, moduleId: "mod-a", attributionSource: /** @type {const} */ ("stack"), calls: 0, asyncCalls: 0, totalMs: 0, maxMs: 0},
    {hookName: "single", id: 5, fnName: "s", once: false, order: 5, moduleId: "mod-a", attributionSource: /** @type {const} */ ("stack"), calls: 1, asyncCalls: 0, totalMs: 1, maxMs: 1}
  ];
  const groups = aggregateHookGroups(entries);
  const byName = new Map(groups.map(g => [g.hookName, g]));

  assert.equal(byName.get("ready")?.contended, true);
  assert.equal(byName.get("ready")?.moduleCount, 2);
  assert.equal(byName.get("ready")?.entries[0].fnName, "b");
  assert.equal(byName.get("sameModTwice")?.contended, true);
  assert.equal(byName.get("sameModTwice")?.moduleCount, 1);
  assert.equal(byName.get("single")?.contended, false);
});

test("normalizeWrapperProbe safely normalizes absent, ok, and unreadable inputs without throwing", () => {
  assert.deepEqual(normalizeWrapperProbe(null), {state: "absent", chains: []});
  assert.deepEqual(normalizeWrapperProbe({state: "absent"}), {state: "absent", chains: []});

  const ok = normalizeWrapperProbe({
    state: "ok",
    chains: [
      {
        target: "Token.prototype._onClickLeft",
        wrappers: [
          {moduleId: "mod-b", mode: "MIXED", order: 2},
          {moduleId: "mod-a", mode: "WRAPPER", order: 1}
        ]
      }
    ]
  });
  assert.equal(ok.state, "ok");
  assert.equal(ok.chains.length, 1);
  assert.equal(ok.chains[0].contended, true);
  assert.deepEqual(ok.chains[0].wrappers.map(w => w.moduleId), ["mod-a", "mod-b"]);

  const throwingProxy = new Proxy({}, {
    get() {
      throw new Error("boom");
    }
  });
  assert.deepEqual(normalizeWrapperProbe(throwingProxy), {state: "unreadable", chains: []});
  assert.deepEqual(normalizeWrapperProbe({state: "ok", chains: [{target: "", wrappers: []}]}), {state: "unreadable", chains: []});
  assert.deepEqual(normalizeWrapperProbe("bad"), {state: "unreadable", chains: []});
});

test("classifyFrames distinguishes no-canvas, idle, MAX+60 uncapped, ticker capped, and below-cap with spikes", () => {
  assert.equal(classifyFrames([16.7], {noCanvas: true, maxFPS: 60, performanceMode: 2}).capStatus, "no-canvas");

  const idle = classifyFrames([], {maxFPS: 60, performanceMode: 2});
  assert.equal(idle.capStatus, "idle");
  assert.equal(idle.source, "none");
  assert.equal(idle.fpsAvg, 0);

  const max60 = classifyFrames([8.3, 8.4, 8.2], {maxFPS: 60, performanceMode: 3});
  assert.equal(max60.capFps, 0);
  assert.equal(max60.capStatus, "uncapped");
  assert.equal(max60.source, "raf");

  const capped30Ticker = classifyFrames(new Array(20).fill(33.3), {
    maxFPS: 30,
    performanceMode: 2,
    source: "ticker",
    mainThreadSamples: [...new Array(19).fill(16.7), 45.0]
  });
  assert.equal(capped30Ticker.source, "ticker");
  assert.equal(capped30Ticker.capFps, 30);
  assert.equal(capped30Ticker.capStatus, "capped");
  assert.equal(capped30Ticker.fpsAvg, 30);
  assert.equal(capped30Ticker.dropSpikes, 0);
  assert.equal(capped30Ticker.mainThreadMaxMs, 45);
  assert.equal(capped30Ticker.mainThreadSpikes, 1);

  const spiky60 = classifyFrames([16.7, 16.7, 45.0, 16.7, 50.0], {maxFPS: 60, performanceMode: 2});
  assert.equal(spiky60.capStatus, "below-cap");
  assert.equal(spiky60.dropSpikes, 2);
});

test("estimatePayloadBytes enforces depth <= 4, node budget <= 64, and cycle guard", () => {
  const cyclic = {name: "root"};
  cyclic.self = cyclic;
  const cyclicBytes = estimatePayloadBytes(cyclic);
  assert.ok(Number.isFinite(cyclicBytes) && cyclicBytes > 0);

  let deep = {leaf: "x".repeat(1000)};
  for (let i = 0; i < 12; i++) deep = {nested: deep};
  const deepBytes = estimatePayloadBytes(deep);
  assert.ok(deepBytes < 500, "depth limit should stop before deep giant leaf");

  const wide = new Array(5000).fill("abcdef");
  const wideBytes = estimatePayloadBytes(wide);
  assert.ok(wideBytes < 1500, "node budget <= 64 should bound wide array traversal");
});

test("normalizeAssetUrl and FailedAssetTracker deduplicate cache-busted local URLs and enforce 200 cap", () => {
  assert.equal(
    normalizeAssetUrl("http://localhost:30000/modules/my-mod/art/hero.webp?1732700000", {origin: "http://localhost:30000"}),
    "/modules/my-mod/art/hero.webp"
  );
  assert.equal(
    normalizeAssetUrl("modules/my-mod/art/hero.webp?cb=999", {origin: "http://localhost:30000"}),
    "/modules/my-mod/art/hero.webp"
  );
  assert.equal(
    normalizeAssetUrl("https://cdn.example.org/sound.ogg?token=keep&1732700", {origin: "http://localhost:30000"}),
    "https://cdn.example.org/sound.ogg?token=keep"
  );

  let nowMs = 100;
  const tracker = new FailedAssetTracker({maxEntries: 200, now: () => ++nowMs, origin: "http://localhost:30000"});
  tracker.record({url: "http://localhost:30000/a.png?111111", kind: "texture", sceneId: "s1", sceneName: "Tavern"});
  tracker.record({url: "/a.png?cb=222", kind: "texture", sceneId: "s2", sceneName: "Dungeon"});
  assert.equal(tracker.count(), 1);
  assert.equal(tracker.list()[0].count, 2);
  assert.equal(tracker.list()[0].sceneName, "Dungeon");

  for (let i = 0; i < 250; i++) {
    tracker.record({url: `/missing-${i}.png`, kind: "texture"});
  }
  assert.equal(tracker.count(), 200);
});

test("SocketTracker enforces 256-channel LRU cap and scope classification", () => {
  let nowMs = 0;
  const tracker = new SocketTracker({maxChannels: 256, now: () => ++nowMs});

  tracker.record("in", "modifyDocument", {action: "update"});
  tracker.record("out", "module.my-mod", {ping: true});
  for (let i = 1; i <= 255; i++) {
    tracker.record("in", `module.other-${i}`, {i});
  }
  // Total 257 channels inserted; `modifyDocument` was oldest and not touched since start -> evicted.
  assert.equal(tracker.size(), 256);
  const channels = new Set(tracker.list().map(c => c.channel));
  assert.equal(channels.has("modifyDocument"), false);
  assert.equal(channels.has("module.my-mod"), true);

  // Touch `module.my-mod` so it becomes MRU, then insert 2 more; `module.my-mod` survives.
  tracker.record("in", "module.my-mod", {pong: true});
  tracker.record("out", "custom.ev1", {});
  tracker.record("out", "custom.ev2", {});
  const after = tracker.list();
  const modStat = after.find(c => c.channel === "module.my-mod");
  assert.ok(modStat);
  assert.equal(modStat.scope, "module");
  assert.equal(modStat.moduleId, "my-mod");
  assert.equal(modStat.inCount, 1);
  assert.equal(modStat.outCount, 1);
});

test("scanCanvasLoad performs non-recursive DFS and respects noCanvas", () => {
  const noCv = scanCanvasLoad({noCanvas: true, canvas: {initialized: true, ready: true, stage: {children: []}}});
  assert.equal(noCv.available, false);
  assert.equal(noCv.reason, "no-canvas");

  const sharedBaseTex = {realWidth: 256, realHeight: 256};
  const stage = {
    children: [
      {
        filters: [{enabled: true, constructor: {name: "BlurFilter"}, blur: 4}, {enabled: false}],
        texture: {baseTexture: sharedBaseTex},
        children: [
          {texture: {baseTexture: sharedBaseTex}, children: []}
        ]
      }
    ]
  };
  const load = scanCanvasLoad({
    noCanvas: false,
    cacheTextureMemoryBytes: 1024 * 1024,
    canvas: {
      initialized: true,
      ready: true,
      scene: {id: "scene-1", name: "Keep"},
      layers: [
        {options: {name: "tokens"}, placeables: [{}, {}, {}]},
        {options: {name: "lights"}, placeables: [{}]}
      ],
      effects: {
        lightSources: new Set([1, 2]),
        darknessSources: new Set([1]),
        visionSources: new Set([1, 2, 3])
      },
      stage
    }
  });
  assert.equal(load.available, true);
  assert.equal(load.sceneId, "scene-1");
  assert.equal(load.totalPlaceables, 4);
  assert.deepEqual(load.layerPlaceables, {tokens: 3, lights: 1});
  assert.equal(load.displayObjects, 3);
  assert.equal(load.activeFilters, 1);
  assert.equal(load.blurFilters, 1);
  assert.equal(load.lightSources, 2);
  assert.equal(load.darknessSources, 1);
  assert.equal(load.visionSources, 3);
  // Deduplicated 256x256 RGBA8 = 262144 bytes.
  assert.equal(load.approxTextureMemoryBytes, 256 * 256 * 4);
  assert.equal(load.cacheTextureMemoryBytes, 1024 * 1024);
});

test("buildClientEnvironment detects SwiftShader software renderer and normalizes latency", () => {
  const swift = buildClientEnvironment({
    latencyMs: 38.6,
    gpuRenderer: "Google SwiftShader",
    maxTextureSize: 8192,
    webGL2: true,
    performanceMode: 2,
    maxFPS: 60,
    viewport: {width: 1920, height: 1080},
    devicePixelRatio: 2
  });
  assert.equal(swift.latencyMs, 39);
  assert.equal(swift.softwareRenderer, true);
  assert.equal(swift.maxTextureSize, 8192);
  assert.equal(swift.webGL2, true);
  assert.deepEqual(swift.viewport, {width: 1920, height: 1080});
  assert.equal(swift.devicePixelRatio, 2);

  const invalid = buildClientEnvironment({
    latencyMs: -10,
    gpuRenderer: "  ",
    maxTextureSize: -1
  });
  assert.equal(invalid.latencyMs, null);
  assert.equal(invalid.gpuRenderer, null);
  assert.equal(invalid.maxTextureSize, null);
  assert.equal(invalid.softwareRenderer, false);
});
