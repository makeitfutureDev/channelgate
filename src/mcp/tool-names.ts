// Older gateway tool names, kept callable for one release after tools are merged.
//
// When a family of tools becomes one tool with an `action` (./tool-actions.ts), the old names are
// NOT registered and NOT listed, so a caller's tool list shrinks at once. They stay understood
// where something may still say them:
//   • an approval card saved under the old name before the upgrade (cards never expire), applied by
//     server.invokeApproved and executeControlPlaneApproval (src/gateway/control-plane-approvals.js);
//   • a client that calls a tool by name, through the gateway server's CallTool wrapper, which
//     logs `tool_alias_called` and sends the translated call through the SAME gate and handler;
//   • a skill or a guide override that names an old tool: each merged tool's description ends with
//     `replacesLine(…)`, and the manual's references/renamed-tools.md is generated from this table.
// An alias is never named in GATEWAY_TOOL_NAMES (src/gateway/mcp-catalog.js): a harness can only
// call listed tools, and anything else reaches the permission card.
//
// Each entry names the release from which it must be gone (`removeAfter`); test/tool-aliases.test.ts
// fails once package.json reaches it with the entry still here.
//
// This module imports nothing at load time (a mapper that must read the conversation loads what it
// needs when it runs), so the gateway server, the approval executor, the guide and the tests can
// all read it without closing a cycle.

/** What an alias's argument mapper may read: the calling run's own context (never an argument). */
export interface ToolAliasContext {
  channelId?: string;
  slug?: string;
  createdBy?: string;
  threadKey?: string;
  loadMeta?: () => Promise<unknown>;
}

export type ToolArgs = Record<string, unknown>;

export interface ToolAlias {
  /** The tool that answers the old name now. Never itself an alias. */
  tool: string;
  /** The old call's arguments as the new tool takes them (an `action`, a renamed field …). Default: unchanged. */
  mapArgs?: (args: ToolArgs, ctx: ToolAliasContext) => ToolArgs | Promise<ToolArgs>;
  /** The first release (package.json version) that must no longer carry this alias, e.g. "0.7.4". */
  removeAfter: string;
}

export type ToolAliasTable = Readonly<Record<string, ToolAlias>>;

/** Names merged in 0.7.3 are kept for that one release and gone from the next (owner, 2026-12-05). */
export const MERGED_IN_073 = "0.7.4";

// The old call becomes the new tool's `action` (plus a fixed argument such as a grant's scope).
// The action and the fixed arguments come last, so an old call can never choose another action.
const asAction = (action: string, fixed: ToolArgs = {}) => (args: ToolArgs): ToolArgs => ({ ...args, ...fixed, action });
// The old call becomes the merged credential tool's `type`, which comes last for the same reason.
const asType = (type: string) => (args: ToolArgs): ToolArgs => ({ ...args, type });

