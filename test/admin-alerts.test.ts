// Admin alerts reach each organization admin on their own chat system (src/gateway/admin-alerts.ts),
// through that system's live connection (src/platforms/live.js) and postDirectMessage. Three fake
// connectors stand in for Slack, Microsoft Teams and Google Chat.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

type Loose = any;

const { alertAdmins, adminAlertPeople, __setAdminAlertTransport } = await import("../src/gateway/admin-alerts.ts");
// The watch is typed from its JavaScript defaults; its test seams take loose fakes here.
const { claudeLoginWatchTick, licenseLoginWatchTick, CLAUDE_LOGIN_ALERT_META_KEY }: Loose = await import("../src/gateway/login-watch.js");
const { registerTransport, resetTransports } = await import("../src/platforms/live.js");
const { setUser } = await import("../src/config/store.js");
const { setActivityIdentities } = await import("../src/config/activity-identities.js");
const { metaSet } = await import("../src/db/index.js");

const SLACK_ADMIN = "UALERTADM1";
const TEAMS_ADMIN = "29:alert-teams-admin";
const CHAT_ADMIN = "users/700000000000000000001";
const LINKED_MAIN = "UALERTLINK1"; // a person's Slack account …
const LINKED_TEAMS = "29:alert-linked-teams"; // … and their Teams account, linked to it
const MEMBER = "UALERTMEMBER";
const MEMBER_TEAMS = "29:alert-member";

await setUser(SLACK_ADMIN, { name: "Slack Admin", isAdmin: true, approved: true });
await setUser(TEAMS_ADMIN, { name: "Teams Admin", isAdmin: true, approved: true, platform: "msteams" });
await setUser(CHAT_ADMIN, { name: "Chat Admin", isAdmin: true, approved: true, platform: "googlechat" });
await setUser(LINKED_MAIN, { name: "Linked Admin", isAdmin: true, approved: true });
await setUser(LINKED_TEAMS, { name: "Linked Admin (Teams)", isAdmin: true, approved: true, platform: "msteams" });
await setActivityIdentities(LINKED_MAIN, [LINKED_TEAMS]);
await setUser(MEMBER, { name: "Member", approved: true });
await setUser(MEMBER_TEAMS, { name: "Member (Teams)", approved: true, platform: "msteams" });

type Sent = { platform: string; userId: string; conversationId: string; text: string };

// One fake chat system: openDm answers `dm:<user>` (or "" for a user it cannot reach), post records
// the message and returns a receipt. `fail` makes posts to a user throw.
function fakeSystem(platform: string, sent: Sent[], { unreachable = [] as string[], fail = [] as string[] } = {}) {
  const opened = new Map<string, string>();
  const connector = {
    platform,
    capabilities: {},
    ready: () => true,
    async openDm(userId: string) {
      if (unreachable.includes(userId)) return "";
      const id = `dm:${platform}:${userId}`;
      opened.set(id, userId);
      return id;
    },
    async post({ conversationId, text, threadKey }: Loose) {
      const userId = opened.get(conversationId);
      assert.ok(userId, `${platform}: a post outside a direct message (${conversationId})`);
      assert.ok(!threadKey, "an alert is a top-level message");
      if (fail.includes(userId)) throw new Error(`${platform} refused the post`);
      sent.push({ platform, userId, conversationId, text });
      return { messageId: `m${sent.length}`, conversationId };
    },
  };
  return { snapshot: () => ({ connected: true }), getConnector: () => connector };
}

function connect(systems: Record<string, ReturnType<typeof fakeSystem> | null>) {
  resetTransports();
  for (const [platform, manager] of Object.entries(systems)) if (manager) registerTransport(platform, manager);
}

const quiet = () => {
  const lines: string[] = [];
  return { lines, log: { warn: (line: string) => lines.push(line) } };
};

test.afterEach(() => { resetTransports(); __setAdminAlertTransport(null); });

test("each admin gets exactly one message, on their own chat system; a linked person one; a non-admin none", async () => {
  const sent: Sent[] = [];
  connect({ slack: fakeSystem("slack", sent), msteams: fakeSystem("msteams", sent), googlechat: fakeSystem("googlechat", sent) });
  const { log } = quiet();
  const result = await alertAdmins("⚠️ something needs an admin", { log });
  const byUser = Object.fromEntries(sent.map((m) => [m.userId, m.platform]));
  assert.deepEqual(byUser, { [SLACK_ADMIN]: "slack", [TEAMS_ADMIN]: "msteams", [CHAT_ADMIN]: "googlechat", [LINKED_MAIN]: "slack" });
  assert.equal(sent.length, 4, "one message per person");
  assert.ok(sent.every((m) => m.text === "⚠️ something needs an admin"), "the text is posted as given");
  assert.equal(result.sent, 4);
  assert.equal(result.people, 4);
  assert.deepEqual(result.skipped, []);
  assert.ok(!sent.some((m) => m.userId === MEMBER || m.userId === MEMBER_TEAMS));
  assert.ok(!sent.some((m) => m.userId === LINKED_TEAMS), "the linked account is not told a second time");
});

test("the linked person's accounts are tried in link order: the main account first", async () => {
  const people = await adminAlertPeople([LINKED_TEAMS, LINKED_MAIN]);
  assert.deepEqual(people, [{ person: LINKED_MAIN, accounts: [{ userId: LINKED_MAIN, platform: "slack" }, { userId: LINKED_TEAMS, platform: "msteams" }] }]);
});

