// Characterization of every Slack door that changes a conversation's or a thread's runtime
// (harness, license, model, effort): the /model wizard, the Settings page's runtime controls, the
// model and effort shortcuts, the harness-switch card's pin and the `claude` / `codex` directive —
// the last two on BOTH intakes (Slack's pipeline and the shared one Teams and Google Chat use) —
// and `/resume`.
//
// For each step it records what the door left behind and what it said: the conversation's stored
// record, the thread's override rows, the audit events (name and payload) and the text and blocks
// handed to Slack. The record lives in test/fixtures/slack-runtime-doors-characterization.json and
// is compared key by key, so a door that is rebuilt on other plumbing shows every difference it
// makes. Re-record with RECORD_CHARACTERIZATION=1 and read the fixture's diff.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
// The settings doors refresh a model list before offering it: keep this machine's own CLIs out of it.
await import("./fixtures/shipped-model-lists.ts");
const { useFakeRuntime } = await import("./runtime-fake.js");
const runtime: any = await useFakeRuntime();
process.env.PATH = `${fileURLToPath(new URL("./fixtures", import.meta.url))}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.PROGRESS_VIEW = "shimmer";

const { getDb } = await import("../src/db/index.js");
const { saveSettings, getEngineEnabledMap } = await import("../src/config/settings.js");
const { createLicense, deleteLicense }: any = await import("../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");
const { effortsForModel } = await import("../src/engines/registry.js");
const store: any = await import("../src/config/store.js");
const { saveSession } = await import("../src/gateway/sessions.js");
const pins: any = await import("../src/gateway/thread-engine.js");
const { effectiveMeta } = await import("../src/gateway/effective-meta.js");
const wizard: any = await import("../src/slack/model-wizard.js");
const slackApp: any = await import("../src/slack/app.js");
const { processMessageEvent }: any = await import("../src/slack/message-pipeline.js");
const { applyEngineDirective }: any = await import("../src/gateway/engine-directive.ts");
const { pinHarnessChoice }: any = await import("../src/platforms/harness-switch-choice.ts");
const { createIngest }: any = await import("../src/platforms/ingest.js");
const { makeInbound }: any = await import("../src/platforms/inbound.js");
const { TEAMS_TURN_FACTS }: any = await import("../src/platforms/msteams/connector.js");

const FIXTURE = fileURLToPath(new URL("./fixtures/slack-runtime-doors-characterization.json", import.meta.url));
const RECORD = process.env.RECORD_CHARACTERIZATION === "1";
const expected: Record<string, unknown> = existsSync(FIXTURE) ? JSON.parse(readFileSync(FIXTURE, "utf8")) : {};
const recorded: Record<string, unknown> = {};
after(() => {
  if (RECORD) writeFileSync(FIXTURE, `${JSON.stringify(recorded, null, 1)}\n`);
});

const ADMIN = "U_RTD_ADMIN", MEMBER = "U_RTD_MEMBER", STRANGER = "U_RTD_STRANGER", BOT = "BRTD";
const db: any = getDb();
// License ids are minted per run: the record names them by their label.
const names = new Map<string, string>();
const plain = (value: unknown) => {
  let text = JSON.stringify(value ?? null);
  for (const [id, name] of names) text = text.replaceAll(id, `<${name}>`);
  return JSON.parse(text);
};
const AUDITED = ["channel_meta_changed", "channel_runtime_updated", "thread_runtime_updated", "thread_setting_changed"];
const eventMark = () => Number(db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events").get().id);
const eventsSince = (mark: number) => db.prepare(`SELECT event, channel, author, slug, data FROM events WHERE id > ? AND event IN (${AUDITED.map(() => "?").join(",")}) ORDER BY id`)
  .all(mark, ...AUDITED).map((row: any) => ({ event: row.event, channel: row.channel, author: row.author, slug: row.slug, data: row.data ? JSON.parse(row.data) : null }));
const overrideRows = (slug: string, thread: string) => thread
  ? db.prepare("SELECT kind, value FROM thread_overrides WHERE slug = ? AND thread_key = ? ORDER BY kind").all(slug, thread).map((row: any) => `${row.kind}=${row.value}`)
  : [];
const runtimeOf = async (slug: string) => {
  const meta = await store.getChannelMeta(slug);
  return { engine: meta?.engine ?? null, licensePool: meta?.licensePool ?? null, model: meta?.model ?? null, effort: meta?.effort ?? null };
};
const digest = (blocks: unknown) => createHash("sha256").update(JSON.stringify(plain(blocks))).digest("hex").slice(0, 16);
const says = (blocks: any[] = []) => blocks.filter(block => block.type === "section").map(block => block.text?.text || "");

type Scene = { slug: string; thread: string; client?: any };
// One step of a scenario: what it returned or threw, then everything the door left behind.
async function step(steps: unknown[], name: string, scene: Scene, act: () => Promise<unknown>) {
  const mark = eventMark();
  const client = scene.client;
  const from = client ? { updates: client.updates.length, ephemerals: client.ephemerals.length, posted: client.posted.length, replies: client.replies.length } : null;
  const spawned = runtime.calls.spawn.length;
  const row: Record<string, unknown> = { step: name };
  try {
    const result = await act();
    if (result !== undefined) row.result = result;
  } catch (error: any) {
    row.threw = `${error?.code || ""}|${error?.message}`;
  }
  row.conversation = await runtimeOf(scene.slug);
  row.thread = overrideRows(scene.slug, scene.thread);
  row.events = eventsSince(mark);
  if (client && from) {
    row.slack = {
      updates: client.updates.slice(from.updates).map((update: any) => ({ text: update.text, says: says(update.blocks), blocks: digest(update.blocks) })),
      ephemerals: client.ephemerals.slice(from.ephemerals).map((message: any) => message.text),
      posted: client.posted.slice(from.posted).map((message: any) => message.text),
      threadReplays: client.replies.length - from.replies,
    };
  }
  const spawns = runtime.calls.spawn.slice(spawned).map((call: any) => {
    const args: string[] = call.args.map(String);
    const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : "");
    return { cli: path.basename(call.cmd), model: flag("--model") || flag("-m"), effort: flag("--effort") || (args.find(arg => arg.startsWith("model_reasoning_effort=")) || "") };
  });
  if (spawns.length) row.spawns = spawns;
  steps.push(plain(row));
}
function scenario(name: string, run: (steps: unknown[]) => Promise<void>) {
  test(name, async () => {
    const steps: unknown[] = [];
    await run(steps);
    recorded[name] = steps;
    if (!RECORD) assert.deepEqual(steps, expected[name], `${name}: re-record with RECORD_CHARACTERIZATION=1 and read the fixture diff`);
  });
}

function slack() {
  const updates: any[] = [], ephemerals: any[] = [], posted: any[] = [], replies: any[] = [];
  const ok = async () => ({ ok: true });
  let seq = 0;
  return {
    updates, ephemerals, posted, replies, apiCall: ok,
    chat: {
      update: async (args: any) => { updates.push(args); return { ok: true }; },
      postEphemeral: async (args: any) => { ephemerals.push(args); return { ok: true }; },
      postMessage: async (args: any) => { posted.push(args); return { ok: true, ts: `bot.${++seq}` }; },
      delete: ok,
    },
    users: { info: async ({ user }: any) => ({ user: { id: user, real_name: "Runtime door tester" } }), list: async () => ({ members: [], response_metadata: {} }) },
    conversations: {
      info: async ({ channel }: any) => ({ channel: { id: channel } }),
      history: async () => ({ messages: [] }),
      replies: async (args: any) => { replies.push(args); return { messages: [] }; },
      members: async () => ({ members: [ADMIN, MEMBER], response_metadata: {} }),
    },
    // A streamed answer is the engine's reply, not the door's: only its arrival is counted.
    chatStream: () => ({ ts: `stream.${++seq}`, append: ok, stop: ok }),
  };
}

const settings = (extra: Record<string, unknown> = {}) => saveSettings({
  engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true,
  memoryReviewEvery: 0, modelShortcuts: { sol: { engine: "codex", model: "gpt-6.1-terra" }, opus: { engine: "claude", model: "claude-opus-5-5" } }, ...extra,
});
const jwt = () => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "business", chatgpt_account_id: "rtd" } })).toString("base64url")}.fixture`;
// Two more Codex licenses beside the default sign-in, signed in.
function twoLicenses() {
  settings();
  names.clear();
  const made = ["Work", "Second"].map(label => {
    const license: any = createLicense({ kind: "codex-login", label: `${label} seat`, type: "business" });
    mkdirSync(licenseLoginHome(license.id), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(licenseLoginHome(license.id), "auth.json"), JSON.stringify({ tokens: { access_token: jwt(), refresh_token: "fixture-refresh", account_id: "rtd" } }), { mode: 0o600 });
    names.set(license.id, label.toLowerCase());
    return license.id as string;
  });
  return { work: made[0], second: made[1] };
}
async function people() {
  await store.setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
  await store.setUser(MEMBER, { name: "Member", approved: true, isAdmin: false });
}
async function conversation(id: string, name: string, meta: Record<string, unknown> = {}) {
  await people();
  const dm = id.startsWith("D");
  const entry = await store.upsertChannelEntry(id, { name, type: dm ? "im" : "channel", isDM: dm });
  await store.saveChannelMeta(entry.slug, { channelId: id, name: entry.name, type: dm ? "im" : "channel", isDM: dm, template: "custom", engine: "claude", model: "", effort: "", allowNetwork: false, ...meta });
  return entry as { slug: string; channelId: string; name: string };
}
async function pin(slug: string, thread: string, engine: string, model = "", effort = "", licensePool: unknown = "") {
  await pins.setThreadEngine(slug, thread, engine, { licensePool });
  await pins.setThreadModel(slug, thread, model);
  await pins.setThreadEffort(slug, thread, effort);
}

