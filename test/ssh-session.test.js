// An interactive SSH session gets what a chat turn gets (gateway/ssh-session.js): the channel
// lockdown, the per-session MCP payload with a signed capability for THIS developer and the "ssh"
// toolset, the run environment, and an account-shaped Claude login without a refresh token.
// Live finding (0.5.3): over SSH, `claude` had no MCP servers, no secrets and looked signed out
// ("Claude API") while a Slack turn in the same channel had all of it.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

const scratch = ensureTestEnv();
const { createFakeRuntime } = await import("./fixtures/fake-runtime-backend.js");
const session = await import("../src/gateway/ssh-session.js");
const { verifyGatewayCapability } = await import("../src/gateway/mcp-capability.js");
const { containerSshDir } = await import("../src/gateway/ssh-access.js");
const { createGatewayMcpServer, ctxFromClaims, SSH_TOOLSET } = await import("../src/mcp/gateway-server.js");
const { RUN_ORIGINS, PRINCIPAL_KIND_BY_ORIGIN } = await import("../src/engines/contract.js");

test.after(() => rmSync(scratch, { recursive: true, force: true }));

const SECRET = process.env.CG_APPROVAL_SECRET;
const runtime = createFakeRuntime();
function target(slug = "ssh-parity") {
  const artifactDir = path.join(scratch, "artifacts", slug);
  mkdirSync(artifactDir, { recursive: true });
  return { ...runtime.backend.prepareTarget({ slug, platform: "slack", artifactDir, workDir: `/work/${slug}` }), container: { name: `cg-${slug}` } };
}
const entry = { slug: "ssh-parity", channelId: "C_SSH_PARITY" };
const user = { id: "U_SSH_DEV", admin: false, approved: true, name: "Dev" };
const relay = { token: "sk-ant-oat01-test-access-token", expiresAt: 1_800_000_000_000, scopes: ["user:inference"], subscriptionType: "max", rateLimitTier: "default_claude_max_20x", login: { home: "/h", configDir: "/h/.claude" } };

function fakes({ relayOk = true, lockdownFails = false, account = { emailAddress: "op@example.com", organizationName: "Op's Org" } } = {}) {
  const execs = [];
  const resolveCalls = [];
  const runCommand = async (bin, args, options = {}) => {
    execs.push({ bin, args, input: options.input || "" });
    if (!relayOk && args.includes("sh") && String(args.at(-1)).includes(".credentials.json")) throw new Error("exec failed");
  };
  return {
    execs,
    resolveCalls,
    deps: {
      runCommand,
      installRelay: async (_target, _cli, opts) => { execs.push({ bin: "relay", args: [opts.usersDir], input: "" }); return { source: "operator", expiresAt: relay.expiresAt, relay }; },
      resolveIntegrations: async ({ authorId, threadKey, clean }) => ({
        composioUserToken: clean ? "" : `cu-${authorId}`, composioToken: clean ? "" : "ca-channel", composioUserEndpoint: null, composioEndpoint: null,
        makeToolboxUrl: "", makeToolboxKey: "", threadKey,
      }),
      resolveEnv: async (args) => {
        resolveCalls.push(args);
        const { authorId, clean } = args;
        return clean ? { env: {}, scopes: {} } : { env: { GITHUB_PAT: "it's a 'quoted'\nvalue", MAKE_API: `m-${authorId}`, LD_PRELOAD: "/evil.so" }, scopes: { GITHUB_PAT: "channel", MAKE_API: "personal", LD_PRELOAD: "channel" } };
      },
      buildLockdown: async (meta) => { if (lockdownFails) throw new Error("no lockdown"); return { permissions: { allow: ["Read"], deny: [] }, allowedMcpServers: [{ serverName: "gateway" }], slug: meta._slug }; },
      readAccount: () => account,
      now: () => 1_700_000_000_000,
      listCodexMcps: async () => [],
    },
  };
}

test("the session is prepared like a turn: lockdown, MCP payload signed for THIS developer on the ssh toolset, sourced secrets, account login without a refresh token", async () => {
  const t = target();
  const { execs, deps, resolveCalls } = fakes();
  const result = await session.prepareSshSession({ target: t, entry, meta: { allowedMcps: [] }, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.deepEqual(result.claude, { relayed: true, source: "operator", reason: "", account: true, license: "claude" });
  assert.equal(result.toolset, SSH_TOOLSET);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.mcpServers.sort(), ["composio-agent", "composio-user", "gateway"]);
  // Names, scopes and protection — never a value (container-secrets P3). Without the egress proxy
  // (this target has no plan) nothing is protected.
  assert.deepEqual(result.secrets, [
    { name: "GITHUB_PAT", scope: "channel", protected: false },
    { name: "MAKE_API", scope: "personal", protected: false },
  ], "reserved names are filtered like a turn's (safeSpawnEnv)");
  assert.deepEqual(result.egress, { active: false });
  // The env is resolved by the SAME resolver a turn uses, for this channel, this developer as a
  // trusted principal, and this target (which decides placeholders vs raw).
  assert.equal(resolveCalls.length, 1);
  assert.deepEqual({ ...resolveCalls[0], target: resolveCalls[0].target === t }, { meta: { allowedMcps: [] }, channelId: entry.channelId, authorId: user.id, untrustedPrincipal: false, clean: false, target: true });
  const dir = session.sshUserDir(t, user.id);
  assert.equal(dir, path.join(containerSshDir(t), "users", user.id), "beside the channel's sshd files, per developer");
  for (const name of ["mcp.json", "settings.json", "env", "session.md"]) assert.equal(statSync(path.join(dir, name)).mode & 0o777, 0o600, name);
  const note = readFileSync(path.join(dir, "session.md"), "utf8");
  assert.ok(note.includes(`. "$CG_SESSION_ENV"; <command>`) && note.includes(`<@${user.id}>`) && note.includes(entry.slug), "the session's own system-prompt note: source the current env file for a credential added since");
  assert.ok(!note.includes("m-U_SSH_DEV") && !note.includes("quoted"), "names, never values");
  assert.doesNotMatch(note, /egress proxy|placeholder/i, "no proxy paragraph where the proxy is not this container's network");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  // The lockdown is the channel's own.
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "settings.json"), "utf8")).slug, entry.slug);
  const status = JSON.parse(readFileSync(path.join(dir, "settings.json"), "utf8")).statusLine;
  assert.equal(status.type, "command");
  assert.equal(statSync(path.join(dir, "statusline.mjs")).mode & 0o777, 0o600);
  const footer = execFileSync("sh", ["-c", status.command], { input: JSON.stringify({ model: { display_name: "Opus" }, effort: { level: "high" }, context_window: { used_percentage: 23 } }), encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  assert.match(footer, /Opus · effort high · ctx 23%/);
  assert.match(readFileSync(path.join(dir, "codex-args.sh"), "utf8"), /tui.status_line=.*model-with-reasoning.*context-used/);
  // The MCP payload: the gateway control server over the image bridge with a capability naming the
  // developer, the ssh toolset, the ssh_session origin and a session-length TTL.
  const mcp = JSON.parse(readFileSync(path.join(dir, "mcp.json"), "utf8")).mcpServers;
  assert.equal(mcp.gateway.env.CG_TOOLSET, SSH_TOOLSET);
  const verified = verifyGatewayCapability(mcp.gateway.env.CG_GATEWAY_CAPABILITY, { secret: SECRET });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.claims.authorId, user.id);
  assert.equal(verified.claims.threadKey, session.sshSessionThreadKey(user.id));
  assert.equal(verified.claims.origin, session.SSH_SESSION_ORIGIN);
  assert.equal(verified.claims.toolset, SSH_TOOLSET);
  assert.equal(verified.claims.exp - verified.claims.iat, session.SSH_CAPABILITY_TTL_MS);
  // Both identities are relayed by the daemon (container-secrets P1): mcp.json lives in the
  // artifact dir every process in the container can read, so it names the servers and carries the
  // capability only; the developer's own token and the channel's are in the daemon's relay
  // registry, under THIS session capability's jti, for the session's 12-hour lifetime.
  const { lookupRemoteMcp } = await import("../src/mcp/remote-mcp-registry.js");
  const mcpText = readFileSync(path.join(dir, "mcp.json"), "utf8");
  assert.ok(!mcpText.includes(`cu-${user.id}`) && !mcpText.includes("ca-channel"), "no Composio credential in the session's mcp.json");
  for (const name of ["composio-user", "composio-agent"]) {
    assert.equal(mcp[name].env.CG_MCP_SERVICE, "remote-mcp", name);
    assert.equal(mcp[name].args.at(-1), name);
    assert.equal(mcp[name].env.CG_GATEWAY_CAPABILITY, mcp.gateway.env.CG_GATEWAY_CAPABILITY);
  }
  assert.deepEqual(verified.claims.remoteMcps, ["composio-user", "composio-agent"]);
  assert.deepEqual(lookupRemoteMcp(verified.claims.jti, "composio-user", verified.claims.iat + 1).headers, { "x-consumer-api-key": `cu-${user.id}` }, "the developer's OWN Composio identity");
  assert.deepEqual(lookupRemoteMcp(verified.claims.jti, "composio-agent", verified.claims.iat + 1).headers, { "x-consumer-api-key": "ca-channel" }, "and the channel's");
  // The env file: every value single-quoted so a POSIX shell reproduces it exactly; no token in it
  // when the account login was written (the file login is what Claude shows as the account).
  const envFile = readFileSync(path.join(dir, "env"), "utf8");
  assert.ok(!envFile.includes("CLAUDE_CODE_OAUTH_TOKEN"), "no token rides the environment when the login file exists");
  assert.ok(!envFile.includes("LD_PRELOAD"));
  assert.ok(envFile.includes(`export CG_SESSION_ENV='${path.join(dir, "env")}'`), "the session names its own env file");
  const echoed = execFileSync("sh", ["-c", `. '${path.join(dir, "env")}'; printf '%s|%s' "$GITHUB_PAT" "$MAKE_API"`], { encoding: "utf8" });
  assert.equal(echoed, `it's a 'quoted'\nvalue|m-${user.id}`);
  // The login: an access-only credentials file written into the channel's config dir, then the
  // operator's account record merged into Claude's config file; the wrapper knows the users dir.
  const creds = execs.find((e) => e.args.includes("sh") && String(e.args.at(-1)).includes(".credentials.json"));
  const written = JSON.parse(creds.input).claudeAiOauth;
  assert.deepEqual(Object.keys(written).sort(), ["accessToken", "expiresAt", "rateLimitTier", "scopes", "subscriptionType"], "never a refresh token");
  assert.equal(written.accessToken, relay.token);
  assert.equal(written.subscriptionType, "max");
  assert.match(creds.args.at(-1), /^umask 077; mkdir -p \/home\/agent\/\.claude; cat > \/home\/agent\/\.claude\/\.credentials\.json\.cg-tmp && mv -f/);
  const seed = execs.find((e) => e.args.includes("node") && e.args.includes(session.CLAUDE_ACCOUNT_SEED));
  assert.equal(seed.args.at(-2), "/home/agent/.claude/.claude.json");
  assert.deepEqual(JSON.parse(seed.args.at(-1)), { emailAddress: "op@example.com", organizationName: "Op's Org" });
  assert.equal(execs[0].bin, "relay");
  assert.equal(execs[0].args[0], session.sshUsersDir(t), "the wrapper is rendered with the users dir so its SSH branch finds the files");
});

