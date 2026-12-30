// The private per-run HOME of an Antigravity attempt (src/gateway/agy-run-home.ts): the MCP plan
// mapped to agy's mcp_config.json, the hook file, the personal skills, the project rules, the
// 0600 secret bundle, and the refusals that keep a planted link from steering any of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const home = await import("../src/gateway/agy-run-home.ts");
const { MCP_STARTUP_TIMEOUT_SECONDS } = await import("../src/engines/mcp-timeouts.js");
const { MCP_TRANSPORTS, createAdapterRegistry } = await import("../src/engines/contract.js");
const { mcpTransportOf } = await import("../src/engines/registry.js");
const { IMAGE_HELPERS } = await import("../src/runtimes/container/image-paths.js");
const { buildAttemptContext } = await import("../src/gateway/attempt-context.ts");
const { removeSharedPath } = await import("../src/gateway/shared-files.ts");

const BRIDGE = { command: "node", args: ["/opt/channelgate/mcp/secret-env-bridge.js"] };
const CAP = "cap-signed-token-value";

function planJson() {
  return JSON.stringify({
    mcpServers: {
      gateway: { command: "node", args: ["/opt/channelgate/bin/cg-mcp-bridge.mjs"], env: { CG_GATEWAY_CAPABILITY: CAP, CG_ENGINE: "agy" } },
      "composio-user": { command: "node", args: ["/opt/channelgate/bin/cg-mcp-bridge.mjs"], env: { CG_GATEWAY_CAPABILITY: CAP, CG_MCP_SERVICE: "remote-mcp" } },
      make: { type: "http", url: "https://make.example/mcp", headers: { Authorization: "Bearer k" } },
      legacy: { type: "sse", url: "https://sse.example/mcp" },
      tool: { command: "/usr/local/bin/some-tool", args: ["--stdio"], env: { CG_GATEWAY_CAPABILITY: CAP } },
      broken: { args: [] },
    },
  });
}

test("the run's MCP plan becomes agy's mcp_config.json, the capability moved into the bundle", () => {
  const mapped = home.agyMcpConfig(planJson(), { secretBridge: BRIDGE, bundlePath: "/a/b/mcp-secrets.json" });
  const servers = mapped.config.mcpServers as Record<string, any>;
  assert.deepEqual(servers.gateway, {
    command: "node",
    args: ["/opt/channelgate/mcp/secret-env-bridge.js", "/a/b/mcp-secrets.json", "gatewayCapability", "CG_GATEWAY_CAPABILITY", "/opt/channelgate/bin/cg-mcp-bridge.mjs"],
    env: { CG_ENGINE: "agy" },
    timeoutSeconds: MCP_STARTUP_TIMEOUT_SECONDS,
  });
  assert.equal(servers["composio-user"].args[2], "gatewayCapability", "one key for one capability");
  assert.equal(servers["composio-user"].timeoutSeconds, 1200, "a long Composio call is not cut");
  assert.deepEqual(servers.make, { serverUrl: "https://make.example/mcp", headers: { Authorization: "Bearer k" }, timeoutSeconds: MCP_STARTUP_TIMEOUT_SECONDS });
  // A non-node command cannot run behind the bridge: it keeps its env as the plan gave it.
  assert.equal(servers.tool.command, "/usr/local/bin/some-tool");
  assert.equal(servers.tool.env.CG_GATEWAY_CAPABILITY, CAP);
  assert.deepEqual(mapped.secrets, { gatewayCapability: CAP });
  assert.deepEqual(mapped.rejected.map((item) => item.name).sort(), ["broken", "legacy"]);
  assert.equal(mapped.rejected.find((item) => item.name === "legacy")?.reason, home.AGY_SSE_DROP_REASON);
  const others = { ...servers };
  delete others.tool;
  assert.ok(!JSON.stringify(others).includes(CAP), "only the unbridgeable server carries the capability");
});

test("without a bridge (a host turn) every stdio server keeps its env; Clean is an empty file", () => {
  const mapped = home.agyMcpConfig(planJson());
  assert.equal((mapped.config.mcpServers as Record<string, any>).gateway.env.CG_GATEWAY_CAPABILITY, CAP);
  assert.deepEqual(mapped.secrets, {});
  assert.deepEqual(home.agyMcpConfig(planJson(), { clean: true }).config, { mcpServers: {} });
  assert.deepEqual(home.agyMcpConfig("").config, { mcpServers: {} });
  assert.deepEqual(home.agyMcpConfig(JSON.stringify({ mcpServers: { x: { type: "ws", url: "wss://x" } } })).rejected, [{ name: "x", reason: "unknown transport ws" }]);
});

