import test from "node:test";
import assert from "node:assert/strict";
import { planReconcile, subscriptionResourceKind } from "../src/platforms/msteams/graph-reconcile.ts";
import { createTeamsGraphEvents } from "../src/platforms/msteams/graph-events.js";

const URL_OURS = "https://gateway.example/api/teams/notifications";

test("subscription resources are recognized in path and OData-key form", () => {
  assert.equal(subscriptionResourceKind("/chats/19:a@thread.v2/messages"), "chat");
  assert.equal(subscriptionResourceKind("chats('19:a@thread.v2')/messages"), "chat");
  assert.equal(subscriptionResourceKind("/teams/11111111-2222-3333-4444-555555555555/channels/19:c@thread.tacv2/messages"), "channel");
  assert.equal(subscriptionResourceKind("communications/onlineMeetings/getAllTranscripts"), "other");
  assert.equal(subscriptionResourceKind("/users/x/messages"), "other");
  assert.equal(subscriptionResourceKind(42), "other");
});

test("the plan flags missing local subscriptions and only this app's own message orphans as deletable", () => {
  const plan = planReconcile({
    appId: "app",
    notificationUrl: URL_OURS,
    rows: [
      { conversationId: "teams:a", subscriptionId: "s-live" },
      { conversationId: "teams:b", subscriptionId: "s-gone" },
      { conversationId: "teams:c", subscriptionId: null },
      { conversationId: "teams:d", subscriptionId: "s-new", retiredSubscriptionId: "s-retiring" },
    ],
    remote: [
      { id: "s-live", resource: "/chats/a/messages", notificationUrl: URL_OURS },
      { id: "s-new", resource: "/chats/d/messages", notificationUrl: URL_OURS },
      { id: "s-retiring", resource: "/chats/d/messages", notificationUrl: URL_OURS },
      { id: "s-orphan", resource: "/chats/x/messages", notificationUrl: URL_OURS, applicationId: "APP" },
      { id: "s-elsewhere", resource: "/chats/y/messages", notificationUrl: "https://other.example/api/teams/notifications" },
      { id: "s-transcripts", resource: "communications/onlineMeetings/getAllTranscripts", notificationUrl: URL_OURS },
      { id: "s-known", resource: "/chats/z/messages", notificationUrl: URL_OURS },
      { id: "s-foreign", resource: "/chats/q/messages", notificationUrl: URL_OURS, applicationId: "someone-else" },
    ],
    isKnownRemote: sub => sub.id === "s-known",
  });
  assert.deepEqual(plan.missing, [{ conversationId: "teams:b", subscriptionId: "s-gone" }]);
  assert.equal(plan.pending, 1);
  assert.equal(plan.matched, 2);
  assert.equal(plan.foreign, 1);
  const byId = Object.fromEntries(plan.orphaned.map(item => [item.subscriptionId, item]));
  assert.deepEqual(Object.keys(byId).sort(), ["s-elsewhere", "s-orphan", "s-transcripts"]);
  assert.equal(byId["s-orphan"].deletable, true);
  assert.equal(byId["s-elsewhere"].deletable, false);
  assert.equal(byId["s-transcripts"].deletable, false);
});

function fixture({ remote = [], listStatus = 200 } = {}) {
  const rows = new Map(), requests = [], audits = [];
  const time = Date.parse("2026-11-28T10:00:00Z");
  let created = 0;
  const service = createTeamsGraphEvents({
    auth: { token: async () => "graph-token" }, tenantId: "tenant", appId: "app", sleep: async () => {},
    notificationUrl: URL_OURS, now: () => time, reconcileIntervalMs: 0,
    store: { list: async () => [...rows.values()].map(row => ({ ...row })), put: async row => rows.set(row.conversationId, { ...row }), remove: async id => rows.delete(id) },
    onMessage: async () => {},
    observe: (event, fields) => audits.push({ event, fields }),
    fetchImpl: async (url, init) => {
      requests.push({ url, method: init.method });
      if (init.method === "GET" && /\/subscriptions$/.test(url)) {
        if (listStatus !== 200) return { ok: false, status: listStatus, headers: new Headers(), text: async () => "" };
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ value: remote }) };
      }
      if (init.method === "DELETE") return { ok: true, status: 204, headers: new Headers() };
      if (init.method === "POST") { created++; return { ok: true, status: 201, headers: new Headers(), json: async () => ({ id: `s-created-${created}`, expirationDateTime: JSON.parse(init.body).expirationDateTime }) }; }
      return { ok: false, status: 404, headers: new Headers(), text: async () => "" };
    },
  });
  return { service, rows, requests, audits };
}

