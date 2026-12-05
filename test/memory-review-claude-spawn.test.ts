// The Claude Code memory reviewer, characterized: what the reviewer hands the Claude runner, the
// MCP config it writes, and the process the runtime backend is asked to spawn (argv, environment,
// run id), for the gateway's own Claude login and for an added Claude sign-in license. Recorded
// BEFORE the reviewer became a restricted utility turn of the engine contract
// (test/fixtures/memory-review-claude-spawn.json); that move, and every later change to the
// reviewer, must leave these records as they are. `UPDATE_REVIEW_SPAWN=1` rewrites the file for a
// deliberate change of the Claude reviewer.
import path from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
const scratch = String(ensureTestEnv());
const fake = await import("./runtime-fake.js");
const backend = await fake.useFakeRuntime();

const { upsertChannelEntry, saveChannelMeta, setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { readUsage } = await import("../src/gateway/usage.js");
const { effectiveWorkDir } = await import("../src/gateway/folders.js");
const { mintedCapabilityClaims } = await import("../src/gateway/mcp-capability.js");
const { liveSnapshot } = await import("../src/gateway/egress/liveness.js");
const { runClaude } = await import("../src/engines/claude.js");
const review = await import("../src/gateway/memory-review.js");

type Row = Record<string, any>;
const fakeTarget = fake.fakeTarget as (backend: unknown, slug: string, meta: Row) => Row;
const runMemoryReview = review.runMemoryReview as (args: Row) => Promise<Row>;

// ── the recorded spawns ───────────────────────────────────────────────────────
const recordFile = path.join(projectRoot, "test", "fixtures", "memory-review-claude-spawn.json");
const update = process.env.UPDATE_REVIEW_SPAWN === "1";
const recorded: Row = existsSync(recordFile) ? JSON.parse(readFileSync(recordFile, "utf8")) : {};
function check(name: string, seen: unknown) {
  const plainSeen = JSON.parse(JSON.stringify(seen));
  if (update) {
    recorded[name] = plainSeen;
    writeFileSync(recordFile, `${JSON.stringify(recorded, null, 2)}\n`);
    return;
  }
  assert.ok(recorded[name], `no recorded spawn for "${name}" (UPDATE_REVIEW_SPAWN=1 records one)`);
  assert.deepEqual(plainSeen, recorded[name]);
}

// Run-specific values (the scratch root, ids, content-addressed names) say nothing about the spawn.
function plain(value: unknown): unknown {
  if (typeof value === "function") return "<function>";
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
  if (typeof value !== "string") return value;
  return value
    .replaceAll(scratch, "<root>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/review-[a-z0-9]+-[0-9a-f]+/g, "review-<id>")
    .replace(/claude-settings\/[0-9a-f]+\.json/g, "claude-settings/<digest>.json")
    .replace(/claude-lic-[0-9a-f]{8}/g, "claude-lic-<id>")
    .replace(/cgph_[A-Za-z0-9_-]+/g, "cgph_<placeholder>");
}
// The names the daemon's own session passes through (engines/child-env.js): they differ between
// machines and are not the reviewer's doing.
const HOST_SESSION = /^(?:SHELL|LOGNAME|USER|LANG|TERM|TZ|LC_[A-Z]+|XDG_[A-Z_]+|SSH_AUTH_SOCK|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|(?:HTTPS?|NO|ALL)_PROXY|(?:https?|no|all)_proxy|MCP_TOOL_TIMEOUT)$/;
const ownEnv = (env: Row) => Object.fromEntries(Object.entries(env || {}).filter(([name]) => !HOST_SESSION.test(name)).sort(([a], [b]) => a.localeCompare(b)));

async function channel(id: string, name: string, over: Row = {}) {
  await setUser("U_REVIEW_SPAWN", { name: "Alex", approved: true, isAdmin: false });
  const entry = await upsertChannelEntry(id, { name, type: "channel" });
  const meta = { channelId: id, name, type: "channel", template: "custom", engine: "claude", cleanMode: false, allowNetwork: false, memory: true, ...over };
  await saveChannelMeta(entry.slug, meta);
  await mkdir(effectiveWorkDir(entry.slug, meta), { recursive: true });
  return { entry, meta };
}

// One review through the real Claude runner and the stub CLI, with everything observable recorded.
async function characterize(channelId: string, slug: string, meta: Row, resolveTarget: (slug: string, meta: Row) => Row) {
  let runner: Row = {};
  let mcpConfig: Row = {};
  let live: Row[] = [];
  const leasesBefore = backend.calls.leases.length;
  const out = await runMemoryReview({
    channelId, slug, threadKey: "7100.001", authorId: "U_REVIEW_SPAWN", meta, resolveTarget,
    fetchTranscript: async () => "Alex: from now on keep replies short\nRobin: Understood.",
    run: async (options: Row) => {
      runner = options;
      mcpConfig = JSON.parse(readFileSync(options.mcpConfig, "utf8"));
      live = liveSnapshot().filter((entry: Row) => entry.channelId === channelId);
      return runClaude(options as Parameters<typeof runClaude>[0]);
    },
  });
  assert.equal(out.skipped, undefined, `the review ran: ${JSON.stringify({ ...out, result: undefined })}`);
  const spawn = (backend.calls.spawn as Row[]).at(-1) ?? {};
  const gateway = mcpConfig.mcpServers?.gateway || {};
  const { iat: _iat, exp: _exp, jti: _jti, ...claims } = mintedCapabilityClaims(gateway.env?.CG_GATEWAY_CAPABILITY);
  const usage = (await readUsage({ channelId }) as Row[]).filter((row) => row.taskKind === "memory_review");
  return plain({
    runner: { ...runner, target: { backend: runner.target?.backend, engine: runner.target?.meta?.engine, claudeConfigDir: runner.target?.container?.claudeConfigDir } },
    mcpServers: Object.keys(mcpConfig.mcpServers || {}),
    gateway: { ...gateway, env: { ...gateway.env, CG_GATEWAY_CAPABILITY: "<signed>" } },
    capability: claims,
    spawn: { cmd: spawn.cmd, args: spawn.args, cwd: spawn.cwd, env: ownEnv(spawn.env), runId: spawn.runId, kind: spawn.kind, detached: spawn.detached },
    leases: backend.calls.leases.slice(leasesBefore).map((lease: Row) => ({ kind: lease.kind, id: lease.id, released: lease.released })),
    live: live.map((entry) => ({ kind: entry.kind, ownerId: entry.ownerId, onBehalfOf: entry.onBehalfOf, id: entry.id })),
    usage: usage.map((row) => ({ engine: row.engine, model: row.model, taskKind: row.taskKind })),
    summary: out.summary,
    saved: out.saved,
  });
}

test("the reviewer on the gateway's own Claude login: runner arguments, MCP config, argv and environment", async () => {
  review.resetMemoryReviewState();
  saveSettings({ agentMemory: true, memoryReviewEvery: 1, memoryReviewNotify: false, memoryReviewModel: "haiku", engineLicenses: [], engineEnabled: { claude: true, codex: true } });
  const { entry, meta } = await channel("C_REVIEW_SPAWN_OWN", "review-spawn-own");
  check("gateway login", await characterize("C_REVIEW_SPAWN_OWN", entry.slug, meta, (slug, m) => fakeTarget(backend, slug, m)));
});

test("the reviewer on an added Claude sign-in license behind the egress proxy: the same, as that license", async () => {
  review.resetMemoryReviewState();
  saveSettings({ agentMemory: true, memoryReviewEvery: 1, memoryReviewNotify: false, memoryReviewModel: "haiku", engineLicenses: [], engineEnabled: { claude: true, codex: true } });
  const { createLicense } = await import("../src/config/engine-licenses.js");
  const { licenseLoginHome } = await import("../src/engines/license-state.js");
  const seat = createLicense({ kind: "claude-login", label: "Review seat", type: "business" }) as unknown as Row;
  mkdirSync(licenseLoginHome(seat.id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(seat.id), ".credentials.json"), JSON.stringify({ claudeAiOauth: {
    accessToken: "sk-ant-oat01-review-spawn-seat", refreshToken: "review-spawn-refresh-stays-on-host", expiresAt: Date.now() + 3_600_000, refreshTokenExpiresAt: Date.now() + 86_400_000,
  } }), { mode: 0o600 });
  const { entry, meta } = await channel("C_REVIEW_SPAWN_SEAT", "review-spawn-seat", { engine: seat.id, approvedEngines: [seat.id] });
  // An added sign-in reaches a container only as the channel's relay placeholder, behind the proxy.
  const proxied = (slug: string, m: Row) => { const target = fakeTarget(backend, slug, m); return { ...target, container: { ...target.container, egress: { active: true, mode: "proxy" } } }; };
  const seen = await characterize("C_REVIEW_SPAWN_SEAT", entry.slug, meta, proxied);
  assert.doesNotMatch(JSON.stringify(seen), /sk-ant-oat01-review-spawn-seat|review-spawn-refresh/, "the license's real sign-in never reaches the spawn");
  check("added sign-in license", seen);
});