test("a disconnected chat system is skipped and reported; a linked person is reached on another one", async () => {
  const sent: Sent[] = [];
  connect({ slack: null, msteams: fakeSystem("msteams", sent), googlechat: fakeSystem("googlechat", sent) });
  const { lines, log } = quiet();
  const result = await alertAdmins("alert", { tag: "t", log });
  assert.deepEqual(sent.map((m) => m.userId).sort(), [CHAT_ADMIN, LINKED_TEAMS, TEAMS_ADMIN].sort());
  assert.equal(result.sent, 3);
  assert.deepEqual(result.unreached, [SLACK_ADMIN]);
  assert.deepEqual(result.skipped.map((s: Loose) => [s.userId, s.platform, s.reason]).sort(), [[LINKED_MAIN, "slack", "not-connected"], [SLACK_ADMIN, "slack", "not-connected"]].sort());
  assert.ok(lines.some((line) => line.startsWith(`[t] could not DM admin ${SLACK_ADMIN} — `)), "every skip is logged");
});

test("a connection that reports itself not ready counts as not connected", async () => {
  const sent: Sent[] = [];
  const teams = fakeSystem("msteams", sent);
  const notReady = { ...teams, getConnector: () => ({ ...teams.getConnector(), ready: () => false }) };
  connect({ slack: fakeSystem("slack", sent), msteams: notReady, googlechat: fakeSystem("googlechat", sent) });
  const result = await alertAdmins("alert", { log: quiet().log });
  assert.ok(!sent.some((m) => m.platform === "msteams"));
  assert.deepEqual(result.unreached, [TEAMS_ADMIN]);
});

test("a failure or an unopenable direct message for one admin does not stop the others, and nothing goes to a group", async () => {
  const sent: Sent[] = [];
  connect({
    slack: fakeSystem("slack", sent, { unreachable: [SLACK_ADMIN] }),
    msteams: fakeSystem("msteams", sent),
    googlechat: fakeSystem("googlechat", sent, { fail: [CHAT_ADMIN] }),
  });
  const result = await alertAdmins("alert", { log: quiet().log });
  assert.deepEqual(sent.map((m) => m.userId).sort(), [LINKED_MAIN, TEAMS_ADMIN].sort());
  assert.deepEqual(result.unreached.sort(), [CHAT_ADMIN, SLACK_ADMIN].sort());
  const reasons = Object.fromEntries(result.skipped.map((s: Loose) => [s.userId, s.reason]));
  assert.deepEqual(reasons, { [SLACK_ADMIN]: "no-direct-message", [CHAT_ADMIN]: "failed" });
});

test("the sign-in watch's daily throttle holds across chat systems for one person", async () => {
  metaSet(CLAUDE_LOGIN_ALERT_META_KEY, "");
  const NOW = Date.UTC(2026, 8, 2, 12, 0, 0);
  const login = { kind: "operator", configDir: "/home/op/.claude", expiresAt: NOW + 30 * 3_600_000 };
  const only = async () => [LINKED_MAIN, LINKED_TEAMS];
  const sent: Sent[] = [];
  // Morning: the person's main chat system is down; they are told on their linked one.
  connect({ slack: null, msteams: fakeSystem("msteams", sent), googlechat: null });
  const first = await claudeLoginWatchTick({ now: () => NOW, log: quiet().log, resolve: () => login, admins: only });
  assert.equal(first.sent, 1);
  assert.deepEqual(sent.map((m) => [m.platform, m.userId]), [["msteams", LINKED_TEAMS]]);
  // Later the same day the main system is back: still nothing more for that person.
  connect({ slack: fakeSystem("slack", sent), msteams: fakeSystem("msteams", sent), googlechat: null });
  const second = await claudeLoginWatchTick({ now: () => NOW + 3_600_000, log: quiet().log, resolve: () => login, admins: only });
  assert.equal(second.notified, false);
  assert.equal(sent.length, 1);
  metaSet(CLAUDE_LOGIN_ALERT_META_KEY, "");
});

test("the added-license half of the watch reaches admins on every chat system", async () => {
  const sent: Sent[] = [];
  connect({ slack: fakeSystem("slack", sent), msteams: fakeSystem("msteams", sent), googlechat: fakeSystem("googlechat", sent) });
  let marks = "";
  const result = await licenseLoginWatchTick({
    now: () => Date.now(),
    log: quiet().log,
    licenseRecords: () => [{ id: "codex-lic-0a1b2c3d", kind: "codex-signin", label: "Ops seat" }],
    licenseStatus: async () => ({ signedIn: false }),
    licenseEnabled: () => true,
    readLicenseMarks: () => marks,
    writeLicenseMarks: (value: string) => { marks = value; },
    graceMs: 0,
  });
  assert.equal(result.sent, 4);
  assert.deepEqual([...new Set(sent.map((m) => m.platform))].sort(), ["googlechat", "msteams", "slack"]);
});

test("a connection the caller holds carries its own chat system's admins; the text can follow the recipient's chat system", async () => {
  const sent: Sent[] = [];
  // Slack is still connecting (no live connection yet); the caller holds its client.
  connect({ slack: null, msteams: fakeSystem("msteams", sent), googlechat: null });
  const held = fakeSystem("slack", sent).getConnector();
  const result = await alertAdmins(({ platform }) => `alert for ${platform}`, { log: quiet().log, via: [held] });
  const byUser = Object.fromEntries(sent.map((m) => [m.userId, [m.platform, m.text]]));
  assert.deepEqual(byUser[SLACK_ADMIN], ["slack", "alert for slack"]);
  assert.deepEqual(byUser[LINKED_MAIN], ["slack", "alert for slack"]);
  assert.deepEqual(byUser[TEAMS_ADMIN], ["msteams", "alert for msteams"]);
  assert.deepEqual(result.unreached, [CHAT_ADMIN]);
});
