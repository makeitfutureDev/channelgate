// The background memory review in a conversation whose approved harnesses leave Claude Code out:
// Codex's restricted utility turn (src/engines/utility-turn.ts) through the engine contract. What
// the reviewer hands the Codex runner, the process the runtime backend is asked to spawn (argv,
// `-c` overrides, environment), which harness and which license reviews which conversation, the
// usage row, the shared "Memory updated" notice on every chat system, and a failed review that
// leaves the delivered answer alone. The Claude Code reviewer's own spawn is pinned, byte for
// byte, by test/memory-review-claude-spawn.test.ts.
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
ensureTestEnv();
const fake = await import("./runtime-fake.js");
const backend = await fake.useFakeRuntime();

const { upsertChannelEntry, saveChannelMeta, setUser } = await import("../src/config/store.js");
const { saveSettings, settingsForApi } = await import("../src/config/settings.js");
const { readUsage } = await import("../src/gateway/usage.js");
const { readEvents } = await import("../src/util/logger.js");
const { effectiveWorkDir } = await import("../src/gateway/folders.js");
const { saveSession } = await import("../src/gateway/sessions.js");
const { mintedCapabilityClaims } = await import("../src/gateway/mcp-capability.js");
const { liveSnapshot } = await import("../src/gateway/egress/liveness.js");
const { runCodex } = await import("../src/engines/codex.js");
const registry = await import("../src/engines/registry.js");
const { HARNESS_IDS } = await import("../src/engines/license-state.js");
const { PLATFORM_IDS, platformOr } = await import("../src/platforms/registry.js");
const { qualifyConversationId } = await import("../src/platforms/ids.js");
const hooks = await import("../src/gateway/turn-hooks.ts");
const review = await import("../src/gateway/memory-review.js");

type Row = Record<string, any>;
const fakeTarget = fake.fakeTarget as (backend: unknown, slug: string, meta: Row) => Row;
const runMemoryReview = review.runMemoryReview as (args: Row) => Promise<Row>;
const reviewLicenseCandidates = review.reviewLicenseCandidates as (meta: Row) => string[];
const [CLAUDE, CODEX] = HARNESS_IDS as unknown as string[];
// The ONE fixed model the Codex adapter declares for its utility turn, read off the manifest.
const codexReviewModel = () => String(registry.utilityTurnOf(CODEX)?.model || "");
const AUTHOR = "U_CODEX_REVIEW";
const THREAD_SESSION = "thread-own-codex-session-0001";

function settings(extra: Row = {}) {
  review.resetMemoryReviewState();
  saveSettings({ agentMemory: true, memoryReviewEvery: 1, memoryReviewNotify: true, memoryReviewModel: "", memoryReviewCodexModel: "", engineLicenses: [], engineEnabled: { claude: true, codex: true }, ...extra });
}

async function channel(id: string, name: string, over: Row = {}) {
  await setUser(AUTHOR, { name: "Alex", approved: true, isAdmin: false });
  const platform = over.platform || "";
  const entry = await upsertChannelEntry(id, { name, type: "channel", ...(platform ? { platform } : {}) });
  // The thread runs on its own model; the reviewer must never take it.
  const meta: Row = { channelId: id, name, type: "channel", template: "custom", engine: CODEX, model: "gpt-6.2-sol", approvedEngines: [`harness:${CODEX}`], cleanMode: false, allowNetwork: false, memory: true, ...over };
  await saveChannelMeta(entry.slug, meta);
  await mkdir(effectiveWorkDir(entry.slug, meta), { recursive: true });
  return { entry, meta };
}

// A chat connector that records what it is asked to post (platforms/notify.js `asConnector`).
function connector(platform: string) {
  const posts: Row[] = [];
  return { posts, client: { platform, capabilities: platformOr(platform).capabilities, post: async (payload: Row) => { posts.push(payload); return { messageId: `m${posts.length}`, conversationId: payload.conversationId, threadKey: payload.threadKey }; } } };
}

// Every review here runs on the fake backend: the queue's default resolver is the real container
// runtime, which a test must never reach.
const onFake = (slug: string, m: Row) => fakeTarget(backend, slug, m);

