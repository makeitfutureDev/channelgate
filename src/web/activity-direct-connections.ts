import type { Request, Response, Router } from "express";
import { directInventory, beginDirectOAuth, completeDirectOAuth, directCallbackSession, removeDirectConnection, DirectConnectionError, DIRECT_CALLBACK_PATH } from "../gateway/direct-connections.ts";
import { directRow } from "../gateway/direct-connections-store.ts";
import { listDirectApprovals, answerDirectApproval, cancelDirectApprovals } from "../gateway/direct-elicitation.ts";

interface Session { ownerId: string; origin: string }
interface Page { context(req: Request): Promise<{ session: Session }>; csrfOk(req: Request, session: Session): boolean }
const errorReply = (res: Response, error: unknown) => {
  const e = error as { status?: number };
  const status = error instanceof DirectConnectionError ? error.status : [401, 403].includes(e.status || 0) ? e.status! : 503;
  return res.status(status).json({ error: error instanceof DirectConnectionError ? error.message : status === 401 || status === 403 ? "Your Activity session has ended." : "Direct connections are unavailable. Try again." });
};
const cleanQuery = (req: Request) => { if (Object.keys(req.query).length) throw new DirectConnectionError("This request takes no query parameters."); };
function body(req: Request, allowed: string[]): Record<string, unknown> {
  cleanQuery(req);
  const value = req.body ?? {};
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new DirectConnectionError("Invalid connection request.");
  return value;
}
export function registerActivityDirectConnectionRoutes(router: Router, page: Page): void {
  // Fixed public redirect URI. It only routes to the cookie-scoped Activity callback; no tokens
  // are exchanged until that route authenticates the original browser and consumes its state.
  router.get(DIRECT_CALLBACK_PATH.replace(/^\/activity/, ""), (req, res) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    const state = typeof req.query.state === "string" ? req.query.state : "", sessionId = directCallbackSession(state);
    if (!sessionId) { res.status(400).send("This sign-in expired. Return to Connections and start again."); return; }
    const query = new URLSearchParams({ state, code: typeof req.query.code === "string" ? req.query.code : "" });
    res.redirect(303, `/activity/${encodeURIComponent(sessionId)}/api/direct-connections/callback?${query}`);
  });
  router.get("/:id/api/direct-connections/callback", async (req, res) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    try {
      const { session } = await page.context(req);
      await completeDirectOAuth({ ownerId: session.ownerId, sessionId: String(req.params.id), origin: session.origin,
        state: typeof req.query.state === "string" ? req.query.state : "", code: typeof req.query.code === "string" ? req.query.code : "",
        authorize: async () => { if ((await page.context(req)).session !== session) throw new DirectConnectionError("Your Activity session changed.", 401); } });
      res.redirect(303, `/activity/${encodeURIComponent(String(req.params.id))}/settings/connections`);
    } catch (error) {
      const code = (error as { status?: number }).status;
      const status = error instanceof DirectConnectionError ? error.status : code === 401 || code === 403 ? code : 503;
      res.status(status).type("text").send(error instanceof DirectConnectionError ? error.message : "Sign-in could not be completed. Return to Connections and try again.");
    }
  });
  router.get("/:id/api/direct-connections", async (req, res) => {
    try {
      cleanQuery(req); const { session } = await page.context(req);
      const result = await directInventory(session.ownerId, session.origin);
      await page.context(req);
      res.json({ ...result, approvals: listDirectApprovals(session.ownerId) });
    } catch (error) { errorReply(res, error); }
  });
  const write = async (req: Request) => {
    const { session } = await page.context(req);
    if (!page.csrfOk(req, session)) throw new DirectConnectionError("Refresh your Activity session and try again.", 403);
    return session;
  };
  router.post("/:id/api/direct-connections", async (req, res) => {
    try {
      const session = await write(req), value = body(req, ["provider", "alias", "permissions"]);
      if (typeof value.provider !== "string" || (value.alias !== undefined && typeof value.alias !== "string") || (value.permissions !== undefined && typeof value.permissions !== "string")) throw new DirectConnectionError("Choose a provider and access level.");
      res.json(await beginDirectOAuth({ ownerId: session.ownerId, sessionId: String(req.params.id), origin: session.origin, provider: value.provider, alias: value.alias as string | undefined, permissions: value.permissions as string | undefined }));
    } catch (error) { errorReply(res, error); }
  });
  router.post("/:id/api/direct-connections/:connectionId/reconnect", async (req, res) => {
    try {
      const session = await write(req); body(req, []);
      const row = directRow(session.ownerId, String(req.params.connectionId));
      if (!row) throw new DirectConnectionError("This connection is unavailable.", 404);
      res.json(await beginDirectOAuth({ ownerId: session.ownerId, sessionId: String(req.params.id), origin: session.origin, provider: row.provider, connectionId: row.id }));
    } catch (error) { errorReply(res, error); }
  });
  router.delete("/:id/api/direct-connections/:connectionId", async (req, res) => {
    try {
      const session = await write(req); body(req, []);
      await removeDirectConnection(session.ownerId, String(req.params.connectionId));
      cancelDirectApprovals(session.ownerId, String(req.params.connectionId)); res.json({ ok: true });
    } catch (error) { errorReply(res, error); }
  });
  router.post("/:id/api/direct-connections/approvals/:approvalId", async (req, res) => {
    try {
      const session = await write(req), value = body(req, ["action", "content"]);
      answerDirectApproval(session.ownerId, String(req.params.approvalId), value); res.json({ ok: true });
    } catch (error) { errorReply(res, error); }
  });
}
