// Environment secrets are the credential tools' `secret` type (src/mcp/tools/credentials.ts, the
// handlers in src/mcp/tools/tokens.js): `list_credentials` shows every scope a run receives in one
// live call (names, never values), `add_credential` / `remove_credential` take the scope as an
// argument and the approval tier follows it, and `change_credential` chooses hidden or readable
// and approves servers. Six tools became three (owner ask, 2026-09-24: "why have so many different
// tools in your toolbox?"), and the three became types of the credential tools in 0.7.3.
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

const scratch = ensureTestEnv();
const store = await import("../src/config/store.js");
const scoped = await import("../src/config/scoped-env.js");
const { register } = await import("../src/mcp/tools/credentials.ts");
const { buildControlPlane, secretScopeTier, gateAuthz, ctxFromClaims } = await import("../src/mcp/gateway-server.js");
const { GATEWAY_TOOL_NAMES } = await import("../src/gateway/mcp-catalog.js");

test.after(() => rmSync(scratch, { recursive: true, force: true }));

const ADMIN = "U_SEC_ADMIN";
const DEV = "U_SEC_DEV";
await store.setUser(ADMIN, { name: "Admin", isAdmin: true, approved: true });
await store.setUser(DEV, { name: "Dev", approved: true });
const SLUG = "secrets-chan";
await store.saveChannelMeta(SLUG, { ...store.defaultChannelMeta({ channelId: "C_SEC", name: "secrets", type: "channel", isDM: false }), env: { CHAN_TOKEN: { provider: "local", value: "chan-value-1234567890", setBy: ADMIN, setAt: 1 }, CHAN_DB_PASSWORD: { provider: "local", value: "chan-db-password-12345", setBy: ADMIN, setAt: 1 } } });

function toolsFor(authorId, { trusted = true } = {}) {
  const tools = new Map();
  const ctx = ctxFromClaims({ channelId: "C_SEC", slug: SLUG, authorId, threadKey: "1700000000.000300", principalTrusted: trusted, engine: "claude" });
  register({ registerTool: (name, def, handler) => tools.set(name, { def, handler }) }, ctx);
  return tools;
}
const reply = async (tools, name, args = {}) => (await tools.get(name).handler(args)).content[0].text;

test("a secret is a type of the four credential tools, each on the allowlist; the five older names are retired", async () => {
  const { retiredTool } = await import("../src/mcp/tool-names.ts");
  const tools = toolsFor(DEV);
  assert.deepEqual([...tools.keys()].sort(), ["add_credential", "change_credential", "list_credentials", "remove_credential"]);
  for (const name of tools.keys()) {
    assert.ok(GATEWAY_TOOL_NAMES.includes(name), `${name} on the Claude permission allowlist`);
    assert.match(tools.get(name).def.description, /`secret`/, `${name} describes the secret type`);
  }
  for (const [old, now] of [["list_secrets", "list_credentials"], ["set_secret", "add_credential"], ["remove_secret", "remove_credential"], ["set_secret_mode", "change_credential"], ["allow_secret_host", "change_credential"]]) {
    assert.equal(retiredTool(old)?.tool, now, old);
    assert.ok(!GATEWAY_TOOL_NAMES.includes(old), `${old} is no longer named`);
  }
});

test("list_credentials (type secret): one call, every scope, names only; filterable; the organization's tails only for admins", async () => {
  scoped.patchOrgEnv({ set: { name: "ORG_TOKEN", value: "org-value-1234567890" }, actor: ADMIN });
  await scoped.patchUserEnv(DEV, { set: { name: "MY_TOKEN", value: "my-value-1234567890" } });
  const all = await reply(toolsFor(DEV), "list_credentials", { type: "secret" });
  for (const heading of ["**Organization**", "**Personal**", "**This conversation**"]) assert.ok(all.includes(heading), heading);
  assert.ok(all.includes("`ORG_TOKEN`") && all.includes("`MY_TOKEN`") && all.includes("`CHAN_TOKEN`"));
  assert.ok(all.includes("…7890") && all.includes(`set by <@${ADMIN}>`), "the conversation's and the author's own rows carry a masked tail and the author");
  assert.ok(!all.includes("value-1234567890"), "never a value");
  assert.ok(!all.match(/ORG_TOKEN`[^\n]*…7890/), "a non-admin sees the organization NAMES (as the run prompt already does), not the tails");
  const adminAll = await reply(toolsFor(ADMIN), "list_credentials", { type: "secret", scope: "org" });
  assert.ok(adminAll.match(/ORG_TOKEN`[^\n]*…7890/), "an admin sees the organization tails");
  assert.ok(!adminAll.includes("**Personal**") && !adminAll.includes("**This conversation**"), "the filter narrows to one scope");
  const mine = await reply(toolsFor(DEV), "list_credentials", { type: "secret", scope: "personal" });
  assert.ok(mine.includes("`MY_TOKEN`") && !mine.includes("ORG_TOKEN"));
  const other = await reply(toolsFor(ADMIN), "list_credentials", { type: "secret", scope: "personal" });
  assert.ok(!other.includes("MY_TOKEN"), "a person only ever sees their OWN personal secrets");
  const untrusted = await reply(toolsFor(DEV, { trusted: false }), "list_credentials", { type: "secret", scope: "all" });
  assert.ok(untrusted.includes("No verified user context") && untrusted.includes("`CHAN_TOKEN`"), "an unverified principal gets no personal scope, the shared scopes still list");
  const chan = await reply(toolsFor(DEV), "list_credentials", { type: "secret", scope: "channel" });
  assert.ok(chan.includes("`CHAN_TOKEN`") && !chan.includes("**Organization**"));
});

