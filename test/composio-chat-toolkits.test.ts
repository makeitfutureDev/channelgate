// The Composio membership approval as ONE rule over a table of chat toolkits
// (src/mcp/composio-chat-toolkits.ts): the Slack toolkit as it has always been, and the Microsoft
// Teams and Google Chat toolkits under the same rule.
//
// The Teams and Google Chat tool names and argument names below are not made up. They were read
// from Composio's catalog on 2026-12-05 (toolkits `microsoft_teams` and `google_chat`). A name
// marked "not in the catalog" exists only to show that matching is by pattern.
//
// Both harnesses reach this gate the same way: Claude Code and Codex each speak MCP to the daemon,
// so what arrives is one `tools/call` request whose shape is the model's, not the harness's. The
// shapes a model produces are a direct tool call, a batch through the meta executor, and a batch
// whose `tools` is a JSON string; all three are driven here, as is the script relay.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { CHAT_TOOLKITS, membershipToolkit, membershipPreview } = await import("../src/mcp/composio-chat-toolkits.ts");
const { composioApprovalDetails, composioApprovalRequest, composioRefusalText, withComposioApproval } = await import("../src/mcp/composio-approval.js");
const { createComposioExecHandler } = await import("../src/mcp/composio-exec.js");

type Args = Record<string, unknown>;
type Call = { name: string; arguments: Args };
const IDENTITIES = ["composio-user", "composio-agent"];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const rowOf = (toolkit: string) => CHAT_TOOLKITS.find((row) => row.toolkit === toolkit)!;
const refusalOf = (run: () => unknown): string => {
  try { run(); } catch (error) { return String((error as { publicReason?: string }).publicReason || ""); }
  return "";
};

// ── The catalog, as read ───────────────────────────────────────────────────────────────────────
// Every action that lets an account into a place, with arguments in the shape its schema asks for.
// (The Slack names are the ones the existing Slack tests use; Slack is compared with its own
// earlier code further down, not with a list.)
const MEMBERSHIP: Record<string, Record<string, Args>> = {
  slack: {
    SLACK_INVITE_USERS_TO_A_SLACK_CHANNEL: { channel: "C_TARGET", users: "U_GUEST" },
    SLACK_JOIN_AN_EXISTING_CONVERSATION: { channel: "C_TARGET" },
    SLACK_CREATE_CHANNEL: { name: "project-x" },
  },
  microsoft_teams: {
    MICROSOFT_TEAMS_ADD_TEAM_MEMBER: { team_id: "TEAM-1", user_id: "guest@example.com", roles: ["owner"] },
    MICROSOFT_TEAMS_ADD_TEAM_MEMBERS_BULK: { team_id: "TEAM-1", values: [{ "user@odata.bind": "https://graph.microsoft.com/v1.0/users/guest-1", roles: [] }] },
    MICROSOFT_TEAMS_ADD_CHAT_MEMBER: { chat_id: "19:chat@thread.v2", user_id: "guest@example.com", visible_history_start_date_time: "2021-01-01T00:00:00Z" },
    MICROSOFT_TEAMS_ADD_MEMBER_TO_CHANNEL: { team_id: "TEAM-1", channel_id: "19:channel@thread.tacv2", user_id: "guest@example.com" },
    MICROSOFT_TEAMS_TEAMS_CREATE_CHAT: { chatType: "group", topic: "Project X", members: [{ userOdataBind: "https://graph.microsoft.com/v1.0/users/me", roles: ["owner"] }, { userOdataBind: "https://graph.microsoft.com/v1.0/users/guest-1", roles: ["guest"] }] },
    MICROSOFT_TEAMS_CREATE_CHANNEL: { team_id: "TEAM-1", name: "Private plans", membership_type: "private", members: "[{\"@odata.type\": \"#microsoft.graph.aadUserConversationMember\", \"user@odata.bind\": \"https://graph.microsoft.com/v1.0/users('guest-1')\", \"roles\": [\"owner\"]}]" },
    MICROSOFT_TEAMS_CREATE_GROUP_TEAM_CHANNEL: { group_id: "GROUP-1", display_name: "Plans", membership_type: "standard" },
    MICROSOFT_TEAMS_CREATE_TEAM: { displayName: "Project X", visibility: "private", members: [{ user_odata_bind: "https://graph.microsoft.com/v1.0/users('guest-1')", roles: ["owner"], odata_type: "#microsoft.graph.aadUserConversationMember" }] },
    MICROSOFT_TEAMS_CREATE_TEAM_FROM_GROUP: { group_id: "GROUP-1" },
    MICROSOFT_TEAMS_CLONE_TEAM: { team_id: "TEAM-1", displayName: "Project X copy", mailNickname: "projectxcopy", partsToClone: "apps,tabs,settings,channels,members", visibility: "private" },
  },
  google_chat: {
    GOOGLE_CHAT_CREATE_MEMBER: { parent: "spaces/TARGET", member: { name: "users/123", type: "HUMAN" }, useAdminAccess: true },
    GOOGLE_CHAT_SET_UP_SPACE: { spaceType: "GROUP_CHAT", memberships: [{ member: { name: "users/123", type: "HUMAN" } }, { member: { name: "users/456", type: "HUMAN" } }] },
    GOOGLE_CHAT_CREATE_SPACE: { spaceType: "SPACE", displayName: "Project X" },
  },
};
// Reads of the same toolkits: never asked about.
const READS: Record<string, string[]> = {
  slack: ["SLACK_FIND_CHANNELS", "SLACK_FETCH_MESSAGE_THREAD_FROM_A_CONVERSATION"],
  microsoft_teams: ["MICROSOFT_TEAMS_LIST_TEAM_MEMBERS", "MICROSOFT_TEAMS_LIST_CHANNEL_MEMBERS", "MICROSOFT_TEAMS_GET_TEAM_MEMBER", "MICROSOFT_TEAMS_CHATS_GET_ALL_CHATS",
    "MICROSOFT_TEAMS_TEAMS_LIST", "MICROSOFT_TEAMS_TEAMS_LIST_CHANNELS", "MICROSOFT_TEAMS_TEAMS_LIST_CHANNEL_MESSAGES", "MICROSOFT_TEAMS_LIST_USERS", "MICROSOFT_TEAMS_SEARCH_MESSAGES",
    "MICROSOFT_TEAMS_GET_MY_PROFILE", "MICROSOFT_TEAMS_GET_TEAM_OPERATION", "MICROSOFT_TEAMS_GET_CHANNEL_MESSAGE_REPLY", "MICROSOFT_TEAMS_GET_ONLINE_MEETING",
    "MICROSOFT_TEAMS_LIST_ONLINE_MEETINGS", "MICROSOFT_TEAMS_LIST_MEETING_TRANSCRIPTS", "MICROSOFT_TEAMS_LIST_MEETING_RECORDINGS"],
  google_chat: ["GOOGLE_CHAT_LIST_SPACES", "GOOGLE_CHAT_GET_SPACE", "GOOGLE_CHAT_SEARCH_SPACES", "GOOGLE_CHAT_LIST_MEMBERS", "GOOGLE_CHAT_GET_MEMBER"],
};
// Writes that let nobody in: posting, meetings, and (as on Slack) removals and role changes.
const WRITES: Record<string, string[]> = {
  slack: ["SLACK_SENDS_A_MESSAGE_TO_A_SLACK_CHANNEL", "SLACK_REMOVE_A_USER_FROM_A_CONVERSATION", "SLACK_LEAVE_A_CONVERSATION"],
  microsoft_teams: ["MICROSOFT_TEAMS_TEAMS_POST_CHAT_MESSAGE", "MICROSOFT_TEAMS_TEAMS_POST_CHANNEL_MESSAGE", "MICROSOFT_TEAMS_POST_MESSAGE_REPLY", "MICROSOFT_TEAMS_CREATE_MEETING",
    "MICROSOFT_TEAMS_CREATE_USER_ONLINE_MEETING", "MICROSOFT_TEAMS_UPDATE_ONLINE_MEETING", "MICROSOFT_TEAMS_REMOVE_TEAM_MEMBER", "MICROSOFT_TEAMS_REMOVE_TEAM_MEMBERS"],
  google_chat: ["GOOGLE_CHAT_CREATE_MESSAGE", "GOOGLE_CHAT_UPDATE_SPACE", "GOOGLE_CHAT_DELETE_SPACE", "GOOGLE_CHAT_DELETE_MEMBER", "GOOGLE_CHAT_UPDATE_MEMBER"],
};
const TOOLKITS = Object.keys(MEMBERSHIP);
const batch = (...tools: Array<{ tool_slug: string; arguments: Args; account?: string }>): Call => ({ name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools } });

