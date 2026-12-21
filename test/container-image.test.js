// The image CONTRACT: the paths the backend hands the engines must be paths the build actually
// puts in the image, and the pins the Containerfile bakes in must be the pins the repo declares.
// These are the assertions that catch "helperCommand points at a file that is not in the image" —
// a class of bug that otherwise only shows up as an MCP server silently failing to start.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (rel) => readFileSync(path.join(repoRoot, rel), "utf8");

const { IMAGE_HELPERS, CONTAINER_BIN_DIR, CONTAINER_BUNDLE_ROOT, CONTAINER_PATH, CONTAINER_HOME, CONTAINER_SOCKET_DIR,
  CONTAINER_BROWSERS_DIR, CONTAINER_CHROMIUM } =
  await import("../src/runtimes/container/image-paths.js");

// The build: the script, and the side-effect-free module that holds its `build` argument list.
const buildScript = `${read("scripts/build-image.mjs")}\n${read("scripts/image-build-args.mjs")}`;
const containerfile = read("containers/Containerfile");
const versions = JSON.parse(read("containers/versions.json"));
const pkg = JSON.parse(read("package.json"));

// The build's declared inputs: the ONE list scripts/build-image.mjs stages and the daemon digests.
const { BUNDLE_ENTRIES, SOCKET_BRIDGE, VERBATIM_HELPERS, resolveBundleClosure, stagedSourceFiles, bundleDigest } =
  await import("../src/runtimes/container/image-bundle.js");

function importClosure(entries) {
  const patterns = [
    /(?:^|[\n;])\s*(?:import|export)\s[^;]*?from\s*["']([^"']+)["']/g,
    /(?:^|[\n;])\s*import\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  const files = new Set();
  const queue = [...entries];
  while (queue.length) {
    const rel = queue.shift();
    if (files.has(rel)) continue;
    files.add(rel);
    const source = read(rel);
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(source))) {
        const spec = match[1];
        if (spec.startsWith("node:") || !spec.startsWith(".")) continue;
        queue.push(path.relative(repoRoot, path.resolve(path.dirname(path.join(repoRoot, rel)), spec)));
      }
    }
  }
  return [...files];
}

test("every helper the backend hands an engine is a path the build actually stages", () => {
  const closure = importClosure(BUNDLE_ENTRIES);
  for (const helper of VERBATIM_HELPERS) {
    assert.ok(existsSync(path.join(repoRoot, helper.source)), `${helper.source} must exist to be staged`);
  }

  // bundle/ mirrors src/ with the prefix stripped; bin/ is containers/bin plus the staged bridges.
  const staged = new Set([
    ...closure.map((rel) => `${CONTAINER_BUNDLE_ROOT}/${rel.replace(/^src\//, "")}`),
    ...VERBATIM_HELPERS.map((helper) => `${CONTAINER_BUNDLE_ROOT}/${helper.dest}`),
  ]);
  for (const name of readdirSyncSafe(path.join(repoRoot, "containers", "bin"))) {
    staged.add(`${CONTAINER_BIN_DIR}/${name}`);
  }
  for (const [name, helper] of Object.entries(IMAGE_HELPERS)) {
    for (const arg of helper.args) {
      assert.ok(staged.has(arg), `helperCommand("${name}") points at ${arg}, which the image build does not stage`);
    }
  }
});

test("the image bundle stays minimal: no settings, no database, no engine registry inside a container", () => {
  const closure = importClosure(BUNDLE_ENTRIES);
  for (const forbidden of ["src/config/settings.js", "src/db/index.js", "src/engines/registry.js", "src/gateway/run.js"]) {
    assert.ok(!closure.includes(forbidden), `${forbidden} must not ship in the channel image — it reads state a container cannot see`);
  }
  assert.ok(closure.length <= 12, `the image bundle grew to ${closure.length} modules: ${closure.join(", ")}`);
});

test("pins: the image installs the same mcp-remote the daemon depends on, and every ARG is declared", () => {
  assert.equal(versions.npm["mcp-remote"], pkg.dependencies["mcp-remote"], "the image's mcp-remote pin has drifted from package.json");
  for (const [name, pin] of Object.entries(versions.npm)) {
    assert.match(pin, /^\d+\.\d+\.\d+/, `${name} must be pinned to an exact version, got "${pin}"`);
  }
  for (const [name, pin] of Object.entries(versions.python)) {
    assert.match(pin, /^\d+(?:\.\d+){2,3}$/, `${name} must be pinned to an exact version, got "${pin}"`);
  }
  assert.equal(versions.whisperModel, "small");
  assert.match(String(versions.imageSpecVersion), /^\d+\.\d+\.\d+$/);
  for (const arg of ["UID", "GID", "CLAUDE_VERSION", "CODEX_VERSION", "MCP_REMOTE_VERSION", "MAKE_CLI_VERSION", "VERCEL_VERSION", "SUPABASE_VERSION", "OPENCV_VERSION", "FASTER_WHISPER_VERSION", "WHISPER_MODEL", "PLAYWRIGHT_VERSION", "AGENT_BROWSER_VERSION", "VSCODE_SERVERS", "IMAGE_SPEC_VERSION"]) {
    assert.ok(new RegExp(`ARG ${arg}\\b`).test(containerfile), `containers/Containerfile is missing ARG ${arg}`);
    assert.ok(buildScript.includes(`${arg}=`), `scripts/build-image.mjs never passes --build-arg ${arg}`);
  }
});

test("the default channel image uses the Node 24 LTS base declared by its pins", () => {
  assert.equal(versions.base, "node:24-bookworm-slim");
  assert.match(containerfile, new RegExp(`^FROM ${versions.base}$`, "m"));
});

test("every channel image includes the pinned official Make CLI before switching to the agent user", () => {
  assert.match(versions.npm["@makehq/cli"], /^\d+\.\d+\.\d+$/);
  assert.match(buildScript, /MAKE_CLI_VERSION=\$\{npmPins\["@makehq\/cli"\]\}/);
  const install = containerfile.indexOf('"@makehq/cli@${MAKE_CLI_VERSION}"');
  assert.ok(install > containerfile.indexOf("RUN npm install -g --no-fund --no-audit"));
  assert.ok(install < containerfile.indexOf("USER agent"), "the shared CLI must be root-owned");
  assert.doesNotMatch(containerfile, /make-cli login|MAKE_API_KEY=/, "the image never embeds or inherits a login");
});