// A conversation's switches became `change_setting` keys (src/mcp/tools/settings.ts). An old call
// is read against the conversation as a turn reads its posture, exactly as the old tool read it
// (a direct message that follows a template reads the template's): the mode it asked for, or the
// mode the conversation already has when the old call changed nothing.
type PostureMeta = Record<string, unknown>;
async function postureOf(ctx: ToolAliasContext): Promise<{ mode: (meta: PostureMeta) => string; meta: PostureMeta }> {
  // Loaded here: this table imports nothing at load time (see above).
  const [{ channelMode }, { effectiveMeta }, { followsTemplate }] = await Promise.all([
    import("../gateway/modes.js"), import("../gateway/effective-meta.js"), import("../gateway/settings/posture.ts"),
  ]);
  const stored = ((ctx.loadMeta ? await ctx.loadMeta() : null) || {}) as PostureMeta;
  return { mode: channelMode as (meta: PostureMeta) => string, meta: followsTemplate(stored) ? (effectiveMeta as (meta: PostureMeta) => PostureMeta)(stored) : stored };
}
const asSetting = (key: string, value: string): ToolArgs => ({ key, value });
const onOff = (enabled: unknown): string => (enabled === true ? "on" : "off");
/** `set_channel_admin_mode`: on is Admin; off leaves Admin for Worker or Read-only as before, and changes nothing elsewhere. */
async function adminModeSetting(args: ToolArgs, ctx: ToolAliasContext): Promise<ToolArgs> {
  const { mode, meta } = await postureOf(ctx);
  if (args.enabled === true) return asSetting("posture.mode", "admin");
  return asSetting("posture.mode", mode(meta) === "admin" ? mode({ ...meta, adminMode: false }) : mode(meta));
}
/** `set_channel_bash`: on is Worker (Admin already has a shell: no change), off is Read-only. */
async function shellSetting(args: ToolArgs, ctx: ToolAliasContext): Promise<ToolArgs> {
  const { mode, meta } = await postureOf(ctx);
  if (args.enabled === true && mode(meta) === "admin") return asSetting("posture.mode", "admin");
  return asSetting("posture.mode", args.enabled === true ? "worker" : "read");
}
const switchSetting = (key: string) => (args: ToolArgs): ToolArgs => asSetting(key, onOff(args.enabled));
/** `set_channel_approved_harnesses`: "all", or the entries one per line (a license name may hold spaces). */
const approvedSetting = (args: ToolArgs): ToolArgs =>
  asSetting("policy.approvedHarnesses", Array.isArray(args.approved) ? args.approved.map(String).join("\n") : String(args.approved ?? ""));

// The requester's own preferences and personal Composio key became `change_setting`'s `personal.*`
// keys. An old call keeps its own argument check: a switch that is not true or false, or a key
// that is empty, changes nothing (an empty value is how `change_setting` removes the key).
function ownSwitch(key: string) {
  return (args: ToolArgs): ToolArgs => {
    if (typeof args.enabled !== "boolean") throw new Error("enabled must be true or false");
    return asSetting(key, onOff(args.enabled));
  };
}
function composioKeySetting(args: ToolArgs): ToolArgs {
  const token = typeof args.token === "string" ? args.token.trim() : "";
  if (!token) throw new Error("paste your Composio API key");
  return asSetting("personal.composioToken", token);
}

/** `slack_thread_replies`: its `thread_ts` is the thread handle, and it was required. */
function threadRepliesArgs({ thread_ts, limit }: ToolArgs): ToolArgs {
  const thread = typeof thread_ts === "string" ? thread_ts.trim() : "";
  if (!thread) throw new Error("thread_ts is required");
  return { thread, limit: limit === undefined ? 50 : limit };
}

