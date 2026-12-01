import test from "node:test";
import assert from "node:assert/strict";
import { createTeamsGraphEvents } from "../src/platforms/msteams/graph-events.js";
import { normalizeGraphEvents } from "../src/platforms/msteams/graph-activity.js";

function fixture(options = {}) {
  const rows = new Map(), requests = [], messages = [], logs = [];
  let time = Date.parse("2026-09-09T10:00:00Z"), fail = null;
  const service = createTeamsGraphEvents({
    auth: { token: async () => "test-token" }, tenantId: "tenant", sleep: async () => {},
    notificationUrl: "https://example.org/api/teams/graph", now: () => time,
    intervalMs: options.intervalMs || 60_000, reconcileIntervalMs: options.reconcileIntervalMs ?? 0,
    enqueueNotifications: options.enqueueNotifications || null,
    getActivationReactions: options.getActivationReactions,
    getActivationVersion: options.getActivationVersion,
    log: (...args) => logs.push(args),
    observe: options.observe,
    store: { list: async () => [...rows.values()].map(row => ({ ...row })), put: async row => rows.set(row.conversationId, { ...row }), remove: async id => rows.delete(id) },
    onMessage: async (...args) => { if (options.failCallback) throw new Error("queue unavailable"); messages.push(args); },
    fetchImpl: async (url, init) => {
      requests.push({ url, ...init });
      if (init.method === "POST" && url.endsWith("/subscriptions")) await options.duringCreate?.();
      if (fail) return { ok: false, status: fail };
      if (init.method === "DELETE") return { ok: true, status: 204 };
      if (url.includes("/subscriptions")) return { ok: true, status: 200, json: async () => ({ id: "sub-1", expirationDateTime: JSON.parse(init.body).expirationDateTime }) };
      return { ok: true, status: 200, json: async () => ({ id: "123", body: { content: "hello" } }) };
    },
  });
  const row = { conversationId: "teams:19:chat@thread.v2", resource: "/chats/19:chat@thread.v2/messages", context: { conversation: { id: "19:chat@thread.v2" } } };
  const notification = () => ({ subscriptionId: "sub-1", clientState: rows.get(row.conversationId)?.clientState, tenantId: "tenant", changeType: "updated", resource: "chats('19:chat@thread.v2')/messages('123')", resourceData: { id: "123" } });
  async function handle(body, query) {
    const response = { code: null, mime: null, body: null, headers: {}, status(code) { this.code = code; return this; }, set(name, value) { this.headers[name.toLowerCase()] = value; return this; }, type(mime) { this.mime = mime; return this; }, send(body) { this.body = body; options.onResponseEnd?.(); return this; }, end() { options.onResponseEnd?.(); return this; } };
    await service.handle({ body, query }, response);
    await new Promise(resolve => setImmediate(resolve));
    return response;
  }
  return { service, rows, row, notification, requests, messages, logs, handle, advance: ms => { time += ms; }, fail: status => { fail = status; } };
}

test("Graph creates scoped beta chat subscriptions, no encrypted data or lifecycle needed", async () => {
  const f = fixture();
  const row = await f.service.ensure(f.row);
  assert.equal(row.apiVersion, "beta");
  assert.match(row.clientState, /^[a-f0-9]{64}$/);
  const request = f.requests[0], body = JSON.parse(request.body);
  assert.equal(request.url, "https://graph.microsoft.com/beta/subscriptions");
  assert.equal(request.redirect, "error");
  assert.equal(body.includeResourceData, false);
  assert.equal(body.expirationDateTime, "2026-09-09T10:55:00.000Z");
  assert.equal(body.resource, "/chats/19:chat@thread.v2/messages");
  assert.equal(row.subscriptionResource, body.resource);
  await f.service.ensure(f.row);
  assert.equal(f.requests.length, 1);
  f.advance(21 * 60_000);
  await f.service.renew();
  assert.equal(f.requests[1].method, "PATCH");
  assert.equal(f.rows.get(f.row.conversationId).clientState, row.clientState);
});

test("Graph uses stable channel API and permits only replies inside subscribed channel", async () => {
  const f = fixture();
  await f.service.ensure({ ...f.row, resource: "/teams/team-1/channels/channel-1/messages" });
  assert.match(f.requests[0].url, /\/v1\.0\/subscriptions$/);
  const notification = { ...f.notification(), resource: "teams('team-1')/channels('channel-1')/messages('root')/replies('123')" };
  assert.equal((await f.handle({ value: [notification] })).code, 200);
  assert.match(f.requests[1].url, /\/teams\/team-1\/channels\/channel-1\/messages\/root\/replies\/123$/);
  assert.equal(f.messages.length, 1);
});