// ── The /model wizard ────────────────────────────────────────────────────────────────────────
const state = (scope: "c" | "t", thread: string, value?: unknown) => JSON.stringify({ s: scope, t: thread, ...(value === undefined ? {} : { v: value }) });
const click = (client: any, channelId: string, action: Record<string, unknown>, user = ADMIN) => wizard.handleModelWizard({
  ack: async () => {}, body: { user: { id: user }, channel: { id: channelId }, container: { channel_id: channelId, message_ts: "1903000000.000200" } },
  action, client, respond: async () => {},
});
const firstModel = (engine: string) => wizard.modelOptionsForEngine(engine, "").map((option: any) => option.value).find((value: string) => value !== "__default__") as string;
const firstEffort = (engine: string, model: string) => (effortsForModel(engine, model) as string[])[0];

scenario("wizard, conversation scope at top level: harness, model, effort, then Use defaults", async steps => {
  settings();
  const entry = await conversation("C_RTD_W1", "rtd-w1", { model: "sonnet", effort: "medium" });
  const scene = { slug: entry.slug, thread: "", client: slack() };
  const model = firstModel("codex"), effort = firstEffort("codex", model);
  await step(steps, "harness codex", scene, () => click(scene.client, "C_RTD_W1", { action_id: "cg_mw_engine_codex", value: state("c", "") }));
  await step(steps, `model ${model}`, scene, () => click(scene.client, "C_RTD_W1", { action_id: "cg_model_pick_1", value: state("c", "", model) }));
  await step(steps, `effort ${effort}`, scene, () => click(scene.client, "C_RTD_W1", { action_id: "cg_effort_pick_1", value: state("c", "", effort) }));
  await step(steps, "model default", scene, () => click(scene.client, "C_RTD_W1", { action_id: "cg_model_pick_0", value: state("c", "", "__default__") }));
  await step(steps, "harness claude", scene, () => click(scene.client, "C_RTD_W1", { action_id: "cg_mw_engine_claude", value: state("c", "") }));
  await step(steps, "use defaults", scene, () => click(scene.client, "C_RTD_W1", { action_id: "cg_mw_engine_reset", value: state("c", "") }));
});

scenario("wizard, thread scope: harness, model, effort, then Use defaults", async steps => {
  settings();
  const thread = "1903000000.000100";
  const entry = await conversation("C_RTD_W2", "rtd-w2", { model: "sonnet", effort: "medium" });
  await pin(entry.slug, thread, "claude", "haiku", "low");
  const scene = { slug: entry.slug, thread, client: slack() };
  const model = firstModel("codex"), effort = firstEffort("codex", model);
  await step(steps, "harness codex", scene, () => click(scene.client, "C_RTD_W2", { action_id: "cg_mw_engine_codex", value: state("t", thread) }));
  await step(steps, `model ${model}`, scene, () => click(scene.client, "C_RTD_W2", { action_id: "cg_model_pick_1", value: state("t", thread, model) }));
  await step(steps, `effort ${effort}`, scene, () => click(scene.client, "C_RTD_W2", { action_id: "cg_effort_pick_1", value: state("t", thread, effort) }));
  await step(steps, "model default", scene, () => click(scene.client, "C_RTD_W2", { action_id: "cg_model_pick_0", value: state("t", thread, "__default__") }));
  await step(steps, "effort default", scene, () => click(scene.client, "C_RTD_W2", { action_id: "cg_effort_pick_0", value: state("t", thread, "__default__") }));
  await step(steps, "harness codex again", scene, () => click(scene.client, "C_RTD_W2", { action_id: "cg_mw_engine_codex", value: state("t", thread) }));
  await step(steps, "use defaults", scene, () => click(scene.client, "C_RTD_W2", { action_id: "cg_mw_engine_reset", value: state("t", thread) }));
  await step(steps, "thread scope with no thread", scene, () => click(scene.client, "C_RTD_W2", { action_id: "cg_mw_engine_codex", value: state("t", "") }));
});

scenario("wizard, model and effort on a thread with no harness pin", async steps => {
  settings();
  const thread = "1903000000.000150";
  const entry = await conversation("C_RTD_W2B", "rtd-w2b", { engine: "codex" });
  const scene = { slug: entry.slug, thread, client: slack() };
  const model = firstModel("codex"), effort = firstEffort("codex", model);
  await step(steps, `model ${model}`, scene, () => click(scene.client, "C_RTD_W2B", { action_id: "cg_model_pick_1", value: state("t", thread, model) }));
  await step(steps, `effort ${effort}`, scene, () => click(scene.client, "C_RTD_W2B", { action_id: "cg_effort_pick_1", value: state("t", thread, effort) }));
});

