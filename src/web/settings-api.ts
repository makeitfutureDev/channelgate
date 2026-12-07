// Settings as JSON: the three functions of the settings service (src/gateway/settings/service.ts)
// for a browser page. Built once here; a page mounts it under its own authentication and tells
// it who is asking:
//
//   GET  <base>/settings            what this door may show             { settings: SettingView[] }
//   GET  <base>/settings/options    the choices of one setting           { options: SettingOption[] }
//   POST <base>/settings            change settings                      SettingsChangeResult
//
// `resolve(req)` is the mounting page's whole contribution: the target (which conversation,
// session or person) and the door (the verified account, the page's own admission, its surface).
// Nothing in a request names either. A request says only WHICH settings, at which scope, and the
// new values: every rule about who may see or change them is the service's. A refusal answers
// with its code's status and { ok: false, refusal }, for a read the page's own admission refused
// as for a change.
//
// Nothing here reads a store, and a secret's value is never in an answer: a view carries
// { configured } and, on a page that may show it, the last four characters. A change to who may
// use or manage a conversation runs inside that conversation's membership lock
// (src/platforms/membership-lock.ts), from the roster check to the write, as on every door.
import express, { Router, type Request, type Response } from "express";
import { SETTINGS } from "../gateway/settings/registry.ts";
import * as settings from "../gateway/settings/service.ts";
import { withChannelMembershipLock } from "../platforms/membership-lock.ts";
import type { DoorContext, SettingRefusal, SettingScope, SettingTarget, SettingValue } from "../gateway/settings/types.ts";

export type SettingsResolver = (req: Request) => Promise<{ target: SettingTarget; door: DoorContext }>;
/** The three service functions the routes call (a page serves the built-in ones). */
export type SettingsApiService = Pick<settings.SettingsService, "describeSettings" | "settingOptions" | "changeSettings">;

const SCOPES: readonly SettingScope[] = ["thread", "channel", "person", "gateway"];
const GROUPS: readonly string[] = ["runtime", "posture", "access", "policy", "personal", "workspace", "vpn", "directory"];
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * What a refusal answers with: the request was wrong (400), not allowed — for this person, or by
 * the deployment whoever asks (403) — made on values that moved (409), or not built (501).
 */
const STATUS: Record<SettingRefusal["code"], number> = {
  unknown: 400, invalid: 400, "not-applicable": 400,
  door: 403, card: 403, authority: 403, withheld: 403,
  stale: 409,
  unavailable: 501,
};

/** A read the door's admission refused answers like a refused change; anything else is the page's error. */
function readRefused(error: unknown, res: Response): void {
  if (!(error instanceof settings.SettingsReadRefused)) throw error;
  res.status(STATUS[error.refusal.code]).json({ ok: false, refusal: error.refusal });
}

function plainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export interface SettingsRoutesOptions {
  /** The scopes this page serves; a request for another is refused, and a listing without a scope holds only these. Default: every scope. */
  scopes?: readonly SettingScope[];
}

export function settingsRoutes(resolve: SettingsResolver, service: SettingsApiService = settings, { scopes = SCOPES }: SettingsRoutesOptions = {}): Router {
  const router = Router();
  const scopeOf = (value: unknown): SettingScope | null => (scopes.includes(value as SettingScope) ? value as SettingScope : null);

  router.get("/settings", async (req: Request, res: Response) => {
    const scope = req.query.scope === undefined ? undefined : scopeOf(req.query.scope);
    if (scope === null) return void res.status(400).json({ error: "Unknown scope." });
    const group = text(req.query.group);
    if (group && !GROUPS.includes(group)) return void res.status(400).json({ error: "Unknown group." });
    const keys = text(req.query.keys).split(",").map((key) => key.trim()).filter(Boolean);
    const { target, door } = await resolve(req);
    try {
      const views = await service.describeSettings(target, door, { ...(scope ? { scope } : {}), ...(group ? { group } : {}), ...(keys.length ? { keys } : {}) });
      res.json({ settings: views.filter((view) => scopes.includes(view.scope)) });
    } catch (error) { readRefused(error, res); }
  });

  router.get("/settings/options", async (req: Request, res: Response) => {
    const scope = scopeOf(req.query.scope), key = text(req.query.key);
    if (!scope || !key) return void res.status(400).json({ error: "Name a setting (key) and its scope." });
    // The values chosen so far in the form, so a list can depend on them (a model list on the license).
    let draft: Record<string, unknown> | null = {};
    if (req.query.draft !== undefined) {
      try { draft = plainObject(JSON.parse(text(req.query.draft))); } catch { draft = null; }
      if (!draft) return void res.status(400).json({ error: "The draft is not a JSON object." });
    }
    const { target, door } = await resolve(req);
    try {
      res.json({ options: await service.settingOptions(key, scope, target, door, draft as Record<string, SettingValue>) });
    } catch (error) { readRefused(error, res); }
  });

  router.post("/settings", express.json({ limit: "64kb" }), async (req: Request, res: Response) => {
    const body = plainObject(req.body) || {};
    const scope = scopeOf(body.scope);
    if (!scope) return void res.status(400).json({ error: "Unknown scope." });
    if (!Array.isArray(body.changes) || !body.changes.length || body.changes.some((change) => !plainObject(change) || typeof (change as { key?: unknown }).key !== "string")) {
      return void res.status(400).json({ error: "Send the changes as a list of { key, value }." });
    }
    const expected = body.expected === undefined ? undefined : plainObject(body.expected);
    if (expected === null) return void res.status(400).json({ error: "`expected` is not a JSON object." });
    const changes = (body.changes as { key: string; value?: unknown }[]).map(({ key, value }) => ({ key, value }));
    const { target, door } = await resolve(req);
    const change = () => service.changeSettings({ target, scope, changes, ...(expected ? { expected: expected as Record<string, SettingValue> } : {}) }, door);
    const changesAccess = Boolean(target.channelId) && changes.some(({ key }) => SETTINGS.get(key)?.group === "access");
    const result = changesAccess ? await withChannelMembershipLock(target.channelId, change) : await change();
    res.status(result.ok ? 200 : STATUS[result.refusal.code]).json(result);
  });

  return router;
}
