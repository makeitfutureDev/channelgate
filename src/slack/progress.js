// Native Slack progress UI for a running turn (extracted from slack/app.js — the 2026-08 restructure notes (internal repo)
// Phase 2.1): the assistant-status shimmer, the unified tool/progress timeline card, and the
// streaming answer writer. startProgress() is the one entry point; startStreamingProgress owns
// the final message (ownsFinal:true) — the caller must call finalize(result) instead of posting.
import { mdToMrkdwn, chunkMrkdwn, resolveMentions, createMentionStream, defangControlSeqs } from "./format.js";
import { createTtlSet, isSlackInvalidBlocksError, postChunkedReply, MAX_SLACK_CHARS } from "./util.js";
import { startRunningReaction } from "./thread-running-reaction.ts";
import { footerText, footerButtons, footerBlocks } from "./footer.js";
import { answerImageBlocks, shareAnswerImageFiles } from "./images.js";
import { setAgentSessionStatus, keepsSessionProcessing, noteSessionStatusRefusedOnStop, SESSION_STATUS } from "./agent-sessions.js";
import { runtimeStatusLabel } from "../gateway/model-info.js";
import { describeSilence } from "../engines/watchdog.js";
import { INITIAL_TURN_STATUS, statusFor } from "../gateway/turn-status.ts";
import { endsInGatewayWords, INTERIM_TEXT_MARK } from "../gateway/turn-ending.ts";
import { createInlineTableStream, normalizeInlineTables } from "../platforms/format/inline-tables.ts";

// Live feedback: while Claude runs, edit the placeholder every ~1.5s (Slack's chat.update rate
// limit) with the streamed text + a cursor, falling back to an activity line before any text.
// Slack Assistant working UI in an AI-app / assistant thread
// (assistant.threads.setStatus). `status` drives the compact "<bot> is using…" activity line;
// `loading_messages` drives the separate, prominent loading copy above the composer. It no-ops
// gracefully outside an assistant thread or without the required scope. Pass "" to clear.
// Threads where setStatus has already been refused (not an assistant thread, missing
// assistant:write, unusable thread_ts). Once it fails it will fail every time, and the liveness
// heartbeat now calls this every 20s — without this the SDK logs the same error on a timer for the
// whole run. Bounded so a long-lived daemon can't grow it without limit.
const assistantStatusOff = createTtlSet(60 * 60 * 1000);
const SLACK_LOADING_MESSAGE_MAX_CHARS = 50;
const SLACK_LOADING_MESSAGE_MAX_COUNT = 10;
const STATUS_REASSERT_AFTER_MESSAGE_MS = 1_500;
// A finished turn clears the assistant status, but DELIVERY must never wait on that clear.
// assistant.threads.setStatus is rate-limited per workspace, and a busy daemon can sit inside a
// single retry-after sleep for minutes — long enough that answers arrived tens of minutes after
// the run that produced them had already finished. The terminal clear is therefore raced against
// this short grace: long enough that a healthy workspace still ends with a cleared status before
// the answer lands, short enough that a jammed status surface costs the reader seconds rather
// than the answer. The clear itself is never abandoned — only the waiting is bounded.
const STATUS_CLEAR_GRACE_MS = 5_000;

// The answer stream: the shared inline-table rule (platforms/format/inline-tables.ts), then
// mention resolution. Same push/flush shape as the mention stream it wraps.
function createAnswerStream(dir) {
  const tables = createInlineTableStream();
  const mentions = createMentionStream(dir);
  return {
    push: (text) => mentions.push(tables.push(text)),
    flush: () => mentions.push(tables.flush()) + mentions.flush(),
  };
}

function normalizeLoadingMessage(message) {
  const text = String(message);
  if (text.length <= SLACK_LOADING_MESSAGE_MAX_CHARS) return text;
  let clipped = "";
  for (const char of text) {
    if (clipped.length + char.length > SLACK_LOADING_MESSAGE_MAX_CHARS - 1) break;
    clipped += char;
  }
  return `${clipped}…`;
}

// Resolves true when Slack accepted the status, false when this thread can't show one. This
// temporary surface is independent of the persistent task/toolbox card in the streamed message.
// A non-empty `status` means the turn is working (the agent session goes `processing`, which is
// what shows Slack's native Stop button); "" clears it (`active`). The phrase and the loading
// messages only reach the legacy surface — see agent-sessions.js for the two surfaces.
export function setAssistantStatus(client, channel, threadTs, status, loadingMessages = [], { username = status ? "AI agent" : "", channelSession = false, isCurrent } = {}) {
  // A code channel's session is the channel's own (no thread); every other session is a thread's.
  if (!threadTs && !channelSession) return Promise.resolve(false);
  const key = `${channel}:${threadTs || ""}`;
  // A CLEAR is never gated: a thread that refused an activity write may still hold a native
  // session in `processing` (the Stop button up), and Slack never moves it off that on its own.
  // agent-sessions.js remembers per thread which surface refused, so this costs nothing extra.
  if (status && assistantStatusOff.has(key)) return Promise.resolve(false);
  const normalizedLoadingMessages = loadingMessages
    .slice(0, SLACK_LOADING_MESSAGE_MAX_COUNT)
    .map(normalizeLoadingMessage);
  return setAgentSessionStatus(client, { channel, threadTs, phrase: status, loadingMessages: normalizedLoadingMessages, username, channelSession, isCurrent })
    .then((accepted) => {
      // Not an assistant thread / not a member / unusable thread_ts — fall back to the placeholder
      // edit, and stop asking for this thread.
      if (!accepted && status && (!isCurrent || isCurrent())) assistantStatusOff.add(key);
      return accepted;
    })
    .catch(() => {
      if (status && (!isCurrent || isCurrent())) assistantStatusOff.add(key);
      return false;
    });
}

// A mid-turn rollover closes a live message while the turn goes on. `chat.stopStream` would
// otherwise mark the session `active` (no Stop button, no loading UX) until the next status write
// re-asserts it — keep it `processing` across the rollover on every thread whose session is known
// to be working, natively or through the legacy bridge a direct message uses (agent-sessions.js
// keepsSessionProcessing). Before that, a direct message lost Stop at every rollover.
function rolloverStopArgs(channel, threadTs, args = {}) {
  return keepsSessionProcessing(channel, threadTs)
    ? { ...args, session_status: SESSION_STATUS.processing }
    : args;
}

// Turn a tool name (and assembled target) into a readable label. MCP tools come through as
// "mcp__<server>__<tool>" — show "server · tool". The target (file/command/query) is appended
// in parentheses, mirroring Claude Code's own "Read(file.js)" style.
function prettyToolName(name) {
  if (!name) return "tool";
  if (name.startsWith("mcp__")) {
    const parts = name.slice(5).split("__");
    const server = parts[0] || "mcp";
    const tool = parts.slice(1).join("__");
    return tool ? `${server} · ${tool}` : server;
  }
  return name;
}
function toolLabel(name, target) {
  const label = prettyToolName(name);
  return target ? `${label}(${target})` : label;
}

// Slack has been observed red-flagging a task_update row that remains in_progress for roughly
// five minutes, even while its title keeps changing. Heartbeats therefore use completed pulses
// and rotate identities with margin before that undocumented boundary. A completed pulse still
// visibly changes its elapsed/title every tick, but an abrupt daemon restart cannot strand a
// heartbeat spinner for Slack to later turn into "Something went wrong".
const HEARTBEAT_ROW_ROTATE_MS = 4 * 60_000;
const isHeartbeatRow = (id) => String(id || "").startsWith("heartbeat-");
// Everything except a liveness pulse is work the reader actually asked about: a tool, a subagent,
// a TodoWrite item, a notice, a progress-report stage or its plan title. Only that is worth
// creating a card for once the answer has started (see pushTimeline).
const isSubstantiveChunk = (chunk) => chunk?.type !== "task_update" || !isHeartbeatRow(chunk?.id);

// Slack's client also red-flags the MESSAGE itself: one that stays in the streaming state for
// roughly five minutes renders a "Something went wrong" banner even while appends keep succeeding
// (verified empirically 2026-08-09 — server-side `streaming_state` stays `in_progress` and every
// append returns ok past the boundary, so the flag is pure client rendering on stream age).
// A long turn therefore never keeps one message streaming that long: before the boundary the
// current stream is finalized and a fresh stream receives the complete compiled reply/toolbox.
// Only after that replacement is durable is the retired bot message removed. This applies to both
// a long tool phase and a long answer — message age, not task-row state, is the trigger.
const STREAM_ROLLOVER_MS = 4.5 * 60_000;

// The SDK's ChatStreamer holds answer text in memory until ~256 characters have accumulated and
// only then calls Slack. That keeps a fast token stream under the rate limit, but it has no clock:
// a short sentence ending stays invisible for as long as the model is silent afterwards — thinking,
// running a tool, waiting on a subagent — so the reader sees a reply that ends mid-word under a
// live "Writing" indicator and reads it as a run that died. Buffered text is therefore flushed
// after this much quiet, and eagerly before a tool call (the pause everyone notices). Short
// enough that a pause reads as a pause, long enough that an uninterrupted stream still batches.
const STREAM_IDLE_FLUSH_MS = 1_500;

// Native streams can roll between arbitrary answer deltas. If that happens inside a fenced code
// block, close the fence in the retired fallback copy; its replacement receives the original
// compiled Markdown (and therefore the original open fence) unchanged.
function activeMarkdownFence(text) {
  let active = null;
  for (const line of String(text || "").replace(/\r\n/g, "\n").split("\n")) {
    const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    const [, indent, marker, suffix] = match;
    if (!active) {
      // A backtick fence's info string cannot itself contain a backtick. Ignoring that malformed
      // shape avoids treating inline-ish content such as ```code``` as an opener.
      if (marker[0] === "`" && suffix.includes("`")) continue;
      active = { marker, opener: `${indent}${marker}${suffix}` };
    } else if (marker[0] === active.marker[0] && marker.length >= active.marker.length && !suffix.trim()) {
      active = null;
    }
  }
  return active;
}

// The live stream stops at a whole-delta boundary, which can fall inside a fenced code block and
// mid-line. The head closes that fence (activeMarkdownFence above); the remainder posted below it
// must reopen it, or its code reads as prose and its closing fence opens a stray block running to
// the end. `head` is what streamed, `tail` the rest of the same answer. The fence is judged on the
// COMPLETE line the cut fell in, so a cut inside a fence line itself moves that line whole:
// - inside a code line: the tail starts in the reopened fence with the rest of that line;
// - inside an opening fence line: the tail starts with the whole opener (the head showed only a
//   fragment of it);
// - inside or right before a closing fence line: the head already closed the block, so that fence
//   line is dropped and the tail starts on the next line. When nothing follows it the remainder is
//   empty, nothing is posted below, and the head's "continued below" note is left without a
//   follow-up (the head is not rewritten after the cap).
// Code characters are never repeated or lost; only fence markup is. Returns the remainder as
// Markdown and the fence it reopens (null when it reopens none).
function reopenOverflowFence(head, tail) {
  const text = String(head || "").replace(/\r\n/g, "\n");
  const rest = String(tail || "");
  const lineStart = text.lastIndexOf("\n") + 1;
  const partial = text.slice(lineStart);
  const eol = rest.indexOf("\n");
  const restOfLine = eol === -1 ? rest : rest.slice(0, eol);
  const afterLine = eol === -1 ? "" : rest.slice(eol + 1);
  const before = activeMarkdownFence(text.slice(0, lineStart));
  const after = activeMarkdownFence(text.slice(0, lineStart) + partial + restOfLine);
  if (before?.opener !== after?.opener) {
    if (!after) return { text: afterLine, fence: null };
    if (partial) return { text: `${partial}${restOfLine}\n${afterLine}`, fence: after };
  }
  if (!before) return { text: rest, fence: null };
  // The head judged its partial line on its own: when that fragment looked like a closing fence
  // (e.g. "```" of a "```js" content line), the head showed it as markup, so it is code here.
  const shownAsMarkup = partial && activeMarkdownFence(text)?.opener !== before.opener;
  return { text: `${before.opener}\n${shownAsMarkup ? partial : ""}${rest}`, fence: before };
}