// ── The table ──────────────────────────────────────────────────────────────────────────────────

test("the table has one row per chat toolkit and each row carries the whole rule's wording", () => {
  assert.deepEqual(CHAT_TOOLKITS.map((row) => row.toolkit), ["slack", "microsoft_teams", "google_chat"]);
  for (const row of CHAT_TOOLKITS) {
    for (const word of [row.label, row.subject, row.place, row.fieldWords]) assert.ok(word.length > 3, `${row.toolkit}: ${word}`);
    assert.ok(row.membership.length >= 2 && row.fields.includes("account") && row.fields.includes("connected_account_id"), row.toolkit);
  }
  assert.ok(Object.isFrozen(CHAT_TOOLKITS));
});

test("every catalogued membership action is its toolkit's row; no read or other write is any row", () => {
  for (const toolkit of TOOLKITS) {
    for (const name of Object.keys(MEMBERSHIP[toolkit])) assert.equal(membershipToolkit(name)?.toolkit, toolkit, name);
    for (const name of [...READS[toolkit], ...WRITES[toolkit]]) assert.equal(membershipToolkit(name), null, name);
  }
});

test("matching is by pattern, so a renamed or new action of the same kind is still asked about", () => {
  // None of these is in the catalog today.
  const invented: Record<string, string> = {
    MICROSOFT_TEAMS_INVITE_GUEST_TO_TEAM: "microsoft_teams", MICROSOFT_TEAMS_JOIN_TEAM: "microsoft_teams", MICROSOFT_TEAMS_TEAMS_ADD_USER_TO_PRIVATE_CHANNEL: "microsoft_teams",
    MICROSOFT_TEAMS_OPEN_CHAT_WITH_USER: "microsoft_teams", GOOGLE_CHAT_JOIN_SPACE: "google_chat", GOOGLE_CHAT_ADD_MEMBER_TO_SPACE: "google_chat",
    GOOGLE_CHAT_ACCEPT_INVITATION: "google_chat", GOOGLECHAT_CREATE_MEMBER: "google_chat", GOOGLECHAT_SETUP_SPACE: "google_chat",
  };
  for (const [name, toolkit] of Object.entries(invented)) assert.equal(membershipToolkit(name)?.toolkit, toolkit, name);
  // A chat toolkit's verbs in some other app's name are not this rule's business.
  for (const name of ["GITHUB_ADD_MEMBER_TO_TEAM", "NOTION_CREATE_SPACE", "GMAIL_ACCEPT_INVITE", "ZOOM_JOIN_MEETING", "TEAMS_ADD_MEMBER"]) assert.equal(membershipToolkit(name), null, name);
});

// ── Slack is byte-unchanged ────────────────────────────────────────────────────────────────────
// The classifier and the card text exactly as they were before the table (commit 69bb3942),
// kept here as the reference the table's Slack row is compared with.
const legacyNormalize = (name: unknown) => String(name || "").toUpperCase().replace(/[^A-Z0-9]+/g, "_");
const legacyOpaque = (name: string) => /(?:WORKBENCH|REMOTE_BASH|PROXY|EXECUTE_CODE|EXECUTE_SHELL|CUSTOM_API|HTTP_REQUEST|API_REQUEST)/.test(name);
const legacyMembership = (name: string) => (/(?:^|_)SLACK_/.test(name) &&
  (/(?:^|_)(?:JOIN|INVITE|ACCEPT)(?:_|$)/.test(name) ||
    /(?:CREATE.*(?:CHANNEL|CONVERSATION)|(?:CHANNEL|CONVERSATION).*CREATE|ADD.*(?:USER|MEMBER)|OPEN.*CONVERSATION)/.test(name))) ||
  /^(?:ADMIN_)?CONVERSATIONS_(?:JOIN|INVITE|CREATE|ACCEPT)/.test(name);
