// Where the engine, model and effort of one attempt come from, as every attempt's runtime note
// says it (`set_by`, src/gateway/runtime-provenance.ts + runtime-identity.ts). What this file holds:
//   1. each thread state the note must get right: everything inherited, a thread's own model, a
//      session kept on the harness it started on after its pin was cleared (never "conversation"),
//      no model at any level, an effort kept because it still fits, a takeover or license move, a
//      per-run override and a skill's model;
//   2. for the same thread in each of those states, the note's provenance IS what the settings
//      layer's read (`list_settings`) reports, so the two cannot drift;
//   3. the note's words: the facts carry `set_by`, the instruction says to use them, and only a
//      note without them sends the question to list_settings.
// The spawned prompt of a real turn is pinned in test/runtime-identity-preamble.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { saveSettings } = await import("../src/config/settings.js");
const { getChannelMeta } = await import("../src/config/store.js");
const { saveSession } = await import("../src/gateway/sessions.js");
const { setThreadEffort, setThreadEngine, setThreadModel } = await import("../src/gateway/thread-engine.js");
const { changeSettings, describeSettings } = await import("../src/gateway/settings/service.ts");
const { RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL, readThreadRuntime } = await import("../src/gateway/settings/runtime.ts");
const { attemptSources, turnRuntimeFacts } = await import("../src/gateway/runtime-provenance.ts");
const { runtimeIdentityPreamble } = await import("../src/gateway/runtime-identity.ts");
const fx = await import("./fixtures/settings-fixture.ts");

type Loose = Record<string, unknown>;
type Facts = Awaited<ReturnType<typeof turnRuntimeFacts>>;
const mint = saveSession as unknown as (slug: string, key: string, id: string, engine: string) => Promise<unknown>;
const reset = (extra: Loose = {}) => saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true,
  defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol", defaultClaudeEffort: "", defaultCodexEffort: "", ...extra });
const KEY = "1700000000.000100";
const member = () => fx.doorOf("menu", fx.person(fx.PEOPLE.member));
test.before(async () => { await fx.seedPeople(); });

/** A stored conversation with these runtime defaults, and the thread under it. */
async function conversation(meta: Loose = {}): Promise<{ channelId: string; slug: string; sessionKey: string }> {
  const at = await fx.channel(meta);
  return { ...at, sessionKey: KEY };
}

/** The facts a turn on this thread gathers, running what the layer says the thread runs (unless told otherwise). */
async function factsOf(at: { slug: string; sessionKey: string }, turn: Partial<Record<"engine" | "model" | "effort", string>> = {}, extra: Partial<Parameters<typeof turnRuntimeFacts>[0]> = {}): Promise<Facts> {
  const stored = await getChannelMeta(at.slug) as Loose;
  const layer = await readThreadRuntime(at.slug, at.sessionKey, stored);
  return turnRuntimeFacts({
    slug: at.slug, sessionKey: at.sessionKey, stored, meta: stored, overrides: null,
    engine: turn.engine ?? layer.engine.effective, model: turn.model ?? layer.model.effective, effort: turn.effort ?? layer.effort.effective,
    skillModel: "", gatewayDefault: { model: "", effort: "" }, ...extra,
  });
}
const ownAttempt = (facts: Facts) => attemptSources(facts, facts.turn);

// The vocabulary, from the layer's `inheritedFrom`: the one translation the note applies.
const SAID: Record<string, string> = { null: "thread", channel: "conversation", template: "conversation template", session: "session" };
const said = (inheritedFrom: string | null, value: string, gatewayDefault: string): string =>
  (inheritedFrom === "gateway" ? (value && value === gatewayDefault ? "gateway default" : "harness default") : SAID[String(inheritedFrom)]);

/**
 * The equality the note rests on: what `list_settings` reads for this thread (the layer's
 * describeSettings at thread scope, on the stored record) is the note's layer read, and an
 * attempt that runs exactly that is told exactly that.
 */
