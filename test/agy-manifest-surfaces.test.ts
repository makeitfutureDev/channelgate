// Where the Antigravity harness appears once an administrator added a license of it, and how each
// door that can name the harness resolves `agy` — the template's own id — to that license: the
// harness pickers, the `agy` directive, an approved-harness entry `harness:agy`, the run API's
// `harness: "agy"`, a fork's inherited selection, and the background-agent and schedule turns. With
// no license each door refuses with the template's remedy instead of starting anything.
//
// The license is a test-only adapter registered the way license-adapters.js registers an added
// record (the template's facts plus `license`); its runner records the turn instead of starting the
// CLI, so this file needs neither the image nor a sign-in.
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

const scratch = ensureTestEnv() as string;
const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.CG_WORKSPACE_DIR = path.join(scratch, "agy-surfaces-workspaces");

type Row = Record<string, any>;
const registry = await import("../src/engines/registry.js");
const { saveSettings } = await import("../src/config/settings.js");
const { setUser, upsertChannelEntry, saveChannelMeta, patchChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { harnessChoices } = await import("../src/slack/license-controls.js");
const approved = await import("../src/gateway/approved-harnesses.js");
// approved-harnesses.js is unchecked JavaScript: its parameters are inferred from their defaults.
const approvedHarnessOptions = approved.approvedHarnessOptions as (meta?: Row | null) => Row[];
const resolveApprovedHarnessEntry = approved.resolveApprovedHarnessEntry as (entry: string, options?: Row[]) => string;
const { isChannelEngineApproved, normalizeApprovedEngines } = await import("../src/gateway/channel-engines.js");
const { harnessSelection } = await import("../src/gateway/license-pool.js");
const { parseEngineDirective, applyEngineDirective } = await import("../src/gateway/engine-directive.ts");
const { assertEngineSelectable } = await import("../src/engines/selection.js");
const { resolveForkSettings } = await import("../src/gateway/fork-settings.ts");
const { startApiRun, getApiJob } = await import("../src/gateway/api-runs.js");
const { runMessage, resetEngineCooldowns, setRuntimeResolver } = await import("../src/gateway/run.js");
const { createFakeRuntimeBackend, fakeTarget } = await import("./runtime-fake.js");
const { runtimeSwitchHint } = await import("../src/gateway/runtime-switch-hint.ts");

const LICENSE = "agy-api-0123abcd";
const REMEDY = "Antigravity runs through an added license. An organization admin adds one on the gateway's Licenses page, then picks Antigravity again.";
const agy = registry.adapterFor("agy") as Row;
const ran: Row[] = [];
const dynamicBefore = registry.ENGINE_IDS.filter((id: string) => !registry.engineRegistry.isBuiltin(id)).map((id: string) => registry.adapterFor(id));
const withLicense = (fail: ((engine: string) => Error) | null = null) => registry.engineRegistry.setDynamic([...dynamicBefore, {
  ...agy, id: LICENSE, label: "Surfaces Gemini key",
  license: Object.freeze({ kind: "agy-api", kindLabel: "Gemini API key or model gateway", type: "api", typeLabel: "API", channelId: "" }),
  async run(ctx: Row) {
    ran.push({ engine: this.id, origin: ctx.origin, model: ctx.runtime?.model || "", runHome: Boolean(ctx.runtime?.runHome) });
    if (fail) throw fail(this.id);
    const id = ctx.session?.id || "11111111-2222-4333-8444-555555555555";
    ctx.runtime?.onSessionResolved?.(id);
    return { content: "ok from Antigravity", sessionId: id, usage: {}, costUSD: 0 };
  },
}]);
const withoutLicense = () => registry.engineRegistry.setDynamic(dynamicBefore);
test.after(() => { withoutLicense(); (setRuntimeResolver as (fn: unknown) => void)(null); });

const backend = createFakeRuntimeBackend();
(setRuntimeResolver as (fn: unknown) => void)((slug: string, meta: Row, options: Row) => fakeTarget(backend, slug, meta, options));

const ENABLED = { claude: true, codex: true, [LICENSE]: true };
let counter = 0;
async function channel(meta: Row = {}) {
  counter += 1;
  testLicenseEnv({ tier: "enterprise", limits: { conversations: null, messagesPerConversationPerMonth: null } });
  saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineFallback: false, engineEnabled: ENABLED, memoryReviewEvery: 0, composioMode: "personal" });
  resetEngineCooldowns();
  const user = `U_AGY_SURF_${counter}`;
  const channelId = `C_AGY_SURF_${counter}`;
  await setUser(user, { name: `Surfaces ${counter}`, approved: true, isAdmin: true });
  const entry = await upsertChannelEntry(channelId, { name: `agy-surfaces-${counter}`, type: "channel" }) as Row;
  await saveChannelMeta(entry.slug, { channelId, name: entry.name, type: "channel", platform: "slack", template: "custom", engine: "claude", allowedMcps: [], cleanMode: true, ...meta });
  return { user, channelId, entry, meta: await getChannelMeta(entry.slug) as Row };
}