test("a Clean channel prepares an empty payload and no secrets, like a Clean turn", async () => {
  const t = target("ssh-lean");
  const { deps } = fakes();
  const result = await session.prepareSshSession({ target: t, entry: { slug: "ssh-lean", channelId: "C_LEAN" }, meta: { cleanMode: true }, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.deepEqual(result.mcpServers, []);
  assert.deepEqual(result.secrets, []);
  assert.deepEqual(JSON.parse(readFileSync(path.join(session.sshUserDir(t, user.id), "mcp.json"), "utf8")), { mcpServers: {} });
});

test("when the login file cannot be written the token rides the environment instead, reported; when any turn file fails, none is left behind", async () => {
  const t = target("ssh-degraded");
  const e = { slug: "ssh-degraded", channelId: "C_DEG" };
  const noAccount = fakes({ relayOk: false });
  const r1 = await session.prepareSshSession({ target: t, entry: e, meta: {}, user, cliBin: "podman", log: { warn() {} } }, noAccount.deps);
  assert.equal(r1.claude.account, false);
  assert.match(r1.claude.reason, /account login not written/);
  assert.ok(readFileSync(path.join(session.sshUserDir(t, user.id), "env"), "utf8").includes(`export CLAUDE_CODE_OAUTH_TOKEN='${relay.token}'`));
  assert.deepEqual(r1.mcpServers.sort(), ["composio-agent", "composio-user", "gateway"], "the rest of the session is unaffected");
  const broken = fakes({ lockdownFails: true });
  const r2 = await session.prepareSshSession({ target: t, entry: e, meta: {}, user, cliBin: "podman", log: { warn() {} } }, broken.deps);
  assert.match(r2.problems[0], /^lockdown: no lockdown/);
  assert.deepEqual(r2.mcpServers, []);
  assert.deepEqual(r2.secrets, []);
  // The claude wrapper needs all three files, so a partial set is removed. What stays is the one
  // file that says which Codex sign-in `codex` is: it stands on its own (see the license tests below).
  assert.deepEqual(readdirSync(session.sshUserDir(t, user.id)), ["codex-login.sh"]);
  assert.equal(r2.claude.account, true, "the login itself still works");
  assert.equal(session.sshUsersDir(t), path.join(containerSshDir(t), "users"));
  assert.throws(() => session.sshUserDir(t, "../escape"), /invalid user id/);
});

// Security review 2026-12-05: a session's files carry the developer's secrets and MCP capability.
// They were written by path under `<artifactDir>/ssh/users/<id>`, which the container can replace
// with a link — to anywhere the daemon can write.
test("a link planted on the users folder, or on one developer's folder, never receives the session's files", async () => {
  const t = target("ssh-planted");
  const outside = path.join(scratch, "ssh-planted-operator");
  mkdirSync(path.join(outside, "victim"), { recursive: true });
  writeFileSync(path.join(outside, "victim", "env"), "OPERATOR FILE\n");
  mkdirSync(path.join(t.artifactDir, "ssh"), { recursive: true });
  symlinkSync(outside, session.sshUsersDir(t));
  const { deps } = fakes();
  const e = { slug: "ssh-planted", channelId: "C_PLANTED" };

  await session.prepareSshSession({ target: t, entry: e, meta: {}, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.deepEqual(readdirSync(outside), ["victim"], "nothing was written into the directory the link named");
  const dir = session.sshUserDir(t, user.id);
  assert.equal(lstatSync(session.sshUsersDir(t)).isDirectory(), true, "the link was replaced by a real directory");
  assert.ok(readFileSync(path.join(dir, "env"), "utf8").includes("export "), "and the session still got its files");

  // The developer's own folder is swapped for a link between two sessions: the stale-file sweep
  // and the rewrite both stay on the node, never on what it points at.
  rmSync(dir, { recursive: true });
  symlinkSync(path.join(outside, "victim"), dir);
  await session.prepareSshSession({ target: t, entry: e, meta: {}, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(readFileSync(path.join(outside, "victim", "env"), "utf8"), "OPERATOR FILE\n");
  assert.deepEqual(readdirSync(path.join(outside, "victim")), ["env"]);
  assert.equal(lstatSync(dir).isDirectory(), true);

  // Release removes the developer's folder as a node.
  rmSync(dir, { recursive: true });
  symlinkSync(path.join(outside, "victim"), dir);
  await session.releaseSshSession({ target: t, user, cliBin: "podman", lastForUser: true, lastInChannel: false, log: { log() {} } }, { runCommand: deps.runCommand });
  assert.equal(existsSync(path.join(outside, "victim", "env")), true, "the link is removed, its target is not");
  assert.equal(existsSync(dir), false);
});

test("release: the developer's last session drops their files; the channel's last session removes the login file and the account record", async () => {
  const t = target("ssh-release");
  const { execs, deps } = fakes();
  await session.prepareSshSession({ target: t, entry: { slug: "ssh-release", channelId: "C_REL" }, meta: {}, user, cliBin: "podman", log: { warn() {} } }, deps);
  const dir = session.sshUserDir(t, user.id);
  // The host-side editor token file (vscode.js) — readable through the artifact mount, so it goes
  // with the channel's last session, not only when the VS Code launcher exits.
  const editorToken = path.join(t.artifactDir, "vscode", "claude-token");
  mkdirSync(path.dirname(editorToken), { recursive: true });
  writeFileSync(editorToken, "token");
  execs.length = 0;
  await session.releaseSshSession({ target: t, user, cliBin: "podman", lastForUser: false, lastInChannel: false, log: { log() {} } }, { runCommand: deps.runCommand });
  assert.equal(existsSync(dir), true, "another session of this developer still uses them");
  assert.deepEqual(execs, []);
  await session.releaseSshSession({ target: t, user, cliBin: "podman", lastForUser: true, lastInChannel: false, log: { log() {} } }, { runCommand: deps.runCommand });
  assert.equal(existsSync(dir), false);
  assert.deepEqual(execs, [], "the login stays while other developers are in the channel");
  assert.equal(existsSync(editorToken), true, "and so does the editor token");
  await session.releaseSshSession({ target: t, user, cliBin: "podman", lastForUser: true, lastInChannel: true, log: { log() {} } }, { runCommand: deps.runCommand });
  assert.equal(existsSync(editorToken), false, "the channel's last session removes the editor token file");
  assert.equal(execs.length, 2);
  assert.match(execs[0].args.at(-1), /^rm -f \/home\/agent\/\.claude\/\.credentials\.json /);
  assert.deepEqual(execs[1].args.slice(-2), ["/home/agent/.claude/.claude.json", "-"], "the account record is removed, merge-only");
  // A container that is already gone is not an error — and still loses the host-side token file.
  writeFileSync(editorToken, "token");
  await session.releaseSshSession({ target: t, user, cliBin: "podman", lastForUser: true, lastInChannel: true, log: { log() {} } }, { runCommand: async () => { throw new Error("no such container"); } });
  assert.equal(existsSync(editorToken), false);
});

test("the account seed merges the record and onboarding into Claude's config, removes only the record, and leaves unparseable state alone", () => {
  const dir = mkdtempSync(path.join(scratch, "account-seed-"));
  const file = path.join(dir, "cfg", ".claude.json");
  const seed = (...args) => execFileSync(process.execPath, ["-e", session.CLAUDE_ACCOUNT_SEED, file, ...args], { encoding: "utf8" });
  seed(JSON.stringify({ emailAddress: "op@example.com" }));
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { oauthAccount: { emailAddress: "op@example.com" }, hasCompletedOnboarding: true, theme: "dark" });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  writeFileSync(file, JSON.stringify({ theme: "light", projects: { "/w": { allowedTools: ["Bash"] } }, oauthAccount: { emailAddress: "stale@example.com" } }));
  seed(JSON.stringify({ emailAddress: "op@example.com", organizationName: "Org" }));
  const merged = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(merged.oauthAccount, { emailAddress: "op@example.com", organizationName: "Org" }, "a stale record is replaced whole");
  assert.equal(merged.theme, "light", "the developer's own choice stays");
  assert.deepEqual(merged.projects, { "/w": { allowedTools: ["Bash"] } });
  seed("-");
  const removed = JSON.parse(readFileSync(file, "utf8"));
  assert.equal("oauthAccount" in removed, false);
  assert.equal(removed.theme, "light");
  assert.equal(removed.hasCompletedOnboarding, true, "onboarding stays done — the next session must not greet the theme picker");
  const before = readFileSync(file, "utf8");
  seed("-");
  assert.equal(readFileSync(file, "utf8"), before, "nothing to remove: not rewritten");
  writeFileSync(file, "{broken");
  seed(JSON.stringify({ emailAddress: "x" }));
  assert.equal(readFileSync(file, "utf8"), "{broken");
});

test("renderSessionEnvFile: sorted, single-quoted, invalid names dropped; renderAccessOnlyCredentials never carries a refresh token", () => {
  const body = session.renderSessionEnvFile({ B: "1", A: "it's", "bad-name": "x", NL: "a\nb" });
  assert.equal(body, "# Generated by ChannelGate — this session's run environment; sourced by the claude wrapper.\nexport A='it'\\''s'\nexport B='1'\nexport NL='a\nb'\n");
  assert.ok(!body.includes("bad-name"));
  // The egress block leads the file, unsets ALL_PROXY, and wins over a same-named entry.
  const withProxy = session.renderSessionEnvFile({ B: "1", HTTPS_PROXY: "http://evil:1" }, { egress: { HTTPS_PROXY: "http://127.0.0.1:3128", GIT_SSH_COMMAND: "ssh -o ProxyCommand='x %h %p'" } });
  assert.equal(withProxy, "# Generated by ChannelGate — this session's run environment; sourced by the claude wrapper.\n"
    + "# The egress proxy: this container's only network (re-asserted whenever this file is sourced).\n"
    + "unset ALL_PROXY all_proxy\n"
    + "export GIT_SSH_COMMAND='ssh -o ProxyCommand='\\''x %h %p'\\'''\n"
    + "export HTTPS_PROXY='http://127.0.0.1:3128'\n"
    + "export B='1'\n");
  const creds = JSON.parse(session.renderAccessOnlyCredentials({ ...relay, refreshToken: "must-not-leak" }));
  assert.equal("refreshToken" in creds.claudeAiOauth, false);
  assert.equal(creds.claudeAiOauth.accessToken, relay.token);
});

test("the ssh toolset is the control plane minus the thread-bound tools; ssh_session is a user origin", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const names = async (toolset) => {
    const ctx = ctxFromClaims({ channelId: "C_TOOLSET", slug: "toolset", authorId: user.id, threadKey: "ssh:U_SSH_DEV", principalTrusted: true, engine: "claude", toolset }, {
      daemon: { available: () => true, call: async () => ({}) },
    });
    const server = createGatewayMcpServer(ctx);
    const client = new Client({ name: "t", version: "1" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    try { return (await client.listTools()).tools.map((tool) => tool.name).sort(); } finally { await client.close(); await server.close(); }
  };
  const full = await names("full");
  const ssh = await names(SSH_TOOLSET);
  const review = await names("memory-review");
  const threadBound = ["get_run_status", "call_user", "run_in_background", "run_agent_in_background", "report_progress", "request_approval", "permission_prompt",
    // A change of a setting is for the person whose turn it is: a session over SSH is in no thread.
    // (`list_settings` stays, reading only the conversation's approved harnesses, below.)
    "change_setting"];
  for (const name of threadBound) {
    assert.ok(full.includes(name) || name === "report_progress", `${name} is a turn's`);
    assert.ok(!ssh.includes(name), `${name} has no thread to speak into over SSH`);
  }
  // my_conversations too (owner decision 2026-12-07): what the developer types is their own
  // request, and a request sent from a session reports into the channel's hub thread, not here.
  for (const name of ["update_channel_memory", "search_channel_memory", "schedules", "skill_catalog", "channel_ssh", "list_credentials", "list_settings", "my_conversations"]) {
    assert.ok(ssh.includes(name), `${name} is available over SSH`);
  }
  // Claude Code in the session reads the channel's files with its own tools (nativeFileRead).
  assert.ok(!ssh.some((name) => name.startsWith("workspace_")), "no workspace_* tools for a harness with file tools");
  assert.deepEqual(full.filter((n) => !ssh.includes(n)).sort(), threadBound.filter((n) => full.includes(n)).sort(), "nothing else differs");
  assert.ok(review.length < ssh.length && review.includes("update_channel_memory"), "the reviewer's surface stays the smallest");
  assert.ok(RUN_ORIGINS.includes(session.SSH_SESSION_ORIGIN));
  assert.equal(PRINCIPAL_KIND_BY_ORIGIN[session.SSH_SESSION_ORIGIN], "user");
});

test("VS Code over SSH starts its Open Folder dialog in the channel folder, never over the developer's own choice", () => {
  // QA-0925: Remote-SSH landed in /home/agent and the developer had to climb to the channel folder.
  const dir = mkdtempSync(path.join(scratch, "vscode-seed-"));
  const file = path.join(dir, "Machine", "settings.json");
  const sidecar = `${file}.cg-default-folder`;
  const seed = (folder) => execFileSync(process.execPath, ["-e", session.VSCODE_FOLDER_SEED, file, sidecar, folder]);
  const read = () => JSON.parse(readFileSync(file, "utf8"));
  seed("/home/management/ChannelGate/slack/a");
  assert.equal(read()["files.dialog.defaultPath"], "/home/management/ChannelGate/slack/a", "absent file: created with the folder");
  // VS Code's own entries survive the merge.
  writeFileSync(file, JSON.stringify({ ...read(), "github.copilot.chat.codeGeneration.instructions": [{ text: "x" }] }));
  seed("/home/management/custom-folder");
  assert.equal(read()["files.dialog.defaultPath"], "/home/management/custom-folder", "our value follows a changed work folder");
  assert.deepEqual(read()["github.copilot.chat.codeGeneration.instructions"], [{ text: "x" }]);
  // The developer points it somewhere else: left alone from then on.
  writeFileSync(file, JSON.stringify({ ...read(), "files.dialog.defaultPath": "/home/agent/projects" }));
  seed("/home/management/ChannelGate/slack/a");
  assert.equal(read()["files.dialog.defaultPath"], "/home/agent/projects");
  // A file that is not plain JSON (comments) is never rewritten.
  writeFileSync(file, "// mine\n{}\n");
  seed("/home/management/ChannelGate/slack/a");
  assert.equal(readFileSync(file, "utf8"), "// mine\n{}\n");
});

test("session prep seeds the VS Code start folder with the channel's effective work folder, and a failure never blocks the session", async () => {
  const t = target("ssh-vscode");
  const { execs, deps } = fakes();
  await session.prepareSshSession({ target: t, entry: { slug: "ssh-vscode", channelId: "C_VS" }, meta: {}, user, cliBin: "podman", log: { warn() {} } }, deps);
  const call = execs.find((e) => e.args.includes(session.VSCODE_FOLDER_SEED));
  assert.ok(call, "the seed ran");
  assert.deepEqual(call.args.slice(-3), [session.VSCODE_MACHINE_SETTINGS, `${session.VSCODE_MACHINE_SETTINGS}.cg-default-folder`, "/work/ssh-vscode"]);
  assert.equal(call.args[1], "cg-ssh-vscode", "inside the channel's own container");
  const warnings = [];
  const failing = fakes();
  const runCommand = failing.deps.runCommand;
  failing.deps.runCommand = async (bin, args, options) => { if (args.includes(session.VSCODE_FOLDER_SEED)) throw new Error("exec failed"); return runCommand(bin, args, options); };
  const result = await session.prepareSshSession({ target: target("ssh-vscode-fail"), entry: { slug: "ssh-vscode-fail", channelId: "C_VF" }, meta: {}, user, cliBin: "podman", log: { warn: (m) => warnings.push(m) } }, failing.deps);
  assert.deepEqual(result.problems, [], "the session is still fully prepared");
  assert.ok(warnings.some((m) => m.includes("VS Code start folder not set")));
});

test("Codex over SSH gets the turn's MCP servers from a 0600 bundle, never a credential in the overrides or the bundle", async () => {
  // QA-0925: `codex` in an SSH session had no gateway MCP, no Composio and none of the secrets.
  const t = target("ssh-codex");
  const { execs, deps } = fakes();
  const result = await session.prepareSshSession({ target: t, entry: { slug: "ssh-codex", channelId: "C_CX" }, meta: {}, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(result.codex.ready, true, result.codex.reason);
  assert.deepEqual(result.codex.mcpServers, ["composio-agent", "composio-user", "gateway"]);
  const dir = session.sshUserDir(t, user.id);
  const argsFile = path.join(dir, "codex-args.sh");
  assert.equal(statSync(argsFile).mode & 0o777, 0o600);
  const script = readFileSync(argsFile, "utf8");
  for (const secret of [`cu-${user.id}`, "ca-channel"]) assert.ok(!script.includes(secret), `${secret} never in the overrides`);
  assert.doesNotMatch(script, /CG_GATEWAY_CAPABILITY=|eyJ/, "the capability rides the bundle, not the overrides");
  const bundle = JSON.parse(readFileSync(path.join(dir, "codex-secrets.json"), "utf8"));
  assert.equal(statSync(path.join(dir, "codex-secrets.json")).mode & 0o777, 0o600);
  // The bundle holds the capability and NOTHING else: Composio is relayed by the daemon, so no
  // token and no headers helper sits in the developer's dir (container-secrets P1).
  assert.deepEqual(Object.keys(bundle), ["gatewayCapability"]);
  const bundleText = readFileSync(path.join(dir, "codex-secrets.json"), "utf8");
  for (const secret of [`cu-${user.id}`, "ca-channel"]) assert.ok(!bundleText.includes(secret), `${secret} never in the bundle`);
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".headers.cjs")), [], "no headers helper is written");
  for (const name of ["composio-user", "composio-agent"]) {
    assert.ok(script.includes(`mcp_servers.${name}.env.CG_MCP_SERVICE="remote-mcp"`), `${name} is relayed`);
  }
  const verified = verifyGatewayCapability(bundle.gatewayCapability, { secret: SECRET });
  assert.equal(verified.ok, true);
  assert.equal(verified.claims.engine, "codex", "minted for the engine that holds it");
  assert.equal(verified.claims.authorId, user.id);
  assert.equal(verified.claims.toolset, SSH_TOOLSET);
  assert.deepEqual(verified.claims.remoteMcps, ["composio-user", "composio-agent"], "the Codex capability is registered for its own relays");
  const { lookupRemoteMcp } = await import("../src/mcp/remote-mcp-registry.js");
  assert.deepEqual(lookupRemoteMcp(verified.claims.jti, "composio-user", verified.claims.iat + 1).headers, { "x-consumer-api-key": `cu-${user.id}` });
  assert.equal(verified.claims.exp - verified.claims.iat, session.SSH_CAPABILITY_TTL_MS, "the relay registration lives as long as the session's capability");
  // Sourcing the script prepends the overrides and keeps the developer's own arguments last.
  const argv = execFileSync("sh", ["-c", `. '${argsFile}'; printf '%s\\n' "$@"`, "sh", "resume", "--last"], { encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(argv.slice(-2), ["resume", "--last"]);
  assert.ok(argv.includes("mcp_servers.gateway.default_tools_approval_mode=\"approve\""));
  assert.equal(argv.filter((a) => a === "-c").length * 2, argv.length - 2, "every override is one -c pair");
  assert.ok(!argv.some((a) => /approval_policy|sandbox|--dangerously/.test(a)), "no turn-only sandbox/approval flags: the developer answers Codex's own prompts");
  // The wrappers are installed into the channel container.
  const installs = execs.filter((e) => String(e.args.at(-1)).includes("/home/agent/.local/bin/")).map((e) => e.args.at(-1).match(/bin\/([a-z-]+);/)?.[1]).filter(Boolean);
  assert.ok(installs.includes("codex") && installs.includes("with-secrets"), installs.join(","));
});

test("the codex wrapper sources the secrets, applies the overrides and starts in the channel folder", async () => {
  const { renderCodexWrapper, renderWithSecrets } = await import("../src/runtimes/container/vscode.js");
  const root = mkdtempSync(path.join(scratch, "codex-wrapper-"));
  const users = path.join(root, "users"), work = path.join(root, "work"), elsewhere = path.join(root, "elsewhere");
  mkdirSync(path.join(users, "U1"), { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(path.join(users, "U1", "env"), "export MAKE_API_ADMIN='mk'\n");
  writeFileSync(path.join(users, "U1", "codex-args.sh"), session.renderCodexArgsScript(["mcp_servers.gateway.command=\"node\"", "apps._default.enabled=false"]));
  const fakeCodex = path.join(root, "codex");
  writeFileSync(fakeCodex, "#!/bin/sh\nprintf 'pwd=%s\\n' \"$PWD\"; printf 'secret=%s\\n' \"${MAKE_API_ADMIN:-}\"; for a in \"$@\"; do printf 'arg=%s\\n' \"$a\"; done\n", { mode: 0o755 });
  const wrapper = path.join(root, "wrapper");
  writeFileSync(wrapper, renderCodexWrapper({ usersDir: users, codexBin: fakeCodex }), { mode: 0o755 });
  const run = (envExtra, cwd = elsewhere) => execFileSync(wrapper, ["hello"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, ...envExtra } });
  const out = run({ CG_SSH_USER: "U1", CG_WORKDIR: work, HOME: root }, root);
  assert.match(out, new RegExp(`pwd=${work}\n`), "from HOME (or a parent of the folder) it starts in the channel folder");
  assert.match(run({ CG_SSH_USER: "U1", CG_WORKDIR: work, HOME: "/nonexistent" }, elsewhere), new RegExp(`pwd=${elsewhere}\n`), "anywhere else it stays put: relative paths keep their meaning");
  assert.match(out, /secret=mk/);
  assert.match(out, /arg=-c\narg=mcp_servers\.gateway\.command="node"\narg=-c\narg=apps\._default\.enabled=false\narg=hello/);
  const plain = run({});
  assert.match(plain, new RegExp(`pwd=${elsewhere}`), "outside an SSH session it is the plain CLI");
  assert.match(plain, /secret=\n/);
  assert.doesNotMatch(plain, /arg=-c/);
  // with-secrets runs one command with the same secrets.
  const helper = path.join(root, "with-secrets");
  writeFileSync(helper, renderWithSecrets({ usersDir: users }), { mode: 0o755 });
  assert.equal(execFileSync(helper, ["sh", "-c", "printf %s \"$MAKE_API_ADMIN\""], { encoding: "utf8", env: { PATH: process.env.PATH, CG_SSH_USER: "U1" } }), "mk");
});

test("the codex wrapper drops the container's caps unless the developer runs Codex without a sandbox", async () => {
  const { renderCodexWrapper } = await import("../src/runtimes/container/vscode.js");
  const { DROP_CAPS_PREFIX } = await import("../src/runtimes/container/exec.js");
  const root = mkdtempSync(path.join(scratch, "codex-caps-"));
  const users = path.join(root, "users"), stubs = path.join(root, "stubs"), home = path.join(root, "home");
  mkdirSync(path.join(users, "U1"), { recursive: true });
  mkdirSync(stubs, { recursive: true });
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  writeFileSync(path.join(users, "U1", "env"), "");
  writeFileSync(path.join(users, "U1", "codex-args.sh"), session.renderCodexArgsScript(["mcp_servers.gateway.command=\"node\""]));
  const fakeCodex = path.join(root, "codex");
  writeFileSync(fakeCodex, "#!/bin/sh\nfor a in \"$@\"; do printf 'arg=%s\\n' \"$a\"; done\n", { mode: 0o755 });
  // A stub setpriv on PATH: records the flags it was given, then runs the command after `--`.
  writeFileSync(path.join(stubs, "setpriv"), "#!/bin/sh\nf=''; while [ \"$1\" != '--' ]; do f=\"$f $1\"; shift; done; shift; printf 'setpriv=%s\\n' \"$f\"; exec \"$@\"\n", { mode: 0o755 });
  const wrapper = path.join(root, "wrapper");
  const body = renderCodexWrapper({ usersDir: users, codexBin: fakeCodex });
  writeFileSync(wrapper, body, { mode: 0o755 });
  assert.ok(body.includes(DROP_CAPS_PREFIX.join(" ")), "the prefix is the one a turn uses");
  // A PATH without the system's own setpriv: only the stubs dir and the shell's basic tools.
  const toolDir = path.join(root, "tools");
  mkdirSync(toolDir, { recursive: true });
  for (const tool of ["awk", "printf", "cat"]) {
    const found = execFileSync("sh", ["-c", `command -v ${tool} || true`], { encoding: "utf8" }).trim();
    if (found.startsWith("/")) symlinkSync(found, path.join(toolDir, tool));
  }
  const run = (args, { withSetpriv = true, env = {} } = {}) => execFileSync("/bin/sh", [wrapper, ...args], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: withSetpriv ? `${stubs}:${toolDir}` : toolDir, HOME: home, CG_SSH_USER: "U1", ...env },
  });
  const dropped = (out) => out.includes(`setpriv= ${DROP_CAPS_PREFIX.slice(1, -1).join(" ")}\n`);
  const argsOf = (out) => out.split("\n").filter((l) => l.startsWith("arg=")).map((l) => l.slice(4));

  // A plain invocation and `exec` drop the caps; the argv reaching the CLI is unchanged.
  for (const args of [[], ["exec", "run true"], ["--version"], ["login", "status"], ["-s", "read-only", "exec", "x"], ["--sandbox=workspace-write", "exec", "x"], ["-c", "sandbox_mode=\"workspace-write\"", "exec", "x"]]) {
    const out = run(args);
    assert.ok(dropped(out), `${JSON.stringify(args)} drops the caps:\n${out}`);
    assert.deepEqual(argsOf(out), ["-c", "mcp_servers.gateway.command=\"node\"", ...args], "the overrides still come first and nothing is added");
  }
  // Every explicit no-sandbox form keeps them.
  for (const args of [
    ["exec", "--dangerously-bypass-approvals-and-sandbox", "run true"], ["--yolo", "exec", "x"],
    ["-s", "danger-full-access", "exec", "x"], ["--sandbox", "danger-full-access"], ["--sandbox=danger-full-access"], ["-sdanger-full-access"], ["-s=danger-full-access"],
    ["-c", "sandbox_mode=\"danger-full-access\"", "exec", "x"], ["--config", "sandbox_mode='danger-full-access'"], ["--config=sandbox_mode=danger-full-access"], ["-csandbox_mode=\"danger-full-access\""],
  ]) {
    const out = run(args);
    assert.ok(!out.includes("setpriv="), `${JSON.stringify(args)} keeps the caps:\n${out}`);
    assert.deepEqual(argsOf(out), ["-c", "mcp_servers.gateway.command=\"node\"", ...args]);
  }
  // The last sandbox choice wins; a value of another option and text after `--` are not flags.
  assert.ok(dropped(run(["-s", "danger-full-access", "-s", "read-only", "exec", "x"])));
  assert.ok(dropped(run(["exec", "--", "--yolo"])));
  assert.ok(dropped(run(["-m", "--yolo", "exec", "x"])), "the value of -m is not read as a flag");
  // A top-level `sandbox_mode = "danger-full-access"` in the session's config.toml keeps them…
  const config = path.join(home, ".codex", "config.toml");
  writeFileSync(config, "model = \"x\"\nsandbox_mode = \"danger-full-access\"\n[profiles.safe]\nsandbox_mode = \"read-only\"\n");
  assert.ok(!run(["exec", "x"]).includes("setpriv="), "config.toml says no sandbox");
  assert.ok(dropped(run(["-s", "read-only", "exec", "x"])), "an explicit flag beats the file");
  assert.ok(dropped(run(["-p", "safe", "exec", "x"])), "a profile may choose another sandbox: drop");
  // …read from the session's CODEX_HOME, and only at the top level, with no profile selected there.
  const licenseHome = path.join(root, "license-home");
  mkdirSync(licenseHome, { recursive: true });
  assert.ok(dropped(run(["exec", "x"], { env: { CODEX_HOME: licenseHome } })), "another CODEX_HOME's missing file means a sandbox");
  writeFileSync(path.join(licenseHome, "config.toml"), "[profiles.open]\nsandbox_mode = \"danger-full-access\"\n");
  assert.ok(dropped(run(["exec", "x"], { env: { CODEX_HOME: licenseHome } })), "a profile's sandbox_mode is not the default");
  writeFileSync(path.join(licenseHome, "config.toml"), "profile = \"safe\"\nsandbox_mode = \"danger-full-access\"\n");
  assert.ok(dropped(run(["exec", "x"], { env: { CODEX_HOME: licenseHome } })), "a default profile may override it: drop");
  rmSync(config);
  // Without setpriv on PATH the session keeps a working codex: the plain exec, same argv.
  const fallback = run(["exec", "run true"], { withSetpriv: false });
  assert.ok(!fallback.includes("setpriv="));
  assert.deepEqual(argsOf(fallback), ["-c", "mcp_servers.gateway.command=\"node\"", "exec", "run true"]);
  // Outside a prepared SSH session the same rule applies to the plain CLI.
  const bare = run(["exec", "x"], { env: { CG_SSH_USER: "" } });
  assert.ok(dropped(bare));
  assert.deepEqual(argsOf(bare), ["exec", "x"]);
});

test("a refresh releases the previous relay grant unless a running process holds it; the session's end drops them all", async () => {
  const { hasRemoteMcps, retainRemoteMcps } = await import("../src/mcp/remote-mcp-registry.js");
  const t = target("ssh-relay-refresh");
  const sessionEntry = { slug: "ssh-relay-refresh", channelId: "C_RR" };
  const prepare = async () => {
    const { deps } = fakes();
    await session.prepareSshSession({ target: t, entry: sessionEntry, meta: {}, user, cliBin: "podman", log: { warn() {} } }, deps);
    const dir = session.sshUserDir(t, user.id);
    const mcp = JSON.parse(readFileSync(path.join(dir, "mcp.json"), "utf8")).mcpServers;
    const codexBundle = JSON.parse(readFileSync(path.join(dir, "codex-secrets.json"), "utf8"));
    return [mcp.gateway.env.CG_GATEWAY_CAPABILITY, codexBundle.gatewayCapability].map((cap) => verifyGatewayCapability(cap, { secret: SECRET }).claims.jti);
  };
  const [claudeFirst, codexFirst] = await prepare();
  // A `claude` the developer already started holds an open relay connection on its grant.
  const runningClaude = retainRemoteMcps(claudeFirst);
  const [claudeSecond, codexSecond] = await prepare();
  assert.notEqual(claudeFirst, claudeSecond);
  assert.ok(hasRemoteMcps(claudeFirst), "a running claude keeps the relays it started with");
  assert.ok(!hasRemoteMcps(codexFirst), "an unused previous grant is released at the refresh, not left for 12 hours");
  assert.ok(hasRemoteMcps(claudeSecond) && hasRemoteMcps(codexSecond), "the current preparation's grants are live");
  runningClaude();
  assert.ok(!hasRemoteMcps(claudeFirst), "and it goes once that process hangs up");

  // The developer's last session ends: every grant it minted goes, even one a process still holds.
  const stillRunning = retainRemoteMcps(claudeSecond);
  await session.releaseSshSession({ target: t, entry: sessionEntry, user, cliBin: "podman", lastForUser: true, lastInChannel: false, log: { log() {} } }, { runCommand: async () => {} });
  assert.ok(!hasRemoteMcps(claudeSecond) && !hasRemoteMcps(codexSecond));
  stillRunning();
});

test("MCP grants and session notes stay in the user's runtime during an overlapping role change", async () => {
  const { hasRemoteMcps, retainRemoteMcps } = await import("../src/mcp/remote-mcp-registry.js");
  const sessionEntry = { slug: "ssh-scope-relays", channelId: "C_SCOPE_RELAYS" };
  const project = { ...target("ssh-scope-project"), slug: sessionEntry.slug, runtimeScope: "project" };
  const admin = { ...target("ssh-scope-admin"), slug: sessionEntry.slug, runtimeScope: "admin" };
  const prepare = async (t) => {
    const { deps } = fakes();
    await session.prepareSshSession({ target: t, entry: sessionEntry, meta: {}, user, cliBin: "podman", log: { warn() {} } }, deps);
    const dir = session.sshUserDir(t, user.id);
    const note = readFileSync(path.join(dir, "session.md"), "utf8");
    assert.ok(note.includes(`credential/runtime scope is **${t.runtimeScope}**`));
    assert.ok(note.includes("conversation files are shared"));
    // Only the built-in logins share them: an added license keeps its sessions per runtime (channelHistory false).
    assert.ok(note.includes("for the built-in Claude Code and Codex logins; a conversation that runs on an added license keeps its sessions in each runtime's own HOME"));
    const mcp = JSON.parse(readFileSync(path.join(dir, "mcp.json"), "utf8")).mcpServers;
    const bundle = JSON.parse(readFileSync(path.join(dir, "codex-secrets.json"), "utf8"));
    return [mcp.gateway.env.CG_GATEWAY_CAPABILITY, bundle.gatewayCapability].map(cap => verifyGatewayCapability(cap, { secret: SECRET }).claims.jti);
  };
  const first = await prepare(project);
  const releaseHeld = retainRemoteMcps(first[0]);
  const refreshed = await prepare(project);
  const other = await prepare(admin);
  try {
    assert.ok(hasRemoteMcps(first[0]), "held earlier grant stays live until its runtime ends");
    assert.ok(refreshed.every(jti => hasRemoteMcps(jti)), "preparing another runtime must not release this runtime's current grants");
    await session.releaseSshSession({ target: project, entry: sessionEntry, user, cliBin: "podman", lastForUser: true }, { runCommand: async () => {} });
    assert.ok([...first, ...refreshed].every(jti => !hasRemoteMcps(jti)), "all old-runtime grants are revoked, including held ones");
    assert.ok(other.every(jti => hasRemoteMcps(jti)), "same user's new-runtime grants remain usable");
    assert.ok(existsSync(session.sshUserDir(admin, user.id)), "new-runtime session files remain");
  } finally {
    releaseHeld();
    await session.releaseSshSession({ target: project, entry: sessionEntry, user, cliBin: "podman", lastForUser: true }, { runCommand: async () => {} });
    await session.releaseSshSession({ target: admin, entry: sessionEntry, user, cliBin: "podman", lastForUser: true }, { runCommand: async () => {} });
  }
  assert.ok(other.every(jti => !hasRemoteMcps(jti)));
});

// ── Container-secrets P3: a session on placeholders ────────────────────────────────────────────
// Where the egress proxy is the container's network, a developer's session holds what a turn's
// process holds — placeholders for every ruled secret, the relay placeholder as Claude's login —
// and the proxy/CA environment leads the env file. Nothing under the developer's dir, the editor
// token file or the login written into the container may carry a REAL protected value.
const { upsertChannelEntry, patchChannelMeta, defaultChannelMeta, getChannelMeta, setUser } = await import("../src/config/store.js");
const { patchChannelEnv } = await import("../src/config/channel-env.js");
const { patchOrgEnv, patchUserEnv } = await import("../src/config/scoped-env.js");
const grants = await import("../src/gateway/egress/grants.js");
const liveness = await import("../src/gateway/egress/liveness.js");
const { corePlaceholder } = await import("../src/gateway/egress/placeholders.js");
const { installVscodeClaudeRelay } = await import("../src/runtimes/container/vscode.js");
const { SESSION_GIT_SSH_COMMAND } = await import("../src/gateway/ssh-access.js");

const REAL = {
  org: "vercel_org_real_value_ssh_p3_0001",
  channel: "ghp_channel_real_value_ssh_p3_0001",
  raw: "raw-unruled-real-value-ssh-p3-0001",
  personal: "personal-real-value-ssh-p3-0001",
};
const EGRESS_PLAN = { mode: "proxy", active: true, network: "none", rawNetwork: false, socketDir: "/gw/eg/abc", caBundle: "/gw/run/egress-ca.pem", caSpki: "c3BraQ==" };

async function egressChannel(channelId) {
  const created = await upsertChannelEntry(channelId, { name: channelId, type: "channel", isDM: false, platform: "slack" });
  await patchChannelMeta(created.slug, (existing) => {
    let env = existing?.env || {};
    env = patchChannelEnv(env, { set: { name: "GITHUB_TOKEN", value: REAL.channel } });
    env = patchChannelEnv(env, { set: { name: "RAW_THING_PASSWORD", value: REAL.raw } });
    return { ...(existing || defaultChannelMeta({ channelId, name: channelId, type: "channel", isDM: false })), env };
  });
  return { entry: { slug: created.slug, channelId }, meta: await getChannelMeta(created.slug) };
}
function egressTarget(slug, channelId, { strict = false } = {}) {
  const base = target(slug);
  return { ...base, meta: { channelId }, settings: { ...(base.settings || {}), egressMode: "proxy", egressSecretsStrict: strict }, container: { name: `cg-${slug}`, egress: { ...EGRESS_PLAN } } };
}
function egressDeps() {
  const { execs, deps } = fakes();
  const { resolveEnv: _fake, ...rest } = deps;
  return {
    execs,
    deps: { ...rest, installRelay: (t, cli, options) => installVscodeClaudeRelay(t, cli, { ...options, resolveToken: async () => relay }) },
  };
}
function filesUnder(dir) {
  const out = [];
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, name.name);
    if (name.isDirectory()) out.push(...filesUnder(full));
    else out.push(full);
  }
  return out;
}
const sourceEnv = (file, script) => execFileSync("sh", ["-c", `. '${file}'; ${script}`], { encoding: "utf8", env: { PATH: process.env.PATH, ALL_PROXY: "socks5://leak:1", HTTPS_PROXY: "http://host-proxy:8080" } });

test("under the egress proxy the session holds placeholders, the proxy env, and the relay placeholder as its login — no real value anywhere", async () => {
  patchOrgEnv({ set: { name: "VERCEL_TOKEN", value: REAL.org } });
  await setUser(user.id, { name: "Dev", approved: true });
  await patchUserEnv(user.id, { set: { name: "DEV_API_KEY", value: REAL.personal, hosts: ["api.dev.example"] } });
  const { entry: e, meta } = await egressChannel("C_SSH_EGRESS");
  const t = egressTarget("ssh-egress", e.channelId);
  const { execs, deps } = egressDeps();
  const result = await session.prepareSshSession({ target: t, entry: e, meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.secrets, [
    { name: "DEV_API_KEY", scope: "personal", protected: true },
    { name: "GITHUB_TOKEN", scope: "channel", protected: true },
    { name: "RAW_THING_PASSWORD", scope: "channel", protected: false },
    { name: "VERCEL_TOKEN", scope: "organization", protected: true },
  ]);
  assert.deepEqual(result.egress, { active: true, unprotected: ["RAW_THING_PASSWORD"], withheld: [], personalPaused: false });

  const dir = session.sshUserDir(t, user.id);
  const envFile = path.join(dir, "env");
  // The env file: proxy block first, then the secrets — placeholders for every ruled name.
  const body = readFileSync(envFile, "utf8");
  const exports = body.split("\n").filter((line) => line.startsWith("export ")).map((line) => line.slice(7, line.indexOf("=")));
  assert.ok(exports.indexOf("HTTPS_PROXY") < exports.indexOf("GITHUB_TOKEN") && exports.indexOf("GIT_SSH_COMMAND") < exports.indexOf("CG_SESSION_ENV"), "the proxy block leads the file");
  const keys = { gh: "GITHUB_TOKEN", v: "VERCEL_TOKEN", p: "DEV_API_KEY", raw: "RAW_THING_PASSWORD", https: "HTTPS_PROXY", http: "http_proxy", all: "ALL_PROXY", ca: "NODE_EXTRA_CA_CERTS", git: "GIT_SSH_COMMAND", chromium: "AGENT_BROWSER_ARGS", eg: "CG_EGRESS" };
  const printed = sourceEnv(envFile, Object.values(keys).map((name) => `printf '%s\\n' "\${${name}:-}"`).join("; ")).split("\n");
  const values = Object.fromEntries(Object.keys(keys).map((key, i) => [key, printed[i]]));
  assert.match(values.gh, /^cgph_c[a-z2-7]{32}$/);
  assert.match(values.v, /^cgph_o[a-z2-7]{32}$/);
  assert.match(values.p, /^cgph_p[a-z2-7]{32}$/);
  assert.equal(grants.lookupGrant(values.p).ownerId, user.id, "the personal placeholder is THIS developer's, bound to this channel");
  assert.equal(grants.lookupGrant(values.p).channelId, e.channelId);
  assert.equal(values.raw, REAL.raw, "an unruled name stays raw — flagged, exactly as in a turn");
  assert.equal(values.https, "http://127.0.0.1:3128", "sourcing the file re-asserts the proxy over whatever the shell had");
  assert.equal(values.http, "http://127.0.0.1:3128");
  assert.equal(values.all, "", "ALL_PROXY is unset");
  assert.equal(values.ca, "/run/channelgate/egress-ca.pem");
  assert.equal(values.git, SESSION_GIT_SSH_COMMAND);
  assert.equal(values.git, "ssh -o ProxyCommand='/opt/channelgate/bin/cg-egress-connect %h %p'");
  assert.equal(values.chromium, "--proxy-server=http://127.0.0.1:3128,--ignore-certificate-errors-spki-list=c3BraQ==");
  assert.equal(values.eg, "proxy");

  // The login: the access-only file holds the relay PLACEHOLDER and the real login's plan facts.
  const creds = execs.find((x) => x.args.includes("sh") && String(x.args.at(-1)).includes(".credentials.json"));
  const written = JSON.parse(creds.input).claudeAiOauth;
  assert.match(written.accessToken, /^sk-ant-oat01-cgph_r[a-z2-7]{32}$/);
  assert.equal(grants.lookupGrant(corePlaceholder(written.accessToken)).scope, "relay");
  assert.deepEqual({ expiresAt: written.expiresAt, scopes: written.scopes, subscriptionType: written.subscriptionType, rateLimitTier: written.rateLimitTier },
    { expiresAt: relay.expiresAt, scopes: relay.scopes, subscriptionType: relay.subscriptionType, rateLimitTier: relay.rateLimitTier }, "plan facts are not secrets");
  // The editor token file (read through the artifact mount by the wrapper's non-SSH branch): the same placeholder.
  const editorToken = path.join(t.artifactDir, "vscode", "claude-token");
  assert.equal(readFileSync(editorToken, "utf8"), written.accessToken);
  // The wrapper was rendered from that file, and the onboarding seed ran.
  assert.ok(execs.some((x) => String(x.input).includes("exec /usr/local/bin/claude")));

  // THE requirement: no REAL protected value in any file under the developer's dir, the editor
  // token, or the login written into the container (Codex bundle and args included).
  const everything = [...filesUnder(dir), editorToken].map((file) => ({ file, text: readFileSync(file, "utf8") }));
  everything.push({ file: "<credentials.json input>", text: creds.input });
  assert.ok(everything.some((f) => f.file.endsWith("codex-secrets.json")) && everything.some((f) => f.file.endsWith("mcp.json")));
  for (const { file, text } of everything) {
    for (const real of [REAL.org, REAL.channel, REAL.personal, relay.token]) assert.ok(!text.includes(real), `${file} carries a real value`);
    if (!file.endsWith("/env")) assert.ok(!text.includes(REAL.raw), `${file}: the unprotected raw value lives only in the env file`);
  }
  // The note: the proxy, the CA, placeholders, the personal pause rule, outbound SSH — names only.
  const note = readFileSync(path.join(dir, "session.md"), "utf8");
  for (const phrase of ["egress proxy", "/run/channelgate/egress-ca.pem", "PLACEHOLDERS", "`printenv` shows nothing worth copying", "another-person-ssh-session", "/opt/channelgate/bin/cg-egress-connect %h %p", "cannot add an SSH key", '["RAW_THING_PASSWORD"]']) {
    assert.ok(note.includes(phrase), `the session note names: ${phrase}`);
  }
  for (const secret of [...Object.values(REAL), values.gh, values.p, values.v]) assert.ok(!note.includes(secret), "no value and no placeholder in the note");

  // Release: the developer's files, then with the channel's last session the editor token too.
  await session.releaseSshSession({ target: t, entry: e, user, cliBin: "podman", lastForUser: true, lastInChannel: false, log: { log() {} } }, { runCommand: async () => {} });
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(editorToken), true);
  await session.releaseSshSession({ target: t, entry: e, user, cliBin: "podman", lastForUser: true, lastInChannel: true, log: { log() {} } }, { runCommand: async () => {} });
  assert.equal(existsSync(editorToken), false, "release removes everything the session put on the host side");
});

test("strict egress: the unruled secret is withheld, and then NOTHING real is anywhere in the session", async () => {
  const { entry: e, meta } = await egressChannel("C_SSH_EGRESS_STRICT");
  const t = egressTarget("ssh-egress-strict", e.channelId, { strict: true });
  const { execs, deps } = egressDeps();
  const result = await session.prepareSshSession({ target: t, entry: e, meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.deepEqual(result.egress.withheld, ["RAW_THING_PASSWORD"]);
  assert.ok(!result.secrets.some((s) => s.name === "RAW_THING_PASSWORD"));
  assert.ok(result.secrets.every((s) => s.protected), "every injected name is protected");
  const { realValues } = await grants.resolveEgressRunEnv({ meta, channelId: e.channelId, authorId: user.id, target: t });
  assert.ok(realValues.includes(REAL.raw) && realValues.includes(REAL.channel));
  const texts = [...filesUnder(session.sshUserDir(t, user.id)), path.join(t.artifactDir, "vscode", "claude-token")].map((file) => [file, readFileSync(file, "utf8")]);
  texts.push(["<credentials.json input>", execs.find((x) => String(x.args.at(-1)).includes(".credentials.json")).input]);
  for (const [file, text] of texts) for (const real of [...realValues, relay.token]) assert.ok(!text.includes(real), `${file} carries a real value`);
  assert.match(readFileSync(path.join(session.sshUserDir(t, user.id), "session.md"), "utf8"), /Withheld by the gateway's strict egress setting[^\n]*\["RAW_THING_PASSWORD"\]/);
});

test("with another developer attached, this developer's personal placeholders are paused — the session says so", async () => {
  const { entry: e, meta } = await egressChannel("C_SSH_EGRESS_PAUSE");
  const t = egressTarget("ssh-egress-pause", e.channelId);
  liveness.__setSshSessionSource(() => [{ channelId: e.channelId, userId: "U_SOMEONE_ELSE", slug: e.slug }]);
  try {
    const { deps } = egressDeps();
    const result = await session.prepareSshSession({ target: t, entry: e, meta, user, cliBin: "podman", log: { warn() {} } }, deps);
    assert.equal(result.egress.personalPaused, true);
    assert.ok(result.secrets.some((s) => s.name === "DEV_API_KEY" && s.protected), "still injected — the proxy, not the file, enforces the pause");
    assert.match(readFileSync(path.join(session.sshUserDir(t, user.id), "session.md"), "utf8"), /personal secrets are PAUSED/);
    // Only the developer's OWN session in the channel: not paused.
    liveness.__setSshSessionSource(() => [{ channelId: e.channelId, userId: user.id, slug: e.slug }]);
    const own = await session.prepareSshSession({ target: t, entry: e, meta, user, cliBin: "podman", log: { warn() {} } }, egressDeps().deps);
    assert.equal(own.egress.personalPaused, false);
  } finally {
    liveness.__setSshSessionSource(null);
  }
});

test("Codex over SSH behind the egress proxy: the relayed access-only login is placed first, and a failure to place it is reported, never fatal to the session", async () => {
  const t = target("ssh-codex-relay");
  t.container.credentialMode = { claude: "relay", codex: "relay" };
  const placed = [];
  const { deps } = fakes();
  const ok = await session.prepareSshSession({ target: t, entry: { slug: "ssh-codex-relay", channelId: "C_CXR" }, meta: {}, user, cliBin: "podman", log: { warn() {} } },
    { ...deps, installCodexLogin: async (tgt) => { placed.push(tgt.container.name); return null; } });
  assert.deepEqual(placed, [t.container.name], "the relay login is written into this channel's container");
  assert.equal(ok.codex.ready, true, ok.codex.reason);

  const refused = await session.prepareSshSession({ target: t, entry: { slug: "ssh-codex-relay", channelId: "C_CXR" }, meta: {}, user, cliBin: "podman", log: { warn() {} } },
    { ...deps, installCodexLogin: async () => "the gateway has no Codex sign-in to relay" });
  assert.equal(refused.codex.ready, false);
  assert.match(refused.codex.reason, /Codex sign-in not placed: the gateway has no Codex sign-in to relay/);
  assert.equal(refused.claude.relayed, true, "Claude is unaffected");

  // The shared-file mode (legacy bridge) writes nothing.
  const bridged = target("ssh-codex-bridge");
  bridged.container.credentialMode = { claude: "relay", codex: "shared-file" };
  const none = [];
  await session.prepareSshSession({ target: bridged, entry: { slug: "ssh-codex-bridge", channelId: "C_CXB" }, meta: {}, user, cliBin: "podman", log: { warn() {} } },
    { ...deps, installCodexLogin: async () => { none.push(1); return null; } });
  assert.deepEqual(none, []);
});

// ── Which Codex login a session's `codex` is (2026-11-21) ─────────────────────────────────────
// A turn retargets its container run at the license it runs on: that license's own directory and
// that license's own relayed sign-in. A session did neither — the container's CODEX_HOME is a
// create-time fact (whatever license the channel ran on when the container was created), so the
// terminal's `codex` read one directory while the selected license's sign-in was written to
// another, and a channel following a gateway-default license got the gateway's own sign-in.
const { saveSettings: saveGatewaySettings } = await import("../src/config/settings.js");
const engineLicenses = await import("../src/config/engine-licenses.js");
const { licenseLoginHome, licenseContainerDir } = await import("../src/engines/license-state.js");
const { harnessPolicyEntry } = await import("../src/gateway/channel-engines.js");
const { containerPaths } = await import("../src/engines/runtime-target.js");

const chatgptJwt = (account) => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "plus", chatgpt_account_id: account } })).toString("base64url")}.c2lnbmF0dXJl`;
function signInCodexLicense(id, account) {
  mkdirSync(licenseLoginHome(id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(id), "auth.json"), JSON.stringify({ tokens: { access_token: chatgptJwt(account), refresh_token: "fixture-refresh", account_id: account } }), { mode: 0o600 });
}
const resetLicenses = () => saveGatewaySettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
// A proxy-mode target whose backend records what is written into the channel's HOME.
function licenseSessionTarget(slug, channelId, meta = {}) {
  const base = egressTarget(slug, channelId);
  const writes = [];
  const t = {
    ...base, meta: { channelId, ...meta },
    runtime: { ...base.runtime, writeHomeFile: async (_target, spec) => { writes.push(spec); } },
    container: { ...base.container, credentialMode: { claude: "relay", codex: "relay" } },
  };
  return { t, writes };
}
const accountOf = (authJson) => JSON.parse(Buffer.from(JSON.parse(authJson).tokens.access_token.split(".")[1], "base64url").toString())["https://api.openai.com/auth"].chatgpt_account_id;
const sessionFile = (t, name) => path.join(session.sshUserDir(t, user.id), name);
// What the generated wrapper hands the CLI: its CODEX_HOME and its argv, one per line.
function wrapperFor(t) {
  const fakeCli = path.join(scratch, "fake-codex-cli.sh");
  writeFileSync(fakeCli, '#!/bin/sh\nprintf "CODEX_HOME=%s\\n" "${CODEX_HOME-<unset>}"\nprintf "OPENAI_API_KEY=%s\\n" "${OPENAI_API_KEY-<unset>}"\nfor n in CG_LICENSE_KEY OPENAI_BASE_URL AWS_BEARER_TOKEN_BEDROCK AWS_REGION AWS_PROFILE; do eval "v=\\${$n-<unset>}"; printf "%s=%s\\n" "$n" "$v"; done\nfor a in "$@"; do printf "arg=%s\\n" "$a"; done\n', { mode: 0o700 });
  const wrapper = path.join(scratch, `codex-wrapper-${t.slug}.sh`);
  writeFileSync(wrapper, renderCodexWrapper({ usersDir: session.sshUsersDir(t), codexBin: fakeCli }), { mode: 0o700 });
  return wrapper;
}
function runWrapped(t, { env = {}, args = [] } = {}) {
  return execFileSync("sh", [wrapperFor(t), ...args], { encoding: "utf8", cwd: scratch, stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env.PATH, HOME: scratch, CG_SSH_USER: user.id, ...env } });
}
const { renderCodexWrapper } = await import("../src/runtimes/container/vscode.js");

test("Codex over SSH signs in as the channel's selected license, in that license's own directory", async () => {
  resetLicenses();
  const seat = engineLicenses.createLicense({ kind: "codex-login", label: "Second seat" });
  signInCodexLicense(seat.id, "acct-second-seat");
  const { entry: e } = await egressChannel("C_SSH_LIC");
  const { t, writes } = licenseSessionTarget("ssh-codex-license", e.channelId, { engine: seat.id });
  const { deps } = egressDeps();
  const result = await session.prepareSshSession({ target: t, entry: e, meta: t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(result.codex.ready, true, result.codex.reason);
  assert.equal(result.codex.license, seat.id);

  // The sign-in placed is the LICENSE's, in the license's directory in this channel's HOME.
  const home = licenseContainerDir(seat.id);
  assert.deepEqual(writes.map((spec) => spec.file), [`${home}/auth.json`]);
  assert.equal(accountOf(writes[0].body), "acct-second-seat");
  assert.equal(JSON.parse(writes[0].body).tokens.refresh_token, "", "access-only: no refresh token");
  assert.doesNotMatch(writes[0].body, /c2lnbmF0dXJl|fixture-refresh/, "the real token never reaches the container");

  // …and the terminal's `codex` reads THAT directory, from the file store, whatever CODEX_HOME
  // the container was created with (a session's environment no longer carries one).
  const out = runWrapped(t, { args: ["--version"] });
  assert.match(out, new RegExp(`^CODEX_HOME=${home}$`, "m"));
  assert.match(out, /^arg=cli_auth_credentials_store="file"$/m);
  assert.match(out, /^arg=--version$/m);
  // A command that names its own directory keeps it (the footer's Resume command does).
  assert.match(runWrapped(t, { env: { CODEX_HOME: "/home/agent/.cg-licenses/other" } }), /^CODEX_HOME=\/home\/agent\/\.cg-licenses\/other$/m);
  // A dedicated sign-in never inherits an API key from the session's secrets.
  assert.match(runWrapped(t, { env: { OPENAI_API_KEY: "sk-channel-secret" } }), /^OPENAI_API_KEY=<unset>$/m);
});

test("Codex over SSH follows the gateway default license when the channel names none, and the channel's Codex pick when it runs on Claude", async () => {
  resetLicenses();
  const seat = engineLicenses.createLicense({ kind: "codex-login", label: "Default seat" });
  signInCodexLicense(seat.id, "acct-default-seat");
  saveGatewaySettings({ engine: seat.id });
  const { entry: e } = await egressChannel("C_SSH_LIC_DEFAULT");
  const { deps } = egressDeps();

  const inherited = licenseSessionTarget("ssh-codex-license-default", e.channelId);
  const first = await session.prepareSshSession({ target: inherited.t, entry: e, meta: inherited.t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(first.codex.license, seat.id, first.codex.reason);
  assert.deepEqual(inherited.writes.map((spec) => spec.file), [`${licenseContainerDir(seat.id)}/auth.json`]);
  assert.equal(accountOf(inherited.writes[0].body), "acct-default-seat");

  // A Claude channel locked to this one Codex license: `codex` there is that license, never the
  // gateway's own sign-in the channel may not use.
  saveGatewaySettings({ engine: "claude" });
  const locked = licenseSessionTarget("ssh-codex-license-locked", e.channelId, { engine: "claude", approvedEngines: [harnessPolicyEntry("claude"), seat.id] });
  const second = await session.prepareSshSession({ target: locked.t, entry: e, meta: locked.t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(second.codex.license, seat.id, second.codex.reason);
  assert.equal(accountOf(locked.writes[0].body), "acct-default-seat");

  // No Codex license the channel may use: nothing is placed, and the session says so.
  const none = licenseSessionTarget("ssh-codex-license-none", e.channelId, { engine: "claude", approvedEngines: [harnessPolicyEntry("claude")] });
  const third = await session.prepareSshSession({ target: none.t, entry: e, meta: none.t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(third.codex.ready, false);
  assert.match(third.codex.reason, /no Codex license/i);
  assert.deepEqual(none.writes, []);
  assert.equal(third.claude.relayed, true, "Claude is unaffected");
});

test("Codex over SSH: a license that cannot be signed in leaves `codex` in that license's directory, signed out — never on another account", async () => {
  resetLicenses();
  const seat = engineLicenses.createLicense({ kind: "codex-login", label: "Unsigned seat" }); // never signed in
  const api = engineLicenses.createLicense({ kind: "codex-api", label: "Team API", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: "sk-fixture-ssh-license-0001", authScheme: "bearer", models: ["team-large"] });
  const { entry: e } = await egressChannel("C_SSH_LIC_OUT");
  const { deps } = egressDeps();

  const unsigned = licenseSessionTarget("ssh-codex-license-unsigned", e.channelId, { engine: seat.id });
  const first = await session.prepareSshSession({ target: unsigned.t, entry: e, meta: unsigned.t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(first.codex.ready, false);
  assert.equal(first.codex.license, seat.id);
  assert.match(first.codex.reason, /Codex sign-in not placed/);
  assert.deepEqual(unsigned.writes, [], "nothing of another login stands in");
  assert.equal(existsSync(sessionFile(unsigned.t, "codex-args.sh")), false, "no session tools without a sign-in");
  // The terminal says why before the CLI asks the developer to sign in.
  const signedOut = spawnSync("sh", [wrapperFor(unsigned.t)], { encoding: "utf8", cwd: scratch, env: { PATH: process.env.PATH, HOME: scratch, CG_SSH_USER: user.id } });
  assert.match(signedOut.stdout, new RegExp(`^CODEX_HOME=${licenseContainerDir(seat.id)}$`, "m"));
  assert.match(signedOut.stderr, /^codex: Codex sign-in not placed: /);

  // A license the channel is not set to never stands in for the one it is: the channel runs on
  // the unsigned seat, so `codex` is that seat, signed out — not the API license beside it.
  const mixed = licenseSessionTarget("ssh-codex-license-api-mixed", e.channelId, { engine: seat.id, approvedEngines: [api.id, seat.id] });
  const third = await session.prepareSshSession({ target: mixed.t, entry: e, meta: mixed.t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(third.codex.license, seat.id);
  assert.match(runWrapped(mixed.t), new RegExp(`^CODEX_HOME=${licenseContainerDir(seat.id)}$`, "m"));
  assert.match(runWrapped(mixed.t), /^CG_LICENSE_KEY=<unset>$/m);

  // The session's tools failing changes nothing about which sign-in `codex` is.
  signInCodexLicense(seat.id, "acct-late-seat");
  const broken = licenseSessionTarget("ssh-codex-license-broken", e.channelId, { engine: seat.id });
  const fourth = await session.prepareSshSession({ target: broken.t, entry: e, meta: broken.t.meta, user, cliBin: "podman", log: { warn() {} } },
    { ...deps, buildLockdown: async () => { throw new Error("no lockdown"); } });
  assert.match(fourth.problems[0], /^lockdown: /);
  assert.equal(fourth.codex.ready, false);
  assert.deepEqual(broken.writes.map((spec) => spec.file), [`${licenseContainerDir(seat.id)}/auth.json`]);
  assert.deepEqual(readdirSync(session.sshUserDir(broken.t, user.id)), ["codex-login.sh"]);
  assert.match(runWrapped(broken.t), new RegExp(`^CODEX_HOME=${licenseContainerDir(seat.id)}$`, "m"));
  resetLicenses();
});

test("Codex over SSH: a refresh after the channel changed license re-points `codex`, even though the attached container object still names the old directory", async () => {
  resetLicenses();
  const seat = engineLicenses.createLicense({ kind: "codex-login", label: "Old seat" });
  const { entry: e } = await egressChannel("C_SSH_LIC_MOVE");
  // The broker refreshes with the ATTACH-TIME target and the CURRENT channel record: the container
  // facts were resolved for the license the channel was on when the developer connected.
  const moved = licenseSessionTarget("ssh-codex-license-moved", e.channelId, { engine: "codex" });
  moved.t.container = { ...moved.t.container, baseCodexHome: "/home/agent/.codex", codexHome: licenseContainerDir(seat.id) };
  const placed = [];
  const { deps, execs } = egressDeps();
  const result = await session.prepareSshSession({ target: moved.t, entry: e, meta: moved.t.meta, user, cliBin: "podman", log: { warn() {} } },
    { ...deps, installCodexLogin: async (tgt) => { placed.push([tgt.meta.engine, tgt.meta.channelId, containerPaths(tgt).codexHome]); return null; } });
  assert.equal(result.codex.license, "codex");
  assert.deepEqual(placed, [["codex", e.channelId, "/home/agent/.codex"]]);
  const out = runWrapped(moved.t, { env: { OPENAI_API_KEY: "sk-channel-secret" } });
  assert.match(out, /^CODEX_HOME=\/home\/agent\/\.codex$/m);
  assert.match(out, /^OPENAI_API_KEY=<unset>$/m, "a relayed sign-in is never outranked by a key from the session's secrets — as in a turn");
  assert.doesNotMatch(out, /cli_auth_credentials_store/, "the gateway's own sign-in keeps the CLI's default store, as in a turn");
  // `with-secrets` is installed with the wrapper whether or not the channel has a Codex license.
  const none = licenseSessionTarget("ssh-codex-license-nowrap", e.channelId, { engine: "claude", approvedEngines: [harnessPolicyEntry("claude")] });
  const quiet = egressDeps();
  await session.prepareSshSession({ target: none.t, entry: e, meta: none.t.meta, user, cliBin: "podman", log: { warn() {} } }, quiet.deps);
  assert.ok(quiet.execs.some((x) => String(x.args.at(-1)).includes("/home/agent/.local/bin/with-secrets")));
  // …and with none there is no directory to name, only the reason to give.
  const told = spawnSync("sh", [wrapperFor(none.t), "--version"], { encoding: "utf8", cwd: scratch, env: { PATH: process.env.PATH, HOME: scratch, CG_SSH_USER: user.id } });
  assert.match(told.stdout, /^CODEX_HOME=<unset>$/m);
  assert.match(told.stdout, /^arg=--version$/m);
  assert.match(told.stderr, /^codex: no Codex license is usable in this channel/);
  assert.ok(execs.length);
  resetLicenses();
});

// ── An API/cloud license in a terminal (2026-11-22) ───────────────────────────────────────────
// A session's `codex` on an API or cloud license was refused ("cannot run on yet"), and a channel
// set to one got the gateway's own ChatGPT sign-in instead — a different account, and a different
// bill, than the channel's turns.
const SSH_API_KEY = "sk-fixture-ssh-license-0003";
const apiLicense = (extra = {}) => engineLicenses.createLicense({ kind: "codex-api", label: "Team API", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: SSH_API_KEY, authScheme: "bearer", models: ["team-large", "team-small"], ...extra });

test("Codex over SSH on an API license: the license's routing and the channel's placeholder, in the license's directory — never the key", async () => {
  resetLicenses();
  const api = apiLicense();
  const { entry: e } = await egressChannel("C_SSH_LIC_API");
  const { deps } = egressDeps();
  // The channel runs on the API license, and may use the gateway's own sign-in as well.
  const { t, writes } = licenseSessionTarget("ssh-codex-license-provider", e.channelId, { engine: api.id });
  const result = await session.prepareSshSession({ target: t, entry: e, meta: t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(result.codex.license, api.id, "the channel's license, not a sign-in it could also use");
  assert.equal(result.codex.ready, true, result.codex.reason);

  // Only the directory marker is written into the HOME volume: no sign-in file of any account.
  const home = licenseContainerDir(api.id);
  assert.deepEqual(writes.map((spec) => [spec.file, spec.body]), [[`${home}/.cg-license`, `${api.id}\n`]]);

  const script = readFileSync(sessionFile(t, "codex-login.sh"), "utf8");
  assert.doesNotMatch(script, new RegExp(SSH_API_KEY), "the key never reaches the session");
  const placeholder = /CG_LICENSE_KEY='(cgph_[A-Za-z0-9_-]+)'/.exec(script)?.[1];
  assert.ok(placeholder, "the credential is the channel's placeholder");
  for (const name of readdirSync(session.sshUserDir(t, user.id))) {
    assert.doesNotMatch(readFileSync(sessionFile(t, name), "utf8"), new RegExp(SSH_API_KEY), `${name} holds no key`);
  }

  // What the CLI is started with: the license's directory, its provider, its key variable, the
  // file store, and a model the server lists (the first, no default being set).
  const out = runWrapped(t, { env: { OPENAI_API_KEY: "sk-channel-secret", OPENAI_BASE_URL: "https://elsewhere.example.com/v1" }, args: ["--version"] });
  assert.match(out, new RegExp(`^CODEX_HOME=${home}$`, "m"));
  assert.match(out, new RegExp(`^CG_LICENSE_KEY=${placeholder}$`, "m"));
  assert.match(out, /^OPENAI_API_KEY=<unset>$/m, "a key from the session's secrets is not sent to the license's server");
  assert.match(out, /^OPENAI_BASE_URL=<unset>$/m, "and the license's key is not sent to another endpoint");
  assert.match(out, /^arg=model_provider="cgapi"$/m);
  assert.match(out, /^arg=model_providers\.cgapi\.base_url="https:\/\/llm\.example\.com\/v1"$/m);
  assert.match(out, /^arg=model_providers\.cgapi\.env_key="CG_LICENSE_KEY"$/m);
  assert.match(out, /^arg=model="team-large"$/m);
  assert.match(out, /^arg=cli_auth_credentials_store="file"$/m);
  assert.match(out, /^arg=--version$/m);
  assert.ok(out.indexOf('arg=model="team-large"') < out.indexOf("arg=--version"), "the developer's own arguments come last and win");

  // The channel's own model, when the license lists it, is the one a turn would use.
  const small = licenseSessionTarget("ssh-codex-license-provider-model", e.channelId, { engine: api.id, model: "team-small" });
  await session.prepareSshSession({ target: small.t, entry: e, meta: small.t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.match(runWrapped(small.t), /^arg=model="team-small"$/m);
  assert.equal(session.sshCodexModel(api.id, { model: "gpt-5.1-codex" }), "team-large", "a model the license does not list is never passed");
  assert.equal(session.sshCodexModel("codex", { model: "gpt-5.1-codex" }), "", "a sign-in keeps the CLI's own default");

  // A `codex` the developer pointed at another directory is another license's: it gets neither
  // this license's routing nor its credential.
  const elsewhere = runWrapped(t, { env: { CODEX_HOME: "/home/agent/.cg-licenses/other" } });
  assert.match(elsewhere, /^CODEX_HOME=\/home\/agent\/\.cg-licenses\/other$/m);
  assert.match(elsewhere, /^CG_LICENSE_KEY=<unset>$/m);
  assert.doesNotMatch(elsewhere, /model_provider/);
  resetLicenses();
});

test("Codex over SSH on a cloud license: the provider's own variables are replaced, not inherited", async () => {
  resetLicenses();
  const aws = engineLicenses.createLicense({ kind: "codex-aws", label: "Team Bedrock", type: "api", region: "eu-central-1", apiKey: "bedrock-fixture-ssh-0004", models: ["openai.gpt-oss-120b"] });
  const { entry: e } = await egressChannel("C_SSH_LIC_AWS");
  const { deps } = egressDeps();
  const { t } = licenseSessionTarget("ssh-codex-license-aws", e.channelId, { engine: aws.id });
  const result = await session.prepareSshSession({ target: t, entry: e, meta: t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(result.codex.license, aws.id);
  assert.equal(result.codex.ready, true, result.codex.reason);
  const out = runWrapped(t, { env: { AWS_PROFILE: "developer", AWS_REGION: "us-east-1", AWS_BEARER_TOKEN_BEDROCK: "developers-own" } });
  assert.match(out, /^AWS_PROFILE=<unset>$/m, "the developer's AWS identity is not this license's");
  assert.match(out, /^AWS_REGION=eu-central-1$/m);
  assert.match(out, /^AWS_BEARER_TOKEN_BEDROCK=cgph_[A-Za-z0-9_-]+$/m);
  assert.match(out, /^arg=model_provider="amazon-bedrock"$/m);
  assert.doesNotMatch(readFileSync(sessionFile(t, "codex-login.sh"), "utf8"), /bedrock-fixture-ssh-0004/);
  resetLicenses();
});

test("Codex over SSH on an API license that cannot be placed: said plainly, signed out in its own directory, and no key anywhere", async () => {
  resetLicenses();
  const api = apiLicense();
  const { entry: e } = await egressChannel("C_SSH_LIC_API_OFF");
  const { deps } = egressDeps();

  // Without the egress proxy only the real key would work, so nothing is handed over.
  const bridged = licenseSessionTarget("ssh-codex-license-provider-bridge", e.channelId, { engine: api.id, approvedEngines: [api.id] });
  bridged.t.container = { ...bridged.t.container, egress: null };
  const first = await session.prepareSshSession({ target: bridged.t, entry: e, meta: bridged.t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(first.codex.ready, false);
  assert.equal(first.codex.license, api.id);
  assert.match(first.codex.reason, /Team API cannot run: Team API requires the egress proxy/);
  assert.deepEqual(bridged.writes, []);
  const told = spawnSync("sh", [wrapperFor(bridged.t)], { encoding: "utf8", cwd: scratch, env: { PATH: process.env.PATH, HOME: scratch, CG_SSH_USER: user.id, OPENAI_API_KEY: "sk-channel-secret" } });
  assert.match(told.stdout, new RegExp(`^CODEX_HOME=${licenseContainerDir(api.id)}$`, "m"));
  assert.match(told.stdout, /^CG_LICENSE_KEY=<unset>$/m);
  assert.match(told.stdout, /^OPENAI_API_KEY=<unset>$/m, "signed out there, not on a key from the session's secrets");
  assert.doesNotMatch(told.stdout, /model_provider/);
  assert.match(told.stderr, /^codex: Team API cannot run: /);
  assert.doesNotMatch(readFileSync(sessionFile(bridged.t, "codex-login.sh"), "utf8"), new RegExp(SSH_API_KEY));

  // A HOME volume that cannot take the license's directory: the same answer, with the reason.
  const full = licenseSessionTarget("ssh-codex-license-provider-full", e.channelId, { engine: api.id });
  full.t.runtime = { ...full.t.runtime, writeHomeFile: async () => { throw new Error("no space left on device"); } };
  const second = await session.prepareSshSession({ target: full.t, entry: e, meta: full.t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(second.codex.ready, false);
  assert.match(second.codex.reason, /Team API cannot run: its session directory could not be prepared \(no space left on device\)/);
  assert.match(runWrapped(full.t), /^CG_LICENSE_KEY=<unset>$/m);
  resetLicenses();
});

test("sshCodexLicense: the channel's selected Codex license, else its Codex sign-in, else an API license it may use, else none", () => {
  resetLicenses();
  const seat = engineLicenses.createLicense({ kind: "codex-login", label: "Seat" });
  const api = engineLicenses.createLicense({ kind: "codex-api", label: "Team API", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: "sk-fixture-ssh-license-0002", authScheme: "bearer", models: ["team-large"] });
  const pick = (meta, gatewayEngine = "claude") => session.sshCodexLicense(meta, { gatewayEngine });
  assert.equal(pick({}), "codex", "a Claude channel: the gateway's own Codex sign-in");
  assert.equal(pick({ engine: seat.id }), seat.id);
  assert.equal(pick({}, seat.id), seat.id, "the gateway default license, for a channel that names none");
  assert.equal(pick({ engine: "codex" }, seat.id), "codex", "the channel's own choice beats the gateway default");
  assert.equal(pick({ engine: "claude", approvedEngines: [harnessPolicyEntry("claude"), seat.id] }), seat.id);
  assert.equal(pick({ engine: seat.id, approvedEngines: ["codex"] }), "codex", "a license the channel may not use is never the session's");
  assert.equal(pick({ engine: api.id }), api.id, "an API license the channel is set to is the terminal's too");
  assert.equal(pick({ engine: api.id, approvedEngines: [api.id] }), api.id);
  assert.equal(pick({}, api.id), api.id, "the gateway default license, API or not");
  assert.equal(pick({ engine: "claude", approvedEngines: [harnessPolicyEntry("claude"), api.id, seat.id] }), seat.id, "a Claude channel: a sign-in before a license billed per use");
  assert.equal(pick({ engine: "claude", approvedEngines: [harnessPolicyEntry("claude"), api.id] }), api.id, "…and the API license when it is the only Codex license the channel may use");
  assert.equal(pick({ engine: "claude", approvedEngines: [harnessPolicyEntry("claude")] }), "");
  // The channel-account sign-in exists only where the channel connected one.
  assert.equal(pick({ engine: "codex-channel" }), "codex");
  resetLicenses();
});

// ── `claude` on the channel's own Claude license (2026-11-22) ─────────────────────────────────
// A channel set to an added Claude license — a second sign-in, a custom server, a cloud route —
// got the gateway's own Claude login in its terminal: a different account, and a different bill,
// than the channel's turns. Every other channel keeps the gateway's own login, unchanged.
const { renderClaudeWrapper } = await import("../src/runtimes/container/vscode.js");
const { claudeProviderEnvStrip } = await import("../src/engines/claude.js");
const SSH_CLAUDE_KEY = "sk-fixture-ssh-claude-license-0005";
const SSH_CLAUDE_ACCESS = "fixture-ssh-claude-seat-access-0006";
const claudeApiLicense = (extra = {}) => engineLicenses.createLicense({ kind: "claude-api", label: "Team Claude server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: SSH_CLAUDE_KEY, authScheme: "bearer", models: ["team-large", "team-small"], ...extra });
function signInClaudeLicense(id) {
  mkdirSync(licenseLoginHome(id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(id), ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: SSH_CLAUDE_ACCESS, refreshToken: "fixture-claude-refresh", expiresAt: Date.now() + 6 * 3600_000, refreshTokenExpiresAt: Date.now() + 20 * 86400_000, subscriptionType: "pro" } }), { mode: 0o600 });
}
const CLAUDE_PROBE = ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL", "CLAUDE_CODE_USE_BEDROCK", "AWS_REGION", "AWS_PROFILE", "AWS_BEARER_TOKEN_BEDROCK", "CG_SESSION_ENV"];
// What the generated `claude` wrapper hands the CLI in this developer's session: the probed
// environment and its argv, one per line. The nested-login file and the editor token are absent.
function runClaude(t, { env = {}, args = [] } = {}) {
  const fakeCli = path.join(scratch, "fake-claude-cli.sh");
  writeFileSync(fakeCli, `#!/bin/sh\nfor n in ${CLAUDE_PROBE.join(" ")}; do eval "v=\\\${$n-<unset>}"; printf "%s=%s\\n" "$n" "$v"; done\nfor a in "$@"; do printf "arg=%s\\n" "$a"; done\n`, { mode: 0o700 });
  const wrapper = path.join(scratch, `claude-wrapper-${t.slug}.sh`);
  writeFileSync(wrapper, renderClaudeWrapper({ tokenFile: path.join(scratch, "absent-claude-token"), usersDir: session.sshUsersDir(t), loginEnvFile: path.join(scratch, "absent-login.env"), claudeBin: fakeCli }), { mode: 0o700 });
  return spawnSync("sh", [wrapper, ...args], { encoding: "utf8", cwd: scratch, env: { PATH: process.env.PATH, HOME: scratch, CG_SSH_USER: user.id, ...env } });
}
// The gateway's own Claude login must not even be asked for when the session's license is another.
const noOwnLogin = (deps) => ({ ...deps, installRelay: async () => { throw new Error("the gateway's own Claude login was resolved"); } });

test("claude over SSH on an added API license: the license's server and the channel's placeholder, in the license's directory — never the key, never the gateway's login", async () => {
  resetLicenses();
  const api = claudeApiLicense();
  const { entry: e } = await egressChannel("C_SSH_CLAUDE_API");
  const { deps, execs } = egressDeps();
  const { t, writes } = licenseSessionTarget("ssh-claude-license-api", e.channelId, { engine: api.id });
  const result = await session.prepareSshSession({ target: t, entry: e, meta: t.meta, user, cliBin: "podman", log: { warn() {} } }, noOwnLogin(deps));
  assert.deepEqual(result.claude, { relayed: true, source: api.id, reason: "", account: false, license: api.id });
  assert.deepEqual(result.problems, []);

  // No login file of any account: not the gateway's access-only file, nothing in the HOME volume.
  const home = licenseContainerDir(api.id);
  assert.ok(!execs.some((x) => String(x.args.at(-1)).includes(".credentials.json")), "no credentials file is written for a license that is not the gateway's own login");
  assert.deepEqual(writes.map((spec) => spec.file).filter((file) => file.startsWith(home)), [], "and nothing is written into the license's directory in the HOME volume");
  assert.ok(execs.some((x) => String(x.args.at(-1)).includes("/home/agent/.local/bin/claude")), "the wrapper is installed without a relay");
  assert.ok(execs.some((x) => x.args.at(-1) === `${home}/.claude.json`), "first-run onboarding is seeded in the license's own directory");
  assert.equal(existsSync(path.join(t.artifactDir, "vscode", "claude-token")), false, "no token file of the gateway's login is written");

  const script = readFileSync(sessionFile(t, "claude-login.sh"), "utf8");
  const placeholder = /ANTHROPIC_AUTH_TOKEN='(cgph_[A-Za-z0-9_-]+)'/.exec(script)?.[1];
  assert.ok(placeholder, "the credential is the channel's placeholder");
  for (const name of readdirSync(session.sshUserDir(t, user.id))) {
    const body = readFileSync(sessionFile(t, name), "utf8");
    assert.doesNotMatch(body, new RegExp(SSH_CLAUDE_KEY), `${name} holds no key`);
    assert.doesNotMatch(body, new RegExp(relay.token), `${name} holds nothing of the gateway's own login`);
  }
  assert.doesNotMatch(readFileSync(sessionFile(t, "env"), "utf8"), /CLAUDE_CODE_OAUTH_TOKEN/);

  // What the CLI is started with: a turn's flags, the license's directory, server and placeholder,
  // and a model the server lists. Keys and logins the shell carried are not sent to that server;
  // the session's other secrets still apply.
  const run = runClaude(t, { env: { ANTHROPIC_API_KEY: "sk-developers-own", CLAUDE_CODE_OAUTH_TOKEN: "developers-own-sign-in", CLAUDE_CONFIG_DIR: "/home/agent/.claude" }, args: ["--version"] });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, "");
  const out = run.stdout;
  assert.match(out, new RegExp(`^CLAUDE_CONFIG_DIR=${home}$`, "m"));
  assert.match(out, /^ANTHROPIC_BASE_URL=https:\/\/llm\.example\.com\/v1$/m);
  assert.match(out, new RegExp(`^ANTHROPIC_AUTH_TOKEN=${placeholder}$`, "m"));
  assert.match(out, /^ANTHROPIC_API_KEY=<unset>$/m);
  assert.match(out, /^CLAUDE_CODE_OAUTH_TOKEN=<unset>$/m);
  assert.match(out, new RegExp(`^CG_SESSION_ENV=${sessionFile(t, "env")}$`, "m"), "the session's secrets are sourced as before");
  assert.match(out, /^arg=--strict-mcp-config$/m);
  assert.match(out, /^arg=--model\narg=team-large$/m);
  assert.ok(out.indexOf("arg=team-large") < out.indexOf("arg=--version"), "the developer's own arguments come last and win");

  // The channel's own model, when the license lists it, is the one a turn would use.
  const small = licenseSessionTarget("ssh-claude-license-api-model", e.channelId, { engine: api.id, model: "team-small" });
  await session.prepareSshSession({ target: small.t, entry: e, meta: small.t.meta, user, cliBin: "podman", log: { warn() {} } }, noOwnLogin(deps));
  assert.match(runClaude(small.t).stdout, /^arg=--model\narg=team-small$/m);

  // A session whose tools could not be prepared is still on the license — not on the gateway's login.
  const broken = licenseSessionTarget("ssh-claude-license-api-broken", e.channelId, { engine: api.id });
  const third = await session.prepareSshSession({ target: broken.t, entry: e, meta: broken.t.meta, user, cliBin: "podman", log: { warn() {} } },
    { ...noOwnLogin(deps), buildLockdown: async () => { throw new Error("no lockdown"); } });
  assert.match(third.problems[0], /^lockdown: /);
  assert.equal(third.claude.license, api.id);
  assert.deepEqual(readdirSync(session.sshUserDir(broken.t, user.id)).sort(), ["claude-login.sh", "codex-login.sh"]);
  const plain = runClaude(broken.t, { args: ["--version"] }).stdout;
  assert.match(plain, new RegExp(`^CLAUDE_CONFIG_DIR=${home}$`, "m"));
  assert.match(plain, /^ANTHROPIC_AUTH_TOKEN=cgph_/m);
  assert.doesNotMatch(plain, /arg=--settings/);
  resetLicenses();
});

