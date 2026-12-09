// Activity → Settings' red badges (src/web/activity-attention.ts): what needs the person, counted
// from what they may already see. Held here: your own lapsed connections are the ones Settings →
// Connections offers Reconnect for; a conversation's lapsed connections are counted only where the
// person may change its shared connections (never a direct message or a conversation sharing
// another's setup); waiting skill requests count only when the person can decide them (their
// conversation's own, and an admin's for an admin); Composio is asked once per account within the
// cache, a page's own fresh read replaces the kept count, and the session is asked before an
// answer leaves.
import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { upsertChannelEntry } = await load("../src/config/store.js");
const { activityAttention, channelLapsed, decidable, ownLapsed } = await import("../src/web/activity-attention.ts");

const MANAGED = "CATT1", MEMBER = "CATT2", LINKED = "CATT3", DM = "DATT1";
await upsertChannelEntry(MANAGED, { name: "ops", type: "channel" });
await upsertChannelEntry(MEMBER, { name: "sales", type: "channel" });
await upsertChannelEntry(LINKED, { name: "ops-two", type: "channel" });
await upsertChannelEntry(DM, { name: "Ana Pop", type: "im" });

const summary = (channelId: string, { personal = false, linked = false, connections = false, admin = false } = {}) =>
  ({ channelId, name: channelId, personal, linked, skills: 0, can: { manage: connections, connections, admin } });

function harness({ admin = false, session = { ownerId: "U1", teamId: "T1" } as { ownerId: string; teamId?: string } | null } = {}) {
  const calls = { own: 0, channel: [] as string[], pending: [] as string[] };
  let clock = 1_000_000;
  let ownAccounts: Record<string, unknown>[] = [{ id: "a1", status: "EXPIRED", canReconnect: true }, { id: "a2", status: "ACTIVE", canReconnect: false }, { id: "a3", status: "EXPIRED", canReconnect: false }];
  const service = activityAttention({
    context: async () => { if (!session) throw Object.assign(new Error("gone"), { status: 401 }); return { session, client: null }; },
    access: async () => ({ user: { isAdmin: admin }, allows: () => true }),
    unavailable: (res, status = 503) => res.status(status).json({ error: "unavailable" }),
  }, {
    now: () => clock,
    conversations: (async () => [
      summary(DM, { personal: true, connections: true, admin }),
      summary(MANAGED, { connections: true, admin }),
      summary(MEMBER, { admin }),
      summary(LINKED, { linked: true, connections: true, admin }),
    ]) as never,
    ownInventory: async () => { calls.own++; return { state: "ready", accounts: ownAccounts }; },
    channelInventory: async ({ id }) => { calls.channel.push(id); return { state: "ready", accounts: [{ status: "EXPIRED" }, { status: "ACTIVE" }, { status: "failed" }, { status: "INITIATED" }] }; },
    pending: async ({ channelId }) => {
      calls.pending.push(channelId);
      return channelId === MEMBER ? [{ decider: "here" }, { decider: "admin" }, { decider: "channel" }] : [];
    },
  });
  const app = express();
  app.use("/a/:id/api/settings/attention", service.router);
  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  const get = async () => {
    const res = await fetch(`http://127.0.0.1:${port}/a/s1/api/settings/attention`);
    return { status: res.status, body: await res.json() as Record<string, any>, cache: res.headers.get("cache-control") };
  };
  return { service, calls, get, tick: (ms: number) => { clock += ms; }, setOwn: (accounts: Record<string, unknown>[]) => { ownAccounts = accounts; },
    logout: () => { session = null; }, close: () => server.close() };
}

test("the counting rules read only what the person can act on", () => {
  assert.equal(ownLapsed({ accounts: [{ canReconnect: true }, { canReconnect: false }, { status: "EXPIRED" }] }), 1);
  assert.equal(ownLapsed(null), 0);
  assert.equal(channelLapsed({ accounts: [{ status: "EXPIRED" }, { status: "FAILED" }, { status: "INACTIVE" }, { status: "REVOKED" }, { status: "ACTIVE" }, { status: "INITIATED" }, { status: "DISABLED" }] }), 4);
  assert.equal(channelLapsed({ accounts: "nope" }), 0);
  const waiting = [{ decider: "here" }, { decider: "admin" }, { decider: "channel" }, {}];
  assert.equal(decidable(waiting, false), 1);
  assert.equal(decidable(waiting, true), 2);
});

test("a member sees their own lapsed connections and the requests their conversations decide", async () => {
  const h = harness();
  try {
    const { status, body, cache } = await h.get();
    assert.equal(status, 200);
    assert.equal(cache, "no-store");
    assert.deepEqual(body, {
      you: { connections: 1, skills: 0 },
      // Lapsed conversation accounts only where the person may change them; never the direct
      // message or the conversation that shares another's setup.
      channels: [{ channelId: MANAGED, connections: 2, skills: 0 }, { channelId: MEMBER, connections: 0, skills: 1 }],
      total: 4,
    });
    assert.deepEqual(h.calls.channel, [MANAGED]);
    assert.deepEqual(h.calls.pending.sort(), [DM, LINKED, MANAGED, MEMBER].sort());
  } finally { h.close(); }
});

test("an organization admin also counts the requests an admin decides", async () => {
  const h = harness({ admin: true });
  try {
    const { body } = await h.get();
    assert.deepEqual(body.channels.find((item: { channelId: string }) => item.channelId === MEMBER), { channelId: MEMBER, connections: 0, skills: 2 });
    assert.equal(body.total, 5);
  } finally { h.close(); }
});

test("Composio is asked once within the cache, and a page's own fresh read replaces the kept count", async () => {
  const h = harness();
  try {
    await h.get();
    await h.get();
    assert.equal(h.calls.own, 1);
    assert.deepEqual(h.calls.channel, [MANAGED]);
    // A minute later the answer is built again from the kept inventories.
    h.tick(61_000);
    assert.equal((await h.get()).body.total, 4);
    assert.equal(h.calls.own, 1);
    // Settings → Connections read the person's list after a reconnect: the badge follows it.
    h.service.noteOwn({ ownerId: "U1", teamId: "T1" }, { state: "ready", accounts: [{ canReconnect: false }] });
    assert.equal((await h.get()).body.you.connections, 0);
    // A list that could not be read changes nothing.
    h.service.noteChannel(MANAGED, { state: "unavailable", accounts: [] });
    assert.equal((await h.get()).body.channels[0].connections, 2);
    h.service.noteChannel(MANAGED, { state: "ready", accounts: [] });
    assert.deepEqual((await h.get()).body.channels, [{ channelId: MEMBER, connections: 0, skills: 1 }]);
    assert.equal(h.calls.own, 1);
    assert.deepEqual(h.calls.channel, [MANAGED]);
    // After five minutes Composio is asked again.
    h.setOwn([]);
    h.tick(5 * 60_000);
    assert.equal((await h.get()).body.you.connections, 0);
    assert.equal(h.calls.own, 2);
  } finally { h.close(); }
});

test("an ended session gets no counts", async () => {
  const h = harness();
  h.logout();
  try {
    const { status, body } = await h.get();
    assert.equal(status, 401);
    assert.equal(body.total, undefined);
  } finally { h.close(); }
});