test("without a license the harness is offered nowhere, and every door names the remedy", async () => {
  withoutLicense();
  const f = await channel();
  assert.ok(!harnessChoices(f.meta).some((choice: Row) => choice.value === "agy"));
  assert.ok(!approvedHarnessOptions(f.meta).some((option: Row) => /agy/.test(option.value)));
  assert.equal(harnessSelection("agy", f.meta, { noLicenseStep: true }).engine, "");
  // The directive is recognised (the id is registered) and refused by the surface's check.
  assert.deepEqual(parseEngineDirective("agy please review this"), { word: "agy", task: "please review this" });
  const picked = await applyEngineDirective({ text: "agy review", slug: f.entry.slug, threadKey: "100.1", meta: f.meta, actor: f.user, channelId: f.channelId, validate: async () => true, skipSelection: true }) as Row;
  assert.equal(picked.engine, "agy");
  await assert.rejects(assertEngineSelectable(picked.engine), (error: Row) => error.message === REMEDY);
  // The run API refuses before reserving a job.
  let started = 0;
  const refused = await startApiRun({ message: "Review changes", channel: f.channelId, harness: "agy", driver: () => { started += 1; } }) as Row;
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 400);
  assert.equal(refused.error, REMEDY);
  assert.equal(started, 0);
  // A new approved list cannot name a harness nobody can run yet; one stored while a license
  // existed stays well-formed (so the rest of it still applies) and approves nothing by itself.
  assert.throws(() => normalizeApprovedEngines(["harness:agy", "claude"]), /Approved harnesses must be/);
  // The bare template id approves only itself, which never runs: a new list naming it is refused
  // and told how the harness is approved; a stored one stays well-formed.
  assert.throws(() => normalizeApprovedEngines(["agy"]), (error: Row) => error.code === "invalid_approved_engines" && error.statusCode === 400
    && /^Approve Antigravity as harness:agy once an organization admin has added an? Antigravity license/.test(error.message));
  assert.throws(() => normalizeApprovedEngines(["claude", "agy"]), /harness:agy/);
  assert.equal(isChannelEngineApproved({ approvedEngines: ["agy", "claude"] }, "claude"), true);
  assert.equal(isChannelEngineApproved({ approvedEngines: ["harness:agy", "claude"] }, "claude"), true);
  assert.equal(isChannelEngineApproved({ approvedEngines: ["harness:agy"] }, "agy"), true, "the template id is the harness's own: approved, still never enabled");
  // A thread pinned to the template by hand is refused with the remedy, not quietly answered.
  const pinned = await (runMessage as (args: Row) => Promise<Row>)({ channelId: f.channelId, authorId: f.user, text: "hello", threadKey: "100.2", origin: "slack_foreground", preferCold: true, overrides: { engine: "agy" } });
  assert.equal(pinned.engineRefused, true);
  assert.equal(pinned.content, REMEDY);
  assert.equal(backend.calls.spawn.length, 0);
});

test("with a license the harness is offered, approvable and picked through its license", async () => {
  withLicense();
  try {
    const f = await channel();
    assert.deepEqual(harnessChoices(f.meta).filter((choice: Row) => choice.value === "agy"), [{ label: "Antigravity", value: "agy" }]);
    const options = approvedHarnessOptions(f.meta) as Row[];
    assert.ok(options.some((option) => option.value === "harness:agy" && option.label === "Antigravity (any license)"));
    assert.ok(options.some((option) => option.value === LICENSE));
    assert.ok(!options.some((option) => option.value === "agy"), "the template is never a license to approve");
    assert.equal(resolveApprovedHarnessEntry("harness:agy", options), "harness:agy");
    assert.throws(() => normalizeApprovedEngines(["agy"]), /^Error: Approve Antigravity as harness:agy \(every Antigravity license\) or name one of its licenses/);
    assert.deepEqual(normalizeApprovedEngines(["harness:agy", LICENSE]), ["harness:agy", LICENSE]);
    // `harness:agy` approves the license; a list without it does not.
    assert.equal(isChannelEngineApproved({ approvedEngines: ["harness:agy"] }, LICENSE), true);
    assert.equal(isChannelEngineApproved({ approvedEngines: ["claude"] }, LICENSE), false);
    assert.deepEqual(harnessSelection("agy", f.meta, { noLicenseStep: true }), { engine: LICENSE, licensePool: "" });
    // The directive pins the license, not the template.
    const picked = await applyEngineDirective({ text: "agy review", slug: f.entry.slug, threadKey: "200.1", meta: f.meta, actor: f.user, channelId: f.channelId, validate: async () => true, skipSelection: true }) as Row;
    assert.equal(picked.engine, LICENSE);
    await assert.doesNotReject(assertEngineSelectable(LICENSE));
    // A channel whose approved list leaves the harness out offers no Antigravity choice.
    await patchChannelMeta(f.entry.slug, { approvedEngines: ["harness:claude"] });
    const narrowed = await getChannelMeta(f.entry.slug) as Row;
    assert.ok(!harnessChoices(narrowed).some((choice: Row) => choice.value === "agy"));
    assert.equal(harnessSelection("agy", narrowed, { noLicenseStep: true }).engine, "");
  } finally {
    withoutLicense();
  }
});