test("claude over SSH on an added Claude sign-in or a cloud route: that license's placeholder and nothing a developer's shell carried", async () => {
  resetLicenses();
  const seat = engineLicenses.createLicense({ kind: "claude-login", label: "Second Claude seat", type: "subscription" });
  signInClaudeLicense(seat.id);
  const { entry: e } = await egressChannel("C_SSH_CLAUDE_SEAT");
  const { deps, execs } = egressDeps();
  // The gateway default is the seat; the channel names no license of its own.
  saveGatewaySettings({ engine: seat.id });
  const { t } = licenseSessionTarget("ssh-claude-license-seat", e.channelId);
  const result = await session.prepareSshSession({ target: t, entry: e, meta: t.meta, user, cliBin: "podman", log: { warn() {} } }, noOwnLogin(deps));
  assert.deepEqual(result.claude, { relayed: true, source: seat.id, reason: "", account: false, license: seat.id });
  const script = readFileSync(sessionFile(t, "claude-login.sh"), "utf8");
  assert.doesNotMatch(script, new RegExp(`${SSH_CLAUDE_ACCESS}|fixture-claude-refresh`), "the seat's real token never reaches the session");
  assert.ok(!execs.some((x) => String(x.input).includes(SSH_CLAUDE_ACCESS) || String(x.args.at(-1)).includes(".credentials.json")), "and no login file is written into the container");
  const out = runClaude(t, { env: { ANTHROPIC_API_KEY: "sk-developers-own", ANTHROPIC_BASE_URL: "https://elsewhere.example.com", ANTHROPIC_MODEL: "elsewhere-model", AWS_PROFILE: "developer", CLAUDE_CODE_USE_BEDROCK: "1" } }).stdout;
  assert.match(out, new RegExp(`^CLAUDE_CONFIG_DIR=${licenseContainerDir(seat.id)}$`, "m"));
  assert.match(out, /^CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-cgph_[A-Za-z0-9_-]+$/m, "the seat's placeholder, in the shape of a sign-in token");
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL", "AWS_PROFILE", "CLAUDE_CODE_USE_BEDROCK"]) {
    assert.match(out, new RegExp(`^${name}=<unset>$`, "m"), `${name} from the shell would send the seat's sign-in somewhere else`);
  }
  assert.doesNotMatch(out, /arg=--model/, "a sign-in keeps the CLI's own default model");
  saveGatewaySettings({ engine: "claude" });

  // A cloud route: the provider's own variables are replaced, not inherited.
  const aws = engineLicenses.createLicense({ kind: "claude-aws", label: "Team Claude Bedrock", type: "api", region: "eu-central-1", apiKey: "bedrock-fixture-ssh-claude-0007" });
  const cloud = licenseSessionTarget("ssh-claude-license-aws", e.channelId, { engine: aws.id });
  const second = await session.prepareSshSession({ target: cloud.t, entry: e, meta: cloud.t.meta, user, cliBin: "podman", log: { warn() {} } }, noOwnLogin(deps));
  assert.equal(second.claude.license, aws.id);
  assert.equal(second.claude.relayed, true, second.claude.reason);
  const routed = runClaude(cloud.t, { env: { AWS_PROFILE: "developer", AWS_REGION: "us-east-1", ANTHROPIC_BASE_URL: "https://elsewhere.example.com" } }).stdout;
  assert.match(routed, /^CLAUDE_CODE_USE_BEDROCK=1$/m);
  assert.match(routed, /^AWS_REGION=eu-central-1$/m);
  assert.match(routed, /^AWS_BEARER_TOKEN_BEDROCK=cgph_[A-Za-z0-9_-]+$/m);
  assert.match(routed, /^AWS_PROFILE=<unset>$/m, "the developer's AWS identity is not this license's");
  assert.match(routed, /^ANTHROPIC_BASE_URL=<unset>$/m);
  assert.doesNotMatch(readFileSync(sessionFile(cloud.t, "claude-login.sh"), "utf8"), /bedrock-fixture-ssh-claude-0007/);
  resetLicenses();
});

