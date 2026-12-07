// A person's private sign-in link to their Activity dashboard, asked for from a chat system: the
// typed `/dashboard`, `/call` and `/automation` commands (chat-home.ts) and a reply's own Dashboard
// and Call buttons where a chat system renders them, and the ⏰ Automation button an automation's
// post carries (the link lands on that automation's Settings tab of Activity → Automations; the
// typed `/automation` is its twin, for the automation of the thread it is typed in, or the one
// whose id follows it, `automationOfThread`). One rule for every chat system, the one Slack's
// buttons apply (src/slack/reply-dashboard.js, call-button.js):
//
//   - the link is minted for ONE account: the verified author of an admitted message, or the
//     verified person who clicked. The caller of this module establishes that and passes the
//     account; nothing here trusts a name, an e-mail or an id the person typed;
//   - that account must be an approved user (or an administrator) of the chat system it was asked
//     from (createAccountActivityUrl re-reads the record), and the exchange re-checks it;
//   - a call link is issued only for a conversation that account itself may open right now,
//     decided by the conversation service (approval, the channel's access policy, live
//     membership); the call is admitted again when it starts;
//   - an automation link only for an automation that still lives in the conversation the button
//     was clicked in, and one with host access (`/sudo`) only for an administrator, the board's own
//     rule (automations-view.js); the board re-checks the session's access when it loads;
//   - the link is short-lived and bound to that account. This module only builds the words: the
//     caller delivers them where nobody else can read them, and never posts them anywhere else.
//
// A reply's buttons are for anyone who has access, not only for the person who asked: whoever
// the chat system says CLICKED gets a link for their OWN account, if and only if that account may
// talk in that conversation right now (`replyButtonAccess`, the one predicate every chat system's
// click handler asks). What a card stores about its requester decides nothing.
//
// A refusal is a plain sentence and never carries a link.
import { getUser } from "../config/store.js";
import { getSchedules } from "../config/schedules.js";
import { voiceCallsAvailable } from "../config/settings.js";
import { getChannelMeta } from "../config/store.js";
import { conversationService, type ConversationService } from "./conversations.ts";
import { checkMessageAdmission } from "./message-flow.ts";
import { scheduleIdForThread } from "./schedule-runs.js";
import { AUTOMATION_ID } from "./reply-menu.ts";
import { listOwnPosts, type OwnPost } from "../platforms/own-posts.ts";

export type LaunchKind = "dashboard" | "call" | "automation";
export type LaunchRequest = {
  kind: LaunchKind; platform: string; userId: string; userName?: string;
  /** The conversation (qualified id) and session the request came from: what a call is bound to. */
  conversationId?: string; threadKey?: string;
  /** The automation an Automation button opens (a schedule id of `conversationId`). */
  automationId?: string;
  /** The live connection of `platform`, as the conversation service reaches it. */
  connector?: unknown;
};
export type Launch = { ok: true; kind: LaunchKind; url: string; text: string } | { ok: false; kind: LaunchKind; text: string };

export type LaunchDeps = {
  loadUser(userId: string): Promise<{ approved?: boolean; isAdmin?: boolean } | null | undefined>;
  voiceAvailable(): boolean;
  admit: ConversationService["admit"];
  /** The account's sign-in link, or "" when Activity cannot issue one right now. */
  grantUrl(args: { platform: string; userId: string; next?: string }): Promise<string>;
  /** The `?call=` destination for a conversation and thread, or "" when it cannot be one. */
  callPath(channelId: string, threadKey?: string): Promise<string>;
  /** The automation's Settings tab destination, or "" when it cannot be one. */
  automationPath(channelId: string, scheduleId: string): Promise<string>;
  /** The stored automation of that id, or null. */
  loadAutomation(scheduleId: string): Promise<{ id: string; channelId?: string; sudo?: boolean } | null | undefined>;
  /** Why a message this account typed in that thread would be turned away right now, or null. */
  talkDenial(scope: { userId: string; slug: string; isDM: boolean; threadKey: string }): Promise<string | null>;
  /** The automation whose newest run was posted in one of these threads or messages of the conversation, or "". */
  runThreadAutomation(channelId: string, keys: string[]): Promise<string>;
  /** The bot's own remembered posts of the conversation (chat systems that keep them, platforms/own-posts.ts). */
  ownPosts(channelId: string): Promise<OwnPost[]>;
};

