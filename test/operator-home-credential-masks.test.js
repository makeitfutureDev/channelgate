// The operator-home grant hides the gateway's own credential stores (2026-12-02). An admin run in
// an Admin channel with `containerFullAccessHome` on gets the daemon user's whole home; this file
// proves what is masked inside it, where the paths come from, and that nothing else changes.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createFakeCli, inspectLine } from "./container-fake-cli.js";
import { ensureTestEnv, tempDir } from "./helpers.js";

process.env.CG_WORKSPACE_DIR ||= tempDir("cg-ws-");
ensureTestEnv();

const { resolveRuntime } = await import("../src/runtimes/resolve.js");
const { buildCreateArgs, containerFingerprint, containerMountFingerprint, createContainerLifecycle } = await import("../src/runtimes/container/lifecycle.js");
const { MASK_FILE_SOURCE, credentialMaskCandidates, maskBreaches, operatorHomeCredentialMasks } = await import("../src/runtimes/container/operator-home-masks.ts");
const { containerAccessNote } = await import("../src/gateway/runtime-access.js");
const { createContainerCli } = await import("../src/runtimes/container/cli.js");
const { createContainerImage } = await import("../src/runtimes/container/image.js");
const { createContainerReaper } = await import("../src/runtimes/container/reaper.js");
const { currentInstallId } = await import("../src/runtimes/container/names.js");
const { claudeEngineHome, codexEngineHome } = await import("../src/config/paths.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");

const SETTINGS = {
  enabled: true, defaultBackend: "container", cli: "auto", image: "channelgate/runtime:latest",
  idleMinutes: 10, maxRunning: 8, pidsLimit: 1024, memory: "", cpus: "", hasClaudeOauthToken: true,
};
const ON = { ...SETTINGS, fullAccessHome: true };
const ENV_KEYS = ["HOME", "CHANNELGATE_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];

function touch(file, body = "x") {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body, { mode: 0o600 });
}