const LEGACY_META = /COMPOSIO_(?:MULTI_EXECUTE_TOOL|EXECUTE_TOOL|EXECUTE_ACTION|RUN_TOOL)$/;
function legacyDetails(params: any, identity: string): string | null {
  const changes: string[] = [];
  const walk = (name: any, args: any, account: any, depth = 0) => {
    if (depth > 8) throw new Error("connector calls are nested too deeply");
    if (typeof name !== "string" || !name) throw new Error("an action in this call has no tool_slug");
    const key = legacyNormalize(name).slice(0, 120);
    if (legacyMembership(key)) {
      const pick = (value: any): string => {
        if (Array.isArray(value)) return `[${value.map(pick).join(", ")}]`;
        if (typeof value !== "string") throw new Error("a channel membership action's channel, user and account fields must be text or arrays of text");
        if (value.length > 160) throw new Error("a channel membership action's field is longer than 160 characters; split the change into smaller requests");
        return value.replace(/[\x00-\x1f`<>]/g, "");
      };
      const fields = ["channel", "channel_id", "channel_ids", "name", "users", "user", "user_ids", "account", "connected_account_id"]
        .filter((field) => Object.hasOwn(args || {}, field)).map((field) => `${field}=${pick(args[field])}`);
      if (account !== undefined) fields.push(`execution account=${pick(account)}`);
      changes.push(`${key}: ${fields.join("; ") || "connected account; destination unspecified"}`);
    } else if (key === "COMPOSIO_REMOTE_WORKBENCH" || key === "COMPOSIO_REMOTE_BASH_TOOL") {
      return;
    } else if (legacyOpaque(key)) {
      throw new Error(`${key} is disabled on this gateway because its effect cannot be inspected; use a structured app tool through COMPOSIO_MULTI_EXECUTE_TOOL, or COMPOSIO_REMOTE_WORKBENCH`);
    } else if (LEGACY_META.test(key)) {
      if (Array.isArray(args?.tools)) {
        for (const tool of args.tools) walk(tool.tool_slug || tool.slug || tool.name, tool.arguments, tool.account || account, depth + 1);
      } else if (args?.tool_slug || args?.slug || args?.tool_name) {
        walk(args.tool_slug || args.slug || args.tool_name, args.arguments, args.account || account, depth + 1);
      } else {
        throw new Error(`${key} needs \`tools\` as a JSON array of {"tool_slug": ..., "arguments": {...}} objects (got ${args?.tools === undefined ? "no tools" : typeof args.tools === "string" ? "a string that is not a JSON array" : typeof args.tools}); send the array itself, not an encoded string`);
      }
    } else if (/COMPOSIO_.*(?:EXECUTE|RUN_CODE|BASH)/.test(key)) {
      throw new Error(`${key} is not a connector executor this gateway can inspect; use COMPOSIO_MULTI_EXECUTE_TOOL with structured actions`);
    }
  };
  walk(params?.name, params?.arguments, params?.arguments?.account);
  if (!changes.length) return null;
  if (changes.length > 8) throw new Error("split channel membership changes into batches of at most eight");
  const digest = createHash("sha256").update(JSON.stringify(params)).digest("hex");
  const details = `Connection: ${identity}\n${changes.join("\n")}\nExact request: sha256:${digest}\nSharing/posting does not authorize joining a channel. This approval applies once to this request only.`;
  if (details.length > 2400) throw new Error("split channel membership changes so the entire preview fits on the approval card");
  return details;
}
const outcome = (run: () => string | null) => { try { return { details: run() }; } catch (error) { return { refused: (error as Error).message }; } };

test("Slack: which names need the card is unchanged, and no other app's name gained one", () => {
  const verbs = ["JOIN", "INVITE", "ACCEPT", "CREATE", "ADD", "OPEN", "REMOVE", "LEAVE", "KICK", "ARCHIVE", "LIST", "SEND", "FETCH", "RENAME", "SET"];
  const nouns = ["CHANNEL", "CONVERSATION", "USER", "MEMBER", "USERS_TO_A_SLACK_CHANNEL", "AN_EXISTING_CONVERSATION", "SHARED_INVITE", "MESSAGE", "REMINDER", "CANVAS", "DM", "GROUP"];
  const prefixes = ["SLACK_", "SLACK_ADMIN_", "SLACKBOT_", "", "ADMIN_", "GMAIL_", "NOTION_", "DISCORD_", "GITHUB_", "COMPOSIO_SLACK_"];
  const names = ["conversations.join", "conversations.invite", "conversations.create", "conversations.acceptSharedInvite", "admin.conversations.invite", "conversations.kick", "conversations.list",
    "SLACK_ADMIN_CONVERSATIONS_CREATE", "SLACK_CONVERSATIONS_CREATE", "SLACK_OPEN_A_CONVERSATION", "slack-invite-user-to-channel", "Slack Join Channel", "SLACK_JOINED_CHANNELS_LIST", "SLACK_REINVITE"];
  for (const prefix of prefixes) for (const verb of verbs) for (const noun of nouns) names.push(`${prefix}${verb}_${noun}`, `${prefix}${noun}_${verb}`, `${prefix}${verb}S_A_${noun}`);
  let asked = 0;
  for (const name of names) {
    const key = legacyNormalize(name);
    assert.equal(membershipToolkit(key) !== null, legacyMembership(key), name);
    if (membershipToolkit(key)) { asked += 1; assert.equal(membershipToolkit(key)!.toolkit, "slack", name); }
  }
  assert.ok(asked > 100 && asked < names.length - 100, "the corpus exercises both answers");
});

test("Slack: the card text and every refusal are byte for byte what they were", () => {
  const slug = "SLACK_INVITE_USERS_TO_A_SLACK_CHANNEL";
  const item = (args: unknown, account?: string) => ({ tool_slug: slug, arguments: args, ...(account ? { account } : {}) });
  const requests: any[] = [
    { name: slug, arguments: { channel: "C_PRIVATE", users: "U_BOT" } },
    { name: slug, arguments: { channel: "C_SAFE", channel_id: "C_OTHER", channel_ids: ["C1", "C2"], name: "x", users: ["U_A", ["U_B"]], user: "U", user_ids: ["U_A"], account: "one", connected_account_id: "two", text: "never shown" } },
    { name: slug, arguments: {} }, { name: slug }, { name: slug, arguments: "text" }, { name: slug, arguments: ["C1"] },
    { name: slug, arguments: { channel: "C`1<!here>\n*bold*" } },
    { name: slug, arguments: { channel: { id: "C1" } } }, { name: slug, arguments: { users: 7 } }, { name: slug, arguments: { users: [true] } },
    { name: slug, arguments: { users: "U".repeat(160) } }, { name: slug, arguments: { users: "U".repeat(161) } },
    { name: slug, arguments: { channel: "C1", account: 5 } },
    { name: "conversations.join", arguments: { channel: "C9" } },
    { name: "SLACK_CREATE_CHANNEL", arguments: { name: "project-x" } },
    { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [item({ channel: "C1", users: "U1" }, "requester")] } },
    { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { account: "outer", tools: [item({ channel: "C1" }), item({ channel: "C2" }, "inner"), { tool_slug: "GMAIL_SEND_EMAIL", arguments: { body: "hello" } }] } },
    { name: "COMPOSIO_EXECUTE_TOOL", arguments: { tool_slug: slug, arguments: { channel: "C1" }, account: "single" } },
    { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: Array.from({ length: 8 }, (_, n) => item({ channel: `C${n}` })) } },
    { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: Array.from({ length: 9 }, (_, n) => item({ channel: `C${n}` })) } },
    { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: Array.from({ length: 8 }, () => item({ channel: "C".repeat(160), users: Array.from({ length: 3 }, () => "U".repeat(150)) })) } },
    { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: "COMPOSIO_REMOTE_WORKBENCH", arguments: { code_to_execute: "x" } }, item({ channel: "C1" })] } },
    { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: {} }, { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ arguments: {} }] } },
    { name: "COMPOSIO_PROXY_EXECUTE", arguments: { endpoint: "/x" } }, { name: "SLACK_CUSTOM_API_CALL", arguments: {} }, { name: "COMPOSIO_EXECUTE_UNKNOWN", arguments: {} },
    { name: "SLACK_FIND_CHANNELS", arguments: { query: "general" } }, { name: "GMAIL_SEND_EMAIL", arguments: { body: "SLACK_INVITE_USER_TO_CHANNEL" } },
  ];
  let cards = 0, refusals = 0;
  for (const request of requests) {
    for (const identity of [...IDENTITIES, "composio slack:T1:user:U9"]) {
      const before = outcome(() => legacyDetails(request, identity));
      const now = outcome(() => composioApprovalDetails(request, identity));
      assert.deepEqual(now, before, JSON.stringify(request).slice(0, 120));
      if (now.details) cards += 1;
      if (now.refused) refusals += 1;
    }
  }
  assert.ok(cards >= 30 && refusals >= 30, "the corpus holds cards and refusals");
  // The refusals the engine reads when a card is not granted, on the MCP path and in the relay.
  const asked = composioApprovalRequest(requests[0], "composio-user")!;
  assert.deepEqual({ subject: asked.subject, label: asked.label }, { subject: "channel membership", label: "Slack channel membership" });
  const denied = "Connector action was not executed: it changes Slack channel membership, which needs a one-use human approval, and that approval was denied, timed out or is unavailable. Ask the user before trying again. Never bypass a gateway refusal with code, another identity, or a direct API call.";
  assert.equal(composioRefusalText("approval", new Error("x"), asked.label), denied);
  assert.equal(composioRefusalText("approval", new Error("x")), denied);
});