scenario("wizard, conversation default picked inside a thread whose live session is on the other harness", async steps => {
  settings();
  const thread = "1903000000.000200";
  const entry = await conversation("C_RTD_W3", "rtd-w3", { model: "sonnet", effort: "medium" });
  await saveSession(entry.slug, thread, "rtd-session-claude", "claude");
  await pin(entry.slug, thread, "claude", "haiku", "low");
  const scene = { slug: entry.slug, thread, client: slack() };
  const model = firstModel("codex"), effort = firstEffort("codex", model);
  await step(steps, "harness codex", scene, () => click(scene.client, "C_RTD_W3", { action_id: "cg_mw_engine_codex", value: state("c", thread) }));
  await pins.setThreadModel(entry.slug, thread, model);
  await pins.setThreadEffort(entry.slug, thread, effort);
  await step(steps, `model ${model} clears only the thread's model and effort`, scene, () => click(scene.client, "C_RTD_W3", { action_id: "cg_model_pick_1", value: state("c", thread, model) }));
  await pins.setThreadModel(entry.slug, thread, model);
  await pins.setThreadEffort(entry.slug, thread, effort);
  await step(steps, `effort ${effort} ends on the moved-harness card`, scene, () => click(scene.client, "C_RTD_W3", { action_id: "cg_effort_pick_1", value: state("c", thread, effort) }));
  await step(steps, "use defaults", scene, () => click(scene.client, "C_RTD_W3", { action_id: "cg_mw_engine_reset", value: state("c", thread) }));
});

scenario("wizard, conversation default picked inside a thread whose live session is already on it", async steps => {
  settings();
  const thread = "1903000000.000300";
  const entry = await conversation("C_RTD_W4", "rtd-w4", { model: "sonnet", effort: "medium" });
  await saveSession(entry.slug, thread, "rtd-session-claude-2", "claude");
  await pin(entry.slug, thread, "codex", firstModel("codex"), "low");
  const scene = { slug: entry.slug, thread, client: slack() };
  await step(steps, "harness claude", scene, () => click(scene.client, "C_RTD_W4", { action_id: "cg_mw_engine_claude", value: state("c", thread) }));
  await step(steps, "model haiku", scene, () => click(scene.client, "C_RTD_W4", { action_id: "cg_model_pick_1", value: state("c", thread, "haiku") }));
  await step(steps, "effort low", scene, () => click(scene.client, "C_RTD_W4", { action_id: "cg_effort_pick_1", value: state("c", thread, "low") }));
});

scenario("wizard, values a card may still carry: a legacy model name, a model not offered, an effort not offered", async steps => {
  settings();
  const thread = "1903000000.000400";
  const entry = await conversation("C_RTD_W5", "rtd-w5");
  const scene = { slug: entry.slug, thread, client: slack() };
  await step(steps, "legacy model opusplan, conversation", scene, () => click(scene.client, "C_RTD_W5", { action_id: "cg_model_pick", value: state("c", "", "opusplan") }));
  await step(steps, "legacy model fable, thread", scene, () => click(scene.client, "C_RTD_W5", { action_id: "cg_model_pick", value: state("t", thread, "fable") }));
  await step(steps, "a Codex model on a Claude conversation", scene, () => click(scene.client, "C_RTD_W5", { action_id: "cg_model_pick_3", value: state("c", "", firstModel("codex")) }));
  await step(steps, "a Codex model on a Claude thread", scene, () => click(scene.client, "C_RTD_W5", { action_id: "cg_model_pick_3", value: state("t", thread, firstModel("codex")) }));
  await step(steps, "an effort nobody offers, conversation", scene, () => click(scene.client, "C_RTD_W5", { action_id: "cg_effort_pick_9", value: state("c", "", "ludicrous") }));
  await step(steps, "an effort nobody offers, thread", scene, () => click(scene.client, "C_RTD_W5", { action_id: "cg_effort_pick_9", value: state("t", thread, "ludicrous") }));
  await step(steps, "an engine nobody ships", scene, () => click(scene.client, "C_RTD_W5", { action_id: "cg_mw_engine_nope", value: state("c", "") }));
});

scenario("wizard, who may click and what the conversation admits", async steps => {
  settings();
  const thread = "1903000000.000500";
  const entry = await conversation("C_RTD_W6", "rtd-w6", { approvedEngines: ["claude"] });
  const scene = { slug: entry.slug, thread, client: slack() };
  await step(steps, "someone not approved", scene, () => click(scene.client, "C_RTD_W6", { action_id: "cg_mw_engine_claude", value: state("c", "") }, STRANGER));
  await step(steps, "a harness the conversation does not admit, conversation", scene, () => click(scene.client, "C_RTD_W6", { action_id: "cg_mw_engine_codex", value: state("c", "") }));
  await step(steps, "a harness the conversation does not admit, thread", scene, () => click(scene.client, "C_RTD_W6", { action_id: "cg_mw_engine_codex", value: state("t", thread) }));
  await step(steps, "an approved member, thread", scene, () => click(scene.client, "C_RTD_W6", { action_id: "cg_mw_engine_claude", value: state("t", thread) }, MEMBER));
  settings({ engineEnabled: { claude: true, codex: false } });
  const open = await conversation("C_RTD_W6B", "rtd-w6b");
  const second = { slug: open.slug, thread, client: slack() };
  await step(steps, "a harness that is switched off", second, () => click(second.client, "C_RTD_W6B", { action_id: "cg_mw_engine_codex", value: state("c", "") }));
  settings();
});

scenario("wizard, license step at conversation scope", async steps => {
  const { work, second } = twoLicenses();
  const entry = await conversation("C_RTD_W7", "rtd-w7");
  const scene = { slug: entry.slug, thread: "", client: slack() };
  await step(steps, "harness codex", scene, () => click(scene.client, "C_RTD_W7", { action_id: "cg_mw_engine_codex", value: state("c", "") }));
  await step(steps, "license work", scene, () => click(scene.client, "C_RTD_W7", { action_id: "cg_mw_license_1", value: state("c", "", work) }));
  await step(steps, "also use second", scene, () => click(scene.client, "C_RTD_W7", { action_id: "cg_mw_also", block_id: `cg_mw_also|${state("c", "")}`, selected_options: [{ value: second }] }));
  await step(steps, "also use nothing", scene, () => click(scene.client, "C_RTD_W7", { action_id: "cg_mw_also", block_id: `cg_mw_also|${state("c", "")}`, selected_options: [] }));
  await step(steps, "continue", scene, () => click(scene.client, "C_RTD_W7", { action_id: "cg_mw_license_done", value: state("c", "") }));
  await step(steps, "any license", scene, () => click(scene.client, "C_RTD_W7", { action_id: "cg_mw_license_0", value: state("c", "", "any") }));
  await step(steps, "harness codex over an any-license selection", scene, () => click(scene.client, "C_RTD_W7", { action_id: "cg_mw_engine_codex", value: state("c", "") }));
  await step(steps, "use defaults", scene, () => click(scene.client, "C_RTD_W7", { action_id: "cg_mw_engine_reset", value: state("c", "") }));
  await step(steps, "a license button that outlived its selection", scene, () => click(scene.client, "C_RTD_W7", { action_id: "cg_mw_license_0", value: state("c", "", "any") }));
});

scenario("wizard, license step at thread scope", async steps => {
  const { work, second } = twoLicenses();
  const thread = "1903000000.000600";
  const entry = await conversation("C_RTD_W8", "rtd-w8", { engine: work, licensePool: [second] });
  const scene = { slug: entry.slug, thread, client: slack() };
  await step(steps, "harness codex takes the conversation's selection", scene, () => click(scene.client, "C_RTD_W8", { action_id: "cg_mw_engine_codex", value: state("t", thread) }));
  await step(steps, "license second", scene, () => click(scene.client, "C_RTD_W8", { action_id: "cg_mw_license_2", value: state("t", thread, second) }));
  await step(steps, "also use work", scene, () => click(scene.client, "C_RTD_W8", { action_id: "cg_mw_also", block_id: `cg_mw_also|${state("t", thread)}`, selected_options: [{ value: work }] }));
  await step(steps, "harness codex keeps the thread's own selection", scene, () => click(scene.client, "C_RTD_W8", { action_id: "cg_mw_engine_codex", value: state("t", thread) }));
  await step(steps, "any license", scene, () => click(scene.client, "C_RTD_W8", { action_id: "cg_mw_license_0", value: state("t", thread, "any") }));
  await step(steps, "harness claude", scene, () => click(scene.client, "C_RTD_W8", { action_id: "cg_mw_engine_claude", value: state("t", thread) }));
});

