// Older gateway tool names, retired when their tools were merged or renamed.
//
// When a family of tools becomes one tool with an `action` (./tool-actions.ts), the old names are
// NOT registered and NOT listed, and they are never executed, translated or mapped on any path that
// runs a call (owner, 2026-12-06: an older name is an error, so the agent learns the new one). This
// table only says what to call now:
//   • a client that calls a tool by an old name gets an error naming the tool, the action and the
//     fields to use now (the gateway server's CallTool wrapper, which logs `retired_tool_called`
//     with ids only; nothing reaches a handler, the gate or a card);
//   • an approval card saved under an old name before the upgrade is refused at the click
//     (executeControlPlaneApproval, src/gateway/control-plane-approvals.js; `savedCard` marks the
//     names a stored card cannot be translated for without reading the conversation);
//   • a skill or a guide override that names an old tool: Claude Code and Codex refuse an unlisted
//     name themselves, so the manual's references/renamed-tools.md, generated from this table, is
//     what leads the model to the new name; saving such a skill or page answers with a warning
//     (retiredMentionsWarning), the guide flags such a saved page as broken
//     (src/gateway/guide-overrides.ts), and scripts/retired-tool-names.mjs lists them for operators.
// A retired name is never named in GATEWAY_TOOL_NAMES (src/gateway/mcp-catalog.js).
//
// A later merge adds its old names here in the same shape. `route` holds only routing fields
// (action, type, scope, key, and a value that is a constant or follows from a boolean or enum
// argument); a route function is pure and synchronous, never throws, never reads the conversation
// and never copies an argument's value. `route({})` gives the fields that hold for every call.
//
// This module imports nothing, so the gateway server, the approval executor, the guide and the
// tests can all read it without closing a cycle.

export type ToolArgs = Record<string, unknown>;

export interface RetiredTool {
  /** The tool to call now. Never itself a retired name. */
  tool: string;
  /** The routing fields the new call needs (action, type, scope, key, value), fixed or from a boolean/enum argument. */
  route?: ToolArgs | ((args: ToolArgs) => ToolArgs);
  /** Old field → the field the new tool takes it as. */
  rename?: Record<string, string>;
  /** Old fields the new tool does not take. */
  drop?: string[];
  /** One sentence when the route cannot say it. */
  note?: string;
  /** A card saved under this name cannot be translated without reading the conversation: it is closed. */
  savedCard?: "close";
  /** The release that retired the name. */
  retiredIn: string;
}

export type RetiredToolTable = Readonly<Record<string, RetiredTool>>;

/** Names merged in 0.7.3. */
export const RETIRED_IN_073 = "0.7.3";

const r = (tool: string, more: Omit<RetiredTool, "tool" | "retiredIn"> = {}): RetiredTool => Object.freeze({ tool, ...more, retiredIn: RETIRED_IN_073 });
const action = (name: string, fixed: ToolArgs = {}): ToolArgs => Object.freeze({ action: name, ...fixed });
const type = (name: string): ToolArgs => Object.freeze({ type: name });
const onOff = (enabled: unknown): ToolArgs => (typeof enabled === "boolean" ? { value: enabled ? "on" : "off" } : {});
// A conversation or personal switch: the key, and on or off from `enabled`.
const switchTo = (key: string) => (args: ToolArgs): ToolArgs => ({ key, ...onOff(args.enabled) });

