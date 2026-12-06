// Admin API for the chat operating manual's admin-saved pages: Settings → Chat operating manual.
// Mounted by ./admin.js inside the admin router, so the admin session and the Origin guard already
// authenticated every request; a signed-out caller gets the admin stack's 401 and a session that
// may not manage the gateway its 403.
//
//   GET  /api/gateway-guide                        every admin-saved page and its state
//   GET  /api/gateway-guide/compare?file=&against= one page's unified diff, against "shipped"
//                                                  (default) or "base" (what shipped changed since)
//   POST /api/gateway-guide/keep   { file }         keep the saved page, marked reviewed
//   POST /api/gateway-guide/reset  { file }         drop the saved page: the shipped one applies
//
// This is a second door to the functions the gateway_guide tool calls (src/gateway/guide.js over
// src/gateway/guide-overrides.ts), never a second implementation. One page per request: resetting
// the whole manual stays a tool action. A file the guide does not accept is a 400, a page nobody
// saved a 404. Each POST writes one audit row naming the admin and the file, never the content, and
// answers with the fresh status.
import { Router, type Request, type Response, type NextFunction } from "express";
import type { GatewayGuideStatus, GuidePage } from "../../../ui/contracts/gateway-guide.ts";
import {
  compareGatewayGuide as compareGuide, gatewayGuideOverrideStatus, guideOverrideDirs, keepGatewayGuide, resetGatewayGuide, validGuideFile,
} from "../../gateway/guide.js";
import { overrideStatusOf, type CompareResult } from "../../gateway/guide-overrides.ts";
import { adminSession } from "../auth.js";
import { adminActorOf } from "../admin-runtime-door.ts";
import { logEvent } from "../../util/logger.js";

const INVALID_FILE = 'Not a page of the chat operating manual. Use "SKILL.md", "references/<name>.md", "scripts/<name>.py|.mjs" or "platforms/<platform>/<name>.md".';
const notSaved = (file: string) => `\`${file}\` is not customized: every conversation already receives the shipped page.`;

// guide.js is plain JavaScript: its option object's inferred type leaves `file` out.
const compareGatewayGuide = compareGuide as (options: { file: string; against: "shipped" | "base" }) => Promise<CompareResult>;

class GuideRouteError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The status answer: every saved page and how many are older than the shipped page. */
export async function guideStatus(read: () => Promise<GuidePage[]> = gatewayGuideOverrideStatus as () => Promise<GuidePage[]>): Promise<GatewayGuideStatus> {
  const files = await read();
  return { files, stale: files.filter((entry) => entry.state === "stale").length };
}

// The page a request names: a valid manual file that an admin saved.
async function savedPage(file: unknown) {
  const f = validGuideFile(typeof file === "string" ? file : "");
  if (!f) throw new GuideRouteError(400, INVALID_FILE);
  const status = await overrideStatusOf(guideOverrideDirs(), f);
  if (!status) throw new GuideRouteError(404, notSaved(f));
  return { file: f, status };
}

// Who acted, as the secrets audit names an admin: `admin:<account>`, and the chat user the account
// is linked to, when it is.
function whoActs(req: Request): { actor: string; userId: string } {
  const account = (adminSession(req) as { account?: { userId?: string | null } } | null)?.account;
  return { actor: adminActorOf(req), userId: account?.userId || "" };
}

export function createGatewayGuideRouter({ log = logEvent }: { log?: typeof logEvent } = {}) {
  const router = Router();
  router.use("/gateway-guide", (_req: Request, res: Response, next: NextFunction) => { res.set("Cache-Control", "no-store"); next(); });
  const fail = (res: Response, next: NextFunction, error: unknown) => {
    if (error instanceof GuideRouteError) return void res.status(error.status).json({ ok: false, error: error.message });
    next(error);
  };
  const audit = async (req: Request, event: string, file: string) => {
    const { actor, userId } = whoActs(req);
    await log(event, { file, actor, author: actor, ...(userId ? { userId } : {}), source: "admin-ui" });
  };

  router.get("/gateway-guide", async (_req, res, next) => {
    try { res.json({ ok: true, ...(await guideStatus()) }); } catch (error) { fail(res, next, error); }
  });

  router.get("/gateway-guide/compare", async (req, res, next) => {
    try {
      const { file } = await savedPage(req.query.file);
      const against = req.query.against === "base" ? "base" : "shipped";
      const result = await compareGatewayGuide({ file, against });
      // A page an admin added, or a base nobody knows: nothing to compare, said in words.
      if (!result.ok) throw new GuideRouteError(409, result.reason);
      res.json({ ok: true, file, against, diff: result.diff, identical: result.identical, truncated: result.omittedHunks > 0 || result.inputClipped });
    } catch (error) { fail(res, next, error); }
  });

  router.post("/gateway-guide/keep", async (req, res, next) => {
    try {
      const { file, status } = await savedPage(req.body?.file);
      if (status.state === "new-page") throw new GuideRouteError(409, `\`${file}\` is a page an admin added: no shipped page has that name, so there is nothing to review it against.`);
      const { actor, userId } = whoActs(req);
      await keepGatewayGuide({ file, by: userId || actor });
      await audit(req, "gateway_guide_kept", file);
      res.json({ ok: true, file, ...(await guideStatus()) });
    } catch (error) { fail(res, next, error); }
  });

  router.post("/gateway-guide/reset", async (req, res, next) => {
    try {
      // Never the whole manual: savedPage refuses an empty or invalid file before anything runs.
      const { file } = await savedPage(req.body?.file);
      await resetGatewayGuide({ file });
      await audit(req, "gateway_guide_reset", file);
      res.json({ ok: true, file, ...(await guideStatus()) });
    } catch (error) { fail(res, next, error); }
  });

  return router;
}
