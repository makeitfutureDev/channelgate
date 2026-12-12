// Slack's Agent Sessions — the lifecycle surface Slack introduced in August 2026 for apps declared
// as agents: one session per thread with a status (`processing` shows the standard loading UX and,
// when the app subscribes to `agent_session_stopped`, Slack's NATIVE Stop button), a title, and
// the stop event itself. The legacy `assistant.threads.*` methods keep working through Slack's
// compatibility bridge until February 2027, so every call here goes native first and falls back
// to the legacy method ONCE per process when the workspace or app answers with an error that
// says the new surface is unavailable (not enabled for the workspace, not declared as an agent,
// not subscribed to the stop event, an SDK/method gap). A thread-specific refusal (not a member,
// an unusable thread_ts) is reported as "not accepted" without flipping the mode.
//
// The two surfaces are driven TOGETHER, because each carries something the other does not:
// - the native session status is the lifecycle Slack's client reads — `processing` shows the
//   standard loading UX and the Stop button, `active` clears them. It is NOT cleared when the app
//   posts a message: the caller sends `active` when the turn ends (progress.js does, through its
//   terminal status clear) or the session times out after an hour. It carries no custom phrase.
// - the legacy status carries the compact "is using…" activity line and the prominent loading
//   copy, which the native method does not accept. It keeps working through the bridge.
// A status write therefore asserts the lifecycle natively (once per transition, re-asserted
// every few minutes so a long turn never hits the hour expiry) and then writes the phrase through
// the legacy method. Either surface refusing a thread is remembered for that thread alone.
import { logEvent } from "../util/logger.js";

export const SESSION_STATUS = Object.freeze({ processing: "processing", active: "active", suspended: "suspended", closed: "closed" });

// How often a still-processing session is re-asserted natively. Far inside the hour expiry, far
// above the legacy phrase cadence (every 20s on a quiet turn).
const NATIVE_REASSERT_MS = 5 * 60_000;
// Per-thread lifecycle facts: the last native status Slack accepted and when, and which surface
// refused this thread. Bounded by time so a long-lived daemon cannot grow it without limit.
const THREAD_TTL_MS = 2 * 60 * 60_000;
const threads = new Map();
// A missing identity scope must never disable the native lifecycle/Stop button. Retry identity
// customization later, so an app reinstall can take effect without restarting the daemon.
const CUSTOMIZE_RETRY_MS = 60_000;
let customization = new WeakMap();
function threadState(key) {
  const now = Date.now();
  let state = threads.get(key);
  if (state && now - state.touchedAt > THREAD_TTL_MS) {
    threads.delete(key);
    state = null;
  }
  if (!state) {
    state = { native: "", nativeAt: 0, nativeOff: false, legacyOff: false, legacyWorking: false, keepOff: false, touchedAt: now };
    threads.set(key, state);
    if (threads.size > 5000) {
      for (const [other, otherState] of threads) {
        if (now - otherState.touchedAt > THREAD_TTL_MS) threads.delete(other);
      }
    }
  }
  state.touchedAt = now;
  return state;
}

// Error codes that mean "the native surface is unavailable here" — fall back to the legacy method
// for the rest of this process. Only unambiguous capability facts belong here: an argument or
// permission error can be about one thread and must never flip every thread.
const LEGACY_FALLBACK_CODES = new Set([
  "unknown_method",
  "method_not_supported",
  "method_deprecated",
  "feature_disabled",
  "feature_not_enabled",
  "agent_sessions_disabled",
  "missing_scope",
  "missing_agent_session_stopped_event_subscription",
  "not_an_agent",
  "app_not_an_agent",
]);
// Error codes that mean "this thread cannot carry a native session" — stop asking for that thread.
// Anything else (a rate limit, an internal error, a network failure) is transient: the next write
// simply tries again.
const THREAD_REFUSAL_CODES = new Set([
  "not_authorized",
  "not_in_channel",
  "channel_not_found",
  "thread_not_found",
  "thread_ts_required",
  "thread_ts_not_allowed",
  "invalid_thread_ts",
  "invalid_arguments",
  "invalid_arg_name",
  "not_allowed",
]);