// Regression (fire 70): the Slack Variables form stored the setter as `<@U…>` and list_secrets
// wrapped it again, rendering "<@<@U…>>". A legacy wrapped row and a bare-id row both read as
// exactly one mention; a label never becomes one.
test("list_credentials (type secret) names a channel secret's setter as exactly one mention, legacy or bare", async () => {
  const before = (await store.getChannelMeta(SLUG)).env;
  await store.patchChannelMeta(SLUG, (existing) => ({ env: {
    ...existing.env,
    LEGACY_FORM_TOKEN: { provider: "local", value: "legacy-form-value-1234", setBy: `<@${ADMIN}>`, setAt: 1 },
    BARE_TOOL_TOKEN: { provider: "local", value: "bare-tool-value-5678", setBy: DEV, setAt: 1 },
    WEB_UI_TOKEN: { provider: "local", value: "web-ui-value-9012", setBy: "admin UI", setAt: 1 },
  } }));
  try {
    const listed = await reply(toolsFor(DEV), "list_credentials", { type: "secret", scope: "channel" });
    assert.doesNotMatch(listed, /<@<@|>>/, "never a double-wrapped mention");
    assert.match(listed, new RegExp(`\`LEGACY_FORM_TOKEN\`[^\\n]* — set by <@${ADMIN}>(?!>)`));
    assert.match(listed, new RegExp(`\`BARE_TOOL_TOKEN\`[^\\n]* — set by <@${DEV}>(?!>)`));
    assert.match(listed, /`WEB_UI_TOKEN`[^\n]* — set by admin UI/);
    assert.doesNotMatch(listed, /<@admin UI>/);
    assert.doesNotMatch(listed, /legacy-form-value|bare-tool-value|web-ui-value/, "still write-only");
  } finally {
    await store.patchChannelMeta(SLUG, { env: before });
  }
});