async function assertNoteMatchesListSettings(at: { channelId: string; slug: string; sessionKey: string }, facts: Facts, where: string): Promise<void> {
  const views = Object.fromEntries((await describeSettings({ channelId: at.channelId, slug: at.slug, sessionKey: at.sessionKey }, member(), { scope: "thread", group: "runtime" }))
    .map((view) => [view.key, view]));
  const layer = facts.layer!;
  assert.deepEqual([layer.harness.effective, layer.harness.inheritedFrom], [views[RUNTIME_HARNESS].effective, views[RUNTIME_HARNESS].inheritedFrom], `${where}: harness`);
  assert.equal(layer.engine.inheritedFrom, views[RUNTIME_LICENSE]?.inheritedFrom ?? layer.harness.inheritedFrom, `${where}: license`);
  for (const [key, setting] of [["model", RUNTIME_MODEL], ["effort", RUNTIME_EFFORT]] as const) {
    assert.deepEqual([layer[key].effective, layer[key].inheritedFrom], [views[setting].effective, views[setting].inheritedFrom], `${where}: ${key}`);
  }
  const sources = ownAttempt(facts)!;
  // The engine is a license: the license setting's provenance where the read lists it, else the harness's (one license each).
  const engineFrom = (views[RUNTIME_LICENSE] ?? views[RUNTIME_HARNESS]).inheritedFrom;
  assert.equal(sources.engine, engineFrom === "gateway" ? "gateway default" : SAID[String(engineFrom)], `${where}: engine said`);
  assert.equal(sources.model, said(views[RUNTIME_MODEL].inheritedFrom, String(views[RUNTIME_MODEL].effective), facts.gatewayDefault.model), `${where}: model said`);
  assert.equal(sources.effort, said(views[RUNTIME_EFFORT].inheritedFrom, String(views[RUNTIME_EFFORT].effective), facts.gatewayDefault.effort), `${where}: effort said`);
}

test("a thread that inherits everything says the conversation's, and the gateway's where the conversation names nothing", async () => {
  reset();
  const at = await conversation({ engine: "claude", model: "opus", effort: "high" });
  const facts = await factsOf(at);
  assert.deepEqual(ownAttempt(facts), { engine: "conversation", model: "conversation", effort: "conversation" });
  await assertNoteMatchesListSettings(at, facts, "inherits the conversation");

  const plain = await conversation({ engine: "", model: "", effort: "" });
  const plainFacts = await factsOf(plain, {}, { gatewayDefault: { model: "sonnet", effort: "" } });
  assert.deepEqual(ownAttempt(plainFacts), { engine: "gateway default", model: "gateway default", effort: "harness default" });
  await assertNoteMatchesListSettings(plain, plainFacts, "inherits the gateway");
});

test("a thread's own model is the thread's; what it did not pin stays inherited", async () => {
  reset();
  const at = await conversation({ engine: "claude", model: "opus", effort: "high" });
  await setThreadModel(at.slug, at.sessionKey, "sonnet");
  const facts = await factsOf(at);
  assert.deepEqual(ownAttempt(facts), { engine: "conversation", model: "thread", effort: "conversation" });
  await assertNoteMatchesListSettings(at, facts, "own model");
});

test("a thread whose pin was cleared keeps the harness its session started on: said as the session's, never the conversation's", async () => {
  reset();
  const at = await conversation({ engine: "claude", model: "opus", effort: "high" });
  await mint(at.slug, at.sessionKey, "session-started-on-codex", "codex");
  await setThreadEngine(at.slug, at.sessionKey, "codex");
  await setThreadEngine(at.slug, at.sessionKey, "");
  const facts = await factsOf(at, {}, { gatewayDefault: { model: "gpt-6-sol", effort: "" } });
  assert.equal(facts.layer!.engine.effective, "codex");
  const sources = ownAttempt(facts)!;
  assert.equal(sources.engine, "session");
  assert.notEqual(sources.engine, "conversation");
  // The conversation's model belongs to the other harness: Codex runs the gateway's default.
  assert.equal(sources.model, "gateway default");
  await assertNoteMatchesListSettings(at, facts, "session kept");
});

test("no model at any level is the harness's own default, said so with a null model", async () => {
  reset({ defaultCodexModel: "" });
  const at = await conversation({ engine: "codex", model: "", effort: "" });
  const facts = await factsOf(at);
  assert.equal(facts.turn.model, "");
  assert.deepEqual(ownAttempt(facts), { engine: "conversation", model: "harness default", effort: "harness default" });
  await assertNoteMatchesListSettings(at, facts, "no model");
  const note = runtimeIdentityPreamble({ engine: "codex", model: "", effort: "", fresh: true, setBy: ownAttempt(facts) });
  assert.match(note, /"configured_model":null,"configured_effort":null,"session":"fresh","set_by":\{"engine":"conversation","model":"harness default","effort":"harness default"\}\}/);
});