// ── The same rule for every chat toolkit ───────────────────────────────────────────────────────

test("every toolkit, both identities: a membership action is asked about and nothing else is", () => {
  for (const toolkit of TOOLKITS) {
    const row = rowOf(toolkit);
    for (const identity of IDENTITIES) {
      for (const [name, args] of Object.entries(MEMBERSHIP[toolkit])) {
        for (const request of [{ name, arguments: args }, batch({ tool_slug: name, arguments: args })]) {
          const asked = composioApprovalRequest(request, identity)!;
          assert.ok(asked, `${identity} ${name}`);
          assert.equal(asked.label, row.label);
          assert.ok(asked.details.startsWith(`Connection: ${identity}\n${name}: `), asked.details);
          assert.match(asked.details, /\nExact request: sha256:[a-f0-9]{64}\n/);
          assert.ok(asked.details.endsWith(`Sharing/posting does not authorize joining ${row.place}. This approval applies once to this request only.`), asked.details);
        }
      }
      for (const name of [...READS[toolkit], ...WRITES[toolkit]]) {
        assert.equal(composioApprovalRequest({ name, arguments: { text: Object.keys(MEMBERSHIP[toolkit])[0] } }, identity), null, `${identity} ${name}`);
        assert.equal(composioApprovalRequest(batch({ tool_slug: name, arguments: {} }), identity), null, `${identity} ${name} (batched)`);
      }
    }
  }
});

