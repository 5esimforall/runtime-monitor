import test from "node:test";
import assert from "node:assert/strict";
import {RuntimeController} from "../module/scripts/controller.mjs";
import {DeepSampler, clampSampleDuration} from "../module/scripts/sampler.mjs";

function createFakeTimers() {
  let nextId = 1;
  const tasks = new Map();
  return {
    setTimeoutFn(fn, delay) {
      const id = nextId++;
      tasks.set(id, {fn, delay});
      return id;
    },
    clearTimeoutFn(id) {
      tasks.delete(id);
    },
    pendingCount: () => tasks.size,
    getDelay: id => tasks.get(id)?.delay ?? null,
    fire(id) {
      const task = tasks.get(id);
      if (!task) return;
      tasks.delete(id);
      task.fn();
    },
    fireNext() {
      const firstId = tasks.keys().next().value;
      if (firstId !== undefined) this.fire(firstId);
    }
  };
}

test("clampSampleDuration enforces 5s..60s bounds and 15s default", () => {
  assert.equal(clampSampleDuration(undefined), 15_000);
  assert.equal(clampSampleDuration(-500), 15_000);
  assert.equal(clampSampleDuration(1000), 5_000);
  assert.equal(clampSampleDuration(15_000), 15_000);
  assert.equal(clampSampleDuration(30_000), 30_000);
  assert.equal(clampSampleDuration(120_000), 60_000);
});

test("DeepSampler transitions idle -> sampling -> completed, auto-stops on timer, and freezes lastReport", () => {
  let clock = 1000;
  const timers = createFakeTimers();
  let observerDisconnected = false;
  let observerCallback = null;

  class MockPerfObserver {
    static supportedEntryTypes = ["longtask"];
    constructor(cb) {
      observerCallback = cb;
    }
    observe() {}
    disconnect() {
      observerDisconnected = true;
    }
  }

  let socketRows = [
    {channel: "module.chatty", scope: /** @type {const} */ ("module"), moduleId: "chatty", inCount: 2, outCount: 1, inBytesEst: 100, outBytesEst: 50, maxPayloadEst: 60, lastSeenAt: 10}
  ];

  const sampler = new DeepSampler({
    now: () => clock,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    PerformanceObserverClass: /** @type {any} */ (MockPerfObserver),
    getSocketSnapshot: () => socketRows,
    getCanvasConfig: () => ({maxFPS: 30, performanceMode: 2, canvasReady: true})
  });

  assert.equal(sampler.status, "idle");
  assert.equal(sampler.lastReport, null);

  const started = sampler.start(30_000);
  assert.equal(started.state, "sampling");
  assert.equal(sampler.status, "sampling");
  assert.equal(timers.pendingCount(), 1);
  assert.equal(timers.getDelay(1), 30_000);

  // Record hook timings, frames, longtasks, and socket burst while sampling.
  sampler.recordHook("updateActor", "slow-mod", 22.5, false);
  sampler.recordHook("updateActor", "slow-mod", 7.5, true);
  sampler.recordFrame(16.5, "raf");
  sampler.recordFrame(16.6, "raf");
  sampler.recordFrame(16.5, "raf");
  sampler.recordFrame(16.7, "raf");
  sampler.recordFrame(48.0, "raf");
  sampler.recordFrame(33.3, "ticker");
  sampler.recordFrame(33.4, "ticker");
  observerCallback({
    getEntries: () => [{name: "self", startTime: 1050, duration: 75}]
  });
  socketRows = [
    {channel: "module.chatty", scope: /** @type {const} */ ("module"), moduleId: "chatty", inCount: 12, outCount: 4, inBytesEst: 1100, outBytesEst: 350, maxPayloadEst: 250, lastSeenAt: 20}
  ];

  // Duplicate start while sampling does not register an extra timer.
  sampler.start(15_000);
  assert.equal(timers.pendingCount(), 1);

  clock = 31_000;
  timers.fireNext();

  assert.equal(sampler.status, "completed");
  assert.equal(observerDisconnected, true);
  assert.equal(timers.pendingCount(), 0);

  const report = sampler.lastReport;
  assert.ok(report);
  assert.equal(Object.isFrozen(report), true);
  assert.equal(Object.isFrozen(report.hooks), true);
  assert.equal(Object.isFrozen(report.longTasks), true);
  assert.equal(report.reason, "timeout");
  assert.equal(report.durationMs, 30_000);
  assert.equal(report.hooks[0].moduleId, "slow-mod");
  assert.equal(report.hooks[0].asyncCalls, 1);
  assert.equal(report.hooks[0].totalMs, 30);
  assert.equal(report.frames.source, "ticker");
  assert.equal(report.frames.fpsAvg, 30);
  assert.equal(report.frames.dropSpikes, 0);
  assert.equal(report.frames.mainThreadMaxMs, 48);
  assert.equal(report.frames.mainThreadSpikes, 1);
  assert.equal(report.longTasks.supported, true);
  assert.equal(report.longTasks.count, 1);
  assert.equal(report.socketBursts[0].channel, "module.chatty");
  assert.equal(report.socketBursts[0].inCount, 10);
  assert.equal(report.socketBursts[0].outCount, 3);
});

