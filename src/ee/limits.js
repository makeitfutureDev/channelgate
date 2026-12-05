// ─────────────────────────────────────────────────────────────────────────────────────────────
// PROPRIETARY — MAKEITFUTURE S.R.L. All rights reserved.
// This file is part of src/ee/ and is NOT covered by the Sustainable Use License in LICENSE.md.
// It is source-visible so operators can audit the license check; use requires a valid license
// key issued by the Licensor. See src/ee/LICENSE-EE.md and LICENSE.md §3.2 / §4.5.
// ─────────────────────────────────────────────────────────────────────────────────────────────
//
// Channel admission, monthly channel run caps, per-channel thread admission, and usage reporting.
//
//  (a) CONVERSATION ADMISSION. For a `conversations` limit of N, the first N distinct conversation
//      ids that receive an AI message in the current UTC month are that month's allowed set. The
//      set is persisted (license_usage.admitted, migration 12), so it survives a restart — without
//      that, every restart would re-open the allowance to whichever conversation spoke first next,
//      which is both wrong and gameable.
//
//  (b) MONTHLY CAP. Engine runs per conversation per UTC month, counted at admission, for every
//      origin except the deployment's own memory reviewer. At 80% the turn carries a one-time
//      warning; at the cap the turn is refused with the upgrade notice and no run starts. A turn
//      that ends before its engine process starts gives its run (and a thread slot it opened)
//      back (`settleLicenseAdmission`); an SSH session into the conversation's container is
//      admitted and counted like a turn; and while a conversation is at its cap the egress proxy
//      refuses to swap the engine logins for its container unless an admitted turn or the
//      memory review is live there (`engineRelayRefusal`).
//
// Nothing here throws into a run. A refusal is a RESULT — a short reply the caller delivers on the
// same path a normal answer takes — never silence and never an error: "silence that looks like
// death is the bug this exists to prevent" (AGENTS.md).
import { randomUUID } from "node:crypto";
import { getDb, metaGet, metaSet } from "../db/index.js";
import { capabilitiesFor } from "../platforms/registry.js";
import { degradeMarkdown } from "../platforms/format/degrade.js";
import { platformOfConversation } from "../platforms/ids.js";
import * as licensePlane from "./license.js";
import { getEffectiveLimits, getLicenseKey, gatewayVersion, hasLicenseKey, installationId, isLicensed, offlineLicense, sha256Hex, utcMonth } from "./license.js";
import { PLATFORM_TIMEOUT_MS, USAGE_REPORT_INTERVAL_MS, platformBaseUrl, signupUrl } from "./tiers.js";

// ── The ledger's clock ────────────────────────────────────────────────────────────────────────
// The month a run is counted in, and the usage report's months, are judged on the license
// plane's effective time: never earlier than a time it has already seen, so setting the system
// clock back cannot open a fresh monthly allowance. license.js owns that clock (`licenseNow`,
// a persisted high-water mark); until it exports one, the ledger's own newest timestamp is the
// mark — every row is written at the effective time, so it only moves forward.
export function licenseNow() {
  if (typeof licensePlane.licenseNow === "function") return licensePlane.licenseNow();
  const now = Date.now();
  let mark = 0;
  try {
    mark = Date.parse(getDb().prepare("SELECT MAX(last_ts) AS ts FROM license_usage").get()?.ts || "") || 0;
  } catch { /* an unreadable ledger has no mark; the clock stands */ }
  return Math.max(now, mark);
}

// The deployment's own memory-review runs are excluded from every count, by both of the ways a
// memory review identifies itself (docs/LICENSE-KEYS.md: "except the deployment's own
// memory-review runs"). Origin is the authority; CG_TOOLSET is the belt to its braces, because the
// reviewer is also the one path that spawns with a narrowed toolset.
export const EXEMPT_ORIGINS = Object.freeze(["memory_review"]);

export function isExemptRun({ origin = "", toolset = process.env.CG_TOOLSET } = {}) {
  return EXEMPT_ORIGINS.includes(String(origin)) || String(toolset || "") === "memory-review";
}

