// The Slack scope check's admin alert (src/slack/app.js notifyAdminsScopes) goes through the one
// admin-alert helper (src/gateway/admin-alerts.ts): a Slack admin through the connecting client,
// exactly as before (conversations.open, then chat.postMessage with the Slack-formatted text), and
// an admin who works on Microsoft Teams through Teams' live connection, with the link written out.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

type Loose = any;

const { notifyAdminsScopes }: Loose = await import("../src/slack/app.js");
const { formatScopeWarning }: Loose = await import("../src/slack/scope-check.js");
const { registerTransport, resetTransports } = await import("../src/platforms/live.js");
const { getUsers, setUser } = await import("../src/config/store.js");

const SLACK_ADMIN = "USCOPEADM1";
const TEAMS_ADMIN = "29:scope-teams-admin";

test("the missing-scope alert reaches a Slack admin as before and a Teams admin on Teams", async () => {
  // Only these two admins: drop any admin another test file left in the shared scratch database.
  for (const [id, user] of Object.entries((await getUsers()) as Record<string, Loose>)) if (user?.isAdmin) await setUser(id, { ...user, isAdmin: false });
  await setUser(SLACK_ADMIN, { name: "Scope Admin", isAdmin: true, approved: true });
  await setUser(TEAMS_ADMIN, { name: "Scope Admin (Teams)", isAdmin: true, approved: true, platform: "msteams" });
  const calls: Array<{ method: string; args: Loose }> = [];
  const client = {
    conversations: { open: async (args: Loose) => { calls.push({ method: "conversations.open", args }); return { ok: true, channel: { id: `D_${args.users}` } }; } },
    chat: { postMessage: async (args: Loose) => { calls.push({ method: "chat.postMessage", args }); return { ok: true, ts: "1700000000.000200", channel: args.channel }; } },
  };
  const teamsSent: Loose[] = [];
  const teams = {
    platform: "msteams",
    capabilities: {},
    ready: () => true,
    openDm: async (userId: string) => `dm:${userId}`,
    post: async (message: Loose) => { teamsSent.push(message); return { messageId: "t1", conversationId: message.conversationId }; },
  };
  resetTransports();
  // Slack is connecting: its live connection is not registered yet, only the client is held.
  registerTransport("msteams", { snapshot: () => ({ connected: true }), getConnector: () => teams } as Loose);
  const missing = ["im:write"];
  const result = await notifyAdminsScopes(client, missing);
  assert.equal(result.sent, 2);
  assert.deepEqual(calls.map((c) => c.method), ["conversations.open", "chat.postMessage"]);
  assert.deepEqual(calls[0].args, { users: SLACK_ADMIN });
  assert.deepEqual(calls[1].args, { channel: `D_${SLACK_ADMIN}`, text: formatScopeWarning(missing) });
  assert.equal(teamsSent.length, 1);
  assert.equal(teamsSent[0].conversationId, `dm:${TEAMS_ADMIN}`);
  assert.equal(teamsSent[0].text, formatScopeWarning(missing, { slackLinks: false }));
  assert.match(teamsSent[0].text, /Open https:\/\/api\.slack\.com\/apps → this app/);
  resetTransports();
});
