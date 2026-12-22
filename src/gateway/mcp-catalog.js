// Turns a channel's picked MCP servers (self-contained objects from discovery) into the two
// things the lockdown needs: tool namespaces (permissions.allow) and allowedMcpServers matches.
//
// Composio is NOT a pick. Two stable identities may be injected at spawn time: `composio-user`
// for the active author's token and `composio-agent` for the AGENT's own account (backed by the
// channel's own token; there is no organization default). Both are always referenced
// in the lockdown so either injected server is permitted.
export function composioUrl() {
  return process.env.COMPOSIO_MCP_URL || "https://connect.composio.dev/mcp";
}

// Reference data for the agent's own Composio (the channel token), used when generating
// the lockdown. Referenced by serverName, and — because Claude Code matches every REMOTE server by
// URL once the allowlist carries any serverUrl entry (see injectedRemoteAllowMatches) — by URL too. The name is self-describing on purpose: every tool the
// model calls reads `mcp__composio-agent__*` / `mcp__composio-user__*`, so whose account it is acting
// as is visible in the call itself, not something it has to remember from the guide.
export function composioRef() {
  return {
    name: "composio-agent",
    namespace: "mcp__composio-agent",
    allowMatch: { serverName: "composio-agent" },
  };
}

// Reference data for the active author's personal Composio connection.
export function composioUserRef() {
  return {
    name: "composio-user",
    namespace: "mcp__composio-user",
    allowMatch: { serverName: "composio-user" },
  };
}

// Per-channel Make MCP toolbox — the URL/key pair is injected at spawn time under one stable
// server name. The key never lives in this catalog or a channel folder.
export function makeToolboxRef() {
  return {
    name: "make-toolbox",
    namespace: "mcp__make-toolbox",
    allowMatch: { serverName: "make-toolbox" },
  };
}

// The gateway's own control MCP server (scheduling + channel admin) — always injected per channel.
export function gatewayRef() {
  return {
    name: "gateway",
    namespace: "mcp__gateway",
    allowMatch: { serverName: "gateway" },
  };
}

// ── Which gateway tools Claude Code runs without a permission card ─────────────────────────────
// A channel's generated `.claude/settings.json` names gateway tools ONE BY ONE in
// `permissions.allow` (`gatewayToolRefs()`); the bare server rule `mcp__gateway`, which Claude Code
// reads as "every tool of that server", is never written (`namespacesFor()` below). So a tool that
// is not named here is not admitted: outside Auto mode and the admin bypass, Claude Code asks
// through `mcp__gateway__permission_prompt` and a person answers the card. A NEW tool therefore
// prompts until someone decides, here, that it should not.
//
// Every registered tool is in exactly one of GATEWAY_TOOL_NAMES and
// GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED (test/folders-settings.test.js reads every module under
// src/mcp/tools/). Naming a tool is a security decision, never a tidy-up. A tool may be named when
// one of these holds, and the entry says which:
//   "read-only"     — it changes nothing and reads only what the turn may already see.
//   "own-scope"     — it acts only for the verified author of the turn (the signed run identity,
//                     never an argument), and its handler refuses any other principal.
//   "gateway-gated" — it has an entry in the gateway's own control-plane gate (`buildControlPlane`
//                     in src/mcp/gateway-server.js): authorization first and, where the entry
//                     declares one, a human approval card that Auto mode never answers. A second
//                     Claude Code card in front of that one would only ask twice.
//   "narrowing"     — it can only take away something this channel granted.
// The permission flow's own tool (`permission_prompt`) and the tools a turn uses to work at all
// (progress, questions, approvals, memory) must stay named: a card for the card deadlocks the turn.
//
// The 23 tools below were registered without ever being named (the bare server rule admitted them
// anyway). Each was read and decided on 2026-12-05; all 23 are named, so removing the bare rule
// changed no existing tool's behavior. The three HTTP run API token tools and the three public file
// link tools among them were merged into the credential tools in 0.7.3 and are named, on the same
// bases, under GATEWAY_TOOL_NAMES; the three egress destination tools became `channel_hosts`, the
// three product license tools `gateway_license` and the four own-conversation tools
// `my_conversations` (GATEWAY_ACTION_TOOL_BASES).
export const GATEWAY_TOOLS_REVIEWED_ALLOWED = Object.freeze({
  // Workspace browsing (src/mcp/tools/workspace-read.js): no write exists in the module; every
  // path is realpath-confined to the channel's work folder and its declared additional folders.
  // Registered only for a harness without file tools of its own (engine fact `nativeFileRead`),
  // and kept named here so such a harness never waits for a card to read.
  workspace_list: { basis: "read-only", why: "Lists files of the channel's own work folder." },
  workspace_read: { basis: "read-only", why: "Reads one confined file of the channel's own work folder, bounded." },
  workspace_search: { basis: "read-only", why: "Searches the channel's own work folder, bounded." },
  // Agent-to-agent mail (src/mcp/tools/agent-mail.js).
  send_agent_message: { basis: "gateway-gated", why: "The requester confirms the exact text on the gate's card before anything is delivered." },
  continue_agent_conversation: { basis: "own-scope", why: "Continues the conversation the gated send opened; only the person it is for, within its message and time limits. Its turns have nobody waiting to answer a card." },
  // Workspace files leaving the channel (src/mcp/tools/file-sharing.js).
  stage_file_for_composio: { basis: "own-scope", why: "Uploads one confined, non-credential file into the Composio account the run already acts as (those servers are admitted whole); nothing becomes public; audited." },
  // Ringing the requester's phone (src/mcp/tools/incoming-calls.ts).
  call_user: { basis: "gateway-gated", why: "The requester's own card decides; no recipient can be supplied." },
});

