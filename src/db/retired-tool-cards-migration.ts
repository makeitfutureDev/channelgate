// Approval cards and "approve forever" grants saved under a gateway tool name retired in 0.7.3.
//
// 0.7.3 merged families of gateway tools into tools with an `action`, `type` or `key`, and an older
// name is never executed any more (src/mcp/tool-names.ts). Two stores read a tool name back:
//   (a) a durable control-plane approval (approval_requests, action kind `control_plane`) saved the
//       exact call — tool and arguments — for a click that may come days later; a pending one under
//       an older name is TRANSLATED to the call that name stands for now, or CLOSED where no
//       translation says the same thing without reading the conversation;
//   (b) a conversation's "approve forever" list (channel_meta `approvedTools`) holds engine tool
//       names; every `mcp__gateway__<older name>` entry is REMOVED, never translated: a forever
//       grant of one old tool would become a grant of the whole merged tool.
// Nothing else is read back by tool name (the other approval kinds save a command, a text, forks,
// a person or a secret's server, never a tool).
//
// A translation never widens: the old arguments keep their names (or the renamed one), the
// routing fields (action, type, scope, key, value) are written LAST from this table, so an old call
// can never choose another action, type, scope, key or value; a value the table composes from an
// argument closes the row when the argument is missing or unexpected. A translated row keeps its
// tier, requester tier, requester, conversation, thread, card text and message; the click then runs
// every check it runs today (the requester's current authority, the clicker's tier, the handler's
// own authorization). A row that is not pending is never touched.
//
// The table below is FROZEN as it stood when 0.7.3 shipped (data only, never edited): a migration
// runs once, and a later change of the retired-name table must not change what it did. This module
// imports nothing from src/gateway or src/mcp (db/index -> migrations -> gateway would cycle).
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/** How a card closed by this migration is marked (its `error` starts with it). */
export const RETIRED_TOOL_CARD_PREFIX = "Retired tool:";

/** A piece of a composed value: literal text, or an argument of the old call. */
export type ComposePart = string | { readonly arg: string; readonly default?: string; readonly oneOf?: readonly string[] };

export interface RetiredCardRule {
  /** The tool the card's call is made with now. */
  readonly tool: string;
  /** Routing fields for every call, applied last. */
  readonly route?: Readonly<Record<string, string>>;
  /** Routing fields that follow from one argument's value; a call that matches no case is closed. */
  readonly cases?: readonly { readonly arg: string; readonly is: unknown; readonly route: Readonly<Record<string, string>> }[];
  /** Old field -> the field the new tool takes it as. */
  readonly rename?: Readonly<Record<string, string>>;
  /** Old fields the new tool does not take. */
  readonly drop?: readonly string[];
  /** Routing-named fields the OLD tool itself took, with the same meaning (a secret's scope). */
  readonly keep?: readonly string[];
  /** A routing field composed from the old arguments, applied last. */
  readonly compose?: Readonly<Record<string, readonly ComposePart[]>>;
}

