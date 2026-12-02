// @ts-check
import {
  ASSET_KINDS,
  MODULE_ID,
  MONITOR_TABS,
  PERFORMANCE_MODE_LABELS,
  UI_REFRESH_MS
} from "./constants.mjs";
import {normalizeFocusTarget} from "./snapshot.mjs";

/** @typedef {import('../../types/api.d.ts').MonitorTab} MonitorTab */
/** @typedef {import('../../types/api.d.ts').MonitorFocusTarget} MonitorFocusTarget */
/** @typedef {import('../../types/api.d.ts').HookGroupSummary} HookGroupSummary */
/** @typedef {import('../../types/api.d.ts').WaterfallRun} WaterfallRun */
/** @typedef {import('../../types/api.d.ts').CanvasLoadSummary} CanvasLoadSummary */
/** @typedef {import('./controller.mjs').RuntimeController} RuntimeController */

/** @type {RuntimeController | null} */
let defaultController = null;
/** @type {RuntimeMonitorApp | null} */
let activeApp = null;

/**
 * Localize a full `RUNTIMEMONITOR.*` key with fallback.
 * @param {string} key
 * @returns {string}
 */
function l(key) {
  const i18n = typeof game !== "undefined" ? game?.i18n : undefined;
  if (typeof i18n?.localize === "function") {
    return i18n.localize(key);
  }
  return key;
}

/**
 * Format a full `RUNTIMEMONITOR.*` key with substitution parameters.
 * @param {string} key
 * @param {Record<string, unknown>} [data]
 * @returns {string}
 */
function t(key, data = {}) {
  const i18n = typeof game !== "undefined" ? game?.i18n : undefined;
  if (typeof i18n?.format === "function") {
    /** @type {Record<string, string>} */
    const stringData = {};
    for (const [k, v] of Object.entries(data)) {
      stringData[k] = String(v ?? "");
    }
    return i18n.format(key, stringData);
  }
  return key;
}

/**
 * Escape a CSS attribute selector value safely in both browser and jsdom.
 * @param {string} value
 * @returns {string}
 */
function cssEscape(value) {
  if (typeof globalThis.CSS?.escape === "function") {
    return globalThis.CSS.escape(value);
  }
  return String(value).replace(/[^a-zA-Z0-9_-]/g, ch => `\\${ch}`);
}

/**
 * Create an HTML element with optional class name and plain text content.
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {string} [className]
 * @param {string | number | null} [text]
 * @returns {HTMLElementTagNameMap[K]}
 */
function el(tag, className = "", text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
}

/**
 * Create an icon element.
 * @param {string} className
 * @returns {HTMLElement}
 */
function icon(className) {
  const node = document.createElement("i");
  node.className = className;
  node.setAttribute("aria-hidden", "true");
  return node;
}

/**
 * Create a module-owned button using `data-rm-action` (avoiding ApplicationV2 `[data-action]` collisions).
 * @param {object} opts
 * @param {string} [opts.action]
 * @param {string} [opts.label]
 * @param {string} [opts.iconClass]
 * @param {string} [opts.className]
 * @param {string} [opts.focusKey]
 * @param {string} [opts.tooltip]
 * @param {boolean | null} [opts.pressed]
 * @returns {HTMLButtonElement}
 */
function rmButton({
  action = "",
  label = "",
  iconClass = "",
  className = "rm-btn",
  focusKey = "",
  tooltip = "",
  pressed = null
} = {}) {
  const btn = document.createElement("button");
  btn.type = "button";
  if (className) btn.className = className;
  if (action) btn.dataset.rmAction = action;
  if (focusKey) btn.dataset.focusKey = focusKey;
  if (tooltip) {
    btn.title = tooltip;
    btn.setAttribute("aria-label", tooltip);
  }
  if (pressed !== null) btn.setAttribute("aria-pressed", String(pressed));
  if (iconClass) btn.append(icon(iconClass));
  if (label) btn.append(el("span", "", label));
  return btn;
}

/**
 * Format duration in ms concisely.
 * @param {number | null | undefined} ms
 * @returns {string}
 */