test("the rule asks nobody's membership: a conversation of this gateway, another one and one it cannot see are all asked about", () => {
  // The run's own conversation (its people are members), a different one, and a workspace, tenant
  // or space this gateway is not connected to. Nothing is looked up for any of them: the card is
  // the decision, as it is for a Slack channel the gateway has never heard of.
  const targets: Record<string, Array<[string, Call, Call, Call]>> = {
    slack: ["C_SOURCE", "C_ELSEWHERE", "C0FOREIGNWORKSPACE"].map((channel) => [channel,
      { name: "SLACK_INVITE_USERS_TO_A_SLACK_CHANNEL", arguments: { channel, users: "U_GUEST" } },
      { name: "SLACK_FETCH_MESSAGE_THREAD_FROM_A_CONVERSATION", arguments: { channel } },
      { name: "SLACK_SENDS_A_MESSAGE_TO_A_SLACK_CHANNEL", arguments: { channel, text: "hello" } }]),
    microsoft_teams: ["19:source@thread.v2", "19:elsewhere@thread.v2", "19:foreign-tenant@thread.v2"].map((chat_id) => [chat_id,
      { name: "MICROSOFT_TEAMS_ADD_CHAT_MEMBER", arguments: { chat_id, user_id: "guest@example.com" } },
      { name: "MICROSOFT_TEAMS_CHATS_GET_ALL_CHATS", arguments: { filter: `id eq '${chat_id}'` } },
      { name: "MICROSOFT_TEAMS_TEAMS_POST_CHAT_MESSAGE", arguments: { chat_id, content: "hello" } }]),
    google_chat: ["spaces/SOURCE", "spaces/ELSEWHERE", "spaces/FOREIGNDOMAIN"].map((parent) => [parent,
      { name: "GOOGLE_CHAT_CREATE_MEMBER", arguments: { parent, member: { name: "users/123", type: "HUMAN" } } },
      { name: "GOOGLE_CHAT_LIST_MEMBERS", arguments: { parent } },
      { name: "GOOGLE_CHAT_CREATE_MESSAGE", arguments: { parent, text: "hello" } }]),
  };
  for (const toolkit of TOOLKITS) {
    for (const [target, change, read, write] of targets[toolkit]) {
      for (const identity of IDENTITIES) {
        assert.ok(composioApprovalRequest(change, identity)!.details.includes(target), `${identity} ${toolkit} ${target}`);
        assert.equal(composioApprovalRequest(read, identity), null);
        assert.equal(composioApprovalRequest(write, identity), null);
      }
    }
  }
});

test("the card shows where, who and with what rights, in the toolkit's own argument names", () => {
  const teams = (name: string) => composioApprovalDetails({ name, arguments: MEMBERSHIP.microsoft_teams[name] }, "composio-user")!.split("\n")[1];
  assert.equal(teams("MICROSOFT_TEAMS_ADD_TEAM_MEMBER"), "MICROSOFT_TEAMS_ADD_TEAM_MEMBER: team_id=TEAM-1; user_id=guest@example.com; roles=[owner]");
  assert.equal(teams("MICROSOFT_TEAMS_ADD_MEMBER_TO_CHANNEL"), "MICROSOFT_TEAMS_ADD_MEMBER_TO_CHANNEL: team_id=TEAM-1; channel_id=19:channel@thread.tacv2; user_id=guest@example.com");
  assert.equal(teams("MICROSOFT_TEAMS_ADD_CHAT_MEMBER"), "MICROSOFT_TEAMS_ADD_CHAT_MEMBER: chat_id=19:chat@thread.v2; user_id=guest@example.com");
  assert.equal(teams("MICROSOFT_TEAMS_ADD_TEAM_MEMBERS_BULK"), "MICROSOFT_TEAMS_ADD_TEAM_MEMBERS_BULK: team_id=TEAM-1; values=[{\"user@odata.bind\":\"https://graph.microsoft.com/v1.0/users/guest-1\",\"roles\":[]}]");
  assert.equal(teams("MICROSOFT_TEAMS_TEAMS_CREATE_CHAT"), "MICROSOFT_TEAMS_TEAMS_CREATE_CHAT: topic=Project X; chatType=group; members=[{\"userOdataBind\":\"https://graph.microsoft.com/v1.0/users/me\",\"roles\":[\"owner\"]},{\"userOdataBind\":\"https://graph.microsoft.com/v1.0/users/guest-1\",\"roles\":[\"guest\"]}]");
  // The toolkit takes this one's members as JSON text: the text itself is shown, not a reading of it.
  assert.equal(teams("MICROSOFT_TEAMS_CREATE_CHANNEL"), `MICROSOFT_TEAMS_CREATE_CHANNEL: team_id=TEAM-1; name=Private plans; membership_type=private; members=${MEMBERSHIP.microsoft_teams.MICROSOFT_TEAMS_CREATE_CHANNEL.members}`);
  assert.equal(teams("MICROSOFT_TEAMS_CREATE_TEAM_FROM_GROUP"), "MICROSOFT_TEAMS_CREATE_TEAM_FROM_GROUP: group_id=GROUP-1");
  // A clone copies the source team's members unless partsToClone leaves them out: asked either way.
  assert.equal(teams("MICROSOFT_TEAMS_CLONE_TEAM"), "MICROSOFT_TEAMS_CLONE_TEAM: team_id=TEAM-1; displayName=Project X copy; mailNickname=projectxcopy; partsToClone=apps,tabs,settings,channels,members; visibility=private");
  assert.equal(composioApprovalDetails({ name: "MICROSOFT_TEAMS_CLONE_TEAM", arguments: { team_id: "TEAM-1", displayName: "x", mailNickname: "x" } }, "composio-agent")!.split("\n")[1],
    "MICROSOFT_TEAMS_CLONE_TEAM: team_id=TEAM-1; displayName=x; mailNickname=x");
  const chat = (name: string, args = MEMBERSHIP.google_chat[name]) => composioApprovalDetails({ name, arguments: args }, "composio-agent")!.split("\n")[1];
  assert.equal(chat("GOOGLE_CHAT_CREATE_MEMBER"), "GOOGLE_CHAT_CREATE_MEMBER: parent=spaces/TARGET; member={\"name\":\"users/123\",\"type\":\"HUMAN\"}; useAdminAccess=true");
  assert.equal(chat("GOOGLE_CHAT_CREATE_MEMBER", { parent: "spaces/TARGET", groupMember: { name: "groups/all-staff" } }), "GOOGLE_CHAT_CREATE_MEMBER: parent=spaces/TARGET; groupMember={\"name\":\"groups/all-staff\"}");
  assert.equal(chat("GOOGLE_CHAT_SET_UP_SPACE"), "GOOGLE_CHAT_SET_UP_SPACE: spaceType=GROUP_CHAT; memberships=[{\"member\":{\"name\":\"users/123\",\"type\":\"HUMAN\"}},{\"member\":{\"name\":\"users/456\",\"type\":\"HUMAN\"}}]");
  assert.equal(chat("GOOGLE_CHAT_SET_UP_SPACE", { spaceType: "DIRECT_MESSAGE", singleUserBotDm: true }), "GOOGLE_CHAT_SET_UP_SPACE: spaceType=DIRECT_MESSAGE; singleUserBotDm=true");
  assert.equal(chat("GOOGLE_CHAT_CREATE_SPACE"), "GOOGLE_CHAT_CREATE_SPACE: displayName=Project X; spaceType=SPACE");
  // Nothing that names a place: said so, as for Slack. The account a batch item runs as is named.
  assert.equal(chat("GOOGLE_CHAT_CREATE_SPACE", { requestId: "r-1", description: "never shown" }), "GOOGLE_CHAT_CREATE_SPACE: connected account; destination unspecified");
  const viaAccount = composioApprovalDetails(batch({ tool_slug: "MICROSOFT_TEAMS_ADD_TEAM_MEMBER", account: "work-tenant", arguments: { team_id: "TEAM-1", user_id: "u@example.com" } }), "composio-user")!;
  assert.match(viaAccount, /MICROSOFT_TEAMS_ADD_TEAM_MEMBER: team_id=TEAM-1; user_id=u@example\.com; execution account=work-tenant\n/);
  // Text that could forge a line, a mention or code on a card never reaches it.
  assert.equal(chat("GOOGLE_CHAT_CREATE_SPACE", { displayName: "x\n`rm`<users/all>" }), "GOOGLE_CHAT_CREATE_SPACE: displayName=xrmusers/all");
  assert.equal(membershipPreview(rowOf("google_chat"), { member: { name: "users/1\n<users/all>" } }, undefined), "member={\"name\":\"users/1\\nusers/all\"}");
});

