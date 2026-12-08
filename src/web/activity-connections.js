// Cookie-authenticated Activity endpoints. The Activity context owns the person/workspace;
// callers never select another user's identity or an OAuth callback.
import { activityConnectionInventory, activityConnectionApps, createActivityConnection, deleteActivityConnection, reconnectActivityConnection, renameActivityConnection, settleActivityReconnects, ActivityConnectionsError } from "../gateway/activity-connections.js";

export function registerActivityConnectionRoutes(router, { context, csrfOk, services = {} }) {
  const inventory = services.inventory || activityConnectionInventory;
  const apps = services.apps || activityConnectionApps;
  const create = services.create || createActivityConnection;
  const remove = services.remove || deleteActivityConnection;
  const reconnect = services.reconnect || reconnectActivityConnection;
  const settle = services.settle || settleActivityReconnects;
  const rename = services.rename || renameActivityConnection;
  const sameSession = (req, session) => async () => { const current = await context(req); if (current.session !== session) throw Object.assign(new Error("Activity session changed"), { status: 401 }); };
  const emptyBody = (req) => !Object.keys(req.query).length && (!req.body || (typeof req.body === "object" && !Array.isArray(req.body) && !Object.keys(req.body).length));
  const errorReply = (res, error) => {
    const status = [401, 403].includes(error.status) ? error.status : error instanceof ActivityConnectionsError ? error.status : 503;
    return res.status(status).json({ error: error instanceof ActivityConnectionsError ? error.message : status === 401 || status === 403 ? "Your Activity session has ended." : "Connections are unavailable. Please try again." });
  };
  router.get("/:id/api/connections", async (req, res) => {
    try {
      const { session } = await context(req);
      const result = await inventory({ ownerId: session.ownerId, teamId: session.teamId });
      await context(req);
      return res.json(result);
    } catch (error) { return errorReply(res, error); }
  });
  router.get("/:id/api/connections/apps", async (req, res) => {
    try {
      const { session } = await context(req);
      const result = await apps({ query: req.query.query ?? "", cursor: req.query.cursor ?? "", ownerId: session.ownerId, teamId: session.teamId });
      await context(req);
      return res.json(result);
    } catch (error) { return errorReply(res, error); }
  });
  router.post("/:id/api/connections", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session) || !req.headers["x-cg-csrf"]) return res.status(403).json({ error: "Refresh your Activity session and try again." });
      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !["app", "alias"].includes(key))) {
        return res.status(400).json({ error: "Choose an application and optional account alias." });
      }
      const result = await create({ ownerId: session.ownerId, teamId: session.teamId, sessionId: req.params.id,
        app: body.app, alias: body.alias ?? "",
        callbackUrl: `${session.origin}/activity/${encodeURIComponent(req.params.id)}/settings/connections`,
        authorize: async () => { const current = await context(req); if (current.session !== session) throw Object.assign(new Error("Activity session changed"), { status: 401 }); },
      });
      await context(req);
      return res.json(result);
    } catch (error) { return errorReply(res, error); }
  });
  // A new sign-in that will take a lapsed account's place (gateway/connection-reconnect.ts).
  router.post("/:id/api/connections/:connectionId/reconnect", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session) || !req.headers["x-cg-csrf"]) return res.status(403).json({ error: "Refresh your Activity session and try again." });
      if (!emptyBody(req)) return res.status(400).json({ error: "Reconnect a connection using its account ID only." });
      const result = await reconnect({ ownerId: session.ownerId, teamId: session.teamId, sessionId: req.params.id, connectionId: req.params.connectionId,
        callbackUrl: `${session.origin}/activity/${encodeURIComponent(req.params.id)}/settings/connections`, authorize: sameSession(req, session) });
      await context(req);
      return res.json(result);
    } catch (error) { return errorReply(res, error); }
  });
  // Puts the person's reconnected accounts in place once their new sign-in is active.
  router.post("/:id/api/connections/reconnects", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session) || !req.headers["x-cg-csrf"]) return res.status(403).json({ error: "Refresh your Activity session and try again." });
      if (!emptyBody(req)) return res.status(400).json({ error: "This request takes no input." });
      const result = await settle({ ownerId: session.ownerId, teamId: session.teamId, authorize: sameSession(req, session) });
      await context(req);
      return res.json(result);
    } catch (error) { return errorReply(res, error); }
  });
  // A new alias for one of the person's own accounts. The account comes from the path, the alias
  // from the body, and nothing else is accepted.
  router.put("/:id/api/connections/:connectionId/alias", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session) || !req.headers["x-cg-csrf"]) return res.status(403).json({ error: "Refresh your Activity session and try again." });
      const body = req.body;
      if (Object.keys(req.query).length || !body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || typeof body.alias !== "string") {
        return res.status(400).json({ error: "Send the new alias and nothing else." });
      }
      const result = await rename({ ownerId: session.ownerId, teamId: session.teamId, connectionId: req.params.connectionId, alias: body.alias, authorize: sameSession(req, session) });
      await context(req);
      return res.json(result);
    } catch (error) { return errorReply(res, error); }
  });
  router.delete("/:id/api/connections/:connectionId", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session) || !req.headers["x-cg-csrf"]) return res.status(403).json({ error: "Refresh your Activity session and try again." });
      if (Object.keys(req.query).length || (req.body && (typeof req.body !== "object" || Array.isArray(req.body) || Object.keys(req.body).length))) {
        return res.status(400).json({ error: "Delete a connection using its account ID only." });
      }
      const result = await remove({ ownerId: session.ownerId, teamId: session.teamId, connectionId: req.params.connectionId,
        authorize: async () => { const current = await context(req); if (current.session !== session) throw Object.assign(new Error("Activity session changed"), { status: 401 }); },
      });
      await context(req);
      return res.json(result);
    } catch (error) { return errorReply(res, error); }
  });
}