test("reconcile recreates a missing subscription and deletes only its own orphaned message subscription", async () => {
  const f = fixture({ remote: [
    { id: "s-orphan", resource: "/chats/19:x@thread.v2/messages", notificationUrl: URL_OURS },
    { id: "s-elsewhere", resource: "/chats/19:y@thread.v2/messages", notificationUrl: "https://other.example/hook" },
  ] });
  f.rows.set("teams:19:chat@thread.v2", { conversationId: "teams:19:chat@thread.v2", resource: "/chats/19%3Achat%40thread.v2/messages", apiVersion: "beta",
    subscriptionId: "s-gone", clientState: "a".repeat(64), notificationUrl: URL_OURS, expiresAt: "2026-11-28T10:30:00Z", renewedAt: Date.parse("2026-11-28T09:59:00Z"), startedAt: "2026-11-28T09:00:00Z" });
  const result = await f.service.reconcile();
  assert.equal(result.ok, true);
  assert.equal(result.recreated, 1);
  assert.equal(result.deleted, 1);
  assert.deepEqual(result.missing, [{ conversationId: "teams:19:chat@thread.v2", outcome: "recreated" }]);
  assert.deepEqual(result.orphaned.map(item => [item.subscriptionId, item.outcome]), [["s-orphan", "deleted"], ["s-elsewhere", "not ours"]]);
  assert.equal(f.rows.get("teams:19:chat@thread.v2").subscriptionId, "s-created-1");
  const deletes = f.requests.filter(request => request.method === "DELETE").map(request => request.url);
  assert.deepEqual(deletes, ["https://graph.microsoft.com/v1.0/subscriptions/s-orphan"]);
  // Both API versions are listed, because chat subscriptions are created on beta.
  assert.ok(f.requests.some(request => request.url === "https://graph.microsoft.com/v1.0/subscriptions"));
  assert.ok(f.requests.some(request => request.url === "https://graph.microsoft.com/beta/subscriptions"));
  assert.ok(f.audits.some(entry => entry.event === "teams_graph_reconciled" && entry.fields.missing === 1 && entry.fields.orphaned === 2));
  assert.ok(!JSON.stringify(f.audits).includes("graph-token"));
  assert.ok(!JSON.stringify(f.audits).includes("a".repeat(64)));
  const status = await f.service.status();
  assert.equal(status.lastReconcile.recreated, 1);
  assert.equal(status.subscriptions[0].kind, "chat");
  assert.equal(status.subscriptions[0].active, true);
  assert.ok(!JSON.stringify(status).includes("a".repeat(64)));
});

test("a dry reconcile reports without changing anything, and a refused list is a status, not a throw", async () => {
  const f = fixture({ remote: [{ id: "s-orphan", resource: "/chats/19:x@thread.v2/messages", notificationUrl: URL_OURS }] });
  const dry = await f.service.reconcile({ repair: false });
  assert.equal(dry.orphaned[0].outcome, "left");
  assert.equal(f.requests.filter(request => request.method !== "GET").length, 0);
  const refused = fixture({ listStatus: 403 });
  const result = await refused.service.reconcile();
  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.match(result.error, /403/);
});

test("a refused subscription create is kept as the conversation's last error for the doctor", async () => {
  const rows = new Map();
  const service = createTeamsGraphEvents({
    auth: { token: async () => "t" }, tenantId: "tenant", notificationUrl: URL_OURS, sleep: async () => {}, reconcileIntervalMs: 0,
    store: { list: async () => [...rows.values()], put: async row => rows.set(row.conversationId, { ...row }), remove: async id => rows.delete(id) },
    onMessage: async () => {},
    fetchImpl: async () => ({ ok: false, status: 403, headers: new Headers(), text: async () => "" }),
  });
  await service.ensure({ conversationId: "teams:19:c@thread.v2", resource: "/chats/19:c@thread.v2/messages", context: {} });
  const status = await service.status();
  assert.equal(status.subscriptions[0].lastErrorStatus, 403);
  assert.equal(status.subscriptions[0].active, false);
  assert.match(rows.get("teams:19:c@thread.v2").clientState, /^[a-f0-9]{64}$/);
});

test("an endless subscription list is never treated as complete", async () => {
  const requests = [];
  const service = createTeamsGraphEvents({
    auth: { token: async () => "t" }, tenantId: "tenant", notificationUrl: URL_OURS, sleep: async () => {}, reconcileIntervalMs: 0,
    store: { list: async () => [{ conversationId: "teams:a", resource: "/chats/a/messages", subscriptionId: "s-live" }], put: async () => {}, remove: async () => {} },
    onMessage: async () => {},
    fetchImpl: async (url, init) => {
      requests.push(init.method);
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ value: [{ id: `s-${requests.length}`, resource: "/chats/z/messages", notificationUrl: URL_OURS }], "@odata.nextLink": "https://graph.microsoft.com/v1.0/subscriptions?$skiptoken=x" }) };
    },
  });
  const result = await service.reconcile();
  assert.equal(result.ok, false);
  assert.match(result.error, /too long/);
  assert.ok(requests.every(method => method === "GET"));
  assert.equal(requests.length, 20);
});
