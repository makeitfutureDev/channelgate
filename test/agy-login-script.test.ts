// `npm run agy-login -- <license id> [--status|--logout]` (scripts/agy-login.ts): the terminal
// sign-in of an Antigravity personal Google sign-in license. Driven with fake terminals and a fake
// container CLI — never a real container, never the real CLI. Checked: the arguments, the license
// checks, the TTY refusal, the container's argv (the daemon user's own mapping, the license's own
// directory as HOME, no channel mount), the sign-in found or not (names and sizes only, never
// contents), the record of the sign-in, --status and --logout.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";
import { createFakeCli } from "./container-fake-cli.js";

ensureTestEnv();
type Loose = Record<string, any>;
const { saveSettings, getSettings } = await import("../src/config/settings.js");
const store: Loose = await import("../src/config/engine-licenses.js");
const login: Loose = await import("../src/gateway/agy-login.ts");
const script: Loose = await import("../scripts/agy-login.ts");
const container: Loose = await import("../src/runtimes/container/index.js");

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
const ID: string = store.createLicense({ kind: "agy-login", label: "Operator Google" }).id;
const CODEX: string = store.createLicense({ kind: "codex-login", label: "Operator ChatGPT", type: "business" }).id;
getSettings();
const TOKEN = JSON.stringify({ access_token: "fixture-agy-script-access-0001", refresh_token: "fixture-agy-script-refresh-0001", expiry: "2030-01-01T00:00:00Z" });
const BASE = ["podman", "run", "--rm", "--pull=never", "--init", "--userns=keep-id", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "-v", "/x:/home/agent", "channelgate/runtime:latest"];

function deps(overrides: Loose = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const runs: string[][] = [];
  const bases: Loose[] = [];
  return {
    out, err, runs, bases,
    deps: {
      stdinIsTTY: true, stdoutIsTTY: true,
      print: (line: string) => out.push(line), printError: (line: string) => err.push(line),
      baseArgv: async (options: Loose) => { bases.push(options); return [...BASE]; },
      run: async (argv: string[]) => { runs.push(argv); return 0; },
      now: () => new Date("2026-12-07T12:00:00.000Z"),
      ...overrides,
    },
  };
}
const signOut = () => login.clearAgyLogin(ID);
// What a finished sign-in leaves in the license's HOME (the CLI creates the directories itself).
const leaveToken = (mode = 0o600) => {
  mkdirSync(path.dirname(login.agyTokenFile(ID)), { recursive: true });
  writeFileSync(login.agyTokenFile(ID), TOKEN, { mode });
};

test("arguments: exactly one license id and at most one of --status / --logout", async () => {
  for (const args of [[], [ID, "--status", "--logout"], [ID, "extra"], [ID, "--force"]]) {
    const t = deps();
    assert.equal(await script.runAgyLoginCommand(args, t.deps), 2, JSON.stringify(args));
    assert.match(t.err.join("\n"), /^Usage: npm run agy-login -- <license id> \[--status\|--logout\]$/);
    assert.equal(t.runs.length, 0);
  }
});

test("the license must exist and be an Antigravity personal sign-in", async () => {
  let t = deps();
  assert.equal(await script.runAgyLoginCommand(["agy-lic-0badc0de"], t.deps), 2);
  assert.match(t.err[0], /^No license agy-lic-0badc0de on this gateway\. Add a "Google sign-in \(personal\)" license under Settings → Licenses first/);
  const { gatewayRoot } = await import("../src/config/paths.js");
  assert.equal(t.err[1], `(Looked in the runtime root ${gatewayRoot()}. If the gateway service runs with another CHANNELGATE_DIR, run this with that CHANNELGATE_DIR set.)`, "the root it read is named");
  t = deps();
  assert.equal(await script.runAgyLoginCommand([CODEX], t.deps), 2);
  assert.equal(t.err[0], `Operator ChatGPT (${CODEX}) is a ChatGPT sign-in license; only an Antigravity "Google sign-in (personal)" license is signed in here.`);
  assert.equal(t.runs.length, 0);
});