scenario("wizard, conversation default picked inside a thread whose live session is on another license of the same harness", async steps => {
  const { work, second } = twoLicenses();
  const thread = "1903000000.000700";
  const entry = await conversation("C_RTD_W9", "rtd-w9", { engine: "codex" });
  await saveSession(entry.slug, thread, "rtd-session-codex", "codex");
  const scene = { slug: entry.slug, thread, client: slack() };
  const model = firstModel("codex"), effort = firstEffort("codex", model);
  await step(steps, "license work", scene, async () => {
    await click(scene.client, "C_RTD_W9", { action_id: "cg_mw_engine_codex", value: state("c", thread) });
    await click(scene.client, "C_RTD_W9", { action_id: "cg_mw_license_1", value: state("c", thread, work) });
  });
  await step(steps, "also use second", scene, () => click(scene.client, "C_RTD_W9", { action_id: "cg_mw_also", block_id: `cg_mw_also|${state("c", thread)}`, selected_options: [{ value: second }] }));
  await step(steps, `model ${model}`, scene, () => click(scene.client, "C_RTD_W9", { action_id: "cg_model_pick_1", value: state("c", thread, model) }));
  await step(steps, `effort ${effort} ends on the moved-license card`, scene, () => click(scene.client, "C_RTD_W9", { action_id: "cg_effort_pick_1", value: state("c", thread, effort) }));
});

// ── The Settings page ────────────────────────────────────────────────────────────────────────
const page = (channelId: string, slug: string, threadTs = "") => ({ channelId, slug, threadTs, ownerId: ADMIN });
// The handler's own check of the clicker, which these calls stand in for.
const admitted = async () => {};
const onChannel = async (entry: any, channelId: string, field: string, value: string, also: string[] = []) => {
  const meta = await store.getChannelMeta(entry.slug);
  return (await slackApp.applyChannelRuntimeSelection({ entry, meta, state: page(channelId, entry.slug), actorId: ADMIN, field, value, also, admission: admitted })).notice;
};
const onThread = async (entry: any, channelId: string, thread: string, field: string, value: string, also: string[] = []) => {
  const meta = await store.getChannelMeta(entry.slug);
  return slackApp.applyThreadRuntimeSelection({ entry, meta, state: page(channelId, entry.slug, thread), actorId: ADMIN, field, value, also, admission: admitted });
};

scenario("Settings page, conversation controls", async steps => {
  settings();
  const entry = await conversation("C_RTD_S1", "rtd-s1", { model: "sonnet", effort: "medium" });
  const scene = { slug: entry.slug, thread: "" };
  const model = firstModel("codex"), effort = firstEffort("codex", model);
  await step(steps, "effort high", scene, () => onChannel(entry, "C_RTD_S1", "effort", "high"));
  await step(steps, "model haiku", scene, () => onChannel(entry, "C_RTD_S1", "model", "haiku"));
  await step(steps, "harness codex", scene, () => onChannel(entry, "C_RTD_S1", "engine", "codex"));
  await step(steps, `model ${model}`, scene, () => onChannel(entry, "C_RTD_S1", "model", model));
  await step(steps, `effort ${effort}`, scene, () => onChannel(entry, "C_RTD_S1", "effort", effort));
  await step(steps, "a Claude model on a Codex conversation", scene, () => onChannel(entry, "C_RTD_S1", "model", "haiku"));
  await step(steps, "an effort the model does not offer", scene, () => onChannel(entry, "C_RTD_S1", "effort", "ludicrous"));
  await step(steps, "model inherited", scene, () => onChannel(entry, "C_RTD_S1", "model", ""));
  await step(steps, "harness inherited", scene, () => onChannel(entry, "C_RTD_S1", "engine", ""));
  const locked = await conversation("C_RTD_S1B", "rtd-s1b", { approvedEngines: ["claude"] });
  await step(steps, "a harness the conversation does not admit", { slug: locked.slug, thread: "" }, () => onChannel(locked, "C_RTD_S1B", "engine", "codex"));
});

scenario("Settings page, thread controls and the thread reset", async steps => {
  settings();
  const thread = "1903000000.000800";
  const entry = await conversation("C_RTD_S2", "rtd-s2", { model: "sonnet", effort: "medium" });
  const scene = { slug: entry.slug, thread };
  const model = firstModel("codex"), effort = firstEffort("codex", model);
  await step(steps, "effort high on an unpinned thread", scene, () => onThread(entry, "C_RTD_S2", thread, "effort", "high"));
  await step(steps, "model haiku on an unpinned thread", scene, () => onThread(entry, "C_RTD_S2", thread, "model", "haiku"));
  await step(steps, "harness codex", scene, () => onThread(entry, "C_RTD_S2", thread, "engine", "codex"));
  await step(steps, `model ${model}`, scene, () => onThread(entry, "C_RTD_S2", thread, "model", model));
  await step(steps, `effort ${effort}`, scene, () => onThread(entry, "C_RTD_S2", thread, "effort", effort));
  await step(steps, "a Claude model on a Codex thread", scene, () => onThread(entry, "C_RTD_S2", thread, "model", "haiku"));
  await step(steps, "model inherited", scene, () => onThread(entry, "C_RTD_S2", thread, "model", ""));
  await step(steps, "harness claude", scene, () => onThread(entry, "C_RTD_S2", thread, "engine", "claude"));
  await step(steps, "harness inherited", scene, () => onThread(entry, "C_RTD_S2", thread, "engine", ""));
  await pin(entry.slug, thread, "codex", model, effort);
  await step(steps, "thread reset", scene, () => slackApp.clearThreadRuntimeSelection({ entry, state: page("C_RTD_S2", entry.slug, thread), actorId: ADMIN, admission: admitted }));
  await step(steps, "a thread control with no thread", { slug: entry.slug, thread: "" }, () => onThread(entry, "C_RTD_S2", "", "engine", "codex"));
  const locked = await conversation("C_RTD_S2B", "rtd-s2b", { approvedEngines: ["claude"] });
  await step(steps, "a harness the conversation does not admit", { slug: locked.slug, thread }, () => onThread(locked, "C_RTD_S2B", thread, "engine", "codex"));
});

scenario("Settings page, license and also-use controls", async steps => {
  const { work, second } = twoLicenses();
  const thread = "1903000000.000900";
  const entry = await conversation("C_RTD_S3", "rtd-s3");
  const scene = { slug: entry.slug, thread };
  await step(steps, "conversation: harness codex", scene, () => onChannel(entry, "C_RTD_S3", "engine", "codex"));
  await step(steps, "conversation: license work", scene, () => onChannel(entry, "C_RTD_S3", "license", work));
  await step(steps, "conversation: also use codex and second", scene, () => onChannel(entry, "C_RTD_S3", "also", "", ["codex", second]));
  await step(steps, "thread: harness codex takes the conversation's selection", scene, () => onThread(entry, "C_RTD_S3", thread, "engine", "codex"));
  await step(steps, "thread: license second", scene, () => onThread(entry, "C_RTD_S3", thread, "license", second));
  await step(steps, "thread: also use work", scene, () => onThread(entry, "C_RTD_S3", thread, "also", "", [work]));
  await step(steps, "thread: any license", scene, () => onThread(entry, "C_RTD_S3", thread, "license", "any"));
  await step(steps, "conversation: any license", scene, () => onChannel(entry, "C_RTD_S3", "license", "any"));
  await step(steps, "conversation: also use nothing", scene, () => onChannel(entry, "C_RTD_S3", "also", "", []));
});

