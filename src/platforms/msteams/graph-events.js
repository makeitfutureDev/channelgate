// Microsoft Graph basic notifications. Credentials and subscription state stay daemon-side.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { teamsActivationFingerprint } from "../../config/chat-config/teams-reactions.ts";
import { createGraphClient } from "./graph-request.ts";
import { planReconcile, subscriptionResourceKind } from "./graph-reconcile.ts";

const GRAPH = "https://graph.microsoft.com";
const LIFETIME = 55 * 60_000;
const RENEW_AFTER = 20 * 60_000;
const RECONCILE_EVERY = 60 * 60_000;
const MAX_LIST_PAGES = 20;
const SAFE_ID = /^[A-Za-z0-9:@._-]+$/;
const safeId = value => typeof value === "string" && value !== "." && value !== ".." && value.length <= 1024 && SAFE_ID.test(value);
// Graph's endpoint-validation challenge must be echoed back verbatim as text/plain, which makes the
// callback a reflection point. It is answered ONLY while this daemon is creating a subscription
// (Graph validates the notificationUrl synchronously inside that POST; the grace covers a request
// that timed out on our side while Graph was still validating), only for a request that carries no
// notification batch, and only when the token uses the characters Graph sends ("Validation: Testing
// client application reachability for subscription Request-Id: <guid>" — letters, digits, spaces,
// ':' and '-'; base64 punctuation is admitted for a future opaque form). No markup character can be
// reflected, and the response is text/plain; charset=utf-8 with nosniff and no-store.
const VALIDATION_TOKEN = /^[A-Za-z0-9 :._+/=-]{1,4096}$/;
const VALIDATION_GRACE_MS = 2 * 60_000;
function hasNotificationBody(body) {
  if (body == null || body === "") return false;
  if (Buffer.isBuffer(body)) return body.length > 0;
  if (typeof body === "object") return Object.keys(body).length > 0;
  return true;
}
function segments(resource) {
  if (typeof resource !== "string" || resource.length > 8192) return null;
  try {
    const path = resource.replace(/^\//, "").replace(/\('([^']+)'\)/g, "/$1");
    const parts = path.split("/").map(decodeURIComponent);
    return parts.every(safeId) ? parts : null;
  } catch { return null; }
}
function baseResource(resource) {
  const parts = segments(resource);
  if (!parts) throw new Error("Invalid Teams Graph subscription resource");
  const chat = parts.length === 3 && parts[0] === "chats" && parts[2] === "messages";
  const channel = parts.length === 5 && parts[0] === "teams" && parts[2] === "channels" && parts[4] === "messages";
  if (!chat && !channel) throw new Error("Invalid Teams Graph subscription resource");
  return { parts, apiVersion: chat ? "beta" : "v1.0", resource: `/${parts.map(encodeURIComponent).join("/")}` };
}
function messagePath(notification, row) {
  const base = baseResource(row.resource).parts;
  const parts = segments(notification.resource);
  if (!parts || base.some((part, i) => parts[i] !== part)) return null;
  const suffix = parts.slice(base.length);
  const root = suffix.length === 1;
  const reply = base[0] === "teams" && suffix.length === 3 && suffix[1] === "replies";
  if (!root && !reply) return null;
  if (notification.resourceData?.id !== suffix.at(-1)) return null;
  return `/${parts.map(encodeURIComponent).join("/")}`;
}
function sameSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || a.length > 128 || b.length > 128) return false;
  const aa = Buffer.from(a), bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}