// The value following `flag` in argv, for every occurrence.
const valuesOf = (args: string[], flag: string) => args.flatMap((arg, i) => (args[i - 1] === flag ? [arg] : []));

test("a Codex-only conversation is reviewed by Codex: fresh ephemeral exec, read-only, never asks, only the narrowed gateway server, the fixed model", async () => {
  settings();
  const { entry, meta } = await channel("C_CODEX_REVIEW", "codex-review");
  // The thread already has a Codex session of its own: the reviewer must never resume or fork it.
  await saveSession(entry.slug, "7200.001", THREAD_SESSION, CODEX);
  const { posts, client } = connector(meta.platform || "slack");
  let runner: Row = {};
  let live: Row[] = [];
  const spawnsBefore = backend.calls.spawn.length;
  const leasesBefore = backend.calls.leases.length;
  const out = await runMemoryReview({
    client, channelId: "C_CODEX_REVIEW", slug: entry.slug, threadKey: "7200.001", authorId: AUTHOR, meta,
    resolveTarget: onFake,
    fetchTranscript: async () => "Alex: from now on keep replies short CODEX_STUB_MEMORY_SAVE\nRobin: Understood.",
    run: async (options: Row) => {
      runner = options;
      live = liveSnapshot().filter((row: Row) => row.channelId === "C_CODEX_REVIEW");
      return runCodex(options as Parameters<typeof runCodex>[0]);
    },
  });
  assert.equal(out.skipped, undefined, `the review ran: ${JSON.stringify({ ...out, result: undefined })}`);

  // What the reviewer handed the Codex runner: a fresh, ephemeral, read-only, never-asking run with
  // nothing optional — no Composio identity, no Make toolbox, no custom or catalog connection, no
  // plugin package, no personal skill, no channel secret, no attachment, never the admin bypass.
  assert.equal(runner.isNewSession, true);
  assert.equal(runner.ephemeral, true);
  assert.notEqual(runner.sessionId, THREAD_SESSION);
  assert.equal(runner.forkSourceSessionId, "");
  assert.equal(runner.writable, false);
  assert.equal(runner.autoApprove, false);
  assert.equal(runner.dangerouslySkip, false);
  assert.equal(runner.clean, false);
  assert.equal(runner.networkMode, "off", "the conversation's network switch, compiled as for an ordinary Codex turn");
  assert.deepEqual(runner.extraEnv, {});
  assert.equal(runner.composioUserEndpoint, null);
  assert.equal(runner.composioEndpoint, null);
  assert.equal(runner.composioUserToken, "");
  assert.equal(runner.composioToken, "");
  assert.equal(runner.makeToolboxUrl, "");
  assert.deepEqual(runner.customMcps, {});
  assert.deepEqual(runner.codexMcpPolicy.apps, []);
  assert.ok(runner.codexMcpPolicy.servers.every((server: Row) => !server.enabled), "no catalog or plugin server is switched on");
  assert.equal(runner.personalSkills, null);
  assert.deepEqual(runner.pluginSkills, []);
  assert.deepEqual(runner.attachments, []);
  assert.equal(runner.model, codexReviewModel());
  assert.equal(runner.effort, "");
  assert.equal(runner.target.meta.engine, CODEX, "the target is re-pointed at the license that reviews");

  // The capability the gateway server carries: the memory-review toolset, as the reviewer origin.
  const claims = mintedCapabilityClaims(runner.gatewayCapability);
  assert.equal(claims.toolset, review.REVIEW_TOOLSET);
  assert.equal(claims.origin, review.REVIEW_ORIGIN);
  assert.equal(claims.channelId, "C_CODEX_REVIEW");
  assert.ok(!claims.remoteMcps || !Object.keys(claims.remoteMcps).length, "no relayed remote server is granted");

  // The process the runtime backend was asked to spawn.
  const spawns = (backend.calls.spawn as Row[]).slice(spawnsBefore);
  assert.equal(spawns.length, 1, "one process: the reviewer");
  const spawn = spawns[0];
  const args: string[] = spawn.args;
  assert.equal(spawn.cmd, "codex");
  assert.deepEqual(args.slice(0, 2), ["exec", "--ephemeral"], "a fresh ephemeral exec");
  assert.ok(!args.includes("resume") && !args.includes("fork"));
  assert.ok(!JSON.stringify(args).includes(THREAD_SESSION), "the thread's own session id is never passed");
  assert.deepEqual(valuesOf(args, "--sandbox"), ["read-only"]);
  assert.ok(!args.includes("--dangerously-bypass-approvals-and-sandbox"));
  const overrides = valuesOf(args, "-c");
  assert.ok(overrides.includes('approval_policy="never"'), "an approval policy that can never prompt");
  assert.ok(!overrides.some((value) => value.startsWith("approvals_reviewer")));
  // Codex's own hosted web search and its subagents are off: the twins of the tools the Claude
  // Code utility turn denies (WebSearch, Agent/Task).
  for (const off of ['web_search="disabled"', "features.multi_agent=false", "features.multi_agent_v2=false"]) assert.ok(overrides.includes(off), off);
  assert.deepEqual(valuesOf(args, "-m"), [codexReviewModel()], "the harness's fixed review model, never the thread's");
  assert.ok(!args.includes(meta.model));
  assert.ok(overrides.includes("apps._default.enabled=false"));
  assert.ok(!overrides.some((value) => /^apps\.(?!_default\.)/.test(value)), "no runtime app is enabled");
  const servers = new Set(overrides.filter((value) => value.startsWith("mcp_servers.")).map((value) => value.split(".")[1]));
  assert.deepEqual([...servers], ["gateway"], "the gateway control server and nothing else");
  assert.ok(!args.includes("-i"), "no attachment");
  assert.ok(!spawn.env.CG_GATEWAY_CAPABILITY || spawn.env.CG_GATEWAY_CAPABILITY === runner.gatewayCapability);

  // One id for the lease the idle reaper counts and the process group; egress liveness as the review.
  const leases = backend.calls.leases.slice(leasesBefore) as Row[];
  assert.deepEqual(leases.map((lease) => [lease.kind, lease.id, lease.released]), [["review", spawn.runId, true]]);
  assert.deepEqual(live.map((row) => [row.kind, row.ownerId, row.onBehalfOf, row.id]), [["review", "", AUTHOR, spawn.runId]]);

  // The shared tail: the save counted from the tool call, the usage row, the audit row, the notice.
  assert.equal(out.saved, 1);
  const usage = (await readUsage({ channelId: "C_CODEX_REVIEW" }) as Row[]).filter((row) => row.taskKind === "memory_review");
  assert.deepEqual(usage.map((row) => [row.engine, row.model, row.taskKind]), [[CODEX, codexReviewModel(), "memory_review"]]);
  const audit = (readEvents({ limit: 500 }) as Row[]).filter((row) => row.event === "memory_review" && row.channel === "C_CODEX_REVIEW");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].saved, 1);
  assert.deepEqual(posts.map((post) => [post.conversationId, post.threadKey, post.text]), [["C_CODEX_REVIEW", "7200.001", "🧠 Memory updated — Alex prefers short replies."]]);
  assert.doesNotMatch(posts[0].text, /codex|claude/i, "the notice names no harness");
});

