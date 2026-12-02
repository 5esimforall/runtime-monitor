import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {JSDOM} from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {url: "http://localhost:30000/"});
globalThis.window = /** @type {any} */ (dom.window);
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.HTMLInputElement = dom.window.HTMLInputElement;
globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
globalThis.Event = dom.window.Event;
globalThis.KeyboardEvent = dom.window.KeyboardEvent;
globalThis.MouseEvent = dom.window.MouseEvent;
globalThis.CSS = /** @type {any} */ ({
  escape: value => String(value).replace(/[^a-zA-Z0-9_-]/g, ch => `\\${ch}`)
});

const enTable = JSON.parse(readFileSync(new URL("../module/lang/en.json", import.meta.url), "utf8"));
const localize = key => enTable[key] ?? key;

class MockApplicationV2 {
  static DEFAULT_OPTIONS = {position: {}};
  element = null;
  options = {};
  rendered = false;
  constructor(options = {}) {
    this.options = {...this.constructor.DEFAULT_OPTIONS, ...options};
  }
  async render() {
    const frame = document.createElement("div");
    frame.className = "application runtime-monitor-app";
    const content = document.createElement("div");
    content.className = "window-content runtime-monitor-content";
    frame.append(content);
    this.element = frame;
    const result = await this._renderHTML({}, {});
    this._replaceHTML(result, content, {});
    document.body.append(frame);
    this.rendered = true;
    await this._onRender({}, {});
    return this;
  }
  async _renderHTML() { return document.createElement("div"); }
  _replaceHTML(result, content) { content.replaceChildren(result); }
  async _onRender() {}
  _onClose() {}
  bringToFront() {}
  async close() {
    this.rendered = false;
    this.element?.remove();
    this.element = null;
    this._onClose({});
    return this;
  }
}

const savedFiles = [];
const notifications = [];
let noCanvasFlag = false;
let peerOpenCalls = [];
let eventTraceActive = true;
let sidebarActions = [];
let gpuRendererName = "ANGLE (Apple M3)";
let approxCacheBytes = 2048 * 1024;
let avgLatencyMs = 42;

class MockTextureLoader {
  static get approximateTotalMemoryUsage() {
    return approxCacheBytes;
  }
  async loadTexture() { return {}; }
}

globalThis.foundry = /** @type {any} */ ({
  applications: {
    api: {ApplicationV2: MockApplicationV2},
    sidebar: {apps: {SupportDetails: {getWebGLRendererInfo: () => gpuRendererName}}}
  },
  canvas: {TextureLoader: MockTextureLoader},
  audio: {Sound: class { async load() { return this; } }},
  utils: {
    saveDataToFile(data, type, filename) {
      savedFiles.push({data, type, filename});
    }
  }
});

globalThis.ui = /** @type {any} */ ({
  notifications: {
    info: msg => notifications.push(msg),
    warn: msg => notifications.push(msg)
  }
});

globalThis.CONST = /** @type {any} */ ({
  USER_ROLE_NAMES: {1: "PLAYER", 4: "GAMEMASTER"}
});

globalThis.canvas = /** @type {any} */ ({
  initialized: true,
  ready: true,
  supported: {webGL2: true},
  scene: {id: "sc-1", name: "Keep"},
  layers: [{options: {name: "tokens"}, placeables: [{}, {}]}],
  effects: {lightSources: new Set([1]), darknessSources: new Set(), visionSources: new Set([1])},
  stage: {children: [{children: []}]},
  app: {
    renderer: {
      gl: {
        MAX_TEXTURE_SIZE: 0x0D33,
        getParameter: param => (param === 0x0D33 ? 16384 : gpuRendererName)
      }
    }
  }
});

