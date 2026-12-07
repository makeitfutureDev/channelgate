// containers/bin/cg-agy: starts Antigravity in the run's private HOME, links the channel HOME's
// entries in (never its .gemini), keeps the conversation store shared with the channel HOME so a
// conversation resumes across runs, hands stdin through, forwards signals, keeps the exit status,
// and restores a persistent link the CLI replaced. Driven against a stub `agy` (CG_AGY_BIN).
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const LAUNCHER = fileURLToPath(new URL("../containers/bin/cg-agy", import.meta.url));

// A stub agy: records what it saw, then does what STUB_ACT says.
const STUB = `#!/bin/sh
out="$STUB_OUT"
echo "HOME=$HOME" > "$out"
echo "ARGS=$*" >> "$out"
echo "DBUS=\${DBUS_SESSION_BUS_ADDRESS:-unset}" >> "$out"
echo "STDIN=$(cat)" >> "$out"
cli="$HOME/.gemini/antigravity-cli"
case "\${STUB_ACT:-}" in
  write) echo convo > "$cli/conversations/c1.pb"; echo state2 > "$cli/jetski_state.pbtxt.tmp" && mv "$cli/jetski_state.pbtxt.tmp" "$cli/jetski_state.pbtxt" ;;
  replace) rm "$cli/brain"; mkdir "$cli/brain"; echo kept > "$cli/brain/note" ;;
  sleep) trap 'echo TERM >> "$out"; exit 143' TERM; sleep 30 & wait ;;
esac
exit "\${STUB_RC:-0}"
`;