test("add_credential / remove_credential (type secret): the scope argument picks the store and the tier; a conversation's own are not written here", async () => {
  const dev = toolsFor(DEV);
  const admin = toolsFor(ADMIN);
  assert.match(await reply(dev, "add_credential", { type: "secret", name: "dev_added", value: "dev-added-1234567890" }), /Saved your personal secret `DEV_ADDED`/);
  assert.match(await reply(dev, "add_credential", { type: "secret", name: "ORG_ADDED", value: "org-added-1234567890", scope: "organization" }), /Only organization admins/);
  assert.match(await reply(admin, "add_credential", { type: "secret", name: "ORG_ADDED", value: "org-added-1234567890", scope: "org" }), /Saved the organization secret `ORG_ADDED`/);
  assert.deepEqual(scoped.listOrgEnv().map((v) => v.name).sort(), ["ORG_ADDED", "ORG_TOKEN"]);
  // A conversation's own secret is never written here: the scope is not one this type takes.
  assert.match(await reply(dev, "add_credential", { type: "secret", name: "X", value: "x", scope: "conversation" }), /`scope`: Invalid option: expected one of "personal"\|"organization"\|"my"\|"org"[\s\S]*Nothing was changed\./);
  assert.match(await reply(dev, "remove_credential", { type: "secret", name: "ORG_ADDED", scope: "organization" }), /Only organization admins/);
  assert.match(await reply(admin, "remove_credential", { type: "secret", name: "ORG_ADDED", scope: "organization" }), /Removed the organization secret `ORG_ADDED`/);
  assert.match(await reply(dev, "remove_credential", { type: "secret", name: "DEV_ADDED" }), /Removed your personal secret `DEV_ADDED`/);
  assert.deepEqual((await scoped.listUserEnv(DEV)).map((v) => v.name), ["MY_TOKEN"]);
  assert.match(await reply(toolsFor(DEV, { trusted: false }), "add_credential", { type: "secret", name: "A", value: "b" }), /No verified user context/);
  // The gate's authority follows the scope (an organization write needs an admin); the write
  // itself is automatic for that caller — the value is in their own message (2026-10-07).
  const plane = buildControlPlane({ loadMeta: async () => ({}) });
  for (const name of ["add_credential", "remove_credential"]) {
    assert.equal(gateAuthz(plane.get(name), { type: "secret", scope: "organization" }), "admin");
    assert.equal(gateAuthz(plane.get(name), { type: "secret", scope: "org" }), "admin");
    assert.equal(gateAuthz(plane.get(name), { type: "secret" }), "any");
    assert.equal(plane.get(name).details({ type: "secret", name: "T", scope: "organization" }), null, "no card for the caller who holds the authority");
    assert.equal(plane.get(name).details({ type: "secret", name: "T" }), null);
  }
  assert.equal(plane.has("list_credentials"), false, "a masked listing carries no card");
  assert.equal(secretScopeTier(undefined), "any");
  assert.equal(gateAuthz({ authz: "manage" }, { scope: "organization" }), "manage", "a string tier is unchanged");
});

test("add_credential (type secret) refuses a Composio key as a personal secret in a shared conversation; the person's own direct message keeps it", async () => {
  const before = (await scoped.listUserEnv(DEV)).map((v) => v.name);
  const { readEvents } = await import("../src/util/logger.js");
  const events = () => readEvents({ limit: 1000 }).filter((e) => e.event === "user_env_set").length;
  const eventsBefore = events();
  for (const name of ["COMPOSIO_API_KEY", "my_composio_key"]) {
    const refused = await reply(toolsFor(DEV), "add_credential", { type: "secret", name, value: "ak_shared-canary-000000001234" });
    assert.match(refused, /^A Composio key is saved only where nobody else sees it, and this conversation is shared: nothing was saved\./, name);
    assert.match(refused, /direct message with me .*`change_setting`, `personal\.composioToken`.*Activity page → Settings → Connections/s);
    assert.match(refused, /DELETE the Slack message/, "the typed key is still in the conversation: the reply says to delete it");
    assert.ok(!refused.includes("shared-canary") && !refused.includes("1234"), "never the value or a tail");
  }
  assert.deepEqual((await scoped.listUserEnv(DEV)).map((v) => v.name), before, "nothing was saved");
  assert.equal(events(), eventsBefore, "and no event was written");

  // Where Composio runs in SDK mode there is no personal key: the refusal says so and does not
  // send the person to their direct message with it.
  const { saveSettings: save } = await import("../src/config/settings.js");
  save({ composioMode: "sdk" });
  try {
    const refused = await reply(toolsFor(DEV), "add_credential", { type: "secret", name: "COMPOSIO_API_KEY", value: "ak_shared-canary-000000001234" });
    assert.match(refused, /^Nothing was saved\. Composio runs in SDK mode on this gateway/);
    assert.ok(!/direct message with me|personal\.composioToken/.test(refused), "no pointer to a door that refuses it too");
    assert.match(refused, /DELETE the Slack message/);
    assert.ok(!refused.includes("shared-canary") && !refused.includes("1234"));
    assert.deepEqual((await scoped.listUserEnv(DEV)).map((v) => v.name), before, "nothing was saved in SDK mode either");
    // What a run is TOLD there: neither tool's description sends a person to a direct message with
    // a key (an agent answered from the description alone, without calling the tool).
    const { register: registerSettings } = await import("../src/mcp/tools/settings.ts");
    const described = (registerWith, name) => {
      const tools = new Map();
      registerWith({ registerTool: (tool, def) => tools.set(tool, def) }, ctxFromClaims({ channelId: "C_SEC", slug: SLUG, authorId: DEV, threadKey: "1700000000.000300", principalTrusted: true, engine: "claude" }));
      return String(tools.get(name).description);
    };
    for (const [registerWith, name] of [[register, "add_credential"], [registerSettings, "change_setting"]]) {
      const sdk = described(registerWith, name);
      assert.match(sdk, /Composio runs in SDK mode/, name);
      assert.doesNotMatch(sdk, /in their DM\)|only in their own direct message with you/, `${name}: no direct-message procedure in SDK mode`);
      save({ composioMode: "personal" });
      const personal = described(registerWith, name);
      assert.doesNotMatch(personal, /SDK mode/, `${name}: unchanged where people keep their own key`);
      assert.match(personal, /personal\.composioToken/, name);
      save({ composioMode: "sdk" });
    }
  } finally { save({ composioMode: "personal" }); }

  // Any other personal secret is still saved from a shared conversation, as before.
  assert.match(await reply(toolsFor(DEV), "add_credential", { type: "secret", name: "OTHER_SHARED_TOKEN", value: "other-value-1234567890" }), /^✅ Saved your personal secret `OTHER_SHARED_TOKEN`/);
  await scoped.patchUserEnv(DEV, { remove: "OTHER_SHARED_TOKEN" });

  // In the person's OWN direct message the name is theirs to use; somebody else's is shared to them.
  const DM = "secrets-dm";
  await store.saveChannelMeta(DM, { ...store.defaultChannelMeta({ channelId: "D_SEC", name: "dm", type: "im", isDM: true }), dmUserId: DEV });
  const inDm = (authorId) => {
    const tools = new Map();
    register({ registerTool: (name, def, handler) => tools.set(name, { def, handler }) }, ctxFromClaims({ channelId: "D_SEC", slug: DM, authorId, threadKey: "1700000000.000400", principalTrusted: true, engine: "claude" }));
    return tools;
  };
  assert.match(await reply(inDm(ADMIN), "add_credential", { type: "secret", name: "COMPOSIO_API_KEY", value: "ak_other-person-0000000001234" }), /^A Composio key is saved only where nobody else sees it/, "a direct message that is not the author's own");
  assert.match(await reply(inDm(DEV), "add_credential", { type: "secret", name: "COMPOSIO_API_KEY", value: "ak_dm-canary-00000000001234" }), /^✅ Saved your personal secret `COMPOSIO_API_KEY`/);
  await scoped.patchUserEnv(DEV, { remove: "COMPOSIO_API_KEY" });
});

