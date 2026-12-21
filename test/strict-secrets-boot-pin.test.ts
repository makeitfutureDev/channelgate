// The strict-secrets default (container-secrets P4) is pinned at boot from what settings.json held
// BEFORE the boot wrote anything (src/server.js: `isOperatorConfigured(getSettings())`, then
// `pinEgressSecretsStrictDefault({ configured })`). The pieces are unit-tested on their own; this
// runs the same composition against a real settings.json on disk, shaped as a gateway from before
// P4 left it, and as a fresh install's installer left it.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { settingsFile } = await import("../src/config/paths.js") as unknown as { settingsFile: () => string };
const { getSettings, getContainerRuntime, pinEgressSecretsStrictDefault } = await import("../src/config/settings.js") as unknown as Record<string, (...args: any[]) => any>;
const { isOperatorConfigured } = await import("../src/config/harden.js") as unknown as { isOperatorConfigured: (settings: unknown) => boolean };

function writeRoot(settings: Record<string, unknown>) {
  mkdirSync(path.dirname(settingsFile()), { recursive: true });
  writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
}
// What src/server.js does at boot, in its order.
function boot() {
  const operatorConfigured = isOperatorConfigured(getSettings());
  pinEgressSecretsStrictDefault({ configured: operatorConfigured });
  return operatorConfigured;
}
const stored = () => JSON.parse(readFileSync(settingsFile(), "utf8")).containerEgressSecretsStrict;

test("src/server.js reads 'configured' before the boot writes, then pins the strict default from it", () => {
  const server = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
  const read = server.indexOf("const operatorConfigured = isOperatorConfigured(getSettings());");
  const pin = server.indexOf("pinEgressSecretsStrictDefault({ configured: operatorConfigured });");
  const password = server.indexOf("ensureAdminPasswordOnFirstBoot({");
  assert.ok(read > 0 && pin > 0, "both steps are still where the boot runs them");
  assert.ok(read < password && password < pin, "read first, the first-boot password next, the pin after it");
});

test("a pre-P4 root (an operator's settings, no stored strict choice) boots pinned OFF; a second boot leaves it", () => {
  writeRoot({ slackBotToken: "xoxb-fixture", slackAppToken: "xapp-fixture", engine: "claude", containerImage: "channelgate/runtime:latest",
    containerIdleMinutes: 10, whisperEnabled: true, adminPassword: "scrypt$fixture" });
  assert.equal(stored(), undefined, "no stored choice before the boot");
  assert.equal(boot(), true, "the root reads as configured");
  assert.equal(stored(), false, "the pin stores false");
  assert.equal(getContainerRuntime().egressSecretsStrict, false, "Settings → Container runtime reads it off");
  assert.equal(boot(), true);
  assert.equal(stored(), false);
});

test("a fresh install (only the installer's own key) boots strict; a stored choice is never touched", () => {
  writeRoot({ whisperEnabled: false });
  assert.equal(boot(), false, "an untouched install");
  assert.equal(stored(), true);
  assert.equal(getContainerRuntime().egressSecretsStrict, true);

  writeRoot({ slackBotToken: "xoxb-fixture", containerEgressSecretsStrict: true });
  assert.equal(boot(), true);
  assert.equal(stored(), true, "an admin's stored choice wins over the upgrade pin");

  writeRoot({});
  assert.equal(boot(), false, "an empty settings file is a fresh install");
  assert.equal(stored(), true);
});
