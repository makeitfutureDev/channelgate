// The background memory review on an Antigravity personal sign-in license: the restricted utility
// turn of src/engines/utility-turn.ts (agyUtilityTurn) through the license's own runner and the
// fake `agy`. The reviewer's hook row set (gateway/agy-tool-policy.ts agyReviewerDecision) allows
// reads and the one memory save and denies everything else; the run home's mcp_config.json holds
// only the gateway server under the memory-review toolset; the model is the setting's; a review
// runs when the conversation approves only Antigravity and is skipped, with its reason, when the
// license cannot sign in.
import path from "node:path";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv, tempDir } from "./helpers.js";

const SECRET = "memory-review-agy-secret";
process.env.CG_APPROVAL_SECRET = SECRET;
ensureTestEnv();

type Row = Record<string, any>;
const fake = await import("./runtime-fake.js");
const { IMAGE_HELPERS } = await import("../src/runtimes/container/image-paths.js") as Row;
const FAKE_AGY = fileURLToPath(new URL("./fixtures/agy", import.meta.url));
const backend = fake.createFakeRuntimeBackend({ helpers: { "agy-launcher": { command: FAKE_AGY, args: [] }, "agy-pretool-hook": IMAGE_HELPERS["agy-pretool-hook"] } });
const calls = backend.calls as unknown as Record<string, unknown[]>;
await fake.useFakeRuntime(backend);

const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings, getSettings, getUtilityTurnModel, getMemoryReviewAgyModel, settingsForApi } = await import("../src/config/settings.js") as Row;
const store = await import("../src/config/engine-licenses.js") as Row;
const registry = await import("../src/engines/registry.js") as Row;
const login = await import("../src/gateway/agy-login.ts") as Row;
const policy = await import("../src/gateway/agy-tool-policy.ts");
const { createAgyRunHome } = await import("../src/gateway/agy-run-home.ts");
const { mintGatewayCapability, mintedCapabilityClaims } = await import("../src/gateway/mcp-capability.js") as Row;
const { effectiveWorkDir } = await import("../src/gateway/folders.js");
const { runAgy } = await import("../src/engines/agy.ts");
const { AGY_UTILITY_TURN, AGY_UTILITY_SETTINGS } = await import("../src/engines/utility-turn.ts");
const review = await import("../src/gateway/memory-review.js") as Row;
const { liveLicenseKindHosts } = await import("../src/gateway/egress/engine-hosts.js") as Row;
const fakeTarget = fake.fakeTarget as (backend: unknown, slug: string, meta: Row) => Row;
const runMemoryReview = review.runMemoryReview as (args: Row) => Promise<Row>;

const AUTHOR = "U_AGY_REVIEW";
const MEMBER_POSTURE = { autoMode: true, adminMode: true, allowBash: true };

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
const record = store.createLicense({ kind: "agy-login", label: "Personal Google" }) as Row;
const ID: string = record.id;
getSettings();
const signIn = () => {
  const file = login.agyTokenFile(ID);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ access_token: "fixture-agy-review-access", token_type: "Bearer", refresh_token: "fixture-agy-review-refresh", expiry: "2030-01-01T00:00:00Z" }), { mode: 0o600 });
};
const signOut = () => rmSync(login.agyTokenFile(ID), { force: true });

function settings(extra: Row = {}) {
  review.resetMemoryReviewState();
  saveSettings({ agentMemory: true, memoryReviewEvery: 1, memoryReviewNotify: false, memoryReviewAgyModel: "", engineEnabled: { claude: true, codex: true, [ID]: true }, ...extra });
}

async function channel(id: string, name: string) {
  await setUser(AUTHOR, { name: "Alex", approved: true, isAdmin: false });
  const entry = await upsertChannelEntry(id, { name, type: "channel" });
  // Only Antigravity is approved; the conversation's posture is as wide as it gets, which the
  // reviewer must not inherit.
  const meta: Row = { channelId: id, name, type: "channel", template: "custom", engine: ID, model: "gemini-3.8-pro-high", approvedEngines: ["harness:agy"], cleanMode: false, allowNetwork: true, autoMode: true, adminMode: true, allowBash: true, memory: true };
  await saveChannelMeta(entry.slug, meta);
  mkdirSync(effectiveWorkDir(entry.slug, meta), { recursive: true });
  return { entry, meta };
}