test('subscription JSON preserves literal Teams IDs while message GET paths encode them', async () => {
  for (const resource of ['/chats/19:example_A@thread.v2/messages', '/teams/team-1/channels/19:example_A@thread.tacv2/messages']) {
    const f = fixture();
    const row = await f.service.ensure({ ...f.row, resource });
    assert.equal(JSON.parse(f.requests[0].body).resource, resource);
    assert.equal(row.subscriptionResource, resource);
    assert.equal(row.resource, resource.split('/').map(encodeURIComponent).join('/'));
    const event = { ...f.notification(), resource: `${resource}/123` };
    assert.equal((await f.handle({ value: [event] })).code, 200);
    assert.equal(f.requests[1].url, `https://graph.microsoft.com/${row.apiVersion}${row.resource}/123`);
    assert.equal(f.messages.length, 1);
  }
});

test('successful renewal retains the actual legacy selector metadata and activation cutoffs', async () => {
  const f = fixture(), first = await f.service.ensure(f.row);
  const legacy = { ...f.rows.get(f.row.conversationId), subscriptionResource: first.resource };
  f.rows.set(f.row.conversationId, legacy);
  f.advance(21 * 60_000);
  await f.service.renew();
  const renewed = f.rows.get(f.row.conversationId);
  assert.equal(f.requests.at(-1).method, 'PATCH');
  assert.deepEqual(Object.keys(JSON.parse(f.requests.at(-1).body)), ['expirationDateTime']);
  assert.equal(renewed.subscriptionResource, legacy.subscriptionResource);
  assert.equal(renewed.subscriptionId, first.subscriptionId);
  assert.equal(renewed.clientState, first.clientState);
  for (const key of ['startedAt', 'reactionSnapshotsStartedAt', 'activationReactionsStartedAt', 'activationReactionsVersion', 'alienReactionStartedAt']) assert.equal(renewed[key], first[key], key);
});

test('subscription recreation corrects a legacy encoded selector without resetting activation cutoffs', async () => {
  const f = fixture(), first = await f.service.ensure(f.row);
  const legacy = f.rows.get(f.row.conversationId);
  legacy.subscriptionResource = legacy.resource;
  f.rows.set(f.row.conversationId, legacy);
  f.advance(56 * 60_000);
  await f.service.renew();
  const recreated = f.rows.get(f.row.conversationId);
  assert.equal(JSON.parse(f.requests.at(-1).body).resource, '/chats/19:chat@thread.v2/messages');
  assert.equal(recreated.subscriptionResource, '/chats/19:chat@thread.v2/messages');
  for (const key of ['startedAt', 'reactionSnapshotsStartedAt', 'activationReactionsStartedAt', 'activationReactionsVersion', 'alienReactionStartedAt']) assert.equal(recreated[key], first[key], key);
});

test("Graph validation token is echoed plain text without authenticating or fetching", async () => {
  const f = fixture();
  await f.service.ensure(f.row); // the subscription creation that makes Graph validate
  const requests = f.requests.length;
  const response = await f.handle(null, { validationToken: "opaque decoded + token" });
  assert.equal(response.code, 200);
  assert.equal(response.mime, "text/plain; charset=utf-8");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.body, "opaque decoded + token");
  assert.equal(f.requests.length, requests, "nothing is fetched to answer the challenge");
});