globalThis.game = /** @type {any} */ ({
  version: "13.351",
  system: {id: "dnd5e"},
  world: {id: "w-1"},
  user: {id: "u1", name: "PlayerOne", role: 1, isGM: false},
  time: {get averageLatency() { return avgLatencyMs; }},
  modules: new Map(),
  settings: {
    registered: [],
    menus: [],
    register(ns, key, data) { this.registered.push({ns, key, data}); },
    registerMenu(ns, key, data) { this.menus.push({ns, key, data}); },
    get(ns, key) {
      if (ns === "core" && key === "noCanvas") return noCanvasFlag;
      if (ns === "core" && key === "maxFPS") return 60;
      if (ns === "core" && key === "performanceMode") return 2;
      if (ns === "runtime-monitor" && key === "defaultSampleSeconds") return 15;
      return undefined;
    }
  },
  keybindings: {
    registered: [],
    register(ns, key, data) { this.registered.push({ns, key, data}); }
  },
  socket: {
    onAny() {},
    offAny() {},
    onAnyOutgoing() {},
    offAnyOutgoing() {}
  },
  i18n: {
    lang: "en",
    localize,
    format: (key, data = {}) => localize(key).replace(/\{(\w+)\}/g, (_, k) => String(data[k] ?? ""))
  }
});

const {RuntimeController} = await import("../module/scripts/controller.mjs");
const {RuntimeMonitorApp} = await import("../module/scripts/workbench.mjs");
const {bootstrapRuntimeMonitor} = await import("../module/scripts/main.mjs");

function resetEnv({withEventTrace = true, withSidebarLayout = true, noCanvas = false, gpu = "ANGLE (Apple M3)"} = {}) {
  savedFiles.length = 0;
  notifications.length = 0;
  peerOpenCalls = [];
  sidebarActions = [];
  noCanvasFlag = noCanvas;
  gpuRendererName = gpu;
  avgLatencyMs = 42;
  approxCacheBytes = 2048 * 1024;
  eventTraceActive = withEventTrace;
  document.body.replaceChildren();

  const modules = new Map();
  modules.set("runtime-monitor", {id: "runtime-monitor", title: "Runtime Monitor", version: "0.2.0", active: true});
  if (withEventTrace) {
    modules.set("event-trace", {
      id: "event-trace",
      active: true,
      api: {open: payload => { peerOpenCalls.push(payload); }}
    });
  }
  if (withSidebarLayout) {
    modules.set("sidebar-layout", {
      id: "sidebar-layout",
      active: true,
      api: {registerAction: action => { sidebarActions.push(action); }}
    });
  }
  game.modules = modules;
  game.settings.registered = [];
  game.settings.menus = [];
  game.keybindings.registered = [];
}

function createMockHooks() {
  const events = {};
  let nextId = 1;
  return {
    events,
    on(hook, fn, opts = {}) {
      const id = nextId++;
      if (!events[hook]) events[hook] = [];
      events[hook].push({hook, id, fn, once: Boolean(opts.once)});
      return id;
    },
    once(hook, fn, opts = {}) {
      return this.on(hook, fn, {...opts, once: true});
    },
    off(hook, fnOrId) {
      const list = events[hook];
      if (!list) return;
      const idx = typeof fnOrId === "number"
        ? list.findIndex(x => x.id === fnOrId)
        : list.findIndex(x => x.fn === fnOrId);
      if (idx >= 0) list.splice(idx, 1);
    },
    call(hook, ...args) {
      for (const item of [...(events[hook] ?? [])]) {
        if (item.once) this.off(hook, item.id);
        if (item.fn(...args) === false) return false;
      }
      return true;
    },
    callAll(hook, ...args) {
      for (const item of [...(events[hook] ?? [])]) {
        if (item.once) this.off(hook, item.id);
        item.fn(...args);
      }
      return true;
    }
  };
}