test("list_credentials (type secret) reports the remaining raw (unruled) secrets as a FINDING, worded for the strict setting in force", async () => {
  const { saveSettings } = await import("../src/config/settings.js");
  const { unruledFinding } = await import("../src/mcp/tools/tokens.js");
  // CHAN_DB_PASSWORD is READABLE (a password); CHAN_TOKEN, ORG_TOKEN and MY_TOKEN are HIDDEN behind
  // approval rules and a GitHub token is ruled by the catalog — none of those is a finding.
  await scoped.patchUserEnv(DEV, { set: { name: "GITHUB_TOKEN", value: "gh-value-1234567890" } });
  saveSettings({ containerEgressSecretsStrict: true, containerEgressMode: "proxy" });
  const strict = await reply(toolsFor(DEV), "list_credentials", { type: "secret" });
  assert.match(strict, /\*\*Finding:\*\* 1 secret is READABLE — `CHAN_DB_PASSWORD`: WITHHELD from containers \(strict mode\)\./);
  assert.doesNotMatch(strict.match(/\*\*Finding:\*\*[^\n]*/)[0], /GITHUB_TOKEN|CHAN_TOKEN/, "a ruled or hidden secret is not a finding");
  assert.match(strict, /`CHAN_TOKEN`[^\n]*hidden \(placeholder\); approved servers: none yet/);
  assert.match(strict, /`CHAN_DB_PASSWORD`[^\n]*readable \(withheld by strict mode\)/);
  assert.match(strict, /an automatically readable one is withheld \(strict mode\), while an explicitly readable one is injected raw/);
  saveSettings({ containerEgressSecretsStrict: false });
  const raw = await reply(toolsFor(DEV), "list_credentials", { type: "secret", scope: "channel" });
  assert.match(raw, /\*\*Finding:\*\* 1 secret is READABLE — `CHAN_DB_PASSWORD`: injected RAW into containers\./);
  assert.match(raw, /`CHAN_DB_PASSWORD`[^\n]*readable \(raw\)/);
  assert.equal(unruledFinding([], { strict: true }), "", "nothing unruled, no finding");
  await scoped.patchUserEnv(DEV, { remove: "GITHUB_TOKEN" });
  saveSettings({ containerEgressSecretsStrict: true });
});