export function createTeamsGraphEvents({ auth, notificationUrl, tenantId, store, onMessage, enqueueNotifications = null, fetchImpl = fetch, sleep, now = Date.now, log = () => {}, observe = () => {}, intervalMs = 60_000, reconcileIntervalMs = RECONCILE_EVERY, appId = "", isKnownRemote = () => false, getActivationReactions = () => undefined, getActivationVersion = () => '' } = {}) {
  const endpoint = new URL(notificationUrl);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash) throw new Error("Teams Graph notifications need a public HTTPS URL");
  if (!tenantId || !auth?.token || !store?.list || !store?.put || !onMessage) throw new Error("Teams Graph event dependencies are incomplete");
  let timer = null;
  // Subscription creations in flight, and until when a validation challenge is still expected.
  let creating = 0;
  let validationOpenUntil = 0;
  const validationExpected = () => creating > 0 || now() <= validationOpenUntil;
  // Operational evidence must not alter authentication, acknowledgment or retry behavior.
  // Callers receive only bounded counts, fixed reasons and already authenticated target IDs.
  function note(event, fields) {
    try { void Promise.resolve(observe(`teams_graph_callback_${event}`, fields)).catch(() => {}); }
    catch { /* telemetry is best-effort */ }
  }
  // Subscription maintenance evidence (reconcile outcomes) under its own event names.
  function audit(event, fields) {
    try { void Promise.resolve(observe(event, fields)).catch(() => {}); }
    catch { /* telemetry is best-effort */ }
  }
  let lastReconcile = null;
  let lastReconcileAt = -Infinity;
  let chain = Promise.resolve();
  const serialized = action => {
    const next = chain.then(action);
    chain = next.catch(() => {});
    return next;
  };
  // Retry-After, the single 401 token refresh and the 429/503-only retry rule live in the shared
  // Graph helper. Subscription creation is a POST and is therefore never retried after a 503.
  const graph = createGraphClient({ auth, fetchImpl, now, timeoutMs: 8_000, ...(sleep ? { sleep } : {}),
    onRetry: note => log("Teams Graph request throttled; retrying", { status: note.status, delayMs: note.delayMs }) });
  async function request(version, path, method = "GET", body) {
    return graph.json(`${GRAPH}/${version}${path}`, { method, ...(body ? { body } : {}) });
  }
  // Persist before fetching history or reusing a live subscription. Once set, this survives
  // renewals/restarts; newly recognized aliases must never activate pre-upgrade reactions.
  async function prepareReactionAliases(row) {
    const prepared = { ...row };
    let changed = false;
    for (const field of ['reactionAliasesStartedAt', 'alienReactionStartedAt', 'graphRobotStartedAt', 'reactionSnapshotsStartedAt', 'controlSnapshotsStartedAt']) {
      if (Number.isFinite(Date.parse(prepared[field]))) continue;
      prepared[field] = new Date(now()).toISOString();
      changed = true;
    }
    const fingerprint = teamsActivationFingerprint(getActivationReactions());
    const version = getActivationVersion();
    if (prepared.activationReactionsFingerprint !== fingerprint || prepared.activationReactionsVersion !== version || !Number.isFinite(Date.parse(prepared.activationReactionsStartedAt))) {
      prepared.activationReactionsFingerprint = fingerprint;
      prepared.activationReactionsVersion = version;
      // A saved setting's timestamp admits the first genuine addition after the save.
      // Using notification-fetch time would discard that first reaction on every change.
      prepared.activationReactionsStartedAt = new Date(Number.isFinite(Date.parse(version)) ? Date.parse(version) : now()).toISOString();
      changed = true;
    }
    if (!changed) return row;
    await store.put(prepared);
    return prepared;
  }
  async function maintain(row) {
    row = await prepareReactionAliases(row);
    const { resource, apiVersion, parts } = baseResource(row.resource);
    // The JSON subscription selector is an identifier, not an HTTP request path. Keep
    // literal Teams IDs here; message GET paths still percent-encode each path segment.
    const subscriptionResource = `/${parts.join('/')}`;
    const current = now();
    const sameEndpoint = row.notificationUrl === endpoint.href;
    if (sameEndpoint && row.subscriptionId && Date.parse(row.expiresAt) > current && Number(row.renewedAt || 0) + RENEW_AFTER > current) return row;
    const expiresAt = new Date(current + LIFETIME).toISOString();
    let result;
    if (sameEndpoint && row.subscriptionId && Date.parse(row.expiresAt) > current) {
      try { result = await request(apiVersion, `/subscriptions/${encodeURIComponent(row.subscriptionId)}`, "PATCH", { expirationDateTime: expiresAt }); }
      catch (error) { if (error.status !== 404) throw error; }
    }
    if (!result) {
      const retiredId = !sameEndpoint && row.subscriptionId || row.retiredSubscriptionId;
      if (retiredId) {
        row = { ...row, retiredSubscriptionId: retiredId };
        try {
          await request(apiVersion, `/subscriptions/${encodeURIComponent(retiredId)}`, "DELETE");
          delete row.retiredSubscriptionId;
        } catch (error) {
          if (error.status === 404) delete row.retiredSubscriptionId;
          else log("Teams Graph prior subscription cleanup failed; retrying", { status: error.status || null });
        }
      }
      const clientState = randomBytes(32).toString("hex");
      // Persist the secret before creation; Graph validates the endpoint during this request.
      row = { ...row, resource, apiVersion, clientState, notificationUrl: endpoint.href, subscriptionId: null, startedAt: row.startedAt || new Date(current).toISOString() };
      await store.put(row);
      creating += 1;
      try {
        result = await request(apiVersion, "/subscriptions", "POST", {
          changeType: "created,updated,deleted", notificationUrl: endpoint.href,
          resource: subscriptionResource, includeResourceData: false, expirationDateTime: expiresAt, clientState,
        });
      } finally {
        creating -= 1;
        validationOpenUntil = now() + VALIDATION_GRACE_MS;
      }
      row = { ...row, subscriptionResource };
    }
    if (!safeId(result?.id)) throw new Error("Teams Graph subscription response has no valid id");
    row = { ...row, resource, apiVersion, subscriptionId: result.id, expiresAt: result.expirationDateTime || expiresAt, renewedAt: current };
    delete row.lastErrorStatus;
    delete row.lastErrorAt;
    await store.put(row);
    return row;
  }
  // The status Graph last refused this conversation's subscription with, for the admin doctor
  // (403 = consent missing). Re-read first: maintain() may have stored a newer row (clientState).
  async function noteFailure(conversationId, error) {
    try {
      const current = (await store.list()).find(item => item.conversationId === conversationId);
      if (current) await store.put({ ...current, lastErrorStatus: Number.isInteger(error?.status) ? error.status : 0, lastErrorAt: new Date(now()).toISOString() });
    } catch { /* status evidence is best-effort */ }
  }
  async function ensure(contextRow) {
    return serialized(async () => {
      const prior = (await store.list()).find(row => row.conversationId === contextRow.conversationId);
      const base = baseResource(contextRow.resource);
      // A conversation never silently switches subscription scope.
      if (prior && baseResource(prior.resource).resource !== base.resource) throw new Error("Teams Graph conversation scope changed");
      const row = { ...prior, ...contextRow, ...base };
      delete row.parts;
      await store.put(row);
      try { return await maintain(row); }
      catch (error) {
        log("Teams Graph subscription unavailable; retrying automatically", { status: error.status || null });
        await noteFailure(row.conversationId, error);
        return row;
      }
    });
  }
  async function remove(conversationId) {
    return serialized(async () => {
      const row = (await store.list()).find(item => item.conversationId === conversationId);
      await store.remove(conversationId);
      if (!row?.subscriptionId) return;
      try { await request(row.apiVersion || baseResource(row.resource).apiVersion, `/subscriptions/${encodeURIComponent(row.subscriptionId)}`, "DELETE"); }
      catch (error) { log("Teams Graph subscription revoked locally; remote expiry remains bounded", { status: error.status || null }); }
    });
  }
  async function renew() {
    return serialized(async () => {
      for (const row of await store.list()) {
        try { await maintain(row); }
        catch (error) {
          log("Teams Graph subscription renewal failed; retrying automatically", { status: error.status || null });
          await noteFailure(row.conversationId, error);
        }
      }
    });
  }
  async function refresh(row) {
    return serialized(async () => {
      const current = (await store.list()).find(item => item.conversationId === row.conversationId && item.startedAt === row.startedAt);
      return current ? prepareReactionAliases(current) : null;
    });
  }
  // Every subscription Graph holds for this application. The list is read on v1.0 and beta and
  // merged by id, because chat subscriptions are created on beta. nextLinks are followed on Graph
  // only (the helper refuses any other host), for a bounded number of pages.
  async function listRemote() {
    const byId = new Map();
    for (const version of ["v1.0", "beta"]) {
      let next = `${GRAPH}/${version}/subscriptions`;
      for (let page = 0; next && page < MAX_LIST_PAGES; page++) {
        const body = await graph.json(next);
        for (const sub of Array.isArray(body?.value) ? body.value : []) if (typeof sub?.id === "string") byId.set(sub.id, sub);
        const link = body?.["@odata.nextLink"];
        next = typeof link === "string" && link.startsWith(`${GRAPH}/`) ? link : "";
      }
      // An incomplete list would make live subscriptions look missing (and recreated ones orphaned).
      if (next) throw Object.assign(new Error("Graph subscription list is longer than the reconcile reads"), { incomplete: true });
    }
    return [...byId.values()];
  }
  // Compare the local rows with Graph's list; with `repair`, recreate missing subscriptions and
  // delete this app's own orphaned message subscriptions. Never throws: the outcome (or the
  // failure) is the status the admin doctor shows.
  async function reconcile({ repair = true } = {}) {
    return serialized(async () => {
      const at = new Date(now()).toISOString();
      lastReconcileAt = now();
      let remote;
      try { remote = await listRemote(); }
      catch (error) {
        lastReconcile = { at, ok: false, status: Number.isInteger(error?.status) ? error.status : null,
          error: Number.isInteger(error?.status) ? `Graph refused the subscription list (${error.status})`
            : error?.incomplete ? "Graph's subscription list was too long to compare; nothing was changed" : "Graph subscription list unavailable" };
        audit("teams_graph_reconcile_failed", { status: lastReconcile.status });
        log("Teams Graph subscription reconcile could not list subscriptions", { status: lastReconcile.status });
        return lastReconcile;
      }
      const rows = await store.list();
      const plan = planReconcile({ rows, remote, notificationUrl: endpoint.href, appId, isKnownRemote });
      let recreated = 0, deleted = 0, failed = 0;
      const missing = [];
      for (const item of plan.missing) {
        const row = (await store.list()).find(current => current.conversationId === item.conversationId && current.subscriptionId === item.subscriptionId);
        let outcome = "left";
        if (repair && row) {
          try { await maintain({ ...row, subscriptionId: null }); recreated++; outcome = "recreated"; }
          catch (error) { failed++; outcome = "failed"; await noteFailure(row.conversationId, error); }
        }
        missing.push({ conversationId: item.conversationId, outcome });
        audit("teams_graph_subscription_missing", { channel: item.conversationId, subscriptionId: item.subscriptionId, outcome });
      }
      const orphaned = [];
      for (const item of plan.orphaned) {
        let outcome = item.deletable ? "left" : "not ours";
        if (repair && item.deletable) {
          try { await graph.json(`${GRAPH}/v1.0/subscriptions/${encodeURIComponent(item.subscriptionId)}`, { method: "DELETE" }); deleted++; outcome = "deleted"; }
          catch (error) {
            if (error?.status === 404) { deleted++; outcome = "deleted"; }
            else { failed++; outcome = "failed"; }
          }
        }
        orphaned.push({ subscriptionId: item.subscriptionId, resourceKind: item.resourceKind, ownEndpoint: item.ownEndpoint, outcome });
        audit("teams_graph_subscription_orphaned", { subscriptionId: item.subscriptionId, resourceKind: item.resourceKind, ownEndpoint: item.ownEndpoint, outcome });
      }
      lastReconcile = { at, ok: failed === 0, local: plan.local, remote: plan.remote, matched: plan.matched, pending: plan.pending,
        foreign: plan.foreign, missing, orphaned, recreated, deleted, failed, repaired: repair };
      audit("teams_graph_reconciled", { local: plan.local, remote: plan.remote, matched: plan.matched, pending: plan.pending,
        missing: missing.length, orphaned: orphaned.length, recreated, deleted, failed });
      return lastReconcile;
    });
  }
  // What the admin doctor shows: one line per conversation (never clientState or a token), and
  // the last reconcile outcome.
  async function status() {
    const rows = await store.list();
    return {
      notificationUrl: endpoint.href,
      subscriptions: rows.map(row => ({
        conversationId: row.conversationId,
        kind: subscriptionResourceKind(row.subscriptionResource || row.resource),
        active: Boolean(row.subscriptionId) && Date.parse(row.expiresAt) > now(),
        expiresAt: row.expiresAt || "",
        lastErrorStatus: Number.isInteger(row.lastErrorStatus) ? row.lastErrorStatus : null,
        lastErrorAt: row.lastErrorAt || "",
      })),
      lastReconcile,
    };
  }
  async function processNotifications(accepted) {
    for (const { event } of accepted) {
      const row = await serialized(async () => {
        const current = (await store.list()).find(item => item.subscriptionId && item.subscriptionId === event?.subscriptionId);
        // Uninstall or rotation may revoke an envelope after durable acceptance, before its GET.
        if (!current || !messagePath(event, current) || event.tenantId !== tenantId
          || !sameSecret(event.clientState, current.clientState)
          || !["created", "updated"].includes(event.changeType)) return null;
        return prepareReactionAliases(current);
      });
      if (!row) continue;
      const path = messagePath(event, row);
      let message;
      try { message = await request(row.apiVersion || baseResource(row.resource).apiVersion, path); }
      catch (error) { if (error.status === 404) continue; throw error; }
      if (message?.id !== event.resourceData.id) throw new Error("Teams Graph response message identity mismatch");
      const current = await refresh(row);
      if (current) await onMessage(message, current);
    }
  }
  async function handle(req, res) {
    const observations = [];
    try { await handleCallback(req, res, (event, fields) => observations.push([event, fields])); }
    finally {
      // SQLite audit writes are synchronous even through an async observer. Submit the
      // callback response first, then record bounded diagnostics outside its acknowledgment path.
      setImmediate(() => { for (const [event, fields] of observations) note(event, fields); });
    }
  }
  async function handleCallback(req, res, record) {
    const validation = req.query?.validationToken;
    if (validation !== undefined) {
      const reason = !validationExpected() ? 'unexpected_validation'
        : typeof validation !== "string" || !VALIDATION_TOKEN.test(validation) ? 'invalid_validation'
          : hasNotificationBody(req.body) ? 'validation_with_body' : '';
      if (reason) {
        record('rejected', { status: 400, reason });
        res.status(400).end();
        return;
      }
      record('validated', { status: 200 });
      res.status(200);
      res.set("X-Content-Type-Options", "nosniff");
      res.set("Cache-Control", "no-store");
      res.type("text/plain; charset=utf-8").send(validation);
      return;
    }
    const batch = req.body?.value;
    record('received', { count: Array.isArray(batch) ? Math.min(batch.length, 101) : 0 });
    if (!Array.isArray(batch) || !batch.length || batch.length > 100) {
      record('rejected', { status: 400, reason: 'invalid_batch' });
      res.status(400).end(); return;
    }
    try {
      const rows = await store.list();
      const accepted = [];
      for (const event of batch) {
        const row = rows.find(item => item.subscriptionId && item.subscriptionId === event?.subscriptionId);
        const path = row && messagePath(event, row);
        const reason = !row ? 'unknown_subscription' : !path ? 'invalid_resource'
          : event.tenantId !== tenantId ? 'tenant_mismatch'
            : !sameSecret(event.clientState, row.clientState) ? 'client_state_mismatch'
              : !["created", "updated", "deleted"].includes(event.changeType) ? 'unsupported_change' : '';
        if (reason) {
          record('rejected', { status: 403, reason });
          res.status(403).end(); return;
        }
        accepted.push({ event, row, path });
      }
      if (enqueueNotifications) {
        await enqueueNotifications(accepted);
        for (const { event, row } of accepted) record('accepted', { channel: row.conversationId, messageId: event.resourceData.id, changeType: event.changeType, status: 202 });
        res.status(202).end();
        return;
      }
      await processNotifications(accepted);
      for (const { event, row } of accepted) record('accepted', { channel: row.conversationId, messageId: event.resourceData.id, changeType: event.changeType, status: 200 });
      res.status(200).end();
    } catch (error) {
      record('failed', { status: 503, providerStatus: Number.isInteger(error.status) && error.status >= 100 && error.status <= 599 ? error.status : null });
      log("Teams Graph notification failed; delivery will be retried", { status: error.status || null });
      res.status(503).end();
    }
  }
  return {
    ensure, handle, renew, remove, processNotifications, refresh, reconcile, status,
    start() {
      if (timer) return;
      // Renewal every tick; a reconcile against Graph's list on the first tick after start and
      // then every reconcileIntervalMs (an admin can also run one from the Teams doctor).
      const tick = () => {
        void renew().catch(() => {});
        if (reconcileIntervalMs > 0 && now() - lastReconcileAt >= reconcileIntervalMs) void reconcile().catch(() => {});
      };
      timer = setInterval(tick, Math.max(10, intervalMs)); timer.unref?.();
      void renew().catch(() => {});
    },
    async stop() { if (timer) clearInterval(timer); timer = null; await chain; },
  };
}