/** old name → the tool that answers it. */
export const TOOL_ALIASES: ToolAliasTable = Object.freeze({
  // ── A conversation's mode, Auto, network, skill model swap and approved harnesses
  //    (src/mcp/tools/settings.ts), merged in 0.7.3.
  set_channel_admin_mode: { tool: "change_setting", mapArgs: adminModeSetting, removeAfter: MERGED_IN_073 },
  set_channel_bash: { tool: "change_setting", mapArgs: shellSetting, removeAfter: MERGED_IN_073 },
  set_channel_network: { tool: "change_setting", mapArgs: switchSetting("posture.network"), removeAfter: MERGED_IN_073 },
  set_channel_auto_mode: { tool: "change_setting", mapArgs: switchSetting("posture.auto"), removeAfter: MERGED_IN_073 },
  set_channel_skill_swap: { tool: "change_setting", mapArgs: switchSetting("posture.skillSwap"), removeAfter: MERGED_IN_073 },
  set_channel_approved_harnesses: { tool: "change_setting", mapArgs: approvedSetting, removeAfter: MERGED_IN_073 },
  get_channel_approved_harnesses: { tool: "list_settings", mapArgs: () => ({}), removeAfter: MERGED_IN_073 },

  // ── The requester's own reply mentions, voice auto-start and personal Composio key
  //    (src/mcp/tools/settings.ts), merged in 0.7.3.
  set_my_reply_mentions: { tool: "change_setting", mapArgs: ownSwitch("personal.replyMentions"), removeAfter: MERGED_IN_073 },
  set_my_voice_auto_start: { tool: "change_setting", mapArgs: ownSwitch("personal.voiceAutoStart"), removeAfter: MERGED_IN_073 },
  set_my_composio_token: { tool: "change_setting", mapArgs: composioKeySetting, removeAfter: MERGED_IN_073 },
  clear_my_composio_token: { tool: "change_setting", mapArgs: () => asSetting("personal.composioToken", ""), removeAfter: MERGED_IN_073 },

  // ── Skills: the catalog and grants (src/mcp/tools/skills.js), merged in 0.7.3.
  list_skills: { tool: "skill_catalog", mapArgs: asAction("list"), removeAfter: MERGED_IN_073 },
  get_skill_info: { tool: "skill_catalog", mapArgs: asAction("info"), removeAfter: MERGED_IN_073 },
  get_skill_file: { tool: "skill_catalog", mapArgs: asAction("file"), removeAfter: MERGED_IN_073 },
  skill_usage_report: { tool: "skill_catalog", mapArgs: asAction("usage"), removeAfter: MERGED_IN_073 },
  show_channel_skills: { tool: "skill_grants", mapArgs: asAction("show"), removeAfter: MERGED_IN_073 },
  add_channel_skills: { tool: "skill_grants", mapArgs: asAction("add", { scope: "channel" }), removeAfter: MERGED_IN_073 },
  remove_channel_skills: { tool: "skill_grants", mapArgs: asAction("remove", { scope: "channel" }), removeAfter: MERGED_IN_073 },
  add_my_skills: { tool: "skill_grants", mapArgs: asAction("add", { scope: "personal" }), removeAfter: MERGED_IN_073 },
  remove_my_skills: { tool: "skill_grants", mapArgs: asAction("remove", { scope: "personal" }), removeAfter: MERGED_IN_073 },
  add_org_skills: { tool: "skill_grants", mapArgs: asAction("add", { scope: "organization" }), removeAfter: MERGED_IN_073 },
  remove_org_skills: { tool: "skill_grants", mapArgs: asAction("remove", { scope: "organization" }), removeAfter: MERGED_IN_073 },

  // ── Skills: authoring, proposals, templates and sources (src/mcp/tools/skills.js), merged in 0.7.3.
  create_skill: { tool: "skill", mapArgs: asAction("create"), removeAfter: MERGED_IN_073 },
  update_skill: { tool: "skill", mapArgs: asAction("update"), removeAfter: MERGED_IN_073 },
  delete_skill: { tool: "skill", mapArgs: asAction("delete"), removeAfter: MERGED_IN_073 },
  publish_skill: { tool: "skill", mapArgs: asAction("publish"), removeAfter: MERGED_IN_073 },
  set_skill_scope: { tool: "skill", mapArgs: asAction("set_scope"), removeAfter: MERGED_IN_073 },
  set_skill_governance: { tool: "skill", mapArgs: asAction("set_governance"), removeAfter: MERGED_IN_073 },
  propose_skill_change: { tool: "skill_proposals", mapArgs: asAction("propose"), removeAfter: MERGED_IN_073 },
  list_skill_proposals: { tool: "skill_proposals", mapArgs: asAction("list"), removeAfter: MERGED_IN_073 },
  decide_skill_proposal: { tool: "skill_proposals", mapArgs: asAction("decide"), removeAfter: MERGED_IN_073 },
  list_skill_templates: { tool: "skill_templates", mapArgs: asAction("list"), removeAfter: MERGED_IN_073 },
  preview_skill_template: { tool: "skill_templates", mapArgs: asAction("preview"), removeAfter: MERGED_IN_073 },
  set_channel_skill_template: { tool: "skill_templates", mapArgs: asAction("apply"), removeAfter: MERGED_IN_073 },
  update_skill_template: { tool: "skill_templates", mapArgs: asAction("update"), removeAfter: MERGED_IN_073 },
  list_skill_sources: { tool: "skill_sources", mapArgs: asAction("list"), removeAfter: MERGED_IN_073 },
  // A card saved under add_skill_source holds no token (SECRET_ARGS keeps its entry), so its click
  // after a restart says the token was not kept, as before.
  add_skill_source: { tool: "skill_sources", mapArgs: asAction("add"), removeAfter: MERGED_IN_073 },
  set_skill_source: { tool: "skill_sources", mapArgs: asAction("set"), removeAfter: MERGED_IN_073 },
  remove_skill_source: { tool: "skill_sources", mapArgs: asAction("remove"), removeAfter: MERGED_IN_073 },
  sync_skill_sources: { tool: "skill_sources", mapArgs: asAction("sync"), removeAfter: MERGED_IN_073 },
  set_skill_excluded: { tool: "skill_sources", mapArgs: asAction("exclude"), removeAfter: MERGED_IN_073 },

  // ── A person's own HTTP run API tokens, skill catalog tokens and SSH keys
  //    (src/mcp/tools/credentials.ts), merged in 0.7.3.
  create_api_token: { tool: "add_credential", mapArgs: asType("api_token"), removeAfter: MERGED_IN_073 },
  list_api_tokens: { tool: "list_credentials", mapArgs: asType("api_token"), removeAfter: MERGED_IN_073 },
  revoke_api_token: { tool: "remove_credential", mapArgs: asType("api_token"), removeAfter: MERGED_IN_073 },
  create_my_skill_token: { tool: "add_credential", mapArgs: asType("skill_token"), removeAfter: MERGED_IN_073 },
  list_my_skill_tokens: { tool: "list_credentials", mapArgs: asType("skill_token"), removeAfter: MERGED_IN_073 },
  revoke_my_skill_token: { tool: "remove_credential", mapArgs: asType("skill_token"), removeAfter: MERGED_IN_073 },
  add_my_ssh_key: { tool: "add_credential", mapArgs: asType("ssh_key"), removeAfter: MERGED_IN_073 },
  list_my_ssh_keys: { tool: "list_credentials", mapArgs: asType("ssh_key"), removeAfter: MERGED_IN_073 },
  // The key was named by fingerprint or id in `key`; the merged tool takes it as `id`.
  remove_my_ssh_key: { tool: "remove_credential", mapArgs: ({ key, ...args }) => ({ ...args, id: key, type: "ssh_key" }), removeAfter: MERGED_IN_073 },

  // ── This channel's public file links and the environment secrets
  //    (src/mcp/tools/credentials.ts), merged in 0.7.3. A card saved under set_secret_mode or
  //    allow_secret_host before the upgrade is applied by change_credential.
  create_public_file_link: { tool: "add_credential", mapArgs: asType("public_link"), removeAfter: MERGED_IN_073 },
  list_public_file_links: { tool: "list_credentials", mapArgs: asType("public_link"), removeAfter: MERGED_IN_073 },
  revoke_public_file_link: { tool: "remove_credential", mapArgs: asType("public_link"), removeAfter: MERGED_IN_073 },
  list_secrets: { tool: "list_credentials", mapArgs: asType("secret"), removeAfter: MERGED_IN_073 },
  set_secret: { tool: "add_credential", mapArgs: asType("secret"), removeAfter: MERGED_IN_073 },
  remove_secret: { tool: "remove_credential", mapArgs: asType("secret"), removeAfter: MERGED_IN_073 },
  set_secret_mode: { tool: "change_credential", mapArgs: ({ allow_host: _ignored, ...args }) => ({ ...args, type: "secret" }), removeAfter: MERGED_IN_073 },
  // The server was named in `host`; the merged tool takes it as `allow_host` (and never a `mode`).
  allow_secret_host: { tool: "change_credential", mapArgs: ({ host, mode: _ignored, ...args }) => ({ ...args, allow_host: host, type: "secret" }), removeAfter: MERGED_IN_073 },

  // ── Slack's bot-token history, earlier-file and file-share tools became the neutral tools every
  //    chat system offers (src/mcp/tools/conversation-history.js, teams-native.js), in 0.7.3.
  //    The channel read never names a thread; the thread read keeps its old default of 50.
  slack_channel_history: { tool: "conversation_history", mapArgs: ({ limit }) => (limit === undefined ? {} : { limit }), removeAfter: MERGED_IN_073 },
  slack_thread_replies: { tool: "conversation_history", mapArgs: threadRepliesArgs, removeAfter: MERGED_IN_073 },
  slack_download_file: { tool: "conversation_download_file", mapArgs: ({ file_id }) => ({ file: file_id }), removeAfter: MERGED_IN_073 },
  slack_share_file: { tool: "share_file", removeAfter: MERGED_IN_073 },
});

