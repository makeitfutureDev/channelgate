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
import type { DoorPreserve, SettingChange, SettingLane, SettingRefusal, SettingsChangeResult } from "../src/gateway/settings/types.ts";

ensureTestEnv();
const { saveSettings } = await import("../src/config/settings.js");
const { getChannelMeta, patchChannelMeta, resetWorkspaceSnapshot } = await import("../src/config/store.js");
const { createLicense } = await import("../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");
const { isValidModel } = await import("../src/engines/model-shape.ts");
const { effortBelongsToEngine, effortBelongsToModel, modelsForEngine } = await import("../src/engines/registry.js");
const { harnessSelection, impliedLicensePool } = await import("../src/gateway/license-pool.js");
const { runRuntimeCommand } = await import("../src/gateway/runtime-commands.ts");
const legacy = await import("../src/gateway/runtime-settings.js");
const runtime = await import("../src/gateway/settings/runtime.ts");
const { changeSettings, describeSettings, prepareSettingsChange, settingOptions } = await import("../src/gateway/settings/service.ts");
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
const reset = (extra: Loose = {}) => saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol", ...extra });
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
const menu = (preserve: DoorPreserve = {}, extra = {}) => doorOf("menu", person(PEOPLE.member), { preserve: { staleModelList: true, ...preserve }, ...extra });
const changeThread = (at: ReturnType<typeof session>, changes: SettingChange[], preserve: DoorPreserve = {}, extra: Loose = {}) =>
  changeSettings({ scope: "thread", target: at, changes, ...extra }, menu(preserve));

