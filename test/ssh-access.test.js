// SSH access to channel containers (docs/SSH-ACCESS.md), the store-backed half: public-key
// validation and fingerprints, the per-person key registry, the per-channel grant list and its
// audit, the host authorized_keys export (every line restricted by construction), the
// in-container sshd files, the session records, and the Slack-facing MCP tools.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

const lstatIsLink = (file) => lstatSync(file).isSymbolicLink();

ensureTestEnv();
const SSH_DIR = tempDir("cg-ssh-access-");
process.env.CHANNELGATE_SSH_DIR = SSH_DIR;

const access = await import("../src/gateway/ssh-access.js");
const { operatorHomeGranted } = await import("../src/runtimes/container/lifecycle.js");
const { POLICY_KEYS, policyDiff } = await import("../src/config/channel-audit.js");
const { defaultChannelMeta, saveChannelMeta, upsertChannelEntry, setUser, getChannelMeta } = await import("../src/config/store.js");
const { readEvents } = await import("../src/util/logger.js");
const { register: registerSshTools } = await import("../src/mcp/tools/ssh-access.js");
const { register: registerCredentialTools } = await import("../src/mcp/tools/credentials.ts");
// The channel's SSH tools and a person's own SSH keys (`ssh_key` of the credential tools).
const register = (server, ctx) => { registerSshTools(server, ctx); registerCredentialTools(server, ctx); };
const { ctxFromClaims, buildControlPlane, gateAuthz, gateCardTier, gateEntryFor, savedRequesterTier } = await import("../src/mcp/gateway-server.js");
const { GATEWAY_TOOL_NAMES } = await import("../src/gateway/mcp-catalog.js");

// Throwaway public keys generated for this test file (public halves only; the private halves were discarded).
const ED25519 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJGL94yuutmsHOUH3doi4E7xZXvtMROqyt4ckprx0On+ test@example";
const ED25519_FP = "SHA256:uu2wi/CXuJwBs7vrtrw3rqatzf9bPK9N04v6FHuLccQ";
const ECDSA = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBB7xGqVLgj/wDYYZaRR/XjlTDkK//RHq86D7nTfr7jfTv3EWwkmYiOBTi1t7BPKtJGRr75Ua0G3CRby2IJ3oh8c= laptop";
const ECDSA_FP = "SHA256:qtNabX0TsET9zoX1T9FJu2JdNnoIrt/gICsaJe/xrH8";
const hasKeygen = spawnSync("ssh-keygen", ["-?"], { encoding: "utf8" }).status != null;

function keygen(type, bits, comment) {
  const dir = tempDir("cg-keygen-");
  const file = path.join(dir, "key");
  execFileSync("ssh-keygen", ["-q", "-N", "", "-t", type, ...(bits ? ["-b", String(bits)] : []), "-C", comment, "-f", file], { stdio: "pipe" });
  const pub = readFileSync(`${file}.pub`, "utf8").trim();
  const fingerprint = execFileSync("ssh-keygen", ["-lf", `${file}.pub`], { encoding: "utf8" }).split(/\s+/)[1];
  return { pub, fingerprint };
}

test("public keys: ed25519/ecdsa parse to the ssh-keygen fingerprint, and everything unsafe is refused with a readable reason", () => {
  const ed = access.parsePublicKey(`  ${ED25519}\r\n`);
  assert.equal(ed.type, "ssh-ed25519");
  assert.equal(ed.fingerprint, ED25519_FP);
  assert.equal(ed.comment, "test@example");
  assert.equal(ed.bits, 256);
  assert.equal(ed.line, ED25519.split(" ").slice(0, 2).join(" "));
  const ec = access.parsePublicKey(ECDSA);
  assert.equal(ec.fingerprint, ECDSA_FP);
  assert.equal(ec.family, "ECDSA");
  assert.equal(ec.bits, 256);
  assert.throws(() => access.parsePublicKey(""), /PUBLIC key/);
  assert.throws(() => access.parsePublicKey("-----BEGIN OPENSSH PRIVATE KEY-----"), /PRIVATE key/);
  assert.throws(() => access.parsePublicKey(`${ED25519}\n${ECDSA}`), /exactly one/);
  assert.throws(() => access.parsePublicKey("ssh-dss AAAAB3NzaC1kc3MAAACBAP nobody"), /DSA keys are not accepted/);
  assert.throws(() => access.parsePublicKey("ssh-ed25519 not*base64*"), /not valid base64/);
  assert.throws(() => access.parsePublicKey("ssh-ed25519 AAAA"), /not a well-formed/);
  assert.throws(() => access.parsePublicKey(`ssh-rsa ${ED25519.split(" ")[1]}`), /does not match its declared type/);
  assert.throws(() => access.parsePublicKey("ssh-foo AAAAB3NzaC1kc3MAAACBAP"), /Unsupported key type/);
});

test("public keys: RSA is measured off the modulus — 2048 passes with the ssh-keygen fingerprint, 1024 is refused", { skip: !hasKeygen && "ssh-keygen unavailable" }, () => {
  const strong = keygen("rsa", 2048, "rsa@example");
  const parsed = access.parsePublicKey(strong.pub);
  assert.equal(parsed.fingerprint, strong.fingerprint);
  assert.equal(parsed.bits, 2048);
  const weak = keygen("rsa", 1024, "weak@example");
  assert.throws(() => access.parsePublicKey(weak.pub), /at least 2048 bits \(this one is 1024\)/);
  const ed = keygen("ed25519", 0, "fresh@example");
  assert.equal(access.parsePublicKey(ed.pub).fingerprint, ed.fingerprint);
});

test("key registry: one person's keys, idempotent re-adds, never another account's key, only your own removals", async () => {
  const first = await access.addSshKey("U_KEYS_A", ED25519, { label: "work laptop" });
  assert.equal(first.created, true);
  assert.equal(first.key.fingerprint, ED25519_FP);
  assert.equal(first.key.label, "work laptop");
  const again = await access.addSshKey("U_KEYS_A", ED25519);
  assert.equal(again.created, false);
  assert.equal(again.key.id, first.key.id);
  await assert.rejects(access.addSshKey("U_KEYS_B", ED25519), /already registered to another account/);
  await assert.rejects(access.addSshKey("", ED25519), /No user identity/);
  const second = await access.addSshKey("U_KEYS_A", ECDSA);
  assert.equal(second.key.label, "laptop", "the key comment becomes the default label");
  assert.deepEqual((await access.listSshKeys("U_KEYS_A")).map((k) => k.fingerprint), [ED25519_FP, ECDSA_FP]);
  assert.equal((await access.findSshKeyByFingerprint(ED25519_FP)).userId, "U_KEYS_A");
  assert.equal(await access.findSshKeyByFingerprint("SHA256:nope"), null);
  assert.deepEqual((await access.keysForUsers(["U_KEYS_A", "U_KEYS_A", ""])).length, 2);
  assert.equal(await access.removeSshKey("U_KEYS_B", ED25519_FP), null, "someone else cannot remove it");
  assert.equal((await access.removeSshKey("U_KEYS_A", ED25519_FP)).fingerprint, ED25519_FP);
  assert.equal((await access.removeSshKey("U_KEYS_A", second.key.id)).id, second.key.id);
  assert.deepEqual(await access.listSshKeys("U_KEYS_A"), []);
});

