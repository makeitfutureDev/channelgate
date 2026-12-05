// Voice auto-start, decided once for every chat system. A person who opted in (`voiceAutoStart`
// on their own user record, off by default: src/gateway/settings/personal.ts) can send a voice
// clip as a REPLY in a thread where this agent answered last, and the agent starts without an
// @mention or a reaction, exactly as a mention would start it. Never on a top-level message (that
// would answer every clip anyone posts), never in a direct message (it needs no mention), never
// when the clip mentions anyone (it is addressed to them), and never in a thread where another
// agent spoke after this one: two agents in one thread must not both pick up the same clip.
//
// What differs between chat systems is declared on the adapter (contract.js): `voiceClips` (a
// voice message arrives as an audio attachment) and `unmentionedThreadReplies` (whether an
// unmentioned thread reply reaches the gateway at all, and under what setup). What a caller
// supplies are the facts of one message and three ports: the author's record, "did this agent
// answer last in the thread", and, where admission is not checked right after, "may this person
// talk here". Slack answers the thread question from Slack's own thread replies
// (src/slack/voice-auto-trigger.js); Teams and Google Chat answer it from the gateway's own
// records (gateway/thread-speaker-store.ts) through `admitsVoiceAutoStart` below, which the
// shared intake (ingest.js) asks at its mention gate.
import { isAudioFile } from "../gateway/transcribe.js";
import { userVoiceAutoStartEnabled } from "../config/user-preferences.js";
import { getChannelEntry, getChannelMeta, getUser } from "../config/store.js";
import { checkMessageAdmission } from "../gateway/message-flow.ts";
import { agentSpokeLastInThread } from "../gateway/thread-speaker-store.ts";
import { PLATFORM_IDS, platformLabel, platformSupports } from "./registry.js";

type Awaitable<T> = T | Promise<T>;

/** One attachment as every transport describes it (inbound.js). */
export interface VoiceClipAttachment { name?: string; contentType?: string }

/** The facts of one message that decide whether it is a voice-clip reply at all. */
export interface VoiceClipFacts {
  platform: string;
  /** The message's author ("" = none we could attribute). */
  userId: string;
  /** The author is an app or bot, this one or another agent. */
  fromApp: boolean;
  /** A new message a person sent (not an edit, a reaction or another event). */
  newMessage: boolean;
  isDM: boolean;
  /** A reply inside a thread, not the message that started it. */
  threadReply: boolean;
  /** The message mentions a person or another app (a mention of this agent would have started it already). */
  mentionsPerson: boolean;
  attachments: readonly VoiceClipAttachment[];
}

export type VoiceAutoStartRefusal =
  | "unsupported" | "no-author" | "app-author" | "not-a-new-message" | "direct-message" | "top-level"
  | "mentions-person" | "no-voice-clip" | "setting-off" | "may-not-talk" | "agent-not-last";

export type VoiceAutoStartDecision = { start: true } | { start: false; reason: VoiceAutoStartRefusal };

export interface VoiceAutoStartPorts {
  /** The author's user record (null when unknown). */
  loadUser?: (userId: string) => Promise<unknown>;
  /** Did THIS agent post the most recent agent message in the message's thread? */
  agentAnsweredLast: () => Awaitable<boolean>;
  /** May the author talk here? Omitted where the caller's own admission runs right after. */
  mayTalk?: () => Awaitable<boolean>;
}

/** Does this chat system deliver a voice clip replied into a thread without a mention at all? */
export function voiceAutoStartAvailable(platform: string): boolean {
  return platformSupports(platform, "voiceClips") !== "none" && platformSupports(platform, "unmentionedThreadReplies") !== "none";
}

// Container extensions a screen recording or video shares with audio. Without an audio/* content
// type (Teams channel files arrive as application/…) they are not taken for a voice clip, so a
// video replied into the agent's thread does not start it on any chat system.
const AMBIGUOUS_CONTAINER = /\.(mp4|webm|mpeg)$/i;

/** Is any of these attachments a voice clip (an audio file, by content type or extension)? */
export function hasVoiceClip(attachments: readonly VoiceClipAttachment[] | null | undefined): boolean {
  return Array.isArray(attachments) && attachments.some((file) => {
    if (!file || !isAudioFile({ name: file.name, mimetype: file.contentType })) return false;
    return /^audio\//i.test(String(file.contentType || "").trim()) || !AMBIGUOUS_CONTAINER.test(String(file.name || "").trim());
  });
}

/**
 * The cheap, synchronous part: why this message is not a voice-clip reply in a thread, or null
 * when it is one. Everything that reads the database or a chat system comes after it.
 */