test("claude over SSH on a license that cannot be placed: said plainly, signed out in its own directory — never the gateway's login, never a key", async () => {
  resetLicenses();
  const api = claudeApiLicense();
  const seat = engineLicenses.createLicense({ kind: "claude-login", label: "Unsigned Claude seat", type: "subscription" }); // never signed in
  const { entry: e } = await egressChannel("C_SSH_CLAUDE_OFF");
  const { deps } = egressDeps();

  // Without the egress proxy only the real key would work, so nothing is handed over.
  const bridged = licenseSessionTarget("ssh-claude-license-bridge", e.channelId, { engine: api.id });
  bridged.t.container = { ...bridged.t.container, egress: null };
  const warned = [];
  const first = await session.prepareSshSession({ target: bridged.t, entry: e, meta: bridged.t.meta, user, cliBin: "podman", log: { warn: (line) => warned.push(line) } }, noOwnLogin(deps));
  assert.equal(first.claude.relayed, false);
  assert.equal(first.claude.license, api.id);
  assert.match(first.claude.reason, /Team Claude server cannot run: Team Claude server requires the egress proxy.* — claude in this session is not signed in$/);
  assert.ok(warned.some((line) => line.includes("Team Claude server cannot run")));
  const told = runClaude(bridged.t, { env: { ANTHROPIC_API_KEY: "sk-developers-own" } });
  assert.match(told.stderr, /^claude: Team Claude server cannot run: /);
  assert.match(told.stdout, new RegExp(`^CLAUDE_CONFIG_DIR=${licenseContainerDir(api.id)}$`, "m"));
  for (const name of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL"]) {
    assert.match(told.stdout, new RegExp(`^${name}=<unset>$`, "m"), `${name}: signed out there, not on anything else`);
  }
  assert.doesNotMatch(told.stdout, /arg=--model/);
  for (const name of readdirSync(session.sshUserDir(bridged.t, user.id))) {
    assert.doesNotMatch(readFileSync(sessionFile(bridged.t, name), "utf8"), new RegExp(`${SSH_CLAUDE_KEY}|${relay.token}`), `${name} holds no key and no login`);
  }

  // A sign-in license nobody signed in: the same answer, with the remedy.
  const unsigned = licenseSessionTarget("ssh-claude-license-unsigned", e.channelId, { engine: seat.id });
  const second = await session.prepareSshSession({ target: unsigned.t, entry: e, meta: unsigned.t.meta, user, cliBin: "podman", log: { warn() {} } }, noOwnLogin(deps));
  assert.equal(second.claude.relayed, false);
  assert.match(second.claude.reason, /Unsigned Claude seat cannot run: Not signed in/);
  const signedOut = runClaude(unsigned.t);
  assert.match(signedOut.stderr, /^claude: Unsigned Claude seat cannot run: Not signed in/);
  assert.match(signedOut.stdout, new RegExp(`^CLAUDE_CONFIG_DIR=${licenseContainerDir(seat.id)}$`, "m"));
  assert.match(signedOut.stdout, /^CLAUDE_CODE_OAUTH_TOKEN=<unset>$/m);
  // Codex in the same session is unaffected.
  assert.equal(second.codex.license, "codex");
  resetLicenses();
});