// ── The store: changeThreadRuntime ────────────────────────────────────────────────────────────
test("changeThreadRuntime writes exactly the kinds its plan returns, in one transaction", () => {
  reset();
  const { slug } = session();
  seed(slug, "root", { engine: "codex", model: "gpt-6-sol", effort: "high", licensePool: "" });
  const full = { engine: "codex", model: "gpt-6-sol", effort: "high" };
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
  const pinned: Rows = { engine: work.id, licensePool: JSON.stringify([spare.id]), model: "gpt-6-sol", effort: "high" };
  const writes: Write[] = [null, {}, { effort: "low" }, { model: " gpt-6.2-sol " }, { licensePool: "any" }, { licensePool: "" }, { engine: "codex" }, { engine: spare.id, licensePool: [work.id] },
    { engine: "", licensePool: "any", model: "", effort: "" }, { engine: work.id, licensePool: [spare.id], model: "gpt-6.2-sol", effort: "max" }];
  for (const write of writes) {
    const { slug } = session();
    seed(slug, "root", { engine: work.id, model: "gpt-6-sol", effort: "high", licensePool: [spare.id] });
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
  seed(slug, "root", { engine: work.id, model: "gpt-6-sol", effort: "high", licensePool: [spare.id] });
  const shown = { engine: work.id, model: "gpt-6-sol", effort: "high" };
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
  change(slug, "root", () => ({ model: "gpt-6-sol", effort: "high" }));
  assert.equal(threadRows(slug, "root").selection_move, "moved");
  change(slug, "root", () => ({ engine: "codex", licensePool: "any" }));
  assert.equal(threadRows(slug, "root").selection_move, "moved");
  change(slug, "root", () => ({ licensePool: "" }));
  assert.equal(threadRows(slug, "root").selection_move, undefined);
  move("moved");
  change(slug, "root", () => ({ engine: work.id }));
  assert.equal(threadRows(slug, "root").selection_move, undefined);
});

// ── Busy ──────────────────────────────────────────────────────────────────────────────────────
test("a door that refuses while the session works answers busy before it looks at the value", async () => {
  reset();
  const busy = { code: "busy", detail: { kind: "busy" } };
  const tried: [string, SettingChange[]][] = [
    ["an effort nobody offers", [{ key: RUNTIME_EFFORT, value: "no-such-effort" }]],
    ["a model of another harness", [{ key: RUNTIME_MODEL, value: "gpt-6-sol" }]],
    ["a value that is not text", [{ key: RUNTIME_EFFORT, value: 7 }]],
    ["a valid change", [{ key: RUNTIME_EFFORT, value: "high" }]],
  ];
  for (const state of [{ active: true }, { clearing: true }, { waiting: () => 1 }]) {
    for (const [name, changes] of tried) {
      const at = session();
      const refusal = refusalOf(await changeSettings({ scope: "thread", target: at, changes }, menu({ whenBusy: "refuse" }, { lane: lane(state) })));
      assert.deepEqual({ code: refusal.code, detail: refusal.detail }, busy, `${JSON.stringify(Object.keys(state))}: ${name}`);
      assert.deepEqual(threadRows(at.slug, "root"), {});
    }
  }
  // An unknown key is the one thing looked at first.
  const unknown = refusalOf(await changeSettings({ scope: "thread", target: session(), changes: [{ key: "runtime.speed", value: "fast" }] }, menu({ whenBusy: "refuse" }, { lane: lane({ active: true }) })));
  assert.equal(unknown.code, "unknown");
  // The same values on an idle session are refused for what they are.
  const idle = refusalOf(await changeSettings({ scope: "thread", target: session(), changes: tried[0][1] }, menu({ whenBusy: "refuse" }, { lane: lane() })));
  assert.deepEqual([idle.code, idle.detail], ["invalid", { kind: "effort-unknown", available: ["low", "medium", "high", "xhigh"] }]);
});

test("the second busy check runs directly before the write", async () => {
  reset();
  const high = [{ key: RUNTIME_EFFORT, value: "high" }];
  // Idle when the change is prepared; a request is waiting by the time it is written.
  const queued = lane({ waiting: (call) => (call >= 2 ? 1 : 0) });
  const first = session();
  assert.equal(refusalOf(await changeSettings({ scope: "thread", target: first, changes: high }, menu({ whenBusy: "refuse" }, { lane: queued }))).code, "busy");
  assert.equal(queued.asked, 2);
  assert.deepEqual(threadRows(first.slug, "root"), {});

  // A turn that starts while the wait for what is queued resolves is seen by the synchronous read after it.
  const state = { active: false };
  const starting: SettingLane & { asked: number } = { ...lane(), asked: 0,
    work: () => ({ active: state.active ? [{ author: "U0SOMEBODY", kind: "turn" }] : [], clearing: false }),
    waiting: async () => { starting.asked += 1; if (starting.asked === 2) state.active = true; return { count: 0, authors: [] }; } };
  const second = session();
  assert.equal(refusalOf(await changeSettings({ scope: "thread", target: second, changes: high }, menu({ whenBusy: "refuse" }, { lane: starting }))).code, "busy");
  assert.deepEqual(threadRows(second.slug, "root"), {});
  assert.equal(fx.events("thread_setting_changed").some((row) => row.slug === first.slug || row.slug === second.slug), false);

  // An idle session: asked once when the change is prepared and once at the write.
  const idle = lane(), third = session();
  assert.equal((await changeSettings({ scope: "thread", target: third, changes: high }, menu({ whenBusy: "refuse" }, { lane: idle }))).ok, true);
  assert.equal(idle.asked, 2);
  assert.deepEqual(threadRows(third.slug, "root"), { effort: "high" });
});

test("a door that does not refuse while busy never asks the lane; one that does must hand it over", async () => {
  reset();
  const high = [{ key: RUNTIME_EFFORT, value: "high" }];
  for (const preserve of [{}, { whenBusy: "next-turn" as const }]) {
    const working = lane({ active: true }), at = session();
    assert.equal((await changeSettings({ scope: "thread", target: at, changes: high }, menu(preserve, { lane: working }))).ok, true);
    assert.equal(working.asked, 0);
    assert.deepEqual(threadRows(at.slug, "root"), { effort: "high" });
  }
  // Without the lane, requests waiting outside it cannot be seen: refusing on that would be a guess.
  await assert.rejects(changeSettings({ scope: "thread", target: session(), changes: high }, menu({ whenBusy: "refuse" })), TypeError);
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

test("keepWhatStillFits: the model while it belongs to the license, the effort by the caller's rule", () => {
  reset();
  const fits = effortBelongsToModel as (effort: string, engine: string, model: string) => boolean;
  // The facts the cases below stand on.
  assert.deepEqual([fits("none", "codex", "gpt-6-sol"), fits("none", "codex", "gpt-6.2-sol"), (effortBelongsToEngine as (effort: string, engine: string) => boolean)("none", "codex")], [true, false, true]);
  const keep = (rule: DoorPreserve["effortKeep"], held: { model: string; effort: string }, engine = "codex", previousEngine = "codex", modelChain: string[] = ["gpt-6-sol"]) =>
    keepWhatStillFits({ previousEngine, engine, held, modelChain, rule });

  // The model stays only while it belongs to the license that will run.
  assert.equal(keep("model", { model: "gpt-6.2-sol", effort: "" }).model, "gpt-6.2-sol");
  assert.equal(keep("model", { model: "gpt-6.2-sol", effort: "" }, "claude").model, "");

  // `model`: the effort fits the first model of the chain that belongs to the license.
  assert.deepEqual(keep("model", { model: "gpt-6.2-sol", effort: "none" }), { model: "gpt-6.2-sol", effort: "" });
  assert.deepEqual(keep("model", { model: "", effort: "none" }), { model: "", effort: "none" });
  assert.deepEqual(keep("model", { model: "", effort: "none" }, "codex", "codex", ["gpt-6.2-sol", "gpt-6-sol"]), { model: "", effort: "" });
  assert.deepEqual(keep("model", { model: "", effort: "none" }, "codex", "codex", ["sonnet", "gpt-6-sol"]), { model: "", effort: "none" });
  assert.deepEqual(keep(undefined, { model: "", effort: "none" }), { model: "", effort: "none" });
  // `model-if-same-licence`: as `model`, and dropped whenever the license changed, even when it would fit.
  assert.deepEqual(keep("model-if-same-licence", { model: "", effort: "high" }), { model: "", effort: "high" });
  assert.deepEqual(keep("model-if-same-licence", { model: "", effort: "high" }, "codex", "claude"), { model: "", effort: "" });
  assert.deepEqual(keep("model-if-same-licence", { model: "gpt-6.2-sol", effort: "none" }), { model: "gpt-6.2-sol", effort: "" });
  // `engine`: the harness's own list, whatever the model.
  assert.deepEqual(keep("engine", { model: "gpt-6.2-sol", effort: "none" }), { model: "gpt-6.2-sol", effort: "none" });
  assert.deepEqual(keep("engine", { model: "", effort: "none" }, "claude", "codex", ["sonnet"]), { model: "", effort: "" });
  // `replace`: nothing is kept; the caller supplies the new effort.
  assert.deepEqual(keep("replace", { model: "gpt-6-sol", effort: "high" }), { model: "gpt-6-sol", effort: "" });
});

// ── The moved helpers ─────────────────────────────────────────────────────────────────────────
test("the form helpers and the model shape moved without changing: the old modules re-export them", () => {
  reset();
  assert.deepEqual(Object.keys(legacy).sort(), ["RUNTIME_DEFAULT_VALUE", "RUNTIME_FIELDS", "nextRuntimeTriple", "runtimeSettingsPatch"]);
  for (const name of ["RUNTIME_DEFAULT_VALUE", "RUNTIME_FIELDS", "nextRuntimeTriple", "runtimeSettingsPatch"] as const) assert.equal((legacy as Loose)[name], runtime[name], name);
  assert.equal(runtime.RUNTIME_DEFAULT_VALUE, "__default__");
  assert.deepEqual([...runtime.RUNTIME_FIELDS], ["engine", "model", "effort"]);
  assert.ok(Object.isFrozen(runtime.RUNTIME_FIELDS));
  assert.deepEqual(runtime.nextRuntimeTriple({ engine: "codex", model: "gpt-6-sol", effort: "none" }, "model", "gpt-6.2-sol", "claude"), { engine: "codex", model: "gpt-6.2-sol", effort: "" });
  assert.deepEqual(runtime.nextRuntimeTriple({ engine: "codex", model: "gpt-6-sol", effort: "high" }, "engine", "__default__", "claude"), { engine: "", model: "", effort: "high" });
  assert.throws(() => runtime.nextRuntimeTriple({}, "speed", "fast", "claude"), /Unknown runtime control\./);
  assert.deepEqual(runtime.runtimeSettingsPatch({ engine: "codex", model: " gpt-6-sol ", effort: "__default__" }), { patch: { engine: "codex", model: "gpt-6-sol", effort: "" }, actualEngine: "codex" });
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
  const read = async (target: Loose, scope: "thread" | "channel") => Object.fromEntries((await describeSettings(target, menu(), { scope })).map((view) => [view.key, [view.value, view.effective, view.inheritedFrom, view.editable]]));
  // Nothing pinned: everything is the conversation's.
  assert.deepEqual(await read(at, "thread"), {
    [RUNTIME_HARNESS]: ["", "codex", "channel", true],
    [RUNTIME_LICENSE]: [[], ["codex"], "channel", true],
    [RUNTIME_MODEL]: ["", "gpt-6.2-sol", "channel", true],
    [RUNTIME_EFFORT]: ["", "max", "channel", true],
  });
  seed(at.slug, "root", { engine: work.id, model: "gpt-6-sol", effort: "", licensePool: [spare.id] });
  assert.deepEqual(await read(at, "thread"), {
    [RUNTIME_HARNESS]: ["codex", "codex", null, true],
    [RUNTIME_LICENSE]: [[work.id, spare.id], [work.id, spare.id], null, true],
    [RUNTIME_MODEL]: ["gpt-6-sol", "gpt-6-sol", null, true],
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
  // Every scope the target has, in one list; the options under a draft of the form.
  assert.deepEqual((await describeSettings({ ...channel, sessionKey: "root" }, menu())).map((view) => `${view.scope}:${view.key}`),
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
    { key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: [work.id, spare.id] }, { key: RUNTIME_MODEL, value: "gpt-6-sol" }, { key: RUNTIME_EFFORT, value: "none" },
  ] }, menu());
  const plan = await first;
  assert.ok(!("refusal" in plan));
  assert.deepEqual(plan.expected, { engine: "", licensePool: "", model: "", effort: "" });
  assert.equal(plan.readBack, `Change Harness from default to codex; License from default to ${work.id}, ${spare.id}; Model from default to gpt-6-sol; Effort from default to none.`);
  assert.deepEqual(threadRows(at.slug, "root"), {});
  assert.equal((await plan.commit()).ok, true);
  assert.deepEqual(threadRows(at.slug, "root"), { engine: work.id, license_pool: JSON.stringify([spare.id]), model: "gpt-6-sol", effort: "none" });

  // A form filled in before somebody else changed the session: with the pool it showed, the write is stale.
  const shown = { engine: work.id, licensePool: [spare.id], model: "gpt-6-sol", effort: "none" };
  seed(at.slug, "root", { engine: work.id, model: "gpt-6-sol", effort: "none", licensePool: "any" });
  const stale = refusalOf(await changeThread(at, [{ key: RUNTIME_MODEL, value: "gpt-6.2-sol" }], {}, { expected: shown }));
  // Said in the layer's own words: a door with a card of its own to reopen words it from the detail.
  assert.deepEqual([stale.code, stale.text, stale.detail], ["stale", "The settings of this session changed while you were choosing. Look at them again before applying your changes.", { kind: "stale" }]);
  assert.equal(threadRows(at.slug, "root").model, "gpt-6-sol");
  // The model alone, by the three rules a door may keep the effort by.
  const next = async (effortKeep: DoorPreserve["effortKeep"]) => {
    seed(at.slug, "root", { engine: work.id, model: "gpt-6-sol", effort: "none", licensePool: "" });
    assert.equal((await changeThread(at, [{ key: RUNTIME_MODEL, value: "gpt-6.2-sol" }], { effortKeep })).ok, true);
    return threadRows(at.slug, "root");
  };
  assert.deepEqual(await next("model"), { engine: work.id, model: "gpt-6.2-sol" });
  assert.deepEqual(await next("engine"), { engine: work.id, model: "gpt-6.2-sol", effort: "none" });
  assert.deepEqual(await next("replace"), { engine: work.id, model: "gpt-6.2-sol" });
  // An effort submitted beside the model is judged against the model that will run.
  seed(at.slug, "root", { engine: work.id, model: "gpt-6-sol", effort: "none", licensePool: "" });
  const unfit = refusalOf(await changeThread(at, [{ key: RUNTIME_MODEL, value: "gpt-6.2-sol" }, { key: RUNTIME_EFFORT, value: "none" }], { effortKeep: "replace" }));
  assert.deepEqual(unfit.detail, { kind: "effort-unknown", available: ["low", "medium", "high", "xhigh", "max", "ultra"] });
  assert.equal((await changeThread(at, [{ key: RUNTIME_MODEL, value: "gpt-6.2-sol" }, { key: RUNTIME_EFFORT, value: "none" }], { effortKeep: "replace", effortCheck: "listed" })).ok, true);
  assert.deepEqual(threadRows(at.slug, "root"), { engine: work.id, model: "gpt-6.2-sol", effort: "none" });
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
  const voice = doorOf("voice", person(PEOPLE.member), { source: "voice-call", preserve: { staleModelList: true } });
  const at = session();
  const audits = () => fx.events("thread_setting_changed").filter((row) => row.slug === at.slug).length;
  // No `expected` of the door's own: the gateway holds the plan until the person says yes.
  const plan = await prepareSettingsChange({ scope: "thread", target: at, changes: [{ key: RUNTIME_MODEL, value: "opus" }] }, voice);
  assert.ok(!("refusal" in plan));
  assert.equal(plan.readBack, "Change Harness from default to claude; License from default to claude; Model from default to opus.");
  assert.deepEqual(plan.expected, { engine: "", licensePool: "", model: "", effort: "" });
  // Another writer pins the session in between.
  const pinned = { engine: "codex", model: "gpt-6-sol", effort: "high" };
  seed(at.slug, "root", { ...pinned, licensePool: "" });
  const stale = refusalOf(await plan.commit());
  assert.deepEqual([stale.code, stale.detail, stale.text], ["stale", { kind: "stale" }, "The settings of this session changed while you were choosing. Look at them again before applying your changes."]);
  assert.deepEqual(threadRows(at.slug, "root"), pinned);
  assert.equal(audits(), 0);
  // The license pool is one of the rows a plan was decided on.
  const { work, spare } = severalLicenses();
  seed(at.slug, "root", { engine: work.id, model: "", effort: "", licensePool: "" });
  const pooled = await prepareSettingsChange({ scope: "thread", target: at, changes: [{ key: RUNTIME_MODEL, value: "gpt-6-sol" }] }, voice);
  assert.ok(!("refusal" in pooled));
  seed(at.slug, "root", { engine: work.id, model: "", effort: "", licensePool: [spare.id] });
  assert.equal(refusalOf(await pooled.commit()).code, "stale");
  assert.deepEqual(threadRows(at.slug, "root"), { engine: work.id, license_pool: JSON.stringify([spare.id]) });
  // Prepared again on what is stored now, it is what the read-back said.
  const again = await prepareSettingsChange({ scope: "thread", target: at, changes: [{ key: RUNTIME_MODEL, value: "gpt-6-sol" }] }, voice);
  assert.ok(!("refusal" in again));
  assert.equal(again.readBack, "Change Model from default to gpt-6-sol.");
  assert.equal((await again.commit()).ok, true);
  assert.deepEqual(threadRows(at.slug, "root"), { engine: work.id, license_pool: JSON.stringify([spare.id]), model: "gpt-6-sol" });
  assert.equal(audits(), 1);

  // An effort alone is one row beside whatever the others hold by then, as `/effort` always was.
  const effort = await prepareSettingsChange({ scope: "thread", target: at, changes: [{ key: RUNTIME_EFFORT, value: "high" }] }, voice);
  assert.ok(!("refusal" in effort));
  seed(at.slug, "root", { engine: spare.id, model: "gpt-6.2-sol", effort: "", licensePool: "" });
  assert.equal((await effort.commit()).ok, true);
  assert.deepEqual(threadRows(at.slug, "root"), { engine: spare.id, model: "gpt-6.2-sol", effort: "high" });

  // A conversation's default: the same rule on its record.
  reset();
  const channel = await fx.channel({ engine: "codex", model: "gpt-6-sol" });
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
  const onOld = await prepareSettingsChange({ scope: "channel", target: old, changes: [{ key: RUNTIME_MODEL, value: "gpt-6-sol" }] }, menu());
  assert.ok(!("refusal" in onOld));
  assert.deepEqual(onOld.expected, { engine: licenses.work.id, licensePool: [licenses.spare.id], model: "", effort: "" });
  assert.equal((await onOld.commit()).ok, true);
  const after = (await getChannelMeta(old.slug)) as Loose;
  assert.deepEqual([after.engine, after.licensePool, after.model], [licenses.work.id, [licenses.spare.id], "gpt-6-sol"]);
});

test("the checks a door kept from before the layer are named, not branched on", async () => {
  reset();
  // How a model name is checked: against the license that will run, or by its shape alone.
  const usage = refusalOf(await changeThread(session(), [{ key: RUNTIME_MODEL, value: "gpt-9-nova" }]));
  assert.deepEqual([usage.code, usage.detail], ["invalid", { kind: "model-usage" }]);
  assert.deepEqual(refusalOf(await changeThread(session(), [{ key: RUNTIME_MODEL, value: "gpt-9-nova" }], { modelCheck: "offered-and-shape" })).detail, { kind: "model-usage" });
  const anyShape = session();
  assert.equal((await changeThread(anyShape, [{ key: RUNTIME_MODEL, value: "gpt-9-nova" }], { modelCheck: "shape-any-licence" })).ok, true);
  assert.equal(threadRows(anyShape.slug, "root").model, "gpt-9-nova");
  for (const name of ["made-up-model", "two words"]) {
    assert.deepEqual(refusalOf(await changeThread(session(), [{ key: RUNTIME_MODEL, value: name }], { modelCheck: "shape-any-licence" })).detail, { kind: "model-usage" }, name);
  }

  // Whether the layer asks if the license can be selected, or the door already did.
  reset({ engineEnabled: { claude: true, codex: false } });
  const disabled = refusalOf(await changeThread(session(), [{ key: RUNTIME_HARNESS, value: "codex" }]));
  assert.deepEqual([disabled.code, disabled.detail], ["invalid", { kind: "worded", text: "Codex is disabled — enable it in Settings before selecting it." }]);
  assert.deepEqual(refusalOf(await changeThread(session(), [{ key: RUNTIME_HARNESS, value: "codex" }], { engineCheck: "door" })).detail, { kind: "harness-unlicensed", harness: "Codex" });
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
  const result = await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_MODEL, value: "gpt-6-sol" }] }, menu());
  assert.equal(result.ok, true);
  assert.deepEqual(result.ok && result.changed.map(({ key, from, to }) => [key, from, to]), [[RUNTIME_MODEL, "", "gpt-6-sol"]]);
  const after = (await getChannelMeta(at.slug)) as Loose;
  assert.deepEqual([after.engine || "", after.licensePool || "", after.model], ["", "", "gpt-6-sol"]);
  // A conversation with a license of its own keeps it, and the licenses it moves to.
  const own = await fx.channel();
  await patchChannelMeta(own.slug, { engine: licenses.spare.id, licensePool: [licenses.work.id] });
  const named = { ...own, meta: (await getChannelMeta(own.slug)) as Loose };
  assert.equal((await changeSettings({ scope: "channel", target: named, changes: [{ key: RUNTIME_MODEL, value: "gpt-6-sol" }] }, menu())).ok, true);
  const kept = (await getChannelMeta(own.slug)) as Loose;
  assert.deepEqual([kept.engine, kept.licensePool, kept.model], [licenses.spare.id, [licenses.work.id], "gpt-6-sol"]);
  // A session's rows are a pin: a model alone stores the license the session runs on beside it.
  const thread = { ...at, sessionKey: "root", meta: after };
  assert.equal((await changeThread(thread, [{ key: RUNTIME_MODEL, value: "gpt-6-sol" }])).ok, true);
  assert.equal(threadRows(thread.slug, "root").engine, licenses.work.id);
});
test("a conversation's default through a menu and the admin page; the doors that do not change it yet", async () => {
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
  const console_ = doorOf("admin", { accountId: "admin-ui", principal: "admin-console", trusted: true }, { preserve: { staleModelList: true } });
  assert.deepEqual(refusalOf(await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_EFFORT, value: "none" }] }, console_)).detail, { kind: "effort-unknown", available: ["low", "medium", "high", "xhigh", "max", "ultra"] });
  assert.equal((await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_HARNESS, value: "" }] }, console_)).ok, true);
  assert.deepEqual(await stored(), { engine: "", licensePool: "", model: "", effort: "" });
  assert.equal(audits().length, 2);

  // The admin page changes a conversation, not one session; the others do not change a conversation yet.
  const thread = refusalOf(await changeSettings({ scope: "thread", target: { ...at, sessionKey: "root" }, changes: [{ key: RUNTIME_EFFORT, value: "high" }] }, console_));
  assert.deepEqual([thread.code, thread.text], ["door", "the admin dashboard changes what a conversation runs on, not one session"]);
  for (const door of [doorOf("activity", person(PEOPLE.admin)), doorOf("voice", person(PEOPLE.admin)), doorOf("tool", person(PEOPLE.admin, { origin: "slack_foreground" }))]) {
    const refusal = refusalOf(await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_EFFORT, value: "high" }] }, door));
    assert.deepEqual([refusal.code, refusal.text], ["door", runtime.RUNTIME_CHANNEL_SCOPE_LATER], door.door);
    assert.deepEqual(await describeSettings(at, door, { scope: "channel" }), [], door.door);
  }
  assert.deepEqual(await stored(), { engine: "", licensePool: "", model: "", effort: "" });
  assert.deepEqual(threadRows(at.slug, "root"), {});
});