test("the hooks file holds the caller's one PreToolUse entry, or no hook", () => {
  assert.deepEqual(JSON.parse(home.agyHooksFile(null)), {});
  const entry = { matcher: "*", hooks: [{ command: "node /opt/channelgate/gateway/hooks/agy.mjs" }] };
  assert.deepEqual(JSON.parse(home.agyHooksFile(entry)), { channelgate: { PreToolUse: [entry] } });
});

test("project rules become an always_on rule; a long AGENTS.md is pointed at, long rules overflow at a line", () => {
  assert.equal(home.agyRulesFile(null), null);
  assert.equal(home.agyRulesFile({ agentsPath: "/w/AGENTS.md", agentsBytes: 10, local: "", own: "" }), null);
  const small = home.agyRulesFile({ agentsPath: "/w/AGENTS.md", agentsBytes: 10, local: "private rule", own: "channel rule" });
  assert.ok(small);
  assert.match(small.text, /^---\ntrigger: always_on\n---\nprivate rule\n\nchannel rule\n$/);
  assert.equal(small.overflow, "");

  const big = home.agyRulesFile({ agentsPath: "/w/AGENTS.md", agentsBytes: 30_000, local: "x", own: "" }, { overflowPath: "/h/over.md" });
  assert.ok(big);
  assert.match(big.text, /read it in full with read_file/);
  assert.match(big.warnings[0], /30000 bytes/);

  const line = "rule line that is fairly long, to fill the budget quickly\n";
  const long = line.repeat(1000);
  const cut = home.agyRulesFile({ agentsPath: "/w/AGENTS.md", agentsBytes: 10, local: long, own: "" }, { overflowPath: "/h/over.md", limit: 2000 });
  assert.ok(cut);
  assert.ok(Buffer.byteLength(cut.text) <= 2000, "within agy's budget");
  assert.ok(cut.overflow.length > 0);
  assert.match(cut.text, /\/h\/over\.md/);
  const keptBody = cut.text.split("---\n")[2].split("\n\nThe rest")[0];
  assert.equal(`${keptBody}\n` + cut.overflow, long, "nothing lost: kept + overflow is the whole");
  assert.ok(cut.overflow.startsWith("rule line"), "cut at a full line");
});

test("createAgyRunHome writes a private home under the artifact dir and sweeps it", () => {
  const artifactDir = tempDir("cg-agy-home-");
  // The personal grants as run-grant-artifacts.js lays them out (under the artifact dir).
  const skills = path.join(artifactDir, "runs", "r1", "user-grants-plugin", "skills");
  mkdirSync(path.join(skills, "mine", "scripts"), { recursive: true });
  writeFileSync(path.join(skills, "mine", "SKILL.md"), "---\nname: mine\ndescription: d\n---\nbody\n");
  writeFileSync(path.join(skills, "mine", "scripts", "x.sh"), "echo\n");
  mkdirSync(path.join(skills, "gateway-usage"), { recursive: true });
  writeFileSync(path.join(skills, "gateway-usage", "SKILL.md"), "shared\n");

  const run = home.createAgyRunHome({
    artifactDir, mcpConfigJson: planJson(), secretBridge: BRIDGE, personalSkillsDir: skills,
    hook: { matcher: "*", hooks: [{ command: "hook" }] },
    rules: { agentsPath: "/w/AGENTS.md", agentsBytes: 5, local: "private", own: "own" },
    credentialFiles: { ".gemini/antigravity-cli/creds.json": "{}" },
  });
  assert.ok(run.home.startsWith(path.join(artifactDir, home.AGY_RUN_HOMES_DIR, "home-")));
  assert.equal(statSync(run.home).mode & 0o777, 0o700);
  assert.equal(run.configFile, path.join(run.home, ".gemini", "config", "mcp_config.json"));
  const config = JSON.parse(readFileSync(run.configFile, "utf8"));
  assert.ok(config.mcpServers.gateway);
  assert.equal(config.mcpServers.gateway.env.CG_GATEWAY_CAPABILITY, undefined);
  const bundle = path.join(run.home, ".channelgate-run", "mcp-secrets.json");
  assert.deepEqual(JSON.parse(readFileSync(bundle, "utf8")), { gatewayCapability: CAP });
  assert.equal(statSync(bundle).mode & 0o777, 0o600);
  assert.ok(config.mcpServers.gateway.args.includes(bundle), "the bridge reads the bundle in this home");
  assert.deepEqual(JSON.parse(readFileSync(path.join(run.home, ".gemini/config/hooks.json"), "utf8")).channelgate.PreToolUse[0].hooks[0].command, "hook");
  assert.equal(readFileSync(path.join(run.home, ".gemini/config/.migrated"), "utf8"), "");
  assert.ok(statSync(path.join(run.home, ".gemini/antigravity-cli")).isDirectory());
  assert.ok(!existsSync(path.join(run.home, ".gemini/antigravity-cli/hooks.json")), "never the legacy hooks file");
  assert.deepEqual(readdirSync(path.join(run.home, ".gemini/config/skills")), ["mine"], "the shared protocols are not copied twice");
  assert.equal(readFileSync(path.join(run.home, ".gemini/config/skills/mine/scripts/x.sh"), "utf8"), "echo\n");
  assert.match(readFileSync(path.join(run.home, ".gemini/config/rules/channelgate.md"), "utf8"), /trigger: always_on[\s\S]*private\n\nown/);
  assert.equal(readFileSync(path.join(run.home, ".gemini/antigravity-cli/creds.json"), "utf8"), "{}");
  assert.deepEqual(run.rejected.map((item) => item.name).sort(), ["broken", "legacy"]);

  assert.throws(() => run.writeCredentialFile("../escape", "x"), /refusing the run-home path/);
  assert.throws(() => run.writeCredentialFile("/etc/x", "x"), /refusing the run-home path/);
  assert.equal(run.writeCredentialFile("a/b.json", "1"), path.join(run.home, "a", "b.json"));

  run.sweep();
  assert.ok(!existsSync(run.home));
});