test("key registry: a person is capped so a runaway paste cannot fill the host file", { skip: !hasKeygen && "ssh-keygen unavailable" }, async () => {
  for (let i = 0; i < access.MAX_KEYS_PER_USER; i += 1) await access.addSshKey("U_KEYS_CAP", keygen("ed25519", 0, `k${i}`).pub);
  await assert.rejects(access.addSshKey("U_KEYS_CAP", keygen("ed25519", 0, "one-too-many").pub), /already have/);
});

test("grants live on channel meta, dedupe, audit as a list, and the home-grant block mirrors the runtime's own rule", () => {
  assert.deepEqual(access.sshUsersOf({ sshUsers: ["U1", "U1", " U2 ", ""] }), ["U1", "U2"]);
  assert.deepEqual(access.sshUsersOf({}), []);
  assert.deepEqual(access.grantSshUser({ sshUsers: ["U1"] }, "U2"), { sshUsers: ["U1", "U2"], changed: true });
  assert.deepEqual(access.grantSshUser({ sshUsers: ["U1"] }, "U1"), { sshUsers: ["U1"], changed: false });
  assert.deepEqual(access.revokeSshUser({ sshUsers: ["U1", "U2"] }, "U1"), { sshUsers: ["U2"], changed: true });
  assert.deepEqual(access.revokeSshUser({}, "U1"), { sshUsers: [], changed: false });
  assert.ok(POLICY_KEYS.includes("sshUsers"), "an SSH grant is channel posture and must be audited");
  const diff = policyDiff({ sshUsers: ["U2", "U1"] }, { sshUsers: ["U1", "U3"] });
  assert.deepEqual(diff.sshUsers, { from: ["U1", "U2"], to: ["U1", "U3"] });
  for (const adminMode of [true, false]) {
    for (const fullAccessHome of [true, false, undefined]) {
      const settings = { fullAccessHome };
      assert.equal(access.sshBlockedByHomeGrant({ adminMode }, settings), operatorHomeGranted({ runtimeScope: "admin", meta: { adminMode }, settings }), `adminMode=${adminMode} fullAccessHome=${fullAccessHome}`);
    }
  }
  assert.equal(access.parseUserRef("<@U123ABC|tibi>"), "U123ABC");
  assert.equal(access.parseUserRef("<@U123ABC>"), "U123ABC");
  assert.equal(access.parseUserRef("@U123ABC"), "U123ABC");
  assert.equal(access.parseUserRef(" U123ABC "), "U123ABC");
  assert.equal(access.parseUserRef("29:1abc@teams"), "29:1abc@teams");
  assert.equal(access.parseUserRef("not a user"), "");
});

test("host side: no endpoint means not configured, and every exported line is restrict,command= by construction", async () => {
  assert.equal(access.sshAccessState(path.join(SSH_DIR, "missing")).configured, false);
  assert.match(access.sshAccessState(path.join(SSH_DIR, "missing")).reason, /install-ssh-access\.sh/);
  const before = access.exportHostAuthorizedKeys({ dir: SSH_DIR });
  assert.equal(before.written, false);
  writeFileSync(path.join(SSH_DIR, "endpoint.json"), JSON.stringify({ host: "gw.example.com", port: 22, user: "channelgate-ssh", attachCommand: "/usr/bin/node /usr/local/lib/channelgate/cg-ssh-attach.mjs" }));
  const state = access.sshAccessState(SSH_DIR);
  assert.equal(state.configured, true);
  assert.equal(state.endpoint.host, "gw.example.com");
  assert.throws(() => access.renderHostAuthorizedKeys([], { attachCommand: 'node "x"' }), /double quotes/);
  const key = (await access.addSshKey("U_EXPORT", ED25519)).key;
  const rendered = access.renderHostAuthorizedKeys([key, { id: "bad id", type: "ssh-ed25519", base64: "AAAA" }, { id: "x", type: "ssh-dss", base64: "AAAA" }], { attachCommand: state.endpoint.attachCommand });
  const lines = rendered.split("\n").filter((line) => line && !line.startsWith("#"));
  assert.equal(lines.length, 1, "a malformed id and an unsupported type are dropped, never emitted bare");
  assert.equal(lines[0], `restrict,command="/usr/bin/node /usr/local/lib/channelgate/cg-ssh-attach.mjs ${key.id}" ssh-ed25519 ${ED25519.split(" ")[1]} cg:${key.id}`);
  const exported = access.exportHostAuthorizedKeys({ dir: SSH_DIR });
  assert.equal(exported.written, true);
  assert.equal(statSync(exported.path).mode & 0o777, 0o640, "sshd's AuthorizedKeysCommand runs as the login account, which is in the group");
  const body = readFileSync(exported.path, "utf8");
  assert.ok(body.includes(`cg:${key.id}`));
  for (const line of body.split("\n").filter((l) => l && !l.startsWith("#"))) assert.match(line, /^restrict,command="[^"]+" (ssh-|ecdsa-|sk-)/);
  await access.removeSshKey("U_EXPORT", ED25519_FP);
  assert.equal(access.connectSnippet({ endpoint: state.endpoint, channel: "acme-app" }), "Host acme-app\n  HostName acme-app\n  User agent\n  ProxyCommand ssh channelgate-ssh@gw.example.com acme-app");
  assert.match(access.connectSnippet({ endpoint: { ...state.endpoint, port: 2222 }, channel: "acme-app", alias: "acme" }), /^Host acme\n[\s\S]*ProxyCommand ssh -p 2222 channelgate-ssh@gw\.example\.com acme-app$/);
});