export function continueOverflowFence(head, tail) {
  return reopenOverflowFence(head, tail).text;
}

// The remainder is posted through mdToMrkdwn and chunkMrkdwn, and Slack's mrkdwn knows only ```
// blocks: any ``` line toggles one, any ``` run closes one, and blocks cannot nest. A reopened
// block that mrkdwn would misread — a ~~~ fence, a longer backtick fence, or a body holding ```
// runs (a ``` block nested in a ~~~ block) — is rewritten for it: a ``` opener with the same
// info string, every ``` run inside broken with zero-width spaces (as ui-render's fencedPreview
// does, so it still reads as ```), and a ``` closer. A plain ``` block is left as it is.
const MRKDWN_FENCE = "```";
const defuseFences = (line) => line.replaceAll(MRKDWN_FENCE, "`​`​`");

// Every fenced block of `markdown` that mrkdwn would misread (see above), rewritten for it. Text
// outside the blocks and plain ``` blocks are returned as they are; a block the text ends inside
// stays open, for the caller's chunking to close.
export function fencesForMrkdwn(markdown) {
  const out = [];
  let open = null;
  const emit = (block, closer) => {
    const plain = block.marker === MRKDWN_FENCE && !block.body.some((line) => line.includes(MRKDWN_FENCE));
    if (plain) out.push(block.line, ...block.body, ...(closer === null ? [] : [closer]));
    else out.push(MRKDWN_FENCE + defuseFences(block.info), ...block.body.map(defuseFences), ...(closer === null ? [] : [MRKDWN_FENCE]));
  };
  for (const line of String(markdown || "").replace(/\r\n/g, "\n").split("\n")) {
    const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
    if (!open) {
      // The same opener rule as activeMarkdownFence: a backtick fence's info string holds no backtick.
      if (match && !(match[2][0] === "`" && match[3].includes("`"))) open = { marker: match[2], info: match[3], line, body: [] };
      else out.push(line);
    } else if (match && match[2][0] === open.marker[0] && match[2].length >= open.marker.length && !match[3].trim()) {
      emit(open, line);
      open = null;
    } else {
      open.body.push(line);
    }
  }
  if (open) emit(open, null);
  return out.join("\n");
}

export function continueOverflowForSlack(head, tail) {
  return fencesForMrkdwn(reopenOverflowFence(head, tail).text);
}

// Drives ONLY the native Slack assistant status animation (the shimmering line) while a run is
// in progress — no placeholder message, no chat.update streaming. The phrase tracks progress:
// thinking summaries carry the actual reasoning gist, tool phases the tool label. Once run.js
// resolves the spawn runtime, every phase carries its model label so the requester can see what
// is doing the work before the answer/footer arrives. A fallback runtime replaces that label
// mid-turn. Slack clears this status whenever the app posts in the thread, so the liveness tick
// RE-ASSERTS the current phrase even when unchanged — a cleared line comes back within one tick
// instead of staying dark until the next phase change. stop() clears it and waits for that clear
// attempt before the answer stream is finalized.
const statusOwners = new WeakMap();
function startStatusAnimation(client, channel, threadTs, { channelSession = false } = {}) {
  let owners = statusOwners.get(client);
  if (!owners) { owners = new Map(); statusOwners.set(client, owners); }
  const key = `${channel}:${threadTs || ""}`;
  const owner = Symbol();
  owners.set(key, owner);
  const isCurrent = () => owners.get(key) === owner;
  let activity = "is gathering information…";
  let runtime = "";
  let nativeName = "AI agent";
  let nativeActivity = "";
  let rendered = "";
  let closed = false;
  let disabled = false;
  let inFlight = null; // the one status write currently at Slack
  let pending = null; // the ONE write queued behind it — always the latest status asked for
  let terminalClear = null;
  let reassertTimer = null;
  let lastStatusQueuedAt = 0;
  let statusState = INITIAL_TURN_STATUS;
  // Liveness heartbeat. Every other status update is EVENT-driven, so a turn that goes quiet —
  // a long reasoning block, a subagent working, the API backing off under a usage limit — leaves
  // the last status frozen on screen with no way to tell "still working" from "died". Elapsed
  // time ticks on a timer instead, so movement on that line always means the run is alive.
  const startedAt = Date.now();
  const elapsedLabel = () => {
    const secs = Math.round((Date.now() - startedAt) / 1000);
    if (secs < 60) return `${secs}s`;
    const mins = Math.floor(secs / 60);
    return mins < 60 ? `${mins}m${String(secs % 60).padStart(2, "0")}s` : `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, "0")}m`;
  };
  // Slack status writes used to race: a delayed activity request could complete after stop()'s
  // clear and resurrect the temporary box. They also used to queue WITHOUT BOUND on one serial
  // promise chain, and because a rate-limited write sleeps its own retry-after, an event-driven
  // turn could pile up thousands of already-superseded status calls — with the terminal clear,
  // and therefore the answer, waiting at the end of that backlog. There is now at most ONE write
  // in flight and ONE pending write, and the pending slot always holds the LATEST status: a
  // phrase superseded before it ever reached Slack is dropped instead of being sent late.
  const write = async (status, loadingMessages, username) => {
    if (disabled && status) return;
    const accepted = await setAssistantStatus(client, channel, threadTs, status, loadingMessages, { username, channelSession, isCurrent });
    if (!accepted && status) disabled = true;
  };
  const pump = () => {
    if (inFlight || !pending) return;
    const next = pending;
    pending = null;
    inFlight = write(next.status, next.loadingMessages, next.username)
      .catch(() => {})
      .then(() => {
        inFlight = null;
        next.done();
        pump();
      });
  };
  const queueWrite = (status, loadingMessages) => {
    if (closed) return Promise.resolve();
    lastStatusQueuedAt = Date.now();
    if (pending) pending.done(); // superseded before it was ever sent
    let done;
    const written = new Promise((resolve) => { done = resolve; });
    pending = { status, loadingMessages, username: nativeActivity ? `${nativeName} · ${nativeActivity}` : nativeName, done };
    pump();
    return written;
  };
  const render = ({ force = false } = {}) => {
    if (closed || disabled) return Promise.resolve();
    const base = runtime ? `${activity} · ${runtime}` : activity;
    // Only once the run is genuinely long: a quick answer shouldn't carry a stopwatch, and the
    // clock is only informative when the question is "is this thing still alive?".
    const status = Date.now() - startedAt >= 30_000 ? `${base} · ${elapsedLabel()}` : base;
    if (!force && status === rendered) return;
    rendered = status;
    // The prominent loading line above the composer mirrors the live activity. Slack truncates
    // it from the right in narrow agent panels, so lead with the runtime — the model stays
    // visible even when the activity phrase is clipped.
    const prominent = activity.replace(/^is\s+/, "");
    const loadingMessages = [runtime
      ? `${runtime} · ${prominent.charAt(0).toUpperCase()}${prominent.slice(1)}`
      : `${prominent.charAt(0).toUpperCase()}${prominent.slice(1)}`];
    return queueWrite(status, loadingMessages);
  };
  const setActivity = (next) => {
    activity = next;
    // Full details stay in the stream; the native Stop label shows a compact phase.
    nativeActivity = next.startsWith("is using ") ? "Using tools"
      : next.startsWith("is thinking") ? "Thinking"
      : next.startsWith("is putting") ? "Writing"
      : next.startsWith("is coordinating") ? "Coordinating agents"
      : next.startsWith("is waiting") ? "Waiting"
      : next.startsWith("is queued") ? "Queued" : "Working";
    render();
  };
  // Do not write a generic opening status while constructing the controller. run.js announces
  // the resolved model before spawn; let that callback make the first write with its name.
  // Pre-runtime queue/activity events and the heartbeat still provide feedback when no model
  // is known, and an announcement with no model keeps the honest generic label.
  // 20s: fast enough that a watching human sees movement well inside the stall window, slow
  // enough to stay far under Slack's update limits even on an hour-long turn. Forced, because
  // Slack wipes the status on every message the app posts — streaming appends included — and a
  // re-assert is the only way to bring it back while the phrase hasn't changed.
  const heartbeat = setInterval(() => render({ force: true }), 20_000);
  heartbeat.unref?.();
  const afterMessageActivity = ({ immediate = false } = {}) => {
    if (closed || disabled || !rendered) return;
    const refresh = () => {
      reassertTimer = null;
      render({ force: true });
    };
    if (immediate || Date.now() - lastStatusQueuedAt >= STATUS_REASSERT_AFTER_MESSAGE_MS) {
      if (reassertTimer) clearTimeout(reassertTimer);
      reassertTimer = null;
      refresh();
      return;
    }
    if (!reassertTimer) {
      reassertTimer = setTimeout(refresh, STATUS_REASSERT_AFTER_MESSAGE_MS - (Date.now() - lastStatusQueuedAt));
      reassertTimer.unref?.();
    }
  };
  let runtimeFacts = null;
  // The real model and effort (never the harness or license name).
  const applyRuntime = (facts) => {
    runtimeFacts = facts;
    runtime = runtimeStatusLabel(facts);
    nativeName = runtimeStatusLabel(facts, { display: true }) || "AI agent";
    render();
  };
  // What the event means is decided once, for every chat system (gateway/turn-status.ts); the
  // phrase is this surface's own (statusLinePhrase).
  const applyStatus = (input) => {
    const step = statusFor(input, statusState);
    statusState = step.state;
    const phrase = step.status ? statusLinePhrase(step.status) : null;
    if (phrase) setActivity(phrase);
  };
  return {
    onDelta: (t) => applyStatus({ kind: "delta", text: t }),
    onEvent: (e) => {
      // The CLI reported the model it actually runs: it replaces "unknown", never a configured pick.
      if (e.kind === "runtime_model") {
        if (e.model && runtimeFacts && !runtimeFacts.model) applyRuntime({ ...runtimeFacts, model: e.model });
        return;
      }
      applyStatus(e);
    },
    onRuntimeResolved: ({ engine = "", model = "", effort = "" } = {}) => {
      if (!engine && !model) return;
      applyRuntime({ engine, model, effort });
    },
    afterMessageActivity,
    finish: () => setAgentSessionStatus(client, { channel, threadTs, channelSession, force: true, isCurrent }),
    // The clear supersedes whatever activity write was still waiting (it can only be stale now)
    // and is the LAST write this thread's status ever receives — `closed` refuses every later
    // queueWrite, so nothing can land after it and resurrect the box. It waits behind at most ONE
    // in-flight request rather than a backlog, and the caller bounds how long IT waits on the
    // returned promise: posting the answer clears the box on Slack's side anyway.
    stop: () => {
      if (closed) return terminalClear || Promise.resolve();
      closed = true;
      clearInterval(heartbeat);
      if (reassertTimer) clearTimeout(reassertTimer);
      reassertTimer = null;
      rendered = "";
      if (pending) pending.done();
      let done;
      terminalClear = new Promise((resolve) => { done = resolve; });
      pending = { status: "", loadingMessages: [], username: nativeName, done };
      pump();
      return terminalClear;
    },
  };
}