test("DeepSampler manual stop clears auto-stop timer and caps longtask entries at 100", () => {
  let clock = 500;
  const timers = createFakeTimers();
  let cb = null;
  class MockPerfObserver {
    static supportedEntryTypes = ["longtask"];
    constructor(fn) { cb = fn; }
    observe() {}
    disconnect() {}
  }

  const sampler = new DeepSampler({
    now: () => clock,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    PerformanceObserverClass: /** @type {any} */ (MockPerfObserver)
  });

  sampler.start(15_000);
  assert.equal(timers.pendingCount(), 1);

  cb({
    getEntries: () => Array.from({length: 130}, (_, i) => ({name: "self", startTime: i, duration: 55}))
  });

  clock = 2500;
  const report = sampler.stop("manual");
  assert.equal(timers.pendingCount(), 0);
  assert.equal(sampler.status, "completed");
  assert.equal(report.reason, "manual");
  assert.equal(report.longTasks.count, 100);
});

test("RuntimeController stops rAF and PIXI ticker when sampling stops and workbench is closed, prefers ticker for FPS, and measures canvasReady span", () => {
  const timers = createFakeTimers();
  let clock = 1000;
  let cancelledId = null;
  let rafSeq = 10;
  let rafCallback = null;
  const tickerListeners = [];
  let tickerRemoved = 0;

  const mockTicker = {
    elapsedMS: 33.33,
    add(fn) { tickerListeners.push(fn); },
    remove(fn) {
      const idx = tickerListeners.indexOf(fn);
      if (idx >= 0) tickerListeners.splice(idx, 1);
      tickerRemoved += 1;
    }
  };

  const controller = new RuntimeController({
    now: () => clock,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    env: /** @type {any} */ ({
      getModuleVersion: () => "0.2.0",
      getFoundryMeta: () => ({foundryVersion: "13.351", systemId: "dnd5e", worldId: "w", userRole: "GM"}),
      getActiveModules: () => [],
      getCanvasEnv: () => ({
        noCanvas: false,
        canvasReady: true,
        maxFPS: 30,
        performanceMode: 2,
        canvas: {initialized: true, ready: true, app: {ticker: mockTicker}}
      }),
      getLibWrapperEnv: () => ({}),
      getPeerModule: () => undefined,
      getDefaultSampleMs: () => 15_000,
      saveDataToFile: () => false,
      notifyInfo: () => {},
      notifyWarn: () => {},
      requestAnimationFrameFn: cb => {
        rafCallback = cb;
        return ++rafSeq;
      },
      cancelAnimationFrameFn: id => { cancelledId = id; }
    })
  });

  assert.equal(controller.isFrameLoopRunning(), false);
  assert.equal(controller.getFrameSummary().capStatus, "idle");

  controller.startSampling(15_000);
  assert.equal(controller.isFrameLoopRunning(), true);
  assert.equal(tickerListeners.length, 1);

  // Simulate 60Hz rAF alongside 30 FPS PIXI ticker.
  clock += 16.67;
  rafCallback(clock);
  clock += 16.67;
  rafCallback(clock);
  tickerListeners[0]();
  tickerListeners[0]();

  const frameSum = controller.getFrameSummary();
  assert.equal(frameSum.source, "ticker");
  assert.equal(frameSum.fpsAvg, 30);
  assert.equal(frameSum.capStatus, "capped");
  assert.equal(Math.round(frameSum.mainThreadMaxMs), 17);
  assert.equal(controller.isMeasuringHooks(), true);

  // Boot waterfall and scene switch canvasReady span via onHookGroupCall.
  controller.waterfall.finishRun();
  assert.equal(controller.isMeasuringHooks(), true);

  clock = 2000;
  controller.onLifecyclePhase("canvasTearDown");
  assert.equal(tickerListeners.length, 0);
  clock = 2010;
  controller.onLifecyclePhase("canvasInit", {id: "sc-2", name: "Hall"});
  clock = 2030;
  controller.onLifecyclePhase("canvasDraw", {id: "sc-2", name: "Hall"});
  clock = 2050;
  controller.onLifecyclePhase("canvasReady", {id: "sc-2", name: "Hall"});
  assert.equal(tickerListeners.length, 1);
  clock = 2085;
  controller.onHookGroupCall("canvasReady", 35);

  const lastScene = controller.waterfall.getScenes().at(-1);
  assert.ok(lastScene);
  const readyPhase = lastScene.phases.find(p => p.name === "canvasReady");
  assert.equal(readyPhase?.durationMs, 35);
  assert.equal(lastScene.totalMs, 85);

  controller.stopSampling();
  assert.equal(controller.isFrameLoopRunning(), false);
  assert.equal(cancelledId, 13);
  assert.ok(tickerRemoved >= 2);
  assert.equal(controller.isMeasuringHooks(), false);
  controller.dispose();
});
