// @ts-check
import {
  aggregateHookGroups,
  normalizeWrapperProbe,
  parseHookAttribution,
  roundMs
} from "./models.mjs";

/** @typedef {import('../../types/api.d.ts').HookEntryRecord} HookEntryRecord */
/** @typedef {import('../../types/api.d.ts').HookGroupSummary} HookGroupSummary */
/** @typedef {import('../../types/api.d.ts').WrapperProbeResult} WrapperProbeResult */
/** @typedef {import('../../types/api.d.ts').FailedAssetRecord} FailedAssetRecord */

const HOOKS_PROBE_SYM = Symbol.for("runtime-monitor.hooksProbe");
const TEXTURE_PROBE_SYM = Symbol.for("runtime-monitor.textureProbe");
const SOUND_PROBE_SYM = Symbol.for("runtime-monitor.soundProbe");

/**
 * Derive a clean display name for a hook callback function.
 * @param {unknown} fn
 * @returns {string}
 */
function fnDisplayName(fn) {
  if (typeof fn !== "function") return "anonymous";
  return fn.name && fn.name.trim() ? fn.name.trim() : "anonymous";
}

/**
 * Synchronously detect whether a value is a Thenable/Promise without attaching
 * `.then()` handlers that could suppress or duplicate unhandled rejections.
 * @param {unknown} value
 * @returns {boolean}
 */
function isThenable(value) {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return false;
  try {
    return typeof (/** @type {{ then?: unknown }} */ (value)).then === "function";
  } catch {
    return false;
  }
}

/**
 * Default monotonic clock.
 * @returns {number}
 */
function defaultNow() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

/**
 * @typedef {object} HooksProbeHandle
 * @property {() => HookEntryRecord[]} getEntries
 * @property {() => Map<string, { totalMs: number; maxMs: number; calls: number }>} getGroupCallTotals
 * @property {(groupCallTotals?: boolean) => HookGroupSummary[]} getGroups
 * @property {(fn: unknown) => { moduleId: string | null; hookName: string; attributionSource: string } | null} lookupAttributionByFn
 * @property {() => void} dispose
 */

/**
 * @typedef {object} DynamicHooksTable
 * @property {Record<string, Array<{ hook?: string; id?: number; fn: (...args: unknown[]) => unknown; once?: boolean }>>} [events]
 * @property {(hook: string, fn: (...args: unknown[]) => unknown, options?: Record<string, unknown>) => number} on
 * @property {(hook: string, fn: (...args: unknown[]) => unknown, options?: Record<string, unknown>) => number} [once]
 * @property {(hook: string, fnOrId: number | ((...args: unknown[]) => unknown)) => unknown} [off]
 * @property {(hook: string, ...args: unknown[]) => boolean} [call]
 * @property {(hook: string, ...args: unknown[]) => boolean} [callAll]
 */

/**
 * Wrap Foundry's `Hooks.on`, `Hooks.once`, `Hooks.off`, `Hooks.call`, and `Hooks.callAll`
 * to attribute registrations at registration time, wrap pre-monitor entries in place when writable,
 * preserve exact native return values and `false` interception semantics, support `off(hook, id | originalFn)`
 * across multiple duplicate registrations, and gate runtime timing behind a single zero-idle boolean check.
 * @param {object} [options]
 * @param {typeof Hooks} [options.HooksObj]
 * @param {() => boolean} [options.isMeasuring]
 * @param {(entry: HookEntryRecord, durationMs: number, isAsync: boolean) => void} [options.onHookCall]
 * @param {(hookName: string, durationMs: number) => void} [options.onHookGroupCall]
 * @param {() => number} [options.now]
 * @returns {HooksProbeHandle}
 */