// Maps tool, subagent, TodoWrite, and semantic progress-report events onto Slack's native streaming
// `plan_update`/`task_update` timeline — the collapsible,
// checkmarked "steps" card Slack renders inline in an agent message. Each tool call becomes a row
// that starts `in_progress` and flips to `complete` when the next step (or the answer text) begins;
// a TodoWrite plan snapshot upserts a row per item carrying its real pending/in_progress/complete
// state, keyed by item text so repeated snapshots update the same rows in place. `push(chunks)`
// enqueues an appendStream on the shared stream chain (ordering with the answer text is preserved);
// the caller guards it so a workspace/app that can't render task chunks just loses the card while
// the answer keeps streaming. Titles are clamped — Slack truncates long ones, but we cap to stay
// safely under the field limit.
function createTaskTimeline(push) {
  let seq = 0;
  const rows = new Map(); // id → task_update fields; insertion order is the display order
  const todoIds = new Map(); // todo text → stable row id across repeated TodoWrite snapshots
  const toolRows = new Map(); // engine tool-use id → native row id for immediate result updates
  const agentRows = new Map(); // engine activity id → { rowId, state }
  let activeToolId = null; // the tool row currently shown as in_progress
  let latestHeartbeatId = null;
  let reportTitle = "";
  let latestReport = null;
  // Numeric counters are mutable snapshots. Rich fields append in Slack; titles replace.
  const counterPattern = /\b\d+\s*(?:\/|of)\s*\d+\b|\b\d+\s*(?:%|items?|files?|rows?|records?|batches?|tests?|checks?|passed|failed|done|remaining|complete|disagreements?|sources?|agents?)\b/gi;
  const counterMatches = (value) => [...String(value || "").matchAll(counterPattern)].map((match) => match[0]);
  const hasCounter = (value) => counterMatches(value).length > 0;
  const counterLabel = (value) => String(value).length <= 80 ? String(value) : counterMatches(value).join(", ");
  const clamp = (s) => {
    const t = String(s || "").trim() || "working";
    return t.length > 240 ? `${t.slice(0, 239)}…` : t;
  };
  const chunkFor = (id) => {
    const r = rows.get(id);
    return { type: "task_update", id, ...r };
  };
  // Slack REPLACES a task row's title and status on every chunk for that id, but APPENDS its rich
  // `details`/`output` — so re-sending an unchanged value renders the same paragraph again. A
  // progress-report stage carries its output on the chunk that publishes it, again on the chunk
  // that flips it to complete, and a third time when snapshot() seals the card, which is exactly
  // the two-to-three duplicates seen in a finished plan. Remember what each row has already
  // rendered IN THE CURRENT MESSAGE and send only what is new: nothing when the value is
  // unchanged, and just the added tail when it grew (an interrupted step's note appended to the
  // output it already had). A genuinely rewritten value still goes whole — the streaming API has
  // no replace operation for rich fields.
  const delivered = new Map(); // row id → { details, output } already rendered in the live card
  const RICH_FIELDS = ["details", "output"];
  const deliverable = (chunk) => {
    if (chunk.type !== "task_update") return chunk;
    const seen = delivered.get(chunk.id) || {};
    const next = { ...chunk };
    const sent = { ...seen };
    for (const field of RICH_FIELDS) {
      const value = chunk[field];
      sent[field] = value; // what the card shows for this field once this chunk lands
      if (value === undefined || seen[field] === undefined) continue;
      if (seen[field] === value) delete next[field];
      else if (value.startsWith(seen[field])) next[field] = value.slice(seen[field].length);
    }
    delivered.set(chunk.id, sent);
    return next;
  };
  const emit = (ids) => {
    if (ids.length) push(ids.map((id) => deliverable(chunkFor(id))));
  };
  const compactCount = (value) => {
    const count = Number(value);
    if (!Number.isFinite(count)) return "";
    if (Math.abs(count) < 1_000) return String(Math.round(count));
    if (Math.abs(count) < 1_000_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
    return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
  };
  const agentTitle = (state) => {
    const failed = state.status === "failed" || state.status === "stopped" || state.status === "incomplete";
    const parts = [`${failed ? "⚠️ " : ""}🤖 ${state.name || "agent"}`];
    if (state.description) parts.push(state.description);
    if (Number.isFinite(Number(state.elapsedMs))) parts.push(`${Math.round(Number(state.elapsedMs) / 1000)}s`);
    if (Number.isFinite(Number(state.tokens))) parts.push(`${compactCount(state.tokens)} tokens`);
    if (Number.isFinite(Number(state.toolUses))) parts.push(`${Math.round(Number(state.toolUses))} tools`);
    if (state.lastTool) parts.push(`last: ${state.lastTool}`);
    if (state.status === "failed") parts.push("failed");
    else if (state.status === "stopped") parts.push("stopped");
    else if (state.status === "incomplete") parts.push(state.terminalNote || "status unavailable");
    return clamp(parts.join(" · "));
  };
  return {
    // The current plan title and every row state in display order. Live appends build the card as
    // work happens; finalize/stop resend this snapshot to seal it into Slack history.
    snapshot() {
      return [
        ...(reportTitle ? [{ type: "plan_update", title: reportTitle }] : []),
        ...[...rows.keys()].map((id) => deliverable(chunkFor(id))),
      ];
    },
    // The card has moved to a FRESH message (a rollover) that has rendered nothing yet, so every
    // row's rich fields must be re-sent there in full. Call this before reseeding the successor.
    resetDelivered() {
      delivered.clear();
    },
    // A stream rollover closes one durable message while the run continues in another. Seal the
    // fallback copy without mutating the live timeline: active rows become terminal there, then
    // snapshot() reseeds the complete real state into its replacement.
    retirementSnapshot() {
      return [
        ...(reportTitle ? [{ type: "plan_update", title: reportTitle }] : []),
        ...[...rows.keys()].map((id) => {
          const chunk = deliverable(chunkFor(id));
          return chunk.status === "in_progress" ? { ...chunk, status: "complete" } : chunk;
        }),
      ];
    },
    // A completed pulse carrying elapsed time. Every other row is event-driven, so a quiet turn
    // otherwise shows a frozen card identical to a dead run. Updating a COMPLETE row still makes
    // the liveness title tick without keeping a task open across Slack's observed five-minute
    // failure boundary. Rotate the identity as a second guard against undocumented row-age rules.
    heartbeat(label, slot = 0) {
      const id = `heartbeat-${slot}`;
      const title = clamp(label);
      if (rows.get(id)?.title === title) return;
      rows.set(id, { title, status: "complete" });
      latestHeartbeatId = id;
      emit([id]);
    },
    // Turn is closing: relabel the latest pulse. Its status is already terminal, which makes this
    // safe even when a restart prevents this best-effort cosmetic update from running.
    heartbeatDone(label) {
      const id = latestHeartbeatId;
      if (!id || !rows.has(id)) return;
      rows.set(id, { title: clamp(label || rows.get(id).title), status: "complete" });
      emit([id]);
    },
    // A tool is about to run: finish the previous tool row, then open a row for this one.
    tool(name, target, eventId = "") {
      const changed = [];
      if (activeToolId) {
        rows.get(activeToolId).status = "complete";
        changed.push(activeToolId);
      }
      const id = `tool-${++seq}`;
      rows.set(id, { title: clamp(toolLabel(name, target)), status: "in_progress" });
      if (eventId) toolRows.set(String(eventId), id);
      activeToolId = id;
      changed.push(id);
      emit(changed);
    },
    // The harness reports a result separately from the call. Close that exact row immediately so
    // the durable toolbox and temporary status stop claiming a finished tool is still running.
    // Raw result content never enters this event vocabulary — only terminal success/failure.
    //
    // A failed tool is recorded in the row's TITLE, never in its status. Slack derives the whole
    // card's header from the aggregate row statuses: one row with `status: "error"` collapses the
    // entire toolbox to a red "Something went wrong" banner, even when the turn went on to succeed
    // and every other row is a checkmark. A grep that matched nothing is not a failed turn. The
    // subagent path already resolves this the same way (⚠️ + "failed" in the title, terminal status
    // `complete`); `error` stays reserved for a step the agent itself declares failed.
    toolResult(eventId = "", status = "completed") {
      const id = eventId ? toolRows.get(String(eventId)) : activeToolId;
      if (!id || !rows.has(id)) return;
      const previous = rows.get(id);
      const failed = status === "failed";
      const next = {
        ...previous,
        ...(failed && !/ · failed$/.test(previous.title) ? { title: clamp(`⚠️ ${previous.title} · failed`) } : {}),
        status: "complete",
      };
      rows.set(id, next);
      if (activeToolId === id) activeToolId = null;
      if (previous.title !== next.title || previous.status !== next.status) emit([id]);
    },
    // A harness notice the reader must actually see (the stop hook's safety valve announcing that
    // background subagent work is being abandoned). It gets its own terminal row rather than the
    // transient status line, because the whole point is that it must survive the turn.
    notice(text) {
      const body = String(text || "").trim();
      if (!body) return;
      const id = `notice-${++seq}`;
      rows.set(id, { title: clamp(`⚠️ ${body}`), status: "complete" });
      emit([id]);
    },
    // A TodoWrite snapshot: upsert one row per item with its real status, emitting only the rows
    // whose status/text actually changed so a re-sent identical plan makes no API calls.
    todos(items) {
      const changed = [];
      for (const it of items) {
        const status =
          it.status === "completed" || it.status === "complete"
            ? "complete"
            : it.status === "in_progress"
              ? "in_progress"
              : "pending";
        let id = todoIds.get(it.content);
        if (!id) {
          id = `plan-${++seq}`;
          todoIds.set(it.content, id);
        }
        const title = clamp(it.content);
        const prev = rows.get(id);
        if (!prev || prev.status !== status || prev.title !== title) {
          rows.set(id, { title, status });
          changed.push(id);
        }
      }
      emit(changed);
    },
    // Semantic progress-report stages belong in the SAME durable plan/toolbox as low-level tools. Slack's
    // streaming API supports `plan_update` plus rich `task_update` chunks, so publishing a third
    // standalone Plan message is unnecessary and violates the two-surface UI contract.
    report(snapshot) {
      latestReport = {
        title: snapshot.title,
        steps: snapshot.steps.map((step) => ({
          ...step,
          sources: (step.sources || []).map((source) => ({ ...source })),
        })),
      };
      const chunks = [];
      const nextTitle = clamp(snapshot.title);
      if (nextTitle !== reportTitle) {
        reportTitle = nextTitle;
        chunks.push({ type: "plan_update", title: reportTitle });
      }
      for (const step of latestReport.steps) {
        const id = `report-${step.id}`;
        const counters = [step.details, step.output].filter(hasCounter);
        const next = {
          title: clamp(counters.length ? [String(step.title || "").slice(0, 80), ...counters.map(counterLabel)].join(" · ") : step.title),
          status: step.status,
          ...(step.details && !hasCounter(step.details) ? { details: step.details } : {}),
          ...(step.output && !hasCounter(step.output) ? { output: step.output } : {}),
          ...(step.sources?.length
            ? { sources: step.sources.map((source) => ({ type: "url", url: source.url, text: source.text })) }
            : {}),
        };
        if (JSON.stringify(rows.get(id)) === JSON.stringify(next)) continue;
        rows.set(id, next);
        chunks.push(deliverable(chunkFor(id)));
      }
      if (chunks.length) push(chunks);
    },
    // A stop is the reader's own decision, not a malfunction, so the abandoned step closes as a
    // terminal row whose title and output say it was interrupted — flagging it `error` would paint
    // the whole card with Slack's "Something went wrong" header for a turn that did what was asked.
    interruptReport() {
      const active = latestReport?.steps.find((step) => step.status === "in_progress");
      if (!active) return;
      const interruption = "Interrupted before completion.";
      this.report({
        ...latestReport,
        steps: latestReport.steps.map((step) => step.id === active.id
          ? {
              ...step,
              status: "complete",
              title: /^⚠️ /.test(step.title || "") ? step.title : `⚠️ ${step.title || "step"}`,
              output: step.output ? `${step.output}\n${interruption}` : interruption,
            }
          : step),
      });
    },
    // Native subagents are parallel: each engine activity id owns one stable row, and updating or
    // completing one row never changes its siblings. Sparse lifecycle events merge into the last
    // known state so progress messages can add usage without repeating the task description.
    agent(event) {
      const identities = [event?.id, ...(event?.aliasIds || [])]
        .map((value) => String(value || "").trim())
        .filter(Boolean);
      if (!identities.length) return;
      let entry = identities.map((key) => agentRows.get(key)).find(Boolean);
      if (!entry) {
        entry = { rowId: `agent-${++seq}`, state: { status: "running" } };
      }
      for (const key of identities) agentRows.set(key, entry);
      for (const field of ["engine", "name", "description", "status", "elapsedMs", "tokens", "toolUses", "lastTool"]) {
        if (event[field] !== undefined && event[field] !== null && event[field] !== "") {
          entry.state[field] = event[field];
        }
      }
      const status = ["completed", "failed", "stopped"].includes(entry.state.status)
        ? "complete"
        : "in_progress";
      const next = { title: agentTitle(entry.state), status };
      const previous = rows.get(entry.rowId);
      if (previous?.title === next.title && previous?.status === next.status) return;
      rows.set(entry.rowId, next);
      emit([entry.rowId]);
    },
    // A joined turn should normally carry a terminal lifecycle event. If an engine version omits
    // it, close the Slack spinner explicitly and make the uncertainty visible instead of silently
    // pretending the child succeeded.
    finishAgents(reason = "status unavailable") {
      const changed = [];
      for (const entry of new Set(agentRows.values())) {
        if (entry.state.status !== "running") continue;
        entry.state.status = reason === "stopped" ? "stopped" : "incomplete";
        entry.state.terminalNote = reason;
        rows.set(entry.rowId, { title: agentTitle(entry.state), status: "complete" });
        changed.push(entry.rowId);
      }
      emit(changed);
    },
    // The active tool has finished — the model started writing/thinking, or the run ended.
    flushActive() {
      if (!activeToolId) return;
      rows.get(activeToolId).status = "complete";
      const id = activeToolId;
      activeToolId = null;
      emit([id]);
    },
  };
}

// NATIVE STREAMING mode. Instead of posting a placeholder and editing it (the "log" path Slack
// now recommends migrating away from), this uses TWO native streams: a live task/progress card
// first, then the uninterrupted Markdown answer below it. Slack chooses where task chunks render
// inside a message, so sharing one stream lets an expanded card split the answer visually.
// The run-stats footer belongs only to the answer stream. This mode OWNS the final reply
// (ownsFinal:true), so the caller must NOT post its own reply — it calls finalize(result) instead.
//
// The ChatStreamer buffers markdown in-memory and only calls the API every ~buffer_size chars (or
// when a chunk forces a flush), which is how Slack expects streaming to stay under rate limits.
// All append/stop calls are serialized through a promise chain (the streamer's buffer is not
// concurrency-safe). Any API failure flips `failed`, and finalize() falls back to a plain
// postMessage so an answer is never lost if streaming is unavailable (missing scope / not enabled).
function startStreamingProgress(client, { channel, threadTs, reactionThreadTs = threadTs, isDM, authorId, teamId, dir, menuOwnerId, stopGraceMs = 1_000, uploadFile, channelSession = false, replyMentions = false, nativeStream = true }) {
  // In a code channel the session status is the channel's: keyed without a thread, whatever
  // thread the reply itself goes into (top-level when the person wrote top-level).
  const statusThreadTs = channelSession ? "" : threadTs;
  // Who the reply menu is bound to (footer.js). Defaults to the requester; a caller whose author is
  // not a Slack user (an API run's caller-named author) passes "" for an unbound menu.
  const menu = { channel, threadTs, authorId: menuOwnerId === undefined ? authorId : menuOwnerId };
  // Resolve "@Name" → "<@id>" as the answer streams in; the holdback buffer keeps a mention whole
  // even when it straddles two delta slices (flushed in finalize). Inline tables pass the shared
  // table rule first: a streamed message is never rewritten, so a trailing all-blank row (which
  // Slack's renderer turns into a cut table and literal pipes) must be held back, not sent.
  let mentionStream = createAnswerStream(dir);
  // Automatic reply notifications follow the authenticated author's personal preference.
  // DMs already notify their peer; author-less automation never produces an empty mention.
  const requesterTag = replyMentions === true && !isDM && authorId ? `<@${authorId}>` : "";
  const streamArgs = {
    channel,
    // Omitted for a top-level reply: Slack accepts that only where the whole channel is one
    // session (a code channel), which is the only caller that passes no thread.
    ...(threadTs ? { thread_ts: threadTs } : {}),
    // Group every tool/plan row into ONE collapsible card instead of a separate box per step.
    // Slack's task display mode: "timeline" (the default) narrates each task_update as its own
    // box — space-hungry when a run makes many tool calls — while "plan" collects them all into a
    // single expandable "plan" card. We stream the same task_update chunks either way; this only
    // changes how Slack lays them out. Forwarded verbatim to chat.startStream by the streamer.
    task_display_mode: "plan",
    // Required by the API outside a DM; harmless inside one.
    ...(authorId ? { recipient_user_id: authorId } : {}),
    ...(teamId ? { recipient_team_id: teamId } : {}),
  };
  // Both helpers are replaceable: a long run ROLLS each live message over before Slack's client
  // red-flags it (see STREAM_ROLLOVER_MS below). Closures always read the current helper.
  let answerStreamer = null;
  // Created lazily on the first durable row. A fast text-only answer therefore remains one
  // message, while any real progress is posted first and stays live in its own message.
  let timelineStreamer = null;
  let timelineRequested = false;
  let timelineStartedAt = null;
  let timelineRolloverQueued = false;
  // `chatStream()` only constructs the SDK helper; Slack does not create a message until an append
  // flushes (or stop is called). Start the age clock only after the helper exposes a real `ts`.
  let streamStartedAt = null;
  let streamMarkdown = "";
  let rolloverQueued = false;
  const retiredStreamTs = new Set();
  let shimmer = null;

  let chain = Promise.resolve();
  // Text the CURRENT answer helper accepted without calling Slack (its append returned exactly
  // `null`, the SDK's "buffered" answer — a fake that returns nothing never arms this). While it is
  // set, an idle timer stands ready to push that tail out; see STREAM_IDLE_FLUSH_MS.
  let pendingBuffered = false;
  let idleFlushTimer = null;
  let rawLen = 0; // raw answer chars accepted into the live stream
  let streamed = ""; // the accepted deltas themselves — finalize() prefix-checks against the final content
  // Gateway text written at the HEAD of the answer message before the engine produced a token (a
  // substituted model). It is part of the delivered answer but not part of what the engine
  // streamed, and the orchestrator also carries it on the final content — so finalize() subtracts
  // it there rather than delivering the same sentence twice.
  // Kept one by one, so finalize() can subtract each wherever `content` carries it: the
  // orchestrator assembles `content` in its own order (the license warning, then the failover note,
  // for instance), and a note announced by one engine attempt may not be in another's content.
  const prefaceParts = [];
  let pendingPreface = "";
  let truncated = false; // the live stream hit the length cap — the rest arrives as follow-up messages
  let replyBlocks = []; // Block Kit the agent composed for the final answer (compose_reply)
  // A caller with no Slack user to stream to (`nativeStream: false`) skips chat.startStream
  // entirely: Slack refuses a stream outside a DM without a real recipient, so the answer goes out
  // the classic way from the start (finalize's fallback below) instead of a doomed start per write.
  let failed = nativeStream === false;
  let stopped = false;
  let terminal = null; // "finalize" or "stop" once the run starts closing
  let stopCompletion = null; // all cancellation callers share the original cleanup and grace
  // Streaming failures used to be swallowed whole, which made field problems (e.g. Slack's
  // undocumented limit on how long a message may stay in the streaming state) undiagnosable from
  // the logs. One warn per failure site per turn — never the payload, only the error code.
  const reportedStreamFailures = new Set();
  const reportStreamFailure = (site, error) => {
    if (reportedStreamFailures.has(site)) return;
    reportedStreamFailures.add(site);
    const raw = error?.data?.error || error?.code || "unknown_error";
    const code = String(raw).replace(/[^a-zA-Z0-9_.:\-]/g, "_").slice(0, 80) || "unknown_error";
    console.warn(`[slack] answer stream ${site} failed (${code}) channel=${channel}`);
  };
  // A replacement is made durable before its predecessor is removed. Failed cleanup is harmless:
  // both complete copies remain readable, the timestamp stays queued for one terminal retry, and
  // only a sanitized API code is logged. This is cosmetic cleanup, never answer delivery.
  const cleanupRetiredStreams = async () => {
    if (typeof client.chat?.delete !== "function") return;
    for (const ts of [...retiredStreamTs]) {
      try {
        await client.chat.delete({ channel, ts });
        retiredStreamTs.delete(ts);
        shimmer?.afterMessageActivity?.({ immediate: true });
      } catch (error) {
        reportStreamFailure("rollover cleanup", error);
      }
    }
  };
  // A native stop that FAILED (Slack rate-limiting `chat.stopStream`, say) leaves its message in
  // the thread: truncated mid-sentence, without a footer, and about to be duplicated by the
  // complete answer the classic fallback posts below it. Remove that partial copy first so the
  // reader is left with exactly one answer. Best-effort, like every other cleanup here — a failed
  // delete only means both copies stay readable, and only a sanitized API code is logged.
  const discardPartialAnswer = async () => {
    // The live message's `ts` is the fact that matters — a message exists in the thread and is
    // about to be duplicated. `streamStartedAt` is only the ROLLOVER clock and is reset to null
    // by every rollover/reseed until the successor reports a ts, so keying on it left a stranded
    // partial next to the complete fallback answer exactly in the recovery cases this exists for.
    const ts = answerStreamer?.ts;
    if (!ts || typeof client.chat?.delete !== "function") return;
    try {
      await client.chat.delete({ channel, ts });
      streamStartedAt = null;
      answerStreamer = null;
      noteBuffered(undefined);
    } catch (error) {
      reportStreamFailure("partial answer cleanup", error);
    }
  };
  // All append sites use this wrapper so the rollover clock follows the actual Slack message,
  // not the earlier construction of the SDK ChatStreamer. Capture the current helper at execution
  // time: the shared promise chain decides whether an append belongs before or after a rollover.
  const appendCurrent = async (payload, { reseed = true } = {}) => {
    // A STOPPED run adds nothing more to Slack. The lazy creation below means a delta still
    // queued on the chain — held back by Slack rate-limit back-pressure — would otherwise be
    // flushed by stop()'s own `await chain`, creating the answer message and posting the whole
    // buffered answer UNDER the "🛑 Stopped." card. Whatever already reached Slack is
    // finalized (and marked partial) by stop() instead.
    if (terminal === "stop") return null;
    // A bare flush (`chunks: []`, no text) with nothing buffered would make the SDK call Slack with
    // no content — on a helper without a message yet, that is an EMPTY message. Drop it instead.
    const flushOnly = Array.isArray(payload?.chunks) && payload.chunks.length === 0 && !payload?.markdown_text;
    if (flushOnly && !pendingBuffered) return null;
    if (!answerStreamer) answerStreamer = client.chatStream(streamArgs);
    const target = answerStreamer;
    let response;
    try {
      response = await target.append(payload);
    } catch (error) {
      // Slack ended THIS MESSAGE's stream under us. The message is dead; the answer is not.
      // Without a recovery the first refusal set `failed` and every later delta was dropped, so
      // the reader was left with a message that ends mid-word, carries no footer, and renders as
      // a red "Something went wrong". Reseed the compiled answer into a fresh stream and replay
      // this append against it: a lost streaming window costs a message, never a delta.
      if (!reseed || !isDeadStreamError(error) || target !== answerStreamer) throw error;
      reportStreamFailure("append", error);
      if (!(await reseedAnswer())) throw error;
      return appendCurrent(payload, { reseed: false });
    }
    if (target === answerStreamer) {
      if (typeof payload?.markdown_text === "string") streamMarkdown += payload.markdown_text;
      if (target.ts && streamStartedAt === null) streamStartedAt = Date.now();
      noteBuffered(response, payload);
    }
    // Slack clears assistant status whenever the app writes in the thread. Restore the current
    // live phase after durable toolbox updates immediately; answer deltas use a bounded cadence
    // so a fast token stream cannot turn into one status API request per token.
    shimmer?.afterMessageActivity?.({ immediate: Boolean(payload?.chunks?.length) });
    return response;
  };
  // Close a message while the turn goes on (a rollover, a superseded answer), keeping the session
  // processing. Should Slack refuse the close for its `session_status` (any refusal that is not a
  // dead stream), it is sent once more without it and the thread stops asking. The SDK keeps the
  // markdown of a refused stop in its buffer, so the retry never sends that text a second time.
  const stopMidTurn = async (streamer, args = {}) => {
    const withStatus = rolloverStopArgs(channel, statusThreadTs, args);
    try {
      return await streamer.stop(withStatus);
    } catch (error) {
      if (withStatus === args || isDeadStreamError(error)) throw error;
      const { markdown_text: _kept, ...bare } = args;
      const response = await streamer.stop(bare);
      noteSessionStatusRefusedOnStop(channel, statusThreadTs);
      return response;
    }
  };
  const enqueue = (fn) => {
    chain = chain.then(fn).catch((error) => {
      reportStreamFailure("append", error);
      failed = true;
    });
    return chain;
  };
  // Answer text queued or still awaiting Slack: a tool call's flush must follow it. Counted beside
  // the chain (never an extra step in it), so the order of every other Slack request is unchanged.
  let queuedText = 0;
  const enqueueText = (markdown_text) => {
    queuedText += 1;
    return enqueue(() => {
      // The count drops once Slack has answered; the chain itself keeps its own timing.
      const write = appendCurrent({ markdown_text });
      write.then(() => { queuedText -= 1; }, () => { queuedText -= 1; });
      return write;
    });
  };
  // A gateway warning can precede both the model's first word and its first tool call.
  // Let that first event establish message order before writing the warning into the answer.
  const flushPreface = () => {
    if (!pendingPreface) return;
    const text = pendingPreface;
    pendingPreface = "";
    enqueueText(text);
  };
  // Push the helper's buffered tail to Slack without adding text. `chunks: []` is the SDK's
  // documented way to force a flush (any `chunks` value flushes; an empty one adds nothing), and it
  // rides appendCurrent so a stream Slack ended meanwhile gets the same reseed as any delta. Only
  // ever sent while text is known to be buffered: an empty flush would create an empty message.
  const flushBufferedText = async () => {
    if (!pendingBuffered || !answerStreamer || terminal === "stop") return;
    await appendCurrent({ chunks: [] });
  };
  const disarmIdleFlush = () => {
    if (idleFlushTimer) clearTimeout(idleFlushTimer);
    idleFlushTimer = null;
  };
  const armIdleFlush = () => {
    disarmIdleFlush();
    idleFlushTimer = setTimeout(() => {
      idleFlushTimer = null;
      if (terminal || failed) return;
      enqueue(flushBufferedText);
    }, STREAM_IDLE_FLUSH_MS);
    idleFlushTimer.unref?.();
  };
  // Record what the current helper did with an append: `null` means it buffered (arm the idle
  // flush, re-armed by every later delta so an active stream keeps batching), anything else means
  // it called Slack and its buffer is empty.
  const noteBuffered = (response, payload) => {
    if (response !== null) pendingBuffered = false;
    else if (payload?.markdown_text) pendingBuffered = true;
    if (pendingBuffered) armIdleFlush();
    else disarmIdleFlush();
  };

  // Native tool-call / task-planner card, streamed into its own FIRST message. Its appends ride
  // the SAME chain as answer text, which guarantees the first card write reaches Slack before the
  // first answer delta. A card failure disables only the card — never answer delivery.
  let timelineOff = nativeStream === false;
  // Answer text has started streaming, so a card that does not exist yet can only be created
  // BELOW the answer (Slack posts each stream as its own message, in creation order).
  let answerStarted = false;
  const appendTimeline = async (chunks) => {
    timelineRequested = true;
    if (!timelineStreamer) timelineStreamer = client.chatStream(streamArgs);
    await timelineStreamer.append({ chunks });
    if (timelineStreamer.ts && timelineStartedAt === null) timelineStartedAt = Date.now();
    shimmer?.afterMessageActivity?.({ immediate: true });
  };
  // Slack can end a stream on its own — an append delayed past its window by rate limiting, or an
  // undocumented age cap the local rollover clock did not beat. Every later append/stop on that
  // message then fails `message_not_in_streaming_state` (or `message_not_found` if it is gone).
  // The message does not merely stop updating: Slack's client renders an abandoned stream as a
  // bare "Something went wrong", so a turn that recovered and answered correctly is left with a
  // red error banner sitting above its answer for the life of the thread. That is a delivery
  // accident, never the run's verdict, and it must not be presented as one.
  const isDeadStreamError = (error) => {
    const code = String(error?.data?.error || error?.code || "");
    return code === "message_not_in_streaming_state" || code === "message_not_found";
  };
  // The answer's half of the same accident, with a higher price: a dead answer stream refuses
  // every later append AND the terminal stop, so the footer can never land and the reply stays
  // truncated under an error banner. Recover exactly like a scheduled rollover — a fresh stream
  // carrying the complete compiled answer — then retire the stranded copy (replacement first,
  // never a gap). Returns false when the replacement itself could not be made durable, which
  // sends the caller to the classic fallback with the whole answer.
  const reseedAnswer = async () => {
    const stranded = answerStreamer?.ts;
    const compiled = streamMarkdown;
    answerStreamer = null;
    streamStartedAt = null;
    streamMarkdown = "";
    noteBuffered(undefined); // whatever the dead helper held is in `compiled`, replayed below
    try {
      const next = client.chatStream(streamArgs);
      if (compiled) {
        const response = await next.append({ markdown_text: compiled });
        streamMarkdown = compiled;
        if (next.ts) streamStartedAt = Date.now();
        // A short compiled answer is buffered again by the fresh helper; keep the idle flush honest.
        noteBuffered(response, { markdown_text: compiled });
      }
      answerStreamer = next;
      shimmer?.afterMessageActivity?.({ immediate: true });
    } catch (error) {
      reportStreamFailure("answer reseed", error);
      streamMarkdown = compiled;
      answerStreamer = null;
      // The stranded copy is still in the thread: leave it queued so the fallback's cleanup
      // removes it instead of posting the complete answer next to a partial one.
      if (stranded) retiredStreamTs.add(stranded);
      return false;
    }
    if (stranded) {
      retiredStreamTs.add(stranded);
      await cleanupRetiredStreams();
    }
    return true;
  };
  // Slack ended the card's stream under us. The MESSAGE is dead; the card's state is not. Treat it
  // exactly like a scheduled rollover: reseed the complete snapshot into a fresh stream, then
  // remove the stranded copy (replacement first, never a gap). `seal` closes the replacement
  // immediately — the terminal path has nothing more to stream into it. The stranded copy is
  // removed either way: it shows an error banner and none of the rows it was carrying, so keeping
  // it can only mislead.
  const reseedTimeline = async ({ seal = false } = {}) => {
    const stranded = timelineStreamer?.ts;
    timelineStreamer = null;
    timelineStartedAt = null;
    if (stranded) retiredStreamTs.add(stranded);
    const chunks = timelineOff ? [] : timeline.snapshot();
    if (chunks.length) {
      try {
        timeline.resetDelivered(); // the successor message has rendered nothing yet
        const next = client.chatStream(streamArgs);
        if (seal) await next.stop({ chunks });
        else {
          await next.append({ chunks });
          timelineStreamer = next;
          if (next.ts) timelineStartedAt = Date.now();
        }
        shimmer?.afterMessageActivity?.({ immediate: true });
      } catch (error) {
        // The replacement could not be made durable either. Degrade the way every other card
        // failure degrades — quietly, with answer delivery untouched.
        reportStreamFailure("task-card reseed", error);
        timelineOff = true;
        timelineStreamer = null;
      }
    }
    await cleanupRetiredStreams();
  };
  const pushTimeline = (chunks) => {
    if (timelineOff) return;
    // The ordering contract is "card first, answer beneath it", and a card created after the
    // answer began lands underneath it instead. That is worth doing for real work — a model that
    // writes one preamble sentence before its first tool call must not lose its whole toolbox —
    // but never for a bare liveness pulse, which would turn a text-only turn into two messages
    // whose second one says only "⏳ Working". Rows the reader asked about therefore start (or
    // keep) the card at any point in the turn; heartbeats only ever join a card that exists.
    if (!timelineRequested && answerStarted && !chunks.some(isSubstantiveChunk)) return;
    timelineRequested = true;
    // Serialized on the shared chain, so a flushActive() enqueued during finalize still lands
    // before timelineStreamer.stop() closes the message.
    chain = chain.then(() => appendTimeline(chunks)).catch(async (error) => {
      reportStreamFailure("task-card append", error);
      // A stream Slack has already ended is a dead MESSAGE, not a dead card: reseed rather than
      // abandoning the toolbox behind a permanent "Something went wrong".
      if (isDeadStreamError(error)) await reseedTimeline();
      else timelineOff = true;
    });
    flushPreface();
  };
  const stopTimeline = async (site = "task-card stop") => {
    if (!timelineStreamer) return;
    try {
      const terminalChunks = timelineOff ? [] : timeline.snapshot();
      await timelineStreamer.stop(terminalChunks.length ? { chunks: terminalChunks } : undefined);
    } catch (error) {
      reportStreamFailure(site, error);
      // The seal itself found the stream already gone: publish the finished toolbox as a
      // replacement instead of leaving the reader with an error banner and no card at all.
      if (isDeadStreamError(error)) await reseedTimeline({ seal: true });
    }
  };
  // The toolbox is durable message content regardless of whether the thread supports the
  // temporary assistant status. Every tool/plan/subagent row therefore streams immediately and
  // remains in Slack history after stopStream finalizes the answer.
  const timeline = createTaskTimeline(pushTimeline);
  // Pre-text feedback: keep Slack's separate temporary assistant status running for
  // thinking/tool steps where the thread supports it. It is explicitly cleared at termination.
  shimmer = startStatusAnimation(client, channel, statusThreadTs, { channelSession });
  // Terminal status clear, bounded. It is FIRED here and waited on only for the grace period:
  // under workspace rate limiting a status write can sleep for minutes, and an answer that is
  // ready must not sit behind it. The clear stays in flight and still lands afterwards.
  let statusClearTimedOut = false;
  const clearShimmer = async ({ afterDelivery = false } = {}) => {
    const cleared = Promise.resolve(shimmer?.stop?.()).then(async () => {
      // Starting/finalizing a stream can change Slack's lifecycle even when the API fails.
      // Reassert idle AFTER delivery, bypassing the cache of the earlier pre-delivery clear.
      if (afterDelivery) await shimmer.finish();
    }).catch(() => {});
    if (statusClearTimedOut) return; // one grace budget for the entire terminal path
    let timer = null;
    const grace = new Promise((resolve) => {
      timer = setTimeout(() => { statusClearTimedOut = true; resolve(); }, STATUS_CLEAR_GRACE_MS);
      timer.unref?.();
    });
    await Promise.race([cleared, grace]);
    if (timer) clearTimeout(timer);
  };
  // Liveness row, ticking independently of engine events. It remains part of the durable toolbox;
  // the temporary assistant status mirrors it in assistant threads and no-ops elsewhere. The row
  // carries the last thing we actually saw, so a stuck run says WHAT it is stuck on.
  const runStartedAt = Date.now();
  let lastActivity = "starting";
  // Subagents are the longest silent stretches a turn has: the parent emits nothing at all while
  // a child works. Track which are still running so the row reports THAT rather than whatever
  // event happened to be last before the silence began. Alias-aware, like the rows: a child that
  // finishes under its thread id stops counting even though its row opened under the spawn call's.
  let statusState = INITIAL_TURN_STATUS;
  // Set once the run reports where it resolved to (onRuntimeResolved). A turn behind an OS
  // boundary the daemon owns starts slower and stops differently, so the liveness row says so —
  // the elapsed seconds mean something different when the engine is not a process on this host.
  // A declared capability, never a backend id: this layer must not know what backends exist.
  let runtimeSuffix = "";
  const heartbeatLabel = () => {
    const secs = Math.round((Date.now() - runStartedAt) / 1000);
    const elapsed = secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m${String(secs % 60).padStart(2, "0")}s`;
    const running = statusState.subagents.size;
    const detail = running
      ? `${running} ${running === 1 ? "subagent" : "subagents"} running · ${lastActivity}`
      : lastActivity;
    return `⏳ Working — ${elapsed}${runtimeSuffix} · ${detail}`;
  };
  // Replace the answer message before Slack's ~5-minute client flag. The successor is a COMPLETE
  // copy of the compiled answer, not a continuation fragment; the separate progress stream has its
  // own rollover below. The successor goes live BEFORE its predecessor is closed, so at every
  // moment one live message of the turn carries Slack's Stop; once it is durable, the retired
  // message is deleted.
  const maybeRolloverAnswer = () => {
    if (terminal || failed || stopped || rolloverQueued || streamStartedAt === null) return;
    if (Date.now() - streamStartedAt < STREAM_ROLLOVER_MS) return;
    rolloverQueued = true;
    const hadAnswer = rawLen > 0;
    chain = chain
      .then(async () => {
        if (terminal || failed || stopped) return;
        const retiring = answerStreamer;
        const retiringTs = retiring.ts;
        const compiledMarkdown = streamMarkdown;
        const fence = hadAnswer ? activeMarkdownFence(streamMarkdown) : null;
        answerStreamer = client.chatStream(streamArgs);
        streamStartedAt = null;
        streamMarkdown = "";
        noteBuffered(undefined); // the retired helper's buffer goes out with its stop below; the new one is empty
        let seedError = null;
        try {
          // `chunks: []` makes the SDK create the message now even for a short compiled answer it
          // would otherwise hold in memory: the successor must exist before the predecessor closes.
          await appendCurrent({
            ...(compiledMarkdown ? { markdown_text: compiledMarkdown, chunks: [] } : {}),
          });
        } catch (error) {
          seedError = error;
        }
        try {
          await stopMidTurn(retiring, {
            markdown_text: hadAnswer
              ? `${fence ? `\n${fence.marker}` : ""}\n\n_⏳ Refreshing the live reply below…_`
              : "_⏳ Refreshing live progress below…_",
          });
          shimmer?.afterMessageActivity?.({ immediate: true });
        } catch (error) {
          // The fresh stream is what matters. A failed close is diagnostic, but it must not turn
          // a healthy engine run into a failed answer delivery.
          reportStreamFailure("rollover stop", error);
        }
        if (seedError) throw seedError;
        // appendCurrent() must expose a real successor ts before deletion; if a nonstandard client
        // buffers without starting, leave the retired copy intact and retry on the next rollover.
        if (retiringTs && answerStreamer.ts) {
          retiredStreamTs.add(retiringTs);
          await cleanupRetiredStreams();
        }
      })
      .catch((error) => {
        // Once the predecessor has been stopped, a successor that cannot be made durable is no
        // longer a healthy native-stream path. Force finalize() through the complete classic
        // fallback instead of trying to stop an empty/broken replacement and losing the answer.
        reportStreamFailure("rollover", error);
        failed = true;
      })
      .finally(() => { rolloverQueued = false; });
  };
  const maybeRolloverTimeline = () => {
    if (terminal || timelineOff || stopped || timelineRolloverQueued || timelineStartedAt === null) return;
    if (Date.now() - timelineStartedAt < STREAM_ROLLOVER_MS) return;
    timelineRolloverQueued = true;
    chain = chain
      .then(async () => {
        if (terminal || timelineOff || stopped || !timelineStreamer) return;
        const retiring = timelineStreamer;
        const retiringTs = retiring.ts;
        // Sealed against what the retiring message has rendered, before the successor resets it.
        const retirementChunks = timeline.retirementSnapshot();
        // The successor goes live first, then the predecessor closes with the session kept
        // processing: at no moment is the turn without a live message that carries Stop.
        timelineStreamer = client.chatStream(streamArgs);
        timelineStartedAt = null;
        timeline.resetDelivered(); // the successor has rendered nothing yet
        let seedError = null;
        try {
          await appendTimeline(timeline.snapshot());
        } catch (error) {
          seedError = error;
        }
        // Closed even when the successor failed: a predecessor left streaming past Slack's age
        // limit turns into "Something went wrong". A failed close is only diagnostic — the live
        // successor already carries the whole card, and the retired copy is deleted below.
        try {
          await stopMidTurn(retiring, { chunks: retirementChunks });
          shimmer?.afterMessageActivity?.({ immediate: true });
        } catch (error) {
          reportStreamFailure("task-card rollover stop", error);
        }
        if (seedError) throw seedError;
        if (retiringTs && timelineStreamer.ts) {
          retiredStreamTs.add(retiringTs);
          await cleanupRetiredStreams();
        }
      })
      .catch(async (error) => {
        reportStreamFailure("task-card rollover", error);
        // The successor could not be seeded. A stream Slack ended under it is still a dead
        // MESSAGE, not a dead card: a fresh stream carrying the whole snapshot is exactly the
        // rollover's job, so finish it instead of dropping the card.
        if (isDeadStreamError(error)) await reseedTimeline();
        else timelineOff = true;
      })
      .finally(() => { timelineRolloverQueued = false; });
  };
  const beat = () => {
    if (stopped || failed || terminal) return;
    maybeRolloverAnswer();
    maybeRolloverTimeline();
    const slot = Math.floor((Date.now() - runStartedAt) / HEARTBEAT_ROW_ROTATE_MS);
    timeline.heartbeat(heartbeatLabel(), slot);
  };
  // Deliberately not beaten eagerly: the row must not append before the stream is posted, and a
  // run that answers quickly should never show a "Working" row at all. The first tick lands one
  // interval in — by which point silence is the thing worth reporting.
  const heartbeatTimer = setInterval(beat, 20_000);
  heartbeatTimer.unref?.();
  // Heartbeat pulses are complete from the moment they are emitted, so success, delivery
  // failure, or an abrupt restart cannot strand an in_progress row. The terminal path still
  // relabels the latest pulse for a clear successful/stopped final state.
  const stopHeartbeat = (label) => {
    clearInterval(heartbeatTimer);
    timeline.heartbeatDone(label || "✅ Done");
  };

  const stopRunningReaction = startRunningReaction(client, channel, reactionThreadTs);
  return {
    ownsFinal: true,
    get answerPreviewStarted() { return rawLen > 0 || prefaceParts.length > 0; },
    onRuntimeResolved: (runtime) => {
      if (runtime?.isolated) runtimeSuffix = " · container";
      shimmer.onRuntimeResolved?.(runtime);
    },
    onDelta: (t) => {
      shimmer.onDelta?.(t);
      if (!t || stopped || failed || truncated) return;
      // The answer is being written. A card that has not been created yet would now be posted
      // underneath it, so a text-only turn stays text-only — pushTimeline() drops liveness pulses
      // from here on, while a tool, subagent, notice or progress-report row still opens the card.
      answerStarted = true;
      flushPreface();
      // The model is writing the answer now → the last tool row is done.
      if (t.trim()) timeline.flushActive();
      if (rawLen + t.length > MAX_SLACK_CHARS) {
        // Cap the live stream at a whole-delta boundary so `rawLen` stays a clean index into the
        // final content; everything past it is delivered by finalize() as chunked follow-ups —
        // nothing is silently dropped, and the reader sees a marker instead of a dead stop.
        truncated = true;
        // Nothing has streamed yet (one delta larger than the whole budget, the way Codex hands
        // over its answer): finalize() delivers the first part itself and says "continued below"
        // there. A note written now would sit in front of that part on the same line, and its
        // opening code fence would be shown as text with the code under it as prose.
        if (rawLen === 0) return;
        // A "@name" still held back belongs to the text above the note.
        const held = mentionStream.flush();
        if (held) enqueueText(held);
        // A head cut inside a code block closes the block BEFORE the note, so the note reads as a
        // sentence under the code and not as the block's last line. Judged when the note is
        // written, on what the message then holds (as finalize() judges its own closing fence).
        queuedText += 1;
        enqueue(() => {
          const fence = activeMarkdownFence(streamMarkdown);
          const write = appendCurrent({ markdown_text: `${fence ? `\n${fence.marker}` : ""}\n\n…_(long answer — continued below)_` });
          write.then(() => { queuedText -= 1; }, () => { queuedText -= 1; });
          return write;
        });
        return;
      }
      rawLen += t.length;
      streamed += t;
      const chunk = mentionStream.push(t); // resolve mentions; may hold back a partial "@name"
      if (chunk) enqueueText(chunk);
    },
    onEvent: (e) => {
      if (stopped) return;
      shimmer.onEvent?.(e);
      // The liveness row's "last thing we saw": the shared reducer says what the event means,
      // cardActivity words it. The branches below only drive the card's rows and the answer.
      const step = statusFor(e, statusState);
      statusState = step.state;
      if (step.status) lastActivity = cardActivity(step.status, lastActivity);
      if (e.kind === "tool_use") {
        // The sentence written before a tool call is complete: deliver it now rather than letting
        // it sit in the buffer for the whole tool run, which is exactly the "stopped mid-word" the
        // idle flush exists for. Check buffering INSIDE the queued flush: preceding deltas may
        // still be queued (or awaiting Slack) when this callback runs. Queue before the tool row
        // so the text lands first; flushBufferedText skips an empty buffer at execution time.
        // With no text buffered or queued there is nothing to flush, and no queue step is added.
        if (!failed && (pendingBuffered || queuedText > 0)) enqueue(flushBufferedText);
        timeline.tool(e.name, e.target, e.id);
      } else if (e.kind === "tool_result") {
        timeline.toolResult(e.id, e.status);
      } else if (e.kind === "todos") timeline.todos(e.items);
      else if (e.kind === "agent_activity") {
        timeline.agent(e);
      } else if (e.kind === "thinking") {
        timeline.flushActive();
      } else if (e.kind === "answer_reset" || (e.kind === "answer_note" && e.text)) {
        // The gateway's own line about this turn (see run.js announceAnswerNote). It belongs in the
        // answer the reader keeps, so it streams as the head of the answer message — but it is not
        // the MODEL writing: `answerStarted` stays false so a later liveness pulse can still open
        // the task card, and it is not counted into `rawLen`, so a tool-only turn still delivers
        // its answer through finalize()'s one-shot path.
        if (stopped) return;
        if (e.kind === "answer_reset" || e.replace === true) {
          // A skill continuation or native background join replaces the abandoned attempt.
          // Reset input-side state NOW so continuation deltas cannot inherit a held mention,
          // length cap or composed visual. Retire the SDK helper on the shared chain AFTER its
          // queued appends, before any new preface/delta. Keep the tool timeline and gateway notes.
          rawLen = 0;
          streamed = "";
          truncated = false;
          answerStarted = false;
          replyBlocks = [];
          mentionStream = createAnswerStream(dir);
          if (e.kind === "answer_note") prefaceParts.unshift(e.text);
          pendingPreface = prefaceParts.join("");
          disarmIdleFlush();
          enqueue(async () => {
            const previous = answerStreamer;
            answerStreamer = null;
            streamStartedAt = null;
            streamMarkdown = "";
            noteBuffered(undefined);
            // A helper with no ts has only buffered text: drop it without stop(), which would
            // create a message containing the very attempt we are discarding.
            if (previous?.ts) {
              try { await stopMidTurn(previous); } catch (error) { reportStreamFailure("superseded answer stop", error); }
              retiredStreamTs.add(previous.ts);
              await cleanupRetiredStreams();
            }
          });
          if (timelineRequested) flushPreface();
          return;
        }
        if (failed || truncated) return;
        // Once the answer itself has begun, a preface is no longer possible (a stream only ever
        // appends). Such a note becomes a durable card row instead of being lost.
        if (rawLen > 0) {
          lastActivity = e.text;
          timeline.notice(e.text);
          return;
        }
        prefaceParts.push(e.text);
        pendingPreface += e.text;
        if (timelineRequested) flushPreface();
      } else if (e.kind === "notice") {
        // Durable row, not just a status blip: the stop-hook safety valve says work is being
        // abandoned, and that has to still be readable once the turn has finished.
        timeline.notice(e.text);
      } else if (e.kind === "run_queued") {
        // Position, not just "queued": the number falling is what tells a waiting user the queue
        // is actually moving rather than stuck.
        beat();
      } else if (e.kind === "quiet") {
        // The engine has gone silent but is still alive (model thinking, subagent working, or
        // provider backoff). Say so explicitly rather than letting the card look abandoned.
        beat();
      } else if (e.kind === "engine_note" && e.text) {
        // The harness's own diagnostic (retry, backoff, sign-in trouble), already redacted and
        // capped by the runner. A turn that stalls before its first token would otherwise sit on
        // "starting" for as long as the user's patience lasts — which is how a dead credential
        // came to look exactly like a slow model.
        beat();
      }
      else if (e.kind === "report_progress") timeline.report(e);
      else if (e.kind === "reply_blocks" && Array.isArray(e.blocks)) {
        // The agent staged Block Kit sections for the final answer (compose_reply). The
        // latest snapshot wins; finalize() appends it under the answer text, above the footer.
        // No heartbeat pulse here: a quick text answer must not grow a card just because it
        // carries a chart. The next liveness tick names the activity if the turn runs on.
        replyBlocks = e.blocks;
      }
    },
    // Finish the stream as the final message: flush any buffered text, append the full answer if
    // nothing streamed (e.g. a tool-only run), then stopStream with the footer block. Any text
    // the live stream never carried (past the cap) is posted as chunked follow-up messages so a
    // long reply always arrives complete. Falls back to a chunked postMessage if streaming failed
    // at any point.
    finalize: async (result) => {
      if (terminal) {
        await chain;
        return;
      }
      terminal = "finalize";
      stopRunningReaction();
      stopped = true;
      disarmIdleFlush(); // stop() below flushes the helper's buffer itself
      stopHeartbeat();
      flushPreface();
      await clearShimmer();
      try {
        const fullRaw = result?.content || "";
        const imageBlocks = answerImageBlocks(fullRaw);
        let imageFilesShared = false;
        const shareImageFiles = async () => {
          if (imageFilesShared) return;
          imageFilesShared = true;
          await shareAnswerImageFiles({ markdown: fullRaw, cwd: result?.cwd, channel, threadTs, uploadFile });
        };
        // What is still OWED to this message. A gateway note (a substituted model) was streamed as
        // the head of the answer and the orchestrator also carries it on `content` for surfaces with
        // no stream — so it is subtracted here, and the sentence lands exactly once.
        // Each streamed note is removed once, wherever it sits; a note the content does not carry is
        // simply not there to remove. Removing only an exact whole-preface PREFIX delivered a note
        // twice whenever content ordered the notes differently from the stream.
        const pending = prefaceParts.reduce((owed, part) => {
          const at = owed.indexOf(part);
          return at === -1 ? owed : owed.slice(0, at) + owed.slice(at + part.length);
        }, fullRaw);
        const full = normalizeInlineTables(pending.trim());
        // Release any "@name" the holdback buffer was still waiting on (already counted in rawLen).
        const remainder = mentionStream.flush();
        if (remainder && !failed && rawLen > 0) enqueue(() => appendCurrent({ markdown_text: remainder }));
        // Text the live stream never carried: everything past the cap, or the whole answer when
        // nothing streamed (a tool-only run) and it's longer than one message.
        let oneShot = "";
        let overflow = "";
        // The streamed text was interim: the turn ends in the gateway's words (below).
        let interim = false;
        if (rawLen === 0) {
          // Fence-safe split (a raw slice could cut mid-line/mid-``` and corrupt everything after).
          // An answer that needs more than one message is cut with mrkdwn's rules, so its fences
          // are made mrkdwn's first (a ~~~ block, or one holding ``` lines, would be cut wrongly).
          const parts = chunkMrkdwn(full.length > MAX_SLACK_CHARS ? fencesForMrkdwn(full) : full, MAX_SLACK_CHARS);
          oneShot = parts[0] || (prefaceParts.length ? "" : "_(empty response)_");
          overflow = parts.slice(1).join("\n");
          if (overflow) oneShot += "\n\n…_(continued below)_";
        } else if (endsInGatewayWords(result) && full && pending !== streamed) {
          // These deltas were interim text, not a final answer: the turn ends in the gateway's
          // words instead (gateway/turn-ending.ts) — an answerless turn's notice, or a refusal
          // that came after text streamed (a harness taken off the conversation mid-turn, the
          // harness or budget check asked again before a later attempt). That ending is the
          // reply and must reach the thread even when the live stream stayed below its cap. Use
          // the existing chunked follow-up path so mentions, long notices, the footer, the menu
          // and terminal delivery retries keep the same handling as overflow; the streamed head
          // is closed marked as interim, so it never reads as the answer.
          overflow = fencesForMrkdwn(pending);
          interim = true;
        } else if (truncated) {
          // The slice is only valid when the final content really is the concatenation of the
          // streamed deltas (true for Claude; Codex deltas are best-effort and the limit-fallback
          // prepends a notice that never streamed). On divergence, deliver the full authoritative
          // answer below instead of a mis-sliced tail.
          // A head cut inside a code block closed it; the remainder reopens it.
          overflow = pending.startsWith(streamed)
            ? continueOverflowForSlack(streamed, pending.slice(streamed.length))
            : "_(the live stream above was truncated — full answer:)_\n\n" + fencesForMrkdwn(pending);
        }
        // The requester @-mention rides the LAST message of the reply so they get a notification even
        // in a channel thread they aren't watching (requesterTag is "" in a DM / author-less post, so
        // every branch below is a no-op then). When there's overflow, "last" is that trailing
        // follow-up; otherwise it's the streamed/oneShot message finalized here — and for a pure
        // streamed answer the tag has to go out as one final delta before stop().
        const hasOverflow = Boolean(overflow.trim());
        const tag = requesterTag ? `\n\n${requesterTag}` : "";
        if (tag && !hasOverflow && rawLen > 0 && !failed) enqueue(() => appendCurrent({ markdown_text: tag }));
        timeline.finishAgents(); // never leave a native child spinner running after the turn closes
        timeline.flushActive(); // check off the last tool row before the stream closes
        await chain; // drain queued appends (incl. the timeline, the remainder + trailing mention)
        if (!failed) {
          const fence = rawLen > 0 ? activeMarkdownFence(streamMarkdown) : null;
          const terminalPayload = {
            // If nothing was streamed live, send the answer's first part now so the stream never
            // finalizes with no content (which the API rejects). Resolve mentions in it too; the
            // requester tag rides here when there's no overflow to carry it.
            ...(rawLen === 0 && (oneShot || tag) ? { markdown_text: resolveMentions(defangControlSeqs(oneShot), dir) + (hasOverflow ? "" : tag) } : {}),
            ...(rawLen > 0 && (fence || interim)
              ? { markdown_text: `${fence ? `\n${fence.marker}` : ""}${interim ? `\n\n${INTERIM_TEXT_MARK}` : ""}` } : {}),
          };
          // The streamed message IS the reply: seal the toolbox, remove any retired copy and put
          // the overflow beneath it. Shared by the first attempt and every recovery below, so an
          // answer that had to move to a new message never loses its follow-ups.
          const sealDelivered = async () => {
            if (!answerStreamer?.ts) return false;
            await stopTimeline();
            await cleanupRetiredStreams();
            // The menu ENDS the reply: with overflow it rides the last follow-up, not the streamed head.
            if (hasOverflow) {
              // The composed visuals ride the LAST follow-up together with the footer, so the reply
              // still ends on one message carrying the takeaway's blocks and the menu.
              await postChunkedReply(client, channel, threadTs, resolveMentions(mdToMrkdwn(overflow), dir).trim() + tag,
                footerText(result), footerButtons(result, menu),
                replyBlocks.length ? { footerBlocks: footerBlocks(result, menu), answerBlocks: replyBlocks } : {});
            }
            await shareImageFiles();
            return true;
          };
          // With overflow the footer and menu go under the LAST follow-up (sealDelivered), so the
          // streamed head closes without them — and without the composed blocks, which follow it.
          const finalFooterBlocks = hasOverflow ? [] : footerBlocks(result, menu);
          const composedBlocks = hasOverflow ? [] : replyBlocks;
          // Terminal block sets, richest first. Slack rejects a whole stopStream for one bad block
          // without saying which, so a rejected write is retried with ONE suspect removed at a time
          // — image previews first (a bad/unreachable URL is the known failure), then the agent's
          // composed blocks, then the feedback controls — before anything else is given up, so a
          // valid chart is not discarded for a broken image, and nothing ever discards the stats
          // footer.
          const plainFooterBlocks = hasOverflow ? [] : footerBlocks(result, menu, { feedback: false });
          const candidates = [];
          const addCandidate = (blocks) => {
            const key = JSON.stringify(blocks);
            if (!candidates.some((candidate) => candidate.key === key)) candidates.push({ key, blocks });
          };
          addCandidate([...imageBlocks, ...composedBlocks, ...finalFooterBlocks]);
          addCandidate([...composedBlocks, ...finalFooterBlocks]);
          addCandidate([...imageBlocks, ...finalFooterBlocks]);
          addCandidate([...imageBlocks, ...composedBlocks, ...plainFooterBlocks]);
          addCandidate([...composedBlocks, ...plainFooterBlocks]);
          addCandidate(finalFooterBlocks);
          addCandidate(plainFooterBlocks);
          addCandidate([]);
          const stopBlocks = candidates[0].blocks;
          const stopWithFooter = () => answerStreamer.stop({
            ...terminalPayload,
            ...(stopBlocks.length ? { blocks: stopBlocks } : {}),
          });
          try {
            if (!answerStreamer) answerStreamer = client.chatStream(streamArgs);
            await stopWithFooter();
            if (await sealDelivered()) return;
          } catch (error) {
            reportStreamFailure("stop", error);
            // Slack had already ended the stream, so the terminal write — the footer, and for a
            // tool-only run the answer itself — never landed. Reseed and finish on a live message,
            // the same recovery the progress card has, instead of dropping to a fallback that must
            // delete and repost the whole answer.
            if (isDeadStreamError(error) && (await reseedAnswer())) {
              try {
                await stopWithFooter();
                if (await sealDelivered()) return;
              } catch (retryError) {
                reportStreamFailure("stop reseed", retryError);
              }
            } else if (isSlackInvalidBlocksError(error)) {
              // The SDK keeps buffered markdown after a rejected stopStream call, so every retry
              // sends blocks only — never the terminal markdown a second time: that text is still in
              // ChatStreamer's buffer from the rejected request. A stop that Slack accepts ends the
              // stream, so the loop ends on the first success whether or not the seal then lands.
              let accepted = false;
              for (const { blocks } of candidates.slice(1)) {
                try {
                  await answerStreamer.stop(blocks.length ? { blocks } : undefined);
                  accepted = true;
                  break;
                } catch (retryError) {
                  if (!isSlackInvalidBlocksError(retryError)) break;
                }
              }
              // The seal is outside the loop: a stop Slack accepted has ended the stream, and a
              // seal that then fails must not make the loop call stop() on a completed stream.
              if (accepted) {
                try {
                  if (await sealDelivered()) return;
                } catch (sealError) {
                  reportStreamFailure("stop seal", sealError);
                }
              }
            }
            failed = true;
          }
        }
        // Fallback: streaming unavailable — post the whole answer the classic way (chunked). The
        // footer rides the answer message itself so the recovery never adds a stats-only message.
        try {
          await discardPartialAnswer();
          // Any predecessor a rollover or a failed reseed could not remove: the fallback is about to
          // post the complete answer, and a stranded partial next to it is exactly what this path
          // exists to prevent.
          await cleanupRetiredStreams();
          await postChunkedReply(
            client,
            channel,
            threadTs,
            // The COMPLETE content, gateway note included: discardPartialAnswer() above removed the
            // streamed copy this fallback replaces, so nothing of it survives to be duplicated.
            resolveMentions(mdToMrkdwn(fullRaw.trim()), dir).trim() + tag,
            footerText(result),
            footerButtons(result, menu),
            {
              footerBlocks: footerBlocks(result, menu),
              answerBlocks: [...imageBlocks, ...replyBlocks],
            },
          );
          await stopTimeline();
          await shareImageFiles();
        } catch (error) {
          // Both delivery surfaces failed. The outer run handler will call stop(), but this finalize
          // already owns the terminal state, so close and drain the Plan here before rethrowing.
          // A later stop() only awaits the settled shared chain and cannot duplicate this update.
          timeline.interruptReport();
          await chain;
          await stopTimeline();
          throw error;
        }
      } finally {
        await clearShimmer({ afterDelivery: true });
      }
    },
    // Abort/error path: close the stream so the partial message finalizes cleanly (or clear the
    // shimmer if it never started). The caller posts its own error/stop notice.
    stop: () => {
      if (stopCompletion) return stopCompletion;
      const bounded = async (work) => {
        let timer;
        try {
          await Promise.race([work, new Promise((resolve) => { timer = setTimeout(resolve, stopGraceMs); })]);
        } finally { clearTimeout(timer); }
      };
      if (terminal) {
        return bounded(chain);
      }
      terminal = "stop";
      stopRunningReaction();
      stopped = true;
      disarmIdleFlush();
      stopHeartbeat("⏹️ Stopped");
      timeline.interruptReport();
      timeline.finishAgents("stopped");
      timeline.flushActive();
      // Keep the same ordered cleanup alive after the grace. It must eventually mark any
      // delivered text partial, but Slack's retry-after cannot retain the engine's run slot.
      const cleanup = (async () => {
        await clearShimmer();
        await chain;
        await stopTimeline("task-card abort stop");
        if (!failed && streamStartedAt !== null) {
          try {
            const fence = activeMarkdownFence(streamMarkdown);
            await answerStreamer.stop({ markdown_text: `${fence ? `\n${fence.marker}` : ""}\n\n🛑 _Stopped — partial answer._` });
            await cleanupRetiredStreams();
          } catch (error) {
            reportStreamFailure("abort stop", error);
          }
        }
      })().catch((error) => reportStreamFailure("abort cleanup", error));
      // An abort listener may start this before the runner's catch/finally calls stop again.
      // Every caller must await the same clear/stream cleanup, not only the stream chain: an
      // early queue release could let this turn's pending clear erase its successor's status.
      // Sharing the bounded promise also keeps retries from starting a fresh grace period.
      stopCompletion = bounded(cleanup);
      return stopCompletion;
    },
  };
}