export function voiceClipRefusal(facts: VoiceClipFacts | null | undefined): VoiceAutoStartRefusal | null {
  if (!facts || typeof facts !== "object") return "no-author";
  if (!voiceAutoStartAvailable(facts.platform)) return "unsupported";
  if (!facts.userId) return "no-author";
  if (facts.fromApp) return "app-author";
  if (!facts.newMessage) return "not-a-new-message";
  if (facts.isDM) return "direct-message";
  if (!facts.threadReply) return "top-level";
  if (facts.mentionsPerson) return "mentions-person";
  if (!hasVoiceClip(facts.attachments)) return "no-voice-clip";
  return null;
}

export function isVoiceClipCandidate(facts: VoiceClipFacts | null | undefined): boolean {
  return voiceClipRefusal(facts) === null;
}

/**
 * Should this unmentioned message start a turn under its author's voice auto-start setting?
 * The author's own setting is read before anything that costs a chat-system call.
 */
export async function decideVoiceAutoStart(facts: VoiceClipFacts, ports: VoiceAutoStartPorts): Promise<VoiceAutoStartDecision> {
  const refusal = voiceClipRefusal(facts);
  if (refusal) return { start: false, reason: refusal };
  const user = typeof ports.loadUser === "function" ? await ports.loadUser(facts.userId).catch(() => null) : null;
  if (!(userVoiceAutoStartEnabled as (user: unknown) => boolean)(user)) return { start: false, reason: "setting-off" };
  if (ports.mayTalk && !(await ports.mayTalk())) return { start: false, reason: "may-not-talk" };
  if (!(await ports.agentAnsweredLast())) return { start: false, reason: "agent-not-last" };
  return { start: true };
}

// ── The shared intake's binding (Teams, Google Chat) ─────────────────────────────────────────

/** An inbound message as the transports produce it (inbound.js makeInbound). */
export interface InboundVoiceMessage {
  platform: string;
  conversationId: string;
  isDM: boolean;
  trigger?: string;
  threadKey?: string;
  threadReply?: boolean;
  userId: string;
  fromApp?: boolean;
  mentions?: readonly { bot?: boolean }[];
  attachments?: readonly VoiceClipAttachment[];
}

export function inboundVoiceClipFacts(message: InboundVoiceMessage): VoiceClipFacts {
  return {
    platform: message.platform,
    userId: String(message.userId || ""),
    fromApp: message.fromApp === true,
    newMessage: (message.trigger || "message") === "message",
    isDM: message.isDM === true,
    threadReply: message.threadReply === true && Boolean(message.threadKey),
    // ANY mention: the intake asks this rule only when this agent was not mentioned, and a chat
    // system may mark another app's mention `bot` too (Google Chat), as Slack refuses any <@U…>.
    mentionsPerson: (message.mentions || []).length > 0,
    attachments: message.attachments || [],
  };
}

/**
 * The mention gate's voice exception for the shared intake: the author may talk in this
 * conversation and thread (the same admission a typed message meets, so a refused person is not
 * answered with a refusal for a clip they did not address to the agent), and the gateway's own
 * records say this agent answered last in the thread.
 */
export async function admitsVoiceAutoStart(message: InboundVoiceMessage, {
  loadUser = getUser as (id: string) => Promise<unknown>,
  agentAnsweredLast = () => agentSpokeLastInThread(message.conversationId, String(message.threadKey || "")),
}: { loadUser?: (id: string) => Promise<unknown>; agentAnsweredLast?: () => Awaitable<boolean> } = {}): Promise<boolean> {
  const decision = await decideVoiceAutoStart(inboundVoiceClipFacts(message), {
    loadUser,
    agentAnsweredLast,
    mayTalk: async () => {
      const entry = await (getChannelEntry as (id: string) => Promise<{ slug: string } | null>)(message.conversationId);
      if (!entry) return false;
      const meta = await (getChannelMeta as (slug: string) => Promise<Record<string, unknown> | null>)(entry.slug);
      if (!meta) return false;
      const admission = await checkMessageAdmission({ actorId: message.userId, isDM: message.isDM, meta, slug: entry.slug, threadKey: String(message.threadKey || "") });
      return admission.denial === null;
    },
  });
  return decision.start;
}

/** Where the setting applies, said once for every surface that shows it (the Activity page). */
export function voiceAutoStartReach(platforms: readonly string[] = PLATFORM_IDS): string {
  const names = (ids: string[]): string => ids.map((id) => platformLabel(id)).join(ids.length > 2 ? ", " : " and ");
  const supported = platforms.filter((id) => voiceAutoStartAvailable(id));
  const always = supported.filter((id) => platformSupports(id, "unmentionedThreadReplies") === "always");
  const configured = supported.filter((id) => platformSupports(id, "unmentionedThreadReplies") === "all-message-events");
  const parts: string[] = [];
  if (always.length) parts.push(`on ${names(always)} in any thread`);
  if (configured.length) parts.push(`on ${names(configured)} in channel and space threads, once an administrator has turned on delivery of messages that do not mention the app`);
  return parts.length ? `Works ${parts.join("; ")}.` : "Not available on the chat systems connected here.";
}