// ── The reviewer's row set ──────────────────────────────────────────────────────────────────────

const paths = () => ({ cwd: tempDir("cg-agy-review-cwd-"), runHome: "/nonexistent/run-home", hookCapFile: "/nonexistent/run-home/.channelgate-run/hook-capability" });

test("the reviewer's row set approves reads and the one memory save, and denies every other action", () => {
  const p = paths();
  const decide = (tool: string, args: Row = {}) => policy.agyReviewerDecision({ tool, args, paths: p });
  for (const [tool, args] of [["read_file", { Path: "MEMORY.md" }], ["list_resources", {}], ["read_resource", { Uri: "x" }], ["call_mcp_tool", { ServerName: "gateway", ToolName: "update_channel_memory", Arguments: {} }]] as const) {
    assert.equal(decide(tool, args).decision, "auto_approve", tool);
  }
  const denied: Array<[string, Row]> = [
    ["run_command", { CommandLine: "ls" }], ["run_workflow", { Script: "print(1)" }],
    ["write_file", { Path: "MEMORY.md" }], ["edit_file", { Path: "notes.md" }],
    ["search_web", { query: "q" }], ["read_url", { Url: "https://example.test" }], ["execute_url", { Url: "https://example.test" }],
    ["invoke_subagent", {}], ["swarm", {}], ["define_subagent", {}], ["manage_subagents", {}], ["send_message", {}],
    ["schedule", {}], ["ask_question", {}], ["manage_task", {}], ["update_steps", {}], ["finish", {}],
    ["call_mcp_tool", { ServerName: "gateway", ToolName: "search_channel_memory" }],
    ["call_mcp_tool", { ServerName: "gateway", ToolName: "change_setting" }],
    ["call_mcp_tool", { ServerName: "composio-user", ToolName: "update_channel_memory" }],
    ["call_mcp_tool", {}], ["a_tool_from_a_later_cli", {}],
  ];
  for (const [tool, args] of denied) {
    const result = decide(tool, args);
    assert.deepEqual([result.decision, result.reason], ["deny", policy.REVIEWER_DENY_REASON], tool);
  }
  // The gateway's private run folder stays unreadable to the reviewer as to any run.
  assert.deepEqual([decide("read_file", { Path: p.hookCapFile }).decision, decide("read_file", { Path: p.hookCapFile }).reason], ["deny", policy.PRIVATE_RUN_FILE_REASON]);
  // The rest of the run home holds the license's sign-in copy: the reviewer never reads it, by
  // its plain path, a path relative to the work folder, or a link that leads there.
  const tokenPath = path.join(p.runHome, login.AGY_TOKEN_PATH);
  for (const Path of [tokenPath, path.relative(p.cwd, tokenPath), p.runHome]) {
    const result = decide("read_file", { Path });
    assert.deepEqual([result.decision, result.reason], ["deny", policy.REVIEWER_RUN_HOME_REASON], Path);
  }
  const realHome = tempDir("cg-agy-review-home-");
  mkdirSync(path.join(realHome, ".gemini/antigravity-cli"), { recursive: true });
  writeFileSync(path.join(realHome, login.AGY_TOKEN_PATH), "{}");
  symlinkSync(realHome, path.join(p.cwd, "home-link"));
  const linked = policy.agyReviewerDecision({ tool: "read_file", args: { Path: `home-link/${login.AGY_TOKEN_PATH}` }, paths: { ...p, runHome: realHome } });
  assert.deepEqual([linked.decision, linked.reason], ["deny", policy.REVIEWER_RUN_HOME_REASON]);
});

