// An SSH session's `agy` (gateway/ssh-session.js): when the conversation is SET to an Antigravity
// personal sign-in license (its engine or pool, inherited or its own, or an explicit approval of
// the license or the harness), the developer gets a private session HOME with the session's MCP
// payload and NO approval hook, a copy of the license's sign-in file (copied back by the
// newer-expiry rule and removed when their last session here ends) and an `agy` wrapper that starts
// the pinned CLI in that home through containers/bin/cg-agy. A license that is not signed in gets a
// wrapper that names the terminal command; any other conversation gets only a wrapper that says it
// does not use Antigravity (no copy, no Google endpoints), and the Claude and Codex halves of a
// session are unchanged. At boot every home a dead daemon left is removed (removeLeftoverAgyRunHomes).
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ensureTestEnv, tempDir } from "./helpers.js";

const scratch: string = ensureTestEnv() as string;
type Loose = Record<string, any>;
const { createFakeRuntime }: Loose = await import("./fixtures/fake-runtime-backend.js");
const session: Loose = await import("../src/gateway/ssh-session.js");
const { saveSettings }: Loose = await import("../src/config/settings.js");
const store: Loose = await import("../src/config/engine-licenses.js");
const login: Loose = await import("../src/gateway/agy-login.ts");
const { liveLicenseKindHosts }: Loose = await import("../src/gateway/egress/engine-hosts.js");
const { harnessPolicyEntry }: Loose = await import("../src/gateway/channel-engines.js");
const { verifyGatewayCapability }: Loose = await import("../src/gateway/mcp-capability.js");
const { LICENSE_KINDS }: Loose = await import("../src/engines/license-state.js");
const { runtimeArtifactDir, runtimeArtifactRoots }: Loose = await import("../src/runtimes/container/names.js");
const { createAgyRunHome, releaseAgyRunHome, removeLeftoverAgyRunHomes }: Loose = await import("../src/gateway/agy-run-home.ts");

test.after(() => rmSync(scratch, { recursive: true, force: true }));

const LAUNCHER = fileURLToPath(new URL("../containers/bin/cg-agy", import.meta.url));
const PINNED_AGY = "/opt/channelgate/bin/agy";
const ACCESS = "fixture-agy-ssh-access-token-0001";
const REFRESH = "fixture-agy-ssh-refresh-token-0001";
const CHANNEL_GEMINI_KEY = "AIzaSy-fixture-channel-gemini-key-0001";
const tokenJson = ({ access = ACCESS, refresh = REFRESH, expiry = new Date(Date.now() + 30 * 60_000).toISOString() } = {}) =>
  JSON.stringify({ access_token: access, token_type: "Bearer", refresh_token: refresh, expiry });

const runtime = createFakeRuntime();
const EGRESS_PLAN = { mode: "proxy", active: true, network: "none", rawNetwork: false, socketDir: "/gw/eg/agy", caBundle: "/gw/run/egress-ca.pem", caSpki: "c3BraQ==" };
const user = { id: "U_AGY_DEV", admin: false, approved: true, name: "Dev" };

function sessionTarget(slug: string, meta: Loose, artifactDir = path.join(scratch, "artifacts", slug)) {
  mkdirSync(artifactDir, { recursive: true });
  const base = runtime.backend.prepareTarget({ slug, platform: "slack", artifactDir, workDir: `/work/${slug}` });
  return {
    ...base, meta: { channelId: `C_${slug}`, ...meta },
    settings: { ...(base.settings || {}), egressMode: "proxy" },
    container: { name: `cg-${slug}`, egress: { ...EGRESS_PLAN }, credentialMode: { claude: "relay", codex: "relay" } },
  };
}