test("the sign-in refuses without an interactive terminal, naming why", async () => {
  for (const tty of [{ stdinIsTTY: false }, { stdoutIsTTY: false }]) {
    const t = deps(tty);
    assert.equal(await script.runAgyLoginCommand([ID], t.deps), 2);
    assert.match(t.err[0], /^The Antigravity sign-in needs an interactive terminal: the CLI prints a Google sign-in link and asks you to paste a code back\./);
    assert.equal(t.runs.length, 0, "nothing was started");
  }
});

test("the container: the pinned CLI, interactive, the license's own directory as HOME and nothing else", async () => {
  signOut();
  const t = deps({ run: async (argv: string[]) => { t.runs.push(argv); leaveToken(0o644); return 0; } });
  assert.equal(await script.runAgyLoginCommand([ID], t.deps), 0, t.err.join("\n"));
  const home = login.agyLoginHome(ID);
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.deepEqual(t.bases, [{ binds: [{ source: home, target: "/home/agent" }], name: `cg-agy-login-${ID}-${process.pid}` }]);
  assert.deepEqual(t.runs[0], [
    ...BASE.slice(0, -1), "-it",
    "-e", "HOME=/home/agent", "-e", "BROWSER=/bin/false", "-e", "AGY_CLI_DISABLE_AUTO_UPDATE=true",
    "--entrypoint", "/opt/channelgate/bin/agy", "channelgate/runtime:latest",
  ]);
  assert.ok(!t.runs[0].some((arg) => /DBUS/.test(arg)), "no desktop bus: the CLI uses file storage");
  // Before it starts: Google's terms and what to do.
  const said = t.out.join("\n");
  assert.match(said, /sharing, pooling, or reselling individual entitlements across multiple users is not permitted\./);
  assert.match(said, /you may not use Antigravity entitlements or credentials \(such as OAuth tokens\) directly inside third-party software/);
  assert.match(said, /Choose the Google sign-in, open the link it prints on your own computer/);
  // After: the sign-in found, narrowed to 0600, recorded, and said.
  assert.equal(statSync(login.agyTokenFile(ID)).mode & 0o777, 0o600);
  const record = store.getLicenseRecord(ID);
  assert.deepEqual({ at: record.signedInAt, via: record.signedInVia }, { at: "2026-12-07T12:00:00.000Z", via: "terminal" });
  assert.equal(t.out[t.out.length - 1], `Signed in. Operator Google (${ID}) now runs on this Google account, for every conversation that selects it. No restart is needed.`);
  assert.doesNotMatch(said + t.err.join("\n"), /fixture-agy/, "no token is ever printed");
});

test("a CLI left with Ctrl+C after signing in still counts: the file decides", async () => {
  signOut();
  const t = deps({ run: async () => { leaveToken(); return 130; } });
  assert.equal(await script.runAgyLoginCommand([ID], t.deps), 0);
  assert.equal(login.agyLoginState(ID), "signed-in");
});

test("leaving the CLI without signing in again keeps the earlier sign-in and its time, and says nothing changed", async () => {
  signOut();
  leaveToken();
  store.markLicenseSignedIn(ID, { at: "2026-12-01T09:00:00.000Z", via: "terminal" });
  const before = login.agyLoginFingerprint(ID);
  assert.match(before, /^[0-9a-f]{64}$/);
  const t = deps({ run: async () => 130 });
  assert.equal(await script.runAgyLoginCommand([ID], t.deps), 0);
  assert.equal(t.out[t.out.length - 1], `Still signed in with the earlier sign-in; nothing changed. Operator Google (${ID}) keeps running on the same Google account (signed in 2026-12-01T09:00:00.000Z).`);
  assert.doesNotMatch(t.out.join("\n"), /^Signed in\./m);
  assert.equal(store.getLicenseRecord(ID).signedInAt, "2026-12-01T09:00:00.000Z", "the recorded sign-in time does not move");
  assert.equal(login.agyLoginFingerprint(ID), before);
  // A real new sign-in (other bytes) over the old one is recorded as one.
  const t2 = deps({
    run: async () => {
      writeFileSync(login.agyTokenFile(ID), JSON.stringify({ access_token: "fixture-agy-script-access-0002", refresh_token: "fixture-agy-script-refresh-0002", expiry: "2030-01-01T00:00:00Z" }));
      return 0;
    },
  });
  assert.equal(await script.runAgyLoginCommand([ID], t2.deps), 0);
  assert.match(t2.out[t2.out.length - 1], /^Signed in\. /);
  assert.equal(store.getLicenseRecord(ID).signedInAt, "2026-12-07T12:00:00.000Z");
  assert.doesNotMatch(t.out.join("\n") + t2.out.join("\n"), /fixture-agy|[0-9a-f]{64}/, "no token and no digest printed");
  signOut();
  store.clearLicenseSignIn(ID);
});