// Shared VS Code servers (spec 1.5.0). Every channel someone opened an editor in used to hold its
// own ~650 MB server in its HOME volume; the image now carries each pinned version ONCE.
test("each shared VS Code server is pinned to a commit and to VS Code's own published sha256", () => {
  assert.ok(Array.isArray(versions.vscodeServers) && versions.vscodeServers.length >= 1, "at least one shared server is pinned");
  const commits = new Set();
  for (const server of versions.vscodeServers) {
    assert.match(server.version, /^\d+\.\d+\.\d+$/, "a human-readable VS Code version accompanies the commit");
    assert.match(server.commit, /^[0-9a-f]{40}$/, `${server.version}: the commit is a full 40-hex sha`);
    assert.match(server.serverSha256, /^[0-9a-f]{64}$/, `${server.version}: server-linux-x64 sha256`);
    assert.match(server.cliSha256, /^[0-9a-f]{64}$/, `${server.version}: cli-alpine-x64 sha256`);
    assert.ok(!commits.has(server.commit), `${server.version} is listed twice`);
    commits.add(server.commit);
  }
  // The build passes commit:serverSha256:cliSha256 triples, in that order.
  assert.match(buildScript, /\$\{v\.commit\}:\$\{v\.serverSha256\}:\$\{v\.cliSha256\}/);
});

test("the image refuses a VS Code download that does not match its pin", () => {
  // A mismatched hash, a server built for another commit, or a missing binary is a BUILD failure —
  // never an image that quietly ships a different editor.
  assert.match(containerfile, /echo "\$server_sha  \/tmp\/vscode-server\.tgz" \| sha256sum -c -/);
  assert.match(containerfile, /echo "\$cli_sha  \/tmp\/vscode-cli\.tgz" \| sha256sum -c -/);
  assert.match(containerfile, /test "\$\(node -p "require\('\$dir\/server\/product\.json'\)\.commit"\)" = "\$commit"/);
  assert.match(containerfile, /test -x "\$dir\/server\/bin\/code-server"/);
  assert.match(containerfile, /test -x "\$dir\/cli\/code"/);
  // Root-owned and read-only for everyone else, like the shared browsers: a channel runs the
  // server but can never replace it for the next channel.
  assert.match(containerfile, /chmod -R a\+rX,go-w \/opt\/channelgate\/vscode-server/);
  // Before the helper COPY, so a helper change does not re-download ~450 MB.
  assert.ok(containerfile.indexOf("ARG VSCODE_SERVERS") < containerfile.indexOf("COPY --chown=root:root bin/"), "the VS Code layer sits above the frequently-changing helpers");
});

test("the image carries no SSH host private key: deleted in the very step that installs sshd", () => {
  // openssh-server's post-install writes /etc/ssh/ssh_host_*_key. cg-sshd never reads them — it
  // makes each channel its own key and runs `sshd -h` on it — but a baked key would be the same
  // secret in every channel container and public in the release image archive. `docker save`
  // ships every layer, so deleting it in a LATER step would still publish it.
  const install = containerfile.split(/\n(?=RUN )/).find((step) => /apt-get install[^\n]*\n?[^\n]*openssh-server/.test(step));
  assert.ok(install, "a RUN step installs openssh-server");
  assert.match(install, /rm -f \/etc\/ssh\/ssh_host_\*_key \/etc\/ssh\/ssh_host_\*_key\.pub/);
  assert.match(read("containers/bin/cg-sshd"), /exec \/usr\/sbin\/sshd -i -e -f "\$dir\/sshd_config" -h "\$key"/);
});

test("cg-sshd tightens a newly generated host key before publishing it", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cg-sshd-key-mode-"));
  try {
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(dir, "sshd_config"), "HostKey host_key\n");
    // Simulate a key generator whose output inherits a group-readable bind-mount ACL.
    const keygen = path.join(bin, "ssh-keygen");
    writeFileSync(keygen, '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do if [ "$1" = -f ]; then key="$2"; break; fi; shift; done\nprintf private > "$key"\nprintf public > "$key.pub"\nchmod 640 "$key"\n');
    chmodSync(keygen, 0o755);
    spawnSync("sh", [path.join(repoRoot, "containers/bin/cg-sshd")], {
      env: { ...process.env, CG_SSH_DIR: dir, PATH: `${bin}:${process.env.PATH}` },
      input: "",
      timeout: 2000,
    });
    const key = path.join(dir, "host_key");
    assert.ok(existsSync(key), "the generated key is published");
    assert.equal(statSync(key).mode & 0o777, 0o600, "sshd receives a private key only the owner can read");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cg-init links the shared servers into the volume without ever deleting someone's install", () => {
  const init = readFileSync(path.join(repoRoot, "containers", "bin", "cg-init"), "utf8");
  for (const layout of ['"$VSCODE_HOME/bin/$commit"', '"$VSCODE_HOME/cli/servers/Stable-$commit/server"', '"$VSCODE_HOME/code-$commit"']) {
    assert.ok(init.includes(`ln -s`) && init.includes(layout), `links ${layout}`);
  }
  // Never replaces a real directory or file: every link is guarded by an existence check.
  assert.match(init, /\[ -e "\$VSCODE_HOME\/bin\/\$commit" \] \|\| \[ -L "\$VSCODE_HOME\/bin\/\$commit" \] \|\| ln -s/);
  // The only removal: a link THIS script made (it points into the shared tree) that no longer resolves.
  assert.match(init, /"\$VSCODE_SHARED"\/\*\) \[ -e "\$link" \] \|\| rm -f "\$link"/);
  assert.doesNotMatch(init, /rm -rf/, "cg-init never removes a directory");
  assert.match(init, /\.cg-no-shared-server/, "a channel can opt out");
  // It must never stop the container from starting.
  assert.match(init, /exec "\$@"\s*$/);
});

test("npm run setup builds the channel image as part of the install, and can be told not to", () => {
  const install = readFileSync(path.join(repoRoot, "scripts", "install.sh"), "utf8");
  assert.match(install, /node scripts\/build-image\.mjs/, "install.sh must build the channel image");
  assert.match(install, /--skip-image/, "install.sh must accept --skip-image for a deferred build");
  assert.match(install, /CG_BUILD_IMAGE/, "install.sh must honor CG_BUILD_IMAGE for unattended installs");
  assert.match(install, /npm run build:image/, "a skipped or failed build must name the manual remedy");
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(pkg.scripts.setup, "bash scripts/install.sh");
  assert.equal(pkg.scripts["build:image"], "node scripts/build-image.mjs");
});