export const GATEWAY_TOOL_ALLOW_BASES = Object.freeze(["read-only", "own-scope", "gateway-gated", "narrowing"]);

// A tool with actions (src/mcp/tool-actions.ts) is named in GATEWAY_TOOL_NAMES only when EVERY one
// of its actions satisfies a basis: Claude Code admits the tool whole, whichever action is called.
// One entry per action, recorded when the family was merged (test/folders-settings.test.js holds
// the actions here to the registered ones, and "gateway-gated" to an entry in the gate).
export const GATEWAY_ACTION_TOOL_BASES = Object.freeze({
  // The skills catalog (src/mcp/tools/skills.js), merged in 0.7.3 from list_skills, get_skill_info,
  // get_skill_file and skill_usage_report.
  skill_catalog: Object.freeze({
    list: { basis: "read-only", why: "Searches the catalog; a member sees discoverable skills and the ones active here." },
    info: { basis: "read-only", why: "One visible skill's metadata, never its body; changes nothing." },
    file: { basis: "read-only", why: "Reads one file of a visible skill's effective revision, bounded; grants nothing." },
    usage: { basis: "read-only", why: "This conversation's own skill usage report." },
  }),
  // Skill grants (src/mcp/tools/skills.js), merged in 0.7.3 from show_channel_skills,
  // add_/remove_channel_skills, add_/remove_my_skills and add_/remove_org_skills.
  skill_grants: Object.freeze({
    show: { basis: "read-only", why: "What loads here, by tier, with its context cost; changes nothing." },
    add: { basis: "gateway-gated", why: "Channel scope: the conversation's members, checked by the handler; personal: the verified author only; department: the department's current managers and organization admins, checked live by the department logic before it writes; organization: admins at the gate, behind its approval card." },
    remove: { basis: "gateway-gated", why: "Channel scope: the conversation's members; personal: the verified author only; department: its current managers and organization admins; organization: admins at the gate. Only takes grants away." },
  }),
  // Skill authoring (src/mcp/tools/skills.js), merged in 0.7.3 from create_skill, update_skill,
  // delete_skill, publish_skill, set_skill_scope and set_skill_governance.
  skill: Object.freeze({
    create: { basis: "gateway-gated", why: "Approved members only, checked by the handler: a channel or personal skill is its author's; an organization skill from anyone but an admin becomes a proposal." },
    update: { basis: "gateway-gated", why: "The handler admits the skill's author, its channel's members or an admin; anyone else's edit of an organization skill is filed as a proposal." },
    delete: { basis: "gateway-gated", why: "An admin, or the author of a personal skill; anyone else only deactivates it here and files a request for an admin." },
    publish: { basis: "gateway-gated", why: "This channel's managers or an admin at the gate; pushes an existing revision to the configured repository." },
    set_scope: { basis: "gateway-gated", why: "Admins only, at the gate and again in the handler." },
    set_governance: { basis: "gateway-gated", why: "Admins only, at the gate and again in the handler." },
  }),
  // Skill proposals (src/mcp/tools/skills.js), merged in 0.7.3 from propose_skill_change,
  // list_skill_proposals and decide_skill_proposal.
  skill_proposals: Object.freeze({
    propose: { basis: "gateway-gated", why: "Approved members only; files a request that changes nothing until its decider approves it." },
    list: { basis: "read-only", why: "Proposals the caller may decide: all for an admin, this channel's own skills for its members." },
    decide: { basis: "gateway-gated", why: "The owning channel's members for an edit of a channel skill; everything else an admin, behind the gate's card when it approves." },
  }),
  // Skill templates (src/mcp/tools/skills.js), merged in 0.7.3 from list_skill_templates,
  // preview_skill_template, set_channel_skill_template and update_skill_template.
  skill_templates: Object.freeze({
    list: { basis: "read-only", why: "The templates and the skills each resolves to; changes nothing." },
    preview: { basis: "read-only", why: "What following a template would change here; changes nothing." },
    apply: { basis: "gateway-gated", why: "Any member of this conversation, checked by the handler; changes this conversation's own skill set only." },
    update: { basis: "gateway-gated", why: "Admins only at the gate; adding a skill to a template asks for an admin's card." },
  }),
  // Skill sources (src/mcp/tools/skills.js), merged in 0.7.3 from list_skill_sources,
  // add_skill_source, set_skill_source, remove_skill_source, sync_skill_sources and
  // set_skill_excluded. Admins only, at the gate and again in the handler.
  skill_sources: Object.freeze({
    list: { basis: "gateway-gated", why: "Admins only at the gate; lists the sources, never a stored token." },
    add: { basis: "gateway-gated", why: "Admins only, behind the gate's admin card; a peer token is never saved with the card." },
    set: { basis: "gateway-gated", why: "Admins only, at the gate and again in the handler." },
    remove: { basis: "gateway-gated", why: "Admins only, at the gate and again in the handler." },
    sync: { basis: "gateway-gated", why: "Admins only, at the gate and again in the handler." },
    exclude: { basis: "gateway-gated", why: "Admins only, at the gate and again in the handler." },
  }),
  // This channel's MCP connections (src/mcp/tools/channel-admin.js), merged in 0.7.3 from
  // list_available_mcps, list_channel_mcps, add_channel_mcps and remove_channel_mcps.
  channel_connections: Object.freeze({
    available: { basis: "read-only", why: "The host's servers this channel may allow, by name; changes nothing." },
    list: { basis: "read-only", why: "The servers allowed in this channel, by name, never a URL or token; changes nothing." },
    add: { basis: "gateway-gated", why: "This channel's managers or an admin, at the gate and again in the handler; takes effect on the next message." },
    remove: { basis: "gateway-gated", why: "This channel's managers or an admin, at the gate and again in the handler; only takes servers away." },
  }),
  // The gateway-usage guide (src/mcp/tools/channel-admin.js), merged in 0.7.3 from
  // get_gateway_guide, update_gateway_guide and reset_gateway_guide.
  gateway_guide: Object.freeze({
    get: { basis: "read-only", why: "The guide's file list and one file's content, the manual every turn already reads; changes nothing." },
    update: { basis: "gateway-gated", why: "Admins only at the gate, behind an admin's durable card; the text becomes every channel's manual." },
    reset: { basis: "gateway-gated", why: "Admins only, at the gate and again in the handler; only restores the shipped default." },
    compare: { basis: "read-only", why: "A diff of an admin-saved page against shipped manual text; changes nothing." },
    keep: { basis: "gateway-gated", why: "Admins only, at the gate and again in the handler; records a review, changes no page." },
  }),
  // The product license (src/mcp/tools/license.js), merged in 0.7.3 from get_license_status,
  // set_license_key and clear_license_key.
  gateway_license: Object.freeze({
    status: { basis: "read-only", why: "Tier, limits and usage counts; never the key." },
    set: { basis: "gateway-gated", why: "Admins only, at the gate and again in the handler." },
    clear: { basis: "gateway-gated", why: "Admins only, at the gate and again in the handler." },
  }),
  // The gateway's own settings (src/mcp/tools/gateway-settings.ts), added in 0.7.3.
  gateway_settings: Object.freeze({
    list: { basis: "gateway-gated", why: "Admins only, at the gate and again in the handler; a secret is listed as set or not set, never its value." },
    change: { basis: "gateway-gated", why: "Admins only at the gate, from a watched turn, behind an admin's durable card listing the whole batch; no secret and no container-widening switch is accepted." },
  }),
  // This channel's raw network destinations (src/mcp/tools/egress-hosts.js), merged in 0.7.3 from
  // allow_channel_ssh_host, allow_channel_private_host and revoke_channel_private_host.
  channel_hosts: Object.freeze({
    allow_ssh: { basis: "gateway-gated", why: "Write-access members only; a durable card decides." },
    allow_private: { basis: "gateway-gated", why: "Write-access members only; an organization admin's durable card decides." },
    revoke_private: { basis: "gateway-gated", why: "Write-access members only; removes a destination." },
  }),
  // SSH access to this channel's container (src/mcp/tools/ssh-access.js), merged in 0.7.3 from
  // show_channel_ssh, grant_channel_ssh and revoke_channel_ssh.
  channel_ssh: Object.freeze({
    show: { basis: "read-only", why: "This channel's SSH state and the connection block; changes nothing." },
    grant: { basis: "gateway-gated", why: "One's own access: automatic for an admin, a manager or a direct message's owner, else a manager's durable card; another person's: managers only." },
    revoke: { basis: "gateway-gated", why: "One's own access, or a manager's for another person; only takes access away." },
  }),
  // This channel's schedules (src/mcp/tools/schedules.js), merged in 0.7.3 from create_schedule,
  // list_schedules, get_schedule_runs, update_schedule and delete_schedule. An ordinary schedule is
  // automatic at the gate by the operator's decision of 2026-08-19 (see buildControlPlane); it fires
  // in this channel as its creator, never escalated.
  schedules: Object.freeze({
    create: { basis: "gateway-gated", why: "Ordinary tasks are automatic at the gate; a sudo task is an organization admin's, behind an admin's durable card." },
    list: { basis: "read-only", why: "This channel's schedules and their next-run previews; changes nothing." },
    runs: { basis: "read-only", why: "This channel's run history; an HTTP API run only for an admin or its token's creator. Changes nothing." },
    update: { basis: "gateway-gated", why: "Content edits are the creator's or an admin's (handler); enabling sudo or editing a sudo task is an admin's, behind an admin's durable card." },
    delete: { basis: "gateway-gated", why: "Automatic at the gate for this channel's own schedules; the handler refuses a run the gateway did not vouch for." },
  }),
  // This conversation's code channel or code space (src/mcp/tools/code-channels.js, code-spaces.ts),
  // merged in 0.7.3 from open_code_channel, update_code_channel and archive_code_channel.
  code_channel: Object.freeze({
    open: { basis: "gateway-gated", why: "The requester's own durable card decides before anything is created; a surface that cannot open one is refused before the card." },
    update: { basis: "gateway-gated", why: "Automatic at the gate; only inside a code channel, where its tabs, context bar and title land visibly." },
    archive: { basis: "gateway-gated", why: "A durable card anyone working in the code channel may approve; history and the task branch stay." },
  }),
  // A native List of this conversation (src/mcp/tools/chat-lists.ts), merged in 0.7.3 from
  // slack_list_create, slack_list_add_item, slack_list_update_item, slack_list_items and
  // slack_list_info. Every action is hard-scoped to the signed conversation: a List the app created
  // there or one shared with it; any other List is refused before a read or a write.
  chat_list: Object.freeze({
    create: { basis: "own-scope", why: "Creates a List as the app and shares it with this conversation only; no destination argument exists." },
    add_item: { basis: "own-scope", why: "Adds a row to a List that belongs to this conversation; any other List is refused." },
    update_item: { basis: "own-scope", why: "Changes a row of a List that belongs to this conversation; any other List is refused." },
    items: { basis: "read-only", why: "Reads the rows of a List that belongs to this conversation; changes nothing." },
    info: { basis: "read-only", why: "Reads the columns of a List that belongs to this conversation; changes nothing." },
  }),
  // A person's own conversations (src/mcp/tools/my-conversations.ts), merged in 0.7.3 from
  // list_my_conversations, read_my_conversation, send_to_my_conversation and
  // mark_my_conversation_done. Refused for an API run, an agent's delivered message and an
  // untrusted principal; the daemon (gateway/dm-conversations.ts) admits each conversation by the
  // Activity page's rule for the verified author.
  my_conversations: Object.freeze({
    list: { basis: "own-scope", why: "Lists the verified author's conversations; changes nothing." },
    read: { basis: "own-scope", why: "Reads a conversation the verified author may open; changes nothing." },
    send: { basis: "own-scope", why: "Posts the author's request, visibly and under their name, where they may post themselves; their message is the approval." },
    done: { basis: "own-scope", why: "Marks the author's own conversation Done; a new message reopens it." },
  }),
});