// Security audit batch 5: the echo is a reflection point, so it is answered only on a genuine
// validation request — during (or just after) this daemon's own subscription creation, with no
// notification body — and only for the characters Graph sends.
test("Graph validation is echoed only during subscription creation, without a body, and never with markup", async () => {
  const graphToken = "Validation: Testing client application reachability for subscription Request-Id: 2b3c4d5e-0000-4000-8000-1234567890ab";
  const idle = fixture();
  const unexpected = await idle.handle(null, { validationToken: graphToken });
  assert.equal(unexpected.code, 400, "no subscription is being created: nothing is reflected");
  assert.equal(unexpected.body, null);

  let during = null;
  const f = fixture({ duringCreate: async () => { during = await f.handle(null, { validationToken: graphToken }); } });
  await f.service.ensure(f.row);
  assert.equal(during.code, 200, "the real flow: Graph validates inside the creation request");
  assert.equal(during.body, graphToken);
  assert.equal(during.mime, "text/plain; charset=utf-8");

  for (const [token, label] of [
    ["<script>alert(1)</script>", "markup"], ['a"b', "quote"], ["a&b", "ampersand"], ["line\nbreak", "control character"],
    ["x".repeat(4097), "over 4096"], [["a", "b"], "repeated parameter"], ["", "empty"],
  ]) {
    const res = await f.handle(null, { validationToken: token });
    assert.equal(res.code, 400, label);
    assert.equal(res.body, null, `${label} is never echoed`);
  }
  const withBody = await f.handle({ value: [f.notification()] }, { validationToken: graphToken });
  assert.equal(withBody.code, 400, "a notification batch is not a validation request");
  assert.equal(withBody.body, null);
  assert.equal((await f.handle({}, { validationToken: graphToken })).code, 200, "an unparsed text/plain body reads as empty");

  f.advance(3 * 60_000);
  assert.equal((await f.handle(null, { validationToken: graphToken })).code, 400, "the window closes after the grace");
});

test('callback diagnostics distinguish receipt, authenticated acceptance and rejection without provider secrets', async () => {
  const records = [], f = fixture({ observe: (event, fields) => records.push({ event, fields }), enqueueNotifications: async () => {} });
  await f.service.ensure(f.row);
  await f.handle(null, { validationToken: 'private-validation' });
  assert.deepEqual(records.pop(), { event: 'teams_graph_callback_validated', fields: { status: 200 } });
  for (const [patch, reason] of [
    [{ subscriptionId: 'unknown-private-subscription' }, 'unknown_subscription'],
    [{ resource: 'private-invalid-resource' }, 'invalid_resource'],
    [{ tenantId: 'private-tenant' }, 'tenant_mismatch'],
    [{ clientState: 'private-forged-state' }, 'client_state_mismatch'],
    [{ changeType: 'private-unknown-change' }, 'unsupported_change'],
  ]) {
    assert.equal((await f.handle({ value: [{ ...f.notification(), ...patch }] })).code, 403);
    assert.equal(records.at(-2).event, 'teams_graph_callback_received');
    assert.deepEqual(records.at(-1).fields, { status: 403, reason });
  }
  await f.handle({ value: [] });
  assert.deepEqual(records.at(-1).fields, { status: 400, reason: 'invalid_batch' });
  assert.equal((await f.handle({ value: [f.notification()] })).code, 202);
  assert.deepEqual(records.at(-1), { event: 'teams_graph_callback_accepted', fields: { channel: f.row.conversationId, messageId: '123', changeType: 'updated', status: 202 } });
  const serialized = JSON.stringify(records);
  assert.ok(!serialized.includes('private-'));
  assert.ok(!serialized.includes(f.rows.get(f.row.conversationId).clientState));
  assert.ok(!serialized.includes('test-token'));
});

test('diagnostic failures cannot alter callback decisions, and GET errors remain retryable', async () => {
  for (const observe of [() => { throw new Error('diagnostics failed'); }, () => Promise.reject(new Error('diagnostics failed'))]) {
    const f = fixture({ observe }); await f.service.ensure(f.row);
    assert.equal((await f.handle({ value: [f.notification()] })).code, 200);
    assert.equal((await f.handle({ value: [{ ...f.notification(), clientState: 'wrong' }] })).code, 403);
  }
  const records = [], f = fixture({ observe: (event, fields) => records.push({ event, fields }) });
  await f.service.ensure(f.row); f.fail(429);
  assert.equal((await f.handle({ value: [f.notification()] })).code, 503);
  assert.deepEqual(records.at(-1), { event: 'teams_graph_callback_failed', fields: { status: 503, providerStatus: 429 } });
  assert.ok(!records.some(record => record.event === 'teams_graph_callback_accepted'));
});

test('callback response is submitted before invoking synchronous audit observers', async () => {
  const timeline = [], f = fixture({ onResponseEnd: () => timeline.push('response'), observe: () => timeline.push('observe'), enqueueNotifications: async () => {} });
  await f.service.ensure(f.row);
  for (const [body, query] of [[null, { validationToken: 'challenge' }], [{ value: [f.notification()] }], [{ value: [] }]]) {
    timeline.length = 0;
    await f.handle(body, query);
    assert.equal(timeline[0], 'response');
    assert.ok(timeline.includes('observe'));
  }
});

