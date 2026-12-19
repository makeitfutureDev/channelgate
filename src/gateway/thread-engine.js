import { enterpriseFeatureEnabled, requireEnterpriseFeature } from "../ee/feature-entitlements.js";
// Per-thread engine override. A user can pick the engine for a thread by starting a message with
// "claude" or "codex" (e.g. "@bot codex build X"), or via the /model wizard's "just this thread"
// scope; it sticks for the thread until changed. Precedence at run time: thread override >
// channel engine (meta.engine) > global engine. Model + effort + clean get the same per-thread
// treatment further down.
//
// Backed by SQLite (thread_overrides, one keyed row per override — see db/migrations.js v11);
// functions keep their async signatures so callers are unchanged. This replaced four per-channel
// JSON files (thread-engines/models/efforts/clean.json) whose unsynchronized read-modify-writeFile
// let concurrent messages drop each other's values; a single-row upsert/delete is atomic, so a
// write for one thread can never clobber another thread's override. The old files are imported
// once at DB open and left on disk as inert backups (db/import-legacy.js importThreadOverrides).
import { getDb } from "../db/index.js";
import { assertChannelEngineApproved } from "./channel-engines.js";
import { isEngineId } from "../engines/registry.js";
import { readLicensePool, storeLicensePool } from "../engines/license-state.js";
import { currentModel } from "../engines/retired-models.ts";
import { getSessionEngine } from "./sessions.js";
import { getEngine } from "../config/settings.js";

// Asked live, never captured: an administrator adds and removes licenses while the daemon runs,
// and a pin naming a removed one must read as "no pin" on the very next turn.
const VALID = Object.freeze({ has: (value) => isEngineId(value) });

function storedOverride(slug, threadKey, kind) {
  const row = getDb()
    .prepare("SELECT value FROM thread_overrides WHERE slug = ? AND thread_key = ? AND kind = ?")
    .get(slug, threadKey, kind);
  return row ? row.value : "";
}

// A thread's model or skill model naming a model the gateway retired reads as its successor
// (engines/retired-models.ts) everywhere — the run, the pickers, list_settings and the compare
// a writer makes before saving — so a thread pinned to an old model moves on its next message.
function getOverride(slug, threadKey, kind) {
  const value = storedOverride(slug, threadKey, kind);
  if (!value || (kind !== "model" && kind !== "skill_model")) return value;
  return currentModel(value, storedOverride(slug, threadKey, "engine"));
}

// An empty value clears the override (absence of a row = no override), mirroring the old writers
// which deleted the key from the JSON map.
function setOverride(slug, threadKey, kind, value) {
  if (kind === "engine" && value) {
    const row = getDb().prepare("SELECT data FROM channel_meta WHERE slug = ?").get(slug);
    assertChannelEngineApproved(row ? JSON.parse(row.data) : {}, value);
  }
  if (value) {
    getDb()
      .prepare("INSERT INTO thread_overrides(slug, thread_key, kind, value) VALUES(?, ?, ?, ?) ON CONFLICT(slug, thread_key, kind) DO UPDATE SET value = excluded.value")
      .run(slug, threadKey, kind, value);
  } else {
    getDb().prepare("DELETE FROM thread_overrides WHERE slug = ? AND thread_key = ? AND kind = ?").run(slug, threadKey, kind);
  }
}

export async function getThreadEngine(slug, threadKey) {
  const v = getOverride(slug, threadKey, "engine");
  return VALID.has(v) ? v : "";
}

// A plain engine pin (a `claude`/`codex` directive) names ONE license: whatever pool an earlier
// pick left behind belonged to that pick, so it goes. Callers that pin a whole selection pass it.
export async function setThreadEngine(slug, threadKey, engine, { licensePool = "" } = {}) {
  const pinned = VALID.has(engine) ? engine : "";
  const pool = pinned ? storeLicensePool(readLicensePool(licensePool)) : "";
  // A license move recorded under the previous pin (selection-session.ts) never outlives a pick
  // that changes the engine or pool; re-saving the same pin (a `codex …` directive in a thread
  // already pinned to it, a model-only change) keeps it.
  if (getOverride(slug, threadKey, "engine") !== pinned || getOverride(slug, threadKey, "license_pool") !== pool) setOverride(slug, threadKey, "selection_move", "");
  setOverride(slug, threadKey, "engine", pinned);
  setOverride(slug, threadKey, "license_pool", pool);
}

// The MORE licenses of the pinned license's harness this thread may move to when it fails
// (src/gateway/license-pool.js): "" | "any" | [ids]. Stored beside the engine pin and meaningless
// without one, so every writer that clears or changes the pin rewrites this in the same call.
export async function getThreadLicensePool(slug, threadKey) {
  return readLicensePool(getOverride(slug, threadKey, "license_pool"));
}