// The fraction of the cap at which a conversation is warned, once per UTC month.
export const WARN_AT = 0.8;

// ── Notice texts ──────────────────────────────────────────────────────────────────────────────
// Short, honest, and always carrying the way out. They are the ONLY thing a refused turn produces,
// so they have to answer "why did nothing happen?" on their own.
export function conversationLimitNotice({ limit, licensed, site = signupUrl() }) {
  if (!licensed) {
    return (
      `This ChannelGate install is limited to ${limit} active channel${limit === 1 ? "" : "s"} without a license key — ` +
      `get a free key at ${site} for up to 10 registered channels and 10 users.`
    );
  }
  return (
    `This ChannelGate license covers ${limit} active channel${limit === 1 ? "" : "s"} per month and this month's ` +
    `allowance is already in use by other channels — raise the limit at ${site}.`
  );
}

export function monthlyCapNotice({ cap, month, licensed, site = signupUrl() }) {
  return (
    `This channel has used all ${cap} AI messages for ${month} (UTC) on this ChannelGate install. ` +
    `The counter resets at the start of the next UTC month` +
    (licensed
      ? ` — an Enterprise License removes the limit: ${site}.`
      : ` — a free key at ${site} allows up to 10 registered channels and 10 users, and an Enterprise License removes these limits.`)
  );
}

export function warningNotice({ used, cap, month }) {
  return (
    `⚠️ _Heads up: this channel has used ${used} of its ${cap} AI messages for ${month} (UTC). ` +
    `At the limit ChannelGate replies with a notice instead of starting a run._`
  );
}

// Degrade a notice for the surface it will be posted on. The notices are deliberately plain, so
// this is mostly a no-op today — it is here so that a future notice with a list or a table cannot
// ship a Slack-shaped string to Google Chat (AGENTS.md: degrade on the way OUT, never teach the
// model a per-surface dialect).
export function degradeNotice(text, conversationId) {
  return degradeMarkdown(text, capabilitiesFor(platformOfConversation(conversationId)));
}

// ── The ledger ────────────────────────────────────────────────────────────────────────────────
function row(month, conversationId) {
  return getDb()
    .prepare("SELECT * FROM license_usage WHERE month = ? AND conversation_id = ?")
    .get(month, conversationId) || null;
}

function admittedCount(month) {
  return Number(getDb().prepare("SELECT COUNT(*) AS n FROM license_usage WHERE month = ? AND admitted = 1").get(month)?.n || 0);
}

function ensureRow(month, conversationId, ts) {
  getDb()
    .prepare("INSERT OR IGNORE INTO license_usage(month, conversation_id, first_ts, last_ts) VALUES(?, ?, ?, ?)")
    .run(month, conversationId, ts, ts);
}

export function threadLimitNotice({ limit, month, site = signupUrl() }) {
  return `This channel has reached its limit of ${limit} active conversation threads for ${month} (UTC). ` +
    `Existing threads remain available; new threads become available next UTC month. An Enterprise License removes this limit: ${site}.`;
}

// Read-only view for the admin card and MCP tool: monthly channel usage, busiest first.
export function conversationUsage({ month = utcMonth(licenseNow()), limit = 20 } = {}) {
  const rows = getDb()
    .prepare(`SELECT conversation_id, runs, admitted, warned, first_ts, last_ts,
      (SELECT COUNT(*) FROM license_thread_usage t WHERE t.month = license_usage.month AND t.channel_id = license_usage.conversation_id) AS active_conversations
      FROM license_usage WHERE month = ? ORDER BY runs DESC, conversation_id ASC LIMIT ?`)
    .all(month, Math.max(1, Math.min(500, Number(limit) || 20)));
  return rows.map((r) => ({
    conversationId: r.conversation_id,
    activeConversations: Number(r.active_conversations) || 0,
    runs: Number(r.runs) || 0,
    admitted: Boolean(r.admitted),
    warned: Boolean(r.warned),
    firstTs: r.first_ts || "",
    lastTs: r.last_ts || "",
  }));
}