test("no sign-in found: the files the CLI left by name and size, never their contents, and a non-zero exit", async () => {
  signOut();
  store.clearLicenseSignIn(ID);
  const t = deps({
    run: async () => {
      const home = login.agyLoginHome(ID);
      mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
      writeFileSync(path.join(home, ".gemini", "antigravity-cli", "keyring-token"), "fixture-agy-secret-content-0001");
      mkdirSync(path.join(home, ".config", "antigravity"), { recursive: true });
      writeFileSync(path.join(home, ".config", "antigravity", "credential-user-scope"), "abc");
      return 1;
    },
  });
  assert.equal(await script.runAgyLoginCommand([ID], t.deps), 1);
  const said = t.err.join("\n");
  assert.match(said, new RegExp(`No sign-in was found at ${login.agyTokenFile(ID).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(the CLI exited with 1\\)\\.`));
  assert.match(said, /\n  31\t\.gemini\/antigravity-cli\/keyring-token\n/);
  assert.match(said, /\n  3\t\.config\/antigravity\/credential-user-scope\n/);
  assert.doesNotMatch(said, /fixture-agy-secret-content/, "never a file's contents");
  assert.match(said, /The gateway expects the sign-in at ~\/\.gemini\/antigravity-cli\/antigravity-oauth-token of that home\./);
  assert.equal(store.getLicenseRecord(ID).signedInAt, undefined, "nothing recorded");
});

test("a container that cannot be prepared is said, and nothing runs", async () => {
  const t = deps({ baseArgv: async () => { throw new Error("no usable container runtime (podman: not found)"); } });
  assert.equal(await script.runAgyLoginCommand([ID], t.deps), 1);
  assert.equal(t.err[0], "The sign-in container could not be prepared: no usable container runtime (podman: not found)");
  assert.equal(t.runs.length, 0);
});

test("--status and --logout need no terminal", async () => {
  signOut();
  let t = deps({ stdinIsTTY: false, stdoutIsTTY: false });
  assert.equal(await script.runAgyLoginCommand([ID, "--status"], t.deps), 1);
  assert.equal(t.out[0], `Operator Google (${ID}): not signed in. Sign it in with: npm run agy-login -- ${ID}`);
  leaveToken();
  store.markLicenseSignedIn(ID, { at: "2026-12-07T13:00:00.000Z" });
  t = deps({ stdinIsTTY: false, stdoutIsTTY: false });
  assert.equal(await script.runAgyLoginCommand([ID, "--status"], t.deps), 0);
  assert.equal(t.out[0], `Operator Google (${ID}): signed in since 2026-12-07T13:00:00.000Z.`);
  t = deps({ stdinIsTTY: false, stdoutIsTTY: false });
  assert.equal(await script.runAgyLoginCommand([ID, "--logout"], t.deps), 0);
  assert.match(t.out[0], /is signed out: its sign-in file was deleted\./);
  assert.ok(!existsSync(login.agyTokenFile(ID)));
  assert.equal(store.getLicenseRecord(ID).signedInAt, undefined);
  t = deps();
  assert.equal(await script.runAgyLoginCommand([ID, "--logout"], t.deps), 0);
  assert.equal(t.out[0], `Operator Google (${ID}) was not signed in.`);
});