const modes = { status: "native", rename: "native" };

export function agentSessionsMode() {
  return { ...modes };
}

// Tests only: forget a learned fallback and every thread's lifecycle facts.
export function resetAgentSessionsMode() {
  modes.status = "native";
  modes.rename = "native";
  threads.clear();
  customization = new WeakMap();
}

function errorCode(error) {
  return String(error?.data?.error || error?.code || error?.message || "").trim();
}

function fallsBackToLegacy(error) {
  return LEGACY_FALLBACK_CODES.has(errorCode(error));
}

function noteFallback(surface, error) {
  modes[surface] = "legacy";
  console.warn(`[slack] agents.sessions ${surface} unavailable (${errorCode(error) || "unknown_error"}) — using the legacy assistant.threads method`);
}

// Set a thread's session status. `phrase` is the activity line ("" clears); a non-empty phrase
// means the session is `processing`, an empty one `active`. `loadingMessages` are the prominent
// loading copy (already normalized by the caller). Resolves true when Slack accepted the write on
// at least one surface, false when this thread can carry no status at all.
// Serialize lifecycle requests per client/session so a slow terminal clear cannot land
// after a successor's processing request. Obsolete producers are checked again after awaits.
const statusTails = new WeakMap();
export function setAgentSessionStatus(client, args = {}) {
  let tails = statusTails.get(client);
  if (!tails) { tails = new Map(); statusTails.set(client, tails); }
  const key = `${args.channel}:${args.threadTs || ""}`;
  const previous = tails.get(key);
  const write = () => writeAgentSessionStatus(client, args);
  const current = previous ? previous.catch(() => {}).then(write) : write();
  tails.set(key, current);
  const cleanup = () => { if (tails.get(key) === current) tails.delete(key); };
  current.then(cleanup, cleanup);
  return current;
}

