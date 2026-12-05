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

export const GATEWAY_TOOL_NAMES = [
  "search_agents",
  "set_channel_agent_profile",
  "create_schedule",
  "list_schedules",
  "get_schedule_runs",
  "update_schedule",
  "delete_schedule",
  "run_in_background",
  "run_agent_in_background",
  "request_approval",
  "ask_questions",
  "list_available_mcps",
  "list_channel_mcps",
  "add_channel_mcps",
  "remove_channel_mcps",
  "set_channel_admin_mode",
  "set_channel_bash",
  "set_channel_network",
  "get_channel_approved_harnesses",
  "set_channel_approved_harnesses",
  "get_channel_vpn_status",
  "query_channel_database",
  "set_channel_vpn",
  "set_channel_auto_mode",
  "set_channel_skill_swap",
  "use_skill",
  "get_channel_workdir",
  "set_channel_workdir",
  "clear_channel_workdir",
  "list_channel_folders",
  "add_channel_folder",
  "remove_channel_folder",
  "list_folders",
  "get_channel_drive_folder",
  "set_channel_drive_folder",
  "clear_channel_drive_folder",
  "sync_channel_drive",
  "update_channel_instructions",
  "search_channel_memory",
  "read_channel_memory",
  "update_channel_memory",
  "update_gateway",
  "restart_gateway",
  "get_gateway_guide",
  "update_gateway_guide",
  "reset_gateway_guide",
  "set_my_reply_mentions",
  "set_my_voice_auto_start",
  "set_my_composio_token",
  "clear_my_composio_token",
  "list_secrets",
  "set_secret",
  "remove_secret",
  "set_secret_mode",
  "allow_secret_host",
  "list_email_accounts",
  "email_mailboxes",
  "email_search",
  "email_read",
  "email_download_attachment",
  "email_move",
  "email_set_flag",
  "email_send",
  "add_my_ssh_key",
  "list_my_ssh_keys",
  "remove_my_ssh_key",
  "grant_channel_ssh",
  "revoke_channel_ssh",
  "show_channel_ssh",
  "list_skills",
  "show_channel_skills",
  "add_channel_skills",
  "remove_channel_skills",
  "list_skill_templates",
  "preview_skill_template",
  "set_channel_skill_template",
  "update_skill_template",
  "get_skill_file",
  "create_skill",
  "update_skill",
  "propose_skill_change",
  "list_skill_proposals",
  "decide_skill_proposal",
  "skill_usage_report",
  "sync_skill_sources",
  "get_skill_info",
  "add_my_skills",
  "remove_my_skills",
  "create_my_skill_token",
  "list_my_skill_tokens",
  "revoke_my_skill_token",
  "delete_skill",
  "publish_skill",
  "add_org_skills",
  "remove_org_skills",
  "list_skill_sources",
  "add_skill_source",
  "set_skill_source",
  "remove_skill_source",
  "set_skill_excluded",
  "set_skill_governance",
  "set_skill_scope",
  "report_progress",
  "slack_list_create",
  "slack_list_add_item",
  "slack_list_update_item",
  "slack_list_items",
  "slack_list_info",
  "slack_upload_snippet",
  "slack_share_file",
  "share_file",
  "slack_post_table",
  "slack_post_chart",
  "slack_compose_reply",
  "slack_channel_history",
  "slack_thread_replies",
  "conversation_history",
  "conversation_download_file",
  "slack_download_file",
  "open_code_channel",
  "propose_thread_forks",
  "update_code_channel",
  "archive_code_channel",
  "permission_prompt",
];

// Registered gateway tools that are NOT named in GATEWAY_TOOL_NAMES, so `gatewayToolRefs()` writes
// no `mcp__gateway__<name>` entry for them into a channel's Claude settings. Every registered tool
// is in exactly one of the two lists (test/folders-settings.test.js reads every module under
// src/mcp/tools/), so a new tool can no longer be left out of both without anyone deciding.
//
// What this list does NOT do today: make these tools prompt. `namespacesFor()` below also puts the
// bare server rule `mcp__gateway` into `permissions.allow`, and Claude Code reads a bare server
// rule as "every tool of that server" — so the per-tool entries are redundant and these 23 tools
// are admitted like the named ones. What stands in front of a mutating gateway tool is the
// gateway's own gate (`buildControlPlane` in src/mcp/gateway-server.js) and the handler's checks,
// not this file. Whether the bare rule should go (which would make this list the real prompt
// boundary) and which of these names may then move into GATEWAY_TOOL_NAMES are security decisions
// for the deployment owner; moving a name is never a tidy-up. The value says what is known:
//   "gateway-gated" — has its own entry in the gateway's control-plane gate (authorization and,
//                     where the entry asks for one, a human approval card).
//   "unreviewed"    — never added to the list when it was written; no recorded decision either
//                     way, and no control-plane gate entry (its handler does its own checks).
export const GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED_REASONS = Object.freeze({
  // Read-only workspace browsing (src/mcp/tools/workspace-read.js).
  workspace_list: "unreviewed",
  workspace_read: "unreviewed",
  workspace_search: "unreviewed",
  // A person's own conversations (src/mcp/tools/my-conversations.ts).
  list_my_conversations: "unreviewed",
  read_my_conversation: "unreviewed",
  send_to_my_conversation: "unreviewed",
  mark_my_conversation_done: "unreviewed",
  // Agent-to-agent mail (src/mcp/tools/agent-mail.js).
  send_agent_message: "gateway-gated",
  continue_agent_conversation: "unreviewed",
  // Workspace files leaving the channel (src/mcp/tools/file-sharing.js).
  stage_file_for_composio: "unreviewed",
  create_public_file_link: "gateway-gated",
  list_public_file_links: "unreviewed",
  revoke_public_file_link: "unreviewed",
  // HTTP run API tokens (src/mcp/tools/api-tokens.js).
  create_api_token: "unreviewed",
  list_api_tokens: "unreviewed",
  revoke_api_token: "unreviewed",
  // The product license (src/mcp/tools/license.js).
  get_license_status: "unreviewed",
  set_license_key: "gateway-gated",
  clear_license_key: "gateway-gated",
  // Egress destinations of the channel (src/mcp/tools/egress-hosts.js).
  allow_channel_ssh_host: "gateway-gated",
  allow_channel_private_host: "gateway-gated",
  revoke_channel_private_host: "gateway-gated",
  // Ringing the requester's phone (src/mcp/tools/incoming-calls.ts).
  call_user: "gateway-gated",
});

export const GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED = Object.freeze(Object.keys(GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED_REASONS));

export function gatewayToolRefs() {
  const { namespace } = gatewayRef();
  return GATEWAY_TOOL_NAMES.map((name) => `${namespace}__${name}`);
}

// `allowed` is the channel's picked MCP servers — self-contained objects from discovery:
// { name, namespace, match }. The tool namespaces to allow (always includes both Composio
// identities + gateway).
// (Slack capabilities beyond the gateway's own bot-token tools come from the Slack toolkit inside
// the selected `mcp__composio-user` or `mcp__composio-agent` namespace — not a hosted Slack MCP.)
export function namespacesFor(allowed = []) {
  const out = new Set([composioUserRef().namespace, composioRef().namespace, makeToolboxRef().namespace, gatewayRef().namespace]);
  for (const a of allowed) if (a?.namespace) out.add(a.namespace);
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
