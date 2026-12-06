// What the product license counts (src/ee/limits.js), beyond the admission itself:
//   - a turn that ends before its engine process starts gives its run and its new thread slot back;
//   - a ledger that cannot be written admits the turn, records `license_ledger_failopen`, and counts
//     the run once the database is free again — a busy lock no longer fails the turn;
//   - an SSH session is admitted and counted like a turn;
//   - while a conversation is at its monthly cap the egress proxy refuses to swap the engine logins
//     for its container unless an admitted turn or the memory review is live there;
//   - the usage report sends the previous month after it ends, at boot and on every tick, and
//     records when a report last reached the platform.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ensureTestEnv, testLicenseEnv, clearTestLicense } from "./helpers.js";

ensureTestEnv();
const limits = await import("../src/ee/limits.js");
const { licenseAdmission, settleLicenseAdmission, resetLicenseUsage, conversationUsage, usageTotals, flushDeferredLicenseCounts,
  deferredLicenseCounts, engineRelayRefusal, monthlyCapReached, reportDueUsage, usageReportStatus, startUsageReporting,
  stopUsageReporting, licenseNow, USAGE_REPORT_STALE_MS } = limits;
const { utcMonth, resetLicenseClock } = await import("../src/ee/license.js");
const { getDb, metaGet, metaSet } = await import("../src/db/index.js");
const { dbFile } = await import("../src/config/paths.js");
const { saveSettings } = await import("../src/config/settings.js");
const { admitSshSession } = await import("../src/gateway/ssh-session.js");
const { renderLicenseStatus } = await import("../src/mcp/tools/license.js");
const { getLicenseStatus } = await import("../src/ee/license.js");
const service = await import("../src/gateway/egress/service.js");
const liveness = await import("../src/gateway/egress/liveness.js");
const { PERPLEXITY_RELAY_SECRET_NAME } = await import("../src/gateway/perplexity-research-contract.js");
const { runPreAttemptStages, admitProductLicense, refuse } = await import("../src/gateway/run-stages/index.ts");

function free(extra = {}) {
  resetLicenseUsage();
  testLicenseEnv({ tier: "free", limits: { conversations: null, messagesPerConversationPerMonth: 500, ...extra } });
}

const runsOf = (id) => conversationUsage({ limit: 500 }).find((r) => r.conversationId === id)?.runs ?? 0;
const threadsOf = (id) => conversationUsage({ limit: 500 }).find((r) => r.conversationId === id)?.activeConversations ?? 0;
const setRuns = (id, runs) => getDb().prepare("UPDATE license_usage SET runs = ? WHERE month = ? AND conversation_id = ?").run(runs, utcMonth(licenseNow()), id);
const failopenEvents = () => getDb().prepare("SELECT channel, data FROM events WHERE event = 'license_ledger_failopen' ORDER BY id").all()
  .map((r) => ({ channel: r.channel, ...JSON.parse(r.data) }));

// ── Refund of a turn whose engine never started ───────────────────────────────────────────────

test("a run settled as not started is given back with the thread slot it opened; once only, never below zero", () => {
  free();
  const admitted = licenseAdmission({ conversationId: "C_REFUND", threadKey: "t1", origin: "slack_foreground" });
  assert.equal(admitted.allowed, true);
  assert.ok(admitted.admissionId);
  assert.equal(runsOf("C_REFUND"), 1);
  assert.equal(threadsOf("C_REFUND"), 1);

  assert.deepEqual(settleLicenseAdmission(admitted.admissionId, { engineStarted: false }), { settled: true, refunded: true, releasedThread: true });
  assert.equal(runsOf("C_REFUND"), 0);
  assert.equal(threadsOf("C_REFUND"), 0);
  // Idempotent per admission id: a second settle does nothing.
  assert.deepEqual(settleLicenseAdmission(admitted.admissionId, { engineStarted: false }), { settled: false, refunded: false });
  assert.equal(runsOf("C_REFUND"), 0);

  // Never below zero, even when the ledger was reset underneath a pending admission.
  const again = licenseAdmission({ conversationId: "C_REFUND", threadKey: "t1", origin: "slack_foreground" });
  setRuns("C_REFUND", 0);
  settleLicenseAdmission(again.admissionId, { engineStarted: false });
  assert.equal(runsOf("C_REFUND"), 0);
});

