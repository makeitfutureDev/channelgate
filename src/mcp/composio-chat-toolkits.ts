// The chat toolkits whose membership changes need a human decision: ONE table, read by the
// approval transport (composio-approval.js) and, through it, by the script relay
// (composio-exec.js). A row is a Composio TOOLKIT, the connector a call acts through, and never
// the chat system the conversation runs on: a Teams-toolkit call made from a Slack thread is the
// Teams row, and the shared approval engine posts its card in that Slack thread.
//
// The rule is the same for every row. A structured call that lets an account INTO a place (join,
// invite, accept, add a member, create or open a conversation) needs a one-use approval card,
// through either identity. It never asks whether somebody already is a member, so a target the
// gateway cannot see (another workspace, tenant or space) is asked about like any other. Reads,
// posts, removals and role changes are not this rule's business. Nor are directory and group
// toolkits (adding someone to a Microsoft 365 or Google group that backs a team or a space): the
// rule covers the chat toolkits only, and widening it is an owner decision.
//
// Tool names: the Slack patterns are the ones this gateway has always matched. The Microsoft Teams
// and Google Chat names were read from Composio's catalog on 2026-12-05 (toolkits `microsoft_teams`
// and `google_chat`; the slugs are listed in test/composio-chat-toolkits.test.ts). Matching is by
// pattern, as for Slack, so a renamed or new action of the same kind is still asked about; a name
// that matches by accident costs one extra click, never a skipped one.

/** A refusal whose reason is ours and safe to show the engine, so it can correct the call. */
export type PublicRefusal = Error & { publicReason: string };
export const refusal = (reason: string): PublicRefusal => Object.assign(new Error(reason), { publicReason: reason });

export interface ChatToolkit {
  /** Composio's toolkit slug. */
  toolkit: string;
  /** What a refused approval says the call changes: "it changes <label>". */
  label: string;
  /** The same thing inside a sentence about a request: "split <subject> changes …". */
  subject: string;
  /** Where the change lets an account in: "… does not authorize joining <place>". */
  place: string;
  /** How a refusal names the text fields below. */
  fieldWords: string;
  /** Matches a normalized tool name that belongs to this toolkit. */
  prefix: RegExp;
  /** A name of this toolkit that matches any of these changes membership. */
  membership: readonly RegExp[];
  /** The provider's own API method names, which carry no toolkit prefix. */
  methods?: RegExp;
  /** Arguments shown on the card as text or lists of text, in this order. */
  fields: readonly string[];
  /** Arguments that hold member entries (objects, lists of them, or their JSON text), shown whole. */
  entries?: readonly string[];
  /** Arguments that are true or false and widen what the action may do. */
  flags?: readonly string[];
}

// The three verbs every chat toolkit shares, as whole words of the name.
const JOINS = /(?:^|_)(?:JOIN|INVITE|ACCEPT)(?:_|$)/;

export const CHAT_TOOLKITS: readonly ChatToolkit[] = Object.freeze([
  {
    toolkit: "slack",
    label: "Slack channel membership",
    subject: "channel membership",
    place: "a channel",
    fieldWords: "channel, user and account fields",
    prefix: /(?:^|_)SLACK_/,
    membership: [JOINS, /(?:CREATE.*(?:CHANNEL|CONVERSATION)|(?:CHANNEL|CONVERSATION).*CREATE|ADD.*(?:USER|MEMBER)|OPEN.*CONVERSATION)/],
    methods: /^(?:ADMIN_)?CONVERSATIONS_(?:JOIN|INVITE|CREATE|ACCEPT)/,
    fields: ["channel", "channel_id", "channel_ids", "name", "users", "user", "user_ids", "account", "connected_account_id"],
  },
  {
    // ADD_TEAM_MEMBER, ADD_TEAM_MEMBERS_BULK, ADD_CHAT_MEMBER, ADD_MEMBER_TO_CHANNEL,
    // TEAMS_CREATE_CHAT, CREATE_CHANNEL, CREATE_GROUP_TEAM_CHANNEL, CREATE_TEAM, CREATE_TEAM_FROM_GROUP,
    // and CLONE_TEAM, which by default copies the source team's members into the new team.
    toolkit: "microsoft_teams",
    label: "Microsoft Teams membership",
    subject: "Microsoft Teams membership",
    place: "a team, channel or chat",
    fieldWords: "team, channel, chat, user and account fields",
    prefix: /(?:^|_)MICROSOFT_TEAMS_/,
    membership: [JOINS, /(?:ADD.*(?:USER|MEMBER)|(?:CREATE|CLONE).*(?:CHANNEL|CHAT|TEAM|CONVERSATION)|OPEN.*(?:CHAT|CONVERSATION))/],
    fields: ["team_id", "group_id", "channel_id", "chat_id", "name", "display_name", "displayName", "mailNickname", "partsToClone", "topic", "chatType", "membership_type", "visibility", "user_id", "roles", "account", "connected_account_id"],
    entries: ["members", "values", "channels", "installedApps", "shared_with_teams"],
  },
  {
    // CREATE_MEMBER, SET_UP_SPACE, CREATE_SPACE. The unspaced spelling is accepted as well,
    // because Composio's other Google toolkits are written that way (GOOGLEDRIVE_…).
    toolkit: "google_chat",
    label: "Google Chat membership",
    subject: "Google Chat membership",
    place: "a space",
    fieldWords: "space, name and account fields",
    prefix: /(?:^|_)GOOGLE_?CHAT_/,
    membership: [JOINS, /(?:ADD.*(?:USER|MEMBER)|CREATE.*(?:SPACE|MEMBER|CONVERSATION)|SET_?UP.*SPACE)/],
    fields: ["parent", "space", "name", "displayName", "spaceType", "account", "connected_account_id"],
    entries: ["member", "groupMember", "memberships"],
    flags: ["useAdminAccess", "singleUserBotDm"],
  },
]);

