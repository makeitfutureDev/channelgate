// The typed runtime commands — `/model`, `/license` and `/effort` — as they answered and what they
// stored BEFORE they were re-pointed at the settings layer (src/gateway/settings/). Every case
// records the exact reply descriptions the command registry emitted, the text the shared ingest
// worded from them, and the exact `thread_overrides` rows afterwards. The settings layer must
// leave all three as they are here, character for character: an edit to an expected value in
// this file is a behaviour change, never a refactor.
//
// The conversations below are never stored and the acting account has no user record, the way
// test/engine-licenses-platforms.test.js runs: the typed commands work from the record the intake
// hands them, and "who may run it" was decided by the intake's admission.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { createConversationControls } = await import("../src/platforms/conversation-controls.js");
const { makeInbound } = await import("../src/platforms/inbound.js");
const { COMMANDS } = await import("../src/gateway/commands.ts");
const { saveSettings } = await import("../src/config/settings.js");
const { getChannelMeta, getUser } = await import("../src/config/store.js");
const { createLicense, deleteLicense } = await import("../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");
const { effortsForModel, modelsForEngine } = await import("../src/engines/registry.js");
const { setThreadRuntimeOverrides } = await import("../src/gateway/thread-engine.js");
const { getDb } = await import("../src/db/index.js");

type Reply = Record<string, unknown>;
type Meta = Record<string, unknown>;
type Rows = Record<string, string>;
type Options = { intake?: "platform-ingest" | "slack-pipeline"; nativeRuntimePicker?: boolean; picked?: { license: string; also: string[] }; waiting?: () => { count: number; authors: string[] } };

const ACTOR = "teams:runtime-nobody";
// Said after a change that was saved while the session had work (owner decision 2: a change is
// accepted while the session works, on every door).
const WORKING = " This session is working: the request that is running finishes on what it started with. Requests already queued here, and every later message, use the new setting.";
// The settings layer's own sentence for a write that found other rows than it was planned on (a
// typed command has no General card to reopen).
const STALE = "The settings of this session changed while you were choosing. Look at them again before applying your changes.";
const USAGE = "Use /model [harness] [model|default] with a model belonging to that harness.";

