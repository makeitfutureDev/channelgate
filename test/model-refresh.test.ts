// A surface with a deadline of its own never waits on a provider for the model list it offers
// (src/engines/model-refresh.ts): Slack's Settings modal is built inside the three seconds a
// click's trigger_id lives, and a Teams or Google Chat card is the answer to one webhook call.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
// A Codex CLI whose model listing answers long after any budget (and then fails), first on PATH:
// what a slow or unreachable provider looks like to the registry's discovery.
const SLOW_MS = 2500;
const bin = tempDir("cg-slow-models-");
writeFileSync(path.join(bin, "codex"), `#!/bin/sh\nsleep ${SLOW_MS / 1000}\nexit 1\n`);
chmodSync(path.join(bin, "codex"), 0o755);
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH || ""}`;

const { MODEL_REFRESH_BUDGET_MS, modelRefreshWithin } = await import("../src/engines/model-refresh.ts");
const { modelsForEngine } = await import("../src/engines/registry.js");
const { saveSettings } = await import("../src/config/settings.js");
const { saveSession } = await import("../src/gateway/sessions.js");
const { runtimeScopes } = await import("../src/slack/app.js");
const { generalRuntimeScopes } = await import("../src/platforms/conversation-settings/general.ts") as unknown as { generalRuntimeScopes(ctx: unknown): Promise<any> };

const never = (): Promise<never> => new Promise<never>(() => {});
const timed = async <T>(work: () => Promise<T>): Promise<{ ms: number; value: T }> => {
  const from = Date.now();
  const value = await work();
  return { ms: Date.now() - from, value };
};
// Far below the discovery's own limits and the three seconds of a trigger_id, with room for a busy machine.
const IN_TIME_MS = 1500;

test("the bounded refresh resolves when the list is there, and at its budget when the provider never answers", async () => {
  const asked: string[] = [];
  const quick = await timed(() => modelRefreshWithin(5_000, async (engine) => { asked.push(engine); })("codex"));
  assert.deepEqual(asked, ["codex"]);
  assert.ok(quick.ms < 1_000, `a refresh that is done is not waited on further (${quick.ms} ms)`);

  const stuck = await timed(() => modelRefreshWithin(100, never)("codex"));
  assert.ok(stuck.ms >= 90 && stuck.ms < IN_TIME_MS, `a refresh that never answers is waited on for the budget only (${stuck.ms} ms)`);

  // A discovery that fails, by throwing or by rejecting, leaves the list it had: never a rejection.
  await modelRefreshWithin(100, () => { throw new Error("no CLI"); })("codex");
  await modelRefreshWithin(100, () => Promise.reject(new Error("offline")))("codex");
});

test("one budget covers every list a surface builds in one go", async () => {
  const refresh = modelRefreshWithin(150, never);
  const both = await timed(async () => { await refresh("claude"); await refresh("codex"); });
  assert.ok(both.ms >= 140 && both.ms < 150 + IN_TIME_MS / 2, `two lists share the budget (${both.ms} ms)`);
  // Once it is used up, a further list is not waited on at all — and is still asked for.
  const asked: string[] = [];
  const spent = modelRefreshWithin(0, (engine) => { asked.push(engine); return never(); });
  const late = await timed(() => spent("codex"));
  assert.ok(late.ms < IN_TIME_MS / 2);
  assert.deepEqual(asked, ["codex"]);
});

test("Slack's Settings view and the Teams and Google Chat card are built in time while a provider's model list hangs", async () => {
  assert.ok(MODEL_REFRESH_BUDGET_MS <= 500, "the budget leaves most of a trigger_id's three seconds to the rest of the view");
  saveSettings({ engine: "claude", engineEnabled: {} });
  const shipped = (modelsForEngine("codex") as { value: string }[]).map((item) => item.value);
  assert.ok(shipped.length, "the registry holds a list before anything was discovered");

  // The conversation's default runs on Codex; its thread's live session was started on Codex too.
  const slug = "slow-models-channel", thread = "1700000000.000100";
  await saveSession(slug, thread, "sess-codex-slow", "codex");
  const meta = { engine: "codex" };
  const slack = await timed(() => runtimeScopes(slug, meta, { runtime: { configuredEngineId: "codex", configuredModel: "", configuredEffort: "", effectiveEngineId: "codex" } }, thread));
  assert.ok(slack.ms < IN_TIME_MS, `the modal's runtime scopes did not wait for the discovery (${slack.ms} ms of its ${SLOW_MS})`);
  assert.deepEqual(slack.value.channel.options.models.map((item: { value: string }) => item.value), shipped, "the list the registry held is offered");
  assert.ok(slack.value.thread, "with the thread's scope beside the conversation's");

  const card = await timed(() => generalRuntimeScopes({ meta: { access: "approved", ...meta }, entry: { slug }, sessionKey: thread }));
  assert.ok(card.ms < IN_TIME_MS, `the card's runtime scopes did not wait for the discovery (${card.ms} ms of its ${SLOW_MS})`);
  assert.equal(card.value.thread?.engine, "codex");
  assert.deepEqual((modelsForEngine("codex") as { value: string }[]).map((item) => item.value), shipped);
});
