// Minimal Foundry VTT V13 ambient runtime boundary declarations for strict JSDoc checking.
// Kept outside module/ so release archives remain zero-build native ESM.

interface FoundryHookListener {
  hook: string;
  id: number;
  fn: (...args: unknown[]) => unknown;
  once: boolean;
}

declare namespace foundry {
  namespace applications {
    namespace api {
      interface ApplicationPosition {
        top?: number;
        left?: number;
        width?: number;
        height?: number;
        scale?: number;
        zIndex?: number;
      }

      interface ApplicationOptions {
        id?: string;
        tag?: string;
        classes?: string[];
        window?: Record<string, unknown>;
        position?: ApplicationPosition;
        [key: string]: unknown;
      }

      class ApplicationV2 {
        static DEFAULT_OPTIONS: ApplicationOptions;
        element: HTMLElement | null;
        options: ApplicationOptions;
        rendered: boolean;
        id: string;
        constructor(options?: ApplicationOptions);
        _initializeApplicationOptions(options: ApplicationOptions): ApplicationOptions;
        _renderHTML(context: Record<string, unknown>, options: Record<string, unknown>): Promise<HTMLElement> | HTMLElement;
        _replaceHTML(result: HTMLElement, content: HTMLElement, options: Record<string, unknown>): void;
        _onRender(context: Record<string, unknown>, options: Record<string, unknown>): Promise<void> | void;
        _onClose(options: Record<string, unknown>): void;
        render(options?: Record<string, unknown> | boolean): Promise<this>;
        close(options?: Record<string, unknown>): Promise<this>;
        bringToFront?(): void;
      }
    }
    namespace sidebar {
      namespace apps {
        class SupportDetails {
          static getWebGLRendererInfo?(gl: unknown): string | null;
        }
      }
    }
  }

  namespace canvas {
    class TextureLoader {
      static approximateTotalMemoryUsage?: number;
      loadTexture(src: string, options?: Record<string, unknown>): Promise<unknown>;
    }
  }

  namespace audio {
    class Sound {
      src?: string;
      failed?: boolean;
      load(options?: Record<string, unknown>): Promise<this>;
    }
  }

  namespace utils {
    function saveDataToFile(data: string, type: string, filename: string): void;
  }
}

declare var Hooks: {
  events?: Record<string, FoundryHookListener[]>;
  on(hook: string, fn: (...args: any[]) => any, options?: Record<string, unknown>): number;
  once(hook: string, fn: (...args: any[]) => any, options?: Record<string, unknown>): number;
  off(hook: string, fn: number | ((...args: any[]) => any)): void;
  call(hook: string, ...args: unknown[]): boolean;
  callAll(hook: string, ...args: unknown[]): boolean;
};

interface FoundryModuleData {
  id: string;
  title?: string;
  version?: string;
  active?: boolean;
  api?: Record<string, any>;
}

interface FoundryModuleCollection extends Map<string, FoundryModuleData> {
  get(id: string): FoundryModuleData | undefined;
}

declare var game: {
  version?: string;
  system?: { id?: string };
  world?: { id?: string };
  user?: {
    id?: string;
    name?: string;
    role?: number;
    isGM?: boolean;
    can?(permission: string): boolean;
  };
  modules: FoundryModuleCollection;
  settings: {
    register(namespace: string, key: string, data: Record<string, unknown>): void;
    registerMenu(namespace: string, key: string, data: Record<string, unknown>): void;
    get(namespace: string, key: string): unknown;
  };
  keybindings: {
    register(namespace: string, action: string, data: Record<string, unknown>): void;
  };
  socket?: {
    onAny?(listener: (event: string, ...args: unknown[]) => void): void;
    offAny?(listener?: (event: string, ...args: unknown[]) => void): void;
    onAnyOutgoing?(listener: (event: string, ...args: unknown[]) => void): void;
    offAnyOutgoing?(listener?: (event: string, ...args: unknown[]) => void): void;
  };
  i18n: {
    lang?: string;
    localize(key: string): string;
    format(key: string, data?: Record<string, unknown>): string;
  };
  time?: {
    averageLatency?: number;
  };
  issues?: {
    usabilityIssues?: Record<string, unknown>;
  };
};

declare var canvas: {
  initialized?: boolean;
  ready?: boolean;
  supported?: {
    webGL2?: boolean;
  };
  stage?: {
    children?: unknown[];
    filters?: unknown[] | null;
    [key: string]: unknown;
  } | null;
  layers?: Array<{
    name?: string;
    options?: { name?: string };
    placeables?: unknown[];
  }>;
  scene?: { id?: string; name?: string } | null;
  effects?: {
    lightSources?: { size?: number } | Iterable<unknown>;
    darknessSources?: { size?: number } | Iterable<unknown>;
    visionSources?: { size?: number } | Iterable<unknown>;
  };
  app?: {
    ticker?: {
      add?(fn: (...args: unknown[]) => void, context?: unknown, priority?: number): void;
      remove?(fn: (...args: unknown[]) => void, context?: unknown): void;
      elapsedMS?: number;
      deltaMS?: number;
      FPS?: number;
      maxFPS?: number;
    };
    renderer?: {
      gl?: Record<string, any>;
      context?: { gl?: Record<string, any> };
    };
    [key: string]: unknown;
  };
} | undefined;

declare var PIXI: {
  UPDATE_PRIORITY?: {
    LOW?: number;
  };
} | undefined;

declare var ui: {
  notifications?: {
    info?(msg: string): void;
    warn?(msg: string): void;
    error?(msg: string): void;
  };
} | undefined;

declare var CONST: {
  USER_ROLE_NAMES?: Record<number, string>;
  CANVAS_PERFORMANCE_MODES?: Record<string, number>;
} | undefined;

interface PerformanceResourceTiming {
  readonly responseStatus?: number;
}