test("a value the card cannot show faithfully refuses the call, with the reason", () => {
  const teams = (args: Args) => refusalOf(() => composioApprovalDetails({ name: "MICROSOFT_TEAMS_ADD_TEAM_MEMBER", arguments: args }, "composio-user"));
  assert.equal(teams({ team_id: { id: "TEAM-1" } }), "a Microsoft Teams membership action's team, channel, chat, user and account fields must be text or arrays of text");
  assert.equal(teams({ team_id: "T".repeat(161) }), "a Microsoft Teams membership action's field is longer than 160 characters; split the change into smaller requests");
  assert.equal(teams({ team_id: "TEAM-1", values: "x".repeat(1601) }), "a Microsoft Teams membership action's values is longer than 1600 characters; add fewer members in one request");
  assert.equal(teams({ team_id: "TEAM-1", members: Array.from({ length: 40 }, (_, n) => ({ userOdataBind: `https://graph.microsoft.com/v1.0/users/guest-${n}`, roles: ["guest"] })) }),
    "a Microsoft Teams membership action's members is longer than 1600 characters; add fewer members in one request");
  const chat = (args: Args) => refusalOf(() => composioApprovalDetails({ name: "GOOGLE_CHAT_CREATE_MEMBER", arguments: args }, "composio-agent"));
  assert.equal(chat({ parent: ["spaces/A", 7] }), "a Google Chat membership action's space, name and account fields must be text or arrays of text");
  assert.equal(chat({ parent: "spaces/A", useAdminAccess: "true" }), "a Google Chat membership action's useAdminAccess must be true or false");
  assert.equal(chat({ parent: "spaces/A", member: undefined }), "a Google Chat membership action's member must be member entries or their JSON text");
  // The batch and card bounds name what is being changed, every toolkit of a mixed batch included.
  const many = (count: number, ...slugs: string[]) => batch(...Array.from({ length: count }, (_, n) => ({ tool_slug: slugs[n % slugs.length], arguments: { team_id: `T${n}`, parent: `spaces/${n}`, channel: `C${n}` } })));
  assert.equal(refusalOf(() => composioApprovalDetails(many(9, "MICROSOFT_TEAMS_ADD_TEAM_MEMBER"), "composio-user")), "split Microsoft Teams membership changes into batches of at most eight");
  assert.equal(refusalOf(() => composioApprovalDetails(many(9, "SLACK_INVITE_USER_TO_CHANNEL", "MICROSOFT_TEAMS_ADD_TEAM_MEMBER", "GOOGLE_CHAT_CREATE_MEMBER"), "composio-user")),
    "split channel membership, Microsoft Teams membership and Google Chat membership changes into batches of at most eight");
  const wide = batch(...Array.from({ length: 2 }, () => ({ tool_slug: "GOOGLE_CHAT_SET_UP_SPACE", arguments: { spaceType: "SPACE", memberships: "m".repeat(1500) } })));
  assert.equal(refusalOf(() => composioApprovalDetails(wide, "composio-agent")), "split Google Chat membership changes so the entire preview fits on the approval card");
});

test("one batch across chat toolkits is one card that names every toolkit it changes", () => {
  const mixed = batch(
    { tool_slug: "SLACK_INVITE_USERS_TO_A_SLACK_CHANNEL", arguments: { channel: "C_PRIVATE", users: "U_BOT" } },
    { tool_slug: "GMAIL_SEND_EMAIL", arguments: { body: "not on the card" } },
    { tool_slug: "MICROSOFT_TEAMS_ADD_CHAT_MEMBER", arguments: { chat_id: "19:chat@thread.v2", user_id: "guest@example.com" } },
    { tool_slug: "GOOGLE_CHAT_CREATE_MEMBER", arguments: { parent: "spaces/TARGET", member: { name: "users/123" } } },
  );
  const asked = composioApprovalRequest(mixed, "composio-user")!;
  assert.equal(asked.details.split("\n").length, 6);
  assert.doesNotMatch(asked.details, /GMAIL|not on the card/);
  assert.match(asked.details, /joining a channel, a team, channel or chat or a space\. This approval applies once/);
  assert.equal(asked.label, "Slack channel membership, Microsoft Teams membership and Google Chat membership");
  assert.match(composioRefusalText("approval", new Error("x"), asked.label), /it changes Slack channel membership, Microsoft Teams membership and Google Chat membership, which needs a one-use human approval/);
});

