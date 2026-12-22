// The gateway setup (src/gateway/gateway-setup.ts): the gateway's own configuration read, planned
// and applied as one document by the doors that are not the admin dashboard — the operator's
// terminal and the agent's gateway_settings tool.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

const scratch = String(ensureTestEnv());
const {
  LICENSE_SECRET_FIELDS, TOOL_DOOR_CLOSED, TOOL_DOOR_OPEN, applySetup, exportSetup, planSetup, readSetupDocument, settableKeys, setupReadiness, setupSchema,
  setupValues, toolDoorRefusal,
} = await import("../src/gateway/gateway-setup.ts");
const { appliedLines, planChangesAnything, planLines, settingLine, valueLines } = await import("../src/gateway/gateway-setup-words.ts");
const { GATEWAY_SETTINGS_FIELDS, gatewaySettingField } = await import("../src/config/gateway-settings.ts");
const { getSettings, saveSettings } = await import("../src/config/settings.js");
const { getUser } = await import("../src/config/store.js");
const { listLicenseRecords } = await import("../src/config/engine-licenses.js");
const { readEvents } = await import("../src/util/logger.js");
const { verifyPassword } = await import("../src/web/security.js");

type Row = Record<string, unknown>;
const stored = (): Row => (getSettings as () => Row)();
const TERMINAL = { door: "terminal" as const, actor: "operator:terminal", source: "terminal" };
const events = (name: string): Row[] => (readEvents as (o: { limit: number }) => Row[])({ limit: 400 }).filter((event) => event.event === name);
const SECRET_A = "xoxb-fixture-setup-bot-AAAA";
const SECRET_B = "xapp-1-A000-setup-test-app-token-BBBB";
const doc = (raw: unknown) => {
  const read = readSetupDocument(raw);
  assert.equal(read.ok, true, read.ok ? "" : read.error);
  return (read as { setup: Parameters<typeof planSetup>[0] }).setup;
};

test("a setup document's shape is checked before anything is judged", () => {
  for (const [raw, words] of [
    [null, /JSON object/],
    [[], /JSON object/],
    [{ setings: {} }, /Unknown section "setings".*A gateway setting goes inside "settings"/],
    [{ settings: [] }, /`settings` is an object/],
    [{ admins: "U1" }, /`admins` is a list/],
    [{ admins: [{ id: "U0AAAA", role: "admin" }] }, /"id" and "name" only/],
    [{ users: [""] }, /not a chat account id/],
    [{ engineLicenses: [{ kind: "claude-api" }] }, /needs a "kind" and a "label"/],
    [{ engineLicenses: [{ kind: "claude-api", label: "A", secret: "x" }] }, /"secret" is not a license field/],
    [{ engineLicenses: [{ kind: "claude-api", label: "A" }, { kind: "claude-api", label: "a" }] }, /listed twice/],
    [{ engineLicenses: [{ kind: "claude-api", label: "A", default: true }, { kind: "codex-api", label: "B", default: true }] }, /only one license can be the default/],
  ] as [unknown, RegExp][]) {
    const read = readSetupDocument(raw);
    assert.equal(read.ok, false, JSON.stringify(raw));
    assert.match((read as { error: string }).error, words);
  }
  const read = readSetupDocument({ settings: { maxConcurrentRuns: 4 }, admins: ["U0AAAA", { id: "U0AAAA", name: "Twice" }, { id: "U0BBBB", name: " Ada " }] });
  assert.equal(read.ok, true);
  assert.deepEqual((read as unknown as { setup: Row }).setup.admins, [{ id: "U0AAAA" }, { id: "U0BBBB", name: "Ada" }]);
});

test("a document may name every key the settings form writes and the operator's three, and nothing the gateway keeps for itself", () => {
  const keys = settableKeys();
  for (const field of GATEWAY_SETTINGS_FIELDS) {
    if (field.family) continue;
    if (field.write) assert.ok(keys.includes(field.name), `${field.name} is written by the form, so a document may name it`);
    if (field.writer === "internal" || field.writer === "legacy") assert.ok(!keys.includes(field.name), `${field.name} is the gateway's own`);
  }
  for (const key of ["bindHost", "fsRoot", "updateChecks"]) assert.ok(keys.includes(key), key);
  assert.equal(new Set(keys).size, keys.length, "no key twice");
  // The schema answers for each of them, and never with a value.
  const schema = setupSchema();
  assert.deepEqual(schema.map((fact) => fact.key).sort(), [...keys].sort());
  for (const fact of schema) {
    assert.ok(fact.expects, `${fact.key} says what a value looks like`);
    assert.deepEqual(Object.keys(fact).sort(), ["agent", "applies", "expects", "key", "secret", "section", "type"]);
  }
});

