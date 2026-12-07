// Slack rejects a whole modal (`views.open` → `invalid_arguments`) when ONE block breaks a Block
// Kit rule, and the person just sees "An API error occurred". The first live open after the
// Enterprise harness picker landed did exactly that: a channel whose approved-harness list was
// empty (or named an engine the build no longer offers) rendered a multi-select with an EMPTY
// `initial_options`. This renders every Settings page for several viewer/channel/policy variants
// and checks the limits Slack enforces, so the next such drift fails here instead of in Slack.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
(await import("../src/config/settings.js")).saveSettings({ emailAccountsEnabled: true });
const { buildChannelSettingsView, CHANNEL_SETTINGS_TABS } = await import("../src/slack/channel-settings.js");
const { settingViews } = await import("./fixtures/setting-views.ts");

const len = (t) => (typeof t === "string" ? t : t?.text || "").length;
function validateElement(e, where, problems) {
  const bad = (msg) => problems.push(`${where}: ${msg}`);
  if (!e) return bad("missing element");
  if (e.action_id && e.action_id.length > 255) bad("action_id too long");
  if (e.type === "button") {
    if (!(len(e.text) > 0 && len(e.text) <= 75)) bad(`button text length ${len(e.text)}`);
    if (e.value !== undefined && String(e.value).length > 2000) bad("button value too long");
    if (e.confirm && !(len(e.confirm.title) <= 100 && len(e.confirm.text) <= 300 && len(e.confirm.confirm) <= 30 && len(e.confirm.deny) <= 30)) bad("confirm texts too long");
  }
  if (e.type === "plain_text_input") {
    if (e.placeholder && !(len(e.placeholder) > 0 && len(e.placeholder) <= 150)) bad(`placeholder length ${len(e.placeholder)}`);
    if (e.max_length !== undefined && !(e.max_length >= 1 && e.max_length <= 3000)) bad(`max_length ${e.max_length}`);
    if (e.initial_value !== undefined && !(typeof e.initial_value === "string" && e.initial_value.length > 0)) bad(`initial_value ${JSON.stringify(e.initial_value)}`);
    // Slack refuses the whole view when a prefilled value is longer than the input accepts.
    if (typeof e.initial_value === "string" && e.initial_value.length > (e.max_length ?? 3000)) bad(`initial_value length ${e.initial_value.length} over max_length ${e.max_length ?? 3000}`);
  }
  if (["static_select", "multi_static_select", "overflow", "checkboxes", "radio_buttons"].includes(e.type)) {
    const opts = e.options || (e.option_groups || []).flatMap((g) => g.options) || [];
    if (!(opts.length >= 1 && opts.length <= 100)) bad(`${opts.length} options`);
    if (e.type === "overflow" && opts.length > 5) bad("overflow has more than 5 options");
    for (const o of opts) {
      if (!(len(o.text) > 0 && len(o.text) <= 75)) bad(`option text length ${len(o.text)}`);
      if (String(o.value).length > 150) bad("option value too long");
      if (o.description && len(o.description) > 75) bad("option description too long");
    }
    if (e.placeholder && len(e.placeholder) > 150) bad("placeholder too long");
    if (e.initial_option && !opts.some((o) => o.value === e.initial_option.value)) bad(`initial_option ${e.initial_option.value} not among the options`);
    if (e.initial_options !== undefined) {
      if (!Array.isArray(e.initial_options) || !e.initial_options.length) bad("initial_options is empty — Slack refuses the view");
      for (const o of e.initial_options || []) if (!opts.some((x) => x.value === o.value)) bad(`initial option ${o.value} not among the options`);
    }
  }
}
export function blockKitProblems(view, where) {
  const problems = [];
  const bad = (msg) => problems.push(`${where}: ${msg}`);
  if (len(view.title) > 24) bad("title too long");
  if (view.submit && len(view.submit) > 24) bad("submit too long");
  if (view.close && len(view.close) > 24) bad("close too long");
  if (view.blocks.length > 100) bad(`${view.blocks.length} blocks`);
  const ids = new Set();
  view.blocks.forEach((b, i) => {
    const p = `${where}#${i}(${b.type})`;
    if (b.block_id) {
      if (ids.has(b.block_id)) problems.push(`${p}: duplicate block_id ${b.block_id}`);
      ids.add(b.block_id);
      if (b.block_id.length > 255) problems.push(`${p}: block_id too long`);
    }
    if (b.type === "header" && !(len(b.text) > 0 && len(b.text) <= 150)) problems.push(`${p}: header length ${len(b.text)}`);
    if (b.type === "section") {
      if (!((b.text && len(b.text) > 0 && len(b.text) <= 3000) || b.fields)) problems.push(`${p}: section text length ${len(b.text)}`);
      if (b.accessory) validateElement(b.accessory, `${p}.accessory`, problems);
    }
    if (b.type === "context") {
      if (!(b.elements?.length >= 1 && b.elements.length <= 10)) problems.push(`${p}: context elements`);
      for (const e of b.elements || []) if (!(len(e) > 0 && len(e) <= 2000)) problems.push(`${p}: context text length ${len(e)}`);
    }
    if (b.type === "actions") {
      if (!(b.elements?.length >= 1 && b.elements.length <= 25)) problems.push(`${p}: actions elements`);
      (b.elements || []).forEach((e, j) => {
        // Slack: "unsupported element: multiselect" — multi-selects live in a section accessory
        // or an input block, never in an actions block. This is what refused the live modal.
        if (String(e?.type || "").startsWith("multi_")) problems.push(`${p}.el${j}: ${e.type} is not allowed in an actions block`);
        validateElement(e, `${p}.el${j}`, problems);
      });
    }
    if (b.type === "input") {
      if (!(len(b.label) > 0 && len(b.label) <= 2000)) problems.push(`${p}: label`);
      if (b.hint && len(b.hint) > 2000) problems.push(`${p}: hint too long`);
      validateElement(b.element, `${p}.element`, problems);
    }
  });
  return problems;
}