// ── Through the transport both harnesses' MCP connections pass ─────────────────────────────────

const claims = { channelId: "C_SOURCE", slug: "source", authorId: "U_AUTHOR", threadKey: "1.000" };
async function fixture(t: { after: (fn: () => void) => void }, { identity = "composio-user", decide = async (): Promise<unknown> => ({ allow: false }), authorize = () => claims } = {}) {
  const calls: Call[] = [], cards: any[] = [];
  const server = new Server({ name: "upstream", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(CallToolRequestSchema, (request) => {
    calls.push(request.params as Call);
    return { content: [{ type: "text", text: "executed" }] };
  });
  const [engineSide, serverSide] = InMemoryTransport.createLinkedPair();
  const guarded = withComposioApproval(serverSide, { identity, authorize, requestApproval: async (body: unknown) => { cards.push(body); return decide(); } });
  await server.connect(guarded as never);
  const client = new Client({ name: "engine", version: "1" }, { capabilities: {} });
  await client.connect(engineSide);
  t.after(() => { void client.close(); void server.close(); });
  const call = async (request: Call) => {
    const result = await client.callTool(request) as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: result.isError === true, text: result.content[0].text };
  };
  return { call, calls, cards };
}

for (const toolkit of ["microsoft_teams", "google_chat"]) {
  const row = rowOf(toolkit);
  const [slug, args] = Object.entries(MEMBERSHIP[toolkit])[0];
  for (const identity of IDENTITIES) {
    test(`${toolkit} through ${identity}: nothing reaches the connector before a click; deny, timeout and a failed card fail closed`, async (t) => {
      const shapes: Call[] = [
        { name: slug, arguments: args },
        batch({ tool_slug: slug, arguments: args }),
        { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: JSON.stringify([{ tool_slug: slug, arguments: args }]) } },
        { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: slug, arguments: JSON.stringify(args) }] } },
      ];
      for (const request of shapes) {
        let decide: (value: unknown) => void = () => {};
        const f = await fixture(t, { identity, decide: () => new Promise((resolve) => { decide = resolve; }) });
        const pending = f.call(request);
        await tick();
        assert.equal(f.calls.length, 0, "not forwarded while the card waits");
        assert.equal(f.cards.length, 1);
        assert.deepEqual({ approvalType: f.cards[0].approvalType, channelId: f.cards[0].channelId, slug: f.cards[0].slug, authorId: f.cards[0].authorId, threadKey: f.cards[0].threadKey,
          toolName: f.cards[0].toolName, approveText: f.cards[0].approveText, denyText: f.cards[0].denyText },
        { approvalType: "agent", channelId: "C_SOURCE", slug: "source", authorId: "U_AUTHOR", threadKey: "1.000", toolName: "Approve connector access change", approveText: "Approve once", denyText: "Deny" });
        assert.ok(f.cards[0].toolInput.details.startsWith(`Connection: ${identity}\n${slug}: `));
        // Reads and posts of the same toolkit go on while the card waits.
        assert.equal((await f.call({ name: READS[toolkit][0], arguments: {} })).text, "executed");
        assert.equal((await f.call({ name: WRITES[toolkit][0], arguments: { text: "hello" } })).text, "executed");
        decide({ allow: false });
        const refused = await pending;
        assert.equal(refused.isError, true);
        assert.match(refused.text, new RegExp(`it changes ${row.label}, which needs a one-use human approval, and that approval was denied, timed out or is unavailable`));
        assert.equal(f.calls.length, 2);
        assert.equal(f.cards.length, 1, "a read or a post never asks");
      }
      for (const decision of [undefined, { pending: true }, { allow: false, reason: "approval timed out (no one clicked)" }, { allow: false, reason: "gateway can't reach Microsoft Teams to ask for approval" }]) {
        const f = await fixture(t, { identity, decide: async () => decision });
        assert.equal((await f.call(shapes[0])).isError, true);
        assert.equal(f.calls.length, 0);
      }
      const broken = await fixture(t, { identity, decide: async () => { throw new Error("card transport said secret-detail"); } });
      const failed = await broken.call(shapes[1]);
      assert.equal(failed.isError, true);
      assert.doesNotMatch(failed.text, /secret-detail/);
      assert.equal(broken.calls.length, 0);
    });

    test(`${toolkit} through ${identity}: an approval forwards the exact request once, and the next one asks again`, async (t) => {
      const f = await fixture(t, { identity, decide: async () => ({ allow: true }) });
      const request = batch({ tool_slug: slug, arguments: args }, { tool_slug: READS[toolkit][0], arguments: {} });
      for (let n = 0; n < 2; n += 1) assert.equal((await f.call(request)).text, "executed");
      assert.deepEqual(f.calls, [request, request]);
      assert.equal(f.cards.length, 2);
      // A click is not reusable authority: a run that ended while the card waited is refused.
      let valid = true, decide: (value: unknown) => void = () => {};
      const revoked = await fixture(t, { identity, authorize: () => { if (!valid) throw new Error("revoked"); return claims; }, decide: () => new Promise((resolve) => { decide = resolve; }) });
      const pending = revoked.call(request);
      await tick();
      valid = false;
      decide({ allow: true });
      const late = await pending;
      assert.equal(late.isError, true);
      assert.match(late.text, /authority is no longer valid/);
      assert.equal(revoked.calls.length, 0);
    });
  }

  test(`${toolkit}: Workbench and Remote Bash stay admitted, but do not carry a membership action past the card`, async (t) => {
    const f = await fixture(t);
    const workbench = { tool_slug: "COMPOSIO_REMOTE_WORKBENCH", arguments: { code_to_execute: "print(1)" } };
    assert.equal((await f.call(batch(workbench))).text, "executed");
    assert.equal(f.cards.length, 0);
    assert.equal((await f.call(batch(workbench, { tool_slug: slug, arguments: args }))).isError, true);
    assert.equal(f.cards.length, 1);
    assert.equal(f.calls.length, 1);
  });
}