test("list_credentials (type secret) distinguishes explicit readable from automatic withholding and uses the winning scope", async () => {
  const { saveSettings } = await import("../src/config/settings.js");
  saveSettings({ containerEgressSecretsStrict: true, containerEgressMode: "proxy" });
  await scoped.patchUserEnv(DEV, { set: { name: "CLI_API_KEY", value: "fixture-cli-value-123456", exposure: "readable" } });
  try {
    const listed = await reply(toolsFor(DEV), "list_credentials", { type: "secret" });
    assert.match(listed, /\*\*Explicit readable:\*\* `CLI_API_KEY`: injected RAW into containers \(explicit readable choice, including in strict mode\)/);
    assert.doesNotMatch(listed.match(/\*\*Finding:\*\*[^\n]*/)[0], /CLI_API_KEY/);
    assert.doesNotMatch(listed, /fixture-cli-value-123456/);
    const explicitOnly = await reply(toolsFor(DEV), "list_credentials", { type: "secret", scope: "personal" });
    assert.match(explicitOnly, /\*\*Explicit readable:\*\*/);
    assert.doesNotMatch(explicitOnly, /\*\*Finding:\*\*/);
    // An explicit lower-scope entry cannot opt the automatic conversation entry into raw access.
    scoped.patchOrgEnv({ set: { name: "CHAN_DB_PASSWORD", value: "fixture-org-password-1", exposure: "readable" } });
    const shadowed = await reply(toolsFor(DEV), "list_credentials", { type: "secret" });
    assert.match(shadowed, /\*\*Finding:\*\* 1 secret is READABLE — `CHAN_DB_PASSWORD`: WITHHELD/);
    assert.doesNotMatch(shadowed.match(/\*\*Explicit readable:\*\*[^\n]*/)[0], /CHAN_DB_PASSWORD/);
    // A higher-scope hidden entry likewise removes a lower-scope readable finding.
    await scoped.patchUserEnv(DEV, { set: { name: "CHAN_TOKEN", value: "fixture-user-token-001", exposure: "readable" } });
    const hidden = await reply(toolsFor(DEV), "list_credentials", { type: "secret" });
    assert.doesNotMatch(hidden.match(/\*\*Explicit readable:\*\*[^\n]*/)[0], /CHAN_TOKEN/);
    await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "CLI_API_KEY", mode: "auto" });
    const auto = await reply(toolsFor(DEV), "list_credentials", { type: "secret", scope: "personal" });
    assert.match(auto, /`CLI_API_KEY`[^\n]*hidden \(placeholder\)/);
    assert.doesNotMatch(auto.match(/\*\*Explicit readable:\*\*[^\n]*/)?.[0] || "", /CLI_API_KEY/);
  } finally {
    await scoped.patchUserEnv(DEV, { remove: "CLI_API_KEY" });
    await scoped.patchUserEnv(DEV, { remove: "CHAN_TOKEN" });
    scoped.patchOrgEnv({ remove: "CHAN_DB_PASSWORD" });
  }
});

test("strict is the default when nothing is stored; the boot pin keeps an existing install off and makes a new one strict", async () => {
  const { getContainerRuntime, pinEgressSecretsStrictDefault } = await import("../src/config/settings.js");
  const saved = [];
  const save = (patch) => saved.push(patch);
  assert.equal(pinEgressSecretsStrictDefault({ configured: true, save, read: () => ({ slackBotToken: "x" }) }), false, "an upgraded install keeps raw-and-flagged");
  assert.equal(pinEgressSecretsStrictDefault({ configured: false, save, read: () => ({}) }), true, "a brand-new install is strict");
  assert.deepEqual(saved, [{ containerEgressSecretsStrict: false }, { containerEgressSecretsStrict: true }]);
  assert.equal(pinEgressSecretsStrictDefault({ configured: true, save, read: () => ({ containerEgressSecretsStrict: true }) }), true, "a stored choice is never touched");
  assert.equal(saved.length, 2);
  const { getSettings } = await import("../src/config/settings.js");
  assert.equal(typeof getSettings().containerEgressSecretsStrict, "boolean");
  assert.equal(getContainerRuntime().egressSecretsStrict, getSettings().containerEgressSecretsStrict !== false);
});