test("the root installer finds node without relying on root's PATH, copies it beside the wrapper, and never dies silently", () => {
  const script = readFileSync(new URL("../scripts/install-ssh-access.sh", import.meta.url), "utf8");
  assert.match(script, /^trap 'echo "❌ install-ssh-access\.sh failed at line \$LINENO/m, "an ERR trap names the failing line");
  assert.doesNotMatch(script, /=\$\{CG_NODE_BIN:-\$\(command -v node\)\}/, "a failing command substitution in an assignment exits silently under set -e");
  assert.match(script, /candidate="\$\(command -v node 2>\/dev\/null \|\| true\)"/, "the PATH lookup must not abort the script");
  for (const location of ["$home/.local/bin/node", "$home/.local/node/bin/node", "/.nvm/versions/node/*/bin/node", "$home/.volta/bin/node", "/usr/local/bin/node"]) {
    assert.ok(script.includes(location), `the installer looks in ${location}`);
  }
  assert.match(script, /install -m 0755 -o root -g root "\$NODE_SRC" "\$NODE_BIN"/, "node is copied root-owned beside the wrapper");
  assert.match(script, /NODE_BIN="\$LIB_DIR\/node"/, "the attach command uses the copy, not the operator's private install");
  assert.match(script, /runuser -u "\$SSH_USER" -- "\$NODE_BIN" -e "process\.exit\(0\)"/, "the login account is proven able to execute it before sshd is configured");
  assert.match(script, /ssh-keyscan -p "\$SSH_PORT" -t ed25519 "\$SSH_HOST"/, "the advertised endpoint is probed");
  assert.match(script, /answers with a different SSH host key[\s\S]*exit 1/, "an address that reaches another server is fatal");
  assert.match(script, /Cloudflare/, "a proxied web hostname is called out as the usual mistake");
  const parsed = spawnSync("bash", ["-n", new URL("../scripts/install-ssh-access.sh", import.meta.url).pathname], { encoding: "utf8" });
  assert.equal(parsed.status, 0, parsed.stderr);
});

test("container side: the generated sshd_config is key-only, forwards inside, no agent forwarding, reaps dead peers; files are private", async () => {
  const target = { artifactDir: path.join(SSH_DIR, "artifacts", "acme") };
  mkdirSync(target.artifactDir, { recursive: true });
  const config = access.renderContainerSshdConfig("/x/ssh");
  for (const line of ["PasswordAuthentication no", "UsePAM no", "AllowUsers agent", "PermitUserEnvironment CG_SSH_USER", "AllowTcpForwarding yes", "AllowAgentForwarding no", "X11Forwarding no", "ClientAliveInterval 60", "ClientAliveCountMax 3", "HostKey /x/ssh/host_key", "AuthorizedKeysFile /x/ssh/authorized_keys", "Subsystem sftp internal-sftp", "PermitRootLogin no", "PidFile none"]) {
    assert.ok(config.split("\n").includes(line), `sshd_config must carry "${line}"`);
  }
  const key = (await access.addSshKey("U_FILES", ECDSA)).key;
  const result = access.materializeContainerSshFiles(target, [key, { type: "ssh-dss", base64: "AAAA", userId: "U_BAD" }]);
  assert.equal(result.dir, path.join(target.artifactDir, "ssh"));
  assert.equal(result.hostKeyPresent, false, "the host key is generated inside the container on first use");
  assert.equal(statSync(result.dir).mode & 0o777, 0o700);
  for (const name of ["sshd_config", "authorized_keys"]) assert.equal(statSync(path.join(result.dir, name)).mode & 0o777, 0o600, name);
  const keys = readFileSync(path.join(result.dir, "authorized_keys"), "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
  // Each line names its developer to the session (the claude wrapper picks that developer's files
  // by it); sshd admits exactly that one name and nothing from ~/.ssh/environment.
  assert.deepEqual(keys, [`environment="CG_SSH_USER=U_FILES" ecdsa-sha2-nistp256 ${ECDSA.split(" ")[1]} cg:U_FILES`]);
  assert.equal(access.renderContainerAuthorizedKeys([{ type: "ssh-ed25519", base64: ED25519.split(" ")[1], userId: "bad id" }]).split("\n")[1], `ssh-ed25519 ${ED25519.split(" ")[1]} cg:bad id`, "an id sshd could not carry gets no environment option");
  assert.equal(access.containerHostKeyFingerprint(target), "");
  // Live finding (0.7.0): a carried-over host key at 0640 made sshd refuse it, so every session died
  // before the handshake. The next session's preparation puts it back to 0600.
  const hostKey = path.join(result.dir, "host_key");
  writeFileSync(hostKey, "private\n", { mode: 0o640 });
  chmodSync(hostKey, 0o640);
  const again = access.materializeContainerSshFiles(target, [key]);
  assert.equal(again.hostKeyPresent, true);
  assert.equal(statSync(hostKey).mode & 0o777, 0o600, "a group-readable host key is tightened before sshd starts");
  // The folder is writable from inside the container: a link planted as host_key is not followed.
  const outside = path.join(target.artifactDir, "outside");
  writeFileSync(outside, "x", { mode: 0o644 });
  chmodSync(outside, 0o644);
  rmSync(hostKey);
  symlinkSync(outside, hostKey);
  assert.equal(access.materializeContainerSshFiles(target, [key]).hostKeyPresent, false, "a link is not a host key");
  assert.equal(statSync(outside).mode & 0o777, 0o644, "the link's target is left untouched");
  rmSync(hostKey);
  writeFileSync(path.join(result.dir, "host_key.pub"), `${ED25519}\n`);
  assert.equal(access.containerHostKeyFingerprint(target), ED25519_FP);
  await access.removeSshKey("U_FILES", ECDSA_FP);
  assert.throws(() => access.containerSshDir({}), /artifact directory/);
});

// Security review 2026-12-05: the container can write its artifact dir as the daemon's own uid, so
// `<artifactDir>/ssh` may be a link by the time a session is prepared. The daemon wrote sshd_config
// and authorized_keys there by path — into the operator's ~/.ssh, when that is where it pointed.
test("container side: a link planted on the ssh folder, or on a file in it, never sends the daemon's files to the host", async () => {
  const target = { artifactDir: path.join(SSH_DIR, "artifacts", "planted") };
  const operatorSsh = path.join(SSH_DIR, "operator-dot-ssh");
  mkdirSync(target.artifactDir, { recursive: true });
  mkdirSync(operatorSsh, { recursive: true, mode: 0o755 });
  chmodSync(operatorSsh, 0o755);
  writeFileSync(path.join(operatorSsh, "authorized_keys"), "ssh-ed25519 OPERATOR-KEY operator\n", { mode: 0o644 });
  writeFileSync(path.join(operatorSsh, "host_key.pub"), `${ED25519}\n`);
  const key = (await access.addSshKey("U_PLANT", ECDSA)).key;

  // 1. The whole folder is a link to the operator's ~/.ssh.
  symlinkSync(operatorSsh, path.join(target.artifactDir, "ssh"));
  assert.equal(access.containerHostKeyFingerprint(target), "", "a host file is never read as the container's host key");
  const result = access.materializeContainerSshFiles(target, [key]);
  assert.equal(readFileSync(path.join(operatorSsh, "authorized_keys"), "utf8"), "ssh-ed25519 OPERATOR-KEY operator\n", "the operator's authorized_keys is untouched");
  assert.equal(existsSync(path.join(operatorSsh, "sshd_config")), false, "nothing is written through the link");
  assert.equal(statSync(operatorSsh).mode & 0o777, 0o755, "and the directory behind it keeps its mode");
  assert.equal(statSync(result.dir).isDirectory() && !lstatIsLink(result.dir), true, "the link was replaced by a real directory");
  assert.match(readFileSync(path.join(result.dir, "authorized_keys"), "utf8"), /cg:U_PLANT/);

  // 2. One file in a real folder is a link to a host file.
  rmSync(path.join(result.dir, "authorized_keys"));
  symlinkSync(path.join(operatorSsh, "authorized_keys"), path.join(result.dir, "authorized_keys"));
  access.materializeContainerSshFiles(target, [key]);
  assert.equal(readFileSync(path.join(operatorSsh, "authorized_keys"), "utf8"), "ssh-ed25519 OPERATOR-KEY operator\n");
  assert.equal(lstatIsLink(path.join(result.dir, "authorized_keys")), false, "the link itself was replaced by the file");
  await access.removeSshKey("U_PLANT", ECDSA_FP);
});

// Live finding (0.5.3): over SSH, `claude` showed onboarding and a login screen while `claude -p`
// answered — sshd had started the session with a clean environment, so CLAUDE_CONFIG_DIR (and PATH,
// TZ, the CG_* identity) never reached it.
test("container side: the session inherits the container's environment through ONE SetEnv, and CG_WORKDIR names the channel folder", () => {
  const env = access.containerSessionEnv([
    "PATH=/home/agent/.local/bin:/usr/bin", "CLAUDE_CONFIG_DIR=/home/agent/.claude", "TZ=Europe/Bucharest",
    "HOME=/home/agent", "HOSTNAME=abc", "container=podman", "TERM=xterm", "USER=agent", "CODEX_HOME=/home/agent/.cg-licenses/codex-lic-0a1b2c3d",
    'QUOTE=a"b', "BACKSLASH=a\\b", "NEWLINE=a\nb", "=nameless", "1BAD=x", "no-equals", "SPACED=a b",
  ], { workDir: "/home/me/My Project" });
  assert.deepEqual(env, {
    PATH: "/home/agent/.local/bin:/usr/bin", CLAUDE_CONFIG_DIR: "/home/agent/.claude", TZ: "Europe/Bucharest",
    SPACED: "a b", CG_WORKDIR: "/home/me/My Project",
  }, "names sshd owns and anything sshd_config cannot carry verbatim are dropped, never escaped");
  // CODEX_HOME is a create-time fact — the license the channel ran on when its container was
  // created — so a session never inherits it: the session's `codex` names the SELECTED license's
  // directory itself (ssh-session.js codex-login.sh).
  assert.equal(env.CODEX_HOME, undefined);
  const lines = access.renderContainerSshdConfig("/x/ssh", env).split("\n").filter((l) => l.startsWith("SetEnv"));
  assert.deepEqual(lines, ['SetEnv "CG_WORKDIR=/home/me/My Project" "CLAUDE_CONFIG_DIR=/home/agent/.claude" "PATH=/home/agent/.local/bin:/usr/bin" "SPACED=a b" "TZ=Europe/Bucharest"'],
    "sshd honours only the FIRST SetEnv line, so every variable rides one directive");
  assert.deepEqual(access.containerSessionEnv(null, { workDir: "/w" }), { CG_WORKDIR: "/w" }, "an unreadable container env still sends the folder");
  assert.ok(!access.renderContainerSshdConfig("/x/ssh").includes("SetEnv"), "no env, no directive");
});

// Container-secrets P3: sshd's clean session environment would lose the container's create-time
// proxy variables, and under `--network none` a session without them has no network at all. The
// complete egress map (egress-env.js) rides the ONE SetEnv line from the target's own plan — plus
// Chromium's proxy arguments and the gateway-owned GIT_SSH_COMMAND — and ALL_PROXY never does.
test("container side: under the egress proxy the ONE SetEnv line carries the proxy/CA env, Chromium's args and the git SSH command", async () => {
  const { egressEnv } = await import("../src/runtimes/container/egress-env.js");
  const plan = { mode: "proxy", active: true, network: "none", rawNetwork: false, socketDir: "/gw/eg/x", caBundle: "/gw/run/egress-ca.pem", caSpki: "c3BraQ==" };
  const target = { workDir: "/w", container: { name: "cg-x", egress: plan } };
  const env = access.containerSessionEnv(["PATH=/usr/bin", "HTTPS_PROXY=http://stale:1", "ALL_PROXY=socks5://leak:1", "all_proxy=socks5://leak:1"], target);
  for (const [name, value] of Object.entries(egressEnv(target))) assert.equal(env[name], value, `${name} from the target's own plan`);
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:3128", "the plan wins over a stale create-time value");
  assert.equal(env.ALL_PROXY, undefined);
  assert.equal(env.all_proxy, undefined);
  assert.equal(env.AGENT_BROWSER_ARGS, "--proxy-server=http://127.0.0.1:3128,--ignore-certificate-errors-spki-list=c3BraQ==");
  assert.equal(env.GIT_SSH_COMMAND, "ssh -o ProxyCommand='/opt/channelgate/bin/cg-egress-connect %h %p'");
  assert.deepEqual(access.sessionEgressEnv(target), Object.fromEntries(Object.entries(env).filter(([name]) => !["PATH", "CG_WORKDIR"].includes(name))));
  const lines = access.renderContainerSshdConfig("/x/ssh", env).split("\n").filter((l) => l.startsWith("SetEnv"));
  assert.equal(lines.length, 1, "still ONE directive");
  for (const pair of ['"HTTPS_PROXY=http://127.0.0.1:3128"', '"https_proxy=http://127.0.0.1:3128"', '"NO_PROXY=localhost,127.0.0.1,::1"', '"NODE_USE_ENV_PROXY=1"',
    '"NODE_EXTRA_CA_CERTS=/run/channelgate/egress-ca.pem"', '"SSL_CERT_FILE=/run/channelgate/egress-ca.pem"', '"GIT_SSL_CAINFO=/run/channelgate/egress-ca.pem"', '"CG_EGRESS=proxy"',
    `"GIT_SSH_COMMAND=ssh -o ProxyCommand='/opt/channelgate/bin/cg-egress-connect %h %p'"`,
    '"AGENT_BROWSER_ARGS=--proxy-server=http://127.0.0.1:3128,--ignore-certificate-errors-spki-list=c3BraQ=="']) {
    assert.ok(lines[0].includes(pair), `SetEnv carries ${pair}`);
  }
  assert.doesNotMatch(lines[0], /ALL_PROXY|all_proxy/);
  // Not the proxy's egress (legacy bridge, no service): nothing added, the container's env as before.
  assert.deepEqual(access.sessionEgressEnv({ container: { egress: { ...plan, active: false } } }), {});
  assert.deepEqual(access.containerSessionEnv(["ALL_PROXY=socks5://kept:1"], { container: { egress: { ...plan, active: false } } }), { ALL_PROXY: "socks5://kept:1" });
});

test("sessions: open, list live per channel, close with a reason, and a restart closes the orphans", () => {
  let clock = 1_000;
  const now = () => clock;
  const a = access.openSshSession({ userId: "U_S1", slug: "acme", channelId: "C1", fingerprint: ED25519_FP, client: "203.0.113.5", container: "cg-acme", now });
  clock = 2_000;
  const b = access.openSshSession({ userId: "U_S2", slug: "acme", channelId: "C1", fingerprint: ECDSA_FP, now });
  access.openSshSession({ userId: "U_S3", slug: "other", channelId: "C2", fingerprint: ECDSA_FP, now });
  assert.deepEqual(access.listSshSessions({ slug: "acme" }).map((s) => s.id), [b, a]);
  access.closeSshSession(a, { reason: "client disconnected", now: () => 3_000 });
  assert.deepEqual(access.listSshSessions({ slug: "acme" }).map((s) => s.id), [b]);
  const closed = access.listSshSessions({ slug: "acme", live: false }).find((s) => s.id === a);
  assert.equal(closed.endedAt, 3_000);
  assert.equal(closed.endReason, "client disconnected");
  assert.equal(closed.client, "203.0.113.5");
  assert.equal(access.closeOrphanSshSessions("daemon restart", { now: () => 4_000 }), 2);
  assert.deepEqual(access.listSshSessions({}), []);
});

// ── The MCP tools ─────────────────────────────────────────────────────────────────────────────
const CHANNEL_ID = "C_SSH_TOOLS";
const ADMIN = "U_SSH_ADMIN";
const DEV = "U_SSH_DEV";
const OUTSIDER = "U_SSH_OUT";
await setUser(ADMIN, { name: "Contact", isAdmin: true, approved: true });
await setUser(DEV, { name: "Apps", isAdmin: false, approved: true });
await setUser(OUTSIDER, { name: "Nobody", isAdmin: false, approved: false });
const entry = await upsertChannelEntry(CHANNEL_ID, { name: "ssh-tools", type: "channel", isDM: false });
// Managers kept to admins here on purpose: this file proves the manager gate on grants for OTHER
// people (new channels default to member-managed since 2026-10-07).
await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId: CHANNEL_ID, name: "ssh-tools", type: "channel", isDM: false }), allowBash: true, manageAccess: "admins" });

