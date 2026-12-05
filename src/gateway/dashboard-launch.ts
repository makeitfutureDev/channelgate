// A person's private sign-in link to their Activity dashboard, asked for from a chat system: the
// typed `/dashboard` and `/call` commands (chat-home.ts) and a reply's own Dashboard and Call
// buttons where a chat system renders them. One rule for every chat system, the one Slack's
// buttons apply (src/slack/reply-dashboard.js, call-button.js):
//
//   - the link is minted for ONE account: the verified author of an admitted message, or the
//     verified person who clicked. The caller of this module establishes that and passes the
//     account; nothing here trusts a name, an e-mail or an id the person typed;
//   - that account must be an approved user (or an administrator) of the chat system it was asked
//     from, or a GUEST asking from a conversation that names it and whose roster lists it right
//     now (./activity-guests.ts); createAccountActivityUrl re-reads the record and the exchange
//     re-checks it. A guest's link opens a session that shows only such conversations. A named
//     guest who has never messaged the agent has no record yet and is told to write first;
//   - a call link is issued only for a conversation that account itself may open right now,
//     decided by the conversation service (approval, the channel's access policy, live
//     membership); the call is admitted again when it starts. Voice calls are not open to
//     guests: a guest's Call request is refused in words;
//   - the link is short-lived and bound to that account. This module only builds the words: the
//     caller delivers them where nobody else can read them, and never posts them anywhere else.
//
// A reply's buttons are for anyone who has access, not only for the person who asked: whoever
// the chat system says CLICKED gets a link for their OWN account, if and only if that account may
// talk in that conversation right now (`replyButtonAccess`, the one predicate every chat system's
// click handler asks). What a card stores about its requester decides nothing. A guest of that
// conversation may use its Dashboard button, by the guest rule; never its Call button.
//
// A refusal is a plain sentence and never carries a link.
import { getUser } from "../config/store.js";
import { voiceCallsAvailable } from "../config/settings.js";
import { getChannelEntry, getChannelMeta } from "../config/store.js";
import { conversationService, type ConversationService } from "./conversations.ts";
import { checkMessageAdmission } from "./message-flow.ts";
import { guestMayOpen, isMemberAccount, type GuestCheck } from "./activity-guests.ts";
import { platformOfConversation } from "../platforms/ids.js";

export type LaunchKind = "dashboard" | "call";
export type LaunchRequest = {
  kind: LaunchKind; platform: string; userId: string; userName?: string;
  /** The conversation (qualified id) and session the request came from: what a call is bound to. */
  conversationId?: string; threadKey?: string;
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
  /** Why a message this account typed in that thread would be turned away right now, or null. */
  talkDenial(scope: { userId: string; slug: string; isDM: boolean; threadKey: string }): Promise<string | null>;
  /** The guest rule for one account in one conversation: its grant there and its live membership. */
  guestIn(userId: string, conversationId: string): Promise<GuestCheck>;
  /** The stored conversation behind an id, for the admission a guest's typed message would get. */
  loadEntry(conversationId: string): Promise<{ slug?: string; isDM?: boolean; type?: string } | null | undefined>;
};

export const LAUNCH_NOT_APPROVED = "The Activity dashboard is for approved users, and for a conversation's named guests when they ask from that conversation. An administrator can approve you.";
export const LAUNCH_GUEST_UNKNOWN = "I don't know you yet. Mention me in a message in this conversation first, then ask for your Activity again.";
export const LAUNCH_CALL_GUEST = "Voice calls are for approved users. An administrator can approve you.";
export const LAUNCH_NO_ACTIVITY = "The Activity dashboard is not available on this gateway right now. An administrator can check its Public URL and this chat system's connection.";
export const LAUNCH_NO_CALLS = "Voice calls are not enabled on this gateway. Ask an administrator to turn them on under Settings → Voice calls.";
export const LAUNCH_CALL_DENIED = "You are not authorized to call the agent from this conversation.";
export const LAUNCH_DASHBOARD_DENIED = "You are not authorized to open Activity from this conversation.";
export const LAUNCH_CALL_UNSURE = "Your access to this conversation could not be confirmed right now. Try again in a moment.";

const defaultDeps = (): LaunchDeps => ({
  loadUser: async (userId) => (getUser as (id: string) => Promise<any>)(userId).catch(() => null),
  voiceAvailable: () => Boolean((voiceCallsAvailable as () => unknown)()),
  admit: (...args) => conversationService().admit(...args),
  // Loaded on use: the Activity router reaches every chat surface.
  grantUrl: async (args) => (await import("../web/activity.js")).createAccountActivityUrl(args),
  callPath: async (channelId, threadKey = "") => (await import("../web/activity-launch.ts")).activityCallPath(channelId, threadKey),
  // The admission a typed message gets (message-flow.ts): the channel's access policy and the
  // admin-only rule of a direct-host thread.
  talkDenial: async ({ userId, slug, isDM, threadKey }) => {
    const meta = await (getChannelMeta as (slug: string) => Promise<Record<string, unknown> | null>)(slug);
    return meta ? (await checkMessageAdmission({ actorId: userId, isDM, meta, slug, threadKey })).denial : "unauthorized";
  },
  guestIn: (userId, conversationId) => guestMayOpen(userId, conversationId),
  loadEntry: (conversationId) => (getChannelEntry as (id: string) => Promise<any>)(conversationId),
});