/** The row a NORMALIZED tool name (upper case, `_` between words) changes membership through, or null. */
export function membershipToolkit(key: string): ChatToolkit | null {
  for (const row of CHAT_TOOLKITS) {
    if ((row.prefix.test(key) && row.membership.some((pattern) => pattern.test(key))) || row.methods?.test(key)) return row;
  }
  return null;
}

const TEXT_LIMIT = 160;
// One member entry of the longest known shape is about 200 characters; the card's own bound
// (composio-approval.js) is what limits how many fit.
const ENTRY_LIMIT = 1600;
// Control characters, backticks and angle brackets never reach a card: they could forge a line
// or a mention there.
const printable = (text: string) => text.replace(/[\x00-\x1f`<>]/g, "");

/**
 * One membership change as the card shows it: the listed fields and nothing else. Message text,
 * code and every other argument stay off the card; the request digest binds the card to them.
 * A value the card cannot show faithfully refuses the call instead of being left out.
 */
export function membershipPreview(row: ChatToolkit, args: unknown, account: unknown): string {
  const given: Record<string, unknown> = args !== null && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const text = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(text).join(", ")}]`;
    if (typeof value !== "string") throw refusal(`a ${row.subject} action's ${row.fieldWords} must be text or arrays of text`);
    if (value.length > TEXT_LIMIT) throw refusal(`a ${row.subject} action's field is longer than ${TEXT_LIMIT} characters; split the change into smaller requests`);
    return printable(value);
  };
  const entry = (field: string, value: unknown): string => {
    // The exact value: the JSON text the toolkit was handed, or the JSON of the structured one.
    const shown = typeof value === "string" ? value : JSON.stringify(value);
    if (typeof shown !== "string") throw refusal(`a ${row.subject} action's ${field} must be member entries or their JSON text`);
    if (shown.length > ENTRY_LIMIT) throw refusal(`a ${row.subject} action's ${field} is longer than ${ENTRY_LIMIT} characters; add fewer members in one request`);
    return printable(shown);
  };
  const flag = (field: string, value: unknown): string => {
    if (typeof value !== "boolean") throw refusal(`a ${row.subject} action's ${field} must be true or false`);
    return String(value);
  };
  const has = (field: string) => Object.hasOwn(given, field);
  const shown = [
    ...row.fields.filter(has).map((field) => `${field}=${text(given[field])}`),
    ...(row.entries || []).filter(has).map((field) => `${field}=${entry(field, given[field])}`),
    ...(row.flags || []).filter(has).map((field) => `${field}=${flag(field, given[field])}`),
  ];
  if (account !== undefined) shown.push(`execution account=${text(account)}`);
  return shown.join("; ") || "connected account; destination unspecified";
}

/** "a", "a and b", "a, b and c": several rows named in one sentence. */
export const listed = (words: readonly string[], joiner: string): string => {
  const unique = [...new Set(words)];
  return unique.length > 1 ? `${unique.slice(0, -1).join(", ")} ${joiner} ${unique.at(-1)}` : unique[0] || "";
};
