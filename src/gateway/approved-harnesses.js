// A channel's Approved harnesses list — which harnesses and licenses it may run on
// (`meta.approvedEngines`, Enterprise) — changed from chat. The typed `/harnesses` command (Slack's
// in-thread commands, and the Teams / Google Chat text controls) is answered here; the agent
// reaches the same setting, `policy.approvedHarnesses`, through `list_settings` / `change_setting`
// (src/mcp/tools/settings.ts), whose answers use describeApprovedPolicy. The Settings controls keep their own
// pickers, but every rule is the settings layer's (src/gateway/settings/policy.ts): the Enterprise
// entitlement and the stored shape, never a list that excludes the license the channel runs on,
// and one `channel_meta_changed` audit row naming the admin.
import { getChannelMeta } from "../config/store.js";
import { engineLabel, harnessOf, licenseLabel, listedEngineIds, offeredHarnessIds } from "../engines/registry.js";
import { harnessLabel } from "../engines/license-state.js";
import { describeApprovedEngines, harnessPolicyEntry, licenseFitsConversation } from "./channel-engines.js";

// What a channel's approved list can hold, as Settings offers it: a whole harness (every license
// of it, including ones added later) or single licenses, each named with its harness.
// `meta` is the channel the list is for: a license limited to another conversation
// (engines/license-state.js) can never run here, so it is not something to approve here.
export function approvedHarnessOptions(meta = null) {
  return [
    ...offeredHarnessIds().map((harness) => ({ value: harnessPolicyEntry(harness), label: `${harnessLabel(harness)} (any license)` })),
    ...listedEngineIds().filter((id) => licenseFitsConversation(meta || {}, id)).map((id) => ({ value: id, label: harnessOf(id) ? `${harnessLabel(harnessOf(id))} · ${licenseLabel(id)}` : engineLabel(id) })),
  ];
}

// One submitted entry → the stored policy entry: its id, or a name that fits exactly one option
// (the full "Codex · Team seat", or the license's own name). Anything else is refused by the
// caller with the list, never guessed at — an approved list decides which account pays.
export function resolveApprovedHarnessEntry(entry, options = approvedHarnessOptions()) {
  const wanted = String(entry || "").trim().toLowerCase();
  if (!wanted) return "";
  const byValue = options.find((o) => o.value.toLowerCase() === wanted);
  if (byValue) return byValue.value;
  const byLabel = options.filter((o) => o.label.toLowerCase() === wanted || o.label.toLowerCase().split(" · ").slice(1).join(" · ") === wanted);
  return byLabel.length === 1 ? byLabel[0].value : "";
}

export const describeApprovedPolicy = (policy) =>
  (policy == null ? "every harness and license (no restriction)" : describeApprovedEngines(policy) || "nothing this gateway still offers");

const optionLines = (options) => options.map((o) => `- \`${o.value}\` — ${o.label}`);

// The typed command's argument → what the tool takes: "" (show), "all", or the entries. Entries
// are separated by commas or new lines, because a license name may hold spaces ("Team seat").
export function parseApprovedHarnessesArg(text) {
  const value = String(text || "").trim();
  if (!value) return "";
  if (/^(all|any|none|unrestricted|everything)$/i.test(value)) return "all";
  return value.split(/[,\n]+/).map((part) => part.trim()).filter(Boolean);
}

// The read: the channel's current list for anyone allowed in it. Only an admin also sees every
// entry that can be approved — the gateway's whole license inventory is not a member's business.
export function describeChannelApprovedHarnesses(meta, { isAdmin = false, setHint = "`change_setting` with key `policy.approvedHarnesses`" } = {}) {
  if (!meta) return "Channel isn't set up yet — send a normal message first.";
  const lines = [`Approved here: ${describeApprovedPolicy(meta.approvedEngines)}.`];
  if (isAdmin) lines.push(`Entries an admin can approve (pass them to ${setHint}):`, ...optionLines(approvedHarnessOptions(meta)));
  else lines.push("Only an organization admin can change this list.");
  return lines.join("\n");
}

/**
 * The write, through the settings layer (src/gateway/settings/policy.ts): the same definition, rule
 * and audited write as the Settings pickers. `approved` is "all" (no restriction) or a list of
 * entries, each an option value or a name that fits exactly one option. `isAdmin` is the
 * caller's CURRENT admin check, answered in the door's own words before anything is resolved; the
 * layer judges the actor's live role again at the write. `door` is the settings-layer door the
 * caller is (default: a typed command by `actor`, admitted by its intake). Returns `{ ok, text }`:
 * the sentence to answer with, already worded for the person who asked.
 */
export async function setChannelApprovedHarnesses({ slug, channelId = "", actor = "", source = "", isAdmin = false, approved, door = null }) {
  if (!isAdmin) return { ok: false, text: "Only organization admins can change this channel's approved harnesses." };
  // Loaded here: the settings layer declares this setting with this module's options.
  const [{ changeSettings }, { POLICY_APPROVED_HARNESSES, parseApprovedHarnesses }] = await Promise.all([import("./settings/service.ts"), import("./settings/policy.ts")]);
  const said = (text) => `Nothing was changed: ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
  if (!slug || !(await getChannelMeta(slug))) {
    // An entry that names nothing is said first, as it always was.
    try { parseApprovedHarnesses(approved, { channelId }); } catch (error) { return { ok: false, text: said(error.message) }; }
    return { ok: false, text: "Channel isn't set up yet — send a normal message first." };
  }
  const through = door || { door: "command", source, surface: "shared", actor: { accountId: actor, principal: "person", trusted: true }, admission: async () => {} };
  const result = await changeSettings({ target: { channelId, slug }, scope: "channel", changes: [{ key: POLICY_APPROVED_HARNESSES, value: approved }] }, through);
  if (!result.ok) return { ok: false, text: said(result.refusal.text) };
  const next = await getChannelMeta(slug);
  return { ok: true, text: `✅ Approved for this channel: ${describeApprovedPolicy(next?.approvedEngines)}. Applies to future engine launches, including fallback.` };
}

// The typed `/harnesses [all | entry, entry…]` command, shared by every chat surface. Bare shows
// the list; anything else sets it (admin only). `isAdmin` must be the author's CURRENT role.
export async function runApprovedHarnessesCommand({ arg, meta, slug, channelId, actor, source, isAdmin }) {
  const parsed = parseApprovedHarnessesArg(arg);
  // The list as stored NOW, not as it was when the message arrived (another admin, or Settings).
  if (!parsed) return describeChannelApprovedHarnesses((await getChannelMeta(slug)) || meta, { isAdmin, setHint: "`/harnesses <entry>, <entry>…` or `/harnesses all`" });
  return (await setChannelApprovedHarnesses({ slug, channelId: channelId || meta?.channelId || "", actor, source, isAdmin, approved: parsed })).text;
}