// A guest's request from one conversation: the guest rule holds there for the asking account, on
// the chat system it asked from, and a message it typed in that thread would be admitted.
// `unsure`: the roster could not be read, which is not a refusal of the person.
async function guestAdmitted(deps: LaunchDeps, request: LaunchRequest): Promise<"yes" | "no" | "unsure"> {
  const userId = String(request.userId || ""), channelId = String(request.conversationId || "");
  if (!userId || !channelId || (platformOfConversation as (id: string) => string)(channelId) !== request.platform) return "no";
  const check = await deps.guestIn(userId, channelId);
  if (!check.ok) return check.unavailable ? "unsure" : "no";
  const entry = await deps.loadEntry(channelId);
  if (!entry?.slug) return "no";
  return await deps.talkDenial({ userId, slug: String(entry.slug), isDM: false, threadKey: String(request.threadKey || "") }) ? "no" : "yes";
}

const safeLink = (url: string) => /^https:\/\/[^\s()<>]+$/i.test(url) ? url : "";

export async function activityLaunch(request: LaunchRequest, overrides: Partial<LaunchDeps> = {}): Promise<Launch> {
  const deps = { ...defaultDeps(), ...overrides };
  const { kind, platform, userId } = request;
  const refuse = (text: string): Launch => ({ ok: false, kind, text });
  const user = await deps.loadUser(userId);
  if (!isMemberAccount(user)) {
    // Not approved: a guest asking from a conversation that names them, or nobody.
    let guest: "yes" | "no" | "unsure" = "no";
    try { guest = await guestAdmitted(deps, request); } catch { guest = "unsure"; }
    if (guest === "unsure") return refuse(LAUNCH_CALL_UNSURE);
    if (guest !== "yes") return refuse(LAUNCH_NOT_APPROVED);
    // Named here but never seen: a sign-in link is minted for an account on record, and the
    // record is made by the person's first message, not by a click.
    if (!user) return refuse(LAUNCH_GUEST_UNKNOWN);
    if (kind === "call") return refuse(LAUNCH_CALL_GUEST);
  }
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
  let url = "";
  try { url = safeLink(await deps.grantUrl({ platform, userId, ...(next ? { next } : {}) })); } catch { url = ""; }
  if (!url) return refuse(LAUNCH_NO_ACTIVITY);
  return { ok: true, kind, url, text: kind === "call"
    ? `📞 [Call the agent](${url}) — your private call link; it expires in 10 minutes. The call is logged into this conversation.`
    : `**Activity**: [Open your Activity page](${url}) — a sign-in link for you only; it expires in 10 minutes.` };
}

export type ReplyButtonClick = LaunchRequest & { conversationId: string };
export type ReplyButtonAccess = { ok: true } | { ok: false; text: string };

/**
 * May the person who clicked a reply's Dashboard or Call button use it? The ONE rule, for every
 * chat system. `click.userId` is the account the chat system's verified click names, never one
 * the card carries. It passes when that account itself may talk in the conversation right now:
 * the conversation service admits it (approval, the channel's access policy, live membership),
 * and a message it typed in that thread would be admitted too. A linked account never stands in.
 */
export async function replyButtonAccess(click: ReplyButtonClick, overrides: Partial<LaunchDeps> = {}): Promise<ReplyButtonAccess> {
  const deps = { ...defaultDeps(), ...overrides };
  const userId = String(click.userId || ""), channelId = String(click.conversationId || "");
  const denied: ReplyButtonAccess = { ok: false, text: click.kind === "call" ? LAUNCH_CALL_DENIED : LAUNCH_DASHBOARD_DENIED };
  if (!userId || !channelId) return denied;
  try {
    const person = { client: click.connector ?? undefined, userId, name: click.userName || "" };
    const { actor, entry, isDM } = await deps.admit(person, channelId, "", denied.text);
    if (actor.userId !== userId) return denied;
    if (await deps.talkDenial({ userId, slug: String(entry?.slug || ""), isDM: Boolean(isDM), threadKey: String(click.threadKey || "") })) return denied;
  } catch (error) {
    // Access that could not be checked is not a refusal of the person: say so.
    if (Number((error as { status?: unknown })?.status) === 503) return { ok: false, text: LAUNCH_CALL_UNSURE };
    // The conversation service admits approved accounts. A guest of this conversation may still
    // open their own Activity from it; a call stays with approved accounts.
    if (click.kind !== "dashboard") return denied;
    try {
      const user = await deps.loadUser(userId);
      if (isMemberAccount(user)) return denied;
      const guest = await guestAdmitted(deps, click);
      // A named guest the gateway has no record of yet cannot be signed in: say what to do.
      if (guest === "yes" && !user) return { ok: false, text: LAUNCH_GUEST_UNKNOWN };
      return guest === "yes" ? { ok: true } : guest === "unsure" ? { ok: false, text: LAUNCH_CALL_UNSURE } : denied;
    } catch { return denied; }
  }
  return { ok: true };
}

/** A reply button's click, answered: the clicker's own private link, or a plain refusal. */
export async function replyButtonLaunch(click: ReplyButtonClick, overrides: Partial<LaunchDeps> = {}): Promise<Launch> {
  const access = await replyButtonAccess(click, overrides);
  return access.ok ? activityLaunch(click, overrides) : { ok: false, kind: click.kind, text: access.text };
}
