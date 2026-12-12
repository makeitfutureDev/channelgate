// Requests a restart interrupted: the ones a person sent into a conversation (from a voice call
// or their direct message) on a chat system other than the default one.
//
// The default chat system replays these with the rest of its own turns
// (../slack/run-recovery.ts), which needs its client. Everywhere else an ordinary typed turn is resumed by the durable inbox
// (../platforms/durable-inbox.js), but a delegated request has no inbound message to replay: its
// only record is the row its reservation wrote. This module owns those rows.
//
// The rules are the ones the default chat system applies:
//  - a request that had not started is run once, as the account it was accepted for, after that
//    account's access to the thread is checked again;
//  - a request that had already started is never run twice: the thread is told the outcome is
//    unknown;
//  - an answer that was already saved is delivered by the saved-answer recovery, not here;
//  - a chat system that is not connected yet is waited for, never skipped;
//  - access that cannot be checked, or a recovery step that fails, is tried again a bounded
//    number of times and then ended with a message, never left without a word.
import { getUser } from "../config/store.js";
import { getDb } from "../db/index.js";
import { conversationSurface, type SurfaceConnection } from "../platforms/conversation-surface.ts";
import { platformOfConversation } from "../platforms/ids.js";
import { postNotice } from "../platforms/notify.js";
import { DEFAULT_PLATFORM } from "../platforms/registry.js";
import { logEvent } from "../util/logger.js";
import { finishActiveRun } from "./active-runs.js";
import { conversationService, type ConversationService, type Person } from "./conversations.ts";
import { canResumeDelegated, delegatedKind, isDelegatedOrigin, reportDelegatedResult, resumeDelegatedTurn, type DelegatedRequest } from "./delegated-turn.ts";
import { isForceStopping } from "./shutdown.js";
import { runQueue } from "./thread-turn-owner.ts";
import { hasSavedTurnAnswer } from "./turn-answer.ts";

type Stale = DelegatedRequest & { voiceExecutionStarted?: boolean; replySaved?: boolean; startedAt?: string | number };
// How often one request is tried again after its chat system connected: with the default 30 s
// between passes, about ten minutes of a roster that cannot be read.
const MAX_ATTEMPTS = 20;
const clean = (value: unknown, max: number) => String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim().slice(0, max);

/** True for a delegated request whose conversation is not on the default chat system. */
export function isForeignDelegatedRun(rec: { origin?: unknown; channelId?: unknown } | null | undefined) {
  return Boolean(rec?.channelId) && isDelegatedOrigin(rec?.origin) && platformOfConversation(String(rec!.channelId)) !== DEFAULT_PLATFORM;
}

// Call ONCE at boot, before any chat system connects: every row present now belongs to the
// previous instance. Rows stay in place until they reach an end; they are stamped as waiting so
// the dashboard does not count them as running.
export function takeStaleDelegatedRuns(): Stale[] {
  const db = getDb();
  const stale: Stale[] = [];
  let rows: Array<{ id: string; data: string }> = [];
  try { rows = db.prepare("SELECT id, data FROM active_runs ORDER BY rowid").all() as Array<{ id: string; data: string }>; } catch { return stale; }
  for (const row of rows) {
    let rec: any = null;
    try { rec = JSON.parse(row.data); } catch { continue; }
    if (!isForeignDelegatedRun(rec)) continue;
    if (!rec.threadKey || !rec.authorId || !rec.slug) { finishActiveRun(row.id); continue; }
    try { db.prepare("UPDATE active_runs SET data=json_set(data,'$.recoveryPending',json('true')) WHERE id=?").run(row.id); } catch { /* the replay is what matters */ }
    stale.push({ ...rec, id: rec.id || row.id });
  }
  return stale;
}

type Deps = {
  service: ConversationService;
  queue: typeof runQueue;
  connection: (platform: string) => SurfaceConnection | null;
  loadUser: (userId: string) => Promise<{ name?: string } | null | undefined>;
  post: (client: unknown, message: { conversationId: string; threadKey?: string; text: string }) => Promise<unknown>;
  report: typeof reportDelegatedResult;
  canResume: typeof canResumeDelegated;
  log: (kind: string, data: Record<string, unknown>) => Promise<unknown>;
};