test("the Codex review model is a gateway setting with the adapter's small default, exposed beside the Claude one", async () => {
  settings({ memoryReviewCodexModel: "gpt-5.6-luna", memoryReviewModel: "sonnet" });
  assert.equal(settingsForApi().memoryReviewCodexModel, "gpt-5.6-luna");
  assert.equal(settingsForApi().memoryReviewModel, "sonnet");
  const { entry, meta } = await channel("C_CODEX_REVIEW_MODEL", "codex-review-model");
  const before = backend.calls.spawn.length;
  const out = await runMemoryReview({
    channelId: "C_CODEX_REVIEW_MODEL", slug: entry.slug, threadKey: "7200.101", authorId: AUTHOR, meta,
    resolveTarget: onFake,
    fetchTranscript: async () => "Alex: we always deploy from main\nRobin: Noted.",
  });
  assert.equal(out.skipped, undefined);
  const spawn = (backend.calls.spawn as Row[]).slice(before).at(-1) as Row;
  assert.deepEqual(valuesOf(spawn.args, "-m"), ["gpt-5.6-luna"]);
  const usage = (await readUsage({ channelId: "C_CODEX_REVIEW_MODEL" }) as Row[]).filter((row) => row.taskKind === "memory_review");
  assert.equal(usage.at(-1)?.model, "gpt-5.6-luna");
  // Blank returns to the harness's own default; the Claude reviewer keeps its own setting.
  settings();
  assert.equal(settingsForApi().memoryReviewCodexModel, codexReviewModel());
  // One source for each default: Settings shows the model the Claude Code adapter declares, which
  // is the one its reviewer runs on.
  assert.equal(settingsForApi().memoryReviewModel, String(registry.utilityTurnOf(CLAUDE)?.model || ""));
  assert.ok(settingsForApi().memoryReviewModel);
  assert.ok(codexReviewModel(), "the Codex adapter declares a default");
  assert.ok((registry.adapterFor(CODEX)?.models as Row[]).some((model) => model.value === codexReviewModel()), "the default is one of the adapter's own models");
});