// Hidden/readable and approved servers (src/gateway/secret-host-approvals.js, 2026-09-27).
test("change_credential (type secret) mode and allow_host: scoped authority, the value untouched, engine APIs refused", async () => {
  const { secretModeTier, secretCardTier, buildControlPlane: plane, gateCardTier } = await import("../src/mcp/gateway-server.js");
  assert.deepEqual(["organization", "conversation", "personal", undefined].map((scope) => secretModeTier(scope)), ["admin", "manage", "any", "any"]);
  // The card (only for READABLE) is approved by the organization's admin, anyone working in the
  // conversation, or the personal secret's owner — never a bystander for someone else's.
  assert.deepEqual(["organization", "conversation", "personal", undefined].map((scope) => secretCardTier(scope)), ["admin", "", "owner", "owner"]);
  const change = plane({ loadMeta: async () => ({}) }).get("change_credential");
  assert.equal(change.details({ type: "secret", name: "T", mode: "hidden" }), null, "hiding is automatic");
  assert.match(change.details({ type: "secret", name: "T", mode: "readable" }), /READABLE/);
  assert.equal(gateCardTier(change, { type: "secret", scope: "personal", mode: "readable" }), "owner");
  assert.equal(gateCardTier(change, { type: "secret", scope: "conversation", mode: "readable" }), "");
  assert.equal(gateAuthz(change, { type: "secret", scope: "conversation", mode: "readable" }), "manage");
  assert.equal(gateCardTier(change, { type: "secret", scope: "organization", allow_host: "h.example" }), "admin");
  assert.equal(gateAuthz(change, { type: "secret", scope: "conversation", allow_host: "h.example" }), "any");
  assert.match(change.details({ type: "secret", name: "T", allow_host: "h.example" }), /to be sent to h\.example/);
  // One change per call: both or neither is refused before any card.
  assert.match(await change.precheck({ type: "secret", name: "T", mode: "readable", allow_host: "h.example" }), /exactly one of `mode` or `allow_host`/);
  assert.match(await change.precheck({ type: "secret", name: "T" }), /exactly one of `mode` or `allow_host`/);
  assert.match(await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "T", mode: "hidden", allow_host: "h.example" }), /exactly one of `mode` or `allow_host`\. Nothing was changed\./);
  await scoped.patchUserEnv(DEV, { set: { name: "MY_PAY_TOKEN", value: "my-pay-value-1234567" } });
  assert.match(await reply(toolsFor(DEV), "list_credentials", { type: "secret", scope: "personal" }), /`MY_PAY_TOKEN`[^\n]*hidden \(placeholder\); approved servers: none yet/);
  assert.match(await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "MY_PAY_TOKEN", mode: "readable" }), /now readable/);
  assert.equal((await scoped.getUserEnv(DEV)).MY_PAY_TOKEN.value, "my-pay-value-1234567", "the value is untouched");
  assert.match(await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "MY_PAY_TOKEN", mode: "auto" }), /now hidden \(decided automatically\)/);
  // Hidden chosen for a secret used outside HTTPS: the choice is stored but cannot take effect, and
  // the answer says so instead of reporting "is now readable" as a success.
  await scoped.patchUserEnv(DEV, { set: { name: "MY_DB_URL", value: "postgres://u:p@db.example/app" } });
  const kept = await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "MY_DB_URL", mode: "hidden" });
  assert.match(kept, /^⚠️ `MY_DB_URL` is NOT hidden: your choice is stored, but it stays readable \(kept readable although hidden was chosen/);
  assert.doesNotMatch(kept, /✅|is now readable/);
  assert.equal((await scoped.getUserEnv(DEV)).MY_DB_URL.exposure, "hidden", "the choice is stored");
  await scoped.patchUserEnv(DEV, { remove: "MY_DB_URL" });
  // A member cannot change the organization's, nor this conversation's without managing it.
  assert.match(await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "ORG_TOKEN", mode: "readable", scope: "organization" }), /Only organization admins/);
  // Approved members manage a channel by default (2026-10-07), so a member changes this
  // conversation's secret modes; a channel that keeps managers to admins still refuses them.
  assert.match(await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "CHAN_TOKEN", mode: "readable", scope: "conversation" }), /now readable/);
  assert.match(await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "CHAN_TOKEN", mode: "hidden", scope: "conversation" }), /now hidden/);
  await store.patchChannelMeta(SLUG, { manageAccess: "admins" });
  assert.match(await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "CHAN_TOKEN", mode: "readable", scope: "conversation" }), /managers/);
  await store.patchChannelMeta(SLUG, { manageAccess: "members" });
  // allow_host: the organization's needs an admin, a personal one its owner, a conversation's
  // anyone working there; exact hosts only, never an engine API.
  assert.match(await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "ORG_TOKEN", allow_host: "api.pay.example", scope: "organization" }), /Only organization admins/);
  assert.match(await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "MY_PAY_TOKEN", allow_host: "api.pay.example" }), /may now be used on api\.pay\.example/);
  assert.deepEqual((await scoped.getUserEnv(DEV)).MY_PAY_TOKEN.approvedHosts, ["api.pay.example"]);
  assert.match(await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "CHAN_TOKEN", allow_host: "api.pay.example", scope: "conversation" }), /may now be used on api\.pay\.example/);
  assert.match(await reply(toolsFor(ADMIN), "change_credential", { type: "secret", name: "ORG_TOKEN", allow_host: "api.anthropic.com", scope: "organization" }), /model API/);
  assert.match(await reply(toolsFor(ADMIN), "change_credential", { type: "secret", name: "ORG_TOKEN", allow_host: "*.pay.example", scope: "organization" }), /single host name/);
  assert.match(await reply(toolsFor(ADMIN), "change_credential", { type: "secret", name: "ORG_TOKEN", allow_host: "API.pay.example", scope: "organization" }), /may now be used on api\.pay\.example/);
  assert.deepEqual(scoped.getOrgEnv().ORG_TOKEN.approvedHosts, ["api.pay.example"]);
  assert.match(await reply(toolsFor(ADMIN), "change_credential", { type: "secret", name: "CHAN_TOKEN", allow_host: "api.other.example", scope: "conversation" }), /may now be used on api\.other\.example/);
  await scoped.patchUserEnv(DEV, { remove: "MY_PAY_TOKEN" });
});


