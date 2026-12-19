// Where the engine, model and effort of one attempt come from, as every attempt's runtime note
// says it (`set_by`, src/gateway/runtime-provenance.ts + runtime-identity.ts). What this file holds:
//   1. each thread state the note must get right: everything inherited, a thread's own model, a
//      session kept on the harness it started on after its pin was cleared (never "conversation"),
//      no model at any level, an effort kept because it still fits, a takeover or license move, a
//      per-run override and a skill's model;
//   2. for the same thread in each of those states, the note's provenance IS what the settings
//      layer's read (`list_settings`) reports, so the two cannot drift;
//   3. the note's words: the facts carry `set_by`, the instruction says to use them, and only a
//      note without them sends the question to list_settings;
//   4. the same origins said once more as one plain sentence generated from `set_by`: the origin
//      that differs said first, "all three" when they agree, and for a session kept on the harness
//      it started on, what a new session here would start on (the layer's own answer, the one
//      change_setting words after a reset), with no extra words when nothing differs.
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
const { attemptSources, newSessionStart, turnRuntimeFacts } = await import("../src/gateway/runtime-provenance.ts");
const { originsSentence, runtimeIdentityPreamble } = await import("../src/gateway/runtime-identity.ts");
const fx = await import("./fixtures/settings-fixture.ts");

type Loose = Record<string, unknown>;
type Facts = Awaited<ReturnType<typeof turnRuntimeFacts>>;
const mint = saveSession as unknown as (slug: string, key: string, id: string, engine: string) => Promise<unknown>;
const reset = (extra: Loose = {}) => saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true,
  defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6.1-terra", defaultClaudeEffort: "", defaultCodexEffort: "", ...extra });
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
  const facts = await factsOf(at, {}, { gatewayDefault: { model: "gpt-6.1-terra", effort: "" } });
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
  assert.deepEqual(attemptSources(facts, { engine: "codex", model: "gpt-6.1-terra", effort: "medium" }), { engine: "failover", model: "failover", effort: "failover" });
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

test("queued shortcuts: a task that named no effort runs below the thread's pin and is said so, never failover", async () => {
  // MODEL-SHORTCUT-EFFORT-01: `:sonet :low X`, `:sonet Y`, `:sonet :high Z` queued behind a busy
  // turn. Each message pins the thread when it is ADMITTED (src/slack/turn/runtime-selection.ts),
  // so by the time any of the three runs the thread's rows hold the last one's: effort high. Each
  // runs on its own selection (the per-run overrides); Y's empty effort skips the thread's pin.
  reset({ defaultClaudeEffort: "low" });
  const gatewayDefault = { model: "sonnet", effort: "low" };
  const at = await conversation({ engine: "claude", model: "", effort: "" });
  for (const effort of ["low", "", "high"]) {
    await setThreadEngine(at.slug, at.sessionKey, "claude");
    await setThreadModel(at.slug, at.sessionKey, "sonnet");
    await setThreadEffort(at.slug, at.sessionKey, effort);
  }
  assert.equal(fx.threadRows(at.slug, at.sessionKey).effort, "high", "the queue leaves the last task's pin");
  const task = (effort: string, ran: string) => factsOf(at, { engine: "claude", model: "sonnet", effort: ran },
    { overrides: { engine: "claude", model: "sonnet", effort }, gatewayDefault });
  assert.deepEqual(ownAttempt(await task("low", "low")), { engine: "this run", model: "this run", effort: "this run" });
  // Y ran on the gateway's default effort, as its own selection resolved it.
  assert.deepEqual(ownAttempt(await task("", "low")), { engine: "this run", model: "this run", effort: "gateway default" });
  assert.deepEqual(ownAttempt(await task("high", "high")), { engine: "this run", model: "this run", effort: "this run" });
  // With no gateway default either, the harness's own default.
  const harnessDefault = await factsOf(at, { engine: "claude", model: "sonnet", effort: "medium" },
    { overrides: { engine: "claude", model: "sonnet", effort: "" }, gatewayDefault: { model: "sonnet", effort: "" } });
  assert.equal(ownAttempt(harnessDefault)!.effort, "harness default");
  // The conversation's own effort, where it names one.
  const named = await conversation({ engine: "claude", model: "", effort: "medium" });
  await setThreadEffort(named.slug, named.sessionKey, "high");
  const fromConversation = await factsOf(named, { engine: "claude", model: "sonnet", effort: "medium" },
    { overrides: { engine: "claude", model: "sonnet", effort: "" }, gatewayDefault });
  assert.equal(ownAttempt(fromConversation)!.effort, "conversation");
  // A recovery that moved the effort is still the gateway's own choice.
  const yFacts = await task("", "low");
  assert.equal(attemptSources(yFacts, { engine: "claude", model: "sonnet", effort: "medium" })!.effort, "failover");
});