// A Codex sign-in license an administrator added and signed in (test/engine-licenses.test.js).
const jwt = () => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_account_id: "lic-test" } })).toString("base64url")}.fixture`;
function signedInLicense(label: string): { id: string } {
  const license = (createLicense as unknown as (input: Record<string, string>) => { id: string })({ kind: "codex-login", label, type: "business" });
  mkdirSync(licenseLoginHome(license.id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(license.id), "auth.json"), JSON.stringify({ tokens: { access_token: jwt(), refresh_token: "fixture-refresh", account_id: "lic-test" } }), { mode: 0o600 });
  return license;
}
// One license per harness — what every install has before an administrator adds any.
const reset = () => saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6.1-terra" });
// Codex with three licenses: its own sign-in, "Work" and "Spare".
function severalLicenses() {
  reset();
  return { work: signedInLicense("Work"), spare: signedInLicense("Spare") };
}

let sequence = 0;
const nextSlug = () => `settings-runtime-characterization-${++sequence}`;
const rows = (slug: string, sessionKey = "root"): Rows => Object.fromEntries((getDb()
  .prepare("SELECT kind, value FROM thread_overrides WHERE slug = ? AND thread_key = ? ORDER BY kind").all(slug, sessionKey) as { kind: string; value: string }[])
  .map((row) => [row.kind, row.value]));

// Both intakes reach the registry through `COMMANDS.dispatch`: the wrapper records each reply
// description on its way to the surface, and can stand in for Slack's intake (which hands the same
// lane to the same registry, src/slack/message-pipeline.js).
const emitted: Reply[] = [];
let override: Record<string, unknown> = {};
const dispatch = COMMANDS.dispatch.bind(COMMANDS);
mock.method(COMMANDS, "dispatch", (invocation: Parameters<typeof dispatch>[0], context: Parameters<typeof dispatch>[1], emit: Parameters<typeof dispatch>[2]) =>
  dispatch(invocation, { ...context, ...override } as typeof context, async (reply) => { emitted.push(reply as Reply); return emit(reply); }));

const controls = createConversationControls();
const inbound = (slug: string, text: string) => (makeInbound as (input: Record<string, unknown>) => { conversationId: string })({ platform: "msteams", conversationId: `19:${slug}@thread.v2`, messageId: "command", kind: "channel", userId: ACTOR, text, mentionsBot: true });
async function run(slug: string, text: string, meta: Meta, options: Options = {}) {
  const said: string[] = [];
  emitted.length = 0;
  override = { ...(options.intake ? { intake: options.intake } : {}), ...(options.nativeRuntimePicker ? { nativeRuntimePicker: true } : {}) };
  const message = inbound(slug, text);
  const handled = await (controls.command as unknown as (input: Record<string, unknown>) => Promise<boolean>)({ message, sessionKey: "root", slug, meta, authorIsAdmin: false,
    reply: async (value: string) => { said.push(value); }, ...(options.picked ? { picked: options.picked } : {}),
    ...(options.waiting ? { pendingForSession: async () => options.waiting!() } : {}) });
  override = {};
  return { handled, replies: emitted.map((reply) => structuredClone(reply)), said, rows: rows(slug) };
}
// A request that runs in the session until the test lets it end.
async function occupy(slug: string) {
  let started = () => {}, finish = () => {};
  const running = new Promise<void>((resolve) => { started = resolve; });
  const done = controls.execute({ message: { conversationId: inbound(slug, "").conversationId, userId: "29:author" }, sessionKey: "root", queued: async () => {},
    work: async () => { started(); await new Promise<void>((resolve) => { finish = resolve; }); } });
  await running;
  return async () => { finish(); await done; };
}
const one = (reply: Reply, said: string, stored: Rows) => ({ handled: true, replies: [reply], said: [said], rows: stored });

test("the conversations here are never stored and the acting account has no user record", async () => {
  reset();
  const slug = nextSlug();
  assert.deepEqual(await run(slug, "/model codex", { engine: "claude" }),
    one({ kind: "model-saved", selection: "Codex", model: "" }, "Session harness: Codex; model: inherited default.", { engine: "codex" }));
  assert.equal(await getChannelMeta(slug), null);
  assert.equal(await getUser(ACTOR), null);
});

test("a harness with one license: the bare commands, and /license has nothing to choose", async () => {
  reset();
  const slug = nextSlug(), meta = { engine: "claude" };
  const models = (modelsForEngine("claude") as { value: string }[]).map((item) => item.value);
  const efforts = [...effortsForModel("claude", "sonnet") as string[]];
  assert.deepEqual(await run(slug, "/model", meta), one(
    { kind: "model", selection: "Claude Code", model: "sonnet", harnesses: [{ id: "claude", label: "Claude Code" }, { id: "codex", label: "Codex" }], models, licenseStep: false },
    `Harness: Claude Code; model: sonnet. Harnesses: Claude Code (claude), Codex (codex). Models: ${models.join(", ")}.`, {}));
  assert.deepEqual(await run(slug, "/license", meta), one({ kind: "license", selection: "Claude Code", harness: "Claude Code", licenses: null },
    "License selection: Claude Code. Claude Code has a single license here, so there is nothing to choose.", {}));
  assert.deepEqual(await run(slug, "/effort", meta), one({ kind: "effort", effort: "", available: efforts }, `Effort: engine default. Available: ${efforts.join(", ")}.`, {}));
  for (const text of ["/license any", "/license claude", "/license 1", "/license nope"]) {
    assert.deepEqual(await run(slug, text, meta), one({ kind: "license-single", harness: "Claude Code" }, "Claude Code has a single license here, so there is nothing to choose.", {}), text);
  }
  // `default` is not a choice between licenses, so it is saved even here: the pin goes.
  setThreadRuntimeOverrides(slug, "root", { engine: "codex", model: "gpt-6.1-terra", effort: "" });
  assert.deepEqual(await run(slug, "/license default", meta), one({ kind: "license-saved", selection: "Claude Code", inherited: true },
    "Session license: inherited default (Claude Code).", {}));
});

test("a harness with no license this conversation can use", async () => {
  // Not approved here: the harness has a sign-in, and none of its licenses may run in this
  // conversation. The answer is the sentence every other door gives for the Approved harnesses
  // list (QA qa073, HARNESS-APPROVALS-01: the typed command said "Codex has no license this
  // conversation can use." and named neither the list nor what it admits).
  reset();
  const slug = nextSlug();
  const notApproved = "Codex is not approved for this conversation. Approved here: Claude. Pick one of those, or ask an Enterprise administrator to change Approved harnesses in the channel settings.";
  assert.deepEqual(await run(slug, "/model codex", { engine: "claude", approvedEngines: ["claude"] }), one({ kind: "said", text: notApproved }, notApproved, {}));
  assert.deepEqual(await run(slug, "/model codex gpt-6.1-terra", { engine: "claude", approvedEngines: ["claude"] }), one({ kind: "said", text: notApproved }, notApproved, {}));
  const anyClaude = "Codex is not approved for this conversation. Approved here: Claude Code (any license). Pick one of those, or ask an Enterprise administrator to change Approved harnesses in the channel settings.";
  assert.deepEqual(await run(slug, "/model codex", { engine: "claude", approvedEngines: ["harness:claude"] }), one({ kind: "said", text: anyClaude }, anyClaude, {}));
  // Switched off: its own refusal says why.
  saveSettings({ engineEnabled: { claude: true, codex: false } });
  assert.deepEqual(await run(slug, "/model codex", { engine: "claude" }),
    one({ kind: "said", text: "Codex is disabled — enable it in Settings before selecting it." }, "Codex is disabled — enable it in Settings before selecting it.", {}));
  reset();
});

test("`default`: /model keeps the selection and drops the model, /license drops the pin, /effort drops the effort", async () => {
  const { work, spare } = severalLicenses();
  const slug = nextSlug(), meta = { engine: "codex" };
  // /model default on a session with no pin of its own pins the license it already runs on.
  assert.deepEqual(await run(slug, "/model default", meta), one({ kind: "model-saved", selection: "Codex · Default sign-in", model: "" },
    "Session harness: Codex · Default sign-in; model: inherited default.", { engine: "codex" }));
  setThreadRuntimeOverrides(slug, "root", { engine: work.id, licensePool: [spare.id], model: "gpt-6.1-terra", effort: "high" });
  assert.deepEqual(await run(slug, "/model default", meta), one({ kind: "model-saved", selection: "Codex · Work, then Spare", model: "" },
    "Session harness: Codex · Work, then Spare; model: inherited default.", { engine: work.id, license_pool: JSON.stringify([spare.id]), effort: "high" }));
  assert.deepEqual(await run(slug, "/effort default", meta), one({ kind: "effort-saved", effort: "" }, "Session effort: inherited default.",
    { engine: work.id, license_pool: JSON.stringify([spare.id]) }));
  // Known oddity, kept: on a conversation that names no pool of its own, the answer describes the
  // inherited license with the pool the session's pin just gave up ("then Spare").
  setThreadRuntimeOverrides(slug, "root", { engine: work.id, licensePool: [spare.id], model: "gpt-6.1-terra", effort: "high" });
  assert.deepEqual(await run(slug, "/license default", meta), one({ kind: "license-saved", selection: "Codex · Default sign-in, then Spare", inherited: true },
    "Session license: inherited default (Codex · Default sign-in, then Spare).", { model: "gpt-6.1-terra", effort: "high" }));
  setThreadRuntimeOverrides(slug, "root", { engine: work.id, licensePool: [spare.id], model: "gpt-6.1-terra", effort: "high" });
  assert.deepEqual(await run(slug, "/license default", { engine: "codex", licensePool: "" }), one({ kind: "license-saved", selection: "Codex · Default sign-in", inherited: true },
    "Session license: inherited default (Codex · Default sign-in).", { model: "gpt-6.1-terra", effort: "high" }));
  // A session that follows the conversation and has nothing of its own: nothing is stored.
  const bare = nextSlug();
  assert.deepEqual(await run(bare, "/license default", meta), one({ kind: "license-saved", selection: "Codex · Default sign-in", inherited: true },
    "Session license: inherited default (Codex · Default sign-in).", {}));
  assert.deepEqual(await run(bare, "/effort default", meta), one({ kind: "effort-saved", effort: "" }, "Session effort: inherited default.", {}));
});

test("/model: a harness word, a license id typed as the harness word, a model alone, and a picker's license step", async () => {
  const { work, spare } = severalLicenses();
  const meta = { engine: work.id, licensePool: [spare.id] };

  // A harness word takes the conversation's own licenses for that harness.
  const slug = nextSlug();
  assert.deepEqual(await run(slug, "/model codex", meta), one({ kind: "model-saved", selection: "Codex · Work, then Spare", model: "" },
    "Session harness: Codex · Work, then Spare; model: inherited default.", { engine: work.id, license_pool: JSON.stringify([spare.id]) }));
  // On a conversation of the other harness: the harness's own sign-in, then its other sign-ins.
  const other = nextSlug();
  assert.deepEqual(await run(other, "/model codex gpt-6.1-terra", { engine: "claude" }), one({ kind: "model-saved", selection: "Codex · Default sign-in, then Work, Spare", model: "gpt-6.1-terra" },
    "Session harness: Codex · Default sign-in, then Work, Spare; model: gpt-6.1-terra.", { engine: "codex", license_pool: JSON.stringify([work.id, spare.id]), model: "gpt-6.1-terra" }));

  // A license id as the first word pins that one license and nothing to move to.
  const byId = nextSlug();
  assert.deepEqual(await run(byId, `/model ${spare.id}`, meta), one({ kind: "model-saved", selection: "Codex · Spare", model: "" },
    "Session harness: Codex · Spare; model: inherited default.", { engine: spare.id }));
  assert.deepEqual(await run(byId, `/model ${spare.id} gpt-6.1-terra`, meta), one({ kind: "model-saved", selection: "Codex · Spare", model: "gpt-6.1-terra" },
    "Session harness: Codex · Spare; model: gpt-6.1-terra.", { engine: spare.id, model: "gpt-6.1-terra" }));
  // The harness word in a session already pinned to one of its licenses keeps the pin.
  assert.deepEqual(await run(byId, "/model codex", meta), one({ kind: "model-saved", selection: "Codex · Spare", model: "" },
    "Session harness: Codex · Spare; model: inherited default.", { engine: spare.id }));
  // A model alone keeps the session's selection.
  assert.deepEqual(await run(byId, "/model gpt-6.1-terra", meta), one({ kind: "model-saved", selection: "Codex · Spare", model: "gpt-6.1-terra" },
    "Session harness: Codex · Spare; model: gpt-6.1-terra.", { engine: spare.id, model: "gpt-6.1-terra" }));
  // The other harness's own id is a harness word.
  assert.deepEqual(await run(byId, "/model claude", meta), one({ kind: "model-saved", selection: "Claude Code", model: "" },
    "Session harness: Claude Code; model: inherited default.", { engine: "claude" }));

  // A native picker's license step travels with the harness word.
  const picked = nextSlug();
  assert.deepEqual(await run(picked, "/model codex", meta, { picked: { license: spare.id, also: [work.id] } }), one({ kind: "model-saved", selection: "Codex · Spare, then Work", model: "" },
    "Session harness: Codex · Spare, then Work; model: inherited default.", { engine: spare.id, license_pool: JSON.stringify([work.id]) }));
  assert.deepEqual(await run(picked, "/model codex gpt-6.1-terra", meta, { picked: { license: "any", also: [] } }), one({ kind: "model-saved", selection: "Codex · any license", model: "gpt-6.1-terra" },
    "Session harness: Codex · any license; model: gpt-6.1-terra.",
    // (The layer's reading of "this license first, then any other": the session keeps the license it stores as the first one.)
    { engine: spare.id, license_pool: "any", model: "gpt-6.1-terra" }));
  assert.deepEqual(await run(picked, "/model codex", meta, { picked: { license: "codex-lic-00000000", also: [] } }),
    one({ kind: "said", text: "That Codex license is not available in this conversation." }, "That Codex license is not available in this conversation.",
      { engine: spare.id, license_pool: "any", model: "gpt-6.1-terra" }));
});

test("/model refuses a model that does not belong, and writes nothing", async () => {
  severalLicenses();
  const slug = nextSlug(), meta = { engine: "codex" };
  for (const text of ["/model codex sonnet", "/model sonnet", "/model claude gpt-6.1-terra", "/model not-a-model", "/model codex gpt-6.1-terra extra", "/model gpt-6.1-terra default"]) {
    assert.deepEqual(await run(slug, text, meta), one({ kind: "model-usage" }, USAGE, {}), text);
  }
});

test("/license: any, a list in the order typed, an unknown name", async () => {
  const { work, spare } = severalLicenses();
  const slug = nextSlug(), meta = { engine: "codex" };
  const licenses = [{ id: "codex", label: "Default sign-in" }, { id: work.id, label: "Work" }, { id: spare.id, label: "Spare" }];
  const listed = `1) Default sign-in (codex); 2) Work (${work.id}); 3) Spare (${spare.id})`;
  assert.deepEqual(await run(slug, "/license", meta), one({ kind: "license", selection: "Codex · Default sign-in", harness: "Codex", licenses },
    `License selection: Codex · Default sign-in. Codex licenses here: ${listed}. Use /license any, /license <name, id or number>[, <more to move to when it fails>…], or /license default. When a license cannot answer, the turn moves to the next one.`, {}));
  assert.deepEqual(await run(slug, "/license any", meta), one({ kind: "license-saved", selection: "Codex · any license", inherited: false },
    "Session license: Codex · any license.", { engine: "codex", license_pool: "any" }));
  assert.deepEqual(await run(slug, "/license spare, work", meta), one({ kind: "license-saved", selection: "Codex · Spare, then Work", inherited: false },
    "Session license: Codex · Spare, then Work.", { engine: spare.id, license_pool: JSON.stringify([work.id]) }));
  assert.deepEqual(await run(slug, "/license spare, nope", meta), one({ kind: "license-unknown", problem: "No license here is called “nope”.", harness: "Codex", licenses },
    `No license here is called “nope”. Codex licenses here: ${listed}.`, { engine: spare.id, license_pool: JSON.stringify([work.id]) }));
  assert.deepEqual(await run(slug, "/license claude", meta), one({ kind: "license-unknown", problem: "No license here is called “claude”.", harness: "Codex", licenses },
    `No license here is called “claude”. Codex licenses here: ${listed}.`, { engine: spare.id, license_pool: JSON.stringify([work.id]) }));
});

test("/effort: a level of the session's model, and an unknown one", async () => {
  reset();
  const slug = nextSlug(), meta = { engine: "claude" };
  const efforts = [...effortsForModel("claude", "sonnet") as string[]];
  assert.ok(efforts.includes("high"));
  // /effort writes its own row and nothing else: the session gains no pin.
  assert.deepEqual(await run(slug, "/effort HIGH", meta), one({ kind: "effort-saved", effort: "high" }, "Session effort: high.", { effort: "high" }));
  assert.deepEqual(await run(slug, "/effort", meta), one({ kind: "effort", effort: "high", available: efforts }, `Effort: high. Available: ${efforts.join(", ")}.`, { effort: "high" }));
  assert.deepEqual(await run(slug, "/effort bogus", meta), one({ kind: "effort-unknown", available: efforts }, `Choose an effort from: ${efforts.join(", ")}, default.`, { effort: "high" }));
});

test("a session that is working takes every valid change, says when it applies, and refuses a wrong value for what it is", async () => {
  const { work } = severalLicenses();
  const slug = nextSlug(), meta = { engine: "codex" };
  const stored = { engine: work.id, model: "gpt-6.1-terra", effort: "high" };
  const pin = () => setThreadRuntimeOverrides(slug, "root", stored);
  // Valid values are saved; the answer says the running request finishes on what it started with.
  const saved: [string, Reply, string, Rows][] = [
    // (Owner decision 15: the effort stays across a license change while the model that will run takes it.)
    ["/model claude", { kind: "model-saved", selection: "Claude Code", model: "", working: true }, "Session harness: Claude Code; model: inherited default.", { engine: "claude", effort: "high" }],
    [`/model ${work.id}`, { kind: "model-saved", selection: "Codex · Work", model: "", working: true }, "Session harness: Codex · Work; model: inherited default.", { engine: work.id, effort: "high" }],
    ["/license any", { kind: "license-saved", selection: "Codex · any license", inherited: false, working: true }, "Session license: Codex · any license.",
      // (The session keeps the license it stores as the first one: the layer's reading of "this license first, then any other".)
      { engine: work.id, license_pool: "any", model: "gpt-6.1-terra", effort: "high" }],
    ["/license default", { kind: "license-saved", selection: "Codex · Default sign-in", inherited: true, working: true }, "Session license: inherited default (Codex · Default sign-in).", { model: "gpt-6.1-terra", effort: "high" }],
    ["/effort low", { kind: "effort-saved", effort: "low", working: true }, "Session effort: low.", { ...stored, effort: "low" }],
    ["/effort default", { kind: "effort-saved", effort: "", working: true }, "Session effort: inherited default.", { engine: work.id, model: "gpt-6.1-terra" }],
  ];
  pin();
  const release = await occupy(slug);
  try {
    for (const [text, reply, said, after] of saved) {
      pin();
      assert.deepEqual(await run(slug, text, meta), one(reply, `${said}${WORKING}`, after), text);
    }
    // Invalid values: the value's own refusal, and nothing is stored.
    pin();
    for (const [text, kind] of [["/model codex sonnet", "model-usage"], ["/model not-a-model", "model-usage"], ["/model a b c", "model-usage"], ["/license nope", "license-unknown"], ["/license ,", "license-unknown"], ["/effort bogus", "effort-unknown"]]) {
      const answered = await run(slug, text, meta);
      assert.deepEqual([answered.replies.map((reply) => reply.kind), answered.rows], [[kind], stored], text);
    }
    // Reading stays open while the session works.
    assert.equal((await run(slug, "/model", meta)).replies[0].kind, "model");
    assert.equal((await run(slug, "/license", meta)).replies[0].kind, "license");
    assert.equal((await run(slug, "/effort", meta)).replies[0].kind, "effort");
  } finally { await release(); }
  // A request accepted for the session that has not entered its lane yet is work too.
  const waiting = () => ({ count: 1, authors: ["29:author"] });
  pin();
  assert.deepEqual(await run(slug, "/effort low", meta, { waiting }), one({ kind: "effort-saved", effort: "low", working: true }, `Session effort: low.${WORKING}`, { ...stored, effort: "low" }));
  // Idle again: no sentence about work.
  pin();
  assert.deepEqual(await run(slug, "/effort low", meta), one({ kind: "effort-saved", effort: "low" }, "Session effort: low.", { ...stored, effort: "low" }));
  assert.deepEqual(await run(slug, "/effort bogus", meta), one({ kind: "effort-unknown", available: [...effortsForModel(work.id, "gpt-6.1-terra") as string[]] },
    `Choose an effort from: ${(effortsForModel(work.id, "gpt-6.1-terra") as string[]).join(", ")}, default.`, { ...stored, effort: "low" }));
});

test("a session whose rows changed between the command's read and its save is refused as stale, in the layer's words", async () => {
  const { work, spare } = severalLicenses();
  const meta = { engine: "codex" };
  // The session's waiting work is asked once per saved change, after the change was planned and
  // before the save (to word the answer). Another writer lands there.
  const raced = (write: () => void) => {
    let calls = 0;
    return () => { if (++calls === 1) write(); return { count: 0, authors: [] }; };
  };
  const stale = one({ kind: "said", text: STALE }, STALE, { engine: "claude", model: "sonnet" });
  for (const text of ["/model codex gpt-6.1-terra", `/model ${spare.id}`, "/model default", "/license any", `/license ${work.id}`, "/license default"]) {
    const slug = nextSlug();
    assert.deepEqual(await run(slug, text, meta, { waiting: raced(() => setThreadRuntimeOverrides(slug, "root", { engine: "claude", model: "sonnet", effort: "" })) }), stale, text);
  }
  // /effort compares nothing: it saves its own row beside whatever is there now.
  const slug = nextSlug();
  let asked = 0;
  const first = () => { if (++asked === 1) setThreadRuntimeOverrides(slug, "root", { engine: "claude", model: "sonnet", effort: "" }); return { count: 0, authors: [] }; };
  assert.deepEqual(await run(slug, "/effort high", meta, { waiting: first }),
    one({ kind: "effort-saved", effort: "high" }, "Session effort: high.", { engine: "claude", model: "sonnet", effort: "high" }));
  // The further licenses are compared too: a pool changed underneath is not replaced.
  const pooled = nextSlug();
  setThreadRuntimeOverrides(pooled, "root", { engine: work.id, model: "", effort: "" });
  assert.deepEqual(await run(pooled, "/model gpt-6.1-terra", meta, { waiting: raced(() => setThreadRuntimeOverrides(pooled, "root", { engine: work.id, licensePool: "any", model: "", effort: "" })) }),
    one({ kind: "said", text: STALE }, STALE, { engine: work.id, license_pool: "any" }));
});

test("a session pinned to a license that was since removed: /model and /license replace the pin, /effort works", async () => {
  const { work } = severalLicenses();
  const gone = signedInLicense("Gone");
  const slug = nextSlug(), meta = { engine: "codex" };
  setThreadRuntimeOverrides(slug, "root", { engine: gone.id, model: "gpt-6.1-terra", effort: "" });
  await deleteLicense(gone.id);
  const stored = { engine: gone.id, model: "gpt-6.1-terra" };
  // The pin as it is left behind by a removed license: its rows still name it.
  const pinToGone = () => {
    setThreadRuntimeOverrides(slug, "root", { engine: "", model: "", effort: "" });
    getDb().prepare("INSERT INTO thread_overrides(slug, thread_key, kind, value) VALUES(?, 'root', 'engine', ?), (?, 'root', 'model', 'gpt-6.1-terra')").run(slug, gone.id, slug);
  };
  assert.deepEqual(rows(slug), stored);
  // The session reads as following the conversation, and a change is planned on that reading and
  // compared with the rows as they are stored: the removed license's pin is replaced.
  const saved: [string, Reply, string, Rows][] = [
    ["/model codex", { kind: "model-saved", selection: "Codex · Default sign-in", model: "" }, "Session harness: Codex · Default sign-in; model: inherited default.", { engine: "codex" }],
    ["/model gpt-6.1-terra", { kind: "model-saved", selection: "Codex · Default sign-in", model: "gpt-6.1-terra" }, "Session harness: Codex · Default sign-in; model: gpt-6.1-terra.", { engine: "codex", model: "gpt-6.1-terra" }],
    ["/model claude", { kind: "model-saved", selection: "Claude Code", model: "" }, "Session harness: Claude Code; model: inherited default.", { engine: "claude" }],
    [`/model ${work.id}`, { kind: "model-saved", selection: "Codex · Work", model: "" }, "Session harness: Codex · Work; model: inherited default.", { engine: work.id }],
    ["/model default", { kind: "model-saved", selection: "Codex · Default sign-in", model: "" }, "Session harness: Codex · Default sign-in; model: inherited default.", { engine: "codex" }],
    ["/license any", { kind: "license-saved", selection: "Codex · any license", inherited: false }, "Session license: Codex · any license.", { engine: "codex", license_pool: "any", model: "gpt-6.1-terra" }],
    [`/license ${work.id}`, { kind: "license-saved", selection: "Codex · Work", inherited: false }, "Session license: Codex · Work.", { engine: work.id, model: "gpt-6.1-terra" }],
    ["/license default", { kind: "license-saved", selection: "Codex · Default sign-in", inherited: true }, "Session license: inherited default (Codex · Default sign-in).", { model: "gpt-6.1-terra" }],
  ];
  for (const [text, reply, said, after] of saved) {
    pinToGone();
    assert.deepEqual(await run(slug, text, meta), one(reply, said, after), text);
  }
  pinToGone();
  assert.equal((await run(slug, "/license", meta)).replies[0].selection, "Codex · Default sign-in");
  assert.deepEqual(await run(slug, "/effort high", meta), one({ kind: "effort-saved", effort: "high" }, "Session effort: high.", { ...stored, effort: "high" }));
});

test("what survives a switch", async () => {
  const { work, spare } = severalLicenses();
  const meta = { engine: "codex" };
  assert.ok((effortsForModel("codex", "gpt-6.1-terra") as string[]).includes("high"));
  assert.ok((effortsForModel(work.id, "gpt-6.1-terra") as string[]).includes("high"));

  // /model to the same license keeps an effort that fits.
  const same = nextSlug();
  setThreadRuntimeOverrides(same, "root", { engine: "codex", model: "", effort: "high" });
  assert.deepEqual((await run(same, "/model gpt-6.1-terra", meta)).rows, { engine: "codex", model: "gpt-6.1-terra", effort: "high" });
  assert.deepEqual((await run(same, "/model codex", meta)).rows, { engine: "codex", effort: "high" });
  // One that does not fit the new model goes.
  setThreadRuntimeOverrides(same, "root", { engine: "codex", model: "gpt-6.1-terra", effort: "none" });
  assert.deepEqual((await run(same, "/model gpt-6.2-sol", meta)).rows, { engine: "codex", model: "gpt-6.2-sol" });
  // With no model named, "fits" is judged against the model the session resolves to.
  setThreadRuntimeOverrides(same, "root", { engine: "codex", model: "gpt-6.1-terra", effort: "none" });
  assert.deepEqual((await run(same, "/model default", { engine: "codex", model: "gpt-6.2-sol" })).rows, { engine: "codex" });
  setThreadRuntimeOverrides(same, "root", { engine: "codex", model: "gpt-6.1-terra", effort: "none" });
  assert.deepEqual((await run(same, "/model default", meta)).rows, { engine: "codex", effort: "none" });
  // Also on a session that had no pin and stays on the license it already ran on.
  const unpinned = nextSlug();
  await run(unpinned, "/effort high", meta);
  assert.deepEqual((await run(unpinned, "/model gpt-6.1-terra", meta)).rows, { engine: "codex", model: "gpt-6.1-terra", effort: "high" });

  // /model to another license keeps it while the model that will run there takes it (owner
  // decision 15: one rule on every door; a typed /model once dropped it whenever the license changed).
  const moved = nextSlug();
  setThreadRuntimeOverrides(moved, "root", { engine: "codex", model: "gpt-6.1-terra", effort: "high" });
  assert.deepEqual((await run(moved, `/model ${work.id} gpt-6.1-terra`, meta)).rows, { engine: work.id, model: "gpt-6.1-terra", effort: "high" });
  setThreadRuntimeOverrides(moved, "root", { engine: "codex", model: "gpt-6.1-terra", effort: "high" });
  assert.deepEqual((await run(moved, "/model claude", meta)).rows, { engine: "claude", effort: "high" });
  // One the model there does not take goes, as on the same license.
  setThreadRuntimeOverrides(moved, "root", { engine: "codex", model: "gpt-6.1-terra", effort: "none" });
  assert.deepEqual((await run(moved, `/model ${work.id} gpt-6.2-sol`, meta)).rows, { engine: work.id, model: "gpt-6.2-sol" });
  // /model replaces the model: the one the session held is not kept, whatever the license.
  setThreadRuntimeOverrides(moved, "root", { engine: "codex", model: "gpt-6.1-terra", effort: "high" });
  assert.deepEqual((await run(moved, `/model ${work.id}`, meta)).rows, { engine: work.id, effort: "high" });

  // /license keeps the model that belongs to the license that will run, and the effort that fits it.
  const licensed = nextSlug();
  setThreadRuntimeOverrides(licensed, "root", { engine: "codex", model: "gpt-6.1-terra", effort: "high" });
  assert.deepEqual((await run(licensed, "/license work, spare", meta)).rows, { engine: work.id, license_pool: JSON.stringify([spare.id]), model: "gpt-6.1-terra", effort: "high" });
  // (`any` keeps the license the session stores as the first one.)
  assert.deepEqual((await run(licensed, "/license any", meta)).rows, { engine: work.id, license_pool: "any", model: "gpt-6.1-terra", effort: "high" });
  // `default` hands the session to the conversation's license: what does not belong there goes.
  setThreadRuntimeOverrides(licensed, "root", { engine: "codex", model: "", effort: "none" });
  assert.deepEqual((await run(licensed, "/license work", { engine: "codex", model: "gpt-6.2-sol" })).rows, { engine: work.id });
  setThreadRuntimeOverrides(licensed, "root", { engine: "codex", model: "", effort: "none" });
  assert.deepEqual((await run(licensed, "/license work", meta)).rows, { engine: work.id, effort: "none" });
  const handed = nextSlug();
  setThreadRuntimeOverrides(handed, "root", { engine: "codex", model: "gpt-6.1-terra", effort: "high" });
  assert.deepEqual((await run(handed, "/license default", { engine: "claude" })).rows, { effort: "high" });
  setThreadRuntimeOverrides(handed, "root", { engine: "codex", model: "gpt-6.1-terra", effort: "ultra" });
  assert.deepEqual((await run(handed, "/license default", { engine: "claude" })).rows, {});
  setThreadRuntimeOverrides(handed, "root", { engine: "codex", model: "gpt-6.1-terra", effort: "high" });
  assert.deepEqual((await run(handed, "/license default", meta)).rows, { model: "gpt-6.1-terra", effort: "high" });
});

test("Slack's intake: a bare /model is its own picker; text after it, /license and /effort are the shared grammar", async () => {
  const { work } = severalLicenses();
  const slug = nextSlug(), meta = { engine: "codex" };
  const slack = { intake: "slack-pipeline", nativeRuntimePicker: true } as const;
  // The surface answers a bare /model with its wizard; nothing is stored.
  assert.deepEqual(await run(slug, "/model", meta, slack), { handled: true, replies: [{ kind: "model-picker" }], said: [], rows: {} });
  // Text after the name is the grammar every chat system shares, picker or not.
  assert.deepEqual(await run(slug, "/model not-a-model", meta, slack), one({ kind: "model-usage" }, USAGE, {}));
  assert.deepEqual(await run(slug, "/model claude", meta, slack), one({ kind: "model-saved", selection: "Claude Code", model: "" },
    "Session harness: Claude Code; model: inherited default.", { engine: "claude" }));
  assert.deepEqual(await run(slug, "/model codex gpt-6.1-terra", meta, slack), one({ kind: "model-saved", selection: "Codex · Default sign-in", model: "gpt-6.1-terra" },
    "Session harness: Codex · Default sign-in; model: gpt-6.1-terra.", { engine: "codex", model: "gpt-6.1-terra" }));
  assert.deepEqual(await run(slug, "/license Work", meta, slack), one({ kind: "license-saved", selection: "Codex · Work", inherited: false },
    "Session license: Codex · Work.", { engine: work.id, model: "gpt-6.1-terra" }));
  assert.deepEqual(await run(slug, "/effort high", meta, slack), one({ kind: "effort-saved", effort: "high" }, "Session effort: high.", { engine: work.id, model: "gpt-6.1-terra", effort: "high" }));
  // Without a picker of its own the same intake shows the selection for a bare /model too.
  assert.equal((await run(slug, "/model", meta, { intake: "slack-pipeline" })).replies[0]?.kind, "model");
});