test("a plan says what would change and stores nothing; a secret is only ever set, replaced or removed", async () => {
  const before = JSON.stringify(stored());
  const plan = await planSetup(doc({ settings: { maxConcurrentRuns: 5, slackBotToken: SECRET_A, showMessageCost: false } }), { door: "terminal" });
  assert.equal(plan.ok, true, plan.ok ? "" : plan.error);
  if (!plan.ok) return;
  assert.equal(JSON.stringify(stored()), before, "a plan stores nothing");
  const runs = plan.settings.find((line) => line.key === "maxConcurrentRuns");
  assert.deepEqual({ change: runs?.change, to: runs?.to, secret: runs?.secret, applies: runs?.applies }, { change: "changed", to: "5", secret: false, applies: "live" });
  const token = plan.settings.find((line) => line.key === "slackBotToken");
  assert.deepEqual(token, { key: "slackBotToken", secret: true, change: "set", applies: "reconnect" });
  assert.ok(!JSON.stringify(plan).includes(SECRET_A), "the plan never carries the secret");
  assert.ok(!planLines(plan).join("\n").includes(SECRET_A));
  assert.match(planLines(plan).join("\n"), /slackBotToken: would be set \(secret; applies when the chat connection reconnects\)/);
  assert.equal(planChangesAnything(plan), true);
});

test("a key nobody declared, a value its rule does not admit and a missing value are refused, never dropped", async () => {
  const refused = async (settings: Row, door: "terminal" | "tool" = "terminal") => {
    const plan = await planSetup(doc({ settings }), { door });
    assert.equal(plan.ok, false, JSON.stringify(settings));
    return (plan as { error: string; key?: string });
  };
  const typo = await refused({ maxConcurentRuns: 4 });
  assert.match(typo.error, /There is no setting named `maxConcurentRuns`/);
  assert.equal(typo.key, "maxConcurentRuns");
  assert.match((await refused({ maxconcurrentruns: 4 })).error, /Did you mean `maxConcurrentRuns`\?/);
  assert.match((await refused({ settingsRev: 9 })).error, /kept by the gateway itself/);
  // The dashboard's save ignores a value its rule does not admit; a document is told.
  assert.match((await refused({ voiceCallVoice: "Nobody" })).error, /voiceCallVoice must be one of: /);
  const wrong = await refused({ showMessageCost: "yes" });
  assert.match(wrong.error, /`showMessageCost`: the value was not accepted \(true or false\)\. Nothing was changed\./);
  assert.match((await refused({ maxConcurrentRuns: "many" })).error, /maxConcurrentRuns/);
  assert.match((await refused({ maxConcurrentRuns: null })).error, /needs a value: null only removes a stored secret/);
  assert.match((await refused({ slackBotToken: 12 })).error, /is a secret: give its value as text, or null to remove/);
  assert.match((await refused({ slackBotToken: "" })).error, /is a secret/);
  // One refusable key refuses the whole document: nothing of it is stored.
  const before = JSON.stringify(stored());
  const applied = await applySetup(doc({ settings: { maxConcurrentRuns: 7, nope: true } }), TERMINAL);
  assert.equal(applied.ok, false);
  assert.equal(JSON.stringify(stored()), before);
});

