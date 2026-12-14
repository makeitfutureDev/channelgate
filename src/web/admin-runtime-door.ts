// The admin dashboard's door to the settings layer (src/gateway/settings/) for what ONE
// conversation runs on: the `engine`, `licensePool`, `model` and `effort` keys of the
// conversation editor's save (PUT /channels/:channelId/meta and PUT /dms/:channelId in
// routes/channels.js), and the reads its model and effort controls are filled from
// (GET /channels/:channelId/settings and …/settings/options, the settings service's own JSON
// routes of ./settings-api.ts, mounted by the same router).
//
// Who is acting is the signed-in admin session — the console, never a chat account. The door
// names that session's admin account where it has one (`admin:<account>`, the name the secrets
// audit already writes; adminActorOf below), and the route writes the same name on the audit row
// of its save. Its admission is the session check the admin router already made, and its surface
// is private.
//
// The save is ONE write of the whole form: the route validates and stores the editor's other
// fields with these four in one audited commit. So the door prepares the four as a settings
// change and the route folds the result into its own write (PreparedChange.channelPatch), on the
// record AS THAT SAVE HAS IT SO FAR: the approved-harness lock and the template a save changes in
// the same request are what a license and a model are checked against, exactly as before.
//
// The save's order and its refusals are this door's own writer (a whole form saved in one write,
// answering 400 or 403 in the editor's words); the RULES it applies to a model and an effort are
// the layer's, judged against the license that will run (owner decision 15):
//   - a license is checked for being switched on and configured only when the save names another
//     one than is stored; a stored license that was since switched off can be saved again;
//   - the licenses to move to are stored as sent once they are licenses of that harness; a new
//     license without them drops the old ones;
//   - a NEW model must be one the resulting license can serve, and either a name of a known shape
//     or one THAT license lists (a name only another license lists is refused; routes/helpers.js
//     invalidModelOrEffort still refuses a name no license lists and no shape matches, first). A
//     stored model a license change leaves behind is dropped; a stored one its own license cannot
//     serve stays on a save that changes neither;
//   - an effort is one of the fixed list (invalidModelOrEffort again) AND one the model that
//     will run takes: the chosen model, else the one the conversation takes from its template,
//     else the license's default (owner decision 11 made the pairing a rule; decision 15 closed
//     the case of no model chosen, which was judged against the harness's whole list). A NEW
//     pairing is refused; a pairing that was already stored stays on a save that changes neither,
//     as a stored model does.
// Everything else a refusal says, and whether it answers 400 or 403, is unchanged.
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { ADMIN_UI_ACTOR } from "../config/channel-audit.js";
import type { ChannelSettings } from "../config/channel-settings.ts";
import { ENGINES, getDefaultModel, getEngine } from "../config/settings.js";
import { getChannelEntry, getChannelMeta } from "../config/store.js";
import { LICENSE_POOL_ANY, readLicensePool } from "../engines/license-state.js";
import { isValidModel } from "../engines/model-shape.ts";
import { effortBelongsToModel, engineLabel, harnessOf, isLicenseListedModel, modelBelongsToEngine } from "../engines/registry.js";
import { assertEngineSelectable } from "../engines/selection.js";
import { assertChannelEngineApproved } from "../gateway/channel-engines.js";
import { effectiveMeta } from "../gateway/effective-meta.js";
import { normalizeLicensePool } from "../gateway/license-pool.js";
import { refusalOf } from "../gateway/settings/refusal.ts";
import { SETTINGS } from "../gateway/settings/registry.ts";
import { RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL } from "../gateway/settings/runtime.ts";
import { createSettingsService, type OutcomeDiff, type SettingWriter, type WriterInput } from "../gateway/settings/service.ts";
import type { DoorContext, SettingChange, SettingRefusal, SettingTarget } from "../gateway/settings/types.ts";
import { adminSession, isAuthenticated, parseCookies } from "./auth.js";
import { settingsRoutes } from "./settings-api.ts";

type Meta = ChannelSettings;
type Body = Record<string, unknown>;
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const engines = ENGINES as readonly string[];
const selectable = assertEngineSelectable as (engine: unknown, where: { channelId: string; meta: Meta | null }) => Promise<void>;
const approved = assertChannelEngineApproved as (meta: Meta, engine: string) => void;
const runsOn = (meta: Meta): string => str((effectiveMeta as (meta: Meta) => Meta)(meta).engine) || (getEngine as () => string)();
const modelBelongs = modelBelongsToEngine as (model: string, engine: string) => boolean;
const effortFits = effortBelongsToModel as (effort: string, engine: string, model?: string) => boolean;
const listedBy = isLicenseListedModel as (model: string, engine?: string) => boolean;
/** The model a run of this record resolves to on `runs`: its own, else its template's, else the license's default. */
const runsModel = (meta: Meta, runs: string): string => {
  const own = str((effectiveMeta as (meta: Meta) => Meta)(meta).model);
  return own && modelBelongs(own, runs) ? own : str((getDefaultModel as (engine: string) => string)(runs));
};
const labelOf = engineLabel as (engine: string) => string;
const poolBeside = normalizeLicensePool as (value: unknown, engine: unknown) => "" | "any" | string[];
const storedPool = readLicensePool as (value: unknown) => "" | "any" | string[];

