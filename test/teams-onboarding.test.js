import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { settingsShellSections } from "./settings-release.js";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
// The Teams card's copy is index.html's while the admin shell renders the chat connections, and the
// shell's card declaration in app.js once the dashboard release's Settings page renders them.
const shell = settingsShellSections();
const html = shell ? readFileSync(new URL("../public/index.html", import.meta.url), "utf8") : app;
const docs = readFileSync(new URL("../docs/PLATFORMS.md", import.meta.url), "utf8");

test("Teams onboarding uses the official CLI and the ChannelGate event endpoint", () => {
  for (const text of [html, docs]) {
    assert.match(text, /npm install -g @microsoft\/teams\.cli/);
    assert.match(text, /teams login --device-code/);
    assert.match(text, /teams app create/);
    assert.match(text, /\/api\/teams\/messages/);
    assert.match(text, /teams app get .* --install-link/);
  }
});

test("Teams onboarding keeps the HTTP messaging mode of Teams CLI 3.1", () => {
  for (const text of [html, docs]) assert.match(text, /teams app update .*--messaging-mode http --endpoint/);
  assert.match(docs, /checked against CLI\s+3\.1\.0/);
  assert.match(docs, /"socketMode": false/);
  assert.doesNotMatch(docs, /checked against CLI\s+3\.0\.3/);
});

test("the admin UI builds the create command from the configured messaging endpoint", () => {
  assert.match(html, shell ? /id="teams-create-command"/ : /id: "teams-create-command"/);
  assert.match(app, /teams-create-command/);
  assert.match(app, /s\.teams\?\.messagingEndpoint/);
});