/** The retired names whose gate posted a card (gate-decisions-base.json), and their call now. FROZEN. */
export const RETIRED_TOOL_CARDS: Readonly<Record<string, RetiredCardRule>> = Object.freeze({
  add_org_skills: { tool: "skill_grants", route: { action: "add", scope: "organization" } },
  add_skill_source: { tool: "skill_sources", route: { action: "add" } },
  decide_skill_proposal: { tool: "skill_proposals", route: { action: "decide" } },
  update_skill_template: { tool: "skill_templates", route: { action: "update" } },
  set_secret_mode: { tool: "change_credential", route: { type: "secret" }, drop: ["allow_host"], keep: ["scope"] },
  allow_secret_host: { tool: "change_credential", route: { type: "secret" }, rename: { host: "allow_host" }, drop: ["mode"], keep: ["scope"] },
  create_public_file_link: { tool: "add_credential", route: { type: "public_link" } },
  // Leaving Admin mode went to the mode the conversation had without it: only reading the
  // conversation could say which, so such a card is closed.
  set_channel_admin_mode: { tool: "change_setting", drop: ["enabled"], cases: [{ arg: "enabled", is: true, route: { key: "posture.mode", value: "admin" } }] },
  // A shell in an Admin-mode conversation kept Admin: closed for the same reason.
  set_channel_bash: { tool: "change_setting", drop: ["enabled"], cases: [{ arg: "enabled", is: false, route: { key: "posture.mode", value: "read" } }] },
  // The mode word is always written, so the setting's last-word rule reads it unambiguously.
  add_channel_folder: {
    tool: "change_setting", route: { key: "workspace.extraFolders" }, drop: ["path", "mode"],
    compose: { value: ["add ", { arg: "path" }, " ", { arg: "mode", default: "rw", oneOf: ["ro", "rw"] }] },
  },
  update_gateway_guide: { tool: "gateway_guide", route: { action: "update" } },
  create_schedule: { tool: "schedules", route: { action: "create" } },
  update_schedule: { tool: "schedules", route: { action: "update" } },
  open_code_channel: { tool: "code_channel", route: { action: "open" } },
  archive_code_channel: { tool: "code_channel", route: { action: "archive" } },
  allow_channel_ssh_host: { tool: "channel_hosts", route: { action: "allow_ssh" } },
  allow_channel_private_host: { tool: "channel_hosts", route: { action: "allow_private" } },
  grant_channel_ssh: { tool: "channel_ssh", route: { action: "grant" } },
});

/** Every gateway tool name retired in 0.7.3, card or not. FROZEN. */
export const RETIRED_TOOL_NAMES_073: readonly string[] = Object.freeze([
  "set_channel_admin_mode", "set_channel_bash", "set_channel_network", "set_channel_auto_mode", "set_channel_skill_swap",
  "set_channel_approved_harnesses", "get_channel_approved_harnesses", "get_channel_workdir", "set_channel_workdir", "clear_channel_workdir",
  "list_channel_folders", "add_channel_folder", "remove_channel_folder", "get_channel_drive_folder", "set_channel_drive_folder",
  "clear_channel_drive_folder", "get_channel_vpn_status", "set_channel_vpn", "set_channel_agent_profile", "set_my_reply_mentions",
  "set_my_voice_auto_start", "set_my_composio_token", "clear_my_composio_token", "list_skills", "get_skill_info", "get_skill_file",
  "skill_usage_report", "show_channel_skills", "add_channel_skills", "remove_channel_skills", "add_my_skills", "remove_my_skills",
  "add_org_skills", "remove_org_skills", "create_skill", "update_skill", "delete_skill", "publish_skill", "set_skill_scope",
  "set_skill_governance", "propose_skill_change", "list_skill_proposals", "decide_skill_proposal", "list_skill_templates",
  "preview_skill_template", "set_channel_skill_template", "update_skill_template", "list_skill_sources", "add_skill_source",
  "set_skill_source", "remove_skill_source", "sync_skill_sources", "set_skill_excluded", "create_api_token", "list_api_tokens",
  "revoke_api_token", "create_my_skill_token", "list_my_skill_tokens", "revoke_my_skill_token", "add_my_ssh_key", "list_my_ssh_keys",
  "remove_my_ssh_key", "create_public_file_link", "list_public_file_links", "revoke_public_file_link", "list_secrets", "set_secret",
  "remove_secret", "set_secret_mode", "allow_secret_host", "allow_channel_ssh_host", "allow_channel_private_host",
  "revoke_channel_private_host", "show_channel_ssh", "grant_channel_ssh", "revoke_channel_ssh", "create_schedule", "list_schedules",
  "get_schedule_runs", "update_schedule", "delete_schedule", "open_code_channel", "update_code_channel", "archive_code_channel",
  "list_available_mcps", "list_channel_mcps", "add_channel_mcps", "remove_channel_mcps", "get_gateway_guide", "update_gateway_guide",
  "reset_gateway_guide", "get_license_status", "set_license_key", "clear_license_key", "slack_channel_history", "slack_thread_replies",
  "slack_download_file", "slack_share_file", "slack_compose_reply", "slack_post_table", "slack_post_chart", "slack_upload_snippet",
  "slack_list_create", "slack_list_add_item", "slack_list_update_item", "slack_list_items", "slack_list_info",
  "list_my_conversations", "read_my_conversation", "send_to_my_conversation", "mark_my_conversation_done",
]);

