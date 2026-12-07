// The gateway default license, and which conversations do NOT follow it.
//
// Every conversation without a license of its own runs on the gateway default (run.js: per-run
// override → thread pin → channel engine → gateway default). A license is "hard-coded" where a
// level above the default names it: a channel whose own engine is that license, or a thread pinned
// to it. Those never move when the default changes.
//
// "Make default" is the administrator's deliberate move of everything else. It writes the gateway
// default, and — because an unpinned thread otherwise keeps the license its session was minted on
// (decideThreadEngine) — marks every existing thread that follows the default, so its next turn
// moves to the new license: a fresh native session with the thread's chat history replayed, the
// same switch a person's own `/model` pick makes. A session id belongs to the login that minted
// it, so nothing native is carried across.
import { getDb } from "../db/index.js";
import { getEngine, getEnginePool, getSettingsVersion, isEngineEnabled, saveSettings } from "../config/settings.js";
import { listChannels } from "../config/store.js";
import { ENGINE_IDS, adapterFor, engineLabel, gatewayDefaultHarnessRefusal, harnessOf, isEngineId, isGatewayWideLicense, isRemovedLicense } from "../engines/registry.js";
import { readLicensePool } from "../engines/license-state.js";
import { normalizeLicensePool } from "./license-pool.js";
import { assertEngineSelectable } from "../engines/selection.js";
import { logEvent } from "../util/logger.js";

// The thread_overrides kind holding a thread's pending move. Read and cleared by run.js only.
export const FOLLOW_DEFAULT_KIND = "follow_default";
const MAX_LISTED_CHANNELS = 500;

export type HardcodedChannel = { channelId: string; name: string; isDM: boolean; platform: string };
export type HardcodedThreads = { channelId: string; name: string; isDM: boolean; platform: string; threads: number };
export type LicenseDefaults = {
  isDefault: boolean;
  canBeDefault: boolean;
  why: string;                    // why it cannot be the default ("" when it can)
  channels: HardcodedChannel[];   // channels whose own engine is this license
  threads: number;                // threads pinned to this license
  threadChannels: HardcodedThreads[];
};
type ChannelRow = { channelId: string; slug: string; name?: string; isDM?: boolean; platform?: string; meta?: Record<string, unknown> | null };

class DefaultLicenseError extends Error {
  status: number;
  statusCode: number;
  constructor(message: string, status = 400) { super(message); this.status = status; this.statusCode = status; }
}

const isEngine = (value: unknown): value is string => typeof value === "string" && isEngineId(value);
// The exact rule run.js applies: a channel engine that names any registered license is the
// channel's own pick, switched on or not.
const channelEngineOf = (meta: Record<string, unknown> | null | undefined) => isEngine(meta?.engine) ? String(meta?.engine) : "";
const display = (row: ChannelRow) => ({
  channelId: row.channelId,
  name: String(row.name || (row.isDM ? "Direct message" : row.channelId)).slice(0, 120),
  isDM: Boolean(row.isDM),
  platform: String(row.platform || "slack"),
});

// Why a license cannot be the gateway default, or "".
export function defaultRefusal(engine: string): string {
  if (!isEngine(engine) || isRemovedLicense(engine)) return "That license no longer exists.";
  // A license-only template ("Antigravity runs through an added license") or a license of a Beta
  // harness: never everyone's default, whatever its switch says.
  const harness = gatewayDefaultHarnessRefusal(engine);
  if (harness) return harness;
  if (!isGatewayWideLicense(engine)) {
    return adapterFor(engine)?.channelScoped
      ? `${engineLabel(engine)} uses each channel's own account, so it cannot be the gateway default.`
      : `${engineLabel(engine)} is limited to one conversation, so it cannot be the gateway default.`;
  }
  if (!isEngineEnabled(engine)) return `${engineLabel(engine)} is switched off. Switch it on in Settings first.`;
  return "";
}