// ── The script relay (SDK mode) ────────────────────────────────────────────────────────────────

const USER_ID = "msteams:TENANT:user:29:author", AGENT_ID = "msteams:TENANT:channel:19:source";
function relay({ approval = { allow: false } as unknown } = {}) {
  const executed: Array<{ slug: string; body: any }> = [], cards: any[] = [];
  const toolkits: Record<string, string> = { MICROSOFT_TEAMS_ADD_TEAM_MEMBER: "microsoft_teams", MICROSOFT_TEAMS_LIST_TEAM_MEMBERS: "microsoft_teams", MICROSOFT_TEAMS_TEAMS_POST_CHAT_MESSAGE: "microsoft_teams",
    GOOGLE_CHAT_CREATE_MEMBER: "google_chat", GOOGLE_CHAT_LIST_MEMBERS: "google_chat", GOOGLE_CHAT_CREATE_MESSAGE: "google_chat", SLACK_JOIN_CONVERSATION: "slack" };
  const sdk = {
    tools: {
      async getRawComposioToolBySlug(slug: string) { if (!toolkits[slug]) throw new Error("not found"); return { slug, name: slug, toolkit: { slug: toolkits[slug] } }; },
      async execute(slug: string, body: unknown) { executed.push({ slug, body }); return { successful: true, data: { ok: slug }, error: null }; },
    },
    connectedAccounts: {
      async list(query: { userIds: string[]; toolkitSlugs?: string[] }) {
        return { items: query.userIds.flatMap((userId) => (query.toolkitSlugs || []).map((toolkit) => ({ id: `ca_${toolkit}`, status: "ACTIVE", toolkit: { slug: toolkit }, user_id: userId }))), nextCursor: null };
      },
    },
  };
  const handle = createComposioExecHandler({
    verify: () => ({ ok: true, claims: { channelId: "teams:19:source@thread.v2", slug: "source", authorId: "29:author", threadKey: "1700000000000", principalTrusted: true,
      composioSessions: [{ kind: "user", url: "https://backend.composio.dev/u/mcp", id: USER_ID }, { kind: "channel", url: "https://backend.composio.dev/c/mcp", id: AGENT_ID }] } }),
    client: () => sdk,
    requestApproval: async (body: unknown) => { cards.push(body); return approval; },
    mode: () => "sdk", policy: () => ({ allowedApps: null }), entitlement: () => {},
    loadMeta: async () => ({ adminMode: false }), loadIsAdmin: async () => false, otherPersonActive: () => false, log: () => {},
  } as never);
  return { handle: handle as (request: unknown) => Promise<any>, executed, cards };
}

test("the script relay asks the same card for a Teams or Google Chat membership action, through either identity", async () => {
  const actions: Array<[string, Args, string, string, string]> = [
    ["MICROSOFT_TEAMS_ADD_TEAM_MEMBER", { team_id: "TEAM-1", user_id: "guest@example.com" }, "Microsoft Teams membership", "MICROSOFT_TEAMS_LIST_TEAM_MEMBERS", "MICROSOFT_TEAMS_TEAMS_POST_CHAT_MESSAGE"],
    ["GOOGLE_CHAT_CREATE_MEMBER", { parent: "spaces/TARGET", member: { name: "users/123" } }, "Google Chat membership", "GOOGLE_CHAT_LIST_MEMBERS", "GOOGLE_CHAT_CREATE_MESSAGE"],
  ];
  for (const [tool, args, subject, read, write] of actions) {
    for (const identity of ["user", "agent"]) {
      const denied = relay();
      await assert.rejects(denied.handle({ op: "execute", identity, tool, arguments: args }), new RegExp(`Not executed: ${subject} changes need a one-use human approval, which was not granted\\.`));
      assert.equal(denied.executed.length, 0);
      assert.equal(denied.cards.length, 1);
      assert.deepEqual({ approvalType: denied.cards[0].approvalType, channelId: denied.cards[0].channelId, threadKey: denied.cards[0].threadKey, toolName: denied.cards[0].toolName },
        { approvalType: "agent", channelId: "teams:19:source@thread.v2", threadKey: "1700000000000", toolName: "Approve connector access change" });
      assert.ok(denied.cards[0].toolInput.details.startsWith(`Connection: composio-${identity}\n${tool}: `));
      // Reads and posts run without a card.
      assert.equal((await denied.handle({ op: "execute", identity, tool: read, arguments: {} })).successful, true);
      assert.equal((await denied.handle({ op: "execute", identity, tool: write, arguments: { text: "hello" } })).successful, true);
      assert.equal(denied.cards.length, 1);
      const allowed = relay({ approval: { allow: true } });
      const result = await allowed.handle({ op: "execute", identity, tool, arguments: args });
      assert.equal(result.successful, true);
      assert.deepEqual(allowed.executed.map((call) => [call.slug, call.body.userId, call.body.arguments]), [[tool, identity === "user" ? USER_ID : AGENT_ID, args]]);
      // A card nobody could be shown is a refusal, never a pass.
      const unreachable = relay({ approval: { allow: false, reason: "gateway can't reach Microsoft Teams to ask for approval" } });
      await assert.rejects(unreachable.handle({ op: "execute", identity, tool, arguments: args }), /one-use human approval/);
      assert.equal(unreachable.executed.length, 0);
    }
  }
  // Slack's sentence in the relay is the one it always was.
  await assert.rejects(relay().handle({ op: "execute", identity: "user", tool: "SLACK_JOIN_CONVERSATION", arguments: { channel: "C9" } }),
    { message: "Not executed: channel membership changes need a one-use human approval, which was not granted." });
});
