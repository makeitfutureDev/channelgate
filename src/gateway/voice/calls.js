// Live voice calls with a channel's agent.
//
// A call is a browser session (web/activity.js serves the overlay and relays audio) bound to ONE
// conversation (on any chat system) and ONE thread at a time. The daemon holds the Gemini Live session, so the
// API key never reaches a browser and every tool the voice model calls runs here with the
// caller's own identity. The voice model only converses, navigates and dispatches: a `run_task`
// call becomes an ordinary engine turn in the bound thread, authored by the caller (origin
// `voice_call`), in the channel's own container under its mode, secrets and queue — exactly what
// a typed message in that thread would do.
//
// Navigation (phase 2): the voice sees what the caller sees on their Activity page — their own
// conversations — and can list, search (a whole channel when asked) and SWITCH the call to another
// thread or channel. Every switch is admitted by the same `accessContext().allows()` rule as the
// Dashboard button (or, for a thread found by a channel-wide search, the caller's access to that
// channel); nothing on this path widens access.
//
// Everything said is logged in two places, linked to each other (../conversation-hubs.ts):
//   - the call's RECORD, a thread in the caller's own direct message with the agent, opened when
//     the call starts: at the end it holds the whole transcript, every request with its outcome
//     and a link to each channel's hub;
//   - one HUB thread per channel the call works in, opened the first time something is said or
//     sent there and reused when the call comes back: the transcript of the time spent in that
//     channel and a line per request and per outcome.
// A spoken request is posted into its target thread under the caller's name and picture with a
// link to the hub — nothing else of the call lands in the threads it works with. A one-line
// record of the call is also saved to the caller's own DM memory.
import { finishActiveRun } from "../active-runs.js";
import { isForceStopping } from "../shutdown.js";
import { createConversationService, channelLabel, isDirectRequest, INITIAL_CONVERSATIONS, MAX_CONVERSATION_ID_CHARS, MAX_LISTED_CONVERSATIONS, MAX_REQUEST_CHARS } from "../conversations.ts";
import { delegatedKind } from "../delegated-turn.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getVoiceCallConfig, voiceProviderState } from "../../config/settings.js";
import { harnessListText, offeredHarnesses } from "../settings/runtime.ts";
import { getChannelEntry, getChannelMeta, getUser, listChannels } from "../../config/store.js";
import { userVoicePreferences } from "../../config/user-preferences.js";
import { asConnector, postDirectMessage, postNotice } from "../../platforms/notify.js";
import { conversationSurface } from "../../platforms/conversation-surface.ts";
import { platformOfConversation } from "../../platforms/ids.js";
import { DEFAULT_PLATFORM, platformLabel } from "../../platforms/registry.js";
import { runMessage } from "../run.js";
import { runQueue } from "../thread-turn-owner.ts";
import { recordUsage } from "../usage.js";
import { logEvent } from "../../util/logger.js";
import { effectiveWorkDir } from "../folders.js";
import { memoryEnabled, updateChannelMemory } from "../channel-memory.js";
import { readNoFollow } from "../safe-fs.js";
import { createGeminiLiveSession, estimateVoiceCost } from "./gemini-live.js";
import { startChatgptLiveCall } from "./chatgpt-live.ts";
import { CHATGPT_VOICE_ENGINE, GEMINI_VOICE_ENGINE, VOICE_PROVIDER_LABELS, chooseVoiceProvider } from "./providers.ts";
import { channelNameFrom, routeDelegation } from "./delegation-router.ts";
import { asksAgentToCheck, checkSpokenRequest, isConfirmation, isSpokenYes } from "./request-check.ts";
import { UNSENT_CORRECTION, unbackedDispatchClaim } from "./dispatch-claim.ts";
import { asksForRuntimeChange, settingsAnswer } from "./settings-request.ts";
import { createVoiceSettings, SETTING_PLAN_TTL_MS, voiceSettingsRule, voiceSettingsTools } from "./settings-tools.ts";
import { VOICE_SETTINGS_CONFIRMED_PHRASE, VOICE_TASK_EFFORT, buildVoiceTaskText, describeActivity } from "./voice-task.ts";
import { callUsedMs, chatgptVoiceMeter, describeVoiceMeter, recordChatgptCallUsage, recordChatgptLimit, setLiveChatgptUsageSource } from "./voice-minutes.ts";
import { saveCallHistory } from "./history.js";
import { matchesPhrase, voicePhrases } from "./mute-words.ts";
import { createUnmuteListener, unmuteListenerAvailable } from "./unmute-listener.ts";
import { callSession, createHubs, databaseHubStore } from "../conversation-hubs.ts";

export const VOICE_CALL_ORIGIN = "voice_call";
export const VOICE_ENGINE = GEMINI_VOICE_ENGINE;
export { INITIAL_CONVERSATIONS, MAX_LISTED_CONVERSATIONS, MAX_REQUEST_CHARS };
export const MAX_TRANSCRIPT_POST_CHARS = 2_800;
// A transcript is posted as at most this many messages (a hub's segment, the record's whole call).
const MAX_TRANSCRIPT_POSTS = 6;
// How a spoken request reads in its thread and in the notices about it.
// Read when used, never at load: this module and the delegated-turn one sit on an import cycle.
const voiceWords = () => delegatedKind(VOICE_CALL_ORIGIN).words;
const MAX_TRANSCRIPT_ENTRIES = 400;
const MAX_TASKS_PER_CALL = 20;
// Tasks in ONE thread wait on that thread's run queue like typed messages, so more than three
// pending there only delays them; tasks in different threads run in parallel and must never be
// held back by another thread's backlog (the global run slots are the only shared limit).
const MAX_RUNNING_TASKS_PER_THREAD = 3;
const RESULT_TO_MODEL_CHARS = 1_500;
const END_CALL_GRACE_MS = 4_000;
// After the voice's turn, a moment for a run_task that ends the turn to arrive before its words are checked.
const CLAIM_CHECK_MS = 1_500;
export const SUSPEND_GRACE_MS = 45_000;
// A ChatGPT call waits this long for the browser's WebRTC offer before it is dropped.
const OFFER_TIMEOUT_MS = 30_000;
// Quiet "the agent is <doing X>" context pushed to a ChatGPT voice at most this often per task.
const ACTIVITY_CONTEXT_MS = 20_000;
const MAX_DELEGATIONS_REMEMBERED = 200;
// The caller's speech counts as one utterance until it has been quiet this long; only a whole
// utterance can be a mute phrase.
export const MUTE_UTTERANCE_MS = 900;
// What both voices are told about muting by voice (mute-words.ts): the gateway does it, they
// acknowledge it in one word and never treat it as a request.
const VOICE_MUTE_RULE = "When the caller says only a mute phrase (\"mute\", \"mute the microphone\", \"oprește microfonul\" or the like) the gateway mutes their microphone itself: answer with the single word \"Muted\" in their language and nothing else; never treat it as a task, a delegation or a goodbye. While muted you hear nothing. The gateway listens for the unmute phrase on its own; when a [gateway] message says the caller unmuted, say in a few words that you are listening again.";

// What counts as something to send to the agent, for both voices: only a request. A remark that asks
// for nothing ("This is the first thread", "I'm back", "OK") is conversation; sent as a task it
// would land in the thread as a visible message the caller never asked for. Call controls (switch,
// mark done, goodbye) are never remarks: GPT-Live reaches them only by delegating.
export const DISPATCH_REQUESTS_ONLY_RULE = "Send work or a question to the agent only when the caller asks for something: a task to do or a question to answer. A statement or remark that asks for nothing (telling you which conversation this is, that they are back, \"OK\", \"thanks\") is conversation, not a request: acknowledge it yourself in a few words and send nothing. Call controls are not remarks and keep their own rules even when said in passing: moving the call to another conversation, marking a thread done, and ending the call when the caller says goodbye or asks to hang up (\"bye, thanks\" ends the call). If you cannot tell whether they want something done, ask them in one short question instead of sending it.";

// A request is sent whole, as the caller said it, and the caller hears back what was sent: a live
// recognizer cut "…the words switch marker bravo seven in the current thread" short and the voice
// sent the shortened text. The gateway also holds back a request that ends mid-phrase
// (request-check.ts); the tail says how each voice sends it after the caller confirms.
const EXACT_REQUEST_BASE = "Send a request in the caller's complete words, never shortened or reworded, keeping every exact word, name, number and marker they said, and only once they have finished speaking. If they stopped mid-sentence, a part was unclear, or the request looks cut off (it ends on a word like \"the\", \"with\" or \"word\", or a word, name or number they asked for seems missing), say back what you heard and ask them to finish or confirm it before sending. Once it is sent, say in a few words what you sent, repeating any exact word, name, number or marker in it, so the caller can correct it.";
export const EXACT_REQUEST_RULE = `${EXACT_REQUEST_BASE} When the gateway answers run_task with sent:false (a remark, or a request that looks cut off), nothing was posted: do what its note says, and call run_task again with confirmed:true only after the caller confirms.`;
export const CHATGPT_EXACT_REQUEST_RULE = `${EXACT_REQUEST_BASE} When the gateway answers that it held a request back (a remark, or a request that looks cut off), nothing was posted: ask the caller as its note says, then delegate their answer; if they confirm with a yes, the gateway sends the held request as it is.`;

// Who answers a request: the agent or the voice's own reading tools. Stated once, early in the
// Gemini briefing, and mirrored in run_task's description. A live voice answered "check what the
// last deploy said and tell me" from a list title of ANOTHER conversation, and "check whether I
// have any unread mail" from the conversation list ("38 unread conversations"), so nothing was
// posted and no turn ran (QA VOICE-PERSONA-01, VOICE-DM-01). Reading tools are for telling the
// caller what a thread or their list already says; everything else is the agent's. In the 0.7.3
// retest the voice answered the same request from the thread's own deploy note, which the
// briefing quotes: the briefing also said to dispatch only what is NOT in a message it has read,
// so the two rules disagreed exactly there. Which one wins is now said in both places.
export const WHO_ANSWERS_RULE = "WHO ANSWERS. Anything the caller asks to be DONE, written, sent, changed, checked, found out or looked up (in mail, a calendar, files, a deploy, a system or any app or account), and anything they want the agent to answer (\"ask the agent\", \"have it check\", \"check …\", \"find out …\"), is a task: send it with run_task, in their words. That holds even when the answer seems to be in a message you have read or that is quoted below: \"check what the last deploy said and tell me\" is a task for the agent, while \"read me what the last deploy said\" is yours to read. Your own reading tools (read_thread, list_conversations, search_conversations) are ONLY for telling the caller what a thread or their list of conversations already says, when they ask to hear it (\"read me the last messages\", \"what did the agent say\", \"what is in my direct messages\", \"what am I working on\"). Mail, an inbox, a calendar or an app is never a conversation: \"do I have unread mail\" is a task, never the conversation list. A conversation's title in a list is not what that conversation says now, and never the answer about the conversation the call is in. When you cannot tell whether they want to hear something or have the agent do or check it, ask: \"Shall I send that to the agent?\" Say that a request was sent, posted or started ONLY after run_task answered status \"started\" for it; the gateway checks this, and when it tells you nothing was sent, correct yourself to the caller at once.";

// A voice that has these tools never refuses in the abstract: "Read me the last messages of the
// Otter thread" was answered "I'm just a language model and can't help with that." twice, while
// "the last messages in this thread" was read (QA CONV-SERVICE-VOICE-01, Codex leg).
export const NO_REFUSAL_RULE = "Never answer that you cannot help, that you are only a language model, or that you cannot see the caller's conversations: listing, searching and reading their conversations, switching the call, sending requests and marking Done are what your tools do. To read a conversation the caller names, call read_thread with its title (or its id from a list); you need not switch to it first. If a tool returns an error, say in a few words what the error says.";
const COMPLETION_RESULT_RULE = "After a request to mark a thread Done, wait for the completion result before explaining the outcome. If completion was refused, repeat the returned reason to the caller. If it was already Done, say so.";
export const CHATGPT_NO_REFUSAL_RULE = "Never answer that you cannot help, that you are only a language model, or that you cannot see the caller's conversations: delegate the request instead — the gateway lists, reads and switches conversations and sends requests for you (\"read me the last messages of the Otter thread\" is a delegation).";

// The gateway prepares a delegation in the call before admitting it as a task.
export const chatgptSettingsConfirmRule = () => `Settings by voice. To change what the current thread or the whole conversation runs on (the harness, meaning ${harnessListText(offeredHarnesses())}, the license, the model or the effort), delegate the caller's exact request to the gateway, prefixed with “Runtime setting:” so it can recognise a change in any language. When it returns a confirmation question, read it back word for word and wait for their answer. Then delegate their complete answer, including any conditions. Only the gateway sends the held request to the agent after a plain yes. When the gateway's answer arrives, tell the caller in one sentence what was changed, or that nothing was changed and why; never say a setting changed before that answer. A question about what the thread or the conversation runs on changes nothing: delegate it as a question, without asking for a yes.`;

// Rows of a list are separate conversations: a live voice merged rows that share a title ("Voice
// call with Apps") under one row's channel and called a page of eight "eight open conversations"
// while the total was 253 (QA CONV-SERVICE-ACTIVITY-01).
const CHATGPT_LIST_READBACK = "Read every returned row aloud in order, starting with its number, then its title, channel and status. The caller can pick one by number or by name.";
export const LIST_ROWS_RULE = "In a list of conversations, each row's channel is the one on that row: when you name conversations, give each its own channel and status, never group rows that share a title under one channel, and read the row's say line when unsure. The list is a page: total is how many there are, and when more is true say that you read only the most recent ones.";