// One pass over every conversation and every thread pin: what each license is hard-coded to.
export async function licenseDefaultFacts(): Promise<{ engine: string; licenses: Record<string, LicenseDefaults> }> {
  const current = getEngine();
  const rows = (await listChannels()) as ChannelRow[];
  const bySlug = new Map(rows.map((row) => [row.slug, row]));
  const licenses: Record<string, LicenseDefaults> = {};
  const facts = (id: string) => {
    if (!licenses[id]) {
      const why = defaultRefusal(id);
      licenses[id] = { isDefault: id === current, canBeDefault: !why, why, channels: [], threads: 0, threadChannels: [] };
    }
    return licenses[id];
  };
  for (const id of ENGINE_IDS) if (!isRemovedLicense(id)) facts(id);
  for (const row of rows) {
    const engine = channelEngineOf(row.meta);
    if (engine && facts(engine).channels.length < MAX_LISTED_CHANNELS) facts(engine).channels.push(display(row));
  }
  const pins = getDb().prepare("SELECT slug, value, COUNT(*) AS n FROM thread_overrides WHERE kind = 'engine' AND value != '' GROUP BY slug, value").all() as Array<{ slug: string; value: string; n: number }>;
  for (const pin of pins) {
    if (!isEngine(pin.value)) continue;
    const row = bySlug.get(pin.slug);
    const entry = facts(pin.value);
    entry.threads += Number(pin.n) || 0;
    if (row && entry.threadChannels.length < MAX_LISTED_CHANNELS) entry.threadChannels.push({ ...display(row), threads: Number(pin.n) || 0 });
  }
  for (const entry of Object.values(licenses)) entry.channels.sort((a, b) => a.name.localeCompare(b.name));
  return { engine: current, licenses };
}

// Make `engine` the gateway default and move every conversation that follows the default onto it.
// `replaced`: for a caller that stored the new default itself, in a save of its own (the Settings
// form writes it with the rest of its form in one compare-and-swap) — the default that save
// replaced. This function then NEVER writes the settings: the conversations move and the event
// names the default they moved from. When the stored default is no longer `engine` by the time
// this runs, a later change has won (another administrator's Make default, say): nothing moves,
// nothing is logged, and the answer says `superseded`.
export async function makeDefaultLicense(engine: string, { author = "admin-ui", replaced }: { author?: string; replaced?: string } = {}) {
  const superseded = () => replaced !== undefined && getEngine() !== engine;
  const lost = () => ({ engine: getEngine(), previous: String(replaced), threadsMoving: 0, fromVersion: getSettingsVersion(), settingsVersion: getSettingsVersion(), superseded: true as const });
  if (superseded()) return lost();
  const why = defaultRefusal(engine);
  if (why) throw new DefaultLicenseError(why);
  try { await assertEngineSelectable(engine); }
  catch (error) { throw new DefaultLicenseError(error instanceof Error ? error.message : "That license cannot be selected."); }
  if (superseded()) return lost();
  const previous = replaced ?? getEngine();
  const fromVersion = getSettingsVersion();
  if (previous !== engine && replaced === undefined) {
    // The default's further licenses belong to its harness: kept (minus this one) when the harness
    // stays, dropped when it changes — exactly what the Settings form stores for the same pick.
    const stored = getEnginePool();
    let pool: unknown = "";
    if (harnessOf(previous) === harnessOf(engine) && stored) {
      try { pool = normalizeLicensePool(readLicensePool(stored), engine); } catch { pool = ""; }
      if (Array.isArray(pool)) pool = pool.filter((id) => isGatewayWideLicense(id));
      if (Array.isArray(pool) && !pool.length) pool = "";
    }
    saveSettings({ engine, enginePool: pool });
  }
  const moved = markThreadsToFollow(engine, await followingSlugs());
  await logEvent("engine_default_changed", { from: previous, to: engine, threadsMoving: moved, author });
  return { engine, previous, threadsMoving: moved, fromVersion, settingsVersion: getSettingsVersion() };
}

export type DefaultLicensePreview = { engine: string; previous: string; threadsMoving: number; conversationsFollowing: number; refusal?: string };

