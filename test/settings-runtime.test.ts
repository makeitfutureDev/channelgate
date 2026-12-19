// The runtime settings of the settings layer (src/gateway/settings/runtime.ts) and the store
// function under them (thread-engine.js changeThreadRuntime): what a session's write touches,
// when a busy session refuses, how a pick becomes a selection, what a session keeps, and the one
// audit row a typed /model, /license or /effort now writes. What the typed commands ANSWER is
// pinned in test/settings-runtime-characterization.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";
import type { CommandContext, CommandReply } from "../src/gateway/commands.ts";
import type { SettingWriter } from "../src/gateway/settings/service.ts";
import type { SettingChange, SettingLane, SettingRefusal, SettingsChangeResult } from "../src/gateway/settings/types.ts";

ensureTestEnv();
const { saveSettings } = await import("../src/config/settings.js");
const { getChannelMeta, patchChannelMeta, resetWorkspaceSnapshot } = await import("../src/config/store.js");
const { createLicense } = await import("../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");
const { isValidModel } = await import("../src/engines/model-shape.ts");
const { effortBelongsToEngine, effortBelongsToModel, modelsForEngine } = await import("../src/engines/registry.js");
const { harnessSelection, impliedLicensePool } = await import("../src/gateway/license-pool.js");
const { runRuntimeCommand } = await import("../src/gateway/runtime-commands.ts");
const runtime = await import("../src/gateway/settings/runtime.ts");
const { changeSettings, describeSettings, prepareSettingsChange, settingOptions } = await import("../src/gateway/settings/service.ts");
const { mayChange, settingStanding } = await import("../src/gateway/settings/authority.ts");
const { sessionBusy } = await import("../src/gateway/settings/session-busy.ts");
const { StaleThreadSettings, changeThreadRuntime, setThreadRuntimeOverrides, threadRuntimeRowsAfter } = await import("../src/gateway/thread-engine.js");
const slackUtil = await import("../src/slack/util.js");
const { getDb } = await import("../src/db/index.js");
const fx = await import("./fixtures/settings-fixture.ts");
const { PEOPLE, doorOf, person, threadRows } = fx;
const { RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL, keepWhatStillFits, resolveSelection } = runtime;

type Loose = Record<string, unknown>;
type Rows = { engine: string; licensePool: string; model: string; effort: string };
type Write = { engine?: string; licensePool?: string | string[]; model?: string; effort?: string } | null;
const change = changeThreadRuntime as unknown as (slug: string, key: string, plan: (rows: Rows) => Write, options?: { expected?: Loose }) => { before: Rows; after: Rows };
const seed = setThreadRuntimeOverrides as unknown as (slug: string, key: string, values: Loose, options?: Loose) => void;
const STALE = "Thread settings changed. Reopen General before applying your changes.";