// ── Shortcuts, the switch card and the directive on Slack's intake ───────────────────────────
const say = (client: any, channel: string, thread: string, ts: string, text: string, extra: Record<string, unknown> = {}, user = MEMBER) =>
  processMessageEvent({ type: "message", channel, channel_type: "im", user, text, ts, thread_ts: thread }, client, { botUserId: BOT, ...extra });

scenario("model and effort shortcuts", async steps => {
  settings();
  const thread = "1904.001";
  const entry = await conversation("D_RTD_P1", "rtd-p1", { effort: "medium" });
  const scene = { slug: entry.slug, thread, client: slack() };
  await step(steps, ":sol :low alone", scene, () => say(scene.client, "D_RTD_P1", thread, thread, `<@${BOT}> :sol :low`));
  await step(steps, ":sol :high with a task", scene, () => say(scene.client, "D_RTD_P1", thread, "1904.002", `<@${BOT}> :sol :high summarize shortcut-task`));
  await step(steps, ":mid with a task", scene, () => say(scene.client, "D_RTD_P1", thread, "1904.003", `<@${BOT}> :mid summarize effort-task`));
  await step(steps, ":high alone", scene, () => say(scene.client, "D_RTD_P1", thread, "1904.004", `<@${BOT}> :high`));
  await step(steps, ":opus with a task switches the thread", scene, () => say(scene.client, "D_RTD_P1", thread, "1904.005", `<@${BOT}> :opus summarize switch-task`));
  await step(steps, ":opus again does not switch", scene, () => say(scene.client, "D_RTD_P1", thread, "1904.006", `<@${BOT}> :opus summarize same-task`));
  await step(steps, "an unknown shortcut", scene, () => say(scene.client, "D_RTD_P1", thread, "1904.007", `<@${BOT}> :nope task`));
  await step(steps, "an effort the model does not offer", scene, () => say(scene.client, "D_RTD_P1", thread, "1904.008", `<@${BOT}> :sol :bogus task`));
  await step(steps, "two efforts", scene, () => say(scene.client, "D_RTD_P1", thread, "1904.009", `<@${BOT}> :high :low task`));
  settings({ engineEnabled: { claude: true, codex: false } });
  await step(steps, "a shortcut onto a harness that is switched off", scene, () => say(scene.client, "D_RTD_P1", thread, "1904.010", `<@${BOT}> :sol task`));
  settings();
  const locked = await conversation("D_RTD_P1B", "rtd-p1b", { approvedEngines: ["claude"] });
  const second = { slug: locked.slug, thread: "1904.101", client: slack() };
  await step(steps, "a shortcut onto a harness the conversation does not admit", second, () => say(second.client, "D_RTD_P1B", "1904.101", "1904.101", `<@${BOT}> :sol task`));
});

scenario("the harness-switch card's pin and the directive on Slack's intake", async steps => {
  settings();
  const thread = "1905.001";
  const entry = await conversation("D_RTD_P2", "rtd-p2");
  const scene = { slug: entry.slug, thread, client: slack() };
  await pin(entry.slug, thread, "claude", "claude-opus-5-5", "high");
  await step(steps, "Switch to Codex", scene, () => say(scene.client, "D_RTD_P2", thread, "1905.002", "summarize card-task", { engineChoice: "codex", engineChoiceSwitch: true }));
  await step(steps, "Try again on Claude changes nothing", scene, () => say(scene.client, "D_RTD_P2", thread, "1905.003", "summarize retry-task", { engineChoice: "claude", engineChoiceSwitch: false }));
  await pins.setThreadEffort(entry.slug, thread, "high");
  await step(steps, "directive: claude with a task", scene, () => say(scene.client, "D_RTD_P2", thread, "1905.004", "claude: summarize directive-task"));
  await step(steps, "directive: claude again, already pinned", scene, () => say(scene.client, "D_RTD_P2", thread, "1905.005", "claude: summarize pinned-task"));
  await step(steps, "directive: codex alone", scene, () => say(scene.client, "D_RTD_P2", thread, "1905.006", "codex"));
  const locked = await conversation("D_RTD_P2B", "rtd-p2b", { approvedEngines: ["claude"] });
  const second = { slug: locked.slug, thread: "1905.101", client: slack() };
  await step(steps, "directive onto a harness the conversation does not admit", second, () => say(second.client, "D_RTD_P2B", "1905.101", "1905.101", "codex: summarize refused-task"));
  await step(steps, "Switch onto a harness the conversation does not admit", second, () => say(second.client, "D_RTD_P2B", "1905.101", "1905.102", "summarize refused-card-task", { engineChoice: "codex", engineChoiceSwitch: true }));
});

// ── The same two on the shared intake, and the two functions themselves ──────────────────────
scenario("the harness-switch card's pin and the directive on the shared intake", async steps => {
  settings();
  await people();
  const posted: string[] = [];
  const connector = { platform: "msteams", ...TEAMS_TURN_FACTS, post: async ({ text }: any) => { posted.push(String(text)); return { messageId: `m${posted.length}` }; }, edit: async () => {}, directory: async () => ({ map: new Map(), maxWords: 1 }) };
  const ran: any[] = [];
  const ingest = createIngest({ connector, run: async (args: any) => { ran.push({ text: args.text, engine: args.engine || "" }); return { content: "Done.", engine: "claude" }; }, log: console });
  const message = (text: string, id: string) => makeInbound({ platform: "msteams", conversationId: "rtd-shared", kind: "dm", userId: MEMBER, threadKey: "rtd-thread", messageId: id, text });
  await ingest(message("hello", "rtd-0"));
  const first = message("x", "rtd-x");
  const entry = await store.getChannelEntry(first.conversationId);
  const scene = { slug: entry.slug, thread: "rtd-thread" };
  await pin(entry.slug, "rtd-thread", "claude", "claude-opus-5-5", "high");
  const said = async (act: () => Promise<unknown>) => {
    const from = posted.length, runs = ran.length;
    await act();
    return { posted: posted.slice(from).filter(text => !/^Done\.?$/.test(text)), ran: ran.slice(runs) };
  };
  await step(steps, "Switch to Codex", scene, () => said(() => ingest(message("summarize card-task", "rtd-1"), { harnessChoice: { engine: "codex", switch: true } })));
  await step(steps, "Try again on Claude changes nothing", scene, () => said(() => ingest(message("summarize retry-task", "rtd-2"), { harnessChoice: { engine: "claude", switch: false } })));
  await pins.setThreadEffort(entry.slug, "rtd-thread", "high");
  await step(steps, "directive: claude with a task", scene, () => said(() => ingest(message("claude summarize directive-task", "rtd-3"))));
  await step(steps, "directive: claude again, already pinned", scene, () => said(() => ingest(message("claude summarize pinned-task", "rtd-4"))));
  const meta = await store.getChannelMeta(entry.slug);
  await store.saveChannelMeta(entry.slug, { ...meta, template: "custom", approvedEngines: ["claude"] });
  await step(steps, "directive onto a harness the conversation does not admit", scene, () => said(() => ingest(message("codex summarize refused-task", "rtd-5"))));
  await step(steps, "Switch onto a harness the conversation does not admit", scene, () => said(() => ingest(message("summarize refused-card-task", "rtd-6"), { harnessChoice: { engine: "codex", switch: true } })));
});