export function installHooksProbe(options = {}) {
  const rawHooksObj = options.HooksObj ?? (typeof Hooks !== "undefined" ? Hooks : undefined);
  if (!rawHooksObj || typeof rawHooksObj.on !== "function") {
    return {
      getEntries: () => [],
      getGroupCallTotals: () => new Map(),
      getGroups: () => [],
      lookupAttributionByFn: () => null,
      dispose: () => {}
    };
  }
  const HooksObj = /** @type {DynamicHooksTable} */ (/** @type {unknown} */ (rawHooksObj));

  const existing = /** @type {Record<symbol, HooksProbeHandle>} */ (/** @type {unknown} */ (HooksObj))[HOOKS_PROBE_SYM];
  if (existing) return existing;

  const isMeasuring = typeof options.isMeasuring === "function" ? options.isMeasuring : () => false;
  const now = typeof options.now === "function" ? options.now : defaultNow;
  const onHookCall = typeof options.onHookCall === "function" ? options.onHookCall : null;
  const onHookGroupCall = typeof options.onHookGroupCall === "function" ? options.onHookGroupCall : null;

  const origOn = HooksObj.on;
  const origOnce = typeof HooksObj.once === "function" ? HooksObj.once : null;
  const origOff = typeof HooksObj.off === "function" ? HooksObj.off : null;
  const origCall = typeof HooksObj.call === "function" ? HooksObj.call : null;
  const origCallAll = typeof HooksObj.callAll === "function" ? HooksObj.callAll : null;

  let nextOrder = 0;
  let syntheticId = -1;
  let notifying = false;

  /** @type {Map<string, { totalMs: number; maxMs: number; calls: number }>} */
  const groupCallTotals = new Map();

  /** @type {Map<number, { record: HookEntryRecord; originalFn: Function | null; wrapper: Function | null; cancel?: () => void }>} */
  const activeById = new Map();

  /** @type {Map<string, WeakMap<Function, Array<{ id: number; wrapper: Function; record: HookEntryRecord; cancel?: () => void }>>>} */
  const wrappersByHookAndFn = new Map();

  /** @type {WeakMap<Function, HookEntryRecord>} */
  const recordByWrapper = new WeakMap();

  /** @type {WeakMap<Function, HookEntryRecord>} */
  const recordByOriginalFn = new WeakMap();

  /**
   * @param {HookEntryRecord} record
   * @param {number} durationMs
   * @param {boolean} [isAsync]
   */
  function recordEntryTiming(record, durationMs, isAsync = false) {
    const dt = Math.max(0, roundMs(durationMs));
    record.calls += 1;
    if (isAsync) record.asyncCalls += 1;
    record.totalMs = roundMs(record.totalMs + dt);
    if (dt > record.maxMs) record.maxMs = dt;

    if (onHookCall && !notifying) {
      notifying = true;
      try {
        onHookCall(record, dt, isAsync);
      } finally {
        notifying = false;
      }
    }
  }

  /** @type {Array<{ record: HookEntryRecord; rawFn: unknown; wrappedFn: unknown; entry: Record<string, unknown> }>} */
  const preMonitorEntries = [];
  const hasInitialEvents = Boolean(HooksObj.events && typeof HooksObj.events === "object");

  if (hasInitialEvents && HooksObj.events) {
    for (const [hookName, list] of Object.entries(HooksObj.events)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const id = typeof item.id === "number" ? item.id : syntheticId--;
        const rawFn = item.fn;
        /** @type {HookEntryRecord} */
        const record = {
          hookName,
          id,
          fnName: fnDisplayName(rawFn),
          once: Boolean(item.once),
          order: nextOrder++,
          moduleId: null,
          attributionSource: "pre-monitor",
          calls: 0,
          asyncCalls: 0,
          totalMs: 0,
          maxMs: 0
        };

        /** @type {unknown} */
        let wrappedFn = rawFn;
        const entryObj = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (item));
        if (typeof rawFn === "function" && Object.isExtensible(entryObj)) {
          const desc = Object.getOwnPropertyDescriptor(entryObj, "fn");
          if (desc?.writable) {
            /**
             * @this {unknown}
             * @param {...unknown} args
             * @returns {unknown}
             */
            const candidate = function wrappedPreHook(...args) {
              if (!isMeasuring()) return rawFn.apply(this, args);
              const t0 = now();
              let result;
              try {
                result = rawFn.apply(this, args);
                return result;
              } finally {
                recordEntryTiming(record, now() - t0, isThenable(result));
              }
            };
            try {
              entryObj.fn = candidate;
              if (entryObj.fn === candidate) {
                wrappedFn = candidate;
              }
            } catch {
              wrappedFn = rawFn;
            }
          }
        }

        if (typeof rawFn === "function") {
          recordByOriginalFn.set(rawFn, record);
        }
        if (typeof wrappedFn === "function" && wrappedFn !== rawFn) {
          recordByWrapper.set(wrappedFn, record);
        }
        preMonitorEntries.push({record, rawFn, wrappedFn, entry: entryObj});
      }
    }
  }

  /**
   * @typedef {object} OnceContext
   * @property {string} hook
   * @property {Function} originalFn
   * @property {Function} wrapper
   * @property {HookEntryRecord} record
   * @property {boolean} handledByOn
   * @property {() => void} cleanup
   */

  /** @type {OnceContext | null} */
  let onceContext = null;

  /**
   * @param {string} hookName
   * @returns {WeakMap<Function, Array<{ id: number; wrapper: Function; record: HookEntryRecord; cancel?: () => void }>>}
   */
  function getHookFnMap(hookName) {
    let fnMap = wrappersByHookAndFn.get(hookName);
    if (!fnMap) {
      fnMap = new WeakMap();
      wrappersByHookAndFn.set(hookName, fnMap);
    }
    return fnMap;
  }

  /**
   * @param {string} hookName
   * @param {Function} originalFn
   * @param {Function} registeredWrapper
   * @param {number} id
   * @param {HookEntryRecord} record
   * @param {() => void} [cancel]
   */
  function trackRegistration(hookName, originalFn, registeredWrapper, id, record, cancel) {
    record.id = id;
    activeById.set(id, {record, originalFn, wrapper: registeredWrapper, cancel});
    recordByWrapper.set(registeredWrapper, record);
    recordByOriginalFn.set(originalFn, record);
    const fnMap = getHookFnMap(hookName);
    let list = fnMap.get(originalFn);
    if (!list) {
      list = [];
      fnMap.set(originalFn, list);
    }
    list.push({id, wrapper: registeredWrapper, record, cancel});
  }

  /**
   * @param {number} id
   */
  function untrackById(id) {
    const tracked = activeById.get(id);
    if (!tracked) return;
    activeById.delete(id);
    const {record, originalFn} = tracked;
    if (originalFn) {
      const fnMap = wrappersByHookAndFn.get(record.hookName);
      const list = fnMap?.get(originalFn);
      if (list) {
        const idx = list.findIndex(item => item.id === id);
        if (idx >= 0) list.splice(idx, 1);
      }
    }
  }

  /**
   * @param {string} hookName
   * @param {number} durationMs
   */
  function recordGroupTiming(hookName, durationMs) {
    const dt = Math.max(0, roundMs(durationMs));
    let stat = groupCallTotals.get(hookName);
    if (!stat) {
      stat = {totalMs: 0, maxMs: 0, calls: 0};
      groupCallTotals.set(hookName, stat);
    }
    stat.calls += 1;
    stat.totalMs = roundMs(stat.totalMs + dt);
    if (dt > stat.maxMs) stat.maxMs = dt;

    if (onHookGroupCall && !notifying) {
      notifying = true;
      try {
        onHookGroupCall(hookName, dt);
      } finally {
        notifying = false;
      }
    }
  }

  /**
   * @this {unknown}
   * @param {string} hook
   * @param {(...args: unknown[]) => unknown} fn
   * @param {Record<string, unknown>} [hookOptions]
   * @returns {number}
   */
  function wrappedOn(hook, fn, hookOptions) {
    if (typeof fn !== "function") {
      return origOn.call(this, hook, fn, hookOptions);
    }

    if (onceContext && onceContext.hook === hook && !onceContext.handledByOn) {
      onceContext.handledByOn = true;
      // Preserve single wrapper: reuse outer `onceContext.wrapper` without double-wrapping.
      const registeredFn = fn;
      const id = origOn.call(this, hook, registeredFn, hookOptions);
      const numericId = typeof id === "number" ? id : syntheticId--;
      trackRegistration(hook, onceContext.originalFn, registeredFn, numericId, onceContext.record);
      return id;
    }

    const attr = parseHookAttribution(new Error().stack);
    const isOnce = Boolean(hookOptions && hookOptions.once);
    /** @type {HookEntryRecord} */
    const record = {
      hookName: String(hook),
      id: 0,
      fnName: fnDisplayName(fn),
      once: isOnce,
      order: nextOrder++,
      moduleId: attr.moduleId,
      attributionSource: attr.attributionSource,
      calls: 0,
      asyncCalls: 0,
      totalMs: 0,
      maxMs: 0
    };

    /**
     * @this {unknown}
     * @param {...unknown} args
     * @returns {unknown}
     */
    const wrapper = function wrappedHook(...args) {
      if (isOnce) untrackById(record.id);
      if (!isMeasuring()) return fn.apply(this, args);
      const t0 = now();
      let result;
      try {
        result = fn.apply(this, args);
        return result;
      } finally {
        recordEntryTiming(record, now() - t0, isThenable(result));
      }
    };

    const id = origOn.call(this, hook, wrapper, hookOptions);
    const numericId = typeof id === "number" ? id : syntheticId--;
    trackRegistration(String(hook), fn, wrapper, numericId, record);
    return id;
  }

  /**
   * @this {unknown}
   * @param {string} hook
   * @param {(...args: unknown[]) => unknown} fn
   * @param {Record<string, unknown>} [hookOptions]
   * @returns {number}
   */
  function wrappedOnce(hook, fn, hookOptions) {
    if (typeof fn !== "function" || !origOnce) {
      return origOnce ? origOnce.call(this, hook, fn, hookOptions) : origOn.call(this, hook, fn, {...hookOptions, once: true});
    }

    const attr = parseHookAttribution(new Error().stack);
    /** @type {HookEntryRecord} */
    const record = {
      hookName: String(hook),
      id: 0,
      fnName: fnDisplayName(fn),
      once: true,
      order: nextOrder++,
      moduleId: attr.moduleId,
      attributionSource: attr.attributionSource,
      calls: 0,
      asyncCalls: 0,
      totalMs: 0,
      maxMs: 0
    };

    let cancelled = false;
    const cleanup = () => {
      if (record.id !== 0) untrackById(record.id);
    };

    /**
     * @this {unknown}
     * @param {...unknown} args
     * @returns {unknown}
     */
    const wrapper = function wrappedOnceHook(...args) {
      if (cancelled) return undefined;
      cleanup();
      if (!isMeasuring()) return fn.apply(this, args);
      const t0 = now();
      let result;
      try {
        result = fn.apply(this, args);
        return result;
      } finally {
        recordEntryTiming(record, now() - t0, isThenable(result));
      }
    };

    const prevContext = onceContext;
    /** @type {OnceContext} */
    const ctx = {
      hook: String(hook),
      originalFn: fn,
      wrapper,
      record,
      handledByOn: false,
      cleanup
    };
    onceContext = ctx;
    try {
      const res = origOnce.call(this, hook, wrapper, hookOptions);
      if (!ctx.handledByOn) {
        const numericId = typeof res === "number" ? res : syntheticId--;
        const liveList = HooksObj.events?.[String(hook)];
        const matched = Array.isArray(liveList)
          ? (typeof res === "number" ? liveList.find(item => item.id === res) : liveList.at(-1))
          : undefined;
        const registeredFn = typeof matched?.fn === "function" ? matched.fn : wrapper;
        trackRegistration(String(hook), fn, registeredFn, numericId, record, () => {
          cancelled = true;
        });
      }
      return res;
    } finally {
      onceContext = prevContext;
    }
  }

  /**
   * @this {unknown}
   * @param {string} hook
   * @param {number | ((...args: unknown[]) => unknown)} fnOrId
   * @returns {unknown}
   */
  function wrappedOff(hook, fnOrId) {
    const hookName = String(hook);
    if (typeof fnOrId === "number") {
      untrackById(fnOrId);
      const preIdx = preMonitorEntries.findIndex(item => item.record.hookName === hookName && item.record.id === fnOrId);
      if (preIdx >= 0) preMonitorEntries.splice(preIdx, 1);
      return origOff?.call(this, hook, fnOrId);
    }

    if (typeof fnOrId === "function") {
      const fnMap = wrappersByHookAndFn.get(hookName);
      const list = fnMap?.get(fnOrId);
      if (list && list.length > 0) {
        const item = list.shift();
        if (item) {
          activeById.delete(item.id);
          item.cancel?.();
          return origOff?.call(this, hook, /** @type {(...args: unknown[]) => unknown} */ (item.wrapper));
        }
      }

      // Check if caller passed our wrapper directly (e.g. from Hooks.events inspection).
      const directRec = recordByWrapper.get(fnOrId);
      if (directRec && directRec.hookName === hookName) {
        untrackById(directRec.id);
      }

      const preIdx = preMonitorEntries.findIndex(item => (
        item.record.hookName === hookName
        && (item.rawFn === fnOrId || item.wrappedFn === fnOrId)
      ));
      if (preIdx >= 0) {
        const [pre] = preMonitorEntries.splice(preIdx, 1);
        return origOff?.call(this, hook, /** @type {(...args: unknown[]) => unknown} */ (pre.wrappedFn));
      }
    }

    return origOff?.call(this, hook, fnOrId);
  }

  /**
   * @this {unknown}
   * @param {string} hook
   * @param {...unknown} args
   * @returns {boolean}
   */
  function wrappedCall(hook, ...args) {
    if (!origCall) return true;
    if (!isMeasuring()) return origCall.call(this, hook, ...args);
    const t0 = now();
    try {
      return origCall.call(this, hook, ...args);
    } finally {
      recordGroupTiming(String(hook), now() - t0);
    }
  }

  /**
   * @this {unknown}
   * @param {string} hook
   * @param {...unknown} args
   * @returns {boolean}
   */
  function wrappedCallAll(hook, ...args) {
    if (!origCallAll) return true;
    if (!isMeasuring()) return origCallAll.call(this, hook, ...args);
    const t0 = now();
    try {
      return origCallAll.call(this, hook, ...args);
    } finally {
      recordGroupTiming(String(hook), now() - t0);
    }
  }

  HooksObj.on = wrappedOn;
  if (origOnce) HooksObj.once = wrappedOnce;
  if (origOff) HooksObj.off = wrappedOff;
  if (origCall) HooksObj.call = wrappedCall;
  if (origCallAll) HooksObj.callAll = wrappedCallAll;

  /**
   * Reconcile `pre-monitor` entries if `Hooks.events` is live so fired `once`
   * or externally removed `pre-monitor` callbacks do not linger.
   * @returns {HookEntryRecord[]}
   */
  function getEntries() {
    const eventsObj = HooksObj.events;
    /** @type {HookEntryRecord[]} */
    const result = [];

    for (let i = preMonitorEntries.length - 1; i >= 0; i--) {
      const pre = preMonitorEntries[i];
      if (eventsObj && typeof eventsObj === "object") {
        const list = eventsObj[pre.record.hookName];
        const stillLive = Array.isArray(list) && list.some(
          item => (typeof item.id === "number" && item.id === pre.record.id)
            || item.fn === pre.wrappedFn
            || item.fn === pre.rawFn
        );
        if (!stillLive) {
          preMonitorEntries.splice(i, 1);
          continue;
        }
      }
      result.push({...pre.record});
    }

    for (const tracked of activeById.values()) {
      result.push({...tracked.record});
    }

    result.sort((a, b) => a.order - b.order);
    return result;
  }

  /** @type {HooksProbeHandle} */
  const handle = {
    getEntries,
    getGroupCallTotals: () => new Map(groupCallTotals),
    getGroups: (includeCallTotals = true) => aggregateHookGroups(getEntries(), includeCallTotals ? groupCallTotals : undefined),
    lookupAttributionByFn: fn => {
      if (typeof fn !== "function") return null;
      const rec = recordByWrapper.get(fn) ?? recordByOriginalFn.get(fn);
      if (rec) {
        return {
          moduleId: rec.moduleId,
          hookName: rec.hookName,
          attributionSource: rec.attributionSource
        };
      }
      const pre = preMonitorEntries.find(item => item.rawFn === fn || item.wrappedFn === fn);
      if (pre) {
        return {
          moduleId: pre.record.moduleId,
          hookName: pre.record.hookName,
          attributionSource: pre.record.attributionSource
        };
      }
      return null;
    },
    dispose() {
      for (const pre of preMonitorEntries) {
        if (pre.wrappedFn !== pre.rawFn && pre.entry?.fn === pre.wrappedFn) {
          try {
            pre.entry.fn = pre.rawFn;
          } catch {
            // Ignore non-writable restore failures.
          }
        }
      }
      HooksObj.on = origOn;
      if (origOnce) HooksObj.once = origOnce;
      if (origOff) HooksObj.off = origOff;
      if (origCall) HooksObj.call = origCall;
      if (origCallAll) HooksObj.callAll = origCallAll;
      delete (/** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (HooksObj)))[HOOKS_PROBE_SYM];
    }
  };

  /** @type {Record<symbol, HooksProbeHandle>} */ (/** @type {unknown} */ (HooksObj))[HOOKS_PROBE_SYM] = handle;
  return handle;
}

/**
 * Attach read-only Socket.IO `onAny` and `onAnyOutgoing` probes without modifying `emit`.
 * @param {object} options
 * @param {NonNullable<typeof game.socket>} [options.socket]
 * @param {import('./models.mjs').SocketTracker} options.tracker
 * @param {() => boolean} [options.isSampling]
 * @param {(ev: { channel: string; scope: string; moduleId: string | null; direction: "in" | "out"; bytes: number; lastSeenAt: number }) => void} [options.onSampleEvent]
 * @param {() => number} [options.now]
 * @returns {{ installed: boolean; dispose: () => void }}
 */
export function installSocketProbe(options) {
  const socket = options?.socket;
  const tracker = options?.tracker;
  if (!socket || !tracker || typeof socket.onAny !== "function" || typeof socket.onAnyOutgoing !== "function") {
    return {installed: false, dispose() {}};
  }

  const isSampling = typeof options.isSampling === "function" ? options.isSampling : () => false;
  const onSampleEvent = typeof options.onSampleEvent === "function" ? options.onSampleEvent : null;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  let handling = false;

  /**
   * @param {"in" | "out"} direction
   * @param {string} event
   * @param {unknown[]} args
   */
  const recordEvent = (direction, event, args) => {
    if (handling) return;
    handling = true;
    try {
      const payload = args.length <= 1 ? args[0] : args;
      const recorded = tracker.record(direction, String(event ?? ""), payload, now());
      if (isSampling() && onSampleEvent) {
        onSampleEvent(recorded);
      }
    } catch {
      // Never disturb Socket.IO dispatch.
    } finally {
      handling = false;
    }
  };

  /** @param {string} event @param {...unknown} args */
  const onIn = (event, ...args) => recordEvent("in", event, args);
  /** @param {string} event @param {...unknown} args */
  const onOut = (event, ...args) => recordEvent("out", event, args);

  socket.onAny(onIn);
  socket.onAnyOutgoing(onOut);

  return {
    installed: true,
    dispose() {
      try {
        socket.offAny?.(onIn);
        socket.offAnyOutgoing?.(onOut);
      } catch {
        // Ignore teardown failures in mock sockets.
      }
    }
  };
}

/**
 * Infer static asset kind from a URL path/extension and optional initiator hint.
 * @param {string} url
 * @param {string} [initiatorType]
 * @returns {FailedAssetRecord["kind"]}
 */
function inferAssetKind(url, initiatorType = "") {
  const init = initiatorType.toLowerCase();
  if (init === "img" || init === "image") return "texture";
  if (init === "audio") return "audio";
  if (init === "video") return "media";
  if (init === "script") return "script";
  if (init === "css" || init === "link") return "style";

  const clean = url.split(/[?#]/)[0].toLowerCase();
  if (/\.(?:webp|png|jpe?g|gif|svg|avif|bmp|ktx2|dds|basis)$/.test(clean)) return "texture";
  if (/\.(?:ogg|mp3|wav|flac|aac|m4a|opus|weba)$/.test(clean)) return "audio";
  if (/\.(?:webm|mp4|mov|m4v|ogv)$/.test(clean)) return "media";
  if (/\.(?:m?js)$/.test(clean)) return "script";
  if (/\.css$/.test(clean)) return "style";
  return "other";
}

/**
 * Extract failing static element metadata from a DOM capture-phase `error` event.
 * @param {Event} event
 * @returns {{ url: string; kind: FailedAssetRecord["kind"]; sourceHint: string } | null}
 */
function extractDomAssetError(event) {
  const target = /** @type {HTMLElement | null} */ (event?.target ?? null);
  if (!target || typeof target.tagName !== "string") return null;
  const tag = target.tagName.toUpperCase();

  if (tag === "IMG") {
    const img = /** @type {HTMLImageElement} */ (target);
    const url = img.currentSrc || img.getAttribute("src") || img.src || "";
    return url ? {url, kind: "texture", sourceHint: "dom:img"} : null;
  }
  if (tag === "AUDIO") {
    const audio = /** @type {HTMLAudioElement} */ (target);
    const url = audio.currentSrc || audio.getAttribute("src") || audio.src || "";
    return url ? {url, kind: "audio", sourceHint: "dom:audio"} : null;
  }
  if (tag === "VIDEO") {
    const video = /** @type {HTMLVideoElement} */ (target);
    const url = video.currentSrc || video.getAttribute("src") || video.src || "";
    return url ? {url, kind: "media", sourceHint: "dom:video"} : null;
  }
  if (tag === "SOURCE") {
    const sourceEl = /** @type {HTMLSourceElement} */ (target);
    const url = sourceEl.getAttribute("src") || sourceEl.src || "";
    const kind = sourceEl.closest?.("audio") ? "audio" : "media";
    return url ? {url, kind, sourceHint: "dom:source"} : null;
  }
  if (tag === "SCRIPT") {
    const script = /** @type {HTMLScriptElement} */ (target);
    const url = script.getAttribute("src") || script.src || "";
    return url ? {url, kind: "script", sourceHint: "dom:script"} : null;
  }
  if (tag === "LINK") {
    const link = /** @type {HTMLLinkElement} */ (target);
    const rel = (link.rel || "").toLowerCase();
    if (!rel.includes("stylesheet") && !rel.includes("icon") && !rel.includes("preload")) return null;
    const url = link.getAttribute("href") || link.href || "";
    if (!url) return null;
    const kind = rel.includes("stylesheet") ? "style" : (rel.includes("icon") ? "texture" : inferAssetKind(url));
    return {url, kind, sourceHint: "dom:link"};
  }
  return null;
}

/**
 * Install non-invasive static asset failure probes:
 * 1. Capture-phase `window` `error` listener for IMG/AUDIO/VIDEO/SOURCE/LINK/SCRIPT.
 * 2. Transparent read-only wrappers around `TextureLoader.prototype.loadTexture` and `Sound.prototype.load`.
 * 3. Feature-detected `PerformanceObserver("resource")` capturing `responseStatus >= 400`.
 * @param {object} options
 * @param {import('./models.mjs').FailedAssetTracker} options.tracker
 * @param {Window} [options.win]
 * @param {typeof foundry.canvas.TextureLoader} [options.TextureLoaderClass]
 * @param {typeof foundry.audio.Sound} [options.SoundClass]
 * @param {typeof PerformanceObserver} [options.PerformanceObserverClass]
 * @param {() => { id?: string | null; name?: string | null } | null} [options.getScene]
 * @param {() => number} [options.now]
 * @returns {{ dispose: () => void }}
 */
export function installAssetFailureProbes(options) {
  const tracker = options.tracker;
  const win = options.win ?? (typeof window !== "undefined" ? window : undefined);
  const TextureLoaderClass = options.TextureLoaderClass ?? (typeof foundry !== "undefined" ? foundry?.canvas?.TextureLoader : undefined);
  const SoundClass = options.SoundClass ?? (typeof foundry !== "undefined" ? foundry?.audio?.Sound : undefined);
  const PerfObsClass = options.PerformanceObserverClass ?? globalThis.PerformanceObserver;
  const getScene = typeof options.getScene === "function"
    ? options.getScene
    : () => (typeof canvas !== "undefined" ? canvas?.scene ?? null : null);
  const now = typeof options.now === "function" ? options.now : () => Date.now();

  /**
   * @param {string} url
   * @param {FailedAssetRecord["kind"]} kind
   * @param {string} sourceHint
   * @param {string} reason
   */
  const recordFailure = (url, kind, sourceHint, reason) => {
    try {
      const scene = getScene();
      tracker.record({
        url,
        kind,
        at: now(),
        sceneId: typeof scene?.id === "string" ? scene.id : null,
        sceneName: typeof scene?.name === "string" ? scene.name : null,
        sourceHint,
        reason
      });
    } catch {
      // Observation must never throw back into asset pipelines.
    }
  };

  /** @type {((event: Event) => void) | null} */
  let domHandler = null;
  if (win && typeof win.addEventListener === "function") {
    domHandler = event => {
      if (event.target === win) return;
      const extracted = extractDomAssetError(event);
      if (extracted) {
        recordFailure(extracted.url, extracted.kind, extracted.sourceHint, "dom-error");
      }
    };
    win.addEventListener("error", domHandler, true);
  }

  /** @type {(() => void) | null} */
  let restoreTextureLoader = null;
  const textureProto = TextureLoaderClass?.prototype;
  if (
    textureProto
    && typeof textureProto.loadTexture === "function"
    && !(/** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (textureProto.loadTexture)))[TEXTURE_PROBE_SYM]
  ) {
    const origLoadTexture = textureProto.loadTexture;
    /**
     * @this {unknown}
     * @param {string} src
     * @param {...unknown} rest
     * @returns {unknown}
     */
    const wrappedLoadTexture = function wrappedLoadTexture(src, ...rest) {
      const url = typeof src === "string" ? src : "";
      let result;
      try {
        result = Reflect.apply(origLoadTexture, this, [src, ...rest]);
      } catch (err) {
        if (url) recordFailure(url, "texture", "TextureLoader", err instanceof Error ? err.message : "load-error");
        throw err;
      }

      if (result && typeof (/** @type {Promise<unknown>} */ (result)).then === "function") {
        return /** @type {Promise<unknown>} */ (result).then(
          value => {
            if (!value && url) recordFailure(url, "texture", "TextureLoader", "load-returned-null");
            return value;
          },
          err => {
            if (url) recordFailure(url, "texture", "TextureLoader", err instanceof Error ? err.message : "load-rejected");
            throw err;
          }
        );
      }

      if (!result && url) recordFailure(url, "texture", "TextureLoader", "load-returned-null");
      return result;
    };
    /** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (wrappedLoadTexture))[TEXTURE_PROBE_SYM] = true;
    textureProto.loadTexture = /** @type {typeof origLoadTexture} */ (wrappedLoadTexture);
    restoreTextureLoader = () => {
      if (textureProto.loadTexture === wrappedLoadTexture) textureProto.loadTexture = origLoadTexture;
    };
  }

  /** @type {(() => void) | null} */
  let restoreSoundLoad = null;
  const soundProto = SoundClass?.prototype;
  if (
    soundProto
    && typeof soundProto.load === "function"
    && !(/** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (soundProto.load)))[SOUND_PROBE_SYM]
  ) {
    const origSoundLoad = soundProto.load;
    /**
     * @this {{ src?: string; failed?: boolean }}
     * @param {...unknown} args
     * @returns {unknown}
     */
    const wrappedSoundLoad = function wrappedSoundLoad(...args) {
      const optArg = /** @type {{ src?: string } | undefined} */ (args[0]);
      const url = typeof this?.src === "string" && this.src
        ? this.src
        : (typeof optArg?.src === "string" ? optArg.src : "");
      let result;
      try {
        result = Reflect.apply(origSoundLoad, this, args);
      } catch (err) {
        if (url) recordFailure(url, "audio", "Sound", err instanceof Error ? err.message : "sound-error");
        throw err;
      }

      if (result && typeof (/** @type {Promise<{ failed?: boolean }>} */ (result)).then === "function") {
        return /** @type {Promise<{ failed?: boolean }>} */ (result).then(
          loaded => {
            if ((this?.failed === true || loaded?.failed === true) && url) {
              recordFailure(url, "audio", "Sound", "sound-failed");
            }
            return loaded;
          },
          err => {
            if (url) recordFailure(url, "audio", "Sound", err instanceof Error ? err.message : "sound-rejected");
            throw err;
          }
        );
      }

      if ((this?.failed === true || (/** @type {{ failed?: boolean } | null} */ (result))?.failed === true) && url) {
        recordFailure(url, "audio", "Sound", "sound-failed");
      }
      return result;
    };
    /** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (wrappedSoundLoad))[SOUND_PROBE_SYM] = true;
    soundProto.load = /** @type {typeof origSoundLoad} */ (wrappedSoundLoad);
    restoreSoundLoad = () => {
      if (soundProto.load === wrappedSoundLoad) soundProto.load = origSoundLoad;
    };
  }

  /** @type {PerformanceObserver | null} */
  let resourceObserver = null;
  if (
    typeof PerfObsClass === "function"
    && Array.isArray(PerfObsClass.supportedEntryTypes)
    && PerfObsClass.supportedEntryTypes.includes("resource")
  ) {
    try {
      resourceObserver = new PerfObsClass(list => {
        for (const entry of list.getEntries()) {
          const res = /** @type {PerformanceResourceTiming} */ (entry);
          const status = Number(res.responseStatus);
          if (!Number.isFinite(status) || status < 400) continue;
          const url = res.name || "";
          if (!url) continue;
          recordFailure(url, inferAssetKind(url, res.initiatorType), "performance-resource", `http-${status}`);
        }
      });
      resourceObserver.observe({type: "resource", buffered: true});
    } catch {
      resourceObserver = null;
    }
  }

  return {
    dispose() {
      if (win && domHandler && typeof win.removeEventListener === "function") {
        win.removeEventListener("error", domHandler, true);
        domHandler = null;
      }
      restoreTextureLoader?.();
      restoreTextureLoader = null;
      restoreSoundLoad?.();
      restoreSoundLoad = null;
      try {
        resourceObserver?.disconnect();
      } catch {
        // Ignore observer disconnect errors.
      }
      resourceObserver = null;
    }
  };
}

/**
 * @typedef {object} LibWrapperObserverHandle
 * @property {boolean} attached
 * @property {() => Array<{ target: string; wrappers: Array<{ moduleId: string; mode: string; order: number }> }>} getChains
 * @property {() => void} dispose
 */

/** @type {WeakMap<object, LibWrapperObserverHandle>} */
const libWrapperObservers = new WeakMap();

/**
 * Check whether an object property can safely be assigned without throwing in strict mode.
 * @param {object} obj
 * @param {string} prop
 * @returns {boolean}
 */
function canPatchMethod(obj, prop) {
  if (!obj || typeof obj !== "object") return false;
  if (Object.prototype.hasOwnProperty.call(obj, prop)) {
    const desc = Object.getOwnPropertyDescriptor(obj, prop);
    return Boolean(desc && desc.writable);
  }
  return Object.isExtensible(obj);
}

/**
 * Install a non-invasive observer on `globalThis.libWrapper` (`register` / `unregister` / `unregister_all`)
 * stored via a module-scoped WeakMap so no extra property is added to `libWrapper`.
 * Falls back cleanly with `attached: false` if `libWrapper` is absent, a fallback shim, or frozen.
 * @param {object} [options]
 * @param {Record<string, unknown>} [options.libWrapper]
 * @returns {LibWrapperObserverHandle}
 */
export function installLibWrapperObserver(options = {}) {
  const lw = /** @type {Record<string, unknown> | undefined} */ (
    options.libWrapper ?? (/** @type {Record<string, unknown>} */ (globalThis).libWrapper)
  );
  if (!lw || typeof lw !== "object") {
    return {attached: false, getChains: () => [], dispose() {}};
  }

  const existing = libWrapperObservers.get(lw);
  if (existing) return existing;

  if (typeof lw.register !== "function" || lw.is_fallback === true || !canPatchMethod(lw, "register")) {
    return {attached: false, getChains: () => [], dispose() {}};
  }

  const origRegister = /** @type {Function} */ (lw.register);
  const hasOwnRegister = Object.prototype.hasOwnProperty.call(lw, "register");
  const origUnregister = typeof lw.unregister === "function" && canPatchMethod(lw, "unregister")
    ? /** @type {Function} */ (lw.unregister)
    : null;
  const hasOwnUnregister = Object.prototype.hasOwnProperty.call(lw, "unregister");
  const origUnregisterAll = typeof lw.unregister_all === "function" && canPatchMethod(lw, "unregister_all")
    ? /** @type {Function} */ (lw.unregister_all)
    : null;
  const hasOwnUnregisterAll = Object.prototype.hasOwnProperty.call(lw, "unregister_all");

  let nextOrder = 0;
  /** @type {Array<{ regId: number | null; moduleId: string; target: string; mode: string; order: number }>} */
  const entries = [];

  /**
   * @this {unknown}
   * @param {unknown} packageId
   * @param {unknown} target
   * @param {unknown} fn
   * @param {unknown} [type]
   * @param {...unknown} rest
   * @returns {unknown}
   */
  const wrappedRegister = function wrappedLibWrapperRegister(packageId, target, fn, type, ...rest) {
    const res = Reflect.apply(origRegister, this, [packageId, target, fn, type, ...rest]);
    try {
      const moduleId = typeof packageId === "string" && packageId.trim() ? packageId.trim() : "unknown";
      const targetStr = typeof target === "string" ? target.trim() : "";
      const regId = typeof res === "number" && Number.isFinite(res) ? res : null;
      const mode = typeof type === "string" && type.trim() ? type.trim().toUpperCase() : "WRAPPER";
      if (targetStr) {
        for (let i = entries.length - 1; i >= 0; i--) {
          const item = entries[i];
          const sameRegId = regId !== null && item.regId === regId;
          const sameModuleTarget = item.moduleId === moduleId && item.target === targetStr;
          if (sameRegId || sameModuleTarget) {
            entries.splice(i, 1);
          }
        }
        entries.push({regId, moduleId, target: targetStr, mode, order: nextOrder++});
      }
    } catch {
      // Never disturb libWrapper.register return value or error flow.
    }
    return res;
  };

  /**
   * @this {unknown}
   * @param {unknown} packageId
   * @param {unknown} targetOrId
   * @param {...unknown} rest
   * @returns {unknown}
   */
  const wrappedUnregisterFn = function wrappedLibWrapperUnregister(packageId, targetOrId, ...rest) {
    const res = Reflect.apply(/** @type {Function} */ (origUnregister), this, [packageId, targetOrId, ...rest]);
    try {
      const moduleId = typeof packageId === "string" && packageId.trim() ? packageId.trim() : "";
      if (typeof targetOrId === "number") {
        for (let i = entries.length - 1; i >= 0; i--) {
          if (entries[i].regId === targetOrId && (!moduleId || entries[i].moduleId === moduleId)) {
            entries.splice(i, 1);
          }
        }
      } else if (typeof targetOrId === "string") {
        const targetStr = targetOrId.trim();
        for (let i = entries.length - 1; i >= 0; i--) {
          if (entries[i].target === targetStr && (!moduleId || entries[i].moduleId === moduleId)) {
            entries.splice(i, 1);
          }
        }
      }
    } catch {
      // Ignore observer cleanup failures.
    }
    return res;
  };
  const wrappedUnregister = origUnregister ? wrappedUnregisterFn : null;

  /**
   * @this {unknown}
   * @param {unknown} packageId
   * @param {...unknown} rest
   * @returns {unknown}
   */
  const wrappedUnregisterAllFn = function wrappedLibWrapperUnregisterAll(packageId, ...rest) {
    const res = Reflect.apply(/** @type {Function} */ (origUnregisterAll), this, [packageId, ...rest]);
    try {
      const moduleId = typeof packageId === "string" && packageId.trim() ? packageId.trim() : "";
      if (moduleId) {
        for (let i = entries.length - 1; i >= 0; i--) {
          if (entries[i].moduleId === moduleId) {
            entries.splice(i, 1);
          }
        }
      }
    } catch {
      // Ignore observer cleanup failures.
    }
    return res;
  };
  const wrappedUnregisterAll = origUnregisterAll ? wrappedUnregisterAllFn : null;

  const restore = () => {
    try {
      if (lw.register === wrappedRegister) {
        if (hasOwnRegister) lw.register = origRegister;
        else delete lw.register;
      }
      if (wrappedUnregister && origUnregister && lw.unregister === wrappedUnregister) {
        if (hasOwnUnregister) lw.unregister = origUnregister;
        else delete lw.unregister;
      }
      if (wrappedUnregisterAll && origUnregisterAll && lw.unregister_all === wrappedUnregisterAll) {
        if (hasOwnUnregisterAll) lw.unregister_all = origUnregisterAll;
        else delete lw.unregister_all;
      }
    } catch {
      // Ignore teardown failures.
    }
  };

  try {
    lw.register = wrappedRegister;
    if (wrappedUnregister) lw.unregister = wrappedUnregister;
    if (wrappedUnregisterAll) lw.unregister_all = wrappedUnregisterAll;
  } catch {
    restore();
    return {attached: false, getChains: () => [], dispose() {}};
  }

  /** @type {LibWrapperObserverHandle} */
  const handle = {
    attached: true,
    getChains() {
      /** @type {Map<string, Array<{ moduleId: string; mode: string; order: number }>>} */
      const byTarget = new Map();
      for (const item of entries) {
        let list = byTarget.get(item.target);
        if (!list) {
          list = [];
          byTarget.set(item.target, list);
        }
        list.push({moduleId: item.moduleId, mode: item.mode, order: item.order});
      }
      /** @type {Array<{ target: string; wrappers: Array<{ moduleId: string; mode: string; order: number }> }>} */
      const chains = [];
      for (const [target, wrappers] of byTarget.entries()) {
        wrappers.sort((a, b) => a.order - b.order);
        chains.push({target, wrappers});
      }
      return chains;
    },
    dispose() {
      restore();
      libWrapperObservers.delete(lw);
    }
  };

  libWrapperObservers.set(lw, handle);
  return handle;
}

/**
 * Safely inspect public/readable `lib-wrapper` chain info or observer-captured registrations
 * without writing state or assuming private undocumented fields.
 * @param {object} [env]
 * @param {{ get(id: string): { active?: boolean; api?: Record<string, unknown> } | undefined }} [env.modules]
 * @param {Record<string, unknown>} [env.libWrapper]
 * @returns {WrapperProbeResult}
 */
export function readLibWrapperChains(env = {}) {
  try {
    const modules = env.modules ?? (typeof game !== "undefined" ? game?.modules : undefined);
    const mod = modules?.get?.("lib-wrapper");
    if (!mod || !mod.active) {
      return normalizeWrapperProbe({state: "absent", chains: []});
    }

    const api = /** @type {Record<string, unknown> | undefined} */ (mod.api);
    const lwGlobal = env.libWrapper ?? (/** @type {Record<string, unknown> | undefined} */ (/** @type {Record<string, unknown>} */ (globalThis).libWrapper));

    if (api && typeof api.getChains === "function") {
      return normalizeWrapperProbe(api.getChains());
    }
    if (api && "chains" in api) {
      return normalizeWrapperProbe({state: "ok", chains: api.chains});
    }
    if (lwGlobal && typeof lwGlobal.getChains === "function") {
      return normalizeWrapperProbe(lwGlobal.getChains());
    }
    if (lwGlobal && Array.isArray(lwGlobal.chains)) {
      return normalizeWrapperProbe({state: "ok", chains: lwGlobal.chains});
    }

    if (lwGlobal && lwGlobal.wrappers instanceof Map) {
      /** @type {Array<{ target: string; wrappers: unknown[] }>} */
      const chains = [];
      for (const [target, wrappers] of lwGlobal.wrappers.entries()) {
        if (typeof target !== "string" || !Array.isArray(wrappers)) {
          return normalizeWrapperProbe({state: "unreadable", chains: []});
        }
        chains.push({target, wrappers});
      }
      return normalizeWrapperProbe({state: "ok", chains});
    }

    const observer = lwGlobal && typeof lwGlobal === "object" ? libWrapperObservers.get(lwGlobal) : undefined;
    if (observer?.attached) {
      return normalizeWrapperProbe({state: "ok", chains: observer.getChains()});
    }

    return normalizeWrapperProbe({state: "unreadable", chains: []});
  } catch {
    return normalizeWrapperProbe({state: "unreadable", chains: []});
  }
}