test("clearing a conversation's default judges the model and effort sent with it on the license it is handed to", async () => {
  // The gateway runs Claude Code; the conversation named Codex. One form clears that and names a
  // Claude model and effort: they belong to the license the conversation follows from then on.
  reset();
  const at = await fx.channel();
  await patchChannelMeta(at.slug, { engine: "codex", model: "gpt-6-sol", effort: "ultra" });
  const named = { ...at, meta: (await getChannelMeta(at.slug)) as Loose };
  const cleared = await changeSettings({ scope: "channel", target: named, changes: [{ key: RUNTIME_HARNESS, value: "" }, { key: RUNTIME_MODEL, value: "opus" }, { key: RUNTIME_EFFORT, value: "xhigh" }] }, menu());
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  const after = (await getChannelMeta(at.slug)) as Loose;
  assert.deepEqual([after.engine, after.licensePool, after.model, after.effort], ["", "", "opus", "xhigh"]);
  // A model of the license it is leaving is still refused, and nothing is written.
  await patchChannelMeta(at.slug, { engine: "codex", model: "", effort: "" });
  const again = { ...at, meta: (await getChannelMeta(at.slug)) as Loose };
  assert.deepEqual(refusalOf(await changeSettings({ scope: "channel", target: again, changes: [{ key: RUNTIME_HARNESS, value: "" }, { key: RUNTIME_MODEL, value: "gpt-6-sol" }] }, menu())).detail, { kind: "model-usage" });
  assert.equal(((await getChannelMeta(at.slug)) as Loose).engine, "codex");
});