/** old name → what to call now. */
export const RETIRED_TOOLS: RetiredToolTable = Object.freeze({
  // ── A conversation's mode, Auto, network, skill model swap and approved harnesses
  //    (src/mcp/tools/settings.ts), merged in 0.7.3.
  set_channel_admin_mode: r("change_setting", {
    route: (args) => ({ key: "posture.mode", ...(args.enabled === true ? { value: "admin" } : {}) }), drop: ["enabled"],
    note: "Pass value `admin` to enter Admin mode; `worker` or `read` to leave it.", savedCard: "close",
  }),
  set_channel_bash: r("change_setting", {
    route: (args) => ({ key: "posture.mode", ...(args.enabled === false ? { value: "read" } : {}) }), drop: ["enabled"],
    note: "Pass value `worker` for a shell, `read` for none; an Admin-mode conversation already has one.", savedCard: "close",
  }),
  set_channel_network: r("change_setting", { route: switchTo("posture.network"), drop: ["enabled"] }),
  set_channel_auto_mode: r("change_setting", { route: switchTo("posture.auto"), drop: ["enabled"] }),
  set_channel_skill_swap: r("change_setting", { route: switchTo("posture.skillSwap"), drop: ["enabled"] }),
  set_channel_approved_harnesses: r("change_setting", {
    route: { key: "policy.approvedHarnesses" }, rename: { approved: "value" }, note: "Give `all`, or the entries separated by commas.",
  }),
  get_channel_approved_harnesses: r("list_settings"),

  // ── A conversation's work folder, additional folders, Google Drive folder, VPN and agent
  //    directory profile (src/mcp/tools/settings.ts), folded into the two settings tools in 0.7.3.
  get_channel_workdir: r("list_settings", { note: "The work folder is the setting `workspace.workDir`." }),
  set_channel_workdir: r("change_setting", { route: { key: "workspace.workDir" }, rename: { path: "value" } }),
  clear_channel_workdir: r("change_setting", { route: { key: "workspace.workDir", value: "none" } }),
  list_channel_folders: r("list_settings", { note: "The additional folders are the setting `workspace.extraFolders`." }),
  add_channel_folder: r("change_setting", { route: { key: "workspace.extraFolders" }, drop: ["path", "mode"], note: "The value is `add <path> ro` or `add <path> rw`." }),
  remove_channel_folder: r("change_setting", { route: { key: "workspace.extraFolders" }, drop: ["path"], note: "The value is `remove <path>`." }),
  get_channel_drive_folder: r("list_settings", { note: "The Google Drive folder is the setting `workspace.driveFolder`." }),
  set_channel_drive_folder: r("change_setting", { route: { key: "workspace.driveFolder" }, rename: { link: "value" } }),
  clear_channel_drive_folder: r("change_setting", { route: { key: "workspace.driveFolder", value: "off" } }),
  get_channel_vpn_status: r("list_settings", { note: "The VPN is the setting `vpn.enabled`, listed with its status." }),
  set_channel_vpn: r("change_setting", { route: switchTo("vpn.enabled"), drop: ["enabled"] }),
  set_channel_agent_profile: r("change_setting", {
    drop: ["description", "examples", "hidden"],
    note: "One call per field: key `directory.description`, `directory.examples` (one example per line) or `directory.hidden` (on or off), with the field as `value`.",
  }),

  // ── The requester's own reply mentions, voice auto-start and personal Composio key
  //    (src/mcp/tools/settings.ts), merged in 0.7.3.
  set_my_reply_mentions: r("change_setting", { route: switchTo("personal.replyMentions"), drop: ["enabled"] }),
  set_my_voice_auto_start: r("change_setting", { route: switchTo("personal.voiceAutoStart"), drop: ["enabled"] }),
  set_my_composio_token: r("change_setting", { route: { key: "personal.composioToken" }, rename: { token: "value" } }),
  clear_my_composio_token: r("change_setting", { route: { key: "personal.composioToken", value: "" } }),

  // ── Skills: the catalog and grants (src/mcp/tools/skills.js), merged in 0.7.3.
  list_skills: r("skill_catalog", { route: action("list") }),
  get_skill_info: r("skill_catalog", { route: action("info") }),
  get_skill_file: r("skill_catalog", { route: action("file") }),
  skill_usage_report: r("skill_catalog", { route: action("usage") }),
  show_channel_skills: r("skill_grants", { route: action("show") }),
  add_channel_skills: r("skill_grants", { route: action("add", { scope: "channel" }) }),
  remove_channel_skills: r("skill_grants", { route: action("remove", { scope: "channel" }) }),
  add_my_skills: r("skill_grants", { route: action("add", { scope: "personal" }) }),
  remove_my_skills: r("skill_grants", { route: action("remove", { scope: "personal" }) }),
  add_org_skills: r("skill_grants", { route: action("add", { scope: "organization" }) }),
  remove_org_skills: r("skill_grants", { route: action("remove", { scope: "organization" }) }),

  // ── Skills: authoring, proposals, templates and sources (src/mcp/tools/skills.js), merged in 0.7.3.
  create_skill: r("skill", { route: action("create") }),
  update_skill: r("skill", { route: action("update") }),
  delete_skill: r("skill", { route: action("delete") }),
  publish_skill: r("skill", { route: action("publish") }),
  set_skill_scope: r("skill", { route: action("set_scope") }),
  set_skill_governance: r("skill", { route: action("set_governance") }),
  propose_skill_change: r("skill_proposals", { route: action("propose") }),
  list_skill_proposals: r("skill_proposals", { route: action("list") }),
  decide_skill_proposal: r("skill_proposals", { route: action("decide") }),
  list_skill_templates: r("skill_templates", { route: action("list") }),
  preview_skill_template: r("skill_templates", { route: action("preview") }),
  set_channel_skill_template: r("skill_templates", { route: action("apply") }),
  update_skill_template: r("skill_templates", { route: action("update") }),
  list_skill_sources: r("skill_sources", { route: action("list") }),
  add_skill_source: r("skill_sources", { route: action("add") }),
  set_skill_source: r("skill_sources", { route: action("set") }),
  remove_skill_source: r("skill_sources", { route: action("remove") }),
  sync_skill_sources: r("skill_sources", { route: action("sync") }),
  set_skill_excluded: r("skill_sources", { route: action("exclude") }),

  // ── A person's own HTTP run API tokens, skill catalog tokens and SSH keys
  //    (src/mcp/tools/credentials.ts), merged in 0.7.3.
  create_api_token: r("add_credential", { route: type("api_token") }),
  list_api_tokens: r("list_credentials", { route: type("api_token") }),
  revoke_api_token: r("remove_credential", { route: type("api_token") }),
  create_my_skill_token: r("add_credential", { route: type("skill_token") }),
  list_my_skill_tokens: r("list_credentials", { route: type("skill_token") }),
  revoke_my_skill_token: r("remove_credential", { route: type("skill_token") }),
  add_my_ssh_key: r("add_credential", { route: type("ssh_key") }),
  list_my_ssh_keys: r("list_credentials", { route: type("ssh_key") }),
  remove_my_ssh_key: r("remove_credential", { route: type("ssh_key"), rename: { key: "id" } }),

  // ── This channel's public file links and the environment secrets
  //    (src/mcp/tools/credentials.ts), merged in 0.7.3.
  create_public_file_link: r("add_credential", { route: type("public_link") }),
  list_public_file_links: r("list_credentials", { route: type("public_link") }),
  revoke_public_file_link: r("remove_credential", { route: type("public_link") }),
  list_secrets: r("list_credentials", { route: type("secret") }),
  set_secret: r("add_credential", { route: type("secret") }),
  remove_secret: r("remove_credential", { route: type("secret") }),
  set_secret_mode: r("change_credential", { route: type("secret"), drop: ["allow_host"] }),
  allow_secret_host: r("change_credential", { route: type("secret"), rename: { host: "allow_host" }, drop: ["mode"] }),

  // ── This channel's raw network destinations and its SSH access (src/mcp/tools/egress-hosts.js,
  //    ssh-access.js), merged in 0.7.3. Same fields; the action alone routes. A card saved under
  //    one of the three card-posting names translates with its arguments unchanged.
  allow_channel_ssh_host: r("channel_hosts", { route: action("allow_ssh") }),
  allow_channel_private_host: r("channel_hosts", { route: action("allow_private") }),
  revoke_channel_private_host: r("channel_hosts", { route: action("revoke_private") }),
  show_channel_ssh: r("channel_ssh", { route: action("show") }),
  grant_channel_ssh: r("channel_ssh", { route: action("grant") }),
  revoke_channel_ssh: r("channel_ssh", { route: action("revoke") }),

  // ── This channel's schedules (src/mcp/tools/schedules.js) and its code channel or code space
  //    (code-channels.js, code-spaces.ts), merged in 0.7.3. Same fields; the action alone routes. A
  //    card saved under one of the four card-posting names (a sudo create or update, an open, an
  //    archive) translates with its arguments unchanged.
  create_schedule: r("schedules", { route: action("create") }),
  list_schedules: r("schedules", { route: action("list") }),
  get_schedule_runs: r("schedules", { route: action("runs") }),
  update_schedule: r("schedules", { route: action("update") }),
  delete_schedule: r("schedules", { route: action("delete") }),
  open_code_channel: r("code_channel", { route: action("open") }),
  update_code_channel: r("code_channel", { route: action("update") }),
  archive_code_channel: r("code_channel", { route: action("archive") }),

  // ── This channel's MCP connections (src/mcp/tools/channel-admin.js), merged in 0.7.3. Same
  //    fields; the action alone routes. None of the four ever posted a card.
  list_available_mcps: r("channel_connections", { route: action("available") }),
  list_channel_mcps: r("channel_connections", { route: action("list") }),
  add_channel_mcps: r("channel_connections", { route: action("add") }),
  remove_channel_mcps: r("channel_connections", { route: action("remove") }),

  // ── The gateway-usage guide (src/mcp/tools/channel-admin.js) and the product license
  //    (src/mcp/tools/license.js), merged in 0.7.3. Same fields; the action alone routes. A card
  //    saved under update_gateway_guide (the one that posted a card) translates with its arguments
  //    unchanged. The answer to a call by set_license_key never repeats the key.
  get_gateway_guide: r("gateway_guide", { route: action("get") }),
  update_gateway_guide: r("gateway_guide", { route: action("update") }),
  reset_gateway_guide: r("gateway_guide", { route: action("reset") }),
  get_license_status: r("gateway_license", { route: action("status") }),
  set_license_key: r("gateway_license", { route: action("set") }),
  clear_license_key: r("gateway_license", { route: action("clear") }),

  // ── Slack's bot-token history, earlier-file and file-share tools became the neutral tools every
  //    chat system offers (src/mcp/tools/conversation-history.js, teams-native.js), in 0.7.3.
  slack_channel_history: r("conversation_history"),
  slack_thread_replies: r("conversation_history", { rename: { thread_ts: "thread" } }),
  slack_download_file: r("conversation_download_file", { rename: { file_id: "file" } }),
  slack_share_file: r("share_file"),

  // ── Slack's native table, chart, file snippet and composed-reply tools became the tools a chat
  //    system with the capability offers (src/mcp/tools/chat-replies.ts registerRichReplies), in
  //    0.7.3. Same fields.
  slack_compose_reply: r("compose_reply"),
  slack_post_table: r("post_table"),
  slack_post_chart: r("post_chart"),
  slack_upload_snippet: r("upload_snippet"),

  // ── Slack's five List tools became chat_list, the one tool a chat system with the `lists`
  //    capability offers (src/mcp/tools/chat-lists.ts), in 0.7.3. Same fields; the action alone routes.
  slack_list_create: r("chat_list", { route: action("create") }),
  slack_list_add_item: r("chat_list", { route: action("add_item") }),
  slack_list_update_item: r("chat_list", { route: action("update_item") }),
  slack_list_items: r("chat_list", { route: action("items") }),
  slack_list_info: r("chat_list", { route: action("info") }),

  // ── A person's own conversations (src/mcp/tools/my-conversations.ts), merged into
  //    my_conversations in 0.7.3. Same fields; the action alone routes. None ever posted a card.
  list_my_conversations: r("my_conversations", { route: action("list") }),
  read_my_conversation: r("my_conversations", { route: action("read") }),
  send_to_my_conversation: r("my_conversations", { route: action("send") }),
  mark_my_conversation_done: r("my_conversations", { route: action("done") }),
});