export const TOOL_DECLARATIONS = Object.freeze([
  {
    name: "run_task", nonBlocking: true,
    description: "Hand the channel agent a task OR a question in the conversation the call is currently in. Use it for everything the caller asks to be done, written, sent, changed, checked or looked up (mail, calendars, files, deploys, any app or account) and for every question for the agent. Only when the caller asks to HEAR what a thread or their list of conversations already says (\"read me the last messages\", \"what is in my direct messages\") use read_thread or list_conversations instead; when unsure, ask the caller \"Shall I send that to the agent?\". Never for a statement or remark that asks for nothing. Say it was sent only after this tool answered status \"started\". Send the caller's complete words; when the request looks cut off, ask them first. The gateway answers sent:false, posting nothing, for a remark or a request that ends mid-phrase: ask the caller, then call again with confirmed:true once they confirm. The channel agent is the only source of truth: use this for every agent action except explicit mark_thread_done completion, and for every question whose answer is not literally in a message you have read. A request to check, find out or look something up, or to ask the agent, is sent even when the answer seems to be in a message you have read. It runs in that channel's own environment with its files, tools, memory and credentials, and may take minutes. When the call is at the top level of a channel (no thread yet), the request is posted as a new message in the channel and the call follows its thread. Returns immediately; the result arrives later as a message starting with [gateway].",
    parameters: { type: "object", properties: {
      request: { type: "string", description: "The complete request or question, in the caller's words, with every detail they gave: every exact word, name, number and marker." },
      confirmed: { type: "boolean", description: "true only when the caller confirmed this exact text after you read it back to them (after a sent:false answer)." },
    }, required: ["request"] },
  },
  {
    name: "check_tasks",
    description: "List the tasks dispatched during this call with their status (queued, running, done, failed), how long each has been going, what the agent is doing right now (activity) and a short result summary.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "read_thread",
    description: "Read the most recent messages of ONE conversation, newest last: the one the call is in, or another of the caller's conversations named by its title or its id from a list (\"read me the last messages of the Otter thread\"), without moving the call. Use it before saying anything about what a thread contains, and only report what the messages literally say. It reads only that one thread: to say which threads a channel or the caller's direct messages contain, use list_conversations.",
    parameters: { type: "object", properties: {
      title: { type: "string", description: "Words of the title of the conversation to read, as the caller named it (\"Otter\"). Leave out for the current conversation." },
      id: { type: "string", description: "A conversation id from list_conversations/search_conversations, like C0123ABC:1700000000.123456. Leave out for the current conversation." },
      limit: { type: "integer", description: "How many recent messages to read (1-40, default 15)." },
    } },
  },
  {
    name: "list_conversations",
    description: "List the caller's own conversations (what they see on their Activity page), most recent first. Default: open conversations, 8 of them. Use it when the caller asks what they are working on, what they have open, what is in their direct messages, or wants to pick a conversation. The result's total is how many match in all and more says whether the list was cut: the list is only the first limit of them, never the count; summary says both. Each row carries its own channel, and its say line names it with that channel. places names every place of the matches with its thread count, the caller's direct message (\"Personal conversation with <name>\") first, even when none of its threads is among the rows.",
    parameters: { type: "object", properties: {
      status: { type: "string", description: "open (default, everything not done), working, waiting, error, idle, later, done or all." },
      channel: { type: "string", description: "Only conversations in this channel (name or id), or \"direct messages\" for the caller's own direct message with the agent." },
      limit: { type: "integer", description: "How many to return (1-20, default 8)." },
    } },
  },
  {
    name: "search_conversations",
    description: "Search the caller's own conversations by words in the title or channel name, optionally within one channel. With everything=true it searches EVERY thread the agent took part in within one channel (the named channel, else the one the call is in), not only the caller's — use that when the caller asks to search or find anything in a channel. For content inside messages, dispatch a search to the channel agent with run_task instead.",
    parameters: { type: "object", properties: {
      query: { type: "string", description: "Words to look for in the conversation title or channel name." },
      channel: { type: "string", description: "Only conversations in this channel (name or id)." },
      everything: { type: "boolean", description: "Search every thread of the channel the caller can see, not only their own." },
      limit: { type: "integer", description: "How many to return (1-20, default 8)." },
    }, required: ["query"] },
  },
  {
    name: "switch_conversation",
    description: "Move the call to another conversation: an id from list_conversations/search_conversations, or a channel name to go to the top level of that channel, where the next run_task starts a new thread as a visible channel message. When the caller asks to open or go to their direct messages (in any language: \"open my direct messages\", \"go to my DMs\", \"deschide mesajele directe\"), call this at once with channel \"direct messages\": do not list them first and do not ask. Moving to another channel posts what was said so far into this call's hub thread in the channel being left; coming back continues in the same hub. Returns the new conversation's recent messages.",
    parameters: { type: "object", properties: {
      id: { type: "string", description: "A conversation id from the list, like C0123ABC:1700000000.123456." },
      channel: { type: "string", description: "A channel name or id to open a NEW conversation in, or \"direct messages\" for the caller's own direct message with the agent (ignored when id is given)." },
    } },
  },
  {
    name: "mark_thread_done",
    description: "Mark the current thread Done only when the caller explicitly asks to close/complete it. Only its starter may do this; participants can Hide it in Activity instead. Use the exact conversation id from the current binding or list; switch to a different requested thread first. This saves shared completion and mirrors the chat system's done marker where it has one, does not cancel running tasks, delete messages, or end the call. Report only the returned outcome.",
    parameters: { type: "object", properties: {
      id: { type: "string", description: "Exact current conversation id, channel:thread timestamp. Must match the thread the call is in." },
    }, required: ["id"] },
  },
  // What the thread the call is in runs on, through the settings layer (./settings-tools.ts).
  ...voiceSettingsTools(),
  {
    name: "end_call",
    description: "Hang up. Call this only after the caller said goodbye or asked to end the call, after you said a short goodbye.",
    parameters: { type: "object", properties: {} },
  },
]);

const clean = (value, max) => String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim().slice(0, max);
const minutes = (ms) => Math.max(1, Math.round(ms / 60_000));
const httpError = (status, message) => Object.assign(new Error(message), { status });

const STYLE_RULES = Object.freeze({
  brief: "Speak briefly and naturally, like a colleague on the phone: one to three sentences per reply, no lists, no code read aloud, no markdown. Ask one clarifying question when a request is ambiguous; otherwise act.",
  conversational: "Speak naturally and warmly, like a colleague on the phone: a few sentences per reply, more when the caller asks for detail; no lists, no code read aloud, no markdown. Ask one clarifying question when a request is ambiguous; otherwise act.",
  "thinking-partner": "The caller uses you to think out loud. Listen more than you talk: acknowledge in a few words, reflect back what you heard, ask one question at a time, and offer proposals or summaries only when asked or when the caller asks what you think. Never rush them to a decision; a pause is not the end of their turn. No lists, no code read aloud, no markdown.",
});
const PATIENCE_RULES = Object.freeze({
  quick: "Answer as soon as the caller stops; they prefer a fast back-and-forth.",
  normal: "",
  patient: "The caller may pause mid-thought. Wait for them to finish; if a pause runs long, ask gently whether they are done rather than answering a half-sentence.",
});

// A direct message has no channel name: every dashboard and the list show it as "Personal
// conversation with <name>" (src/gateway/activity-names.ts), and that is the name the voice says.
// "your direct messages" is only how the gateway refers to the call's place. One text for both
// providers (Gemini's tools and GPT-Live's delegations).
export const DIRECT_MESSAGE_LABEL_RULE = "The caller's own direct message with the agent (their DM, private or personal messages, in any language) is named \"Personal conversation with <name>\" (\"Personal conversation\" when no name is known), exactly as their Activity page and the list show it. When you name that place, say that label, the name part unchanged, in whatever language the rest of your sentence is in; \"your direct messages\" is how the gateway refers to it, never the name you say, and never say an id, a slug or \"#\" for it. When the caller asks which conversations they have, name it too whenever the list's places show it with threads, even when none of its threads is among the rows.";
export const DIRECT_MESSAGE_RULE = DIRECT_MESSAGE_LABEL_RULE + " When the caller asks to OPEN or go to their direct messages (\"open my direct messages\", \"go to my DMs\", \"deschide mesajele directe\", in any language), call switch_conversation with channel \"direct messages\" at once: it opens them at their top level (the next run_task starts a new thread there); do not list them first and do not ask which one. To open one of its threads, use that thread's id from the list; list_conversations with channel \"direct messages\" lists its threads. When the caller asks what is in their direct messages (their DMs, \"ce am în mesajele directe\"), call list_conversations with channel \"direct messages\" and name its threads by title, even when the call is already in one of them: the conversation labelled \"your direct messages\" that the call is in is only one of those threads, so read_thread or a task result does not answer it. Never say the caller has no direct messages without having tried this.";

// Bound in the caller's DM, "your direct messages" names the call's current place, which is ONE of
// the DM's threads. "What is in my direct messages?" asks for all of them (list_conversations),
// not for the current thread (read_thread) — said where the voice sees the binding.
export const DM_BOUND_NOTE = "The call is in the caller's direct messages, which hold several threads. If they ask what is in their direct messages, call list_conversations with channel \"direct messages\" and name its threads; read_thread reads only the one thread the call is in. When you name this place, say its label from the list (\"Personal conversation with <name>\"), not \"your direct messages\".";

// Every place of a list with how many of its threads match in all, the caller's direct message
// first: said with the page so a direct message whose threads are all older than the page's cut is
// still named (`places` from the conversation service's list()).
const MAX_SPOKEN_PLACES = 12;
export function placesLine(places, kind = "open") {
  if (!Array.isArray(places) || !places.length) return "";
  const shown = places.slice(0, MAX_SPOKEN_PLACES).map((p) => `${p.channel}: ${p.threads} ${kind} thread${p.threads === 1 ? "" : "s"}${p.listed >= p.threads ? "" : p.listed ? ` (${p.listed} in the rows)` : " (none in the rows)"}`);
  const rest = places.length - shown.length;
  return `By place: ${shown.join("; ")}${rest > 0 ? `; and ${rest} more place${rest === 1 ? "" : "s"}` : ""}.`;
}

// How many open conversations the caller has in all, said beside the page of the newest. The
// briefing is the voice's only knowledge until it calls a tool: a page of eight with no count
// reads as "you have eight", while the caller may have hundreds (the list's own total is known).
export function briefingCount(shown, total) {
  const all = Number.isInteger(total) && total >= shown ? total : null;
  if (all === null) return { heading: "The caller's most recent open conversations", rest: "" };
  if (all === shown) return { heading: `The caller has ${all} open conversation${all === 1 ? "" : "s"} in all, listed here`, rest: "" };
  return { heading: `The caller has ${all} open conversations in all; these are only the ${shown} most recent`,
    rest: `When asked how many conversations they have, say ${all}, never ${shown}.` };
}

// Where the call is, as the voice is told it: the conversation AND the thread's title, so "the
// Otter thread" can be recognised as the current one. In the caller's DM the label "your direct
// messages" names only one of its threads.
// The conversation is named with its own chat system (`channelId` is the stored, namespaced id,
// src/platforms/ids.js); without an id the sentence names none.
function whereSentence({ channelName, channelId = "", title = "", topLevel = false, isDM = false }, firstAction) {
  const where = `${channelId ? `the ${platformLabel(platformOfConversation(channelId))} conversation` : "the conversation"} ${channelName}`;
  if (topLevel) return `The call is currently in ${where}, at the ${isDM ? "top level of the caller's direct messages" : "channel's top level"}: the first ${firstAction} is posted as a new message there and the call then follows that thread.`;
  const thread = title ? `, in the thread "${clean(title, 160)}"` : "";
  return `The call is currently in ${where}${thread}${isDM ? " — one thread of the caller's direct messages, which hold several" : ""}.`;
}

export function buildSystemInstruction({ callerName, channelName = "", channelId = "", title = "", isDM = false, conversationId = "", topLevel = false, agentName = "the channel agent", isAdmin = false, threadContext = "", conversations = [], conversationsTotal = null, places = [], preferences = null, history = [] }) {
  const prefs = preferences || {};
  const style = Object.hasOwn(STYLE_RULES, prefs.style) ? STYLE_RULES[prefs.style] : STYLE_RULES.brief;
  const language = prefs.language ? `Speak ${prefs.language} by default; if the caller switches language, follow them.` : "Speak the language the caller uses.";
  const patience = Object.hasOwn(PATIENCE_RULES, prefs.patience) ? PATIENCE_RULES[prefs.patience] : "";
  const own = prefs.instructions ? `The caller's own instructions for how to treat them on a call (follow them unless they conflict with the rules above):\n${prefs.instructions}` : "";
  const recent = Array.isArray(history) && history.length ? `From the caller's own memory, their recent calls (use for continuity, never read aloud unless asked):\n${history.map((line) => `- ${line}`).join("\n")}` : "";
  const bound = Boolean(channelName);
  const count = briefingCount(conversations.length, conversationsTotal);
  const list = conversations.length
    ? `${count.heading} (ids for switch_conversation; a title only helps find a conversation, it is not what that conversation says now and never answers a question about the conversation the call is in):\n${conversations.map((c, i) => `${i + 1}. [${c.id}] ${c.channel} — ${c.title || "Untitled"} (${c.status}${c.lastActivity ? `, ${c.lastActivity}` : ""})`).join("\n")}\n${placesLine(places) ? `${placesLine(places)}\n` : ""}${count.rest ? `${count.rest} ` : ""}Use list_conversations or search_conversations for more or for older ones.`
    : "The caller has no tracked conversations yet; list_conversations will say so.";
  return [
    `You are the voice connection between ${callerName}${isAdmin ? " (an organization admin)" : ""} and ${agentName}, the ChannelGate agent working in their chat conversations. You are NOT that agent and you do not have its knowledge, files, tools or memory: you are the phone line between the caller and the agent running in the current conversation. ${bound ? whereSentence({ channelName, channelId, title, topLevel, isDM }, "task you dispatch") : "The call is not in any conversation yet: ask which one to open, or offer the list below."} Everything you dispatch runs in the current conversation as a visible message there, under the caller's name. What is said and sent is collected in this call's hub thread in each channel and in the call's record in the caller's direct message.`,
    WHO_ANSWERS_RULE,
    "Assume nothing. You know exactly three things: this briefing, the messages you have read with read_thread (or that are quoted below), and what tools return. Never infer, extend, complete or guess beyond them, and never present a plausible answer as fact. When you report what a conversation contains, say only what its messages literally say and attribute it (\"the agent wrote…\", \"you asked…\"). If the caller asks for any detail, status, reason, file, number or decision that is not in a message you have read, do not answer from your own knowledge: dispatch the question to the channel agent with run_task, say that you asked it, and relay its reply when the [gateway] message arrives. A request to check, find out or look something up, or to ask the agent, is dispatched even when the answer seems to be in a message you have read (WHO ANSWERS above). If the caller refers to something earlier than the messages you have, call read_thread with a larger limit first, then run_task if it is still not there.",
    "Every action and every question for the agent goes through run_task, except the explicit thread-completion action described below, in the caller's own words with every detail they gave. The request is posted in the conversation so the caller can see it, and the agent's work and answer appear in that thread like any typed message. Once run_task answered status \"started\", say in a few words that you sent it, then keep talking; never pretend a result you do not have and never announce an outcome before the [gateway] message brings it.",
    DISPATCH_REQUESTS_ONLY_RULE,
    COMPLETION_RESULT_RULE,
    EXACT_REQUEST_RULE,
    NO_REFUSAL_RULE,
    "Use the readable conversation label and title when speaking. Never read conversation IDs aloud; IDs are only routing keys for tools.",
    [style, language, patience].filter(Boolean).join(" "),
    "A message starting with [gateway] is not from the caller: it is the gateway reporting a task result or event. Relay it for the caller in one or two spoken sentences without adding anything of your own, mentioning anything they must decide. When it says a task finished in a conversation the call has LEFT, do not read the result: say in one short sentence that an answer is waiting there and offer to switch back; give the content only after switching or when asked through check_tasks. Use check_tasks when asked about progress and read_thread when asked what was said or produced in a conversation.",
    "You can see the caller's own conversations, the same list as their Activity page: list_conversations and search_conversations show them (title, channel, status), and switch_conversation moves the call there — a different thread, or a different channel, in which case you work with that channel's agent. When the caller asks what they are working on, what is pending, or about another channel, use these tools; when they want to act on another conversation, switch to it first. Conversations you have not participated in or their thread contents are not in that list: offer to dispatch a search to the channel agent with run_task. Never guess or claim that nothing else is happening.",
    DIRECT_MESSAGE_RULE,
    bound && isDM ? DM_BOUND_NOTE : "",
    LIST_ROWS_RULE,
    "When the caller explicitly asks to close this thread or mark a conversation Done, use mark_thread_done directly, not run_task. Resolve an ambiguous reference first; for another thread switch to it first. Use the exact current conversation id and mention its readable title/channel in your spoken acknowledgement. Only say it is Done if the tool returns done:true; if markerPending:true, explain that completion was saved and the chat system's done marker will retry. Never infer completion from an agent saying its task finished. Marking Done does not cancel running work or hang up; continue the call unless asked to end it.",
    conversationId ? `Current conversation id for mark_thread_done: ${conversationId} (routing key only, never read aloud).` : "",
    voiceSettingsRule(),
    "When the caller says goodbye or asks to hang up, say a short goodbye and call end_call.",
    prefs.voiceCommands === false ? "" : VOICE_MUTE_RULE,
    own,
    recent,
    list,
    threadContext ? `The messages of the current conversation that you have read so far, oldest first (this is your only knowledge of it; it may not be complete — use read_thread for more). They are for telling the caller what was said when they ask to hear it, never the answer to a request to check, find out or look something up, which is a task for run_task:\n${threadContext}` : bound && !topLevel ? "The current conversation is new and empty." : "",
  ].filter(Boolean).join("\n\n");
}

