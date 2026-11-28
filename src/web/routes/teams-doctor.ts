// Admin-only Teams doctor routes (mounted inside the admin router, behind admin authentication).
//
//   GET  /api/teams/doctor            run every check now; no secret is ever in the response
//   POST /api/teams/doctor/reconcile  reconcile Graph subscriptions with Graph's list now
//
// Approving an installer is deliberately NOT here: the page calls the ordinary
// PUT /api/users/:id { approved: true } on the admin's explicit click, with that route's own checks
// and audit. Nothing in this router grants access.
import { Router, type Request, type Response } from "express";
import { resolveTeamsConfig, getSettings } from "../../config/settings.js";
import { getUser } from "../../config/store.js";
import { getDb } from "../../db/index.js";
import { createTeamsAuth } from "../../platforms/msteams/auth.js";
import { LIFECYCLE_EVENT } from "../../platforms/msteams/membership.ts";
import { runTeamsDoctor, type DoctorInstaller, type GraphSubscriptionsSurface, type TeamsDoctorConfig } from "../../platforms/msteams/doctor.ts";

interface TeamsManager {
  snapshot?: () => { connected?: boolean; error?: string } | null;
  getTransport?: () => { graphSubscriptions?: GraphSubscriptionsSurface | null } | null;
}

const INSTALLER_KINDS = new Set(["installed", "bot-added"]);

// People who installed the app (any scope) or opened its personal chat, newest first, with their
// CURRENT approval state. Read from the recorded lifecycle events; ids and names only.
export async function recentTeamsInstallers(limit = 20): Promise<DoctorInstaller[]> {
  const rows = getDb().prepare("SELECT ts, author, data FROM events WHERE event = ? AND author != '' ORDER BY id DESC LIMIT 500")
    .all(LIFECYCLE_EVENT) as Array<{ ts: string; author: string; data: string | null }>;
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

function doctorConfig(): TeamsDoctorConfig {
  const config = resolveTeamsConfig() as TeamsDoctorConfig & Record<string, unknown>;
  const settings = getSettings() as Record<string, unknown>;
  // Meeting transcripts ship separately; whichever flag that feature stores turns its check on.
  const transcripts = config.meetingTranscripts === true || settings.teamsMeetingTranscripts === true || settings.teamsTranscriptsEnabled === true;
  return { ...config, meetingTranscripts: transcripts };
}

export function createTeamsDoctorRouter({ transports = null, run = runTeamsDoctor, installers = recentTeamsInstallers, readConfig = doctorConfig }: {
  transports?: { msteams?: TeamsManager } | null;
  run?: typeof runTeamsDoctor;
  installers?: () => Promise<DoctorInstaller[]>;
  readConfig?: () => TeamsDoctorConfig;
} = {}) {
  const router = Router();
  router.use("/teams/doctor", (_req: Request, res: Response, next: () => void) => { res.set("Cache-Control", "no-store"); next(); });
  const manager = () => transports?.msteams || null;
  const surface = () => manager()?.getTransport?.()?.graphSubscriptions || null;

  router.get("/teams/doctor", async (_req: Request, res: Response) => {
    try {
      const report = await run({
        config: readConfig(),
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