export const LAUNCH_NOT_APPROVED = "The Activity dashboard is for approved users. An administrator can approve you.";
export const LAUNCH_NO_ACTIVITY = "The Activity dashboard is not available on this gateway right now. An administrator can check its Public URL and this chat system's connection.";
export const LAUNCH_NO_CALLS = "Voice calls are not enabled on this gateway. Ask an administrator to turn them on under Settings → Voice calls.";
export const LAUNCH_CALL_DENIED = "You are not authorized to call the agent from this conversation.";
export const LAUNCH_DASHBOARD_DENIED = "You are not authorized to open Activity from this conversation.";
export const LAUNCH_CALL_UNSURE = "Your access to this conversation could not be confirmed right now. Try again in a moment.";
export const LAUNCH_AUTOMATION_DENIED = "You are not authorized to open this automation.";
export const LAUNCH_AUTOMATION_GONE = "This automation no longer exists.";
export const LAUNCH_AUTOMATION_UNAVAILABLE = "This Automation button is unavailable. Open Automations from your Activity dashboard.";

const defaultDeps = (): LaunchDeps => ({
  loadUser: async (userId) => (getUser as (id: string) => Promise<any>)(userId).catch(() => null),
  voiceAvailable: () => Boolean((voiceCallsAvailable as () => unknown)()),
  admit: (...args) => conversationService().admit(...args),
  // Loaded on use: the Activity router reaches every chat surface.
  grantUrl: async (args) => (await import("../web/activity.js")).createAccountActivityUrl(args),
  callPath: async (channelId, threadKey = "") => (await import("../web/activity-launch.ts")).activityCallPath(channelId, threadKey),
  automationPath: async (channelId, scheduleId) => (await import("../web/activity-launch.ts")).activityAutomationPath(channelId, scheduleId),
  loadAutomation: async (scheduleId) => (getSchedules as () => Array<{ id: string; channelId?: string; sudo?: boolean }>)().find((row) => row.id === scheduleId) || null,
  // The admission a typed message gets (message-flow.ts): the channel's access policy and the
  // admin-only rule of a direct-host thread.
  talkDenial: async ({ userId, slug, isDM, threadKey }) => {
    const meta = await (getChannelMeta as (slug: string) => Promise<Record<string, unknown> | null>)(slug);
    return meta ? (await checkMessageAdmission({ actorId: userId, isDM, meta, slug, threadKey })).denial : "unauthorized";
  },
  runThreadAutomation: async (channelId, keys) => (scheduleIdForThread as (channelId: string, keys: string[]) => string)(channelId, keys),
  ownPosts: async (channelId) => listOwnPosts(channelId),
});

// A scheduled fire's own session key (scheduler.js scheduleSessionKey): `sched-<id>-<stamp>`.
const FIRE_SESSION = /^sched-(.+)-\d+$/;
const fireAutomation = (key: string): string => {
  const id = FIRE_SESSION.exec(key)?.[1] || "";
  return AUTOMATION_ID.test(id) ? id : "";
};

/**
 * Which automation a typed `/automation` means when no id follows it: the one whose post the
 * message answers. `keys` are what the chat system knows of where the message was typed: its
 * session key, its native thread and the message it quotes. A scheduled fire's session names its
 * automation; otherwise the newest run posted in (or delivered into) that thread or message, then
 * the bot's own post that started the thread (a reminder, a notice) by its message id, then an
 * automation that keeps that thread as its own (a daily thread, a delivery thread, a loop) when
 * exactly one does. "" when none: the caller asks for the id. Whether the clicker may open it is
 * `automationDestination`'s rule, unchanged.
 */