export function usageTotals({ month = utcMonth(licenseNow()) } = {}) {
  const r = getDb()
    .prepare("SELECT COUNT(*) AS conversations, COALESCE(SUM(runs),0) AS runs, COALESCE(SUM(admitted),0) AS admitted FROM license_usage WHERE month = ?")
    .get(month);
  const activeConversations = Number(getDb().prepare("SELECT COUNT(*) AS n FROM license_thread_usage WHERE month = ?").get(month).n);
  return { month, activeConversations, conversations: Number(r?.conversations || 0), runs: Number(r?.runs || 0), admitted: Number(r?.admitted || 0) };
}

// Test seam / operator escape hatch: forget a month's ledger.
export function resetLicenseUsage({ month = "" } = {}) {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const table of ["license_usage", "license_thread_usage"]) {
      if (month) db.prepare(`DELETE FROM ${table} WHERE month = ?`).run(month);
      else db.exec(`DELETE FROM ${table}`);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  capMemo.clear();
  if (!month) {
    pendingAdmissions.clear();
    deferredCounts.length = 0;
  }
}

// ── Channel, run, and thread admission gate ─────────────────────────────────────────────────────────────
// Called from the run orchestrator's admission path, before ANY side effect of the turn (folder
// provisioning, session mint, spawn), and when an SSH session attaches. Returns:
//
//   { allowed: true,  warning: "" | "<one-time 80% warning>", admissionId, … }
//   { allowed: false, reason: "conversation_limit" | "monthly_cap", notice: "<what to reply>", … }
//
// The whole read-modify-write runs inside one IMMEDIATE transaction: the daemon and the spawned
// MCP server share this database, and two turns admitted concurrently from the same conversation
// must not both read `runs = 499`.
//
// An admitted run is PENDING until its caller settles it (`settleLicenseAdmission`): it counts for
// good once the engine process (or the SSH session) has started, and is given back when the turn
// ended before that. Pending admissions live in this process only: a daemon that dies with one
// pending keeps it counted, the conservative side.
const pendingAdmissions = new Map(); // admissionId → { month, conversationId, threadKey, newThread, warnedHere, deferred }
const MAX_PENDING_ADMISSIONS = 10_000;

function rememberAdmission(record) {
  const admissionId = randomUUID();
  // A caller that never settles (a crashed path) must not grow this map without bound; the
  // oldest entries simply stay counted.
  if (pendingAdmissions.size >= MAX_PENDING_ADMISSIONS) pendingAdmissions.delete(pendingAdmissions.keys().next().value);
  pendingAdmissions.set(admissionId, record);
  return admissionId;
}

