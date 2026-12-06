// The redesigned Slack Settings (2026-10): inline forms saved through the modal's own submit, the
// variables' ⋯ menu (Replace value · Allowed servers · Make readable/secret · Remove) with its
// in-place confirmations, connection edits and removals per scope, and who may do which.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const { applySettingsConfirm, applyVariableMenu, handleSettingsFormSubmission, removeSettingsForm, saveSettingsForm } = await import("../src/slack/app.js");
const { buildChannelSettingsView, readSettingsForm, settingsFieldBlockId, settingsFormSpec, parseSettingsMetadata } = await import("../src/slack/channel-settings.js");
const { settingViews } = await import("./fixtures/setting-views.ts");
const store = await import("../src/config/store.js");
const { listChannelEnv } = await import("../src/config/channel-env.js");
const { listUserEnv, listOrgEnv } = await import("../src/config/scoped-env.js");

const entry = await store.upsertChannelEntry("C_REDESIGN", { name: "redesign", type: "channel", isDM: false });
await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId: "C_REDESIGN", name: "redesign", type: "channel", isDM: false }), manageAccess: "admins" });
await store.setUser("U_MEMBER", { name: "Member", approved: true });
const meta = async () => store.getChannelMeta(entry.slug);
const ctx = async (overrides = {}) => ({ entry, meta: await meta(), clicker: "U_MEMBER", userIsAdmin: false, userIsApproved: true, ...overrides });
const channelVar = async (name) => listChannelEnv(await meta()).find((row) => row.name === name);

test("the variable ⋯ menu: add, allowed servers, replace value, readable/secret and remove all do what they say", async () => {
  assert.deepEqual(await saveSettingsForm("var-add:c", { name: "acme_api_key", value: "acme-secret-value-1111", secret: true }, await ctx()), { notice: "✅ Added *ACME_API_KEY*." });
  let row = await channelVar("ACME_API_KEY");
  assert.equal(row.protected, true, "a ticked Secret is hidden");
  assert.equal(row.last4, "1111");

  // Allowed servers: opens a form prefilled with the current list, then replaces it.
  assert.deepEqual(await applyVariableMenu({ s: "c", n: "ACME_API_KEY", a: "hosts" }, await ctx()), { form: "var-hosts:c:ACME_API_KEY" });
  const saved = await saveSettingsForm("var-hosts:c:ACME_API_KEY", { hosts: "api.acme.example, *.acme.example" }, await ctx());
  assert.match(saved.notice, /only to api\.acme\.example, \*\.acme\.example/);
  row = await channelVar("ACME_API_KEY");
  assert.deepEqual(row.hosts, ["api.acme.example", "*.acme.example"]);
  assert.equal(row.approval, false, "declared servers need no approval card");
  assert.equal(settingsFormSpec("var-hosts:c:ACME_API_KEY", { secrets: [row] }).fields[0].initial, "api.acme.example, *.acme.example");
  assert.equal((await saveSettingsForm("var-hosts:c:ACME_API_KEY", { hosts: "not a host!" }, await ctx())).field, "hosts");

  // Replace value keeps the type and the allowed servers.
  assert.deepEqual(await applyVariableMenu({ s: "c", n: "ACME_API_KEY", a: "value" }, await ctx()), { form: "var-val:c:ACME_API_KEY" });
  assert.match((await saveSettingsForm("var-val:c:ACME_API_KEY", { value: "acme-secret-value-2222" }, await ctx())).notice, /Same type and allowed servers/);
  row = await channelVar("ACME_API_KEY");
  assert.equal(row.last4, "2222");
  assert.deepEqual(row.hosts, ["api.acme.example", "*.acme.example"]);
  assert.equal(row.protected, true);

  // Make readable asks first; confirming hands programs the real value.
  assert.deepEqual(await applyVariableMenu({ s: "c", n: "ACME_API_KEY", a: "readable" }, await ctx()), { confirm: "var-read:c:ACME_API_KEY" });
  assert.equal((await channelVar("ACME_API_KEY")).protected, true, "nothing changes before the confirmation");
  assert.match(await applySettingsConfirm("var-read:c:ACME_API_KEY", await ctx()), /readable/);
  assert.equal((await channelVar("ACME_API_KEY")).protected, false);
  // Make secret applies at once, and its declared servers come back into force.
  assert.match((await applyVariableMenu({ s: "c", n: "ACME_API_KEY", a: "secret" }, await ctx())).notice, /secret again/);
  assert.equal((await channelVar("ACME_API_KEY")).protected, true);

  // Emptying the allowed servers falls back to "an admin approves each server".
  await saveSettingsForm("var-hosts:c:ACME_API_KEY", { hosts: "" }, await ctx());
  row = await channelVar("ACME_API_KEY");
  assert.equal(row.approval, true);
  assert.deepEqual(row.hosts, []);

  // A duplicate add is refused under the name, pointing at Replace value.
  const duplicate = await saveSettingsForm("var-add:c", { name: "ACME_API_KEY", value: "x".repeat(20) }, await ctx());
  assert.equal(duplicate.field, "name");
  assert.match(duplicate.error, /Replace value/);

  // Remove asks first, then removes.
  assert.deepEqual(await applyVariableMenu({ s: "c", n: "ACME_API_KEY", a: "remove" }, await ctx()), { confirm: "var-rm:c:ACME_API_KEY" });
  assert.ok(await channelVar("ACME_API_KEY"));
  await applySettingsConfirm("var-rm:c:ACME_API_KEY", await ctx());
  assert.equal(await channelVar("ACME_API_KEY"), undefined);
  await assert.rejects(applyVariableMenu({ s: "c", n: "ACME_API_KEY", a: "value" }, await ctx()), /no longer exists/);
});

