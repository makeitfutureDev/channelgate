// The container state machine, the mount contract, and the boot reconcile.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createFakeCli, inspectLine } from "./container-fake-cli.js";
import { ensureTestEnv, tempDir } from "./helpers.js";

process.env.CG_WORKSPACE_DIR ||= tempDir("cg-ws-");
ensureTestEnv();

const { createContainerCli } = await import("../src/runtimes/container/cli.js");
const { createContainerImage } = await import("../src/runtimes/container/image.js");
const { createContainerLifecycle, containerFingerprint, containerMountFingerprint, isContainerGoneError, parseStartedAt, parseInspectLine, buildCreateArgs, operatorHomeDir, operatorHomeGranted, MASK_TMPFS_OPTIONS, OPERATOR_HOME_MASKS, SOCKET_MOUNT_TARGET } = await import("../src/runtimes/container/lifecycle.js");
const { createContainerReaper } = await import("../src/runtimes/container/reaper.js");
const { currentInstallId } = await import("../src/runtimes/container/names.js");
const { resolveRuntime } = await import("../src/runtimes/resolve.js");
const { configDir, gatewayRoot, runtimeSocketDir, cleanWorkspaceFolder, codexEngineHome } = await import("../src/config/paths.js");
const { CODEX_CONTAINER_AUTH_FILE } = await import("../src/runtimes/container/credentials.js");
const { agentSshDir, ensureAgentSshIdentity } = await import("../src/config/agent-ssh.js");

const SETTINGS = {
  enabled: true, defaultBackend: "container", cli: "auto", image: "channelgate/runtime:latest",
  idleMinutes: 10, maxRunning: 8, pidsLimit: 1024, memory: "", cpus: "", hasClaudeOauthToken: true,
};

function target(slug, overrides = {}) {
  return resolveRuntime(slug, { platform: "slack", channelId: "C1", runtime: "container", ...overrides }, { isAdminAuthor: true, settings: SETTINGS });
}

// A fake CLI that always resolves the image and answers `inspect` from a mutable state object.
// `lifecycleOpts` reaches createContainerLifecycle so a test can drive the rebuild wait on a fake
// clock (`now` + `sleep`) instead of real timers.
function harness({ state = { exists: false }, kind = "podman", rootless = true, extraRoutes = [], lifecycleOpts = {} } = {}) {
  const fake = createFakeCli({
    kind, rootless,
    routes: [
      ...extraRoutes,
      { match: a => a[1] === "run" && a.some(arg => arg.endsWith(":/shared")), result: a => {
        const root = a.find(arg => arg.endsWith(":/shared")).slice(0, -":/shared".length);
        mkdirSync(path.join(root, "claude-projects"), { recursive: true });
        mkdirSync(path.join(root, "codex-sessions/.cg-archive"), { recursive: true });
        mkdirSync(path.join(root, ".archive-ready-v2"));
        return { code: 0 };
      } },
      { match: (a) => a[1] === "image" && a[2] === "inspect", result: { code: 0, stdout: "sha256:img|1.0.0" } },
      {
        match: (a) => a[1] === "inspect",
        result: () => (state.exists
          ? { code: 0, stdout: inspectLine({ ...state, install: state.install ?? currentInstallId() }) }
          : { code: 125, stderr: "Error: no such container" }),
      },
    ],
  });
  const logs = [];
  const cli = createContainerCli({ exec: fake.exec, log: (m) => logs.push(m) });
  const image = createContainerImage({ cli });
  const reaper = createContainerReaper({ log: (m) => logs.push(m) });
  const lifecycle = createContainerLifecycle({ cli, image, reaper, log: (m) => logs.push(m), ...lifecycleOpts });
  return { fake, cli, image, reaper, lifecycle, logs, state };
}

// Bring a container up once so the target carries the fingerprints the daemon would have stamped,
// then make the fake `inspect` report them back. Everything after this point is a REAL mismatch.
async function warmed(h, t, { fingerprint = null, mountFingerprint = null } = {}) {
  h.state.fingerprint = "";
  h.state.mountFingerprint = "";
  await h.lifecycle.ensureUp(t, {});
  h.state.fingerprint = fingerprint ?? t.container.fingerprint;
  h.state.mountFingerprint = mountFingerprint ?? t.container.mountFingerprint;
  h.fake.reset();
  return t;
}

test("mounts: only the shared SSH identity subtree is mounted from config, read-only", () => {
  const t = target("mounts-chan");
  const allowedUnderRoot = new Set([cleanWorkspaceFolder("mounts-chan", "slack"), runtimeSocketDir(), agentSshDir()]);
  const kinds = t.container.mounts.map((m) => m.kind);
  assert.deepEqual(kinds, ["workdir", "clean", "artifacts", "tmp", "var-tmp", "codex-socket", "home", "agent-ssh", "history-claude-projects", "history-codex-sessions", "socket", "codex-auth"]);

  for (const mount of t.container.mounts) {
    if (mount.type === "volume" || mount.type === "tmpfs") continue;
    assert.ok(path.isAbsolute(mount.source), `${mount.kind} mount source must be absolute`);
    if (mount.kind === "agent-ssh") {
      assert.deepEqual(mount, { kind: "agent-ssh", type: "bind", source: agentSshDir(), target: "/home/agent/.ssh/channelgate", mode: "ro" });
    } else {
      assert.ok(!mount.source.startsWith(`${configDir()}${path.sep}`) && mount.source !== configDir(), `${mount.kind} must never mount config/`);
    }
    const underRoot = mount.source === gatewayRoot() || mount.source.startsWith(`${gatewayRoot()}${path.sep}`);
    if (!underRoot) continue;
    assert.ok(
      allowedUnderRoot.has(mount.source) || mount.kind === "codex-auth",
      `${mount.kind} (${mount.source}) is under the gateway root and is not one of the three allowances`,
    );
  }
  // Never the gateway root itself, the database, the metadata folder or the daemon checkout.
  const sources = t.container.mounts.map((m) => m.source);
  assert.ok(!sources.includes(gatewayRoot()));
  assert.ok(!sources.some((s) => s.endsWith("gateway.db")));
  assert.ok(!sources.some((s) => s.includes(`${path.sep}channels${path.sep}`)));
  // The socket dir is read-only; the Codex credential is the single FILE mount.
  const socket = t.container.mounts.find((m) => m.kind === "socket");
  assert.equal(socket.mode, "ro");
  assert.equal(socket.target, SOCKET_MOUNT_TARGET);
  const codex = t.container.mounts.find((m) => m.kind === "codex-auth");
  assert.equal(codex.type, "bind-file");
  assert.equal(codex.target, CODEX_CONTAINER_AUTH_FILE);
  assert.equal(codex.source, path.join(codexEngineHome(), "auth.json"));
  // Identical absolute paths on both sides is load-bearing.
  for (const kind of ["workdir", "clean", "artifacts"]) {
    const mount = t.container.mounts.find((m) => m.kind === kind);
    assert.equal(mount.source, mount.target);
  }
});

test("the same read-only keypair is prepared for different channels, platforms and author scopes", async () => {
  const identity = ensureAgentSshIdentity();
  const homes = new Set();
  for (const [platform, runtimeScope] of [["slack", "project"], ["slack", "admin"], ["googlechat", "project"], ["msteams", "project"]]) {
    const t = resolveRuntime(`ssh-${platform}-${runtimeScope}`, {
      platform, channelId: `C_SHARED_${platform}`, adminMode: runtimeScope === "admin", cleanMode: true,
    }, { isAdminAuthor: runtimeScope === "admin", settings: SETTINGS });
    const h = harness();
    await h.lifecycle.ensureUp(t);
    const mount = t.container.mounts.find((m) => m.kind === "agent-ssh");
    assert.equal(mount.source, identity.dir);
    assert.equal(mount.target, "/home/agent/.ssh/channelgate");
    assert.equal(mount.mode, "ro");
    assert.ok(h.fake.last("run").includes(`${identity.dir}:/home/agent/.ssh/channelgate:ro`));
    assert.equal(ensureAgentSshIdentity().fingerprint, identity.fingerprint, "container preparation never changes identity");
    homes.add(t.container.homeVolume);
    h.reaper.stopTimer();
  }
  assert.equal(homes.size, 4, "only the SSH key is shared, not the channel HOME volumes");
  const t = target("ssh-old-mount");
  const old = { ...t, container: { ...t.container, mounts: t.container.mounts.filter((m) => m.kind !== "agent-ssh") } };
  assert.notEqual(containerMountFingerprint(t), containerMountFingerprint(old), "an old container must be recreated to gain the mount");
});

