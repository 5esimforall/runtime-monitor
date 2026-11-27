import test from "node:test";
import assert from "node:assert/strict";
import {JSDOM} from "jsdom";
import {FailedAssetTracker, SocketTracker} from "../module/scripts/models.mjs";
import {
  installAssetFailureProbes,
  installHooksProbe,
  installSocketProbe,
  readLibWrapperChains
} from "../module/scripts/probes.mjs";

function createMockHooks({onceDelegatesToOn = true} = {}) {
  let nextId = 1;
  /** @type {Record<string, Array<{ hook: string; id: number; fn: Function; once: boolean }>>} */
  const events = {};
  return {
    events,
    on(hook, fn, options = {}) {
      const id = nextId++;
      if (!events[hook]) events[hook] = [];
      events[hook].push({hook, id, fn, once: Boolean(options.once)});
      return id;
    },
    once(hook, fn, options = {}) {
      if (onceDelegatesToOn) {
        return this.on(hook, fn, {...options, once: true});
      }
      const id = nextId++;
      if (!events[hook]) events[hook] = [];
      const self = this;
      const innerOnce = function innerOnce(...args) {
        self.off(hook, innerOnce);
        return fn.apply(this, args);
      };
      events[hook].push({hook, id, fn: innerOnce, once: true});
      return id;
    },
    off(hook, fnOrId) {
      const list = events[hook];
      if (!list) return;
      const idx = typeof fnOrId === "number"
        ? list.findIndex(item => item.id === fnOrId)
        : list.findIndex(item => item.fn === fnOrId);
      if (idx >= 0) list.splice(idx, 1);
    },
    call(hook, ...args) {
      const list = Array.from(events[hook] ?? []);
      for (const entry of list) {
        if (entry.once) this.off(hook, entry.id);
        const res = entry.fn(...args);
        if (res === false) return false;
      }
      return true;
    },
    callAll(hook, ...args) {
      const list = Array.from(events[hook] ?? []);
      for (const entry of list) {
        if (entry.once) this.off(hook, entry.id);
        entry.fn(...args);
      }
      return true;
    }
  };
}

test("installHooksProbe preserves pre-monitor hooks, return values, false short-circuit, and off(id|fn) with duplicates", () => {
  const MockHooks = createMockHooks({onceDelegatesToOn: true});
  function earlyListener() { return "early"; }
  const earlyId = MockHooks.on("ready", earlyListener);

  let measuring = false;
  let clock = 0;
  const observedCalls = [];
  const probe = installHooksProbe({
    HooksObj: /** @type {any} */ (MockHooks),
    isMeasuring: () => measuring,
    onHookCall: (rec, dt) => observedCalls.push({rec, dt}),
    now: () => clock
  });

  // Pre-monitor captured cleanly.
  const initialEntries = probe.getEntries();
  assert.equal(initialEntries.length, 1);
  assert.equal(initialEntries[0].id, earlyId);
  assert.equal(initialEntries[0].fnName, "earlyListener");
  assert.equal(initialEntries[0].attributionSource, "pre-monitor");

  // Duplicate registrations of same fn on same hook + off(hook, id) and off(hook, fn).
  let calls = 0;
  function sharedHandler() { calls += 1; }
  const id1 = MockHooks.on("alpha", sharedHandler);
  const id2 = MockHooks.on("alpha", sharedHandler);
  assert.equal(typeof id1, "number");
  assert.equal(typeof id2, "number");
  assert.notEqual(id1, id2);

  MockHooks.call("alpha");
  assert.equal(calls, 2);
  assert.equal(observedCalls.length, 0, "idle measuring=false must not record timing callbacks");

  // Remove first via id, second via originalFn.
  MockHooks.off("alpha", id1);
  MockHooks.call("alpha");
  assert.equal(calls, 3);
  MockHooks.off("alpha", sharedHandler);
  MockHooks.call("alpha");
  assert.equal(calls, 3);

  // Hooks.call strict false short-circuit preservation.
  let secondRan = false;
  MockHooks.on("preUpdateActor", () => false);
  MockHooks.on("preUpdateActor", () => { secondRan = true; });
  assert.equal(MockHooks.call("preUpdateActor"), false);
  assert.equal(secondRan, false);

  // Measuring active records timing.
  measuring = true;
  MockHooks.on("timedHook", () => { clock += 14; return true; });
  MockHooks.callAll("timedHook");
  assert.equal(observedCalls.length, 1);
  assert.equal(observedCalls[0].dt, 14);
  probe.dispose();
});