const ROUTING_FIELDS: readonly string[] = ["action", "type", "scope", "key", "value"];
const GATEWAY_TOOL_PREFIX = "mcp__gateway__";
const CONTROL_PLANE = "control_plane";

type Args = Record<string, unknown>;
export type RetiredCardTranslation = { tool: string; args: Args } | { close: string };

const isRecord = (value: unknown): value is Args => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function composed(parts: readonly ComposePart[], given: Args): string | null {
  let out = "";
  for (const part of parts) {
    if (typeof part === "string") { out += part; continue; }
    const value = given[part.arg] === undefined ? part.default : given[part.arg];
    if (typeof value !== "string" || !value.trim() || /[\r\n]/.test(value)) return null;
    if (part.oneOf && !part.oneOf.includes(value)) return null;
    out += value.trim();
  }
  return out;
}

/**
 * The call a card saved under `name` is made with now, `{ close }` with the reason when it cannot be
 * translated, or null when `name` has no rule here.
 */
export function translateRetiredCard(name: string, args: unknown): RetiredCardTranslation | null {
  const rule = Object.hasOwn(RETIRED_TOOL_CARDS, name) ? RETIRED_TOOL_CARDS[name] : null;
  if (!rule) return null;
  const given: Args = isRecord(args) ? args : {};
  const out: Args = {};
  for (const [field, value] of Object.entries(given)) {
    if (ROUTING_FIELDS.includes(field) && !rule.keep?.includes(field)) continue;
    if (rule.drop?.includes(field)) continue;
    out[rule.rename && Object.hasOwn(rule.rename, field) ? rule.rename[field] : field] = value;
  }
  const route: Args = { ...(rule.route || {}) };
  if (rule.cases) {
    const matched = rule.cases.find((option) => given[option.arg] === option.is);
    if (!matched) return { close: `its \`${name}\` call has no single equivalent today` };
    Object.assign(route, matched.route);
  }
  for (const [field, parts] of Object.entries(rule.compose || {})) {
    const value = composed(parts, given);
    if (value === null) return { close: `its \`${name}\` arguments cannot be carried over` };
    route[field] = value;
  }
  return { tool: rule.tool, args: { ...out, ...route } };
}

/**
 * approvalActionKey (src/gateway/approval-requests.js) of a control-plane action, frozen as its
 * version-1 shape stood when this migration shipped (a test holds the two equal until then).
 */
export function controlPlaneActionKey(action: Args): string {
  const exact = {
    version: 1,
    kind: CONTROL_PLANE,
    channelId: String(action.channelId || ""),
    slug: String(action.slug || ""),
    authorId: String(action.authorId || ""),
    threadKey: String(action.threadKey || ""),
    command: String(action.command || ""),
    workDir: String(action.workDir || ""),
    maxMs: Number(action.maxMs) || 0,
    tool: String(action.tool || ""),
    tier: String(action.tier || ""),
    args: JSON.stringify(action.args || {}, (_key, value) =>
      value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, value[k]])) : value),
  };
  return createHash("sha256").update(JSON.stringify(exact)).digest("hex");
}