test("a door that judged the effort itself has it stored as judged, at both levels; every other check still runs", async () => {
  // The default Codex model takes no "none"; the door judged it on the model that will run (a
  // direct message's template names it, which this layer's own check does not read).
  reset();
  saveSettings({ defaultCodexModel: "gpt-6.2-sol" });
  const judged = { effortCheck: "door" as const };
  const at = await fx.channel();
  await patchChannelMeta(at.slug, { engine: "codex", model: "", effort: "" });
  const named = { ...at, meta: (await getChannelMeta(at.slug)) as Loose };
  const none = [{ key: RUNTIME_MODEL, value: "" }, { key: RUNTIME_EFFORT, value: "none" }];
  assert.equal(refusalOf(await changeSettings({ scope: "channel", target: named, changes: none }, menu())).detail?.kind, "effort-unknown");
  assert.equal((await changeSettings({ scope: "channel", target: named, changes: none }, menu(judged))).ok, true);
  const after = (await getChannelMeta(at.slug)) as Loose;
  assert.deepEqual([after.engine, after.model, after.effort], ["codex", "", "none"]);
  // The model is still the layer's to refuse.
  const stored = { ...at, meta: after };
  assert.deepEqual(refusalOf(await changeSettings({ scope: "channel", target: stored, changes: [{ key: RUNTIME_MODEL, value: "opus" }, { key: RUNTIME_EFFORT, value: "none" }] }, menu(judged))).detail, { kind: "model-usage" });

  const thread = session({ engine: "codex", licensePool: "" });
  assert.equal(refusalOf(await changeThread(thread, [{ key: RUNTIME_EFFORT, value: "none" }])).detail?.kind, "effort-unknown");
  assert.equal((await changeThread(thread, [{ key: RUNTIME_EFFORT, value: "none" }], judged)).ok, true);
  assert.deepEqual(threadRows(thread.slug, "root"), { effort: "none" });
  reset();
});

