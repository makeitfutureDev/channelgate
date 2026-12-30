// Antigravity's approval hook end to end: the hook process (src/gateway/hooks/agy-pretool.ts) over
// the control socket, the hook capability whose only tool is the decision, the daemon's policy
// asking a card through the approval IPC with the run's signed posture, the remember guard fed by
// the engine stream, and the hook staged into the image.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureTestEnv, tempDir, trackTempDir } from "./helpers.js";

ensureTestEnv();
const SECRET = "agy-approval-hook-secret";
process.env.CG_APPROVAL_SECRET = SECRET;

type Row = Record<string, any>;
const load = (name: string) => import(name);
const hook = await import("../src/gateway/hooks/agy-pretool.ts");
const { setUser, upsertChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { mintGatewayCapability, verifyGatewayCapability, mintApprovalHookCapability, APPROVAL_HOOK_TOOLSET } = await load("../src/gateway/mcp-capability.js");
const { createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc } = await load("../src/mcp/gateway-server.js");
const { startMcpSocketServer, stopMcpSocketServer } = await load("../src/mcp/socket-server.js");
const { markLive } = await load("../src/gateway/egress/liveness.js");
const { createAgyRunHome, installAgyApprovalHook, agyApprovalHookEntry, AGY_HOOK_TIMEOUT_SECONDS } = await import("../src/gateway/agy-run-home.ts");
const policy = await import("../src/gateway/agy-tool-policy.ts");
const { resolveBundleClosure, BUNDLE_ENTRIES } = await load("../src/runtimes/container/image-bundle.js");
const { IMAGE_HELPERS } = await load("../src/runtimes/container/image-paths.js");
const { HELPER_COMMANDS } = await load("../src/runtimes/contract.js");

const HOOK_SCRIPT = fileURLToPath(new URL("../src/gateway/hooks/agy-pretool.ts", import.meta.url));
const REPO = fileURLToPath(new URL("..", import.meta.url));
const CHANNEL = "C_AGY_HOOK", SLUG = "agy-hook", MEMBER = "U_AGY_HOOK_MEMBER", THREAD = "1700000000.000100";
const stdinFor = (name: string, args: Row, extra: Row = {}) => JSON.stringify({ conversationId: "conv-1", rootConversationId: "conv-1", stepIdx: 2, toolCall: { id: "call-1", name, args }, workspacePaths: ["/w"], ...extra });

// A unix socket path is capped near 108 bytes; the scratch root is long.
const sockDir = () => trackTempDir(mkdtempSync("/tmp/cgagy-"));

// ── The hook alone, against a fake daemon ────────────────────────────────────────────────────

type Script = (message: Row, socket: Socket, send: (m: unknown) => void) => void;
async function fakeDaemon(script: Script): Promise<{ socketPath: string; server: Server; seen: Row[] }> {
  const socketPath = path.join(sockDir(), "s.sock");
  const seen: Row[] = [];
  const server = createServer((socket) => {
    let buffer = "";
    const send = (m: unknown) => socket.write(`${typeof m === "string" ? m : JSON.stringify(m)}\n`);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        const message = JSON.parse(line);
        seen.push(message);
        script(message, socket, send);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return { socketPath, server, seen };
}

const speaking = (answerText: string | ((args: Row) => string), { isError = false } = {}): Script => (message, _socket, send) => {
  if (message.channelgate === "hello") return send({ channelgate: "ready", v: 1, service: "gateway" });
  if (message.method === "initialize") return send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "f", version: "1" } } });
  if (message.method === "tools/call") {
    const text = typeof answerText === "function" ? answerText(message.params.arguments) : answerText;
    return send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) } });
  }
};

function capFile(content = "signed-cap") {
  const file = path.join(tempDir("cg-agy-hookcap-"), "cap");
  writeFileSync(file, content);
  return file;
}