test("workbench renders all six tabs, handles focus targeting, sampling countdown, export, and conditional event-trace jump", async () => {
  resetEnv({withEventTrace: true, noCanvas: false});

  const MockHooks = createMockHooks();
  const runtime = bootstrapRuntimeMonitor({HooksObj: /** @type {any} */ (MockHooks), win: window});
  MockHooks.on("updateActor", function modSlowFn() {});
  MockHooks.callAll("init");
  MockHooks.callAll("i18nInit");
  MockHooks.callAll("setup");
  MockHooks.callAll("canvasInit", {scene: {id: "sc-1", name: "Keep"}});
  MockHooks.callAll("canvasDraw", {scene: {id: "sc-1", name: "Keep"}});
  MockHooks.callAll("canvasReady", {scene: {id: "sc-1", name: "Keep"}});
  MockHooks.callAll("ready");

  runtime.controller.socketTracker.record("in", "module.chatty", {ok: true});
  runtime.controller.failedAssetTracker.record({url: "modules/chatty/missing.webp", kind: "texture", sceneName: "Keep"});

  const app = await runtime.api.open({moduleId: "chatty"});
  assert.ok(app.element);

  // Top bar displays `-- FPS` when awaiting samples and shows latency.
  const healthText = app.element.querySelector('[data-rm-role="health"]')?.textContent ?? "";
  assert.match(healthText, /-- FPS/);
  assert.match(healthText, /42ms/);

  // Should default to hooks tab with module chip when moduleId passed without tab.
  const hooksTab = app.element.querySelector('[data-rm-tab="hooks"]');
  assert.equal(hooksTab.getAttribute("aria-selected"), "true");
  assert.match(app.element.querySelector('[data-rm-role="chips"]').textContent, /chatty/);

  // Event-trace jump button is shown because event-trace is active and moduleId is focused.
  const jumpBtn = app.element.querySelector('[data-rm-action="open-event-trace"]');
  assert.ok(jumpBtn);
  jumpBtn.click();
  assert.deepEqual(peerOpenCalls, [{moduleId: "chatty"}]);

  // Switch across all 6 tabs.
  for (const tabName of ["startup", "hooks", "canvas", "socket", "assets", "sampler"]) {
    app.element.querySelector(`[data-rm-tab="${tabName}"]`).click();
    assert.ok(app.element.querySelector(`[data-rm-panel="${tabName}"]`));
  }

  // Canvas tab shows Frame Source, GPU Texture Cache, and Client Environment Baseline.
  app.element.querySelector('[data-rm-tab="canvas"]').click();
  const canvasText = app.element.querySelector('[data-rm-panel="canvas"]')?.textContent ?? "";
  assert.match(canvasText, /Frame Source/);
  assert.match(canvasText, /GPU Texture Cache/);
  assert.match(canvasText, /2\.00 MB/);
  assert.match(canvasText, /Client Environment Baseline/);
  assert.match(canvasText, /ANGLE \(Apple M3\)/);
  assert.equal(app.element.querySelector('[data-rm-role="software-renderer-warn"]'), null);

  // Start 15s sampling -> countdown renders; stop -> report renders in sampler tab.
  app.element.querySelector('[data-rm-action="start-sample-15"]').click();
  assert.ok(app.element.querySelector('[data-rm-role="sample-countdown"]'));
  app.element.querySelector('[data-rm-action="stop-sample"]').click();
  assert.equal(app.element.querySelector('[data-rm-role="sample-countdown"]'), null);
  app.element.querySelector('[data-rm-tab="sampler"]').click();
  assert.match(app.element.querySelector('[data-rm-panel="sampler"]').textContent, /Latest Deep Sampling Report/);

  // Export snapshot JSON.
  app.element.querySelector('[data-rm-action="export-snapshot"]').click();
  assert.equal(savedFiles.length, 1);
  const parsed = JSON.parse(savedFiles[0].data);
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.producer, "runtime-monitor");

  // Assets tab kind filter + copy notice, plus Hooks error attribution into summary.
  app.element.querySelector('[data-rm-tab="assets"]').click();
  app.element.querySelector('[data-rm-action="filter-asset-kind"][data-rm-asset-kind="audio"]').click();
  assert.match(app.element.querySelector('[data-rm-panel="assets"]').textContent, /No failed static assets/);
  app.element.querySelector('[data-rm-action="filter-asset-kind"][data-rm-asset-kind="texture"]').click();
  assert.match(app.element.querySelector('[data-rm-panel="assets"]').textContent, /missing\.webp/);
  app.element.querySelector('[data-rm-action="copy-asset-url"]').click();
  assert.match(app.element.querySelector('[data-rm-role="notice"]').textContent, /missing\.webp/);

  // Clear module chip removes chip cleanly.
  app.element.querySelector('[data-rm-action="clear-module"]').click();
  assert.equal(app.element.querySelector('[data-rm-action="clear-module"]'), null);

  // Trigger attributed Hooks error event.
  const err = new Error("broken listener");
  err.stack = "Error: broken listener\n    at onReady (http://localhost:30000/modules/faulty-mod/main.mjs:12:3)";
  MockHooks.callAll("error", "Hooks.#call", err, {});
  assert.equal(runtime.api.summary().errorModuleCount, 1);
  assert.equal(runtime.api.summary().status, "warn");

  await app.close();
  assert.equal(runtime.controller.isFrameLoopRunning(), false);
  runtime.dispose();
});

