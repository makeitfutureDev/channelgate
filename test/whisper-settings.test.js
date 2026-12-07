import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";
import { settingsPageSource, settingsReleased } from "./settings-release.js";

ensureTestEnv();
const settings = await import("../src/config/settings.js");

test("local Whisper defaults on and a stored false round-trips to the Admin API", () => {
  assert.equal(settings.getWhisperEnabled?.(), true);
  settings.saveSettings({ whisperEnabled: false });
  assert.equal(settings.getWhisperEnabled?.(), false);
  assert.equal(settings.settingsForApi().whisperEnabled, false);
});

test("Admin settings accept only a boolean and the UI loads and saves the toggle", async () => {
  const { planPlainWrite } = await import("../src/web/settings-write.ts");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const client = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

  assert.deepEqual(planPlainWrite({ whisperEnabled: false }), { patch: { whisperEnabled: false } });
  assert.deepEqual(planPlainWrite({ whisperEnabled: "false" }), { patch: {} });
  if (settingsReleased()) {
    // The Settings page of the dashboard release (ui/admin-pages/settings/general.ts): the switch is
    // on unless stored off and saved as a boolean, painted and read by hand or as a declared field
    // (ui/admin-pages/settings/fields.ts declaredField) in the section's group.
    const page = settingsPageSource();
    assert.match(page, /"set-whisper-enabled"/);
    assert.match(page, /whisper\.checked = s\.whisperEnabled !== false|setting\("whisperEnabled", \{ kind: "boolean" \}\),\s*\{ id: "set-whisper-enabled",[^\n]*fallback: true \}/);
    assert.match(page, /form\.whisperEnabled = whisper\.checked|declaredGroup\(ctx, \[[^\]]*\bwhisper\b/);
    return;
  }
  assert.match(html, /id="set-whisper-enabled"/);
  assert.match(client, /set-whisper-enabled"\)\.checked = s\.whisperEnabled !== false/);
  assert.match(client, /whisperEnabled: document\.getElementById\("set-whisper-enabled"\)\.checked/);
});