// A quiet stretch has two flavours worth distinguishing: nothing at all (the model is thinking
// server-side) versus the harness still logging to stderr without making progress — a retry or
// backoff loop. Saying which one it is turns "still connected" into something actionable.
function quietDetail(status) {
  return status.stillLogging
    ? `the harness has been logging without progress for ${describeSilence(status.silentMs)}`
    : `quiet for ${describeSilence(status.silentMs)}`;
}

// Slack's wording for the assistant status line ("<bot> is using Read(app.js)…"). Null leaves the
// line as it is: an empty note, a whitespace-only piece of the answer, and the composed-reply
// status, which only the task card names.
function statusLinePhrase(status) {
  switch (status.kind) {
    case "tool": {
      const label = toolLabel(status.name, status.target);
      return status.phase === "running" ? `is using ${label}…`
        : status.phase === "failed" ? `hit an error in ${label}…` : `finished ${label}…`;
    }
    case "thinking": return status.summary ? `is thinking — ${status.summary}` : "is thinking…";
    case "quiet": return `is waiting — ${quietDetail(status)}…`;
    // What the harness itself is complaining about (retry, backoff, sign-in). Without it a turn
    // that stalls before its first token can only say "starting".
    case "engine_note": return status.text ? `is waiting — ${status.text}` : null;
    // A harness-level notice written for the reader (currently the stop hook's safety valve).
    case "notice": return status.text ? `⚠️ ${status.text}` : null;
    case "queued": return status.position > 1 ? `is queued — ${status.position} runs ahead…` : "is queued — every run slot is busy…";
    case "subagents":
      return status.running
        ? `is coordinating ${status.running} ${status.running === 1 ? "agent" : "agents"}…`
        : "is gathering information…";
    case "composing": return status.blank ? null : "is putting it all together…";
    default: return null;
  }
}

