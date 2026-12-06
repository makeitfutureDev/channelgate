import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { settingsShellSections } from "./settings-release.js";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const client = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
// The Apps & integrations section is the admin shell's, or the dashboard release's Settings page's
// once it renders every section (ui/admin-pages/settings/integrations.ts; its chat-system wording
// still comes from the shell).
const shell = settingsShellSections();
const page = shell ? "" : readFileSync(new URL("../ui/admin-pages/settings/integrations.ts", import.meta.url), "utf8");

test("admin UI exposes Personal and SDK Composio modes with a write-only SDK key", () => {
  if (!shell) {
    assert.match(page, /h\("select", \{ attrs: \{ id: "set-composio-mode" \} \}/);
    assert.match(page, /value: "personal"/);
    assert.match(page, /value: "sdk"/);
    // A write-only password input with its clear button: written out, or a declared secret
    // (ui/admin-pages/settings/fields.ts).
    assert.match(page, /id: "set-composio-sdk-key", (?:type: "password"|label: "Composio SDK API key · Enterprise · Beta")/);
    assert.match(page, /(?:id|clearId): "clear-composio-sdk-key"/);
    assert.match(page, /Switching modes never deletes saved personal or channel tokens/);
    assert.doesNotMatch(page + html, /set-default-composio|ch-nodefaulttokens|Org-default tokens/);
    return;
  }
  assert.match(html, /id="set-composio-mode"/);
  assert.match(html, /value="personal"/);
  assert.match(html, /value="sdk"/);
  assert.match(html, /id="set-composio-sdk-key"[^>]*type="password"/);
  assert.match(html, /id="clear-composio-sdk-key"/);
  assert.match(html, /Switching modes never deletes saved personal or channel tokens/);
  assert.doesNotMatch(html, /set-default-composio|ch-nodefaulttokens|Org-default tokens/);
});

test("admin UI loads masked SDK-key state and saves mode independently from credentials", () => {
  if (!shell) {
    assert.match(page, /mode\.value = s\.composioMode === "sdk"/);
    // The key's stored state is its has/last-four pair, never its value.
    assert.match(page, /tokenState\(s\.hasComposioSdkApiKey, s\.composioSdkApiKeyLast4\)|\{ has: "hasComposioSdkApiKey", last4: "composioSdkApiKeyLast4" \}/);
    assert.match(page, /composioMode: mode\.value/);
    // Mode and credentials are separate fields of one form: the key is sent only when typed, and
    // its clear flag only when armed (written out, or a declared secret's).
    assert.match(page, /form\.composioSdkApiKey = sdkKey\.value\(\)|setting\("composioSdkApiKey", \{ kind: "secret", clear: "clearComposioSdkApiKey" \}/);
    assert.match(page, /form\.clearComposioSdkApiKey = true|clear: "clearComposioSdkApiKey"/);
    return;
  }
  assert.match(client, /set-composio-mode"\)\.value = s\.composioMode/);
  assert.match(client, /tokenState\(s\.hasComposioSdkApiKey, s\.composioSdkApiKeyLast4\)/);
  assert.match(client, /attachReveal\(document\.getElementById\("set-composio-sdk-key"\), ""\)/);
  assert.match(client, /composioMode: document\.getElementById\("set-composio-mode"\)\.value/);
  assert.match(client, /composioSdkApiKey: tokenValue\(document\.getElementById\("set-composio-sdk-key"\)\)/);
  assert.match(client, /clearComposioSdkApiKey: true/);
});

test("SDK mode explains stable identities, per-thread sessions, and manager-owned shared connections", () => {
  if (!shell) assert.match(page, /Only channel managers manage shared connections/);
  assert.match(client, /Stable identity per Slack user\/channel/);
  assert.match(client, /separate sessions per Slack thread/);
  if (shell) assert.match(client, /Only channel managers manage shared connections/);
  // The channel editor's token state: the legacy one in app.js, or the admin page of the
  // checkout's dashboard release once the shell no longer carries the channel card.
  const editor = html.includes('<template id="channel-card">')
    ? client : readFileSync(new URL("../ui/admin-pages/channels/channel-editor.ts", import.meta.url), "utf8");
  assert.match(editor, /saved · inactive in SDK mode/);
});
