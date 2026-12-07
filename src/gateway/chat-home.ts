// The personal commands typed in any conversation (`homeOverview: "command"` — Slack, Microsoft
// Teams and Google Chat; `/pending` here only where `followupDigests: "turns"` — Teams and Google
// Chat):
//
//   /home     the conversations this person may talk in (Slack App Home's Channels rule,
//             src/gateway/home-conversations.ts, with this chat system's own membership proof),
//             their open conversations (the Activity list, through the conversation service —
//             never wider) and a private sign-in link to the Activity page;
//   /pending  the threads waiting on their decision: the scheduled follow-up digest's own content
//             and links (src/gateway/platform-followups.ts), on demand.
//   /dashboard  their private sign-in link to the Activity page, alone;
//   /call     a private link that opens the Activity page with a voice call bound to the
//             conversation it was typed in (src/gateway/dashboard-launch.ts holds the rule);
//   /automation  the typed twin of an automation post's ⏰ Automation button: a private link to
//             that automation's Settings tab, for the automation of the thread it is typed in
//             (or whose id follows it, as the post's typed line shows), under the button's rule;
//   /my       the person's own settings, read and changed (src/gateway/my-command.ts). The
//             change is made only where a private answer can be given; when that answer then
//             cannot be delivered, the conversation hears that a change was made, never which.
//
// All are answered PRIVATELY (src/platforms/private-reply.ts): in the person's direct message
// when asked there, otherwise wherever the surface declares a private answer may land; a surface
// with no private path is told to ask in a direct message, and a failed private delivery never
// falls back to the shared conversation. Slack keeps its App Home tab beside `/home`, and its own
// `/pending` (`followupDigests: "history"`): for that one this module returns false.
import { getUser, listChannels } from "../config/store.js";
import { getFollowupRemindersEnabled } from "../config/settings.js";
import { logEvent } from "../util/logger.js";
import { modeLabel } from "./modes.js";
import { HOME_CONVERSATION_LIST_MAX, usableConversations, visibleConversations, type HomeConversation } from "./home-conversations.ts";
import { AUTOMATION_COMMAND, CALL_COMMAND, DASHBOARD_COMMAND, HOME_COMMAND, MY_COMMAND, PENDING_COMMAND } from "./personal-commands.ts";
import { myCommandText } from "./my-command.ts";
import { activityLaunch, automationOfThread, type Launch, type LaunchRequest } from "./dashboard-launch.ts";
import { postDirectMessage } from "../platforms/notify.js";
import {
  DIGEST_FOOTER, PENDING_PRIVATE_FOOTER, followupBotId, formatPlatformDigest, platformPendingFor, recordPlatformDigest,
  type FollowupConnector,
} from "./platform-followups.ts";
import { conversationService } from "./conversations.ts";
import { conversationSurface, hasConversationSurface } from "../platforms/conversation-surface.ts";
import { platformOfConversation } from "../platforms/ids.js";
import { platformLabel, platformSupports } from "../platforms/registry.js";
import type { PrivatePosted, PrivateReply } from "../platforms/private-reply.ts";

/** How many open conversations `/home` lists; the rest are in Activity. */
export const HOME_OPEN_CONVERSATIONS = 10;
/** Membership proofs (one roster read each) one `/home` may spend on the conversation list. */
export const HOME_MEMBERSHIP_CHECKS = 60;

type User = { approved?: boolean; isAdmin?: boolean; name?: string } | null | undefined;
type Access = { unavailable?: boolean; allows(entry: HomeConversation, threadKey?: string): boolean | Promise<boolean> };
type OpenConversation = { title: string; channel: string; status: string; link: string };
type OpenList = { rows: OpenConversation[]; more: boolean; unavailable: boolean };

