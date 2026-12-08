// Long-lived credentials a person mints for themselves from inside a conversation: the HTTP run
// API token and the personal skill catalog token (`add_credential` with type `api_token` or
// `skill_token`, src/mcp/tools/credentials.ts).
//
// Both return a bearer value into the run that asked, and both outlive that run: a token keeps
// acting as its owner until someone revokes it. Two rules live here, once, for every such tool:
//
//  1. WHO MAY ASK. Only a turn a person started by writing in this conversation — the chat
//     system's own watched, authenticated foreground turn. A schedule, a loop tick, a background
//     agent, a continuation, a recovery or diagnosis turn, a memory review, a run API call, a
//     voice or relayed request and an SSH session all carry a verified author too, but nobody is
//     reading them, so injected content could turn one unwatched run into a standing credential.
//  2. EVERYONE SEES IT. Each creation is announced in the thread it was asked in: who, which kind
//     of credential, its label and id — never the value. A notice that cannot be posted is
//     logged and reported to the caller; it never hides the result.
//
// Listing and revoking stay available from any run: they hand out nothing and only reduce.
import { getUser } from "../config/store.js";
import { logEvent } from "../util/logger.js";
import { platformOfConversation } from "../platforms/ids.js";
import { platformOr } from "../platforms/registry.js";
import { liveConnector } from "../platforms/live.js";
import { postNotice } from "../platforms/notify.js";
import { notifyMention, noticeWithMention, slackNotifyMarkup } from "../platforms/notify-mentions.ts";
import { threadForkOrigin } from "./thread-fork-approvals.js";

/** The daemon IPC kind (and `/internal/<kind>` route) a tool asks for the thread notice through. */
export const CREDENTIAL_NOTICE_IPC = "credential-notice";

interface CredentialKind { what: string; scope: string; revoke: string }
const CREDENTIAL_KINDS: Record<string, CredentialKind> = {
  api_token: {
    what: "an HTTP run API token for this conversation",
    scope: "Runs started with it act as them here until it is revoked.",
    revoke: "its owner, a channel manager or an admin can revoke it (`remove_credential`)",
  },
  skill_token: {
    what: "a personal skill catalog token",
    scope: "It reaches the skill catalog as them until it is revoked.",
    revoke: "its owner can revoke it (`remove_credential`), and an admin can in the admin UI",
  },
};
export type CredentialKindId = "api_token" | "skill_token";

// What each refused origin is, in words a person recognizes. An origin missing here is still
// refused: the rule is an allowlist of one, this map only improves the sentence.
const UNATTENDED: Record<string, string> = {
  schedule: "a scheduled or looping run",
  loop_tick: "a scheduled or looping run",
  background_agent: "a background agent",
  continuation: "a follow-up turn the gateway started on its own (a finished background job, a reminder or a nudge)",
  approved_continuation: "a follow-up turn the gateway started on its own after a server approval",
  recovery: "a turn the gateway replayed after a restart",
  diagnosis: "the gateway's own diagnosis run",
  memory_review: "the memory review",
  agent_message: "a message from another channel's agent",
  api_foreground: "a run started through the HTTP run API",
  voice_call: "a request spoken in a voice call",
  dm_request: "a request relayed from another conversation",
  ssh_session: "an SSH session",
  msteams_meeting_transcript: "a meeting transcript run",
  approval: "a saved approval",
};

export interface CredentialRunContext {
  channelId?: string; slug?: string; createdBy?: string; threadKey?: string; origin?: string;
  principalTrusted?: boolean; toolset?: string;
  daemon?: { available?: (kind: string) => boolean; call?: (kind: string, body: unknown) => Promise<unknown> } | null;
}

/** Whether this run is a person's own watched foreground turn in the conversation it runs in. */
export function isPersonForegroundTurn(ctx: CredentialRunContext): boolean {
  if (ctx?.principalTrusted !== true || !ctx.createdBy || !ctx.channelId || !ctx.threadKey || !ctx.origin) return false;
  if (ctx.toolset !== undefined && ctx.toolset !== "full") return false;
  return ctx.origin === threadForkOrigin(platformOfConversation(ctx.channelId));
}

/** Why this run may not mint a credential — "" when it may. */
export function credentialOriginRefusal(ctx: CredentialRunContext): string {
  if (isPersonForegroundTurn(ctx)) return "";
  const label = platformOr(platformOfConversation(ctx?.channelId || "")).label;
  const run = UNATTENDED[String(ctx?.origin || "")] || "a run nobody is watching";
  return `🚫 A token can only be created in a turn a person started by writing in this ${label} conversation, and this is ${run}. `
    + "A token outlives the run that made it and keeps acting as its owner, so an unattended run never mints one. Nothing was created. "
    + `To get one, the person who will own it asks for it in a message here. Listing and revoking tokens still work from this run.`;
}