test('snapshot activation cutoff is persisted once before subscription reuse and survives renewals', async () => {
  const f = fixture();
  const row = await f.service.ensure(f.row);
  assert.equal(row.reactionSnapshotsStartedAt, '2026-09-09T10:00:00.000Z');
  f.advance(21 * 60_000);
  await f.service.renew();
  assert.equal(f.rows.get(f.row.conversationId).reactionSnapshotsStartedAt, row.reactionSnapshotsStartedAt);
  const saved = f.rows.get(f.row.conversationId);
  delete saved.reactionSnapshotsStartedAt;
  f.rows.set(f.row.conversationId, saved);
  const count = f.requests.length;
  const upgraded = await f.service.ensure(f.row);
  assert.equal(upgraded.reactionSnapshotsStartedAt, '2026-09-09T10:21:00.000Z');
  assert.equal(f.requests.length, count, 'initialize the cutoff even while reusing a live subscription');
  f.advance(1000);
  const refreshed = await f.service.refresh(upgraded);
  assert.equal(refreshed.reactionSnapshotsStartedAt, upgraded.reactionSnapshotsStartedAt);
});

test('snapshot control cutoff is persisted independently and survives renewals', async () => {
  const f = fixture();
  const row = await f.service.ensure(f.row);
  assert.equal(row.controlSnapshotsStartedAt, '2026-09-09T10:00:00.000Z');
  f.advance(21 * 60_000);
  await f.service.renew();
  const saved = f.rows.get(f.row.conversationId);
  assert.equal(saved.controlSnapshotsStartedAt, row.controlSnapshotsStartedAt);
  delete saved.controlSnapshotsStartedAt;
  f.rows.set(f.row.conversationId, saved);
  const upgraded = await f.service.ensure(f.row);
  assert.equal(upgraded.controlSnapshotsStartedAt, '2026-09-09T10:21:00.000Z');
  assert.equal(upgraded.reactionSnapshotsStartedAt, row.reactionSnapshotsStartedAt, 'an existing activation cutoff is kept');
});

test("Graph rejects forged notifications, wrong scopes and URL traversal before GET", async () => {
  const f = fixture();
  await f.service.ensure(f.row);
  for (const patch of [
    { clientState: "wrong" }, { tenantId: "other" }, { subscriptionId: "unknown" },
    { resource: "chats('another')/messages('123')" },
    { resource: "https://evil.example/chats/19:chat@thread.v2/messages/123" },
    { resource: "chats('19:chat@thread.v2')/messages('%2e%2e%2fusers')" },
    { resource: "chats('19:chat@thread.v2')/messages('%2e%2e')", resourceData: { id: ".." } },
    { resourceData: { id: "different" } }, { changeType: "unknown" },
  ]) assert.equal((await f.handle({ value: [{ ...f.notification(), ...patch }] })).code, 403);
  assert.equal(f.requests.length, 1);
  assert.equal(f.messages.length, 0);
});

test("Graph validates entire batch before processing and retries GET/queue failure", async () => {
  const f = fixture();
  await f.service.ensure(f.row);
  assert.equal((await f.handle({ value: [f.notification(), { ...f.notification(), tenantId: "wrong" }] })).code, 403);
  assert.equal(f.requests.length, 1);
  f.fail(429);
  assert.equal((await f.handle({ value: [f.notification()] })).code, 503);
  f.fail(null);
  assert.equal((await f.handle({ value: [f.notification()] })).code, 200);
  assert.equal(f.messages.length, 1);
  const unavailable = fixture({ failCallback: true });
  await unavailable.service.ensure(unavailable.row);
  assert.equal((await unavailable.handle({ value: [unavailable.notification()] })).code, 503);
});

test("Graph preserves retryable state on create or renewal errors without logging secrets", async () => {
  const f = fixture();
  f.fail(403);
  await f.service.ensure(f.row);
  assert.equal(f.rows.size, 1);
  assert.equal(f.rows.get(f.row.conversationId).subscriptionId, null);
  f.fail(null);
  await f.service.renew();
  assert.equal(f.rows.get(f.row.conversationId).subscriptionId, "sub-1");
  f.advance(21 * 60_000);
  f.fail(500);
  await f.service.renew();
  assert.equal(f.rows.get(f.row.conversationId).renewedAt, Date.parse("2026-09-09T10:00:00Z"));
  f.fail(null);
  await f.service.renew();
  assert.equal(f.rows.get(f.row.conversationId).renewedAt, Date.parse("2026-09-09T10:21:00Z"));
  assert.ok(!JSON.stringify(f.logs).includes(f.rows.get(f.row.conversationId).clientState));
  assert.ok(!JSON.stringify(f.logs).includes("test-token"));
});