test("Clean writes no skill and an empty server list; rules overflow lands in the home", () => {
  const artifactDir = tempDir("cg-agy-home-");
  const skills = path.join(artifactDir, "skills-src");
  mkdirSync(path.join(skills, "mine"), { recursive: true });
  writeFileSync(path.join(skills, "mine", "SKILL.md"), "x\n");
  const run = home.createAgyRunHome({
    artifactDir, mcpConfigJson: planJson(), clean: true, personalSkillsDir: skills,
    rules: { agentsPath: "/w/AGENTS.md", agentsBytes: 5, local: "line\n".repeat(10_000), own: "" },
  });
  assert.deepEqual(JSON.parse(readFileSync(run.configFile, "utf8")), { mcpServers: {} });
  assert.deepEqual(JSON.parse(readFileSync(path.join(run.home, ".gemini/config/hooks.json"), "utf8")), {});
  assert.ok(!existsSync(path.join(run.home, ".gemini/config/skills")));
  assert.ok(!existsSync(path.join(run.home, ".channelgate-run/mcp-secrets.json")), "nothing bridged, no bundle");
  assert.ok(run.rulesOverflow.length > 0);
  assert.equal(readFileSync(path.join(run.home, ".channelgate-run/rules-overflow.md"), "utf8"), run.rulesOverflow);
  run.sweep();
});

test("a planted link is never followed: the homes dir, a skills source outside the artifact dir", () => {
  const artifactDir = tempDir("cg-agy-home-");
  const elsewhere = tempDir("cg-agy-elsewhere-");
  symlinkSync(elsewhere, path.join(artifactDir, home.AGY_RUN_HOMES_DIR));
  // The link is replaced by a real directory (shared-files.ts), never written through.
  const replaced = home.createAgyRunHome({ artifactDir, mcpConfigJson: "{}" });
  assert.deepEqual(readdirSync(elsewhere), [], "nothing written through the link");
  assert.ok(!lstatSync(path.join(artifactDir, home.AGY_RUN_HOMES_DIR)).isSymbolicLink());
  replaced.sweep();

  const second = tempDir("cg-agy-home-");
  const outside = tempDir("cg-agy-skills-");
  assert.throws(() => home.createAgyRunHome({ artifactDir: second, mcpConfigJson: "{}", personalSkillsDir: outside }));
  assert.deepEqual(readdirSync(path.join(second, home.AGY_RUN_HOMES_DIR)), [], "a refused home is removed");

  // A skill folder swapped for a link inside the source is skipped, not copied through.
  const third = tempDir("cg-agy-home-");
  const src = path.join(third, "src");
  mkdirSync(src);
  mkdirSync(path.join(outside, "secret"));
  writeFileSync(path.join(outside, "secret", "SKILL.md"), "outside\n");
  symlinkSync(path.join(outside, "secret"), path.join(src, "linked"));
  const run = home.createAgyRunHome({ artifactDir: third, mcpConfigJson: "{}", personalSkillsDir: src });
  assert.ok(!existsSync(path.join(run.home, ".gemini/config/skills/linked")));
  assert.throws(() => home.createAgyRunHome({ artifactDir: "", mcpConfigJson: "{}" }), /artifact dir/);
  assert.ok(lstatSync(run.home).isDirectory());
  run.sweep();
});