test("workbench hides event-trace jump when inactive, shows core.noCanvas notice and SwiftShader warning, restores focus, and handles Esc", async () => {
  resetEnv({withEventTrace: false, noCanvas: true, gpu: "Google SwiftShader"});
  const controller = new RuntimeController();
  const app = await RuntimeMonitorApp.open({tab: "canvas", moduleId: "mod-x"}, controller);

  // event-trace inactive -> jump button hidden.
  assert.equal(app.element.querySelector('[data-rm-action="open-event-trace"]'), null);

  // core.noCanvas banner and software renderer warning visible on canvas tab.
  const noCanvasBanner = app.element.querySelector('[data-rm-role="no-canvas-banner"]');
  assert.ok(noCanvasBanner);
  assert.match(noCanvasBanner.textContent, /noCanvas/);
  assert.ok(app.element.querySelector('[data-rm-role="software-renderer-warn"]'));

  // Esc clears non-empty search input without propagating; second Esc propagates.
  const search = app.element.querySelector('[data-rm-role="search"]');
  search.focus();
  search.value = "actor";
  search.dispatchEvent(new Event("input", {bubbles: true}));
  assert.equal(document.activeElement, search);

  const firstEsc = new KeyboardEvent("keydown", {key: "Escape", bubbles: true, cancelable: true});
  search.dispatchEvent(firstEsc);
  assert.equal(firstEsc.defaultPrevented, true);
  assert.equal(search.value, "");
  assert.equal(document.activeElement, search);

  const secondEsc = new KeyboardEvent("keydown", {key: "Escape", bubbles: true, cancelable: true});
  search.dispatchEvent(secondEsc);
  assert.equal(secondEsc.defaultPrevented, false);

  // Focus restoration via data-focus-key across re-render (e.g. toggle-contended on hooks tab).
  app.element.querySelector('[data-rm-tab="hooks"]').click();
  const contendedBtn = app.element.querySelector('[data-focus-key="toggle-contended"]');
  contendedBtn.focus();
  contendedBtn.click();
  assert.equal(document.activeElement?.dataset?.focusKey, "toggle-contended");

  await app.close();
  controller.dispose();
});