test("Graph stop clears repeated maintenance and start is idempotent", async () => {
  const f = fixture({ intervalMs: 10 });
  await f.service.ensure(f.row);
  f.advance(21 * 60_000);
  f.service.start(); f.service.start();
  await new Promise(resolve => setTimeout(resolve, 25));
  await f.service.stop();
  const count = f.requests.length;
  f.advance(21 * 60_000);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(f.requests.length, count);
  assert.equal(count, 2);
});

test("Graph scope changes are rejected and deleted messages never trigger", async () => {
  const f = fixture();
  await f.service.ensure(f.row);
  await assert.rejects(f.service.ensure({ ...f.row, resource: "/chats/other/messages" }), /scope changed/);
  assert.equal((await f.handle({ value: [{ ...f.notification(), changeType: "deleted" }] })).code, 200);
  assert.equal(f.requests.length, 1);
  assert.equal((await f.handle({ value: [] })).code, 400);
});

test("Graph notification URL change recreates subscription and uninstall revokes local delivery", async () => {
  const f = fixture();
  await f.service.ensure(f.row);
  const stored = f.rows.get(f.row.conversationId);
  stored.notificationUrl = "https://old.example/notifications";
  const previousSecret = stored.clientState;
  await f.service.renew();
  assert.equal(f.requests[1].method, "DELETE");
  assert.equal(f.requests[2].method, "POST");
  assert.notEqual(f.rows.get(f.row.conversationId).clientState, previousSecret);
  const priorEvent = f.notification();
  await f.service.remove(f.row.conversationId);
  assert.equal(f.rows.size, 0);
  assert.equal((await f.handle({ value: [priorEvent] })).code, 403);
  f.advance(1000);
  const installed = await f.service.ensure(f.row);
  assert.equal(installed.startedAt, "2026-09-09T10:00:01.000Z");
});


test("Graph acknowledges durable acceptance without waiting for message fetch and validates before enqueue", async () => {
  const queued = [];
  const f = fixture({ enqueueNotifications: async accepted => queued.push(accepted) });
  await f.service.ensure(f.row);
  assert.equal((await f.handle({ value: [f.notification()] })).code, 202);
  assert.equal(f.requests.length, 1); // no GET, even if the API would hang
  assert.equal(queued.length, 1);
  assert.equal((await f.handle({ value: [{ ...f.notification(), clientState: "forged" }] })).code, 403);
  assert.equal(queued.length, 1);
  await f.service.processNotifications(queued[0]);
  assert.equal(f.messages.length, 1);
  const count = f.requests.length;
  await f.service.remove(f.row.conversationId);
  await f.service.processNotifications(queued[0]);
  assert.equal(f.requests.length, count + 1); // DELETE only, revoked snapshot never fetched
});

test('reaction alias cutoff initializes before cached subscription reuse and persists across maintenance', async () => {
  const f = fixture();
  const row = await f.service.ensure(f.row);
  assert.equal(row.reactionAliasesStartedAt, '2026-09-09T10:00:00.000Z');
  const stored = f.rows.get(f.row.conversationId);
  delete stored.reactionAliasesStartedAt; // a subscription created by the previous version
  f.advance(60_000);
  await f.service.renew(); // live subscription reused without a provider request
  assert.equal(f.requests.length, 1);
  const cutoff = f.rows.get(f.row.conversationId).reactionAliasesStartedAt;
  assert.equal(cutoff, '2026-09-09T10:01:00.000Z');
  f.advance(21 * 60_000);
  await f.service.renew();
  await f.service.ensure(f.row); // context refresh must preserve cutoff
  assert.equal(f.rows.get(f.row.conversationId).reactionAliasesStartedAt, cutoff);
  await f.service.stop();
  f.service.start();
  await f.service.stop();
  assert.equal(f.rows.get(f.row.conversationId).reactionAliasesStartedAt, cutoff);
  const recreated = createTeamsGraphEvents({
    auth: { token: async () => 'test-token' }, tenantId: 'tenant',
    notificationUrl: 'https://example.org/api/teams/graph',
    now: () => Date.parse('2026-09-09T10:23:00Z'),
    store: { list: async () => [...f.rows.values()].map(item => ({ ...item })),
      put: async item => f.rows.set(item.conversationId, { ...item }) },
    onMessage: async () => {}, fetchImpl: async () => assert.fail('fresh subscription should be reused'),
  });
  await recreated.ensure(f.row);
  assert.equal(f.rows.get(f.row.conversationId).reactionAliasesStartedAt, cutoff);
});