test("two concurrent attempts of one channel get distinct homes, each swept on its own", () => {
  const artifactDir = tempDir("cg-agy-home-");
  const one = home.createAgyRunHome({ artifactDir, mcpConfigJson: planJson(), secretBridge: BRIDGE });
  const two = home.createAgyRunHome({ artifactDir, mcpConfigJson: planJson(), secretBridge: BRIDGE });
  assert.notEqual(one.home, two.home);
  assert.notEqual(one.configFile, two.configFile);
  one.sweep();
  assert.ok(!existsSync(one.home));
  assert.ok(existsSync(two.configFile), "the other attempt's home is untouched");
  two.sweep();
  assert.deepEqual(readdirSync(path.join(artifactDir, home.AGY_RUN_HOMES_DIR)), []);
});

test("a home a dead daemon left behind is swept by the next attempt; a live or recent one never is", () => {
  const artifactDir = tempDir("cg-agy-home-");
  const live = home.createAgyRunHome({ artifactDir, mcpConfigJson: planJson(), secretBridge: BRIDGE });
  const homes = path.join(artifactDir, home.AGY_RUN_HOMES_DIR);
  // A previous daemon's home: not live here, and old.
  const stale = path.join(homes, "home-stale1");
  mkdirSync(path.join(stale, ".channelgate-run"), { recursive: true });
  writeFileSync(path.join(stale, ".channelgate-run", "mcp-secrets.json"), "{}");
  const recent = path.join(homes, "home-recent");
  mkdirSync(recent);
  // A link named like a home is never followed or removed as one.
  const outside = tempDir("cg-agy-outside-");
  writeFileSync(path.join(outside, "keep"), "x");
  symlinkSync(outside, path.join(homes, "home-link"));
  const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
  for (const dir of [stale, live.home]) utimesSync(dir, old, old);
  const next = home.createAgyRunHome({ artifactDir, mcpConfigJson: planJson(), secretBridge: BRIDGE });
  assert.ok(!existsSync(stale), "the dead daemon's home is gone");
  assert.ok(existsSync(live.configFile), "a live attempt's home stays, however old");
  assert.ok(existsSync(recent), "a recent home stays");
  assert.ok(existsSync(path.join(outside, "keep")), "nothing removed through a link");
  // A home its caller removed itself is no longer live, and an old one goes with the next sweep.
  removeSharedPath(artifactDir, live.home);
  home.releaseAgyRunHome(live.home);
  mkdirSync(live.home);
  utimesSync(live.home, old, old);
  assert.equal(home.sweepStaleAgyRunHomes(artifactDir), 1);
  assert.equal(home.sweepStaleAgyRunHomes(tempDir("cg-agy-none-")), 0, "no homes dir, nothing to do");
  next.sweep();
});