let active: ToolAliasTable = TOOL_ALIASES;

/** The alias table in force (TOOL_ALIASES, unless a test put another in place). */
export function toolAliases(): ToolAliasTable {
  return active;
}

/** Tests only: answer with another alias table until the returned function restores the shipped one. */
export function __useToolAliases(table: ToolAliasTable): () => void {
  active = table;
  return () => { active = TOOL_ALIASES; };
}

/** The tool an old name maps to, or "" when the name is not an alias. */
export function toolAliasTarget(name: string, table: ToolAliasTable = active): string {
  return Object.hasOwn(table, name) ? table[name].tool : "";
}

/**
 * Translate a call by an old name: the tool that answers it and its arguments as that tool takes
 * them. Null when `name` is not an alias. A mapper that throws rejects the promise: the caller
 * answers that in words, it never falls back to some other tool.
 */
export async function resolveToolAlias(name: string, args: ToolArgs | undefined, ctx: ToolAliasContext = {}, table: ToolAliasTable = active): Promise<{ alias: string; tool: string; args: ToolArgs } | null> {
  if (!Object.hasOwn(table, name)) return null;
  const entry = table[name];
  const given = { ...(args || {}) };
  const mapped = typeof entry.mapArgs === "function" ? await entry.mapArgs(given, ctx) : given;
  return { alias: name, tool: entry.tool, args: { ...(mapped || {}) } };
}