// The operator-home grant: a Full-access (adminMode) channel, while the gateway-wide switch is
// on, gets the daemon user's whole home read-write at its identical path — with the container
// engine's own storage masked out — and NOTHING else changes for any other channel.
test("operator home: granted only to adminMode channels while the gateway switch is on", () => {
  const home = operatorHomeDir();
  const on = { ...SETTINGS, fullAccessHome: true };
  const admin = resolveRuntime("home-admin", { platform: "slack", channelId: "C2", adminMode: true }, { isAdminAuthor: true, settings: on });
  assert.equal(operatorHomeGranted(admin), true);
  const kinds = admin.container.mounts.map((m) => m.kind);
  // The credential-store masks after the storage one depend on what exists inside the real home
  // (test/operator-home-credential-masks.test.js pins them); everything after the grant is a mask.
  const grantAt = kinds.indexOf("operator-home");
  assert.deepEqual(kinds.slice(0, grantAt + 2), ["workdir", "clean", "artifacts", "tmp", "var-tmp", "codex-socket", "home", "agent-ssh", "history-claude-projects", "history-codex-sessions", "socket", "codex-auth", "operator-home", "mask"]);
  assert.ok(kinds.slice(grantAt + 1).every((kind) => kind === "mask"));
  const grant = admin.container.mounts.find((m) => m.kind === "operator-home");
  assert.equal(grant.type, "bind");
  assert.equal(grant.mode, "rw");
  assert.equal(grant.source, home, "the grant is the daemon user's own home and nothing else");
  assert.equal(grant.target, home, "identical path on both sides is load-bearing");
  // The container engine's storage is masked so a write cannot corrupt a running container's layers.
  const masks = admin.container.mounts.filter((m) => m.kind === "mask");
  assert.deepEqual(masks.slice(0, OPERATOR_HOME_MASKS.length).map((m) => m.target), OPERATOR_HOME_MASKS.map((rel) => path.join(home, rel)));
  assert.ok(masks.slice(0, OPERATOR_HOME_MASKS.length).every((m) => m.type === "tmpfs"));
  assert.ok(OPERATOR_HOME_MASKS.includes(path.join(".local", "share", "containers")));

  // The switch alone grants nothing to a non-admin channel; admin mode alone grants nothing
  // while the switch is off (the product default).
  const worker = resolveRuntime("home-worker", { platform: "slack", channelId: "C3", allowBash: true }, { isAdminAuthor: true, settings: on });
  assert.equal(operatorHomeGranted(worker), false);
  assert.ok(!worker.container.mounts.some((m) => m.kind === "operator-home" || m.kind === "mask"));
  const adminOff = resolveRuntime("home-admin-off", { platform: "slack", channelId: "C4", adminMode: true }, { isAdminAuthor: true, settings: SETTINGS });
  assert.equal(operatorHomeGranted(adminOff), false);
  assert.ok(!adminOff.container.mounts.some((m) => m.kind === "operator-home" || m.kind === "mask"));
  // A truthy non-boolean never counts as "on": the setting is a boolean or nothing.
  const adminStr = resolveRuntime("home-admin-str", { platform: "slack", channelId: "C5", adminMode: true }, { isAdminAuthor: true, settings: { ...SETTINGS, fullAccessHome: "yes" } });
  assert.equal(operatorHomeGranted(adminStr), false);
});

test("operator home: the grant is a create-time input — toggling it retires the container", () => {
  const off = resolveRuntime("home-fp", { platform: "slack", channelId: "C6", adminMode: true }, { isAdminAuthor: true, settings: SETTINGS });
  off.container.imageId = "sha256:one";
  const on = resolveRuntime("home-fp", { platform: "slack", channelId: "C6", adminMode: true }, { isAdminAuthor: true, settings: { ...SETTINGS, fullAccessHome: true } });
  on.container.imageId = "sha256:one";
  assert.notEqual(containerFingerprint(on), containerFingerprint(off), "the home mount must move the fingerprint");
  // Flipping the channel out of Full access retires it the same way.
  const demoted = resolveRuntime("home-fp", { platform: "slack", channelId: "C6", allowBash: true }, { isAdminAuthor: true, settings: { ...SETTINGS, fullAccessHome: true } });
  demoted.container.imageId = "sha256:one";
  assert.equal(containerFingerprint(demoted), containerFingerprint(off));
});

test("operator home: the create argv binds the home read-write and masks the storage dir with a tmpfs", () => {
  const home = operatorHomeDir();
  const t = resolveRuntime("home-argv", { platform: "slack", channelId: "C7", adminMode: true }, { isAdminAuthor: true, settings: { ...SETTINGS, fullAccessHome: true } });
  const caps = { uidStrategy: "keep-id", supportsInit: true };
  const args = buildCreateArgs(t, caps, { fingerprint: "c1-test" });
  const volumes = [];
  const tmpfs = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-v") volumes.push(args[i + 1]);
    if (args[i] === "--tmpfs") tmpfs.push(args[i + 1]);
  }
  assert.ok(volumes.includes(`${home}:${home}`), "the home rides as a plain read-write bind");
  assert.ok(!volumes.some((v) => v.startsWith(`${home}:${home}:ro`)));
  for (const rel of OPERATOR_HOME_MASKS) {
    const masked = path.join(home, rel);
    assert.ok(tmpfs.includes(`${masked}:${MASK_TMPFS_OPTIONS}`), `${masked} is masked with a tmpfs`);
    // podman's --tmpfs default (tmpcopyup) copies the destination's contents into the tmpfs — for
    // the container store that is gigabytes into a 1 MB tmpfs and the create fails. Proven live.
    assert.match(MASK_TMPFS_OPTIONS, /(^|,)notmpcopyup(,|$)/);
    assert.ok(!volumes.some((v) => v.startsWith(`${masked}:`)), "a mask is never a bind");
  }
  // Without the grant, no tmpfs but /run and no home bind at all.
  const plain = buildCreateArgs(resolveRuntime("home-argv-off", { platform: "slack", channelId: "C8", adminMode: true }, { isAdminAuthor: true, settings: SETTINGS }), caps, { fingerprint: "c1-test" });
  const plainTmpfs = plain.filter((a, i) => plain[i - 1] === "--tmpfs" && !a.startsWith("/tmp/codex-daemon-"));
  assert.deepEqual(plainTmpfs, ["/run:rw,noexec,size=64m"]);
  assert.ok(!plain.some((a, i) => plain[i - 1] === "-v" && a === `${home}:${home}`));
});

test("fingerprint: create-time config only — the image id moves it, a per-exec change does not", () => {
  const a = target("fp-chan");
  a.container.imageId = "sha256:one";
  const first = containerFingerprint(a);
  assert.match(first, /^c1-[0-9a-f]{32}$/);
  assert.equal(containerFingerprint(a), first);

  const b = target("fp-chan");
  b.container.imageId = "sha256:two";
  assert.notEqual(containerFingerprint(b), first, "a new image id must retire the container");

  const c = target("fp-chan");
  c.container.imageId = "sha256:one";
  c.meta = { ...c.meta, someRuntimeThing: "changed" };
  assert.equal(containerFingerprint(c), first, "per-exec inputs are not part of the fingerprint");

  // Every proxy-mode container is created with `--network none`, so the channel's "Allow network"
  // switch is not a create-time input: flipping it must NOT retire the container — it is the egress
  // proxy's per-request policy, live on the next connection.
  const off = target("fp-chan", { allowNetwork: false });
  off.container.imageId = "sha256:one";
  assert.equal(off.container.network, "none");
  assert.equal(containerFingerprint(off), first, "the network switch does not move the fingerprint");

  // The raw-socket escape IS create-time: it changes the container's network mode.
  const raw = target("fp-chan", { rawNetwork: true });
  raw.container.imageId = "sha256:one";
  assert.equal(raw.container.network, "bridge");
  assert.notEqual(containerFingerprint(raw), first, "granting raw sockets recreates the container on the bridge");
  // …and never deferred: the network mode is in the MOUNT fingerprint too, so clearing rawNetwork
  // cannot leave a bridged container serving turns that are reported as proxy-enforced.
  assert.notEqual(containerMountFingerprint(raw), containerMountFingerprint(off));
});

test("mount fingerprint: the paths a container can SEE, and nothing about how it behaves", () => {
  const a = target("mfp-chan");
  a.container.imageId = "sha256:one";
  const base = containerMountFingerprint(a);
  assert.match(base, /^m1-[0-9a-f]{32}$/);

  // A new image retires the container (full fingerprint) but changes nothing it can see.
  const newImage = target("mfp-chan");
  newImage.container.imageId = "sha256:two";
  assert.notEqual(containerFingerprint(newImage), containerFingerprint(a));
  assert.equal(containerMountFingerprint(newImage), base, "a rebuilt image does not move the mount fingerprint");

  // The work folder moving is exactly the case that must NOT be deferred.
  const moved = target("mfp-chan");
  moved.container.imageId = "sha256:one";
  moved.workDir = `${moved.workDir}/sub`;
  moved.container.mounts = moved.container.mounts.map((m) => (m.kind === "workdir" ? { ...m, source: moved.workDir, target: moved.workDir } : m));
  assert.notEqual(containerMountFingerprint(moved), base, "a moved work folder moves the mount fingerprint");

  // So does the operator-home grant, which is a whole extra bind plus its mask.
  const granted = resolveRuntime("mfp-home", { platform: "slack", channelId: "C9", adminMode: true }, { isAdminAuthor: true, settings: { ...SETTINGS, fullAccessHome: true } });
  const plain = resolveRuntime("mfp-home", { platform: "slack", channelId: "C9", adminMode: true }, { isAdminAuthor: true, settings: SETTINGS });
  assert.notEqual(containerMountFingerprint(granted), containerMountFingerprint(plain));
});