test("a door that resolved the selection itself has it stored as handed over, at both levels; without it the same values are a pick", async () => {
  // The gateway runs an added license, then any other of the harness: a selection no pick names,
  // because "any" alone starts on the harness's own license.
  reset();
  const spare = signedInLicense("Spare");
  const resolved = { selection: "door" as const, engineCheck: "door" as const };
  const handed = [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: [spare.id, "any"] }];
  const thread = session();
  // As a pick, "any" is not a license to move to.
  assert.equal(refusalOf(await changeThread(thread, handed)).code, "invalid");
  assert.equal((await changeThread(thread, handed, resolved)).ok, true);
  assert.deepEqual(threadRows(thread.slug, "root"), { engine: spare.id, license_pool: "any" });
  const at = await fx.channel();
  const named = { ...at, meta: (await getChannelMeta(at.slug)) as Loose };
  assert.equal((await changeSettings({ scope: "channel", target: named, changes: handed }, menu(resolved))).ok, true);
  const after = (await getChannelMeta(at.slug)) as Loose;
  assert.deepEqual([after.engine, after.licensePool], [spare.id, "any"]);

  // "Any" beside the only license of a harness stays "any": a pick would store none.
  reset();
  const one = session();
  const any = [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: ["codex", "any"] }];
  assert.equal((await changeThread(one, [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: ["any"] }])).ok, true);
  assert.deepEqual(threadRows(one.slug, "root"), { engine: "codex" });
  assert.equal((await changeThread(one, any, resolved)).ok, true);
  assert.deepEqual(threadRows(one.slug, "root"), { engine: "codex", license_pool: "any" });

  // A selection the session already holds is written back as stored: a license that was since
  // removed stays in its list, and the license move recorded under the pin stays with it.
  const kept = session();
  seed(kept.slug, "root", { engine: "codex", licensePool: ["codex-lic-deadbeef"] });
  (getDb() as unknown as { prepare(sql: string): { run(...args: unknown[]): unknown } }).prepare("INSERT INTO thread_overrides(slug, thread_key, kind, value) VALUES(?, ?, 'selection_move', ?)").run(kept.slug, "root", "moved");
  const same = [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: ["codex", "codex-lic-deadbeef"] }, { key: RUNTIME_MODEL, value: "gpt-6.2-sol" }];
  const moved = await changeThread(kept, same, resolved);
  assert.deepEqual(moved.ok && moved.changed.map((outcome) => outcome.key), [RUNTIME_MODEL]);
  assert.deepEqual(threadRows(kept.slug, "root"), { engine: "codex", license_pool: '["codex-lic-deadbeef"]', model: "gpt-6.2-sol", selection_move: "moved" });

  // What is handed over must still be a license; no harness follows the level above, as ever.
  assert.equal(refusalOf(await changeThread(kept, [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: ["nothing-registered"] }], resolved)).code, "invalid");
  assert.equal((await changeThread(kept, [{ key: RUNTIME_HARNESS, value: "" }, { key: RUNTIME_MODEL, value: "" }], resolved)).ok, true);
  assert.deepEqual(threadRows(kept.slug, "root"), {});
});