test("the default container argv comes from the runtime helpers: the daemon user's mapping, no capabilities, the configured image", async () => {
  const fake = createFakeCli({ kind: "podman", rootless: true });
  container.__setContainerRuntime({ exec: fake.exec, log: () => {} });
  try {
    const base: string[] = await script.defaultDeps().baseArgv({ binds: [{ source: login.agyLoginHome(ID), target: "/home/agent" }], name: "cg-agy-login-test" });
    assert.equal(base[0], "podman");
    assert.deepEqual(base.slice(1, 4), ["run", "--rm", "--pull=never"]);
    assert.ok(base.includes("--userns=keep-id"));
    assert.deepEqual(base.slice(base.indexOf("--cap-drop"), base.indexOf("--cap-drop") + 2), ["--cap-drop", "ALL"]);
    assert.ok(base.includes("no-new-privileges"));
    assert.deepEqual(base.filter((_arg: string, index: number) => base[index - 1] === "-v"), [`${login.agyLoginHome(ID)}:/home/agent`], "only the license's own directory is mounted");
    assert.ok(!base.includes("--network"), "the ordinary network: the operator's own action");
    assert.equal(base[base.length - 1], "channelgate/runtime:latest", "it ends with the image");
    const full = script.signInArgv(base);
    assert.deepEqual(full.slice(-3), ["--entrypoint", "/opt/channelgate/bin/agy", "channelgate/runtime:latest"]);
  } finally {
    container.__resetContainerRuntime();
  }
});

// ── Which runtime root (prepareRuntimeRoot): the checkout's .env as server.js loads it, then a
// gateway service unit's CHANNELGATE_DIR, named on the first line of output.
test("a unit's Environment= lines name the runtime root, the last assignment winning", () => {
  assert.equal(script.unitRuntimeRoot("[Service]\nExecStart=/usr/bin/node src/start.js\n"), "");
  assert.equal(script.unitRuntimeRoot("[Service]\nEnvironment=NODE_ENV=production CHANNELGATE_DIR=/srv/cg-one\n"), "/srv/cg-one");
  assert.equal(script.unitRuntimeRoot('Environment="CHANNELGATE_DIR=/srv/with space"\n'), "/srv/with space");
  assert.equal(script.unitRuntimeRoot("Environment=CHANNELGATE_DIR=/a\nEnvironment='CHANNELGATE_DIR=/b'\n"), "/b");
  assert.equal(script.unitRuntimeRoot("# Environment=CHANNELGATE_DIR=/commented\n"), "");
  assert.deepEqual(script.serviceUnitPaths("/home/op").slice(0, 2), ["/home/op/.config/systemd/user/channelgate.service", "/home/op/.config/systemd/user/claude-gateway.service"]);
});

