// Who is working in a channel RIGHT NOW — the egress proxy's `canUse` input.
//
// Why: a placeholder is only as safe as the moment it may be swapped. A channel's container is a
// shared trust domain, so the proxy gates swaps on live work instead of on who holds the string:
//   • channel / organization / relay grants swap only while the channel has SOME live work — a
//     turn, a background job, a memory review or an SSH session. A container with nothing live has
//     no business talking to a credentialed API.
//   • a PERSONAL grant swaps only while its OWNER has live work in that channel, and never while
//     work that is NOT the owner's is live there (`foreignWorkIn`): another person's turn,
//     background job or SSH session, a run nobody owns (the run API, an agent message, automation),
//     or the memory review of another person's reply. The container is shared, so any of those
//     processes could otherwise drive the owner's personal token while the owner's turn is running.
//     The one exception is the review that follows the owner's OWN reply.
//   • a THREAD grant (a thread-scope variable, gateway/thread-settings.js) swaps only while work of
//     THAT thread is live — its turns, its background agents and jobs, which carry the thread they
//     take their settings from — and never while any OTHER work is live in the channel: another
//     thread's turn or job, ownerless work (a memory review), or any SSH session. Threads share the
//     channel container, so a sibling's process could otherwise drive the thread's placeholder.
//
// In-memory on purpose: liveness is a fact about THIS daemon's processes, and a restart ends
// every one of them (a recovered background job re-marks itself). SSH sessions come from the
// broker's own daemon-local view (ssh-broker.js liveSshSessions), so the SSH-placeholder phase
// needs no second registry.
import { randomUUID } from "node:crypto";
import { liveSshSessions } from "../ssh-broker.js";

export const LIVE_KINDS = Object.freeze(["turn", "job", "ssh", "review"]);

const live = new Map(); // key → { channelId, ownerId, onBehalfOf, kind, id, threadKey, since }
// channel → when its LAST live entry was released. The run-capability check (capability-liveness.js)
// allows a short grace after that moment: the engine's final tool call and the daemon's release of
// the turn are not ordered by a lock, so a call that was in flight when the turn ended must still
// land. Bounded: pruned on read, never consulted by the egress proxy (a swap after the turn is the
// thing the proxy exists to refuse).
const recentlyReleased = new Map();
const RECENT_KEEP_MS = 10 * 60 * 1000;
let sshSource = () => liveSshSessions();

// → release(). Idempotent: a second call does nothing, so a finally block and an error path may
// both call it.
// `threadKey` is the thread whose settings the work runs with (a turn's own thread by default; a
// background agent or job passes its signed source thread). Work with none is never a thread's.
// `onBehalfOf` names the person an OWNERLESS entry follows from — today only a memory review, the
// tail of that person's turn. It never makes them "live" (a review wakes nobody's personal
// grants); it only keeps their own review from counting as somebody else's work against them.
export function markLive({ channelId, ownerId = "", onBehalfOf = "", kind, id = "", threadKey = "" } = {}) {
  if (!LIVE_KINDS.includes(kind)) throw new Error(`unknown liveness kind: ${kind}`);
  const channel = String(channelId || "");
  if (!channel) return () => {};
  const key = `${kind}:${id || randomUUID()}:${randomUUID()}`;
  const thread = String(threadKey || (kind === "turn" ? id : "") || "");
  live.set(key, { channelId: channel, ownerId: String(ownerId || ""), onBehalfOf: String(onBehalfOf || ""), kind, id: String(id || ""), threadKey: thread, since: Date.now() });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    live.delete(key);
    recentlyReleased.set(channel, Date.now());
    if (recentlyReleased.size > 512) {
      const cutoff = Date.now() - RECENT_KEEP_MS;
      for (const [id, at] of recentlyReleased) if (at < cutoff) recentlyReleased.delete(id);
    }
  };
}

// When the channel's most recent live entry was released (ms epoch), or 0 when none was released
// within the retention window. Read by the run-capability liveness check only.
export function lastReleasedAt(channelId) {
  const at = recentlyReleased.get(String(channelId || "")) || 0;
  if (at && Date.now() - at > RECENT_KEEP_MS) {
    recentlyReleased.delete(String(channelId || ""));
    return 0;
  }
  return at;
}

function sshSessionsIn(channelId) {
  let sessions = [];
  try { sessions = sshSource() || []; } catch { sessions = []; }
  return sessions.filter((session) => session && String(session.channelId || "") === String(channelId || ""));
}

// The live TURNS in the channel (a turn's liveness id is its thread key), one per thread and owner,
// newest first → [{ threadKey, ownerId, since }].
export function liveTurnsIn(channelId) {
  const channel = String(channelId || "");
  const turns = new Map();
  for (const entry of live.values()) {
    if (entry.channelId !== channel || entry.kind !== "turn" || !entry.id) continue;
    const key = `${entry.id}\0${entry.ownerId}`;
    const seen = turns.get(key);
    if (!seen || entry.since > seen.since) turns.set(key, { threadKey: entry.id, ownerId: entry.ownerId, since: entry.since });
  }
  return [...turns.values()].sort((a, b) => b.since - a.since);
}