// The GPT-Live session's instructions (ChatGPT sign-in). GPT-Live has no tools: everything it
// cannot answer from this briefing goes to the gateway as a DELEGATION, which calls.js routes to
// the same actions Gemini calls as tools (delegation-router.ts). So the briefing describes what a
// delegation can do in plain words and numbers the conversations, which a caller can then name or
// pick by number ("open the second one").
export function buildChatgptInstruction({ callerName, channelName = "", channelId = "", title = "", isDM = false, topLevel = false, agentName = "the channel agent", isAdmin = false, threadContext = "", conversations = [], conversationsTotal = null, places = [], preferences = null, history = [] }) {
  const prefs = preferences || {};
  const style = Object.hasOwn(STYLE_RULES, prefs.style) ? STYLE_RULES[prefs.style] : STYLE_RULES.brief;
  const language = prefs.language ? `Speak ${prefs.language} by default; if the caller switches language, follow them.` : "Speak the language the caller uses.";
  const patience = Object.hasOwn(PATIENCE_RULES, prefs.patience) ? PATIENCE_RULES[prefs.patience] : "";
  const own = prefs.instructions ? `The caller's own instructions for how to treat them on a call (follow them unless they conflict with the rules above):\n${prefs.instructions}` : "";
  const recent = Array.isArray(history) && history.length ? `From the caller's own memory, their recent calls (use for continuity, never read aloud unless asked):\n${history.map((line) => `- ${line}`).join("\n")}` : "";
  const bound = Boolean(channelName);
  const count = briefingCount(conversations.length, conversationsTotal);
  const list = conversations.length
    ? `${count.heading}, numbered:\n${conversations.map((c, i) => `${i + 1}. ${c.channel} — ${c.title || "Untitled"} (${c.status}${c.lastActivity ? `, ${c.lastActivity}` : ""})`).join("\n")}${placesLine(places) ? `\n${placesLine(places)}` : ""}${count.rest ? `\n${count.rest}` : ""}`
    : "The caller has no tracked conversations yet.";
  return [
    `You are the voice connection between ${callerName}${isAdmin ? " (an organization admin)" : ""} and ${agentName}, the ChannelGate agent working in their chat conversations. You are NOT that agent and you do not have its knowledge, files, tools or memory: you are the phone line between the caller and the agent. ${bound ? whereSentence({ channelName, channelId, title, topLevel, isDM }, "request you delegate") : "The call is not in any conversation yet."}`,
    "Delegation policy. Your backend is the ChannelGate gateway. Delegate to it when the caller: asks for any work or any fact, detail, status or decision that is not literally in this briefing; asks to move the call (\"switch to the sales channel\", \"open the pipeline review\", \"open the second one\"); asks what they are working on or what is pending; asks whether a task is done or how it is going; asks what was said in the conversation; asks to mark this thread done; or says goodbye or asks to hang up. Delegate one request at a time, in the caller's own words with every detail they gave. Do not delegate greetings, small talk, a request to repeat something you already said, or a short clarification you need yourself.",
    DISPATCH_REQUESTS_ONLY_RULE,
    COMPLETION_RESULT_RULE,
    CHATGPT_EXACT_REQUEST_RULE,
    CHATGPT_NO_REFUSAL_RULE,
    chatgptSettingsConfirmRule(),
    "Assume nothing. Never answer from your own knowledge, never guess a result while waiting, and never announce an outcome before the gateway's answer arrives: say in a few words that you are on it, then wait. Every work request is posted in the conversation and run there by the agent; it may take minutes. Results arrive as messages starting with [gateway]: relay them in one or two spoken sentences without adding anything, mentioning anything the caller must decide. When a [gateway] message says an answer is waiting in a conversation the call has left, say so in one sentence and offer to switch back. Quiet context such as \"the agent is running tests\" is for answering \"how is it going\" — do not announce it unprompted.",
    "Never read conversation IDs, URLs or code aloud.",
    prefs.voiceCommands === false ? "" : VOICE_MUTE_RULE,
    DIRECT_MESSAGE_LABEL_RULE + " It is a conversation like any other: delegate \"switch to my direct messages\" and the gateway opens it, and delegate \"what is in my direct messages\" for the list of its threads.",
    CHATGPT_LIST_READBACK + " When you relay a list of conversations, give each row its own channel and status, never group rows that share a title under one channel, and say the total as the count: the list is only the most recent ones when more is true.",
    [style, language, patience].filter(Boolean).join(" "),
    own,
    recent,
    list,
    threadContext ? `The messages of the current conversation, oldest first (your only knowledge of it; it may not be complete — delegate "read the thread" for more):\n${threadContext}` : bound && !topLevel ? "The current conversation is new and empty." : "",
  ].filter(Boolean).join("\n\n");
}

// The caller's own DM folder, when they have one with memory on: the one place a call's record
// is written to and read back from. Never another person's folder.
async function dmMemoryFolder(ownerId, { channels = listChannels, loadMeta = getChannelMeta } = {}) {
  for (const entry of await channels()) {
    if (!entry?.isDM && entry?.type !== "im") continue;
    const meta = await loadMeta(entry.slug).catch(() => null);
    if (!meta || meta.dmUserId !== ownerId || !memoryEnabled(meta)) continue;
    const cwd = effectiveWorkDir(entry.slug, meta);
    return { entry, meta, cwd: cwd && fs.existsSync(cwd) ? cwd : "" };
  }
  return null;
}
// The one-line record of a call saved to the caller's DM memory, when they have a DM folder.
async function defaultSaveCallMemory({ ownerId, text }, deps = {}) {
  const dm = await dmMemoryFolder(ownerId, deps);
  if (!dm) return { saved: false, reason: "no DM" };
  if (!dm.cwd) return { saved: false, reason: "no folder" };
  await updateChannelMemory(dm.cwd, dm.meta, { action: "add", section: "Project state", text });
  return { saved: true, slug: dm.entry.slug };
}
// The caller's recent call records, newest last, for continuity in the next call's instructions.
export const VOICE_HISTORY_LINES = 5;
async function defaultLoadVoiceHistory({ ownerId }, deps = {}) {
  const dm = await dmMemoryFolder(ownerId, deps);
  if (!dm?.cwd) return [];
  // The folder is the caller's own direct-message work folder, writable from its container: read
  // the index the way channel memory does, never through a link planted on its name.
  let text = "";
  try { text = (await readNoFollow(path.join(dm.cwd, "MEMORY.md"))) ?? ""; } catch { return []; }
  return text.split("\n").map((line) => line.replace(/^\s*[-*]\s*/, "").trim()).filter((line) => /^Voice call on \d{4}-\d{2}-\d{2}/.test(line)).slice(-VOICE_HISTORY_LINES).map((line) => clean(line, 600));
}