test("the checkout's .env is loaded without overriding the environment, and a unit's root fills in for none", () => {
  const files: Record<string, string> = {
    "/co/.env": "SLACK_BOT_TOKEN=from-dotenv\nKEEP=from-dotenv\n",
    "/units/a.service": "[Service]\nEnvironment=CHANNELGATE_DIR=/srv/unit-root\n",
  };
  const read = (file: string) => { if (!(file in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); return files[file]; };

  // No CHANNELGATE_DIR anywhere but the unit: the unit's is used, and the environment now carries it.
  const env: Loose = { KEEP: "ambient" };
  const fromUnit = script.prepareRuntimeRoot({ env, checkout: "/co", units: ["/units/missing.service", "/units/a.service"], read });
  assert.deepEqual(fromUnit, { root: "/srv/unit-root", source: "unit", unit: "/units/a.service", unitRoot: "" });
  assert.equal(env.CHANNELGATE_DIR, "/srv/unit-root");
  assert.equal(env.SLACK_BOT_TOKEN, "from-dotenv", "the .env is loaded");
  assert.equal(env.KEEP, "ambient", "a variable already set wins over the .env");
  assert.match(script.runtimeRootLine(fromUnit), /^Runtime root: \/srv\/unit-root \(CHANNELGATE_DIR from the service unit \/units\/a\.service\)\.$/);

  // The .env names a root: it is used, and the unit's different value is said.
  files["/co/.env"] = "CHANNELGATE_DIR=/srv/dotenv-root\n";
  const fromEnv = script.prepareRuntimeRoot({ env: {}, checkout: "/co", units: ["/units/a.service"], read });
  assert.deepEqual(fromEnv, { root: "/srv/dotenv-root", source: "environment", unit: "/units/a.service", unitRoot: "/srv/unit-root" });
  assert.match(script.runtimeRootLine(fromEnv), /^Runtime root: \/srv\/dotenv-root \(CHANNELGATE_DIR from this environment or the checkout's \.env\)\. Note: the service unit \/units\/a\.service sets CHANNELGATE_DIR=\/srv\/unit-root/);

  // Nothing anywhere: the default root.
  const none = script.prepareRuntimeRoot({ env: {}, checkout: "/nowhere", units: [], read });
  assert.equal(none.source, "default");
  assert.match(script.runtimeRootLine(none), /^Runtime root: .*\.channelgate \(the default: no CHANNELGATE_DIR is set and no gateway service unit sets one\)\.$/);
});

test("the caller's own unit decides even without CHANNELGATE_DIR; a system unit counts only for its own User=", () => {
  const files: Record<string, string> = {
    "/home/op/.config/systemd/user/channelgate.service": "[Service]\nExecStart=/usr/bin/node src/start.js\n",
    "/etc/systemd/system/channelgate.service": "[Service]\nUser=channelgate\nEnvironment=CHANNELGATE_DIR=/home/channelgate\n",
  };
  const read = (file: string) => { if (!(file in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); return files[file]; };
  const units = script.serviceUnitPaths("/home/op");
  assert.equal(script.unitUser(files["/etc/systemd/system/channelgate.service"]), "channelgate");
  assert.equal(script.unitUser("[Service]\n"), "");

  // A per-user gateway on the default root: the system install of another account is not used.
  const env: Loose = {};
  const own = script.prepareRuntimeRoot({ env, checkout: "/nowhere", units, read, user: "op" });
  assert.equal(own.source, "default");
  assert.equal(own.unit, "/home/op/.config/systemd/user/channelgate.service");
  assert.equal(env.CHANNELGATE_DIR, undefined);
  assert.match(script.runtimeRootLine(own), /^Runtime root: .*\.channelgate \(the default: no CHANNELGATE_DIR is set, and the service unit \/home\/op\/\.config\/systemd\/user\/channelgate\.service sets none\)\.$/);

  // No user unit: another account's system unit is still not used; the service's own account (or root) uses it.
  delete files["/home/op/.config/systemd/user/channelgate.service"];
  const other = script.prepareRuntimeRoot({ env: {}, checkout: "/nowhere", units, read, user: "op" });
  assert.deepEqual([other.source, other.unit], ["default", ""]);
  for (const user of ["channelgate", "root"]) {
    const env2: Loose = {};
    const sys = script.prepareRuntimeRoot({ env: env2, checkout: "/nowhere", units: script.serviceUnitPaths("/home/channelgate"), read, user });
    assert.deepEqual(sys, { root: "/home/channelgate", source: "unit", unit: "/etc/systemd/system/channelgate.service", unitRoot: "" }, user);
    assert.equal(env2.CHANNELGATE_DIR, "/home/channelgate");
  }
});

test("the runtime root is the first line the command prints", async () => {
  leaveToken();
  try {
    const t = deps({ runtimeRoot: { root: "/srv/unit-root", source: "unit", unit: "/units/a.service", unitRoot: "" } });
    assert.equal(await script.runAgyLoginCommand([ID, "--status"], t.deps), 0);
    assert.match(t.out[0], /^Runtime root: \/srv\/unit-root \(CHANNELGATE_DIR from the service unit \/units\/a\.service\)\.$/);
    // A usage error is refused before any root is named.
    const bad = deps({ runtimeRoot: { root: "/x", source: "default", unit: "", unitRoot: "" } });
    assert.equal(await script.runAgyLoginCommand([], bad.deps), 2);
    assert.equal(bad.out.length, 0);
  } finally {
    signOut();
  }
});
