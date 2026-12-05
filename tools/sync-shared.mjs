// @ts-check

import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const sharedRepoRoot = resolve(root, "../bifrost");
/** Bifrost modules this project uses. */
const SHARED_FILES = Object.freeze([]);
/** Bifrost stylesheets this project uses. */
const SHARED_STYLES = Object.freeze(["theme.css"]);

/**
 * Sync shared stylesheets from sibling `bifrost` into `runtime-monitor`,
 * or verify parity when `check` is true. Skips cleanly in standalone checkouts.
 * @param {{ check?: boolean }} [options]
 */
export async function syncShared({ check = false } = {}) {
  const syncScript = join(sharedRepoRoot, "tools/sync.mjs");
  try {
    await access(syncScript);
  } catch {
    return { skipped: true, updated: [], checked: [] };
  }
  const { syncBifrost } = await import(pathToFileURL(syncScript).href);
  const res = await syncBifrost({
    sourceRoot: sharedRepoRoot,
    consumerRoot: root,
    files: SHARED_FILES,
    styles: SHARED_STYLES,
    check,
  });
  return { skipped: false, ...res };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const check = process.argv.includes("--check");
  const result = await syncShared({ check });
  if (result.skipped) {
    console.log("Skipped shared sync: sibling bifrost not found");
  } else if (check) {
    console.log(`Verified ${result.checked.length} shared bifrost files in runtime-monitor`);
  } else {
    console.log(
      `Synced ${result.checked.length} shared bifrost files (${result.updated.length} updated) in runtime-monitor`,
    );
  }
}