scenario("pinHarnessChoice and applyEngineDirective: what survives the move", async steps => {
  const { work, second } = twoLicenses();
  const thread = "1906.001";
  const entry = await conversation("C_RTD_F1", "rtd-f1", { engine: work, licensePool: [second] });
  const scene = { slug: entry.slug, thread };
  const meta = effectiveMeta(await store.getChannelMeta(entry.slug));
  const who = { actor: MEMBER, channelId: "C_RTD_F1" };
  const model = firstModel("codex"), effort = firstEffort("codex", model);
  const directive = (text: string, extra: Record<string, unknown> = {}) => applyEngineDirective({ text, slug: entry.slug, threadKey: thread, meta, validate: async () => true, ...who, ...extra });
  await pin(entry.slug, thread, "claude", "claude-opus-5-5", "high");
  await step(steps, "switch pin onto the Codex sign-in", scene, () => pinHarnessChoice({ slug: entry.slug, threadKey: thread, engine: "codex", meta, ...who }));
  await pins.setThreadModel(entry.slug, thread, model);
  await pins.setThreadEffort(entry.slug, thread, effort);
  await step(steps, "switch pin onto a named license keeps what fits", scene, () => pinHarnessChoice({ slug: entry.slug, threadKey: thread, engine: second, meta, ...who }));
  await step(steps, "switch pin onto Claude", scene, () => pinHarnessChoice({ slug: entry.slug, threadKey: thread, engine: "claude", meta, ...who }));
  await step(steps, "directive: codex takes the conversation's selection", scene, () => directive("codex: do the thing"));
  await pins.setThreadModel(entry.slug, thread, model);
  await pins.setThreadEffort(entry.slug, thread, effort);
  await step(steps, "directive: codex again keeps the thread's own pin, model and effort", scene, () => directive("codex do it again"));
  await step(steps, "directive: a refused pick", scene, () => directive("claude: please", { validate: async () => false }));
  await step(steps, "directive: selection skipped for a card retry", scene, () => directive("claude: please", { skipSelection: true }));
  await step(steps, "directive: claude", scene, () => directive("use claude for this"));
  await step(steps, "no directive in the text", scene, () => directive("explain how to switch to codex in a script"));
});

// ── What a door meets after an administrator changed what can run ────────────────────────────
// A stored default, a pin or a pool can name something that was switched off, removed or passed
// over since it was stored. The doors met those states with their own checks and wrote what they
// had resolved; these scenarios record exactly that.
const switchOff = (...ids: string[]) => saveSettings({ engineEnabled: { ...getEngineEnabledMap(), ...Object.fromEntries(ids.map(id => [id, false])) } });

scenario("a conversation whose stored harness was switched off since", async steps => {
  settings();
  const thread = "1908000000.000100";
  const model = firstModel("codex"), effort = firstEffort("codex", model);
  const stored = { engine: "codex", model, effort };
  const top = await conversation("C_RTD_X1A", "rtd-x1a", stored);
  const inside = await conversation("C_RTD_X1B", "rtd-x1b", stored);
  await pin(inside.slug, thread, "codex", model, effort);
  const moved = await conversation("C_RTD_X1C", "rtd-x1c", stored);
  const picks = await conversation("C_RTD_X1D", "rtd-x1d", stored);
  const paged = await conversation("C_RTD_X1E", "rtd-x1e", stored);
  const fields = await conversation("C_RTD_X1F", "rtd-x1f", stored);
  switchOff("codex");
  const client = slack();
  await step(steps, "wizard: use defaults", { slug: top.slug, thread: "", client }, () => click(client, "C_RTD_X1A", { action_id: "cg_mw_engine_reset", value: state("c", "") }));
  await step(steps, "wizard: use defaults from inside a thread pinned to it", { slug: inside.slug, thread, client }, () => click(client, "C_RTD_X1B", { action_id: "cg_mw_engine_reset", value: state("c", thread) }));
  await step(steps, "wizard: harness claude", { slug: moved.slug, thread: "", client }, () => click(client, "C_RTD_X1C", { action_id: "cg_mw_engine_claude", value: state("c", "") }));
  await step(steps, "wizard: model default", { slug: picks.slug, thread: "", client }, () => click(client, "C_RTD_X1D", { action_id: "cg_model_pick_0", value: state("c", "", "__default__") }));
  await step(steps, "wizard: effort default", { slug: picks.slug, thread: "", client }, () => click(client, "C_RTD_X1D", { action_id: "cg_effort_pick_0", value: state("c", "", "__default__") }));
  await step(steps, "Settings: harness inherited", { slug: paged.slug, thread: "" }, () => onChannel(paged, "C_RTD_X1E", "engine", ""));
  await step(steps, "Settings: model inherited", { slug: fields.slug, thread: "" }, () => onChannel(fields, "C_RTD_X1F", "model", ""));
  await step(steps, "Settings: effort inherited", { slug: fields.slug, thread: "" }, () => onChannel(fields, "C_RTD_X1F", "effort", ""));
  settings();
});

scenario("a thread pinned to a harness that was switched off since", async steps => {
  settings();
  const thread = "1908000000.000200";
  const model = firstModel("codex"), effort = firstEffort("codex", model);
  const other = (effortsForModel("codex", model) as string[])[1];
  const make = async (id: string, name: string) => {
    const entry = await conversation(id, name, { model: "sonnet", effort: "medium" });
    await pin(entry.slug, thread, "codex", model, effort);
    return entry;
  };
  const a = await make("C_RTD_X2A", "rtd-x2a"), b = await make("C_RTD_X2B", "rtd-x2b"), c = await make("C_RTD_X2C", "rtd-x2c"), d = await make("C_RTD_X2D", "rtd-x2d");
  const dm = await conversation("D_RTD_X2E", "rtd-x2e");
  await pin(dm.slug, "1908.201", "codex", model, effort);
  switchOff("codex");
  const client = slack();
  const sceneA = { slug: a.slug, thread, client };
  await step(steps, "wizard: conversation model picked inside the thread", sceneA, () => click(client, "C_RTD_X2A", { action_id: "cg_model_pick_1", value: state("c", thread, "haiku") }));
  await step(steps, "wizard: conversation effort picked inside the thread", sceneA, () => click(client, "C_RTD_X2A", { action_id: "cg_effort_pick_1", value: state("c", thread, "low") }));
  const sceneB = { slug: b.slug, thread, client };
  await step(steps, "wizard: thread model", sceneB, () => click(client, "C_RTD_X2B", { action_id: "cg_model_pick_1", value: state("t", thread, firstModel("codex")) }));
  await step(steps, "wizard: thread effort", sceneB, () => click(client, "C_RTD_X2B", { action_id: "cg_effort_pick_1", value: state("t", thread, other) }));
  await step(steps, "wizard: thread model default", sceneB, () => click(client, "C_RTD_X2B", { action_id: "cg_model_pick_0", value: state("t", thread, "__default__") }));
  await step(steps, "wizard: thread harness codex", sceneB, () => click(client, "C_RTD_X2B", { action_id: "cg_mw_engine_codex", value: state("t", thread) }));
  await step(steps, "wizard: thread use defaults", sceneB, () => click(client, "C_RTD_X2B", { action_id: "cg_mw_engine_reset", value: state("t", thread) }));
  const sceneC = { slug: c.slug, thread };
  await step(steps, "Settings: thread effort", sceneC, () => onThread(c, "C_RTD_X2C", thread, "effort", other));
  await step(steps, "Settings: thread model inherited", sceneC, () => onThread(c, "C_RTD_X2C", thread, "model", ""));
  await step(steps, "Settings: thread harness inherited", sceneC, () => onThread(c, "C_RTD_X2C", thread, "engine", ""));
  await step(steps, "Settings: thread reset", { slug: d.slug, thread }, () => slackApp.clearThreadRuntimeSelection({ entry: d, state: page("C_RTD_X2D", d.slug, thread), actorId: ADMIN, admission: admitted }));
  const sceneE = { slug: dm.slug, thread: "1908.201", client };
  await step(steps, "effort shortcut alone", sceneE, () => say(client, "D_RTD_X2E", "1908.201", "1908.202", `<@${BOT}> :${other}`));
  await step(steps, "directive: codex", sceneE, () => say(client, "D_RTD_X2E", "1908.201", "1908.203", "codex"));
  settings();
});