test("installHooksProbe handles Hooks.once across delegation strategies without double-wrapping", () => {
  for (const onceDelegatesToOn of [true, false]) {
    const MockHooks = createMockHooks({onceDelegatesToOn});
    let measuring = true;
    let clock = 0;
    const probe = installHooksProbe({
      HooksObj: /** @type {any} */ (MockHooks),
      isMeasuring: () => measuring,
      now: () => clock
    });

    let count = 0;
    function oneShot() {
      count += 1;
      clock += 5;
    }
    const id = MockHooks.once("beta", oneShot);
    assert.equal(typeof id, "number");
    assert.equal(probe.getEntries().filter(e => e.hookName === "beta").length, 1);

    MockHooks.call("beta");
    MockHooks.call("beta");
    assert.equal(count, 1);

    // Register another once and cancel by originalFn before firing.
    let cancelledRan = false;
    function cancelTarget() { cancelledRan = true; }
    MockHooks.once("beta", cancelTarget);
    MockHooks.off("beta", cancelTarget);
    MockHooks.call("beta");
    assert.equal(cancelledRan, false);
    probe.dispose();
  }
});

test("installSocketProbe counts incoming and outgoing events without touching emit", () => {
  const inListeners = [];
  const outListeners = [];
  const emitFn = () => "original-emit";
  const mockSocket = {
    emit: emitFn,
    onAny(fn) { inListeners.push(fn); },
    offAny(fn) {
      const idx = inListeners.indexOf(fn);
      if (idx >= 0) inListeners.splice(idx, 1);
    },
    onAnyOutgoing(fn) { outListeners.push(fn); },
    offAnyOutgoing(fn) {
      const idx = outListeners.indexOf(fn);
      if (idx >= 0) outListeners.splice(idx, 1);
    }
  };

  const tracker = new SocketTracker();
  const sampleEvents = [];
  let sampling = false;
  const probe = installSocketProbe({
    socket: /** @type {any} */ (mockSocket),
    tracker,
    isSampling: () => sampling,
    onSampleEvent: ev => sampleEvents.push(ev)
  });

  assert.equal(probe.installed, true);
  assert.equal(mockSocket.emit, emitFn);

  inListeners[0]("modifyDocument", {action: "update", result: [{_id: "1"}]});
  assert.equal(sampleEvents.length, 0);

  sampling = true;
  outListeners[0]("module.chatty", {message: "hello"});
  assert.equal(sampleEvents.length, 1);
  assert.equal(tracker.totalEvents(), 2);

  probe.dispose();
  assert.equal(installSocketProbe({socket: undefined, tracker}).installed, false);
});

