import {readFileSync, readdirSync} from "node:fs";
import {
  ASSET_KINDS,
  ATTRIBUTION_SOURCES,
  CAP_STATUSES,
  FRAME_SOURCES,
  LOCALE_PREFIX,
  MONITOR_TABS,
  SAMPLER_STATUSES,
  SOCKET_SCOPES,
  WATERFALL_PHASES,
  WRAPPER_STATES
} from "../module/scripts/constants.mjs";

const root = new URL("../", import.meta.url);
const read = path => JSON.parse(readFileSync(new URL(path, root), "utf8"));
const scripts = new URL("module/scripts/", root);

// Keys constructed from a fixed prefix plus a domain value, e.g. `RUNTIMEMONITOR.Tab.${tab}`.
const DYNAMIC = {
  [`${LOCALE_PREFIX}Tab.`]: MONITOR_TABS,
  [`${LOCALE_PREFIX}Phase.`]: WATERFALL_PHASES,
  [`${LOCALE_PREFIX}Attribution.`]: ATTRIBUTION_SOURCES,
  [`${LOCALE_PREFIX}WrapperState.`]: WRAPPER_STATES,
  [`${LOCALE_PREFIX}CapStatus.`]: CAP_STATUSES,
  [`${LOCALE_PREFIX}FrameSource.`]: FRAME_SOURCES,
  [`${LOCALE_PREFIX}SocketScope.`]: SOCKET_SCOPES,
  [`${LOCALE_PREFIX}AssetKind.`]: ["all", ...ASSET_KINDS],
  [`${LOCALE_PREFIX}SamplerStatus.`]: SAMPLER_STATUSES
};

const keyPattern = new RegExp(`\\b${LOCALE_PREFIX.replace(".", "\\.")}[A-Za-z0-9_.-]+`, "g");
const keys = new Set();
for (const file of readdirSync(scripts).filter(file => file.endsWith(".mjs"))) {
  const source = readFileSync(new URL(file, scripts), "utf8");
  for (const [key] of source.matchAll(keyPattern)) {
    if (!key.endsWith(".")) {
      keys.add(key);
    } else if (DYNAMIC[key]) {
      for (const value of DYNAMIC[key]) keys.add(`${key}${value}`);
    } else {
      console.error(`Unregistered dynamic key prefix: ${key}`);
      process.exitCode = 1;
    }
  }
}

const en = read("module/lang/en.json");
const cn = read("module/lang/cn.json");
const issues = {
  "Missing en": [...keys].filter(key => !Object.hasOwn(en, key)),
  "Missing cn": [...keys].filter(key => !Object.hasOwn(cn, key)),
  "Unused en": Object.keys(en).filter(key => !keys.has(key)),
  "Unused cn": Object.keys(cn).filter(key => !keys.has(key)),
  enOnly: Object.keys(en).filter(key => !Object.hasOwn(cn, key)),
  cnOnly: Object.keys(cn).filter(key => !Object.hasOwn(en, key))
};
for (const [kind, list] of Object.entries(issues)) {
  if (!list.length) continue;
  console.error(`${kind} keys: ${list.join(", ")}`);
  process.exitCode = 1;
}
if (!process.exitCode) {
  console.log(`Localization OK: ${keys.size} used keys, ${Object.keys(en).length} en / ${Object.keys(cn).length} cn entries`);
}