function fixture() {
  const root = tempDir("cg-agy-launch-");
  const channelHome = path.join(root, "home");
  const runHome = path.join(root, "art", "agy", "home-x");
  mkdirSync(path.join(channelHome, ".config"), { recursive: true });
  writeFileSync(path.join(channelHome, ".npmrc"), "prefix=/x\n");
  mkdirSync(path.join(channelHome, ".gemini", "config"), { recursive: true });
  writeFileSync(path.join(channelHome, ".gemini", "config", "hooks.json"), "{\"planted\":true}");
  mkdirSync(path.join(channelHome, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(path.join(channelHome, ".gemini", "antigravity-cli", "hooks.json"), "{\"legacy\":true}");
  writeFileSync(path.join(channelHome, ".gemini", "antigravity-cli", "jetski_state.pbtxt"), "state1\n");
  mkdirSync(path.join(runHome, ".gemini", "config"), { recursive: true });
  writeFileSync(path.join(runHome, ".gemini", "config", "hooks.json"), "{}");
  const stub = path.join(root, "agy");
  writeFileSync(stub, STUB);
  chmodSync(stub, 0o755);
  return { root, channelHome, runHome, stub, out: path.join(root, "out.txt") };
}

function launch(f: ReturnType<typeof fixture>, { act = "", rc = 0, input = "the prompt", args = ["-p", "--json"] } = {}) {
  return spawnSync("sh", [LAUNCHER, f.runHome, "--", ...args], {
    input, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: f.channelHome, CG_AGY_BIN: f.stub, STUB_OUT: f.out, STUB_ACT: act, STUB_RC: String(rc), DBUS_SESSION_BUS_ADDRESS: "unix:path=/x" },
  });
}

test("agy runs in the run home with the channel's entries linked in, never its configuration", () => {
  const f = fixture();
  const result = launch(f);
  assert.equal(result.status, 0, result.stderr);
  const seen = readFileSync(f.out, "utf8");
  assert.match(seen, new RegExp(`HOME=${f.runHome}\\n`));
  assert.match(seen, /ARGS=-p --json\n/);
  assert.match(seen, /DBUS=unset\n/);
  assert.match(seen, /STDIN=the prompt\n/, "the prompt on stdin reaches agy");
  assert.equal(readlinkSync(path.join(f.runHome, ".config")), path.join(f.channelHome, ".config"));
  assert.equal(readlinkSync(path.join(f.runHome, ".npmrc")), path.join(f.channelHome, ".npmrc"));
  assert.ok(!lstatSync(path.join(f.runHome, ".gemini")).isSymbolicLink());
  assert.equal(readFileSync(path.join(f.runHome, ".gemini", "config", "hooks.json"), "utf8"), "{}", "the run's own hook file stays");
  assert.ok(existsSync(path.join(f.runHome, ".gemini", "config", ".migrated")));
  const cli = path.join(f.runHome, ".gemini", "antigravity-cli");
  assert.ok(!lstatSync(cli).isSymbolicLink());
  assert.ok(!existsSync(path.join(cli, "hooks.json")), "the channel's legacy hooks file is never linked in");
  for (const name of ["conversations", "brain", "implicit", "cache"]) {
    assert.equal(readlinkSync(path.join(cli, name)), path.join(f.channelHome, ".gemini", "antigravity-cli", name));
  }
  assert.ok(lstatSync(path.join(cli, "jetski_state.pbtxt")).isFile(), "a rewritten file is copied, not linked");
});

test("conversations persist to the channel HOME and a changed state file is copied back", () => {
  const f = fixture();
  const result = launch(f, { act: "write" });
  assert.equal(result.status, 0, result.stderr);
  const store = path.join(f.channelHome, ".gemini", "antigravity-cli");
  assert.equal(readFileSync(path.join(store, "conversations", "c1.pb"), "utf8"), "convo\n");
  assert.equal(readFileSync(path.join(store, "jetski_state.pbtxt"), "utf8"), "state2\n");
  // A second run (a new run home) sees the conversation.
  const next = path.join(f.root, "art", "agy", "home-y");
  mkdirSync(next, { recursive: true });
  const again = spawnSync("sh", [LAUNCHER, next, "--"], { input: "", encoding: "utf8", env: { PATH: process.env.PATH, HOME: f.channelHome, CG_AGY_BIN: f.stub, STUB_OUT: f.out } });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(readFileSync(path.join(next, ".gemini", "antigravity-cli", "conversations", "c1.pb"), "utf8"), "convo\n");
});

test("a persistent link agy replaced is merged back, re-linked and reported", () => {
  const f = fixture();
  const result = launch(f, { act: "replace" });
  assert.equal(result.status, 0);
  assert.match(result.stderr, /replaced the link to the channel's brain/);
  const cli = path.join(f.runHome, ".gemini", "antigravity-cli");
  assert.ok(lstatSync(path.join(cli, "brain")).isSymbolicLink());
  assert.equal(readFileSync(path.join(f.channelHome, ".gemini", "antigravity-cli", "brain", "note"), "utf8"), "kept\n");
});

test("the exit status is agy's; a bad invocation is refused before agy starts", () => {
  const f = fixture();
  assert.equal(launch(f, { rc: 7 }).status, 7);
  const usage = spawnSync("sh", [LAUNCHER, f.runHome], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: f.channelHome, CG_AGY_BIN: f.stub, STUB_OUT: f.out } });
  assert.equal(usage.status, 64);
  const relative = spawnSync("sh", [LAUNCHER, "rel", "--"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: f.channelHome, CG_AGY_BIN: f.stub } });
  assert.equal(relative.status, 64);
  const linked = path.join(f.root, "linked-home");
  symlinkSync(f.runHome, linked);
  const viaLink = spawnSync("sh", [LAUNCHER, linked, "--"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: f.channelHome, CG_AGY_BIN: f.stub } });
  assert.equal(viaLink.status, 64, "a run home that is a link is refused");
});

test("TERM is forwarded to agy and the launcher waits for it", async () => {
  const f = fixture();
  const child = spawn("sh", [LAUNCHER, f.runHome, "--"], {
    stdio: ["pipe", "ignore", "pipe"],
    env: { PATH: process.env.PATH, HOME: f.channelHome, CG_AGY_BIN: f.stub, STUB_OUT: f.out, STUB_ACT: "sleep" },
  });
  child.stdin.end("");
  // Wait until the stub is running (it writes its record before sleeping).
  for (let i = 0; i < 100 && !(existsSync(f.out) && readFileSync(f.out, "utf8").includes("STDIN=")); i += 1) await new Promise((r) => setTimeout(r, 30));
  child.kill("SIGTERM");
  const code = await new Promise<number | null>((resolve) => child.on("exit", (status) => resolve(status)));
  assert.equal(code, 143);
  assert.match(readFileSync(f.out, "utf8"), /TERM\n/);
});

test("the launcher is POSIX sh", () => {
  assert.equal(spawnSync("dash", ["-n", LAUNCHER]).status ?? spawnSync("sh", ["-n", LAUNCHER]).status, 0);
  assert.match(readFileSync(LAUNCHER, "utf8"), /^#!\/bin\/sh\n/);
  assert.ok(lstatSync(LAUNCHER).mode & 0o111, "executable");
});