// Where an approval card for this channel's traffic may be posted → { turn, reason }.
// The egress socket names only the CHANNEL, and every process in the container shares its uid and
// the same channel/organization placeholders, so a refused request cannot be traced to a turn.
// A card (and its continuation, under the turn owner's name) is posted only when the request can
// be attributed to ONE turn: exactly one live turn and no other live work in the channel →
// { turn: { threadKey, ownerId }, reason: "" }. Otherwise `turn` is null and `reason` says why:
//   • "concurrent-turns" — several live turns; posting in the newest one put the card in a thread
//     that may not have made the request (2026-12-02);
//   • "other-work" — one live turn, but something else could have made the request too: another
//     thread's (or another person's) background job, a turn with no thread, a memory review, or
//     any SSH session. A background job of the SAME thread and owner is that turn's own work
//     (the card's thread and author are right for it too) and does not count;
//   • "no-turn" — nothing to ask in (a background job, a review or an SSH session alone, or
//     nothing live).
export function approvalTurnIn(channelId) {
  const channel = String(channelId || "");
  const turns = liveTurnsIn(channel);
  if (turns.length > 1) return { turn: null, reason: "concurrent-turns" };
  if (!turns.length) return { turn: null, reason: "no-turn" };
  const [only] = turns;
  // The turn's own thread: its key, and the settings thread its work runs with (a job carries that).
  const own = new Set([only.threadKey]);
  for (const entry of live.values()) if (entry.channelId === channel && entry.kind === "turn" && entry.id && entry.threadKey) own.add(entry.threadKey);
  for (const entry of live.values()) {
    if (entry.channelId !== channel) continue;
    if (entry.kind === "turn" && entry.id) continue; // the one turn (liveTurnsIn found no other)
    if (entry.kind === "job" && entry.ownerId === only.ownerId && own.has(entry.threadKey)) continue;
    return { turn: null, reason: "other-work" };
  }
  if (sshSessionsIn(channel).length) return { turn: null, reason: "other-work" };
  return { turn: { threadKey: only.threadKey, ownerId: only.ownerId }, reason: "" };
}

export function isChannelLive(channelId) {
  const channel = String(channelId || "");
  if (!channel) return false;
  for (const entry of live.values()) if (entry.channelId === channel) return true;
  return sshSessionsIn(channel).length > 0;
}

// Is work of THIS thread live in the channel?
export function isThreadLive(channelId, threadKey) {
  const channel = String(channelId || "");
  const thread = String(threadKey || "");
  if (!channel || !thread) return false;
  for (const entry of live.values()) if (entry.channelId === channel && entry.threadKey === thread) return true;
  return false;
}

// Is ANY work other than this thread's live in the channel — another thread's turn or job,
// ownerless work with no thread (a memory review), or an SSH session (which belongs to no thread)?
export function otherThreadActive(channelId, threadKey) {
  const channel = String(channelId || "");
  const thread = String(threadKey || "");
  if (!channel || !thread) return true;
  for (const entry of live.values()) if (entry.channelId === channel && entry.threadKey !== thread) return true;
  return sshSessionsIn(channel).length > 0;
}

export function isOwnerLive(channelId, ownerId) {
  const channel = String(channelId || "");
  const owner = String(ownerId || "");
  if (!channel || !owner) return false;
  for (const entry of live.values()) if (entry.channelId === channel && entry.ownerId === owner) return true;
  return sshSessionsIn(channel).some((session) => String(session.userId || "") === owner);
}

// What work that is NOT `ownerId`'s own is live in this channel right now? Every process in the
// container runs as the same uid and shares the channel's egress socket, so any of them could
// present a personal placeholder it read from another process:
//   "person"     — another person's turn, background job or SSH session;
//   "unattended" — work nobody owns: a turn or job with no owner (a run started through the HTTP
//                  run API, by another agent's message or by automation — full-tool runs whose
//                  text nobody in this conversation typed), or a review nobody is named for;
//   "review"     — only the memory review of ANOTHER person's reply (short, reduced tools);
//   ""           — nothing.
// The strongest answer wins, in that order. The memory review that follows the owner's OWN reply
// is not foreign work: it is the tail of their turn, and counting it would refuse the owner's
// personal secrets in the very next message they send (security review 2026-12-05, rec. 18).
export function foreignWorkIn(channelId, ownerId) {
  const channel = String(channelId || "");
  const owner = String(ownerId || "");
  if (!channel) return "";
  let found = "";
  for (const entry of live.values()) {
    if (entry.channelId !== channel) continue;
    if (entry.ownerId) {
      if (entry.ownerId !== owner) return "person";
      continue;
    }
    if (entry.kind === "review" && entry.onBehalfOf) {
      if (entry.onBehalfOf !== owner && !found) found = "review";
      continue;
    }
    found = "unattended";
  }
  if (sshSessionsIn(channel).some((session) => session.userId && String(session.userId) !== owner)) return "person";
  return found;
}

// Is ANY work other than this person's own live in the channel (see foreignWorkIn)?
export function otherOwnerActive(channelId, ownerId) {
  return foreignWorkIn(channelId, ownerId) !== "";
}

// Is a DIFFERENT person's SSH session open in this channel?
export function otherSshOpen(channelId, ownerId) {
  const owner = String(ownerId || "");
  return sshSessionsIn(channelId).some((session) => String(session.userId || "") !== owner);
}

export function liveSnapshot() {
  return [...live.values()].map((entry) => ({ ...entry }));
}

// Test seams.
export function __setSshSessionSource(fn) {
  sshSource = typeof fn === "function" ? fn : () => liveSshSessions();
}
export function __resetLiveness() {
  live.clear();
  recentlyReleased.clear();
  sshSource = () => liveSshSessions();
}