test("an effort kept because it still fits the new model stays the thread's own", async () => {
  reset();
  const at = await conversation({ engine: "claude", model: "opus", effort: "medium" });
  await setThreadModel(at.slug, at.sessionKey, "opus");
  await setThreadEffort(at.slug, at.sessionKey, "high");
  const changed = await changeSettings({ scope: "thread", target: { channelId: at.channelId, slug: at.slug, sessionKey: at.sessionKey }, changes: [{ key: RUNTIME_MODEL, value: "sonnet" }] }, member());
  assert.ok(changed.ok, JSON.stringify(changed));
  assert.equal(fx.threadRows(at.slug, at.sessionKey).effort, "high", "the writer kept the effort");
  const facts = await factsOf(at);
  assert.deepEqual([facts.turn.model, facts.turn.effort], ["sonnet", "high"]);
  // A model chosen for a thread is stored with the license it belongs to: the thread's own too.
  assert.equal(fx.threadRows(at.slug, at.sessionKey).engine, "claude");
  assert.deepEqual(ownAttempt(facts), { engine: "thread", model: "thread", effort: "thread" });
  await assertNoteMatchesListSettings(at, facts, "kept effort");
});

test("a takeover or a license move runs on no setting's engine; what moved with it is failover too", async () => {
  reset();
  const at = await conversation({ engine: "claude", model: "opus", effort: "high" });
  const facts = await factsOf(at);
  // The other harness takes the turn over: engine, model and effort all moved.
  assert.deepEqual(attemptSources(facts, { engine: "codex", model: "gpt-6-sol", effort: "medium" }), { engine: "failover", model: "failover", effort: "failover" });
  // Another license of the same harness serving the same model and effort: only the engine moved.
  assert.deepEqual(attemptSources(facts, { engine: "claude-lic-0000abcd", model: "opus", effort: "high" }), { engine: "failover", model: "conversation", effort: "conversation" });
  // A recovery retry of the turn's own license on a model no setting names.
  assert.deepEqual(attemptSources(facts, { engine: "claude", model: "haiku", effort: "high" }), { engine: "conversation", model: "failover", effort: "conversation" });
});

test("a per-run override is this run's, and a skill's preferred model is the skill's", async () => {
  reset();
  const at = await conversation({ engine: "claude", model: "opus", effort: "high" });
  const overridden = await factsOf(at, { model: "sonnet", effort: "low" }, { overrides: { model: "sonnet", effort: "low" } });
  assert.deepEqual(ownAttempt(overridden), { engine: "conversation", model: "this run", effort: "this run" });

  // The skill's model the turn started on (stored earlier), and the continuation a skill asked for mid-turn.
  const skilled = await factsOf(at, { model: "sonnet" }, { skillModel: "sonnet" });
  assert.deepEqual(ownAttempt(skilled), { engine: "conversation", model: "skill", effort: "conversation" });
  const facts = await factsOf(at);
  assert.equal(attemptSources(facts, { engine: "claude", model: "haiku", effort: "high", modelBy: "skill" })!.model, "skill");
});

test("a turn whose read failed carries no set_by, and its note sends the question to list_settings", async () => {
  assert.equal(attemptSources(null, { engine: "claude", model: "opus", effort: "high" }), null);
  const without = runtimeIdentityPreamble({ engine: "claude", model: "opus", effort: "high", fresh: false });
  assert.doesNotMatch(without, /set_by/);
  assert.match(without, /Whether a value is this thread's own or inherited \(conversation, gateway default\): call list_settings\. /);

  const withSources = runtimeIdentityPreamble({ engine: "claude", model: "opus", effort: "high", fresh: false, setBy: { engine: "session", model: "thread", effort: "conversation" } });
  assert.match(withSources, /^\[Gateway runtime for THIS attempt: \{"engine":"claude","configured_model":"opus","configured_effort":"high","session":"resumed","set_by":\{"engine":"session","model":"thread","effort":"conversation"\}\}\n/);
  assert.match(withSources, /session = kept because this thread's engine session started on it \(not from the conversation or the gateway default\)/);
  assert.match(withSources, /Asked what this thread runs on, say for each value whether it is this thread's own or inherited and from where, from set_by; list_settings is only for the full list or for changing something\./);
  assert.doesNotMatch(withSources, /call list_settings/);
  // Two lines more than the facts alone, at most: the note rides every attempt.
  assert.ok(withSources.length - without.length < 700, `${withSources.length - without.length} characters added`);
});