test("an effort the door judged itself is stored in the letters it was handed over in", async () => {
  reset();
  const at = session({ engine: "codex", licensePool: "" });
  assert.equal((await changeThread(at, [{ key: RUNTIME_EFFORT, value: "HIGH" }])).ok, true);
  assert.deepEqual(threadRows(at.slug, "root"), { effort: "high" });
  assert.equal((await changeThread(at, [{ key: RUNTIME_EFFORT, value: "HIGH" }], { effortCheck: "door" })).ok, true);
  assert.deepEqual(threadRows(at.slug, "root"), { effort: "HIGH" });
});

test("clearing a conversation's default is checked against what it falls back to, not the license it leaves", async () => {
  reset();
  // The conversation named Codex with a Codex model; Codex was switched off since. Going back
  // to the default is how its people leave it, so the license being left must not refuse it.
  const at = await fx.channel({ engine: "codex", model: "gpt-6-sol", effort: "high" });
  reset({ engineEnabled: { claude: true, codex: false } });
  const stored = async () => { const meta = (await getChannelMeta(at.slug)) as Loose; return [meta.engine || "", meta.model || "", meta.effort || ""]; };
  // A model or an effort of the switched-off license is still refused: it would run nothing.
  assert.equal(refusalOf(await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_EFFORT, value: "low" }] }, menu())).text, "That engine is no longer enabled.");
  assert.deepEqual(await stored(), ["codex", "gpt-6-sol", "high"]);
  const cleared = await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_HARNESS, value: "" }] }, menu());
  assert.deepEqual(cleared.ok && cleared.changed.map(({ key, from, to }) => [key, from, to]), [
    [RUNTIME_HARNESS, "codex", ""], [RUNTIME_LICENSE, ["codex"], []], [RUNTIME_MODEL, "gpt-6-sol", ""],
  ]);
  // The model of the license it left goes with it; the effort the gateway's license knows stays.
  assert.deepEqual(await stored(), ["", "", "high"]);
});