// `warn: false` admits without the one-time 80% warning, for a caller that has nowhere to show it
// (an SSH attach): the warning stays unset, so the next chat turn past 80% carries it.
export function licenseAdmission({ conversationId, threadKey = "", origin = "", now = licenseNow(), toolset = process.env.CG_TOOLSET, warn = true } = {}) {
  const id = String(conversationId || "");
  const thread = String(threadKey ?? "");
  const month = utcMonth(now);
  const limits = getEffectiveLimits(now);
  const licensed = isLicensed(now);
  const base = { allowed: true, warning: "", reason: "", notice: "", month, limits, runs: 0 };

  // The memory reviewer is the deployment talking to itself about a conversation that already
  // happened. It is excluded from the counts, so it is also excluded from the gate.
  if (!id || isExemptRun({ origin, toolset })) return { ...base, exempt: true };

  const ts = new Date(now).toISOString();
  const db = getDb();
  let began = false;
  let flushed = [];
  const commit = () => {
    db.exec("COMMIT");
    began = false;
    settleFlushed(flushed);
    capMemo.delete(id);
  };
  try {
    // Inside the try: a database still busy after busy_timeout fails OPEN, like every other
    // ledger failure below, instead of taking the turn down with SQLITE_BUSY.
    db.exec("BEGIN IMMEDIATE");
    began = true;
    // Runs admitted while the ledger could not be written are counted first, now that it can.
    flushed = applyDeferredCounts(db);
    ensureRow(month, id, ts);
    let r = row(month, id);

    // (a) Conversation admission.
    if (limits.conversations !== null && !r.admitted) {
      const used = admittedCount(month);
      if (used >= limits.conversations) {
        commit();
        return {
          ...base,
          allowed: false,
          reason: "conversation_limit",
          runs: Number(r.runs) || 0,
          notice: degradeNotice(conversationLimitNotice({ limit: limits.conversations, licensed }), id),
        };
      }
      db.prepare("UPDATE license_usage SET admitted = 1, admitted_seq = ? WHERE month = ? AND conversation_id = ?").run(used + 1, month, id);
      r = row(month, id);
    } else if (limits.conversations === null && !r.admitted) {
      // Unlimited: every conversation is in the set, so the flag stays truthful for the UI and for
      // a later downgrade (the month's existing conversations keep their admission).
      db.prepare("UPDATE license_usage SET admitted = 1 WHERE month = ? AND conversation_id = ?").run(month, id);
      r = row(month, id);
    }

    // (b) Monthly cap.
    const cap = limits.messagesPerConversationPerMonth;
    const used = Number(r.runs) || 0;
    if (cap !== null && used >= cap) {
      commit();
      return {
        ...base,
        allowed: false,
        reason: "monthly_cap",
        runs: used,
        notice: degradeNotice(monthlyCapNotice({ cap, month, licensed }), id),
      };
    }

    // A channel's run cap is checked first: a refused run must never claim a thread slot.
    // Missing legacy/direct caller identities share one stable slot, never one slot per run.
    const existingThread = db.prepare("SELECT 1 FROM license_thread_usage WHERE month = ? AND channel_id = ? AND thread_key = ?").get(month, id, thread);
    if (!existingThread) {
      const threadLimit = limits.conversationsPerChannelPerMonth;
      const threads = Number(db.prepare("SELECT COUNT(*) AS n FROM license_thread_usage WHERE month = ? AND channel_id = ?").get(month, id).n);
      if (threadLimit !== null && threads >= threadLimit) {
        commit();
        return { ...base, allowed: false, reason: "channel_conversation_limit", runs: used,
          notice: degradeNotice(threadLimitNotice({ limit: threadLimit, month }), id) };
      }
      // Enterprise admissions are tracked too, so existing threads survive a later downgrade.
      db.prepare("INSERT INTO license_thread_usage(month, channel_id, thread_key, first_ts) VALUES(?, ?, ?, ?)").run(month, id, thread, ts);
    }

    const runs = used + 1;
    db.prepare("UPDATE license_usage SET runs = ?, last_ts = ? WHERE month = ? AND conversation_id = ?").run(runs, ts, month, id);

    let warning = "";
    if (warn !== false && cap !== null && !r.warned && runs >= Math.ceil(cap * WARN_AT)) {
      db.prepare("UPDATE license_usage SET warned = 1 WHERE month = ? AND conversation_id = ?").run(month, id);
      warning = degradeNotice(warningNotice({ used: runs, cap, month }), id);
    }
    commit();
    const admissionId = rememberAdmission({ month, conversationId: id, threadKey: thread, newThread: !existingThread, warnedHere: Boolean(warning), deferred: null });
    return { ...base, runs, warning, admissionId };
  } catch (e) {
    if (began) {
      try { db.exec("ROLLBACK"); } catch { /* transaction already gone */ }
    }
    // A ledger failure must never take a turn down with it: an operator losing a turn to a SQLite
    // hiccup is a worse outcome than a run counted late. The run is admitted, recorded as a
    // `license_ledger_failopen` event, and counted as soon as the database can be written again
    // (deferredCounts below). A deferred count lives in this process: a daemon that stops before
    // the database comes back loses it, which the event row (or the console line) still records.
    return failOpen({ base, month, id, thread, ts, origin, error: e });
  }
}