export type HomeDeps = {
  loadUser(userId: string): Promise<User>;
  channels(): Promise<HomeConversation[]>;
  /** This chat system's own rule for one account: may it see this conversation right now (it is a member)? */
  access(platform: string, userId: string, connector: unknown): Promise<Access>;
  openConversations(person: { client: unknown; userId: string; name?: string }, limit: number): Promise<OpenList>;
  /** A private, short-lived sign-in link to the Activity page of this account of `platform`, or "". */
  activityUrl(userId: string, platform: string): Promise<string>;
  /** `/dashboard` and `/call`: the private link (or the refusal) for the verified author. */
  launch(request: LaunchRequest): Promise<Launch>;
  /** `/automation` without an id: the automation of the thread it was typed in, or "". */
  threadAutomation(request: { conversationId: string; keys: readonly unknown[] }): Promise<string>;
  /** Post `text` in this account's direct message with the bot; null when it cannot be delivered. */
  directMessage(connector: unknown, userId: string, text: string): Promise<{ messageId?: string; conversationId?: string } | null>;
  /** `/my`: the private answer, after the change it asks for. */
  my?(request: { actor: string; text: string; source: string; onChanged?: () => void }): Promise<string>;
  now(): number;
};

const defaultDeps = (): HomeDeps => ({
  loadUser: async (userId) => (await (getUser as (id: string) => Promise<User>)(userId).catch(() => null)),
  channels: async () => (await listChannels()) as HomeConversation[],
  access: async (platform, userId, connector) => {
    if (!hasConversationSurface(platform)) return { unavailable: true, allows: () => false };
    return conversationSurface(platform).access(connector, userId) as Promise<Access>;
  },
  openConversations: async (person, limit) => {
    const service = conversationService();
    const listed = await service.list(person, { status: "open", limit });
    const rows: OpenConversation[] = [];
    for (const item of listed.conversations) {
      const parsed = service.parseId(item.id);
      const link = parsed ? await service.link(person, parsed.channelId, parsed.threadKey) : "";
      rows.push({ title: item.title, channel: item.channel, status: item.status, link });
    }
    return { rows, more: listed.more, unavailable: Boolean(listed.unavailable) };
  },
  activityUrl: async (userId, platform) => {
    const { createAccountActivityUrl } = await import("../web/activity.js");
    return createAccountActivityUrl({ platform, userId });
  },
  launch: (request) => activityLaunch(request),
  threadAutomation: (request) => automationOfThread(request),
  directMessage: async (connector, userId, text) => (await (postDirectMessage as (target: unknown, options: Record<string, unknown>) => Promise<{ messageId?: string; conversationId?: string } | null>)(connector, { userId, text })) || null,
  my: (request) => myCommandText(request),
  now: Date.now,
});

