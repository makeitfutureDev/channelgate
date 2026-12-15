// The operator-home grant hides the gateway's own credential stores (2026-12-02). An admin run in
// an Admin channel with `containerFullAccessHome` on gets the daemon user's whole home; this file
// proves what is masked inside it, where the paths come from, and that nothing else changes.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createFakeCli, inspectLine } from "./container-fake-cli.js";
import { ensureTestEnv, tempDir } from "./helpers.js";

process.env.CG_WORKSPACE_DIR ||= tempDir("cg-ws-");
ensureTestEnv();

const { resolveRuntime } = await import("../src/runtimes/resolve.js");
const { buildCreateArgs, containerFingerprint, containerMountFingerprint, createContainerLifecycle } = await import("../src/runtimes/container/lifecycle.js");
const { MASK_FILE_SOURCE, credentialMaskCandidates, ensureOperatorLoginDirs, maskBreaches, operatorHomeCredentialMasks } = await import("../src/runtimes/container/operator-home-masks.ts");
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
const passthroughOf = (t) => t.container.mounts.filter((m) => m.kind === "mask-passthrough");
// Every path a mask hides: a login directory mask stands in for the login files it hides.
const hiddenOf = (masks) => masks.flatMap((m) => m.hides?.length ? m.hides : [m.target]);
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
    const files = [path.join(root, ".backup-key")];
    for (const file of files) {
      assert.deepEqual(
        { type: masks[file]?.type, source: masks[file]?.source, mode: masks[file]?.mode },
        { type: "bind-file", source: MASK_FILE_SOURCE, mode: "ro" },
        `${file} is hidden by a read-only /dev/null bind`,
      );
    }
    // The login files a refresh replaces by rename are hidden by masking their DIRECTORY: no mount
    // sits on the login file's own dentry, so a host rename has nothing to detach.
    // The Codex directory also hides its MCP OAuth fallback store (review 3, observation 4).
    const logins = { [env.CLAUDE_CONFIG_DIR]: [path.join(env.CLAUDE_CONFIG_DIR, ".credentials.json")], [env.CODEX_HOME]: [path.join(env.CODEX_HOME, "auth.json"), path.join(env.CODEX_HOME, ".credentials.json")] };
    for (const [dir, files] of Object.entries(logins)) {
      assert.equal(masks[dir]?.type, "tmpfs", `${dir} is masked by a tmpfs`);
      assert.deepEqual(masks[dir]?.hides, files, `${dir}'s mask hides ${files.join(", ")}`);
      for (const file of files) assert.ok(!t.container.mounts.some((m) => m.target === file), `no mount sits on ${file} itself`);
    }
    assert.equal(Object.keys(masks).length, dirs.length + files.length + 2, `nothing else is masked: ${Object.keys(masks).join(", ")}`);
    // Every gateway engine home and license sign-in directory sits under the engine-state mask.
    for (const dir of [claudeEngineHome(), codexEngineHome(), licenseLoginHome("claude-lic-0123abcd")]) {
      assert.ok(dir.startsWith(`${path.join(root, "engine-state")}${path.sep}`), `${dir} is under engine-state`);
    }
    // What stays visible: the database, the control socket dir and repositories are under no mask;
    // the session histories and the rest of the login directories are bound back over their masks.
    const all = Object.keys(masks);
    for (const visible of [path.join(root, "gateway.db"), path.join(root, "run"), path.join(home, "Code")]) {
      assert.ok(!all.some((m) => visible === m || visible.startsWith(`${m}${path.sep}`)), `${visible} stays visible`);
    }
    const back = Object.fromEntries(passthroughOf(t).map((m) => [m.target, m]));
    assert.deepEqual(Object.keys(back).sort(), [
      path.join(env.CLAUDE_CONFIG_DIR, "history.jsonl"),
      path.join(env.CLAUDE_CONFIG_DIR, "projects"),
      path.join(env.CODEX_HOME, "sessions"),
    ].sort(), "every other entry of the login directories is bound back, and nothing more");
    assert.deepEqual([back[path.join(env.CLAUDE_CONFIG_DIR, "projects")].type, back[path.join(env.CLAUDE_CONFIG_DIR, "history.jsonl")].type], ["bind", "bind-file"]);
    for (const m of Object.values(back)) assert.equal(m.source, m.target, "bound back at its identical path, read-write");

    // The create argv: a tmpfs per directory mask (login directories included), a /dev/null ro
    // bind per file mask, the passthrough binds — all after the home bind.
    const args = buildCreateArgs(t, { uidStrategy: "keep-id", supportsInit: true }, { fingerprint: "c1-test" });
    const volumes = [];
    const tmpfs = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-v") volumes.push(args[i + 1]);
      if (args[i] === "--tmpfs") tmpfs.push(args[i + 1]);
    }
    for (const file of files) assert.ok(volumes.includes(`/dev/null:${file}:ro`), `argv carries -v /dev/null:${file}:ro`);
    for (const dir of [...dirs, ...Object.keys(logins)]) assert.ok(tmpfs.some((spec) => spec.startsWith(`${dir}:`) && /notmpcopyup/.test(spec)), `argv carries --tmpfs ${dir}`);
    for (const file of Object.values(logins).flat()) assert.ok(!volumes.some((v) => v.includes(file)), `argv never binds ${file}`);
    const projects = path.join(env.CLAUDE_CONFIG_DIR, "projects");
    assert.ok(volumes.includes(`${projects}:${projects}`), "argv binds the session histories back");
    assert.ok(args.indexOf(`${home}:${home}`) < args.indexOf(`/dev/null:${files[0]}:ro`), "the masks follow the home bind");

    // The per-attempt note names the hidden stores and this run's exact mask paths.
    const note = containerAccessNote(t);
    assert.match(note, /gateway's own credential stores/);
    for (const file of [...files, ...Object.values(logins).flat()]) assert.ok(note.includes(JSON.stringify(file)), `the note lists ${file}`);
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
    // Nothing exists yet: a mask over a missing path would make the runtime create it on the host,
    // so only reserved private storage and the two login directories are created. The
    // gateway creates them (empty, 0700) so a first sign-in on the host stays hidden (review 2, #2).
    assert.deepEqual(masksOf(adminTarget("cred-missing")).map((m) => m.target).sort(), [path.join(home, ".channelgate", "engine-state"), path.join(home, ".claude"), path.join(home, ".codex"), path.join(home, ".local", "share", "containers")].sort());
    assert.ok(existsSync(path.join(home, ".channelgate", "engine-state")), "reserve the native storage mask before the first private turn");
    for (const dir of [".claude", ".codex"]) {
      assert.equal(statSync(path.join(home, dir)).mode & 0o777, 0o700, `${dir} is created owner-only`);
      assert.deepEqual(readdirSync(path.join(home, dir)), [], `${dir} is created empty`);
    }
  });
});

