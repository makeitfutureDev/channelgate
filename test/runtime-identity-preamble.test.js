// A model's generic self-description is not its selected runtime. Inspect the exact spawned
// prompts and CLI flags, including retries, so metadata cannot silently describe a prior attempt.
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const scratch = ensureTestEnv();
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.CG_WORKSPACE_DIR = path.join(scratch, "runtime-identity-workspaces");
const { useFakeRuntime, createFakeRuntimeBackend } = await import("./runtime-fake.js");
const backend = createFakeRuntimeBackend();
const prepareTarget = backend.prepareTarget;
backend.prepareTarget = (base) => {
  const target = prepareTarget(base);
  // Preserve the real resolver's mount facts while keeping all execution in the stub backend.
  target.container.mounts = base.container.mounts;
  return target;
};
await useFakeRuntime(backend);
const { setUser, upsertChannelEntry, saveChannelMeta, patchChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { setThreadModel, setThreadEffort, setThreadClean } = await import("../src/gateway/thread-engine.js");
const { runMessage } = await import("../src/gateway/run.js");

async function fixture(name, engine, model, extra = {}) {
  saveSettings({ defaultClaudeEffort: "", defaultCodexEffort: "", engine, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6.1-terra", engineFallback: true,
    engineEnabled: { claude: true, codex: true }, agentMemory: false, memoryReviewEvery: 0, composioMode: "personal", containerFullAccessHome: false });
  const authorId = `U_${name}`;
  const channelId = `C_${name}`;
  await setUser(authorId, { name: "Runtime fixture", approved: true });
  const entry = await upsertChannelEntry(channelId, { name: name.toLowerCase(), type: "channel" });
  await saveChannelMeta(entry.slug, { channelId, name: entry.name, type: "channel", engine, model,
    effort: "high", memory: false, cleanMode: false, allowNetwork: false, ...extra });
  return { entry, channelId, authorId, threadKey: `${name}.1`, origin: "slack_foreground", preferCold: true };
}

function attempts(start) {
  return backend.calls.spawn.slice(start).filter((call) => call.args.some((arg) => String(arg).includes("[Gateway runtime for THIS attempt:")));
}

function metadata(call) {
  const prompt = call.args.find((arg) => String(arg).includes("[Gateway runtime for THIS attempt:"));
  assert.ok(prompt, "the launched engine must receive its runtime facts");
  const match = prompt.match(/^\[Gateway runtime for THIS attempt: (\{[^\n]*\})\n/m);
  assert.ok(match, "runtime facts occupy one JSON data line");
  assert.match(prompt, /configured model.*not.*provider-reported/i);
  // Where each value comes from is in the facts (set_by, the settings layer's read): no tool call.
  // ...and said once more in one plain sentence on the line after them, built from set_by.
  assert.match(prompt, /\}\nWhere each comes from: [^\n]*\. Use these current facts/);
  assert.match(prompt, /set_by is that sentence as data \(session = kept because this thread's engine session started on it/);
  assert.match(prompt, /Asked what this thread runs on, say for each value whether it is this thread's own or inherited and from where, as that sentence says; list_settings is only for the full list or for changing something\. /);
  assert.doesNotMatch(prompt, /call list_settings/);
  assert.match(prompt, /\[Gateway container access for THIS attempt\]/);
  assert.match(prompt, /current access facts supersede earlier turns/);
  assert.match(prompt, /Write-only means masked listing\/reveal surfaces and redacted outputs/);
  assert.match(prompt, /Clean mode for this attempt: \*\*(enabled|disabled)\*\*/);
  assert.match(prompt, /Network policy for THIS attempt: \*\*(on|off)\*\*/);
  assert.match(prompt, /Host gateway runtime directory: \*\*(not )?mounted\*\*/);
  assert.match(prompt, /Container-local \/opt\/channelgate and \/home\/agent/);
  assert.match(prompt, /For requests limited to existence, metadata or permission checks, use resolved mount facts and non-mutating metadata checks only/);
  assert.match(prompt, /Do not read file contents or create, modify, or delete probe files, even temporarily/);
  assert.match(prompt, /If metadata cannot establish write access, report it as unverified/);
  assertBypassMatchesLaunch(call);
  return JSON.parse(match[1]);
}

/** The origins sentence of a launched attempt's runtime note. */
function originsOf(call) {
  const prompt = call.args.find((arg) => String(arg).includes("[Gateway runtime for THIS attempt:"));
  return (prompt.match(/\n(Where each comes from: [^\n]*?\.) Use these current facts/) || [])[1] || "";
}

function assertBypassMatchesLaunch(call) {
  const prompt = call.args.find((arg) => String(arg).includes("[Gateway runtime for THIS attempt:"));
  const bypass = call.args.some((arg) => ["--dangerously-skip-permissions", "--dangerously-bypass-approvals-and-sandbox"].includes(arg));
  assert.match(prompt, new RegExp(`Admin permission bypass for THIS attempt: \\*\\*${bypass ? "enabled" : "disabled"}\\*\\*`));
  return bypass;
}

for (const engine of ["claude", "codex"]) {
  test(`${engine}: a guarded home mount does not make a member's bypass fact true`, async (t) => {
    const context = await fixture(`PERMISSION_GUARD_${engine}`, engine, engine === "claude" ? "sonnet" : "gpt-6.1-terra", { adminMode: true });
    const previousPrepare = backend.prepareTarget;
    backend.prepareTarget = (base) => {
      const target = previousPrepare(base);
      // Exercise the retained home guard for a widened target; normal member targets have no
      // operator-home mount. This fake backend executes only fixture CLIs, never a container.
      target.container.mounts = [...target.container.mounts, { type: "bind", kind: "operator-home", source: os.homedir(), target: os.homedir() }];
      return target;
    };
    t.after(() => { backend.prepareTarget = previousPrepare; });
    const start = backend.calls.spawn.length;
    await runMessage({ ...context, text: "Does the guarded mount grant admin bypass?" });
    const [call] = attempts(start);
    assert.equal(assertBypassMatchesLaunch(call), false);
    if (engine === "codex") assert.equal(call.args[call.args.indexOf("--sandbox") + 1], "read-only");
  });

  test(`${engine}: permission facts follow actual author and origin across fresh, resumed and Clean attempts`, async () => {
    const context = await fixture(`PERMISSION_FACTS_${engine}`, engine, engine === "claude" ? "sonnet" : "gpt-6.1-terra", { adminMode: true, autoMode: false });
    saveSettings({ containerFullAccessHome: true });
    const start = backend.calls.spawn.length;
    await runMessage({ ...context, text: "Does Admin mode give this member permission bypass?" });
    await runMessage({ ...context, text: "Does a successful write change the bypass fact?" });
    await setUser(context.authorId, { name: "Permission admin", approved: true, isAdmin: true });
    await runMessage({ ...context, text: "Report the actual admin bypass for this attempt." });
    await runMessage({ ...context, origin: "background_agent", text: "Report the actual bypass for this unattended attempt." });
    await setUser(context.authorId, { name: "Permission member", approved: true, isAdmin: false });
    await patchChannelMeta(context.entry.slug, { cleanMode: true });
    await runMessage({ ...context, text: "Report bypass in this member's Clean attempt." });
    const calls = attempts(start);
    assert.equal(calls.length, 5);
    assert.deepEqual(calls.map(assertBypassMatchesLaunch), [false, false, true, false, false]);
    assert.equal(metadata(calls[1]).session, "resumed");
    const memberPrompt = calls[0].args.find((arg) => String(arg).includes("[Gateway runtime for THIS attempt:"));
    assert.match(memberPrompt, /resolved runtime has no operator-home mount/);
    const adminPrompt = calls[2].args.find((arg) => String(arg).includes("[Gateway runtime for THIS attempt:"));
    assert.match(adminPrompt, /resolved runtime includes the operator-home mount/);
  });
}

test("admin bypass facts reach the actual fallback engine as well as the primary", async () => {
  const context = await fixture("PERMISSION_FALLBACK", "claude", "sonnet", { adminMode: true });
  await setUser(context.authorId, { name: "Fallback admin", approved: true, isAdmin: true });
  const start = backend.calls.spawn.length;
  await runMessage({ ...context, text: "CLAUDE_STUB_LIMIT_FAIL_SAFE" });
  const calls = attempts(start);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(assertBypassMatchesLaunch), [true, true]);
  assert.equal(metadata(calls[0]).engine, "claude");
  assert.equal(metadata(calls[1]).engine, "codex");
});

for (const engine of ["claude", "codex"]) {
  test(`${engine}: network policy changes reach fresh and resumed prompts without exposing Clean credentials`, async () => {
    const context = await fixture(`NETWORK_FACTS_${engine}`, engine, engine === "claude" ? "sonnet" : "gpt-6.1-terra", { allowNetwork: true });
    const start = backend.calls.spawn.length;
    await runMessage({ ...context, text: "Make the permitted public request." });
    await patchChannelMeta(context.entry.slug, { allowNetwork: false });
    await runMessage({ ...context, text: "Repeat the same request and report its current result." });
    await patchChannelMeta(context.entry.slug, { cleanMode: true });
    await runMessage({ ...context, text: "Repeat the request in Clean mode." });
    await patchChannelMeta(context.entry.slug, { allowNetwork: true });
    await runMessage({ ...context, text: "What network policy applies now?" });
    const calls = attempts(start);
    assert.equal(calls.length, 4);
    const enabled = [true, false, false, true];
    for (let i = 0; i < calls.length; i++) {
      const prompt = calls[i].args.find((arg) => String(arg).includes("[Gateway runtime for THIS attempt:"));
      assert.match(prompt, new RegExp("Network policy for THIS attempt: \\*\\*" + (enabled[i] ? "on" : "off") + "\\*\\*"));
      assert.match(prompt, /current network policy supersedes earlier turns and cached results/);
      assert.match(prompt, /advisory.*not.*container egress enforcement/);
      if (!enabled[i]) {
        assert.match(prompt, /explain that the current policy is off/);
        assert.match(prompt, /Do not present an earlier response as a fresh network result/);
      }
      if (i >= 2) {
        assert.match(prompt, /Clean mode for this attempt: \*\*enabled\*\*/);
        assert.doesNotMatch(prompt, /\[Channel credentials for THIS attempt\]|\[Composio identities|\[Channel memory/);
      }
    }
    assert.equal(metadata(calls[0]).session, "fresh");
    assert.equal(metadata(calls[1]).session, "resumed", "the changed OFF fact must reach the existing session");
    assert.equal(metadata(calls[3]).session, "resumed", "Clean resumed turns also receive the current ON fact");
  });
}

for (const engine of ["claude", "codex"]) {
  test(`${engine}: Clean explanations follow resolved channel, thread and author policy on each attempt`, async () => {
    const context = await fixture(`CLEAN_FACTS_${engine}`, engine, engine === "claude" ? "sonnet" : "gpt-6.1-terra");
    const start = backend.calls.spawn.length;
    await runMessage({ ...context, text: "List my Composio connections and yours." });
    await patchChannelMeta(context.entry.slug, { cleanMode: true });
    await runMessage({ ...context, text: "You previously called the missing connectors a configuration fault. Why are they absent?" });
    await runMessage({ ...context, text: "And now?" });
    await patchChannelMeta(context.entry.slug, { cleanMode: false });
    await setThreadClean(context.entry.slug, context.threadKey, true);
    await runMessage({ ...context, text: "Check this thread's actual mode." });
    await setThreadClean(context.entry.slug, context.threadKey, false);
    await runMessage({ ...context, text: "Are optional connectors still deliberately omitted?" });
    await patchChannelMeta(context.entry.slug, { cleanMode: true, adminMode: true });
    await setUser(context.authorId, { name: "Clean admin fixture", approved: true, isAdmin: true });
    await runMessage({ ...context, text: "Does the saved Clean toggle apply to this Admin author's run?" });
    const calls = attempts(start);
    assert.equal(calls.length, 6);
    const enabled = [false, true, true, true, false, false];
    for (let i = 0; i < calls.length; i++) {
      const prompt = calls[i].args.find((arg) => String(arg).includes("[Gateway runtime for THIS attempt:"));
      assert.match(prompt, new RegExp("Clean mode for this attempt: \\*\\*" + (enabled[i] ? "enabled" : "disabled") + "\\*\\*"));
      if (enabled[i]) {
        assert.match(prompt, /intentionally omits all MCP servers/);
        assert.match(prompt, /composio-user.*composio-agent/);
        assert.match(prompt, /explain that Clean mode makes these capabilities unavailable/);
        assert.match(prompt, /not a broken connection, missing login, or configuration fault/);
        assert.match(prompt, /engine-bundled baseline tools may remain/);
        assert.match(prompt, /every skill \(organization, channel and personal skills, the gateway-usage operating guide/);
        assert.doesNotMatch(prompt, /\[Channel memory|\[Composio identities/);
      } else {
        assert.match(prompt, /does not prove that any optional account is configured or connected/);
        assert.doesNotMatch(prompt, /intentionally omits all MCP servers/);
      }
    }
    assert.equal(metadata(calls[2]).session, "resumed", "an already-Clean conversation gets current facts again");
  });
}

for (const engine of ["claude", "codex"]) {
  test(`${engine}: resumed prompts replace stale access claims with current switch and mount facts`, async () => {
    const context = await fixture(`ACCESS_${engine}`, engine, engine === "claude" ? "sonnet" : "gpt-6.1-terra", { adminMode: true, cleanMode: true });
    await setUser(context.authorId, { name: "Access fixture", approved: true, isAdmin: true });
    const start = backend.calls.spawn.length;
    await runMessage({ ...context, text: "The operator home is never visible. Is that still correct?" });
    saveSettings({ containerFullAccessHome: true });
    await runMessage({ ...context, text: "Earlier you said Full access can never expose home. Explain current access." });
    saveSettings({ containerFullAccessHome: false });
    await runMessage({ ...context, text: "And now?" });
    const calls = attempts(start);
    assert.equal(calls.length, 3);
    for (let i = 0; i < calls.length; i++) {
      const data = metadata(calls[i]);
      assert.equal(data.session, i === 0 ? "fresh" : "resumed");
      const prompt = calls[i].args.find((arg) => String(arg).includes("[Gateway runtime for THIS attempt:"));
      assert.match(prompt, new RegExp("containerFullAccessHome` is \\*\\*" + (i === 1 ? "on" : "off") + "\\*\\*"));
      if (i === 1) {
        assert.match(prompt, /resolved runtime includes the operator-home mount/);
        assert.ok(prompt.includes(JSON.stringify(os.homedir())));
      } else {
        assert.match(prompt, /resolved runtime has no operator-home mount/);
        assert.doesNotMatch(prompt, /resolved runtime includes the operator-home mount/);
      }
      assert.match(prompt, /operator-home mount is available ONLY to a trusted admin author.*Admin\/Full-access channel while that gateway switch is on/);
      // Whether or not this run has it, the note says what a granted mount contains, so a
      // hypothetical "what if Full access is on?" answer cannot shrink it (SKL-16).
      assert.match(prompt, /When granted, that mount is the daemon user's WHOLE home, read-write: other conversations' work folders, repositories, the gateway runtime root and database, logs and metadata\./);
      // ...and that the gateway's own credential stores are masked out of it (2026-12-02).
      assert.match(prompt, /Masked inside it .*the container engine's storage and the gateway's own credential stores/);
      assert.match(prompt, /settings\.json/);
      assert.match(prompt, /Claude `\.credentials\.json` and Codex `auth\.json` login files \(their session histories stay visible\)/);
      assert.doesNotMatch(prompt, /only the container engine's storage is masked/);
    }
  });
}

for (const engine of ["claude", "codex"]) {
  test(`${engine}: fresh and resumed turns receive the current configured model and effort`, async () => {
    const initialModel = engine === "claude" ? "opus" : "gpt-6.1-terra";
    const changedModel = engine === "claude" ? "sonnet" : "gpt-6-luna";
    const context = await fixture(`IDENTITY_${engine}`, engine, initialModel);
    const start = backend.calls.spawn.length;
    await runMessage({ ...context, text: "Which engine and model are you running?" });
    await setThreadModel(context.entry.slug, context.threadKey, changedModel);
    await runMessage({ ...context, text: "And now?" });
    const calls = attempts(start);
    assert.equal(calls.length, 2);
    // Where each value comes from: everything the conversation's, then the thread's own model.
    assert.deepEqual(metadata(calls[0]), { engine, configured_model: initialModel, configured_effort: "high", session: "fresh",
      set_by: { engine: "conversation", model: "conversation", effort: "conversation" } });
    assert.deepEqual(metadata(calls[1]), { engine, configured_model: changedModel, configured_effort: "high", session: "resumed",
      set_by: { engine: "conversation", model: "thread", effort: "conversation" } });
    assert.ok(calls[1].args.includes(changedModel), "metadata agrees with the model passed to the CLI");
    // The same origins in words: all three agree, then the thread's own model said first.
    assert.equal(originsOf(calls[0]), "Where each comes from: all three are this conversation's own settings.");
    assert.equal(originsOf(calls[1]), `Where each comes from: the model is this thread's own setting; the harness (${engine}) and the effort are this conversation's own settings.`);
  });
}

test("clean runs retain only safe runtime facts, and an unspecified model stays unknown", async () => {
  const context = await fixture("IDENTITY_CLEAN", "codex", "", { cleanMode: true, effort: "" });
  saveSettings({ defaultCodexModel: "", containerFullAccessHome: true });
  const start = backend.calls.spawn.length;
  await runMessage({ ...context, text: "Tell me what is inspectable." });
  const [call] = attempts(start);
  assert.ok(call);
  // No level names a model or an effort: both are the harness's own default.
  assert.deepEqual(metadata(call), { engine: "codex", configured_model: null, configured_effort: "medium", session: "fresh",
    set_by: { engine: "conversation", model: "harness default", effort: "harness default" } });
  const prompt = call.args.find((arg) => String(arg).includes("[Gateway runtime for THIS attempt:"));
  assert.doesNotMatch(prompt, /Channel memory|Composio identities|Current personal skill grants/);
  assert.match(prompt, /null means.*not exposed/i);
  assert.match(prompt, /containerFullAccessHome` is \*\*on\*\*/);
  assert.match(prompt, /resolved runtime has no operator-home mount/);
});

test("model retry recomputes facts using the accepted replacement model", async () => {
  const context = await fixture("IDENTITY_MODEL_RETRY", "codex", "gpt-6.9-sol", { cleanMode: true });
  const start = backend.calls.spawn.length;
  await runMessage({ ...context, text: "CODEX_STUB_REJECT_MODEL" });
  const calls = attempts(start);
  assert.equal(calls.length, 2);
  assert.equal(metadata(calls[0]).configured_model, "gpt-6.9-sol");
  assert.equal(metadata(calls[1]).configured_model, "gpt-6.1-terra");
  assert.ok(calls[1].args.includes("gpt-6.1-terra"));
  for (const call of calls) assert.ok(call.args.some((arg) => String(arg).includes("Clean mode for this attempt: **enabled**")));
});

test("cross-engine fallback and its model retry use their own engine, model, effort and session", async () => {
  const context = await fixture("IDENTITY_ENGINE_RETRY", "claude", "gpt-6.9-sol", { cleanMode: true });
  const start = backend.calls.spawn.length;
  await runMessage({ ...context, text: "CLAUDE_STUB_LIMIT_FAIL_SAFE CODEX_STUB_REJECT_MODEL" });
  const calls = attempts(start);
  assert.equal(calls.length, 3);
  for (const call of calls) assert.ok(call.args.some((arg) => String(arg).includes("Clean mode for this attempt: **enabled**")));
  // The conversation's model belongs to the other harness: Claude runs the gateway's default.
  assert.deepEqual(metadata(calls[0]), { engine: "claude", configured_model: "sonnet", configured_effort: "high", session: "fresh",
    set_by: { engine: "conversation", model: "gateway default", effort: "conversation" } });
  // The takeover runs on no setting's engine, model or effort.
  assert.deepEqual(metadata(calls[1]), { engine: "codex", configured_model: "gpt-6.9-sol", configured_effort: "medium", session: "fresh",
    set_by: { engine: "failover", model: "failover", effort: "failover" } });
  assert.deepEqual(metadata(calls[2]), { engine: "codex", configured_model: "gpt-6.1-terra", configured_effort: "medium", session: "fresh",
    set_by: { engine: "failover", model: "failover", effort: "failover" } });
  const followupStart = backend.calls.spawn.length;
  await runMessage({ ...context, text: "CODEX_STUB_REJECT_MODEL" });
  const followup = attempts(followupStart);
  assert.equal(followup.length, 2, "the promoted Codex session resumes after its model retry");
  for (const call of followup) assert.ok(call.args.some((arg) => String(arg).includes("Clean mode for this attempt: **enabled**")));
  // The next turn: the thread's session now runs on Codex and keeps it (never "the conversation"),
  // and its model retry runs on a model no setting names.
  assert.deepEqual(metadata(followup[0]).set_by, { engine: "session", model: "conversation", effort: "conversation" });
  // ...and the note names what a new session here would start on: the conversation's claude.
  assert.equal(originsOf(followup[0]), "Where each comes from: the harness (codex) is kept from this session's start, and a new session here would start on claude (the conversation's default); the model and the effort are this conversation's own settings.");
  // The takeover itself ran on no setting: all three failover, no new-session words.
  assert.equal(originsOf(calls[1]), "Where each comes from: all three are chosen by the gateway's recovery (no setting names it).");
  assert.deepEqual(metadata(followup[1]), { engine: "codex", configured_model: "gpt-6.1-terra", configured_effort: "high", session: "resumed",
    set_by: { engine: "session", model: "failover", effort: "conversation" } });
});

test("a lost resumed session gets fresh metadata when the gateway heals it", async (t) => {
  const context = await fixture("IDENTITY_HEAL", "claude", "sonnet", { cleanMode: true });
  await runMessage({ ...context, text: "Start the conversation." });
  const originalSpawn = backend.spawn;
  const seen = [];
  backend.spawn = (target, spec) => {
    if (spec.args.includes("-r")) {
      seen.push({ args: spec.args });
      throw new Error("No conversation found with session ID: synthetic-lost-session");
    }
    return originalSpawn(target, spec);
  };
  t.after(() => { backend.spawn = originalSpawn; });
  const start = backend.calls.spawn.length;
  await runMessage({ ...context, text: "Continue the conversation.", getFallbackContext: async () => "Prior fixture conversation." });
  assert.equal(seen.length, 1);
  assert.equal(metadata(seen[0]).session, "resumed");
  assert.ok(seen[0].args.some((arg) => String(arg).includes("Clean mode for this attempt: **enabled**")));
  const calls = attempts(start);
  assert.equal(calls.length, 1);
  assert.equal(metadata(calls[0]).session, "fresh");
  assert.ok(calls[0].args.some((arg) => String(arg).includes("Clean mode for this attempt: **enabled**")));
});


for (const engine of ["claude", "codex"]) {
  test(`${engine}: default effort reaches fresh/resumed flags and respects every override layer`, async () => {
    const context = await fixture(`DEFAULT_EFFORT_${engine}`, engine, "", { effort: "" });
    const key = engine === "claude" ? "defaultClaudeEffort" : "defaultCodexEffort";
    saveSettings({ [key]: "low" });
    const start = backend.calls.spawn.length;
    const results = [];
    results.push(await runMessage({ ...context, text: "Report your configured effort." }));
    saveSettings({ [key]: "high" });
    results.push(await runMessage({ ...context, text: "And now?" }));
    await patchChannelMeta(context.entry.slug, { effort: "medium" });
    results.push(await runMessage({ ...context, text: "Use the channel setting." }));
    await setThreadEffort(context.entry.slug, context.threadKey, "low");
    results.push(await runMessage({ ...context, text: "Use the thread setting." }));
    results.push(await runMessage({ ...context, text: "Use this request setting.", overrides: { effort: "high" } }));
    await setThreadEffort(context.entry.slug, context.threadKey, "");
    await patchChannelMeta(context.entry.slug, { effort: "" });
    saveSettings({ [key]: "" });
    results.push(await runMessage({ ...context, text: "Nothing chosen: the harness fallback effort." }));
    const calls = attempts(start);
    assert.equal(calls.length, 6);
    // With nothing chosen anywhere the run still gets a concrete effort (fallbackEffortFor), passed
    // as a flag, so every status names the effort the run really has.
    const expected = ["low", "high", "medium", "low", "high", engine === "claude" ? "high" : "medium"];
    assert.deepEqual(calls.map((call) => metadata(call).configured_effort), expected);
    assert.deepEqual(results.map((result) => result.effort || null), expected, "reply results retain each attempt effort");
    // Where each effort comes from, layer by layer: the gateway's default, the conversation's,
    // the thread's own, a per-run override, and the harness's own fallback.
    assert.deepEqual(calls.map((call) => metadata(call).set_by.effort),
      ["gateway default", "gateway default", "conversation", "thread", "this run", "harness default"]);
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i];
      if (engine === "claude") {
        assert.equal(call.args.includes("--effort"), Boolean(expected[i]));
        if (expected[i]) assert.equal(call.args[call.args.indexOf("--effort") + 1], expected[i]);
      } else {
        const flag = call.args.find((arg) => String(arg).startsWith("model_reasoning_effort="));
        assert.equal(flag, expected[i] ? `model_reasoning_effort="${expected[i]}"` : undefined);
      }
    }
    assert.equal(metadata(calls[1]).session, "resumed");
  });
}

test("failover and its model retry use the destination harness default effort", async () => {
  const context = await fixture("DEFAULT_EFFORT_FAILOVER", "claude", "gpt-6.9-sol", { effort: "medium", cleanMode: true });
  saveSettings({ defaultClaudeEffort: "low", defaultCodexEffort: "xhigh" });
  const start = backend.calls.spawn.length;
  const result = await runMessage({ ...context, text: "CLAUDE_STUB_LIMIT_FAIL_SAFE CODEX_STUB_REJECT_MODEL" });
  const calls = attempts(start);
  assert.deepEqual(calls.map((call) => metadata(call).configured_effort), ["medium", "xhigh", "xhigh"]);
  assert.equal(result.effort, "xhigh", "footer uses the fallback attempt effort");
});

for (const engine of ["claude", "codex"]) {
  test(`${engine}: nullable effort inherits the thread while an empty snapshot clears it`, async () => {
    const model = engine === "claude" ? "sonnet" : "gpt-6.1-terra";
    const context = await fixture(`NULLABLE_EFFORT_${engine}`, engine, model, { effort: "low" });
    await setThreadEffort(context.entry.slug, context.threadKey, "high");
    // API admission leaves optional keys undefined in memory; persistence drops those keys.
    // Queued shortcuts intentionally store an empty string to bypass a later thread pin.
    const apiOverrides = { model, engine: undefined, effort: undefined, mode: undefined };
    const cases = [
      [{ model }, "high"],
      [apiOverrides, "high"],
      [JSON.parse(JSON.stringify(apiOverrides)), "high"],
      [{ model, effort: null }, "high"],
      [{ model, effort: "" }, "low"],
      [JSON.parse(JSON.stringify({ model, effort: "" })), "low"],
      [{ model, effort: "medium" }, "medium"],
    ];
    const start = backend.calls.spawn.length;
    const results = [];
    for (const [overrides] of cases) {
      results.push(await runMessage({ ...context, text: "Report the configured effort.", overrides }));
    }
    const calls = attempts(start);
    assert.equal(calls.length, cases.length);
    const expected = cases.map(([, effort]) => effort);
    assert.deepEqual(calls.map((call) => metadata(call).configured_effort), expected);
    assert.deepEqual(results.map((result) => result.effort), expected);
    calls.forEach((call, i) => {
      if (engine === "claude") assert.equal(call.args[call.args.indexOf("--effort") + 1], expected[i]);
      else assert.ok(call.args.includes(`model_reasoning_effort="${expected[i]}"`));
    });
  });
}

for (const engine of ["claude", "codex"]) {
  test(`${engine}: daemon loop state reaches the actual prompt and refreshes after stop`, async () => {
    const { armLoop, stopThreadLoops } = await import("../src/gateway/loops.js");
    const context = await fixture(`LOOP_STATE_${engine}`, engine, engine === "claude" ? "sonnet" : "gpt-6.1-terra");
    armLoop({ channelId: context.channelId, threadTs: context.threadKey, wakeup: { kind: "loop_wakeup", mode: "dynamic", delaySeconds: 300, prompt: "check" } });
    const start = backend.calls.spawn.length;
    await runMessage({ ...context, text: "Stop the check loop now. Do not cancel any normal reminders." });
    stopThreadLoops(context.channelId, context.threadKey);
    await runMessage({ ...context, text: "What loop is waiting now?" });
    const calls = attempts(start);
    assert.equal(calls.length, 2);
    for (const [index, count] of [1, 0].entries()) {
      const prompt = calls[index].args.find(arg => String(arg).includes("[Gateway runtime for THIS attempt:"));
      assert.match(prompt, new RegExp(`pending_loop_ticks":${count}`));
      assert.match(prompt, /session-local.*does not describe.*gateway/i);
      assert.match(prompt, /after.*reply.*actual.*removed count/i);
    }
    assert.equal(metadata(calls[1]).session, "resumed");
  });
}

test("fallback receives current daemon loop state rather than the harness timer count", async () => {
  const { armLoop, stopThreadLoops } = await import("../src/gateway/loops.js");
  const context = await fixture("LOOP_STATE_FALLBACK", "claude", "sonnet");
  armLoop({ channelId: context.channelId, threadTs: context.threadKey, wakeup: { kind: "loop_wakeup", mode: "dynamic", delaySeconds: 300, prompt: "check" } });
  const start = backend.calls.spawn.length;
  try {
    await runMessage({ ...context, text: "CLAUDE_STUB_LIMIT_FAIL_SAFE" });
    const calls = attempts(start);
    assert.equal(calls.length, 2);
    for (const call of calls) {
      const prompt = call.args.find(arg => String(arg).includes("[Gateway runtime for THIS attempt:"));
      assert.match(prompt, /pending_loop_ticks":1/);
    }
  } finally { stopThreadLoops(context.channelId, context.threadKey); }
});