test("a started run counts for good, and an existing thread is never released by a refund", () => {
  free();
  const first = licenseAdmission({ conversationId: "C_KEEP", threadKey: "t1" });
  assert.deepEqual(settleLicenseAdmission(first.admissionId, { engineStarted: true }), { settled: true, refunded: false });
  assert.equal(runsOf("C_KEEP"), 1);
  // A second turn in the same thread that fails before its engine starts: its run comes back, the
  // thread (opened by the started turn) stays.
  const second = licenseAdmission({ conversationId: "C_KEEP", threadKey: "t1" });
  settleLicenseAdmission(second.admissionId, { engineStarted: false });
  assert.equal(runsOf("C_KEEP"), 1);
  assert.equal(threadsOf("C_KEEP"), 1);
});

test("two turns racing into a new thread: the one that opened it failing does not release a slot the other one uses", () => {
  free();
  const opener = licenseAdmission({ conversationId: "C_RACE", threadKey: "new" });
  const follower = licenseAdmission({ conversationId: "C_RACE", threadKey: "new" });
  // The opener fails while the follower is still pending: slot kept.
  settleLicenseAdmission(opener.admissionId, { engineStarted: false });
  assert.equal(threadsOf("C_RACE"), 1);
  settleLicenseAdmission(follower.admissionId, { engineStarted: true });
  assert.equal(runsOf("C_RACE"), 1);
  assert.equal(threadsOf("C_RACE"), 1);

  // The follower starts first: the opener's later refund keeps the slot too.
  const a = licenseAdmission({ conversationId: "C_RACE", threadKey: "newer" });
  const b = licenseAdmission({ conversationId: "C_RACE", threadKey: "newer" });
  settleLicenseAdmission(b.admissionId, { engineStarted: true });
  settleLicenseAdmission(a.admissionId, { engineStarted: false });
  assert.equal(threadsOf("C_RACE"), 2);
  assert.equal(runsOf("C_RACE"), 2);
});

test("a stage after the license that refuses or throws gives the run back; one before it never touches the ledger", async () => {
  free();
  const start = { channelId: "C_STAGE", authorId: "U1", threadKey: "s1", admissionThreadKey: "s1", origin: "slack_foreground", entry: { slug: "c-stage" }, engine: "claude" };
  const throwing = async () => { throw new Error("the runtime could not be prepared"); };
  await assert.rejects(runPreAttemptStages([admitProductLicense, throwing], start), /could not be prepared/);
  assert.equal(runsOf("C_STAGE"), 0);
  assert.equal(threadsOf("C_STAGE"), 0);

  const refusing = async () => refuse({ content: "no folder" });
  const refused = await runPreAttemptStages([admitProductLicense, refusing], start);
  assert.equal(refused.refused.content, "no folder");
  assert.equal(runsOf("C_STAGE"), 0);

  // Refused before the admission: nothing was admitted, nothing changes.
  await assert.rejects(runPreAttemptStages([throwing, admitProductLicense], start), /could not be prepared/);
  assert.equal(runsOf("C_STAGE"), 0);

  // All stages passed: the admission is pending until the turn settles it, and counted meanwhile.
  const passed = await runPreAttemptStages([admitProductLicense], start);
  assert.ok(passed.context);
  assert.equal(runsOf("C_STAGE"), 1);
});