const jwt = () => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_account_id: "lic-test" } })).toString("base64url")}.fixture`;
function signedInLicense(label: string): { id: string } {
  const license = (createLicense as unknown as (input: Record<string, string>) => { id: string })({ kind: "codex-login", label, type: "business" });
  mkdirSync(licenseLoginHome(license.id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(license.id), "auth.json"), JSON.stringify({ tokens: { access_token: jwt(), refresh_token: "fixture-refresh", account_id: "lic-test" } }), { mode: 0o600 });
  return license;
}
const reset = (extra: Loose = {}) => saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6.1-terra", ...extra });
function severalLicenses() { reset(); return { work: signedInLicense("Work"), spare: signedInLicense("Spare") }; }

let sequence = 0;
const session = (meta: Loose = { engine: "claude" }) => { const slug = `settings-runtime-${++sequence}`; return { channelId: `C0RUNTIME${sequence}`, slug, sessionKey: "root", meta }; };
const lane = (state: { active?: boolean; clearing?: boolean; waiting?: (call: number) => number } = {}): SettingLane & { asked: number } => {
  const it = {
    asked: 0,
    work: () => ({ active: state.active ? [{ author: "U0SOMEBODY", kind: "turn" }] : [], clearing: Boolean(state.clearing) }),
    waiting: async () => { it.asked += 1; return { count: state.waiting ? state.waiting(it.asked) : 0, authors: [] as string[] }; },
    reset: async () => {},
  };
  return it;
};
const refusalOf = (result: SettingsChangeResult): SettingRefusal => { if (result.ok) assert.fail(`expected a refusal, got ${JSON.stringify(result)}`); return result.refusal; };
const menu = (extra = {}) => doorOf("menu", person(PEOPLE.member), extra);
const changeThread = (at: ReturnType<typeof session>, changes: SettingChange[], extra: Loose = {}) =>
  changeSettings({ scope: "thread", target: at, changes, ...extra }, menu());

// ── The store: changeThreadRuntime ────────────────────────────────────────────────────────────
test("changeThreadRuntime writes exactly the kinds its plan returns, in one transaction", () => {
  reset();
  const { slug } = session();
  seed(slug, "root", { engine: "codex", model: "gpt-6.1-terra", effort: "high", licensePool: "" });
  const full = { engine: "codex", model: "gpt-6.1-terra", effort: "high" };
  assert.deepEqual(threadRows(slug, "root"), full);

  // The plan is handed the stored rows, and only what it returns is written.
  let seen: Rows | null = null;
  const effortOnly = change(slug, "root", (rows) => { seen = { ...rows }; return { effort: "low" }; });
  assert.deepEqual(seen, { ...full, licensePool: "" });
  assert.deepEqual(effortOnly, { before: { ...full, licensePool: "" }, after: { ...full, licensePool: "", effort: "low" } });
  assert.deepEqual(threadRows(slug, "root"), { ...full, effort: "low" });
  assert.deepEqual(change(slug, "root", () => ({ model: "" })).after, { engine: "codex", licensePool: "", model: "", effort: "low" });
  assert.deepEqual(threadRows(slug, "root"), { engine: "codex", effort: "low" });
  // Nothing returned: nothing written.
  for (const nothing of [null, {}]) assert.deepEqual(change(slug, "root", () => nothing).after, { engine: "codex", licensePool: "", model: "", effort: "low" });
  assert.deepEqual(threadRows(slug, "root"), { engine: "codex", effort: "low" });
  // A pool alone is written beside the license already stored; an engine alone drops the pool it was chosen with.
  change(slug, "root", () => ({ licensePool: "any" }));
  assert.deepEqual(threadRows(slug, "root"), { engine: "codex", effort: "low", license_pool: "any" });
  change(slug, "root", () => ({ engine: "claude" }));
  assert.deepEqual(threadRows(slug, "root"), { engine: "claude", effort: "low" });
  // No pin, no pool.
  change(slug, "root", () => ({ engine: "", licensePool: "any" }));
  assert.deepEqual(threadRows(slug, "root"), { effort: "low" });

  // A plan that throws, or names an engine nobody registered, writes nothing at all.
  assert.throws(() => change(slug, "root", () => ({ effort: "high", engine: "no-such-engine" })), /Unknown thread engine\./);
  assert.throws(() => change(slug, "root", () => { throw new Error("the plan changed its mind"); }), /changed its mind/);
  assert.deepEqual(threadRows(slug, "root"), { effort: "low" });
  // The transaction was closed either way: the next write works.
  assert.deepEqual(change(slug, "root", () => ({ effort: "" })).after, { engine: "", licensePool: "", model: "", effort: "" });
  assert.deepEqual(threadRows(slug, "root"), {});
});

test("threadRuntimeRowsAfter says what a write leaves behind, and changeThreadRuntime stores exactly that", () => {
  const { work, spare } = severalLicenses();
  const after = threadRuntimeRowsAfter as unknown as (before: Rows, write: Write) => Rows;
  const pinned: Rows = { engine: work.id, licensePool: JSON.stringify([spare.id]), model: "gpt-6.1-terra", effort: "high" };
  const writes: Write[] = [null, {}, { effort: "low" }, { model: " gpt-6.2-sol " }, { licensePool: "any" }, { licensePool: "" }, { engine: "codex" }, { engine: spare.id, licensePool: [work.id] },
    { engine: "", licensePool: "any", model: "", effort: "" }, { engine: work.id, licensePool: [spare.id], model: "gpt-6.2-sol", effort: "max" }];
  for (const write of writes) {
    const { slug } = session();
    seed(slug, "root", { engine: work.id, model: "gpt-6.1-terra", effort: "high", licensePool: [spare.id] });
    const before = { ...pinned }, expected = after(before, write);
    assert.deepEqual(before, pinned, "the rows handed in are not touched");
    assert.deepEqual(change(slug, "root", () => write), { before: pinned, after: expected }, JSON.stringify(write));
    assert.deepEqual(threadRows(slug, "root"), Object.fromEntries(Object.entries({ engine: expected.engine, license_pool: expected.licensePool, model: expected.model, effort: expected.effort }).filter(([, value]) => value)), JSON.stringify(write));
  }
  assert.deepEqual(after(pinned, { engine: "codex" }), { ...pinned, engine: "codex", licensePool: "" });
  assert.deepEqual(after(pinned, { engine: "", licensePool: "any" }), { ...pinned, engine: "", licensePool: "" });
});

test("changeThreadRuntime compares `expected`: the license pool only when it is named, and stale is its own error", () => {
  const { work, spare } = severalLicenses();
  const { slug } = session();
  seed(slug, "root", { engine: work.id, model: "gpt-6.1-terra", effort: "high", licensePool: [spare.id] });
  const shown = { engine: work.id, model: "gpt-6.1-terra", effort: "high" };
  const stored = { ...shown, license_pool: JSON.stringify([spare.id]) };

  let planned = 0;
  const stale = (expected: Loose) => assert.throws(() => change(slug, "root", () => { planned += 1; return { effort: "low" }; }, { expected }), (error: unknown) => {
    assert.ok(error instanceof StaleThreadSettings);
    assert.ok(error instanceof Error);
    assert.deepEqual([error.name, error.message], ["StaleThreadSettings", STALE]);
    return true;
  });
  for (const field of ["engine", "model", "effort"]) stale({ ...shown, [field]: "" });
  // The pool is compared only when `expected` carries it: as shown, or as stored.
  stale({ ...shown, licensePool: "" });
  stale({ ...shown, licensePool: "any" });
  assert.equal(planned, 0);
  assert.deepEqual(threadRows(slug, "root"), stored);
  for (const licensePool of [[spare.id], JSON.stringify([spare.id])]) {
    change(slug, "root", () => ({}), { expected: { ...shown, licensePool } });
  }
  // Without it, a pool somebody else changed does not make the write stale.
  assert.deepEqual(change(slug, "root", () => ({ effort: "low" }), { expected: shown }).after.effort, "low");
  assert.deepEqual(threadRows(slug, "root"), { ...stored, effort: "low" });
});

test("changeThreadRuntime ends a recorded license move with the pin it was recorded under", () => {
  const { work } = severalLicenses();
  const { slug } = session();
  const move = (value: string) => getDb().prepare("INSERT INTO thread_overrides(slug, thread_key, kind, value) VALUES(?, 'root', 'selection_move', ?) ON CONFLICT(slug, thread_key, kind) DO UPDATE SET value = excluded.value").run(slug, value);
  seed(slug, "root", { engine: "codex", model: "", effort: "", licensePool: "any" });
  move("moved");
  change(slug, "root", () => ({ model: "gpt-6.1-terra", effort: "high" }));
  assert.equal(threadRows(slug, "root").selection_move, "moved");
  change(slug, "root", () => ({ engine: "codex", licensePool: "any" }));
  assert.equal(threadRows(slug, "root").selection_move, "moved");
  change(slug, "root", () => ({ licensePool: "" }));
  assert.equal(threadRows(slug, "root").selection_move, undefined);
  move("moved");
  change(slug, "root", () => ({ engine: work.id }));
  assert.equal(threadRows(slug, "root").selection_move, undefined);
});

// ── While the session works ───────────────────────────────────────────────────────────────────
const WHILE_WORKING = "This session is working: the request that is running finishes on what it started with. Requests already queued here, and every later message, use the new setting.";

test("changeThreadRuntime refuses a license the conversation's approved harnesses leave out, inside its transaction", async () => {
  reset();
  // The store is safe on its own: every engine row it writes goes through the same check as the
  // older single-row writers, on the conversation's record as it is stored at that instant.
  const at = await fx.channel({ engine: "claude", approvedEngines: ["claude"] });
  seed(at.slug, "root", { engine: "claude", model: "opus", effort: "high" });
  getDb().prepare("INSERT INTO thread_overrides(slug, thread_key, kind, value) VALUES(?, 'root', 'selection_move', 'kept')").run(at.slug);
  assert.throws(() => change(at.slug, "root", () => ({ engine: "codex", model: "gpt-6.1-terra", effort: "" })), /approved|not approved|Approved/i);
  // Nothing of the refused write stays: not the rows it names, and not the move it would have ended.
  assert.deepEqual(threadRows(at.slug, "root"), { engine: "claude", model: "opus", effort: "high", selection_move: "kept" });
  // A write that names no license, and one that clears the pin, are not the lock's to refuse.
  assert.deepEqual(change(at.slug, "root", () => ({ effort: "low" })).after, { engine: "claude", licensePool: "", model: "opus", effort: "low" });
  assert.deepEqual(change(at.slug, "root", () => ({ engine: "" })).after, { engine: "", licensePool: "", model: "opus", effort: "low" });
  // A conversation that approves it stores it.
  const open = await fx.channel({ engine: "claude" });
  assert.equal(change(open.slug, "root", () => ({ engine: "codex" })).after.engine, "codex");
});

test("a change is accepted while the session works, on every door, and the answer says when it applies", async () => {
  reset();
  const high = [{ key: RUNTIME_EFFORT, value: "high" }];
  for (const state of [{ active: true }, { clearing: true }, { waiting: () => 1 }]) {
    const at = session(), working = lane(state);
    const result = await changeSettings({ scope: "thread", target: at, changes: high }, menu({ lane: working }));
    assert.ok(result.ok, JSON.stringify(Object.keys(state)));
    assert.deepEqual([result.working, result.notes, result.changed.map((outcome) => outcome.key)], [true, [WHILE_WORKING], [RUNTIME_EFFORT]]);
    assert.deepEqual(threadRows(at.slug, "root"), { effort: "high" });
    // The lane is asked once, to word the answer: never to decide the change.
    assert.equal(working.asked, 1);
  }
  // A value that is wrong is refused for what it is, working or not.
  const wrong = refusalOf(await changeSettings({ scope: "thread", target: session(), changes: [{ key: RUNTIME_EFFORT, value: "no-such-effort" }] }, menu({ lane: lane({ active: true }) })));
  assert.deepEqual([wrong.code, wrong.detail], ["invalid", { kind: "effort-unknown", available: ["low", "medium", "high", "xhigh"] }]);
  // An idle session, and a change of nothing on a working one: no sentence about work.
  const idle = session();
  assert.deepEqual(await changeSettings({ scope: "thread", target: idle, changes: high }, menu({ lane: lane() })).then((result) => result.ok && [result.working, result.notes]), [undefined, []]);
  assert.deepEqual(await changeSettings({ scope: "thread", target: idle, changes: high }, menu({ lane: lane({ active: true }) })), { ok: true, changed: [], notes: [] });
});

test("a door without the session's lane reads the run queue to word its answer, and a lane that cannot be read says nothing", async () => {
  reset();
  const high = [{ key: RUNTIME_EFFORT, value: "high" }];
  const at = session();
  assert.deepEqual(await changeSettings({ scope: "thread", target: at, changes: high }, menu()).then((result) => result.ok && [result.working, result.notes]), [undefined, []]);
  const broken: SettingLane = { ...lane(), waiting: async () => { throw new Error("the inbox is unreadable"); } };
  const other = session();
  assert.deepEqual(await changeSettings({ scope: "thread", target: other, changes: high }, menu({ lane: broken })).then((result) => result.ok && [result.working, result.notes]), [undefined, []]);
  assert.deepEqual(threadRows(other.slug, "root"), { effort: "high" });
  assert.equal(await sessionBusy("C0RUNTIMEIDLE", "root"), false);
  assert.equal(await sessionBusy("C0RUNTIMEIDLE", "root", lane({ waiting: () => 2 })), true);
  assert.equal(await sessionBusy("C0RUNTIMEIDLE", "root", lane()), false);
});

// ── A pick → a selection ──────────────────────────────────────────────────────────────────────
test("resolveSelection: a harness word, a license step, an engine id, and no pin", () => {
  const { work, spare } = severalLicenses();
  const meta = { engine: "claude" };
  const typedWord = (harnessSelection as (harness: string, meta: Loose, options: Loose) => unknown)("codex", meta, { noLicenseStep: true });
  // A harness word: the conversation's selection for that harness, with no license step…
  assert.deepEqual(resolveSelection({ kind: "harness-word", harness: "codex" }, { meta }), typedWord);
  assert.deepEqual(resolveSelection({ kind: "harness-word", harness: "codex" }, { meta, pinned: { engine: "", pool: "" } }), typedWord);
  assert.deepEqual(resolveSelection({ kind: "harness-word", harness: "codex" }, { meta, pinned: { engine: "claude", pool: "" } }), typedWord);
  // …unless the level already holds a usable license of that harness: that pin is kept, pool and all.
  assert.deepEqual(resolveSelection({ kind: "harness-word", harness: "codex" }, { meta, pinned: { engine: work.id, pool: [spare.id] } }), { engine: work.id, licensePool: [spare.id] });
  assert.deepEqual(resolveSelection({ kind: "harness-word", harness: "codex" }, { meta, pinned: { engine: work.id, pool: "any" } }), { engine: work.id, licensePool: "any" });
  // A pin this conversation may not use any more is not kept.
  const narrowed = { engine: "claude", approvedEngines: ["claude", "codex"] };
  assert.notEqual(resolveSelection({ kind: "harness-word", harness: "codex" }, { meta: narrowed, pinned: { engine: work.id, pool: "" } }).engine, work.id);

  // A license step that was shown.
  assert.deepEqual(resolveSelection({ kind: "picked", harness: "codex", license: "any", also: [] }, { meta }), { engine: "codex", licensePool: "any" });
  assert.deepEqual(resolveSelection({ kind: "picked", harness: "codex", license: work.id, also: [spare.id] }, { meta }), { engine: work.id, licensePool: [spare.id] });
  assert.deepEqual(resolveSelection({ kind: "picked", harness: "codex", license: spare.id, also: [] }, { meta }), { engine: spare.id, licensePool: "" });
  assert.throws(() => resolveSelection({ kind: "picked", harness: "codex", license: "codex-lic-00000000", also: [] }, { meta }), /That Codex license is not available in this conversation\./);

  // An engine id: alone when typed where the harness goes, with the implied pool from a shortcut or the switch card.
  assert.deepEqual(resolveSelection({ kind: "engine", engine: work.id, pool: "none" }, { meta }), { engine: work.id, licensePool: "" });
  assert.deepEqual(resolveSelection({ kind: "engine", engine: work.id, pool: "implied" }, { meta }), { engine: work.id, licensePool: (impliedLicensePool as (engine: string, meta: Loose) => unknown)(work.id, meta) });
  assert.deepEqual(resolveSelection({ kind: "follow" }, { meta }), { engine: "", licensePool: "" });
});

test("keepWhatStillFits: the model while it belongs to the license, the effort while it fits the model that will run", () => {
  reset();
  const fits = effortBelongsToModel as (effort: string, engine: string, model: string) => boolean;
  // The facts the cases below stand on.
  assert.deepEqual([fits("none", "codex", "gpt-6.1-terra"), fits("none", "codex", "gpt-6.2-sol")], [true, false]);
  const keep = (held: { model: string; effort: string }, engine = "codex", modelChain: string[] = ["gpt-6.1-terra"]) => keepWhatStillFits({ engine, held, modelChain });

  // The model stays only while it belongs to the license that will run.
  assert.equal(keep({ model: "gpt-6.2-sol", effort: "" }).model, "gpt-6.2-sol");
  assert.equal(keep({ model: "gpt-6.2-sol", effort: "" }, "claude").model, "");

  // The effort fits the first model of the chain that belongs to the license: the kept model,
  // then the session's, the conversation's, the license's default.
  assert.deepEqual(keep({ model: "gpt-6.2-sol", effort: "none" }), { model: "gpt-6.2-sol", effort: "" });
  assert.deepEqual(keep({ model: "", effort: "none" }), { model: "", effort: "none" });
  assert.deepEqual(keep({ model: "", effort: "none" }, "codex", ["gpt-6.2-sol", "gpt-6.1-terra"]), { model: "", effort: "" });
  assert.deepEqual(keep({ model: "", effort: "none" }, "codex", ["sonnet", "gpt-6.1-terra"]), { model: "", effort: "none" });
  // One rule, whichever license the level ran on before: an effort that fits is kept across a
  // license change, and one the harness lists but the model does not take is dropped.
  assert.deepEqual(keep({ model: "", effort: "high" }), { model: "", effort: "high" });
  assert.deepEqual(keep({ model: "", effort: "none" }, "claude", ["sonnet"]), { model: "", effort: "" });
});

// ── The moved helpers ─────────────────────────────────────────────────────────────────────────
test("the form helpers and the model shape live in the layer", () => {
  reset();
  assert.equal(runtime.RUNTIME_DEFAULT_VALUE, "__default__");
  assert.deepEqual([...runtime.RUNTIME_FIELDS], ["engine", "model", "effort"]);
  assert.ok(Object.isFrozen(runtime.RUNTIME_FIELDS));
  assert.deepEqual(runtime.nextRuntimeTriple({ engine: "codex", model: "gpt-6.1-terra", effort: "none" }, "model", "gpt-6.2-sol", "claude"), { engine: "codex", model: "gpt-6.2-sol", effort: "" });
  assert.deepEqual(runtime.nextRuntimeTriple({ engine: "codex", model: "gpt-6.1-terra", effort: "high" }, "engine", "__default__", "claude"), { engine: "", model: "", effort: "high" });
  assert.throws(() => runtime.nextRuntimeTriple({}, "speed", "fast", "claude"), /Unknown runtime control\./);
  assert.deepEqual(runtime.runtimeSettingsPatch({ engine: "codex", model: " gpt-6.1-terra ", effort: "__default__" }), { patch: { engine: "codex", model: "gpt-6.1-terra", effort: "" }, actualEngine: "codex" });
  assert.throws(() => runtime.runtimeSettingsPatch({ engine: "codex", model: "sonnet" }), /That model does not belong to the selected engine\./);
  assert.throws(() => runtime.runtimeSettingsPatch({ engine: "codex", model: "gpt-6.2-sol", effort: "none" }), /That effort is not supported by the selected model\./);
  assert.throws(() => runtime.runtimeSettingsPatch({ engine: "codex" }, { enabledEngines: ["claude"] }), /That engine is no longer enabled\./);

  assert.equal(slackUtil.isValidModel, isValidModel);
  assert.deepEqual(["sonnet", "gpt-6.2-sol", "us.anthropic.claude-sonnet-5-5-v1:0", "two words", "", 7].map((value) => isValidModel(value)), [true, true, true, false, false, false]);
});

// ── The four settings through a door ──────────────────────────────────────────────────────────
test("describing a session and a conversation: what is stored, what applies, and where it comes from", async () => {
  const { work, spare } = severalLicenses();
  const at = session({ engine: "codex", licensePool: "", model: "gpt-6.2-sol", effort: "max" });
  const read = async (target: Loose, scope: "thread" | "channel") => Object.fromEntries((await describeSettings(target, menu(), { scope, group: "runtime" })).map((view) => [view.key, [view.value, view.effective, view.inheritedFrom, view.editable]]));
  // Nothing pinned: everything is the conversation's.
  assert.deepEqual(await read(at, "thread"), {
    [RUNTIME_HARNESS]: ["", "codex", "channel", true],
    [RUNTIME_LICENSE]: [[], ["codex"], "channel", true],
    [RUNTIME_MODEL]: ["", "gpt-6.2-sol", "channel", true],
    [RUNTIME_EFFORT]: ["", "max", "channel", true],
  });
  seed(at.slug, "root", { engine: work.id, model: "gpt-6.1-terra", effort: "", licensePool: [spare.id] });
  assert.deepEqual(await read(at, "thread"), {
    [RUNTIME_HARNESS]: ["codex", "codex", null, true],
    [RUNTIME_LICENSE]: [[work.id, spare.id], [work.id, spare.id], null, true],
    [RUNTIME_MODEL]: ["gpt-6.1-terra", "gpt-6.1-terra", null, true],
    [RUNTIME_EFFORT]: ["", "max", "channel", true],
  });
  // A conversation that names nothing follows the gateway.
  const channel = await fx.channel();
  assert.deepEqual(await read(channel, "channel"), {
    [RUNTIME_HARNESS]: ["", "claude", "gateway", true],
    [RUNTIME_LICENSE]: [[], ["claude"], "gateway", true],
    [RUNTIME_MODEL]: ["", "sonnet", "gateway", true],
    [RUNTIME_EFFORT]: ["", "", "gateway", true],
  });
  // Every scope the target has, in one list (the runtime group: the conversation's posture and
  // access follow its default, see settings-posture-access.test.ts); the options under a draft of the form.
  assert.deepEqual((await describeSettings({ ...channel, sessionKey: "root" }, menu(), { group: "runtime" })).map((view) => `${view.scope}:${view.key}`),
    ["thread", "channel"].flatMap((scope) => [RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL, RUNTIME_EFFORT].map((key) => `${scope}:${key}`)));
  const values = async (key: string, draft = {}) => (await settingOptions(key, "thread", at, menu(), draft)).map((option) => option.value);
  assert.deepEqual(await values(RUNTIME_HARNESS), ["claude", "codex"]);
  assert.deepEqual(await values(RUNTIME_LICENSE), ["any", "codex", work.id, spare.id]);
  assert.deepEqual(await values(RUNTIME_LICENSE, { [RUNTIME_HARNESS]: "claude" }), []);
  assert.deepEqual(await values(RUNTIME_MODEL, { [RUNTIME_HARNESS]: "claude" }), (modelsForEngine("claude") as { value: string }[]).map((item) => item.value));
  assert.deepEqual(await values(RUNTIME_EFFORT), ["none", "low", "medium", "high", "xhigh", "max", "ultra"]);
  assert.deepEqual(await values(RUNTIME_EFFORT, { [RUNTIME_MODEL]: "gpt-6.2-sol" }), ["low", "medium", "high", "xhigh", "max", "ultra"]);
});

test("a session through a menu: a license step, what is kept, and the stale form", async () => {
  const { work, spare } = severalLicenses();
  const at = session();
  const first = prepareSettingsChange({ scope: "thread", target: at, changes: [
    { key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: [work.id, spare.id] }, { key: RUNTIME_MODEL, value: "gpt-6.1-terra" }, { key: RUNTIME_EFFORT, value: "none" },
  ] }, menu());
  const plan = await first;
  assert.ok(!("refusal" in plan));
  assert.deepEqual(plan.expected, { engine: "", licensePool: "", model: "", effort: "" });
  assert.equal(plan.readBack, `Change Harness from default to codex; License from default to ${work.id}, ${spare.id}; Model from default to gpt-6.1-terra; Effort from default to none.`);
  assert.deepEqual(threadRows(at.slug, "root"), {});
  assert.equal((await plan.commit()).ok, true);
  assert.deepEqual(threadRows(at.slug, "root"), { engine: work.id, license_pool: JSON.stringify([spare.id]), model: "gpt-6.1-terra", effort: "none" });

  // A form filled in before somebody else changed the session: with the pool it showed, the write is stale.
  const shown = { engine: work.id, licensePool: [spare.id], model: "gpt-6.1-terra", effort: "none" };
  seed(at.slug, "root", { engine: work.id, model: "gpt-6.1-terra", effort: "none", licensePool: "any" });
  const stale = refusalOf(await changeThread(at, [{ key: RUNTIME_MODEL, value: "gpt-6.2-sol" }], { expected: shown }));
  // Said in the layer's own words: a door with a card of its own to reopen words it from the detail.
  assert.deepEqual([stale.code, stale.text, stale.detail], ["stale", "The settings of this session changed while you were choosing. Look at them again before applying your changes.", { kind: "stale" }]);
  assert.equal(threadRows(at.slug, "root").model, "gpt-6.1-terra");
  // The model alone: the effort beside it stays only while the picked model takes it.
  seed(at.slug, "root", { engine: work.id, model: "gpt-6.1-terra", effort: "none", licensePool: "" });
  assert.equal((await changeThread(at, [{ key: RUNTIME_MODEL, value: "gpt-6.2-sol" }])).ok, true);
  assert.deepEqual(threadRows(at.slug, "root"), { engine: work.id, model: "gpt-6.2-sol" });
  seed(at.slug, "root", { engine: work.id, model: "gpt-6.1-terra", effort: "high", licensePool: "" });
  assert.equal((await changeThread(at, [{ key: RUNTIME_MODEL, value: "gpt-6.2-sol" }])).ok, true);
  assert.deepEqual(threadRows(at.slug, "root"), { engine: work.id, model: "gpt-6.2-sol", effort: "high" });
  // An effort submitted beside the model is judged against the model that will run.
  seed(at.slug, "root", { engine: work.id, model: "gpt-6.1-terra", effort: "none", licensePool: "" });
  const unfit = refusalOf(await changeThread(at, [{ key: RUNTIME_MODEL, value: "gpt-6.2-sol" }, { key: RUNTIME_EFFORT, value: "none" }]));
  assert.deepEqual(unfit.detail, { kind: "effort-unknown", available: ["low", "medium", "high", "xhigh", "max", "ultra"] });
  assert.deepEqual(threadRows(at.slug, "root"), { engine: work.id, model: "gpt-6.1-terra", effort: "none" });
  // Following the conversation again: no harness, or a license step with nothing picked.
  assert.equal((await changeThread(at, [{ key: RUNTIME_HARNESS, value: "" }])).ok, true);
  assert.deepEqual(threadRows(at.slug, "root"), {});
  seed(at.slug, "root", { engine: work.id, model: "", effort: "", licensePool: "" });
  assert.equal((await changeThread(at, [{ key: RUNTIME_LICENSE, value: [] }])).ok, true);
  assert.deepEqual(threadRows(at.slug, "root"), {});
});

test("a license step's pick is a list of ids: the word `default` in it is a license nobody has", async () => {
  const { work } = severalLicenses();
  const UNAVAILABLE = "That Codex license is not available in this conversation.";
  // Through the layer: with the harness named, and on the harness the session is on.
  const at = session({ engine: "codex" });
  for (const changes of [[{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: ["default"] }], [{ key: RUNTIME_LICENSE, value: ["default"] }], [{ key: RUNTIME_LICENSE, value: ["Default"] }]]) {
    const refusal = refusalOf(await changeThread(at, changes));
    assert.deepEqual([refusal.code, refusal.text], ["invalid", UNAVAILABLE], JSON.stringify(changes));
  }
  assert.deepEqual(threadRows(at.slug, "root"), {});
  // Typed, the word still means "no pin".
  seed(at.slug, "root", { engine: work.id, model: "", effort: "", licensePool: "" });
  for (const word of ["default", "Default"]) {
    assert.equal((await changeThread(at, [{ key: RUNTIME_LICENSE, value: word }])).ok, true);
    assert.deepEqual(threadRows(at.slug, "root"), {});
  }

  // Through the typed command a picker's license step travels beside the harness word, as before the layer.
  const context = { intake: "platform-ingest", channelId: at.channelId, slug: at.slug, sessionKey: "root", actor: "U0PICKER", isAdmin: false, meta: at.meta, picked: { license: "default", also: [] } } as CommandContext;
  const replies: CommandReply[] = [];
  await runRuntimeCommand("model", context, lane() as never, "codex", async (reply) => { replies.push(reply); });
  assert.deepEqual(replies, [{ kind: "said", text: UNAVAILABLE }]);
  assert.deepEqual(threadRows(at.slug, "root"), {});
});

test("a plan that was held while the session's rows changed is refused as stale and overwrites nothing", async () => {
  reset();
  const voice = doorOf("voice", person(PEOPLE.member), { source: "voice-call" });
  const at = session();
  const audits = () => fx.events("thread_setting_changed").filter((row) => row.slug === at.slug).length;
  // No `expected` of the door's own: the gateway holds the plan until the person says yes.
  const plan = await prepareSettingsChange({ scope: "thread", target: at, changes: [{ key: RUNTIME_MODEL, value: "opus" }] }, voice);
  assert.ok(!("refusal" in plan));
  assert.equal(plan.readBack, "Change Harness from default to claude; License from default to claude; Model from default to opus.");
  assert.deepEqual(plan.expected, { engine: "", licensePool: "", model: "", effort: "" });
  // Another writer pins the session in between.
  const pinned = { engine: "codex", model: "gpt-6.1-terra", effort: "high" };
  seed(at.slug, "root", { ...pinned, licensePool: "" });
  const stale = refusalOf(await plan.commit());
  assert.deepEqual([stale.code, stale.detail, stale.text], ["stale", { kind: "stale" }, "The settings of this session changed while you were choosing. Look at them again before applying your changes."]);
  assert.deepEqual(threadRows(at.slug, "root"), pinned);
  assert.equal(audits(), 0);
  // The license pool is one of the rows a plan was decided on.
  const { work, spare } = severalLicenses();
  seed(at.slug, "root", { engine: work.id, model: "", effort: "", licensePool: "" });
  const pooled = await prepareSettingsChange({ scope: "thread", target: at, changes: [{ key: RUNTIME_MODEL, value: "gpt-6.1-terra" }] }, voice);
  assert.ok(!("refusal" in pooled));
  seed(at.slug, "root", { engine: work.id, model: "", effort: "", licensePool: [spare.id] });
  assert.equal(refusalOf(await pooled.commit()).code, "stale");
  assert.deepEqual(threadRows(at.slug, "root"), { engine: work.id, license_pool: JSON.stringify([spare.id]) });
  // Prepared again on what is stored now, it is what the read-back said.
  const again = await prepareSettingsChange({ scope: "thread", target: at, changes: [{ key: RUNTIME_MODEL, value: "gpt-6.1-terra" }] }, voice);
  assert.ok(!("refusal" in again));
  assert.equal(again.readBack, "Change Model from default to gpt-6.1-terra.");
  assert.equal((await again.commit()).ok, true);
  assert.deepEqual(threadRows(at.slug, "root"), { engine: work.id, license_pool: JSON.stringify([spare.id]), model: "gpt-6.1-terra" });
  assert.equal(audits(), 1);

  // An effort alone is one row beside whatever the others hold by then, as `/effort` always was.
  const effort = await prepareSettingsChange({ scope: "thread", target: at, changes: [{ key: RUNTIME_EFFORT, value: "high" }] }, voice);
  assert.ok(!("refusal" in effort));
  seed(at.slug, "root", { engine: spare.id, model: "gpt-6.2-sol", effort: "", licensePool: "" });
  assert.equal((await effort.commit()).ok, true);
  assert.deepEqual(threadRows(at.slug, "root"), { engine: spare.id, model: "gpt-6.2-sol", effort: "high" });

  // A conversation's default: the same rule on its record.
  reset();
  const channel = await fx.channel({ engine: "codex", model: "gpt-6.1-terra" });
  const stored = async () => { const meta = (await getChannelMeta(channel.slug)) as Loose; return [meta.engine, meta.model, meta.effort]; };
  const held = await prepareSettingsChange({ scope: "channel", target: channel, changes: [{ key: RUNTIME_EFFORT, value: "none" }] }, menu());
  assert.ok(!("refusal" in held));
  // Another writer chooses a model that does not offer that effort.
  await (patchChannelMeta as unknown as (slug: string, patch: Loose) => Promise<unknown>)(channel.slug, { model: "gpt-6.2-sol" });
  assert.equal(refusalOf(await held.commit()).code, "stale");
  assert.deepEqual(await stored(), ["codex", "gpt-6.2-sol", ""]);
  // What is compared is what the record says, however it spells it: a pool kept as text is the
  // same pool, and a record that never named these fields is the same as one that holds "".
  const licenses = severalLicenses();
  const old = await fx.channel();
  getDb().prepare("UPDATE channel_meta SET data = json_patch(data, ?) WHERE slug = ?").run(JSON.stringify({ engine: licenses.work.id, licensePool: JSON.stringify([licenses.spare.id]), model: null, effort: null }), old.slug);
  resetWorkspaceSnapshot();
  const onOld = await prepareSettingsChange({ scope: "channel", target: old, changes: [{ key: RUNTIME_MODEL, value: "gpt-6.1-terra" }] }, menu());
  assert.ok(!("refusal" in onOld));
  assert.deepEqual(onOld.expected, { engine: licenses.work.id, licensePool: [licenses.spare.id], model: "", effort: "" });
  assert.equal((await onOld.commit()).ok, true);
  const after = (await getChannelMeta(old.slug)) as Loose;
  assert.deepEqual([after.engine, after.licensePool, after.model], [licenses.work.id, [licenses.spare.id], "gpt-6.1-terra"]);
});

test("a model and a license are checked by one rule on every door", async () => {
  reset();
  // A new model: one the license that will run can serve, of a known shape or on that license's list.
  for (const name of ["command", "menu", "activity", "voice", "tool"] as const) {
    const door = doorOf(name, person(PEOPLE.member, name === "tool" ? { origin: "slack_foreground" } : {}));
    const say = (value: string, at = session()) => changeSettings({ scope: "thread", target: at, changes: [{ key: RUNTIME_MODEL, value }] }, door);
    for (const refused of ["gpt-9-nova", "made-up-model", "two words"]) {
      const usage = refusalOf(await say(refused));
      assert.deepEqual([usage.code, usage.detail], ["invalid", { kind: "model-usage" }], `${name}: ${refused}`);
    }
    const at = session();
    assert.equal((await say("opus", at)).ok, true, name);
    assert.equal(threadRows(at.slug, "root").model, "opus", name);
  }

  // The layer asks whether a named license can be selected, on every door that hands it a pick.
  reset({ engineEnabled: { claude: true, codex: false } });
  const disabled = refusalOf(await changeThread(session(), [{ key: RUNTIME_HARNESS, value: "codex" }]));
  assert.deepEqual([disabled.code, disabled.detail], ["invalid", { kind: "worded", text: "Codex is disabled — enable it in Settings before selecting it." }]);
  reset();
  assert.equal(refusalOf(await changeThread(session(), [{ key: RUNTIME_HARNESS, value: "no-such-harness" }])).code, "invalid");
});

test("a model alone leaves a conversation's default following the level above, on every door; a session still stores the license it runs on", async () => {
  // The gateway runs on one license and may move to another. A conversation that names no
  // license follows that. Naming only a model must store only the model: storing the license
  // that runs now would stop the conversation following and drop the licenses to move to.
  const licenses = severalLicenses();
  saveSettings({ engine: licenses.work.id, enginePool: "any" });
  const at = await fx.channel();
  const result = await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_MODEL, value: "gpt-6.1-terra" }] }, menu());
  assert.equal(result.ok, true);
  assert.deepEqual(result.ok && result.changed.map(({ key, from, to }) => [key, from, to]), [[RUNTIME_MODEL, "", "gpt-6.1-terra"]]);
  const after = (await getChannelMeta(at.slug)) as Loose;
  assert.deepEqual([after.engine || "", after.licensePool || "", after.model], ["", "", "gpt-6.1-terra"]);
  // A conversation with a license of its own keeps it, and the licenses it moves to.
  const own = await fx.channel();
  await patchChannelMeta(own.slug, { engine: licenses.spare.id, licensePool: [licenses.work.id] });
  const named = { ...own, meta: (await getChannelMeta(own.slug)) as Loose };
  assert.equal((await changeSettings({ scope: "channel", target: named, changes: [{ key: RUNTIME_MODEL, value: "gpt-6.1-terra" }] }, menu())).ok, true);
  const kept = (await getChannelMeta(own.slug)) as Loose;
  assert.deepEqual([kept.engine, kept.licensePool, kept.model], [licenses.spare.id, [licenses.work.id], "gpt-6.1-terra"]);
  // A session's rows are a pin: a model alone stores the license the session runs on beside it.
  const thread = { ...at, sessionKey: "root", meta: after };
  assert.equal((await changeThread(thread, [{ key: RUNTIME_MODEL, value: "gpt-6.1-terra" }])).ok, true);
  assert.equal(threadRows(thread.slug, "root").engine, licenses.work.id);
});
test("a conversation's default through a menu and the admin page", async () => {
  reset();
  const at = await fx.channel();
  const stored = async () => { const meta = (await getChannelMeta(at.slug)) as Loose; return { engine: meta.engine, licensePool: meta.licensePool, model: meta.model, effort: meta.effort }; };
  const audits = () => fx.events("channel_meta_changed").filter((row) => row.slug === at.slug);
  const viaMenu = await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_MODEL, value: "gpt-6.2-sol" }, { key: RUNTIME_EFFORT, value: "max" }] }, menu());
  assert.deepEqual(viaMenu.ok && viaMenu.changed.map(({ key, from, to }) => [key, from, to]), [
    [RUNTIME_HARNESS, "", "codex"], [RUNTIME_LICENSE, [], ["codex"]], [RUNTIME_MODEL, "", "gpt-6.2-sol"], [RUNTIME_EFFORT, "", "max"],
  ]);
  assert.deepEqual(await stored(), { engine: "codex", licensePool: "", model: "gpt-6.2-sol", effort: "max" });
  // The audited write's own row, with the door's label; a session's row is not written for it.
  assert.deepEqual(audits().map((row) => [row.author, row.data.source]), [[PEOPLE.member, "test-menu"]]);
  assert.equal(fx.events("thread_setting_changed").some((row) => row.slug === at.slug), false);

  // The admin page: an effort the model does not offer, then the default again.
  const console_ = doorOf("admin", { accountId: "admin-ui", principal: "admin-console", trusted: true });
  assert.deepEqual(refusalOf(await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_EFFORT, value: "none" }] }, console_)).detail, { kind: "effort-unknown", available: ["low", "medium", "high", "xhigh", "max", "ultra"] });
  assert.equal((await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_HARNESS, value: "" }] }, console_)).ok, true);
  assert.deepEqual(await stored(), { engine: "", licensePool: "", model: "", effort: "" });
  assert.equal(audits().length, 2);

  // The admin page changes a conversation, not one session.
  const thread = refusalOf(await changeSettings({ scope: "thread", target: { ...at, sessionKey: "root" }, changes: [{ key: RUNTIME_EFFORT, value: "high" }] }, console_));
  assert.deepEqual([thread.code, thread.text], ["door", "the admin dashboard changes what a conversation runs on, not one session"]);
  assert.deepEqual(await stored(), { engine: "", licensePool: "", model: "", effort: "" });
  assert.deepEqual(threadRows(at.slug, "root"), {});
});

test("who may change a conversation's default is one rule on every door: whoever the conversation admits, manager or not", async () => {
  reset();
  const refused = "You no longer have access to this conversation.";
  const shut = async () => { throw new Error(refused); };
  const efforts = ["low", "medium", "high", "xhigh"];
  // The doors a person reaches a conversation's default through, each as a member who does not manage it.
  for (const [index, name] of (["command", "menu", "activity", "voice"] as const).entries()) {
    const at = await fx.channel({ manageAccess: "admins" });
    const stored = async () => ((await getChannelMeta(at.slug)) as Loose).effort;
    const member = doorOf(name, person(PEOPLE.member));
    assert.equal(mayChange("manager", await settingStanding(member.actor, at, (await getChannelMeta(at.slug)) as Loose), member.actor), false, "the member does not manage this conversation");
    assert.deepEqual((await describeSettings(at, member, { scope: "channel", group: "runtime" })).map((view) => [view.key, view.editable]), [[RUNTIME_HARNESS, true], [RUNTIME_LICENSE, true], [RUNTIME_MODEL, true], [RUNTIME_EFFORT, true]], name);
    const saved = await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_EFFORT, value: efforts[index] }] }, member);
    assert.deepEqual(saved.ok && saved.changed.map(({ key, scope, to }) => [key, scope, to]), [[RUNTIME_EFFORT, "channel", efforts[index]]], name);
    assert.equal(await stored(), efforts[index], name);
    // A manager and an organization admin: the same rule, the same answer.
    for (const who of [PEOPLE.manager, PEOPLE.admin]) assert.equal((await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_EFFORT, value: "" }] }, doorOf(name, person(who)))).ok, true, name);
    assert.equal((await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_EFFORT, value: efforts[index] }] }, doorOf(name, person(PEOPLE.manager)))).ok, true, name);
    // Somebody the door does not admit is refused in the door's own words, and nothing is stored.
    const outside = refusalOf(await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_EFFORT, value: "" }] }, doorOf(name, person(PEOPLE.member), { admission: shut })));
    assert.deepEqual([outside.code, outside.text], ["authority", refused], name);
    assert.equal(await stored(), efforts[index], name);
    // Admitted when the change was prepared, no longer when it is written.
    let asked = 0;
    const leaving = doorOf(name, person(PEOPLE.member), { admission: async () => { if (++asked > 1) throw new Error(refused); } });
    const late = refusalOf(await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_EFFORT, value: "" }] }, leaving));
    assert.deepEqual([late.code, late.text, await stored()], ["authority", refused, efforts[index]], name);
  }

  // A direct message: its owner changes its default on the same doors.
  const dm = await fx.channel({ isDM: true, type: "im", dmUserId: PEOPLE.owner });
  for (const name of ["command", "menu", "activity", "voice"] as const) {
    assert.equal((await changeSettings({ scope: "channel", target: dm, changes: [{ key: RUNTIME_EFFORT, value: name === "menu" ? "high" : "low" }] }, doorOf(name, person(PEOPLE.owner)))).ok, true, name);
  }

  // A gateway tool changes the thread its agent works in and never a conversation's default,
  // whoever the run is for: a manager, an organization admin, an agent's own run.
  const at = await fx.channel();
  for (const actor of [person(PEOPLE.member, { origin: "slack_foreground" }), person(PEOPLE.manager, { origin: "slack_foreground" }), person(PEOPLE.admin, { origin: "slack_foreground" })]) {
    const tool = doorOf("tool", actor);
    const refusal = refusalOf(await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_EFFORT, value: "high" }] }, tool));
    assert.deepEqual([refusal.code, refusal.text], ["door", runtime.RUNTIME_TOOL_THREAD_ONLY], actor.accountId);
    assert.deepEqual(await describeSettings(at, tool, { scope: "channel", group: "runtime" }), [], actor.accountId);
  }
  assert.equal(((await getChannelMeta(at.slug)) as Loose).effort ?? "", "");
});

test("a conversation's default changed from inside a session applies to that session, on every door that names the session", async () => {
  const { work } = severalLicenses();
  const { saveSession } = await import("../src/gateway/sessions.js");
  const events = (slug: string) => fx.events("thread_setting_changed").filter((row) => row.slug === slug).map((row) => [row.author, row.data.door, (row.data.changed as { key: string }[]).map((item) => item.key)]);
  const pin = (slug: string, key: string, values: Loose) => (setThreadRuntimeOverrides as unknown as (slug: string, key: string, values: Loose) => void)(slug, key, values);
  for (const name of ["command", "menu", "activity", "voice"] as const) {
    const at = await fx.channel({ engine: "claude" });
    const from = (key: string) => ({ ...at, sessionKey: key });
    const door = doorOf(name, person(PEOPLE.member));
    const say = (changes: SettingChange[], key = "root") => changeSettings({ scope: "channel", target: from(key), changes }, door);

    // The harness or the license: the session's own harness, license, model and effort are dropped.
    pin(at.slug, "root", { engine: "claude", model: "opus", effort: "high" });
    const followed = await say([{ key: RUNTIME_HARNESS, value: "codex" }]);
    assert.deepEqual(followed.ok && [followed.session, followed.notes], [{ kind: "follows" }, ["This session’s own harness, license, model and effort were cleared: it follows the conversation’s default now."]], name);
    assert.deepEqual(threadRows(at.slug, "root"), {}, name);

    // A model or an effort alone: only the session's own model and effort; its license stays.
    pin(at.slug, "root", { engine: "claude", model: "opus", effort: "high" });
    const values = await say([{ key: RUNTIME_EFFORT, value: "low" }]);
    assert.deepEqual(values.ok && values.session, { kind: "values" }, name);
    assert.deepEqual(threadRows(at.slug, "root"), { engine: "claude" }, name);

    // A session that was started on another license than the default now names — the same
    // harness included — is set to the new selection itself.
    await saveSession(at.slug, "live", "live-session", "codex");
    const moved = await say([{ key: RUNTIME_LICENSE, value: [work.id] }], "live");
    assert.deepEqual(moved.ok && moved.session, { kind: "moved", selection: "Codex · Work" }, name);
    assert.deepEqual(threadRows(at.slug, "live"), { engine: work.id }, name);
    // One that was started where the default now is, and one with no live session, hold nothing.
    await saveSession(at.slug, "same", "same-session", work.id);
    pin(at.slug, "same", { engine: "codex", model: "gpt-6.1-terra" });
    // The default it already has: nothing of it would move, the session still would, and a door
    // that asks first (prepare) is told so by the same rule that then makes it.
    const asked = await prepareSettingsChange({ scope: "channel", target: from("same"), changes: [{ key: RUNTIME_LICENSE, value: [work.id] }] }, door);
    if ("refusal" in asked) assert.fail(`${name}: ${JSON.stringify(asked.refusal)}`);
    assert.deepEqual([asked.outcomes, asked.session, asked.readBack], [[], { kind: "follows" },
      "The conversation’s default already is that. This session’s own harness, license, model and effort would be cleared, so it follows the conversation’s default."], name);
    assert.deepEqual(threadRows(at.slug, "same"), { engine: "codex", model: "gpt-6.1-terra" }, `${name}: a read-back writes nothing`);
    assert.deepEqual(((await say([{ key: RUNTIME_LICENSE, value: [work.id] }], "same")) as Loose).session, { kind: "follows" }, `${name}: asked for again from another session, the default it already has`);
    assert.deepEqual(threadRows(at.slug, "same"), {}, name);

    // A session that holds nothing of its own: nothing happened to it, and nothing is said or recorded.
    const nothing = await say([{ key: RUNTIME_EFFORT, value: "medium" }], "plain");
    assert.deepEqual(nothing.ok && [nothing.session, nothing.notes], [undefined, []], name);
    // Without a session named (the top of a conversation, the admin page) no session is touched.
    pin(at.slug, "other", { engine: "claude", effort: "high" });
    assert.equal((await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_HARNESS, value: "claude" }] }, door)).ok, true, name);
    assert.deepEqual(threadRows(at.slug, "other"), { engine: "claude", effort: "high" }, name);
    // Each session change is one row, by the person and the door of the change that made it.
    assert.deepEqual(events(at.slug), [[PEOPLE.member, name, [RUNTIME_MODEL, RUNTIME_EFFORT]], [PEOPLE.member, name, [RUNTIME_MODEL, RUNTIME_EFFORT]],
      [PEOPLE.member, name, [RUNTIME_HARNESS, RUNTIME_LICENSE]], [PEOPLE.member, name, [RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL]]].map((row, index) => (index === 0 ? [row[0], row[1], [RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL, RUNTIME_EFFORT]] : row)), name);
  }
  // A refused change touches no session.
  const at = await fx.channel({ engine: "claude" });
  pin(at.slug, "root", { engine: "claude", effort: "high" });
  refusalOf(await changeSettings({ scope: "channel", target: { ...at, sessionKey: "root" }, changes: [{ key: RUNTIME_EFFORT, value: "no-such-level" }] }, doorOf("activity", person(PEOPLE.member))));
  assert.deepEqual(threadRows(at.slug, "root"), { engine: "claude", effort: "high" });
});

test("a read-back says what a conversation's change would do to the session it is made from, also when the default itself stays as it is", async () => {
  reset();
  const { saveSession } = await import("../src/gateway/sessions.js");
  const pin = (slug: string, key: string, values: Loose) => (setThreadRuntimeOverrides as unknown as (slug: string, key: string, values: Loose) => void)(slug, key, values);
  const at = await fx.channel({ engine: "claude", model: "opus" });
  const from = (key: string) => ({ ...at, sessionKey: key });
  // The door that reads a change back before it makes it; the rule is the layer's on every door.
  const door = doorOf("voice", person(PEOPLE.member));
  const prepare = async (changes: SettingChange[], key = "root") => {
    const prepared = await prepareSettingsChange({ scope: "channel", target: key ? from(key) : at, changes }, door);
    if ("refusal" in prepared) assert.fail(JSON.stringify(prepared.refusal));
    return prepared;
  };

  // The default the conversation already has, asked for from a session with a model and an
  // effort of its own: the default would not move, the session would follow it — and that is
  // what the read-back says and what the commit then does.
  pin(at.slug, "root", { engine: "claude", model: "sonnet", effort: "high" });
  const same = await prepare([{ key: RUNTIME_MODEL, value: "opus" }]);
  assert.deepEqual([same.outcomes, same.session, same.readBack], [[], { kind: "values" },
    "The conversation’s default already is that. This session’s own model and effort would be cleared, so it follows the conversation’s default for them."]);
  assert.deepEqual(threadRows(at.slug, "root"), { engine: "claude", model: "sonnet", effort: "high" }, "a read-back writes nothing");
  const done = await same.commit();
  assert.deepEqual(done.ok && [done.changed, done.session], [[], { kind: "values" }]);
  assert.deepEqual(threadRows(at.slug, "root"), { engine: "claude" });

  // A default that moves, from a session with a selection of its own.
  pin(at.slug, "root", { engine: "claude", model: "sonnet" });
  const moving = await prepare([{ key: RUNTIME_HARNESS, value: "codex" }]);
  assert.deepEqual(moving.session, { kind: "follows" });
  assert.equal(moving.readBack, "Change Harness from claude to codex; License from claude to codex; Model from opus to default. This session’s own harness, license, model and effort would be cleared, so it follows the conversation’s default.");
  // A session whose live session was started on another license would be set to the selection itself.
  await saveSession(at.slug, "live", "live-session", "claude");
  assert.deepEqual((await prepare([{ key: RUNTIME_HARNESS, value: "codex" }], "live")).session, { kind: "moved", selection: "Codex" });

  // A session that holds nothing the change touches, and no session named: nothing is said of one.
  const plain = await prepare([{ key: RUNTIME_MODEL, value: "opus" }], "plain");
  assert.deepEqual([plain.outcomes, plain.session, plain.readBack], [[], undefined, "Nothing would change."]);
  const top = await prepare([{ key: RUNTIME_EFFORT, value: "low" }], "");
  assert.deepEqual([top.session, top.readBack], [undefined, "Change Effort from default to low."]);
  // At session scope there is no such thing.
  const own = await prepareSettingsChange({ scope: "thread", target: from("root"), changes: [{ key: RUNTIME_EFFORT, value: "low" }] }, door);
  assert.equal("refusal" in own ? "refused" : own.session, undefined);
});

test("a conversation's default changed from a working session says the running request finishes on what it started with", async () => {
  reset();
  const pin = (slug: string, key: string, values: Loose) => (setThreadRuntimeOverrides as unknown as (slug: string, key: string, values: Loose) => void)(slug, key, values);
  const VALUES = "This session’s own model and effort were cleared: it follows the conversation’s default for them now.";
  const at = await fx.channel({ engine: "claude" });
  const low = (key: string, working: SettingLane | null, value = "low") => changeSettings({ scope: "channel", target: { ...at, sessionKey: key }, changes: [{ key: RUNTIME_EFFORT, value }] },
    doorOf("command", person(PEOPLE.member), working ? { lane: working } : {}));

  // The session was reset while it had work: what the change did to it, then when that applies.
  pin(at.slug, "root", { effort: "high" });
  const busy = lane({ active: true });
  const reset_ = await low("root", busy);
  assert.deepEqual(reset_.ok && [reset_.working, reset_.session, reset_.notes], [true, { kind: "values" }, [VALUES, WHILE_WORKING]]);
  assert.equal(busy.asked, 1, "the lane is asked once, to word the answer");
  // The same session, idle: no sentence about work.
  pin(at.slug, "root", { effort: "high" });
  const idle = await low("root", lane(), "medium");
  assert.deepEqual(idle.ok && [idle.working, idle.notes], [undefined, [VALUES]]);
  // A working session that holds nothing of its own was not changed: nothing is said of it.
  const untouched = await low("plain", lane({ active: true }), "high");
  assert.deepEqual(untouched.ok && [untouched.working, untouched.session, untouched.notes], [undefined, undefined, []]);
  // No session named: no lane is asked at all.
  const unasked = lane({ active: true });
  const top = await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_EFFORT, value: "low" }] }, doorOf("command", person(PEOPLE.member), { lane: unasked }));
  assert.deepEqual([top.ok && top.working, unasked.asked], [undefined, 0]);
});

test("a side effect that fails after the write does not turn a stored change into a failure", async () => {
  reset();
  const posted: string[] = [];
  const failing = (effectsFailed?: string): SettingWriter => ({
    async plan(input) {
      const plan = await fx.channelFields({ [fx.MEMORY]: "memory" }).plan(input);
      return { ...plan, effects: async () => { throw new Error("database is locked"); }, ...(effectsFailed ? { effectsFailed } : {}) };
    },
  });
  const warn = console.warn, warned: string[] = [];
  console.warn = (...args: unknown[]) => { warned.push(args.join(" ")); };
  try {
    for (const [said, expected] of [[undefined, "The change is stored, but a step that follows it failed."], ["The follow-up was not made.", "The follow-up was not made."]] as const) {
      const service = fx.testService({ writers: { policy: failing(said) }, post: async ({ text }) => { posted.push(text); } });
      const at = await fx.channel();
      const result = await service.changeSettings({ scope: "channel", target: at, changes: [{ key: fx.MEMORY, value: true }] }, doorOf("menu", person(PEOPLE.manager), { announce: true }));
      // The answer is the stored change, with what did not follow it said in words.
      assert.deepEqual(result.ok && [result.changed.map((outcome) => [outcome.key, outcome.to]), result.notes], [[[fx.MEMORY, true]], [expected]]);
      assert.equal(((await getChannelMeta(at.slug)) as Loose).memory, true);
      // The notice is still posted, and says it too.
      assert.equal(posted.at(-1), `Settings changed for this conversation: Memory is now on. ${expected}`);
    }
  } finally { console.warn = warn; }
  assert.equal(warned.filter((line) => line.includes("a stored change's side effect failed: database is locked")).length, 2);
});

test("clearing a conversation's default judges the model and effort sent with it on the license it is handed to", async () => {
  // The gateway runs Claude Code; the conversation named Codex. One form clears that and names a
  // Claude model and effort: they belong to the license the conversation follows from then on.
  reset();
  const at = await fx.channel();
  await patchChannelMeta(at.slug, { engine: "codex", model: "gpt-6.1-terra", effort: "ultra" });
  const named = { ...at, meta: (await getChannelMeta(at.slug)) as Loose };
  const cleared = await changeSettings({ scope: "channel", target: named, changes: [{ key: RUNTIME_HARNESS, value: "" }, { key: RUNTIME_MODEL, value: "opus" }, { key: RUNTIME_EFFORT, value: "xhigh" }] }, menu());
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  const after = (await getChannelMeta(at.slug)) as Loose;
  assert.deepEqual([after.engine, after.licensePool, after.model, after.effort], ["", "", "opus", "xhigh"]);
  // A model of the license it is leaving is still refused, and nothing is written.
  await patchChannelMeta(at.slug, { engine: "codex", model: "", effort: "" });
  const again = { ...at, meta: (await getChannelMeta(at.slug)) as Loose };
  assert.deepEqual(refusalOf(await changeSettings({ scope: "channel", target: again, changes: [{ key: RUNTIME_HARNESS, value: "" }, { key: RUNTIME_MODEL, value: "gpt-6.1-terra" }] }, menu())).detail, { kind: "model-usage" });
  assert.equal(((await getChannelMeta(at.slug)) as Loose).engine, "codex");
});

test("an effort a door hands over as resolved is stored as the door judged it, at both levels; the model beside it is still the layer's to refuse", async () => {
  // The default Codex model takes no "none"; the door judged it on the model that will run (a
  // direct message's template names it, which this layer's own check does not read).
  reset();
  saveSettings({ defaultCodexModel: "gpt-6.2-sol" });
  const { resolvedByDoor } = runtime;
  const at = await fx.channel();
  await patchChannelMeta(at.slug, { engine: "codex", model: "", effort: "" });
  const named = { ...at, meta: (await getChannelMeta(at.slug)) as Loose };
  assert.equal(refusalOf(await changeSettings({ scope: "channel", target: named, changes: [{ key: RUNTIME_MODEL, value: "" }, { key: RUNTIME_EFFORT, value: "none" }] }, menu())).detail?.kind, "effort-unknown");
  assert.equal((await changeSettings({ scope: "channel", target: named, changes: [{ key: RUNTIME_MODEL, value: resolvedByDoor("") }, { key: RUNTIME_EFFORT, value: resolvedByDoor("none") }] }, menu())).ok, true);
  const after = (await getChannelMeta(at.slug)) as Loose;
  assert.deepEqual([after.engine, after.model, after.effort], ["codex", "", "none"]);
  // The model is the layer's to refuse on a hand-over too: one rule on every door.
  const stored = { ...at, meta: after };
  for (const refused of ["opus", "two words"]) {
    assert.deepEqual(refusalOf(await changeSettings({ scope: "channel", target: stored, changes: [{ key: RUNTIME_MODEL, value: resolvedByDoor(refused) }, { key: RUNTIME_EFFORT, value: resolvedByDoor("none") }] }, menu())).detail, { kind: "model-usage" }, refused);
  }
  assert.deepEqual([((await getChannelMeta(at.slug)) as Loose).model, ((await getChannelMeta(at.slug)) as Loose).effort], ["", "none"]);

  const thread = session({ engine: "codex", licensePool: "" });
  assert.equal(refusalOf(await changeThread(thread, [{ key: RUNTIME_EFFORT, value: "none" }])).detail?.kind, "effort-unknown");
  assert.equal((await changeThread(thread, [{ key: RUNTIME_EFFORT, value: resolvedByDoor("none") }])).ok, true);
  assert.deepEqual(threadRows(thread.slug, "root"), { effort: "none" });
  // In the letters it was handed over in: the layer reads nothing into it.
  assert.equal((await changeThread(thread, [{ key: RUNTIME_EFFORT, value: resolvedByDoor("High") }])).ok, true);
  assert.equal(threadRows(thread.slug, "root").effort, "High");
  // Typed text is matched in lower case.
  assert.equal((await changeThread(thread, [{ key: RUNTIME_EFFORT, value: "HIGH" }])).ok, true);
  assert.equal(threadRows(thread.slug, "root").effort, "high");
  reset();
});

test("a selection a door hands over as resolved is stored as it is, at both levels; as a pick the same values are read by the layer", async () => {
  // An added license, then any other of the harness: a selection a door resolved itself.
  reset();
  const spare = signedInLicense("Spare");
  const { resolvedByDoor } = runtime;
  const handed = [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: spare.id, licensePool: "any" }) }];
  const thread = session();
  // As a pick, "any" is not a license to move to.
  assert.equal(refusalOf(await changeThread(thread, [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: [spare.id, "any"] }])).code, "invalid");
  assert.equal((await changeThread(thread, handed)).ok, true);
  assert.deepEqual(threadRows(thread.slug, "root"), { engine: spare.id, license_pool: "any" });
  const at = await fx.channel();
  const named = { ...at, meta: (await getChannelMeta(at.slug)) as Loose };
  assert.equal((await changeSettings({ scope: "channel", target: named, changes: handed }, menu())).ok, true);
  const after = (await getChannelMeta(at.slug)) as Loose;
  assert.deepEqual([after.engine, after.licensePool], [spare.id, "any"]);

  // The layer's own reading of "this license first, then any other": a level that stores a
  // license keeps it as the first one when Any license is picked for the same harness, on a
  // session and on a conversation. (Read back, such a selection is the value ["any"]: saving the
  // form that shows it stores what was stored.)
  const any = [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: ["any"] }];
  assert.equal((await changeThread(thread, any)).ok, true);
  assert.deepEqual(threadRows(thread.slug, "root"), { engine: spare.id, license_pool: "any" });
  const pinned = session();
  assert.equal((await changeThread(pinned, [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: [spare.id] }])).ok, true);
  assert.deepEqual(threadRows(pinned.slug, "root"), { engine: spare.id });
  assert.equal((await changeThread(pinned, [{ key: RUNTIME_LICENSE, value: ["any"] }])).ok, true);
  assert.deepEqual(threadRows(pinned.slug, "root"), { engine: spare.id, license_pool: "any" });
  const again = { ...at, meta: (await getChannelMeta(at.slug)) as Loose };
  assert.equal((await changeSettings({ scope: "channel", target: again, changes: [...any, { key: RUNTIME_EFFORT, value: "high" }] }, menu())).ok, true);
  const kept = (await getChannelMeta(at.slug)) as Loose;
  assert.deepEqual([kept.engine, kept.licensePool, kept.effort], [spare.id, "any", "high"]);
  // A level that stores no license of that harness starts on the harness's own, as a pick always did.
  const fresh = session();
  assert.equal((await changeThread(fresh, any)).ok, true);
  assert.deepEqual(threadRows(fresh.slug, "root"), { engine: "codex", license_pool: "any" });

  // "Any" beside the only license of a harness: a pick stores none, a hand-over is stored as it is.
  reset();
  const one = session();
  assert.equal((await changeThread(one, any)).ok, true);
  assert.deepEqual(threadRows(one.slug, "root"), { engine: "codex" });
  assert.equal((await changeThread(one, [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: "codex", licensePool: "any" }) }])).ok, true);
  assert.deepEqual(threadRows(one.slug, "root"), { engine: "codex", license_pool: "any" });
  // No license follows the level above, as ever.
  assert.equal((await changeThread(one, [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: "" }) }, { key: RUNTIME_MODEL, value: resolvedByDoor("") }])).ok, true);
  assert.deepEqual(threadRows(one.slug, "root"), {});
});

test("clearing a conversation's default is checked against what it falls back to, not the license it leaves", async () => {
  reset();
  // The conversation named Codex with a Codex model; Codex was switched off since. Going back
  // to the default is how its people leave it, so the license being left must not refuse it.
  const at = await fx.channel({ engine: "codex", model: "gpt-6.1-terra", effort: "high" });
  reset({ engineEnabled: { claude: true, codex: false } });
  const stored = async () => { const meta = (await getChannelMeta(at.slug)) as Loose; return [meta.engine || "", meta.model || "", meta.effort || ""]; };
  // A model or an effort of the switched-off license is still refused: it would run nothing.
  assert.equal(refusalOf(await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_EFFORT, value: "low" }] }, menu())).text, "That engine is no longer enabled.");
  assert.deepEqual(await stored(), ["codex", "gpt-6.1-terra", "high"]);
  const cleared = await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_HARNESS, value: "" }] }, menu());
  assert.deepEqual(cleared.ok && cleared.changed.map(({ key, from, to }) => [key, from, to]), [
    [RUNTIME_HARNESS, "codex", ""], [RUNTIME_LICENSE, ["codex"], []], [RUNTIME_MODEL, "gpt-6.1-terra", ""],
  ]);
  // The model of the license it left goes with it; the effort the gateway's license knows stays.
  assert.deepEqual(await stored(), ["", "", "high"]);
});

test("what a door resolved itself is stored as it is, and only code can hand it over", async () => {
  const { work, spare } = severalLicenses();
  const { resolvedByDoor } = runtime;
  const pin = (slug: string) => threadRows(slug, "root");

  // Any license beside a license that is not the harness's first: the layer's own reading of
  // "any" is the harness's first license, the door's resolved selection keeps the one it named.
  const read = session();
  assert.equal((await changeThread(read, [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: ["any"] }])).ok, true);
  assert.deepEqual(pin(read.slug), { engine: "codex", license_pool: "any" });
  const kept = session();
  const stored = await changeThread(kept, [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: work.id, licensePool: "any" }) }]);
  assert.deepEqual(stored.ok && stored.changed.map(({ key, from, to }) => [key, from, to]), [[RUNTIME_HARNESS, "", "codex"], [RUNTIME_LICENSE, [], ["any"]]]);
  assert.deepEqual(pin(kept.slug), { engine: work.id, license_pool: "any" });

  // A pool naming a license that cannot run right now: run time filters it, as it always did.
  saveSettings({ engineEnabled: { claude: true, codex: true, [work.id]: true, [spare.id]: false } });
  const gone = session();
  assert.equal(refusalOf(await changeThread(gone, [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: [work.id, spare.id] }])).text, "Every license in one selection must be a Codex license this conversation can use.");
  assert.equal((await changeThread(gone, [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: work.id, licensePool: [spare.id] }) }])).ok, true);
  assert.deepEqual(pin(gone.slug), { engine: work.id, license_pool: JSON.stringify([spare.id]) });
  // No license named: no pin, and the pool goes with it.
  assert.equal((await changeThread(gone, [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: "", licensePool: "any" }) }])).ok, true);
  assert.deepEqual(pin(gone.slug), {});

  // Exactly what is named is written. A model or an effort alone leaves the pin as it is, and
  // is not held against a pin that was switched off since (the layer's own reading refuses it).
  const off = session({ engine: "claude" });
  seed(off.slug, "root", { engine: spare.id, model: "gpt-6.1-terra", effort: "high", licensePool: "" });
  assert.equal((await changeThread(off, [{ key: RUNTIME_MODEL, value: "gpt-6.2-sol" }])).ok, false);
  assert.equal((await changeThread(off, [{ key: RUNTIME_MODEL, value: resolvedByDoor("gpt-6.2-sol") }])).ok, true);
  assert.equal((await changeThread(off, [{ key: RUNTIME_EFFORT, value: resolvedByDoor("") }])).ok, true);
  assert.deepEqual(pin(off.slug), { engine: spare.id, model: "gpt-6.2-sol" });
  // A selection named with nothing beside it keeps the model and effort that still fit, by the
  // door's own rule; named beside it, they are stored as named.
  const moved = session();
  seed(moved.slug, "root", { engine: "claude", model: "haiku", effort: "high", licensePool: "" });
  assert.equal((await changeThread(moved, [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: "codex" }) }])).ok, true);
  assert.deepEqual(pin(moved.slug), { engine: "codex", effort: "high" });
  assert.equal((await changeThread(moved, [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: "claude" }) }, { key: RUNTIME_MODEL, value: resolvedByDoor("haiku") }, { key: RUNTIME_EFFORT, value: resolvedByDoor("") }])).ok, true);
  assert.deepEqual(pin(moved.slug), { engine: "claude", model: "haiku" });

  // A conversation's default the same way.
  const at = await fx.channel();
  assert.equal((await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: work.id, licensePool: "any" }) }, { key: RUNTIME_EFFORT, value: resolvedByDoor("low") }] }, menu())).ok, true);
  const meta = (await getChannelMeta(at.slug)) as Loose;
  assert.deepEqual([meta.engine, meta.licensePool, meta.model || "", meta.effort], [work.id, "any", "", "low"]);

  // Whether the named license can run was the door's to check before it handed the selection
  // over (in its own place and words): the layer makes no second check of a hand-over.
  const unchecked = session();
  assert.equal((await changeThread(unchecked, [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: spare.id }) }])).ok, true);
  // Who may change it is still the layer's: the door's admission is asked, and a refusal stores nothing.
  const refusing = menu({ admission: async () => { throw new Error("Not in this conversation."); } });
  const outside = session();
  assert.equal(refusalOf(await changeSettings({ scope: "thread", target: outside, changes: [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: "codex" }) }] }, refusing)).text, "Not in this conversation.");
  assert.deepEqual(pin(outside.slug), {});

  // Only code makes one. The same shape as JSON — a web form, a tool call — is read like any
  // other value; a resolved value where the harness goes, or beside a value the layer is to
  // read, is refused.
  const forged = session();
  for (const changes of [
    [{ key: RUNTIME_LICENSE, value: { engine: work.id, licensePool: "any" } }],
    [{ key: RUNTIME_LICENSE, value: JSON.parse(JSON.stringify(resolvedByDoor({ engine: work.id, licensePool: "any" }))) }],
    [{ key: RUNTIME_MODEL, value: { value: "made-up-model" } }],
    [{ key: RUNTIME_HARNESS, value: resolvedByDoor({ engine: work.id }) }],
    [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: work.id }) }, { key: RUNTIME_MODEL, value: "gpt-6.1-terra" }],
    [{ key: RUNTIME_LICENSE, value: resolvedByDoor("codex") }],
    [{ key: RUNTIME_MODEL, value: resolvedByDoor({ engine: "codex" }) }],
  ] as SettingChange[][]) {
    assert.equal(refusalOf(await changeThread(forged, changes)).code, "invalid", JSON.stringify(changes));
  }
  assert.deepEqual(pin(forged.slug), {});
});

// ── The typed commands as a door ──────────────────────────────────────────────────────────────
test("a typed /model, /license or /effort writes one `thread_setting_changed` row; a read or a refusal writes none", async () => {
  const { work, spare } = severalLicenses();
  const at = session({ engine: "codex", licensePool: "" });
  const ACTOR = "U0TYPEDCOMMAND";
  const context = { intake: "platform-ingest", channelId: at.channelId, slug: at.slug, sessionKey: "root", actor: ACTOR, isAdmin: false, meta: at.meta } as CommandContext;
  const audits = () => fx.events("thread_setting_changed").filter((row) => row.slug === at.slug);
  const type = async (command: "model" | "license" | "effort", arg: string, state = {}) => {
    const replies: CommandReply[] = [], session_ = lane(state), before = audits().length;
    await runRuntimeCommand(command, context, session_ as never, arg, async (reply) => { replies.push(reply); });
    return { kind: replies.map((reply) => reply.kind).join(), asked: session_.asked, rows: audits().slice(before).map((row) => ({ author: row.author, channel: row.channel, ...row.data })) };
  };
  const row = (changed: unknown[]) => ({ author: ACTOR, channel: at.channelId, thread: "root", door: "command", source: "chat-command", changed });

  // Reads and refusals: nothing.
  for (const command of ["model", "license", "effort"] as const) assert.deepEqual(await type(command, ""), { kind: command, asked: 0, rows: [] });
  assert.deepEqual(await type("effort", "no-such-effort"), { kind: "effort-unknown", asked: 0, rows: [] });
  assert.deepEqual(await type("model", "sonnet"), { kind: "model-usage", asked: 0, rows: [] });
  assert.deepEqual(await type("license", "Nobody"), { kind: "license-unknown", asked: 0, rows: [] });
  assert.deepEqual(threadRows(at.slug, "root"), {});

  // Each change: one row, naming the door, the source, the account and what moved.
  assert.deepEqual(await type("effort", "high"), { kind: "effort-saved", asked: 1, rows: [row([{ key: RUNTIME_EFFORT, from: "", to: "high" }])] });
  assert.deepEqual(await type("license", "Work, Spare"), { kind: "license-saved", asked: 1, rows: [row([
    { key: RUNTIME_HARNESS, from: "", to: "codex" }, { key: RUNTIME_LICENSE, from: [], to: [work.id, spare.id] },
  ])] });
  assert.deepEqual(await type("model", "gpt-6.2-sol"), { kind: "model-saved", asked: 1, rows: [row([{ key: RUNTIME_MODEL, from: "", to: "gpt-6.2-sol" }])] });
  assert.deepEqual(await type("model", "claude"), { kind: "model-saved", asked: 1, rows: [row([
    { key: RUNTIME_HARNESS, from: "codex", to: "claude" }, { key: RUNTIME_LICENSE, from: [work.id, spare.id], to: ["claude"] },
    // The model of the license it left goes; the effort stays, because the model that will run
    // takes it (one rule on every door: a typed /model once dropped it whenever the license changed).
    { key: RUNTIME_MODEL, from: "gpt-6.2-sol", to: "" },
  ])] });
  assert.deepEqual(await type("license", "default"), { kind: "license-saved", asked: 1, rows: [row([{ key: RUNTIME_HARNESS, from: "claude", to: "" }, { key: RUNTIME_LICENSE, from: ["claude"], to: [] }])] });
  // Saved again with nothing to change: answered as saved, as before, and no row.
  assert.deepEqual(await type("license", "default"), { kind: "license-saved", asked: 1, rows: [] });
  assert.deepEqual(threadRows(at.slug, "root"), { effort: "high" });
  assert.equal(audits().length, 5);
});

// ── A session that keeps the license it started on ──────────────────────────────────────────
// Without a pin a thread stays on the engine its live session was started on (resolveThreadEngine):
// the read says so, names the default beside it, and a reset that leaves it there says so too.
test("a session kept on the license it started on is read as kept, with the default named beside it", async () => {
  reset();
  const { saveSession } = await import("../src/gateway/sessions.js");
  const mint = saveSession as unknown as (slug: string, key: string, id: string, engine: string) => Promise<unknown>;
  const views = async (target: Loose) => Object.fromEntries((await describeSettings(target, menu(), { scope: "thread", group: "runtime" })).map((view) => [view.key, view]));

  // The conversation names Claude Code; the thread's session was started on Codex and has no pin.
  const at = session({ engine: "claude", model: "sonnet" });
  await mint(at.slug, "root", "session-kept", "codex");
  let read = await views(at);
  assert.deepEqual([read[RUNTIME_HARNESS].value, read[RUNTIME_HARNESS].effective, read[RUNTIME_HARNESS].inheritedFrom, read[RUNTIME_HARNESS].levelDefault], ["", "codex", "session", { effective: "claude", from: "channel" }]);
  assert.equal(read[RUNTIME_HARNESS].said, "Harness: codex (this session started on it and keeps it; the conversation’s default is claude)");
  assert.equal(read[RUNTIME_LICENSE].said, "License: codex (this session started on it and keeps it; the conversation’s default is claude)");
  // The conversation's model belongs to the other harness: the one that runs is the gateway's for Codex.
  assert.equal(read[RUNTIME_MODEL].said, "Model: gpt-6.1-terra (from the gateway default)");
  assert.equal(read[RUNTIME_EFFORT].inheritedFrom, "gateway");

  // A conversation that names nothing: the default beside it is the gateway's.
  const plain = session({});
  await mint(plain.slug, "root", "session-plain", "codex");
  read = await views(plain);
  assert.equal(read[RUNTIME_HARNESS].said, "Harness: codex (this session started on it and keeps it; the gateway default is claude)");

  // A session started on the default itself is the conversation's, as before.
  const same = session({ engine: "claude", model: "sonnet" });
  await mint(same.slug, "root", "session-same", "claude");
  read = await views(same);
  assert.deepEqual([RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL].map((key) => [read[key].inheritedFrom, read[key].levelDefault]), [["channel", undefined], ["channel", undefined], ["channel", undefined]]);
  assert.equal(read[RUNTIME_MODEL].said, "Model: sonnet (from the conversation)");

  // Switched to Codex, then back to "the conversation's default": the pin is cleared, the session stays.
  assert.ok((await changeThread(at, [{ key: RUNTIME_HARNESS, value: "codex" }])).ok);
  const back = await changeThread(at, [{ key: RUNTIME_HARNESS, value: "" }]);
  if (!back.ok) assert.fail(JSON.stringify(back));
  assert.deepEqual(threadRows(at.slug, "root"), {});
  const harnessOutcome = back.changed.find((outcome) => outcome.key === RUNTIME_HARNESS)!;
  assert.equal(harnessOutcome.said, "Harness: codex (this session started on it and keeps it; the conversation’s default is claude)");
  assert.ok(back.notes.includes("This session has no harness or license of its own now, but it started on codex and keeps it: its next message still runs on codex, not on the conversation’s default (claude). To move it, set its harness or license to claude for this session."), JSON.stringify(back.notes));
  assert.equal(back.session, undefined);

  // A reset in a session that follows the default says nothing more.
  assert.ok((await changeThread(same, [{ key: RUNTIME_HARNESS, value: "codex" }])).ok);
  const followed = await changeThread(same, [{ key: RUNTIME_HARNESS, value: "" }]);
  if (!followed.ok) assert.fail(JSON.stringify(followed));
  assert.ok(!followed.notes.some((note) => /keeps it/.test(note)), JSON.stringify(followed.notes));
});