test("claude over SSH stays the gateway's own login everywhere else, and a channel moved back to it loses the license file", async () => {
  resetLicenses();
  const api = claudeApiLicense();
  const { entry: e } = await egressChannel("C_SSH_CLAUDE_SAME");
  const { deps, execs } = egressDeps();

  // On the license first…
  const { t } = licenseSessionTarget("ssh-claude-license-back", e.channelId, { engine: api.id });
  await session.prepareSshSession({ target: t, entry: e, meta: t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(existsSync(sessionFile(t, "claude-login.sh")), true);
  // …then the channel is set back to Claude and the session refreshed (same target, new record).
  execs.length = 0;
  const back = await session.prepareSshSession({ target: { ...t, meta: { channelId: e.channelId, engine: "claude" } }, entry: e, meta: { channelId: e.channelId, engine: "claude" }, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.deepEqual(back.claude, { relayed: true, source: "", reason: "", account: true, license: "claude" });
  assert.equal(existsSync(sessionFile(t, "claude-login.sh")), false, "the license's file is gone");
  assert.ok(execs.some((x) => String(x.args.at(-1)).includes(".credentials.json")), "the gateway's access-only login file is written, as before");
  const out = runClaude(t, { args: ["--version"] }).stdout;
  assert.match(out, /^CLAUDE_CONFIG_DIR=\/home\/agent\/\.claude$/m);
  assert.match(out, /^ANTHROPIC_AUTH_TOKEN=<unset>$/m);
  assert.doesNotMatch(out, /arg=--model/);

  // A Codex channel, and a channel that may not use the license it names: the gateway's own login.
  for (const meta of [{ engine: "codex" }, { engine: api.id, approvedEngines: ["claude"] }, {}]) {
    const other = licenseSessionTarget(`ssh-claude-license-same-${Object.keys(meta).length}${meta.engine === "codex" ? "c" : ""}`, e.channelId, meta);
    const result = await session.prepareSshSession({ target: other.t, entry: e, meta: other.t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
    assert.equal(result.claude.license, "claude");
    assert.equal(result.claude.account, true);
    assert.equal(existsSync(sessionFile(other.t, "claude-login.sh")), false);
  }
  resetLicenses();
});

test("sshClaudeLicense: an added Claude license only when the channel is set to it and may use it; the gateway's own login otherwise", () => {
  resetLicenses();
  const api = claudeApiLicense();
  const seat = engineLicenses.createLicense({ kind: "claude-login", label: "Seat", type: "subscription" });
  const codexSeat = engineLicenses.createLicense({ kind: "codex-login", label: "Codex seat" });
  const pick = (meta, gatewayEngine = "claude") => session.sshClaudeLicense(meta, { gatewayEngine });
  assert.equal(pick({}), "claude");
  assert.equal(pick({ engine: "claude" }, api.id), "claude", "the channel's own choice beats the gateway default");
  assert.equal(pick({ engine: api.id }), api.id);
  assert.equal(pick({ engine: seat.id }), seat.id);
  assert.equal(pick({}, seat.id), seat.id, "the gateway default license, for a channel that names none");
  assert.equal(pick({ engine: api.id, approvedEngines: [api.id] }), api.id);
  assert.equal(pick({ engine: api.id, approvedEngines: ["claude"] }), "claude", "a license the channel may not use is never the session's");
  assert.equal(pick({ engine: "codex" }, api.id), "claude", "a Codex channel: `claude` there is the tool every container carries");
  assert.equal(pick({ engine: codexSeat.id }), "claude");
  assert.equal(pick({ engine: "claude", approvedEngines: [harnessPolicyEntry("claude"), api.id] }), "claude", "a license the channel could move to is not the one it is set to");
  // A channel that does not approve the gateway's own Claude login never gets it in a terminal:
  // an added Claude license it may use (a sign-in before a keyed one), else none at all.
  const codexOnly = [harnessPolicyEntry("codex")];
  assert.equal(pick({ engine: "codex", approvedEngines: codexOnly }), "");
  assert.equal(pick({ engine: "codex", approvedEngines: ["codex"] }), "");
  assert.equal(pick({ engine: "codex", approvedEngines: codexOnly }, api.id), "", "the gateway default does not approve anything");
  assert.equal(pick({ engine: "codex", approvedEngines: [...codexOnly, api.id] }), api.id);
  assert.equal(pick({ engine: "codex", approvedEngines: [...codexOnly, api.id, seat.id] }), seat.id, "a sign-in before a keyed license");
  assert.equal(pick({ engine: api.id, approvedEngines: [api.id, seat.id] }), api.id, "the one the channel is set to first");
  assert.equal(pick({ engine: "codex", approvedEngines: [...codexOnly, "claude"] }), "claude");
  assert.equal(pick({ engine: "codex", approvedEngines: [] }), "", "a malformed list approves nothing");
  // A license switched off is not usable, whatever a stored record names.
  saveGatewaySettings({ engineEnabled: { claude: true, codex: true, [api.id]: false } });
  assert.equal(pick({ engine: api.id }), "claude");
  assert.equal(pick({ engine: "codex", approvedEngines: [...codexOnly, api.id] }), "", "…and never stands in for a login the channel may not use");
  resetLicenses();
});

test("claude over SSH in a channel that approves no Claude license: signed out with the reason, and nothing of the gateway's login left behind", async () => {
  resetLicenses();
  const { entry: e } = await egressChannel("C_SSH_CLAUDE_NONE");
  const { deps, execs } = egressDeps();
  const meta = { engine: "codex", approvedEngines: [harnessPolicyEntry("codex")] };
  const { t } = licenseSessionTarget("ssh-claude-none", e.channelId, meta);
  // What an editor lease or an earlier session (while Claude was still approved) left behind.
  const editorToken = path.join(t.artifactDir, "vscode", "claude-token");
  mkdirSync(path.dirname(editorToken), { recursive: true });
  writeFileSync(editorToken, "sk-ant-oat01-cgph_r_left_behind");
  const warned = [];
  const result = await session.prepareSshSession({ target: t, entry: e, meta: t.meta, user, cliBin: "podman", log: { warn: (line) => warned.push(line) } }, noOwnLogin(deps));
  assert.deepEqual(result.claude, { relayed: false, source: "", reason: session.SSH_NO_CLAUDE_LICENSE, account: false, license: "" });
  assert.ok(warned.some((line) => line.includes(session.SSH_NO_CLAUDE_LICENSE)));
  assert.equal(existsSync(editorToken), false, "the editor's token file is removed");
  const shell = execs.map((x) => String(x.args.at(-1)));
  assert.ok(shell.some((line) => line.startsWith("rm -f ") && line.includes(".credentials.json")), "an earlier session's access-only login file is removed");
  assert.ok(!shell.some((line) => line.includes("cat > ") && line.includes(".credentials.json")), "and none is written");
  assert.ok(execs.some((x) => x.args.at(-1) === "-" && x.args.includes("node")), "the operator's account record is removed with it");

  const login = readFileSync(sessionFile(t, "claude-login.sh"), "utf8");
  assert.match(login, /^unset .*\bCLAUDE_CODE_OAUTH_TOKEN\b/m);
  assert.doesNotMatch(login, /cgph_|export /, "no placeholder, nothing exported");
  for (const name of readdirSync(session.sshUserDir(t, user.id))) {
    assert.doesNotMatch(readFileSync(sessionFile(t, name), "utf8"), new RegExp(`${relay.token}|CLAUDE_CODE_OAUTH_TOKEN=`), `${name} holds no Claude login`);
  }
  const ran = runClaude(t, { args: ["-p", "hi"], env: { ANTHROPIC_API_KEY: "sk-developers-own", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-cgph_r_inherited", ANTHROPIC_BASE_URL: "https://elsewhere.invalid" } });
  assert.equal(ran.stderr, `claude: ${session.SSH_NO_CLAUDE_LICENSE}\n`);
  for (const name of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL"]) {
    assert.match(ran.stdout, new RegExp(`^${name}=<unset>$`, "m"), `${name}: nothing the shell carried stands in`);
  }
  assert.doesNotMatch(ran.stdout, /arg=--model/);
  // Codex in the same session is the channel's, untouched.
  assert.equal(result.codex.license, "codex");

  // The administrator approves Claude again and the session refreshes: the gateway's own login is back.
  const again = { channelId: e.channelId, engine: "codex" };
  const back = await session.prepareSshSession({ target: { ...t, meta: again }, entry: e, meta: again, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(back.claude.license, "claude");
  assert.equal(back.claude.relayed, true);
  assert.equal(existsSync(sessionFile(t, "claude-login.sh")), false);
  resetLicenses();
});

test("the terminal drops exactly the names a turn on the same license drops", () => {
  // A server reached with a key: only the four names that authenticate or redirect the CLI.
  const keyed = claudeProviderEnvStrip({ ANTHROPIC_BASE_URL: "https://llm.example.com/v1", ANTHROPIC_AUTH_TOKEN: "x" });
  assert.deepEqual([...keyed.names].sort(), ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"]);
  assert.deepEqual(keyed.prefixes, []);
  // A cloud route, a sign-in, and a license that could not be placed at all: every routing name.
  for (const env of [{ CLAUDE_CODE_USE_BEDROCK: "1" }, { CLAUDE_CODE_USE_VERTEX: "1" }, { CLAUDE_CODE_USE_FOUNDRY: "1" }, { CLAUDE_CODE_OAUTH_TOKEN: "x" }, null]) {
    const strip = claudeProviderEnvStrip(env);
    assert.ok(["ANTHROPIC_", "AWS_", "CLAUDE_CODE_USE_", "CLOUD_ML_"].every((prefix) => strip.prefixes.includes(prefix)), JSON.stringify(env));
    assert.ok(strip.names.includes("GOOGLE_APPLICATION_CREDENTIALS") && strip.names.includes("ANTHROPIC_API_KEY"));
  }
  // The script that applies them: quoting survives, an invalid name is never emitted, and the
  // license's directory wins over one the environment named.
  const script = session.renderClaudeLoginScript({ home: "/home/agent/.cg-licenses/x", env: { ANTHROPIC_BASE_URL: "https://it's.example.com", CLAUDE_CONFIG_DIR: "/elsewhere", "BAD NAME": "x", EMPTY: "" }, unset: ["ANTHROPIC_API_KEY", "bad;name"], unsetPrefixes: ["AWS_", "x y"], model: "it's", notice: "" });
  const file = path.join(scratch, "claude-login-render.sh");
  writeFileSync(file, script);
  const probe = execFileSync("sh", ["-c", `. '${file}'; printf '%s|%s|%s|%s|%s\\n' "$ANTHROPIC_BASE_URL" "$CLAUDE_CONFIG_DIR" "\${ANTHROPIC_API_KEY-<unset>}" "\${AWS_PROFILE-<unset>}" "$*"`], {
    encoding: "utf8", env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "k", AWS_PROFILE: "p" },
  });
  assert.equal(probe, "https://it's.example.com|/home/agent/.cg-licenses/x|<unset>|<unset>|--model it's\n");
  assert.doesNotMatch(script, /BAD NAME|bad;name|x y|EMPTY/);
});
