// How an open dashboard tab learns which release the server serves, and how the server refuses a
// tab that runs a revoked one. Shared by the Activity router (./activity.js) and the admin app
// (./app.js).
//
// - Release headers. An AUTHORIZED JSON response (status below 400) carries X-CG-UI (the current
//   release revision), X-CG-API (UI_API_VERSION) and X-CG-UI-Epoch (its security epoch). Never a
//   401 or 403, never an unauthenticated route, never a webhook, never /ui.
// - The epoch gate. A release page sends the revision it runs as `X-CG-UI-Client` (and `?ui=` on
//   an EventSource URL). A revision the server no longer serves whose epoch is below the current
//   one (or, once the epoch is above 0, one it does not know) is refused with 409
//   `{ code: "ui_reload_required" }`, reads and writes alike, and its stream is told
//   `reload-required` and closed. A request without the header is the server-rendered legacy code
//   of the running server, and passes.
// - The `release` stream event, `{ ui, api, epoch }`: on connect, whenever the served release
//   changes, and every minute, so a tab that only listens to a stream learns of a release too.
import type { NextFunction, Request, Response } from "express";
import type { UiStore } from "./ui-assets.ts";
import { UI_API_VERSION } from "./ui-contract.ts";

export const UI_CLIENT_HEADER = "x-cg-ui-client";
export const UI_RELOAD_REQUIRED = "ui_reload_required";
const REVISION = /^[0-9a-f]{64}$/;

export interface ReleaseFacts { ui: string; api: number; epoch: number }

// The served release as a tab is told it. A refused or missing release has no revision.
export function releaseFacts(ui: UiStore): ReleaseFacts {
  try {
    const release = ui.current();
    return { ui: release?.revision ?? "", api: UI_API_VERSION, epoch: release?.epoch ?? 0 };
  } catch {
    return { ui: "", api: UI_API_VERSION, epoch: 0 };
  }
}

// Whether a tab running `revision` must reload before the server answers it.
export function staleClient(ui: UiStore, revision: unknown) {
  if (typeof revision !== "string" || !revision) return false;
  let current;
  try { current = ui.current(); } catch { return false; }
  if (!current || revision === current.revision) return false;
  const epoch = REVISION.test(revision) ? ui.epochOf(revision) : undefined;
  return epoch === undefined ? current.epoch > 0 : epoch < current.epoch;
}

// Adds the release headers to every JSON response of the requests `authorized` admits.
export function releaseHeaders(ui: UiStore, authorized: (req: Request) => boolean) {
  return (req: Request, res: Response, next: NextFunction) => {
    const json = res.json.bind(res);
    res.json = (body?: unknown) => {
      if (res.statusCode < 400 && !res.headersSent && authorized(req)) {
        const facts = releaseFacts(ui);
        res.set({ "X-CG-UI": facts.ui, "X-CG-API": String(facts.api), "X-CG-UI-Epoch": String(facts.epoch) });
      }
      return json(body);
    };
    next();
  };
}

export function reloadRequired(res: Response) {
  return res.status(409).json({ code: UI_RELOAD_REQUIRED, error: "This page runs a dashboard version that is no longer allowed. Reload the page to continue." });
}

// Refuses a request from a tab whose release was revoked.
export function epochGate(ui: UiStore) {
  return (req: Request, res: Response, next: NextFunction) => (staleClient(ui, req.get(UI_CLIENT_HEADER)) ? reloadRequired(res) : next());
}

// The `release` events of one stream, from the moment its access was checked. `client` is the
// revision the tab runs (`?ui=`); a stale one is told `reload-required` and `onStale` closes the
// stream. Returns a stop function.
export function releaseEvents(ui: UiStore, write: (chunk: string) => unknown, { client, onStale, pollMs = 1000, everyMs = 60_000, now = Date.now }:
  { client?: unknown; onStale: () => void; pollMs?: number; everyMs?: number; now?: () => number }) {
  let last = "", sentAt = 0, stopped = false;
  const check = () => {
    if (stopped) return;
    const facts = JSON.stringify(releaseFacts(ui));
    if (facts !== last || now() - sentAt >= everyMs) {
      last = facts; sentAt = now();
      write(`event: release\ndata: ${facts}\n\n`);
    }
    if (staleClient(ui, client)) {
      stop();
      write("event: reload-required\ndata: {}\n\n");
      onStale();
    }
  };
  const timer = setInterval(check, pollMs);
  timer.unref?.();
  function stop() { stopped = true; clearInterval(timer); }
  check();
  return stop;
}