const harnessOptions = [{ value: "claude", label: "Claude Code" }, { value: "codex", label: "Codex" }];
const base = {
  isDM: false, access: {}, mode: {},
  runtime: { harnessOptions, scopes: {}, configuredEngineId: "", configuredEngine: "", effectiveEngineId: "claude", effectiveEngine: "Claude Code", gatewayEngineId: "claude", gatewayEngineLabel: "Claude Code", configuredModel: "", gatewayModel: "sonnet", configuredEffort: "" },
  connections: { composioMode: "token" }, cloudMcp: { claude: { channel: [], organization: [] }, codex: { channel: [], organization: [] } },
  skills: {}, secrets: [], resume: {}, automations: [], orgSecrets: [], personalSecrets: [],
  customMcps: { channel: [], personal: [] },
  emailAccounts: { channel: [], personal: [{ name: "work", scope: "personal", address: "me@example.com", displayName: "", imap: { host: "imap.example.com", port: 993, security: "tls", user: "me@example.com", hasPassword: true }, smtp: { host: "smtp.example.com", port: 587, security: "starttls", user: "me@example.com", hasPassword: true }, sendEnabled: true, setBy: "U1", setAt: "", verifiedAt: "" }] },
  my: {}, vpn: { configured: false, state: "unconfigured" }, mySkillPicker: {}, skillPicker: {},
};
// Everything editable: every page flag, and settings-layer views that offer every value.
const everything = { canEditRuntime: true, settings: settingViews({}, { harnesses: harnessOptions }), canEditSecrets: true, canEditOrgSecrets: true, canManageCloudMcp: true, canManageCustomMcp: true };
const nothing = {};