// ── Settling an admission ─────────────────────────────────────────────────────────────────────
// `engineStarted: true` → the run counts for good. `false` → the turn ended before its engine
// process (or SSH session) started: the run is given back in the same ledger — one decrement,
// never below zero — and the thread slot this admission opened is released, unless another
// admission of the same thread is still pending or has started. Idempotent per admission id: a
// second settle, or one for an id this process never issued, does nothing. The 80% warning rides
// on the answer of the turn that crossed the line, so a refunded turn never showed it: when this
// admission set it, the refund clears it again and the next turn past 80% carries it.
export function settleLicenseAdmission(admissionId, { engineStarted = false } = {}) {
  const record = pendingAdmissions.get(String(admissionId || ""));
  if (!record) return { settled: false, refunded: false };
  pendingAdmissions.delete(String(admissionId));
  if (engineStarted) {
    // A started run holds its thread slot for good: a refund of the admission that opened it must
    // not release it.
    for (const other of pendingAdmissions.values()) {
      if (sameSlot(other, record)) other.newThread = false;
    }
    return { settled: true, refunded: false };
  }
  // Not yet written (the run was admitted while the ledger failed): drop it from the queue.
  if (record.deferred && !record.deferred.flushed) {
    record.deferred.cancelled = true;
    const at = deferredCounts.indexOf(record.deferred);
    if (at >= 0) deferredCounts.splice(at, 1);
    return { settled: true, refunded: true };
  }
  const releaseSlot = record.newThread && ![...pendingAdmissions.values()].some((other) => sameSlot(other, record));
  const db = getDb();
  let began = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    began = true;
    db.prepare("UPDATE license_usage SET runs = MAX(runs - 1, 0) WHERE month = ? AND conversation_id = ?").run(record.month, record.conversationId);
    if (record.warnedHere) {
      db.prepare("UPDATE license_usage SET warned = 0 WHERE month = ? AND conversation_id = ?").run(record.month, record.conversationId);
    }
    if (releaseSlot) {
      db.prepare("DELETE FROM license_thread_usage WHERE month = ? AND channel_id = ? AND thread_key = ?").run(record.month, record.conversationId, record.threadKey);
    }
    db.exec("COMMIT");
    capMemo.delete(record.conversationId);
    return { settled: true, refunded: true, releasedThread: releaseSlot };
  } catch (e) {
    if (began) {
      try { db.exec("ROLLBACK"); } catch { /* transaction already gone */ }
    }
    // A refund that cannot be written leaves the run counted: the conservative side.
    console.warn(`[license] could not give back an unstarted run (it stays counted): ${e?.message || e}`);
    return { settled: true, refunded: false, error: String(e?.message || e) };
  }
}

function sameSlot(a, b) {
  return a.month === b.month && a.conversationId === b.conversationId && a.threadKey === b.threadKey;
}

// ── Runs admitted while the ledger could not be written ───────────────────────────────────────
const deferredCounts = []; // { month, conversationId, threadKey, ts, origin, error, eventWritten, flushed, cancelled }
const MAX_DEFERRED_COUNTS = 10_000;
const DEFERRED_RETRY_MS = 30_000;
let deferredTimer = null;

function failOpen({ base, month, id, thread, ts, origin, error }) {
  const message = String(error?.message || error);
  const entry = { month, conversationId: id, threadKey: thread, ts, origin: String(origin || ""), error: message.slice(0, 300), eventWritten: false, flushed: false, cancelled: false };
  if (deferredCounts.length >= MAX_DEFERRED_COUNTS) deferredCounts.shift();
  deferredCounts.push(entry);
  // Written now unless the database is busy — another write would only wait out busy_timeout a
  // second time inside this turn. Otherwise (or when this insert fails too) the event is written
  // in the transaction that counts the run.
  if (!databaseBusy(error)) entry.eventWritten = writeFailOpenEvent(entry, { counted: false });
  console.warn(`[license] admission ledger failed (allowing the run, to be counted when the database is free): ${message}`);
  scheduleDeferredFlush();
  const admissionId = rememberAdmission({ month, conversationId: id, threadKey: thread, newThread: false, deferred: entry });
  return { ...base, ledgerError: message, admissionId };
}

function databaseBusy(error) {
  return Number(error?.errcode) === 5 || /\b(?:SQLITE_BUSY|database is locked)\b/i.test(String(error?.message || error));
}

