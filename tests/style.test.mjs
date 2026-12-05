import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

const read = path => readFileSync(new URL(`../module/${path}`, import.meta.url), "utf8");
const css = read("styles/runtime-monitor.css");
const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");

test("workbench consumes the synced Bifrost theme", () => {
  assert.deepEqual(JSON.parse(read("module.json")).styles, ["styles/shared/theme.css", "styles/runtime-monitor.css"]);
  assert.match(read("styles/shared/theme.css"), /^\/\* Generated from bifrost\/src\/theme\.css\. /);
  assert.match(read("scripts/workbench.mjs"), /classes: \["runtime-monitor-app", "bifrost-theme"\]/);
});

test("component colors come only from shared tokens", () => {
  assert.doesNotMatch(withoutComments, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|(?<![\w-])(?:white|black)(?![\w-])/i, "no literal colors");
  assert.doesNotMatch(withoutComments, /--bf-[\w-]+\s*:/, "tokens are defined only by the shared theme");
  assert.doesNotMatch(withoutComments, /--rm-/, "no local palette variables");
  assert.doesNotMatch(withoutComments, /--color-(?!scheme)/, "no direct Foundry palette variables");
  assert.doesNotMatch(withoutComments, /theme-(?:dark|light)|prefers-color-scheme/, "no per-theme rules");
  assert.doesNotMatch(withoutComments, /\.window-content[^{]*\{[^}]*background/, "the shared theme paints the window surface");
  for (const status of ["info", "success", "warning", "danger"]) {
    assert.ok(withoutComments.includes(`color-mix(in srgb, var(--bf-${status}) 12%, transparent)`), `${status} fill`);
    assert.ok(withoutComments.includes(`color-mix(in srgb, var(--bf-${status}) 45%, transparent)`), `${status} border`);
  }
});

test("button resets leave component colors to their own classes", () => {
  assert.match(css, /\.rm-shell :where\(button\) \{[^}]*color: inherit;/);
  assert.doesNotMatch(withoutComments, /\.rm-shell button\b/);
});

test("controls expose keyboard focus, pressed and selected state", () => {
  assert.match(css, /\.runtime-monitor-app :is\(button, a, input, select, textarea, summary\):focus-visible \{\s*outline: 2px solid var\(--bf-focus\);/);
  assert.match(css, /\.rm-pill\[aria-pressed="true"\] \{[^}]*background: var\(--bf-selected\);/);
  assert.match(css, /\.rm-tab\[aria-selected="true"\] \{[^}]*background: var\(--bf-selected\);/);
  assert.doesNotMatch(css, /is-active/);
  assert.doesNotMatch(read("scripts/workbench.mjs"), /is-active/);
});

test("type scale stays on the shared steps", () => {
  const sizes = new Set([...withoutComments.matchAll(/font-size: ([^;]+);/g)].map(match => match[1]));
  assert.deepEqual([...sizes].sort(), ["11px", "12px", "13px", "16px"]);
});