test("every Settings page respects Slack's Block Kit limits for admins and members, channels and DMs", () => {
  const problems = [];
  for (const [who, opts] of [["admin", everything], ["member", nothing]]) {
    for (const [kind, extra] of [["channel", {}], ["dm", { isDM: true }]]) {
      for (const [policy, approvedEngines] of [["all", null], ["empty", []], ["claude", ["claude"]], ["retired", ["qwen"]]]) {
        const snapshot = { ...base, ...extra, runtime: { ...base.runtime, approvedEngines } };
        for (const tab of CHANNEL_SETTINGS_TABS) {
          const view = buildChannelSettingsView(snapshot, { tab, c: "C1", u: "U1", slug: "chan" }, { ...opts, tab });
          problems.push(...blockKitProblems(view, `${who}/${kind}/${policy}/${tab}`));
        }
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("an empty or retired approved-harness policy renders the picker unselected rather than with empty initial options", () => {
  for (const approvedEngines of [[], ["qwen"]]) {
    const view = buildChannelSettingsView({ ...base, runtime: { ...base.runtime, approvedEngines } }, { tab: "agent", c: "C1", u: "U1" }, everything);
    const select = view.blocks.map((b) => b.accessory).find((e) => e?.type === "multi_static_select");
    assert.ok(select, "the picker is rendered for an admin, as a section accessory");
    assert.equal(select.initial_options, undefined);
  }
  const all = buildChannelSettingsView({ ...base, runtime: { ...base.runtime, approvedEngines: null } }, { tab: "agent", c: "C1", u: "U1" }, everything);
  const select = all.blocks.map((b) => b.accessory).find((e) => e?.type === "multi_static_select");
  assert.equal(select.initial_options.length, 1);
});

// The worst case of the Agent page: an organization admin, opened from a pinned thread with
// several licenses on each row, in a channel with a prepared VPN service whose switch is offered,
// and every configuration setting (work folder, additional folders, Drive folder, agent profile)
// an input with its value and status line.
test("an admin's Agent page with the VPN row and every configuration input stays within Slack's limits", () => {
  const licenses = { options: [{ value: "any", label: "Any license" }, { value: "claude-lic-1", label: "Team" }, { value: "claude-lic-2", label: "Backup" }], selected: "claude-lic-1", others: [{ value: "claude-lic-2", label: "Backup" }], also: ["claude-lic-2"] };
  const row = (engine) => ({ values: { engine, model: "sonnet", effort: "high" }, license: licenses, selection: "Team", pinned: true, sessionEngineLabel: "Codex", inherited: {},
    options: { engines: harnessOptions, models: Array.from({ length: 120 }, (_, i) => ({ label: `model-${i}`, value: `model-${i}` })), efforts: [{ label: "High", value: "high" }] } });
  const text = (key, value, extra = {}) => ({ key, scope: "channel", group: key.split(".")[0], label: key, description: "", kind: "text", value, effective: value, inheritedFrom: null,
    options: null, accepts: null, dependsOn: [], editable: true, reason: "", said: "", detail: "d".repeat(300), ...extra });
  const config = [
    text("workspace.workDir", "/srv/projects/app"),
    text("workspace.extraFolders", Array.from({ length: 8 }, (_, i) => `ro /srv/projects/shared-${i}`).join("\n"), { multiline: true }),
    text("workspace.driveFolder", "https://drive.google.com/drive/folders/abc"),
    text("directory.description", "x".repeat(600)),
    text("directory.examples", Array.from({ length: 6 }, (_, i) => `${i}`.repeat(160)).join("\n"), { multiline: true }),
    { ...text("directory.hidden", false), kind: "toggle", accepts: [true, false] },
  ];
  const vpn = { key: "vpn.enabled", scope: "channel", group: "vpn", label: "VPN", description: "", kind: "toggle", value: false, effective: false, inheritedFrom: null,
    options: null, accepts: [true, false], dependsOn: [], editable: true, reason: "", said: "", detail: "VPN is off. Missing channel Secrets: VPN_PASSWORD." };
  const snapshot = { ...base, vpn, runtime: { ...base.runtime, channelLogin: true, channelLoginStatus: "Signed in", scopes: { channel: row("claude-lic-1"), thread: row("claude-lic-1") } } };
  const view = buildChannelSettingsView(snapshot, { tab: "agent", channelId: "C1", ownerId: "U1", slug: "chan", threadTs: "1.1" },
    { ...everything, settings: [...everything.settings, ...config], tab: "agent", notice: "✅ Saved." });
  assert.deepEqual(blockKitProblems(view, "admin/vpn/agent"), []);
  assert.ok(view.blocks.length < 100, `${view.blocks.length} blocks`);
  assert.equal(view.blocks.filter((block) => block.type === "input").length, 6, "every configuration input is drawn, none cut by the block limit");
  assert.equal(view.submit?.text, "Save");
  assert.ok(view.blocks.some((block) => (block.elements || []).some((element) => element.action_id === "cg_channel_settings_vpn_toggle")), "the VPN switch is offered");
});

// A stored value longer than an input accepts (16 additional folders with deep paths) would make
// Slack refuse the whole modal if prefilled: the row is drawn read-only, its reason naming the
// typed command that edits it, and the rest of the page keeps its inputs.
test("a configuration value longer than an input accepts is drawn read-only, and the page stays valid", () => {
  const long = Array.from({ length: 16 }, (_, i) => `rw /srv/${"deep-project-tree/".repeat(11)}folder-${i}`).join("\n");
  assert.ok(long.length > 3000, `${long.length} characters`);
  const text = (key, value, extra = {}) => ({ key, scope: "channel", group: key.split(".")[0], label: key, description: "", kind: "text", value, effective: value, inheritedFrom: null,
    options: null, accepts: null, dependsOn: [], editable: true, reason: "", said: "", detail: "", ...extra });
  const config = [text("workspace.workDir", "/srv/projects/app"), text("workspace.extraFolders", long, { multiline: true, label: "Additional folders" })];
  const view = buildChannelSettingsView(base, { tab: "agent", channelId: "C1", ownerId: "U1", slug: "chan" }, { ...everything, settings: [...everything.settings, ...config], tab: "agent" });
  assert.deepEqual(blockKitProblems(view, "admin/long-folders/agent"), []);
  const inputs = view.blocks.filter((block) => block.type === "input").map((block) => block.block_id.split("_")[2]);
  assert.deepEqual(inputs, ["workDir"], "the work folder stays an input; the over-long folders are not one");
  const line = view.blocks.flatMap((block) => block.elements || []).find((element) => String(element.text || "").startsWith("*Additional folders* · "));
  assert.ok(line, "the folders are shown as a read-only line");
  assert.match(line.text, /🔒 Too long to edit here: use \/folders in the conversation\.$/);
  assert.ok(line.text.length <= 2000);
});