let active: RetiredToolTable = RETIRED_TOOLS;

/** The retired-name table in force (RETIRED_TOOLS, unless a test put another in place). */
export function retiredTools(): RetiredToolTable {
  return active;
}

/** Tests only: answer with another table until the returned function restores the shipped one. */
export function __useRetiredTools(table: RetiredToolTable): () => void {
  active = table;
  return () => { active = RETIRED_TOOLS; };
}

/** The entry of a retired name, or null (own entries only; any value is safe to ask about). */
export function retiredTool(name: unknown, table: RetiredToolTable = active): RetiredTool | null {
  const key = String(name ?? "");
  return key && Object.hasOwn(table, key) ? table[key] : null;
}

function routeOf(entry: RetiredTool, args: ToolArgs): ToolArgs {
  const route = typeof entry.route === "function" ? entry.route(args) : entry.route;
  return { ...(route || {}) };
}

/**
 * The call an old name stands for now: the old arguments with fields dropped and renamed, then the
 * routing fields LAST, so an old call can never pick another action, type, scope or key. Null when
 * `name` is not retired. Never used to run a call: it says what the new call is (the answer, the
 * tests' gate equivalence, a saved card's migration).
 */
export function retiredCall(name: unknown, args: ToolArgs | undefined, table: RetiredToolTable = active): { tool: string; args: ToolArgs } | null {
  const entry = retiredTool(name, table);
  if (!entry) return null;
  const given: ToolArgs = { ...(args || {}) };
  const out: ToolArgs = {};
  for (const [field, value] of Object.entries(given)) {
    if (entry.drop?.includes(field)) continue;
    const renamed = entry.rename && Object.hasOwn(entry.rename, field) ? entry.rename[field] : field;
    out[renamed] = value;
  }
  // The route reads the old call (an `enabled` it then drops), and is applied last.
  return { tool: entry.tool, args: { ...out, ...routeOf(entry, given) } };
}