test("change_credential (type secret) mode reports automatic password withholding under the current strict policy", async () => {
  const { getSettings, saveSettings } = await import("../src/config/settings.js");
  const previous = getSettings().containerEgressSecretsStrict;
  try {
    saveSettings({ containerEgressSecretsStrict: true });
    await scoped.patchUserEnv(DEV, { set: { name: "QA_MODE_PASSWORD", value: "fixture-mode-password-123", exposure: "readable" } });
    const automatic = await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "QA_MODE_PASSWORD", mode: "auto" });
    assert.match(automatic, /withheld by strict mode/);
    // A kind's automatic choice is told apart from a pin, so "already readable" is never the answer.
    assert.match(automatic, /readable by kind \(not pinned\).*pinning it readable with change_credential injects it/);
    assert.doesNotMatch(automatic, /pinned readable\]/);
    const readable = await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "QA_MODE_PASSWORD", mode: "readable" });
    assert.match(readable, /readable \(raw\).*pinned readable/);
  } finally {
    await scoped.patchUserEnv(DEV, { remove: "QA_MODE_PASSWORD" });
    saveSettings({ containerEgressSecretsStrict: previous });
  }
});

// Regression (QA IFACE-SCOPED-SECRETS-01, 2026-12-04): a secret changed through the gateway tools
// left no audit event, while the admin API, Slack and the Activity settings each record one. Every
// tool mutation now logs the same event kind those surfaces use — name, scope, actor and the
// conversation it was asked from — and never the value.
test("secret tool mutations are audited like every other secret surface, never with the value", async () => {
  const { readEvents } = await import("../src/util/logger.js");
  const baseline = readEvents({ limit: 1000 }).length;
  const fresh = () => { const all = readEvents({ limit: 1000 }); return all.slice(0, all.length - baseline).filter((e) => /_env_|secret_/.test(e.event) && e.via === "gateway_tool"); };
  const VALUE = "audit-value-ab12cd34ef56";
  assert.match(await reply(toolsFor(DEV), "add_credential", { type: "secret", name: "audit_tool_token", value: VALUE }), /Saved your personal secret/);
  assert.match(await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "AUDIT_TOOL_TOKEN", mode: "readable" }), /now readable/);
  assert.match(await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "AUDIT_TOOL_TOKEN", allow_host: "api.audit.example" }), /may now|Recorded/);
  assert.match(await reply(toolsFor(DEV), "remove_credential", { type: "secret", name: "audit_tool_token" }), /Removed your personal secret/);
  assert.match(await reply(toolsFor(ADMIN), "add_credential", { type: "secret", name: "AUDIT_ORG_TOKEN", value: VALUE, scope: "org" }), /Saved the organization secret/);
  assert.match(await reply(toolsFor(ADMIN), "change_credential", { type: "secret", name: "AUDIT_ORG_TOKEN", mode: "hidden", scope: "organization" }), /now hidden/);
  assert.match(await reply(toolsFor(ADMIN), "remove_credential", { type: "secret", name: "AUDIT_ORG_TOKEN", scope: "organization" }), /Removed the organization secret/);
  assert.match(await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "CHAN_TOKEN", mode: "hidden", scope: "conversation" }), /now hidden/);
  assert.match(await reply(toolsFor(DEV), "change_credential", { type: "secret", name: "CHAN_TOKEN", allow_host: "api.audit.example", scope: "conversation" }), /may now/);
  // Refusals change nothing and log nothing.
  assert.match(await reply(toolsFor(DEV), "add_credential", { type: "secret", name: "AUDIT_REFUSED", value: VALUE, scope: "org" }), /Only organization admins/);
  assert.match(await reply(toolsFor(DEV), "add_credential", { type: "secret", name: "PATH", value: VALUE }), /❌/);

  const events = fresh().reverse();
  const shape = events.map((e) => [e.event, e.scope, e.name, e.actor, e.user || "", e.slug || "", e.channel || ""]);
  assert.deepEqual(shape, [
    ["user_env_set", "personal", "AUDIT_TOOL_TOKEN", DEV, DEV, SLUG, "C_SEC"],
    ["secret_mode_set", "personal", "AUDIT_TOOL_TOKEN", DEV, DEV, SLUG, "C_SEC"],
    ["secret_host_approved", "personal", "AUDIT_TOOL_TOKEN", DEV, DEV, SLUG, "C_SEC"],
    ["user_env_removed", "personal", "AUDIT_TOOL_TOKEN", DEV, DEV, SLUG, "C_SEC"],
    ["org_env_set", "organization", "AUDIT_ORG_TOKEN", ADMIN, "", SLUG, "C_SEC"],
    ["secret_mode_set", "organization", "AUDIT_ORG_TOKEN", ADMIN, "", SLUG, "C_SEC"],
    ["org_env_removed", "organization", "AUDIT_ORG_TOKEN", ADMIN, "", SLUG, "C_SEC"],
    ["secret_mode_set", "channel", "CHAN_TOKEN", DEV, "", SLUG, "C_SEC"],
    ["secret_host_approved", "channel", "CHAN_TOKEN", DEV, "", SLUG, "C_SEC"],
  ]);
  assert.equal(events.find((e) => e.event === "secret_mode_set" && e.scope === "personal").exposure, "readable");
  assert.equal(events.find((e) => e.event === "secret_host_approved" && e.scope === "channel").host, "api.audit.example");
  // The admin Activity feed shows them in its default "admin & security" slice.
  const { isAdminEvent } = await import("../public/admin-events.js");
  for (const e of events) assert.ok(isAdminEvent(e), `${e.event} is labeled in the audit feed`);
  const raw = JSON.stringify(readEvents({ limit: 1000 }));
  assert.ok(!raw.includes(VALUE), "no audit event carries a secret value");
});