/** The old names a text still mentions (a guide override, a catalog skill), in table order. */
export function retiredToolMentions(text: string, table: ToolAliasTable = active): string[] {
  const body = String(text || "");
  return Object.keys(table).filter((name) => new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(body));
}

/** The last line of a merged tool's description: the names it replaces, for a search by an old name. */
export function replacesLine(names: readonly string[] = []): string {
  const list = names.map(String).filter(Boolean);
  return list.length ? `Replaces: ${list.join(", ")}` : "";
}

/** The manual's renamed-tools table (references/renamed-tools.md), or "" while nothing was renamed. */
export function renamedToolsTable(table: ToolAliasTable = active): string {
  const rows = Object.entries(table).map(([name, entry]) => `| \`${name}\` | \`${entry.tool}\` |`);
  return rows.length ? ["| Older name | Use now |", "| --- | --- |", ...rows].join("\n") : "";
}

/** Numeric comparison of dotted versions ("0.7.10" > "0.7.9"); a pre-release suffix is ignored. */
export function compareVersions(a: string, b: string): number {
  const parts = (value: string) => String(value || "").split(/[-+]/)[0].split(".").map((part) => Number.parseInt(part, 10) || 0);
  const left = parts(a);
  const right = parts(b);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] || 0) - (right[index] || 0);
    if (difference) return difference < 0 ? -1 : 1;
  }
  return 0;
}

/** Aliases a release at `version` must no longer carry. */
export function expiredToolAliases(version: string, table: ToolAliasTable = active): string[] {
  return Object.entries(table).filter(([, entry]) => !entry.removeAfter || compareVersions(version, entry.removeAfter) >= 0).map(([name]) => name);
}