const ROUTE_FIELDS = ["action", "type", "scope", "key", "value"] as const;

/** "with action `add`, scope `organization`": the routing fields a route holds, in a fixed order. */
function routeClause(route: ToolArgs): string {
  const parts: string[] = [];
  for (const field of ROUTE_FIELDS) {
    const value = route[field];
    if (typeof value !== "string") continue;
    parts.push(value === "" ? `an empty \`${field}\`` : `${field} \`${value}\``);
  }
  return parts.length ? ` with ${parts.join(", ")}` : "";
}

const names = (list: readonly string[]) => list.map((field) => `\`${field}\``).join(", ");

/**
 * The error a call by an old name gets: the tool, the routing fields and the field changes to use
 * now. Only route constants (a boolean or enum argument mapped to a fixed word) and field NAMES
 * appear in it, never a value the caller supplied. `offered` is false when this session does not
 * register the new tool (an SSH, agent-message or memory-review toolset).
 */
export function retiredToolAnswer(name: string, { offered = true, args = {} }: { offered?: boolean; args?: ToolArgs } = {}, table: RetiredToolTable = active): string {
  const entry = retiredTool(name, table);
  if (!entry) return "";
  const head = `\`${name}\` is not a gateway tool any more (renamed in ${entry.retiredIn}); nothing was run.`;
  if (!offered) return `${head} It was renamed to \`${entry.tool}\`, which this session does not offer.`;
  const given = args && typeof args === "object" ? args : {};
  const parts = [`${head} Call \`${entry.tool}\`${routeClause(routeOf(entry, given))}.`];
  for (const [from, to] of Object.entries(entry.rename || {})) parts.push(`Pass \`${from}\` as \`${to}\`.`);
  if (entry.drop?.length) parts.push(`Leave out ${names(entry.drop)}.`);
  if (entry.note) parts.push(entry.note);
  parts.push("Keep your other arguments.");
  return parts.join(" ");
}