test("main.mjs registers client setting, non-restricted menu/keybinding, ready API, and optional sidebar-layout action", async () => {
  resetEnv({withEventTrace: false, withSidebarLayout: true});
  const MockHooks = createMockHooks();
  const runtime = bootstrapRuntimeMonitor({HooksObj: /** @type {any} */ (MockHooks), win: window});

  MockHooks.callAll("init");
  assert.equal(game.settings.registered.length, 1);
  assert.equal(game.settings.registered[0].key, "defaultSampleSeconds");
  assert.equal(game.settings.registered[0].data.scope, "client");
  assert.equal(game.settings.menus.length, 1);
  assert.equal(game.settings.menus[0].key, "workbench");
  assert.equal(game.settings.menus[0].data.restricted, false);
  assert.equal(game.keybindings.registered.length, 1);
  assert.equal(game.keybindings.registered[0].key, "open");
  assert.equal(game.keybindings.registered[0].data.restricted, false);

  MockHooks.callAll("ready");
  const modApi = game.modules.get("runtime-monitor")?.api;
  assert.equal(typeof modApi?.open, "function");
  assert.equal(typeof modApi?.snapshot, "function");
  assert.equal(typeof modApi?.summary, "function");
  assert.equal(sidebarActions.length, 1);
  assert.equal(sidebarActions[0].id, "runtime-monitor.open");
  assert.equal(sidebarActions[0].visible, undefined);

  // Triggering sidebar action opens workbench.
  sidebarActions[0].onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(RuntimeMonitorApp.activeInstance?.rendered);
  await RuntimeMonitorApp.activeInstance.close();
  runtime.dispose();

  // Also test fallback when sidebar-layout is absent and libWrapper observer attaches on libWrapper.Ready.
  resetEnv({withEventTrace: false, withSidebarLayout: false});
  const MockHooks2 = createMockHooks();
  let lwSeq = 1;
  const mockLibWrapper = {
    is_fallback: false,
    register() { return lwSeq++; },
    unregister() {},
    unregister_all() {}
  };
  game.modules.set("lib-wrapper", {id: "lib-wrapper", active: true});
  const prevGlobalLw = /** @type {any} */ (globalThis).libWrapper;
  /** @type {any} */ (globalThis).libWrapper = mockLibWrapper;
  try {
    const runtime2 = bootstrapRuntimeMonitor({HooksObj: /** @type {any} */ (MockHooks2), win: window});
    MockHooks2.callAll("libWrapper.Ready");
    MockHooks2.callAll("init");
    mockLibWrapper.register("demo-mod", "Token.prototype._onClickLeft", () => {}, "WRAPPER");
    MockHooks2.callAll("ready");
    assert.equal(sidebarActions.length, 0);
    assert.equal(typeof game.modules.get("runtime-monitor")?.api?.open, "function");

    const app2 = await runtime2.api.open({tab: "hooks"});
    const hooksText = app2.element.querySelector('[data-rm-panel="hooks"]')?.textContent ?? "";
    assert.match(hooksText, /Token\.prototype\._onClickLeft/);
    assert.match(hooksText, /demo-mod/);
    await app2.close();
    runtime2.dispose();
  } finally {
    if (prevGlobalLw === undefined) delete (/** @type {any} */ (globalThis)).libWrapper;
    else (/** @type {any} */ (globalThis)).libWrapper = prevGlobalLw;
  }
});

test("workbench preserves body scroll on same-tab actions and live ticks, and resets on tab switch and search", async () => {
  resetEnv({withEventTrace: false, noCanvas: false});
  const controller = new RuntimeController();
  const app = await RuntimeMonitorApp.open({tab: "hooks"}, controller);

  const body = app.element.querySelector(".rm-body");
  const panels = app.element.querySelector('[data-rm-role="panels"]');
  assert.ok(body && panels);

  let panelRebuilds = 0;
  const origReplace = panels.replaceChildren.bind(panels);
  panels.replaceChildren = (...nodes) => {
    panelRebuilds += 1;
    body.scrollTop = 0;
    return origReplace(...nodes);
  };

  // Same-tab toggle-contended preserves .rm-body.scrollTop
  body.scrollTop = 250;
  app.element.querySelector('[data-rm-action="toggle-contended"]').click();
  assert.equal(body.scrollTop, 250);

  // Switching tab resets .rm-body.scrollTop to top
  app.element.querySelector('[data-rm-tab="assets"]').click();
  assert.equal(body.scrollTop, 0);

  // Asset kind filter preserves .rm-body.scrollTop
  body.scrollTop = 250;
  app.element.querySelector('[data-rm-action="filter-asset-kind"][data-rm-asset-kind="audio"]').click();
  assert.equal(body.scrollTop, 250);

  // Canvas refresh preserves .rm-body.scrollTop
  app.element.querySelector('[data-rm-tab="canvas"]').click();
  assert.equal(body.scrollTop, 0);
  body.scrollTop = 250;
  app.element.querySelector('[data-rm-action="refresh-canvas"]').click();
  assert.equal(body.scrollTop, 250);

  // Live refresh tick preserves .rm-body.scrollTop
  const rebuildsBeforeTick = panelRebuilds;
  await new Promise(resolve => setTimeout(resolve, 560));
  assert.ok(panelRebuilds > rebuildsBeforeTick);
  assert.equal(body.scrollTop, 250);

  // Typing in search resets .rm-body.scrollTop to top
  const search = app.element.querySelector('[data-rm-role="search"]');
  search.value = "scene";
  search.dispatchEvent(new Event("input", {bubbles: true}));
  assert.equal(body.scrollTop, 0);

  await app.close();
  controller.dispose();
});
