import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
(await import("../src/config/settings.js")).saveSettings({ emailAccountsEnabled: true });
const { setUser, getUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { getDb } = await import("../src/db/index.js");
const catalog = await import("../src/gateway/skills/catalog.js");
const authoring = await import("../src/gateway/skills/authoring.js");
const { setEmailAccountVerifierForTests } = await import("../src/gateway/email-account-store.js");
const { applyUserSettingsChange, userSettingsSnapshot, personalSkillPicker, UserSettingsError } = await import("../src/gateway/user-settings.js");

const PUBLIC_URL = "https://93.184.215.14/mcp"; // a literal public address: no DNS needed offline
const ED25519 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJGL94yuutmsHOUH3doi4E7xZXvtMROqyt4ckprx0On+ test@example";
const COMPOSIO = "composio-token-value-0001";
const md = (name, description, extra = "") => ({ path: "SKILL.md", content: `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n# ${name}\n` });
const verified = [];
setEmailAccountVerifierForTests(async (record) => { verified.push(record.name); });
after(() => setEmailAccountVerifierForTests(null));

beforeEach(async () => {
  getDb().exec("DELETE FROM ssh_keys");
  saveSettings({ composioMode: "personal" });
  await setUser("U_ME", { name: "Me", approved: true, isAdmin: false, composioToken: "", composioTokenLabel: "", customMcps: [], emailAccounts: [], env: {}, skills: [], nudges: false, replyMentions: false });
  await setUser("U_OTHER", { name: "Other", approved: true, isAdmin: false, composioToken: "other-token-1234567890", env: {}, skills: [] });
  verified.length = 0;
});

const change = (body, options) => applyUserSettingsChange("U_ME", body, options);
async function refused(body, pattern, field) {
  await assert.rejects(change(body), (error) => {
    assert.ok(error instanceof UserSettingsError, error.message);
    assert.equal(error.status, 400);
    assert.match(error.message, pattern);
    if (field !== undefined) assert.equal(error.field, field);
    return true;
  });
}

test("snapshot is masked: secrets are reported as configured/last4, never as values", async () => {
  await change({ action: "composio.save", token: COMPOSIO, label: "Work" });
  await change({ action: "variable.save", name: "MY_API_KEY", value: "sk-very-secret-value-9876" });
  await change({ action: "mcp.save", name: "notion", url: PUBLIC_URL, token: "mcp-bearer-secret-0000" });
  await change({ action: "email.save", name: "work", address: "me@example.com", imapHost: "imap.example.com", imapUser: "me", imapPassword: "mail-password-1111", smtpHost: "smtp.example.com" });
  const snapshot = await userSettingsSnapshot("U_ME");
  const json = JSON.stringify(snapshot);
  for (const secret of [COMPOSIO, "sk-very-secret-value-9876", "mcp-bearer-secret-0000", "mail-password-1111"]) {
    assert.ok(!json.includes(secret), `snapshot leaked ${secret}`);
  }
  assert.deepEqual(snapshot.account, { id: "U_ME", name: "Me", role: "member" });
  assert.deepEqual(snapshot.connections.composio, { configured: true, last4: "0001", label: "Work" });
  assert.equal(snapshot.variables[0].name, "MY_API_KEY");
  assert.equal(snapshot.variables[0].exposure, "hidden");
  assert.equal(snapshot.mcps.servers[0].serverName, "my-notion");
  assert.equal(snapshot.mcps.servers[0].tokenLast4, "0000");
  assert.equal(snapshot.connections.email[0].address, "me@example.com");
  assert.deepEqual(verified, ["work"], "the mail logins are tested before saving");
  assert.equal((await getUser("U_OTHER")).composioToken, "other-token-1234567890", "another person is untouched");
});

test("every change targets only the owner; caller-supplied owners, roles and fields are ignored", async () => {
  await change({ action: "nudges", enabled: true, userId: "U_OTHER", ownerId: "U_OTHER", isAdmin: true, approved: false });
  const me = await getUser("U_ME"), other = await getUser("U_OTHER");
  assert.equal(me.nudges, true);
  assert.equal(me.isAdmin, false);
  assert.equal(me.approved, true);
  assert.equal(other.nudges, undefined);
  await refused({ action: "nudges", enabled: "yes" }, /on or off/);
  assert.equal((await userSettingsSnapshot("U_ME")).general.replyMentions, false, "new users start with reply mentions off");
  await change({ action: "replyMentions", enabled: true, userId: "U_OTHER" });
  assert.equal((await getUser("U_ME")).replyMentions, true);
  assert.notEqual((await getUser("U_OTHER")).replyMentions, true);
  assert.equal((await userSettingsSnapshot("U_ME")).general.replyMentions, true);
  await refused({ action: "replyMentions", enabled: 1 }, /on or off/);
  assert.equal((await userSettingsSnapshot("U_ME")).general.voiceAutoStart, false, "voice auto-start starts off");
  assert.match((await userSettingsSnapshot("U_ME")).general.voiceAutoStartReach, /Slack in any thread.*Microsoft Teams.*once an administrator/, "where it works, from the capabilities");
  await change({ action: "voiceAutoStart", enabled: true, userId: "U_OTHER" });
  assert.equal((await getUser("U_ME")).voiceAutoStart, true);
  assert.notEqual((await getUser("U_OTHER")).voiceAutoStart, true);
  assert.equal((await userSettingsSnapshot("U_ME")).general.voiceAutoStart, true);
  await refused({ action: "voiceAutoStart", enabled: "yes" }, /on or off/);
  const digestSnapshot = (await userSettingsSnapshot("U_ME")).general;
  assert.equal(digestSnapshot.followupDigests, true, "pending-decision summaries start on");
  assert.deepEqual(digestSnapshot.followupDigestSchedule.hours, [8, 14]);
  await change({ action: "followupDigests", enabled: false, userId: "U_OTHER" });
  assert.equal((await getUser("U_ME")).followupDigests, false);
  assert.notEqual((await getUser("U_OTHER")).followupDigests, false);
  assert.equal((await userSettingsSnapshot("U_ME")).general.followupDigests, false);
  await refused({ action: "followupDigests", enabled: "no" }, /on or off/);
  await refused({ action: "isAdmin", value: true }, /Unknown setting/);
  await refused({}, /Unknown setting/);
  await assert.rejects(applyUserSettingsChange("", { action: "nudges", enabled: true }), (error) => error.status === 403);
});

test("Composio: save, keep-token label edits, removal, and SDK mode refusal", async () => {
  await refused({ action: "composio.save", token: "" }, /Enter the token/, "token");
  await refused({ action: "composio.save", token: "abc" }, /valid Composio key/, "token");
  assert.match((await change({ action: "composio.save", token: COMPOSIO })).notice, /Composio/);
  await change({ action: "composio.save", label: "Renamed" });
  assert.equal((await getUser("U_ME")).composioToken, COMPOSIO, "a label-only save keeps the token");
  assert.equal((await getUser("U_ME")).composioTokenLabel, "Renamed");
  await change({ action: "composio.remove" });
  assert.equal((await getUser("U_ME")).composioToken, "");
  saveSettings({ composioMode: "sdk" });
  await refused({ action: "composio.save", token: COMPOSIO }, /SDK mode/);
  assert.equal((await userSettingsSnapshot("U_ME")).connections.composioMode, "sdk");
});

test("variables: hidden by default, readable on request, replace keeps the type, remove, and validation", async () => {
  await refused({ action: "variable.save", name: "my-token", value: "x" }, /not a valid name/, "name");
  await refused({ action: "variable.save", name: "PATH", value: "x" }, /./, "name");
  await refused({ action: "variable.save", name: "LD_PRELOAD", value: "x" }, /./, "name");
  await refused({ action: "variable.save", name: "GOOD_NAME", value: "" }, /Enter a value/, "value");
  await change({ action: "variable.save", name: "DB_URL", value: "postgres://user:pw@db.example.com/x", readable: true });
  await change({ action: "variable.save", name: "API_TOKEN", value: "first-value-123456" });
  let rows = (await userSettingsSnapshot("U_ME")).variables;
  assert.deepEqual(rows.map((r) => [r.name, r.exposure]), [["API_TOKEN", "hidden"], ["DB_URL", "readable"]]);
  const replaced = await change({ action: "variable.save", name: "DB_URL", value: "postgres://user:pw2@db.example.com/x" });
  assert.match(replaced.notice, /Replaced DB_URL/);
  rows = (await userSettingsSnapshot("U_ME")).variables;
  assert.equal(rows.find((r) => r.name === "DB_URL").exposure, "readable", "a replaced value keeps its type");
  await change({ action: "variable.remove", name: "API_TOKEN" });
  await refused({ action: "variable.remove", name: "API_TOKEN" }, /no longer exists/);
  assert.deepEqual((await userSettingsSnapshot("U_ME")).variables.map((r) => r.name), ["DB_URL"]);
});

test("custom MCP servers: add, edit keeping the token, refuse private URLs, remove", async () => {
  await refused({ action: "mcp.save", name: "local", url: "https://127.0.0.1/mcp", token: "tok-123456" }, /refused/i, "url");
  await refused({ action: "mcp.save", name: "new", url: PUBLIC_URL, token: "" }, /token is required/i, "token");
  await refused({ action: "mcp.save", name: "x", url: PUBLIC_URL, token: "tok-123456", authType: "custom" }, /Bearer token or Composio/, "authType");
  await change({ action: "mcp.save", name: "Notion", url: PUBLIC_URL, token: "Bearer mcp-bearer-secret-0000" });
  await change({ action: "mcp.save", name: "notion", url: "https://93.184.215.14/v2/mcp" });
  const [server] = (await userSettingsSnapshot("U_ME")).mcps.servers;
  assert.equal(server.url, "https://93.184.215.14/v2/mcp");
  assert.equal(server.tokenLast4, "0000", "an edit without a token keeps the stored one");
  await change({ action: "mcp.remove", name: "notion" });
  await refused({ action: "mcp.remove", name: "notion" }, /No custom MCP/);
});

test("custom MCP header and query lists: omitted keeps them, explicit [] clears them, given rows replace them, values stay masked", async () => {
  // SLACK-CMCP-02-ORD2 (fire147): the Activity route forwarded only name/url/token/authType, so an
  // explicit headers: [] / queryParams: [] was dropped and behaved exactly like an omitted list.
  const { saveUserCustomMcp } = await import("../src/gateway/custom-mcp-store.js");
  const stored = async (name) => (await getUser("U_ME")).customMcps.find((entry) => entry.name === name);
  const pairs = (rows) => (rows || []).map(({ name, value }) => `${name}=${value}`);
  const view = async (name) => (await userSettingsSnapshot("U_ME")).mcps.servers.find((server) => server.name === name);
  const SECRETS = ["proof-value-AAAA1111", "tenant-value-BBBB2222", "proof-value-CCCC3333", "client-value-DDDD4444"];

  // Bearer with an extra header and a query parameter, through the Activity route itself.
  await change({ action: "mcp.save", name: "qa", url: PUBLIC_URL, token: "Bearer mcp-bearer-secret-0000",
    headers: [{ name: "x-qa-proof", value: SECRETS[0] }], queryParams: [{ name: "tenant", value: SECRETS[1] }] });
  assert.deepEqual(pairs((await stored("qa")).headers), [`x-qa-proof=${SECRETS[0]}`]);
  assert.deepEqual(pairs((await stored("qa")).queryParams), [`tenant=${SECRETS[1]}`]);
  // Omitted lists keep the stored rows.
  await change({ action: "mcp.save", name: "qa", url: "https://93.184.215.14/v2/mcp" });
  assert.deepEqual(pairs((await stored("qa")).headers), [`x-qa-proof=${SECRETS[0]}`]);
  assert.deepEqual(pairs((await stored("qa")).queryParams), [`tenant=${SECRETS[1]}`]);
  // A blank value keeps that row's value; a given value replaces only that row.
  await change({ action: "mcp.save", name: "qa", url: "https://93.184.215.14/v2/mcp",
    headers: [{ name: "x-qa-proof", value: "" }, { name: "x-qa-client", value: SECRETS[3] }] });
  assert.deepEqual(pairs((await stored("qa")).headers), [`x-qa-proof=${SECRETS[0]}`, `x-qa-client=${SECRETS[3]}`]);
  await change({ action: "mcp.save", name: "qa", url: "https://93.184.215.14/v2/mcp", headers: [{ name: "x-qa-proof", value: SECRETS[2] }, { name: "x-qa-client" }] });
  assert.deepEqual(pairs((await stored("qa")).headers), [`x-qa-proof=${SECRETS[2]}`, `x-qa-client=${SECRETS[3]}`]);
  assert.deepEqual(pairs((await stored("qa")).queryParams), [`tenant=${SECRETS[1]}`], "the omitted query list is untouched");
  assert.deepEqual([(await view("qa")).headers, (await view("qa")).queryParams], [2, 1], "the page shows counts, never values");
  // An explicit [] clears each list independently.
  await change({ action: "mcp.save", name: "qa", url: "https://93.184.215.14/v2/mcp", headers: [] });
  assert.deepEqual((await stored("qa")).headers, []);
  assert.deepEqual(pairs((await stored("qa")).queryParams), [`tenant=${SECRETS[1]}`]);
  await change({ action: "mcp.save", name: "qa", url: "https://93.184.215.14/v2/mcp", queryParams: [] });
  assert.deepEqual((await stored("qa")).queryParams, []);
  assert.equal((await stored("qa")).token, "mcp-bearer-secret-0000", "the token is kept through every list change");

  // The fire147 shape: a Custom-mode entry saved elsewhere (Slack Settings → You), edited here.
  await saveUserCustomMcp("U_ME", { name: "custom", url: PUBLIC_URL, authType: "custom",
    headers: [{ name: "x-qa-proof", value: SECRETS[0] }], queryParams: [{ name: "tenant", value: SECRETS[1] }] }, { actor: "U_ME" });
  await change({ action: "mcp.save", name: "custom", url: PUBLIC_URL });
  assert.deepEqual([(await view("custom")).headers, (await view("custom")).queryParams], [1, 1], "omitted keeps 1/1");
  await change({ action: "mcp.save", name: "custom", url: PUBLIC_URL, headers: [], queryParams: [] });
  assert.deepEqual([(await view("custom")).headers, (await view("custom")).queryParams], [0, 0], "explicit [] clears to 0/0");
  assert.equal((await stored("custom")).authType, "custom", "the mode is kept");

  // Malformed lists are refused on their own field, and nothing echoes a value back.
  await refused({ action: "mcp.save", name: "qa", url: PUBLIC_URL, headers: "x-qa-proof: nope" }, /Headers must be an array/, "headers");
  await refused({ action: "mcp.save", name: "qa", url: PUBLIC_URL, queryParams: [{ name: "a=b", value: "v" }] }, /Query parameter names/, "queryParams");
  await refused({ action: "mcp.save", name: "qa", url: PUBLIC_URL, headers: [{ name: "x-new" }] }, /values are required/, "headers");
  const json = JSON.stringify(await userSettingsSnapshot("U_ME"));
  for (const secret of [...SECRETS, "mcp-bearer-secret-0000"]) assert.ok(!json.includes(secret), `snapshot leaked ${secret}`);
});

test("custom MCP mcp.save takes query as another name for queryParams, so query: [] clears too", async () => {
  // SLACK-CMCP-02-ORD2 (fire147): the live retest sent headers: [], query: [] and queryParams: []. An
  // unknown `query` key used to be dropped silently, so a caller sending only it kept every row.
  const stored = async () => (await getUser("U_ME")).customMcps.find((entry) => entry.name === "qa");
  const rows = { headers: [{ name: "x-qa-proof", value: "proof-value-EEEE5555" }], queryParams: [{ name: "tenant", value: "tenant-value-FFFF6666" }] };
  await change({ action: "mcp.save", name: "qa", url: PUBLIC_URL, token: "mcp-bearer-secret-0000", ...rows });
  await change({ action: "mcp.save", name: "qa", url: PUBLIC_URL, query: [] });
  assert.deepEqual((await stored()).queryParams, [], "query: [] clears the saved query parameters");
  assert.equal((await stored()).headers.length, 1, "the omitted headers list is kept");
  await change({ action: "mcp.save", name: "qa", url: PUBLIC_URL, query: [{ name: "tenant", value: "tenant-value-GGGG7777" }] });
  assert.deepEqual((await stored()).queryParams, [{ name: "tenant", value: "tenant-value-GGGG7777" }]);
  // The exact fire147 payload: every list explicitly empty.
  await change({ action: "mcp.save", name: "qa", url: PUBLIC_URL, headers: [], query: [], queryParams: [] });
  assert.deepEqual([(await stored()).headers, (await stored()).queryParams], [[], []]);
  const view = (await userSettingsSnapshot("U_ME")).mcps.servers.find((server) => server.name === "qa");
  assert.deepEqual([view.headers, view.queryParams], [0, 0]);
  // Two different lists under both names are refused, not guessed, and nothing changes.
  await change({ action: "mcp.save", name: "qa", url: PUBLIC_URL, queryParams: [{ name: "tenant", value: "tenant-value-HHHH8888" }] });
  await refused({ action: "mcp.save", name: "qa", url: PUBLIC_URL, query: [], queryParams: [{ name: "tenant", value: "tenant-value-IIII9999" }] }, /once, as queryParams/, "queryParams");
  assert.deepEqual((await stored()).queryParams, [{ name: "tenant", value: "tenant-value-HHHH8888" }]);
});

test("an invalid custom MCP name is refused on the name field before any address lookup, without echoing the key", async () => {
  // SLACK-CMCP-03-ORD2 (fire157): the refusal must be quick and land under Name; the DNS check of a
  // hostname URL could otherwise delay it. Channel and personal scope share the store's order.
  const { saveUserCustomMcp, saveChannelCustomMcp } = await import("../src/gateway/custom-mcp-store.js");
  const key = "synthetic-consumer-key-JJJJ0000";
  const lookup = async () => assert.fail("a malformed name must be refused before DNS");
  await assert.rejects(saveUserCustomMcp("U_ME", { name: "qa157f Invalid!", url: "https://mcp.example.com/composio", token: key, authType: "composio" }, { lookup }), /^Error: Name must be/);
  await assert.rejects(saveChannelCustomMcp("no-such-channel", { name: "qa157f Invalid!", url: "https://mcp.example.com/composio", token: key, authType: "composio" }, { lookup }), /^Error: Name must be/);
  await assert.rejects(change({ action: "mcp.save", name: "qa157f Invalid!", url: PUBLIC_URL, token: key, authType: "composio" }), (error) => {
    assert.ok(error instanceof UserSettingsError);
    assert.equal(error.status, 400);
    assert.equal(error.field, "name");
    assert.ok(!error.message.includes(key), "the refusal never echoes the key");
    return true;
  });
  assert.deepEqual((await getUser("U_ME")).customMcps, [], "the personal list is unchanged");
});

test("email accounts: logins are tested, updates keep stored passwords, removal works", async () => {
  setEmailAccountVerifierForTests(async () => { throw new Error("IMAP login failed: authentication rejected"); });
  await refused({ action: "email.save", name: "work", address: "me@example.com", imapHost: "imap.example.com", imapUser: "me", imapPassword: "bad", smtpHost: "smtp.example.com" }, /IMAP login failed/);
  assert.deepEqual((await userSettingsSnapshot("U_ME")).connections.email, []);
  setEmailAccountVerifierForTests(async (record) => { verified.push(record.imap.password); });
  await change({ action: "email.save", name: "work", address: "me@example.com", imapHost: "imap.example.com", imapUser: "me", imapPassword: "mail-password-1111", smtpHost: "smtp.example.com" });
  await change({ action: "email.save", name: "work", address: "me@example.com", imapHost: "imap2.example.com", imapUser: "me", smtpHost: "smtp.example.com" });
  assert.deepEqual(verified, ["mail-password-1111", "mail-password-1111"], "a blank password keeps the stored one");
  assert.equal((await userSettingsSnapshot("U_ME")).connections.email[0].imap.host, "imap2.example.com");
  await change({ action: "email.remove", name: "work" });
  assert.deepEqual((await userSettingsSnapshot("U_ME")).connections.email, []);
});

test("skills: only offered skills can be added; another person's personal skill is never offered", async () => {
  catalog.putSkillRevision({ files: [md("Shared Writer", "org skill")], ownerKind: "local", createdBy: "U_ADMIN" });
  await authoring.createLocalSkill({ files: [md("Their Notes", "theirs")], createdBy: "U_OTHER", personal: true, publish: false });
  const picker = await personalSkillPicker("U_ME", false);
  assert.ok(picker.options.some((o) => o.key === "shared-writer"));
  await change({ action: "skills.save", selected: ["Shared-Writer"] });
  assert.deepEqual((await getUser("U_ME")).skills, ["shared-writer"]);
  assert.deepEqual((await userSettingsSnapshot("U_ME")).skills.selected, ["shared-writer"]);
  assert.equal(picker.options.some((o) => o.key === "their-notes"), false);
  await refused({ action: "skills.save", selected: ["their-notes"] }, /not available to you/);
  await refused({ action: "skills.save", selected: "shared-writer" }, /Choose skills/);
  await change({ action: "skills.save", selected: [] });
  assert.deepEqual((await getUser("U_ME")).skills, []);
});

test("SSH keys: add, refuse private keys and duplicates owned by someone else, remove", async () => {
  await refused({ action: "ssh.add", publicKey: "" }, /Paste your public key/, "publicKey");
  await refused({ action: "ssh.add", publicKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----" }, /./, "publicKey");
  const added = await change({ action: "ssh.add", publicKey: ED25519, label: "laptop" });
  assert.match(added.notice, /Registered SHA256:/);
  const [key] = (await userSettingsSnapshot("U_ME")).ssh.keys;
  assert.equal(key.label, "laptop");
  await assert.rejects(applyUserSettingsChange("U_OTHER", { action: "ssh.add", publicKey: ED25519 }), /another account/);
  await assert.rejects(applyUserSettingsChange("U_OTHER", { action: "ssh.remove", id: key.id }), /no longer registered/);
  await change({ action: "ssh.remove", id: key.id });
  assert.deepEqual((await userSettingsSnapshot("U_ME")).ssh.keys, []);
});

test("authorize runs before every write and a failed recheck writes nothing", async () => {
  const denied = Object.assign(new Error("Activity access ended"), { status: 403 });
  const authorize = async () => { throw denied; };
  for (const body of [
    { action: "nudges", enabled: true },
    { action: "replyMentions", enabled: true },
    { action: "composio.save", token: COMPOSIO },
    { action: "variable.save", name: "API_TOKEN", value: "value-123456" },
    { action: "mcp.save", name: "notion", url: PUBLIC_URL, token: "tok-123456" },
    { action: "email.save", name: "work", address: "me@example.com", imapHost: "imap.example.com", imapUser: "me", imapPassword: "pw-123456", smtpHost: "smtp.example.com" },
    { action: "ssh.add", publicKey: ED25519 },
  ]) await assert.rejects(change(body, { authorize }), (error) => error === denied, body.action);
  const me = await getUser("U_ME");
  assert.equal(me.nudges, false);
  assert.notEqual(me.replyMentions, true);
  assert.equal(me.composioToken, "");
  assert.deepEqual((await userSettingsSnapshot("U_ME")).variables, []);
  assert.deepEqual((await userSettingsSnapshot("U_ME")).mcps.servers, []);
  assert.deepEqual((await userSettingsSnapshot("U_ME")).connections.email, []);
  assert.deepEqual((await userSettingsSnapshot("U_ME")).ssh.keys, []);
});

test("voice preferences are the owner's own, bounded and closed-set, and read back for the page", async () => {
  const before = (await userSettingsSnapshot("U_ME")).voice;
  assert.deepEqual({ language: before.language, style: before.style, patience: before.patience, instructions: before.instructions }, { language: "", style: "brief", patience: "normal", instructions: "" });
  assert.deepEqual(before.styles, ["brief", "conversational", "thinking-partner"]);
  assert.deepEqual(before.patience_options, ["quick", "normal", "patient"]);
  assert.deepEqual(before.limits, { language: 60, instructions: 2000, phrases: 400 });
  assert.equal(before.voiceCommands, true, "mute by voice is on by default"); assert.ok(before.defaultPhrases.mute.includes("mute")); assert.ok(before.defaultPhrases.unmute.includes("unmute")); assert.equal(typeof before.unmuteListener, "boolean");
  const saved = await change({ action: "voice.save", language: "  Romanian ", style: "thinking-partner", patience: "patient", instructions: "Call me Tibi.\r\nConfirm before production changes.", userId: "U_OTHER" });
  assert.match(saved.notice, /next call/);
  const me = await getUser("U_ME");
  assert.deepEqual(me.voicePreferences, { language: "Romanian", style: "thinking-partner", patience: "patient", instructions: "Call me Tibi.\nConfirm before production changes.", provider: "", taskSpeed: "normal", voiceCommands: true, muteWords: "", unmuteWords: "" });
  assert.equal((await getUser("U_OTHER")).voicePreferences, undefined, "another person is untouched");
  const after = (await userSettingsSnapshot("U_ME")).voice;
  assert.equal(after.language, "Romanian"); assert.equal(after.style, "thinking-partner"); assert.equal(after.patience, "patient");
  await refused({ action: "voice.save", language: "x".repeat(61), style: "brief", patience: "normal", instructions: "" }, /under 60/, "language");
  await refused({ action: "voice.save", language: "", style: "shouty", patience: "normal", instructions: "" }, /Choose a style/, "style");
  await refused({ action: "voice.save", language: "", style: "brief", patience: "forever", instructions: "" }, /how long to wait/, "patience");
  await refused({ action: "voice.save", language: "", style: "brief", patience: "normal", instructions: "y".repeat(2001) }, /under 2000/, "instructions");
  // A control character is refused, not stored and blanked on every read; lines and tabs are text.
  await refused({ action: "voice.save", language: "", style: "brief", patience: "normal", instructions: "ring\u0007the bell" }, /cannot contain control characters/, "instructions");
  await refused({ action: "voice.save", language: "", style: "brief", patience: "normal", instructions: "a\u0000b" }, /cannot contain control characters/, "instructions");
  await change({ action: "voice.save", language: "", style: "brief", patience: "normal", instructions: "one\n\ttwo" });
  assert.equal((await getUser("U_ME")).voicePreferences.instructions, "one\n\ttwo");
  await change({ action: "voice.save", language: "", style: "brief", patience: "quick", instructions: "" });
  assert.deepEqual((await getUser("U_ME")).voicePreferences, { language: "", style: "brief", patience: "quick", instructions: "", provider: "", taskSpeed: "normal", voiceCommands: true, muteWords: "", unmuteWords: "" });
  // Mute by voice: its own form sends the switch and the phrases; the other form leaves them alone.
  await change({ action: "voice.save", language: "", style: "brief", patience: "quick", instructions: "", voiceCommands: false, muteWords: " pause listening ,silence, Silence;\n", unmuteWords: "I'm back" });
  assert.deepEqual((await getUser("U_ME")).voicePreferences, { language: "", style: "brief", patience: "quick", instructions: "", provider: "", taskSpeed: "normal", voiceCommands: false, muteWords: "pause listening, silence", unmuteWords: "I'm back" });
  await change({ action: "voice.save", language: "", style: "brief", patience: "quick", instructions: "" });
  assert.equal((await getUser("U_ME")).voicePreferences.voiceCommands, false, "a save without the field keeps it");
  assert.equal((await getUser("U_ME")).voicePreferences.muteWords, "pause listening, silence");
  await refused({ action: "voice.save", language: "", style: "brief", patience: "normal", instructions: "", muteWords: "m".repeat(401) }, /under 400/, "muteWords");
  await refused({ action: "voice.save", language: "", style: "brief", patience: "normal", instructions: "", unmuteWords: "back\u0007" }, /control characters/, "unmuteWords");
  const { userVoicePreferences } = await import("../src/config/user-preferences.js");
  assert.deepEqual(userVoicePreferences({ voicePreferences: { language: "Deutsch\u0007", style: "nope", patience: 3, instructions: 42 } }), { language: "Deutsch", style: "brief", patience: "normal", instructions: "", provider: "", taskSpeed: "normal", voiceCommands: true, muteWords: "", unmuteWords: "" });
  assert.deepEqual(userVoicePreferences(null), { language: "", style: "brief", patience: "normal", instructions: "", provider: "", taskSpeed: "normal", voiceCommands: true, muteWords: "", unmuteWords: "" });
});