test("which harness reviews: Claude Code when approved, else Codex when approved, else nobody", async () => {
  settings();
  assert.deepEqual(reviewLicenseCandidates({}), [CLAUDE], "no restriction: Claude Code, as before");
  assert.deepEqual(reviewLicenseCandidates({ approvedEngines: [`harness:${CLAUDE}`] }), [CLAUDE], "Claude Code only");
  assert.deepEqual(reviewLicenseCandidates({ approvedEngines: [`harness:${CODEX}`] }), [CODEX], "Codex only");
  assert.deepEqual(reviewLicenseCandidates({ approvedEngines: [CLAUDE, CODEX] }), [CLAUDE], "both: Claude Code");
  assert.deepEqual(reviewLicenseCandidates({ approvedEngines: ["qwen"] }), [], "Qwen only: it declares no utility turn");
  // Neither harness's own sign-in, only licenses that declare no utility turn (a dedicated login).
  const undeclared = registry.ENGINE_IDS.filter((id: string) => id !== CODEX && registry.harnessOf(id) === CODEX && !registry.utilityTurnOf(id));
  assert.ok(undeclared.length, "the build ships a Codex license without a utility turn");
  assert.deepEqual(reviewLicenseCandidates({ approvedEngines: undeclared }), [], "neither");
  assert.equal(registry.utilityTurnOf("qwen"), null);

  // Nothing approved that can review: skipped, and nothing is spawned or run.
  const { entry, meta } = await channel("C_CODEX_REVIEW_QWEN", "codex-review-qwen", { engine: "qwen", approvedEngines: ["qwen"] });
  const before = backend.calls.spawn.length;
  const out = await runMemoryReview({
    channelId: "C_CODEX_REVIEW_QWEN", slug: entry.slug, threadKey: "7200.201", authorId: AUTHOR, meta,
    resolveTarget: onFake,
    fetchTranscript: async () => "Alex: remember that we prefer tabs",
    run: async () => { throw new Error("must not run"); },
  });
  assert.deepEqual(out, { skipped: "harness-not-approved", saved: 0 });
  assert.equal(backend.calls.spawn.length, before);
});

