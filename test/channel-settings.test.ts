// The channel record's field table (src/config/channel-settings.ts) and the one audited write
// every settings door calls (src/config/channel-settings-service.ts). The exact values the table
// must keep producing are pinned in channel-settings-characterization.test.ts; this file covers
// what the table and the service add: a flag is enough to mask or audit a field, an undeclared
// stored field still round-trips, and the write audits exactly what it replaced.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const store = await load("../src/config/store.js");
const { POLICY_KEYS, ADMIN_UI_ACTOR } = await load("../src/config/channel-audit.js");
const { maskChannelMeta } = await load("../src/web/routes/channels.js");
const { canManage } = await load("../src/gateway/modes.js");
const { getDb } = await load("../src/db/index.js");
const {
  CHANNEL_SETTINGS_FIELDS, LEGACY_MANAGE_ACCESS, auditedChannelSettings, channelSettingsDefaults, manageAccessOf,
  maskedSecretFields, omittedListingFields, projectedListingFields,
} = await import("../src/config/channel-settings.ts");
const { changeChannelSettings, commitChannelSettingsChange } = await import("../src/config/channel-settings-service.ts");

let counter = 0;
async function conversation(extra: Record<string, unknown> = {}) {
  const channelId = `C0SET${++counter}`;
  const entry = await store.upsertChannelEntry(channelId, { name: `settings-${counter}`, type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId, name: entry.name, type: "channel", isDM: false }), ...extra });
  return { channelId, slug: entry.slug as string };
}
const auditRows = (channelId: string) => getDb()
  .prepare("SELECT author, data FROM events WHERE event = 'channel_meta_changed' AND channel = ? ORDER BY rowid").all(channelId)
  .map((row: { author: string; data: string }) => ({ author: row.author, ...JSON.parse(row.data) }));