test("a refunded turn that crossed 80% gives the warning back, so the next turn past 80% carries it", () => {
  free({ messagesPerConversationPerMonth: 10 });
  for (let i = 0; i < 7; i++) assert.equal(licenseAdmission({ conversationId: "C_WARN_REFUND", threadKey: "t" }).warning, "");
  const crossing = licenseAdmission({ conversationId: "C_WARN_REFUND", threadKey: "t" });
  assert.equal(crossing.runs, 8);
  assert.match(crossing.warning, /8 of its 10/);
  settleLicenseAdmission(crossing.admissionId, { engineStarted: false });
  assert.equal(runsOf("C_WARN_REFUND"), 7);
  const next = licenseAdmission({ conversationId: "C_WARN_REFUND", threadKey: "t" });
  assert.equal(next.runs, 8);
  assert.match(next.warning, /8 of its 10/, "the warning the refunded turn never showed comes with the next one");
  settleLicenseAdmission(next.admissionId, { engineStarted: true });
  assert.equal(licenseAdmission({ conversationId: "C_WARN_REFUND", threadKey: "t" }).warning, "", "still once per month");

  // A refund of a turn that did not set the warning leaves it set.
  const plain = licenseAdmission({ conversationId: "C_WARN_REFUND", threadKey: "t" });
  settleLicenseAdmission(plain.admissionId, { engineStarted: false });
  assert.equal(licenseAdmission({ conversationId: "C_WARN_REFUND", threadKey: "t" }).warning, "");
});

// ── The ledger's fail-open path ───────────────────────────────────────────────────────────────

test("a database still busy after busy_timeout admits the turn, records it, and counts it once the lock is gone", () => {
  free();
  const db = getDb();
  db.exec("PRAGMA busy_timeout = 20");
  const other = new DatabaseSync(dbFile());
  try {
    other.exec("BEGIN IMMEDIATE");
    const admitted = licenseAdmission({ conversationId: "C_BUSY", threadKey: "b1", origin: "slack_foreground" });
    assert.equal(admitted.allowed, true, "a busy lock never takes the turn down");
    assert.match(admitted.ledgerError, /locked|busy/i);
    assert.equal(deferredLicenseCounts(), 1);
    assert.equal(flushDeferredLicenseCounts(), 0, "still busy: nothing counted yet");
    other.exec("COMMIT");

    assert.equal(runsOf("C_BUSY"), 0);
    assert.equal(flushDeferredLicenseCounts(), 1);
    assert.equal(deferredLicenseCounts(), 0);
    assert.equal(runsOf("C_BUSY"), 1);
    assert.equal(threadsOf("C_BUSY"), 1);
    const events = failopenEvents().filter((e) => e.channel === "C_BUSY");
    assert.equal(events.length, 1, "one typed event, written in the transaction that counted the run");
    assert.equal(events[0].counted, true);
    assert.equal(events[0].origin, "slack_foreground");

    // The next admission counts a deferred run first, in its own transaction.
    other.exec("BEGIN IMMEDIATE");
    licenseAdmission({ conversationId: "C_BUSY", threadKey: "b1" });
    other.exec("COMMIT");
    const next = licenseAdmission({ conversationId: "C_BUSY", threadKey: "b1" });
    assert.equal(next.runs, 3);
    assert.equal(deferredLicenseCounts(), 0);
  } finally {
    try { other.exec("ROLLBACK"); } catch { /* committed */ }
    other.close();
    db.exec("PRAGMA busy_timeout = 5000");
  }
});

test("a ledger error inside the transaction fails open with an event at once; a refunded deferred run is never counted", () => {
  free();
  const db = getDb();
  licenseAdmission({ conversationId: "C_BROKEN", threadKey: "x" });
  db.exec("ALTER TABLE license_thread_usage RENAME TO license_thread_usage_away");
  let admitted;
  try {
    admitted = licenseAdmission({ conversationId: "C_BROKEN", threadKey: "y", origin: "schedule" });
    assert.equal(admitted.allowed, true);
    assert.ok(admitted.ledgerError);
    const events = failopenEvents().filter((e) => e.channel === "C_BROKEN");
    assert.equal(events.length, 1, "not a busy database: the event is written immediately");
    assert.equal(events[0].counted, false);
    const refunded = licenseAdmission({ conversationId: "C_BROKEN", threadKey: "z" });
    assert.equal(deferredLicenseCounts(), 2);
    assert.deepEqual(settleLicenseAdmission(refunded.admissionId, { engineStarted: false }), { settled: true, refunded: true });
    assert.equal(deferredLicenseCounts(), 1, "a turn that never started is dropped from the queue");
  } finally {
    db.exec("ALTER TABLE license_thread_usage_away RENAME TO license_thread_usage");
  }
  assert.equal(failopenEvents().filter((e) => e.channel === "C_BROKEN").length, 2, "one event per fail-open");
  assert.equal(flushDeferredLicenseCounts(), 1);
  assert.equal(runsOf("C_BROKEN"), 2);
  assert.equal(failopenEvents().filter((e) => e.channel === "C_BROKEN").length, 2, "no second event for a run already recorded");
  settleLicenseAdmission(admitted.admissionId, { engineStarted: true });
  assert.equal(runsOf("C_BROKEN"), 2);
});