export async function automationOfThread({ conversationId, keys }: { conversationId: string; keys: readonly unknown[] }, overrides: Partial<LaunchDeps> = {}): Promise<string> {
  const deps = { ...defaultDeps(), ...overrides };
  const channelId = String(conversationId || "");
  const given = [...new Set(keys.map((key) => (typeof key === "string" ? key.trim() : "")).filter(Boolean))];
  if (!channelId || !given.length) return "";
  for (const key of given) { const id = fireAutomation(key); if (id) return id; }
  // The bot's own post a reply answers: the post itself, or the thread it started.
  let posts: OwnPost[] = [];
  try { posts = (await deps.ownPosts(channelId)).filter((post) => given.includes(post.id) || (post.root && post.thread && given.includes(post.thread))); } catch { posts = []; }
  for (const post of posts) { const id = fireAutomation(post.session); if (id) return id; }
  const all = [...new Set([...given, ...posts.map((post) => post.id)])];
  const fromRuns = await deps.runThreadAutomation(channelId, all).catch(() => "");
  if (AUTOMATION_ID.test(fromRuns)) return fromRuns;
  const owners = (getSchedules as () => Array<Record<string, unknown>>)().filter((row) => row.channelId === channelId
    && ["executionThread", "deliveryThread", "threadTs"].some((field) => typeof row[field] === "string" && all.includes(row[field] as string)));
  const only = owners.length === 1 ? String(owners[0].id || "") : "";
  return AUTOMATION_ID.test(only) ? only : "";
}

export type AutomationDestination = { ok: true; next: string } | { ok: false; text: string };

/**
 * Where an Automation button's link lands: the automation's Settings tab, when the automation still
 * lives in the conversation the button was clicked in, and a host-access (`/sudo`) one only for an
 * administrator (the board's own rule). Otherwise a plain sentence. `user` is the clicker's record
 * when the caller already read it.
 */
export async function automationDestination(request: Pick<LaunchRequest, "userId" | "conversationId" | "automationId">, overrides: Partial<LaunchDeps> = {},
  user?: { isAdmin?: boolean } | null): Promise<AutomationDestination> {
  const deps = { ...defaultDeps(), ...overrides };
  const channelId = String(request.conversationId || ""), scheduleId = String(request.automationId || "");
  if (!channelId || !scheduleId) return { ok: false, text: LAUNCH_AUTOMATION_UNAVAILABLE };
  // Only an automation of THIS conversation: a button never opens one that moved or was removed.
  const automation = await deps.loadAutomation(scheduleId);
  if (!automation || String(automation.channelId || "") !== channelId) return { ok: false, text: LAUNCH_AUTOMATION_GONE };
  const clicker = user ?? ((await deps.loadUser(String(request.userId || ""))) || {});
  if (automation.sudo === true && clicker.isAdmin !== true) return { ok: false, text: LAUNCH_AUTOMATION_DENIED };
  const next = await deps.automationPath(channelId, scheduleId);
  return next ? { ok: true, next } : { ok: false, text: LAUNCH_AUTOMATION_UNAVAILABLE };
}

const safeLink = (url: string) => /^https:\/\/[^\s()<>]+$/i.test(url) ? url : "";