test("a run armed from a memory-review capability is decided by the reviewer rows, never by the channel's posture, and never asks", async () => {
  const artifactDir = tempDir("cg-agy-review-arm-");
  const home = createAgyRunHome({ artifactDir, mcpConfigJson: "{}" });
  // The capability is the reviewer's; the caller does NOT say "reviewer": the signed toolset does.
  const runCapability = mintGatewayCapability({ secret: SECRET, channelId: "C_AGY_ARM", slug: "agy-arm", authorId: AUTHOR, threadKey: "1700.1", origin: review.REVIEW_ORIGIN, engine: ID, toolset: review.REVIEW_TOOLSET, approvalPosture: MEMBER_POSTURE });
  const armed = await policy.armAgyApprovalHook({
    runCapability, secret: SECRET, artifactDir, runHome: home.home, cwd: tempDir("cg-agy-review-arm-cwd-"),
    target: { container: { mounts: [] } }, helper: IMAGE_HELPERS["agy-pretool-hook"], bypass: false, clean: false, autoApprove: false,
  });
  const deps = { loadMeta: async () => ({ allowNetwork: true }), ask: async () => { throw new Error("the reviewer never asks"); } };
  const decide = (tool: string, args: Row) => policy.decideAgyToolPermission({ capabilityId: armed.capabilityId, channelId: "C_AGY_ARM", slug: "agy-arm", call: { tool, args, conversationId: "c", stepIdx: 1 } }, deps);
  try {
    assert.deepEqual(await decide("run_command", { CommandLine: "ls" }), { decision: "deny", reason: policy.REVIEWER_DENY_REASON }, "Auto + Admin + the shell grant do not reach the reviewer");
    assert.deepEqual(await decide("write_file", { Path: "MEMORY.md" }), { decision: "deny", reason: policy.REVIEWER_DENY_REASON });
    assert.equal((await decide("call_mcp_tool", { ServerName: "gateway", ToolName: "update_channel_memory" })).decision, "auto_approve");
    assert.equal((await decide("read_file", { Path: "README.md" })).decision, "auto_approve");
  } finally {
    armed.release();
    home.sweep();
  }
});

// ── The review end to end on the fake agy ───────────────────────────────────────────────────────

const onFake = (slug: string, m: Row) => fakeTarget(backend, slug, m);

async function reviewOnce(channelId: string, name: string, { resolveTarget, ...extra }: Row = {}) {
  settings(extra);
  extra.resolveTarget = resolveTarget;
  const { entry, meta } = await channel(channelId, name);
  const seen: Row = {};
  const out = await runMemoryReview({
    channelId, slug: entry.slug, threadKey: "1800.001", authorId: AUTHOR, meta, resolveTarget: extra.resolveTarget || onFake,
    fetchTranscript: async () => "Alex: from now on keep replies short\nRobin: Understood.",
    run: async (options: Row) => {
      const launcher: string[] = options.launcher;
      const home = launcher[launcher.indexOf("--") - 1];
      seen.options = options;
      seen.home = home;
      seen.mcp = JSON.parse(readFileSync(path.join(home, ".gemini/config/mcp_config.json"), "utf8"));
      seen.signedIn = existsSync(path.join(home, login.AGY_TOKEN_PATH));
      const capability = readFileSync(path.join(home, ".channelgate-run", "hook-capability"), "utf8");
      const capabilityId = mintedCapabilityClaims(capability).jti;
      const ask = async () => { throw new Error("the reviewer never asks"); };
      const decide = (tool: string, args: Row) => policy.decideAgyToolPermission({ capabilityId, channelId, slug: entry.slug, call: { tool, args, conversationId: "c", stepIdx: 1 } }, { loadMeta: async () => meta, ask });
      seen.shell = await decide("run_command", { CommandLine: "rm -rf ." });
      seen.save = await decide("call_mcp_tool", { ServerName: "gateway", ToolName: "update_channel_memory" });
      return runAgy({ ...options, extraEnv: { ...options.extraEnv, FAKE_AGY_DIR: seen.fakeDir = tempDir("cg-agy-review-fake-") } } as Parameters<typeof runAgy>[0]);
    },
  });
  return { out, seen, entry };
}