test("a moved runtime root, CLAUDE_CONFIG_DIR and CODEX_HOME are followed", async () => {
  await withHome((home) => standardLayout(home, { root: path.join(home, "srv", "cg-root"), claude: path.join(home, "alt", "claude-cfg"), codex: path.join(home, "alt", "codex-home") }), (home, env) => {
    const targets = hiddenOf(masksOf(adminTarget("cred-moved")));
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

// fire128 ADMIN-HOME-MASKS-01 (Codex): a recreated admin container showed the operator's
// `.credentials.json` as a regular file during a turn. The /dev/null bind sat on the login file's
// own dentry; Claude Code's refresh renames a new file over it, the kernel detaches the bind, and
// the check in ensureUp runs only before the next exec. The login directory is masked instead.
test("a login refresh by rename changes nothing the container sees: no mount on the login file, same spec after the rename", async () => {
  await withHome((home) => standardLayout(home), (home, env) => {
    const claudeLogin = path.join(env.CLAUDE_CONFIG_DIR, ".credentials.json");
    const codexLogin = path.join(env.CODEX_HOME, "auth.json");
    const before = adminTarget("cred-rename");
    const spec = (t) => t.container.mounts.filter((m) => m.kind === "mask" || m.kind === "mask-passthrough");
    for (const login of [claudeLogin, codexLogin]) {
      assert.ok(!before.container.mounts.some((m) => m.target === login || m.source === login), `${login} is neither a mount target nor a source`);
      // The hiding mount sits on the login DIRECTORY, which a refresh never replaces.
      const hider = masksOf(before).find((m) => m.hides?.includes(login));
      assert.equal(hider?.target, path.dirname(login));
    }
    // The host refreshes both logins the way the CLIs do: write a sibling, rename it over.
    for (const login of [claudeLogin, codexLogin]) {
      touch(`${login}.tmp.4242`, "new placeholder");
      renameSync(`${login}.tmp.4242`, login);
    }
    const after = adminTarget("cred-rename");
    assert.deepEqual(spec(after), spec(before), "the refresh does not change the mask spec");
    assert.equal(containerMountFingerprint(after), containerMountFingerprint(before), "so it does not churn the container either");
  });
});

test("a login sibling, an aliasing link or an unbindable name is never bound back", async () => {
  const outside = tempDir("cg-outside-alias-");
  touch(path.join(outside, "secret.txt"));
  await withHome((home) => {
    const env = standardLayout(home);
    const claude = env.CLAUDE_CONFIG_DIR;
    touch(path.join(claude, ".credentials.json.tmp.77"));          // a refresh caught mid-write
    touch(path.join(claude, ".tmpAbC123"));                        // a tempfile-style sibling
    touch(path.join(claude, "odd:name.json"));                     // cannot ride `-v a:b`
    symlinkSync(path.join(claude, ".credentials.json"), path.join(claude, "login-link"));
    symlinkSync(env.CHANNELGATE_DIR, path.join(claude, "root-link")); // an ancestor of the config mask
    symlinkSync(path.join(env.CHANNELGATE_DIR, "config"), path.join(claude, "config-link"));
    symlinkSync(outside, path.join(claude, "outside-link"));
    symlinkSync(home, path.join(claude, "home-link"));
    symlinkSync(path.join(claude, "projects", "-home-op-Code"), path.join(claude, "projects-link")); // deeper into the mask
    mkdirSync(path.join(claude, "plugins"), { recursive: true });
    return env;
  }, (home, env) => {
    const t = adminTarget("cred-alias");
    const names = passthroughOf(t).filter((m) => m.target.startsWith(`${env.CLAUDE_CONFIG_DIR}${path.sep}`)).map((m) => path.basename(m.target)).sort();
    assert.deepEqual(names, ["history.jsonl", "plugins", "projects"]);
    for (const m of passthroughOf(t)) assert.ok(m.source.startsWith(`${home}${path.sep}`), `${m.source} is inside the home`);
  });
});

test("a login file whose directory is the home itself keeps the /dev/null bind (the home cannot be masked)", async () => {
  await withHome((home) => {
    const env = standardLayout(home);
    touch(path.join(home, ".credentials.json"));
    return { ...env, CLAUDE_CONFIG_DIR: home };
  }, (home) => {
    const masks = masksOf(adminTarget("cred-home-dir"));
    const login = path.join(home, ".credentials.json");
    const mask = masks.find((m) => m.target === login);
    assert.deepEqual([mask?.type, mask?.source], ["bind-file", MASK_FILE_SOURCE]);
    assert.ok(!masks.some((m) => m.target === home), "the home is never masked");
  });
});

test("maskBreaches covers a login-directory mask: intact while the directory is its own filesystem", () => {
  const dir = (dev) => ({ isDirectory: () => true, isFile: () => false, isCharacterDevice: () => false, dev });
  const mounts = [
    { kind: "mask", type: "tmpfs", target: "/h/.claude", hides: ["/h/.claude/.credentials.json"] },
    { kind: "mask-passthrough", type: "bind", source: "/h/.claude/projects", target: "/h/.claude/projects" },
  ];
  const root = "/proc/7/root";
  const table = { [root]: dir(1), [`${root}/h`]: dir(3), [`${root}/h/.claude`]: dir(50) };
  const stat = (p) => { if (!(p in table)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); return table[p]; };
  assert.deepEqual(maskBreaches(7, mounts, { stat }), []);
  table[`${root}/h/.claude`] = dir(3); // the host replaced the whole directory
  assert.deepEqual(maskBreaches(7, mounts, { stat }), ["/h/.claude"]);
});

// PR #447 review, finding 1: a credential store INSIDE a login directory is dropped from the
// deduped list (the login tmpfs covers it) but must never be bound back over that tmpfs, and
// neither may a link to the container-engine storage mask.
test("a store inside a login directory, or a link to the container storage, is never bound back", async () => {
  await withHome((home) => {
    const env = standardLayout(home, { root: path.join(home, ".claude", "cg") });
    mkdirSync(path.join(home, ".local", "share", "containers", "storage"), { recursive: true });
    symlinkSync(path.join(home, ".local", "share", "containers"), path.join(env.CODEX_HOME, "store-link"));
    return env;
  }, (home, env) => {
    const t = adminTarget("cred-nested-store");
    const sources = passthroughOf(t).map((m) => m.source);
    assert.ok(!sources.some((s) => s === env.CHANNELGATE_DIR || s.startsWith(`${env.CHANNELGATE_DIR}${path.sep}`)), "the runtime root under ~/.claude is not bound back");
    assert.ok(!sources.some((s) => s.includes(path.join(".local", "share", "containers"))), "the container storage is not bound back");
    assert.ok(masksOf(t).some((m) => m.target === env.CLAUDE_CONFIG_DIR && m.type === "tmpfs"), "the login directory is masked");
    assert.ok(sources.includes(path.join(env.CLAUDE_CONFIG_DIR, "projects")), "ordinary entries are still bound back");
  });
});

// Finding 2: the login directory is masked whether or not the login file exists yet, so a first
// login (or a logout then login) on the host never appears inside a running container.
test("a login directory without its login file is still masked", async () => {
  await withHome((home) => {
    const env = standardLayout(home);
    rmSync(path.join(env.CODEX_HOME, "auth.json"));
    rmSync(path.join(env.CLAUDE_CONFIG_DIR, ".credentials.json"));
    return env;
  }, (home, env) => {
    const before = adminTarget("cred-first-login");
    for (const login of [path.join(env.CLAUDE_CONFIG_DIR, ".credentials.json"), path.join(env.CODEX_HOME, "auth.json")]) {
      const hider = masksOf(before).find((m) => m.hides?.includes(login));
      assert.equal(hider?.target, path.dirname(login), `${login} is hidden before it exists`);
    }
    touch(path.join(env.CODEX_HOME, "auth.json"));
    touch(path.join(env.CLAUDE_CONFIG_DIR, ".credentials.json"));
    const after = adminTarget("cred-first-login");
    assert.equal(containerMountFingerprint(after), containerMountFingerprint(before), "a first login changes nothing the container mounts");
  });
});

// Finding 3: SQLite sidecars come and go with every host Codex session; they are never bound
// back, and the passthrough list is not part of either fingerprint (a stale view, not a leak).
test("Codex SQLite churn and new top-level entries do not move either fingerprint", async () => {
  await withHome((home) => {
    const env = standardLayout(home);
    touch(path.join(env.CODEX_HOME, "state_5.sqlite"));
    return env;
  }, (home, env) => {
    const before = adminTarget("cred-wal");
    touch(path.join(env.CODEX_HOME, "state_5.sqlite-wal"));
    touch(path.join(env.CODEX_HOME, "state_5.sqlite-shm"));
    mkdirSync(path.join(env.CLAUDE_CONFIG_DIR, "skills"), { recursive: true });
    const after = adminTarget("cred-wal");
    const names = passthroughOf(after).map((m) => path.basename(m.target));
    for (const name of ["state_5.sqlite", "state_5.sqlite-wal", "state_5.sqlite-shm"]) assert.ok(!names.includes(name), `${name} is not bound back`);
    assert.ok(names.includes("skills"), "a new ordinary entry is listed for the next create");
    assert.equal(containerMountFingerprint(after), containerMountFingerprint(before));
    assert.equal(containerFingerprint(after), containerFingerprint(before));
  });
});

// Finding 6: a symlinked login file is hidden in the directory the refresh renames into, and
// its target elsewhere in the home keeps its own /dev/null bind.
test("a symlinked login file stays hidden after a refresh replaces the link", async () => {
  await withHome((home) => {
    const env = standardLayout(home);
    const login = path.join(env.CLAUDE_CONFIG_DIR, ".credentials.json");
    rmSync(login);
    touch(path.join(home, "secrets", "claude.json"));
    symlinkSync(path.join(home, "secrets", "claude.json"), login);
    return env;
  }, (home, env) => {
    const t = adminTarget("cred-symlink-login");
    const login = path.join(env.CLAUDE_CONFIG_DIR, ".credentials.json");
    assert.equal(masksOf(t).find((m) => m.hides?.includes(login))?.target, env.CLAUDE_CONFIG_DIR);
    const target = byTarget(masksOf(t))[path.join(home, "secrets", "claude.json")];
    assert.equal(target?.type, "bind-file");
    assert.equal(target?.source, MASK_FILE_SOURCE);
  });
});

// Review 2, finding 1 (BLOCKER): a login file that is a link to a SIBLING in the same directory.
// The directory mask hides the link, but the passthrough loop used to bind the sibling — the
// real credential — back read-write. Fails on 1fc66a46.
test("a login file linked to a sibling in its own directory: the sibling is hidden and never bound back", async () => {
  await withHome((home) => {
    const env = standardLayout(home);
    for (const [dir, name, real] of [[env.CLAUDE_CONFIG_DIR, ".credentials.json", ".credentials.work.json"], [env.CODEX_HOME, "auth.json", "auth.work.json"]]) {
      rmSync(path.join(dir, name));
      touch(path.join(dir, real), "placeholder login");
      symlinkSync(real, path.join(dir, name));
    }
    return env;
  }, (home, env) => {
    const t = adminTarget("cred-sibling-link");
    for (const real of [path.join(env.CLAUDE_CONFIG_DIR, ".credentials.work.json"), path.join(env.CODEX_HOME, "auth.work.json")]) {
      assert.ok(!t.container.mounts.some((m) => m.source === real || m.target === real), `${real} is neither a mount source nor a target`);
      assert.equal(masksOf(t).find((m) => m.hides?.includes(real))?.target, path.dirname(real), `${real} is hidden by its directory mask`);
      // What actually reaches the container CLI: no -v names the real login file.
      const args = buildCreateArgs(t, { uidStrategy: "keep-id", supportsInit: true }, { fingerprint: "c1-test" });
      assert.ok(!args.some((arg) => String(arg).includes(path.basename(real))), `no create argument names ${path.basename(real)}`);
    }
    // Ordinary entries are still bound back.
    assert.ok(passthroughOf(t).some((m) => m.target === path.join(env.CLAUDE_CONFIG_DIR, "projects")));
    assert.ok(passthroughOf(t).some((m) => m.target === path.join(env.CODEX_HOME, "sessions")));
  });
});

// Review 2, finding 2: a login directory that does not exist yet is created inside the home, never
// outside it or through a link that leaves it, and is then masked.
test("ensureOperatorLoginDirs creates a missing login directory only inside the home", () => {
  const home = tempDir("cg-op-home-mk-");
  const outside = tempDir("cg-op-outside-mk-");
  symlinkSync(outside, path.join(home, "escape"));
  const candidates = [
    { path: path.join(home, "cfg", "claude", ".credentials.json"), dir: false, renamed: true, reason: "c" },
    { path: path.join(home, "escape", "codex", "auth.json"), dir: false, renamed: true, reason: "x" },
    { path: path.join(outside, "elsewhere", "auth.json"), dir: false, renamed: true, reason: "o" },
    { path: path.join(home, "store", "settings.json"), dir: false, reason: "not a login file" },
  ];
  assert.deepEqual(ensureOperatorLoginDirs(home, { candidates }), [path.join(home, "cfg", "claude")]);
  assert.equal(statSync(path.join(home, "cfg", "claude")).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(outside), [], "nothing is created through a link that leaves the home, or outside it");
  assert.equal(existsSync(path.join(home, "store")), false, "only login directories are created");
  assert.deepEqual(ensureOperatorLoginDirs(home, { candidates }), [], "idempotent");
  const masks = operatorHomeCredentialMasks(home, { candidates });
  assert.equal(masks.find((m) => m.type === "tmpfs")?.target, path.join(home, "cfg", "claude"), "the created directory is masked");
});

test("a first host sign-in into a directory the gateway created stays hidden and changes no fingerprint", async () => {
  await withHome((home) => ({ HOME: home, CHANNELGATE_DIR: path.join(home, ".channelgate"), CLAUDE_CONFIG_DIR: path.join(home, "alt", "claude"), CODEX_HOME: path.join(home, "alt", "codex") }), (home, env) => {
    const before = adminTarget("cred-first-sign-in");
    touch(path.join(env.CLAUDE_CONFIG_DIR, ".credentials.json"));
    touch(path.join(env.CODEX_HOME, "auth.json"));
    const after = adminTarget("cred-first-sign-in");
    for (const login of [path.join(env.CLAUDE_CONFIG_DIR, ".credentials.json"), path.join(env.CODEX_HOME, "auth.json")]) {
      assert.equal(masksOf(before).find((m) => m.hides?.includes(login))?.target, path.dirname(login));
    }
    assert.equal(containerMountFingerprint(after), containerMountFingerprint(before));
  });
});

// PR #447 review 3, observation 4: without an OS keyring Codex stores MCP OAuth tokens in
// `$CODEX_HOME/.credentials.json`. It is hidden by the Codex login-directory mask, never bound back.
test("Codex's MCP OAuth fallback store is hidden with the Codex login, never bound back", async () => {
  await withHome((home) => {
    const env = standardLayout(home);
    touch(path.join(env.CODEX_HOME, ".credentials.json"), "placeholder");
    touch(path.join(env.CODEX_HOME, "config.toml"), "placeholder");
    return env;
  }, (home, env) => {
    const oauth = path.join(env.CODEX_HOME, ".credentials.json");
    const t = adminTarget("codex-mcp-oauth");
    const hider = masksOf(t).find((m) => m.hides?.includes(oauth));
    assert.equal(hider?.target, env.CODEX_HOME, "hidden by the Codex directory mask");
    assert.ok(hider.hides.includes(path.join(env.CODEX_HOME, "auth.json")));
    assert.ok(!t.container.mounts.some((m) => m.kind === "mask-passthrough" && (m.source === oauth || m.target === oauth)), "never bound back");
    assert.ok(passthroughOf(t).some((m) => m.target === path.join(env.CODEX_HOME, "config.toml")), "other entries still are");
    // One login directory for both CLIs: the shared name is listed once.
    const shared = credentialMaskCandidates({ home, env: { CODEX_HOME: env.CLAUDE_CONFIG_DIR } })
      .filter((c) => c.path === path.join(env.CLAUDE_CONFIG_DIR, ".credentials.json"));
    assert.equal(shared.length, 1);
  });
});