function parse(text: unknown): Args | null {
  try {
    const value = JSON.parse(String(text));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

export interface RetiredToolCardsResult { translated: number; closed: number; grantsRemoved: number }

/** Migrate pending cards and forever grants that name a retired tool. Idempotent. */
export function retiredToolCardsMigration(db: DatabaseSync, now = Date.now()): RetiredToolCardsResult {
  const result: RetiredToolCardsResult = { translated: 0, closed: 0, grantsRemoved: 0 };
  const retired = new Set(RETIRED_TOOL_NAMES_073);
  const taken = db.prepare("SELECT 1 AS hit FROM approval_requests WHERE action_key = ? AND status = 'pending' AND id <> ?");
  const update = db.prepare("UPDATE approval_requests SET action_key = ?, status = ?, updated_ms = ?, data = ? WHERE id = ? AND status = 'pending'");
  const close = (id: string, actionKey: string, record: Args, reason: string) => {
    const error = `${RETIRED_TOOL_CARD_PREFIX} this card was saved under \`${String((record.action as Args).tool)}\`, a gateway tool name retired in 0.7.3; ${reason}, so it was closed when the gateway was updated.`;
    if (Number(update.run(actionKey, "failed", now, JSON.stringify({ ...record, status: "failed", error, updatedAt: now }), id).changes)) result.closed += 1;
  };
  const pending = db.prepare("SELECT id, action_key, data FROM approval_requests WHERE status = 'pending' ORDER BY created_ms, id").all();
  for (const row of pending) {
    const id = String(row.id);
    const record = parse(row.data);
    const action = record && isRecord(record.action) ? record.action : null;
    if (!record || !action || action.kind !== CONTROL_PLANE || !retired.has(String(action.tool))) continue;
    const translation = translateRetiredCard(String(action.tool), action.args);
    if (!translation) { close(id, String(row.action_key), record, "no card under that name is carried over"); continue; }
    if ("close" in translation) { close(id, String(row.action_key), record, translation.close); continue; }
    const rule = RETIRED_TOOL_CARDS[String(action.tool)];
    const secrets = Array.isArray(action.secretArgNames)
      ? { secretArgNames: action.secretArgNames.map((name) => (rule.rename && Object.hasOwn(rule.rename, String(name)) ? rule.rename[String(name)] : String(name))) } : {};
    const next: Args = { ...action, tool: translation.tool, args: translation.args, ...secrets };
    const actionKey = controlPlaneActionKey(next);
    if (taken.get(actionKey, id)) { close(id, String(row.action_key), record, "the same request is already waiting on another card"); continue; }
    if (Number(update.run(actionKey, "pending", now, JSON.stringify({ ...record, toolName: translation.tool, action: next, actionKey, updatedAt: now }), id).changes)) result.translated += 1;
  }
  const saveMeta = db.prepare("UPDATE channel_meta SET data = ? WHERE slug = ?");
  for (const row of db.prepare("SELECT slug, data FROM channel_meta").all()) {
    const meta = parse(row.data);
    if (!meta || !Array.isArray(meta.approvedTools)) continue;
    const kept = meta.approvedTools.filter((name) => !(typeof name === "string" && name.startsWith(GATEWAY_TOOL_PREFIX) && retired.has(name.slice(GATEWAY_TOOL_PREFIX.length))));
    if (kept.length === meta.approvedTools.length) continue;
    saveMeta.run(JSON.stringify({ ...meta, approvedTools: kept }), String(row.slug));
    result.grantsRemoved += meta.approvedTools.length - kept.length;
  }
  return result;
}

/** The `_meta` key that records the first daemon boot after the update ran this migration again. */
export const RETIRED_TOOL_CARDS_BOOT_KEY = "retired_tool_cards_073_boot";

/**
 * Run the migration once more at the first daemon boot after it. The update applies migrations in
 * its provisioning step while the previous daemon still serves until the drained restart, so that
 * daemon can still save a card or a forever grant under a retired name after user_version moved
 * on. Only the first boot runs it (the `_meta` key), so a later tool that reuses a retired name
 * never loses its grants. Returns null when it already ran.
 */
export function retiredToolCardsAfterUpgrade(db: DatabaseSync, now = Date.now()): RetiredToolCardsResult | null {
  if (db.prepare("SELECT 1 AS hit FROM _meta WHERE key = ?").get(RETIRED_TOOL_CARDS_BOOT_KEY)) return null;
  const result = retiredToolCardsMigration(db, now);
  db.prepare("INSERT OR IGNORE INTO _meta(key, value) VALUES(?, ?)").run(RETIRED_TOOL_CARDS_BOOT_KEY, String(now));
  return result;
}