// What making `engine` the default would do, without doing it: the threads it would move and the
// conversations that follow the default, or why it would be refused (then nothing would move). It
// writes nothing and logs nothing; the count is the one makeDefaultLicense would report now.
export async function previewDefaultLicense(engine: string): Promise<DefaultLicensePreview> {
  const previous = getEngine();
  const following = await followingSlugs();
  let refusal = defaultRefusal(engine);
  if (!refusal) {
    try { await assertEngineSelectable(engine); }
    catch (error) { refusal = error instanceof Error ? error.message : "That license cannot be selected."; }
  }
  if (refusal) return { engine, previous, threadsMoving: 0, conversationsFollowing: following.size, refusal };
  return { engine, previous, threadsMoving: threadsToFollow(engine, following).length, conversationsFollowing: following.size };
}

// The conversations whose channel names no license of its own.
async function followingSlugs(): Promise<Set<string>> {
  const rows = (await listChannels()) as ChannelRow[];
  return new Set(rows.filter((row) => !channelEngineOf(row.meta)).map((row) => row.slug));
}

// A thread with a live session, as the move reads it.
export type FollowingThread = { slug: string; thread_key: string };
type LiveThread = FollowingThread & { engine: string };

// Every thread with a live session, split into those that follow the default (no pin, a following
// channel) and run on another license — the ones a move to `engine` marks — and the rest.
function sortThreads(engine: string, following: Set<string>): { moving: FollowingThread[]; staying: FollowingThread[] } {
  const db = getDb();
  const sessions = db.prepare("SELECT slug, thread_key, engine FROM sessions WHERE session_id != ''").all() as LiveThread[];
  const pinned = new Set((db.prepare("SELECT slug, thread_key FROM thread_overrides WHERE kind = 'engine' AND value != ''").all() as FollowingThread[])
    .map((row) => `${row.slug}\u0000${row.thread_key}`));
  const moving: FollowingThread[] = [], staying: FollowingThread[] = [];
  for (const row of sessions) {
    const follows = following.has(row.slug) && !pinned.has(`${row.slug}\u0000${row.thread_key}`);
    (follows && row.engine && row.engine !== engine ? moving : staying).push({ slug: row.slug, thread_key: row.thread_key });
  }
  return { moving, staying };
}

// The threads a move of the default to `engine` would mark, without marking them. A pure read: the
// preview counts these, and the move marks exactly these inside its own transaction.
export function threadsToFollow(engine: string, following: Set<string>): FollowingThread[] {
  return sortThreads(engine, following).moving;
}

// Every thread with a live session that follows the default (no pin, a following channel) and
// runs on another license gets a pending move. One transaction, read included, so the threads
// marked are the threads threadsToFollow names; an earlier pending move is replaced, so the last
// default wins.
export function markThreadsToFollow(engine: string, following: Set<string>): number {
  const db = getDb();
  const upsert = db.prepare("INSERT INTO thread_overrides(slug, thread_key, kind, value) VALUES(?, ?, ?, ?) ON CONFLICT(slug, thread_key, kind) DO UPDATE SET value = excluded.value");
  const clear = db.prepare("DELETE FROM thread_overrides WHERE slug = ? AND thread_key = ? AND kind = ?");
  let moved = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const { moving, staying } = sortThreads(engine, following);
    for (const row of moving) { upsert.run(row.slug, row.thread_key, FOLLOW_DEFAULT_KIND, engine); moved++; }
    for (const row of staying) clear.run(row.slug, row.thread_key, FOLLOW_DEFAULT_KIND);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return moved;
}

// run.js, once per turn of a thread that follows the default: the license an administrator moved
// the default to, or "". One-shot — read and cleared together, so it moves the thread at most once.
export function takeFollowDefault(slug: string, threadKey: string): string {
  if (!slug || !threadKey) return "";
  const db = getDb();
  const row = db.prepare("SELECT value FROM thread_overrides WHERE slug = ? AND thread_key = ? AND kind = ?").get(slug, threadKey, FOLLOW_DEFAULT_KIND) as { value?: string } | undefined;
  if (!row) return "";
  db.prepare("DELETE FROM thread_overrides WHERE slug = ? AND thread_key = ? AND kind = ?").run(slug, threadKey, FOLLOW_DEFAULT_KIND);
  return isEngine(row.value) ? String(row.value) : "";
}

export { DefaultLicenseError };