test("applying stores the settings, audits the keys and never a value, and a second apply changes nothing", async () => {
  const setup = doc({ settings: { maxConcurrentRuns: 6, slackBotToken: SECRET_A, slackAppToken: SECRET_B, adminPassword: "a-long-test-password-1", updateChecks: "full" } });
  const applied = await applySetup(setup, { ...TERMINAL, effects: false });
  assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
  if (!applied.ok) return;
  for (const key of ["maxConcurrentRuns", "slackBotToken", "slackAppToken", "adminPassword", "updateChecks"]) assert.ok(applied.changed.includes(key), key);
  assert.equal(stored().maxConcurrentRuns, 6);
  assert.equal(stored().slackBotToken, SECRET_A);
  assert.equal(stored().updateChecks, "full");
  // The password is stored hashed, by the dashboard's own hashing.
  assert.notEqual(stored().adminPassword, "a-long-test-password-1");
  assert.equal(await (verifyPassword as (p: string, h: string) => Promise<boolean>)("a-long-test-password-1", String(stored().adminPassword)), true);
  const reply = JSON.stringify(applied) + appliedLines(applied).join("\n");
  for (const secret of [SECRET_A, SECRET_B, "a-long-test-password-1"]) assert.ok(!reply.includes(secret), "no answer carries a secret");
  const changed = events("gateway_settings_changed")[0];
  assert.equal(changed.actor, "operator:terminal");
  assert.equal(changed.source, "terminal");
  assert.ok((changed.keys as string[]).includes("slackBotToken") && (changed.keys as string[]).includes("updateChecks"), "one row names every key that moved");
  const whole = events("gateway_setup_applied")[0];
  assert.equal(whole.running, false);
  for (const row of [changed, whole]) for (const secret of [SECRET_A, SECRET_B]) assert.ok(!JSON.stringify(row).includes(secret), "no audit row carries a secret");

  // The same document again: nothing moves, the password included (it would sign every admin out).
  const hash = stored().adminPassword;
  const rows = events("gateway_settings_changed").length;
  const again = await applySetup(setup, { ...TERMINAL, effects: false });
  assert.equal(again.ok, true);
  if (!again.ok) return;
  assert.deepEqual(again.changed, []);
  assert.ok(again.settings.every((line) => line.change === "same"));
  assert.equal(stored().adminPassword, hash);
  assert.equal(events("gateway_settings_changed").length, rows, "no audit row for a document that changed nothing");
  assert.match(appliedLines(again).join("\n"), /Settings: 0 changed, 5 already as written\./);
});

test("null removes a stored secret, and only a secret", async () => {
  // Spaces only is no value: a box that trims would store "" and the plan would call it replaced.
  for (const blank of ["", "   ", "\n"]) {
    const refused = await planSetup(doc({ settings: { slackBotToken: blank } }), { door: "terminal" });
    assert.equal(refused.ok, false, JSON.stringify(blank));
    assert.match((refused as { error: string }).error, /`slackBotToken` is a secret: give its value as text, or null to remove the stored one\./);
  }
  (saveSettings as (patch: Row) => unknown)({ geminiApiKey: "AIzaSy-setup-test-gemini-key-000000000000" });
  const plan = await planSetup(doc({ settings: { geminiApiKey: null } }), { door: "terminal" });
  assert.equal(plan.ok, true, plan.ok ? "" : plan.error);
  if (plan.ok) assert.deepEqual(plan.settings, [{ key: "geminiApiKey", secret: true, change: "removed", applies: "live" }]);
  const applied = await applySetup(doc({ settings: { geminiApiKey: null } }), { ...TERMINAL, effects: false });
  assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
  assert.ok(!stored().geminiApiKey);
  // Removing what is not stored is nothing to do.
  const again = await planSetup(doc({ settings: { geminiApiKey: null } }), { door: "terminal" });
  if (again.ok) assert.equal(again.settings[0].change, "same");
});

test("the three settings no screen writes are stored by the terminal door, each by its own rule", async () => {
  const refused = async (settings: Row) => {
    const plan = await planSetup(doc({ settings }), { door: "terminal" });
    assert.equal(plan.ok, false, JSON.stringify(settings));
    return (plan as { error: string }).error;
  };
  assert.match(await refused({ updateChecks: "sometimes" }), /updateChecks is "auto" or "full"/);
  assert.match(await refused({ bindHost: "not a host!" }), /bindHost is an IP address or a host name/);
  assert.match(await refused({ fsRoot: "relative/path" }), /fsRoot is an absolute path/);
  assert.match(await refused({ fsRoot: path.join(scratch, "no-such-directory") }), /does not exist/);
  const root = tempDir("cg-setup-fsroot-");
  mkdirSync(root, { recursive: true });
  const applied = await applySetup(doc({ settings: { bindHost: "0.0.0.0", fsRoot: root } }), { ...TERMINAL, effects: false });
  assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
  if (!applied.ok) return;
  assert.equal(stored().bindHost, "0.0.0.0");
  assert.equal(stored().fsRoot, root);
  assert.deepEqual(applied.restartNeeded, ["bindHost"], "the address the dashboard listens on counts after a restart");
  assert.match(appliedLines(applied).join("\n"), /Restart the gateway for these to take effect: bindHost\./);
  (saveSettings as (patch: Row) => unknown)({ bindHost: "", fsRoot: "" });
});

