// The admin channel routes answer the Slack membership pause the way the run API does (PR #470
// review): an admin Settings save reconnects Slack, which pauses every Slack channel until the
// membership pass confirms it again. The channels router's write guard passed that refusal to the
// web error handler, which masked it as a bare 409 {"error":"bad request"}, and a folder provisioned
// later inside a route (the instructions editor's first read, the env routes' re-provision) did the
// same. Both now answer 503 with the retry wording and the machine-readable code; an archived
// channel keeps its own 409 reason.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import express from "express";
import type { AddressInfo } from "node:net";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { upsertChannelEntry, saveChannelMeta, getChannelMeta, defaultChannelMeta, patchChannelMeta } = await load("../src/config/store.js");
const { createAdminRouter } = await load("../src/web/routes/admin.js");
const { invalidateSlackMembership, confirmSlackMembership } = await load("../src/gateway/channel-membership.js");
const { webErrorHandler } = await import("../src/web/error-handler.ts");
const { MEMBERSHIP_REVERIFY_RETRY, channelGateRefusal } = await import("../src/gateway/membership-refusal.ts");

let sequence = 0;
async function channel(patch: Record<string, unknown> = {}) {
  const channelId = `C_ROUTE_MEMBERSHIP_${++sequence}`;
  const name = `route-membership-${sequence}`;
  const entry = await upsertChannelEntry(channelId, { name, type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId, name, type: "channel", isDM: false }), platform: "slack", ...patch });
  return { channelId, slug: entry.slug as string };
}

const app = express();
app.use(express.json());
app.use(createAdminRouter({ slack: { getClient: () => null, snapshot: () => ({ connected: false }) } }));
app.use(webErrorHandler);
const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => new Promise((resolve) => server.close(resolve)));

async function request(url: string, method = "GET", body?: unknown) {
  const response = await fetch(base + url, {
    method,
    headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as { error?: string; code?: string } };
}

function assertPaused(result: { status: number; body: { error?: string; code?: string } }, what: string) {
  assert.equal(result.status, 503, `${what}: a transient pause, not a conflict in the request`);
  assert.notEqual(result.body.error, "bad request", `${what}: the reason must reach the admin`);
  assert.equal(result.body.error, MEMBERSHIP_REVERIFY_RETRY, what);
  assert.equal(result.body.code, "channel_membership_unverified", what);
}

test("channel writes refused while Slack membership is re-verified answer 503 with the retry wording", async () => {
  const { channelId, slug } = await channel({ instructions: "Before the pause" });
  const before = await getChannelMeta(slug);
  invalidateSlackMembership(); // what a Slack reconnect (an admin Settings save) does to every channel
  try {
    for (const [url, method, body] of [
      [`/channels/${channelId}/meta`, "PUT", { memory: false }],
      [`/channels/${channelId}/env/QA_ROUTE_VALUE`, "PUT", { value: "synthetic-value" }],
      [`/channels/${channelId}/env/QA_ROUTE_VALUE`, "DELETE", undefined],
      [`/channels/${channelId}/instructions`, "PUT", { channel: "Written during the pause" }],
    ] as const) {
      assertPaused(await request(url, method, body), `${method} ${url}`);
    }
    assert.deepEqual(await getChannelMeta(slug), before, "nothing was written");
  } finally {
    confirmSlackMembership(channelId);
  }
});

test("the instructions editor's first read of an unprovisioned folder during the pause says so too", async () => {
  const { channelId } = await channel();
  invalidateSlackMembership();
  try {
    assertPaused(await request(`/channels/${channelId}/instructions`), `GET /channels/${channelId}/instructions`);
  } finally {
    confirmSlackMembership(channelId);
  }
  const ok = await request(`/channels/${channelId}/instructions`);
  assert.equal(ok.status, 200, "once membership is confirmed the editor loads");
});

test("an archived channel keeps its own 409 reason", async () => {
  const { channelId, slug } = await channel();
  confirmSlackMembership(channelId);
  await patchChannelMeta(slug, { archived: true, archivedReason: "bot_removed" });
  const result = await request(`/channels/${channelId}/meta`, "PUT", { memory: false });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "channel_archived");
  assert.match(String(result.body.error), /archived because the bot was removed/);
});

test("channelGateRefusal maps only the two channel gates", () => {
  assert.deepEqual(channelGateRefusal(Object.assign(new Error("x"), { code: "channel_membership_unverified" })),
    { status: 503, error: MEMBERSHIP_REVERIFY_RETRY, code: "channel_membership_unverified" });
  assert.equal(channelGateRefusal(Object.assign(new Error("Archived."), { code: "channel_archived" }))?.status, 409);
  assert.equal(channelGateRefusal(Object.assign(new Error("other"), { code: "EACCES" })), null);
  assert.equal(channelGateRefusal(null), null);
});