// ── SSH sessions ──────────────────────────────────────────────────────────────────────────────

test("an SSH session is admitted and counted like a turn, and refused with the cap notice at the cap", () => {
  free();
  const session = admitSshSession({ channelId: "C_SSH", userId: "U_DEV" });
  assert.equal(session.allowed, true);
  assert.equal(runsOf("C_SSH"), 1);
  session.settle(true);
  session.settle(false);
  assert.equal(runsOf("C_SSH"), 1, "a started session stays counted; settle is once only");

  const failed = admitSshSession({ channelId: "C_SSH", userId: "U_DEV" });
  failed.settle(false);
  assert.equal(runsOf("C_SSH"), 1, "a session that never attached gives its run back");

  setRuns("C_SSH", 500);
  const capped = admitSshSession({ channelId: "C_SSH", userId: "U_DEV" });
  assert.equal(capped.allowed, false);
  assert.equal(capped.reason, "monthly_cap");
  assert.match(capped.notice, /used all 500 AI messages/);
  capped.settle(true);
  assert.equal(runsOf("C_SSH"), 500);
});

test("an SSH session never uses up the 80% warning the conversation's chat turns are owed", () => {
  free({ messagesPerConversationPerMonth: 10 });
  for (let i = 0; i < 7; i++) licenseAdmission({ conversationId: "C_SSH_WARN", threadKey: "t" });
  const session = admitSshSession({ channelId: "C_SSH_WARN", userId: "U_DEV" });
  assert.equal(session.allowed, true);
  assert.equal(session.runs, 8);
  session.settle(true);
  assert.equal(conversationUsage({ limit: 500 }).find((r) => r.conversationId === "C_SSH_WARN").warned, false);
  const next = licenseAdmission({ conversationId: "C_SSH_WARN", threadKey: "t" });
  assert.equal(next.runs, 9);
  assert.match(next.warning, /9 of its 10/, "the next chat turn past 80% carries the warning");
});

// ── The engine relay over the cap ─────────────────────────────────────────────────────────────

test("at the monthly cap an engine relay is refused unless an admitted turn or the memory review is live", () => {
  free();
  licenseAdmission({ conversationId: "C_CAP", threadKey: "t" });
  const now = licenseNow();
  assert.equal(engineRelayRefusal("C_CAP", { now }), "", "under the cap nothing changes");
  setRuns("C_CAP", 500);
  assert.equal(monthlyCapReached("C_CAP", { now }), false, "memoized for a few seconds");
  assert.equal(monthlyCapReached("C_CAP", { now: now + 6_000 }), true);
  assert.equal(engineRelayRefusal("C_CAP", { now: now + 6_000 }), "monthly-cap-reached");
  assert.equal(engineRelayRefusal("C_CAP", { now: now + 6_000, meteredWorkLive: true }), "");
  testLicenseEnv({ tier: "enterprise", limits: { conversations: null, messagesPerConversationPerMonth: null } });
  assert.equal(engineRelayRefusal("C_CAP", { now: now + 12_000 }), "", "no cap, no refusal");
});

