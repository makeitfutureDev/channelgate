// API-CONV-02 (2026-12-04 QA): two valid concurrent POST /api/runs were answered HTTP 409 with the
// bare body {"error":"bad request"} and no job. An admin Settings save 77 ms earlier had reconnected
// Slack (PUT /api/settings reconnects by default), which pauses every Slack channel until the
// membership pass confirms it again. The refusal itself is intended, but the channel gates threw
// their remedy without marking it exposable, so the web error handler replaced it with "bad request"
// and an automation could not tell a transient pause from a malformed request. The run API now
// answers the pause like its other transient chat-unavailable refusal (503, retry), and an archived
// channel with its own reason.
import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import type { AddressInfo } from "node:net";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
process.env.SESSION_KEEPALIVE = "0";
const load = (name: string) => import(name);
const { upsertChannelEntry, saveChannelMeta, patchChannelMeta } = await load("../src/config/store.js");
const { saveSettings } = await load("../src/config/settings.js");
const { ENGINE_IDS } = await load("../src/engines/registry.js");
const { listApiJobs } = await load("../src/gateway/api-runs.js");
const { createRunsRouter } = await load("../src/web/routes/runs.js");
const { invalidateSlackMembership, confirmSlackMembership } = await load("../src/gateway/channel-membership.js");
const { webErrorHandler } = await import("../src/web/error-handler.ts");

let sequence = 0;
async function channel(patch: Record<string, unknown> = {}) {
  saveSettings({ engine: "claude", engineEnabled: Object.fromEntries(ENGINE_IDS.map((id: string) => [id, true])), engineFallback: false, memoryReviewEvery: 0, composioMode: "personal" });
  const channelId = `C_API_MEMBERSHIP_${++sequence}`;
  const entry = await upsertChannelEntry(channelId, { name: `api-membership-${sequence}`, type: "channel" });
  await saveChannelMeta(entry.slug, { channelId, name: entry.name, type: "channel", platform: "slack", template: "custom", engine: "claude", allowedMcps: [], ...patch });
  return { channelId, slug: entry.slug as string };
}

async function withRunsApi(fn: (post: (body: unknown) => Promise<Response>) => Promise<void>) {
  const app = express();
  app.use("/api/runs", createRunsRouter());
  app.use(webErrorHandler);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/runs`;
  try {
    await fn((body) => fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("a run refused while Slack membership is re-verified says so instead of a bare bad request", async () => {
  const { channelId } = await channel();
  invalidateSlackMembership(); // what a Slack reconnect (an admin Settings save) does to every channel
  try {
    await withRunsApi(async (post) => {
      const responses = await Promise.all([1, 2].map((n) => post({ message: "List the files", channel: channelId, idempotencyKey: `membership-event-${n}` })));
      for (const response of responses) {
        assert.equal(response.status, 503, "a transient pause, not a conflict in the request");
        const body = await response.json();
        assert.equal(body.ok, false);
        assert.notEqual(body.error, "bad request", "the reason must reach the caller");
        assert.match(body.error, /membership/);
        assert.match(body.error, /Retry/);
      }
    });
    assert.equal(listApiJobs({ limit: 200 }).some((job: { channelId?: string }) => job.channelId === channelId), false, "no job was created");
  } finally {
    confirmSlackMembership(channelId);
  }
});

test("a run refused because the bot was removed from the channel says so", async () => {
  const { channelId, slug } = await channel();
  confirmSlackMembership(channelId);
  await patchChannelMeta(slug, { archived: true, archivedReason: "bot_removed" });
  await withRunsApi(async (post) => {
    const response = await post({ message: "List the files", channel: channelId });
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.match(body.error, /archived because the bot was removed/);
  });
});