/**
 * The audit name of the signed-in admin whose request this is: `admin:<account>`, or the
 * console's own name when the session carries no account (a request no session cookie came with).
 */
export function adminActorOf(req: { headers?: unknown } | null | undefined): string {
  const account = req ? str((adminSession as (req: unknown) => { accountId?: unknown } | null)(req)?.accountId) : "";
  return account ? `admin:${account}` : ADMIN_UI_ACTOR;
}

/** Why a request that names an admin session may no longer act as one. */
export const ADMIN_SESSION_ENDED = "Your admin session has ended, or its account is no longer an organization admin's. Sign in again; nothing was changed.";

/**
 * The admin dashboard, for the signed-in admin session whose request this is (`actor`:
 * adminActorOf). The admin router answers only a signed-in admin session, so the request is the
 * proof; given the request, the door judges that session again at every check the layer makes
 * (src/web/auth.js reads it from the database each time): a session that was signed out, or whose
 * account was disabled or is linked to a person who is no longer an organization admin (a channel
 * manager now, say), is refused before anything is written.
 */
export function adminDoor(actor = "", request?: { headers?: unknown }): DoorContext {
  return {
    door: "admin",
    source: "admin-ui",
    surface: "private",
    // The console's own name is no account: the layer's audit and roles then read "nobody named".
    actor: { accountId: actor === ADMIN_UI_ACTOR ? "" : actor, principal: "admin-console", trusted: true },
    admission: async () => {
      if (request && namesSession(request) && !(isAuthenticated as (req: unknown) => boolean)(request)) throw new Error(ADMIN_SESSION_ENDED);
    },
  };
}
/** The request carries an admin session cookie (a bare router in a test carries none). */
const namesSession = (request: { headers?: unknown }): boolean =>
  Boolean((parseCookies as (header: unknown) => Record<string, string>)((request.headers as { cookie?: unknown } | undefined)?.cookie).cg_session);

// ── The door's writer ─────────────────────────────────────────────────────────────────────────
/** The four keys as the save sent them; a key that was not sent is absent. */
type Sent = { engine?: unknown; licensePool?: unknown; model?: string; effort?: string };

function sentOf(input: WriterInput): Sent {
  const sent: Sent = {};
  for (const { definition, raw } of [...input.changes, ...input.unchanged]) {
    if (definition.key === RUNTIME_HARNESS) sent.engine = raw;
    if (definition.key === RUNTIME_LICENSE) sent.licensePool = raw;
    if (definition.key === RUNTIME_MODEL) sent.model = str(raw);
    if (definition.key === RUNTIME_EFFORT) sent.effort = str(raw);
  }
  return sent;
}

/**
 * The keys this save writes over `record`: the record being replaced, with whatever else the same
 * save changes already on it. Throws the save's own refusals ({ statusCode } 400 or 403).
 * `checksLock`: the approved-harness lock is judged here, between the license and the licenses to
 * move to (the conversation route's order); without it the caller judges it afterwards (the
 * direct-message route's).
 */