export async function setThreadLicensePool(slug, threadKey, pool) {
  const stored = storeLicensePool(readLicensePool(pool));
  if (getOverride(slug, threadKey, "license_pool") !== stored) setOverride(slug, threadKey, "selection_move", "");
  setOverride(slug, threadKey, "license_pool", stored);
}

// Which harness is a thread ACTUALLY on right now — the read-only twin of the engine resolution
// run.js performs at the top of a turn (thread override → channel engine → gateway default, then
// decideThreadEngine letting the session's own engine outrank a mere default). Surfaces that must
// NAME the engine without starting a turn use this: the "🛑 Stopped." card's resume button and
// `/resume`'s printed command. A session id is engine-specific, so reading the gateway default
// here is a real bug, not a cosmetic one — it prints a `codex exec resume` line for a Claude
// session (and vice versa), which the CLI rejects. Order:
//   1. the per-thread override (a "claude"/"codex" directive or the /model wizard's thread scope)
//      — the only EXPLICIT ask, and the one thing that makes run.js switch a live thread;
//   2. the engine that MINTED this thread's live session — a channel/global default never
//      displaces it (decideThreadEngine), so it is what a resume must name;
//   3. the channel's own engine (meta.engine), then
//   4. the gateway default.
// Never throws: a card that cannot resolve an engine still has to be posted.
export async function resolveThreadEngine(slug, threadKey, meta = {}) {
  if (slug && threadKey) {
    const override = await getThreadEngine(slug, threadKey).catch(() => "");
    if (override) return override;
    const minted = await getSessionEngine(slug, threadKey).catch(() => "");
    if (VALID.has(minted)) return minted;
  }
  const channelEngine = VALID.has(meta?.engine) ? meta.engine : "";
  return channelEngine || getEngine();
}

// ── Per-thread MODEL / EFFORT overrides (the /model wizard's "just this thread" scope) ────────
// Same shape as the engine override. An empty value clears the override. Run-time precedence:
// thread override > channel meta > gateway default. A stored value is engine-specific (it becomes
// the CLI's --model / effort flag), so writers must clear it on a harness switch.

// The thread's model rows exactly as stored, before retired ids are read as their successors, and
// the retired model this thread was last told about (one notice per thread and retired model).
export function storedThreadModels(slug, threadKey) {
  return { model: storedOverride(slug, threadKey, "model"), skillModel: storedOverride(slug, threadKey, "skill_model"), noted: storedOverride(slug, threadKey, "retired_model_noted") };
}

export function markRetiredModelNoted(slug, threadKey, model) {
  setOverride(slug, threadKey, "retired_model_noted", String(model || "").trim());
}

export async function getThreadModel(slug, threadKey) {
  return getOverride(slug, threadKey, "model");
}

export async function setThreadModel(slug, threadKey, model) {
  setOverride(slug, threadKey, "model", String(model || "").trim());
}

export async function getThreadEffort(slug, threadKey) {
  return getOverride(slug, threadKey, "effort");
}

export async function setThreadEffort(slug, threadKey, effort) {
  setOverride(slug, threadKey, "effort", String(effort || "").trim());
}

// ── Per-thread SKILL model preference (src/gateway/skill-runtime.js) ─────────────────────────
// Written by the orchestrator when a skill's preferred model took over the thread inline. It is
// NOT a user pin: run.js reads it below the thread model pin and above the channel default, and
// it never disables failover or holds a capacity continuation on its model. Stored as its own
// kind so a pin and a preference can never be mistaken for one another.
export async function getThreadSkillModel(slug, threadKey) {
  return enterpriseFeatureEnabled("skillModelRouting") ? getOverride(slug, threadKey, "skill_model") : "";
}

export async function setThreadSkillModel(slug, threadKey, model) {
  if (String(model || "").trim()) requireEnterpriseFeature("skillModelRouting");
  setOverride(slug, threadKey, "skill_model", String(model || "").trim());
}

// Save the runtime selection atomically. A fork can also initialize the child's clean posture
// in this transaction. A settings form omitting clean preserves that independent override.
/**
 * @param {string} slug
 * @param {string} threadKey
 * @param {{engine?: string, model?: string, effort?: string, licensePool?: string | string[], clean?: boolean}} selection
 * @param {{expected?: {engine: string, model: string, effort: string}}} options
 */