scenario("Any license beside a license that is not the harness's own sign-in", async steps => {
  const { work } = twoLicenses();
  const thread = "1908000000.000300";
  const any = { engine: work, licensePool: "any" };
  const client = slack();
  const a = await conversation("C_RTD_X3A", "rtd-x3a", any);
  const sceneA = { slug: a.slug, thread, client };
  await step(steps, "wizard: harness codex at conversation scope", sceneA, () => click(client, "C_RTD_X3A", { action_id: "cg_mw_engine_codex", value: state("c", "") }));
  await step(steps, "wizard: harness codex at thread scope takes the conversation's selection", sceneA, () => click(client, "C_RTD_X3A", { action_id: "cg_mw_engine_codex", value: state("t", thread) }));
  await step(steps, "wizard: harness codex again keeps the thread's own selection", sceneA, () => click(client, "C_RTD_X3A", { action_id: "cg_mw_engine_codex", value: state("t", thread) }));
  const b = await conversation("C_RTD_X3B", "rtd-x3b", any);
  const sceneB = { slug: b.slug, thread, client };
  await saveSession(b.slug, thread, "rtd-session-claude-x3", "claude");
  await step(steps, "wizard: harness codex at conversation scope, inside a thread whose live session is on Claude", sceneB, () => click(client, "C_RTD_X3B", { action_id: "cg_mw_engine_codex", value: state("c", thread) }));
  const c = await conversation("C_RTD_X3C", "rtd-x3c", any);
  const sceneC = { slug: c.slug, thread };
  await step(steps, "Settings: thread harness codex", sceneC, () => onThread(c, "C_RTD_X3C", thread, "engine", "codex"));
  await step(steps, "Settings: thread model", sceneC, () => onThread(c, "C_RTD_X3C", thread, "model", firstModel("codex")));
  await step(steps, "Settings: conversation harness codex", sceneC, () => onChannel(c, "C_RTD_X3C", "engine", "codex"));
  await step(steps, "Settings: conversation license any", sceneC, () => onChannel(c, "C_RTD_X3C", "license", "any"));
  const d = await conversation("C_RTD_X3D", "rtd-x3d", any);
  const sceneD = { slug: d.slug, thread };
  const meta = effectiveMeta(await store.getChannelMeta(d.slug));
  const who = { actor: MEMBER, channelId: "C_RTD_X3D" };
  await pin(d.slug, thread, work, "", "", "any");
  await step(steps, "directive: codex keeps the thread on its license with Any license", sceneD, () => applyEngineDirective({ text: "codex: go", slug: d.slug, threadKey: thread, meta, validate: async () => true, ...who }));
  await step(steps, "switch pin onto the Codex sign-in", sceneD, () => pinHarnessChoice({ slug: d.slug, threadKey: thread, engine: "codex", meta, ...who }));
  await step(steps, "switch pin onto the license", sceneD, () => pinHarnessChoice({ slug: d.slug, threadKey: thread, engine: work, meta, ...who }));
});

scenario("Any license stored where the harness has a single license", async steps => {
  settings();
  const thread = "1908.301";
  const entry = await conversation("D_RTD_X4", "rtd-x4", { engine: "codex", licensePool: "any" });
  const client = slack();
  const scene = { slug: entry.slug, thread, client };
  const meta = effectiveMeta(await store.getChannelMeta(entry.slug));
  await step(steps, "switch pin onto Codex", scene, () => pinHarnessChoice({ slug: entry.slug, threadKey: thread, engine: "codex", meta, actor: MEMBER, channelId: "D_RTD_X4" }));
  await step(steps, "model shortcut alone", { slug: entry.slug, thread: "1908.311", client }, () => say(client, "D_RTD_X4", "1908.311", "1908.311", `<@${BOT}> :sol`));
  await step(steps, "wizard: harness codex at thread scope", { slug: entry.slug, thread: "1908.321", client }, () => click(client, "D_RTD_X4", { action_id: "cg_mw_engine_codex", value: state("t", "1908.321") }));
  await step(steps, "wizard: harness codex at conversation scope", { slug: entry.slug, thread: "", client }, () => click(client, "D_RTD_X4", { action_id: "cg_mw_engine_codex", value: state("c", "") }));
  await step(steps, "Settings: thread harness codex", { slug: entry.slug, thread: "1908.331" }, () => onThread(entry, "D_RTD_X4", "1908.331", "engine", "codex"));
});

scenario("a pool that names a license switched off since", async steps => {
  const { work, second } = twoLicenses();
  const thread = "1908000000.000500";
  const pooled = { engine: work, licensePool: [second] };
  const client = slack();
  const make = async (id: string, name: string) => {
    const entry = await conversation(id, name, pooled);
    await pin(entry.slug, thread, work, "", "", [second]);
    return entry;
  };
  const a = await make("C_RTD_X5A", "rtd-x5a"), b = await make("C_RTD_X5B", "rtd-x5b"), c = await make("C_RTD_X5C", "rtd-x5c");
  switchOff(second);
  const sceneA = { slug: a.slug, thread, client };
  await step(steps, "wizard: harness codex at thread scope", sceneA, () => click(client, "C_RTD_X5A", { action_id: "cg_mw_engine_codex", value: state("t", thread) }));
  await step(steps, "wizard: harness codex at conversation scope", sceneA, () => click(client, "C_RTD_X5A", { action_id: "cg_mw_engine_codex", value: state("c", "") }));
  const sceneB = { slug: b.slug, thread };
  await step(steps, "Settings: thread model", sceneB, () => onThread(b, "C_RTD_X5B", thread, "model", firstModel("codex")));
  await step(steps, "Settings: thread harness codex", sceneB, () => onThread(b, "C_RTD_X5B", thread, "engine", "codex"));
  await step(steps, "Settings: conversation effort", sceneB, () => onChannel(b, "C_RTD_X5B", "effort", firstEffort("codex", firstModel("codex"))));
  await step(steps, "Settings: conversation harness codex", sceneB, () => onChannel(b, "C_RTD_X5B", "engine", "codex"));
  const sceneC = { slug: c.slug, thread };
  const meta = effectiveMeta(await store.getChannelMeta(c.slug));
  const who = { actor: MEMBER, channelId: "C_RTD_X5C" };
  await step(steps, "directive: codex", sceneC, () => applyEngineDirective({ text: "codex: go", slug: c.slug, threadKey: thread, meta, validate: async () => true, ...who }));
  await step(steps, "switch pin onto the license", sceneC, () => pinHarnessChoice({ slug: c.slug, threadKey: thread, engine: work, meta, ...who }));
  await step(steps, "switch pin onto the Codex sign-in", sceneC, () => pinHarnessChoice({ slug: c.slug, threadKey: thread, engine: "codex", meta, ...who }));
});

