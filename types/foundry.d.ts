/**
 * Minimal Foundry configuration augmentations for Runtime Monitor.
 * Core Foundry globals and types are provided by `fvtt-types`.
 * Kept outside module/ so release archives remain zero-build native ESM.
 */

import type { RuntimeMonitorApi } from "./api.d.ts";

declare module "fvtt-types/configuration" {
  interface ModuleConfig {
    "runtime-monitor": {
      api?: RuntimeMonitorApi;
    };
    "sidebar-layout": {
      api?: {
        registerAction?: (action: {
          id: string;
          label: string;
          icon: string;
          onClick: () => void;
        }) => void;
      };
    };
    "event-trace": {
      api?: {
        open?: (payload?: Record<string, unknown>) => Promise<unknown>;
      };
    };
    "lib-wrapper": {
      api?: {
        getChains?: () => unknown;
        chains?: unknown;
      };
    };
  }

  interface SettingConfig {
    "runtime-monitor.defaultSampleSeconds": number;
  }

  namespace Hooks {
    interface HookConfig {
      "libWrapper.Ready": () => void;
    }
  }
}
