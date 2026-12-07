// What a Slack admin receives from the sign-in watch, recorded on the wire (the Slack Web API
// calls the gateway makes): one `conversations.open` with the admin's id, then one
// `chat.postMessage` into the direct message it opened, carrying the alert's text as-is. Routing
// the alert through the per-chat-system admin helper (src/gateway/admin-alerts.ts) must leave
// exactly these calls unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

type Loose = any;

// The watch is typed from its JavaScript defaults; its test seams take loose fakes here.
const { claudeLoginWatchTick, loginAlertText, CLAUDE_LOGIN_ALERT_META_KEY }: Loose = await import("../src/gateway/login-watch.js");
const { createPlatformTransports } = await import("../src/platforms/boot.js");
const { resetTransports } = await import("../src/platforms/live.js");
const { setUser } = await import("../src/config/store.js");
const { metaSet } = await import("../src/db/index.js");

const NOW = Date.UTC(2026, 8, 2, 12, 0, 0);
const HOUR = 3_600_000;

function fakeSlack() {
  const calls: Array<{ method: string; args: Loose }> = [];
  const client = {
    conversations: { open: async (args: Loose) => { calls.push({ method: "conversations.open", args }); return { ok: true, channel: { id: `D_${args.users}` } }; } },
    chat: { postMessage: async (args: Loose) => { calls.push({ method: "chat.postMessage", args }); return { ok: true, ts: "1700000000.000100", channel: args.channel }; } },
  };
  const manager = { snapshot: () => ({ connected: true, teamId: "T_CHAR" }), getClient: () => client };
  return { calls, manager };
}

test("a Slack admin gets the sign-in alert as one direct message, exactly as before", async () => {
  resetTransports();
  metaSet(CLAUDE_LOGIN_ALERT_META_KEY, "");
  await setUser("UCHARADMIN1", { name: "Char Admin", isAdmin: true, approved: true });
  const { calls, manager } = fakeSlack();
  // The daemon registers Slack's live connection at boot (src/platforms/boot.js), and the alert
  // goes through it.
  createPlatformTransports({ slack: manager, log: { log() {}, warn() {}, error() {} } } as Loose);
  const login = { kind: "operator", configDir: "/home/op/.claude", expiresAt: NOW + 30 * HOUR };
  const result = await claudeLoginWatchTick({
    now: () => NOW,
    log: { warn() {} },
    resolve: () => login,
    admins: async () => ["UCHARADMIN1"],
    readMark: () => "",
    writeMark: () => {},
  });
  assert.equal(result.sent, 1);
  const text = loginAlertText({ login, alertClass: "expiring", now: NOW });
  assert.deepEqual(calls.map((c) => c.method), ["conversations.open", "chat.postMessage"]);
  assert.deepEqual(calls[0].args, { users: "UCHARADMIN1" });
  // Top level in the direct message, plain text: no thread, no blocks, nothing else.
  assert.deepEqual(calls[1].args, { channel: "D_UCHARADMIN1", text });
  resetTransports();
});