export async function activityLaunch(request: LaunchRequest, overrides: Partial<LaunchDeps> = {}): Promise<Launch> {
  const deps = { ...defaultDeps(), ...overrides };
  const { kind, platform, userId } = request;
  const refuse = (text: string): Launch => ({ ok: false, kind, text });
  const user = (await deps.loadUser(userId)) || {};
  if (!user.approved && !user.isAdmin) return refuse(LAUNCH_NOT_APPROVED);
  let next = "";
  if (kind === "call") {
    if (!deps.voiceAvailable()) return refuse(LAUNCH_NO_CALLS);
    const channelId = String(request.conversationId || ""), threadKey = String(request.threadKey || "");
    if (!channelId) return refuse(LAUNCH_CALL_DENIED);
    const person = { client: request.connector ?? undefined, userId, name: request.userName || "" };
    // This thread when it is one the caller may open (their own, or an agent thread of a
    // conversation they can see); otherwise the conversation itself, where the first spoken task
    // opens its thread. Only the asking account counts: a linked account never stands in here.
    let admitted = "";
    for (const key of threadKey ? [threadKey, ""] : [""]) {
      try {
        const { actor } = await deps.admit(person, channelId, key, LAUNCH_CALL_DENIED, { channelWide: true });
        if (actor.userId !== userId) return refuse(LAUNCH_CALL_DENIED);
        next = await deps.callPath(channelId, key);
        if (next) { admitted = key || "conversation"; break; }
      } catch (error) {
        const status = Number((error as { status?: unknown })?.status) || 0;
        if (status === 503) return refuse(LAUNCH_CALL_UNSURE);
        if (!key) return refuse(LAUNCH_CALL_DENIED);
      }
    }
    if (!admitted || !next) return refuse(LAUNCH_CALL_DENIED);
  }
  if (kind === "automation") {
    const destination = await automationDestination(request, deps, user);
    if (!destination.ok) return refuse(destination.text);
    next = destination.next;
  }
  let url = "";
  try { url = safeLink(await deps.grantUrl({ platform, userId, ...(next ? { next } : {}) })); } catch { url = ""; }
  if (!url) return refuse(LAUNCH_NO_ACTIVITY);
  return { ok: true, kind, url, text: kind === "call"
    ? `📞 [Call the agent](${url}) — your private call link; it expires in 10 minutes. The call is logged into this conversation.`
    : kind === "automation" ? `**Automation**: [Open automation settings](${url}) — a sign-in link for you only; it expires in 10 minutes.`
      : `**Activity**: [Open your Activity page](${url}) — a sign-in link for you only; it expires in 10 minutes.` };
}

export type ReplyButtonClick = LaunchRequest & { conversationId: string };
export type ReplyButtonAccess = { ok: true } | { ok: false; text: string };

/**
 * May the person who clicked a reply's Dashboard, Call or Automation button use it? The ONE rule, for every
 * chat system. `click.userId` is the account the chat system's verified click names, never one
 * the card carries. It passes when that account itself may talk in the conversation right now:
 * the conversation service admits it (approval, the channel's access policy, live membership),
 * and a message it typed in that thread would be admitted too. A linked account never stands in.
 */
export async function replyButtonAccess(click: ReplyButtonClick, overrides: Partial<LaunchDeps> = {}): Promise<ReplyButtonAccess> {
  const deps = { ...defaultDeps(), ...overrides };
  const userId = String(click.userId || ""), channelId = String(click.conversationId || "");
  const denied: ReplyButtonAccess = { ok: false, text: click.kind === "call" ? LAUNCH_CALL_DENIED : click.kind === "automation" ? LAUNCH_AUTOMATION_DENIED : LAUNCH_DASHBOARD_DENIED };
  if (!userId || !channelId) return denied;
  try {
    const person = { client: click.connector ?? undefined, userId, name: click.userName || "" };
    const { actor, entry, isDM } = await deps.admit(person, channelId, "", denied.text);
    if (actor.userId !== userId) return denied;
    if (await deps.talkDenial({ userId, slug: String(entry?.slug || ""), isDM: Boolean(isDM), threadKey: String(click.threadKey || "") })) return denied;
  } catch (error) {
    // Access that could not be checked is not a refusal of the person: say so.
    return Number((error as { status?: unknown })?.status) === 503 ? { ok: false, text: LAUNCH_CALL_UNSURE } : denied;
  }
  return { ok: true };
}

/** A reply button's click, answered: the clicker's own private link, or a plain refusal. */
export async function replyButtonLaunch(click: ReplyButtonClick, overrides: Partial<LaunchDeps> = {}): Promise<Launch> {
  const access = await replyButtonAccess(click, overrides);
  return access.ok ? activityLaunch(click, overrides) : { ok: false, kind: click.kind, text: access.text };
}