// Names come from the chat system and from people: never let one become a link or markup.
const label = (value: unknown, max = 80) => String(value ?? "").replace(/[[\]]/g, (c) => (c === "[" ? "(" : ")"))
  .replace(/[*_`~|<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const STATUS: Record<string, string> = { working: "🟢 working", waiting: "🟡 waiting for you", idle: "⚪ idle", error: "🔴 error", later: "🕒 later", done: "✅ done" };
const safeLink = (url: string) => /^https:\/\/[^\s()<>]+$/i.test(url) ? url : "";

/** The `/home` answer for one account of `platform`. Every list is filtered by that account's own access. */
export async function homeOverviewText({ platform, userId, userName = "", connector = null }: { platform: string; userId: string; userName?: string; connector?: unknown },
  deps: HomeDeps = defaultDeps()): Promise<string> {
  const user = (await deps.loadUser(userId)) || {};
  const isAdminUser = user.isAdmin === true, isApprovedUser = user.approved === true;
  const member = isAdminUser || isApprovedUser;
  const lines = [`🏠 **Your ChannelGate home** · ${platformLabel(platform)}`,
    `Access: ${isAdminUser ? "organization administrator" : isApprovedUser ? "approved user" : "not an approved ChannelGate user yet — an organization admin approves users"}.`];

  // ── conversations this person may talk in ──
  const own = (await deps.channels()).filter((c) => platformOfConversation(c.channelId) === platform);
  const candidates = usableConversations(own, userId, { isAdminUser, isApprovedUser });
  let shown: HomeConversation[] = [], incomplete = false, unconfirmed = false;
  try {
    const access = await deps.access(platform, userId, connector);
    ({ visible: shown, incomplete } = await visibleConversations(candidates, (c) => access.allows(c), { limit: HOME_CONVERSATION_LIST_MAX + 1, maxChecks: HOME_MEMBERSHIP_CHECKS }));
    unconfirmed = Boolean(access.unavailable);
  } catch { unconfirmed = true; }
  const more = shown.length > HOME_CONVERSATION_LIST_MAX;
  shown = shown.slice(0, HOME_CONVERSATION_LIST_MAX);
  lines.push(`**Conversations you can talk in** (${more ? `${HOME_CONVERSATION_LIST_MAX}+` : shown.length})`);
  if (shown.length) {
    lines.push(shown.map((c) => {
      const meta = (c.meta || {}) as Record<string, unknown>;
      const engine = typeof meta.engine === "string" && meta.engine ? ` · ${label(meta.engine, 40)}` : "";
      return `• **${label(c.name) || "Conversation"}** — ${(modeLabel as (meta: unknown) => string)(meta)}${engine}`;
    }).join("\n"));
  } else lines.push("_None yet. Add me to a channel, space or group chat and mention me there._");
  if (more) lines.push(`_Only the first ${HOME_CONVERSATION_LIST_MAX} are listed._`);
  if (incomplete || unconfirmed) lines.push("_Some conversations could not be checked just now, so they are not listed. Try again in a moment._");
  lines.push("Your personal chat with me needs no mention; elsewhere, mention me.");

  // ── open conversations (the Activity list) ──
  lines.push("**Your open conversations**");
  if (!member) lines.push("_Your open conversations and the Activity page are for approved users. An administrator can approve you._");
  else {
    try {
      const open = await deps.openConversations({ client: connector, userId, name: userName }, HOME_OPEN_CONVERSATIONS);
      if (open.rows.length) {
        lines.push(open.rows.map((row) => {
          const title = label(row.title, 120) || "Untitled conversation";
          const link = safeLink(row.link);
          return `• ${link ? `[${title}](${link})` : title} — ${label(row.channel)}${STATUS[row.status] ? ` · ${STATUS[row.status]}` : ""}`;
        }).join("\n"));
      } else lines.push("_Nothing open right now._");
      if (open.more) lines.push("_More are listed in Activity._");
      if (open.unavailable) lines.push("_Some conversations could not be checked just now, so they are not listed._");
    } catch { lines.push("_Your open conversations could not be read just now. Try again in a moment._"); }
    let url = "";
    try { url = safeLink(await deps.activityUrl(userId, platform)); } catch { url = ""; }
    lines.push(url
      ? `**Activity**: [Open your Activity page](${url}) — a sign-in link for you only; it expires in 10 minutes.`
      : "**Activity**: the Activity page is not available on this gateway right now.");
  }
  lines.push("Send `/pending` for the threads waiting on your decision.");
  return lines.join("\n\n");
}

type Reply = (text: string) => Promise<unknown>;
export type PersonalCommand = { platform: string; actor: string; actorName?: string; text: string; connector?: unknown; privately?: PrivateReply | null;
  /** The conversation (qualified id) and session the message was typed in: what `/call` binds to. */
  conversationId?: string; threadKey?: string;
  /** The native thread the message was typed in and the message it quotes, where they differ from the session: what `/automation` looks its post up by. */
  nativeThreadKey?: string; replyToId?: string };

const NOT_PRIVATE = (command: string) => `I answer \`${command}\` only privately. Send \`${command}\` in your personal chat with me.`;
const NOT_DELIVERED = (command: string) => `I couldn’t reach you privately, so I did not answer \`${command}\` here. Open your personal chat with me (add the app for yourself if it is not there yet) and send \`${command}\` there.`;
// `/my` makes the change before its answer can be sent: when the answer is lost, say that much (never what changed).
const CHANGED_NOT_DELIVERED = "I made the change you asked for with `/my`, but I couldn’t reach you privately to confirm it, so I say no more here. Open your personal chat with me (add the app for yourself if it is not there yet) and send `/my` there to see your settings.";

// Post the answer privately; the shared conversation only ever hears where it went or why it did not.
async function answerPrivately(request: PersonalCommand, reply: Reply, command: string, body: (privately: PrivateReply) => Promise<string>,
  after: (posted: PrivatePosted) => Promise<void> = async () => {}, undelivered: () => string = () => NOT_DELIVERED(command)): Promise<boolean> {
  const privately = request.privately;
  if (!privately || privately.where === "none") { await reply(NOT_PRIVATE(command)); return true; }
  const posted = await privately.send(await body(privately));
  if (!posted) { await reply(undelivered()); return true; }
  try { await after(posted); } catch { /* the answer is delivered; bookkeeping is best-effort */ }
  if (privately.where === "direct-message") await reply(`📬 I sent your \`${command}\` answer to our personal chat.`);
  return true;
}

async function pendingCommand(request: PersonalCommand, reply: Reply, deps: HomeDeps): Promise<boolean> {
  const { platform, actor } = request;
  const source = platformSupports(platform, "followupDigests");
  if (source === "history") return false; // that surface's own `/pending` answers it
  if (source !== "turns") { await reply(`\`/pending\` is not available on ${platformLabel(platform)}: it has no follow-up tracking.`); return true; }
  const user = (await deps.loadUser(actor)) || {};
  // The digest goes to approved users and admins only; the on-demand list follows the same rule.
  if (!user.approved && !user.isAdmin) { await reply("The pending list is for approved users. An administrator can approve you."); return true; }
  if (!getFollowupRemindersEnabled()) { await reply("Follow-up tracking is turned off on this gateway, so there is no pending list."); return true; }
  const connector = (request.connector || null) as FollowupConnector | null;
  let listed: Parameters<typeof recordPlatformDigest>[2]["listed"] = [];
  let count = 0;
  const nowMs = deps.now();
  return answerPrivately(request, reply, "/pending", async (privately) => {
    const pending = platformPendingFor(actor, platform, followupBotId(connector || { platform }));
    count = pending.length;
    if (!pending.length) return "✅ Nothing is waiting on your decision right now.";
    // In the person's direct message the list is a digest like the scheduled one (✅ on it
    // dismisses every listed thread); shown in place in a shared conversation it is not.
    const inDm = privately.where === "here" || privately.where === "direct-message";
    const formatted = formatPlatformDigest(pending, nowMs, { maxChars: Number(platformSupports(platform, "maxMessageChars")) || 4000,
      footer: inDm ? DIGEST_FOOTER : PENDING_PRIVATE_FOOTER });
    listed = formatted.listed;
    return formatted.text;
  }, async (posted) => {
    if (listed.length && connector && (posted.where === "here" || posted.where === "direct-message")) {
      await recordPlatformDigest(connector, actor, { conversationId: posted.conversationId, messageId: posted.messageId, text: posted.text, listed, nowMs });
    }
    await logEvent("followup_pending_listed", { user: actor, pending: count, platform, where: posted.where }).catch(() => {});
  });
}

// `/dashboard` and `/call`: a sign-in link for the verified author of this admitted message, or
// the reason there is none. Either way the answer goes only where that person alone reads it.
async function launchCommand(request: PersonalCommand, reply: Reply, deps: HomeDeps, kind: "dashboard" | "call"): Promise<boolean> {
  return answerPrivately(request, reply, `/${kind}`, async () => (await deps.launch({ kind, platform: request.platform, userId: request.actor,
    userName: request.actorName || "", conversationId: request.conversationId || "", threadKey: request.threadKey || "", connector: request.connector || null })).text);
}

export const AUTOMATION_COMMAND_USAGE = "Send `/automation` in the thread of an automation's post, or `/automation <id>` with the id its post lists. Activity → Automations lists them all.";
/** `/automation` followed by anything but one automation id: it is still a control command (never a prompt), so it says how it is used. */
export const AUTOMATION_COMMAND_TEXT_USAGE = `\`/automation\` takes no request, only an automation's id. ${AUTOMATION_COMMAND_USAGE}`;
// An automation's id as its post lists it: every schedule row, a thread loop's included, gets the
// first 8 hex digits of a random UUID (src/config/schedules.js addSchedule). Anything else typed
// after the command is not an id, so it is answered with the usage, never looked up.
export const AUTOMATION_COMMAND_ID = /^[0-9a-f]{8}$/i;

// `/automation`: the ⏰ Automation button typed. The same private link, under the same rule
// (dashboard-launch.ts: an approved account, an automation that still lives in THIS conversation,
// a `/sudo` one for administrators only), answered only where this person alone reads it. A chat
// system with no private answer in place sends it to their direct message (postDirectMessage),
// never into the shared thread.
async function automationCommand(request: PersonalCommand, reply: Reply, deps: HomeDeps, text: string): Promise<boolean> {
  const arg = text.replace(/^\/automation/i, "").trim();
  const id = AUTOMATION_COMMAND_ID.test(arg) ? arg.toLowerCase() : "";
  const privately = request.privately && request.privately.where !== "none" ? request.privately : request.connector ? directMessageReply(request, deps) : null;
  return answerPrivately({ ...request, privately }, reply, "/automation", async () => {
    if (arg && !id) return AUTOMATION_COMMAND_TEXT_USAGE;
    const conversationId = request.conversationId || "";
    const automationId = id || await deps.threadAutomation({ conversationId,
      keys: [request.threadKey, request.nativeThreadKey, request.replyToId] }).catch(() => "");
    if (!automationId) return AUTOMATION_COMMAND_USAGE;
    return (await deps.launch({ kind: "automation", platform: request.platform, userId: request.actor, userName: request.actorName || "",
      conversationId, threadKey: request.threadKey || "", automationId, connector: request.connector || null })).text;
  });
}

// The person's direct message with the bot as the private path, for a chat system whose
// conversations have none in place.
function directMessageReply(request: PersonalCommand, deps: HomeDeps): PrivateReply {
  return {
    where: "direct-message",
    async send(markdown) {
      try {
        const posted = await deps.directMessage(request.connector, request.actor, markdown);
        return posted ? { where: "direct-message", conversationId: String(posted.conversationId || ""), messageId: String(posted.messageId || ""), text: markdown } : null;
      } catch { return null; }
    },
  };
}

/** `/home`, `/pending`, `/dashboard`, `/call`, `/automation` and `/my`. False when the text is none of them, or the surface answers it natively. */
export async function dispatchPersonalCommand(request: PersonalCommand, reply: Reply, deps: HomeDeps = defaultDeps()): Promise<boolean> {
  const text = String(request.text || "").trim();
  if (MY_COMMAND.test(text)) {
    let changed = false;
    return answerPrivately(request, reply, "/my", () => (deps.my || myCommandText)({ actor: request.actor, text, source: `${request.platform || "slack"}_command`, onChanged: () => { changed = true; } }),
      undefined, () => (changed ? CHANGED_NOT_DELIVERED : NOT_DELIVERED("/my")));
  }
  if (PENDING_COMMAND.test(text)) return pendingCommand(request, reply, deps);
  if (DASHBOARD_COMMAND.test(text)) return launchCommand(request, reply, deps, "dashboard");
  if (CALL_COMMAND.test(text)) return launchCommand(request, reply, deps, "call");
  if (AUTOMATION_COMMAND.test(text)) return automationCommand(request, reply, deps, text);
  if (!HOME_COMMAND.test(text)) return false;
  const mode = platformSupports(request.platform, "homeOverview");
  if (mode === "app-home") return false; // the platform's own home surface
  if (mode !== "command") { await reply(`\`/home\` is not available on ${platformLabel(request.platform)}.`); return true; }
  return answerPrivately(request, reply, "/home", () => homeOverviewText({ platform: request.platform, userId: request.actor,
    userName: request.actorName || "", connector: request.connector || null }, deps));
}