test("installAssetFailureProbes captures DOM capture errors, TextureLoader/Sound failures, and resource HTTP>=400", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {url: "http://localhost:30000/"});
  const win = /** @type {any} */ (dom.window);
  const tracker = new FailedAssetTracker({origin: "http://localhost:30000"});

  class MockTextureLoader {
    async loadTexture(src) {
      if (src.includes("missing")) return null;
      if (src.includes("reject-tex")) throw new Error("decode failed");
      return {id: "ok"};
    }
  }
  class MockSound {
    constructor(src) {
      this.src = src;
      this.failed = false;
    }
    async load() {
      if (this.src.includes("broken")) {
        this.failed = true;
        return this;
      }
      if (this.src.includes("reject-snd")) {
        throw new Error("audio 404");
      }
      return this;
    }
  }
  let resCallback = null;
  class MockPerfObserver {
    static supportedEntryTypes = ["resource"];
    constructor(cb) { resCallback = cb; }
    observe() {}
    disconnect() {}
  }

  const probe = installAssetFailureProbes({
    tracker,
    win,
    TextureLoaderClass: /** @type {any} */ (MockTextureLoader),
    SoundClass: /** @type {any} */ (MockSound),
    PerformanceObserverClass: /** @type {any} */ (MockPerfObserver),
    getScene: () => ({id: "sc-1", name: "Crypt"})
  });

  // 1. DOM capture error on <img>.
  const img = dom.window.document.createElement("img");
  img.setAttribute("src", "http://localhost:30000/modules/my-mod/bad.webp?17327000");
  dom.window.document.body.append(img);
  img.dispatchEvent(new dom.window.Event("error", {bubbles: false}));

  // Script runtime error on window itself must be ignored.
  win.dispatchEvent(new dom.window.Event("error"));

  // 2. TextureLoader returning null or rejecting preserves behavior and records failures.
  const loader = new MockTextureLoader();
  assert.equal(await loader.loadTexture("modules/my-mod/missing.png"), null);
  assert.deepEqual(await loader.loadTexture("modules/my-mod/valid.png"), {id: "ok"});
  await assert.rejects(() => loader.loadTexture("modules/my-mod/reject-tex.png"), /decode failed/);

  // 3. Sound.load resolving with failed=true or rejecting preserves behavior and records failures.
  const sound = new MockSound("modules/my-mod/broken.ogg");
  const loaded = await sound.load();
  assert.equal(loaded, sound);
  assert.equal(loaded.failed, true);
  const badSound = new MockSound("modules/my-mod/reject-snd.ogg");
  await assert.rejects(() => badSound.load(), /audio 404/);

  // 4. PerformanceObserver resource status >= 400 (ignores 200).
  resCallback({
    getEntries: () => [
      {name: "http://localhost:30000/styles/missing.css", initiatorType: "link", responseStatus: 404},
      {name: "http://localhost:30000/styles/ok.css", initiatorType: "link", responseStatus: 200}
    ]
  });

  const assets = tracker.list();
  assert.equal(assets.length, 6);
  assert.ok(assets.some(a => a.url === "/modules/my-mod/bad.webp" && a.kind === "texture" && a.sceneName === "Crypt"));
  assert.ok(assets.some(a => a.url === "/modules/my-mod/missing.png" && a.kind === "texture"));
  assert.ok(assets.some(a => a.url === "/modules/my-mod/reject-tex.png" && a.kind === "texture"));
  assert.ok(assets.some(a => a.url === "/modules/my-mod/broken.ogg" && a.kind === "audio"));
  assert.ok(assets.some(a => a.url === "/modules/my-mod/reject-snd.ogg" && a.kind === "audio"));
  assert.ok(assets.some(a => a.url === "/styles/missing.css" && a.kind === "style"));

  probe.dispose();
});

test("readLibWrapperChains returns absent, ok, and unreadable cleanly", () => {
  assert.deepEqual(readLibWrapperChains({modules: new Map()}), {state: "absent", chains: []});
  assert.deepEqual(readLibWrapperChains({modules: new Map([["lib-wrapper", {active: false}]])}), {state: "absent", chains: []});

  const ok = readLibWrapperChains({
    modules: new Map([[
      "lib-wrapper",
      {
        active: true,
        api: {
          getChains: () => ({
            state: "ok",
            chains: [{target: "Actor.prototype.prepareData", wrappers: [{moduleId: "m1", mode: "WRAPPER", order: 0}]}]
          })
        }
      }
    ]])
  });
  assert.equal(ok.state, "ok");
  assert.equal(ok.chains.length, 1);

  const unreadable = readLibWrapperChains({
    modules: new Map([["lib-wrapper", {active: true, api: {getChains: () => { throw new Error("private"); }}}]])
  });
  assert.deepEqual(unreadable, {state: "unreadable", chains: []});
});