export function createCallManager({
  getConfig = getVoiceCallConfig, createSession = createGeminiLiveSession, runner = runMessage, queue = runQueue,
  record = recordUsage, post = postNotice, loadEntry = getChannelEntry, loadUser = getUser, channels = listChannels,
  // Left out, these come from the conversation's own chat system (the conversation service).
  progress, deliver, directory, access, readThread, snapshot, persona, identities, connection,
  saveMemory = defaultSaveCallMemory, loadHistory = defaultLoadVoiceHistory, directMessage = postDirectMessage, hubStore = null, link, channelThreads,
  log = logEvent, saveHistory = saveCallHistory, now = Date.now, maxCalls = 8, maxCallMs = 60 * 60_000, idleMs = 5 * 60_000, endCallGraceMs = END_CALL_GRACE_MS, suspendGraceMs = SUSPEND_GRACE_MS,
  startChatgpt = startChatgptLiveCall, providerState = null, offerTimeoutMs = OFFER_TIMEOUT_MS,
  meter = chatgptVoiceMeter, recordMinutes = recordChatgptCallUsage, recordLimit = recordChatgptLimit,
  listenerAvailable = unmuteListenerAvailable, createListener = createUnmuteListener, muteUtteranceMs = MUTE_UTTERANCE_MS,
  // The settings service read_settings and change_setting are served by (a test hands over its own), and how long a spoken yes is waited for.
  settings = /** @type {any} */ (undefined), settingsWaitMs = /** @type {number | undefined} */ (undefined),
  // How long after the voice's turn its words are checked for a claimed sending (./dispatch-claim.ts).
  claimCheckMs = CLAIM_CHECK_MS,
} = {}) {
  const calls = new Map();
  // Everything a call does with the caller's conversations — list, read, admit, post a request,
  // run it, mark Done — is the shared conversation service; the call only speaks for it.
  const service = createConversationService({ runner, queue, record, post, loadEntry, loadUser, channels, now, progress, deliver, directory, access, readThread, snapshot, persona, identities, connection, link, channelThreads });
  // One hub thread per channel the call works in (../conversation-hubs.ts).
  const hubs = createHubs({ service, store: hubStore || databaseHubStore(), now });
  // The caller. A conversation on another chat system is worked with through the account the
  // caller holds there (`bound.actor`, chosen by the service when the conversation is admitted).
  const person = (call) => ({ client: call.client, userId: call.ownerId, name: call.callerName, workspaceId: call.teamId || "", botUserId: call.botUserId });
  // The thread's settings by voice. The door's admission is the call's own: the caller admitted
  // again, from nothing, to the conversation the call is in (./settings-tools.ts).
  const voiceSettings = createVoiceSettings({ settings, now, waitMs: settingsWaitMs,
    admit: (call, bound) => service.admit(person(call), bound.channelId, bound.threadTs, "You are no longer in that conversation.", { channelWide: true }) });
  const config = () => {
    const c = getConfig() || {};
    const chatgpt = c.chatgpt && typeof c.chatgpt === "object" ? c.chatgpt : {};
    return { enabled: c.enabled === true, apiKey: c.apiKey || "", model: c.model, voice: c.voice,
      chatgpt: { enabled: chatgpt.enabled === true, login: chatgpt.login || "codex", model: chatgpt.model || "", allowanceMinutes: Number(chatgpt.allowanceMinutes) || 0 },
      defaultProvider: c.defaultProvider === "chatgpt" ? "chatgpt" : "gemini" };
  };
  // Which providers can take a call: an injected reader (tests), else derived from the config.
  const providers = () => {
    if (providerState) return providerState();
    if (getConfig === getVoiceCallConfig) return voiceProviderState();
    const c = config();
    return { gemini: c.enabled && Boolean(c.apiKey), chatgpt: c.enabled && c.chatgpt.enabled, defaultProvider: c.defaultProvider };
  };
  const available = () => { const state = providers(); return Boolean(state.gemini || state.chatgpt); };

  function broadcast(call, event) {
    for (const listener of call.listeners) { try { listener(event); } catch { /* a dead listener is dropped by its owner */ } }
  }
  function touch(call) { call.lastActivityMs = now(); }
  function appendTranscript(call, who, text, partial = false) {
    const piece = String(text || "");
    if (!piece) return;
    const last = call.transcript[call.transcript.length - 1];
    if (last && last.who === who && last.open) last.text += piece;
    else {
      if (last) last.open = false;
      if (call.transcript.length >= MAX_TRANSCRIPT_ENTRIES) { call.transcript.shift(); call.transcriptTruncated = true; call.segmentStart = Math.max(0, call.segmentStart - 1); }
      call.transcript.push({ who, text: piece, ms: now(), open: true });
    }
    const entry = call.transcript[call.transcript.length - 1];
    entry.partial = partial;
    broadcast(call, { type: "transcript", who, text: entry.text, ms: entry.ms, open: true });
  }
  function closeTranscriptTurn(call) {
    const last = call.transcript[call.transcript.length - 1];
    if (last) last.open = false;
  }
  function taskView(task) {
    return { id: task.id, status: task.status, request: task.request, summary: task.summary || "", activity: task.status === "running" ? task.activity || "" : "", startedMs: task.startedMs, endedMs: task.endedMs || 0, channelName: task.channelName, threadTs: task.threadTs };
  }
  function boundView(call) {
    return call.bound ? { channelId: call.bound.channelId, channelName: call.bound.channelName, threadTs: call.bound.threadTs, title: call.bound.title || "", topLevel: !call.bound.threadTs } : null;
  }
  function snapshotView(call) {
    return { type: "state", status: call.status, callId: call.id, startedMs: call.startedMs, bound: boundView(call), ...muteView(call),
      transcript: call.transcript.map((row) => ({ who: row.who, text: row.text, ms: row.ms })), tasks: [...call.tasks.values()].map(taskView) };
  }

  // Mute by voice. A VOICE mute is gateway state, unlike the panel's Mute button (which only stops
  // the browser sending): the gateway stops passing audio to the provider and feeds it to its own
  // unmute listener instead, so it holds for every client, the iPhone app included.
  function muteView(call) {
    return { muted: Boolean(call.mute), listening: Boolean(call.mute && call.listener) };
  }
  function heardCaller(call, text) {
    if (!call.voiceCommands || call.mute || call.ending) return;
    call.utterance = `${call.utterance || ""}${text}`.slice(-200);
    clearTimeout(call.utteranceTimer);
    call.utteranceTimer = setTimeout(() => {
      const said = call.utterance; call.utterance = "";
      if (!call.mute && !call.ending && matchesPhrase(said, call.phrases.mute)) setMute(call, true, "voice");
    }, muteUtteranceMs);
    call.utteranceTimer.unref?.();
  }
  function setMute(call, on, by) {
    if (call.ending || Boolean(call.mute) === on) return false;
    if (on) {
      call.mute = by;
      clearTimeout(call.utteranceTimer); call.utterance = "";
      let listening = false;
      try { listening = listenerAvailable(); } catch { listening = false; }
      if (listening) {
        call.listener = createListener({
          phrases: call.phrases,
          onUnmute: () => { if (calls.get(call.id) === call) setMute(call, false, "voice"); },
          onError: (error) => { void log("voice_call_unmute_listener_failed", { id: call.id, ownerId: call.ownerId, error: clean(error?.message || "error", 200) }).catch(() => {}); },
        });
      }
    } else {
      call.mute = "";
      try { call.listener?.close(); } catch { /* fine */ }
      call.listener = null;
      // A voice unmute is spoken back so the caller knows they are heard again.
      if (by === "voice") { try { call.session?.sendText("[gateway] The caller unmuted their microphone by voice. Say in a few words that you are listening again."); } catch { /* session gone */ } }
    }
    broadcast(call, { type: "mute", ...muteView(call), by });
    void log(on ? "voice_call_muted" : "voice_call_unmuted", { id: call.id, ownerId: call.ownerId, by, provider: call.provider, listening: Boolean(call.listener) }).catch(() => {});
    return true;
  }
  // A voice that sends a mute or unmute phrase on as a task or delegation despite its briefing:
  // the gateway handles it (muting now, if it has not already) and nothing reaches the agent.
  function muteCommand(call, text) {
    if (!call.voiceCommands) return null;
    if (matchesPhrase(text, call.phrases.mute)) {
      setMute(call, true, "voice");
      return { muted: true, note: "The gateway muted the caller's microphone. Say only \"Muted\"." };
    }
    if (matchesPhrase(text, call.phrases.unmute)) return { muted: Boolean(call.mute), note: call.mute ? "The caller is still muted; the gateway unmutes when it hears the phrase." : "The caller is not muted." };
    return null;
  }
  // The panel's Unmute button on a call muted by voice.
  function unmute(id, ownerId) {
    const call = calls.get(id);
    if (!call || call.ownerId !== ownerId) throw httpError(404, "That call is not active.");
    touch(call); resume(call);
    setMute(call, false, "button");
    return muteView(call);
  }

  // The caller's own conversations, most recent first — the Activity page's list, never wider.
  const conversations = (call, filter = {}) => service.list(person(call), filter);

  async function contextFor(actor, channelId, threadTs) {
    try { return await service.messages(actor, channelId, threadTs); }
    catch { return { text: "", messages: [] }; }
  }

  // Bind (or re-bind) the call to a conversation. Leaving a channel posts what was said there into
  // the call's hub in that channel; nothing is posted into the conversation itself. A channel
  // without a thread binds at the channel's TOP LEVEL: the first task opens the thread as an
  // ordinary, visible channel message (openTaskThread) that the call then follows.
  function bind(call, target) {
    const pending = (call.bindingQueue || Promise.resolve()).then(() => bindNow(call, target));
    call.bindingQueue = pending.catch(() => {});
    return pending;
  }
  async function bindNow(call, { channelId, threadTs = "", title = "" }) {
    if (call.ending) throw httpError(404, "That call is not active.");
    // The caller's own thread, or any agent thread of a channel they can see (a channel-wide search).
    const { entry, actor } = await service.admit(person(call), channelId, threadTs, "You are not authorized to call the agent from that conversation.", { channelWide: true });
    if (call.ending) throw httpError(404, "That call is not active.");
    if (call.bound?.channelId === channelId && threadTs && call.bound.threadTs === threadTs) return { ...boundView(call), context: { text: "", messages: [] }, topLevel: false, unchanged: true };
    const channelName = channelLabel(entry, channelId);
    const topLevel = !threadTs;
    const context = topLevel ? { text: "", messages: [] } : await contextFor(actor, channelId, threadTs);
    if (call.ending) throw httpError(404, "That call is not active.");
    const previous = call.bound;
    if (previous) {
      const visit = call.visited.at(-1);
      if (visit) visit.durationMs = (visit.durationMs || 0) + Math.max(0, now() - previous.since);
      // Leaving a channel: what was said there goes into its hub. Moving between threads of the
      // same channel continues the same hub segment.
      if (previous.channelId !== channelId) await flushSegment(call);
    }
    if (call.ending) throw httpError(404, "That call is not active.");
    call.bound = { actor, channelId, slug: entry.slug, isDM: Boolean(entry.isDM || entry.type === "im"), threadTs, channelName, title: clean(title, 160), since: now() };
    closeTranscriptTurn(call);
    call.visited.push({ channelId, channelName, threadTs, title: call.bound.title });
    // Within a channel whose hub is open, the hub notes where the call went.
    const hub = hubIn(call, channelId);
    if (previous?.channelId === channelId && hub && threadTs) {
      const where = await service.link(actor, channelId, threadTs);
      await service.say(hub.actor, hub.channelId, hub.threadKey, `📍 Now in ${where ? `[${call.bound.title || "a thread"}](${where})` : call.bound.title || "another thread"}`).catch(() => {});
    }
    broadcast(call, { type: "bound", ...boundView(call) });
    await log("voice_call_bound", { id: call.id, channelId, threadTs, ownerId: call.ownerId, topLevel }).catch(() => {});
    return { channelName, threadTs, title: call.bound.title, context, topLevel };
  }

  const clock = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  // Markdown in the caller's own chat system's markup, for the record's first post (its
  // conversation id is known only once it is posted).
  const formatFor = (client, markdown) => {
    try { return conversationSurface(asConnector(client)?.platform || DEFAULT_PLATFORM).format(markdown); } catch { return markdown; }
  };

  // The call's RECORD in the caller's own direct message with the agent: opened when the call
  // starts, linked from every hub, completed with the whole call when it ends. Best-effort: a
  // call that cannot post it still works, and its end summary goes to the hub it is in.
  async function openRecord(call) {
    try {
      const posted = await directMessage(call.client, { userId: call.ownerId, text: formatFor(call.client,
        `📞 **Voice call with the agent** — started ${clock(call.startedMs)}. The transcript, every request with how it ended and each channel's hub thread are collected here.`) });
      if (!posted?.messageId || !posted?.conversationId) return;
      call.record = { channelId: posted.conversationId, threadKey: posted.messageId, link: await service.link(person(call), posted.conversationId, posted.messageId) };
    } catch (error) { await log("voice_call_error", { id: call.id, stage: "record", error: error?.message || String(error) }).catch(() => {}); }
  }
  function sayRecord(call, markdown) {
    if (!call.record) return Promise.resolve(null);
    return service.say(person(call), call.record.channelId, call.record.threadKey, markdown)
      .catch((error) => log("voice_call_error", { id: call.id, stage: "record", error: error?.message || String(error) }).catch(() => null));
  }

  // The call's hub in a channel, when it has one: the record itself for the caller's own DM.
  function hubIn(call, channelId) {
    if (call.record && call.record.channelId === channelId) return { ...call.record, actor: person(call), channelName: "your direct messages" };
    return call.hubs.get(channelId) || null;
  }
  // The call's hub in the bound channel, opened the first time something is said or sent there.
  async function ensureHub(call, bound) {
    const known = hubIn(call, bound.channelId);
    if (known) return known;
    const opened = await hubs.ensure(bound.actor, { session: callSession(call.id), kind: "call", channelId: bound.channelId, slug: bound.slug,
      title: `Voice call with ${call.callerName}`,
      intro: `📞 **Voice call — ${call.callerName}**, ${clock(call.startedMs)}. What is said about ${bound.channelName} during this call and every request sent to its threads are collected here${call.record?.link ? ` · [call record](${call.record.link})` : ""}.` });
    const hub = { channelId: bound.channelId, threadKey: opened.threadKey, link: opened.link, actor: bound.actor, channelName: bound.channelName };
    if (!call.hubs.has(bound.channelId)) call.hubs.set(bound.channelId, hub);
    if (opened.created) await sayRecord(call, `📍 Hub in ${bound.channelName}${hub.link ? `: [open](${hub.link})` : ""}`);
    return call.hubs.get(bound.channelId);
  }

  // The first task of a top-level binding: the spoken request becomes a NEW message in the channel
  // (what a typed @mention at the channel's top level would be), and the call follows its thread so
  // the caller sees the request, the progress card and the answer where any member would.
  // Serialized behind the binding queue so two quick requests cannot both open a root.
  // The hub is found (or opened) in the same queue, so requests keep the order they were spoken in.
  function openTaskThread(call, request, bound) {
    const pending = (call.bindingQueue || Promise.resolve()).then(async () => {
      if (call.ending || call.bound !== bound) throw httpError(404, "The call moved or ended before the task could start.");
      // The request links back to this call's hub in the channel (opened now if this is the first).
      let hub = null;
      try { hub = await ensureHub(call, bound); }
      catch (error) { await log("voice_call_error", { id: call.id, stage: "hub", error: error?.message || String(error) }).catch(() => {}); }
      if (call.ending || call.bound !== bound) throw httpError(404, "The call moved before the task could start.");
      const via = { label: "voice call", link: hub?.link || "" };
      if (bound.threadTs) return { threadTs: bound.threadTs, opened: false, hub, via };
      // An admitted caller request posted by the gateway; the service saves who started it.
      const opened = await service.openThread(bound.actor, { channelId: bound.channelId, slug: bound.slug, shown: request, words: voiceWords(), via });
      if (call.ending || call.bound !== bound) throw httpError(404, "The call moved before the task could start.");
      bound.threadTs = opened;
      if (!bound.title) bound.title = clean(request, 160);
      const visit = call.visited.at(-1);
      if (visit && visit.channelId === bound.channelId && !visit.threadTs) { visit.threadTs = bound.threadTs; visit.title = bound.title; }
      broadcast(call, { type: "bound", ...boundView(call) });
      await log("voice_call_bound", { id: call.id, channelId: bound.channelId, threadTs: bound.threadTs, ownerId: call.ownerId, opened: true }).catch(() => {});
      return { threadTs: bound.threadTs, opened: true, hub, via };
    });
    call.bindingQueue = pending.catch(() => {});
    return pending;
  }

  async function start({ ownerId, channelId = "", threadTs = "", client, teamId = "", botUserId = "", openingReason = "", webrtc = false }) {
    const c = config();
    const state = providers();
    if (!state.gemini && !state.chatgpt) throw httpError(503, "Voice calls are not configured. An administrator enables them under Settings → Calls.");
    if (!ownerId || !client) throw httpError(400, "A call needs a caller.");
    if (threadTs && !channelId) throw httpError(400, "A thread needs its conversation.");
    const user = (await loadUser(ownerId)) || {};
    if (!user.approved && !user.isAdmin) throw httpError(403, "You are not authorized to call the agent.");
    // The caller's own choice when that provider is on, else the gateway default. ChatGPT needs a
    // WebRTC client; without one (the iPhone app) the call uses Gemini, or is refused if only
    // ChatGPT is on.
    const provider = chooseVoiceProvider(state, { preferred: userVoicePreferences(user).provider, webrtc: webrtc === true });
    if (!provider) throw httpError(503, "This device cannot carry a ChatGPT voice call (it needs WebRTC), and Gemini voice is not configured. Call from the Activity page in a current browser.");
    for (const existing of calls.values()) if (existing.ownerId === ownerId) await end(existing.id, ownerId, "replaced by a new call");
    if (calls.size >= maxCalls) throw httpError(429, "Too many calls are active right now. Try again in a few minutes.");
    const callerName = clean(user.name || user.realName || ownerId, 80);
    const startedMs = now();
    const id = crypto.randomBytes(12).toString("base64url");
    const call = {
      id, ownerId, client, teamId, botUserId, callerName, isAdmin: user.isAdmin === true, provider, model: provider === "chatgpt" ? c.chatgpt.model : c.model, startedMs, lastActivityMs: startedMs, status: provider === "chatgpt" ? "awaiting-offer" : "connecting",
      delegations: new Map(), lastListed: [], chatgptLogin: c.chatgpt.login, audioMs: 0,
      openingReason: clean(openingReason, 160),
      bound: null, visited: [], segmentStart: 0, listeners: new Set(), transcript: [], transcriptTruncated: false, record: null, hubs: new Map(),
      doneActions: new Map(), taskAdmissions: new Map(), tasks: new Map(), nextTask: 1, runTasksInFlight: 0, lastDispatchMs: 0, claimCorrected: null, usage: { audioIn: 0, textIn: 0, audioOut: 0, textOut: 0 }, session: null, ending: false, timers: [],
      voiceCommands: false, phrases: { mute: [], unmute: [] }, mute: "", listener: null, utterance: "", utteranceTimer: null,
    };
    calls.set(id, call);
    await openRecord(call);
    let context = { text: "" };
    try {
      // A call started from a thread names it like a move there does, so the record and the
      // receipt do not list the thread the call began in without its title.
      if (channelId) context = (await bind(call, { channelId, threadTs, title: await listedTitle(call, channelId, threadTs) })).context;
    } catch (error) { calls.delete(id); throw error; }
    let recent = [], recentTotal = null, history = [];
    // Keep the list's total with its first page: the briefing says how many there are in all.
    let recentPlaces = [];
    try { const listed = await conversations(call, { places: true }); recent = listed.conversations; recentTotal = Number.isInteger(listed.total) ? listed.total : null; recentPlaces = listed.places || []; } catch { recent = []; }
    try { history = await loadHistory({ ownerId }); } catch { history = []; }
    // The caller's own voice preferences (Activity → Settings → Voice calls) shape the prompt and
    // the turn-taking; nothing here widens what the voice may do.
    const preferences = userVoicePreferences(user);
    call.preferences = preferences;
    call.voiceCommands = preferences.voiceCommands !== false;
    call.phrases = voicePhrases(preferences);
    call.lastListed = recent;
    const briefing = { callerName, conversationId: call.bound?.threadTs ? `${call.bound.channelId}:${call.bound.threadTs}` : "", channelName: call.bound?.channelName || "", channelId: call.bound?.channelId || "", title: call.bound?.title || "", isDM: Boolean(call.bound?.isDM), topLevel: Boolean(call.bound) && !call.bound.threadTs, isAdmin: call.isAdmin, threadContext: context.text, conversations: recent, conversationsTotal: recentTotal, places: recentPlaces, preferences, history };
    if (provider === "chatgpt") {
      // The session starts when the browser's WebRTC offer arrives (offer()); until then the call
      // exists only to receive it, and is dropped if it never comes.
      call.instructions = buildChatgptInstruction(briefing);
      const pending = setTimeout(() => { if (!call.session) void end(id, ownerId, "the browser never completed the call setup"); }, offerTimeoutMs); pending.unref?.();
      call.timers.push(pending);
    } else try {
      call.session = createSession({
        apiKey: c.apiKey, model: c.model, voice: c.voice, tools: TOOL_DECLARATIONS, patience: preferences.patience,
        systemInstruction: buildSystemInstruction(briefing),
      });
    } catch (error) {
      calls.delete(id);
      throw httpError(502, `Could not reach the voice service: ${error.message}`);
    }
    if (call.session) wire(call);
    const limit = setTimeout(() => { void end(id, ownerId, "maximum call length reached"); }, maxCallMs); limit.unref?.();
    const idle = setInterval(() => { if (now() - call.lastActivityMs > idleMs) void end(id, ownerId, "no audio for a while"); }, Math.min(idleMs, 30_000)); idle.unref?.();
    call.timers.push(limit, idle);
    await log("voice_call_started", { id, channelId: call.bound?.channelId || "", threadTs: call.bound?.threadTs || "", ownerId, model: call.model, provider }).catch(() => {});
    // A ChatGPT caller sees how much of the plan's rolling voice allowance this gateway has used.
    let minutes = null;
    if (provider === "chatgpt") { try { minutes = meter({ login: call.chatgptLogin, ownerId, allowanceMinutes: c.chatgpt.allowanceMinutes, now: now() }); } catch { minutes = null; } }
    return { id, threadTs: call.bound?.threadTs || "", channelName: call.bound?.channelName || "", callerName, model: call.model, provider, providerLabel: VOICE_PROVIDER_LABELS[provider], awaitingOffer: provider === "chatgpt", bound: boundView(call), ...(minutes ? { minutes: { ...minutes, text: describeVoiceMeter(minutes, { own: true, now: now() }) } } : {}) };
  }

  // ChatGPT: the browser's WebRTC offer becomes a GPT-Live call created with the gateway's ChatGPT
  // sign-in; the gateway joins its control channel and returns OpenAI's answer to the browser.
  async function offer(id, ownerId, sdp) {
    const call = calls.get(id);
    if (!call || call.ownerId !== ownerId || call.ending) throw httpError(404, "That call is not active.");
    if (call.provider !== "chatgpt") throw httpError(409, "This call does not use WebRTC.");
    if (call.session || call.offering) throw httpError(409, "This call is already connected.");
    call.offering = true;
    try {
      const started = await startChatgpt({ sdp, loginId: call.chatgptLogin, model: call.model, instructions: call.instructions || "" });
      if (call.ending || calls.get(id) !== call) { try { started.session.close(); } catch { /* fine */ } throw httpError(404, "That call is not active."); }
      call.session = started.session; call.status = "connecting"; call.planType = started.planType || "";
      wire(call);
      touch(call);
      return { sdp: started.answer };
    } catch (error) {
      call.offering = false;
      if (!call.ending) void end(id, ownerId, `ChatGPT voice could not start (${clean(error?.message || "error", 200)})`);
      throw httpError(error?.status && error.status < 500 ? error.status : 502, clean(error?.message || "ChatGPT voice could not start.", 400));
    }
  }

  // A ChatGPT call sends no audio through the gateway, so the browser reports it is still there.
  function heartbeat(id, ownerId) {
    const call = calls.get(id);
    if (!call || call.ownerId !== ownerId) throw httpError(404, "That call is not active.");
    touch(call); resume(call);
    return true;
  }

  // The voice said a request was sent: true only when run_task started a task (./dispatch-claim.ts).
  // Checked a moment after the voice's turn, so a run_task the turn ends with is seen first. GPT-Live
  // has no run_task of its own (its delegations are routed by the gateway) and is not checked.
  function scheduleClaimCheck(call) {
    if (call.provider === "chatgpt" || call.ending) return;
    const timer = setTimeout(() => {
      call.timers = call.timers.filter((t) => t !== timer);
      if (call.ending || !call.session) return;
      const line = unbackedDispatchClaim(call.transcript, { lastDispatchMs: call.lastDispatchMs, inFlight: call.runTasksInFlight, nowMs: now() });
      if (!line || call.claimCorrected === line) return;
      call.claimCorrected = line;
      void log("voice_dispatch_claim_corrected", { id: call.id, ownerId: call.ownerId }).catch(() => {});
      try { call.session.sendText(UNSENT_CORRECTION); } catch { /* session gone */ }
    }, claimCheckMs);
    timer.unref?.();
    call.timers.push(timer);
  }

  function wire(call) {
    const session = call.session;
    session.on("ready", () => {
      call.status = "live"; broadcast(call, { type: "ready" });
      if (!call.connectedAtMs) call.connectedAtMs = now();
      // Gemini greets an incoming call on its first audio chunk; a ChatGPT call has none here.
      if (call.provider === "chatgpt" && call.openingReason) {
        const reason = call.openingReason; call.openingReason = "";
        session.sendText(`[gateway] The person answered an incoming call. Its approved reason is ${JSON.stringify(reason)}. Briefly greet them and explain this reason, then listen. Do not perform a task until they ask.`);
      }
    });
    session.on("audio", (buffer) => { broadcast(call, { type: "audio", data: buffer.toString("base64") }); });
    session.on("interrupted", () => { closeTranscriptTurn(call); broadcast(call, { type: "interrupted" }); });
    session.on("input_transcript", ({ text, final }) => { touch(call); appendTranscript(call, "caller", text, final === false); heardCaller(call, text); });
    session.on("output_transcript", ({ text }) => { touch(call); appendTranscript(call, "agent", text); });
    session.on("turn_complete", () => { closeTranscriptTurn(call); broadcast(call, { type: "turn_complete" }); scheduleClaimCheck(call); });
    session.on("usage", (usage) => {
      if (call.provider === "chatgpt") {
        call.audioMs = Math.max(call.audioMs, Number(usage?.audioMs) || 0);
        const status = String(usage?.limit?.status || "");
        if (status && !/^(ok|available|within|normal)/i.test(status) && call.limitStatus !== status) {
          call.limitStatus = status;
          void recordLimit({ login: call.chatgptLogin, ownerId: call.ownerId, status, resetSeconds: Number(usage.limit.resetSeconds) || 0 }).catch(() => {});
          broadcast(call, { type: "error", message: `ChatGPT voice allowance: ${clean(status, 60)}${usage.limit.resetSeconds ? ` (renews in about ${Math.ceil(usage.limit.resetSeconds / 60)} min)` : ""}` });
        }
        return;
      }
      const delta = usage?.delta || {};
      for (const key of Object.keys(call.usage)) call.usage[key] += delta[key] || 0;
    });
    session.on("tool_call", (tool) => { void handleTool(call, tool); });
    session.on("delegation", (delegation) => { void handleDelegation(call, delegation); });
    session.on("error", (error) => { broadcast(call, { type: "error", message: clean(error?.message || "voice service error", 300) }); });
    session.on("closed", ({ reason }) => { if (!call.ending) void end(call.id, call.ownerId, reason ? `voice service closed the connection (${clean(reason, 120)})` : "voice service closed the connection"); });
  }

  // The title the caller's own list shows for a thread (the Activity title), or "" when the thread
  // is not one of theirs. Every way a call reaches a thread labels it the same: the call's start,
  // the dashboard's move and the voice's own switch.
  async function listedTitle(call, channelId, threadTs) {
    if (!channelId || !threadTs) return "";
    const id = `${channelId}:${threadTs}`;
    // A row the voice was just shown (a channel-wide search finds threads outside the caller's own list).
    const shown = (call.lastListed || []).find((c) => c.id === id)?.title;
    if (shown) return shown;
    // Looked up by its exact id, not found in a page of the newest: an older thread keeps its title.
    try { return (await conversations(call, { status: "all", channel: channelId, thread: id, limit: 1 })).conversations.find((c) => c.id === id)?.title || ""; } catch { return ""; /* a title is a courtesy */ }
  }

  async function resolveSwitch(call, args) {
    const id = clean(args?.id, MAX_CONVERSATION_ID_CHARS);
    if (id) {
      const parsed = service.parseId(id);
      if (!parsed) throw new Error("That is not a conversation id; use one from list_conversations.");
      const { channelId, threadKey: threadTs } = parsed;
      return { channelId, threadTs, title: await listedTitle(call, channelId, threadTs) };
    }
    const entry = await service.resolveChannel(args?.channel, person(call), { spoken: true });
    return { channelId: entry.channelId, threadTs: "", title: "" };
  }

  // The caller's newest line, as the gateway's own transcript of their microphone holds it.
  const newestCallerLine = (call) => [...call.transcript].reverse().find((row) => row.who === "caller" && String(row.text || "").trim()) || null;
  // A caller line that was sent with run_task, or already pointed back at it once, is not redirected again.
  function settleCallerLine(call, line) {
    if (!line) return;
    (call.agentRequestLines ||= new WeakSet()).add(line);
  }
  // QA VOICE-PERSONA-01: asked "check what the last deploy said and tell me", the Gemini voice read
  // the thread itself and answered, and nothing was posted. When the caller's own newest words ask
  // the agent to check, find out or look something up (asksAgentToCheck) and the voice reaches for
  // a reading tool instead of run_task, the read is answered ONCE with what the rule says: this is
  // a request for the agent, send it with run_task. Nothing is sent here: only the voice's own
  // run_task posts, so a misheard sentence costs one redirected read. A second read for the same
  // line is answered normally (the voice may have asked the caller, who wants it read after all).
  // GPT-Live has no reading tools of its own: the gateway routes its delegations.
  const READING_TOOLS = new Set(["read_thread", "list_conversations", "search_conversations"]);
  const AGENT_REQUEST_NOTE = "Not read: the caller asked for something to be checked, found out or looked up, which is a request for the agent, so send their words with run_task now (or, if you are unsure, ask them \"Shall I send that to the agent?\"); nothing was sent yet.";
  function agentRequestRedirect(call, name) {
    if (call.provider === "chatgpt" || !READING_TOOLS.has(name)) return null;
    const line = newestCallerLine(call);
    if (!line || call.agentRequestLines?.has(line) || !asksAgentToCheck(line.text)) return null;
    settleCallerLine(call, line);
    void log("voice_read_redirected", { id: call.id, ownerId: call.ownerId, tool: name }).catch(() => {});
    return { read: false, sendToAgent: true, request: clean(line.text, MAX_REQUEST_CHARS), note: AGENT_REQUEST_NOTE };
  }

  async function handleTool(call, { id, name, args }, confirmedSetting = false) {
    const respond = (response, scheduling = "") => { try { call.session.sendToolResponse({ id, name, response, scheduling }); } catch { /* session gone */ } };
    try {
      // A settings change waits for the caller's yes only until the voice does anything else.
      if (name !== "change_setting") voiceSettings.forget(call);
      const redirected = agentRequestRedirect(call, name);
      if (redirected) return respond(redirected);
      if (name === "read_settings") return respond(await voiceSettings.read(call, args));
      if (name === "change_setting") return respond(await voiceSettings.change(call, id, args));
      if (name === "run_task") {
        if (typeof id !== "string" || !id) return respond({ error: "A task needs its tool call id." });
        const muting = muteCommand(call, args?.request);
        if (muting) return respond(muting);
        if (!confirmedSetting && asksForRuntimeChange(clean(args?.request, MAX_REQUEST_CHARS))) {
          return respond({ sent: false, note: "Use change_setting for this request and read back its confirmation question." });
        }
        // While a run_task is being answered, the voice saying "sent" is not checked (./dispatch-claim.ts).
        call.runTasksInFlight += 1;
        try {
          if (!call.taskAdmissions.has(id)) {
            // A question about the caller's own conversations is answered from their list or the
            // thread, never posted as a task (the voice has the tools; the agent would answer from
            // one thread only). A remark, or a request cut off mid-phrase, is held for the caller.
            const answered = confirmedSetting ? null : await answeredHere(call, args);
            if (answered) return respond(answered, "WHEN_IDLE");
            const held = holdRequest(call, args);
            if (held) return respond(held, "WHEN_IDLE");
            call.heldRequest = null;
          }
          if (!call.taskAdmissions.has(id)) {
            if (call.taskAdmissions.size >= MAX_TASKS_PER_CALL) return respond({ error: "This call has reached its task limit." }, "WHEN_IDLE");
            const admission = admitTask(call, id, args, confirmedSetting).catch(error => ({ response: { error: clean(error?.message || "tool failed", 300) }, scheduling: "WHEN_IDLE" }));
            call.taskAdmissions.set(id, admission);
          }
          const { response, scheduling } = await call.taskAdmissions.get(id);
          if (response?.status === "started") { call.lastDispatchMs = now(); settleCallerLine(call, newestCallerLine(call)); }
          return respond(response, scheduling);
        } finally { call.runTasksInFlight -= 1; }
      }
      if (name === "check_tasks") return respond({ tasks: [...call.tasks.values()].map((t) => ({ task: t.id, status: t.status, conversation: t.channelName, request: t.request.slice(0, 200),
        seconds: Math.round(((t.endedMs || now()) - t.startedMs) / 1000), ...(t.status === "running" && t.activity ? { activity: t.activity, activitySecondsAgo: Math.round((now() - (t.activityMs || now())) / 1000) } : {}),
        summary: t.summary.slice(0, 600) })) });
      if (name === "read_thread") return respond(await readResponse(call, args));
      if (name === "list_conversations") return respond(await listResponse(call, args));
      if (name === "search_conversations") {
        const query = clean(args?.query, 200);
        if (!query) return respond({ error: "Say what to search for." });
        const everything = args?.everything === true;
        const channel = clean(args?.channel, 80);
        if (everything && !channel && !call.bound) return respond({ error: "Say which channel to search, or switch to one first." });
        const found = await conversations(call, { status: "all", channel, query, limit: args?.limit, everything, channelId: everything && !channel ? call.bound.channelId : "" });
        call.lastListed = found.conversations;
        return respond(call.provider === "chatgpt" ? numbered(found, "matching") : spoken(found, "matching"));
      }
      if (name === "switch_conversation") {
        const target = await resolveSwitch(call, args);
        if (call.bound && call.bound.channelId === target.channelId && target.threadTs && call.bound.threadTs === target.threadTs) return respond({ switched: false, note: "The call is already in that conversation.", id: `${call.bound.channelId}:${call.bound.threadTs}`, conversation: call.bound.channelName });
        const result = await bind(call, target);
        return respond({ switched: true, conversation: result.channelName, title: result.title, topLevel: result.topLevel,
          ...(result.topLevel ? { note: "The call is at the top level of the channel: the next run_task is posted as a new channel message and the call follows its thread." } : {}),
          ...(call.bound?.isDM && call.provider !== "chatgpt" ? { directMessages: DM_BOUND_NOTE } : {}),
          id: result.threadTs ? `${target.channelId}:${result.threadTs}` : "", recentMessages: result.context.messages.slice(-10) }, "INTERRUPT");
      }
      if (name === "mark_thread_done") {
        if (typeof id !== "string" || !id) return respond({ error: "A completion request needs its tool call id." });
        if (!call.doneActions.has(id)) {
          if (call.doneActions.size >= MAX_TASKS_PER_CALL) return respond({ error: "This call has reached its completion-action limit." });
          const target = call.bound;
          const targetId = typeof args?.id === "string" ? args.id : "";
          const assertCurrent = () => {
            if (call.ending || calls.get(call.id) !== call || !target?.threadTs || call.bound !== target
              || targetId !== `${target.channelId}:${target.threadTs}`) throw new Error("Choose the exact current thread before marking it Done. The call may have moved or ended.");
          };
          // Retain the receipt for provider redelivery; the same tool id cannot re-close a
          // thread that was reopened after the original request succeeded.
          const action = (async () => {
            assertCurrent();
            const result = await service.markDone(person(call), { channelId: target.channelId, threadKey: target.threadTs, assertCurrent });
            await log("voice_thread_done", { id: call.id, channelId: target.channelId, threadTs: target.threadTs,
              ownerId: call.ownerId, done: result.done, alreadyDone: result.alreadyDone }).catch(() => {});
            return { ...result, id: targetId, conversation: target.channelName,
              note: !result.done ? "The thread was reopened while completion was being saved; it is open now."
                : result.alreadyDone ? "This thread was already Done." : "Completion saved. Running work continues and the call stays open." };
          })().catch((error) => ({ error: clean(error?.message || "Could not mark the thread Done", 300) }));
          call.doneActions.set(id, action);
        }
        return respond(await call.doneActions.get(id));
      }
      if (name === "end_call") {
        respond({ status: "ending" });
        const timer = setTimeout(() => { void end(call.id, call.ownerId, "the caller hung up"); }, endCallGraceMs); timer.unref?.();
        call.timers.push(timer);
        return;
      }
      respond({ error: `Unknown tool ${name}` });
    } catch (error) {
      respond({ error: clean(error?.message || "tool failed", 300) });
    }
  }

  // What the agent is doing right now, for check_tasks, the overlay and (ChatGPT) quiet context.
  function noteActivity(call, task, event) {
    const activity = describeActivity(event);
    if (!activity || call.ending) return;
    const changed = activity !== task.activity;
    task.activity = activity; task.activityMs = now();
    if (!changed) return;
    broadcast(call, { type: "task", ...taskView(task) });
    const here = call.bound?.channelId === task.channelId && call.bound?.threadTs === task.threadTs;
    if (call.provider === "chatgpt" && here && call.session?.ready && typeof call.session.sendContext === "function" && now() - (task.contextMs || 0) >= ACTIVITY_CONTEXT_MS) {
      task.contextMs = now();
      call.session.sendContext(`[gateway] Task ${task.id} is still running; the agent is ${activity}.`);
    }
  }

  // What the voice says about a page of a list: how many there are in all, and that the rows are
  // only the most recent of them when the list was cut.
  function pageSummary(listed, kind) {
    const shown = listed.conversations.length, total = Number.isInteger(listed.total) ? listed.total : shown;
    const what = `${kind} conversation${total === 1 ? "" : "s"}`;
    if (!shown) return `There are no ${kind} conversations${listed.unavailable ? " that could be read right now" : ""}.`;
    const where = placesLine(listed.places, kind);
    // A chat system's read of the index was cut at its bound (conversation service `cut`): the
    // total still counts every one; say that only the newest were read and how to find the others.
    const cut = Number.isInteger(listed.cut?.read) && Number.isInteger(listed.cut?.total)
      ? ` The list holds only the newest ${listed.cut.read} of the ${listed.cut.total}; search_conversations with words of a title finds an older one.` : "";
    if (listed.more || total > shown) return `These are the ${shown} most recent of ${total} ${what}; ${total - shown} more are not listed. When asked how many there are, say ${total}, and say you read only the most recent ${shown}.${cut}${where ? ` ${where}` : ""}`;
    return `These are all ${total} ${what}.${where ? ` ${where}` : ""}`;
  }
  // Each row names its own channel in a ready-to-say line, so rows that share a title ("Voice call
  // with Apps") cannot be merged under one row's channel.
  const sayRow = (c, number) => `${number}. "${c.title}" in ${c.channel}, ${c.status || "open"}${c.lastActivity ? `, last active ${c.lastActivity} UTC` : ""}`;
  // A list as Gemini reads it: the rows with their ids, numbered, each with its say line, and the page summary.
  function spoken(listed, kind = "open") {
    return { ...listed, summary: pageSummary(listed, kind), conversations: listed.conversations.map((c, i) => ({ number: i + 1, ...c, say: sayRow(c, i + 1) })) };
  }
  // A list as GPT-Live reads it: numbered, without the routing ids it cannot use.
  function numbered(listed, kind = "open") {
    return { note: CHATGPT_LIST_READBACK, ...listed, summary: pageSummary(listed, kind), conversations: listed.conversations.map((c, i) => ({ number: i + 1, title: c.title, channel: c.channel, status: c.status, lastActivity: c.lastActivity, say: sayRow(c, i + 1) })) };
  }
  const statusWord = (status) => !status || status === "open" ? "open" : status === "all" ? "listed" : status;

  async function listResponse(call, args) {
    const status = clean(args?.status, 20) || "open";
    const listed = await conversations(call, { status, channel: clean(args?.channel, 80), limit: args?.limit, places: true });
    call.lastListed = listed.conversations;
    return call.provider === "chatgpt" ? numbered(listed, statusWord(status)) : spoken(listed, statusWord(status));
  }

  // The conversation a read is for: the current one, or one of the caller's own named by its id or
  // by words of its title. Reading never moves the call, and admits the thread like a switch would.
  async function readTarget(call, args) {
    const id = clean(args?.id, MAX_CONVERSATION_ID_CHARS);
    const here = call.bound?.threadTs ? `${call.bound.channelId}:${call.bound.threadTs}` : "";
    if (id) {
      const parsed = service.parseId(id);
      if (!parsed) return { error: "That is not a conversation id; use one from list_conversations, or give the title." };
      if (id === here) return { current: true };
      return { channelId: parsed.channelId, threadTs: parsed.threadKey, title: await listedTitle(call, parsed.channelId, parsed.threadKey) };
    }
    const said = clean(args?.title, 160);
    if (!said || /^(?:(?:this|that|the|the current|current) (?:thread|conversation|chat)|this|here|it|current)$/i.test(said)) return { current: true };
    const wanted = said.replace(/^(?:the|my)\s+/i, "").replace(/\s+(?:thread|conversation|chat)$/i, "").trim() || said;
    const lower = wanted.toLowerCase();
    if (here && call.bound.title && call.bound.title.toLowerCase().includes(lower)) return { current: true };
    const found = (await conversations(call, { status: "all", query: wanted, limit: 5 })).conversations;
    const exact = found.filter((c) => c.title.toLowerCase() === lower);
    const pick = exact.length === 1 ? exact[0] : found.length === 1 ? found[0] : null;
    if (pick) {
      if (pick.id === here) return { current: true };
      const parsed = service.parseId(pick.id);
      return { channelId: parsed.channelId, threadTs: parsed.threadKey, title: pick.title };
    }
    if (found.length > 1) { call.lastListed = found; return { choices: spoken({ conversations: found, total: found.length, more: false, unavailable: false }, "matching").conversations }; }
    return { error: `None of the caller's conversations is titled like "${clean(wanted, 80)}". Use list_conversations or search_conversations, or ask the caller which conversation they mean.` };
  }
  // A DM thread is one of several: reading it does not say what the caller's DMs hold.
  const DM_THREAD_SCOPE = "This is ONE thread of the caller's direct messages, not all of them: for what is in their direct messages, use list_conversations with channel \"direct messages\".";
  async function readResponse(call, args) {
    const limit = Math.min(Math.max(Number(args?.limit) || 15, 1), 40);
    const target = await readTarget(call, args);
    if (target.error) return { error: target.error };
    if (target.choices) return { read: false, note: "Several of the caller's conversations match; ask which one they mean (by title and channel).", conversations: target.choices };
    if (target.current) {
      if (!call.bound) return { error: "The call is not in a conversation yet. Name the conversation to read, or list them first." };
      if (!call.bound.threadTs) return { conversation: call.bound.channelName, current: true, messages: [], note: "The call is at the top level of this conversation: no thread is open yet, so there is nothing to read here." };
      const read = await service.messages(call.bound.actor, call.bound.channelId, call.bound.threadTs, { limit });
      return { about: readFrom(call.bound.channelName, call.bound.title, null), conversation: call.bound.channelName, ...(call.bound.title ? { title: call.bound.title } : {}), current: true, messages: read.messages, ...(call.bound.isDM ? { scope: DM_THREAD_SCOPE } : {}) };
    }
    // Another conversation: admitted by the same rule as moving the call there (own, or channel-wide).
    const read = await service.read(person(call), target.channelId, target.threadTs, { limit, channelWide: true });
    const isDM = read.conversation === channelLabel({ isDM: true }, target.channelId); // the label a direct message gets
    return { about: readFrom(read.conversation, target.title, call.bound || {}), conversation: read.conversation, ...(target.title ? { title: target.title } : {}), id: `${target.channelId}:${target.threadTs}`, current: false,
      note: "Read without moving the call: a task still goes to the conversation the call is in.", messages: read.messages, ...(isDM ? { scope: DM_THREAD_SCOPE } : {}) };
  }
  // Where the messages a read returns come from, first in its answer: a voice that read another
  // conversation's thread said its content as if it were this thread's. `bound` is the call's own
  // place, named when the read is of ANOTHER conversation (null when it is the current one; {}
  // when the call is in no conversation).
  function readFrom(conversation, title, bound) {
    const what = `${title ? `the thread "${clean(title, 160)}" in ` : ""}${conversation || "a conversation"}`;
    if (!bound) return `These messages are from ${what}, the conversation the call is in.`;
    const say = `When you report them, say first that they come from ${what}`;
    if (!bound.channelName) return `These messages are from ${what}. ${say}.`;
    const here = `${bound.threadTs && bound.title ? `the thread "${clean(bound.title, 160)}" in ` : ""}${bound.channelName}`;
    return `These messages are from ${what}: ANOTHER conversation, not the one the call is in (${here}). ${say}; never present them as this conversation's.`;
  }

  // A run_task that asks about the caller's own conversations ("what's in my direct messages?",
  // "what do I have open?", "read me the thread") is the voice's own tools' job: answered here and
  // never posted. The same narrow phrases GPT-Live's delegations are routed by.
  async function answeredHere(call, args) {
    if (args?.confirmed === true) return null;
    const intent = routeDelegation(clean(args?.request, MAX_REQUEST_CHARS));
    const not = { sent: false, note: "Not sent to the agent: this asks about the caller's own conversations, answered here from the gateway. Tell the caller from this answer." };
    if (intent.kind === "list") return { ...not, ...(await listResponse(call, { status: intent.status, channel: intent.channel })) };
    if (intent.kind === "read_thread") return { ...not, ...(await readResponse(call, intent.target ? { title: intent.target } : {})) };
    return null;
  }

  // A remark, or a request that stops mid-phrase, is held: nothing is posted, the voice asks.
  function holdRequest(call, args) {
    if (args?.confirmed === true) return null;
    const request = clean(args?.request, MAX_REQUEST_CHARS);
    const check = checkSpokenRequest(request);
    if (check.kind === "request") return null;
    call.heldRequest = { request, ms: now() };
    void log("voice_request_held", { id: call.id, ownerId: call.ownerId, reason: check.kind }).catch(() => {});
    const confirm = call.provider === "chatgpt" ? "if they confirm with a yes, delegate their answer and the gateway sends it as it is" : "send it only after they confirm, calling run_task again with confirmed:true";
    if (check.kind === "remark") return { sent: false, held: "remark", request,
      note: `Not sent: this asks for nothing, so it is conversation, not a request. Acknowledge it yourself in a few words, and if you already said you sent it, correct that. Only if the caller is answering a question from the agent or asks you to send it, ${confirm}.` };
    return { sent: false, held: "cut-off", request,
      note: `Not sent: the request looks cut off (it ends on "${check.ending}"). Say back what you heard and ask the caller to finish it; send their complete words, or, ${confirm}.` };
  }

  // GPT-Live (ChatGPT sign-in): every request the voice cannot answer arrives as a delegation; the
  // router turns it into one of the tools Gemini would have called, and the answer goes back on
  // the same delegation. A redelivered delegation id is answered once.
  async function handleDelegation(call, { id, text }) {
    if (!id || call.ending) return;
    if (call.delegations.has(id)) return;
    if (call.delegations.size >= MAX_DELEGATIONS_REMEMBERED) call.delegations.delete(call.delegations.keys().next().value);
    call.delegations.set(id, now());
    touch(call);
    const request = clean(text, MAX_REQUEST_CHARS) || clean([...call.transcript].reverse().find((row) => row.who === "caller")?.text, MAX_REQUEST_CHARS);
    const answer = (response) => { try { call.session?.sendToolResponse({ id, name: "gateway", response }); } catch { /* session gone */ } };
    if (!request) return answer({ error: "No request came through. Ask the caller to repeat it." });
    const waiting = call.waitingSetting;
    call.waitingSetting = null;
    call.lastDelegationId = id;
    // A mute phrase the voice delegated anyway is the gateway's, never a task for the agent.
    const muting = muteCommand(call, request);
    if (muting) return answer(muting);
    if (waiting && isSpokenYes(request)) {
      const current = () => !call.ending && call.lastDelegationId === id && call.bound === waiting.bound && now() - waiting.ms < SETTING_PLAN_TTL_MS;
      // The sideband can delegate before the last words of the microphone transcript arrive.
      // An open "yes" is still a possible "yes, but …". Fail closed if its turn never settles.
      let heard = settingsAnswer(call.transcript, waiting);
      for (let elapsed = 0; current() && heard === "waiting" && elapsed < (settingsWaitMs ?? 1500); elapsed += 100) {
        await new Promise(resolve => setTimeout(resolve, 100));
        heard = settingsAnswer(call.transcript, waiting);
      }
      if (!current() || heard !== "yes") {
        return answer({ sent: false, note: "Nothing was sent. Ask the caller to repeat the complete change for a fresh read-back and plain yes." });
      }
      const sent = waiting.request.replace(/[.!?]*$/, ".") + " " + VOICE_SETTINGS_CONFIRMED_PHRASE;
      return handleTool(call, { id, name: "run_task", args: { request: sent, confirmed: true } }, true);
    }
    const labelled = /^runtime setting:\s*/i;
    const change = request.replace(labelled, "").replace(/\s*The caller confirmed this change\.?$/i, "").trim();
    if (labelled.test(request) || asksForRuntimeChange(change)) {
      call.heldRequest = null;
      if (!call.bound) return answer({ sent: false, note: "Switch to a conversation first." });
      const after = call.transcript.at(-1);
      call.waitingSetting = { request: change, bound: call.bound, ms: now(), after, afterLength: after?.text.length || 0 };
      return answer({ sent: false, note: `Read this question word for word: Should I send the change “${change}”? Wait for the caller and delegate their complete answer.` });
    }
    if (waiting && routeDelegation(request).kind === "task") {
      return answer({ sent: false, note: "Nothing was sent. If the caller still wants a change, ask for their revised request and read it back for a fresh yes." });
    }
    const tool = (name, args = {}) => handleTool(call, { id, name, args });
    // "Yes" to a request the gateway held back (a remark or a cut-off request) sends that request.
    const held = call.heldRequest;
    call.heldRequest = null;
    if (held && isConfirmation(request)) return await tool("run_task", { request: held.request, confirmed: true }).catch((error) => answer({ error: clean(error?.message || "The gateway could not handle that request.", 300) }));
    const intent = routeDelegation(request);
    try {
      if (intent.kind === "end_call") return await tool("end_call");
      if (intent.kind === "check_tasks") return await tool("check_tasks");
      if (intent.kind === "read_thread") return await tool("read_thread", intent.target ? { title: intent.target } : {});
      if (intent.kind === "list") return await tool("list_conversations", { status: intent.status, channel: intent.channel });
      if (intent.kind === "mark_done") {
        if (!call.bound?.threadTs) return answer({ error: "The call is not in a thread, so there is nothing to mark Done." });
        return await tool("mark_thread_done", { id: `${call.bound.channelId}:${call.bound.threadTs}` });
      }
      if (intent.kind === "switch") {
        const target = await spokenTarget(call, intent);
        if (target.error) return answer({ error: target.error });
        if (target.choices) return answer({ switched: false, note: "Several conversations match; ask the caller which one (by number or name).", conversations: target.choices });
        return await tool("switch_conversation", target.args);
      }
      return await tool("run_task", { request });
    } catch (error) {
      return answer({ error: clean(error?.message || "The gateway could not handle that request.", 300) });
    }
  }

  // "the second one", "the sales channel", "the pipeline review" → switch_conversation arguments.
  async function spokenTarget(call, { target, index }) {
    if (index) {
      const list = call.lastListed || [];
      const pick = index === -1 ? list[list.length - 1] : list[index - 1];
      return pick ? { args: { id: pick.id } } : { error: `There is no conversation number ${index === -1 ? "last" : index} in the list. Ask what they are working on to list them again.` };
    }
    if (isDirectRequest(target)) return { args: { channel: "direct messages" } };
    const channel = channelNameFrom(target);
    if (channel) return { args: { channel } };
    const found = (await conversations(call, { status: "all", query: target, limit: 5 })).conversations;
    const wanted = target.toLowerCase();
    const exact = found.filter((c) => c.title.toLowerCase() === wanted);
    if (found.length === 1 || exact.length === 1) return { args: { id: (exact[0] || found[0]).id } };
    if (found.length > 1) { call.lastListed = found; return { choices: numbered({ conversations: found, total: found.length, more: false, unavailable: false }).conversations }; }
    // No conversation by that name: perhaps a channel ("switch to sales").
    try { const resolved = await resolveSwitch(call, { channel: target }); return { args: { channel: resolved.channelId } }; }
    catch { return { error: `No conversation or channel matches "${clean(target, 80)}".` }; }
  }

  async function admitTask(call, id, args, confirmedSetting) {
    const respond = (response, scheduling) => ({ response, scheduling });
    if (!call.bound) return respond({ error: "The call is not in a conversation yet, so nothing was sent. Switch to one first (list_conversations, then switch_conversation; channel \"direct messages\" for the caller's direct messages), then send the request again." }, "WHEN_IDLE");
    const request = clean(args?.request, MAX_REQUEST_CHARS);
    if (!request) return respond({ error: "The request was empty." }, "SILENT");
    if (call.tasks.size >= MAX_TASKS_PER_CALL) return respond({ error: "This call has reached its task limit; end the call and start a new one for more." }, "WHEN_IDLE");
    const bound = call.bound;
    // A `/sudo` thread takes no spoken request: the caller writes in that thread themselves.
    if (bound.threadTs) {
      try { await service.refuseSudo(bound.slug, bound.threadTs); }
      catch (error) { return respond({ error: error?.message || String(error) }, "WHEN_IDLE"); }
    }
    const thread = await openTaskThread(call, request, bound);
    const { hub, via } = thread;
    if (call.ending || call.bound !== bound) throw new Error("The call moved before the task could start.");
    const inFlightHere = [...call.tasks.values()].filter((t) => ["queued", "running"].includes(t.status) && t.channelId === call.bound.channelId && t.threadTs === thread.threadTs).length;
    if (inFlightHere >= MAX_RUNNING_TASKS_PER_THREAD) return respond({ error: "Three tasks are already in progress in this conversation; wait for one to finish, or switch to another conversation — tasks there run in parallel." }, "WHEN_IDLE");
    const task = { id: call.nextTask++, confirmedSetting, runId: `voice:${call.id}:${id}`, request, status: "queued", startedMs: now(), summary: "", channelId: call.bound.channelId, slug: call.bound.slug, isDM: call.bound.isDM, threadTs: thread.threadTs, channelName: call.bound.channelName, title: call.bound.title || "", requestPosted: thread.opened, actor: bound.actor, via, hub };
    const reservation = service.reserve(task.actor, { runId: task.runId, origin: VOICE_CALL_ORIGIN, slug: task.slug, channelId: task.channelId,
      threadKey: task.threadTs, isDM: task.isDM, shown: task.request });
    if (!reservation.accepted) {
      await reservation.acquired;
      throw new Error("The voice request could not reserve this thread.");
    }
    const { handle, acquired } = reservation;
    task.handle = handle;
    call.tasks.set(task.id, task);
    broadcast(call, { type: "task", ...taskView(task) });
    // The hub's line for this request, written while the voice answers.
    task.noted = noteDispatch(call, task);
    // What was posted, word for word: the voice repeats it so the caller can catch a cut-off request.
    const response = thread.opened
      ? { status: "started", task: task.id, conversation: call.bound.channelName, sent: task.request, id: `${call.bound.channelId}:${thread.threadTs}`, note: "Posted as a new message in the channel; the call now follows that thread." }
      : { status: "started", task: task.id, conversation: call.bound.channelName, sent: task.request };
    void executeTask(call, task, acquired, handle).catch(error => {
      task.status = "failed"; task.summary = "Could not complete the voice request.";
      broadcast(call, { type: "task", ...taskView(task) });
      return log("voice_call_error", { id: call.id, stage: "dispatch", error: error?.name || "Error" }).catch(() => {});
    }).finally(() => service.release(reservation, task.runId, { preserved: task.preserveOnShutdown === true }));
    return respond(response, "SILENT");
  }

  // The hub's line for a request: what was sent where. Best-effort, like every hub post.
  async function noteDispatch(call, task) {
    try {
      task.link = await service.link(task.actor, task.channelId, task.threadTs);
      if (!task.hub) return;
      const where = task.link ? `[${task.requestPosted ? "a new conversation" : task.title || "this thread"}](${task.link})` : task.requestPosted ? "a new conversation" : task.title || "a thread";
      await service.say(task.hub.actor, task.hub.channelId, task.hub.threadKey, `🎙️ **Task ${task.id}** → ${where}: ${clean(task.request, 600)}`);
    } catch (error) { await log("voice_call_error", { id: call.id, stage: "hub", error: error?.message || String(error) }).catch(() => {}); }
  }
  // …and how it ended, after the dispatch line.
  async function noteOutcome(call, task, { result, failure }) {
    if (!task.hub) return;
    await task.noted?.catch?.(() => {});
    const open = task.link ? ` — [open](${task.link})` : "";
    const text = result ? `✅ **Task ${task.id} finished**${open}\n> ${clean(result.content, 300).replace(/\n+/g, " ")}` : `⚠️ **Task ${task.id} did not finish**${open}: ${clean(failure, 300)}`;
    await service.say(task.hub.actor, task.hub.channelId, task.hub.threadKey, text)
      .catch((error) => log("voice_call_error", { id: call.id, stage: "hub", error: error?.message || String(error) }).catch(() => {}));
  }

  async function executeTask(call, task, acquired, handle) {
    const { threadTs } = task;
    const outcome = await service.run(task.actor, {
      runId: task.runId, origin: VOICE_CALL_ORIGIN, channelId: task.channelId, slug: task.slug, isDM: task.isDM, threadKey: threadTs,
      shown: task.request, posted: task.requestPosted, via: task.via,
      // The request as spoken plus the voice note (mishearings, spoken-answer shape, the last
      // exchanges); the thread shows only the request.
      text: () => buildVoiceTaskText({ request: task.request, confirmedSetting: task.confirmedSetting, callerName: call.callerName, transcript: call.transcript, provider: call.provider }),
      overrides: call.preferences?.taskSpeed === "quick" ? { effort: VOICE_TASK_EFFORT } : null,
      taskKind: "voice-task", answerAccess: "voice", words: voiceWords(),
    }, { handle, acquired }, {
      assertLive: () => { if (call.ending || calls.get(call.id) !== call) throw new Error("The call ended before the task started."); },
      gone: () => call.ending, preserved: () => task.preserveOnShutdown === true,
      onRunning: () => { task.status = "running"; broadcast(call, { type: "task", ...taskView(task) }); },
      onEvent: (event) => noteActivity(call, task, event),
      onSettled: () => { task.endedMs = now(); },
    });
    if (outcome.preserved) return;
    const { result, failure } = outcome;
    if (result) { task.status = "done"; task.summary = clean(result.content, 1_200); }
    else { task.status = "failed"; task.summary = clean(failure, 600); }
    broadcast(call, { type: "task", ...taskView(task) });
    await noteOutcome(call, task, { result, failure });
    if (call.ending || !call.session?.ready) return;
    // A result from the conversation the call is in is relayed. One from a conversation the call
    // has since left is only ANNOUNCED: the caller moved on, so they get a one-line heads-up and
    // can switch back (or ask check_tasks) for the content, which stays in the task summary.
    const here = call.bound?.channelId === task.channelId && call.bound?.threadTs === threadTs;
    if (here) {
      call.session.sendText(`[gateway] ${result ? `Task ${task.id} finished. Result: ${clean(result.content, RESULT_TO_MODEL_CHARS)}` : `Task ${task.id} failed: ${clean(failure, 400)}`}`);
      return;
    }
    const what = clean(task.request, 80);
    call.session.sendText(`[gateway] Task ${task.id} ("${what}") in ${task.channelName}${task.title ? ` — ${task.title}` : ""} ${result ? "has finished" : "failed"}, but the call is no longer in that conversation. Do NOT read its result now: tell the caller in one short sentence that an answer is waiting there, and that you can switch back if they want it. The content is available through check_tasks or after switching.`);
  }

  function subscribe(id, ownerId, listener) {
    const call = calls.get(id);
    if (!call || call.ownerId !== ownerId) throw httpError(404, "That call is not active.");
    call.listeners.add(listener);
    listener(snapshotView(call));
    resume(call);
    return () => { call.listeners.delete(listener); };
  }

  function audio(id, ownerId, chunk) {
    const call = calls.get(id);
    if (!call || call.ownerId !== ownerId) throw httpError(404, "That call is not active.");
    touch(call); resume(call);
    // Muted by voice: the provider hears nothing; only the gateway's unmute listener does.
    if (call.mute) { call.listener?.push(chunk); return false; }
    if (!call.session?.ready) return false;
    if (call.openingReason) {
      const reason = call.openingReason;
      call.openingReason = "";
      call.session.sendText(`[gateway] The person answered an incoming call. Its approved reason is ${JSON.stringify(reason)}. Briefly greet them and explain this reason, then listen. Do not perform a task until they ask. The phone audio path is now ready.`);
    }
    return call.session.sendAudio(chunk);
  }

  // The browser was hidden or unloaded (a phone locking its screen fires the same events as a tab
  // closing): end the call unless audio or a new event stream shows up within the grace window.
  function suspend(id, ownerId, graceMs = suspendGraceMs) {
    const call = calls.get(id);
    if (!call || call.ownerId !== ownerId) throw httpError(404, "That call is not active.");
    if (call.suspendTimer) return true;
    const timer = setTimeout(() => { call.suspendTimer = null; void end(id, ownerId, "the caller's device went away"); }, graceMs); timer.unref?.();
    call.suspendTimer = timer; call.timers.push(timer);
    broadcast(call, { type: "suspended", graceMs });
    return true;
  }
  function resume(call) {
    if (!call.suspendTimer) return;
    clearTimeout(call.suspendTimer); call.suspendTimer = null;
    broadcast(call, { type: "resumed" });
  }

  async function switchConversation(id, ownerId, { channelId, threadTs = "" }) {
    const call = calls.get(id);
    if (!call || call.ownerId !== ownerId || call.ending) throw httpError(404, "That call is not active.");
    if (!channelId) throw httpError(400, "Choose a conversation for the call.");
    if (!call.session?.ready) throw httpError(409, "The call is still connecting. Try again once connected.");
    const target = threadTs ? await resolveSwitch(call, { id: `${channelId}:${threadTs}` }) : { channelId, threadTs };
    const result = await bind(call, target);
    touch(call);
    // Gemini names its tools; GPT-Live delegates, and the router lists the DM for it.
    const dmNote = call.bound?.isDM && call.provider !== "chatgpt" ? `\n${DM_BOUND_NOTE}` : "";
    if (!result.unchanged) call.session.sendText((result.topLevel
      ? `[gateway] The caller moved this active call using the dashboard. You are now at the top level of ${result.channelName}: the next run_task is posted as a new channel message and the call follows its thread. You have read no messages here.`
      : `[gateway] The caller moved this active call using the dashboard. You are now in ${result.channelName}, thread ${result.threadTs}, conversation id ${channelId}:${result.threadTs}${result.title ? ` — ${result.title}` : ""}. Use this conversation for subsequent tasks. The messages you have read there, oldest first (use read_thread for more):\n${result.context.text || "No recent messages."}`) + dmNote);
    return { id, bound: boundView(call), switched: !result.unchanged };
  }

  // The transcript from `from` on as Markdown messages of at most MAX_TRANSCRIPT_POST_CHARS each,
  // at most `maxPosts` of them (the rest is said to be cut).
  function transcriptPosts(call, from, maxPosts = MAX_TRANSCRIPT_POSTS) {
    const posts = [];
    let lines = [], used = 0;
    for (const row of call.transcript.slice(from)) {
      const line = `> **${row.who === "caller" ? call.callerName : "Agent"}:** ${clean(row.text, 600)}`;
      if (used + line.length > MAX_TRANSCRIPT_POST_CHARS && lines.length) {
        posts.push(lines.join("\n")); lines = []; used = 0;
        if (posts.length >= maxPosts) { posts[posts.length - 1] += "\n> _(transcript truncated)_"; return posts; }
      }
      lines.push(line); used += line.length + 1;
    }
    if (lines.length) posts.push(lines.join("\n"));
    return posts;
  }

  // What was said in the bound channel since the last flush goes into that channel's hub (opened
  // now if nothing was posted there yet). Nothing said, nothing posted.
  async function flushSegment(call) {
    const bound = call.bound;
    if (!bound) return;
    const from = call.segmentStart;
    call.segmentStart = call.transcript.length;
    const posts = transcriptPosts(call, from);
    if (!posts.length) return;
    try {
      const hub = await ensureHub(call, bound);
      for (const [index, text] of posts.entries()) {
        await service.say(hub.actor, hub.channelId, hub.threadKey, `${index ? "" : `🗣️ **What was said** — ${minutes(now() - bound.since)} min${call.transcriptTruncated && from === 0 ? " _(earliest part dropped)_" : ""}\n`}${text}`);
      }
    } catch (error) { await log("voice_call_error", { id: call.id, stage: "segment", error: error?.message || String(error) }).catch(() => {}); }
  }

  // The end of the call: the last segment into its hub, a closing line in every hub, and the
  // whole call — figures, channels, requests with their outcomes, transcript — in the record.
  async function closeCall(call, { durationMs = 0, costUSD = 0, reason = "", endedMs = now() } = {}) {
    const visit = call.visited.at(-1);
    if (visit && call.bound) visit.durationMs = (visit.durationMs || 0) + Math.max(0, endedMs - call.bound.since);
    await flushSegment(call);
    const all = [...call.tasks.values()];
    const voiceCost = call.provider === "chatgpt" ? "ChatGPT plan voice" : `~$${costUSD.toFixed(4)} voice`;
    const head = `📞 **Voice call ended** — ${minutes(durationMs)} min · ${all.length} task${all.length === 1 ? "" : "s"} · ${voiceCost}${reason && reason !== "the caller hung up" ? ` · ${reason}` : ""}`;
    for (const hub of call.hubs.values()) {
      const here = all.filter((t) => t.channelId === hub.channelId).length;
      await service.say(hub.actor, hub.channelId, hub.threadKey, `${head.replace(/ · \d+ tasks?/, ` · ${here} task${here === 1 ? "" : "s"} here`)}${call.record?.link ? ` · [call record](${call.record.link})` : ""}`)
        .catch((error) => log("voice_call_error", { id: call.id, stage: "summary", error: error?.message || String(error) }).catch(() => {}));
    }
    const lines = [head];
    const channels = [...call.hubs.values()].map((h) => `${h.channelName}${h.link ? ` ([hub](${h.link}))` : ""}`);
    if (channels.length) lines.push(`**Channels:** ${channels.join(" · ")}`);
    if (all.length) lines.push("**Tasks**", ...all.map((t) => `${t.id}. ${clean(t.request, 160)} — ${t.status}${t.link ? ` ([thread](${t.link}))` : ""} · ${t.channelName}${t.summary && t.status === "done" ? `\n> ${clean(t.summary, 200).replace(/\n+/g, " ")}` : ""}`));
    const target = call.record ? null : call.bound && hubIn(call, call.bound.channelId);
    try {
      if (call.record) {
        await service.say(person(call), call.record.channelId, call.record.threadKey, lines.join("\n"));
        for (const [index, text] of transcriptPosts(call, 0).entries()) {
          await service.say(person(call), call.record.channelId, call.record.threadKey, `${index ? "" : `🗣️ **Transcript**${call.transcriptTruncated ? " _(earliest part dropped)_" : ""}\n`}${text}`);
        }
      } else if (target) {
        // No record (the direct message could not be opened): the summary stays in the hub.
        await service.say(target.actor, target.channelId, target.threadKey, lines.join("\n"));
      }
    } catch (error) { await log("voice_call_error", { id: call.id, stage: "summary", error: error?.message || String(error) }).catch(() => {}); }
  }

  function memoryLine(call, { durationMs }) {
    const date = new Date(call.startedMs).toISOString().slice(0, 10);
    const visited = [...new Map(call.visited.map((v) => [`${v.channelId}:${v.threadTs}`, v])).values()];
    const places = visited.length ? visited.map((v) => `${v.channelName}${v.title ? ` "${clean(v.title, 60)}"` : ""}`).join(", ") : "no conversation";
    const tasks = [...call.tasks.values()];
    const work = tasks.length ? `; tasks: ${tasks.map((t) => `"${clean(t.request, 70)}" (${t.status})`).join(", ")}` : "";
    return clean(`Voice call on ${date} (${minutes(durationMs)} min): worked in ${places}${work}`, 600);
  }

  async function end(id, ownerId, reason = "ended", shutdown = false) {
    const call = calls.get(id);
    if (!call || (ownerId && call.ownerId !== ownerId)) return false;
    if (call.ending) return true;
    call.ending = true; call.status = "ended";
    calls.delete(id);
    for (const timer of call.timers) { clearTimeout(timer); clearInterval(timer); }
    clearTimeout(call.utteranceTimer);
    try { call.listener?.close(); } catch { /* fine */ }
    call.listener = null;
    try { call.session?.close(); } catch { /* fine */ }
    for (const task of call.tasks.values()) {
      const key = `${task.slug || task.channelId}::${task.threadTs}`;
      if (!task.handle || !queue.hasRun(key, task.runId)) continue;
      if (shutdown || isForceStopping()) {
        task.preserveOnShutdown = true;
        task.handle.controller.abort();
        continue;
      }
      // A task whose answer is already going out (thread-turn-queue.ts claimFinish) is left alone.
      const verdict = queue.stopActive(key, task.runId);
      if (verdict !== "stopped" && verdict !== "finished") {
        queue.cancelQueued(key, task.runId);
        task.handle.controller.abort();
      }
      finishActiveRun(task.runId);
    }
    const durationMs = Math.max(0, now() - call.startedMs);
    // A ChatGPT-sign-in call is paid by the plan's voice allowance: no API cost to estimate.
    const costUSD = call.provider === "chatgpt" ? 0 : estimateVoiceCost(call.model, call.usage);
    const first = call.visited[0] || null;
    const connected = call.provider !== "chatgpt" || Boolean(call.session);
    try {
      if (connected) await record({ channelId: call.bound?.channelId || first?.channelId || "", slug: call.bound?.slug || "", authorId: call.ownerId, engine: call.provider === "chatgpt" ? CHATGPT_VOICE_ENGINE : VOICE_ENGINE, model: call.model, taskKind: "voice-call",
        result: { usage: { input_tokens: call.usage.audioIn + call.usage.textIn, output_tokens: call.usage.audioOut + call.usage.textOut }, costUSD, durationMs, model: call.model, ...(call.provider === "chatgpt" ? { audioMs: call.audioMs, subscription: true } : {}) } });
    } catch { /* accounting is best-effort */ }
    // The voice-minute meter (voice-minutes.ts): one record per connected ChatGPT call.
    if (call.provider === "chatgpt" && call.connectedAtMs) {
      try { await recordMinutes({ callId: id, login: call.chatgptLogin, ownerId: call.ownerId, audioMs: call.audioMs, connectedMs: now() - call.connectedAtMs, planType: call.planType || "" }); }
      catch { /* metering is best-effort */ }
    }
    await closeCall(call, { durationMs, costUSD, reason, endedMs: call.startedMs + durationMs });
    const threads = [...new Map(call.visited.filter((v) => v.threadTs).map((v) => [`${v.channelId}:${v.threadTs}`, {
      channelId: v.channelId, channelName: v.channelName, threadTs: v.threadTs, title: v.title,
    }])).values()].map((v) => {
      const visits = call.visited.filter((x) => x.channelId === v.channelId && x.threadTs === v.threadTs);
      return { ...v, durationMs: visits.reduce((sum, x) => sum + (x.durationMs || 0), 0), messageTs: "" };
    });
    // The call's hubs and its record are part of its receipt too.
    for (const hub of call.hubs.values()) threads.push({ channelId: hub.channelId, channelName: hub.channelName, threadTs: hub.threadKey, title: "Voice call hub", durationMs: 0, messageTs: "", hub: true });
    const highlights = call.transcript.map((row) => `${row.who === "caller" ? "You" : "Agent"}: ${clean(row.text, 500)}`);
    const outcomes = [...call.tasks.values()].map((task) => `${clean(task.request, 200)} — ${task.status}${task.summary ? `: ${clean(task.summary, 700)}` : ""}`);
    const summary = [memoryLine(call, { durationMs }), ...(outcomes.length ? ["", "Tasks and results", ...outcomes] : []),
      ...(highlights.length ? ["", "Conversation highlights", ...highlights.slice(0, 20)] : []),
      ...(call.transcriptTruncated || highlights.length > 20 ? ["Some conversation highlights were omitted. See the thread posts for more."] : [])].join("\n");
    try {
      await saveHistory({ id, ownerId: call.ownerId, teamId: call.teamId || "", startedMs: call.startedMs,
        endedMs: call.startedMs + durationMs, durationMs, costUSD, model: call.model, summary, reason: clean(reason, 200), threads });
    } catch (error) { await log("voice_call_error", { id, stage: "history", error: error?.message || String(error) }).catch(() => {}); }
    let memory = { saved: false };
    try { memory = await saveMemory({ ownerId: call.ownerId, text: memoryLine(call, { durationMs }) }); }
    catch (error) { await log("voice_call_error", { id, stage: "memory", error: error?.message || String(error) }).catch(() => {}); }
    broadcast(call, { type: "ended", reason: clean(reason, 200), durationMs });
    call.listeners.clear();
    await log("voice_call_ended", { id, channelId: call.bound?.channelId || "", threadTs: call.bound?.threadTs || "", ownerId: call.ownerId, durationMs, costUSD, tasks: call.tasks.size, visited: call.visited.length, memorySaved: memory?.saved === true, reason: clean(reason, 200) }).catch(() => {});
    return true;
  }

  async function endAll(reason = "gateway shutting down") {
    await Promise.all([...calls.keys()].map((id) => end(id, "", reason, true)));
  }

  // Running ChatGPT calls, for the voice-minute meter: what each has used so far.
  function liveChatgpt() {
    return [...calls.values()].filter((call) => call.provider === "chatgpt" && call.connectedAtMs && !call.ending)
      .map((call) => ({ login: call.chatgptLogin, ownerId: call.ownerId, usedMs: callUsedMs({ audioMs: call.audioMs, connectedMs: now() - call.connectedAtMs }) }));
  }

  return { available, start, offer, heartbeat, subscribe, audio, unmute, switchConversation, suspend, end, endAll, liveChatgpt, get: (id) => calls.get(id) || null, size: () => calls.size };
}

let shared = null;
export function callManager() {
  if (!shared) { shared = createCallManager(); setLiveChatgptUsageSource(() => shared?.liveChatgpt?.() || []); }
  return shared;
}
export function resetCallManagerForTests(manager = null) { shared = manager; }