export const GATEWAY_TOOL_NAMES = [
  // One block per tool family, so a change to one family touches its own lines. The order is
  // the shipped one: it is the order of every channel's generated `permissions.allow`. Retired
  // tool names (src/mcp/tool-names.ts) are never named here: only registered tools are.
  // ── Agent directory (src/mcp/tools/agent-directory.js).
  "search_agents",
  // ── Schedules (src/mcp/tools/schedules.js). It has actions: its basis per action is
  // GATEWAY_ACTION_TOOL_BASES.
  "schedules",
  // ── Background work, approvals and questions: what a turn uses to work at all.
  "run_in_background",
  "run_agent_in_background",
  "request_approval",
  "ask_questions",
  // ── MCP connections of the channel (src/mcp/tools/channel-admin.js). It has actions: its
  // basis per action is GATEWAY_ACTION_TOOL_BASES.
  "channel_connections",
  // ── The channel database reads (src/mcp/tools/channel-database.js).
  "query_channel_database",
  // The settings layer's tool door (src/mcp/tools/settings.ts), the conversation's mode, Auto,
  // network, skill model swap, approved harnesses, work folder, additional folders, Drive folder,
  // VPN and agent directory profile included, and the requester's own
  // preferences and personal Composio key (the older set_my_* tools are retired names of it). "own-scope": both act on the thread
  // and the conversation of the signed capability only (no argument names a conversation, a
  // thread or a scope), for the verified author of a turn a person started; the layer refuses
  // every other principal and origin. "gateway-gated": `change_setting` has a gate entry per key
  // (an organization admin, or a manager for skill model swap, for a conversation's switches, and
  // an organization admin's card for entering or leaving Admin mode and for adding or widening an
  // additional folder). `list_settings` changes nothing.
  "list_settings",
  "change_setting",
  // ── Running a granted skill (src/mcp/tools/skills.js).
  "use_skill",
  // ── The host folder browser and a Google Drive sync now (src/mcp/tools/channel-admin.js).
  "list_folders",
  "sync_channel_drive",
  // ── Standing instructions and channel memory (src/mcp/tools/channel-admin.js).
  "update_channel_instructions",
  "search_channel_memory",
  "read_channel_memory",
  "update_channel_memory",
  // ── The gateway itself: updates, restarts and the guide (src/mcp/tools/channel-admin.js), and
  //    the product license (src/mcp/tools/license.js). gateway_guide and gateway_license have
  //    actions: their basis per action is GATEWAY_ACTION_TOOL_BASES.
  "update_gateway",
  "restart_gateway",
  "gateway_guide",
  "gateway_license",
  "gateway_settings",
  // ── Email accounts (src/mcp/tools/email.js).
  "list_email_accounts",
  "email_mailboxes",
  "email_search",
  "email_read",
  "email_download_attachment",
  "email_move",
  "email_set_flag",
  "email_send",
  // ── Channel SSH access and raw network destinations (src/mcp/tools/ssh-access.js, egress-hosts.js).
  // Each has actions: its basis per action is GATEWAY_ACTION_TOOL_BASES.
  "channel_ssh",
  "channel_hosts",
  // ── Skills: the catalog, grants, templates, authoring, proposals and sources (src/mcp/tools/skills.js).
  // Each has actions: its basis per action is GATEWAY_ACTION_TOOL_BASES.
  "skill_catalog",
  "skill_grants",
  "skill_templates",
  "skill",
  "skill_proposals",
  "skill_sources",
  // ── Credentials (src/mcp/tools/credentials.ts), merged in 0.7.3 from create_/list_/revoke_api_token,
  // create_/list_/revoke_my_skill_token, add_/list_/remove_my_ssh_key,
  // create_/list_/revoke_public_file_link and list_secrets, set_secret, remove_secret,
  // set_secret_mode and allow_secret_host. The token and key types' handlers require a verified
  // person and act for the author of the signed capability only. Per type:
  //   list_credentials  — "read-only" for every type: names, prefixes or last four characters and
  //                       fingerprints of the caller's own tokens and keys (all of the conversation's
  //                       API tokens for its managers), this channel's live links (a URL is never
  //                       recoverable), and secret names across the three scopes; never a value.
  //   add_credential    — api_token, skill_token, ssh_key "own-scope": a token acts as the author
  //                       only, is refused outside the author's own foreground turn and announced in
  //                       the thread; an SSH key is the author's own public key and opens nothing by
  //                       itself. public_link "gateway-gated": a share link needs the gate's inline
  //                       card; an upload link lives minutes for the machine the turn is talking to;
  //                       off unless an operator enabled public links. secret "gateway-gated": the
  //                       gate's entry per scope (an organization secret is an admin's), the
  //                       personal scope the verified author's own; never a card with the value.
  //                       app_connection "own-scope": the author's own application connections
  //                       (list: application, alias, state, id; remove: one of them, only when
  //                       its sign-in lapsed or was left unfinished for an hour, only in the
  //                       author's own foreground turn, which the daemon checks again from the
  //                       signed facts; the provider calls run in the daemon).
  //   remove_credential — api_token, skill_token, ssh_key "own-scope": revokes or removes the
  //                       caller's own; another person's API token only for a channel manager or
  //                       admin. public_link "narrowing": ends one of this channel's own links;
  //                       audited. secret "gateway-gated": the gate's entry per scope. Each only
  //                       takes access away.
  //   change_credential — secret "gateway-gated": making one readable and approving a server for a
  //                       hidden one post the gate's durable card; who may ask follows the scope.
  "list_credentials",
  "add_credential",
  "remove_credential",
  "change_credential",
  // ── Progress reports (src/mcp/tools/background.js).
  "report_progress",
  // ── Chat-system tools: the native List and the rich replies a chat system with the capability
  //    offers, and the neutral ones every chat system offers (src/mcp/tools/chat-lists.ts,
  //    chat-replies.ts, teams-native.js, conversation-history.js). `chat_list` has actions: its
  //    basis per action is GATEWAY_ACTION_TOOL_BASES.
  "chat_list",
  "upload_snippet",
  "share_file",
  "post_table",
  "post_chart",
  "compose_reply",
  // Read-only API job lookup by a verified person, with live source visibility checks.
  "get_run_status",
  "conversation_history",
  "conversation_download_file",
  // ── Code channels and thread forks (src/mcp/tools/code-channels.js, code-spaces.ts, thread-forks.js).
  // `code_channel` has actions: its basis per action is GATEWAY_ACTION_TOOL_BASES.
  "code_channel",
  "propose_thread_forks",
  // ── The permission card Claude Code asks through (--permission-prompt-tool).
  "permission_prompt",
  // ── A person's own conversations (src/mcp/tools/my-conversations.ts). It has actions: its
  //    basis per action is GATEWAY_ACTION_TOOL_BASES.
  "my_conversations",
  ...Object.keys(GATEWAY_TOOLS_REVIEWED_ALLOWED),
];