// A label is caller-supplied text shown in a shared thread: keep it short and free of anything a
// chat surface could read as markup or a mention.
const plainLabel = (value: unknown): string => String(value ?? "").replace(/[<>`*_~|[\]()\\\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);

export interface CredentialNotice { channelId?: string; threadKey?: string; createdBy?: string; kind?: string; name?: string; id?: number | string }
type Post = (target: unknown, message: Record<string, unknown>) => Promise<unknown>;
interface NoticeDeps {
  post?: Post;
  connectorFor?: (platform: string) => unknown;
  loadUser?: (id: string) => Promise<{ name?: string } | null | undefined>;
}

/**
 * Daemon side: post the notice into the thread the credential was asked in. Resolves `{ ok: true }`
 * once the chat system accepted it and throws otherwise, so the caller can log why.
 */
export async function postCredentialNotice(notice: CredentialNotice,
  { post = postNotice as Post, connectorFor = liveConnector as (platform: string) => unknown, loadUser = getUser as NoticeDeps["loadUser"] }: NoticeDeps = {}): Promise<{ ok: true }> {
  const conversationId = String(notice?.channelId || "");
  const threadKey = String(notice?.threadKey || "");
  const creator = String(notice?.createdBy || "");
  const kind = CREDENTIAL_KINDS[String(notice?.kind || "")];
  if (!conversationId || !creator || !kind) throw new Error("the notice names no conversation, person or known credential kind");
  const platform = platformOfConversation(conversationId);
  const connector = connectorFor(platform);
  if (!connector) throw new Error(`${platformOr(platform).label} is not connected`);
  const label = plainLabel(notice.name);
  const id = /^\d{1,12}$/.test(String(notice.id ?? "")) ? ` (#${notice.id})` : "";
  const named = label ? `: “${label}”${id}` : id;
  const tail = `${kind.scope} If this was not expected, ${kind.revoke}. The gateway shows a token's value once, to the person who asked, and never in this notice.`;
  let message: { text: string; mentions?: unknown[] };
  if (slackNotifyMarkup(conversationId)) {
    message = { text: `🔑 <@${creator.replace(/[^A-Za-z0-9_]/g, "")}> created ${kind.what}${named}. ${tail}` };
  } else {
    const mention = await notifyMention(conversationId, { notify: "user", notifyUserId: creator }).catch(() => null);
    const user = mention || !loadUser ? null : await loadUser(creator).catch(() => null);
    // The surface's own mention leads the sentence; without one the person is named in words.
    const lead = mention ? "created" : `🔑 **${plainLabel(user?.name || creator)}** created`;
    message = noticeWithMention(conversationId, `${lead} ${kind.what}${named}. ${tail}`, mention);
  }
  // Nobody continues a session under this notice, so it is not remembered as the bot's own post.
  const posted = await post(connector, { conversationId, threadKey, ...message, ownPost: false });
  if (!posted) throw new Error("the chat system did not accept the notice");
  return { ok: true };
}

/**
 * Tool side: ask the daemon for the notice and report whether it was posted. Never throws — the
 * credential already exists, and a notice that failed must not hide it from the person who asked.
 */
export async function announceCredential(ctx: CredentialRunContext, { kind, name, id }: { kind: CredentialKindId; name?: string; id?: number | string }): Promise<boolean> {
  try {
    if (!ctx.daemon?.available?.(CREDENTIAL_NOTICE_IPC) || typeof ctx.daemon.call !== "function") throw new Error("the gateway daemon cannot be reached from this run");
    const answer = await ctx.daemon.call(CREDENTIAL_NOTICE_IPC, { channelId: ctx.channelId, threadKey: ctx.threadKey, createdBy: ctx.createdBy, kind, name, id }) as { ok?: boolean; error?: string } | null;
    if (answer?.ok !== true) throw new Error(String(answer?.error || "the notice was not posted"));
    return true;
  } catch (error) {
    try {
      await logEvent("credential_notice_failed", { channel: ctx.channelId || "", slug: ctx.slug || "", author: ctx.createdBy || "", kind, id: id ?? "",
        error: String((error as Error)?.message || error).slice(0, 300) });
    } catch { /* the audit row is best effort; the creation itself is already logged */ }
    return false;
  }
}

/** What a create tool appends to its result when the thread notice could not be posted. */
export const CREDENTIAL_NOTICE_MISSING = "\n\n⚠️ The gateway could not post its notice about this token in the thread (logged for the admins). Say in your reply that you created it, with its name and id.";

// What the person must read in the reply that answers a credential tool. A model summarizes a
// tool result; left to it, the revoke line, the example or the lifetime were dropped on both
// harnesses (live QA, 0.7.3). So a create result leads with the exact text for the reply, framed
// so it is unmistakably the reply's and not the model's notes. A value inside it (a token, a
// share link's URL) is the one place that value is ever shown: the frame says never anywhere else.
export const RELAY_OPEN = "Tell the person exactly this in your reply: every line between the two rules, word for word, nothing left out, shortened or summarized. "
  + "It is the only place this is ever shown: never repeat a token or a link in a progress update, a file, memory or a later message.";
export const RELAY_RULE = "-----";

/** A create result: the gateway's own facts first, then the framed text the reply must carry. */
export function relayToPerson(facts: string, block: string): string {
  return `${facts}\n\n${RELAY_OPEN}\n${RELAY_RULE}\n${block}\n${RELAY_RULE}`;
}
