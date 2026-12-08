// The suite must not see the serving deployment's configuration: the live updater runs `npm test`
// with the daemon's environment (real Slack tokens, public URL, license payload, approval secret).
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { testEnvironment, isDeploymentVariable, TEST_SSH_ACCESS_DIR } = await import("../scripts/test-env.mjs");
const { sshAccessDir, DEFAULT_SSH_ACCESS_DIR } = await import("../src/config/paths.js");
const { sshAccessState, exportHostAuthorizedKeys } = await import("../src/gateway/ssh-access.js");

test("deployment configuration is stripped; the OS environment and test switches survive", () => {
  const daemon = {
    PATH: "/usr/bin", HOME: "/home/op", LANG: "C.UTF-8", TZ: "Europe/Bucharest", NODE_OPTIONS: "--x",
    SLACK_BOT_TOKEN: "xoxb-live", SLACK_APP_TOKEN: "xapp-live", SLACK_SIGNING_SECRET: "s",
    GATEWAY_PUBLIC_URL: "https://gw.example", GATEWAY_APPLE_APP_IDS: "x",
    CHANNELGATE_DIR: "/srv/cg", CHANNELGATE_DB: "/srv/cg/gateway.db", CHANNELGATE_LICENSE_PAYLOAD: "p",
    CLAUDE_GATEWAY_DIR: "/old", CG_APPROVAL_SECRET: "secret", CG_UPDATE_OWNER_TOKEN: "t",
    CG_SLACK_TEAM_ID: "T1", CG_WORKSPACE_DIR: "/w", CG_TEST_SCRATCH: "/tmp/x", CG_TRUST_PROXY: "cloudflare",
    COMPOSIO_MCP_URL: "u", SUPABASE_ACCESS_TOKEN: "sbp", TEAMS_APP_PASSWORD: "p", GOOGLE_CHAT_SUBSCRIPTION: "s",
    PORT: "3000", ADMIN_PASSWORD: "pw", SESSION_KEEPALIVE: "1", MCP_TOOL_TIMEOUT: "9",
    CG_LIVE_CONTAINER: "1", CG_LIVE_IMAGE: "img", CG_BROWSER_EXECUTABLE: "/chrome", CG_UI_SCREENSHOTS: "1",
    CG_ACTIVITY_SCREENSHOT: "1",
  };
  const env = testEnvironment(daemon);
  assert.deepEqual(Object.keys(env).sort(), [
    "CG_ACTIVITY_SCREENSHOT", "CG_BROWSER_EXECUTABLE", "CG_LIVE_CONTAINER", "CG_LIVE_IMAGE", "CG_UI_SCREENSHOTS",
    "CHANNELGATE_SSH_DIR", "HOME", "LANG", "NODE_OPTIONS", "PATH", "TZ",
  ]);
  assert.equal(isDeploymentVariable("CG_GATEWAY_CAPABILITY"), true);
  assert.equal(isDeploymentVariable("PATHEXT"), false);
});

test("run-tests.mjs spawns the suite with the scrubbed environment", async () => {
  const { readFileSync } = await import("node:fs");
  const runner = readFileSync(new URL("../scripts/run-tests.mjs", import.meta.url), "utf8");
  assert.match(runner, /import \{ testEnvironment \} from "\.\/test-env\.mjs";/);
  assert.match(runner, /const testEnv = testEnvironment\(process\.env\);/);
  assert.match(runner, /env: testEnv,/);
});

// The host's SSH access directory is outside every runtime root: on a host that serves SSH access
// a test that registered a key rewrote the SERVING gateway's authorized_keys from its scratch
// database. The suite's environment points that directory at a path that does not exist.
test("the suite never sees the host's SSH access directory", () => {
  assert.equal(testEnvironment({ CHANNELGATE_SSH_DIR: DEFAULT_SSH_ACCESS_DIR }).CHANNELGATE_SSH_DIR, TEST_SSH_ACCESS_DIR);
  assert.equal(testEnvironment({}).CHANNELGATE_SSH_DIR, TEST_SSH_ACCESS_DIR);
  assert.notEqual(TEST_SSH_ACCESS_DIR, DEFAULT_SSH_ACCESS_DIR);
});

test("a test process that called ensureTestEnv() exports no host key list", () => {
  assert.notEqual(sshAccessDir(), DEFAULT_SSH_ACCESS_DIR, "the default directory is not what a test resolves");
  assert.equal(sshAccessState().configured, false, "SSH access reads as not set up");
  const exported = exportHostAuthorizedKeys();
  assert.equal(exported.written, false, "nothing is written anywhere");
});

// A test that starts the gateway's MCP server as a child with a hand-built environment drops
// whatever the suite pinned. Such a child that registers a key exports the key list of its scratch
// database to the DEFAULT directory: on a host that serves SSH access, over the serving gateway's.
test("every hand-built environment for a gateway child names the SSH access directory", () => {
  const dir = import.meta.dirname;
  const missing = [];
  for (const name of readdirSync(dir)) {
    if (!/\.test\.(js|ts)$/.test(name)) continue;
    const text = readFileSync(path.join(dir, name), "utf8");
    if (!/args: \["src\/mcp\/gateway-server\.js"\]/.test(text)) continue;
    if (!/^\s+CHANNELGATE_DIR:/m.test(text)) continue; // spreads process.env, which carries the pin
    if (!/^\s+CHANNELGATE_SSH_DIR:/m.test(text)) missing.push(name);
  }
  assert.deepEqual(missing, [], "add CHANNELGATE_SSH_DIR: process.env.CHANNELGATE_SSH_DIR to the child's environment");
});