/** The old names a text still mentions (a guide override, a catalog skill), in table order. */
export function retiredToolMentions(text: string, table: RetiredToolTable = active): string[] {
  const body = String(text || "");
  return Object.keys(table).filter((name) => new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(body));
}

/** What to call instead of an old name: "`skill_grants` action `add`, scope `organization`", or "" when `name` is not retired. */
export function replacementOf(name: unknown, table: RetiredToolTable = active): string {
  const entry = retiredTool(name, table);
  return entry ? `\`${entry.tool}\`${routeClause(routeOf(entry, {})).replace(/^ with/, "")}` : "";
}

/**
 * One line for the answer that saved a text (a skill, a guide page) naming old tools, or "" when
 * it names none: the names are refused, so an agent following the text fails and has to search.
 * It only warns: the text was saved as given.
 */
export function retiredMentionsWarning(names: readonly string[], what: string, table: RetiredToolTable = active): string {
  const known = names.filter((name) => retiredTool(name, table));
  if (!known.length) return "";
  const since = [...new Set(known.map((name) => retiredTool(name, table)!.retiredIn))].join(", ");
  const list = known.map((name) => `\`${name}\` (now ${replacementOf(name, table)})`).join("; ");
  return `⚠️ ${what} names gateway tools that are refused since ${since}: ${list}. An agent that follows it gets an error instead; update it with the new names.`;
}

/** The manual's renamed-tools table (references/renamed-tools.md), or "" while nothing was renamed. */
export function renamedToolsTable(table: RetiredToolTable = active): string {
  const rows = Object.keys(table).map((name) => `| \`${name}\` | ${replacementOf(name, table)} |`);
  return rows.length ? ["| Older name | Call now |", "| --- | --- |", ...rows].join("\n") : "";
}