export function setThreadRuntimeOverrides(slug, threadKey, { engine = "", model = "", effort = "", licensePool = "", clean }, { expected } = {}) {
  if (engine && !VALID.has(engine)) throw new Error("Unknown thread engine.");
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    if (expected && ["engine", "model", "effort"].some(kind => getOverride(slug, threadKey, kind) !== expected[kind])) {
      throw new Error("Thread settings changed. Reopen General before applying your changes.");
    }
    const pool = engine ? storeLicensePool(readLicensePool(licensePool)) : "";
    // A license move recorded under the previous pin (selection-session.ts) ends with that pin; a
    // model or effort change that keeps the pin keeps it.
    if (getOverride(slug, threadKey, "engine") !== engine || getOverride(slug, threadKey, "license_pool") !== pool) setOverride(slug, threadKey, "selection_move", "");
    setOverride(slug, threadKey, "engine", engine);
    setOverride(slug, threadKey, "license_pool", pool);
    setOverride(slug, threadKey, "model", String(model || "").trim());
    setOverride(slug, threadKey, "effort", String(effort || "").trim());
    if (clean !== undefined) setOverride(slug, threadKey, "clean", clean ? "1" : "");
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* transaction already gone */ }
    throw error;
  }
}

// The four runtime rows of one session exactly as stored ("" where there is no row): a pin naming
// a license that was since removed is still read here, where getThreadEngine reads "no pin".
/** @returns {{engine: string, licensePool: string, model: string, effort: string}} */
export function threadRuntimeRows(slug, threadKey) {
  return { engine: getOverride(slug, threadKey, "engine"), licensePool: getOverride(slug, threadKey, "license_pool"), model: getOverride(slug, threadKey, "model"), effort: getOverride(slug, threadKey, "effort") };
}

// What a writer that compared the rows it was shown finds when they are no longer the stored ones.
export class StaleThreadSettings extends Error {
  constructor() {
    super("Thread settings changed. Reopen General before applying your changes.");
    this.name = "StaleThreadSettings";
  }
}

/**
 * @typedef {{engine: string, licensePool: string, model: string, effort: string}} ThreadRuntimeRows the stored values, "" when there is no row
 * @typedef {{engine?: string, licensePool?: string | string[], model?: string, effort?: string}} ThreadRuntimeWrite the kinds to write; a kind left out is not touched
 */

// The rows a write leaves behind, without writing anything: what changeThreadRuntime stores for
// it. The pool sits beside the license it was chosen with, so a written engine rewrites it too:
// with the write's pool, else none. Pure, so a caller can judge a change inside the transaction
// on what it will really do before a row is touched.
/**
 * @param {ThreadRuntimeRows} before
 * @param {ThreadRuntimeWrite | null | undefined} write
 * @returns {ThreadRuntimeRows}
 */
export function threadRuntimeRowsAfter(before, write) {
  const writes = kind => write?.[kind] !== undefined;
  const after = { ...before };
  if (writes("engine") || writes("licensePool")) {
    after.engine = writes("engine") ? String(write.engine || "") : before.engine;
    after.licensePool = after.engine ? storeLicensePool(readLicensePool(writes("licensePool") ? write.licensePool : writes("engine") ? "" : before.licensePool)) : "";
  }
  for (const kind of ["model", "effort"]) {
    if (writes(kind)) after[kind] = String(write[kind] || "").trim();
  }
  return after;
}

// One change to what a session runs on (the settings layer's thread write,
// src/gateway/settings/). In one immediate transaction: read the four raw rows, compare them with
// what the caller planned on or was shown (`expected`: engine, model and effort always, the
// license pool only when it names one), hand them to the synchronous `plan`, and write exactly the
// kinds it returns — a plan that returns only `effort` touches no other row. `plan` runs before
// any row is written: throwing from it refuses the change. An engine row is written through
// setOverride above, so a license the conversation's approved harnesses leave out is refused
// here too, on the conversation's record as stored at that instant, and the whole transaction is
// rolled back (the settings layer and its doors make the same check earlier, in their own words).
// Returns the rows before and after.
/**
 * @param {string} slug
 * @param {string} threadKey
 * @param {(rows: ThreadRuntimeRows) => (ThreadRuntimeWrite | null | undefined)} plan
 * @param {{expected?: {engine?: string, model?: string, effort?: string, licensePool?: string | string[]}}} [options]
 * @returns {{before: ThreadRuntimeRows, after: ThreadRuntimeRows}}
 */