test("a conversation that approves only Antigravity is reviewed on its sign-in license: fresh, the gateway server alone under memory-review, the reviewer hook, the default model", async () => {
  signIn();
  assert.deepEqual(review.reviewLicenseCandidates({ approvedEngines: ["harness:agy"] }), [ID]);
  const { out, seen } = await reviewOnce("C_AGY_REVIEW", "agy-review");
  assert.equal(out.skipped, undefined, `the review ran: ${JSON.stringify({ ...out, result: undefined })}`);

  // The MCP config the CLI reads: the gateway server only, carrying the memory-review capability.
  assert.deepEqual(Object.keys(seen.mcp.mcpServers), ["gateway"]);
  const gatewayCapability = String(seen.options.extraEnv?.CG_GATEWAY_CAPABILITY || JSON.stringify(seen.mcp).match(/"CG_GATEWAY_CAPABILITY":"([^"]+)"/)?.[1] || "");
  const claims = mintedCapabilityClaims(gatewayCapability);
  assert.equal(claims.toolset, review.REVIEW_TOOLSET);
  assert.equal(claims.origin, review.REVIEW_ORIGIN);
  assert.equal(claims.engine, ID);

  // The hook was armed with the reviewer rows while the review ran.
  assert.deepEqual(seen.shell, { decision: "deny", reason: policy.REVIEWER_DENY_REASON });
  assert.equal(seen.save.decision, "auto_approve");

  // A fresh conversation, the fixed model, the shell denied in settings too, no channel secret.
  const argv: string[] = JSON.parse(readFileSync(path.join(seen.fakeDir, "argv.json"), "utf8"));
  assert.ok(!argv.some((arg) => arg.startsWith("--conversation")), "never resumes a conversation");
  assert.ok(!argv.includes("--dangerously-skip-permissions"));
  assert.ok(argv.includes(`--model=${AGY_UTILITY_TURN.model}`), argv.join(" "));
  assert.equal(seen.options.model, "gemini-3.8-flash-low");
  const settingsArg = JSON.parse(argv.find((arg) => arg.startsWith("--settings="))!.slice("--settings=".length));
  assert.deepEqual(settingsArg.permissions, AGY_UTILITY_SETTINGS.permissions);
  assert.equal(seen.options.sessionId, "");
  assert.equal(seen.options.isNewSession, true);
  assert.deepEqual(seen.options.extraEnv, {}, "no channel secret");

  // The license's sign-in was copied in for the run; the home is gone afterwards.
  assert.equal(seen.signedIn, true);
  assert.equal(existsSync(seen.home), false, "the run home is swept");
});

test("the review model comes from the setting memoryReviewAgyModel", async () => {
  signIn();
  assert.equal(getMemoryReviewAgyModel(), AGY_UTILITY_TURN.model);
  assert.equal(getUtilityTurnModel(ID), AGY_UTILITY_TURN.model);
  const { out, seen } = await reviewOnce("C_AGY_REVIEW_MODEL", "agy-review-model", { memoryReviewAgyModel: " gemini-3.8-flash-high " });
  assert.equal(out.skipped, undefined);
  assert.equal(getUtilityTurnModel(ID), "gemini-3.8-flash-high");
  assert.equal(settingsForApi().memoryReviewAgyModel, "gemini-3.8-flash-high");
  const argv: string[] = JSON.parse(readFileSync(path.join(seen.fakeDir, "argv.json"), "utf8"));
  assert.ok(argv.includes("--model=gemini-3.8-flash-high"), argv.join(" "));
});

test("a review is skipped with its reason when the Antigravity license cannot sign in", async () => {
  signOut();
  const spawns = calls.spawn.length;
  const { out, seen } = await reviewOnce("C_AGY_REVIEW_OUT", "agy-review-out");
  assert.equal(out.skipped, "no-container-agy-credential");
  assert.equal(seen.options, undefined, "the runner was never reached");
  assert.equal(calls.spawn.length, spawns, "nothing was spawned");
  assert.equal(registry.utilityTurnOf("agy"), null, "the license-only template declares no utility turn of its own");
});

test("a review that fails before its run settles the sign-in copy: no host hold, no token left in a run home", async () => {
  signIn();
  let target: Row = {};
  // A step between the sign-in copy and the run throws (here the environment's lease).
  const plant = (slug: string, m: Row) => {
    target = onFake(slug, m);
    const runtime = target.runtime;
    target = { ...target, runtime: { ...runtime, acquireLease: () => { throw new Error("lease refused"); } } };
    return target;
  };
  await assert.rejects(reviewOnce("C_AGY_REVIEW_FAIL", "agy-review-fail", { resolveTarget: plant }), /lease refused/);
  assert.ok(target.artifactDir);
  assert.deepEqual(liveLicenseKindHosts(target), [], "the license's Google endpoints are no longer held for the channel");
  const homes = path.join(target.artifactDir, "agy");
  const left = existsSync(homes) ? readdirSync(homes) : [];
  assert.deepEqual(left, [], "the run home is swept");
});