function runtimePatch(record: Meta, sent: Sent, { checksLock }: { checksLock: boolean }): Partial<Meta> {
  const patch: Partial<Meta> = {};
  const next = (): Meta => ({ ...record, ...patch });
  const named = Object.hasOwn(sent, "engine");
  if (typeof sent.engine === "string" && (sent.engine === "" || engines.includes(sent.engine))) patch.engine = sent.engine;
  if (sent.model !== undefined) patch.model = sent.model.trim();
  if (sent.effort !== undefined) patch.effort = sent.effort.trim();
  if (checksLock && named) {
    // A license NAMED for this conversation is checked by name: the projection below drops one
    // that is limited to another conversation (it reads as "no default here"), which must not
    // turn a refused pick into a silent save.
    if (next().engine) approved(next(), str(next().engine));
    approved(next(), runsOn(next()));
  }
  // A pool is chosen WITH its license: sent → validated beside it; a new license with no pool
  // sent → the old license's pool does not carry over.
  const moved = str(next().engine) !== str(record.engine);
  if (Object.hasOwn(sent, "licensePool")) patch.licensePool = poolBeside(sent.licensePool, next().engine);
  else if (moved) patch.licensePool = "";
  // A model rides beside the license it was picked for. A NEW model the conversation's resulting
  // license cannot serve is refused; a stored one left behind by a license change in the same
  // request is dropped — a run would ignore it, and every picker would keep showing a stale value.
  const model = str(next().model), runs = runsOn(next());
  const newModel = sent.model !== undefined && sent.model.trim() !== str(record.model);
  if (model && engines.includes(runs)) {
    // The layer's rule for a new name: one that license can serve, of a known shape or on that
    // license's own list.
    if (newModel && (!modelBelongs(model, runs) || !(isValidModel(model) || listedBy(model, runs)))) {
      throw Object.assign(new Error(`model "${model}" is not a ${labelOf(runs)} model`), { status: 400, statusCode: 400 });
    }
    if (!modelBelongs(model, runs) && moved) patch.model = "";
  }
  // An effort belongs to the model that will run: the chosen model, else the one a run of this
  // record resolves to (its template's, else the license's default). The pairing a save that
  // sends either of them leaves stored is judged together, as the gateway Settings form judges
  // its defaults. A NEW pairing the model does not take is refused; one already stored stays on
  // a save that changes neither side of it.
  const effort = str(next().effort), chosen = str(next().model);
  const judged = sent.effort !== undefined || sent.model !== undefined;
  const paired = effort !== str(record.effort) || chosen !== str(record.model) || moved;
  if (judged && effort && paired && engines.includes(runs) && !effortFits(effort, runs, chosen || runsModel(next(), runs))) {
    // Named by its harness: a license an administrator added answers to a name of their own
    // choosing, which says nothing about which models there are.
    const harness = (harnessOf as (engine: unknown) => string)(runs) || runs;
    throw Object.assign(new Error(`effort "${effort}" is not supported by the selected ${labelOf(harness)} model`), { status: 400, statusCode: 400 });
  }
  return patch;
}

/** The four settings as the layer reads them off a record (runtime.ts: the same shapes its definitions read). */
function runtimeDiffs(before: Meta, after: Meta): OutcomeDiff[] {
  const harness = (meta: Meta): string => (harnessOf as (engine: unknown) => string)(meta.engine) || str(meta.engine);
  const license = (meta: Meta): string[] => {
    const engine = str(meta.engine), pool = storedPool(meta.licensePool);
    return !engine ? [] : pool === LICENSE_POOL_ANY ? [LICENSE_POOL_ANY] : [engine, ...(Array.isArray(pool) ? pool : [])];
  };
  return [
    { key: RUNTIME_HARNESS, from: harness(before), to: harness(after) },
    { key: RUNTIME_LICENSE, from: license(before), to: license(after) },
    { key: RUNTIME_MODEL, from: str(before.model), to: str(after.model) },
    { key: RUNTIME_EFFORT, from: str(before.effort), to: str(after.effort) },
  ];
}

const adminRuntimeWriter = (checksLock: boolean): SettingWriter => ({
  async plan(input) {
    const sent = sentOf(input), meta = input.ctx.meta;
    const rules = { checksLock };
    // Asked before anything else is validated, and only for a license other than the stored one.
    if (sent.engine && sent.engine !== meta?.engine) await selectable(sent.engine, { channelId: str(input.target.channelId), meta });
    const stored = meta || {};
    // What the change would do to the stored record alone. The save decides on the record it
    // writes (see the head of this file), so a refusal is the write's to make, in its own order.
    let preview: OutcomeDiff[] = [];
    try { preview = runtimeDiffs(stored, { ...stored, ...runtimePatch(stored, sent, rules) }); } catch { /* refused at the write */ }
    return {
      stored: [
        { field: "engine", setting: RUNTIME_HARNESS, value: str(stored.engine) },
        { field: "licensePool", setting: RUNTIME_LICENSE, value: storedPool(stored.licensePool) },
        { field: "model", setting: RUNTIME_MODEL, value: str(stored.model) },
        { field: "effort", setting: RUNTIME_EFFORT, value: str(stored.effort) },
      ],
      // One form, one save: it replaces what is stored, as every other field of the editor does.
      comparesStored: false,
      preview,
      channel: { patch: (record) => runtimePatch(record, sent, rules), outcomes: runtimeDiffs },
    };
  },
});

const conversationSaves = createSettingsService(SETTINGS, { writers: { runtime: adminRuntimeWriter(true) } });
const directMessageSaves = createSettingsService(SETTINGS, { writers: { runtime: adminRuntimeWriter(false) } });