test("state machine: missing → create+start, and the artifact dir is prepared 0700 first", async () => {
  const h = harness();
  const t = target("sm-missing");
  const result = await h.lifecycle.ensureUp(t, {});
  assert.deepEqual({ created: result.created, started: result.started }, { created: true, started: true });
  const run = h.fake.last("run");
  assert.ok(run, "a missing container must be created");
  assert.equal(run[2], "-d");
  assert.ok(run.includes(t.container.name));
  assert.ok(run.includes(`cg.fingerprint=${t.container.fingerprint}`));
  assert.ok(existsSync(t.artifactDir), "the artifact dir is created before the mount");
  assert.equal(h.reaper.snapshot()[0].running, true);
});

// After a hand `git pull` and a restart without `npm run build:image`, the built image's bundle
// label names the old staged helpers. Existing channels must keep answering on that image until
// an update rebuilds it: a stale image is flagged, never refused.
test("state machine: an image whose bundle label is stale still creates and starts the container", async () => {
  const { expectedImageBuild } = await import("../src/runtimes/container/image.js");
  const desired = expectedImageBuild();
  const staleBundle = "f".repeat(desired.bundleDigest.length);
  assert.notEqual(staleBundle, desired.bundleDigest);
  const h = harness({ extraRoutes: [{ match: (a) => a[1] === "image" && a[2] === "inspect",
    result: { code: 0, stdout: `sha256:oldimg|${desired.version}|${desired.digest}|${JSON.stringify(desired.toolchain)}|${staleBundle}` } }] });
  const t = target("sm-stale-image");
  const result = await h.lifecycle.ensureUp(t, {});
  assert.deepEqual({ created: result.created, started: result.started }, { created: true, started: true });
  const info = h.image.peek();
  assert.equal(info.present, true);
  assert.equal(info.needsRebuild, true, "the image is known to be stale");
  const run = h.fake.last("run");
  assert.ok(run, "the container is created anyway");
  assert.ok(run.includes(SETTINGS.image), "from the image that is there");
  assert.ok(run.includes(`cg.fingerprint=${t.container.fingerprint}`));
  assert.equal(h.reaper.snapshot()[0].running, true);
});

test("state machine: exited → start (no recreate), and a lost lease is announced", async () => {
  const h = harness({ state: { exists: true, status: "exited", name: "x" } });
  const t = target("sm-exited");
  // Fingerprint has to match or the exited container would be recreated instead of started.
  h.state.fingerprint = "";
  await h.lifecycle.ensureUp(t, {});
  h.state.fingerprint = t.container.fingerprint;
  h.fake.reset();

  const announced = [];
  const lease = h.reaper.acquireLease(t, { kind: "job", id: "j1" });
  const result = await h.lifecycle.ensureUp(t, { announce: (m) => announced.push(m) });
  lease.release();
  assert.deepEqual({ created: result.created, started: result.started }, { created: false, started: true });
  assert.deepEqual(h.fake.last("start"), ["podman", "start", t.container.name]);
  assert.equal(h.fake.find("run").filter((argv) => argv[2] === "-d").length, 0, "an exited container is started, never recreated");
  assert.ok(announced.some((m) => /background processes from the previous session were lost/i.test(m)));
});

test("state machine: running with a matching fingerprint is reused as-is", async () => {
  const h = harness({ state: { exists: true, status: "running" } });
  const t = target("sm-running");
  h.state.fingerprint = "";
  await h.lifecycle.ensureUp(t, {});
  h.state.fingerprint = t.container.fingerprint;
  h.fake.reset();
  const result = await h.lifecycle.ensureUp(t, {});
  assert.deepEqual({ created: result.created, started: result.started }, { created: false, started: false });
  assert.equal(h.fake.find("run").filter((argv) => argv[2] === "-d").length, 0);
  assert.equal(h.fake.last("start"), null);
  assert.equal(h.fake.last("rm"), null);
});

const SCOPE_UNIT = `libpod-${"a".repeat(64)}.scope`;
const SCOPE_CONFLICT = `Error: OCI runtime error: unable to apply cgroup configuration: unable to start unit "${SCOPE_UNIT}" (properties [{Name:Description Value:"container"}]): Unit ${SCOPE_UNIT} was already loaded or has a fragment file.`;

test("exited container retries a transient rootless Podman systemd scope conflict without recreation", async () => {
  const delays = [];
  const h = harness({ state: { exists: true, status: "exited" }, lifecycleOpts: { sleep: async (ms) => delays.push(ms) } });
  const t = await warmed(h, target("scope-recovery"));
  h.fake.addRoute({ match: (a) => a[1] === "start", once: true, result: { code: 125, stderr: SCOPE_CONFLICT } });
  const result = await h.lifecycle.ensureUp(t);
  assert.deepEqual({ created: result.created, started: result.started }, { created: false, started: true });
  assert.equal(h.fake.find("start").length, 2);
  assert.deepEqual(delays, [1_000]);
  assert.equal(h.fake.find("rm").length + h.fake.find("run").filter((a) => a[2] === "-d").length + h.fake.find("volume").length + h.fake.find("stop").length, 0);
  assert.ok(h.logs.some((line) => line.includes("retrying start (1/2)")));
});

test("systemd scope retries are bounded and preserve the final CLI error", async () => {
  const delays = [];
  const h = harness({ state: { exists: true, status: "exited" }, lifecycleOpts: { sleep: async (ms) => delays.push(ms) } });
  const t = await warmed(h, target("scope-exhausted"));
  h.reaper.markStopped(t.container.name);
  let attempts = 0;
  h.fake.addRoute({ match: (a) => a[1] === "start", result: () => ({ code: 125, stderr: `${SCOPE_CONFLICT} attempt=${++attempts}` }) });
  await assert.rejects(h.lifecycle.ensureUp(t), /could not start container .*attempt=3$/);
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [1_000, 2_000]);
  assert.equal(h.reaper.snapshot().some((entry) => entry.running), false);
  assert.equal(h.fake.find("rm").length + h.fake.find("run").filter((a) => a[2] === "-d").length + h.fake.find("volume").length, 0);
});

test("scope retry recovers on its final permitted attempt", async () => {
  const delays = [];
  const h = harness({ state: { exists: true, status: "exited" }, lifecycleOpts: { sleep: async (ms) => delays.push(ms) } });
  const t = await warmed(h, target("scope-last-attempt"));
  let attempts = 0;
  h.fake.addRoute({ match: (a) => a[1] === "start", result: () => (++attempts < 3 ? { code: 125, stderr: SCOPE_CONFLICT } : { code: 0 }) });
  assert.equal((await h.lifecycle.ensureUp(t)).started, true);
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [1_000, 2_000]);
});

test("unrelated startup failures and non-Podman runtimes fail immediately", async () => {
  for (const [kind, stderr, rootless = true] of [
    ["podman", "Error: permission denied"],
    ["podman", "Error: cgroup controllers not delegated"],
    ["podman", SCOPE_CONFLICT.replaceAll(SCOPE_UNIT, "unrelated.scope")],
    ["podman", SCOPE_CONFLICT.replace(`Unit ${SCOPE_UNIT}`, `Unit libpod-${"b".repeat(64)}.scope`)],
    ["docker", SCOPE_CONFLICT],
    ["podman", SCOPE_CONFLICT, false],
  ]) {
    const delays = [];
    const h = harness({ kind, rootless, state: { exists: true, status: "exited" }, lifecycleOpts: { sleep: async (ms) => delays.push(ms) } });
    const t = await warmed(h, target(`scope-unrelated-${kind}`));
    h.fake.addRoute({ match: (a) => a[1] === "start", result: { code: 125, stderr } });
    await assert.rejects(h.lifecycle.ensureUp(t), (error) => error.message.endsWith(stderr));
    assert.equal(h.fake.find("start").length, 1);
    assert.deepEqual(delays, []);
  }
});

test("Stop interrupts scope retry delay and releases the container mutex", async () => {
  let enteredSleep;
  const sleeping = new Promise((resolve) => { enteredSleep = resolve; });
  const h = harness({ state: { exists: true, status: "exited" }, lifecycleOpts: { sleep: () => { enteredSleep(); return new Promise(() => {}); } } });
  const t = await warmed(h, target("scope-stop"));
  h.fake.addRoute({ match: (a) => a[1] === "start", once: true, result: { code: 125, stderr: SCOPE_CONFLICT } });
  const controller = new AbortController();
  const pending = h.lifecycle.ensureUp(t, { signal: controller.signal });
  const rejected = assert.rejects(pending, { name: "AbortError", details: { explicitStop: true } });
  await sleeping;
  controller.abort();
  await rejected;
  assert.equal(h.fake.find("start").length, 1, "Stop must prevent a retry");
  assert.equal((await h.lifecycle.ensureUp(t)).started, true, "a later turn can acquire the same mutex");
});