test("the egress swap gate: relays pause at the cap beside a shell job or SSH session, never beside a turn or a review", () => {
  free();
  liveness.__resetLiveness();
  const ctx = { channelId: "C_GATE", slug: "c-gate" };
  const relay = { scope: "relay", channelId: "C_GATE", secretName: "CLAUDE_CODE_OAUTH_TOKEN" };
  const channelSecret = { scope: "channel", channelId: "C_GATE", secretName: "GITHUB_TOKEN" };
  const research = { scope: "relay", channelId: "C_GATE", secretName: PERPLEXITY_RELAY_SECRET_NAME };
  licenseAdmission({ conversationId: "C_GATE", threadKey: "t" });
  try {
    const job = liveness.markLive({ channelId: "C_GATE", ownerId: "U1", kind: "job", id: "j1" });
    assert.deepEqual(service.canUseGrant(relay, ctx), { ok: true }, "under the cap a job keeps the relay");
    setRuns("C_GATE", 500);
    resetCapMemo();
    assert.deepEqual(service.canUseGrant(relay, ctx), { ok: false, reason: "monthly-cap-reached" });
    assert.deepEqual(service.canUseGrant(channelSecret, ctx), { ok: true }, "only engine logins are metered");
    assert.deepEqual(service.canUseGrant(research, ctx), { ok: true }, "the research session token is not an engine login");
    assert.deepEqual(service.canUseGrant({ scope: "relay", channelId: "C_GATE", secretName: "CG_FUTURE_ENGINE_RELAY" }, ctx),
      { ok: false, reason: "monthly-cap-reached" }, "any other relay name counts as an engine login");
    const turn = liveness.markLive({ channelId: "C_GATE", ownerId: "U1", kind: "turn", id: "t" });
    assert.deepEqual(service.canUseGrant(relay, ctx), { ok: true }, "the turn that reached the cap still runs");
    turn();
    const review = liveness.markLive({ channelId: "C_GATE", onBehalfOf: "U1", kind: "review", id: "r" });
    assert.deepEqual(service.canUseGrant(relay, ctx), { ok: true }, "the memory review stays exempt");
    review();
    job();
    liveness.__setSshSessionSource(() => [{ channelId: "C_GATE", userId: "U_DEV" }]);
    assert.deepEqual(service.canUseGrant(relay, ctx), { ok: false, reason: "monthly-cap-reached" }, "an SSH session alone");
  } finally {
    liveness.__resetLiveness();
  }
});

function resetCapMemo() {
  // The memo is keyed by time: a read far enough ahead re-reads the ledger.
  monthlyCapReached("C_GATE", { now: licenseNow() + 60_000 });
}

// ── Usage report ──────────────────────────────────────────────────────────────────────────────

function reporting() {
  resetLicenseUsage();
  clearTestLicense();
  saveSettings({ licenseKey: "cg_test_metering_key_1234" });
  metaSet("license_usage_report", "");
  metaSet("license_usage_final_month", "");
}

function fakePlatform(status = 204) {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    if (status instanceof Error) throw status;
    return { status };
  };
  return { sent, fetchImpl };
}

test("a tick reports the previous month once after it ended, then the current month; a failure is retried next tick", async () => {
  reporting();
  try {
    const now = licenseNow();
    const current = utcMonth(now);
    const d = new Date(now);
    const previousAt = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - 60_000;
    const previous = utcMonth(previousAt);
    licenseAdmission({ conversationId: "C_LAST_HOURS", threadKey: "t", now: previousAt });
    licenseAdmission({ conversationId: "C_NOW", threadKey: "t", now });

    const down = fakePlatform(new Error("ECONNREFUSED"));
    await reportDueUsage({ fetchImpl: down.fetchImpl, now });
    assert.deepEqual(down.sent.map((s) => s.body.month), [previous, current]);
    assert.equal(metaGet("license_usage_final_month") || "", "", "a failed report is not final");
    assert.equal(usageReportStatus({ now }).lastOutcome, "failed");

    const up = fakePlatform(204);
    await reportDueUsage({ fetchImpl: up.fetchImpl, now });
    assert.deepEqual(up.sent.map((s) => s.body.month), [previous, current]);
    // The report's content is unchanged: hashes and counts only.
    assert.deepEqual(Object.keys(up.sent[0].body).sort(), ["conversations", "installationId", "keyHash", "month", "version"]);
    assert.equal(up.sent[0].body.conversations[0].count, 1);
    assert.equal(metaGet("license_usage_final_month"), previous);

    const later = fakePlatform(204);
    await reportDueUsage({ fetchImpl: later.fetchImpl, now });
    assert.deepEqual(later.sent.map((s) => s.body.month), [current], "the closed month is reported once");
    const status = usageReportStatus({ now });
    assert.equal(status.applies, true);
    assert.equal(status.lastSentMonth, current);
    assert.equal(status.stale, false);
    assert.equal(status.warning, "");
  } finally {
    saveSettings({ licenseKey: "" });
  }
});