test("a turn whose read failed carries no set_by, and its note sends the question to list_settings", async () => {
  assert.equal(attemptSources(null, { engine: "claude", model: "opus", effort: "high" }), null);
  const without = runtimeIdentityPreamble({ engine: "claude", model: "opus", effort: "high", fresh: false });
  assert.doesNotMatch(without, /set_by/);
  assert.match(without, /Whether a value is this thread's own or inherited \(conversation, gateway default\): call list_settings\. /);

  const withSources = runtimeIdentityPreamble({ engine: "claude", model: "opus", effort: "high", fresh: false, setBy: { engine: "session", model: "thread", effort: "conversation" } });
  assert.match(withSources, /^\[Gateway runtime for THIS attempt: \{"engine":"claude","configured_model":"opus","configured_effort":"high","session":"resumed","set_by":\{"engine":"session","model":"thread","effort":"conversation"\}\}\n/);
  assert.match(withSources, /session = kept because this thread's engine session started on it, not from the conversation or the gateway default/);
  assert.match(withSources, /Asked what this thread runs on, say for each value whether it is this thread's own or inherited and from where, as that sentence says; list_settings is only for the full list or for changing something\./);
  assert.doesNotMatch(withSources, /call list_settings/);
  // Two lines more than the facts alone, at most: the note rides every attempt.
  assert.ok(withSources.length - without.length < 700, `${withSources.length - without.length} characters added`);
});

// ── The origins in one sentence ─────────────────────────────────────────────────────────────────
const SENTENCE = /\n(Where each comes from: [^\n]*?\.) Use these current facts/;
const sentenceOf = (note: string): string => (note.match(SENTENCE) ?? [])[1] ?? "";

test("one origin that differs is said first, apart from the two that agree", () => {
  // AGENT-SETTINGS-01's live shape: the conversation sets the harness, the gateway the rest.
  const note = runtimeIdentityPreamble({ engine: "codex", model: "gpt-6.1-terra", effort: "high", fresh: false, setBy: { engine: "conversation", model: "gateway default", effort: "gateway default" } });
  assert.equal(sentenceOf(note), "Where each comes from: the harness (codex) is this conversation's own setting; the model and the effort are the gateway default.");
  // The JSON facts stay as they were.
  assert.match(note, /"set_by":\{"engine":"conversation","model":"gateway default","effort":"gateway default"\}\}\n/);
  // The differing one first even when it is not the harness.
  assert.equal(originsSentence("claude", { engine: "conversation", model: "conversation", effort: "thread" }),
    "Where each comes from: the effort is this thread's own setting; the harness (claude) and the model are this conversation's own settings.");
});

test("all three from one place are said as all three", () => {
  assert.equal(originsSentence("claude", { engine: "conversation", model: "conversation", effort: "conversation" }), "Where each comes from: all three are this conversation's own settings.");
  assert.equal(originsSentence("codex", { engine: "failover", model: "failover", effort: "failover" }), "Where each comes from: all three are chosen by the gateway's recovery (no setting names it).");
});

test("three different origins are each said once, in the facts' order", () => {
  assert.equal(originsSentence("claude", { engine: "thread", model: "skill", effort: "this run" }),
    "Where each comes from: the harness (claude) is this thread's own setting; the model is a skill's preferred model; the effort is set for this run only.");
});

test("a session kept on the harness it started on names what a new session here would start on, from the reader change_setting uses", async () => {
  reset();
  const at = await conversation({ engine: "claude", model: "", effort: "" });
  await mint(at.slug, at.sessionKey, "session-kept-on-codex", "codex");
  await setThreadEngine(at.slug, at.sessionKey, "codex");
  // The person clears the thread's own harness (THREAD-RESET-READBACK-01 step 2).
  const cleared = await changeSettings({ scope: "thread", target: { channelId: at.channelId, slug: at.slug, sessionKey: at.sessionKey }, changes: [{ key: RUNTIME_HARNESS, value: "" }] }, member());
  assert.ok(cleared.ok, JSON.stringify(cleared));
  const facts = await factsOf(at, {}, { gatewayDefault: { model: "gpt-6.1-terra", effort: "" } });
  const sources = ownAttempt(facts)!;
  assert.equal(sources.engine, "session");
  const keeps = newSessionStart(facts, sources);
  assert.deepEqual(keeps, { kept: "codex", startsOn: "claude", from: "channel" });
  const note = runtimeIdentityPreamble({ engine: facts.turn.engine, model: facts.turn.model, effort: facts.turn.effort, fresh: false, setBy: sources, keeps });
  assert.match(sentenceOf(note), /^Where each comes from: the harness \(codex\) is kept from this session's start, and a new session here would start on claude \(the conversation's default\); /);
  // The same default the reset's answer names (one reader, settings/runtime.ts sessionKeeps)...
  assert.ok(cleared.notes.some((line) => line.includes(`not on the conversation’s default (${keeps!.startsOn})`)), JSON.stringify(cleared.notes));
  // ...and the one list_settings reports beside the kept harness.
  const views = Object.fromEntries((await describeSettings({ channelId: at.channelId, slug: at.slug, sessionKey: at.sessionKey }, member(), { scope: "thread", group: "runtime" })).map((view) => [view.key, view]));
  assert.deepEqual(views[RUNTIME_HARNESS].levelDefault, { effective: keeps!.startsOn, from: keeps!.from });
  await assertNoteMatchesListSettings(at, facts, "session kept, new session named");
});

test("a session that runs what a new session would start on gets no extra words", async () => {
  reset();
  const at = await conversation({ engine: "claude", model: "opus", effort: "high" });
  await mint(at.slug, at.sessionKey, "session-on-claude", "claude");
  await setThreadEngine(at.slug, at.sessionKey, "claude");
  await setThreadEngine(at.slug, at.sessionKey, "");
  const facts = await factsOf(at);
  const sources = ownAttempt(facts)!;
  assert.equal(sources.engine, "conversation");
  assert.equal(facts.layer!.keeps, null);
  assert.equal(newSessionStart(facts, sources), null);
  const note = runtimeIdentityPreamble({ engine: "claude", model: "opus", effort: "high", fresh: false, setBy: sources, keeps: newSessionStart(facts, sources) });
  assert.equal(sentenceOf(note), "Where each comes from: all three are this conversation's own settings.");
  assert.doesNotMatch(note, /new session here/);
  await assertNoteMatchesListSettings(at, facts, "session on the default");
});
