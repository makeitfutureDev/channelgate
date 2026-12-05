// A person's private sign-in link to their Activity dashboard, asked for from a chat system: the
// typed `/dashboard` and `/call` commands (chat-home.ts) and a reply's own Dashboard and Call
// buttons where a chat system renders them. One rule for every chat system, the one Slack's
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
//   - the link is short-lived and bound to that account. This module only builds the words: the
//     caller delivers them where nobody else can read them, and never posts them anywhere else.
//
// A refusal is a plain sentence and never carries a link.
import { getUser } from "../config/store.js";
import { voiceCallsAvailable } from "../config/settings.js";
import { conversationService, type ConversationService } from "./conversations.ts";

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
};

export const LAUNCH_NOT_APPROVED = "The Activity dashboard is for approved users. An administrator can approve you.";
export const LAUNCH_NO_ACTIVITY = "The Activity dashboard is not available on this gateway right now. An administrator can check its Public URL and this chat system's connection.";
export const LAUNCH_NO_CALLS = "Voice calls are not enabled on this gateway. Ask an administrator to turn them on under Settings → Voice calls.";
export const LAUNCH_CALL_DENIED = "You are not authorized to call the agent from this conversation.";
export const LAUNCH_CALL_UNSURE = "Your access to this conversation could not be confirmed right now. Try again in a moment.";

const defaultDeps = (): LaunchDeps => ({
  loadUser: async (userId) => (getUser as (id: string) => Promise<any>)(userId).catch(() => null),
  voiceAvailable: () => Boolean((voiceCallsAvailable as () => unknown)()),
  admit: (...args) => conversationService().admit(...args),
  // Loaded on use: the Activity router reaches every chat surface.
  grantUrl: async (args) => (await import("../web/activity.js")).createAccountActivityUrl(args),
  callPath: async (channelId, threadKey = "") => (await import("../web/activity-launch.ts")).activityCallPath(channelId, threadKey),
});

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
  let url = "";
  try { url = safeLink(await deps.grantUrl({ platform, userId, ...(next ? { next } : {}) })); } catch { url = ""; }
  if (!url) return refuse(LAUNCH_NO_ACTIVITY);
  return { ok: true, kind, url, text: kind === "call"
    ? `📞 [Call the agent](${url}) — your private call link; it expires in 10 minutes. The call is logged into this conversation.`
    : `**Activity**: [Open your Activity page](${url}) — a sign-in link for you only; it expires in 10 minutes.` };
}