test('queued notification initializes a missing alias cutoff before fetching message history', async () => {
  const f = fixture();
  await f.service.ensure(f.row);
  delete f.rows.get(f.row.conversationId).reactionAliasesStartedAt;
  f.advance(60_000);
  const event = f.notification();
  assert.equal((await f.handle({ value: [event] })).code, 200);
  assert.equal(f.messages[0][1].reactionAliasesStartedAt, '2026-09-09T10:01:00.000Z');
  const cutoff = f.rows.get(f.row.conversationId).reactionAliasesStartedAt;
  f.advance(60_000);
  await f.service.processNotifications([{ event }]);
  assert.equal(f.messages[1][1].reactionAliasesStartedAt, cutoff);
});


test('Alien cutoff initializes separately and persists across renewals and service recreation', async () => {
  const f = fixture();
  await f.service.ensure(f.row);
  const stored = f.rows.get(f.row.conversationId);
  const aliases = stored.reactionAliasesStartedAt;
  delete stored.alienReactionStartedAt; // subscription from shortcut/Like version
  f.advance(60_000);
  await f.service.renew();
  const cutoff = f.rows.get(f.row.conversationId).alienReactionStartedAt;
  assert.equal(cutoff, '2026-09-09T10:01:00.000Z');
  assert.equal(f.rows.get(f.row.conversationId).reactionAliasesStartedAt, aliases);
  assert.equal(f.requests.length, 1, 'cached subscription stays active');
  f.advance(21 * 60_000);
  await f.service.ensure(f.row);
  assert.equal(f.rows.get(f.row.conversationId).alienReactionStartedAt, cutoff);
  const recreated = createTeamsGraphEvents({
    auth: { token: async () => 'test-token' }, tenantId: 'tenant',
    notificationUrl: 'https://example.org/api/teams/graph',
    now: () => Date.parse('2026-09-09T10:23:00Z'),
    store: { list: async () => [...f.rows.values()].map(item => ({ ...item })),
      put: async item => f.rows.set(item.conversationId, { ...item }) },
    onMessage: async () => {}, fetchImpl: async () => assert.fail('fresh subscription should be reused'),
  });
  await recreated.ensure(f.row);
  assert.equal(f.rows.get(f.row.conversationId).alienReactionStartedAt, cutoff);
  assert.equal(f.rows.get(f.row.conversationId).reactionAliasesStartedAt, aliases);
});

test('first notification persists a missing Alien cutoff before fetching history', async () => {
  const f = fixture();
  await f.service.ensure(f.row);
  const aliases = f.rows.get(f.row.conversationId).reactionAliasesStartedAt;
  delete f.rows.get(f.row.conversationId).alienReactionStartedAt;
  f.advance(60_000);
  await f.handle({ value: [f.notification()] });
  assert.equal(f.messages[0][1].alienReactionStartedAt, '2026-09-09T10:01:00.000Z');
  assert.equal(f.messages[0][1].reactionAliasesStartedAt, aliases);
});


test('Graph Unicode robot metadata gets a separate cutoff before cached reuse or message GET', async () => {
  const f = fixture(); await f.service.ensure(f.row);
  const stored = f.rows.get(f.row.conversationId);
  const aliases = stored.reactionAliasesStartedAt, alien = stored.alienReactionStartedAt;
  delete stored.graphRobotStartedAt;
  f.advance(60_000); await f.service.renew();
  const cutoff = f.rows.get(f.row.conversationId).graphRobotStartedAt;
  assert.equal(cutoff, '2026-09-09T10:01:00.000Z');
  assert.equal(f.rows.get(f.row.conversationId).reactionAliasesStartedAt, aliases);
  assert.equal(f.rows.get(f.row.conversationId).alienReactionStartedAt, alien);
  assert.equal(f.requests.length, 1);
  f.advance(21 * 60_000); await f.service.ensure(f.row);
  assert.equal(f.rows.get(f.row.conversationId).graphRobotStartedAt, cutoff);
  delete f.rows.get(f.row.conversationId).graphRobotStartedAt;
  f.advance(60_000); await f.handle({ value: [f.notification()] });
  assert.equal(f.messages[0][1].graphRobotStartedAt, '2026-09-09T10:23:00.000Z');
  assert.equal(f.messages[0][1].reactionAliasesStartedAt, aliases);
  assert.equal(f.messages[0][1].alienReactionStartedAt, alien);
});