function fakes() {
  const execs: Array<{ args: string[]; input: string }> = [];
  const runCommand = async (_bin: string, args: string[], options: Loose = {}) => { execs.push({ args, input: options.input || "" }); };
  const relay = { token: "sk-ant-oat01-agy-ssh-fixture", expiresAt: 1_800_000_000_000, scopes: [], subscriptionType: "max", rateLimitTier: "", login: { home: "/h", configDir: "/h/.claude" } };
  return {
    execs,
    deps: {
      runCommand,
      installRelay: async () => ({ source: "operator", expiresAt: relay.expiresAt, relay }),
      installCodexLogin: async () => "",
      resolveIntegrations: async ({ authorId, threadKey }: Loose) => ({
        composioUserToken: `cu-${authorId}`, composioToken: "", composioUserEndpoint: null, composioEndpoint: null, makeToolboxUrl: "", makeToolboxKey: "", threadKey,
      }),
      resolveEnv: async () => ({ env: { GITHUB_PAT: "ghp-fixture", GEMINI_API_KEY: CHANNEL_GEMINI_KEY, AGY_PROFILE: "other" }, scopes: {} }),
      buildLockdown: async (meta: Loose) => ({ permissions: { allow: ["Read"], deny: [] }, slug: meta._slug }),
      readAccount: () => null,
      now: () => 1_700_000_000_000,
      listCodexMcps: async () => [],
    },
  };
}
const agyWrapperExec = (execs: Array<{ args: string[]; input: string }>) => execs.filter((e) => String(e.args.at(-1)).includes("/home/agent/.local/bin/agy"));
const userDir = (t: Loose) => session.sshUserDir(t, user.id);
const homesUnder = (t: Loose) => { try { return readdirSync(path.join(t.artifactDir, "agy")).filter((name) => name.startsWith("home-")); } catch { return []; } };
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}

function addAgyLicense(label = "Personal Google") {
  saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
  const record = store.createLicense({ kind: "agy-login", label }) as Loose;
  saveSettings({ engineEnabled: { claude: true, codex: true, [record.id]: true } });
  return record.id as string;
}
function signIn(id: string, body = tokenJson()) {
  const file = login.agyTokenFile(id);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, body, { mode: 0o600 });
  return file;
}

// Runs the generated wrapper as the developer's shell would: the real cg-agy, a stub binary.
function runAgy(t: Loose, args: string[] = ["--version"]) {
  const root = tempDir("agy-ssh-run-");
  const channelHome = path.join(root, "home");
  mkdirSync(channelHome, { recursive: true });
  const stub = path.join(root, "agy");
  writeFileSync(stub, `#!/bin/sh\necho "HOME=$HOME"\necho "GEMINI=\${GEMINI_API_KEY-<unset>}"\necho "AGYP=\${AGY_PROFILE-<unset>}"\necho "UPDATE=\${AGY_CLI_DISABLE_AUTO_UPDATE-}"\necho "BROWSER=\${BROWSER-}"\necho "PROXY=\${HTTPS_PROXY-}"\necho "GH=\${GITHUB_PAT-}"\nfor a in "$@"; do echo "arg=$a"; done\n`);
  chmodSync(stub, 0o755);
  const wrapper = path.join(root, "agy-wrapper");
  writeFileSync(wrapper, session.renderAgyWrapper({ usersDir: session.sshUsersDir(t), launcher: LAUNCHER, agyBin: PINNED_AGY }), { mode: 0o700 });
  return spawnSync("sh", [wrapper, ...args], { encoding: "utf8", input: "", env: { PATH: process.env.PATH, HOME: channelHome, CG_SSH_USER: user.id, CG_AGY_BIN: stub } });
}