export function changeThreadRuntime(slug, threadKey, plan, { expected } = {}) {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const before = threadRuntimeRows(slug, threadKey);
    if (expected) {
      if (["engine", "model", "effort"].some(kind => before[kind] !== expected[kind])) throw new StaleThreadSettings();
      // The pool as it reads, whichever way either side spells it (a list, or its stored text).
      if (Object.hasOwn(expected, "licensePool") && storeLicensePool(readLicensePool(before.licensePool)) !== storeLicensePool(readLicensePool(expected.licensePool))) throw new StaleThreadSettings();
    }
    const write = plan({ ...before }) || {};
    const writes = kind => write[kind] !== undefined;
    const after = threadRuntimeRowsAfter(before, write);
    if (writes("engine") || writes("licensePool")) {
      if (writes("engine") && after.engine && !VALID.has(after.engine)) throw new Error("Unknown thread engine.");
      // A license move recorded under the previous pin (selection-session.ts) ends with that pin; a
      // model or effort change that keeps the pin keeps it.
      if (before.engine !== after.engine || before.licensePool !== after.licensePool) setOverride(slug, threadKey, "selection_move", "");
      if (writes("engine")) setOverride(slug, threadKey, "engine", after.engine);
      setOverride(slug, threadKey, "license_pool", after.licensePool);
    }
    for (const kind of ["model", "effort"]) {
      if (writes(kind)) setOverride(slug, threadKey, kind, after[kind]);
    }
    db.exec("COMMIT");
    return { before, after };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* transaction already gone */ }
    throw error;
  }
}

// ── Per-thread CLEAN override ("/clean" directive) ────────────────────────────────────────────
// A thread flagged clean runs bare (channel cleanMode semantics, scoped to this thread): empty
// strict MCP config, bare gateway folder, no skills, no provenance/replay. Sticky by design — the
// thread's session was BUILT on the bare context, so resumed turns must stay bare or the resume
// would suddenly inject tool schemas into a conversation that never had them. (Crossing the
// boundary in either direction therefore rotates the thread's session — the Slack layer clears it
// when the flag actually changes value.)

export async function getThreadClean(slug, threadKey) {
  return Boolean(getOverride(slug, threadKey, "clean"));
}

export async function setThreadClean(slug, threadKey, on) {
  setOverride(slug, threadKey, "clean", on ? "1" : "");
}

// ── Per-thread SUDO override (typed `/sudo`) ────────────────────────────────────────────────
// A sudo thread is the one explicit escape hatch from the per-channel container boundary. The
// flag only records the thread's requested posture; every ingress and run still re-checks that the
// current author is an organization admin before it may resolve the host backend. Keeping the
// authorization decision out of this generic store prevents an old row from becoming authority
// after an admin is demoted.

export async function getThreadSudo(slug, threadKey) {
  return Boolean(getOverride(slug, threadKey, "sudo"));
}

// Every thread of ONE channel whose `/sudo` flag is on, read in one query: what a channel-wide
// list asks instead of getThreadSudo() per row, so hiding sudo threads from a non-admin costs the
// same for 5,000 threads as for one. The same rows getThreadSudo() reads, at the same moment.
export function sudoThreadKeys(slug) {
  return new Set(getDb()
    .prepare("SELECT thread_key FROM thread_overrides WHERE slug = ? AND kind = 'sudo' AND value != ''")
    .all(slug).map((row) => String(row.thread_key)));
}

// The stored sudo row itself (or nothing), for the synchronous reply-menu render path. It is a
// display hint like the flag above: turning sudo off, and every run, still go through
// getThreadSudo() and the admin re-check.
export function threadSudoRow(slug, threadKey) {
  return getDb()
    .prepare("SELECT value FROM thread_overrides WHERE slug = ? AND thread_key = ? AND kind = 'sudo'")
    .get(slug, threadKey);
}

export async function setThreadSudo(slug, threadKey, on) {
  setOverride(slug, threadKey, "sudo", on ? "1" : "");
}

// ── Bulk clear: the admin UI's "reset every channel's runtime" ────────────────────────────────
// Clearing meta.engine/meta.model only resets what a NEW thread inherits — a thread someone
// pinned by hand (`/model` → "just this thread", a `claude`/`codex` directive) keeps answering on
// its pinned harness/model forever, which is exactly what makes the reset look like it did
// nothing. So the reset offers the wider scope too, and this is it: drop the runtime triple
// (engine/model/effort) for the given channel slugs in one statement. `clean` and `sudo` are
// deliberately left alone — they are thread POSTURE, not the runtime the reset is about, and a
// clean thread's session was built on the bare context it must keep.
// Returns the number of override rows removed (0 for an empty slug list — never "all slugs").
export async function clearThreadRuntimeOverrides(slugs) {
  const list = [...new Set((slugs || []).filter((s) => typeof s === "string" && s))];
  if (!list.length) return 0;
  const placeholders = list.map(() => "?").join(",");
  const result = getDb()
    .prepare(`DELETE FROM thread_overrides WHERE kind IN ('engine', 'license_pool', 'selection_move', 'model', 'effort', 'skill_model') AND slug IN (${placeholders})`)
    .run(...list);
  return Number(result.changes || 0);
}