test("the report status warns when no report reached the platform for more than three days", async () => {
  reporting();
  try {
    const now = licenseNow();
    licenseAdmission({ conversationId: "C_STALE", threadKey: "t", now });
    await reportDueUsage({ fetchImpl: fakePlatform(204).fetchImpl, now });
    assert.equal(usageReportStatus({ now: now + USAGE_REPORT_STALE_MS - 60_000 }).stale, false);
    const stale = usageReportStatus({ now: now + USAGE_REPORT_STALE_MS + 60_000 });
    assert.equal(stale.stale, true);
    assert.match(stale.warning, /No usage report has reached the licensing platform since/);

    // Never sent: the first attempt is the reference.
    metaSet("license_usage_report", "");
    await reportDueUsage({ fetchImpl: fakePlatform(500).fetchImpl, now });
    const never = usageReportStatus({ now: now + USAGE_REPORT_STALE_MS + 60_000 });
    assert.equal(never.stale, true);
    assert.match(never.warning, /yet \(last error: HTTP 500\)/);

    // Without a key (or offline) there is nothing to report and nothing to warn about.
    saveSettings({ licenseKey: "" });
    assert.deepEqual([usageReportStatus({ now: now + 10 * USAGE_REPORT_STALE_MS }).applies, usageReportStatus({ now: now + 10 * USAGE_REPORT_STALE_MS }).warning], [false, ""]);
  } finally {
    saveSettings({ licenseKey: "" });
  }
});

test("gateway_license status names the last usage report and carries the stale warning", async () => {
  reporting();
  try {
    const now = licenseNow();
    licenseAdmission({ conversationId: "C_TOOL", threadKey: "t", now });
    await reportDueUsage({ fetchImpl: fakePlatform(204).fetchImpl, now });
    const fresh = renderLicenseStatus(getLicenseStatus(), usageTotals(), usageReportStatus({ now }));
    assert.match(fresh, /• last usage report: \S+ \(\d{4}-\d{2}\)/);
    assert.doesNotMatch(fresh, /⚠️ No usage report/);
    const stale = renderLicenseStatus(getLicenseStatus(), usageTotals(), usageReportStatus({ now: now + USAGE_REPORT_STALE_MS + 60_000 }));
    assert.match(stale, /• ⚠️ No usage report has reached the licensing platform since/);
  } finally {
    saveSettings({ licenseKey: "" });
  }
});

test("reporting starts with a report shortly after boot", async () => {
  reporting();
  try {
    licenseAdmission({ conversationId: "C_BOOT", threadKey: "t" });
    const platform = fakePlatform(204);
    startUsageReporting({ fetchImpl: platform.fetchImpl, bootDelayMs: 0, intervalMs: 60 * 60 * 1000 });
    for (let i = 0; i < 50 && !platform.sent.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(platform.sent.length >= 1, "a report went out without waiting a day");
  } finally {
    stopUsageReporting();
    saveSettings({ licenseKey: "" });
  }
});

// ── The ledger's clock ────────────────────────────────────────────────────────────────────────

test("a clock set back does not open a fresh monthly allowance", () => {
  free();
  // The licence plane has already seen a time in the next month (its persisted high-water mark,
  // as after the system clock was there or a signed platform answer said so); the system clock
  // now reads earlier. The ledger keeps counting in the later month.
  const nextMonth = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 2);
  const saved = metaGet("license_clock_high_water");
  metaSet("license_clock_high_water", String(nextMonth));
  try {
    assert.ok(licenseNow() >= nextMonth);
    licenseAdmission({ conversationId: "C_CLOCK", threadKey: "t" });
    const admitted = licenseAdmission({ conversationId: "C_CLOCK", threadKey: "t" });
    assert.equal(admitted.month, utcMonth(nextMonth));
    assert.equal(admitted.runs, 2);
    assert.equal(usageTotals().month, utcMonth(nextMonth));
  } finally {
    metaSet("license_clock_high_water", saved || "");
    resetLicenseClock();
    resetLicenseUsage();
  }
});
