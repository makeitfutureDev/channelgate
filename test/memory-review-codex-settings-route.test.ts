// Settings → Agent instructions → *Memory review model (Codex)*: the admin settings route stores
// the Codex reviewer's one fixed model beside the Claude one, under the same argv-safe shape, and
// a blank value returns to the small model the Codex adapter declares.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const settings = await import("../src/config/settings.js");
const registry = await import("../src/engines/registry.js");
const { HARNESS_IDS } = await import("../src/engines/license-state.js");
const { createAdminRouter } = await import("../src/web/routes/admin.js");

type Row = Record<string, any>;
const [, CODEX] = HARNESS_IDS as unknown as string[];
const slackStub = {
  snapshot: () => ({ status: "disconnected", connected: false }),
  connect: async () => ({ status: "disconnected", connected: false }),
};
const app = express();
app.use(express.json());
app.use((createAdminRouter as unknown as (options: Row) => express.Router)({ slack: slackStub }));
const server = await new Promise<import("node:http").Server>((resolve) => {
  const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
});
const address = server.address() as { port: number };
const base = `http://127.0.0.1:${address.port}`;
after(() => server.close());

const getSettings = async (): Promise<Row> => (await fetch(`${base}/settings`)).json();
const putSettings = async (body: Row) => {
  const loaded = await getSettings();
  const response = await fetch(`${base}/settings`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ connectSlack: false, settingsVersion: loaded.settingsVersion, ...body }),
  });
  return response.status;
};

test("the Codex review model is saved, read back, kept argv-safe and defaults to the adapter's own", async () => {
  const declared = String(registry.utilityTurnOf(CODEX)?.model || "");
  assert.ok(declared);
  assert.equal((await getSettings()).memoryReviewCodexModel, declared, "unset: the adapter's declared default");

  assert.equal(await putSettings({ memoryReviewCodexModel: " gpt-5.6-luna ", memoryReviewModel: "haiku" }), 200);
  assert.equal(settings.getSettings().memoryReviewCodexModel, "gpt-5.6-luna");
  assert.equal((await getSettings()).memoryReviewCodexModel, "gpt-5.6-luna");
  assert.equal((await getSettings()).memoryReviewModel, "haiku", "the Claude setting is its own");

  // A value that is not one argv token is ignored, never stored.
  assert.equal(await putSettings({ memoryReviewCodexModel: "gpt; rm -rf /" }), 200);
  assert.equal(settings.getSettings().memoryReviewCodexModel, "gpt-5.6-luna");

  assert.equal(await putSettings({ memoryReviewCodexModel: "" }), 200);
  assert.equal((await getSettings()).memoryReviewCodexModel, declared, "blank returns to the default");
});
