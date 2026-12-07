import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("the MCP update entry point delegates to the shared transactional starter; Slack only reports results", () => {
  // The typed /update was removed in 0.7.3: the update_gateway tool (and the admin console) start
  // an update. Slack's app.js keeps the confirmation watcher that posts the final result, and
  // starts nothing itself.
  const slack =
    readFileSync(new URL("../src/slack/app.js", import.meta.url), "utf8") +
    readFileSync(new URL("../src/slack/turn/in-thread-commands.ts", import.meta.url), "utf8");
  const mcp = readFileSync(new URL("../src/mcp/tools/channel-admin.js", import.meta.url), "utf8");

  assert.doesNotMatch(slack, /function triggerUpdate/);
  assert.doesNotMatch(slack, /writeUpdateMarker/);
  assert.doesNotMatch(slack, /startUpdate\(/);
  assert.match(slack, /readTerminalUpdateMarker/);
  assert.match(slack, /formatUpdateResult/);

  assert.doesNotMatch(mcp, /writeUpdateMarker/);
  assert.match(mcp, /startUpdate\(\{[\s\S]*source:\s*"mcp"[\s\S]*context:/);
});

test("the admin UI follows its transaction status instead of treating any reboot as success", () => {
  const ui = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

  assert.match(ui, /started\.transaction\.id/);
  assert.match(ui, /health\.update/);
  assert.match(ui, /transaction\.requiredDiskBytes/);
  assert.match(ui, /transaction\.result === "rolled_back"/);
  assert.match(ui, /transaction\.result === "refused"/);
  assert.doesNotMatch(ui, /let sawDown/);
});
