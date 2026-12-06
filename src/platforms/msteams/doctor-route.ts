// Admin-only Teams doctor routes: the Teams adapter's `adminRouter` service (src/platforms/msteams.js,
// contract.js ADAPTER_SERVICES), mounted by src/web/routes/admin.js inside the admin router, behind
// admin authentication.
//
//   GET  /api/teams/doctor            run every check now; no secret is ever in the response
//   POST /api/teams/doctor/reconcile  reconcile Graph subscriptions with Graph's list now
//
// Approving an installer is deliberately NOT here: the page calls the ordinary
// PUT /api/users/:id { approved: true } on the admin's explicit click, with that route's own checks
// and audit. Nothing in this router grants access.
//
// Express is the only static import: the Teams adapter builds this router synchronously and is loaded
// wherever the platform registry is, so settings, the store, the event log and the doctor itself are
// imported when a handler runs (no static cycle through config/settings.js).
import { Router, type Request, type Response } from "express";
import type { DoctorInstaller, GraphSubscriptionsSurface, TeamsDoctorConfig, runTeamsDoctor } from "./doctor.ts";

interface TeamsManager {
  snapshot?: () => { connected?: boolean; error?: string } | null;
  getTransport?: () => { graphSubscriptions?: GraphSubscriptionsSurface | null } | null;
}

const INSTALLER_KINDS = new Set(["installed", "bot-added"]);

// People who installed the app (any scope) or opened its personal chat, newest first, with their
// CURRENT approval state. Read from the recorded lifecycle events; ids and names only.
export async function recentTeamsInstallers(limit = 20): Promise<DoctorInstaller[]> {
  const { recentAuthoredEventRows } = await import("../../util/logger.js");
  const { getUser } = await import("../../config/store.js");
  const { LIFECYCLE_EVENT } = await import("./membership.ts");
  const rows = recentAuthoredEventRows(LIFECYCLE_EVENT) as Array<{ ts: string; author: string; data: string | null }>;
  const seen = new Map<string, DoctorInstaller>();
  for (const row of rows) {
    if (seen.has(row.author) || seen.size >= limit) continue;
    let data: Record<string, unknown> = {};
    try { data = row.data ? JSON.parse(row.data) as Record<string, unknown> : {}; } catch { /* skip malformed */ }
    if (!INSTALLER_KINDS.has(String(data.kind))) continue;
    if (data.kind === "bot-added" && data.scope !== "personal") continue;
    const user = await getUser(row.author) as { name?: string; approved?: boolean; isAdmin?: boolean } | null;
    seen.set(row.author, {
      userId: row.author, name: String(user?.name || data.actorName || row.author).slice(0, 200), scope: String(data.scope || ""),
      at: row.ts, approved: Boolean(user?.approved || user?.isAdmin), admin: Boolean(user?.isAdmin),
    });
  }
  return [...seen.values()];
}

export async function doctorConfig(): Promise<TeamsDoctorConfig> {
  const { resolveTeamsConfig } = await import("../../config/settings.js");
  const { meetingTranscripts, ...config } = resolveTeamsConfig() as Omit<TeamsDoctorConfig, "meetingTranscripts"> & { meetingTranscripts?: { enabled?: boolean } } & Record<string, unknown>;
  // The meeting transcript setting (`teamsMeetingTranscripts`, an object) turns its check on.
  return { ...config, meetingTranscripts: meetingTranscripts?.enabled === true };
}

const runDoctor: typeof runTeamsDoctor = async deps => (await import("./doctor.ts")).runTeamsDoctor(deps);

export function createTeamsDoctorRouter({ transports = null, run = runDoctor, installers = recentTeamsInstallers, readConfig = doctorConfig }: {
  transports?: { msteams?: TeamsManager } | null;
  run?: typeof runTeamsDoctor;
  installers?: () => Promise<DoctorInstaller[]>;
  readConfig?: () => TeamsDoctorConfig | Promise<TeamsDoctorConfig>;
} = {}) {
  const router = Router();
  router.use("/teams/doctor", (_req: Request, res: Response, next: () => void) => { res.set("Cache-Control", "no-store"); next(); });
  const manager = () => transports?.msteams || null;
  const surface = () => manager()?.getTransport?.()?.graphSubscriptions || null;

  router.get("/teams/doctor", async (_req: Request, res: Response) => {
    try {
      const { createTeamsAuth } = await import("./auth.js");
      const report = await run({
        config: await readConfig(),
        connection: manager()?.snapshot?.() || null,
        graphSubscriptions: surface(),
        createAuth: options => createTeamsAuth(options),
        installers,
      });
      res.json(report);
    } catch { res.status(503).json({ error: "The Teams doctor could not run." }); }
  });

  router.post("/teams/doctor/reconcile", async (_req: Request, res: Response) => {
    const graph = surface();
    if (!graph) return void res.status(409).json({ error: "All-message events are not running. Turn them on, Save and Connect Teams first." });
    try {
      const result = await graph.reconcile({ repair: true });
      res.json({ ok: true, result, status: await graph.status() });
    } catch { res.status(503).json({ error: "Graph subscriptions could not be reconciled." }); }
  });
  return router;
}