test("a channel on an Antigravity sign-in gets a session home with its MCP payload, no hook, a copy of the sign-in, and an agy wrapper through cg-agy", async () => {
  const id = addAgyLicense();
  signIn(id);
  const t = sessionTarget("agy-ssh-ready", { engine: id });
  const { execs, deps } = fakes();
  const result = await session.prepareSshSession({ target: t, entry: { slug: t.slug, channelId: t.meta.channelId }, meta: t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.deepEqual(result.problems, []);
  assert.equal(result.agy.ready, true, result.agy.reason);
  assert.equal(result.agy.license, id);
  assert.ok(result.agy.mcpServers.includes("gateway"), JSON.stringify(result.agy));

  // The wrapper is installed ahead of the image's binary, and starts the pinned one through cg-agy.
  const [installed] = agyWrapperExec(execs);
  assert.ok(installed, "the agy wrapper is written into the container");
  assert.match(installed.input, /exec '\/opt\/channelgate\/bin\/cg-agy' "\$cg_agy_home" -- '\/opt\/channelgate\/bin\/agy' "\$@"/);

  const [home] = homesUnder(t);
  const homeDir = path.join(t.artifactDir, "agy", home);
  // No approval hook: the person at the terminal answers agy's own prompts.
  assert.equal(readFileSync(path.join(homeDir, ".gemini/config/hooks.json"), "utf8").trim(), "{}");
  assert.equal(existsSync(path.join(homeDir, ".channelgate-run/hook-capability")), false);
  // The sign-in is a COPY of the license's file, 0600.
  const copy = path.join(homeDir, login.AGY_TOKEN_PATH);
  assert.equal(readFileSync(copy, "utf8"), readFileSync(login.agyTokenFile(id), "utf8"));
  assert.equal(statSync(copy).mode & 0o777, 0o600);
  // The MCP payload carries a capability minted for THIS developer on the ssh toolset, for the license.
  const config = JSON.parse(readFileSync(path.join(homeDir, ".gemini/config/mcp_config.json"), "utf8"));
  const bundlePath = path.join(homeDir, ".channelgate-run/mcp-secrets.json");
  const capability = existsSync(bundlePath) ? JSON.parse(readFileSync(bundlePath, "utf8")).gatewayCapability : config.mcpServers.gateway.env?.CG_GATEWAY_CAPABILITY;
  const verified = verifyGatewayCapability(capability, { secret: process.env.CG_APPROVAL_SECRET });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  const claims = verified.claims;
  assert.equal(claims.authorId, user.id);
  assert.equal(claims.engine, id);
  assert.equal(claims.origin, session.SSH_SESSION_ORIGIN);

  // Antigravity's Google endpoints are admitted for this channel while the session lives.
  assert.ok(liveLicenseKindHosts({ platform: "slack", slug: t.slug }).includes("cloudcode-pa.googleapis.com"));

  // No sign-in value rides the wrapper, the login script or the session's environment.
  const loginScript = readFileSync(path.join(userDir(t), "agy-login.sh"), "utf8");
  for (const file of [...filesUnder(userDir(t))]) {
    const body = readFileSync(file, "utf8");
    assert.doesNotMatch(body, new RegExp(`${ACCESS}|${REFRESH}`), file);
  }
  assert.doesNotMatch(installed.input, new RegExp(`${ACCESS}|${REFRESH}`));
  assert.ok(loginScript.includes(homeDir), "the login script names the session home");

  // Run it: agy starts in the session home, with the turn's --settings, none of the channel's
  // Google identity names, the proxy environment, the channel's other secrets — and the pinned
  // binary named after `--` is not handed to agy as an argument.
  const run = runAgy(t, ["--version"]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, new RegExp(`^HOME=${homeDir}$`, "m"));
  assert.match(run.stdout, /^GEMINI=<unset>$/m);
  assert.match(run.stdout, /^AGYP=<unset>$/m);
  assert.match(run.stdout, /^UPDATE=true$/m);
  assert.match(run.stdout, /^BROWSER=\/bin\/false$/m);
  assert.match(run.stdout, /^PROXY=http:\/\/127\.0\.0\.1:\d+$/m);
  assert.match(run.stdout, /^GH=ghp-fixture$/m);
  const argv = run.stdout.split("\n").filter((line) => line.startsWith("arg=")).map((line) => line.slice(4));
  assert.deepEqual(argv, ['--settings={"enableTerminalSandbox":false}', "--version"]);
  assert.doesNotMatch(run.stdout, new RegExp(CHANNEL_GEMINI_KEY));

  // A refresh keeps the home (a running agy holds it as HOME) and never re-seeds the copy the CLI
  // may have refreshed; it rewrites the MCP payload with a newly minted capability.
  const refreshed = tokenJson({ access: "fixture-agy-ssh-access-token-0002", expiry: new Date(Date.now() + 50 * 60_000).toISOString() });
  writeFileSync(copy, refreshed, { mode: 0o600 });
  const again = await session.prepareSshSession({ target: t, entry: { slug: t.slug, channelId: t.meta.channelId }, meta: t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(again.agy.ready, true);
  assert.deepEqual(homesUnder(t), [home]);
  assert.equal(readFileSync(copy, "utf8"), refreshed);

  // The developer's last session ends: the refreshed copy goes back to the license (later expiry,
  // same sign-in), then the home and the session files are removed and the endpoints closed.
  await session.releaseSshSession({ target: t, user, cliBin: "podman", lastForUser: true, lastInChannel: true, log: { log() {} } }, { runCommand: async () => {}, clearEditorToken: () => {} });
  assert.equal(readFileSync(login.agyTokenFile(id), "utf8"), refreshed);
  assert.deepEqual(homesUnder(t), []);
  assert.equal(existsSync(userDir(t)), false);
  assert.deepEqual(liveLicenseKindHosts({ platform: "slack", slug: t.slug }), []);
});

test("a license that is not signed in: no home, and the wrapper refuses with the terminal command", async () => {
  const id = addAgyLicense("Unsigned Google");
  rmSync(login.agyTokenFile(id), { force: true });
  const t = sessionTarget("agy-ssh-unsigned", { engine: id });
  const { execs, deps } = fakes();
  const result = await session.prepareSshSession({ target: t, entry: { slug: t.slug, channelId: t.meta.channelId }, meta: t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(result.agy.ready, false);
  assert.equal(result.agy.license, id);
  assert.match(result.agy.reason, new RegExp(`npm run agy-login -- ${id}`));
  assert.equal(agyWrapperExec(execs).length, 1, "the wrapper is installed so it can say why");
  assert.deepEqual(homesUnder(t), []);
  const run = runAgy(t);
  assert.equal(run.status, 1);
  assert.match(run.stderr, new RegExp(`agy: .*npm run agy-login -- ${id}`));
  assert.doesNotMatch(run.stdout, /HOME=/, "agy never started");
  await session.releaseSshSession({ target: t, user, cliBin: "podman", lastForUser: true, lastInChannel: true, log: { log() {} } }, { runCommand: async () => {}, clearEditorToken: () => {} });
});

const prepareFor = async (slug: string, meta: Loose) => {
  const t = sessionTarget(slug, meta);
  const { execs, deps } = fakes();
  const result = await session.prepareSshSession({ target: t, entry: { slug, channelId: `C_SAME` }, meta: t.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  const dir = userDir(t);
  const files = Object.fromEntries(filesUnder(dir).map((file) => [path.relative(dir, file), readFileSync(file, "utf8")]));
  return { t, result, execs, files };
};
const releaseFor = (t: Loose) => session.releaseSshSession({ target: t, user, cliBin: "podman", lastForUser: true, lastInChannel: true, log: { log() {} } }, { runCommand: async () => {}, clearEditorToken: () => {} });
const AGY_HARNESS: string = LICENSE_KINDS["agy-login"].harness;

// A conversation that is not SET to Antigravity: the refusing wrapper only — no session home, no
// sign-in copy, no Google endpoints, and `agy` says how an admin makes it use Antigravity.
async function assertRefusedNotUsed(slug: string, meta: Loose) {
  const { t, result, execs } = await prepareFor(slug, meta);
  assert.equal(result.agy?.ready, false, slug);
  assert.equal(result.agy.license, "", slug);
  assert.equal(result.agy.reason, session.SSH_AGY_NOT_USED.slice(0, 160), slug);
  assert.equal(agyWrapperExec(execs).length, 1, `${slug}: the wrapper is installed so it can say why`);
  assert.deepEqual(homesUnder(t), [], `${slug}: no session home, so no sign-in copy`);
  assert.deepEqual(liveLicenseKindHosts({ platform: "slack", slug: t.slug }), [], `${slug}: no Google endpoints held`);
  const run = runAgy(t);
  assert.equal(run.status, 1, slug);
  assert.match(run.stderr, /^agy: This conversation does not use Antigravity; an admin can select an Antigravity license for it in the conversation's settings\.$/m, slug);
  assert.doesNotMatch(run.stdout, /HOME=/, `${slug}: agy never started`);
  await releaseFor(t);
  return { t, result };
}

test("a conversation not set to Antigravity gets only the refusing agy: approved harnesses leaving it out, the license switched off", async () => {
  const id = addAgyLicense();
  signIn(id);
  await assertRefusedNotUsed("agy-ssh-excluded", { engine: "claude", approvedEngines: [harnessPolicyEntry("claude"), harnessPolicyEntry("codex")] });
  // Set to the license, but it is switched off: not a license the conversation may use.
  saveSettings({ engineEnabled: { claude: true, codex: true, [id]: false } });
  await assertRefusedNotUsed("agy-ssh-off", { engine: id });
  // A gateway with no Antigravity license at all: nothing is written.
  saveSettings({ engineLicenses: [] });
  const none = await prepareFor("agy-ssh-none", { engine: "claude" });
  assert.equal(none.result.agy, null);
  assert.deepEqual(agyWrapperExec(none.execs), []);
  assert.equal(existsSync(path.join(userDir(none.t), "agy-login.sh")), false);
  await releaseFor(none.t);
});

test("which conversations are set to Antigravity: its engine, its pool, inherited, or an explicit approval — never an unset list", () => {
  const a = addAgyLicense("First Google");
  const b = store.createLicense({ kind: "agy-login", label: "Second Google" }).id as string;
  saveSettings({ engineEnabled: { claude: true, codex: true, [a]: true, [b]: true } });
  signIn(b);
  const pick = (meta: Loose, gateway: Loose = {}) => session.sshAgyLicense(meta, { gatewayEngine: "claude", gatewayPool: "", ...gateway });
  // Selected by the channel's engine (signed in or not: the license it is set to wins).
  assert.equal(pick({ engine: a }), a);
  // Selected through the pool: the engine is switched off, the pool names the other license.
  saveSettings({ engineEnabled: { claude: true, codex: true, [a]: false, [b]: true } });
  assert.equal(pick({ engine: a, licensePool: [b] }), b);
  assert.equal(pick({ engine: a, licensePool: "any" }), b);
  assert.equal(pick({ engine: a }), "", "a switched-off license alone sets nothing usable");
  saveSettings({ engineEnabled: { claude: true, codex: true, [a]: true, [b]: true } });
  // Inherited: no engine of its own, the gateway default (and its pool) is Antigravity.
  assert.equal(pick({}, { gatewayEngine: a }), a);
  assert.equal(pick({}, { gatewayEngine: a, gatewayPool: [b] }), a);
  assert.equal(pick({ engine: "claude" }, { gatewayEngine: a }), "", "an own Claude engine is not the gateway's Antigravity");
  // Explicitly approved by license id, or by the Antigravity harness entry (signed-in first).
  assert.equal(pick({ engine: "claude", approvedEngines: [harnessPolicyEntry("claude"), a] }), a);
  assert.equal(pick({ engine: "claude", approvedEngines: [harnessPolicyEntry("claude"), harnessPolicyEntry(AGY_HARNESS)] }), b);
  // An unset approved list with a Claude engine approves nothing in particular.
  assert.equal(pick({ engine: "claude" }), "");
  assert.equal(pick({ engine: "claude", approvedEngines: null }), "");
});

test("a channel set to Antigravity through its pool, or approving it by license or harness, gets the session home", async () => {
  const a = addAgyLicense("First Google");
  const b = store.createLicense({ kind: "agy-login", label: "Second Google" }).id as string;
  saveSettings({ engineEnabled: { claude: true, codex: true, [a]: false, [b]: true } });
  signIn(b);
  const cases: Array<[string, Loose]> = [
    ["agy-ssh-pool", { engine: a, licensePool: [b] }],
    ["agy-ssh-approved-id", { engine: "claude", approvedEngines: [harnessPolicyEntry("claude"), b] }],
    ["agy-ssh-approved-harness", { engine: "claude", approvedEngines: [harnessPolicyEntry("claude"), harnessPolicyEntry(AGY_HARNESS)] }],
  ];
  for (const [slug, meta] of cases) {
    const { t, result } = await prepareFor(slug, meta);
    assert.equal(result.agy.ready, true, `${slug}: ${result.agy.reason}`);
    assert.equal(result.agy.license, b, slug);
    assert.equal(homesUnder(t).length, 1, slug);
    assert.ok(liveLicenseKindHosts({ platform: "slack", slug: t.slug }).includes("cloudcode-pa.googleapis.com"), slug);
    await releaseFor(t);
    assert.deepEqual(homesUnder(t), [], slug);
    assert.deepEqual(liveLicenseKindHosts({ platform: "slack", slug: t.slug }), [], slug);
  }
  // An unset approved list with a Claude engine: refused, with both licenses usable there.
  await assertRefusedNotUsed("agy-ssh-unset", { engine: "claude" });
});

test("a Claude channel with no harness lock gets no sign-in copy and no held hosts; Claude and Codex are the same either way", async () => {
  const id = addAgyLicense();
  signIn(id);
  const excluded = await prepareFor("agy-ssh-same-a", { engine: "claude", approvedEngines: [harnessPolicyEntry("claude"), harnessPolicyEntry("codex")] });
  const unlocked = await prepareFor("agy-ssh-same-b", { engine: "claude" });
  const approved = await prepareFor("agy-ssh-same-c", { engine: "claude", approvedEngines: [harnessPolicyEntry("claude"), harnessPolicyEntry("codex"), id] });
  // The Claude channel with no harness lock: refused, nothing of the sign-in anywhere.
  assert.equal(unlocked.result.agy.ready, false);
  assert.equal(unlocked.result.agy.license, "");
  assert.deepEqual(homesUnder(unlocked.t), []);
  assert.deepEqual(liveLicenseKindHosts({ platform: "slack", slug: unlocked.t.slug }), []);
  for (const file of filesUnder(unlocked.t.artifactDir)) assert.doesNotMatch(readFileSync(file, "utf8"), new RegExp(`${ACCESS}|${REFRESH}`), file);
  assert.equal(approved.result.agy.ready, true, approved.result.agy.reason);
  const names = (files: Loose) => Object.keys(files).filter((name) => name !== "agy-login.sh").sort();
  const normal = (body: string, slug: string) => body.replaceAll(slug, "<slug>").replace(/"CG_GATEWAY_CAPABILITY":\s*"[^"]+"/g, "<cap>").replace(/"gatewayCapability":"[^"]+"/g, "<cap>");
  const otherExecs = (execs: Array<{ args: string[]; input: string }>, slug: string) => execs.filter((e) => !agyWrapperExec([e]).length).map((e) => JSON.stringify(e).replaceAll(slug, "<slug>"));
  for (const other of [unlocked, approved]) {
    assert.deepEqual(other.result.claude, excluded.result.claude);
    assert.deepEqual(other.result.codex, excluded.result.codex);
    assert.deepEqual(other.result.mcpServers, excluded.result.mcpServers);
    assert.deepEqual(other.result.secrets, excluded.result.secrets);
    assert.deepEqual(other.result.problems, []);
    assert.deepEqual(names(other.files), names(excluded.files));
    // Same files, same bodies once the slug and the per-mint capabilities are set aside.
    for (const name of ["settings.json", "env", "session.md", "codex-args.sh"].filter((n) => n in excluded.files)) {
      assert.equal(normal(other.files[name], other.t.slug), normal(excluded.files[name], excluded.t.slug), name);
    }
    assert.deepEqual(otherExecs(other.execs, other.t.slug), otherExecs(excluded.execs, excluded.t.slug));
  }
  for (const { t } of [excluded, unlocked, approved]) await releaseFor(t);
  assert.deepEqual(homesUnder(approved.t), []);
});

// What a daemon restart leaves: a turn's run home and an SSH session's home, both holding a copy of
// the sign-in, with nothing in this process to settle them. The boot step removes every one under
// the artifact roots, never writes a copy back, and never follows a link.
test("boot: leftover Antigravity homes from a turn and an SSH session are removed, never written back, links never followed", async () => {
  const id = addAgyLicense();
  const original = tokenJson();
  signIn(id, original);
  const [adminRoot, projectRoot] = runtimeArtifactRoots();
  // An SSH session's home, in a project-lane channel, whose session is never released (the restart).
  const sshTarget = sessionTarget("agy-ssh-boot", { engine: id }, runtimeArtifactDir("agy-ssh-boot", "slack", "project"));
  const { deps } = fakes();
  const prepared = await session.prepareSshSession({ target: sshTarget, entry: { slug: sshTarget.slug, channelId: sshTarget.meta.channelId }, meta: sshTarget.meta, user, cliBin: "podman", log: { warn() {} } }, deps);
  assert.equal(prepared.agy.ready, true, prepared.agy.reason);
  // A turn's home, in an admin-lane channel whose container is not running, the copy refreshed.
  const turnDir = runtimeArtifactDir("agy-turn-boot", "slack", "admin");
  mkdirSync(turnDir, { recursive: true, mode: 0o700 });
  const turn = createAgyRunHome({ artifactDir: turnDir, mcpConfigJson: "{}", hook: null });
  login.seedAgyRunHome(turn, id, { target: { slug: "agy-turn-boot", platform: "slack" } });
  const later = tokenJson({ access: "fixture-agy-boot-access-0003", expiry: new Date(Date.now() + 90 * 60_000).toISOString() });
  writeFileSync(path.join(turn.home, login.AGY_TOKEN_PATH), later, { mode: 0o600 });
  // A symlinked agy folder pointing outside the roots, holding a home that belongs to nothing we own.
  const outside = tempDir("agy-boot-outside-");
  mkdirSync(path.join(outside, "home-foreign"), { recursive: true });
  writeFileSync(path.join(outside, "home-foreign", "keep"), "x");
  const linkedDir = runtimeArtifactDir("agy-linked-boot", "slack", "project");
  mkdirSync(linkedDir, { recursive: true });
  symlinkSync(outside, path.join(linkedDir, "agy"));
  // A home-* that is a link, beside a real one.
  const otherDir = runtimeArtifactDir("agy-link-home-boot", "slack", "admin");
  mkdirSync(path.join(otherDir, "agy"), { recursive: true });
  symlinkSync(outside, path.join(otherDir, "agy", "home-link"));

  // The restart: this process's record of live homes is gone with the old daemon.
  for (const held of [path.join(sshTarget.artifactDir, "agy", homesUnder(sshTarget)[0]), turn.home]) releaseAgyRunHome(held);
  const logs: string[] = [];
  const swept = removeLeftoverAgyRunHomes([adminRoot, projectRoot], { log: (line: string) => logs.push(line) });
  assert.equal(swept.removed, 2, JSON.stringify(swept));
  assert.deepEqual(homesUnder(sshTarget), [], "the SSH session's home is gone");
  assert.deepEqual(homesUnder({ artifactDir: turnDir }), [], "the turn's home is gone");
  assert.equal(readFileSync(login.agyTokenFile(id), "utf8"), original, "a dead attempt's copy is never written back");
  assert.ok(existsSync(path.join(outside, "home-foreign", "keep")), "nothing outside the artifact roots is touched");
  assert.ok(lstatSync(path.join(otherDir, "agy", "home-link")).isSymbolicLink(), "a home that is a link is skipped");
  assert.ok(swept.skipped.includes(path.join(linkedDir, "agy")), JSON.stringify(swept.skipped));
  assert.ok(swept.skipped.includes(path.join(otherDir, "agy", "home-link")), JSON.stringify(swept.skipped));
  assert.ok(logs.some((line) => line.includes(path.join(otherDir, "agy", "home-link"))), "the skipped home is logged");
  for (const line of logs) assert.doesNotMatch(line, new RegExp(`${ACCESS}|${REFRESH}|fixture-agy-boot-access`));
  await releaseFor(sshTarget);
});

test("cg-agy in a terminal runs agy in the foreground with the interrupt and quit keys live; piped, as before", { skip: spawnSync("sh", ["-c", "command -v script"]).status !== 0 && "no script(1) for a pseudo-terminal" }, () => {
  const root = tempDir("agy-ssh-tty-");
  const channelHome = path.join(root, "home");
  const runHome = path.join(root, "run");
  mkdirSync(channelHome, { recursive: true });
  mkdirSync(runHome, { recursive: true });
  const stub = path.join(root, "agy");
  writeFileSync(stub, '#!/bin/sh\n[ -t 0 ] && echo TTY=yes || echo TTY=no\necho "IGN=$(sed -n "s/^SigIgn:[[:space:]]*//p" /proc/$$/status)"\nfor a in "$@"; do echo "arg=$a"; done\n');
  chmodSync(stub, 0o755);
  const env = { PATH: process.env.PATH, HOME: channelHome, CG_AGY_BIN: stub };
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const ignored = (out: string) => BigInt(`0x${/IGN=([0-9a-f]+)/.exec(out)?.[1] || "0"}`) & 0x6n; // SIGINT | SIGQUIT
  const tty = spawnSync("script", ["-qec", `sh ${quote(LAUNCHER)} ${quote(runHome)} -- ${PINNED_AGY} --x`, "/dev/null"], { encoding: "utf8", env });
  assert.equal(tty.status, 0, tty.stderr);
  assert.match(tty.stdout, /TTY=yes/);
  assert.equal(ignored(tty.stdout), 0n, tty.stdout);
  assert.deepEqual(tty.stdout.split(/\r?\n/).filter((line) => line.startsWith("arg=")), ["arg=--x"], "the pinned binary's own path is not an argument");
  const piped = spawnSync("sh", [LAUNCHER, runHome, "--", "--x"], { encoding: "utf8", input: "", env });
  assert.equal(piped.status, 0, piped.stderr);
  assert.match(piped.stdout, /TTY=no/);
  assert.deepEqual(piped.stdout.split("\n").filter((line) => line.startsWith("arg=")), ["arg=--x"]);
});