test("a harness the operator switched off never reviews: Claude Code off moves the review to Codex, Codex off skips it", async () => {
  // A Codex-only deployment: Claude Code is switched off in Settings.
  settings({ engineEnabled: { [CLAUDE]: false, [CODEX]: true } });
  assert.deepEqual(reviewLicenseCandidates({}), [CODEX], "no restriction: the enabled harness reviews");
  assert.deepEqual(reviewLicenseCandidates({ approvedEngines: [CLAUDE, CODEX] }), [CODEX], "both approved: Codex, never the switched-off Claude Code");
  assert.deepEqual(reviewLicenseCandidates({ approvedEngines: [`harness:${CLAUDE}`] }), [], "only Claude Code approved, and it is off: nobody");
  const both = await channel("C_CODEX_REVIEW_CLAUDE_OFF", "codex-review-claude-off", { approvedEngines: [CLAUDE, CODEX] });
  let before = backend.calls.spawn.length;
  const reviewed = await runMemoryReview({
    channelId: "C_CODEX_REVIEW_CLAUDE_OFF", slug: both.entry.slug, threadKey: "7200.251", authorId: AUTHOR, meta: both.meta,
    resolveTarget: onFake,
    fetchTranscript: async () => "Alex: from now on keep replies short CODEX_STUB_MEMORY_SAVE\nRobin: Understood.",
  });
  assert.equal(reviewed.skipped, undefined, JSON.stringify({ ...reviewed, result: undefined }));
  assert.deepEqual((backend.calls.spawn as Row[]).slice(before).map((spawn) => spawn.cmd), ["codex"], "Codex reviewed; Claude Code was never spawned");

  // Codex switched off: a Codex-only conversation gets no review, and nothing is spawned.
  settings({ engineEnabled: { [CLAUDE]: true, [CODEX]: false } });
  assert.deepEqual(reviewLicenseCandidates({ approvedEngines: [`harness:${CODEX}`] }), []);
  const only = await channel("C_CODEX_REVIEW_CODEX_OFF", "codex-review-codex-off");
  before = backend.calls.spawn.length;
  const skipped = await runMemoryReview({
    channelId: "C_CODEX_REVIEW_CODEX_OFF", slug: only.entry.slug, threadKey: "7200.252", authorId: AUTHOR, meta: only.meta,
    resolveTarget: onFake,
    fetchTranscript: async () => "Alex: remember that we deploy on Fridays",
    run: async () => { throw new Error("must not run"); },
  });
  assert.deepEqual(skipped, { skipped: "harness-not-approved", saved: 0 });
  assert.equal(backend.calls.spawn.length, before);
});

test("a Codex license the conversation does not approve is never used, and the approved one is tried in the pool order", async () => {
  settings();
  const { createLicense } = await import("../src/config/engine-licenses.js");
  const first = createLicense({ kind: "codex-login", label: "Review seat A", type: "business" }) as unknown as Row;
  const second = createLicense({ kind: "codex-login", label: "Review seat B", type: "business" }) as unknown as Row;
  saveSettings({ engineEnabled: { claude: true, codex: true, [first.id]: true, [second.id]: true } });
  assert.equal(registry.utilityTurnOf(first.id)?.engine, first.id, "an added ChatGPT sign-in declares its own utility turn");
  assert.deepEqual(reviewLicenseCandidates({ approvedEngines: [`harness:${CODEX}`] }), [CODEX, ...registry.ENGINE_IDS.filter((id: string) => id === first.id || id === second.id)]);
  assert.deepEqual(reviewLicenseCandidates({ approvedEngines: [second.id] }), [second.id], "only the approved license: never the default sign-in, never another license");
  // Approved but not signed in here: the review is skipped with the reason, never moved to the
  // gateway's own Codex sign-in or to the license the conversation did not approve.
  const { entry, meta } = await channel("C_CODEX_REVIEW_SEAT", "codex-review-seat", { engine: second.id, approvedEngines: [second.id] });
  const before = backend.calls.spawn.length;
  const out = await runMemoryReview({
    channelId: "C_CODEX_REVIEW_SEAT", slug: entry.slug, threadKey: "7200.301", authorId: AUTHOR, meta,
    resolveTarget: onFake,
    fetchTranscript: async () => "Alex: from now on reply in English",
    run: async () => { throw new Error("must not run"); },
  });
  assert.deepEqual(out, { skipped: `no-container-${registry.adapterFor(second.id)?.cli}-credential`, saved: 0 });
  assert.equal(backend.calls.spawn.length, before);
});