function writeFailOpenEvent(entry, { counted }) {
  try {
    getDb()
      .prepare("INSERT INTO events(ts, event, channel, author, slug, data) VALUES(?, 'license_ledger_failopen', ?, '', '', ?)")
      .run(new Date().toISOString(), entry.conversationId, JSON.stringify({ month: entry.month, threadKey: entry.threadKey, origin: entry.origin, error: entry.error, admittedAt: entry.ts, counted }));
    return true;
  } catch {
    return false;
  }
}

// Inside the caller's open transaction. → the entries applied, settled once the caller commits.
function applyDeferredCounts(db) {
  const applied = [];
  for (const entry of deferredCounts) {
    if (entry.flushed || entry.cancelled) continue;
    ensureRow(entry.month, entry.conversationId, entry.ts);
    db.prepare("UPDATE license_usage SET runs = runs + 1, last_ts = MAX(last_ts, ?) WHERE month = ? AND conversation_id = ?").run(entry.ts, entry.month, entry.conversationId);
    db.prepare("INSERT OR IGNORE INTO license_thread_usage(month, channel_id, thread_key, first_ts) VALUES(?, ?, ?, ?)").run(entry.month, entry.conversationId, entry.threadKey, entry.ts);
    if (!entry.eventWritten) writeFailOpenEvent(entry, { counted: true });
    applied.push(entry);
  }
  return applied;
}

function settleFlushed(applied) {
  for (const entry of applied) {
    entry.flushed = true;
    entry.eventWritten = true;
    const at = deferredCounts.indexOf(entry);
    if (at >= 0) deferredCounts.splice(at, 1);
  }
}

// Count the deferred runs now, if the database lets us. → how many were counted.
export function flushDeferredLicenseCounts() {
  if (!deferredCounts.length) return 0;
  const db = getDb();
  let began = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    began = true;
    const applied = applyDeferredCounts(db);
    db.exec("COMMIT");
    began = false;
    settleFlushed(applied);
    for (const entry of applied) capMemo.delete(entry.conversationId);
    return applied.length;
  } catch {
    if (began) {
      try { db.exec("ROLLBACK"); } catch { /* transaction already gone */ }
    }
    return 0;
  }
}

export function deferredLicenseCounts() {
  return deferredCounts.filter((entry) => !entry.flushed && !entry.cancelled).length;
}

function scheduleDeferredFlush(delayMs = DEFERRED_RETRY_MS) {
  if (deferredTimer) return;
  deferredTimer = setTimeout(() => {
    deferredTimer = null;
    flushDeferredLicenseCounts();
    if (deferredLicenseCounts()) scheduleDeferredFlush(delayMs);
  }, delayMs);
  deferredTimer.unref?.();
}

// ── Engine logins inside a conversation at its cap ────────────────────────────────────────────
// The egress proxy asks this before it swaps an engine login relay (the Claude and Codex
// sign-ins and the provider API-key relays) into a request from a conversation's container.
// A gateway turn is admitted before it starts, but engine work the gateway does not start — a
// nested `claude`/`codex` in an SSH session or a background shell job — is not; so while the
// conversation has used its monthly allowance, the relay swaps only while an admitted turn or the
// memory review (exempt) is live there. → "" (swap) | "monthly-cap-reached".
// `meteredWorkLive` is the caller's liveness fact, asked first because it costs nothing.
// Individual nested engine calls are not counted: the proxy cannot tell where one starts.
const CAP_MEMO_MS = 5_000;
const capMemo = new Map(); // conversationId → { at, reached }

export function engineRelayRefusal(conversationId, { meteredWorkLive = false, now = licenseNow() } = {}) {
  const id = String(conversationId || "");
  if (!id || meteredWorkLive) return "";
  return monthlyCapReached(id, { now }) ? "monthly-cap-reached" : "";
}