async function writeAgentSessionStatus(client, { channel, threadTs, phrase = "", loadingMessages = [], status = "", username = "", channelSession = false, force = false, isCurrent = () => true } = {}) {
  // A code channel is one session for the whole channel and is addressed by channel id alone
  // (Slack refuses a thread_ts there); the legacy per-thread bridge has no such surface.
  if ((!threadTs && !channelSession) || !isCurrent()) return false;
  const state = threadState(`${channel}:${threadTs || ""}`);
  const nativeStatus = status || (phrase ? SESSION_STATUS.processing : SESSION_STATUS.active);
  let nativeAccepted = false;
  let legacyAccepted = false;
  const writeLegacy = async () => {
    if (state.legacyOff || channelSession) return;
    try {
      await client.apiCall("assistant.threads.setStatus", {
        channel_id: channel, thread_ts: threadTs, status: phrase,
        ...(loadingMessages.length ? { loading_messages: loadingMessages } : {}),
      });
      legacyAccepted = true;
      state.legacyWorking = Boolean(phrase);
    } catch {
      state.legacyOff = true;
      state.legacyWorking = false;
    }
  };
  // The legacy bridge may affect the native lifecycle. A terminal clear must end
  // with native active, never with a compatibility write after it.
  if (!phrase) await writeLegacy();
  if (!isCurrent()) return legacyAccepted;
  if (modes.status === "native" && !state.nativeOff) {
    const now = Date.now();
    const name = [...String(username || "").replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim()].slice(0, 200).join("");
    const identity = customization.get(client);
    const customize = name && now >= (identity?.retryAfter || 0) && state.refusedUsername !== name;
    const nameChanged = customize && state.username !== name;
    // Asserted on every transition; a steady `processing` is re-asserted on a slow cadence so a
    // long turn never hits the hour expiry, and a steady `active` is never repeated.
    const due = force || state.native !== nativeStatus || nameChanged
      || (nativeStatus === SESSION_STATUS.processing && now - state.nativeAt >= NATIVE_REASSERT_MS);
    if (due) {
      try {
        const payload = { channel_id: channel, ...(channelSession ? {} : { thread_ts: threadTs }), status: nativeStatus };
        if (customize) {
          try {
            await client.apiCall("agents.sessions.setStatus", { ...payload, username: name });
            state.username = name;
            state.refusedUsername = "";
            customization.delete(client);
          } catch (error) {
            const code = errorCode(error);
            if (!["missing_scope", "invalid_arguments", "invalid_arg_name"].includes(code)) throw error;
            if (code === "missing_scope") {
              customization.set(client, { retryAfter: now + CUSTOMIZE_RETRY_MS, warned: true });
              if (!identity?.warned) console.warn("[slack] native model names need chat:write.customize; add the scope and reinstall the app. Native Stop remains enabled.");
            } else {
              // A bad label belongs to this session, not every other model or thread.
              state.refusedUsername = name;
            }
            await client.apiCall("agents.sessions.setStatus", payload);
          }
        } else {
          await client.apiCall("agents.sessions.setStatus", payload);
        }
        state.native = nativeStatus;
        state.nativeAt = now;
        nativeAccepted = true;
      } catch (error) {
        if (fallsBackToLegacy(error)) noteFallback("status", error);
        else if (THREAD_REFUSAL_CODES.has(errorCode(error))) state.nativeOff = true;
        // A failed RE-ASSERT of a session already in this status is not a refusal: the session is
        // still what the caller asked for, and the next write tries again.
        else if (state.native === nativeStatus) nativeAccepted = true;
      }
    } else {
      nativeAccepted = true;
    }
  }
  if (phrase && isCurrent()) await writeLegacy();
  return nativeAccepted || legacyAccepted;
}

// What a thread's session is known to be, for tests and the stop handler.
export function nativeSessionStatus(channel, threadTs) {
  return threads.get(`${channel}:${threadTs || ""}`)?.native || "";
}

// Whether a message closed mid-turn (a stream rollover, a superseded answer) must carry
// `session_status: processing` on its chat.stopStream so Slack keeps the native Stop up. True
// while the thread's session is working on EITHER surface: natively, or through the legacy
// assistant.threads bridge, which is how a direct message carries it where the native methods
// refuse the thread (`not_authorized`). Without the second half a direct message closed its old
// message bare, Slack marked the session `active` and Stop vanished until the next status write.
export function keepsSessionProcessing(channel, threadTs) {
  const state = threads.get(`${channel}:${threadTs || ""}`);
  if (!state || state.keepOff) return false;
  return state.native === SESSION_STATUS.processing || (state.legacyWorking && !state.legacyOff);
}

// Slack refused a mid-turn close BECAUSE it carried `session_status` (the caller retried it
// bare and that was accepted): never send it on this thread again.
export function noteSessionStatusRefusedOnStop(channel, threadTs) {
  threadState(`${channel}:${threadTs || ""}`).keepOff = true;
}

// Keep title-write diagnostics useful without retaining request text, tokens, raw exceptions or
// whole Slack responses: a Slack-shaped error code (lowercase snake_case, as every Web API error
// is) is kept verbatim so a refusal explains itself; anything else is one generic code.
const SLACK_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;
function titleWriteError(error) {
  for (const code of [error?.data?.error, error?.code]) {
    if (typeof code === "string" && SLACK_ERROR_CODE.test(code)) return code;
  }
  return "request_failed";
}