// ── The save ──────────────────────────────────────────────────────────────────────────────────
/**
 * A sent license, model or effort as the layer takes it. An explicit null is no value of the
 * conversation's own, exactly as "" is: it clears the stored one, as `licensePool: null` does
 * and as the layer reads null on every other door. Anything else that is not text reaches the
 * layer as sent and is refused there ("That value is not text."), never ignored with a 200.
 */
const sentText = (value: unknown): unknown => (value === null ? "" : value);

/** A save's runtime keys, as the layer's definitions take them. A key that was not sent stays as stored. */
function changesOf(body: Body): SettingChange[] {
  const changes: SettingChange[] = [];
  if (Object.hasOwn(body, "engine")) changes.push({ key: RUNTIME_HARNESS, value: sentText(body.engine) });
  if (Object.hasOwn(body, "licensePool")) {
    const pool = body.licensePool;
    const readable = pool == null || typeof pool === "string" || (Array.isArray(pool) && pool.every((item) => typeof item === "string"));
    // Anything else is no selection of licenses: it is refused beside the license, in the same words.
    changes.push({ key: RUNTIME_LICENSE, value: readable ? pool : [""] });
  }
  if (Object.hasOwn(body, "model")) changes.push({ key: RUNTIME_MODEL, value: sentText(body.model) });
  if (Object.hasOwn(body, "effort")) changes.push({ key: RUNTIME_EFFORT, value: sentText(body.effort) });
  return changes;
}

export interface AdminRuntimeSave {
  /**
   * The runtime keys to write over `record` — the record this save replaces, with the save's
   * other changes already on it — or null when it changes none. Synchronous, for the store's
   * write transaction; throws the save's refusals ({ statusCode }).
   */
  channelPatch(record: ChannelSettings): Partial<ChannelSettings> | null;
  // PreparedChange.settled is deliberately not part of this: the route's own audited write is the
  // whole save. This door's writer declares no side effects and the door posts no notice, so
  // settling would only read the record again, after the write and its audit row, where a failed
  // read turns a stored save into an error answer. A writer that declares effects brings it back.
}

/**
 * The runtime keys of one conversation-editor save, prepared: null when the save sent none, a
 * refusal (answered 400 with its text) when the license it names cannot be selected.
 * `meta`: the record the route already read for this save; absent, the stored one is read.
 */
export async function prepareAdminRuntimeSave(input: { body: Body; channelId: string; slug: string; meta?: ChannelSettings | null; checksLock: boolean; actor?: string; request?: { headers?: unknown } }): Promise<AdminRuntimeSave | { refusal: SettingRefusal } | null> {
  const { body, channelId, slug } = input;
  const changes = changesOf(body);
  if (!changes.length) return null;
  // The layer takes a license as text. One that is not was still read by this check, as its text.
  if (body.engine && typeof body.engine !== "string") {
    const meta = input.meta !== undefined ? input.meta : await getChannelMeta(slug) as Meta | null;
    try { await selectable(body.engine, { channelId, meta }); } catch (error) { return { refusal: refusalOf(error, RUNTIME_HARNESS) }; }
  }
  const service = input.checksLock ? conversationSaves : directMessageSaves;
  const target: SettingTarget = { channelId, slug, ...(input.meta !== undefined ? { meta: input.meta } : {}) };
  return service.prepareSettingsChange({ target, scope: "channel", changes }, adminDoor(input.actor, input.request));
}

// ── The reads ─────────────────────────────────────────────────────────────────────────────────
const READS = /^\/settings(?:\/options)?\/?$/;

/**
 * What one conversation runs on, as the layer shows it through this door: mounted by the admin
 * router under `/channels/:channelId` (any conversation's id, a direct message's included),
 * behind that router's signed-in admin session.
 *
 *   GET …/settings            the settings this door may show     { settings: SettingView[] }
 *   GET …/settings/options    one setting's choices, for a draft  { options: SettingOption[] }
 *
 * Reads only. The service's POST is not mounted: the editor saves its whole form in one request
 * (the PUTs this door prepares above), which also re-provisions the conversation's folder.
 */
export function adminConversationSettings(): RequestHandler {
  const resolved = new WeakMap<Request, { target: SettingTarget; door: DoorContext }>();
  // A conversation's settings only: a person's own are the user editor's (PUT /users/:userId).
  const routes = settingsRoutes(async (req) => resolved.get(req)!, undefined, { scopes: ["thread", "channel"] });
  return async (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "GET" || !READS.test(req.path)) return next();
    try {
      const channelId = str(req.params.channelId);
      const entry = await getChannelEntry(channelId) as { slug?: string } | null;
      if (!entry?.slug) return void res.status(404).json({ error: "unknown conversation" });
      resolved.set(req, { target: { channelId, slug: entry.slug }, door: adminDoor(adminActorOf(req), req) });
      routes(req, res, next);
    } catch (error) {
      next(error);
    }
  };
}