test("an unticked Secret is readable; a password stays readable even when made secret, and says why", async () => {
  await saveSettingsForm("var-add:c", { name: "PLAIN_REGION", value: "eu-central-1-value", secret: false }, await ctx());
  assert.equal((await channelVar("PLAIN_REGION")).protected, false);
  await saveSettingsForm("var-add:c", { name: "SMTP_PASSWORD", value: "smtp-password-value-9", secret: true }, await ctx());
  const result = await applyVariableMenu({ s: "c", n: "SMTP_PASSWORD", a: "secret" }, await ctx());
  assert.match(result.notice, /stays readable/);
  assert.match(result.notice, /Add allowed servers to hide it/);
});

test("organization variables are admin-only; personal ones belong to the viewer", async () => {
  await assert.rejects(applyVariableMenu({ s: "o", n: "ANY", a: "value" }, await ctx()), /Only admins/);
  await assert.rejects(saveSettingsForm("var-add:o", { name: "ORG_KEY", value: "org-value-123456" }, await ctx()), /Only admins/);
  await saveSettingsForm("var-add:o", { name: "ORG_KEY", value: "org-value-123456" }, await ctx({ userIsAdmin: true }));
  assert.ok(listOrgEnv().some((row) => row.name === "ORG_KEY"));
  await saveSettingsForm("var-add:p", { name: "MY_TOKEN", value: "my-token-value-77", secret: true }, await ctx());
  assert.ok((await listUserEnv("U_MEMBER")).some((row) => row.name === "MY_TOKEN"));
  assert.equal(await channelVar("MY_TOKEN"), undefined, "a personal variable never lands on the channel");
});