function toolsFor(authorId, claims = {}) {
  const tools = new Map();
  const ctx = ctxFromClaims({ channelId: CHANNEL_ID, slug: entry.slug, authorId, threadKey: "1700000000.000200", principalTrusted: true, engine: "claude", ...claims });
  register({ registerTool: (name, _def, handler) => tools.set(name, handler) }, ctx);
  return tools;
}
// The tools as the daemon runs them for a saved call a manager approved on its card (server.js's
// control-plane invoker): the only way a non-manager's own grant is applied.
const approvedToolsFor = (authorId, approvedBy = ADMIN) => toolsFor(authorId, { origin: "approval", approvedBy });
const NEEDS_MANAGER = /needs the approval of one of this channel's managers \(or an admin\)\. Nothing was changed/;
const reply = (result) => result.content[0].text;

test("tools: registered names, permission list and control-plane gates line up", async () => {
  const names = [...toolsFor(DEV).keys()];
  assert.deepEqual(names.sort(), ["add_credential", "change_credential", "channel_ssh", "list_credentials", "remove_credential"]);
  for (const name of names) assert.ok(GATEWAY_TOOL_NAMES.includes(name), `${name} must be on the Claude permission allowlist`);
  // DEV is an approved member who does not manage this conversation (managed by admins).
  const plane = buildControlPlane({ loadMeta: async () => ({}), principalTrusted: true, createdBy: DEV });
  // The entry that decides one action of channel_ssh, as the gate reads it.
  const entryOf = (built, action, args = {}) => gateEntryFor(built.get("channel_ssh"), { action, ...args });
  // A person's own SSH key: the credential tools' `ssh_key` type is admitted for anyone with no card.
  for (const name of ["add_credential", "remove_credential"]) {
    const args = { type: "ssh_key" };
    assert.equal(gateAuthz(gateEntryFor(plane.get(name), args), args), "any");
    assert.equal(await gateEntryFor(plane.get(name), args).details(args), null);
  }
  for (const action of ["grant", "revoke"]) {
    for (const args of [{}, { user: DEV }, { user: `<@${DEV}|apps>` }]) assert.equal(gateAuthz(entryOf(plane, action), args), "any");
    assert.equal(gateAuthz(entryOf(plane, action), { user: ADMIN }), "manage");
    assert.equal(gateAuthz(entryOf(plane, action), { user: "" }), "manage");
    const untrusted = buildControlPlane({ loadMeta: async () => ({}), principalTrusted: false, createdBy: DEV });
    assert.equal(gateAuthz(entryOf(untrusted, action), { user: DEV }), "manage");
    // A grant for someone else is a manager's call and automatic for them (2026-10-07): no card.
    assert.equal(await entryOf(untrusted, action).details({ user: DEV }), null);
    assert.equal(await entryOf(plane, action).details({ user: "<@U1>" }), null);
  }
  // Removing one's own access only reduces: never a card.
  for (const args of [{}, { user: DEV }, { user: `<@${DEV}|apps>` }]) assert.equal(await entryOf(plane, "revoke").details(args), null);
  // A person's OWN grant: a manager's card unless it is theirs to decide (2026-12-05).
  const grant = entryOf(plane, "grant");
  assert.equal(gateCardTier(grant, {}), "manage", "one of the channel's managers (or an admin) clicks it");
  for (const args of [{}, { user: DEV }, { user: `<@${DEV}|apps>` }]) {
    const card = await grant.details(args);
    assert.match(card, /^Give Apps SSH access to THIS channel's container\?/);
    assert.match(card, /full interactive shell as the channel/);
    assert.equal(await grant.precheck(args), "", "an admitted member's request can be carded");
  }
  // The saved call holds the requester to "still allowed here", not to the clicker's rank.
  assert.deepEqual(savedRequesterTier(grant, gateAuthz(grant, {}), gateCardTier(grant, {})), { requesterTier: "" });
  const automatic = async (createdBy, meta) => entryOf(buildControlPlane({ loadMeta: async () => meta, principalTrusted: true, createdBy }), "grant").details({});
  assert.equal(await automatic(ADMIN, {}), null, "an admin");
  assert.equal(await automatic(DEV, { manageAccess: "members" }), null, "an approved member of a member-managed channel is a manager");
  assert.equal(await automatic(DEV, { manageAccess: "custom", managers: [DEV] }), null, "a listed manager");
  assert.equal(await automatic(DEV, { isDM: true, dmUserId: DEV }), null, "the owner of a direct message");
  assert.equal(await automatic(DEV, { sshUsers: [DEV] }), null, "already granted: nothing to approve");
  assert.match(await automatic(DEV, { manageAccess: "custom", managers: [ADMIN] }), /^Give Apps SSH access/, "a member who is not listed");
  assert.match(await automatic(DEV, { isDM: true, dmUserId: ADMIN }), /^Give Apps SSH access/, "someone else's direct message");
  assert.match(await automatic(OUTSIDER, { manageAccess: "members", allowedUsers: [OUTSIDER] }), /^Give Nobody SSH access/, "a person who is not approved is never a manager");
  // A request that would need a card but could never be applied says why, and posts no card.
  const problem = async (createdBy, meta) => entryOf(buildControlPlane({ loadMeta: async () => meta, principalTrusted: true, createdBy }), "grant").precheck({});
  assert.match(await problem(DEV, null), /isn't set up yet/);
  assert.match(await problem(OUTSIDER, {}), /not allowed in this channel/);
  assert.match(await problem(OUTSIDER, { access: "everyone" }), /not allowed in this channel/, "a stored \"everyone\" reads as approved: a stranger is not admitted");
  assert.match(await problem(OUTSIDER, { allowedUsers: [OUTSIDER] }), /not allowed in this channel/, "a place on the list admits nobody who is not an approved user");
  assert.equal(await problem(DEV, { access: "none", allowedUsers: [DEV] }), "", "a named approved user of a locked channel may ask");
  assert.equal(await problem(ADMIN, {}), "", "an automatic grant posts no card and keeps the tool's own answers");
  assert.equal(await grant.precheck({ user: ADMIN }), "", "a grant for another person is the tool's own check");
  // Reading the state is open to anyone and carries no approval card.
  assert.equal(gateAuthz(entryOf(plane, "show"), {}), "any");
  assert.equal(await entryOf(plane, "show").details({}), null, "reads carry no approval card");
  assert.equal(plane.has("list_credentials"), false);
});

test("tools: a person registers only their own key; unapproved users and private keys are refused", async () => {
  const dev = toolsFor(DEV);
  assert.match(reply(await dev.get("add_credential")({ type: "ssh_key", public_key: "-----BEGIN OPENSSH PRIVATE KEY-----" })), /PRIVATE key/);
  const added = reply(await dev.get("add_credential")({ type: "ssh_key", public_key: ED25519, label: "macbook" }));
  assert.match(added, /Registered your ED25519 key \*\*SHA256:/);
  assert.match(added, /gateway host now accepts it/, "the endpoint from the earlier test is configured, so the file is exported");
  assert.match(reply(await dev.get("add_credential")({ type: "ssh_key", public_key: ED25519 })), /Already registered/);
  assert.match(reply(await toolsFor(OUTSIDER).get("add_credential")({ type: "ssh_key", public_key: ECDSA })), /Only a user allowed in this channel/);
  assert.match(reply(await dev.get("list_credentials")({ type: "ssh_key" })), /macbook/);
  assert.match(reply(await toolsFor(ADMIN).get("list_credentials")({ type: "ssh_key" })), /no registered SSH key/);
  const exported = readFileSync(path.join(SSH_DIR, "authorized_keys"), "utf8");
  assert.ok(exported.includes(ED25519.split(" ")[1]));
});

test("tools: revocation guidance describes closing open sessions on refresh", async () => {
  const definitions = new Map();
  register({ registerTool: (name, definition) => definitions.set(name, definition) }, {});
  for (const name of ["remove_credential", "channel_ssh"]) {
    const description = definitions.get(name).description;
    assert.match(description, /(?:connections|key).*refused.*(?:at once|immediately)/i);
    assert.match(description, /open sessions.*closed.*next refresh/i);
    assert.doesNotMatch(description, /(?:until|when).*disconnect/i);
  }
  const original = await getChannelMeta(entry.slug);
  const sessionId = access.openSshSession({ userId: DEV, slug: entry.slug, channelId: CHANNEL_ID, fingerprint: ED25519_FP });
  try {
    await saveChannelMeta(entry.slug, { ...original, sshUsers: [DEV] });
    const revoked = reply(await toolsFor(DEV).get("channel_ssh")({ action: "revoke" }));
    assert.match(revoked, /New connections are refused at once/);
    assert.match(revoked, /1 open session\(s\).*closed.*next refresh/i);
    assert.doesNotMatch(revoked, /(?:until|when).*disconnect/i);
  } finally {
    access.closeSshSession(sessionId, { reason: "test cleanup" });
    await saveChannelMeta(entry.slug, original);
  }
});

test("tools: a non-manager's own grant is applied only once a manager approved it, and is audited; granting other people needs a manager", async () => {
  const dev = toolsFor(DEV);
  const admin = toolsFor(ADMIN);
  assert.match(reply(await dev.get("channel_ssh")({ action: "grant", user: ADMIN })), /Only this channel's managers/);
  assert.match(reply(await admin.get("channel_ssh")({ action: "grant", user: `<@${OUTSIDER}|nobody>` })), /not an approved user/);
  assert.match(reply(await admin.get("channel_ssh")({ action: "grant", user: "not a user" })), /user id or @mention/);
  const shownBefore = reply(await dev.get("channel_ssh")({ action: "show" }));
  assert.match(shownBefore, /Granted: nobody yet/);
  assert.match(shownBefore, /You are not granted here/);
  assert.match(shownBefore, /anyone else's request is saved and one of this channel's managers \(or an admin\) approves it on a card/);
  assert.doesNotMatch(shownBefore, /no manager or admin approval/i);
  // The tool itself refuses a non-manager's own grant that did not come through the approval,
  // whatever reached it: the gate posts the card, this is the same rule where the grant is written.
  for (const args of [{}, { user: DEV }, { user: `<@${DEV}|apps>` }]) assert.match(reply(await dev.get("channel_ssh")({ action: "grant", ...args })), NEEDS_MANAGER);
  assert.deepEqual((await getChannelMeta(entry.slug)).sshUsers || [], []);
  // A run cannot name its own approver: `approvedBy` counts only on the daemon's approval origin.
  assert.match(reply(await toolsFor(DEV, { approvedBy: ADMIN, origin: "slack_foreground" }).get("channel_ssh")({ action: "grant" })), NEEDS_MANAGER);
  assert.match(reply(await toolsFor(DEV, { origin: "approval" }).get("channel_ssh")({ action: "grant" })), NEEDS_MANAGER, "an approval origin with nobody who clicked is not an approval");
  assert.deepEqual((await getChannelMeta(entry.slug)).sshUsers || [], []);
  const granted = reply(await approvedToolsFor(DEV).get("channel_ssh")({ action: "grant" }));
  assert.match(granted, /✅ @Apps may now SSH/);
  assert.doesNotMatch(granted, /not registered a key/);
  assert.deepEqual((await getChannelMeta(entry.slug)).sshUsers, [DEV]);
  const audit = readEvents({ limit: 20 }).find((event) => event.event === "channel_meta_changed" && event.slug === entry.slug && event.keys?.includes("sshUsers"));
  assert.ok(audit, "the grant must leave a channel_meta_changed row naming sshUsers");
  assert.equal(audit.author, DEV);
  const approval = readEvents({ limit: 20 }).find((event) => event.event === "ssh_self_grant_approved" && event.slug === entry.slug);
  assert.ok(approval, "the approved grant names who approved it");
  assert.equal(approval.author, DEV);
  assert.equal(approval.approvedBy, ADMIN);
  assert.match(reply(await admin.get("channel_ssh")({ action: "grant", user: DEV })), /already has SSH access/);
  const shown = reply(await dev.get("channel_ssh")({ action: "show" }));
  assert.match(shown, /Gateway endpoint: `channelgate-ssh@gw\.example\.com`/);
  assert.match(shown, /Granted: @Apps\b/);
  assert.match(shown, new RegExp(`ProxyCommand ssh channelgate-ssh@gw\\.example\\.com ${entry.slug}`));
  assert.match(shown, /Live sessions: none/);
  assert.match(shown, new RegExp(`\`code --remote ssh-remote\\+${entry.slug} /\\S+/${entry.slug}\``), "VS Code opens straight on the channel folder");
  const adminGranted = reply(await admin.get("channel_ssh")({ action: "grant", user: ADMIN }));
  assert.match(adminGranted, /not registered a key yet/);
  assert.match(reply(await admin.get("channel_ssh")({ action: "show" })), /no key registered yet/);
  assert.match(reply(await toolsFor(OUTSIDER).get("channel_ssh")({ action: "show" })), /not allowed in this channel/);
  assert.match(reply(await dev.get("channel_ssh")({ action: "revoke", user: ADMIN })), /Only this channel's managers/);
  assert.match(reply(await admin.get("channel_ssh")({ action: "revoke", user: ADMIN })), /revoked here/);
  assert.match(reply(await admin.get("channel_ssh")({ action: "revoke", user: ADMIN })), /has no SSH access here/);
  assert.deepEqual((await getChannelMeta(entry.slug)).sshUsers, [DEV]);
  assert.match(reply(await dev.get("channel_ssh")({ action: "revoke" })), /revoked here/);
  assert.deepEqual((await getChannelMeta(entry.slug)).sshUsers, []);
  // Having held access once is not a standing approval: after a removal the rule applies again.
  assert.match(reply(await dev.get("channel_ssh")({ action: "grant", user: `<@${DEV}>` })), NEEDS_MANAGER);
  assert.deepEqual((await getChannelMeta(entry.slug)).sshUsers, []);
  // A manager's own access, and a member's once the channel is managed by its members, is immediate.
  const managed = await getChannelMeta(entry.slug);
  await saveChannelMeta(entry.slug, { ...managed, manageAccess: "custom", managers: [DEV] });
  assert.match(reply(await dev.get("channel_ssh")({ action: "grant" })), /may now SSH/);
  assert.match(reply(await dev.get("channel_ssh")({ action: "revoke" })), /revoked here/);
  await saveChannelMeta(entry.slug, { ...(await getChannelMeta(entry.slug)), manageAccess: "members", managers: [] });
  assert.match(reply(await dev.get("channel_ssh")({ action: "grant" })), /may now SSH/);
  assert.match(reply(await dev.get("channel_ssh")({ action: "revoke" })), /revoked here/);
  await saveChannelMeta(entry.slug, { ...(await getChannelMeta(entry.slug)), manageAccess: "admins", managers: [] });
  assert.match(reply(await approvedToolsFor(DEV).get("channel_ssh")({ action: "grant", user: `<@${DEV}>` })), /may now SSH/);
  assert.match(reply(await dev.get("remove_credential")({ type: "ssh_key", id: "SHA256:nope" })), /No key of yours/);
  assert.match(reply(await dev.get("remove_credential")({ type: "ssh_key", id: ED25519_FP })), /✅ Removed/);
  assert.ok(!readFileSync(path.join(SSH_DIR, "authorized_keys"), "utf8").includes(ED25519.split(" ")[1]), "the host file follows a removal at once");
  assert.match(reply(await dev.get("channel_ssh")({ action: "show" })), /granted but have no key registered/);
});

test("tools: a named member of a locked channel can register and self-grant only while admitted; a listed person who is not approved, revoked access and API identities cannot", async () => {
  const original = await getChannelMeta(entry.slug);
  try {
    const outsider = toolsFor(OUTSIDER);
    assert.match(reply(await outsider.get("channel_ssh")({ action: "grant" })), /not allowed in this channel/);
    // A place on the channel's list admits nobody who is not an approved user.
    await saveChannelMeta(entry.slug, { ...original, access: "none", allowedUsers: [OUTSIDER] });
    assert.match(reply(await outsider.get("add_credential")({ type: "ssh_key", public_key: ECDSA })), /Only a user allowed in this channel/);
    assert.match(reply(await outsider.get("channel_ssh")({ action: "grant" })), /not allowed in this channel/);
    // Once an admin approved them as a user, the locked channel that names them admits them.
    await setUser(OUTSIDER, { approved: true });
    assert.match(reply(await outsider.get("add_credential")({ type: "ssh_key", public_key: ECDSA })), /Registered your ECDSA key/);
    // They may ask; the grant itself waits for a manager.
    assert.match(reply(await outsider.get("channel_ssh")({ action: "grant" })), NEEDS_MANAGER);
    assert.ok(!((await getChannelMeta(entry.slug)).sshUsers || []).includes(OUTSIDER));
    assert.match(reply(await approvedToolsFor(OUTSIDER).get("channel_ssh")({ action: "grant" })), /may now SSH/);
    assert.ok((await getChannelMeta(entry.slug)).sshUsers.includes(OUTSIDER));
    // An approval clicked for someone who has since lost access applies nothing.
    await saveChannelMeta(entry.slug, { ...(await getChannelMeta(entry.slug)), allowedUsers: [], sshUsers: [] });
    assert.match(reply(await outsider.get("channel_ssh")({ action: "grant" })), /not allowed in this channel/);
    assert.match(reply(await approvedToolsFor(OUTSIDER).get("channel_ssh")({ action: "grant" })), /not allowed in this channel/);
    assert.ok(!((await getChannelMeta(entry.slug)).sshUsers || []).includes(OUTSIDER));
    const tools = new Map();
    register({ registerTool: (name, _def, handler) => tools.set(name, handler) }, {
      ...ctxFromClaims({ channelId: CHANNEL_ID, slug: entry.slug, authorId: DEV, principalTrusted: false }),
      requireManage: async () => false,
    });
    assert.match(reply(await tools.get("channel_ssh")({ action: "grant", user: DEV })), /Only this channel's managers/);
    assert.match(reply(await tools.get("add_credential")({ type: "ssh_key", public_key: ECDSA })), /Only a user allowed/);
    await access.removeSshKey(OUTSIDER, ECDSA_FP);
  } finally {
    await setUser(OUTSIDER, { approved: false });
    await saveChannelMeta(entry.slug, original);
  }
});

test("tools: the block on Admin + containerFullAccessHome is spelled out on grant and on show", async () => {
  const settingsMod = await import("../src/config/settings.js");
  const original = settingsMod.getContainerRuntime;
  await saveChannelMeta(entry.slug, { ...(await getChannelMeta(entry.slug)), adminMode: true });
  const { sshBlockedByHomeGrant } = access;
  assert.equal(sshBlockedByHomeGrant(await getChannelMeta(entry.slug), { fullAccessHome: true }), true);
  assert.equal(sshBlockedByHomeGrant(await getChannelMeta(entry.slug), original()), original().fullAccessHome === true);
  await saveChannelMeta(entry.slug, { ...(await getChannelMeta(entry.slug)), adminMode: false });
});


test("show SSH access explains the requester's current-role history scope", async () => {
  const admin = reply(await toolsFor(ADMIN).get("channel_ssh")({ action: "show" }));
  const member = reply(await toolsFor(DEV).get("channel_ssh")({ action: "show" }));
  assert.match(admin, /Your SSH credential\/runtime scope: \*\*admin\*\*/);
  assert.match(member, /Your SSH credential\/runtime scope: \*\*project\*\*/);
  for (const shown of [admin, member]) {
    assert.match(shown, /conversation files/);
    assert.match(shown, /an added license keeps its sessions in each runtime's own HOME/);
    assert.match(shown, /role change requires reconnecting/);
  }
});

// The listing names people by display name, so an agent asked to "revoke Apps' access" passes
// `user: "Apps"`. That string is a name, not an account id: it is resolved against the people who
// hold access here, and a name that resolves to nobody is never answered "has no SSH access".
const TWIN_A = "U_SSH_TWIN_A";
const TWIN_B = "W_SSH_TWIN_B";
await setUser(TWIN_A, { name: "Twin", isAdmin: false, approved: true });
await setUser(TWIN_B, { name: "twin", isAdmin: false, approved: true });
const HOLDERS = [DEV, TWIN_A, TWIN_B];
const sshUsersNow = async () => (await getChannelMeta(entry.slug)).sshUsers || [];
async function withHolders(holders, body) {
  const original = await getChannelMeta(entry.slug);
  try {
    await saveChannelMeta(entry.slug, { ...original, sshUsers: holders });
    await body(() => saveChannelMeta(entry.slug, { ...original, sshUsers: holders }));
  } finally {
    await saveChannelMeta(entry.slug, original);
  }
}

test("tools: show gives the id beside each display name", async () => {
  await withHolders(HOLDERS, async () => {
    const shown = reply(await toolsFor(ADMIN).get("channel_ssh")({ action: "show" }));
    assert.match(shown, new RegExp(`Granted: @Apps \\(\`${DEV}\`\\)`));
    assert.match(shown, new RegExp(`@Twin \\(\`${TWIN_A}\`\\)`));
  });
});

test("tools: revoke by a display name with one holder of it revokes that person and names them with their id", async () => {
  const admin = toolsFor(ADMIN).get("channel_ssh");
  await withHolders(HOLDERS, async (reset) => {
    for (const user of ["Apps", "@Apps", "apps", " @APPS "]) {
      await reset();
      const revoked = reply(await admin({ action: "revoke", user }));
      assert.match(revoked, /revoked here/, user);
      assert.match(revoked, new RegExp(`@Apps \\(\`${DEV}\`\\)`), user);
      assert.deepEqual(await sshUsersNow(), [TWIN_A, TWIN_B], user);
      await reset();
    }
  });
});

test("tools: revoke by a name no holder has is refused without claiming the person has no access, and changes nothing", async () => {
  const admin = toolsFor(ADMIN).get("channel_ssh");
  await withHolders(HOLDERS, async () => {
    for (const user of ["Ghost", "@Ghost", "Somebody Else"]) {
      const answer = reply(await admin({ action: "revoke", user }));
      assert.doesNotMatch(answer, /has no SSH access/, user);
      assert.match(answer, /No person with SSH access here is called/, user);
      assert.match(answer, new RegExp(`@Apps \\(\`${DEV}\`\\)`), "who does hold access is listed with ids");
      assert.match(answer, /user id or @mention/);
      assert.deepEqual(await sshUsersNow(), HOLDERS, `nothing changes for ${user}`);
    }
    // A non-manager naming someone else is refused as before and learns nothing about who holds access.
    const memberAnswer = reply(await toolsFor(DEV).get("channel_ssh")({ action: "revoke", user: "Ghost" }));
    assert.match(memberAnswer, /Only this channel's managers/);
    assert.deepEqual(await sshUsersNow(), HOLDERS);
  });
});

test("tools: revoke by a display name two holders share is refused and lists both ids", async () => {
  await withHolders(HOLDERS, async () => {
    const ambiguous = reply(await toolsFor(ADMIN).get("channel_ssh")({ action: "revoke", user: "@twin" }));
    assert.match(ambiguous, /Several people/);
    assert.ok(ambiguous.includes(TWIN_A) && ambiguous.includes(TWIN_B), ambiguous);
    assert.doesNotMatch(ambiguous, /revoked here/);
    assert.deepEqual(await sshUsersNow(), HOLDERS);
  });
});

test("tools: revoke by id and by mention is unchanged", async () => {
  const admin = toolsFor(ADMIN).get("channel_ssh");
  await withHolders(HOLDERS, async () => {
    assert.match(reply(await admin({ action: "revoke", user: TWIN_A })), /revoked here/);
    assert.match(reply(await admin({ action: "revoke", user: `<@${TWIN_B}|twin>` })), /revoked here/);
    assert.deepEqual(await sshUsersNow(), [DEV]);
    assert.match(reply(await admin({ action: "revoke", user: TWIN_A })), /has no SSH access here/, "a known account's id that holds no access is answered as before");
  });
});

test("tools: grant never takes an unknown value or a display name as an id: refused, and nothing is stored", async () => {
  const admin = toolsFor(ADMIN).get("channel_ssh");
  await withHolders([TWIN_A], async () => {
    for (const user of ["Ghost", "@Ghost", "Apps"]) {
      const answer = reply(await admin({ action: "grant", user }));
      assert.match(answer, /user id or @mention/, user);
      assert.doesNotMatch(answer, /not an approved user|may now SSH/, user);
      assert.deepEqual(await sshUsersNow(), [TWIN_A], `nothing stored for ${user}`);
    }
  });
});