test("admins and users are approved by the Users page's own write, once", async () => {
  const setup = doc({ admins: [{ id: "U0SETUPADM", name: "Ada" }], users: ["U0SETUPUSR", "U0SETUPADM"] });
  const plan = await planSetup(setup, { door: "terminal" });
  assert.equal(plan.ok, true, plan.ok ? "" : plan.error);
  if (!plan.ok) return;
  assert.deepEqual(plan.admins, [{ id: "U0SETUPADM", name: "Ada", change: "new-admin" }]);
  assert.deepEqual(plan.users, [{ id: "U0SETUPUSR", change: "new-user" }], "a person named as admin is not listed again as a user");
  assert.equal(await (getUser as (id: string) => Promise<Row | null>)("U0SETUPADM"), null, "a plan creates nobody");
  const applied = await applySetup(setup, { ...TERMINAL, effects: false });
  assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
  const admin = await (getUser as (id: string) => Promise<Row>)("U0SETUPADM");
  assert.deepEqual({ isAdmin: admin.isAdmin, approved: admin.approved, name: admin.name }, { isAdmin: true, approved: true, name: "Ada" });
  const user = await (getUser as (id: string) => Promise<Row>)("U0SETUPUSR");
  assert.deepEqual({ isAdmin: Boolean(user.isAdmin), approved: user.approved }, { isAdmin: false, approved: true });
  const approvals = events("user_approved").filter((event) => String(event.author).startsWith("U0SETUP"));
  assert.equal(approvals.length, 2);
  assert.ok(approvals.every((event) => event.decidedBy === "operator:terminal" && event.source === "terminal"));
  assert.equal(events("user_admin_granted").filter((event) => event.author === "U0SETUPADM").length, 1);
  const again = await planSetup(setup, { door: "terminal" });
  if (again.ok) assert.ok([...again.admins, ...again.users].every((line) => line.change === "same"));
  await applySetup(setup, { ...TERMINAL, effects: false });
  assert.equal(events("user_approved").filter((event) => String(event.author).startsWith("U0SETUP")).length, 2, "approved once");
  assert.match(planLines(plan).join("\n"), /U0SETUPADM \(Ada\): would become an organization admin/);
});