// Slack's wording for the task card's liveness row ("⏳ Working — 40s · finished Bash(npm test)"):
// the last thing the turn was seen doing. `previous` is kept where this surface has no words.
function cardActivity(status, previous) {
  switch (status.kind) {
    case "tool": {
      const label = toolLabel(status.name, status.target);
      return status.phase === "running" ? label : status.phase === "failed" ? `${label} failed` : `finished ${label}`;
    }
    case "subagents":
      return status.status === "running"
        ? `launched ${status.name || "subagent"}`
        : `${status.name || "subagent"} ${status.status || "finished"}`;
    case "thinking": return status.summary ? `thinking — ${status.summary}` : "thinking";
    case "notice": return status.text;
    // Position, not just "queued": the number falling is what tells a waiting user the queue is
    // actually moving rather than stuck.
    case "queued": return `waiting for a free run slot${status.position > 1 ? ` — ${status.position} ahead of this one` : ""}`;
    case "quiet": return `no output for ${describeSilence(status.silentMs)} — ${status.stillLogging ? "the harness is still logging" : "still connected"}`;
    case "engine_note": return status.text ? status.text : previous;
    case "reply_composed": return `composed the reply (${status.summary || `${status.blocks} blocks`})`;
    default: return previous;
  }
}

// Native streaming writes the answer plus the persistent tool/plan toolbox and owns the final
// message. Slack's assistant status separately mirrors live activity and disappears at the end.
export function startProgress(_mode, client, channel, threadTs, ctx = {}) {
  return startStreamingProgress(client, { channel, threadTs, ...ctx });
}