test("the hook forwards the call and prints the daemon's decision", async () => {
  const daemon = await fakeDaemon(speaking((args) => JSON.stringify(args.tool === "run_command" ? { decision: "auto_approve", reason: "worker" } : { decision: "deny", reason: "no" })));
  try {
    const approved = await hook.runHook({ stdin: stdinFor("run_command", { CommandLine: "ls" }), capabilityPath: capFile(), socketPath: daemon.socketPath });
    assert.deepEqual(approved, { decision: "auto_approve", reason: "worker" });
    const hello = daemon.seen.find((m) => m.channelgate === "hello")!;
    assert.deepEqual([hello.service, hello.cap, hello.framed], ["gateway", "signed-cap", true]);
    const call = daemon.seen.find((m) => m.method === "tools/call")!;
    assert.equal(call.params.name, "tool_permission_decision");
    assert.deepEqual(call.params.arguments, { toolCallId: "call-1", tool: "run_command", args: { CommandLine: "ls" }, conversationId: "conv-1", stepIdx: 2 });
    assert.deepEqual(await hook.runHook({ stdin: stdinFor("write_file", { Path: "a" }), capabilityPath: capFile(), socketPath: daemon.socketPath }), { decision: "deny", reason: "no" });
    // Arguments agy hands over as a JSON string are read as the object they spell.
    await hook.runHook({ stdin: stdinFor("run_command", JSON.stringify({ CommandLine: "pwd" }) as any), capabilityPath: capFile(), socketPath: daemon.socketPath });
    assert.deepEqual(daemon.seen.filter((m) => m.method === "tools/call").at(-1)!.params.arguments.args, { CommandLine: "pwd" });
  } finally {
    daemon.server.close();
  }
});

test("every failure is a deny: no socket, a refused hello, a late, malformed or unknown answer, an error result, no capability, unreadable stdin", async () => {
  const stdin = stdinFor("run_command", { CommandLine: "ls" });
  const denied = async (answer: Promise<Row>, pattern: RegExp) => {
    const got = await answer;
    assert.equal(got.decision, "deny");
    assert.match(got.reason, pattern);
  };
  await denied(hook.runHook({ stdin, capabilityPath: capFile(), socketPath: path.join(sockDir(), "none.sock") }), /unreachable/);
  const refusing = await fakeDaemon((message, _s, send) => message.channelgate === "hello" && send({ channelgate: "error", v: 1, reason: "capability expired" }));
  const silent = await fakeDaemon(() => {});
  const malformed = await fakeDaemon(speaking("not json"));
  const allowing = await fakeDaemon(speaking(JSON.stringify({ decision: "allow", reason: "x" })));
  const erroring = await fakeDaemon(speaking(JSON.stringify({ decision: "auto_approve", reason: "x" }), { isError: true }));
  const garbage = await fakeDaemon((message, _s, send) => message.channelgate === "hello" && send("{oops"));
  const closing = await fakeDaemon((message, socket) => message.channelgate === "hello" && socket.end());
  try {
    await denied(hook.runHook({ stdin, capabilityPath: capFile(), socketPath: refusing.socketPath }), /refused the hook \(capability expired\)/);
    await denied(hook.runHook({ stdin, capabilityPath: capFile(), socketPath: silent.socketPath, timeoutMs: 100 }), /not decided in time/);
    await denied(hook.runHook({ stdin, capabilityPath: capFile(), socketPath: malformed.socketPath }), /malformed/);
    await denied(hook.runHook({ stdin, capabilityPath: capFile(), socketPath: allowing.socketPath }), /malformed/);
    await denied(hook.runHook({ stdin, capabilityPath: capFile(), socketPath: erroring.socketPath }), /refused the decision/);
    await denied(hook.runHook({ stdin, capabilityPath: capFile(), socketPath: garbage.socketPath }), /malformed/);
    await denied(hook.runHook({ stdin, capabilityPath: capFile(), socketPath: closing.socketPath }), /closed before deciding/);
    await denied(hook.runHook({ stdin, capabilityPath: path.join(tempDir(), "missing"), socketPath: malformed.socketPath }), /no approval capability/);
    await denied(hook.runHook({ stdin: "{not json", capabilityPath: capFile(), socketPath: malformed.socketPath }), /could not be read/);
    await denied(hook.runHook({ stdin: JSON.stringify({ toolCall: {} }), capabilityPath: capFile(), socketPath: malformed.socketPath }), /could not be read/);
  } finally {
    for (const d of [refusing, silent, malformed, allowing, erroring, garbage, closing]) d.server.close();
  }
});

function runHookProcess(stdin: string, args: string[], env: Row): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT, ...args], { env: { PATH: process.env.PATH, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.on("close", (code) => resolve({ code, stdout }));
    child.stdin.end(stdin);
  });
}