test("an engine license is created by kind and name, updated when it exists, and its key is never answered", async () => {
  const KEY = "sk-ant-api03-FAKE-setup-0001";
  const verified: string[] = [];
  const verify = async (id: string) => { verified.push(id); return { verification: { ok: true, verified: true } }; };
  const setup = doc({ engineLicenses: [{ kind: "claude-api", label: "Setup test key", apiKey: KEY, baseUrl: "https://api.anthropic.com", models: ["claude-sonnet-5-5"] }] });
  const plan = await planSetup(setup, { door: "terminal" });
  assert.equal(plan.ok, true, plan.ok ? "" : plan.error);
  if (!plan.ok) return;
  assert.deepEqual(plan.engineLicenses, [{ kind: "claude-api", label: "Setup test key", change: "create", default: false }]);
  const count = (listLicenseRecords as () => Row[])().length;
  const applied = await applySetup(setup, { ...TERMINAL, effects: false, verify });
  assert.equal(applied.ok, true, applied.ok ? "" : (applied as { error: string }).error);
  if (!applied.ok) return;
  const records = (listLicenseRecords as () => Row[])();
  assert.equal(records.length, count + 1);
  const record = records.find((row) => row.label === "Setup test key") as Row;
  assert.equal(record.apiKey, KEY, "stored by the Engine licenses page's own function");
  assert.equal(applied.engineLicenses[0].id, record.id);
  assert.equal(applied.engineLicenses[0].verified, true);
  assert.deepEqual(verified, [record.id], "a provider license is checked against its server as on the page");
  assert.ok(!(JSON.stringify(applied) + appliedLines(applied).join("\n")).includes(KEY));
  assert.equal(events("engine_license_added").filter((event) => event.license === record.id).length, 1);
  assert.ok(!JSON.stringify(events("engine_license_added")).includes(KEY));

  // The same name again is that license, updated: never a second one.
  const second = await planSetup(doc({ engineLicenses: [{ kind: "claude-api", label: "setup TEST key", models: ["claude-sonnet-5-5", "claude-haiku-5-5"] }] }), { door: "terminal" });
  if (second.ok) assert.deepEqual(second.engineLicenses, [{ kind: "claude-api", label: "setup TEST key", change: "update", default: false, id: record.id }]);
  const updated = await applySetup(doc({ engineLicenses: [{ kind: "claude-api", label: "Setup test key", models: ["claude-sonnet-5-5", "claude-haiku-5-5"] }] }), { ...TERMINAL, effects: false, verify });
  assert.equal(updated.ok, true, updated.ok ? "" : (updated as { error: string }).error);
  assert.equal((listLicenseRecords as () => Row[])().length, count + 1);
  assert.equal(((listLicenseRecords as () => Row[])().find((row) => row.id === record.id) as Row).apiKey, KEY, "a document that names no key keeps the stored one");

  // A license its server refused is stored (so it can be fixed) and is NOT made everyone's default.
  const defaultBefore = stored().engine;
  const failing = await applySetup(doc({ engineLicenses: [{ kind: "claude-api", label: "Setup test key", default: true }] }), { ...TERMINAL, effects: false, verify: async () => ({ verification: { ok: false, message: "401 from its server" } }) });
  assert.equal(failing.ok, true, failing.ok ? "" : (failing as { error: string }).error);
  if (failing.ok) {
    assert.deepEqual({ verified: failing.engineLicenses[0].verified, default: failing.engineLicenses[0].default }, { verified: false, default: false });
    assert.ok(failing.notes.some((note) => /Setup test key was not made the gateway's default: it could not be verified/.test(note)));
  }
  assert.equal(stored().engine, defaultBefore);

  const unknown = await planSetup(doc({ engineLicenses: [{ kind: "claude-magic", label: "X" }] }), { door: "terminal" });
  assert.equal(unknown.ok, false);
  assert.match((unknown as { error: string }).error, /"claude-magic" is not a license kind\. The kinds are: /);
});

test("an export is a document that can be applied elsewhere: values for plain settings, references for secrets", async () => {
  const exported = await exportSetup();
  assert.equal(exported.settings.maxConcurrentRuns, 6);
  assert.deepEqual(exported.settings.slackBotToken, { fromEnv: "SLACK_BOT_TOKEN" });
  assert.deepEqual(exported.settings.adminPassword, { fromEnv: "ADMIN_PASSWORD" });
  const text = JSON.stringify(exported);
  for (const secret of [SECRET_A, SECRET_B, String(stored().adminPassword), "sk-ant-api03-FAKE-setup-0001"]) assert.ok(!text.includes(secret), "an export never carries a secret");
  assert.ok(exported.admins?.some((person) => person.id === "U0SETUPADM" && person.name === "Ada"));
  assert.ok(exported.users?.some((person) => person.id === "U0SETUPUSR"));
  const license = exported.engineLicenses?.find((entry) => entry.label === "Setup test key");
  assert.ok(license);
  for (const field of LICENSE_SECRET_FIELDS) if (license && field in license) assert.deepEqual(Object.keys(license[field] as object), ["fromEnv"]);
  // A license secret's variable is a valid name whatever the license is called, and nobody else's.
  assert.deepEqual(license?.apiKey, { fromEnv: "LICENSE_SETUP_TEST_KEY_API_KEY" });
  const names = (exported.engineLicenses || []).flatMap((entry) => LICENSE_SECRET_FIELDS.map((field) => (entry[field] as { fromEnv?: string } | undefined)?.fromEnv).filter(Boolean));
  assert.equal(new Set(names).size, names.length);
  for (const name of names) assert.match(String(name), /^[A-Za-z_][A-Za-z0-9_]*$/);
  // Every key an export holds is one a document may name, so it reads back.
  assert.equal(readSetupDocument(exported).ok, true);
  for (const key of Object.keys(exported.settings)) assert.ok(settableKeys().includes(key), key);
});

test("current values: a plain setting with its value or its default, a secret only as set or not set", () => {
  const rows = setupValues(["maxConcurrentRuns", "slackBotToken", "geminiApiKey", "voiceCallVoice"]);
  assert.ok(Array.isArray(rows));
  if (!Array.isArray(rows)) return;
  const by = Object.fromEntries(rows.map((row) => [row.key, row]));
  assert.deepEqual({ value: by.maxConcurrentRuns.value, stored: by.maxConcurrentRuns.stored }, { value: 6, stored: true });
  assert.deepEqual({ configured: by.slackBotToken.configured, hasValue: "value" in by.slackBotToken }, { configured: true, hasValue: false });
  assert.equal(by.geminiApiKey.configured, false);
  assert.equal(by.voiceCallVoice.stored, false);
  assert.equal(by.voiceCallVoice.value, gatewaySettingField("voiceCallVoice")?.default);
  const lines = valueLines(rows).join("\n");
  assert.match(lines, /slackBotToken: \(secret, set\)/);
  assert.match(lines, /geminiApiKey: \(secret, not set\)/);
  assert.ok(!lines.includes(SECRET_A));
  const unknown = setupValues(["nope"]);
  assert.equal(Array.isArray(unknown), false);
});

test("what a gateway still lacks is said in words", async () => {
  const missing = await setupReadiness();
  // Slack needs its signing secret too: two of three tokens are not a connection.
  assert.ok(missing.some((line) => /slackSigningSecret/.test(line)));
  assert.ok(!missing.some((line) => /organization admin/.test(line)), "an admin was named above");
  assert.ok(!missing.some((line) => /password/.test(line)), "a password was set above");
});

test("the agent's door is narrower: no secret, no fresh-sign-in setting, no container-widening switch, no people, no licenses", async () => {
  // Every key the table calls a secret, and every key that asks for a sign-in verified just now.
  for (const key of settableKeys()) {
    const field = gatewaySettingField(key);
    if (field?.secret) assert.match(toolDoorRefusal(key), /secret|gateway machine/, key);
    if (field?.authority === "admin-recent-auth") assert.ok(toolDoorRefusal(key), key);
  }
  // The named exclusions exist in the table, and so does every key the door opens.
  for (const key of Object.keys(TOOL_DOOR_CLOSED)) {
    assert.ok(settableKeys().includes(key), `${key} is still a setting`);
    assert.ok(toolDoorRefusal(key), key);
    assert.ok(!TOOL_DOOR_OPEN.has(key), `${key} is both open and closed`);
  }
  for (const key of TOOL_DOOR_OPEN) assert.ok(settableKeys().includes(key), `${key} is still a setting`);
  // The door is an allow-list: a key nobody opened is closed, so a setting added to the table
  // later is closed to an agent until someone decides otherwise.
  const open = settableKeys().filter((key) => !toolDoorRefusal(key));
  const engineDefaults = open.filter((key) => !TOOL_DOOR_OPEN.has(key));
  assert.ok(engineDefaults.every((key) => /^(default[A-Z]\w*(Model|Effort)|licenseDefault(Model|Effort):.+)$/.test(key)), engineDefaults.join(" "));
  assert.deepEqual(open.filter((key) => TOOL_DOOR_OPEN.has(key)).sort(), [...TOOL_DOOR_OPEN].sort());
  // What decides whom the gateway trusts, what a conversation reaches, where its content or a
  // credential goes and what every conversation is told stays closed, one by one.
  for (const key of [
    "googleChatProjectNumber", "googleChatAppServiceAccount", "googleChatSubscription", "googleChatConnection", "googleChatBotUserId", "teamsAppId", "teamsTenantId",
    "teamsAllMessageEvents", "teamsFilesEnabled", "teamsFileDriveIds", "engine", "engineEnabled", "enginePool", "agentsInstructions", "appleAppIds", "googleWorkspaceOAuthClientId",
    "publicFileLinksEnabled", "emailAccountsEnabled", "errorDiagnosisChannel", "transcriptionProvider", "skillsPublishBranch", "skillsPublishSubpath", "skillsPublishMode",
    "composioMode", "composioSdkPolicy", "voiceChatgptLogin", "approvalLinks", "aiTestingUsers", "driveSyncEnabled", "defaultChannelAccess", "perplexityResearchEnabled",
  ]) {
    assert.ok(settableKeys().includes(key), `${key} is still a setting`);
    assert.ok(toolDoorRefusal(key), key);
  }
  for (const key of settableKeys()) if (gatewaySettingField(key)?.section === "connection") assert.ok(toolDoorRefusal(key), key);
  for (const key of ["containerFullAccessHome", "containerEgressMode", "containerEgressSecretsStrict", "adminPassword", "licenseKey", "apiKey", "publicUrl", "bindHost", "fsRoot", "updateChecks", "composioMcpUrl", "qwenBaseUrl"]) {
    const plan = await planSetup(doc({ settings: { [key]: key === "containerFullAccessHome" || key === "containerEgressSecretsStrict" ? true : "x" } }), { door: "tool" });
    assert.equal(plan.ok, false, key);
    assert.match((plan as { error: string }).error, new RegExp(`^\`${key}\` is not changed by an agent: .+ Change it in the admin dashboard, or with \`npm run settings\` on the gateway machine\\.$`), key);
  }
  for (const setup of [{ admins: ["U0TOOLDOOR"] }, { users: ["U0TOOLDOOR"] }, { engineLicenses: [{ kind: "claude-api", label: "Tool door" }] }]) {
    const plan = await planSetup(doc(setup), { door: "tool" });
    assert.equal(plan.ok, false);
    assert.match((plan as { error: string }).error, /People and engine licenses are not changed by an agent/);
  }
  assert.equal(await (getUser as (id: string) => Promise<Row | null>)("U0TOOLDOOR"), null);
  // One closed key refuses the whole batch.
  const mixed = await planSetup(doc({ settings: { maxConcurrentRuns: 9, containerEgressMode: "bridge" } }), { door: "tool" });
  assert.equal(mixed.ok, false);
  // An ordinary setting is open, and the same change through the tool door is audited with who asked.
  assert.equal(toolDoorRefusal("maxConcurrentRuns"), "");
  const applied = await applySetup(doc({ settings: { maxConcurrentRuns: 9, showMessageCost: false } }), { door: "tool", actor: "admin:U0SETUPADM", source: "agent-tool", requestedBy: "U0SETUPADM", effects: false });
  assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
  assert.equal(stored().maxConcurrentRuns, 9);
  const row = events("gateway_setup_applied")[0];
  assert.deepEqual({ actor: row.actor, source: row.source, requestedBy: row.requestedBy }, { actor: "admin:U0SETUPADM", source: "agent-tool", requestedBy: "U0SETUPADM" });
});

test("a setting's line reads the same in a plan and in a result", () => {
  assert.equal(settingLine({ key: "a", secret: false, change: "changed", from: "1", to: "2", applies: "live" }), "a: 1 → 2 (applies at once)");
  assert.equal(settingLine({ key: "a", secret: false, change: "same", from: "2", to: "2", applies: "live" }), "a: already 2");
  assert.equal(settingLine({ key: "s", secret: true, change: "replaced", applies: "next-turn" }), "s: would be replaced (secret; applies from the next message)");
  assert.equal(settingLine({ key: "s", secret: true, change: "replaced", applies: "restart" }, "done"), "s: replaced (secret; applies after the gateway restarts)");
  assert.deepEqual(planLines({ ok: true, settings: [], admins: [], users: [], engineLicenses: [], restartNeeded: [] }), ["The document names nothing to change."]);
});

test("a step that fails after the save is a stored change with a note, never 'nothing was applied'", async () => {
  const before = Number(stored().maxConcurrentRuns);
  const slack = { snapshot: () => ({ status: "disconnected", connected: false }), connect: async () => { throw new Error("the chat connection refused"); } };
  const applied = await applySetup(doc({ settings: { maxConcurrentRuns: before + 1, slackSigningSecret: "fixture-signing-secret-0000" } }), { ...TERMINAL, connectSlack: true, slack });
  assert.equal(applied.ok, true, applied.ok ? "" : (applied as { error: string }).error);
  if (!applied.ok) return;
  assert.deepEqual([...applied.changed].sort(), ["maxConcurrentRuns", "slackSigningSecret"]);
  assert.ok(applied.notes.some((note) => note === "The settings were stored, but a step after the save failed: the chat connection refused"), applied.notes.join(" | "));
  assert.equal(stored().maxConcurrentRuns, before + 1);
  assert.deepEqual([...(events("gateway_setup_applied")[0].settings as string[])].sort(), ["maxConcurrentRuns", "slackSigningSecret"]);
  await applySetup(doc({ settings: { maxConcurrentRuns: before, slackSigningSecret: null } }), { ...TERMINAL, effects: false });
});