test("what a door resolved itself is stored as it is, and only code can hand it over", async () => {
  const { work, spare } = severalLicenses();
  const { resolvedByDoor } = runtime;
  const own: DoorPreserve = { engineCheck: "door" };
  const pin = (slug: string) => threadRows(slug, "root");

  // Any license beside a license that is not the harness's first: the layer's own reading of
  // "any" is the harness's first license, the door's resolved selection keeps the one it named.
  const read = session();
  assert.equal((await changeThread(read, [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: ["any"] }])).ok, true);
  assert.deepEqual(pin(read.slug), { engine: "codex", license_pool: "any" });
  const kept = session();
  const stored = await changeThread(kept, [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: work.id, licensePool: "any" }) }], own);
  assert.deepEqual(stored.ok && stored.changed.map(({ key, from, to }) => [key, from, to]), [[RUNTIME_HARNESS, "", "codex"], [RUNTIME_LICENSE, [], ["any"]]]);
  assert.deepEqual(pin(kept.slug), { engine: work.id, license_pool: "any" });

  // A pool naming a license that cannot run right now: run time filters it, as it always did.
  saveSettings({ engineEnabled: { claude: true, codex: true, [work.id]: true, [spare.id]: false } });
  const gone = session();
  assert.equal(refusalOf(await changeThread(gone, [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: [work.id, spare.id] }])).text, "Every license in one selection must be a Codex license this conversation can use.");
  assert.equal((await changeThread(gone, [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: work.id, licensePool: [spare.id] }) }], own)).ok, true);
  assert.deepEqual(pin(gone.slug), { engine: work.id, license_pool: JSON.stringify([spare.id]) });
  // No license named: no pin, and the pool goes with it.
  assert.equal((await changeThread(gone, [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: "", licensePool: "any" }) }], own)).ok, true);
  assert.deepEqual(pin(gone.slug), {});

  // Exactly what is named is written. A model or an effort alone leaves the pin as it is, and
  // is not held against a pin that was switched off since (the layer's own reading refuses it).
  const off = session({ engine: "claude" });
  seed(off.slug, "root", { engine: spare.id, model: "gpt-6-sol", effort: "high", licensePool: "" });
  assert.equal((await changeThread(off, [{ key: RUNTIME_MODEL, value: "gpt-6.2-sol" }])).ok, false);
  assert.equal((await changeThread(off, [{ key: RUNTIME_MODEL, value: resolvedByDoor("gpt-6.2-sol") }], own)).ok, true);
  assert.equal((await changeThread(off, [{ key: RUNTIME_EFFORT, value: resolvedByDoor("") }], own)).ok, true);
  assert.deepEqual(pin(off.slug), { engine: spare.id, model: "gpt-6.2-sol" });
  // A selection named with nothing beside it keeps the model and effort that still fit, by the
  // door's own rule; named beside it, they are stored as named.
  const moved = session();
  seed(moved.slug, "root", { engine: "claude", model: "haiku", effort: "high", licensePool: "" });
  assert.equal((await changeThread(moved, [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: "codex" }) }], { ...own, effortKeep: "engine" })).ok, true);
  assert.deepEqual(pin(moved.slug), { engine: "codex", effort: "high" });
  assert.equal((await changeThread(moved, [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: "claude" }) }, { key: RUNTIME_MODEL, value: resolvedByDoor("haiku") }, { key: RUNTIME_EFFORT, value: resolvedByDoor("") }], own)).ok, true);
  assert.deepEqual(pin(moved.slug), { engine: "claude", model: "haiku" });

  // A conversation's default the same way.
  const at = await fx.channel();
  assert.equal((await changeSettings({ scope: "channel", target: at, changes: [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: work.id, licensePool: "any" }) }, { key: RUNTIME_EFFORT, value: resolvedByDoor("low") }] }, menu(own))).ok, true);
  const meta = (await getChannelMeta(at.slug)) as Loose;
  assert.deepEqual([meta.engine, meta.licensePool, meta.model || "", meta.effort], [work.id, "any", "", "low"]);

  // The door that did not check the license itself still gets the layer's check of it.
  const unchecked = session();
  assert.match(refusalOf(await changeThread(unchecked, [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: spare.id }) }])).text, /is disabled/);
  assert.equal((await changeThread(unchecked, [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: spare.id }) }], own)).ok, true);
  // Who may change it is still the layer's: the door's admission is asked, and a refusal stores nothing.
  const refusing = menu(own, { admission: async () => { throw new Error("Not in this conversation."); } });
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
    [{ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine: work.id }) }, { key: RUNTIME_MODEL, value: "gpt-6-sol" }],
    [{ key: RUNTIME_LICENSE, value: resolvedByDoor("codex") }],
    [{ key: RUNTIME_MODEL, value: resolvedByDoor({ engine: "codex" }) }],
  ] as SettingChange[][]) {
    assert.equal(refusalOf(await changeThread(forged, changes, own)).code, "invalid", JSON.stringify(changes));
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
  assert.deepEqual(await type("effort", "no-such-effort"), { kind: "effort-unknown", asked: 1, rows: [] });
  assert.deepEqual(await type("model", "sonnet"), { kind: "model-usage", asked: 1, rows: [] });
  assert.deepEqual(await type("license", "Nobody"), { kind: "license-unknown", asked: 1, rows: [] });
  assert.deepEqual(await type("effort", "high", { active: true }), { kind: "runtime-busy", asked: 1, rows: [] });
  assert.deepEqual(threadRows(at.slug, "root"), {});

  // Each change: one row, naming the door, the source, the account and what moved.
  assert.deepEqual(await type("effort", "high"), { kind: "effort-saved", asked: 2, rows: [row([{ key: RUNTIME_EFFORT, from: "", to: "high" }])] });
  assert.deepEqual(await type("license", "Work, Spare"), { kind: "license-saved", asked: 2, rows: [row([
    { key: RUNTIME_HARNESS, from: "", to: "codex" }, { key: RUNTIME_LICENSE, from: [], to: [work.id, spare.id] },
  ])] });
  assert.deepEqual(await type("model", "gpt-6.2-sol"), { kind: "model-saved", asked: 2, rows: [row([{ key: RUNTIME_MODEL, from: "", to: "gpt-6.2-sol" }])] });
  assert.deepEqual(await type("model", "claude"), { kind: "model-saved", asked: 2, rows: [row([
    { key: RUNTIME_HARNESS, from: "codex", to: "claude" }, { key: RUNTIME_LICENSE, from: [work.id, spare.id], to: ["claude"] },
    { key: RUNTIME_MODEL, from: "gpt-6.2-sol", to: "" }, { key: RUNTIME_EFFORT, from: "high", to: "" },
  ])] });
  assert.deepEqual(await type("license", "default"), { kind: "license-saved", asked: 2, rows: [row([{ key: RUNTIME_HARNESS, from: "claude", to: "" }, { key: RUNTIME_LICENSE, from: ["claude"], to: [] }])] });
  // Saved again with nothing to change: answered as saved, as before, and no row.
  assert.deepEqual(await type("license", "default"), { kind: "license-saved", asked: 2, rows: [] });
  assert.deepEqual(threadRows(at.slug, "root"), {});
  assert.equal(audits().length, 5);
});