test("connections save and remove per scope, never echo a token, and refuse what is wrong under its field", async () => {
  // The conversation's shared connections are a manager's call (test/channel-connections.test.ts
  // covers who may); this channel is managed by admins, so an admin drives the flow.
  const manager = async () => ctx({ clicker: "U_ADMIN", userIsAdmin: true });
  assert.equal((await saveSettingsForm("composio:c", { label: "Team", token: "" }, await manager())).field, "token", "a first save needs the token");
  assert.match((await saveSettingsForm("composio:c", { label: "Team", token: "ck_channel_secret_1234" }, await manager())).notice, /Composio account/);
  assert.equal((await meta()).composioToken, "ck_channel_secret_1234");
  assert.equal((await meta()).composioTokenLabel, "Team");
  // A label-only save keeps the token.
  await saveSettingsForm("composio:c", { label: "Ops", token: "" }, await manager());
  assert.equal((await meta()).composioToken, "ck_channel_secret_1234");
  assert.equal((await meta()).composioTokenLabel, "Ops");
  // A member who does not manage the channel can neither replace nor remove it.
  await assert.rejects(saveSettingsForm("composio:c", { label: "Mine", token: "ck_member_secret_9999" }, await ctx()), /managers or an admin can change its shared connections/);
  await assert.rejects(removeSettingsForm("composio:c", await ctx()), /managers or an admin can change its shared connections/);
  assert.equal((await meta()).composioToken, "ck_channel_secret_1234");
  assert.match(await removeSettingsForm("composio:c", await manager()), /Removed the channel's Composio token/);
  assert.equal((await meta()).composioToken, "");

  const badMake = await saveSettingsForm("make:c", { url: "https://evil.example/mcp", token: "make-key-123456" }, await manager());
  assert.equal(badMake.field, "url");
  await saveSettingsForm("make:c", { url: "https://eu1.make.com/mcp/server/abc-1", token: "make-key-123456" }, await manager());
  assert.equal((await meta()).makeToolboxKey, "make-key-123456");
  await assert.rejects(removeSettingsForm("make:c", await ctx()), /managers or an admin can change its shared connections/);
  await removeSettingsForm("make:c", await manager());
  assert.equal((await meta()).makeToolboxUrl, "");
});

test("a conversation's custom MCP servers need a manager; the viewer's own do not", async () => {
  await assert.rejects(saveSettingsForm("cm-add:c", { name: "linear", url: "https://93.184.215.14/mcp", token: "lin-token-123456" }, await ctx()), /managers or an admin/);
  assert.match((await saveSettingsForm("cm-add:c", { name: "linear", url: "https://93.184.215.14/mcp", token: "lin-token-123456" }, await ctx({ userIsAdmin: true }))).notice, /custom-linear/);
  // Editing keeps the token when the box is left empty; a private URL is refused under the URL.
  await saveSettingsForm("cm:c:linear", { url: "https://93.184.215.14/v2", token: "" }, await ctx({ userIsAdmin: true }));
  assert.equal((await meta()).customMcps[0].token, "lin-token-123456");
  assert.equal((await saveSettingsForm("cm:c:linear", { url: "https://127.0.0.1/", token: "" }, await ctx({ userIsAdmin: true }))).field, "url");
  assert.match((await saveSettingsForm("cm-add:p", { name: "notes", url: "https://93.184.215.14/mcp", token: "notes-token-123456" }, await ctx())).notice, /my-notes/);
  assert.match(await removeSettingsForm("cm:p:notes", await ctx()), /my-notes/);
  await removeSettingsForm("cm:c:linear", await ctx({ userIsAdmin: true }));
  assert.deepEqual((await meta()).customMcps, []);
});

test("an open form turns the footer into Save, and the submission saves it or puts the refusal under its field", async () => {
  const state = { channelId: "C_REDESIGN", slug: entry.slug, threadTs: "", ownerId: "U_MEMBER", tab: "you", form: "var-add:p" };
  const view = buildChannelSettingsView({ personalSecrets: [] }, state, { tab: "you" });
  assert.equal(view.submit.text, "Save");
  assert.equal(view.close.text, "Close");
  assert.equal(parseSettingsMetadata(view.private_metadata).form, "var-add:p");
  const nameBlock = settingsFieldBlockId("var-add:p", "name");
  assert.ok(view.blocks.some((block) => block.block_id === nameBlock));
  // Field ids are keyed by the form, so Slack cannot carry a typed value from one form into another.
  assert.notEqual(settingsFieldBlockId("var-add:p", "value"), settingsFieldBlockId("var-add:c", "value"));

  const values = (name, value) => ({
    [settingsFieldBlockId("var-add:p", "name")]: { v: { value: name } },
    [settingsFieldBlockId("var-add:p", "value")]: { v: { value } },
    [settingsFieldBlockId("var-add:p", "secret")]: { v: { selected_options: [{ value: "secret" }] } },
  });
  assert.deepEqual(readSettingsForm({ state: { values: values("A_B", "c") } }, "var-add:p"), { name: "A_B", value: "c", secret: true });
  const context = async () => ({ entry, meta: await meta(), userIsAdmin: false, userIsApproved: true });
  const rootView = async (_entry, _meta, nextState, _admin, { notice } = {}) => ({ type: "modal", notice, form: nextState.form, formError: nextState.formError, formDraft: nextState.formDraft });
  const submit = async (clicker, submitted, options = {}) => {
    const acks = [];
    const updates = [];
    const client = { views: { update: async (args) => { updates.push(args); } } };
    await handleSettingsFormSubmission({ ack: async (a) => { acks.push(a); }, body: { user: { id: clicker } }, view: { id: "V_ROOT", blocks: view.blocks, private_metadata: view.private_metadata, state: { values: submitted } }, client }, { context, rootView, ...options });
    return { acks, updates };
  };

  // A field-syntax refusal is answered at once, under its field, with Slack's own error styling.
  let r = await submit("U_MEMBER", values("1BAD", "value-123456"));
  assert.equal(r.acks[0].response_action, "errors");
  assert.ok(r.acks[0].errors[nameBlock], "the refusal sits under Name");
  assert.equal(r.updates.length, 0);

  // A valid save answers Slack first ("Saving…"), then repaints the same view with the result.
  r = await submit("U_MEMBER", values("FROM_FORM", "form-value-123456"));
  assert.equal(r.acks[0].response_action, "update");
  assert.equal(r.acks[0].view.notice, "⏳ Saving…");
  assert.equal(r.acks[0].view.form, "", "nothing can be submitted twice while it saves");
  assert.equal(r.updates.at(-1).view_id, "V_ROOT");
  assert.match(r.updates.at(-1).view.notice, /FROM_FORM/);
  assert.ok((await listUserEnv("U_MEMBER")).some((row) => row.name === "FROM_FORM"));

  // A refusal only the save can find (here a duplicate) reopens the form, error under its field,
  // non-secret fields refilled and the value box empty.
  r = await submit("U_MEMBER", values("FROM_FORM", "another-value-123456"));
  const reopened = r.updates.at(-1).view;
  assert.equal(reopened.form, "var-add:p");
  assert.equal(reopened.formError.field, "name");
  assert.match(reopened.formError.error, /Replace value/);
  assert.deepEqual(reopened.formDraft, { name: "FROM_FORM" }, "the value is never carried back");
  const rendered = buildChannelSettingsView({ personalSecrets: [] }, { ...state, formError: reopened.formError, formDraft: reopened.formDraft }, { tab: "you" });
  assert.equal(rendered.blocks.find((block) => block.block_id === nameBlock).element.initial_value, "FROM_FORM");
  assert.match(JSON.stringify(rendered), /⚠️ FROM_FORM already exists/);
  assert.equal(rendered.blocks.find((block) => block.block_id === settingsFieldBlockId("var-add:p", "value")).element.initial_value, undefined);

  // The slow part is bounded: a save that outlasts the budget is reported and can never land.
  let late = false;
  r = await submit("U_MEMBER", values("SLOW_ONE", "slow-value-123456"), {
    timeoutMs: 30,
    save: async (key, submitted, ctx) => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      try { await ctx.authorize(); late = true; } catch { /* expired: refused */ }
      return { notice: "should not be shown" };
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.match(r.updates.at(-1).view.notice, /timed out\. Nothing was saved/);
  assert.equal(late, false, "an expired save cannot pass its authority check");

  // Authority is re-checked after the slow checks: a manager demoted meanwhile writes nothing.
  let calls = 0;
  const demoting = async () => ({ entry, meta: await meta(), userIsAdmin: calls++ === 0, userIsApproved: true });
  const channelForm = buildChannelSettingsView({ customMcps: { channel: [] } }, { ...state, tab: "mcp", form: "cm-add:c" }, { tab: "mcp", canManageCustomMcp: true });
  const cmValues = {
    [settingsFieldBlockId("cm-add:c", "name")]: { v: { value: "late" } },
    [settingsFieldBlockId("cm-add:c", "url")]: { v: { value: "https://93.184.215.14/mcp" } },
    [settingsFieldBlockId("cm-add:c", "token")]: { v: { value: "late-token-123456" } },
  };
  const updates = [];
  await handleSettingsFormSubmission({ ack: async () => {}, body: { user: { id: "U_MEMBER" } }, view: { id: "V_ROOT", blocks: channelForm.blocks, private_metadata: channelForm.private_metadata, state: { values: cmValues } }, client: { views: { update: async (args) => { updates.push(args); } } } }, { context: demoting, rootView });
  assert.match(updates.at(-1).view.notice, /managers or an admin/);
  assert.equal(((await meta()).customMcps || []).some((entry) => entry.name === "late"), false);

  // Someone else's modal is refused without writing; a submission with no form open just closes.
  r = await submit("U_OTHER", values("NOPE", "nope-value-123456"));
  assert.equal(r.acks[0].response_action, "errors");
  assert.match(Object.values(r.acks[0].errors)[0], /isn't yours/, "the refusal is visible under the first field");
  assert.equal((await listUserEnv("U_MEMBER")).some((row) => row.name === "NOPE"), false);
  let closed = false;
  await handleSettingsFormSubmission({ ack: async (a) => { closed = a === undefined; }, body: { user: { id: "U_MEMBER" } }, view: { private_metadata: JSON.stringify({ c: "C_REDESIGN", s: entry.slug, u: "U_MEMBER", p: "you" }) } }, { context, rootView });
  assert.equal(closed, true);
});

// Slack rejects a whole view when ONE limit is broken, so every page — in every role, and with
// every inline form open — is checked against the Block Kit rules this modal leans on.
function blockKitProblems(view) {
  const problems = [];
  const text = (value, max, where) => { if (String(value ?? "").length > max) problems.push(`${where} longer than ${max}`); };
  if (view.blocks.length > 100) problems.push("more than 100 blocks");
  text(view.title.text, 24, "title");
  if (view.submit) text(view.submit.text, 24, "submit");
  text(view.close?.text, 24, "close");
  text(view.private_metadata, 3000, "private_metadata");
  if (view.blocks.some((block) => block.type === "input") && !view.submit) problems.push("input blocks without a submit button");
  const blockIds = new Set();
  const optionProblems = (element, where) => {
    const options = element.options || [];
    for (const option of options) {
      text(option.text?.text, 75, `${where} option text`);
      text(option.value, 150, `${where} option value`);
      if (option.description) text(option.description.text, 75, `${where} option description`);
    }
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    if (element.initial_option && !options.some((option) => same(option, element.initial_option))) problems.push(`${where} initial_option is not one of its options`);
    for (const initial of element.initial_options || []) if (!options.some((option) => same(option, initial))) problems.push(`${where} initial_options entry is not one of its options`);
    if (element.type === "overflow" && (options.length < 2 || options.length > 5)) problems.push(`${where} overflow needs 2-5 options`);
    if (element.type === "checkboxes" && options.length > 10) problems.push(`${where} more than 10 checkboxes`);
    if (/select/.test(element.type) && options.length > 100) problems.push(`${where} more than 100 options`);
    if (element.initial_options && !element.initial_options.length) problems.push(`${where} empty initial_options`);
  };
  view.blocks.forEach((block, index) => {
    const where = `block ${index} (${block.type})`;
    if (block.block_id) {
      if (blockIds.has(block.block_id)) problems.push(`${where} duplicate block_id ${block.block_id}`);
      blockIds.add(block.block_id);
      text(block.block_id, 255, `${where} block_id`);
    }
    if (block.type === "header") text(block.text.text, 150, where);
    if (block.type === "section" && block.text) text(block.text.text, 3000, where);
    if (block.type === "context" && block.elements.length > 10) problems.push(`${where} more than 10 context elements`);
    const elements = [...(block.accessory ? [block.accessory] : []), ...(block.type === "actions" ? block.elements : []), ...(block.type === "input" ? [block.element] : [])];
    if (block.type === "actions" && block.elements.length > 25) problems.push(`${where} more than 25 elements`);
    // The deployed Slack modal rejected this placement with `unsupported element: multiselect`,
    // despite current docs also listing actions blocks. Guard that observed compatibility case;
    // section accessories support the same immediate block_actions callbacks.
    if (block.type === "actions" && block.elements.some((element) => element.type.startsWith("multi_"))) problems.push(`${where} unsupported multiselect placement`);
    const actionIds = new Set();
    for (const element of elements) {
      if (element.action_id) {
        if (actionIds.has(element.action_id)) problems.push(`${where} duplicate action_id ${element.action_id}`);
        actionIds.add(element.action_id);
        text(element.action_id, 255, `${where} action_id`);
      }
      if (element.type === "button") { text(element.text.text, 75, `${where} button text`); text(element.value, 2000, `${where} button value`); }
      optionProblems(element, where);
    }
  });
  return problems;
}

test("every page, in every role and with every inline form open, passes Block Kit and deployed modal compatibility checks", () => {
  const masked = (last4) => ({ configured: true, last4 });
  const long = "X".repeat(64);
  const snapshot = {
    runtime: { scopes: {
      channel: { values: { engine: "", model: "", effort: "" }, inherited: { engine: "Claude", model: "Opus", effort: "high" }, options: { engines: [{ label: "Claude", value: "claude" }], models: [{ label: "Opus", value: "opus" }], efforts: [{ label: "High", value: "high" }] } },
      thread: { values: { engine: "claude", model: "", effort: "" }, pinned: true, inherited: {}, options: { engines: [{ label: "Claude", value: "claude" }], models: [], efforts: [] } },
    } },
    mode: { autoMode: true, allowNetwork: true },
    access: { access: "approved", manageAccess: "custom", managers: ["U2"] },
    people: Array.from({ length: 70 }, (_, i) => ({ id: `U${i}`, approved: i % 2 === 0, guest: i % 2 === 1, excluded: i % 5 === 0, use: i % 3 === 0, manage: i === 2, isAdmin: i === 0 })),
    focusMember: { id: "U5", approved: true, use: true, manage: false, inChannel: true },
    vpn: { configured: false, state: "unconfigured" },
    resume: { inThread: true, command: "codex resume 019a7c2e" },
    connections: { composioMode: "personal", composioChannel: masked("t5zq"), composioTokenLabel: "Team", makeToolboxUrl: "https://eu1.make.com/mcp/server/x", makeToolboxKey: masked("mkey") },
    my: { composio: masked("9f2a"), composioLabel: "me" },
    customMcps: { channel: [{ name: "linear", serverName: "custom-linear", url: "https://mcp.linear.app/mcp", tokenLast4: "ABCD" }], personal: [{ name: "notes", serverName: "my-notes", url: "https://notes.example/mcp", tokenLast4: "WXYZ" }] },
    cloudMcp: { claude: { ready: true, options: Array.from({ length: 120 }, (_, i) => ({ key: `srv-${i}`, label: `Server ${i}` })), selected: ["srv-1"], inherited: ["drive"] }, codex: { ready: false } },
    secrets: [{ name: long, last4: "beef", protected: true, hosts: ["a.example", "b.example"] }, { name: "GMAIL_APP_PASSWORD", last4: "rzhb", protected: false }],
    orgSecrets: [{ name: "ORG_KEY", last4: "o123", protected: true, approval: true, hosts: [] }],
    personalSecrets: [{ name: "MY_TOKEN", last4: "p123", protected: true, approval: true, hosts: [] }],
    skills: { template: "Development", templateSlug: "development", templates: [{ slug: "development", name: "Development" }], additional: ["pdf"], channel: ["pdf", "review"], organization: ["gateway-usage"], notLoaded: [{ name: "private-one", tier: "channel" }, { name: "private-two", tier: "organization" }] },
    skillPicker: { options: Array.from({ length: 130 }, (_, i) => ({ key: `skill-${i}`, label: `skill-${i}`, description: "d".repeat(200) })), selected: ["skill-3"] },
    mySkillPicker: { options: [{ key: "email-triage", label: "email-triage" }], selected: [], foreign: ["someone-elses-skill"] },
    apiTokens: { manager: true, tokens: Array.from({ length: 25 }, (_, i) => ({ id: i + 1, name: `flow <${i}> ${"n".repeat(80)}`, prefix: "cgk_abcd", last4: "wxyz", createdBy: i % 2 ? "U_OWNER" : "U_OTHER", createdAt: "2026-11-03T10:00:00.000Z", lastUsedAt: i % 3 ? "" : "2026-11-04T10:00:00.000Z", revoked: false })) },
    automations: [
      { id: "rec1", cron: "0 9 * * 1-5", description: "Daily", enabled: true, kind: "task", lastStatus: "ok" },
      { id: "once1", once: true, runAt: "2026-10-01T07:30:00.000Z", description: "Ping", enabled: true, kind: "reminder" },
    ],
  };
  const state = { channelId: "C_KIT", slug: "kit", threadTs: "1.2", ownerId: "U_OWNER" };
  const roles = [
    { settings: settingViews({}, { editable: false }), canEditSecrets: true },
    { settings: settingViews({}, { modes: ["read", "worker"] }), canEditSecrets: true, canManageCustomMcp: true, canManageVpn: true },
    { settings: settingViews({}), canEditSecrets: true, canManageCustomMcp: true, canManageVpn: true, canEditOrgSecrets: true, canManageCloudMcp: true },
  ];
  const forms = ["composio:c", "make:c", "cm-add:c", "cm:c:linear", `var-add:c`, `var-val:c:${long}`, `var-hosts:c:${long}`, "var-add:o", "composio:p", "cm-add:p", "cm:p:notes", "var-add:p", "var-val:p:MY_TOKEN", "tok-add:c"];
  const formPage = (key) => key.startsWith("tok") ? "api" : (key.startsWith("var") ? (key.includes(":p") ? "you" : "variables") : key.includes(":p") ? "you" : "mcp");
  for (const options of roles) {
    for (const tab of ["agent", "access", "mcp", "variables", "skills", "schedules", "api", "diagnostics", "you"]) {
      for (const extra of [{}, { confirm: `var-rm:c:${long}` }, { confirm: "sched-rm:rec1" }, { memberFocus: "U5" }, { memberFocus: "UNOTHERE" }]) {
        const view = buildChannelSettingsView(snapshot, { ...state, ...extra }, { ...options, tab, notice: "✅ Saved." });
        assert.deepEqual(blockKitProblems(view), [], `${tab} ${JSON.stringify(options)} ${JSON.stringify(extra)}`);
      }
    }
    for (const form of forms) {
      const view = buildChannelSettingsView(snapshot, { ...state, form }, { ...options, tab: formPage(form) });
      assert.deepEqual(blockKitProblems(view), [], form);
    }
  }
  // A DM, too.
  assert.deepEqual(blockKitProblems(buildChannelSettingsView({ ...snapshot, isDM: true, mode: { adminMode: true } }, state, { tab: "agent", settings: settingViews({ isDM: true, adminMode: true }) })), []);
});

test("the You page names stored grants of another person's personal skill as not loaded", () => {
  const view = buildChannelSettingsView({ personalSecrets: [], mySkillPicker: { options: [{ key: "mine", label: "mine" }], selected: [], foreign: ["callbox-form"] } }, { channelId: "C_YOU", slug: "you", threadTs: "", ownerId: "U_SHAKED" }, { tab: "you" });
  const text = JSON.stringify(view.blocks);
  assert.match(text, /Not loaded: `callbox-form` — another person's personal skill/);
  const clean = buildChannelSettingsView({ personalSecrets: [], mySkillPicker: { options: [{ key: "mine", label: "mine" }], selected: [] } }, { channelId: "C_YOU", slug: "you", threadTs: "", ownerId: "U_SHAKED" }, { tab: "you" });
  assert.doesNotMatch(JSON.stringify(clean.blocks), /Not loaded/);
});

test("generic custom MCP forms save, preserve, replace and clear headers and query parameters", async () => {
  const url = "https://93.184.215.14/mcp";
  const added = await saveSettingsForm("cm-add:p", { name: "generic", url, authType: "custom", headers: "x-key=first-secret\nx-extra=second-secret", queryParams: "api_key=query-secret" }, await ctx());
  assert.match(added.notice, /my-generic/);
  const saved = async () => (await store.getUser("U_MEMBER")).customMcps.find((row) => row.name === "generic");
  assert.deepEqual((await saved()).headers, [{ name: "x-key", value: "first-secret" }, { name: "x-extra", value: "second-secret" }]);
  await saveSettingsForm("cm:p:generic", { url, headers: "x-key=", queryParams: "" }, await ctx());
  assert.deepEqual((await saved()).headers, [{ name: "x-key", value: "first-secret" }], "missing row removes it; blank row value preserves saved value");
  assert.equal((await saved()).queryParams[0].value, "query-secret", "blank collection preserves");
  await saveSettingsForm("cm:p:generic", { url, headers: "x-key=replacement", queryParams: "[]" }, await ctx());
  assert.equal((await saved()).headers[0].value, "replacement");
  assert.deepEqual((await saved()).queryParams, []);
  const bad = await saveSettingsForm("cm:p:generic", { url, headers: "invalid" }, await ctx());
  assert.equal(bad.field, "headers");
  assert.equal((await saved()).headers[0].value, "replacement");
  await saveSettingsForm("cm:p:generic", { url, headers: "[]" }, await ctx());
  assert.deepEqual((await saved()).headers, []);
  await removeSettingsForm("cm:p:generic", await ctx());
});

test("the Skills page names personal skills granted to the conversation or organization as not loaded", () => {
  const view = buildChannelSettingsView({ skills: { channel: ["mine"], additional: ["mine"], organization: [], notLoaded: [{ name: "shay-private", tier: "channel" }, { name: "org-private", tier: "organization" }] } }, { channelId: "C_SK", slug: "sk", threadTs: "", ownerId: "U1" }, { tab: "skills" });
  assert.match(JSON.stringify(view.blocks), /Not loaded: `shay-private`, `org-private` \(organization\) — a personal skill loads only for its author/);
});