test("as a process: one JSON line on stdout, exit 0, whatever happens; the capability path comes from argv or CG_AGY_HOOK_CAP", async () => {
  const daemon = await fakeDaemon(speaking(JSON.stringify({ decision: "auto_approve", reason: "ok" })));
  try {
    const viaArgv = await runHookProcess(stdinFor("read_file", { Path: "x" }), [capFile()], { CG_MCP_SOCKET: daemon.socketPath });
    assert.deepEqual([viaArgv.code, JSON.parse(viaArgv.stdout)], [0, { decision: "auto_approve", reason: "ok" }]);
    const viaEnv = await runHookProcess(stdinFor("read_file", { Path: "x" }), [], { CG_MCP_SOCKET: daemon.socketPath, CG_AGY_HOOK_CAP: capFile() });
    assert.equal(JSON.parse(viaEnv.stdout).decision, "auto_approve");
    const broken = await runHookProcess(stdinFor("read_file", { Path: "x" }), [capFile()], { CG_MCP_SOCKET: path.join(sockDir(), "gone.sock") });
    assert.equal(broken.code, 0);
    assert.equal(JSON.parse(broken.stdout).decision, "deny");
  } finally {
    daemon.server.close();
  }
});

// ── The daemon: capability, tool surface, policy, cards ──────────────────────────────────────

test.before(async () => {
  await setUser(MEMBER, { name: "Member", approved: true });
  await upsertChannelEntry(CHANNEL, { name: SLUG, type: "channel", isDM: false });
  await saveChannelMeta(SLUG, { channelId: CHANNEL, platform: "slack", access: "approved", allowNetwork: false, memory: false });
});

const runCapability = (extra: Row = {}) => mintGatewayCapability({
  secret: SECRET, channelId: CHANNEL, slug: SLUG, authorId: MEMBER, threadKey: THREAD, origin: "slack_foreground", engine: "agy", principalTrusted: true, toolset: "",
  approvalPosture: { autoMode: false, adminMode: false, allowBash: false }, ...extra,
});

async function listTools(claims: Row): Promise<string[]> {
  const ctx = ctxFromClaims(claims, { daemon: createDirectDaemonIpc({}) });
  const server = createGatewayMcpServer(ctx);
  const client = new Client({ name: "agy-hook-listing", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  try {
    return ((await client.listTools()).tools as Row[]).map((tool) => tool.name);
  } finally {
    await client.close();
    await server.close();
  }
}

test("the hook capability is the run's identity with the hook toolset, a fresh id and no longer life; it lists only the decision tool, the run's own never does", async () => {
  const run = runCapability();
  const minted = mintApprovalHookCapability(run, { secret: SECRET });
  const hookClaims = verifyGatewayCapability(minted.token, { secret: SECRET }).claims;
  const runClaims = verifyGatewayCapability(run, { secret: SECRET }).claims;
  assert.equal(hookClaims.toolset, APPROVAL_HOOK_TOOLSET);
  assert.equal(hookClaims.jti, minted.jti);
  assert.notEqual(hookClaims.jti, runClaims.jti);
  for (const key of ["channelId", "slug", "authorId", "threadKey", "origin", "engine", "principalTrusted"]) assert.equal(hookClaims[key], runClaims[key], key);
  assert.deepEqual(hookClaims.approvalPosture, runClaims.approvalPosture);
  assert.ok(hookClaims.exp <= runClaims.exp);
  assert.deepEqual(hookClaims.composioSessions, []);
  assert.throws(() => mintApprovalHookCapability(`${run}x`, { secret: SECRET }), /does not verify/);

  assert.deepEqual(await listTools(hookClaims), ["tool_permission_decision"]);
  const modelTools = await listTools(runClaims);
  assert.ok(modelTools.length > 5);
  assert.ok(!modelTools.includes("tool_permission_decision"), "the model's capability never lists the decision tool");
  // An unvouched run keeps the hook's surface (it is already the narrowest), never more.
  assert.deepEqual(await listTools({ ...hookClaims, principalTrusted: false }), ["tool_permission_decision"]);
});

test("the hook entry and its capability land in the run home, 0600, quoted for sh -c", () => {
  const artifactDir = tempDir("cg-agy-hookhome-");
  const home = createAgyRunHome({ artifactDir, mcpConfigJson: "{}" });
  try {
    const helper = IMAGE_HELPERS["agy-pretool-hook"];
    const file = installAgyApprovalHook({ artifactDir, home: home.home, helper, capability: "tok" });
    assert.equal(readFileSync(file, "utf8"), "tok");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const hooks = JSON.parse(readFileSync(path.join(home.home, ".gemini/config/hooks.json"), "utf8"));
    assert.deepEqual(hooks, { channelgate: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `'/usr/local/bin/node' '/opt/channelgate/gateway/hooks/agy-pretool.ts' '${file}'`, timeout: AGY_HOOK_TIMEOUT_SECONDS }] }] } });
    assert.ok(AGY_HOOK_TIMEOUT_SECONDS * 1000 > hook.HOOK_DEADLINE_MS, "the hook answers before agy stops waiting");
    assert.equal(agyApprovalHookEntry({ command: "/n", args: ["it's"] }, "/c").hooks[0].command, `'/n' 'it'\\''s' '/c'`);
    assert.throws(() => agyApprovalHookEntry({ command: "node" }, "/c"), /absolute runtime/);
    assert.throws(() => installAgyApprovalHook({ artifactDir, home: home.home, helper, capability: "" }), /needs its capability/);
    assert.throws(() => installAgyApprovalHook({ artifactDir, home: tempDir(), helper, capability: "t" }));
  } finally {
    home.sweep();
  }
});