test("the image ships the complete local video-understanding toolchain", () => {
  assert.match(containerfile, /\bffmpeg\b/, "ffmpeg/ffprobe must be installed from the distro");
  assert.match(containerfile, /opencv-python-headless==\$\{OPENCV_VERSION\}/);
  assert.match(containerfile, /faster-whisper==\$\{FASTER_WHISPER_VERSION\}/);
  assert.match(containerfile, /WhisperModel\('\$\{WHISPER_MODEL\}'/);
  assert.match(containerfile, /HF_HOME=\/opt\/channelgate\/models\/huggingface/);
  assert.match(containerfile, /chmod -R a\+rX \/opt\/channelgate\/models/);
});

// A channel could not open a web page before this: no browser in the image, and — the part that
// cost the time — none of Chrome's shared libraries either, so a browser downloaded into the
// channel's own HOME volume died on `libnspr4.so` with no root available to install it. These
// assertions are the contract that keeps both halves in the image.
test("the image ships a browser and the libraries it needs to actually start", () => {
  assert.match(containerfile, /playwright@\$\{PLAYWRIGHT_VERSION\}/, "the pinned Playwright must be installed in the image");
  assert.match(containerfile, /agent-browser@\$\{AGENT_BROWSER_VERSION\}/, "the pinned browser driver must be installed in the image");
  // --with-deps is the ONLY maintained source of truth for the distro dependency set. A hand-copied
  // library list is what rots silently: it passes the build and fails at the first navigation.
  assert.match(containerfile, /playwright install --with-deps chromium/, "the image must install Chrome's distro dependencies via --with-deps, never a hand-copied library list");
  // Proven at BUILD time: `--version` dynamically links the binary, so a missing library fails the
  // build instead of surfacing months later as a channel that cannot browse.
  assert.match(containerfile, new RegExp(`${CONTAINER_CHROMIUM.replace(/\//g, "\\/")} --version`), "the build must launch the browser once so a missing shared library fails the build");
});

test("browsers are shared, root-owned, and never addressed by revision", () => {
  assert.ok(containerfile.includes(`PLAYWRIGHT_BROWSERS_PATH=${CONTAINER_BROWSERS_DIR}`), "PLAYWRIGHT_BROWSERS_PATH drifted from src/runtimes/container/image-paths.js");
  // Under /opt, not the per-channel HOME volume: one ~400 MB copy for every channel instead of one
  // each, and a channel can drive the browser but cannot replace it.
  assert.ok(CONTAINER_BROWSERS_DIR.startsWith(`${CONTAINER_BUNDLE_ROOT}/`), "the browsers must live in the root-owned bundle root");
  assert.ok(!CONTAINER_BROWSERS_DIR.startsWith(`${CONTAINER_HOME}/`), "browsers in the HOME volume would be per-channel and channel-writable");
  assert.match(containerfile, /chmod -R a\+rX \/opt\/channelgate\/browsers/, "the agent user must be able to read the root-owned browsers");
  // The chromium revision is a function of the Playwright version, so the build resolves the real
  // executable and pins a stable symlink. A revision literal anywhere else is a time bomb: it
  // survives the version bump that invalidates it.
  assert.match(containerfile, new RegExp(`ln -sf[\\s\\S]{0,200}${CONTAINER_CHROMIUM.replace(/\//g, "\\/")}`), "the build must resolve the executable and link it at the stable path");
  assert.doesNotMatch(containerfile, /chromium[-_][0-9]{3,}/, "the Containerfile must not name a chromium revision");
  assert.doesNotMatch(read("src/runtimes/container/image-paths.js"), /chromium[-_][0-9]{3,}/, "the image contract must not name a chromium revision");
});

test("agent-browser is pointed at the image's browser, not left to discover one", () => {
  // Without this the driver falls back to whatever it can find in the channel's HOME volume — i.e.
  // the exact unmanaged download whose missing libraries started all of this.
  assert.ok(containerfile.includes(`AGENT_BROWSER_EXECUTABLE_PATH=${CONTAINER_CHROMIUM}`), "AGENT_BROWSER_EXECUTABLE_PATH must point at the image's stable chromium path");
  const finalEnv = containerfile.slice(containerfile.indexOf("ENV CG_RUNTIME=container"));
  assert.match(finalEnv, /AGENT_BROWSER_EXECUTABLE_PATH=/, "the variable must be set in the image's final ENV so every exec inherits it");
});

test("the Containerfile bakes in exactly the paths the backend declares", () => {
  assert.ok(containerfile.includes(`PATH=${CONTAINER_PATH}`), "PATH drifted from src/runtimes/container/image-paths.js");
  assert.ok(containerfile.includes(`HOME=${CONTAINER_HOME}`));
  assert.ok(containerfile.includes(`${CONTAINER_BIN_DIR}/`), "the helper bin dir is not created in the image");
  // The HOME subdirectories MUST exist in the image: a brand-new named volume is seeded from it,
  // and the Codex auth FILE mount would otherwise make the runtime create /home/agent/.codex
  // root-owned — which silently breaks Codex's session writes (verified on podman 5.7).
  assert.match(containerfile, /install -d -o agent -g agent[^\n]*\/home\/agent\/\.codex/);
  assert.match(containerfile, /install -d -o agent -g agent[^\n]*\/home\/agent\/\.claude/);
  assert.ok(containerfile.includes("cg-init"), "cg-init must be the container's command so it runs on every start");
  assert.ok(containerfile.includes("tini"), "tini reaps the orphans a long-lived agent container produces");
  assert.equal(CONTAINER_SOCKET_DIR, "/run/channelgate");
});

test("the container-side helper scripts are present, executable and POSIX-sh clean", async () => {
  const { spawnSync } = await import("node:child_process");
  const binDir = path.join(repoRoot, "containers", "bin");
  const expected = ["cg-exec", "cg-probe", "cg-signal", "cg-sweep", "cg-init", "cg-mcp-bridge", "cg-sshd", "cg-egress-connect"];
  for (const name of expected) {
    const file = path.join(binDir, name);
    assert.ok(existsSync(file), `containers/bin/${name} is missing`);
    assert.ok(statSync(file).mode & 0o111, `containers/bin/${name} is not executable`);
    const source = readFileSync(file, "utf8");
    assert.ok(source.startsWith("#!/bin/sh"), `containers/bin/${name} must be POSIX sh`);
    const parsed = spawnSync("sh", ["-n", file], { encoding: "utf8" });
    assert.equal(parsed.status, 0, `containers/bin/${name}: ${parsed.stderr}`);
  }
  // The run wrapper is what makes probe/signal reach a whole process tree from a separate exec.
  const cgExec = readFileSync(path.join(binDir, "cg-exec"), "utf8");
  assert.match(cgExec, /setsid -w/, "cg-exec must keep the run in the foreground so exit codes and stdio stay the engine's");
  assert.match(cgExec, /\$d\/\$0\.pid/, "cg-exec must record the group leader's pid for cg-probe/cg-signal");
  const cgSignal = readFileSync(path.join(binDir, "cg-signal"), "utf8");
  assert.match(cgSignal, /-\$pid/, "cg-signal must address the whole process group");
  assert.match(cgSignal, /\/proc\/\[0-9\]\*/, "cg-signal must walk /proc to find what escaped the run's group");
  // A sweep must reach exactly what a stop reaches, so it goes through cg-signal rather than
  // repeating the walk — two copies of this would drift.
  assert.match(readFileSync(path.join(binDir, "cg-sweep"), "utf8"), /cg-signal/, "cg-sweep must sweep through cg-signal");
  for (const name of ["cg-exec", "cg-probe", "cg-signal", "cg-sweep"]) {
    assert.match(readFileSync(path.join(binDir, name), "utf8"), /CG_RUN_DIR:-\/run\/cg/, `containers/bin/${name} must read the pidfile dir from CG_RUN_DIR, defaulting to /run/cg`);
  }
  const init = readFileSync(path.join(binDir, "cg-init"), "utf8");
  assert.doesNotMatch(init, /cp .*\.credentials\.json/, "cg-init must never copy a Claude login into the container (2026-09-02 incident)");
  assert.match(init, /setup-token/, "cg-init documents the token-only rule");
});

// ── The stop path, executed for real ──────────────────────────────────────────────────────────
// A run's process GROUP is not the whole run: Claude Code's Bash tool puts its shell in a new
// session AND a new process group, so `kill -- -<leader>` reported success while the tool's shell
// kept going and its command ran to completion minutes after the turn was reported stopped (live,
// CTR-11). Reading the scripts cannot catch that, so this runs the real `cg-exec` and `cg-signal`
// against the kernel's own /proc, with the pidfile directory pointed at a temp dir so no root and
// no container are needed. `setsid <cmd> &` from the run's shell reproduces the escape exactly:
// same parent, new session, new process group.
test(
  "cg-signal stops a child that escaped the run's process group and session",
  { skip: process.platform === "linux" ? false : "the container-side helpers are Linux-only" },
  async () => {
    const { spawn, spawnSync } = await import("node:child_process");
    const { tempDir } = await import("./helpers.js");

    const stat = (pid) => {
      let raw;
      try {
        raw = readFileSync(`/proc/${pid}/stat`, "utf8");
      } catch {
        return null;
      }
      // `comm` is unquoted and may hold spaces and parentheses: the fields start after the LAST ")".
      const fields = raw.slice(raw.lastIndexOf(") ") + 2).split(" ");
      return { state: fields[0], ppid: Number(fields[1]), pgrp: Number(fields[2]), session: Number(fields[3]) };
    };
    const alive = (pid) => {
      const s = stat(pid);
      return Boolean(s) && s.state !== "Z";
    };
    const readPid = (file) => {
      try {
        const value = Number(readFileSync(file, "utf8").trim());
        return Number.isInteger(value) && value > 0 ? value : null;
      } catch {
        return null;
      }
    };
    const waitFor = async (fn, ms = 5000) => {
      const deadline = Date.now() + ms;
      for (;;) {
        const value = fn();
        if (value) return value;
        if (Date.now() > deadline) return null;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };

    const runDir = tempDir("cg-run-");
    const runId = `run-escape-${process.pid}`;
    const escapedFile = path.join(runDir, "escaped.pid");
    const env = { ...process.env, CG_RUN_DIR: runDir };
    const bin = (name) => path.join(repoRoot, "containers", "bin", name);

    const client = spawn(
      bin("cg-exec"),
      // Publish readiness from INSIDE the new session. The parent's `$!` is available before
      // setsid has run, so recording it there can race the process-group assertions under load.
      [runId, "/bin/sh", "-c", 'setsid /bin/sh -c \'echo $$ > "$1"; exec sleep 300\' cg-escaped "$1" & wait', "cg-test", escapedFile],
      { env, stdio: "ignore" },
    );
    let leader = null;
    let escaped = null;
    try {
      leader = await waitFor(() => readPid(path.join(runDir, `${runId}.pid`)));
      assert.ok(leader, "cg-exec never recorded the run leader's pid");
      escaped = await waitFor(() => readPid(escapedFile));
      assert.ok(escaped, "the run never started the escaping child");
      const escapedStat = await waitFor(() => stat(escaped));
      const leaderStat = stat(leader);
      assert.ok(leaderStat && escapedStat, "both processes must be running before the stop");
      assert.equal(leaderStat.session, leader, "cg-exec must make the run leader a session leader");
      assert.equal(escapedStat.ppid, leader, "the escapee must still be the leader's child when the stop arrives");
      assert.notEqual(escapedStat.pgrp, leaderStat.pgrp, "the child must have left the run's process group, or this proves nothing");
      assert.notEqual(escapedStat.session, leaderStat.session, "the child must have left the run's session, or this proves nothing");

      const signalled = spawnSync(bin("cg-signal"), [runId, "TERM"], { env, encoding: "utf8" });
      assert.equal(signalled.status, 0, `cg-signal must report delivery: ${signalled.stderr}`);
      assert.equal(signalled.stderr, "", "cg-signal must stay quiet on stderr");

      const stopped = await waitFor(() => (!alive(leader) && !alive(escaped) ? true : null));
      assert.ok(stopped, `a stop must leave nothing behind (leader alive=${alive(leader)}, escapee alive=${alive(escaped)})`);
    } finally {
      for (const pid of [escaped, leader]) {
        if (!pid || !alive(pid)) continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
      client.kill("SIGKILL");
    }
  },
);

function readdirSyncSafe(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

// ── When an update has to rebuild the image ───────────────────────────────────────────────────
// The channel image is the toolchain a container channel actually runs, and nothing rebuilt it on
// update: `containers/` could change or the spec could be bumped and every container channel kept
// running the old image until an operator read the boot warning. scripts/update-runner.mjs asks
// this decision; it is pure so the three conditions are testable without a CLI or a build.
const { needsImageBuild, isImageSourcePath, CONTAINER_DEFAULT_IMAGE, IMAGE_SOURCE_PREFIX } =
  await import("../src/runtimes/container/image.js");

test("needsImageBuild builds when the image spec moved, the sources changed, or nothing is built", () => {
  const current = { changedPaths: ["src/gateway/run.js"], builtSpecVersion: "1.1.1", expectedSpecVersion: "1.1.1" };

  assert.equal(needsImageBuild(current), false, "an update that touches neither the image sources nor the spec builds nothing");
  assert.equal(needsImageBuild({ ...current, expectedSpecVersion: "1.2.0" }), true, "a bumped spec version must rebuild");
  assert.equal(needsImageBuild({ ...current, builtSpecVersion: "1.0.0" }), true, "an image older than this checkout must rebuild");
  assert.equal(needsImageBuild({ ...current, builtSpecVersion: "" }), true, "no image built at all must build one");
  assert.equal(
    needsImageBuild({ ...current, changedPaths: ["src/gateway/run.js", "containers/Containerfile"] }),
    true,
    "a change under containers/ must rebuild even at the same spec version",
  );
  assert.equal(needsImageBuild({ ...current, changedPaths: ["containers/versions.json"] }), true, "a pin bump must rebuild");

  // Every install runs containers, so there is no switch that could excuse a missing image: no
  // inputs at all reads as "nothing built" and builds.
  assert.equal(needsImageBuild({}), true, "no inputs at all means no image, which must be built");
  // A candidate whose versions.json could not be read must not trigger a build on every update.
  assert.equal(needsImageBuild({ ...current, expectedSpecVersion: "" }), false);

  assert.equal(isImageSourcePath("containers/bin/cg-exec"), true);
  assert.equal(isImageSourcePath("containers\\bin\\cg-exec"), true, "git diff paths are compared forward-slashed");
  assert.equal(isImageSourcePath("src/runtimes/container/index.js"), false);
  assert.equal(IMAGE_SOURCE_PREFIX, "containers/");
  // The build's default tag and the settings default must name the same image, or an update would
  // rebuild one ref and inspect another.
  assert.ok(buildScript.includes(`tag: "${CONTAINER_DEFAULT_IMAGE.split(":")[0]}"`), "build:image must default to the configured image repo");
  assert.equal(CONTAINER_DEFAULT_IMAGE.endsWith(":latest"), true);
});

// ── Staged helpers make the image stale ───────────────────────────────────────────────────────
// build:image also stages files from src/ (the helper import closure and the verbatim socket bridge,
// egress forwarder and SSH ProxyCommand helper). Before `cg.image.bundle`, a change to one of them
// reached containers only when something under containers/ or a spec bump forced a rebuild.

// A scratch checkout holding containers/, every staged source file and one unrelated src module.
function scratchCheckout() {
  const root = mkdtempSync(path.join(os.tmpdir(), "cg-image-bundle-"));
  const copy = (rel) => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), readFileSync(path.join(repoRoot, rel)));
  };
  cpSync(path.join(repoRoot, "containers"), path.join(root, "containers"), { recursive: true });
  for (const rel of stagedSourceFiles(repoRoot)) copy(rel);
  copy("src/gateway/run.js");
  return root;
}

function builtFrom(desired) {
  return { builtSpecVersion: desired.version, builtDigest: desired.digest, builtBundleDigest: desired.bundleDigest };
}
function expectedFrom(desired) {
  return { expectedSpecVersion: desired.version, expectedDigest: desired.digest, expectedBundleDigest: desired.bundleDigest };
}

test("the staged set is the helper closure plus the verbatim bridges, and the builder stages exactly that", () => {
  const closure = resolveBundleClosure(repoRoot);
  assert.deepEqual(closure.missing, []);
  assert.deepEqual(closure.files, importClosure(BUNDLE_ENTRIES).sort(), "the shared resolver and this test's independent walk agree");
  assert.deepEqual(stagedSourceFiles(repoRoot), [...new Set([...closure.files, ...VERBATIM_HELPERS.map((h) => h.source)])].sort());
  for (const source of ["src/mcp/socket-bridge.js", "src/mcp/egress-forwarder.js", "src/mcp/egress-connect.js", "src/mcp/secret-env-bridge.js"]) {
    assert.ok(stagedSourceFiles(repoRoot).includes(source), `${source} is staged into the image`);
  }
  assert.equal(SOCKET_BRIDGE.dest, "bin/cg-mcp-bridge.mjs");
  // One declaration: the builder imports it rather than keeping a second list that could drift.
  assert.match(buildScript, /from "\.\.\/src\/runtimes\/container\/image-bundle\.js"/);
  assert.match(buildScript, /resolveBundleClosure\(repoRoot, BUNDLE_ENTRIES\)/);
  assert.match(buildScript, /for \(const helper of VERBATIM_HELPERS\)/);
  assert.doesNotMatch(buildScript, /const (BUNDLE_ENTRIES|IMPORT_PATTERNS|SOCKET_BRIDGE_SOURCE|EGRESS_FORWARDER_SOURCE|EGRESS_CONNECT_SOURCE) =/);
  // The labels come from the same function the daemon calls.
  assert.match(buildScript, /const desired = expectedImageBuild\(repoRoot\);/);
  assert.match(buildScript, /IMAGE_BUILD_DIGEST=\$\{desired\.digest\}/);
  assert.match(buildScript, /IMAGE_BUNDLE_DIGEST=\$\{desired\.bundleDigest\}/);
  // The bundle label is declared after the last RUN: a helper-only change must not invalidate the
  // toolchain layers (a changed ARG is a cache miss for every later RUN).
  assert.match(containerfile, /^ARG IMAGE_BUNDLE_DIGEST$/m);
  assert.match(containerfile, /^LABEL cg\.image\.bundle="\$\{IMAGE_BUNDLE_DIGEST\}"$/m);
  const tail = containerfile.slice(containerfile.indexOf("ARG IMAGE_BUNDLE_DIGEST"));
  assert.doesNotMatch(tail, /^(RUN|COPY|ADD) /m);
});

test("a change to a staged helper changes the expected bundle digest and makes needsImageBuild true", async () => {
  const { expectedImageBuild } = await import("../src/runtimes/container/image.js");
  const root = scratchCheckout();
  try {
    const original = expectedImageBuild(root);
    assert.equal(original.bundleDigest, bundleDigest(root));
    assert.equal(original.bundleDigest, expectedImageBuild(repoRoot).bundleDigest, "same bytes, same digest — whatever the checkout path");
    assert.equal(original.digest, expectedImageBuild(repoRoot).digest);
    const built = builtFrom(original);
    assert.equal(needsImageBuild({ changedPaths: [], ...built, ...expectedFrom(original) }), false);

    for (const rel of ["src/mcp/egress-connect.js", "src/mcp/socket-bridge.js", "src/mcp/egress-forwarder.js", "src/engines/child-env.js", "src/gateway/hooks/stop-subagents.mjs"]) {
      const before = readFileSync(path.join(root, rel));
      writeFileSync(path.join(root, rel), `${before}\n// changed\n`);
      const moved = expectedImageBuild(root);
      assert.notEqual(moved.bundleDigest, original.bundleDigest, `${rel} must move the bundle digest`);
      assert.equal(moved.digest, original.digest, "cg.image.digest keeps covering containers/ only");
      assert.equal(moved.version, original.version, "no spec bump is needed");
      assert.equal(needsImageBuild({ changedPaths: [rel], ...built, ...expectedFrom(moved) }), true, `${rel} must rebuild the image`);
      writeFileSync(path.join(root, rel), before);
    }
    assert.equal(expectedImageBuild(root).bundleDigest, original.bundleDigest, "restored bytes restore the digest");

    // A missing staged file is a different digest (the build refuses it), never a thrown health check.
    rmSync(path.join(root, "src/mcp/egress-connect.js"));
    assert.notEqual(expectedImageBuild(root).bundleDigest, original.bundleDigest);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unrelated src change leaves the expected image digests alone and builds nothing", async () => {
  const { expectedImageBuild } = await import("../src/runtimes/container/image.js");
  const root = scratchCheckout();
  try {
    const original = expectedImageBuild(root);
    writeFileSync(path.join(root, "src/gateway/run.js"), `${readFileSync(path.join(root, "src/gateway/run.js"))}\n// changed\n`);
    mkdirSync(path.join(root, "src/mcp/tools"), { recursive: true });
    writeFileSync(path.join(root, "src/mcp/tools/new-tool.js"), "export const x = 1;\n");
    const after = expectedImageBuild(root);
    assert.equal(after.bundleDigest, original.bundleDigest);
    assert.equal(after.digest, original.digest);
    assert.equal(needsImageBuild({ changedPaths: ["src/gateway/run.js", "src/mcp/tools/new-tool.js"], ...builtFrom(original), ...expectedFrom(after) }), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("image diagnostics expose built and desired toolchains and detect legacy unlabeled images", async () => {
  const { createContainerImage, expectedImageBuild, IMAGE_INSPECT_FORMAT } = await import("../src/runtimes/container/image.js");
  const desired = expectedImageBuild(repoRoot);
  let stdout = `sha256:old|${desired.version}`;
  const image = createContainerImage({ cli: { async runWith(_caps, args) {
    assert.equal(args[3], IMAGE_INSPECT_FORMAT);
    return { code: 0, stdout };
  } } });
  const settings = { image: CONTAINER_DEFAULT_IMAGE };
  const old = await image.inspect({}, settings);
  assert.equal(old.needsRebuild, true);
  assert.equal(old.managed, true);
  assert.deepEqual(old.desiredToolchain, desired.toolchain);
  // An image built before the bundle label existed: containers/ matches, the staged helpers are
  // uncertified — stale exactly once.
  stdout = `sha256:new|${desired.version}|${desired.digest}|${JSON.stringify(desired.toolchain)}`;
  const unlabeled = await image.inspect({}, settings, { force: true });
  assert.equal(unlabeled.bundleDigest, "");
  assert.equal(unlabeled.needsRebuild, true, "an image without cg.image.bundle must not certify the staged helpers");
  stdout = `sha256:new|${desired.version}|${desired.digest}|${JSON.stringify(desired.toolchain)}|<no value>`;
  assert.equal((await image.inspect({}, settings, { force: true })).needsRebuild, true, "a missing label reads as <no value>");
  stdout = `sha256:new|${desired.version}|${desired.digest}|${JSON.stringify(desired.toolchain)}|${desired.bundleDigest}`;
  const current = await image.inspect({}, settings, { force: true });
  assert.equal(current.needsRebuild, false);
  assert.equal(current.digest, desired.digest);
  assert.equal(current.bundleDigest, desired.bundleDigest);
  assert.equal(current.desiredBundleDigest, desired.bundleDigest);
  assert.deepEqual(current.toolchain, desired.toolchain);
  const custom = await image.inspect({}, { image: "private.example/runtime:custom" }, { force: true });
  assert.equal(custom.managed, false);
});

// A hand `git pull` that changed a staged helper, then a restart without a build: the built image's
// cg.image.bundle label names the OLD helpers. Settings → Container runtime must say so in words,
// read from the same status /api/health serves (ui/admin-pages/settings/system.ts).
test("a built image whose bundle label is stale reads as needing a rebuild, and Settings says so", async () => {
  const { createContainerImage, expectedImageBuild } = await import("../src/runtimes/container/image.js");
  const { containerRuntimeText } = await import("../ui/admin-pages/settings/system.ts");
  const desired = expectedImageBuild(repoRoot);
  const staleBundle = "0".repeat(desired.bundleDigest.length);
  assert.notEqual(staleBundle, desired.bundleDigest);
  let stdout = `sha256:built|${desired.version}|${desired.digest}|${JSON.stringify(desired.toolchain)}|${staleBundle}`;
  const image = createContainerImage({ cli: { async runWith() { return { code: 0, stdout }; } } });
  const cli = { ok: true, kind: "podman", version: "5.7.0", rootless: true };
  const status = async (ref) => ({ cli, running: 1, image: await image.inspect({}, { image: ref }, { force: true }) });

  const stale = await status(CONTAINER_DEFAULT_IMAGE);
  assert.equal(stale.image.present, true, "the old image is still there to run");
  assert.equal(stale.image.version, desired.version, "no spec bump");
  assert.equal(stale.image.needsRebuild, true);
  assert.match(containerRuntimeText(stale), /Image rebuild required; run Update to retry\./);
  assert.match(containerRuntimeText(stale), new RegExp(`Image ${CONTAINER_DEFAULT_IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} ready\\.`));
  assert.match(containerRuntimeText(await status("private.example/runtime:custom")), /Custom image needs an operator rebuild\./);

  stdout = `sha256:built|${desired.version}|${desired.digest}|${JSON.stringify(desired.toolchain)}|${desired.bundleDigest}`;
  const current = await status(CONTAINER_DEFAULT_IMAGE);
  assert.equal(current.image.needsRebuild, false);
  assert.doesNotMatch(containerRuntimeText(current), /rebuild/i);
});

test("cg-init removes a pre-relay Codex login (one with a refresh token) under the proxy, and nothing else", () => {
  // Run ONLY the Codex block, re-pointed at a scratch file: cg-init itself writes under /home/agent.
  const init = readFileSync(path.join(repoRoot, "containers", "bin", "cg-init"), "utf8");
  const start = init.indexOf("CODEX_AUTH=/home/agent/.codex/auth.json");
  const end = init.indexOf("\nfi\n", start) + 4;
  assert.ok(start > 0 && end > start, "the block exists");
  const dir = mkdtempSync(path.join(os.tmpdir(), "cg-init-codex-"));
  const file = path.join(dir, "auth.json");
  const block = init.slice(start, end).replace("CODEX_AUTH=/home/agent/.codex/auth.json", `CODEX_AUTH=${file}`);
  const run = (egress) => spawnSync("sh", ["-c", block], { env: { PATH: process.env.PATH, CG_EGRESS: egress } });
  try {
    writeFileSync(file, JSON.stringify({ tokens: { access_token: "a", refresh_token: "a-real-looking-refresh" } }));
    run("");
    assert.ok(existsSync(file), "outside proxy mode it is the shared file's business");
    run("proxy");
    assert.ok(!existsSync(file), "a refresh token under the proxy is a leftover: removed");
    writeFileSync(file, JSON.stringify({ tokens: { access_token: "h.p.cgph_r", refresh_token: "" } }, null, 2));
    run("proxy");
    assert.ok(existsSync(file), "the daemon's access-only file stays");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Run ONLY cg-init's agent-browser block, re-pointed at a scratch HOME, under /bin/sh (dash on the
// image's Debian base). Followed by a marker so a test sees that the start would go on to exec.
function runBrowserRunStateBlock(home) {
  const init = readFileSync(path.join(repoRoot, "containers", "bin", "cg-init"), "utf8");
  const marker = "AB_NAMESPACES=/home/agent/.agent-browser/namespaces";
  const start = init.indexOf(marker);
  const end = init.indexOf("\nfi\n", start) + 4;
  assert.ok(start > 0 && end > start, "the block exists");
  const block = init.slice(start, end).replace(marker, `AB_NAMESPACES=${path.join(home, ".agent-browser", "namespaces")}`);
  return spawnSync("/bin/sh", ["-c", `${block}\necho started`], { env: { PATH: process.env.PATH }, encoding: "utf8" });
}

test("cg-init clears agent-browser's dead daemon run-state on every start, and nothing else", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "cg-init-browser-"));
  const ab = path.join(home, ".agent-browser");
  const run = path.join(ab, "namespaces", "cg-slack-qa", "run");
  const other = path.join(ab, "namespaces", "picked-by-hand", "run");
  try {
    mkdirSync(run, { recursive: true });
    mkdirSync(other, { recursive: true });
    mkdirSync(path.join(ab, "namespaces", "cg-slack-qa", "state", "sessions"), { recursive: true });
    const stale = [];
    for (const session of ["p1", "p2"]) {
      for (const suffix of ["pid", "sock", "lock", "version", "engine", "config", "target", "stream"]) {
        const file = path.join(run, `${session}.${suffix}`);
        writeFileSync(file, suffix === "pid" ? "276\n" : "x");
        stale.push(file);
      }
    }
    writeFileSync(path.join(run, ".hidden-lock"), "x");
    stale.push(path.join(run, ".hidden-lock"));
    writeFileSync(path.join(other, "default.pid"), "1\n");
    stale.push(path.join(other, "default.pid"));
    // What must stay: saved state, the user config, a namespace's other folders, a folder in run/.
    const kept = [
      path.join(ab, "namespaces", "cg-slack-qa", "state", "sessions", "site.json"),
      path.join(ab, "config.json"),
      path.join(home, "notes.pid"),
    ];
    for (const file of kept) writeFileSync(file, "{}");
    mkdirSync(path.join(run, "a-folder"));
    writeFileSync(path.join(run, "a-folder", "inside.pid"), "1");
    kept.push(path.join(run, "a-folder", "inside.pid"));

    const result = runBrowserRunStateBlock(home);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "started");
    assert.equal(result.stderr, "");
    for (const file of stale) assert.ok(!existsSync(file), `${path.relative(home, file)} is a dead daemon's and is removed`);
    for (const file of kept) assert.ok(existsSync(file), `${path.relative(home, file)} is kept`);
    assert.ok(existsSync(run), "the run directory itself stays");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("cg-init's agent-browser cleanup is a no-op on a HOME without it", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "cg-init-browser-"));
  try {
    let result = runBrowserRunStateBlock(home);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), "started");
    assert.equal(result.stderr, "");
    mkdirSync(path.join(home, ".agent-browser", "namespaces", "empty", "run"), { recursive: true });
    mkdirSync(path.join(home, ".agent-browser", "namespaces", "no-run"), { recursive: true });
    result = runBrowserRunStateBlock(home);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), "started");
    assert.equal(result.stderr, "");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("cg-init's agent-browser cleanup never follows a link out of the run directory", () => {
  // The HOME volume is the agent's to write: any component on the way may be a planted link.
  const root = mkdtempSync(path.join(os.tmpdir(), "cg-init-browser-"));
  const outside = path.join(root, "outside");
  const outsideRun = path.join(outside, "ns", "run");
  const outsideFile = path.join(outsideRun, "p1.pid");
  const reset = () => {
    mkdirSync(outsideRun, { recursive: true });
    writeFileSync(outsideFile, "1\n");
  };
  const plant = (name, build) => {
    const home = path.join(root, name);
    mkdirSync(home, { recursive: true });
    build(path.join(home, ".agent-browser"));
    return home;
  };
  try {
    const cases = {
      // ~/.agent-browser itself is a link
      "agent-browser-link": plant("a", (ab) => symlinkSync(outside, ab)),
      // ~/.agent-browser/namespaces is a link
      "namespaces-link": plant("b", (ab) => { mkdirSync(ab); symlinkSync(outside, path.join(ab, "namespaces")); }),
      // one namespace is a link
      "namespace-link": plant("c", (ab) => { mkdirSync(path.join(ab, "namespaces"), { recursive: true }); symlinkSync(path.join(outside, "ns"), path.join(ab, "namespaces", "ns")); }),
      // the run directory is a link
      "run-link": plant("d", (ab) => { mkdirSync(path.join(ab, "namespaces", "ns"), { recursive: true }); symlinkSync(outsideRun, path.join(ab, "namespaces", "ns", "run")); }),
    };
    for (const [label, home] of Object.entries(cases)) {
      reset();
      const result = runBrowserRunStateBlock(home);
      assert.equal(result.status, 0, label);
      assert.equal(result.stdout.trim(), "started", label);
      assert.ok(existsSync(outsideFile), `${label}: the file the link reaches is untouched`);
    }

    // A link INSIDE a real run directory is removed as a node; what it points at stays.
    reset();
    const home = plant("e", (ab) => mkdirSync(path.join(ab, "namespaces", "ns", "run"), { recursive: true }));
    const runDir = path.join(home, ".agent-browser", "namespaces", "ns", "run");
    symlinkSync(outsideFile, path.join(runDir, "p9.pid"));
    symlinkSync(outsideRun, path.join(runDir, "p9.dir"));
    symlinkSync(path.join(outside, "missing"), path.join(runDir, "p9.dangling"));
    const result = runBrowserRunStateBlock(home);
    assert.equal(result.status, 0);
    assert.deepEqual(readdirSync(runDir), [], "every link node is gone");
    assert.ok(existsSync(outsideFile), "the file a link pointed at stays");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cg-init's agent-browser cleanup failing is one line on stderr, never a failed start", { skip: process.getuid?.() === 0 ? "root ignores directory permissions" : false }, () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "cg-init-browser-"));
  const run = path.join(home, ".agent-browser", "namespaces", "ns", "run");
  try {
    mkdirSync(run, { recursive: true });
    writeFileSync(path.join(run, "p1.pid"), "1\n");
    writeFileSync(path.join(run, "p1.sock"), "");
    chmodSync(run, 0o555);
    const result = runBrowserRunStateBlock(home);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), "started", "the start goes on");
    assert.equal(result.stderr.trim(), "cg-init: could not clear 2 stale agent-browser run file(s)");
  } finally {
    chmodSync(run, 0o755);
    rmSync(home, { recursive: true, force: true });
  }
});


test("fresh HOME has agent-owned XDG state parents for CLI logins", () => {
  const ownership = containerfile.indexOf('RUN install -d -o agent -g agent -m 0755 /home/agent/.local /home/agent/.local/share');
  assert.ok(ownership >= 0 && ownership < containerfile.indexOf('\nUSER agent\n'));
});

test("a build refreshes the base image: podman pulls a newer one, docker always pulls", async () => {
  // Without a pull policy a rebuild reuses the node:24 base pulled at first install, so a Node
  // security release never reaches the channel image. Podman's `newer` keeps building on the local
  // copy when the registry is unreachable.
  const { imageBuildArgs, pullPolicyArgs } = await import("../scripts/image-build-args.mjs");
  const common = { containerfile: "/ctx/Containerfile", tag: "channelgate/runtime", specVersion: versions.imageSpecVersion, uid: 1000, gid: 1000, versions, desired: { digest: "d", bundleDigest: "b" } };
  const podman = imageBuildArgs({ ...common, bin: "podman" });
  assert.deepEqual(podman.slice(0, 2), ["build", "--pull=newer"]);
  assert.equal(podman.includes("--no-cache"), false);
  const docker = imageBuildArgs({ ...common, bin: "/usr/bin/docker", noCache: true });
  assert.deepEqual(docker.slice(0, 2), ["build", "--pull"]);
  assert.equal(docker.at(-1), "--no-cache");
  assert.deepEqual(pullPolicyArgs("podman"), ["--pull=newer"]);
  assert.ok(podman.includes(`IMAGE_SPEC_VERSION=${versions.imageSpecVersion}`));
});

test("build-image.mjs runs when started through a symlinked checkout path", () => {
  // install-systemd.sh starts it as "$APP_DIR/scripts/build-image.mjs" with APP_DIR from `pwd`,
  // the logical path. A main-module guard comparing that path with import.meta.url (the real
  // path) skipped the build and exited 0, leaving every channel turn failing on a missing image.
  const dir = mkdtempSync(path.join(os.tmpdir(), "cg-build-image-link-"));
  try {
    const link = path.join(dir, "checkout");
    symlinkSync(repoRoot, link, "dir");
    const result = spawnSync(process.execPath, [path.join(link, "scripts", "build-image.mjs"), "--help"], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: npm run build:image/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("docs/COMPATIBILITY.md names the Claude Code and Codex versions containers/versions.json pins", () => {
  const doc = read("docs/COMPATIBILITY.md");
  const pinned = (row) => (doc.split("\n").find((line) => line.startsWith(`| ${row} |`)) || "").match(/Pinned nightly target `([^`]+)`/)?.[1];
  assert.equal(pinned("Claude Code"), versions.npm["@anthropic-ai/claude-code"]);
  assert.equal(pinned("Codex CLI"), versions.npm["@openai/codex"]);
});