// ── The table ────────────────────────────────────────────────────────────────────────────────
test("the table names each field once and is frozen", () => {
  const names = CHANNEL_SETTINGS_FIELDS.map((field) => field.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(Object.isFrozen(CHANNEL_SETTINGS_FIELDS));
});

test("defaults are the table's: a field with a default is in a new record, one without is not", () => {
  const defaults = channelSettingsDefaults({ channelId: "C1", platform: "slack" });
  for (const field of CHANNEL_SETTINGS_FIELDS) {
    assert.equal(Object.hasOwn(defaults, field.name), Boolean(field.default), field.name);
  }
  assert.deepStrictEqual(defaults, store.defaultChannelMeta({ channelId: "C1", platform: "slack" }));
  const extended = [...CHANNEL_SETTINGS_FIELDS, { name: "futureSwitch", type: "boolean" as const, default: () => false }];
  assert.equal(channelSettingsDefaults({ channelId: "C1", platform: "slack" }, extended).futureSwitch, false);
});

test("the audited keys are exactly the fields the table flags", () => {
  assert.deepStrictEqual([...POLICY_KEYS].sort(), auditedChannelSettings().sort());
  // Secrets can never be flagged into an audit row by accident: none of them is audited.
  for (const field of CHANNEL_SETTINGS_FIELDS) {
    if (field.listing) assert.equal(field.audited, undefined, `${field.name} is secret-shaped and must not be audited`);
  }
});

// ── The listing mask ─────────────────────────────────────────────────────────────────────────
test("a field flagged as a secret is masked in listings with no change to the route", () => {
  const fields = [...CHANNEL_SETTINGS_FIELDS, { name: "futureApiKey", type: "string" as const, listing: "masked" as const }];
  const record = { channelId: "C1", futureApiKey: "future_secret_value_9876" };
  // Today's table does not know the field, so it rides the listing — the gap the flag closes.
  assert.equal(maskChannelMeta(record).futureApiKey, "future_secret_value_9876");
  const masked = maskChannelMeta(record, fields);
  assert.ok(!JSON.stringify(masked).includes("future_secret_value_9876"));
  assert.equal(masked.futureApiKey, undefined);
  assert.equal(masked.hasFutureApiKey, true);
  assert.equal(masked.futureApiKeyLast4, "9876");
  assert.deepStrictEqual(maskedSecretFields({}, fields.slice(-1)), { futureApiKey: undefined, hasFutureApiKey: false, futureApiKeyLast4: "" });
});

test("a field flagged omitted or projected never leaves as stored, even when the route has no projection for it", () => {
  const fields = [
    ...CHANNEL_SETTINGS_FIELDS,
    { name: "futureBag", type: "record" as const, listing: "omitted" as const },
    { name: "futureAccounts", type: "list" as const, listing: "projected" as const },
  ];
  const masked = maskChannelMeta({ futureBag: { K: "bag_secret_1" }, futureAccounts: [{ password: "acct_secret_2" }] }, fields);
  assert.ok(!/bag_secret_1|acct_secret_2/.test(JSON.stringify(masked)));
  assert.equal(masked.futureBag, undefined);
  assert.equal(masked.futureAccounts, undefined);
  assert.deepStrictEqual(omittedListingFields(fields.slice(-2)), { futureBag: undefined });
  assert.deepStrictEqual(projectedListingFields({ futureAccounts: [1, 2] }, { futureAccounts: (value) => (value as unknown[]).length }, fields.slice(-1)), { futureAccounts: 2 });
});

test("no value of any field the table flags reaches a listing", () => {
  const SENTINEL = "sentinel_secret_value_4242";
  const record: Record<string, unknown> = { channelId: "C0SENT" };
  for (const field of CHANNEL_SETTINGS_FIELDS) {
    if (!field.listing) continue;
    record[field.name] = field.name === "env" ? { TOKEN: { value: SENTINEL, provider: "local" } }
      : field.name === "customMcps" ? [{ name: "x", url: "https://mcp.example.test/mcp", token: SENTINEL }]
      : field.name === "emailAccounts" ? [{ name: "x", address: "a@example.test", imapPassword: SENTINEL, smtpPassword: SENTINEL }]
      : `${SENTINEL}`;
  }
  const body = JSON.stringify(maskChannelMeta(record));
  // A masked secret keeps its last four characters, by design; nothing longer survives.
  assert.ok(!body.includes(SENTINEL), "a flagged field's value rode a listing");
  assert.ok(!body.includes(SENTINEL.slice(-5)));
});

// ── Who can manage: one reader for the legacy default ────────────────────────────────────────
test("a record without a manage policy reads as admins-only everywhere, a new record as members", () => {
  assert.equal(LEGACY_MANAGE_ACCESS, "admins");
  assert.equal(manageAccessOf({}), "admins");
  assert.equal(manageAccessOf(null), "admins");
  assert.equal(manageAccessOf({ manageAccess: "" }), "admins");
  assert.equal(manageAccessOf({ manageAccess: "custom" }), "custom");
  assert.equal(manageAccessOf(channelSettingsDefaults({ channelId: "C1", platform: "slack" })), "members");
  // The authorization rule reads it the same way it always did.
  assert.equal(canManage({}, { authorId: "U1", isApprovedUser: true }), false);
  assert.equal(canManage({}, { authorId: "U1", isAdminUser: true }), true);
  assert.equal(canManage({ manageAccess: "members" }, { authorId: "U1", isApprovedUser: true }), true);
  assert.equal(canManage({ manageAccess: "members" }, { authorId: "U1" }), false);
  assert.equal(canManage({ manageAccess: "custom", managers: ["U1"] }, { authorId: "U1" }), true);
  assert.equal(canManage({ manageAccess: "custom", managers: ["U2"] }, { authorId: "U1", isApprovedUser: true }), false);
});

// ── The audited write ────────────────────────────────────────────────────────────────────────
test("a change is stored and audited with only the keys that moved, the actor and the door", async () => {
  const { channelId, slug } = await conversation();
  const saved = await changeChannelSettings({ channelId, slug, actor: "UACTOR", source: "test-door", patch: { allowNetwork: true, composioToken: "tok_never_audited" } });
  assert.equal(saved?.allowNetwork, true);
  assert.equal((await store.getChannelMeta(slug)).composioToken, "tok_never_audited");
  const rows = auditRows(channelId);
  assert.equal(rows.length, 1);
  assert.deepStrictEqual(rows[0].keys, ["allowNetwork"]);
  assert.deepStrictEqual(rows[0].changes, { allowNetwork: { from: false, to: true } });
  assert.equal(rows[0].author, "UACTOR");
  assert.equal(rows[0].actor, "UACTOR");
  assert.equal(rows[0].source, "test-door");
  assert.ok(!JSON.stringify(rows).includes("tok_never_audited"));
});

test("the patch may be a function of the record being replaced, and that record is the audit's 'from'", async () => {
  const { channelId, slug } = await conversation({ allowedUsers: ["U1"] });
  // The one rule this write adds: a person ADDED to the named members is an approved user (the
  // rule itself is covered in one-kind-of-user.test.ts). U1 was stored before and is left alone.
  await store.setUser("U2", { approved: true });
  const saved = await changeChannelSettings({ channelId, slug, actor: "UACTOR", source: "mcp", patch: (current) => ({ allowedUsers: [...(current.allowedUsers || []), "U2"] }) });
  assert.deepStrictEqual(saved?.allowedUsers, ["U1", "U2"]);
  assert.deepStrictEqual(auditRows(channelId)[0].changes, { allowedUsers: { from: ["U1"], to: ["U1", "U2"] } });
});

test("a change that moves no policy key is stored and writes no audit row", async () => {
  const { channelId, slug } = await conversation();
  await changeChannelSettings({ channelId, slug, actor: "UACTOR", source: "mcp", patch: { makeToolboxUrl: "https://eu1.make.com/mcp/y" } });
  assert.equal((await store.getChannelMeta(slug)).makeToolboxUrl, "https://eu1.make.com/mcp/y");
  assert.deepStrictEqual(auditRows(channelId), []);
});

test("a null patch, or a conversation with no record, writes nothing and audits nothing", async () => {
  const { channelId, slug } = await conversation();
  assert.equal(await changeChannelSettings({ channelId, slug, actor: "UACTOR", patch: () => null }), null);
  assert.equal(await changeChannelSettings({ channelId, slug, actor: "UACTOR", patch: null }), null);
  assert.equal(await changeChannelSettings({ channelId: "C0NONE", slug: "no-such-conversation", actor: "UACTOR", patch: { adminMode: true } }), null);
  assert.equal(await store.getChannelMeta("no-such-conversation") ?? null, null);
  assert.equal((await store.getChannelMeta(slug)).adminMode, false);
  assert.deepStrictEqual(auditRows(channelId), []);
  assert.deepStrictEqual(auditRows("C0NONE"), []);
});

test("a door's in-transaction check refuses the write: nothing stored, nothing audited, its own error", async () => {
  const { channelId, slug } = await conversation();
  let sawStored: unknown = "never called";
  await assert.rejects(() => changeChannelSettings({
    channelId, slug, actor: "UACTOR", source: "teams_settings",
    admit: (stored) => { sawStored = stored?.channelId; throw new Error("Your access to these settings has changed."); },
    patch: { adminMode: true },
  }), /Your access to these settings has changed/);
  assert.equal(sawStored, channelId, "the check runs against the stored record");
  assert.equal((await store.getChannelMeta(slug)).adminMode, false);
  assert.deepStrictEqual(auditRows(channelId), []);
  // The write lock was released: the next change goes through.
  assert.equal((await changeChannelSettings({ channelId, slug, actor: "UACTOR", patch: { autoMode: true } }))?.autoMode, true);
});

test("a door may supply the starting record for a conversation that has none, and the audit is against it", async () => {
  const channelId = "C0FRESH";
  const entry = await store.upsertChannelEntry(channelId, { name: "fresh-settings", type: "channel", isDM: false });
  const committed = await commitChannelSettingsChange({
    channelId, slug: entry.slug, actor: ADMIN_UI_ACTOR,
    admit: (stored) => stored ?? store.defaultChannelMeta({ channelId, name: entry.name, type: "channel", isDM: false }),
    patch: (current) => ({ ...current, allowBash: true }),
  });
  assert.equal(committed?.settings.allowBash, true);
  assert.equal(committed?.before.allowBash, false);
  assert.equal(committed?.settings.manageAccess, "members");
  // The audit row is the door's to place: nothing yet, then exactly one, attributed to the admin UI.
  assert.deepStrictEqual(auditRows(channelId), []);
  await committed?.audit();
  const rows = auditRows(channelId);
  assert.equal(rows.length, 1);
  assert.deepStrictEqual(rows[0].changes, { allowBash: { from: false, to: true } });
  assert.equal(rows[0].author, "admin-ui");
  assert.equal(rows[0].source, "admin-ui");
});

test("a stored field the table does not declare survives every write untouched", async () => {
  const undeclared = { nested: { list: [1, "two", null], flag: true } };
  const { channelId, slug } = await conversation({ somethingNobodyDeclared: undeclared, anotherUndeclared: "kept" });
  assert.ok(!CHANNEL_SETTINGS_FIELDS.some((field) => field.name === "somethingNobodyDeclared"));
  await changeChannelSettings({ channelId, slug, actor: "UACTOR", patch: { allowNetwork: true } });
  await store.patchChannelMeta(slug, { model: "" });
  const stored = JSON.parse(getDb().prepare("SELECT data FROM channel_meta WHERE slug = ?").get(slug).data);
  assert.deepStrictEqual(stored.somethingNobodyDeclared, undeclared);
  assert.equal(stored.anotherUndeclared, "kept");
  // And the service can change one: the table describes fields, it does not gate them.
  await changeChannelSettings({ channelId, slug, actor: "UACTOR", patch: { anotherUndeclared: "changed" } });
  assert.equal((await store.getChannelMeta(slug)).anotherUndeclared, "changed");
});

test("the store gate still validates a change made through the service", async () => {
  const { channelId, slug } = await conversation();
  await assert.rejects(() => changeChannelSettings({ channelId, slug, actor: "UACTOR", patch: { monthlySpendingLimitUSD: -5 } }));
  assert.equal((await store.getChannelMeta(slug)).monthlySpendingLimitUSD, null);
  assert.deepStrictEqual(auditRows(channelId), []);
});