function fmtMs(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${ms.toFixed(1)} ms`;
}

/**
 * Format byte count into human-readable B/KB/MB units.
 * @param {number | null | undefined} bytes
 * @returns {string}
 */
function fmtBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Format timestamp (epoch ms) into HH:MM:SS.
 * @param {number} ts
 * @returns {string}
 */
function fmtTime(ts) {
  if (!Number.isFinite(ts)) return "—";
  try {
    return new Date(ts).toISOString().slice(11, 19);
  } catch {
    return "—";
  }
}

const BaseApplicationV2 = /** @type {typeof foundry.applications.api.ApplicationV2} */ (
  typeof foundry !== "undefined" && foundry?.applications?.api?.ApplicationV2
    ? foundry.applications.api.ApplicationV2
    : class {}
);

/**
 * Local runtime diagnostics workbench (`ApplicationV2`, zero Handlebars).
 */
export class RuntimeMonitorApp extends BaseApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "runtime-monitor-workbench",
    tag: "div",
    classes: ["runtime-monitor-app"],
    window: {
      title: "RUNTIMEMONITOR.Title",
      icon: "fa-solid fa-gauge-high",
      resizable: true,
      minimizable: false,
      contentClasses: ["runtime-monitor-content"]
    },
    position: {
      width: 760,
      height: 580
    }
  };

  /**
   * Register the default runtime controller used when Foundry's `registerMenu`
   * instantiates `RuntimeMonitorApp` with no arguments.
   * @param {RuntimeController} controller
   */
  static setDefaultController(controller) {
    defaultController = controller;
  }

  /**
   * Open or focus the singleton workbench window with optional focus criteria.
   * @param {MonitorFocusTarget | null} [focus]
   * @param {RuntimeController} [controller]
   * @returns {Promise<RuntimeMonitorApp>}
   */
  static async open(focus = null, controller) {
    const ctrl = controller ?? defaultController;
    if (!ctrl) {
      throw new Error("RuntimeMonitorApp requires a RuntimeController");
    }

    if (activeApp && activeApp.rendered) {
      activeApp.applyFocus(focus);
      activeApp.bringToFront?.();
      return activeApp;
    }

    const app = activeApp ?? new RuntimeMonitorApp({controller: ctrl, focus});
    if (focus) app.applyFocus(focus, {rerender: false});
    activeApp = app;
    await app.render({force: true});
    return app;
  }

  /** @returns {RuntimeMonitorApp | null} */
  static get activeInstance() {
    return activeApp;
  }

  /** @type {RuntimeController} */
  #controller;
  /** @type {{ tab: MonitorTab; query: string; moduleId: string | null; hookName: string | null; contendedOnly: boolean; assetKind: string; selectedSceneId: string | null; exportNotice: string }} */
  #state;
  /** @type {Record<string, HTMLElement> | null} */
  #els = null;
  /** @type {(() => void) | null} */
  #unsubscribe = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  #refreshInterval = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  #refreshTimer = null;
  /** @type {((event: KeyboardEvent) => void) | null} */
  #boundKeydown = null;
  #lastLiveRenderAt = 0;

  /**
   * @param {Record<string, unknown>} [options]
   */
  constructor(options = {}) {
    super(options);
    const ctrl = /** @type {RuntimeController | undefined} */ (options.controller) ?? defaultController;
    if (!ctrl) {
      throw new Error("RuntimeMonitorApp initialized without RuntimeController");
    }
    this.#controller = ctrl;
    const focus = normalizeFocusTarget(/** @type {MonitorFocusTarget | undefined} */ (options.focus));
    this.#state = {
      tab: focus.tab,
      query: "",
      moduleId: focus.moduleId,
      hookName: focus.hookName,
      contendedOnly: false,
      assetKind: "all",
      selectedSceneId: null,
      exportNotice: ""
    };
  }

  /**
   * Apply a new external or internal focus target and refresh the workbench.
   * @param {MonitorFocusTarget | null | undefined} focus
   * @param {object} [options]
   * @param {boolean} [options.rerender]
   */
  applyFocus(focus, {rerender = true} = {}) {
    if (!focus) return;
    const prevTab = this.#state.tab;
    const prevModuleId = this.#state.moduleId;
    const prevHookName = this.#state.hookName;
    const normalized = normalizeFocusTarget(focus);
    this.#state.tab = normalized.tab;
    if (normalized.moduleId !== null || "moduleId" in focus) {
      this.#state.moduleId = normalized.moduleId;
    }
    if (normalized.hookName !== null || "hookName" in focus) {
      this.#state.hookName = normalized.hookName;
    }
    if (this.#state.tab === "canvas" && !this.#controller.getLastCanvasLoad()) {
      this.#controller.refreshCanvasLoad();
    }
    const targetChanged =
      this.#state.tab !== prevTab
      || this.#state.moduleId !== prevModuleId
      || this.#state.hookName !== prevHookName;
    if (rerender && this.rendered && this.#els) {
      this.#renderAll({resetScroll: targetChanged});
    }
  }

  /**
   * @override
   * @param {Record<string, unknown>} _context
   * @param {Record<string, unknown>} _options
   */
  async _renderHTML(_context, _options) {
    const shell = el("div", "rm-shell");
    shell.append(
      this.#buildTopBar(),
      this.#buildTabBar(),
      this.#buildBody()
    );
    this.#els = this.#collect(shell);
    return shell;
  }

  /**
   * @override
   * @param {HTMLElement} result
   * @param {HTMLElement} content
   * @param {Record<string, unknown>} _options
   */
  _replaceHTML(result, content, _options) {
    content.replaceChildren(result);
  }

  /**
   * @override
   * @param {Record<string, unknown>} context
   * @param {Record<string, unknown>} options
   */
  async _onRender(context, options) {
    await super._onRender(context, options);
    if (activeApp && activeApp !== this && activeApp.rendered) {
      activeApp.close({animate: false}).catch(() => {});
    }
    activeApp = this;
    if (this.element) {
      this.#els = this.#collect(this.element);
    }
    this.#attachEvents();
    this.#controller.setWorkbenchOpen(true);

    if (this.#state.tab === "canvas" && !this.#controller.getLastCanvasLoad()) {
      this.#controller.refreshCanvasLoad();
    }

    this.#renderAll();

    if (!this.#unsubscribe) {
      this.#unsubscribe = this.#controller.subscribe(() => this.#scheduleRefresh());
    }
    if (this.#refreshInterval === null) {
      this.#refreshInterval = globalThis.setInterval(() => {
        this.#scheduleRefresh();
      }, UI_REFRESH_MS);
    }
  }

  /**
   * @override
   * @param {Record<string, unknown>} options
   */
  _onClose(options) {
    super._onClose(options);
    if (this.#refreshInterval !== null) {
      globalThis.clearInterval(this.#refreshInterval);
      this.#refreshInterval = null;
    }
    if (this.#refreshTimer !== null) {
      globalThis.clearTimeout(this.#refreshTimer);
      this.#refreshTimer = null;
    }
    if (this.#unsubscribe) {
      this.#unsubscribe();
      this.#unsubscribe = null;
    }
    if (this.#boundKeydown) {
      document.removeEventListener("keydown", this.#boundKeydown, true);
      this.#boundKeydown = null;
    }
    this.#controller.setWorkbenchOpen(false);
    if (activeApp === this) activeApp = null;
  }

  #buildTopBar() {
    const bar = el("header", "rm-topbar");

    const status = el("div", "rm-health");
    status.dataset.rmRole = "health";
    status.setAttribute("aria-live", "polite");
    const dot = el("span", "rm-health__dot");
    const statusText = el("span", "rm-health__text");
    status.append(dot, statusText);

    const searchWrap = el("label", "rm-search");
    searchWrap.append(icon("fa-solid fa-magnifying-glass"));
    const searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.autocomplete = "off";
    searchInput.spellcheck = false;
    searchInput.placeholder = l("RUNTIMEMONITOR.Filter.SearchPlaceholder");
    searchInput.setAttribute("aria-label", l("RUNTIMEMONITOR.Filter.SearchLabel"));
    searchInput.dataset.rmRole = "search";
    searchInput.dataset.focusKey = "search";
    searchInput.value = this.#state.query;
    const clearBtn = rmButton({
      action: "clear-search",
      iconClass: "fa-solid fa-xmark",
      className: "rm-icon-btn rm-search__clear",
      focusKey: "clear-search",
      tooltip: l("RUNTIMEMONITOR.Filter.ClearSearch")
    });
    clearBtn.hidden = !this.#state.query;
    searchWrap.append(searchInput, clearBtn);

    const chips = el("div", "rm-chips");
    chips.dataset.rmRole = "chips";

    const actions = el("div", "rm-topbar__actions");
    actions.dataset.rmRole = "top-actions";

    bar.append(status, searchWrap, chips, actions);
    return bar;
  }

  #buildTabBar() {
    const nav = el("nav", "rm-tabs");
    nav.setAttribute("role", "tablist");
    nav.setAttribute("aria-label", l("RUNTIMEMONITOR.Tabs.AriaLabel"));

    for (const tab of MONITOR_TABS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "rm-tab";
      btn.setAttribute("role", "tab");
      btn.dataset.rmTab = tab;
      btn.dataset.focusKey = `tab-${tab}`;
      btn.setAttribute("aria-selected", String(this.#state.tab === tab));
      btn.textContent = l(`RUNTIMEMONITOR.Tab.${tab}`);
      nav.append(btn);
    }
    return nav;
  }

  #buildBody() {
    const main = el("main", "rm-body");
    const notice = el("div", "rm-notice");
    notice.dataset.rmRole = "notice";
    notice.hidden = true;

    const panelWrap = el("div", "rm-panels");
    panelWrap.dataset.rmRole = "panels";

    main.append(notice, panelWrap);
    return main;
  }

  /**
   * @param {HTMLElement} root
   * @returns {Record<string, HTMLElement>}
   */
  #collect(root) {
    const shell = /** @type {HTMLElement} */ (root.querySelector(".rm-shell") ?? root);
    return {
      shell,
      health: /** @type {HTMLElement} */ (shell.querySelector('[data-rm-role="health"]')),
      search: /** @type {HTMLInputElement} */ (shell.querySelector('[data-rm-role="search"]')),
      clearSearch: /** @type {HTMLElement} */ (shell.querySelector('[data-rm-action="clear-search"]')),
      chips: /** @type {HTMLElement} */ (shell.querySelector('[data-rm-role="chips"]')),
      topActions: /** @type {HTMLElement} */ (shell.querySelector('[data-rm-role="top-actions"]')),
      tabs: /** @type {HTMLElement} */ (shell.querySelector(".rm-tabs")),
      body: /** @type {HTMLElement} */ (shell.querySelector(".rm-body")),
      notice: /** @type {HTMLElement} */ (shell.querySelector('[data-rm-role="notice"]')),
      panels: /** @type {HTMLElement} */ (shell.querySelector('[data-rm-role="panels"]'))
    };
  }

  #attachEvents() {
    const els = this.#els;
    if (!els) return;
    if (els.shell.dataset.rmBound === "true") return;
    els.shell.dataset.rmBound = "true";

    const search = /** @type {HTMLInputElement} */ (els.search);
    search.addEventListener("input", () => {
      this.#state.query = search.value;
      els.clearSearch.hidden = !this.#state.query;
      this.#renderPanelsPreservingFocus({resetScroll: true});
    });

    els.shell.addEventListener("click", event => {
      const target = /** @type {HTMLElement | null} */ (event.target);
      if (!target) return;

      const tabBtn = /** @type {HTMLElement | null} */ (target.closest("[data-rm-tab]"));
      if (tabBtn && tabBtn.dataset.rmTab) {
        event.preventDefault();
        event.stopPropagation();
        this.#switchTab(/** @type {MonitorTab} */ (tabBtn.dataset.rmTab));
        return;
      }

      const actionBtn = /** @type {HTMLElement | null} */ (target.closest("[data-rm-action]"));
      if (!actionBtn || !actionBtn.dataset.rmAction) return;
      event.preventDefault();
      event.stopPropagation();
      this.#handleAction(actionBtn.dataset.rmAction, actionBtn);
    });

    if (this.#boundKeydown) {
      document.removeEventListener("keydown", this.#boundKeydown, true);
    }
    this.#boundKeydown = event => this.#onDocumentKeydown(event);
    document.addEventListener("keydown", this.#boundKeydown, true);
  }

  /**
   * @param {KeyboardEvent} event
   */
  #onDocumentKeydown(event) {
    if (event.key !== "Escape") return;
    if (!this.element || !this.#els) return;
    const active = document.activeElement;
    if (!active || !this.element.contains(active)) return;

    if (active === this.#els.search && this.#state.query) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      this.#state.query = "";
      (/** @type {HTMLInputElement} */ (this.#els.search)).value = "";
      this.#els.clearSearch.hidden = true;
      this.#renderPanelsPreservingFocus({resetScroll: true});
    }
  }

  /**
   * @param {MonitorTab} tab
   */
  #switchTab(tab) {
    if (!MONITOR_TABS.includes(tab)) return;
    const changed = this.#state.tab !== tab;
    this.#state.tab = tab;
    if (tab === "canvas" && !this.#controller.getLastCanvasLoad()) {
      this.#controller.refreshCanvasLoad();
    }
    this.#renderAll({resetScroll: changed});
  }

  /**
   * @param {string} action
   * @param {HTMLElement} sourceEl
   */
  #handleAction(action, sourceEl) {
    switch (action) {
      case "clear-search":
        this.#state.query = "";
        if (this.#els) {
          (/** @type {HTMLInputElement} */ (this.#els.search)).value = "";
          this.#els.clearSearch.hidden = true;
        }
        this.#renderPanelsPreservingFocus({resetScroll: true});
        this.#els?.search?.focus({preventScroll: true});
        break;
      case "clear-module":
        this.#state.moduleId = null;
        this.#renderAll({resetScroll: true});
        break;
      case "clear-hook":
        this.#state.hookName = null;
        this.#renderAll({resetScroll: true});
        break;
      case "focus-module": {
        const modId = sourceEl.dataset.rmModule;
        if (modId) {
          this.#state.moduleId = modId;
          this.#state.tab = "hooks";
          this.#renderAll({resetScroll: true});
        }
        break;
      }
      case "focus-hook": {
        const hookName = sourceEl.dataset.rmHook;
        if (hookName) {
          this.#state.hookName = hookName;
          this.#state.tab = "hooks";
          this.#renderAll({resetScroll: true});
        }
        break;
      }
      case "select-scene":
        this.#state.selectedSceneId = sourceEl.dataset.rmScene || null;
        this.#renderPanelsPreservingFocus();
        break;
      case "toggle-contended":
        this.#state.contendedOnly = !this.#state.contendedOnly;
        this.#renderPanelsPreservingFocus();
        break;
      case "filter-asset-kind":
        this.#state.assetKind = sourceEl.dataset.rmAssetKind || "all";
        this.#renderPanelsPreservingFocus();
        break;
      case "refresh-canvas":
        this.#controller.refreshCanvasLoad();
        this.#renderAll();
        break;
      case "start-sample-15":
        this.#controller.startSampling(15_000);
        this.#renderAll();
        break;
      case "start-sample-30":
        this.#controller.startSampling(30_000);
        this.#renderAll();
        break;
      case "stop-sample":
        this.#controller.stopSampling();
        this.#renderAll();
        break;
      case "export-snapshot": {
        const result = this.#controller.exportSnapshot();
        if (result.downloaded) {
          this.#state.exportNotice = t("RUNTIMEMONITOR.Export.Downloaded", {filename: result.filename});
          this.#controller.env.notifyInfo(this.#state.exportNotice);
        } else {
          this.#copyText(result.json);
          this.#state.exportNotice = t("RUNTIMEMONITOR.Export.Fallback", {filename: result.filename});
        }
        this.#renderAll();
        break;
      }
      case "copy-asset-url": {
        const url = sourceEl.dataset.rmUrl || "";
        if (url) {
          this.#copyText(url);
          this.#state.exportNotice = t("RUNTIMEMONITOR.Assets.Copied", {url});
          this.#renderNotice();
        }
        break;
      }
      case "open-event-trace": {
        const modId = sourceEl.dataset.rmModule || this.#state.moduleId || this.#topErrorModuleId();
        this.#controller.openPeer("event-trace", modId ? {moduleId: modId} : {kind: "error"});
        break;
      }
    }
  }

  /** @param {string} text */
  #copyText(text) {
    try {
      if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
        void navigator.clipboard.writeText(text).catch(() => {});
      }
    } catch {
      // Clipboard may be blocked in non-secure contexts or jsdom.
    }
  }

  /** @returns {string | null} */
  #topErrorModuleId() {
    const errs = this.#controller.getModuleErrors();
    let bestId = null;
    let bestCount = 0;
    for (const [id, count] of Object.entries(errs)) {
      if (id !== "unknown" && count > bestCount) {
        bestId = id;
        bestCount = count;
      }
    }
    return bestId;
  }

  #scheduleRefresh() {
    if (!this.rendered || !this.#els) return;
    const now = Date.now();
    const elapsed = now - this.#lastLiveRenderAt;
    if (elapsed >= UI_REFRESH_MS) {
      this.#lastLiveRenderAt = now;
      this.#renderLivePreservingFocus();
      return;
    }
    if (this.#refreshTimer !== null) return;
    this.#refreshTimer = globalThis.setTimeout(() => {
      this.#refreshTimer = null;
      if (!this.rendered || !this.#els) return;
      this.#lastLiveRenderAt = Date.now();
      this.#renderLivePreservingFocus();
    }, Math.max(16, UI_REFRESH_MS - elapsed));
  }

  /**
   * Capture current focused `[data-focus-key]` and input caret state, execute `renderFn`,
   * then restore focus onto the matching `[data-focus-key]` element if focus moved or was detached.
   * @param {() => void} renderFn
   */
  #withFocusPreserved(renderFn) {
    const root = this.element;
    const active = document.activeElement;
    let focusKey = null;
    let selStart = null;
    let selEnd = null;
    if (root && active && root.contains(active)) {
      const keyed = /** @type {HTMLElement | null} */ (active.closest("[data-focus-key]"));
      focusKey = keyed?.dataset.focusKey ?? null;
      if (active.tagName === "INPUT" || active.tagName === "TEXTAREA") {
        const inputEl = /** @type {HTMLInputElement | HTMLTextAreaElement} */ (active);
        selStart = inputEl.selectionStart;
        selEnd = inputEl.selectionEnd;
      }
    }

    renderFn();

    if (root && focusKey) {
      const next = /** @type {HTMLElement | null} */ (root.querySelector(`[data-focus-key="${cssEscape(focusKey)}"]`));
      if (next && document.activeElement !== next) {
        next.focus({preventScroll: true});
        if (
          (next.tagName === "INPUT" || next.tagName === "TEXTAREA")
          && selStart !== null
          && selEnd !== null
        ) {
          try {
            (/** @type {HTMLInputElement | HTMLTextAreaElement} */ (next)).setSelectionRange(selStart, selEnd);
          } catch {
            // Input type `search` may disallow selection range in some browsers.
          }
        }
      }
    }
  }

  /** @param {{ resetScroll?: boolean }} [options] */
  #renderAll({resetScroll = false} = {}) {
    if (!this.#els) return;
    this.#withFocusPreserved(() => {
      this.#renderTopBar();
      this.#renderTabs();
      this.#renderNotice();
      this.#renderPanels({resetScroll});
    });
  }

  #renderLivePreservingFocus() {
    if (!this.#els) return;
    this.#withFocusPreserved(() => {
      this.#renderTopBar();
      this.#renderPanels();
    });
  }

  /** @param {{ resetScroll?: boolean }} [options] */
  #renderPanelsPreservingFocus({resetScroll = false} = {}) {
    if (!this.#els) return;
    this.#withFocusPreserved(() => {
      this.#renderPanels({resetScroll});
    });
  }

  #renderTopBar() {
    const els = this.#els;
    if (!els) return;
    const summary = this.#controller.summary();

    els.health.dataset.status = summary.status;
    const dot = els.health.querySelector(".rm-health__dot");
    const text = els.health.querySelector(".rm-health__text");
    if (dot) dot.className = `rm-health__dot rm-health__dot--${summary.status}`;
    if (text) {
      const statusLabel = summary.status === "warn"
        ? l("RUNTIMEMONITOR.Status.Warn")
        : l("RUNTIMEMONITOR.Status.Ok");
      let fpsPart;
      if (summary.capStatus === "no-canvas") {
        fpsPart = l("RUNTIMEMONITOR.CapStatus.no-canvas");
      } else if (summary.capStatus === "idle") {
        fpsPart = "-- FPS";
      } else {
        fpsPart = `${summary.fpsAvg} FPS`;
      }
      const parts = [statusLabel, fpsPart];
      if (summary.latencyMs !== null) {
        parts.push(`${summary.latencyMs}ms`);
      }
      parts.push(t("RUNTIMEMONITOR.Status.BootReady", {ms: fmtMs(summary.readyMs)}));
      text.textContent = parts.join(" · ");
    }

    const search = /** @type {HTMLInputElement} */ (els.search);
    if (search.value !== this.#state.query) search.value = this.#state.query;
    els.clearSearch.hidden = !this.#state.query;

    /** @type {HTMLElement[]} */
    const chipNodes = [];
    if (this.#state.moduleId) {
      const chip = el("span", "rm-chip");
      chip.append(el("span", "", t("RUNTIMEMONITOR.Filter.ModuleChip", {moduleId: this.#state.moduleId})));
      chip.append(rmButton({
        action: "clear-module",
        iconClass: "fa-solid fa-xmark",
        className: "rm-chip__clear",
        focusKey: "clear-module",
        tooltip: l("RUNTIMEMONITOR.Filter.ClearModule")
      }));
      chipNodes.push(chip);
    }
    if (this.#state.hookName) {
      const chip = el("span", "rm-chip");
      chip.append(el("span", "", t("RUNTIMEMONITOR.Filter.HookChip", {hookName: this.#state.hookName})));
      chip.append(rmButton({
        action: "clear-hook",
        iconClass: "fa-solid fa-xmark",
        className: "rm-chip__clear",
        focusKey: "clear-hook",
        tooltip: l("RUNTIMEMONITOR.Filter.ClearHook")
      }));
      chipNodes.push(chip);
    }
    els.chips.replaceChildren(...chipNodes);

    /** @type {HTMLElement[]} */
    const actionNodes = [];
    const hasEventTrace = this.#controller.hasPeerOpener("event-trace");
    const showEventTraceJump = hasEventTrace && (Boolean(this.#state.moduleId) || summary.errorModuleCount > 0);
    if (showEventTraceJump) {
      actionNodes.push(rmButton({
        action: "open-event-trace",
        label: l("RUNTIMEMONITOR.Peer.OpenEventTrace"),
        iconClass: "fa-solid fa-arrow-up-right-from-square",
        className: "rm-btn rm-btn--peer",
        focusKey: "open-event-trace"
      }));
    }

    const samplerState = this.#controller.sampler.getState();
    if (samplerState.state === "sampling") {
      const sec = (samplerState.remainingMs / 1000).toFixed(1);
      const badge = el("span", "rm-countdown", t("RUNTIMEMONITOR.Sampler.Countdown", {seconds: sec}));
      badge.dataset.rmRole = "sample-countdown";
      actionNodes.push(badge);
      actionNodes.push(rmButton({
        action: "stop-sample",
        label: l("RUNTIMEMONITOR.Sampler.Stop"),
        iconClass: "fa-solid fa-stop",
        className: "rm-btn rm-btn--danger",
        focusKey: "stop-sample"
      }));
    } else {
      actionNodes.push(rmButton({
        action: "start-sample-15",
        label: l("RUNTIMEMONITOR.Sampler.Start15"),
        iconClass: "fa-solid fa-stopwatch",
        className: "rm-btn rm-btn--accent",
        focusKey: "sample-15"
      }));
      actionNodes.push(rmButton({
        action: "start-sample-30",
        label: l("RUNTIMEMONITOR.Sampler.Start30"),
        iconClass: "fa-solid fa-stopwatch",
        className: "rm-btn",
        focusKey: "sample-30"
      }));
    }

    actionNodes.push(rmButton({
      action: "export-snapshot",
      label: l("RUNTIMEMONITOR.Export.Button"),
      iconClass: "fa-solid fa-download",
      className: "rm-btn",
      focusKey: "export-snapshot"
    }));

    els.topActions.replaceChildren(...actionNodes);
  }

  #renderTabs() {
    const els = this.#els;
    if (!els) return;
    for (const child of els.tabs.querySelectorAll("[data-rm-tab]")) {
      const tab = /** @type {HTMLElement} */ (child).dataset.rmTab;
      const selected = tab === this.#state.tab;
      child.setAttribute("aria-selected", String(selected));
      child.classList.toggle("is-active", selected);
    }
  }

  #renderNotice() {
    const notice = this.#els?.notice;
    if (!notice) return;
    if (!this.#state.exportNotice) {
      notice.hidden = true;
      notice.textContent = "";
      return;
    }
    notice.hidden = false;
    notice.textContent = this.#state.exportNotice;
  }

  /** @param {{ resetScroll?: boolean }} [options] */
  #renderPanels({resetScroll = false} = {}) {
    const panels = this.#els?.panels;
    const body = this.#els?.body;
    if (!panels) return;
    const prevScrollTop = resetScroll || !body ? 0 : body.scrollTop;

    const panel = el("section", `rm-panel rm-panel--${this.#state.tab}`);
    panel.setAttribute("role", "tabpanel");
    panel.dataset.rmPanel = this.#state.tab;

    switch (this.#state.tab) {
      case "startup":
        this.#buildStartupPanel(panel);
        break;
      case "hooks":
        this.#buildHooksPanel(panel);
        break;
      case "canvas":
        this.#buildCanvasPanel(panel);
        break;
      case "socket":
        this.#buildSocketPanel(panel);
        break;
      case "assets":
        this.#buildAssetsPanel(panel);
        break;
      case "sampler":
        this.#buildSamplerPanel(panel);
        break;
    }

    panels.replaceChildren(panel);
    if (body) body.scrollTop = prevScrollTop;
  }

  /** @param {HTMLElement} panel */
  #buildStartupPanel(panel) {
    const boot = this.#controller.waterfall.getBoot();
    const scenes = this.#controller.waterfall.getScenes();
    const q = this.#state.query.trim().toLowerCase();

    const bootSection = el("section", "rm-card");
    const bootTitle = el("h3", "rm-card__title", l("RUNTIMEMONITOR.Startup.BootTitle"));
    bootSection.append(bootTitle);

    if (boot) {
      bootSection.append(this.#buildWaterfallRunBlock(boot));
    } else {
      bootSection.append(el("p", "rm-empty", l("RUNTIMEMONITOR.Startup.Empty")));
    }
    panel.append(bootSection);

    const sceneSection = el("section", "rm-card");
    sceneSection.append(el("h3", "rm-card__title", t("RUNTIMEMONITOR.Startup.ScenesTitle", {count: scenes.length})));
    if (!scenes.length) {
      sceneSection.append(el("p", "rm-empty", l("RUNTIMEMONITOR.Startup.NoScenes")));
    } else {
      const selector = el("div", "rm-scene-pills");
      const ordered = [...scenes].reverse();
      const selected = ordered.find(s => s.id === this.#state.selectedSceneId) ?? ordered[0];
      for (const run of ordered) {
        const btn = rmButton({
          action: "select-scene",
          label: `${run.sceneName || run.sceneId || run.id} (${fmtMs(run.totalMs)})`,
          className: `rm-pill ${run.id === selected.id ? "is-active" : ""}`,
          focusKey: `scene-${run.id}`,
          pressed: run.id === selected.id
        });
        btn.dataset.rmScene = run.id;
        selector.append(btn);
      }
      sceneSection.append(selector, this.#buildWaterfallRunBlock(selected));
    }
    panel.append(sceneSection);

    const activeRun = (this.#state.selectedSceneId
      ? scenes.find(s => s.id === this.#state.selectedSceneId)
      : null) ?? boot;
    const modSection = el("section", "rm-card");
    modSection.append(
      el("h3", "rm-card__title", l("RUNTIMEMONITOR.Startup.ModuleHooksTitle")),
      el("p", "rm-muted", l("RUNTIMEMONITOR.Hooks.SyncTimingNote"))
    );
    const moduleHooks = (activeRun?.moduleHooks ?? []).filter(item => {
      if (this.#state.moduleId && item.moduleId !== this.#state.moduleId) return false;
      if (q && !item.moduleId.toLowerCase().includes(q)) return false;
      return true;
    });

    if (!moduleHooks.length) {
      modSection.append(el("p", "rm-empty", l("RUNTIMEMONITOR.Startup.NoModuleHooks")));
    } else {
      const table = el("table", "rm-table");
      const thead = el("thead");
      const hrow = el("tr");
      hrow.append(
        el("th", "", l("RUNTIMEMONITOR.Col.Module")),
        el("th", "is-num", l("RUNTIMEMONITOR.Col.Calls")),
        el("th", "is-num", l("RUNTIMEMONITOR.Col.TotalMs")),
        el("th", "is-num", l("RUNTIMEMONITOR.Col.MaxMs")),
        el("th", "", l("RUNTIMEMONITOR.Col.Actions"))
      );
      thead.append(hrow);
      const tbody = el("tbody");
      const hasEventTrace = this.#controller.hasPeerOpener("event-trace");
      for (const stat of moduleHooks) {
        const tr = el("tr");
        const modCell = el("td", "rm-inline-cell");
        const modBtn = rmButton({
          action: "focus-module",
          label: stat.moduleId,
          className: "rm-link",
          focusKey: `startup-mod-${stat.moduleId}`
        });
        modBtn.dataset.rmModule = stat.moduleId;
        modCell.append(modBtn);
        if (stat.asyncCount > 0) {
          modCell.append(el("span", "rm-badge rm-badge--async", `${l("RUNTIMEMONITOR.Hooks.AsyncBadge")} ×${stat.asyncCount}`));
        }

        const actCell = el("td");
        if (hasEventTrace) {
          const jump = rmButton({
            action: "open-event-trace",
            label: l("RUNTIMEMONITOR.Peer.TraceShort"),
            iconClass: "fa-solid fa-arrow-up-right-from-square",
            className: "rm-btn rm-btn--xs",
            focusKey: `startup-trace-${stat.moduleId}`
          });
          jump.dataset.rmModule = stat.moduleId;
          actCell.append(jump);
        }

        tr.append(
          modCell,
          el("td", "is-num", stat.hookCount),
          el("td", "is-num", fmtMs(stat.totalMs)),
          el("td", "is-num", fmtMs(stat.maxMs)),
          actCell
        );
        tbody.append(tr);
      }
      table.append(thead, tbody);
      modSection.append(table);
    }
    panel.append(modSection);
  }

  /**
   * @param {WaterfallRun} run
   * @returns {HTMLElement}
   */
  #buildWaterfallRunBlock(run) {
    const wrap = el("div", "rm-waterfall");
    const meta = el(
      "div",
      "rm-waterfall__meta",
      t("RUNTIMEMONITOR.Startup.RunSummary", {
        total: fmtMs(run.totalMs),
        phases: run.phases.length
      })
    );
    wrap.append(meta);

    if (!run.phases.length) {
      wrap.append(el("p", "rm-empty", l("RUNTIMEMONITOR.Startup.NoPhases")));
      return wrap;
    }

    const totalSpan = Math.max(1, run.totalMs ?? Math.max(...run.phases.map(p => p.endMs ?? p.startMs), 1));
    const list = el("div", "rm-phase-list");
    for (const phase of run.phases) {
      const row = el("div", `rm-phase ${phase.concurrent ? "is-concurrent" : ""}`);
      const label = el("span", "rm-phase__name", l(`RUNTIMEMONITOR.Phase.${phase.name}`));
      if (phase.concurrent) {
        label.append(el("span", "rm-badge rm-badge--info", l("RUNTIMEMONITOR.Startup.Concurrent")));
      }

      const track = el("div", "rm-phase__track");
      const bar = el("div", "rm-phase__bar");
      const leftPct = Math.min(100, Math.max(0, (phase.startMs / totalSpan) * 100));
      const dur = phase.durationMs ?? Math.max(0, totalSpan - phase.startMs);
      const widthPct = Math.min(100 - leftPct, Math.max(2, (dur / totalSpan) * 100));
      bar.style.left = `${leftPct.toFixed(2)}%`;
      bar.style.width = `${widthPct.toFixed(2)}%`;
      track.append(bar);

      const timing = el("span", "rm-phase__time", `${fmtMs(phase.durationMs)} (+${fmtMs(phase.startMs)})`);
      row.append(label, track, timing);
      list.append(row);
    }
    wrap.append(list);
    return wrap;
  }

  /** @param {HTMLElement} panel */
  #buildHooksPanel(panel) {
    const allGroups = this.#controller.getHooksSummary();
    const wrappers = this.#controller.getWrapperSummary();
    const q = this.#state.query.trim().toLowerCase();

    const controls = el("div", "rm-subbar");
    controls.append(
      rmButton({
        action: "toggle-contended",
        label: l("RUNTIMEMONITOR.Hooks.ContendedOnly"),
        className: `rm-pill ${this.#state.contendedOnly ? "is-active" : ""}`,
        focusKey: "toggle-contended",
        pressed: this.#state.contendedOnly
      }),
      el(
        "span",
        "rm-subbar__stats",
        t("RUNTIMEMONITOR.Hooks.Summary", {
          groups: allGroups.length,
          contended: allGroups.filter(g => g.contended).length
        })
      )
    );
    panel.append(controls);

    const filteredGroups = this.#filterHookGroups(allGroups, q);
    const hooksCard = el("section", "rm-card");
    hooksCard.append(el("h3", "rm-card__title", l("RUNTIMEMONITOR.Hooks.ListTitle")));
    if (!filteredGroups.length) {
      hooksCard.append(el("p", "rm-empty", l("RUNTIMEMONITOR.Hooks.Empty")));
    } else {
      const list = el("div", "rm-hook-groups");
      for (const group of filteredGroups) {
        const groupEl = el("div", `rm-hook-group ${group.contended ? "is-contended" : ""}`);
        groupEl.dataset.rmHookGroup = group.hookName;

        const head = el("div", "rm-hook-group__head");
        const nameBtn = rmButton({
          action: "focus-hook",
          label: group.hookName,
          className: "rm-hook-group__name rm-link",
          focusKey: `hook-group-${group.hookName}`
        });
        nameBtn.dataset.rmHook = group.hookName;
        head.append(nameBtn);

        const badges = el("div", "rm-hook-group__meta");
        if (group.contended) {
          badges.append(el("span", "rm-badge rm-badge--warn", l("RUNTIMEMONITOR.Hooks.ContendedBadge")));
        }
        badges.append(
          el("span", "rm-badge", t("RUNTIMEMONITOR.Hooks.GroupCounts", {count: group.count, modules: group.moduleCount})),
          el("span", "rm-num", fmtMs(group.totalMs))
        );
        head.append(badges);

        const entriesWrap = el("div", "rm-hook-entries");
        for (const entry of group.entries) {
          const row = el("div", "rm-hook-entry");
          const modPart = entry.moduleId
            ? (() => {
              const btn = rmButton({
                action: "focus-module",
                label: entry.moduleId,
                className: "rm-link",
                focusKey: `hook-entry-mod-${group.hookName}-${entry.id}`
              });
              btn.dataset.rmModule = entry.moduleId;
              return btn;
            })()
            : el("span", "rm-muted", l(`RUNTIMEMONITOR.Attribution.${entry.attributionSource}`));

          const entryBadges = el("span", "rm-hook-entry__badges");
          if (entry.once) {
            entryBadges.append(el("span", "rm-badge", l("RUNTIMEMONITOR.Hooks.OnceBadge")));
          }
          if (entry.asyncCalls > 0) {
            entryBadges.append(el("span", "rm-badge rm-badge--async", l("RUNTIMEMONITOR.Hooks.AsyncBadge")));
          }

          row.append(
            el("span", "rm-hook-entry__order", `#${entry.order}`),
            modPart,
            el("span", "rm-hook-entry__fn", entry.fnName),
            entryBadges,
            el("span", `rm-badge rm-badge--${entry.attributionSource}`, l(`RUNTIMEMONITOR.Attribution.${entry.attributionSource}`)),
            el("span", "rm-num", `${entry.calls}×`),
            el("span", "rm-num", fmtMs(entry.totalMs))
          );
          entriesWrap.append(row);
        }
        groupEl.append(head, entriesWrap);
        list.append(groupEl);
      }
      hooksCard.append(list);
    }
    panel.append(hooksCard);

    const wrapperCard = el("section", "rm-card");
    wrapperCard.append(el("h3", "rm-card__title", l("RUNTIMEMONITOR.Wrappers.Title")));
    if (wrappers.state !== "ok") {
      wrapperCard.append(el("p", "rm-empty", l(`RUNTIMEMONITOR.WrapperState.${wrappers.state}`)));
    } else if (!wrappers.chains.length) {
      wrapperCard.append(el("p", "rm-empty", l("RUNTIMEMONITOR.Wrappers.NoChains")));
    } else {
      const chainList = el("div", "rm-wrapper-chains");
      for (const chain of wrappers.chains) {
        if (this.#state.contendedOnly && !chain.contended) continue;
        if (this.#state.moduleId && !chain.wrappers.some(w => w.moduleId === this.#state.moduleId)) continue;
        if (q && !chain.target.toLowerCase().includes(q) && !chain.wrappers.some(w => w.moduleId.toLowerCase().includes(q))) {
          continue;
        }
        const row = el("div", "rm-wrapper-chain");
        const head = el("div", "rm-wrapper-chain__head");
        head.append(el("strong", "", chain.target));
        if (chain.contended) head.append(el("span", "rm-badge rm-badge--warn", l("RUNTIMEMONITOR.Hooks.ContendedBadge")));
        const steps = el("div", "rm-wrapper-chain__steps");
        for (const w of chain.wrappers) {
          steps.append(el("span", "rm-badge", `${w.order}: ${w.moduleId} (${w.mode})`));
        }
        row.append(head, steps);
        chainList.append(row);
      }
      if (!chainList.children.length) {
        wrapperCard.append(el("p", "rm-empty", l("RUNTIMEMONITOR.Wrappers.NoMatch")));
      } else {
        wrapperCard.append(chainList);
      }
    }
    panel.append(wrapperCard);
  }

  /**
   * @param {HookGroupSummary[]} groups
   * @param {string} q
   * @returns {HookGroupSummary[]}
   */
  #filterHookGroups(groups, q) {
    /** @type {HookGroupSummary[]} */
    const out = [];
    for (const group of groups) {
      if (this.#state.contendedOnly && !group.contended) continue;
      if (this.#state.hookName && group.hookName !== this.#state.hookName) continue;

      let entries = group.entries;
      if (this.#state.moduleId) {
        entries = entries.filter(e => e.moduleId === this.#state.moduleId);
        if (!entries.length) continue;
      }
      if (q) {
        const hookMatches = group.hookName.toLowerCase().includes(q);
        if (!hookMatches) {
          entries = entries.filter(e => (
            (e.moduleId && e.moduleId.toLowerCase().includes(q))
            || e.fnName.toLowerCase().includes(q)
          ));
          if (!entries.length) continue;
        }
      }
      out.push({...group, entries});
    }
    return out;
  }

  /** @param {HTMLElement} panel */
  #buildCanvasPanel(panel) {
    const frames = this.#controller.getFrameSummary();
    const load = this.#controller.getLastCanvasLoad();
    const clientEnv = this.#controller.getClientEnvironment();

    const controls = el("div", "rm-subbar");
    controls.append(
      rmButton({
        action: "refresh-canvas",
        label: l("RUNTIMEMONITOR.Canvas.Refresh"),
        iconClass: "fa-solid fa-arrows-rotate",
        className: "rm-btn",
        focusKey: "refresh-canvas"
      }),
      el("span", `rm-badge rm-badge--cap-${frames.capStatus}`, l(`RUNTIMEMONITOR.CapStatus.${frames.capStatus}`))
    );
    panel.append(controls);

    if (frames.capStatus === "no-canvas" || load?.reason === "no-canvas") {
      const banner = el("div", "rm-banner rm-banner--info");
      banner.dataset.rmRole = "no-canvas-banner";
      banner.append(icon("fa-solid fa-circle-info"), el("span", "", l("RUNTIMEMONITOR.Canvas.NoCanvasNotice")));
      panel.append(banner);
    }

    const fpsCard = el("section", "rm-card");
    fpsCard.append(el("h3", "rm-card__title", l("RUNTIMEMONITOR.Canvas.FpsTitle")));
    const kpis = el("div", "rm-kpis");
    const capText = frames.capFps === 0 ? l("RUNTIMEMONITOR.Canvas.UncappedValue") : `${frames.capFps} FPS`;
    const isIdle = frames.capStatus === "idle";
    kpis.append(
      this.#kpi(l("RUNTIMEMONITOR.Canvas.FrameSource"), l(`RUNTIMEMONITOR.FrameSource.${frames.source}`)),
      this.#kpi(l("RUNTIMEMONITOR.Canvas.FpsAvg"), isIdle ? "—" : `${frames.fpsAvg}`),
      this.#kpi(l("RUNTIMEMONITOR.Canvas.FpsMin"), isIdle ? "—" : `${frames.fpsMin}`),
      this.#kpi(l("RUNTIMEMONITOR.Canvas.P95Frame"), isIdle ? "—" : fmtMs(frames.p95FrameMs)),
      this.#kpi(l("RUNTIMEMONITOR.Canvas.MaxFrame"), isIdle ? "—" : fmtMs(frames.maxFrameMs)),
      this.#kpi(l("RUNTIMEMONITOR.Canvas.DropSpikes"), isIdle ? "—" : `${frames.dropSpikes}`),
      this.#kpi(l("RUNTIMEMONITOR.Canvas.ConfiguredCap"), capText)
    );
    if (frames.source === "ticker" || frames.mainThreadMaxMs > 0) {
      kpis.append(
        this.#kpi(l("RUNTIMEMONITOR.Canvas.MainThreadP95"), fmtMs(frames.mainThreadP95Ms)),
        this.#kpi(l("RUNTIMEMONITOR.Canvas.MainThreadMax"), fmtMs(frames.mainThreadMaxMs))
      );
    }
    fpsCard.append(kpis);
    panel.append(fpsCard);

    const loadCard = el("section", "rm-card");
    loadCard.append(el("h3", "rm-card__title", l("RUNTIMEMONITOR.Canvas.LoadTitle")));
    if (!load || !load.available) {
      const reasonText = load?.reason === "no-canvas"
        ? l("RUNTIMEMONITOR.Canvas.NoCanvasNotice")
        : l("RUNTIMEMONITOR.Canvas.NotReady");
      loadCard.append(el("p", "rm-empty", reasonText));
    } else {
      loadCard.append(el("p", "rm-muted", t("RUNTIMEMONITOR.Canvas.SceneMeta", {
        scene: load.sceneName || load.sceneId || "—"
      })));
      const loadKpis = el("div", "rm-kpis");
      loadKpis.append(
        this.#kpi(l("RUNTIMEMONITOR.Canvas.TotalPlaceables"), load.totalPlaceables),
        this.#kpi(l("RUNTIMEMONITOR.Canvas.DisplayObjects"), load.displayObjects),
        this.#kpi(l("RUNTIMEMONITOR.Canvas.ActiveFilters"), load.activeFilters),
        this.#kpi(l("RUNTIMEMONITOR.Canvas.BlurFilters"), load.blurFilters),
        this.#kpi(l("RUNTIMEMONITOR.Canvas.LightSources"), load.lightSources),
        this.#kpi(l("RUNTIMEMONITOR.Canvas.DarknessSources"), load.darknessSources),
        this.#kpi(l("RUNTIMEMONITOR.Canvas.VisionSources"), load.visionSources),
        this.#kpi(l("RUNTIMEMONITOR.Canvas.TextureMem"), fmtBytes(load.approxTextureMemoryBytes)),
        this.#kpi(
          l("RUNTIMEMONITOR.Canvas.CacheTextureMem"),
          load.cacheTextureMemoryBytes !== null ? fmtBytes(load.cacheTextureMemoryBytes) : "—"
        )
      );
      loadCard.append(loadKpis);

      const layerEntries = Object.entries(load.layerPlaceables);
      if (layerEntries.length) {
        const layersWrap = el("div", "rm-layers");
        for (const [name, count] of layerEntries) {
          layersWrap.append(el("span", "rm-badge", `${name}: ${count}`));
        }
        loadCard.append(layersWrap);
      }
    }
    panel.append(loadCard);

    const envCard = el("section", "rm-card");
    envCard.append(el("h3", "rm-card__title", l("RUNTIMEMONITOR.Env.Title")));
    if (clientEnv.softwareRenderer) {
      const warnBanner = el("div", "rm-banner rm-banner--warn");
      warnBanner.dataset.rmRole = "software-renderer-warn";
      warnBanner.append(
        icon("fa-solid fa-triangle-exclamation"),
        el("span", "", l("RUNTIMEMONITOR.Env.SoftwareRendererWarn"))
      );
      envCard.append(warnBanner);
    }
    const envKpis = el("div", "rm-kpis");
    const perfLabel = PERFORMANCE_MODE_LABELS[clientEnv.performanceMode] ?? String(clientEnv.performanceMode);
    const webglLabel = clientEnv.webGL2 === null
      ? "—"
      : l(clientEnv.webGL2 ? "RUNTIMEMONITOR.Env.Yes" : "RUNTIMEMONITOR.Env.No");
    envKpis.append(
      this.#kpi(l("RUNTIMEMONITOR.Env.Latency"), clientEnv.latencyMs !== null ? `${clientEnv.latencyMs} ms` : "—"),
      this.#kpi(l("RUNTIMEMONITOR.Env.Gpu"), clientEnv.gpuRenderer || "—"),
      this.#kpi(
        l("RUNTIMEMONITOR.Env.MaxTextureSize"),
        clientEnv.maxTextureSize !== null ? `${clientEnv.maxTextureSize} px` : "—"
      ),
      this.#kpi(l("RUNTIMEMONITOR.Env.WebGL2"), webglLabel),
      this.#kpi(l("RUNTIMEMONITOR.Env.PerformanceMode"), perfLabel)
    );
    envCard.append(envKpis);
    panel.append(envCard);
  }

  /**
   * @param {string} label
   * @param {string | number} value
   * @returns {HTMLElement}
   */
  #kpi(label, value) {
    const box = el("div", "rm-kpi");
    box.append(el("span", "rm-kpi__label", label), el("strong", "rm-kpi__value", value));
    return box;
  }

  /** @param {HTMLElement} panel */
  #buildSocketPanel(panel) {
    const q = this.#state.query.trim().toLowerCase();
    const channels = this.#controller.socketTracker.list().filter(ch => {
      if (this.#state.moduleId && ch.moduleId !== this.#state.moduleId) return false;
      if (q && !ch.channel.toLowerCase().includes(q) && !(ch.moduleId && ch.moduleId.toLowerCase().includes(q))) {
        return false;
      }
      return true;
    });

    const card = el("section", "rm-card");
    card.append(el("h3", "rm-card__title", t("RUNTIMEMONITOR.Socket.Title", {
      channels: channels.length,
      events: this.#controller.socketTracker.totalEvents()
    })));

    if (!channels.length) {
      card.append(el("p", "rm-empty", l("RUNTIMEMONITOR.Socket.Empty")));
    } else {
      const table = el("table", "rm-table");
      const thead = el("thead");
      const hrow = el("tr");
      hrow.append(
        el("th", "", l("RUNTIMEMONITOR.Col.Channel")),
        el("th", "", l("RUNTIMEMONITOR.Col.Scope")),
        el("th", "is-num", l("RUNTIMEMONITOR.Col.In")),
        el("th", "is-num", l("RUNTIMEMONITOR.Col.Out")),
        el("th", "is-num", l("RUNTIMEMONITOR.Col.BytesEst")),
        el("th", "is-num", l("RUNTIMEMONITOR.Col.PeakPayload"))
      );
      thead.append(hrow);
      const tbody = el("tbody");
      for (const ch of channels) {
        const tr = el("tr");
        const chCell = el("td");
        if (ch.moduleId) {
          const btn = rmButton({
            action: "focus-module",
            label: ch.channel,
            className: "rm-link",
            focusKey: `socket-mod-${ch.channel}`
          });
          btn.dataset.rmModule = ch.moduleId;
          chCell.append(btn);
        } else {
          chCell.textContent = ch.channel;
        }
        tr.append(
          chCell,
          el("td", "", l(`RUNTIMEMONITOR.SocketScope.${ch.scope}`)),
          el("td", "is-num", ch.inCount),
          el("td", "is-num", ch.outCount),
          el("td", "is-num", fmtBytes(ch.inBytesEst + ch.outBytesEst)),
          el("td", "is-num", fmtBytes(ch.maxPayloadEst))
        );
        tbody.append(tr);
      }
      table.append(thead, tbody);
      card.append(table);
    }
    panel.append(card);
  }

  /** @param {HTMLElement} panel */
  #buildAssetsPanel(panel) {
    const q = this.#state.query.trim().toLowerCase();
    const allAssets = this.#controller.failedAssetTracker.list();

    const filters = el("div", "rm-subbar");
    for (const kind of ["all", ...ASSET_KINDS]) {
      const btn = rmButton({
        action: "filter-asset-kind",
        label: l(`RUNTIMEMONITOR.AssetKind.${kind}`),
        className: `rm-pill ${this.#state.assetKind === kind ? "is-active" : ""}`,
        focusKey: `asset-kind-${kind}`,
        pressed: this.#state.assetKind === kind
      });
      btn.dataset.rmAssetKind = kind;
      filters.append(btn);
    }
    panel.append(filters);

    const filtered = allAssets.filter(item => {
      if (this.#state.assetKind !== "all" && item.kind !== this.#state.assetKind) return false;
      if (q && !item.url.toLowerCase().includes(q) && !(item.sceneName && item.sceneName.toLowerCase().includes(q))) {
        return false;
      }
      return true;
    });

    const card = el("section", "rm-card");
    card.append(el("h3", "rm-card__title", t("RUNTIMEMONITOR.Assets.Title", {count: filtered.length})));

    if (!filtered.length) {
      card.append(el("p", "rm-empty", l("RUNTIMEMONITOR.Assets.Empty")));
    } else {
      const list = el("div", "rm-asset-list");
      for (let i = 0; i < filtered.length; i++) {
        const asset = filtered[i];
        const row = el("div", "rm-asset-row");
        const main = el("div", "rm-asset-row__main");
        main.append(
          el("span", "rm-badge", l(`RUNTIMEMONITOR.AssetKind.${asset.kind}`)),
          el("code", "rm-asset-row__url", asset.url)
        );
        const meta = el("div", "rm-asset-row__meta");
        meta.append(
          el("span", "rm-badge", `×${asset.count}`),
          el("span", "rm-muted", asset.sceneName || asset.sceneId || "—"),
          el("span", "rm-muted", fmtTime(asset.lastAt))
        );
        const copyBtn = rmButton({
          action: "copy-asset-url",
          label: l("RUNTIMEMONITOR.Assets.Copy"),
          iconClass: "fa-solid fa-copy",
          className: "rm-btn rm-btn--xs",
          focusKey: `copy-asset-${i}`
        });
        copyBtn.dataset.rmUrl = asset.url;
        meta.append(copyBtn);
        row.append(main, meta);
        list.append(row);
      }
      card.append(list);
    }
    panel.append(card);
  }

  /** @param {HTMLElement} panel */
  #buildSamplerPanel(panel) {
    const samplerState = this.#controller.sampler.getState();
    const report = /** @type {Record<string, any> | null} */ (this.#controller.sampler.lastReport);

    const statusCard = el("section", "rm-card");
    statusCard.append(el("h3", "rm-card__title", l("RUNTIMEMONITOR.Sampler.StatusTitle")));
    const statusLine = el("div", "rm-subbar");
    statusLine.append(
      el("span", "rm-badge", l(`RUNTIMEMONITOR.SamplerStatus.${samplerState.state}`)),
      samplerState.state === "sampling"
        ? el("span", "rm-muted", t("RUNTIMEMONITOR.Sampler.Countdown", {
          seconds: (samplerState.remainingMs / 1000).toFixed(1)
        }))
        : el("span", "rm-muted", l("RUNTIMEMONITOR.Sampler.Hint"))
    );
    statusCard.append(statusLine);
    panel.append(statusCard);

    if (!report) {
      const emptyCard = el("section", "rm-card");
      emptyCard.append(el("p", "rm-empty", l("RUNTIMEMONITOR.Sampler.NoReport")));
      panel.append(emptyCard);
      return;
    }

    const overviewCard = el("section", "rm-card");
    overviewCard.append(el("h3", "rm-card__title", l("RUNTIMEMONITOR.Sampler.ReportTitle")));
    const kpis = el("div", "rm-kpis");
    kpis.append(
      this.#kpi(l("RUNTIMEMONITOR.Sampler.Duration"), fmtMs(report.durationMs)),
      this.#kpi(l("RUNTIMEMONITOR.Canvas.FpsAvg"), report.frames?.fpsAvg ?? 0),
      this.#kpi(l("RUNTIMEMONITOR.Canvas.P95Frame"), fmtMs(report.frames?.p95FrameMs ?? 0)),
      this.#kpi(l("RUNTIMEMONITOR.Canvas.DropSpikes"), report.frames?.dropSpikes ?? 0),
      this.#kpi(l("RUNTIMEMONITOR.Sampler.LongTasks"), report.longTasks?.supported ? (report.longTasks?.count ?? 0) : l("RUNTIMEMONITOR.Sampler.Unsupported"))
    );
    overviewCard.append(kpis);
    panel.append(overviewCard);

    const hooksCard = el("section", "rm-card");
    hooksCard.append(
      el("h3", "rm-card__title", l("RUNTIMEMONITOR.Sampler.HooksHotspots")),
      el("p", "rm-muted", l("RUNTIMEMONITOR.Hooks.SyncTimingNote"))
    );
    const hookHotspots = Array.isArray(report.hooks) ? report.hooks : [];
    if (!hookHotspots.length) {
      hooksCard.append(el("p", "rm-empty", l("RUNTIMEMONITOR.Sampler.NoHotspots")));
    } else {
      const table = el("table", "rm-table");
      const thead = el("thead");
      const hr = el("tr");
      hr.append(
        el("th", "", l("RUNTIMEMONITOR.Col.Hook")),
        el("th", "", l("RUNTIMEMONITOR.Col.Module")),
        el("th", "is-num", l("RUNTIMEMONITOR.Col.Calls")),
        el("th", "is-num", l("RUNTIMEMONITOR.Col.TotalMs")),
        el("th", "is-num", l("RUNTIMEMONITOR.Col.MaxMs"))
      );
      thead.append(hr);
      const tbody = el("tbody");
      for (const item of hookHotspots) {
        const tr = el("tr");
        const hookCell = el("td", "rm-inline-cell");
        hookCell.append(el("span", "", item.hookName));
        if (item.asyncCalls > 0) {
          hookCell.append(el("span", "rm-badge rm-badge--async", `${l("RUNTIMEMONITOR.Hooks.AsyncBadge")} ×${item.asyncCalls}`));
        }
        tr.append(
          hookCell,
          el("td", "", item.moduleId || "—"),
          el("td", "is-num", item.calls),
          el("td", "is-num", fmtMs(item.totalMs)),
          el("td", "is-num", fmtMs(item.maxMs))
        );
        tbody.append(tr);
      }
      table.append(thead, tbody);
      hooksCard.append(table);
    }
    panel.append(hooksCard);

    const burstCard = el("section", "rm-card");
    burstCard.append(el("h3", "rm-card__title", l("RUNTIMEMONITOR.Sampler.SocketBursts")));
    const bursts = Array.isArray(report.socketBursts) ? report.socketBursts : [];
    if (!bursts.length) {
      burstCard.append(el("p", "rm-empty", l("RUNTIMEMONITOR.Sampler.NoBursts")));
    } else {
      const table = el("table", "rm-table");
      const thead = el("thead");
      const hr = el("tr");
      hr.append(
        el("th", "", l("RUNTIMEMONITOR.Col.Channel")),
        el("th", "is-num", l("RUNTIMEMONITOR.Col.In")),
        el("th", "is-num", l("RUNTIMEMONITOR.Col.Out")),
        el("th", "is-num", l("RUNTIMEMONITOR.Col.BytesEst"))
      );
      thead.append(hr);
      const tbody = el("tbody");
      for (const b of bursts) {
        const tr = el("tr");
        tr.append(
          el("td", "", b.channel),
          el("td", "is-num", b.inCount),
          el("td", "is-num", b.outCount),
          el("td", "is-num", fmtBytes(b.bytesEst))
        );
        tbody.append(tr);
      }
      table.append(thead, tbody);
      burstCard.append(table);
    }
    panel.append(burstCard);
  }
}