export function createDelegatedRecovery(stale: Stale[], overrides: Partial<Deps> = {}) {
  const deps: Deps = { service: overrides.service || conversationService(), queue: runQueue,
    connection: (platform) => conversationSurface(platform).connection(), loadUser: getUser as Deps["loadUser"],
    post: postNotice as Deps["post"], report: reportDelegatedResult, canResume: canResumeDelegated, log: logEvent as Deps["log"], ...overrides };
  const { service } = deps;
  const waiting = new Map(stale.map((rec) => [rec.id, rec]));
  const running = new Set<Promise<void>>();
  const attempts = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let everyMs = 0; // 0 until start(): a test drives tick() itself

  const row = (id: string): Stale | null => {
    const found = getDb().prepare("SELECT data FROM active_runs WHERE id=?").get(id) as { data?: string } | undefined;
    try { return found?.data ? JSON.parse(found.data) : null; } catch { return null; }
  };

  async function end(live: SurfaceConnection, rec: Stale, text: string) {
    await deps.post(live.client, { conversationId: rec.channelId, threadKey: rec.threadKey, text: service.format(rec.channelId, text) }).catch(() => {});
    await deps.report(null, rec, { failure: text });
    finishActiveRun(rec.id);
  }

  /** One request, once its chat system is connected. Returns false to be asked again later. */
  async function recover(rec: Stale, live: SurfaceConnection) {
    const kind = delegatedKind(rec.origin)!;
    const current = row(rec.id);
    if (!current) return true; // finished meanwhile
    if (current.replySaved || hasSavedTurnAnswer(rec.id)) { finishActiveRun(rec.id); return true; }
    if (current.voiceExecutionStarted) { await end(live, rec, kind.unknownOutcome); return true; }
    let admitted = false;
    try { admitted = await deps.canResume(live.client, rec); }
    catch { return false; } // access cannot be checked right now: wait, never guess
    if (isForceStopping()) return true; // the row stays for the next start
    if (!admitted) { await end(live, rec, kind.accessLost); return true; }
    const user = await deps.loadUser(rec.authorId).catch(() => null);
    const actor: Person = { client: live.client, userId: rec.authorId, name: clean(user?.name, 60) || "Someone",
      workspaceId: rec.workspaceId || live.workspaceId || "", botUserId: rec.botUserId || live.botUserId || "",
      ...(rec.requestedBy ? { requestedBy: rec.requestedBy } : {}) };
    getDb().prepare("UPDATE active_runs SET data=json_remove(data,'$.recoveryPending') WHERE id=?").run(rec.id);
    await deps.log("run_recover", { slug: rec.slug, channel: rec.channelId, threadKey: rec.threadKey, origin: rec.origin }).catch(() => {});
    const reservation = resumeDelegatedTurn(deps.queue, rec);
    let preserved = false;
    try {
      // `posted`: the request line was written in the thread when the request was accepted, so
      // the thread's earlier messages are the ones before `requestedAt`.
      const requestedAt = new Date(rec.startedAt ?? "").getTime();
      const outcome = await service.run(actor, { runId: rec.id, origin: String(rec.origin), channelId: rec.channelId, slug: rec.slug, isDM: rec.isDM,
        threadKey: rec.threadKey, shown: rec.text, text: rec.engineText || rec.text, posted: true, ...(requestedAt > 0 ? { requestedAt } : {}),
        taskKind: kind.taskKind, answerAccess: kind.answerAccess, words: kind.words }, reservation);
      if (outcome.preserved) { preserved = true; return true; }
      await deps.report(null, rec, { result: outcome.result, failure: outcome.failure === "stopped" ? "it was stopped" : outcome.failure });
    } finally {
      await service.release(reservation, rec.id, { preserved });
    }
    return true;
  }

  /** Start every waiting request whose chat system is connected. Resolves to how many still wait. */
  async function tick() {
    for (const rec of [...waiting.values()]) {
      if (isForceStopping()) break;
      let live: SurfaceConnection | null = null;
      try { live = deps.connection(platformOfConversation(rec.channelId)); }
      catch { waiting.delete(rec.id); finishActiveRun(rec.id); continue; } // a chat system this build no longer has
      if (!live?.client) continue;
      waiting.delete(rec.id);
      const connection = live;
      // Asked again later: access could not be checked (false), or a step failed (a throw). Every
      // step starts from the row, so a request that began is reported, never run a second time.
      const again = async (error?: any) => {
        if (error) await deps.log("run_recover_failed", { slug: rec.slug, channel: rec.channelId, threadKey: rec.threadKey, error: clean(error?.message || error, 300) }).catch(() => {});
        const tried = (attempts.get(rec.id) || 0) + 1;
        attempts.set(rec.id, tried);
        if (tried < MAX_ATTEMPTS) { waiting.set(rec.id, rec); schedule(everyMs); return; }
        attempts.delete(rec.id);
        const kind = delegatedKind(rec.origin)!;
        // Out of tries. A request that began has an unknown outcome; one that did not could not
        // be resumed. If even this cannot be said, the row stays for the next start.
        if (row(rec.id)) await end(connection, rec, row(rec.id)?.voiceExecutionStarted ? kind.unknownOutcome : kind.accessLost);
      };
      const work = recover(rec, connection).then((done) => (done ? void attempts.delete(rec.id) : again()), again)
        .catch((error) => deps.log("run_recover_failed", { slug: rec.slug, channel: rec.channelId, threadKey: rec.threadKey, error: clean(error?.message || error, 300) }).then(() => {}, () => {}))
        .finally(() => { running.delete(work); });
      running.add(work);
    }
    return waiting.size;
  }

  // A long turn does not hold the loop: tick() only starts work. The timer runs while a request
  // waits (for its chat system, or for an access check that could not be made) and never keeps
  // the process alive.
  function schedule(ms: number) {
    if (timer || !ms || !waiting.size || isForceStopping()) return;
    timer = setTimeout(() => {
      timer = null;
      void tick().then(() => schedule(everyMs), () => schedule(everyMs));
    }, ms);
    timer.unref?.();
  }

  function start({ firstMs = 5_000, repeatMs = 30_000 } = {}) {
    everyMs = repeatMs;
    schedule(firstMs);
  }

  function stop() { if (timer) clearTimeout(timer); timer = null; everyMs = 0; }

  return { tick, start, stop, pending: () => waiting.size, settled: () => Promise.allSettled([...running]).then(() => {}) };
}