// Slack's session-title validator refuses (`invalid_name`) a title carrying most ASCII
// punctuation — observed live: `:` `;` `#` `<` `&` `/` `?` `=` `*` `|` and others — while
// letters, digits, spaces, `. , - ( )` and emoji are accepted. This is that conservative form:
// a colon becomes " - " (so "Fork: task" stays readable), apostrophes are dropped, an ellipsis
// becomes three periods and any other character outside the accepted set becomes a space. A
// result left with no letter, digit or emoji is "" (nothing worth sending).
export function slackSafeSessionTitle(value) {
  const safe = String(value || "")
    .replace(/\s*:\s*/g, " - ")
    .replace(/['\u2018\u2019]/g, "")
    .replace(/\u2026/g, "...")
    .replace(/[^\p{L}\p{N}\p{M}\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u{E0020}-\u{E007F}\u200d\ufe0f\s.,()-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return /[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(safe) ? safe : "";
}

// Slack's refusal of a title for its characters, in either error shape: the Web API client's
// `data.error` or the code-channel JSON helper's `code`.
export function isRefusedTitleError(error) {
  return (error?.data?.error || error?.code) === "invalid_name";
}

// Send a session title (trimmed, cut to `limit`) through `send(value, sanitized)`. When Slack
// refuses it for its characters, send it ONCE more in the accepted form, cut by code point so it
// never ends in half an emoji; a title accepted as written is never altered.
export async function sendSessionTitle(title, limit, send) {
  const value = String(title || "").trim().slice(0, limit);
  try {
    return await send(value, false);
  } catch (error) {
    const safe = [...slackSafeSessionTitle(title)].slice(0, limit).join("").trim();
    if (!isRefusedTitleError(error) || !safe || safe === value.trim()) throw error;
    return await send(safe, true);
  }
}

// Name a thread's session. Resolves true when Slack accepted the title. Record each actual API
// attempt, including a native refusal before a legacy fallback. Echo agreement is evidence of
// the API response only; it never claims that a native client displayed the title.
export async function renameAgentSession(client, { channel, threadTs, title, channelSession = false } = {}) {
  const clean = String(title || "").trim().slice(0, 200);
  if ((!threadTs && !channelSession) || !clean) return false;
  const send = async (method, value, sanitized = false) => {
    const started = Date.now();
    const fields = { channel, threadKey: threadTs || "", method, ...(sanitized ? { sanitized: true } : {}) };
    try {
      const response = await client.apiCall(method, { channel_id: channel, ...(channelSession ? {} : { thread_ts: threadTs }), title: value });
      await logEvent("slack_session_title_write", {
        ...fields, accepted: true, durationMs: Date.now() - started,
        ...(typeof response?.title === "string" ? { returnedTitleMatches: response.title === value } : {}),
      });
    } catch (error) {
      await logEvent("slack_session_title_write", {
        ...fields, accepted: false, durationMs: Date.now() - started, error: titleWriteError(error),
      });
      throw error;
    }
  };
  const write = (method, limit) => sendSessionTitle(clean, limit, (value, sanitized) => send(method, value, sanitized));
  if (modes.rename === "native" || channelSession) {
    try {
      await write("agents.sessions.rename", 200);
      return true;
    } catch (error) {
      if (channelSession || !fallsBackToLegacy(error)) return false;
      noteFallback("rename", error);
    }
  }
  try {
    await write("assistant.threads.setTitle", 120);
    return true;
  } catch {
    return false;
  }
}

// The `agent_session_stopped` event: the user pressed Slack's native Stop button on a session that
// is `processing`. With a thread_ts it is that thread's session; without one it is a code channel's
// (the whole channel is one session, and the stop applies to everything running there). Returns the
// target to stop, or null for a malformed payload.
export function stoppedSessionTarget(event = {}) {
  const channel = String(event?.channel || "").trim();
  const threadTs = String(event?.thread_ts || "").trim();
  const user = String(event?.user || "").trim();
  if (!channel) return null;
  return {
    channel,
    threadTs,
    user,
    streamingMessageTs: Array.isArray(event?.streaming_message_ts) ? event.streaming_message_ts.map(String) : [],
  };
}