test("a failing Codex review never touches the delivered answer: logged, nothing posted", async () => {
  settings();
  const { entry, meta } = await channel("C_CODEX_REVIEW_FAIL", "codex-review-fail");
  const { posts, client } = connector("slack");
  const job = review.maybeQueueMemoryReview({
    client, channelId: "C_CODEX_REVIEW_FAIL", slug: entry.slug, threadKey: "7200.401", authorId: AUTHOR, meta, resolveTarget: onFake,
    userText: "from now on always answer in bullet points", savedInTurn: false,
    fetchTranscript: async () => "Alex: from now on always answer in bullet points CODEX_STUB_FAIL_GENERIC",
  });
  assert.ok(job, "queued");
  const result = await job as Row;
  assert.equal(result.saved, 0);
  assert.ok(result.error, "the failure is reported to the queue, not thrown into the turn");
  assert.deepEqual(posts, []);
  const errors = (readEvents({ limit: 500 }) as Row[]).filter((row) => row.event === "memory_review_error" && row.channel === "C_CODEX_REVIEW_FAIL");
  assert.equal(errors.length, 1);
});

test("every chat system's post-turn hook reaches the Codex reviewer, and the notice goes back into that conversation", async () => {
  for (const platform of PLATFORM_IDS as string[]) {
    settings();
    const channelId = qualifyConversationId(platform, `CODEX_REVIEW_${platform.toUpperCase()}`);
    const { entry, meta } = await channel(channelId, `codex-review-${platform}`, { platform });
    const { posts, client } = connector(platform);
    const before = backend.calls.spawn.length;
    const job = hooks.queueTurnMemoryReview({
      client, channelId, slug: entry.slug, threadKey: `${platform}-thread`, authorId: AUTHOR, meta,
      userText: "from now on keep replies short", savedInTurn: false,
      fetchTranscript: async () => "Alex: from now on keep replies short CODEX_STUB_MEMORY_SAVE\nRobin: Understood.",
    } as Parameters<typeof hooks.queueTurnMemoryReview>[0], (args: Row) => review.maybeQueueMemoryReview({ ...args, resolveTarget: onFake }));
    assert.ok(job, `${platform}: a review was queued`);
    const out = await job as Row;
    assert.equal(out.saved, 1, `${platform}: ${JSON.stringify({ ...out, result: undefined })}`);
    const spawn = (backend.calls.spawn as Row[]).slice(before).at(-1) as Row;
    assert.equal(spawn.cmd, "codex", `${platform}: Codex reviewed`);
    assert.deepEqual(posts.map((post) => [post.conversationId, post.threadKey, post.text]), [[channelId, `${platform}-thread`, "🧠 Memory updated — Alex prefers short replies."]], platform);
  }
});

test("the Codex runner's ephemeral switch: a fresh exec or a fork (a side question) carries it, and a resume asked to be ephemeral is refused", async () => {
  const { buildCodexArgs } = await import("../src/engines/codex.js");
  const { createFakeRuntime } = await import("./fixtures/fake-runtime-backend.js");
  const target = (createFakeRuntime as () => Row)().target();
  const argsFor = (over: Row) => buildCodexArgs({ prompt: "p", sessionId: "s-1", isNewSession: true, cwd: target.cwd, outFile: `${target.artifactDir}/tmp/out.txt`, target, ...over } as Parameters<typeof buildCodexArgs>[0]);
  assert.deepEqual(argsFor({ ephemeral: true }).slice(0, 2), ["exec", "--ephemeral"]);
  assert.ok(!argsFor({}).includes("--ephemeral"), "an ordinary turn keeps its rollout");
  assert.ok(argsFor({ ephemeral: true }).includes('web_search="disabled"'));
  const ordinary = argsFor({});
  assert.ok(!ordinary.some((arg: string) => arg.startsWith("web_search") || arg.startsWith("features.multi_agent")), "an ordinary turn keeps web search and subagents");
  assert.throws(() => argsFor({ ephemeral: true, isNewSession: false }), /never a resume/);
  // A side question (gateway/side-question.ts) forks the thread's session and writes nothing back.
  assert.deepEqual(argsFor({ ephemeral: true, forkSourceSessionId: "parent" }).slice(0, 6), ["exec", "-C", target.cwd, "fork", "parent", "--ephemeral"]);
});