test("Stop during a failed CLI start prevents the retry delay", async () => {
  const controller = new AbortController();
  const h = harness({ state: { exists: true, status: "exited" }, lifecycleOpts: { sleep: async () => assert.fail("cancelled start must not wait") } });
  const t = await warmed(h, target("scope-stop-start"));
  h.fake.addRoute({ match: (a) => a[1] === "start", result: () => { controller.abort(); return { code: 125, stderr: SCOPE_CONFLICT }; } });
  await assert.rejects(h.lifecycle.ensureUp(t, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(h.fake.find("start").length, 1);
});

test("concurrent turns share one scope retry sequence under the container mutex", async () => {
  let enteredSleep;
  let finishSleep;
  const sleeping = new Promise((resolve) => { enteredSleep = resolve; });
  const h = harness({ state: { exists: true, status: "exited" }, lifecycleOpts: { sleep: () => { enteredSleep(); return new Promise((resolve) => { finishSleep = resolve; }); } } });
  const t = await warmed(h, target("scope-concurrent"));
  let attempts = 0;
  h.fake.addRoute({ match: (a) => a[1] === "start", result: () => {
    if (++attempts === 1) return { code: 125, stderr: SCOPE_CONFLICT };
    h.state.status = "running";
    return { code: 0 };
  } });
  const first = h.lifecycle.ensureUp(t);
  await sleeping;
  const second = h.lifecycle.ensureUp(t);
  finishSleep();
  const results = await Promise.all([first, second]);
  assert.equal(attempts, 2);
  assert.deepEqual(results.map((result) => result.started), [true, false]);
});

test("Stop coinciding with successful start preserves running-container accounting", async () => {
  const controller = new AbortController();
  const h = harness({ state: { exists: true, status: "exited" } });
  const t = await warmed(h, target("scope-stop-success"));
  h.reaper.markStopped(t.container.name);
  h.fake.addRoute({ match: (a) => a[1] === "start", result: () => { controller.abort(); return { code: 0 }; } });
  await assert.rejects(h.lifecycle.ensureUp(t, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(h.fake.find("start").length, 1);
  assert.equal(h.reaper.snapshot().find((entry) => entry.name === t.container.name).running, true);
});

test("state machine: running with a stale fingerprint recreates when unleased", async () => {
  const h = harness({ state: { exists: true, status: "running", fingerprint: "c1-stale" } });
  const t = target("sm-stale");
  await h.lifecycle.ensureUp(t, {});
  assert.deepEqual(h.fake.last("rm"), ["podman", "rm", "-f", t.container.name]);
  assert.ok(h.fake.last("run"), "an unleased stale container is replaced");
  // The rebuild happens BEFORE anything could be exec'd into the old one.
  const rmAt = h.fake.calls.findIndex((c) => c.argv[1] === "rm");
  const createAt = h.fake.calls.findIndex((c) => c.argv[1] === "run" && c.argv[2] === "-d");
  assert.ok(rmAt >= 0 && createAt > rmAt, "the stale container is removed before the new one is created");
  // Both halves of the fingerprint are stamped, so the next run can tell WHICH one moved.
  assert.ok(h.fake.last("run").includes(`cg.fingerprint=${t.container.fingerprint}`));
  assert.ok(h.fake.last("run").includes(`cg.mounts=${t.container.mountFingerprint}`));
  assert.match(t.container.mountFingerprint, /^m1-[0-9a-f]{32}$/);
});

// The mount half of the fingerprint (2026-09-06). A channel's `workDir` was pointed at a subfolder,
// used, then restored to the default and the subfolder deleted. The warm container had been created
// with the subfolder bind-mounted as the workspace; the fingerprint mismatched, recreation was
// DEFERRED because the container looked busy, and three turns were exec'd into it — every one of
// them dying on `Append system prompt file not found: …/CLAUDE.md`. Two things were wrong: a
// mount-affecting mismatch must never be deferred, and the turn asking the question was counting
// its OWN lease as "a run is active inside".
test("mount mismatch + idle: rebuilt before the turn is exec'd, and the caller's own lease is not 'busy'", async () => {
  const h = harness({ state: { exists: true, status: "running" }, lifecycleOpts: { sleep: async () => { throw new Error("must not wait"); } } });
  const t = await warmed(h, target("sm-mount-idle"));

  // The workspace moved: same container, different mounts.
  h.state.fingerprint = "c1-old-workdir";
  h.state.mountFingerprint = "m1-old-workdir";
  // …and the turn asking holds the lease it took before ensureUp, exactly as run.js does.
  const own = h.reaper.acquireLease(t, { kind: "run", id: "r1" });
  await h.lifecycle.ensureUp(t, { lease: own });
  own.release();
  assert.deepEqual(h.fake.last("rm"), ["podman", "rm", "-f", t.container.name], "a turn's own lease never blocks the rebuild it is waiting for");
  assert.ok(h.fake.last("run"));
  assert.equal(t.container.recreatePending, false, "nothing is left pending once it is rebuilt");
});

test("mount mismatch + busy: waits for the runs inside, announces it, then rebuilds", async () => {
  let clock = 0;
  let onSleep = null;
  const h = harness({
    state: { exists: true, status: "running" },
    lifecycleOpts: {
      now: () => clock,
      sleep: async (ms) => { clock += ms; onSleep?.(); },
      recreateWaitMs: 10_000,
      recreatePollMs: 1_000,
    },
  });
  const t = await warmed(h, target("sm-mount-busy"));
  h.state.fingerprint = "c1-old-workdir";
  h.state.mountFingerprint = "m1-old-workdir";

  const job = h.reaper.acquireLease(t, { kind: "job", id: "j" });
  const own = h.reaper.acquireLease(t, { kind: "run", id: "r1" });
  let polls = 0;
  onSleep = () => { if (++polls === 3) job.release(); };

  const announced = [];
  await h.lifecycle.ensureUp(t, { lease: own, announce: (m) => announced.push(m) });
  own.release();
  assert.equal(polls, 3, "it polls until the other run is gone rather than giving up or barging in");
  assert.deepEqual(h.fake.last("rm"), ["podman", "rm", "-f", t.container.name]);
  assert.ok(h.fake.last("run"), "the rebuild happens as soon as the container goes idle");
  assert.ok(announced.some((m) => /rebuilt/.test(m) && /waiting/i.test(m)), `the wait is announced: ${announced.join(" | ")}`);
  assert.equal(announced.length, 1, "announced once, not once per poll");
});

test("shared history migration drains an active project writer without double-excluding its own lease", async () => {
  let polls = 0;
  let writer;
  const h = harness({ lifecycleOpts: {
    sleep: async () => {
      polls++;
      assert.equal(h.fake.find("run").some((argv) => argv.includes("--entrypoint")), false, "migration must not start while the old project writer is live");
      if (polls === 2) writer.release();
    },
  } });
  const t = resolveRuntime("history-project-writer", { platform: "slack", channelId: "C_HISTORY_WRITER" }, { settings: SETTINGS });
  writer = h.reaper.acquireLease(t, { kind: "job", id: "active-project-writer" });
  const own = h.reaper.acquireLease(t, { kind: "run", id: "history-preparation" });
  try {
    await h.lifecycle.ensureUp(t, { lease: own });
    assert.equal(polls, 2, "one writer must remain after excluding the preparatory lease once");
    assert.equal(h.fake.find("run").filter((argv) => argv.some(arg => arg.endsWith(":/home/agent:ro"))).length, 1);
  } finally { writer.release(); own.release(); }
});

test("mount rebuild waits past its notice interval then resumes automatically", async () => {
  let clock = 0;
  let job;
  const announced = [];
  const h = harness({ state: { exists: true, status: "running" }, lifecycleOpts: {
    now: () => clock, sleep: async (ms) => { clock += ms; if (clock >= 12_000) job.release(); },
    recreateWaitMs: 5_000, recreatePollMs: 1_000,
  } });
  const t = await warmed(h, target("sm-mount-long"));
  h.state.fingerprint = "old"; h.state.mountFingerprint = "old";
  job = h.reaper.acquireLease(t, { kind: "job", id: "j" });
  const own = h.reaper.acquireLease(t, { id: "r1" });
  const result = await h.lifecycle.ensureUp(t, { lease: own, announce: (m) => announced.push(m) });
  assert.equal(result.created, true);
  assert.equal(clock, 12_000);
  assert.equal(announced.filter((m) => /Still waiting/.test(m)).length, 2);
  assert.equal(h.reaper.leaseCount(t.container.name), 1, "rebuild retains the waiting turn's protection from idle eviction");
  own.release();
  assert.equal(h.reaper.leaseCount(t.container.name), 0);
});

test("Stop aborts a rebuild waiter without touching the occupied container", async () => {
  const controller = new AbortController();
  const h = harness({ state: { exists: true, status: "running" }, lifecycleOpts: {
    sleep: async () => { controller.abort(); },
  } });
  const t = await warmed(h, target("sm-mount-cancel"));
  h.state.fingerprint = "old"; h.state.mountFingerprint = "old";
  const job = h.reaper.acquireLease(t, { kind: "job", id: "j" });
  const own = h.reaper.acquireLease(t, { id: "r1" });
  await assert.rejects(h.lifecycle.ensureUp(t, { lease: own, signal: controller.signal }), { name: "AbortError" });
  assert.equal(h.fake.last("rm"), null);
  assert.equal(h.fake.find("run").filter((argv) => argv[2] === "-d").length, 0);
  assert.equal(h.reaper.leaseCount(t.container.name), 2);
  own.release(); job.release();
  await h.lifecycle.ensureUp(t, {});
  assert.ok(h.fake.last("run"), "cancellation releases the preparation lock");
});

test("concurrent preparatory leases do not deadlock a rebuild and queued preparation is cancellable", async () => {
  let releasePoll;
  let polled;
  const reachedPoll = new Promise((r) => { polled = r; });
  const h = harness({ state: { exists: true, status: "running" }, lifecycleOpts: {
    sleep: () => { polled(); return new Promise((r) => { releasePoll = r; }); },
  } });
  const t = await warmed(h, target("sm-mount-concurrent"));
  h.state.fingerprint = "old"; h.state.mountFingerprint = "old";
  const job = h.reaper.acquireLease(t, { kind: "job", id: "j" });
  const own = h.reaper.acquireLease(t, { id: "r1" });
  const first = h.lifecycle.ensureUp(t, { lease: own });
  await reachedPoll;
  const controller = new AbortController();
  const cancelledLease = h.reaper.acquireLease(t, { id: "cancelled" });
  const cancelled = h.lifecycle.ensureUp(t, { lease: cancelledLease, signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  cancelledLease.release();
  const secondLease = h.reaper.acquireLease(t, { id: "r2" });
  const second = h.lifecycle.ensureUp(t, { lease: secondLease });
  job.release(); releasePoll();
  await first;
  // Simulate the inspection of the newly-created container for the next waiter.
  h.state.fingerprint = t.container.fingerprint; h.state.mountFingerprint = t.container.mountFingerprint;
  own.release();
  await second;
  assert.equal(h.reaper.leaseCount(t.container.name), 1);
  secondLease.release();
});

test("image mismatch + busy: still deferred — the container can see everything it could before", async () => {
  const h = harness({ state: { exists: true, status: "running" }, lifecycleOpts: { sleep: async () => { throw new Error("must not wait"); } } });
  const t = await warmed(h, target("sm-image-busy"));
  // Only the image moved; every mount is exactly where it was.
  h.state.fingerprint = "c1-new-image";

  const job = h.reaper.acquireLease(t, { kind: "job", id: "j" });
  const own = h.reaper.acquireLease(t, { kind: "run", id: "r1" });
  await h.lifecycle.ensureUp(t, { lease: own });
  job.release();
  own.release();
  assert.equal(h.fake.last("rm"), null, "a leased container is never torn down mid-job for a new image");
  assert.equal(t.container.recreatePending, true);
  assert.ok(h.logs.some((m) => /recreating when it next goes idle/.test(m)));
});

test("state machine: a foreign container with our name is never touched, and a paused one fails closed", async () => {
  const foreign = harness({ state: { exists: true, status: "running", install: "beefcafe" } });
  await assert.rejects(foreign.lifecycle.ensureUp(target("sm-foreign"), {}), /does not belong to this ChannelGate install/);
  assert.equal(foreign.fake.last("rm"), null);

  const paused = harness({ state: { exists: true, status: "paused" } });
  await assert.rejects(paused.lifecycle.ensureUp(target("sm-paused"), {}), /is paused — the gateway will not use it/);
});

test("state machine: no CLI and no image both fail closed with the remedy", async () => {
  const noCli = harness({ extraRoutes: [{ match: (a) => a[1] === "info", result: { code: 127, stderr: "not found" } }] });
  await assert.rejects(noCli.lifecycle.ensureUp(target("sm-nocli"), {}), /no usable container CLI/);

  const noImage = harness({ extraRoutes: [{ match: (a) => a[1] === "image" && a[2] === "inspect", result: { code: 125, stderr: "image not known" } }] });
  await assert.rejects(noImage.lifecycle.ensureUp(target("sm-noimage"), {}), /is not built — run `npm run build:image`/);
});

test("out-of-band removal: an exec that finds no container re-runs ensureUp once and retries once", async () => {
  const state = { exists: true, status: "running" };
  const h = harness({ state });
  const t = target("oob-chan");
  state.fingerprint = "";
  await h.lifecycle.ensureUp(t, {});
  state.fingerprint = t.container.fingerprint;

  const { createContainerExec } = await import("../src/runtimes/container/exec.js");
  let attempt = 0;
  h.fake.addRoute({
    match: (a) => a[1] === "exec" && a.includes("cg-probe"),
    result: () => {
      attempt += 1;
      return attempt === 1
        ? { code: 125, stderr: 'Error: no container with name or ID "x" found: no such container' }
        : { code: 0, stdout: "" };
    },
  });
  const runner = createContainerExec({ cli: h.cli, lifecycle: h.lifecycle, reaper: h.reaper, log: (m) => h.logs.push(m) });
  const result = await runner.runExec(t, [t.container.name, "cg-probe", "run-1"], { timeoutMs: 1_000 });
  assert.equal(attempt, 2, "the exec is retried exactly once");
  assert.equal(result.code, 0);
  assert.ok(h.logs.some((m) => /vanished mid-run — recreating and retrying once/.test(m)));
});

test("boot reconcile: running containers of THIS install are swept for run/warm groups and registered idle", async () => {
  const ids = ["aaa", "bbb", "ccc"];
  const byId = {
    aaa: inspectLine({ name: "cg-a", status: "running", install: currentInstallId(), channel: "a" }),
    bbb: inspectLine({ name: "cg-b", status: "exited", install: currentInstallId(), channel: "b" }),
    ccc: inspectLine({ name: "cg-foreign", status: "running", install: "otherinst", channel: "c" }),
  };
  const fake = createFakeCli({
    kind: "podman",
    routes: [
      { match: (a) => a[1] === "ps", result: { code: 0, stdout: `${ids.join("\n")}\n` } },
      { match: (a) => a[1] === "inspect" && a.length > 5, result: (a) => ({ code: 0, stdout: a.slice(5).map((id) => byId[id]).filter(Boolean).join("\n") }) },
      { match: (a) => a[1] === "exec" && a.includes("cg-sweep"), result: { code: 0, stdout: "run-1\nwarm-2\n" } },
    ],
  });
  const logs = [];
  const cli = createContainerCli({ exec: fake.exec });
  const reaper = createContainerReaper({ log: (m) => logs.push(m) });
  const lifecycle = createContainerLifecycle({ cli, image: createContainerImage({ cli }), reaper, log: (m) => logs.push(m) });
  const result = await lifecycle.bootReconcile(SETTINGS);
  assert.deepEqual(result.running, ["cg-a"], "a foreign install's container is never touched");
  const ps = fake.last("ps");
  assert.ok(ps.includes(`label=cg.install=${currentInstallId()}`));
  const sweep = fake.last("exec");
  assert.deepEqual(sweep.slice(2), ["cg-a", "cg-sweep", "run", "warm"]);
  assert.deepEqual(result.swept, [{ name: "cg-a", ids: ["run-1", "warm-2"] }]);
  assert.equal(reaper.snapshot().find((e) => e.name === "cg-a").running, true);
});

test("boot reconcile: every Antigravity run home under both artifact roots goes first, with no container running", async () => {
  const roots = [tempDir("cg-boot-admin-"), tempDir("cg-boot-project-")];
  const homes = [path.join(roots[0], "slack", "chan-a", "agy", "home-turn1"), path.join(roots[1], "teams", "chan-b", "agy", "home-ssh1")];
  for (const home of homes) {
    mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "{}");
  }
  const kept = path.join(roots[0], "slack", "chan-a", "agy", "not-a-home");
  mkdirSync(kept, { recursive: true });
  const fake = createFakeCli({ kind: "podman", routes: [{ match: (a) => a[1] === "ps", result: { code: 0, stdout: "" } }] });
  const logs = [];
  const cli = createContainerCli({ exec: fake.exec });
  const reaper = createContainerReaper({ log: (m) => logs.push(m) });
  const lifecycle = createContainerLifecycle({ cli, image: createContainerImage({ cli }), reaper, log: (m) => logs.push(m) });
  const result = await lifecycle.bootReconcile(SETTINGS, { artifactRoots: roots });
  assert.deepEqual(result.running, []);
  for (const home of homes) assert.equal(existsSync(home), false, home);
  assert.equal(existsSync(kept), true, "only home-* entries are run homes");
  assert.ok(logs.some((m) => /removed 2 Antigravity run home\(s\) left by the previous daemon/.test(m)), logs.join("\n"));
});

test("boot reconcile: a container listed as running or stopping whose process is gone is removed, not registered idle", async () => {
  // What a control-group kill of the daemon's unit leaves behind: Podman's record still says
  // running (conmon died with it, so no exit was written) while the init pid no longer exists.
  // Registering that corpse idle only had the reaper `stop` it into a permanent "stopping".
  const ids = ["aaa", "bbb", "ccc", "ddd"];
  const byId = {
    aaa: inspectLine({ name: "cg-live", status: "running", install: currentInstallId(), channel: "a", pid: 4001 }),
    bbb: inspectLine({ name: "cg-dead", status: "running", install: currentInstallId(), channel: "b", pid: 4002 }),
    ccc: inspectLine({ name: "cg-dead-stopping", status: "stopping", install: currentInstallId(), channel: "c", pid: 4003 }),
    // No pid reported (an older CLI, a fixture): never judged dead.
    ddd: inspectLine({ name: "cg-unknown", status: "running", install: currentInstallId(), channel: "d" }),
  };
  const fake = createFakeCli({
    kind: "podman",
    routes: [
      { match: (a) => a[1] === "ps", result: { code: 0, stdout: `${ids.join("\n")}\n` } },
      { match: (a) => a[1] === "inspect" && a.length > 5, result: (a) => ({ code: 0, stdout: a.slice(5).map((id) => byId[id]).filter(Boolean).join("\n") }) },
      { match: (a) => a[1] === "exec" && a.includes("cg-sweep"), result: { code: 0, stdout: "" } },
    ],
  });
  const logs = [];
  const cli = createContainerCli({ exec: fake.exec });
  const reaper = createContainerReaper({ log: (m) => logs.push(m) });
  const lifecycle = createContainerLifecycle({
    cli, image: createContainerImage({ cli }), reaper, log: (m) => logs.push(m),
    pidAlive: (pid) => pid === 4001,
  });
  const result = await lifecycle.bootReconcile(SETTINGS);
  assert.deepEqual(result.dead, ["cg-dead", "cg-dead-stopping"]);
  assert.deepEqual(result.running, ["cg-live", "cg-unknown"]);
  const removed = fake.find("rm").map((argv) => argv[argv.length - 1]);
  assert.deepEqual(removed, ["cg-dead", "cg-dead-stopping"], "only the dead ones are removed");
  assert.ok(fake.find("rm").every((argv) => !argv.includes("-v") && !argv.includes("--volumes")), "the HOME volume outlives the container");
  assert.deepEqual(fake.find("exec").filter((argv) => argv.includes("cg-sweep")).map((argv) => argv[2]), ["cg-live", "cg-unknown"], "a dead container is never exec'd into");
  assert.deepEqual(reaper.snapshot().map((entry) => entry.name).sort(), ["cg-live", "cg-unknown"]);
  assert.ok(logs.some((m) => /2 container\(s\) were listed as running with their processes gone \(cg-dead, cg-dead-stopping\)/.test(m)));
});

test("parsers: podman and docker inspect shapes, and the gone-error matcher", () => {
  assert.equal(parseStartedAt("2026-09-02 01:51:32.1391321 +0300 EEST").slice(0, 4), "2026");
  assert.equal(parseStartedAt("2026-09-02T01:51:32.139Z"), "2026-09-02T01:51:32.139Z");
  assert.equal(parseStartedAt("0001-01-01T00:00:00Z"), "");
  const docker = parseInspectLine(["/cg-x", "running", "2026-09-02T01:51:32.139Z", "sha256:i", "c1-f", "inst", "ref", "chan", "slack", "m1-f"].join("|"));
  assert.equal(docker.name, "cg-x", "docker's leading slash is stripped");
  assert.equal(docker.mountFingerprint, "m1-f");
  const podman = parseInspectLine(["cg-y", "configured", "0001-01-01T00:00:00Z", "sha256:i", "<no value>", "inst", "ref", "chan", "slack", "<no value>"].join("|"));
  assert.equal(podman.status, "created", "podman's `configured` is docker's `created`");
  assert.equal(podman.fingerprint, "", "<no value> is an empty label, not a literal");
  assert.equal(podman.mountFingerprint, "");
  // A container created before `cg.mounts` existed prints nine fields; it parses, with unknown
  // mounts — which ensureUp treats as changed rather than as "matching".
  const legacy = parseInspectLine(["cg-z", "running", "2026-09-02T01:51:32.139Z", "sha256:i", "c1-f", "inst", "ref", "chan", "slack"].join("|"));
  assert.equal(legacy.mountFingerprint, "");
  assert.equal(parseInspectLine("too|few|fields"), null);
  for (const text of [
    'Error: no container with name or ID "x" found: no such container',
    "Error: can only create exec sessions on running containers: container state improper",
    "Error response from daemon: Container abc is not running",
    "Error: No such container: abc",
  ]) assert.equal(isContainerGoneError(text), true, text);
  assert.equal(isContainerGoneError("Error: permission denied"), false);
});

test("names: install-scoped, clamped, and a foreign install label is not ours", async () => {
  const { containerName, homeVolumeName, isOurContainer, LABEL_INSTALL } = await import("../src/runtimes/container/names.js");
  const t = target("names-chan");
  assert.equal(t.container.name, `cg-${currentInstallId()}-slack-names-chan`);
  assert.equal(t.container.homeVolume, `${t.container.name}-home`);
  assert.deepEqual(t.container.tmpVolumes, { tmp: `${t.container.name}-tmp`, "var-tmp": `${t.container.name}-vtmp` });
  const long = containerName({ slug: "x".repeat(120), platform: "slack" });
  assert.ok(long.length <= 58, `clamped name too long: ${long.length}`);
  assert.ok(homeVolumeName({ slug: "x".repeat(120), platform: "slack" }).length <= 63);
  assert.notEqual(containerName({ slug: `${"x".repeat(120)}a`, platform: "slack" }), long, "clamping must stay collision-proof");
  assert.equal(isOurContainer({ [LABEL_INSTALL]: currentInstallId() }), true);
  assert.equal(isOurContainer({ [LABEL_INSTALL]: "deadbeef" }), false);
  assert.equal(isOurContainer({}), false);
});

test("stale env files are swept when a new one is written", async () => {
  const { createContainerExec, envFileDir } = await import("../src/runtimes/container/exec.js");
  const h = harness();
  const t = target("stale-env");
  await h.cli.probe(SETTINGS, { image: SETTINGS.image });
  const dir = envFileDir(t);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stale = path.join(dir, "run-old.env");
  writeFileSync(stale, "OLD=1\n", { mode: 0o600 });
  const old = Date.now() - 7 * 60 * 60 * 1000;
  const { utimesSync } = await import("node:fs");
  utimesSync(stale, old / 1000, old / 1000);
  const runner = createContainerExec({ cli: h.cli, lifecycle: h.lifecycle, reaper: h.reaper });
  const fresh = runner.writeEnvFile(t, "run-new", { A: "1" });
  assert.equal(existsSync(stale), false, "an env file left by a crashed daemon must not linger with its secrets");
  assert.equal(existsSync(fresh), true);
  runner.discardEnvFile(fresh);
});

// RELAY-01: per-run MCP configs and Codex secret bundles (real tokens before P1) that a crashed or
// interrupted run left in the bind-mounted artifact dir must not stay readable by later turns.
test("stale per-run credential files: old ones removed, fresh ones kept, links and look-alikes skipped", async () => {
  const { sweepStaleRunCredentialFiles, STALE_RUN_FILE_MS } = await import("../src/runtimes/container/stale-run-files.js");
  const { symlinkSync, utimesSync, readFileSync } = await import("node:fs");
  const dir = tempDir("cg-stale-run-");
  const run = path.join(dir, "run");
  mkdirSync(run, { mode: 0o700 });
  const outside = tempDir("cg-stale-outside-");
  const nowMs = Date.now();
  const age = (file, ms) => utimesSync(file, (nowMs - ms) / 1000, (nowMs - ms) / 1000);
  const put = (file, ms) => { writeFileSync(file, "{\"token\":\"real\"}", { mode: 0o600 }); age(file, ms); return file; };
  const old = STALE_RUN_FILE_MS + 60_000;
  const stale = [
    put(path.join(dir, "cg-mcp-11111111-1111-4111-8111-111111111111.json"), old),
    put(path.join(dir, "cg-mcp-review-22222222-2222-4222-8222-222222222222.json"), old),
    put(path.join(run, "cg-codex-secrets-33333333-3333-4333-8333-333333333333.json"), old),
    put(path.join(run, "cg-codex-secrets-33333333-3333-4333-8333-333333333333-composio.headers.cjs"), old),
    put(path.join(dir, "cg-codex-secrets-44444444-4444-4444-8444-444444444444.json"), old),
  ];
  const kept = [
    put(path.join(dir, "cg-mcp-55555555-5555-4555-8555-555555555555.json"), 5 * 60_000), // a live turn's
    put(path.join(run, "cg-codex-secrets-66666666-6666-4666-8666-666666666666.json"), 60_000),
    put(path.join(dir, "notes.json"), old), // not a per-run name
    put(path.join(dir, "cg-mcp-77777777.txt"), old),
  ];
  // A link named like a target, pointing at an old file OUTSIDE: the link is skipped, the target untouched.
  const victim = put(path.join(outside, "victim.json"), old);
  const link = path.join(dir, "cg-mcp-88888888-8888-4888-8888-888888888888.json");
  symlinkSync(victim, link);
  // A `run` subdir an agent replaced with a link is not descended into.
  const linkedRun = tempDir("cg-stale-linked-run-");
  const linkedStale = put(path.join(linkedRun, "cg-codex-secrets-99999999-9999-4999-8999-999999999999.json"), old);

  assert.equal(sweepStaleRunCredentialFiles(dir, { now: nowMs }), stale.length);
  for (const file of stale) assert.equal(existsSync(file), false, `${path.basename(file)} must be swept`);
  for (const file of kept) assert.equal(existsSync(file), true, `${path.basename(file)} must be kept`);
  const { lstatSync, rmSync } = await import("node:fs");
  assert.ok(lstatSync(link).isSymbolicLink(), "a symlink named like a target is skipped, not unlinked");
  assert.equal(readFileSync(victim, "utf8"), "{\"token\":\"real\"}", "the link's target is never touched");

  rmSync(run, { recursive: true, force: true });
  symlinkSync(linkedRun, run);
  assert.equal(sweepStaleRunCredentialFiles(dir, { now: nowMs }), 0);
  assert.equal(existsSync(linkedStale), true, "a symlinked run/ is never followed");
  assert.equal(sweepStaleRunCredentialFiles(path.join(dir, "missing"), { now: nowMs }), 0, "a missing dir is a no-op");
});

test("stale per-run credential files: swept before a create/start and at boot, with one log line per channel", async () => {
  const { STALE_RUN_FILE_MS } = await import("../src/runtimes/container/stale-run-files.js");
  const { utimesSync } = await import("node:fs");
  const oldSec = (Date.now() - STALE_RUN_FILE_MS - 60_000) / 1000;
  const h = harness();
  const t = target("stale-run-create");
  mkdirSync(path.join(t.artifactDir, "run"), { recursive: true, mode: 0o700 });
  const leaked = [path.join(t.artifactDir, "cg-mcp-aaaa.json"), path.join(t.artifactDir, "run", "cg-codex-secrets-bbbb.json")];
  for (const file of leaked) { writeFileSync(file, "{}", { mode: 0o600 }); utimesSync(file, oldSec, oldSec); }
  await h.lifecycle.ensureUp(t, {});
  for (const file of leaked) assert.equal(existsSync(file), false);
  assert.equal(h.logs.filter((m) => m === "[container] swept 2 stale per-run credential file(s) from stale-run-create").length, 1);

  // Boot: a container that is ALREADY running (no create/start will happen) is swept too.
  const bootTarget = target("stale-run-boot");
  mkdirSync(bootTarget.artifactDir, { recursive: true, mode: 0o700 });
  const bootLeak = path.join(bootTarget.artifactDir, "cg-mcp-review-cccc.json");
  writeFileSync(bootLeak, "{}", { mode: 0o600 });
  utimesSync(bootLeak, oldSec, oldSec);
  const fake = createFakeCli({
    kind: "podman",
    routes: [
      { match: (a) => a[1] === "ps", result: { code: 0, stdout: "ddd\n" } },
      { match: (a) => a[1] === "inspect" && a.length > 5, result: { code: 0, stdout: inspectLine({ name: "cg-boot", status: "running", install: currentInstallId(), channel: "stale-run-boot", platform: "slack" }) } },
      { match: (a) => a[1] === "exec" && a.includes("cg-sweep"), result: { code: 0, stdout: "" } },
    ],
  });
  const logs = [];
  const cli = createContainerCli({ exec: fake.exec });
  const lifecycle = createContainerLifecycle({ cli, image: createContainerImage({ cli }), reaper: createContainerReaper({ log: () => {} }), log: (m) => logs.push(m) });
  await lifecycle.bootReconcile(SETTINGS);
  assert.equal(existsSync(bootLeak), false, "a leftover in a container that was already running at boot is swept");
  assert.ok(logs.includes("[container] swept 1 stale per-run credential file(s) from stale-run-boot"));
});

test("the daemon's timezone crosses into the container — at create AND on every exec", async () => {
  const { buildCreateArgs } = await import("../src/runtimes/container/lifecycle.js");
  const { containerRunEnv } = await import("../src/runtimes/container/exec.js");
  const { containerEnvDefaults } = await import("../src/runtimes/container/credentials.js");
  const { daemonTimeZone } = await import("../src/util/timezone.js");

  const real = process.env.TZ;
  try {
    // The image is built on Etc/UTC while the scheduler matches crons against the DAEMON's clock,
    // so a run that inherited nothing read a different wall time than the schedule that started it
    // and labelled a 09:15 Bucharest cron "09:15 UTC" (QA ART-002).
    process.env.TZ = "Europe/Bucharest";
    assert.equal(daemonTimeZone(), "Europe/Bucharest");
    assert.equal(containerEnvDefaults(target("tz-chan")).TZ, "Europe/Bucharest");

    const t = target("tz-chan");
    await harness().cli.probe(SETTINGS, { image: SETTINGS.image });
    const args = buildCreateArgs(t, { uidStrategy: "keep-id", supportsInit: true, cgroupLimits: false });
    const envFlags = args.filter((a, i) => args[i - 1] === "-e");
    assert.ok(envFlags.includes("TZ=Europe/Bucharest"), `create args must carry the daemon zone: ${envFlags.join(" ")}`);

    // Per-exec: the daemon's zone OWNS the key, so a stale host value cannot re-label the run.
    const runEnv = containerRunEnv(t, { TZ: "America/New_York", KEEP: "1" });
    assert.equal(runEnv.TZ, "Europe/Bucharest");
    assert.equal(runEnv.KEEP, "1");
    // And it survives the env-file rendering the exec actually writes.
    const { renderEnvFile } = await import("../src/runtimes/container/exec.js");
    assert.match(renderEnvFile(runEnv).body, /^TZ=Europe\/Bucharest$/m);

    process.env.TZ = "Asia/Tokyo";
    assert.equal(containerRunEnv(t, {}).TZ, "Asia/Tokyo", "the zone is read per run, not frozen at import");
  } finally {
    if (real === undefined) delete process.env.TZ;
    else process.env.TZ = real;
  }
});

// ── Egress (container-secrets P2) ─────────────────────────────────────────────────────────────
// With the daemon's egress service registered (a fake provider here: the real one is
// src/gateway/egress/service.js), a proxy-mode container gets its channel's socket directory and
// the CA trust bundle as read-only mounts, the proxy env at create, `--network none`, and the
// listener is bound BEFORE the container is created.
const { setEgressProvider } = await import("../src/runtimes/container/egress-hook.js");
const { CONTAINER_EGRESS_CA, CONTAINER_EGRESS_DIR } = await import("../src/runtimes/container/image-paths.js");

function egressProvider({ running = true, error = null, ensure = null } = {}) {
  const root = tempDir("cg-eg-");
  const bundle = path.join(tempDir("cg-egca-"), "egress-ca.pem");
  const calls = [];
  const provider = {
    running: () => running,
    socketDirFor: ({ slug }) => path.join(root, `h-${slug}`),
    caBundlePath: () => bundle,
    caSpki: () => "c3BraS1oYXNo",
    ensure: async (t) => {
      calls.push(t.container.name);
      if (ensure) return ensure(t);
      mkdirSync(path.join(root, `h-${t.slug}`), { recursive: true });
      return { socketDir: path.join(root, `h-${t.slug}`), socketPath: path.join(root, `h-${t.slug}`, "egress.sock") };
    },
    error: () => error,
    settings: () => SETTINGS,
  };
  return { provider, calls, root, bundle };
}

test("egress: mounts include the channel socket dir and the CA bundle, read-only, in both fingerprints", () => {
  const eg = egressProvider();
  setEgressProvider(eg.provider);
  try {
    const t = target("eg-mounts");
    assert.equal(t.container.network, "none");
    assert.equal(t.container.egress.active, true);
    const egress = t.container.mounts.find((m) => m.kind === "egress");
    const ca = t.container.mounts.find((m) => m.kind === "egress-ca");
    assert.deepEqual(egress, { kind: "egress", type: "bind", source: path.join(eg.root, "h-eg-mounts"), target: CONTAINER_EGRESS_DIR, mode: "ro" });
    assert.deepEqual(ca, { kind: "egress-ca", type: "bind-file", source: eg.bundle, target: CONTAINER_EGRESS_CA, mode: "ro" });
    // The per-channel socket is never under the shared control-socket dir every container mounts.
    assert.ok(!egress.source.startsWith(runtimeSocketDir()), "the egress socket dir must not be visible to other channels");

    const caps = { uidStrategy: "keep-id", supportsInit: true };
    const args = buildCreateArgs(t, caps, { fingerprint: "c1-eg" });
    assert.ok(args.includes(`${egress.source}:${CONTAINER_EGRESS_DIR}:ro`));
    assert.ok(args.includes(`${eg.bundle}:${CONTAINER_EGRESS_CA}:ro`));
    assert.equal(args[args.indexOf("--network") + 1], "none");
    for (const pair of ["CG_EGRESS=proxy", "HTTPS_PROXY=http://127.0.0.1:3128", "NODE_EXTRA_CA_CERTS=/run/channelgate/egress-ca.pem", "NO_PROXY=localhost,127.0.0.1,::1"]) {
      assert.ok(args.includes(pair), `create env carries ${pair}`);
    }

    const withEgress = { full: containerFingerprint(t), mounts: containerMountFingerprint(t) };
    setEgressProvider(null);
    const plain = target("eg-mounts");
    assert.equal(plain.container.mounts.some((m) => m.kind.startsWith("egress")), false, "no service → no egress mounts");
    assert.notEqual(containerMountFingerprint(plain), withEgress.mounts);
    assert.notEqual(containerFingerprint(plain), withEgress.full);
  } finally {
    setEgressProvider(null);
  }
});

test("egress: ensureUp binds the channel listener before creating, and never mkdirs the CA file source", async () => {
  const eg = egressProvider();
  setEgressProvider(eg.provider);
  try {
    const h = harness();
    const t = target("eg-ensure");
    await h.lifecycle.ensureUp(t, {});
    assert.deepEqual(eg.calls, [t.container.name]);
    assert.ok(h.fake.last("run"), "the container is created after the listener is up");
    assert.equal(existsSync(eg.bundle), false, "a bind-file source is never created as a directory");
  } finally {
    setEgressProvider(null);
  }
});

test("egress: a listener that cannot bind, or a service that is down, fails ensureUp closed before any create", async () => {
  const failing = egressProvider({ ensure: async () => { throw new Error("egress proxy unavailable for this channel: EADDRINUSE"); } });
  setEgressProvider(failing.provider);
  try {
    const h = harness();
    await assert.rejects(h.lifecycle.ensureUp(target("eg-bind-fail"), {}), /egress proxy unavailable for this channel/);
    assert.equal(h.fake.calls.some((c) => c.argv[1] === "run" && c.argv[2] === "-d"), false, "nothing is created");
  } finally {
    setEgressProvider(null);
  }
  const down = egressProvider({ running: false, error: "egress proxy unavailable: CA unreadable. Restart the gateway." });
  setEgressProvider(down.provider);
  try {
    const h = harness();
    const t = target("eg-down");
    assert.equal(t.container.egress.active, false);
    assert.equal(t.container.network, "none", "a down service never opens the bridge");
    await assert.rejects(h.lifecycle.ensureUp(t, {}), /egress proxy unavailable: CA unreadable/);
    assert.equal(h.fake.calls.some((c) => c.argv[1] === "run" && c.argv[2] === "-d"), false);
  } finally {
    setEgressProvider(null);
  }
});

// Codex's app-server socket lives in a fixed /tmp/codex-daemon-<uid>, which its bubblewrap sandbox
// requires to be its OWN mount (no alias of a host path seen elsewhere — in a whole-home channel
// even the /tmp volume's storage is under the mounted home) and user-owned 0700 (live, 2026-09-27).
test("codex socket dir: its own tmpfs, owned by the run user, for every container", async () => {
  const { codexSocketMount, CODEX_SOCKET_DIR_PREFIX } = await import("../src/runtimes/container/lifecycle.js");
  assert.deepEqual(codexSocketMount({ container: { uid: 1001, gid: 1002 } }), [{ kind: "codex-socket", type: "tmpfs", source: "", target: `${CODEX_SOCKET_DIR_PREFIX}1001`, mode: "rw", options: "rw,nosuid,nodev,noexec,size=1m,mode=0700", owner: { uid: 1001, gid: 1002 } }]);
  assert.deepEqual(codexSocketMount({ container: { uid: null } }), [], "no uid, no socket mount to own");
  // Ownership is rendered for the CLI that creates it: podman rejects uid=, docker has no `U`.
  const t = target("codex-socket-chan");
  const podman = buildCreateArgs(t, { uidStrategy: "keep-id", supportsInit: true }, { fingerprint: "c1-test" });
  const docker = buildCreateArgs(t, { uidStrategy: "user", supportsInit: true }, { fingerprint: "c1-test" });
  const socketArg = (args) => args.find((a, i) => args[i - 1] === "--tmpfs" && a.startsWith(CODEX_SOCKET_DIR_PREFIX));
  assert.equal(socketArg(podman), `${CODEX_SOCKET_DIR_PREFIX}${t.container.uid}:rw,nosuid,nodev,noexec,size=1m,mode=0700,U,notmpcopyup`);
  assert.equal(socketArg(docker), `${CODEX_SOCKET_DIR_PREFIX}${t.container.uid}:rw,nosuid,nodev,noexec,size=1m,mode=0700,uid=${t.container.uid},gid=${t.container.gid},notmpcopyup`);
});

// PR #447 review 3: an operator-home container binds back individual login-directory entries,
// fixed at create time and outside both fingerprints. One deleted on the host while the container
// was stopped made every later `start` fail on the missing source, with nothing to rebuild it.
function stoppedHomeAdmin(slug, { inspectMounts = true } = {}) {
  const dir = tempDir("cg-passthrough-");
  const source = path.join(dir, "settings.json");
  writeFileSync(source, "{}");
  const stderr = `Error: statfs ${source}: no such file or directory`;
  const routes = [
    { match: (a) => a[1] === "start", result: () => (existsSync(source) ? { code: 0 } : { code: 125, stderr }) },
  ];
  if (inspectMounts) {
    routes.unshift({
      match: (a) => a[1] === "inspect" && a.includes("{{json .Mounts}}"),
      result: () => ({ code: 0, stdout: JSON.stringify([{ Type: "bind", Source: source, Destination: source }, { Type: "volume", Name: "cg-home", Source: "", Destination: "/home/agent" }]) }),
    });
  }
  const h = harness({ state: { exists: true, status: "exited" }, extraRoutes: routes });
  const t = resolveRuntime(slug, { platform: "slack", channelId: "C9", runtime: "container", adminMode: true }, { isAdminAuthor: true, settings: { ...SETTINGS, fullAccessHome: true } });
  assert.equal(operatorHomeGranted(t), true);
  return { h, t, source, stderr };
}

test("operator home: a stopped container whose bound-back source vanished is recreated, not started", async () => {
  const { h, t, source } = stoppedHomeAdmin("home-vanished");
  await warmed(h, t);
  // Present: an ordinary start, no rebuild.
  let result = await h.lifecycle.ensureUp(t, {});
  assert.deepEqual({ created: result.created, started: result.started }, { created: false, started: true });
  assert.equal(h.fake.find("rm").length, 0);
  h.fake.reset();

  rmSync(source);
  result = await h.lifecycle.ensureUp(t, {});
  assert.deepEqual({ created: result.created, started: result.started }, { created: true, started: true });
  assert.equal(h.fake.find("start").length, 0, "the stale spec is never started");
  assert.deepEqual(h.fake.last("rm"), ["podman", "rm", "-f", t.container.name]);
  assert.equal(h.fake.find("run").filter((argv) => argv[2] === "-d").length, 1, "recreated from the current mount list");
  assert.ok(h.logs.some((m) => m.includes(source) && /recreating/.test(m)));
});

test("operator home: a start that fails on a missing bind source is rebuilt once when the mounts cannot be inspected", async () => {
  const { h, t, source, stderr } = stoppedHomeAdmin("home-vanished-start", { inspectMounts: false });
  await warmed(h, t);
  rmSync(source);
  const result = await h.lifecycle.ensureUp(t, {});
  assert.deepEqual({ created: result.created, started: result.started }, { created: true, started: true });
  assert.equal(h.fake.find("start").length, 1);
  assert.equal(h.fake.find("rm").length, 1);
  assert.equal(h.fake.find("run").filter((argv) => argv[2] === "-d").length, 1);

  // A non-admin container keeps the old contract: the start error surfaces unchanged.
  const plain = harness({ state: { exists: true, status: "exited" } });
  const pt = await warmed(plain, target("plain-vanished"));
  plain.fake.addRoute({ match: (a) => a[1] === "start", result: { code: 125, stderr } });
  await assert.rejects(plain.lifecycle.ensureUp(pt), (error) => error.message.endsWith(stderr));
  assert.equal(plain.fake.find("rm").length, 0);
});

test("upgrading the two-bind history fingerprint recreates the lane with its private HOME", async () => {
  const h = harness({ state: { exists: true, status: "running" } });
  const t = await warmed(h, target("archive-old-layout"));
  const old = { ...t, container: { ...t.container, mounts: [...t.container.mounts, {
    kind: "history-codex-archived-sessions", type: "bind", mode: "rw",
    source: path.join(t.container.historyRoot, "codex-archived-sessions"),
    target: "/home/agent/.codex/archived_sessions",
  }] } };
  h.state.fingerprint = containerFingerprint(old);
  h.state.mountFingerprint = containerMountFingerprint(old);
  assert.notEqual(h.state.mountFingerprint, t.container.mountFingerprint);
  const result = await h.lifecycle.ensureUp(t);
  assert.equal(result.created, true);
  const steps = h.fake.calls.map(call => call.argv);
  const removed = steps.findIndex(args => args[1] === "rm");
  const linked = steps.findIndex(args => args.includes(`${t.container.homeVolume}:/home/agent`) && args.includes("--entrypoint"));
  const created = steps.findIndex(args => args[1] === "run" && args[2] === "-d");
  assert.ok(removed >= 0 && removed < linked && linked < created);
  assert.ok(steps[created].includes(`${t.container.homeVolume}:/home/agent`));
  assert.equal(steps.some(args => args.includes("volume") && args.includes("rm")), false);
});

test("a missing migrated tree fails closed before container reuse", async () => {
  const h = harness();
  const t = await warmed(h, target("archive-missing-tree"));
  rmSync(path.join(t.container.historyRoot, "codex-sessions/.cg-archive"), { recursive: true });
  await assert.rejects(h.lifecycle.ensureUp(t), /archive layout changed/);
  assert.equal(h.fake.find("run").length, 0);
});