test("the run API's harness \"agy\" runs on the conversation's license of it", async () => {
  withLicense();
  try {
    const f = await channel();
    const started = await startApiRun({ message: "Review changes", channel: f.channelId, harness: "agy", driver: (job: Row) => { job.status = "completed"; } }) as Row;
    assert.equal(started.ok, true, started.error);
    assert.equal(getApiJob(started.jobId).overrides.engine, LICENSE, "the per-run pin is the license");
    // A channel that approved only Claude refuses it like any unapproved license.
    const restricted = await channel({ approvedEngines: ["harness:claude"] });
    const refused = await startApiRun({ message: "Review changes", channel: restricted.channelId, harness: "agy", driver: () => assert.fail("never started") }) as Row;
    assert.equal(refused.ok, false);
    assert.equal(refused.error, REMEDY, "no usable license here: the remedy");
  } finally {
    withoutLicense();
  }
});

test("a fork inherits the Antigravity selection of its source thread", async () => {
  withLicense();
  try {
    const f = await channel({ engine: LICENSE });
    const fork = await resolveForkSettings({ slug: f.entry.slug, threadKey: "300.1", engine: LICENSE, meta: f.meta }) as Row;
    assert.equal(fork.engine, LICENSE);
    assert.equal(fork.licensePool, "");
  } finally {
    withoutLicense();
  }
});

test("background-agent and schedule turns that name the harness run on its license", async () => {
  withLicense();
  try {
    const f = await channel();
    for (const origin of ["background_agent", "schedule"]) {
      ran.length = 0;
      const result = await (runMessage as (args: Row) => Promise<Row>)({
        channelId: f.channelId, authorId: f.user, text: "Summarize the open work", threadKey: `400.${origin.length}`, origin, preferCold: true,
        overrides: { engine: "agy" },
      });
      assert.equal(result.engineRefused, undefined, `${origin}: ${result.content}`);
      assert.deepEqual(ran.map((turn) => turn.engine), [LICENSE], `${origin} ran on the license`);
      assert.equal(ran[0].runHome, true, `${origin} ran with its private home`);
    }
    // A channel default naming the harness's license runs there too.
    const own = await channel({ engine: LICENSE });
    ran.length = 0;
    await (runMessage as (args: Row) => Promise<Row>)({ channelId: own.channelId, authorId: own.user, text: "Summarize", threadKey: "400.9", origin: "schedule", preferCold: true });
    assert.deepEqual(ran.map((turn) => turn.engine), [LICENSE]);
  } finally {
    withoutLicense();
  }
});

test("a channel-default Antigravity failure ends with its own error and the manual-switch hint, never another harness", async () => {
  const quota = (engine: string) => Object.assign(new Error("Antigravity: the model quota is exhausted"), {
    details: { engine, providerError: true, providerKind: "usage_limit", replaySafe: true, toolUseCount: 0 },
  });
  withLicense(quota);
  try {
    const f = await channel({ engine: LICENSE });
    // Failover switched ON with Claude and Codex usable: only the harness's empty edge keeps it put.
    saveSettings({ engineFallback: true });
    for (const origin of ["slack_foreground", "schedule"]) {
      ran.length = 0;
      const spawned = backend.calls.spawn.length;
      let thrown: Row | null = null;
      try {
        await (runMessage as (args: Row) => Promise<Row>)({ channelId: f.channelId, authorId: f.user, text: "Summarize the open work", threadKey: `500.${origin.length}`, origin, preferCold: true });
      } catch (error) {
        thrown = error as Row;
      }
      assert.ok(thrown, `${origin}: the failure reaches the caller`);
      assert.match(String(thrown.message), /model quota is exhausted/, `${origin}: Antigravity's own error`);
      assert.equal(thrown.details?.outsideFallback, true, `${origin}: marked outside failover`);
      assert.match(runtimeSwitchHint(thrown), /^Antigravity is never switched to another harness automatically — say `claude` or `codex` in this session to move it, or \/model to pick another\.$/);
      assert.deepEqual(ran.map((turn) => turn.engine), [LICENSE], `${origin}: no other license or harness was tried`);
      assert.equal(backend.calls.spawn.length, spawned, `${origin}: no Claude or Codex process started`);
    }
  } finally {
    withoutLicense();
  }
});