export function monthlyCapReached(conversationId, { now = licenseNow() } = {}) {
  const id = String(conversationId || "");
  if (!id) return false;
  const memo = capMemo.get(id);
  if (memo && Math.abs(now - memo.at) < CAP_MEMO_MS) return memo.reached;
  let reached = false;
  try {
    const cap = getEffectiveLimits(now).messagesPerConversationPerMonth;
    if (cap !== null) reached = (Number(row(utcMonth(now), id)?.runs) || 0) >= cap;
  } catch {
    // An unreadable ledger fails open here as it does at admission.
    reached = false;
  }
  if (capMemo.size > 1024) capMemo.clear();
  capMemo.set(id, { at: now, reached });
  return reached;
}

// ── Usage report ──────────────────────────────────────────────────────────────────────────────
// EXACTLY what leaves the install (docs/PRIVACY-AND-DATA-FLOW.md): the installation id, the SHA-256
// of the key, the version, the UTC month, and per-conversation SHA-256 hashes with counts. No
// message content, no user ids, no channel names, no tokens, no file names. Built as a pure
// function so a test can assert the shape without a network.
export function buildUsageReport({ month = utcMonth(licenseNow()), limit = 1000 } = {}) {
  const key = getLicenseKey();
  const rows = getDb()
    .prepare("SELECT conversation_id, runs FROM license_usage WHERE month = ? AND runs > 0 ORDER BY conversation_id ASC LIMIT ?")
    .all(month, Math.max(1, Number(limit) || 1000));
  return {
    installationId: installationId(),
    keyHash: key ? sha256Hex(key) : "",
    version: gatewayVersion(),
    month,
    conversations: rows.map((r) => ({ hash: sha256Hex(r.conversation_id), count: Number(r.runs) || 0 })),
  };
}

