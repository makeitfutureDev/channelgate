// The Admin API guard around the per-harness on/off switch: the daemon must never be saved into a
// state where it has no engine to run, or where the default engine is one the admin just turned
// off. Exercises the real router over a live HTTP listener.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { settingsPageSource, settingsShellSections } from "./settings-release.js";
import { createServer } from "node:http";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { createSettingsRouter } = await import("../src/web/routes/settings.js");
const { saveSettings, getEngine, isEngineEnabled, getEngineFallback, getEngineFallbackMode } = await import("../src/config/settings.js");

const app = express();
app.use(express.json());
app.use("/api", createSettingsRouter({}));
const server = createServer(app);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}/api`;
test.after(() => server.close());

const putSettings = async (body) => {
  const res = await fetch(`${base}/settings`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

test("disabling every harness is refused", async () => {
  saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });
  const res = await putSettings({ engineEnabled: { claude: false, codex: false } });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /at least one engine/i);
  assert.equal(isEngineEnabled("claude"), true, "the refused patch must not have been applied");
});

test("a partial map only changes the engines it names", async () => {
  saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });
  const res = await putSettings({ engineEnabled: { codex: false, bogus: false } });
  assert.equal(res.status, 200);
  assert.equal(isEngineEnabled("codex"), false);
  assert.equal(isEngineEnabled("claude"), true);
  assert.equal(isEngineEnabled("bogus"), false, "an unknown id is dropped, never stored");
});

test("the default engine is validated against the enable state being saved in the SAME request", async () => {
  saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });

  const conflicting = await putSettings({ engine: "codex", engineEnabled: { codex: false } });
  assert.equal(conflicting.status, 400);
  assert.match(conflicting.body.error, /disabled/i);
  assert.equal(getEngine(), "claude");

  const consistent = await putSettings({ engine: "codex", engineEnabled: { claude: true, codex: true } });
  assert.equal(consistent.status, 200);
  assert.equal(getEngine(), "codex");
});

test("the failover toggle accepts both the canonical and the legacy key, writing only the canonical one", async () => {
  saveSettings({ engine: "claude", engineFallback: true, codexFallback: undefined });
  assert.equal((await putSettings({ engineFallback: false })).status, 200);
  assert.equal(getEngineFallback(), false);
  assert.equal((await putSettings({ codexFallback: true })).status, 200);
  assert.equal(getEngineFallback(), true, "an older UI's key still works");
});

test("the failover MODE defaults to automatic, accepts \"ask\", and ignores anything else", async () => {
  saveSettings({ engineFallbackMode: undefined });
  assert.equal(getEngineFallbackMode(), "auto");
  assert.equal((await putSettings({ engineFallbackMode: "ask" })).status, 200);
  assert.equal(getEngineFallbackMode(), "ask");
  assert.equal((await putSettings({ engineFallbackMode: "bogus" })).status, 200);
  assert.equal(getEngineFallbackMode(), "ask", "an unknown value is dropped, not stored");
  saveSettings({ engineFallbackMode: "auto" });
});

test("the admin UI renders the harness switches and saves both engine settings", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const client = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  // The Agent defaults and Engine licenses sections are the admin shell's, or the dashboard
  // release's Settings page's once it renders every section (ui/admin-pages/settings/).
  if (!settingsShellSections()) {
    const page = settingsPageSource();
    assert.match(page, /id: "engine-enabled-box"/);
    assert.match(page, /id: "set-engine-fallback"/);
    assert.doesNotMatch(page + html, /set-codex-fallback/, "the Codex-only wording is gone");
    assert.match(page, /\$\("set-engine-fallback"\)\.checked = s\.engineFallback !== false/);
    assert.match(page, /engineFallback: \$\("set-engine-fallback"\)\.checked/);
    assert.match(page, /id: "set-engine-fallback-mode"/);
    assert.match(page, /\$<HTMLSelectElement>\("set-engine-fallback-mode"\)\.value = s\.engineFallbackMode \|\| "auto"/);
    assert.match(page, /engineFallbackMode: \$<HTMLSelectElement>\("set-engine-fallback-mode"\)\.value/);
    // The switches are the shell's live map, saved with the page's Save.
    assert.match(page, /engineEnabled: \{ \.\.\.\(engines\?\.enabled\(\) \?\? \{\}\) \}/);
    assert.match(client, /enabled: \(\) => ENGINE_ENABLED/);
    assert.match(client, /function licenseEnv\([^)]*\) \{\s*return \{ manifests: ENGINE_MANIFESTS, enabled: ENGINE_ENABLED,/);
    assert.match(client, /mountLicensePicker\(\{[^}]*env: \(\) => licenseEnv\(/);
    assert.doesNotMatch(client, /ENGINE_MANIFESTS\.map\(\(m\) => `<option/, "no picker lists the whole manifest");
    return;
  }

  assert.match(html, /id="engine-enabled-box"/);
  assert.match(html, /id="set-engine-fallback"/);
  assert.doesNotMatch(html, /id="set-codex-fallback"/, "the Codex-only wording is gone");
  assert.match(client, /set-engine-fallback"\)\.checked = s\.engineFallback !== false/);
  assert.match(client, /engineFallback: document\.getElementById\("set-engine-fallback"\)\.checked/);
  assert.match(html, /id="set-engine-fallback-mode"/);
  assert.match(client, /set-engine-fallback-mode"\)\.value = s\.engineFallbackMode \|\| "auto"/);
  assert.match(client, /engineFallbackMode: document\.getElementById\("set-engine-fallback-mode"\)\.value/);
  assert.match(client, /engineEnabled: \{ \.\.\.ENGINE_ENABLED \}/);
  // Every engine picker is built from the enabled set, so a disabled license can't be chosen:
  // app.js hands each picker the live map, and the picker (admin-licenses.js) filters by it.
  assert.match(client, /function licenseEnv\([^)]*\) \{\s*return \{ manifests: ENGINE_MANIFESTS, enabled: ENGINE_ENABLED,/);
  assert.match(client, /mountLicensePicker\(\{[^}]*env: \(\) => licenseEnv\(/);
  assert.doesNotMatch(client, /ENGINE_MANIFESTS\.map\(\(m\) => `<option/, "no picker lists the whole manifest");
});

test("a license switched off is offered by no admin UI picker", async () => {
  const picker = await import("../public/admin-licenses.js");
  const manifests = [
    { id: "claude", harness: "claude", harnessLabel: "Claude Code", label: "Claude" },
    { id: "codex", harness: "codex", harnessLabel: "Codex", label: "Codex" },
    { id: "codex-eu", harness: "codex", harnessLabel: "Codex", label: "Codex EU", licenseLabel: "Codex EU" },
  ];
  const env = (enabled) => ({ manifests, enabled, policy: null });
  assert.deepEqual(picker.usableLicenses(env({ claude: true, codex: true, "codex-eu": false }), "codex"), ["codex"]);
  assert.deepEqual(picker.selectableHarnesses(env({ claude: true, codex: false, "codex-eu": false })).map((h) => h.id), ["claude"], "a harness with no license left is not offered");
  assert.deepEqual(picker.engineChoices(env({ claude: true, codex: false, "codex-eu": true })), [{ id: "claude", label: "Claude Code" }, { id: "codex-eu", label: "Codex" }]);
  assert.deepEqual(picker.resolveLicensePick(env({ claude: true, codex: false, "codex-eu": true }), { harness: "codex" }), { engine: "codex-eu", licensePool: "" });
});