// Registered gateway tools that are deliberately NOT named: Claude Code asks a person before
// running one (Auto mode and the admin bypass answer for them). The value says what the tool can
// change beyond its caller's own scope. Empty today. Before adding a name, give Codex an
// equivalent: its runner admits the gateway server whole (`default_tools_approval_mode` in
// src/engines/codex.js) and has no permission card, so a name here would prompt on one harness and
// run unasked on the other (test/folders-settings.test.js holds the list empty until then). A tool
// that needs a person on BOTH harnesses gets a control-plane gate entry instead.
export const GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED_REASONS = Object.freeze({});

export const GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED = Object.freeze(Object.keys(GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED_REASONS));

export function gatewayToolRefs() {
  const { namespace } = gatewayRef();
  return GATEWAY_TOOL_NAMES.map((name) => `${namespace}__${name}`);
}

// `allowed` is the channel's picked MCP servers — self-contained objects from discovery:
// { name, namespace, match }. The tool namespaces to allow WHOLE (a bare `mcp__<server>` rule
// admits every tool of that server): both Composio identities, the Make toolbox and the picks.
// Never the gateway's own server — its tools are named one by one (`gatewayToolRefs()`), and a
// pick that resolves to its namespace is dropped rather than allowed to re-admit it whole.
// (Slack capabilities beyond the gateway's own bot-token tools come from the Slack toolkit inside
// the selected `mcp__composio-user` or `mcp__composio-agent` namespace — not a hosted Slack MCP.)
export function namespacesFor(allowed = []) {
  const gateway = gatewayRef().namespace;
  const out = new Set([composioUserRef().namespace, composioRef().namespace, makeToolboxRef().namespace]);
  for (const a of allowed) if (a?.namespace && a.namespace !== gateway) out.add(a.namespace);
  return [...out];
}