// Fire-and-forget: at boot, daily and at shutdown. Never blocks a turn, never throws, and a platform
// that is down simply means this month's counts are reported on the next attempt. The outcome is
// recorded (`usageReportStatus`) so an operator can see when reports stopped reaching the platform.
export async function reportUsage({ fetchImpl = globalThis.fetch, month = utcMonth(licenseNow()), timeoutMs = PLATFORM_TIMEOUT_MS } = {}) {
  if (!hasLicenseKey()) return { sent: false, reason: "no_key" };
  // An air-gapped install runs on a signed offline payload precisely because it cannot reach the
  // platform. Reporting into a black hole every day would be noise, not telemetry.
  if (offlineLicense()) return { sent: false, reason: "offline" };
  let payload;
  try {
    payload = buildUsageReport({ month });
  } catch (e) {
    return recordReport(month, { sent: false, reason: String(e?.message || e) });
  }
  if (!payload.conversations.length) return recordReport(month, { sent: false, reason: "nothing to report" });
  try {
    const res = await fetchImpl(`${platformBaseUrl()}/v1/usage/report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return recordReport(month, { sent: res.status === 204, status: res.status, payload });
  } catch (e) {
    return recordReport(month, { sent: false, reason: String(e?.message || e), payload });
  }
}

// ── Report bookkeeping (_meta) ────────────────────────────────────────────────────────────────
// license_usage_report: { lastSentAt, lastSentMonth, lastAttemptAt, lastAttemptMonth, lastOutcome,
//   lastError, firstAttemptAt } — ISO times. license_usage_final_month: the newest CLOSED month
// whose counts were reported after it ended, so the runs after a month's last daily report are
// sent once the month changes.
const META_REPORT = "license_usage_report";
const META_FINAL_MONTH = "license_usage_final_month";
export const USAGE_REPORT_STALE_MS = 3 * 24 * 60 * 60 * 1000;

function readReportMeta() {
  try {
    const parsed = JSON.parse(metaGet(META_REPORT) || "null");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function recordReport(month, result) {
  try {
    const at = new Date(licenseNow()).toISOString();
    const prior = readReportMeta();
    // "Nothing to report" is a report that is up to date: there were no runs to send.
    const ok = result.sent || result.reason === "nothing to report";
    const next = {
      ...prior,
      firstAttemptAt: prior.firstAttemptAt || at,
      lastAttemptAt: at,
      lastAttemptMonth: month,
      lastOutcome: result.sent ? "sent" : ok ? "nothing to report" : "failed",
      lastError: ok ? "" : String(result.reason || (result.status ? `HTTP ${result.status}` : "failed")).slice(0, 200),
    };
    if (ok) Object.assign(next, { lastSentAt: at, lastSentMonth: month });
    metaSet(META_REPORT, JSON.stringify(next));
  } catch { /* bookkeeping must never turn a report into an exception */ }
  return result;
}

// What the admin License card and get_license_status show about the usage report.
// → { applies, lastSentAt, lastSentMonth, lastAttemptAt, lastOutcome, lastError, finalMonth, stale, warning }
export function usageReportStatus({ now = licenseNow() } = {}) {
  const meta = readReportMeta();
  const facts = {
    lastSentAt: meta.lastSentAt || "",
    lastSentMonth: meta.lastSentMonth || "",
    lastAttemptAt: meta.lastAttemptAt || "",
    lastOutcome: meta.lastOutcome || "",
    lastError: meta.lastError || "",
    finalMonth: (() => { try { return metaGet(META_FINAL_MONTH) || ""; } catch { return ""; } })(),
  };
  let applies = false;
  try { applies = hasLicenseKey() && !offlineLicense(); } catch { applies = false; }
  if (!applies) return { applies, ...facts, stale: false, warning: "" };
  // Stale when the last report that reached the platform is older than three days — or, when none
  // ever did, the first attempt is.
  const since = Date.parse(facts.lastSentAt || meta.firstAttemptAt || "") || 0;
  const stale = since > 0 && now - since > USAGE_REPORT_STALE_MS;
  const warning = !stale ? "" : facts.lastSentAt
    ? `No usage report has reached the licensing platform since ${facts.lastSentAt}${facts.lastError ? ` (last error: ${facts.lastError})` : ""}. Check that this server can reach ${platformBaseUrl()}.`
    : `No usage report has reached the licensing platform yet${facts.lastError ? ` (last error: ${facts.lastError})` : ""}. Check that this server can reach ${platformBaseUrl()}.`;
  return { applies, ...facts, stale, warning };
}

function previousUtcMonth(at) {
  const d = new Date(at);
  return utcMonth(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - 1);
}

// One reporting tick: the previous month first, when it has not been reported since it ended,
// then the current month. A failed report is simply tried again on the next tick.
export async function reportDueUsage({ fetchImpl = globalThis.fetch, now = licenseNow(), timeoutMs = PLATFORM_TIMEOUT_MS } = {}) {
  const results = [];
  const previous = previousUtcMonth(now);
  let finalMonth = "";
  try { finalMonth = metaGet(META_FINAL_MONTH) || ""; } catch { finalMonth = ""; }
  if (finalMonth < previous) {
    const result = await reportUsage({ fetchImpl, month: previous, timeoutMs });
    if (result.sent || result.reason === "nothing to report") {
      try { metaSet(META_FINAL_MONTH, previous); } catch { /* retried on the next tick */ }
    }
    results.push({ month: previous, ...result });
  }
  results.push({ month: utcMonth(now), ...(await reportUsage({ fetchImpl, month: utcMonth(now), timeoutMs })) });
  return results;
}

let reportTimer = null;
let bootReportTimer = null;
export const BOOT_REPORT_DELAY_MS = 15_000;

export function startUsageReporting({ fetchImpl = globalThis.fetch, intervalMs = USAGE_REPORT_INTERVAL_MS, bootDelayMs = BOOT_REPORT_DELAY_MS } = {}) {
  stopUsageReporting();
  const tick = () => {
    reportDueUsage({ fetchImpl }).catch(() => { /* fire-and-forget by contract */ });
  };
  // One report shortly after boot, so a restart neither waits a day for the next one nor loses
  // the end of a month it was down across.
  bootReportTimer = setTimeout(tick, Math.max(0, Number(bootDelayMs) || 0));
  bootReportTimer.unref?.();
  reportTimer = setInterval(tick, intervalMs);
  reportTimer.unref?.();
  return () => stopUsageReporting();
}

export function stopUsageReporting() {
  if (reportTimer) clearInterval(reportTimer);
  if (bootReportTimer) clearTimeout(bootReportTimer);
  reportTimer = null;
  bootReportTimer = null;
}