test("Graph activation cutoff changes only when the effective platform selection changes", async () => {
  let selection = ['alien', 'like'];
  const f = fixture({ getActivationReactions: () => selection });
  await f.service.ensure(f.row);
  const initial = { ...f.rows.get(f.row.conversationId) };
  f.advance(60_000);
  selection = ['👍🏽', ':alien:'];
  await f.service.ensure(f.row);
  assert.equal(f.rows.get(f.row.conversationId).activationReactionsStartedAt, initial.activationReactionsStartedAt);
  selection = ['🚀'];
  await f.service.ensure(f.row);
  const changed = f.rows.get(f.row.conversationId);
  assert.equal(changed.activationReactionsStartedAt, '2026-09-09T10:01:00.000Z');
  assert.equal(changed.alienReactionStartedAt, initial.alienReactionStartedAt);
  assert.equal(changed.graphRobotStartedAt, initial.graphRobotStartedAt);
  assert.equal(f.requests.length, 1, 'changing selection needs no new subscription');
  f.advance(60_000);
  selection = ['alien', 'like'];
  await f.service.processNotifications([{ event: f.notification() }]);
  assert.equal(f.messages[0][1].activationReactionsStartedAt, '2026-09-09T10:02:00.000Z');
  assert.equal(f.rows.get(f.row.conversationId).activationReactionsStartedAt, '2026-09-09T10:02:00.000Z');
});


test("Graph A→B→A saves reset cutoff even when no notifications observed the intermediate selection", async () => {
  let version = '2026-09-09T09:59:00Z';
  const f = fixture({ getActivationReactions: () => ['🚀'], getActivationVersion: () => version });
  await f.service.ensure(f.row);
  const initial = f.rows.get(f.row.conversationId);
  f.advance(120_000);
  version = '2026-09-09T10:01:30Z';
  await f.service.processNotifications([{ event: f.notification() }]);
  const current = f.rows.get(f.row.conversationId);
  assert.equal(current.activationReactionsFingerprint, initial.activationReactionsFingerprint);
  assert.equal(current.activationReactionsVersion, version);
  assert.equal(current.activationReactionsStartedAt, '2026-09-09T10:01:30.000Z');
  assert.equal(f.messages[0][1].activationReactionsVersion, version);
});

test("first reaction after a saved selection survives a later Graph refresh", async () => {
  let selection = ['alien'], version = '2026-09-09T09:59:00Z';
  const f = fixture({ getActivationReactions: () => selection, getActivationVersion: () => version });
  f.row.context.conversation.conversationType = 'groupchat';
  await f.service.ensure(f.row);
  selection = ['🚀']; version = '2026-09-09T10:00:30.000Z';
  f.advance(120_000);
  const prepared = await f.service.refresh(f.rows.get(f.row.conversationId));
  const reaction = { reactionType: '🚀', user: { user: { id: 'reactor' } } };
  const message = { id: '123', messageType: 'message', from: { user: { id: 'author' } },
    body: { contentType: 'text', content: 'Handle this' }, reactions: [reaction],
    messageHistory: [{ actions: 'reactionAdded', modifiedDateTime: '2026-09-09T10:00:31Z', reaction }] };
  const options = { activationReactions: selection, activationVersion: version,
    now: () => Date.parse('2026-09-09T10:02:00Z'), resolveMember: async id => ({ id: `29:${id}` }) };
  const [event] = await normalizeGraphEvents(message, prepared, options);
  assert.equal(event.reactionAction, 'engage');
  assert.equal(event.userId, '29:reactor');
  message.messageHistory[0].modifiedDateTime = '2026-09-09T10:00:29Z';
  assert.deepEqual(await normalizeGraphEvents(message, prepared, options), []);
});