test("the hook ships in the image: a declared helper, staged with its import closure, Node built-ins only", () => {
  assert.ok(BUNDLE_ENTRIES.includes("src/gateway/hooks/agy-pretool.ts"));
  const closure = resolveBundleClosure(REPO, BUNDLE_ENTRIES);
  assert.ok(closure.files.includes("src/gateway/hooks/agy-pretool.ts"));
  assert.deepEqual(resolveBundleClosure(REPO, ["src/gateway/hooks/agy-pretool.ts"]).files, ["src/gateway/hooks/agy-pretool.ts"], "no relative import");
  assert.ok(HELPER_COMMANDS.includes("agy-pretool-hook"));
  assert.deepEqual(IMAGE_HELPERS["agy-pretool-hook"], { command: "/usr/local/bin/node", args: ["/opt/channelgate/gateway/hooks/agy-pretool.ts"] });
  for (const line of readFileSync(HOOK_SCRIPT, "utf8").split("\n").filter((l) => /^import /.test(l))) assert.match(line, /from "node:/);
});

test("end to end: the hook process over the real control socket, the policy, the card with the run's signed posture, the remember guard", async () => {
  const dir = sockDir();
  const socketPath = path.join(dir, "mcp.sock");
  const cards: Row[] = [];
  let answer: Row = { allow: true, reason: "approved in Slack" };
  const stopLive = markLive({ channelId: CHANNEL, ownerId: MEMBER, kind: "turn", id: "agy-hook-turn" });
  assert.ok(await startMcpSocketServer({ handlers: { approval: async (body: Row) => { cards.push(body); return answer; } }, socketPath, dir, log: { log() {}, warn() {} } }));
  const artifactDir = tempDir("cg-agy-e2e-");
  const cwd = tempDir("cg-agy-e2e-cwd-");
  const home = createAgyRunHome({ artifactDir, mcpConfigJson: "{}" });
  const armed = await policy.armAgyApprovalHook({
    runCapability: runCapability(), secret: SECRET, artifactDir, runHome: home.home, cwd,
    target: { container: { mounts: [] } }, helper: IMAGE_HELPERS["agy-pretool-hook"], bypass: false, clean: false, autoApprove: false,
  });
  const ask = (name: string, args: Row, stepIdx: number) => runHookProcess(stdinFor(name, args, { stepIdx }), [armed.capabilityFile], { CG_MCP_SOCKET: socketPath }).then((r) => JSON.parse(r.stdout));
  try {
    assert.equal(armed.posture.askShell, true, "a Read channel's run asks before the shell");
    // No card for what needs none.
    assert.deepEqual(await ask("read_file", { Path: "a" }, 1), { decision: "auto_approve", reason: "reading and task bookkeeping run without a card" });
    assert.equal((await ask("search_web", { query: "q" }, 2)).decision, "deny", "network is off in this channel");
    assert.equal(cards.length, 0);

    // The stream reported the step: a card with every scope, carrying the run's signed posture.
    armed.onToolStep({ conversationId: "conv-1", stepIndex: 3, name: "run_command", args: { CommandLine: "make" } });
    assert.deepEqual(await ask("run_command", { CommandLine: "make", toolSummary: "build", WaitMsBeforeAsync: 0 }, 3), { decision: "auto_approve", reason: "approved in Slack" });
    assert.deepEqual(cards[0], { channelId: CHANNEL, slug: SLUG, authorId: MEMBER, threadKey: THREAD, toolName: "Bash", toolInput: { command: "make" }, runPosture: { autoMode: false, adminMode: false, allowBash: false } });

    // No such step (a subagent's call, or the run asking for itself): decided once, never remembered.
    answer = { allow: false, reason: "approval timed out (no one clicked)" };
    assert.deepEqual(await ask("write_file", { Path: "b.txt", Content: "x" }, 9), { decision: "deny", reason: "approval timed out (no one clicked)" });
    assert.equal(cards[1].toolName, "Write");
    assert.equal(cards[1].modelRequested, true);

    // The run is over: the capability decides nothing more.
    armed.release();
    assert.equal((await ask("read_file", { Path: "a" }, 10)).decision, "deny");
  } finally {
    armed.release();
    stopLive();
    home.sweep();
    await stopMcpSocketServer().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("arming reads the run's posture: the home guard from the target's mounts, the bypass, Clean with no admitted connection", async () => {
  const artifactDir = tempDir("cg-agy-arm-");
  const home = createAgyRunHome({ artifactDir, mcpConfigJson: "{}" });
  const base = { runCapability: runCapability({ approvalPosture: { autoMode: false, adminMode: true, allowBash: false } }), secret: SECRET, artifactDir, runHome: home.home, cwd: tempDir(), helper: IMAGE_HELPERS["agy-pretool-hook"], clean: false, autoApprove: false };
  const homeMounted = { container: { mounts: [{ kind: "operator-home", source: "/home/op", target: "/home/op", mode: "rw" }] } };
  try {
    const guarded = await policy.armAgyApprovalHook({ ...base, target: homeMounted, bypass: false });
    assert.deepEqual([guarded.posture.homeGuardDeny, guarded.posture.bashy], [true, false]);
    guarded.release();
    const admin = await policy.armAgyApprovalHook({ ...base, target: homeMounted, bypass: true });
    assert.deepEqual([admin.posture.homeGuardDeny, admin.posture.bypass, admin.posture.bashy], [false, true, true]);
    admin.release();
    const lean = await policy.armAgyApprovalHook({ ...base, target: { container: { mounts: [] } }, bypass: false, clean: true });
    assert.equal(lean.posture.clean, true);
    lean.release();
    await assert.rejects(policy.armAgyApprovalHook({ ...base, target: {}, bypass: false, secret: "wrong" }), /does not verify/);
    // A token minted before the posture claim reads the stored channel.
    const old = await policy.armAgyApprovalHook({ ...base, runCapability: mintGatewayCapability({ secret: SECRET, channelId: CHANNEL, slug: SLUG, authorId: MEMBER, threadKey: THREAD, origin: "slack_foreground", engine: "agy" }), target: {}, bypass: false });
    assert.equal(old.posture.bashy, false);
    old.release();
  } finally {
    home.sweep();
  }
});

// ── The real adapter: arming happens in run(), for a Clean turn as for any other ─────────────────

const registry = await load("../src/engines/registry.js");
const { buildEngineMcpRuntime } = await load("../src/gateway/run-engine-mcp.js");
const { createFakeRuntimeBackend, fakeTarget } = await import("./runtime-fake.js");
const FAKE_AGY = fileURLToPath(new URL("./fixtures/agy", import.meta.url));
const LICENSE = "agy-api-0123beef";

test("the Antigravity adapter arms the hook and reaches its runner for a Clean turn and a normal one; Clean's capability is the hook's alone", async () => {
  const template = registry.adapterFor("agy") as Row;
  const dynamicBefore = registry.ENGINE_IDS.filter((id: string) => !registry.engineRegistry.isBuiltin(id)).map((id: string) => registry.adapterFor(id));
  registry.engineRegistry.setDynamic([...dynamicBefore, {
    ...template, id: LICENSE, label: "Test Gemini key",
    license: Object.freeze({ kind: "agy-api", kindLabel: "Gemini API key or model gateway", type: "api", typeLabel: "API", channelId: "" }),
  }]);
  try {
    const license = registry.adapterFor(LICENSE) as Row;
    const container = createFakeRuntimeBackend({ helpers: { "agy-launcher": { command: FAKE_AGY, args: [] }, "agy-pretool-hook": IMAGE_HELPERS["agy-pretool-hook"] } });
    const target = fakeTarget(container, SLUG, {}) as Row;
    const identity = { channelId: CHANNEL, slug: SLUG, authorId: MEMBER, threadKey: THREAD, origin: "slack_foreground", approvalPosture: { autoMode: false, adminMode: false, allowBash: false } };

    // Clean: no MCP server for the model, and a capability whose only toolset is the hook's.
    const lean = await buildEngineMcpRuntime({ clean: true, engine: LICENSE, target, ...identity });
    assert.deepEqual(JSON.parse(lean.mcpConfigJson), { mcpServers: {} });
    const leanClaims = verifyGatewayCapability(lean.gatewayCapability, { secret: SECRET }).claims;
    assert.equal(leanClaims.toolset, APPROVAL_HOOK_TOOLSET);
    assert.deepEqual([leanClaims.channelId, leanClaims.slug, leanClaims.authorId, leanClaims.threadKey, leanClaims.engine, leanClaims.principalTrusted], [CHANNEL, SLUG, MEMBER, THREAD, LICENSE, true]);
    assert.deepEqual(leanClaims.approvalPosture, identity.approvalPosture);
    assert.deepEqual(await listTools(leanClaims), ["tool_permission_decision"]);
    // A harness that asks through its settings file and permission tool still gets nothing in Clean.
    assert.equal((await buildEngineMcpRuntime({ clean: true, engine: "claude", target, ...identity })).gatewayCapability, "");
    assert.equal((await buildEngineMcpRuntime({ clean: true, engine: "codex", target, ...identity })).gatewayCapability, "");

    for (const [label, clean, gatewayCapability] of [["lean", true, lean.gatewayCapability], ["normal", false, runCapability({ engine: LICENSE })]] as const) {
      const artifactDir = tempDir(`cg-agy-adapter-${label}-`);
      const home = createAgyRunHome({ artifactDir, mcpConfigJson: "{}" });
      const cwd = tempDir(`cg-agy-adapter-cwd-${label}-`);
      const fakeDir = tempDir(`cg-agy-adapter-fake-${label}-`);
      const during: Promise<Row>[] = [];
      let capabilityId = "";
      try {
        const result = await license.run({
          cwd, prompt: "use a tool", target, artifactDir, session: { id: "", fresh: true },
          runtime: {
            runHome: home.home, gatewayCapability, clean, dangerouslySkip: false, autoApprove: false,
            channelEnv: { FAKE_AGY_SCENARIO: "tool", FAKE_AGY_DIR: fakeDir },
            onToolStep: () => {
              const capability = readFileSync(path.join(home.home, ".channelgate-run", "hook-capability"), "utf8");
              capabilityId = verifyGatewayCapability(capability, { secret: SECRET }).claims.jti;
              during.push(policy.decideAgyToolPermission({ capabilityId, channelId: CHANNEL, slug: SLUG, call: { tool: "read_file", args: { Path: "a" } } }, { loadMeta: async () => ({}), ask: async () => ({ allow: false }) }));
            },
          },
        });
        assert.ok(container.calls.spawn.some((call: Row) => call.cmd === FAKE_AGY), `${label}: the runner was reached`);
        assert.equal(typeof result.content, "string", `${label}: the turn answered`);
        const hooks = JSON.parse(readFileSync(path.join(home.home, ".gemini/config/hooks.json"), "utf8"));
        assert.match(hooks.channelgate.PreToolUse[0].hooks[0].command, /agy-pretool\.ts' '.*\/\.channelgate-run\/hook-capability'$/, `${label}: the hook entry is written`);
        assert.equal(during.length, 1, `${label}: the engine's tool step reached the hook's registry`);
        assert.equal((await during[0]).decision, "auto_approve", `${label}: the run was armed while it ran`);
        assert.equal((await policy.decideAgyToolPermission({ capabilityId, channelId: CHANNEL, slug: SLUG, call: { tool: "read_file", args: { Path: "a" } } }, { loadMeta: async () => ({}), ask: async () => ({ allow: false }) })).decision, "deny", `${label}: released when the run ended`);
      } finally {
        home.sweep();
      }
    }
  } finally {
    registry.engineRegistry.setDynamic(registry.ENGINE_IDS.filter((id: string) => !registry.engineRegistry.isBuiltin(id) && id !== LICENSE).map((id: string) => registry.adapterFor(id)));
  }
});