// Composio SDK mode connects to a per-session tool-router URL on a composio.dev host; the lockdown
// cannot know the exact URL ahead of the run, so it admits the host pattern instead.
const COMPOSIO_SDK_URL_PATTERN = "https://*.composio.dev/*";

// The serverUrl allow entries for every REMOTE server the gateway injects, listed beside their
// serverName entries. Claude Code matches a remote (http/sse) server against `allowedMcpServers` by
// URL as soon as the list carries any serverUrl entry — and a channel's picked global server adds
// exactly that — after which a serverName entry no longer admits it: the CLI drops the server as
// "blocked by enterprise policy" before any connection attempt, with no log line, so the run config
// still reports both Composio identities resolved while the model never sees composio-user /
// composio-agent (#int-sales, 2026-09-04). Codex has no such allowlist and was never affected.
export function injectedRemoteAllowMatches({ makeToolboxUrl = "", composioSdk = false } = {}) {
  const urls = new Set([composioUrl()]);
  if (composioSdk) urls.add(COMPOSIO_SDK_URL_PATTERN);
  const make = typeof makeToolboxUrl === "string" ? makeToolboxUrl.trim() : "";
  if (/^https?:\/\//i.test(make)) urls.add(make);
  return [...urls].map((serverUrl) => ({ serverUrl }));
}

// The allowedMcpServers match objects for the lockdown (+ both Composio identities, Make &
// scheduler, each by name AND by URL — see injectedRemoteAllowMatches).
export function allowMatchesFor(allowed = [], remote = {}) {
  const out = [composioUserRef().allowMatch, composioRef().allowMatch, makeToolboxRef().allowMatch, gatewayRef().allowMatch];
  out.push(...injectedRemoteAllowMatches(remote));
  for (const a of allowed) if (a?.match) out.push(a.match);
  return out;
}