scenario("a conversation default and a pin that name a license removed since", async steps => {
  const { second } = twoLicenses();
  const thread = "1908000000.000600";
  const model = firstModel("codex"), effort = firstEffort("codex", model);
  const make = async (id: string, name: string) => {
    const entry = await conversation(id, name, { engine: second, licensePool: "", model, effort });
    await pin(entry.slug, thread, second, model, effort);
    return entry;
  };
  const a = await make("C_RTD_X6A", "rtd-x6a"), b = await make("C_RTD_X6B", "rtd-x6b"), c = await make("C_RTD_X6C", "rtd-x6c"), d = await make("C_RTD_X6D", "rtd-x6d");
  await deleteLicense(second);
  const client = slack();
  const sceneA = { slug: a.slug, thread, client };
  await step(steps, "wizard: conversation effort", sceneA, () => click(client, "C_RTD_X6A", { action_id: "cg_effort_pick_1", value: state("c", "", "low") }));
  await step(steps, "wizard: conversation model", sceneA, () => click(client, "C_RTD_X6A", { action_id: "cg_model_pick_1", value: state("c", "", "haiku") }));
  await step(steps, "wizard: thread effort", sceneA, () => click(client, "C_RTD_X6A", { action_id: "cg_effort_pick_1", value: state("t", thread, "low") }));
  await step(steps, "wizard: thread model", sceneA, () => click(client, "C_RTD_X6A", { action_id: "cg_model_pick_1", value: state("t", thread, "haiku") }));
  await step(steps, "wizard: thread use defaults", sceneA, () => click(client, "C_RTD_X6A", { action_id: "cg_mw_engine_reset", value: state("t", thread) }));
  await step(steps, "wizard: conversation use defaults", sceneA, () => click(client, "C_RTD_X6A", { action_id: "cg_mw_engine_reset", value: state("c", "") }));
  const sceneB = { slug: b.slug, thread, client };
  await step(steps, "wizard: conversation harness claude from inside the thread", sceneB, () => click(client, "C_RTD_X6B", { action_id: "cg_mw_engine_claude", value: state("c", thread) }));
  const sceneC = { slug: c.slug, thread };
  await step(steps, "Settings: conversation effort", sceneC, () => onChannel(c, "C_RTD_X6C", "effort", "low"));
  await step(steps, "Settings: conversation model", sceneC, () => onChannel(c, "C_RTD_X6C", "model", "haiku"));
  await step(steps, "Settings: thread effort", sceneC, () => onThread(c, "C_RTD_X6C", thread, "effort", "low"));
  await step(steps, "Settings: thread model", sceneC, () => onThread(c, "C_RTD_X6C", thread, "model", "haiku"));
  await step(steps, "Settings: thread harness inherited", sceneC, () => onThread(c, "C_RTD_X6C", thread, "engine", ""));
  await step(steps, "Settings: conversation harness inherited", sceneC, () => onChannel(c, "C_RTD_X6C", "engine", ""));
  await step(steps, "Settings: thread reset", { slug: d.slug, thread }, () => slackApp.clearThreadRuntimeSelection({ entry: d, state: page("C_RTD_X6D", d.slug, thread), actorId: ADMIN, admission: admitted }));
});

scenario("a thread with no pin whose live session is on the other harness", async steps => {
  settings();
  const thread = "1908000000.000700";
  const client = slack();
  const a = await conversation("C_RTD_X7A", "rtd-x7a"), b = await conversation("C_RTD_X7B", "rtd-x7b");
  await saveSession(a.slug, thread, "rtd-session-codex-x7a", "codex");
  await saveSession(b.slug, thread, "rtd-session-codex-x7b", "codex");
  const sceneA = { slug: a.slug, thread, client };
  await step(steps, "wizard: thread model", sceneA, () => click(client, "C_RTD_X7A", { action_id: "cg_model_pick_1", value: state("t", thread, "haiku") }));
  await step(steps, "wizard: thread effort", sceneA, () => click(client, "C_RTD_X7A", { action_id: "cg_effort_pick_1", value: state("t", thread, "xhigh") }));
  await step(steps, "wizard: conversation model picked inside the thread", sceneA, () => click(client, "C_RTD_X7A", { action_id: "cg_model_pick_1", value: state("c", thread, "haiku") }));
  await step(steps, "wizard: conversation effort picked inside the thread", sceneA, () => click(client, "C_RTD_X7A", { action_id: "cg_effort_pick_1", value: state("c", thread, "low") }));
  const sceneB = { slug: b.slug, thread };
  for (const [field, value] of [["model", firstModel("codex")], ["effort", "max"], ["model", "haiku"], ["engine", "claude"], ["effort", "xhigh"], ["engine", ""]]) {
    await step(steps, `Settings: thread ${field} ${value || "inherited"}`, sceneB, () => onThread(b, "C_RTD_X7B", thread, field, value));
  }
});

scenario("a direct message that follows the organization's template", async steps => {
  settings({ dmTemplates: { user: { engine: "codex", model: firstModel("codex"), effort: "max" } } });
  await people();
  const thread = "1908.701";
  const entry = await store.upsertChannelEntry("D_RTD_X8", { name: "rtd-x8", type: "im", isDM: true });
  await store.saveChannelMeta(entry.slug, { channelId: "D_RTD_X8", name: entry.name, type: "im", isDM: true, template: "user", engine: "", model: "", effort: "", dmUserId: MEMBER });
  const client = slack();
  const scene = { slug: entry.slug, thread, client };
  const model = (wizard.modelOptionsForEngine("codex", "") as any[]).map(option => option.value).filter(value => value !== "__default__")[1] as string;
  const press = (action: Record<string, unknown>) => click(client, "D_RTD_X8", action, MEMBER);
  await step(steps, "wizard: effort at conversation scope", scene, () => press({ action_id: "cg_effort_pick_1", value: state("c", "", "high") }));
  await step(steps, `wizard: model ${model} at conversation scope`, scene, () => press({ action_id: "cg_model_pick_1", value: state("c", "", model) }));
  await step(steps, "wizard: thread model", scene, () => press({ action_id: "cg_model_pick_1", value: state("t", thread, model) }));
  await step(steps, "wizard: thread effort", scene, () => press({ action_id: "cg_effort_pick_1", value: state("t", thread, "low") }));
  await step(steps, "wizard: harness claude at conversation scope", scene, () => press({ action_id: "cg_mw_engine_claude", value: state("c", "") }));
  await step(steps, "wizard: harness codex at conversation scope", scene, () => press({ action_id: "cg_mw_engine_codex", value: state("c", "") }));
  await step(steps, "wizard: use defaults", scene, () => press({ action_id: "cg_mw_engine_reset", value: state("c", "") }));
  settings();
});

// ── /resume ──────────────────────────────────────────────────────────────────────────────────
// The native handler needs Node's module mock for its runtime resolver, so it runs in a child
// (test/fixtures/slack-resume-pins.mjs) and hands its record back as JSON.
test("/resume pins the thread to the adopted session's license", () => {
  const out = execFileSync(process.execPath, ["--experimental-test-module-mocks", fileURLToPath(new URL("./fixtures/slack-resume-pins.mjs", import.meta.url))], {
    env: process.env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 60_000,
  });
  const steps = JSON.parse(out.slice(out.lastIndexOf("\n@@RECORD@@") + "\n@@RECORD@@".length));
  recorded["/resume"] = steps;
  if (!RECORD) assert.deepEqual(steps, expected["/resume"]);
});