// A disposable operator home laid out like a real install. Returns the paths and restores the
// environment afterwards. Only names and placeholder bytes — never a real credential.
async function withHome(layout, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const home = tempDir("cg-op-home-");
  const env = layout(home);
  Object.assign(process.env, env);
  try {
    return await fn(home, env);
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function standardLayout(home, { root = path.join(home, ".channelgate"), claude = path.join(home, ".claude"), codex = path.join(home, ".codex") } = {}) {
  touch(path.join(root, "config", "settings.json"));
  touch(path.join(root, "config", "egress-ca", "ca.key"));
  touch(path.join(root, "gateway.db"));
  mkdirSync(path.join(root, "run"), { recursive: true });
  touch(path.join(root, "engine-state", "claude", "home", ".claude", ".credentials.json"));
  touch(path.join(root, "engine-state", "licenses", "claude-lic-0123abcd", ".credentials.json"));
  touch(path.join(root, "update-backups", "u1", ".env"));
  mkdirSync(path.join(root, "run-tmp"), { recursive: true });
  touch(path.join(root, ".backup-key"));
  touch(path.join(claude, ".credentials.json"));
  touch(path.join(claude, "projects", "-home-op-Code", "s1.jsonl"));
  touch(path.join(claude, "history.jsonl"));
  touch(path.join(codex, "auth.json"));
  touch(path.join(codex, "sessions", "2026", "s1.jsonl"));
  mkdirSync(path.join(home, "Code", "repo"), { recursive: true });
  return { HOME: home, CHANNELGATE_DIR: root, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex };
}

const adminTarget = (slug, settings = ON) => resolveRuntime(slug, { platform: "slack", channelId: `C-${slug}`, adminMode: true }, { isAdminAuthor: true, settings });
const masksOf = (t) => t.container.mounts.filter((m) => m.kind === "mask");
const byTarget = (masks) => Object.fromEntries(masks.map((m) => [m.target, m]));

test("admin home-mount run: the gateway's credential stores are masked at their resolved paths", async () => {
  await withHome((home) => standardLayout(home), (home, env) => {
    const t = adminTarget("cred-masks");
    const masks = byTarget(masksOf(t));
    const root = env.CHANNELGATE_DIR;
    const dirs = [path.join(home, ".local", "share", "containers"), path.join(root, "config"), path.join(root, "engine-state"), path.join(root, "update-backups"), path.join(root, "run-tmp")];
    for (const dir of dirs) {
      assert.equal(masks[dir]?.type, "tmpfs", `${dir} is hidden by a tmpfs`);
    }
    const files = [path.join(root, ".backup-key"), path.join(env.CLAUDE_CONFIG_DIR, ".credentials.json"), path.join(env.CODEX_HOME, "auth.json")];
    for (const file of files) {
      assert.deepEqual(
        { type: masks[file]?.type, source: masks[file]?.source, mode: masks[file]?.mode },
        { type: "bind-file", source: MASK_FILE_SOURCE, mode: "ro" },
        `${file} is hidden by a read-only /dev/null bind`,
      );
    }
    assert.equal(Object.keys(masks).length, dirs.length + files.length, `nothing else is masked: ${Object.keys(masks).join(", ")}`);
    // Every gateway engine home and license sign-in directory sits under the engine-state mask.
    for (const dir of [claudeEngineHome(), codexEngineHome(), licenseLoginHome("claude-lic-0123abcd")]) {
      assert.ok(dir.startsWith(`${path.join(root, "engine-state")}${path.sep}`), `${dir} is under engine-state`);
    }
    // What stays visible: the database, the control socket dir, session histories, repositories.
    const all = Object.keys(masks);
    for (const visible of [path.join(root, "gateway.db"), path.join(root, "run"), path.join(env.CLAUDE_CONFIG_DIR, "projects"), path.join(env.CLAUDE_CONFIG_DIR, "history.jsonl"), path.join(env.CODEX_HOME, "sessions"), path.join(home, "Code")]) {
      assert.ok(!all.some((m) => visible === m || visible.startsWith(`${m}${path.sep}`)), `${visible} stays visible`);
    }
    assert.ok(!all.includes(env.CLAUDE_CONFIG_DIR) && !all.includes(env.CODEX_HOME), "the login directories themselves are not hidden");

    // The create argv the backend produces: a tmpfs per directory, a /dev/null ro bind per file,
    // both after the home bind. Docker and podman accept both shapes.
    const args = buildCreateArgs(t, { uidStrategy: "keep-id", supportsInit: true }, { fingerprint: "c1-test" });
    const volumes = [];
    const tmpfs = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-v") volumes.push(args[i + 1]);
      if (args[i] === "--tmpfs") tmpfs.push(args[i + 1]);
    }
    for (const file of files) assert.ok(volumes.includes(`/dev/null:${file}:ro`), `argv carries -v /dev/null:${file}:ro`);
    for (const dir of dirs) assert.ok(tmpfs.some((spec) => spec.startsWith(`${dir}:`) && /notmpcopyup/.test(spec)), `argv carries --tmpfs ${dir}`);
    assert.ok(args.indexOf(`${home}:${home}`) < args.indexOf(`/dev/null:${files[1]}:ro`), "the masks follow the home bind");

    // The per-attempt note names the hidden stores and this run's exact mask paths.
    const note = containerAccessNote(t);
    assert.match(note, /gateway's own credential stores/);
    for (const file of files) assert.ok(note.includes(JSON.stringify(file)), `the note lists ${file}`);
  });
});

test("a credential store outside the home, or a missing one, is not masked", async () => {
  const outside = tempDir("cg-outside-");
  await withHome((home) => {
    const env = standardLayout(home, { root: path.join(outside, "root"), claude: path.join(outside, "claude"), codex: path.join(outside, "codex") });
    return { ...env };
  }, (home) => {
    const masks = masksOf(adminTarget("cred-outside"));
    assert.deepEqual(masks.map((m) => m.target), [path.join(home, ".local", "share", "containers")], "only the storage mask: nothing else of the gateway is inside the mounted home");
    assert.ok(!masks.some((m) => m.target.startsWith(outside)));
  });
  await withHome((home) => ({ HOME: home, CHANNELGATE_DIR: path.join(home, ".channelgate"), CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CODEX_HOME: path.join(home, ".codex") }), (home) => {
    // Nothing exists yet: a mask over a missing path would make the runtime create it on the host.
    assert.deepEqual(masksOf(adminTarget("cred-missing")).map((m) => m.target), [path.join(home, ".local", "share", "containers")]);
  });
});

test("a moved runtime root, CLAUDE_CONFIG_DIR and CODEX_HOME are followed", async () => {
  await withHome((home) => standardLayout(home, { root: path.join(home, "srv", "cg-root"), claude: path.join(home, "alt", "claude-cfg"), codex: path.join(home, "alt", "codex-home") }), (home, env) => {
    const targets = masksOf(adminTarget("cred-moved")).map((m) => m.target);
    for (const expected of [
      path.join(env.CHANNELGATE_DIR, "config"),
      path.join(env.CHANNELGATE_DIR, "engine-state"),
      path.join(env.CHANNELGATE_DIR, ".backup-key"),
      path.join(env.CLAUDE_CONFIG_DIR, ".credentials.json"),
      path.join(env.CODEX_HOME, "auth.json"),
    ]) assert.ok(targets.includes(expected), `${expected} is masked`);
    assert.ok(!targets.some((t) => t.startsWith(path.join(home, ".channelgate"))), "the default locations are not assumed");
    assert.ok(!targets.includes(path.join(home, ".claude", ".credentials.json")));
  });
});

test("a symlinked store is masked where the container sees its bytes", async () => {
  await withHome((home) => {
    const env = standardLayout(home, { root: path.join(home, "data", "cg") });
    symlinkSync(path.join(home, "data", "cg"), path.join(home, ".channelgate"));
    return { ...env, CHANNELGATE_DIR: path.join(home, ".channelgate") };
  }, (home) => {
    const targets = masksOf(adminTarget("cred-symlink")).map((m) => m.target);
    assert.ok(targets.includes(path.join(home, "data", "cg", "config")), "the real directory is masked, so the link resolves onto the mask");
    assert.ok(!targets.includes(path.join(home, ".channelgate", "config")));
  });
});

test("the daemon's bootstrap .env and service.env are masked when inside the home; duplicates collapse", () => {
  const home = tempDir("cg-op-unit-");
  const root = path.join(home, ".channelgate");
  touch(path.join(home, "Code", "gw", ".env"));
  touch(path.join(home, "service.env"));
  mkdirSync(path.join(root, "config"), { recursive: true });
  const candidates = [
    ...credentialMaskCandidates({ home, cwd: path.join(home, "Code", "gw"), env: { CODEX_HOME: path.join(home, "nope") } }).filter((c) => /\.env$/.test(c.path)),
    { path: path.join(root, "config"), dir: true, reason: "config" },
    { path: path.join(root, "config"), dir: true, reason: "config again" },
    { path: path.join(root, "config", "inner.json"), dir: false, reason: "inside a masked dir" },
  ];
  touch(path.join(root, "config", "inner.json"));
  const masks = operatorHomeCredentialMasks(home, { candidates });
  assert.deepEqual(masks.map((m) => [m.type, m.target]), [
    ["bind-file", path.join(home, "Code", "gw", ".env")],
    ["bind-file", path.join(home, "service.env")],
    ["tmpfs", path.join(root, "config")],
  ]);
  // A file where a directory is expected (or the reverse) is never masked as the wrong kind.
  assert.deepEqual(operatorHomeCredentialMasks(home, { candidates: [{ path: path.join(home, "service.env"), dir: true, reason: "x" }] }), []);
});

test("non-admin runs are unchanged: no credential masks without the full home grant", async () => {
  await withHome((home) => standardLayout(home), () => {
    const worker = resolveRuntime("cred-worker", { platform: "slack", channelId: "C-w", allowBash: true }, { isAdminAuthor: true, settings: ON });
    const switchOff = adminTarget("cred-off", SETTINGS);
    const member = resolveRuntime("cred-member", { platform: "slack", channelId: "C-m", adminMode: true }, { isAdminAuthor: false, settings: ON });
    for (const t of [worker, switchOff, member]) {
      assert.ok(!t.container.mounts.some((m) => m.kind === "mask" || m.kind === "operator-home"), `${t.container.name} has no home and no masks`);
    }
  });
});

test("the masks are create-time inputs: adding them moves both fingerprints, so old admin containers are rebuilt", async () => {
  await withHome((home) => standardLayout(home), () => {
    const t = adminTarget("cred-fp");
    t.container.imageId = "sha256:one";
    const legacy = { ...t, container: { ...t.container, mounts: t.container.mounts.filter((m) => m.kind !== "mask" || m.target.endsWith(path.join(".local", "share", "containers"))) } };
    assert.notEqual(containerMountFingerprint(t), containerMountFingerprint(legacy), "a container created with only the storage mask is mount-stale");
    assert.notEqual(containerFingerprint(t), containerFingerprint(legacy));
  });
});

test("maskBreaches: reads the running container's own root and reports masks that fell off", () => {
  const file = (char) => ({ isDirectory: () => false, isFile: () => !char, isCharacterDevice: () => char, dev: 1 });
  const dir = (dev) => ({ isDirectory: () => true, isFile: () => false, isCharacterDevice: () => false, dev });
  const mounts = [
    { kind: "operator-home", type: "bind", source: "/h", target: "/h" },
    { kind: "mask", type: "tmpfs", target: "/h/.cg/config" },
    { kind: "mask", type: "bind-file", source: "/dev/null", target: "/h/.claude/.credentials.json" },
  ];
  const fsWith = (table) => (p) => {
    if (!(p in table)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    if (table[p] instanceof Error) throw table[p];
    return table[p];
  };
  const root = "/proc/42/root";
  const intact = { [root]: dir(9), [`${root}/h/.cg/config`]: dir(77), [`${root}/h/.cg`]: dir(5), [`${root}/h/.claude/.credentials.json`]: file(true) };
  assert.deepEqual(maskBreaches(42, mounts, { stat: fsWith(intact) }), []);
  const renamedOver = { ...intact, [`${root}/h/.claude/.credentials.json`]: file(false), [`${root}/h/.cg/config`]: dir(5) };
  assert.deepEqual(maskBreaches(42, mounts, { stat: fsWith(renamedOver) }), ["/h/.cg/config", "/h/.claude/.credentials.json"]);
  const gone = { [root]: dir(9) };
  assert.deepEqual(maskBreaches(42, mounts, { stat: fsWith(gone) }), [], "a path that no longer exists shows nothing");
  assert.equal(maskBreaches(42, mounts, { stat: fsWith({}) }), null, "an unreadable root is unknown, not intact");
  assert.equal(maskBreaches(42, mounts, { stat: fsWith({ ...intact, [`${root}/h/.cg/config`]: Object.assign(new Error("EACCES"), { code: "EACCES" }) }) }), null);
  assert.deepEqual(maskBreaches(0, mounts, { stat: fsWith(intact) }), [], "a container that is not running has no live root to check");
  assert.deepEqual(maskBreaches(42, mounts.slice(0, 1), { stat: () => { throw new Error("must not stat"); } }), [], "no masks, nothing to read");
});

function harness(state, probeMasks) {
  const fake = createFakeCli({
    kind: "podman", rootless: true,
    routes: [
      { match: (a) => a[1] === "image" && a[2] === "inspect", result: { code: 0, stdout: "sha256:img|1.0.0" } },
      {
        match: (a) => a[1] === "inspect",
        result: () => (state.exists ? { code: 0, stdout: inspectLine({ ...state, install: currentInstallId() }) } : { code: 125, stderr: "Error: no such container" }),
      },
    ],
  });
  const logs = [];
  const cli = createContainerCli({ exec: fake.exec, log: (m) => logs.push(m) });
  const reaper = createContainerReaper({ log: (m) => logs.push(m) });
  const lifecycle = createContainerLifecycle({ cli, image: createContainerImage({ cli }), reaper, log: (m) => logs.push(m), probeMasks, pidAlive: () => true, sleep: async () => { throw new Error("must not wait"); } });
  return { fake, lifecycle, logs, reaper };
}

test("ensureUp: a running admin container whose mask fell off is rebuilt before the turn is exec'd", async () => {
  await withHome((home) => standardLayout(home), async (home, env) => {
    const t = adminTarget("cred-rebuild");
    const state = { exists: true, status: "running", pid: 4242 };
    let breaches = [];
    const seen = [];
    const h = harness(state, (pid, mounts) => { seen.push({ pid, masks: mounts.filter((m) => m.kind === "mask").length }); return breaches; });
    state.fingerprint = "";
    await h.lifecycle.ensureUp(t, {});
    state.fingerprint = t.container.fingerprint;
    state.mountFingerprint = t.container.mountFingerprint;
    h.fake.reset();

    // Intact: reused as-is, after a look through its root.
    seen.length = 0;
    await h.lifecycle.ensureUp(t, {});
    assert.equal(h.fake.last("rm"), null);
    assert.deepEqual(seen, [{ pid: 4242, masks: masksOf(t).length }]);

    // The host refreshed the Claude login by rename: the running container's mask is gone.
    breaches = [path.join(env.CLAUDE_CONFIG_DIR, ".credentials.json")];
    await h.lifecycle.ensureUp(t, {});
    assert.deepEqual(h.fake.last("rm"), ["podman", "rm", "-f", t.container.name], "rebuilt");
    assert.ok(h.fake.last("run"), "and created again with every mask");
    assert.ok(h.logs.some((m) => /lost 1 operator-home mask/.test(m)));

    // Unknown (unreadable root) is logged once and never rebuilds on every turn.
    h.fake.reset();
    breaches = null;
    await h.lifecycle.ensureUp(t, {});
    await h.lifecycle.ensureUp(t, {});
    assert.equal(h.fake.last("rm"), null);
    assert.equal(h.logs.filter((m) => /could not verify the operator-home masks/.test(m)).length, 1);
    h.reaper.stopTimer?.();
  });
});
