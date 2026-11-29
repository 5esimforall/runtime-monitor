// @ts-check
import {MODULE_ID, SETTINGS} from "./constants.mjs";
import {RuntimeController} from "./controller.mjs";
import {
  installAssetFailureProbes,
  installHooksProbe,
  installLibWrapperObserver,
  installSocketProbe
} from "./probes.mjs";
import {RuntimeMonitorApp} from "./workbench.mjs";

/** @typedef {import('../../types/api.d.ts').MonitorFocusTarget} MonitorFocusTarget */
/** @typedef {import('../../types/api.d.ts').RuntimeMonitorApi} RuntimeMonitorApi */

/**
 * Bootstrap Runtime Monitor against Foundry globals or an injected test environment.
 * Top-level execution installs the `Hooks` observer immediately before module `init` callbacks run.
 * @param {object} [env]
 * @param {typeof Hooks} [env.HooksObj]
 * @param {typeof game} [env.gameObj]
 * @param {typeof foundry} [env.foundryObj]
 * @param {Window} [env.win]
 * @param {typeof PerformanceObserver} [env.PerformanceObserverClass]
 * @param {() => { id?: string | null; name?: string | null } | null} [env.getScene]
 * @param {Record<string, unknown>} [env.libWrapper]
 */
export function bootstrapRuntimeMonitor(env = {}) {
  const HooksObj = env.HooksObj ?? (typeof Hooks !== "undefined" ? Hooks : undefined);
  const getGame = () => env.gameObj ?? (typeof game !== "undefined" ? game : undefined);
  const getFoundry = () => env.foundryObj ?? (typeof foundry !== "undefined" ? foundry : undefined);

  const controller = new RuntimeController();
  const hooksProbe = installHooksProbe({
    HooksObj,
    isMeasuring: () => controller.isMeasuringHooks(),
    onHookCall: (record, durationMs, isAsync) => controller.onHookCall(record, durationMs, isAsync),
    onHookGroupCall: (hookName, durationMs) => controller.onHookGroupCall(hookName, durationMs)
  });
  controller.attachHooksProbe(hooksProbe);
  RuntimeMonitorApp.setDefaultController(controller);

  let libWrapperObserver = installLibWrapperObserver({libWrapper: env.libWrapper});
  const ensureLibWrapperObserver = () => {
    if (!libWrapperObserver.attached) {
      libWrapperObserver = installLibWrapperObserver({libWrapper: env.libWrapper});
    }
  };

  /** @type {{ installed: boolean; dispose: () => void } | null} */
  let socketProbe = null;
  /** @type {{ dispose: () => void } | null} */
  let assetProbes = null;

  const ensureSocketProbe = () => {
    const g = getGame();
    if (socketProbe?.installed || !g?.socket) return;
    socketProbe = installSocketProbe({
      socket: g.socket,
      tracker: controller.socketTracker,
      isSampling: () => controller.sampler.isActive(),
      onSampleEvent: ev => controller.sampler.recordSocketEvent(ev)
    });
  };

  /**
   * @param {MonitorFocusTarget} [focus]
   * @returns {Promise<RuntimeMonitorApp>}
   */
  const openWorkbench = focus => RuntimeMonitorApp.open(focus ?? null, controller);

  /** @type {RuntimeMonitorApi} */
  const api = {
    open: focus => openWorkbench(focus),
    snapshot: () => controller.snapshot(),
    summary: () => controller.summary()
  };

  if (HooksObj && typeof HooksObj.on === "function") {
    HooksObj.on("error", (location, error, data) => {
      controller.recordHookError(
        String(location ?? ""),
        error,
        data && typeof data === "object" ? data : undefined
      );
    });

    /**
     * @template {Hooks.HookName} K
     * @param {K} hook
     * @param {Hooks.Function<K>} fn
     */
    const registerOnce = (hook, fn) => (
      typeof HooksObj.once === "function"
        ? HooksObj.once(hook, fn)
        : HooksObj.on(hook, fn)
    );

    registerOnce("libWrapper.Ready", () => {
      ensureLibWrapperObserver();
    });

    registerOnce("init", () => {
      ensureLibWrapperObserver();
      controller.onLifecyclePhase("init");
      const g = getGame();
      const f = getFoundry();

      g?.settings?.register(MODULE_ID, SETTINGS.DEFAULT_SAMPLE_SECONDS, {
        name: "RUNTIMEMONITOR.Settings.DefaultSampleSeconds.Name",
        hint: "RUNTIMEMONITOR.Settings.DefaultSampleSeconds.Hint",
        scope: "client",
        config: true,
        type: Number,
        choices: {
          15: "RUNTIMEMONITOR.Settings.DefaultSampleSeconds.15",
          30: "RUNTIMEMONITOR.Settings.DefaultSampleSeconds.30"
        },
        default: 15
      });

      g?.settings?.registerMenu(MODULE_ID, SETTINGS.WORKBENCH_MENU, {
        name: "RUNTIMEMONITOR.Settings.Workbench.Name",
        label: "RUNTIMEMONITOR.Settings.Workbench.Label",
        hint: "RUNTIMEMONITOR.Settings.Workbench.Hint",
        icon: "fa-solid fa-gauge-high",
        type: RuntimeMonitorApp,
        restricted: false
      });

      g?.keybindings?.register(MODULE_ID, SETTINGS.OPEN_KEYBINDING, {
        name: "RUNTIMEMONITOR.Keybinding.Open.Name",
        hint: "RUNTIMEMONITOR.Keybinding.Open.Hint",
        editable: [],
        restricted: false,
        onDown: () => {
          void openWorkbench();
          return true;
        }
      });

      assetProbes = installAssetFailureProbes({
        tracker: controller.failedAssetTracker,
        win: env.win,
        TextureLoaderClass: f?.canvas?.TextureLoader,
        SoundClass: f?.audio?.Sound,
        PerformanceObserverClass: env.PerformanceObserverClass,
        getScene: env.getScene
      });

      ensureSocketProbe();
    });

    registerOnce("i18nInit", () => controller.onLifecyclePhase("i18nInit"));
    registerOnce("setup", () => {
      controller.onLifecyclePhase("setup");
      ensureSocketProbe();
    });

    HooksObj.on("canvasTearDown", () => controller.onLifecyclePhase("canvasTearDown"));
    HooksObj.on("canvasInit", cv => {
      controller.onLifecyclePhase("canvasInit", cv?.scene ?? null);
    });
    HooksObj.on("canvasDraw", cv => {
      controller.onLifecyclePhase("canvasDraw", cv?.scene ?? null);
    });
    HooksObj.on("canvasReady", cv => {
      controller.onLifecyclePhase("canvasReady", cv?.scene ?? null);
    });

    registerOnce("ready", () => {
      controller.onLifecyclePhase("ready");
      ensureSocketProbe();

      const g = getGame();
      const selfMod = g?.modules?.get(MODULE_ID);
      if (selfMod) {
        selfMod.api = api;
      }

      const sidebarLayout = g?.modules?.get("sidebar-layout");
      if (g?.i18n && sidebarLayout?.active && typeof sidebarLayout.api?.registerAction === "function") {
        sidebarLayout.api.registerAction({
          id: `${MODULE_ID}.open`,
          label: g.i18n.localize("RUNTIMEMONITOR.Sidebar.OpenLabel"),
          icon: "fa-solid fa-gauge-high",
          onClick: () => {
            void openWorkbench();
          }
        });
      }
    });
  }

  return {
    controller,
    hooksProbe,
    api,
    dispose() {
      libWrapperObserver.dispose();
      socketProbe?.dispose();
      assetProbes?.dispose();
      hooksProbe.dispose();
      controller.dispose();
    }
  };
}

export const runtime = typeof Hooks !== "undefined" && typeof Hooks.on === "function"
  ? bootstrapRuntimeMonitor()
  : null;