test("boot: every home under both artifact roots goes whatever its age; links, files and live homes are stepped over", () => {
  const admin = tempDir("cg-agy-boot-admin-");
  const project = tempDir("cg-agy-boot-project-");
  const outside = tempDir("cg-agy-boot-outside-");
  writeFileSync(path.join(outside, "keep"), "x");
  mkdirSync(path.join(outside, "home-x"));
  // Fresh homes a dead daemon left (a turn's and a session's): removed however recent.
  const turnDir = path.join(admin, "slack", "chan-a");
  const sessionDir = path.join(project, "teams", "chan-b");
  const leftovers = [path.join(turnDir, "agy", "home-turn"), path.join(sessionDir, "agy", "home-ssh")];
  for (const dir of leftovers) {
    mkdirSync(path.join(dir, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(path.join(dir, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "{}");
  }
  // A live home of this daemon is never removed (none exists at a real boot).
  const live = home.createAgyRunHome({ artifactDir: turnDir, mcpConfigJson: planJson(), secretBridge: BRIDGE });
  // A file and a link named like homes, a non-home entry, a symlinked agy folder, a symlinked
  // channel folder and a symlinked platform folder, a file where a platform folder would be.
  writeFileSync(path.join(turnDir, "agy", "home-file"), "x");
  symlinkSync(outside, path.join(turnDir, "agy", "home-link"));
  mkdirSync(path.join(turnDir, "agy", "other"));
  const linkedAgy = path.join(project, "teams", "chan-c");
  mkdirSync(linkedAgy, { recursive: true });
  symlinkSync(outside, path.join(linkedAgy, "agy"));
  symlinkSync(outside, path.join(project, "teams", "chan-linked"));
  symlinkSync(path.dirname(outside), path.join(admin, "platform-link"));
  writeFileSync(path.join(admin, "stray-file"), "x");
  const lines: string[] = [];
  const result = home.removeLeftoverAgyRunHomes([admin, project, "", path.join(admin, "missing-root")], { log: (line: string) => lines.push(line) });
  assert.equal(result.removed, 2);
  for (const dir of leftovers) assert.equal(existsSync(dir), false, dir);
  assert.ok(existsSync(live.configFile), "a live home stays");
  assert.ok(existsSync(path.join(turnDir, "agy", "other")), "only home-* entries are homes");
  assert.ok(lstatSync(path.join(turnDir, "agy", "home-link")).isSymbolicLink());
  assert.ok(existsSync(path.join(turnDir, "agy", "home-file")));
  assert.ok(existsSync(path.join(outside, "keep")) && existsSync(path.join(outside, "home-x")), "nothing outside the roots is touched");
  assert.deepEqual(result.skipped.sort(), [path.join(linkedAgy, "agy"), path.join(turnDir, "agy", "home-file"), path.join(turnDir, "agy", "home-link")].sort());
  assert.equal(lines.length, 3, lines.join("\n"));
  live.sweep();
  // Nothing to do: no roots, an empty root.
  assert.deepEqual(home.removeLeftoverAgyRunHomes([]), { removed: 0, skipped: [] });
  assert.deepEqual(home.removeLeftoverAgyRunHomes([tempDir("cg-agy-boot-empty-")]), { removed: 0, skipped: [] });
});

test("home-file is a declared MCP transport; an unknown one fails the adapter closed", () => {
  assert.deepEqual([...MCP_TRANSPORTS], ["file", "argv", "home-file"]);
  assert.equal(mcpTransportOf("claude"), "file");
  const adapter = (mcpTransport: string) => ({
    id: "third", label: "Third", cli: "third", defaultModelKey: "m", defaultEffortKey: "e", mcpMetaKey: "allowedMcps",
    instructionFile: "AGENTS.md", skillsDir: ".agents/skills", mcpTransport, contextWindow: 1000, nativeFileRead: false,
    efforts: ["low"], models: [{ label: "One", value: "one" }], mintsOwnSessionId: true,
    supports: { warmPool: false, networkModes: ["off"] }, modelBelongs: () => true, resumeCommand: (id: string) => `third ${id}`,
    compileConfinement: () => ({ supported: true, network: { mode: "off", supported: true }, writable: false }),
    run: async () => ({ content: "ok" }), interrupt: () => false, discoverMcps: async () => [], health: async () => ({ ready: true }),
  });
  assert.doesNotThrow(() => createAdapterRegistry([adapter("home-file")]));
  assert.throws(() => createAdapterRegistry([adapter("socket")]), /unknown mcpTransport "socket"/);
});

test("the launcher is an image helper the runner can resolve", () => {
  assert.deepEqual({ ...IMAGE_HELPERS["agy-launcher"], args: [...IMAGE_HELPERS["agy-launcher"].args] }, { command: "/opt/channelgate/bin/cg-agy", args: [] });
});

test("a home-file attempt hands the runner its run home and the config file inside it", () => {
  const facts = (mcpTransport: string, mcpConfigFile: string) => buildAttemptContext(
    { cwd: "/w", meta: {}, clean: false, grantArtifacts: {}, origin: "slack", authorId: "U1" } as any,
    { adapter: { mcpMetaKey: "allowedMcps", instructionFile: "AGENTS.md", mcpTransport }, target: { artifactDir: "/art" }, mcpConfigFile, session: { id: "", fresh: true } } as any,
  );
  const agy = facts("home-file", "/art/agy/home-abc");
  assert.equal(agy.runtime.runHome, "/art/agy/home-abc");
  assert.equal(agy.runtime.mcpConfigFile, "/art/agy/home-abc/.gemini/config/mcp_config.json");
  const claude = facts("file", "/art/cg-mcp-1.json");
  assert.equal(claude.runtime.runHome, "");
  assert.equal(claude.runtime.mcpConfigFile, "/art/cg-mcp-1.json");
});
