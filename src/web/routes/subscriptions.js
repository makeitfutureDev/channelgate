import express, { Router } from "express";
import { readSubscriptionUsage } from "../../gateway/subscription-usage.js";
import { publicSignIn, renewSubscriptionLogin, subscriptionSignIn } from "../../gateway/subscription-signin.ts";
import { logEvent } from "../../util/logger.js";
import { licenseDefaultFacts } from "../../gateway/default-license.ts";

const ADMIN_UI = "admin-ui";

// Mounted behind the existing admin identity gate, never exposed through public health/MCP.
// The Activity dashboard reads the same usage without these admin actions.
export function createSubscriptionsRouter({ readUsage = readSubscriptionUsage, signInFor = subscriptionSignIn, log = logEvent, readDefaults = licenseDefaultFacts } = {}) {
  const router = Router();
  const signInTarget = (req) => {
    const target = signInFor(String(req.params.engine || ""));
    if (!target) throw Object.assign(new Error("This license cannot be signed in from here."), { statusCode: 404 });
    return target;
  };
  const fail = (res, next, error) => {
    const status = error?.statusCode || error?.status;
    if (Number.isInteger(status) && status >= 400 && status < 500) return res.status(status).json({ error: error.message });
    return next(error);
  };

  router.get("/subscriptions", async (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      const usage = await readUsage();
      let defaults = null;
      try { defaults = await readDefaults(); } catch { /* the reading stays usable */ }
      const subscriptions = (usage.subscriptions || []).map((row) => {
        let signIn = null;
        try { signIn = publicSignIn(signInFor(row.provider)); } catch { /* the reading stays usable */ }
        return { ...row, signIn, defaults: defaults?.licenses?.[row.provider] || null };
      });
      res.json({ ...usage, subscriptions });
    } catch (error) { next(error); }
  });

  // Sign a license's subscription login in again: Claude by a pasted code, Codex by a device
  // code. The responses carry a phase, an authorize URL or a device code — never a credential.
  router.get("/subscriptions/:engine/login", async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      const target = signInTarget(req);
      if (!target.status) return res.status(400).json({ error: "This license is signed in with the command shown." });
      res.json({ flow: target.flow, ...(await target.status()) });
    } catch (error) { fail(res, next, error); }
  });
  router.post("/subscriptions/:engine/login", express.json({ limit: "16kb" }), async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      const target = signInTarget(req);
      if (typeof req.body?.code === "string") {
        if (!target.submit) return res.status(400).json({ error: "This sign-in does not take a code." });
        return res.json({ flow: target.flow, ...target.submit(req.body.code) });
      }
      if (!target.start) return res.status(400).json({ error: "This license is signed in with the command shown." });
      const status = await target.start({
        onAuthenticated: () => log("engine_license_signed_in", { license: target.engine, harness: target.harness, via: "subscriptions", author: ADMIN_UI }),
      });
      res.status(202).json({ flow: target.flow, ...status });
    } catch (error) { fail(res, next, error); }
  });
  router.delete("/subscriptions/:engine/login", (req, res, next) => {
    try {
      const target = signInTarget(req);
      res.json({ cancelled: target.cancel ? target.cancel() : false });
    } catch (error) { fail(res, next, error); }
  });

  // Renew the access token the way a turn would, without a new sign-in.
  router.post("/subscriptions/:engine/renew", async (req, res, next) => {
    try {
      const target = signInTarget(req);
      if (!target.renewable) return res.status(400).json({ error: "This login cannot be renewed from here. Sign it in again." });
      const result = await renewSubscriptionLogin(target);
      await log("engine_license_renewed", { license: target.engine, harness: target.harness, renewed: result.renewed, author: ADMIN_UI });
      res.json(result);
    } catch (error) { fail(res, next, error); }
  });
  return router;
}