test("a card-gated secret tool call applied on a click audits the approver beside the requester; a run's own claim cannot", async () => {
  const { readEvents } = await import("../src/util/logger.js");
  const baseline = readEvents({ limit: 1000 }).length;
  const fresh = () => { const all = readEvents({ limit: 1000 }); return all.slice(0, all.length - baseline).filter((e) => /secret_/.test(e.event) && e.via === "gateway_tool").reverse(); };
  const applied = (claims) => {
    const tools = new Map();
    register({ registerTool: (name, def, handler) => tools.set(name, { def, handler }) }, ctxFromClaims({ channelId: "C_SEC", slug: SLUG, authorId: DEV, threadKey: "1700000000.000300", principalTrusted: true, engine: "claude", ...claims }));
    return tools;
  };
  // The saved call as server.js's control-plane invoker builds it: origin "approval" + the clicker.
  assert.match(await reply(applied({ origin: "approval", approvedBy: ADMIN }), "change_credential", { type: "secret", name: "CHAN_TOKEN", allow_host: " API.Card.Example. ", scope: "conversation" }), /may now/);
  // A run's own capability naming an approver is not an approval and is not recorded as one.
  assert.match(await reply(applied({ approvedBy: ADMIN }), "change_credential", { type: "secret", name: "CHAN_TOKEN", mode: "hidden", scope: "conversation" }), /now hidden/);
  assert.deepEqual(fresh().map((e) => [e.event, e.actor, e.approvedBy ?? null, e.host ?? null]), [
    ["secret_host_approved", DEV, ADMIN, "api.card.example"],
    ["secret_mode_set", DEV, null, null],
  ]);
});
