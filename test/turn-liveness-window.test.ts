// A run capability is authority only while its conversation has live work, so every turn must be
// registered as live BEFORE its engine can make a first tool call and released when it ends,
// however it ends. test/capability-liveness.test.js held this by matching the text of run.js; this
// drives the real orchestrator (runMessage) through the fake container backend and reads the
// liveness registry at the moments that matter:
//   before the turn            not live
//   when the runtime comes up  live, as this author's turn in this thread
//   when the engine is spawned live (the first tool call cannot come earlier than this)
//   after the turn             not live, also when the turn failed before any engine started
// for both harnesses; and that the control socket asks the same registry on every tool call of an
// open connection, not only at its hello.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ensureTestEnv, trackTempDir } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
const scratch = String(ensureTestEnv());
const SECRET = "turn-liveness-secret";
process.env.CG_APPROVAL_SECRET = SECRET;
process.env.CG_WORKSPACE_DIR = path.join(scratch, "turn-liveness-workspaces");

type Row = Record<string, any>;
const load = (name: string) => import(name);
// A Claude turn relays the gateway's resolved login: give the resolver a valid operator login.
{
  const { operatorClaudeConfigDir } = await load("../src/gateway/claude-login.js");
  const file = path.join(operatorClaudeConfigDir(), ".credentials.json");
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-liveness-relay", expiresAt: Date.now() + 4 * 3600_000, refreshTokenExpiresAt: Date.now() + 20 * 24 * 3600_000 } }), { mode: 0o600 });
}
const { setUser, upsertChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { saveSettings } = await load("../src/config/settings.js");
const { runMessage, setRuntimeResolver } = await load("../src/gateway/run.js");
const { resolveRuntime } = await load("../src/runtimes/resolve.js");
const { createFakeRuntimeBackend, fakeTarget } = await load("./runtime-fake.js");
const { isChannelLive, isOwnerLive, isThreadLive, liveTurnsIn, markLive, __resetLiveness, __setSshSessionSource } = await load("../src/gateway/egress/liveness.js");
const { CAPABILITY_IDLE_REASON } = await load("../src/gateway/capability-liveness.js");
const { mintGatewayCapability } = await load("../src/gateway/mcp-capability.js");
const { startMcpSocketServer, stopMcpSocketServer } = await load("../src/mcp/socket-server.js");

const AUTHOR = "U_LIVE_WINDOW";
const THREAD = "9300.001";
test.beforeEach(() => { __resetLiveness(); __setSshSessionSource(() => []); });
test.after(() => (setRuntimeResolver as (resolver: null) => void)(null));

async function channel(id: string, name: string, engine: string) {
  await setUser(AUTHOR, { name: "Liveness User", approved: true, isAdmin: false });
  const entry = await upsertChannelEntry(id, { name, type: "channel" });
  const meta = { channelId: id, name, type: "channel", template: "custom", engine, allowedMcps: [], platform: "slack" };
  await saveChannelMeta(entry.slug, meta);
  await mkdir(resolveRuntime(entry.slug, meta).cwd, { recursive: true });
}
// The fake backend, observing the liveness registry at the two moments a container run has.
function observed(channelId: string, options: Row = {}) {
  const backend = createFakeRuntimeBackend(options);
  const seen: { at: string; live: boolean; owner: boolean; thread: boolean; turns: number }[] = [];
  const look = (at: string) => seen.push({ at, live: isChannelLive(channelId), owner: isOwnerLive(channelId, AUTHOR), thread: isThreadLive(channelId, THREAD), turns: liveTurnsIn(channelId).length });
  const [ensureUp, spawn] = [backend.ensureUp.bind(backend), backend.spawn.bind(backend)];
  backend.ensureUp = (...args: unknown[]) => { look("runtime up"); return ensureUp(...args); };
  backend.spawn = (...args: unknown[]) => { look("engine spawned"); return spawn(...args); };
  (setRuntimeResolver as (resolver: (slug: string, meta: Row, options: Row) => unknown) => void)((slug, meta, opts) => fakeTarget(backend, slug, meta, opts));
  return { backend, seen };
}

for (const engine of ["claude", "codex"]) {
  test(`${engine}: a turn is live from before its runtime comes up until it ends, and not a moment longer`, async () => {
    saveSettings({ memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, codexEnabled: true });
    const id = `C_LIVE_WINDOW_${engine.toUpperCase()}`;
    await channel(id, `live-window-${engine}`, engine);
    const { backend, seen } = observed(id);
    assert.equal(isChannelLive(id), false, "nothing is live before the turn");

    const result = await runMessage({ channelId: id, authorId: AUTHOR, text: "hello", threadKey: THREAD, origin: "slack_foreground", preferCold: true });
    assert.equal(result.engine, engine);
    assert.ok(backend.calls.spawn.length >= 1, "the engine really started");
    assert.ok(seen.some((moment) => moment.at === "runtime up") && seen.some((moment) => moment.at === "engine spawned"), JSON.stringify(seen));
    for (const moment of seen) {
      assert.deepEqual([moment.live, moment.owner, moment.thread, moment.turns], [true, true, true, 1], `${moment.at}: live as this author's turn in this thread`);
    }
    assert.equal(seen[0].at, "runtime up", "registered before the runtime is brought up");
    assert.equal(isChannelLive(id), false, "released when the turn ended");
    assert.equal(liveTurnsIn(id).length, 0);
  });
}

test("a turn that fails before any engine starts is released too", async () => {
  saveSettings({ memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, codexEnabled: true });
  const id = "C_LIVE_WINDOW_FAILED";
  await channel(id, "live-window-failed", "claude");
  const { backend, seen } = observed(id, { ensureUpError: "no container CLI on PATH" });
  await assert.rejects(runMessage({ channelId: id, authorId: AUTHOR, text: "hello", threadKey: THREAD, origin: "slack_foreground", preferCold: true }), /no container CLI on PATH/);
  assert.equal(backend.calls.spawn.length, 0);
  assert.deepEqual(seen.map((moment) => [moment.at, moment.live]), [["runtime up", true]]);
  assert.equal(isChannelLive(id), false, "the failed turn left nothing live behind");
});

test("the control socket asks the liveness registry on every tool call of an open connection", async (t) => {
  const CHANNEL = "C_LIVE_WINDOW_SOCKET", SLUG = "live-window-socket";
  await setUser(AUTHOR, { name: "Liveness User", approved: true });
  await upsertChannelEntry(CHANNEL, { name: SLUG, type: "channel", isDM: false });
  await saveChannelMeta(SLUG, { channelId: CHANNEL, platform: "slack", access: "approved" });
  const dir = trackTempDir(mkdtempSync("/tmp/cglive-"));
  const socketPath = path.join(dir, "mcp.sock");
  assert.ok(await startMcpSocketServer({ handlers: {}, socketPath, dir, log: { log() {}, warn() {} } }));
  t.after(async () => { await stopMcpSocketServer().catch(() => {}); rmSync(dir, { recursive: true, force: true }); });

  const release = markLive({ channelId: CHANNEL, ownerId: AUTHOR, kind: "turn", id: THREAD });
  const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../src/mcp/socket-bridge.js", import.meta.url))], stderr: "pipe",
    env: { PATH: process.env.PATH || "", CG_MCP_SOCKET: socketPath, CG_ENGINE: "claude",
      CG_GATEWAY_CAPABILITY: mintGatewayCapability({ secret: SECRET, channelId: CHANNEL, slug: SLUG, authorId: AUTHOR, threadKey: THREAD, origin: "slack_foreground", engine: "claude" }) } });
  const client = new Client({ name: "turn-liveness", version: "1.0.0" }, { capabilities: {} });
  t.after(async () => { await client.close().catch(() => {}); await transport.close().catch(() => {}); });
  await client.connect(transport);
  const call = async () => ((await client.callTool({ name: "search_channel_memory", arguments: { query: "anything" } })).content as Row[]).map((entry) => entry.text || "").join("\n");

  assert.doesNotMatch(await call(), /capability rejected/i, "admitted while the turn is live");
  // The turn ends and its grace is over (the registry is reset): the SAME open connection is refused.
  release();
  __resetLiveness();
  const refused = await call();
  assert.match(refused, /Gateway capability rejected/);
  assert.ok(refused.includes(CAPABILITY_IDLE_REASON), refused);
  // Live work again, the same connection works again: the check is per call, nothing is cached.
  const again = markLive({ channelId: CHANNEL, ownerId: AUTHOR, kind: "job", id: "job-1" });
  assert.doesNotMatch(await call(), /capability rejected/i);
  again();
});
