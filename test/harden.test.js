import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, statSync, readFileSync, readdirSync, rmSync, existsSync, chmodSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

const scratch = ensureTestEnv();
const { hardenRuntimeFiles, writeSecretFile, assertRuntimeHardening } = await import("../src/config/harden.js");
const { settingsFile, usersFile, dbFile, gatewayRoot } = await import("../src/config/paths.js");

// ~/.claude-gateway holds Slack tokens, every user's personal Composio token, the run-API key and
// the admin password. These were created under the default umask (0644 — readable by every other
// account on the host). Permissions are pinned here so a regression can't quietly re-open them.

const mode = (p) => statSync(p).mode & 0o777;

test("writeSecretFile creates 0600 files and re-tightens an existing 0644 one", () => {
  const f = path.join(scratch, "secret-a.json");
  writeSecretFile(f, "{}\n");
  assert.equal(mode(f), 0o600);

  // The trap this guards: writeFileSync's `mode` is ignored when the file already exists — so a
  // plain write over a legacy 0644 file silently leaves it world-readable.
  chmodSync(f, 0o644);
  writeFileSync(f, "stale");
  assert.equal(mode(f), 0o644, "precondition — the file is world-readable again");
  writeSecretFile(f, "{\"fresh\":true}\n");
  assert.equal(mode(f), 0o600, "writeSecretFile must atomically replace and re-tighten the file");
  assert.equal(readFileSync(f, "utf8"), "{\"fresh\":true}\n", "contents must still be written");
});

test("hardenRuntimeFiles tightens the runtime root and every credential file", () => {
  mkdirSync(path.dirname(settingsFile()), { recursive: true });
  mkdirSync(path.dirname(dbFile()), { recursive: true });
  const db = dbFile();
  const targets = [settingsFile(), usersFile(), db, `${db}-wal`, `${db}-shm`];
  for (const f of targets) writeFileSync(f, "{}", { mode: 0o644 });

  const { failed } = hardenRuntimeFiles();
  assert.deepEqual(failed, [], "no path should fail to chmod in a scratch dir");

  for (const f of targets) {
    assert.equal(mode(f), 0o600, `${path.basename(f)} must be owner-only`);
  }
  assert.equal(mode(gatewayRoot()), 0o700, "the runtime root itself must be owner-only");
});

test("hardenRuntimeFiles clears stranded per-run token files", async () => {
  const { runTmpDir } = await import("../src/config/paths.js");
  mkdirSync(runTmpDir(), { recursive: true });
  const stranded = path.join(runTmpDir(), "cg-mcp-crashed.json");
  writeFileSync(stranded, "{\"tokens\":\"here\"}");
  assert.ok(existsSync(stranded), "precondition — a crash left a token file behind");

  hardenRuntimeFiles();
  assert.ok(!existsSync(stranded), "boot must not leave a run's tokens on disk");
});

// A container that masks this directory is handed a mount onto it; a runtime that finds the path
// missing creates it as the container's root, which the daemon cannot write as. So boot empties
// the directory and never removes it.
test("boot keeps the per-run directory itself: the same directory, emptied, owner-only", async () => {
  const { runTmpDir } = await import("../src/config/paths.js");
  mkdirSync(runTmpDir(), { recursive: true, mode: 0o755 });
  mkdirSync(path.join(runTmpDir(), "left-over"), { recursive: true });
  writeFileSync(path.join(runTmpDir(), "left-over", "cg-mcp.json"), "{}");
  const before = statSync(runTmpDir()).ino;

  const { failed } = hardenRuntimeFiles();
  assert.deepEqual(failed, []);
  assert.ok(existsSync(runTmpDir()), "the directory is still there for a container start to mount onto");
  assert.equal(statSync(runTmpDir()).ino, before, "it is the same directory, so a running container's mask stays attached");
  assert.deepEqual(readdirSync(runTmpDir()), []);
  assert.equal(mode(runTmpDir()), 0o700);
});

test("boot creates the per-run directory when it is missing, and replaces something that is not a directory", async () => {
  const { runTmpDir } = await import("../src/config/paths.js");
  rmSync(runTmpDir(), { recursive: true, force: true });
  hardenRuntimeFiles();
  assert.ok(statSync(runTmpDir()).isDirectory(), "created at boot, before any container can start");
  assert.equal(mode(runTmpDir()), 0o700);

  rmSync(runTmpDir(), { recursive: true, force: true });
  writeFileSync(runTmpDir(), "not a directory");
  assert.deepEqual(hardenRuntimeFiles().failed, []);
  assert.ok(statSync(runTmpDir()).isDirectory());
  assert.deepEqual(readdirSync(runTmpDir()), []);
});

test("boot fails closed when any runtime path could not be hardened", () => {
  assert.doesNotThrow(() => assertRuntimeHardening({ failed: [] }));
  assert.throws(
    () => assertRuntimeHardening({ failed: ["gateway.db: EPERM"] }),
    /refusing to boot.*gateway\.db: EPERM/
  );
});

// With no admin password every /api route is open. On a loopback bind that was the local-dev
// convenience, but it hands any other process on the host every stored token — not a defensible
// default for a product. Fixing it must NOT lock out existing operators, so the generation is
// scoped strictly to installs that have never been configured.
test("a brand-new install gets a generated admin password", async () => {
  const { ensureAdminPasswordOnFirstBoot } = await import("../src/config/harden.js");
  let saved = "";
  const generated = await ensureAdminPasswordOnFirstBoot({
    configured: false,
    hasPassword: false,
    generate: () => "fresh-secret",
    save: async (pw) => { saved = pw; },
  });
  assert.equal(generated, "fresh-secret", "the password is returned once so boot can print it");
  assert.equal(saved, "fresh-secret");
});

test("an EXISTING install is never given a password behind the operator's back", async () => {
  const { ensureAdminPasswordOnFirstBoot } = await import("../src/config/harden.js");
  let saved = null;
  // The dangerous case: a configured gateway deliberately running open on loopback. Generating
  // here would lock its operator out of their own admin UI on the next restart.
  const generated = await ensureAdminPasswordOnFirstBoot({
    configured: true,
    hasPassword: false,
    generate: () => "must-not-happen",
    save: async (pw) => { saved = pw; },
  });
  assert.equal(generated, "");
  assert.equal(saved, null, "an existing install must not be modified");
});

test("an install that already has a password is left alone", async () => {
  const { ensureAdminPasswordOnFirstBoot } = await import("../src/config/harden.js");
  let saved = null;
  const generated = await ensureAdminPasswordOnFirstBoot({
    configured: false,
    hasPassword: true,
    generate: () => "must-not-happen",
    save: async (pw) => { saved = pw; },
  });
  assert.equal(generated, "");
  assert.equal(saved, null);
});

test("a first-boot password persistence failure rejects instead of leaving the API open", async () => {
  const { ensureAdminPasswordOnFirstBoot } = await import("../src/config/harden.js");
  await assert.rejects(
    ensureAdminPasswordOnFirstBoot({
      configured: false,
      hasPassword: false,
      generate: () => "fresh-secret",
      save: async () => { throw new Error("disk is read-only"); },
    }),
    /disk is read-only/
  );
});

// The regression: `npm run setup` answers the Whisper question BEFORE the daemon ever boots and
// saves it through the settings writer, so a fresh install reaches first boot with a settings
// file already on disk. Keying the first-boot password on the file's EXISTENCE skipped it on
// every fresh install (the daemon came up with the whole privileged API refused). What the file
// holds decides, and the installer's own keys do not count as configuration.
test("a settings file holding only the installer's whisper choice is still a brand-new install", async () => {
  const { isOperatorConfigured, INSTALLER_SETTINGS_KEYS, ensureAdminPasswordOnFirstBoot } = await import("../src/config/harden.js");
  assert.deepEqual([...INSTALLER_SETTINGS_KEYS], ["whisperEnabled"], "keep in step with scripts/configure-whisper.mjs");

  assert.equal(isOperatorConfigured(undefined), false, "no settings file");
  assert.equal(isOperatorConfigured({}), false, "an empty settings file");
  assert.equal(isOperatorConfigured({ whisperEnabled: false }), false, "what scripts/install.sh writes");
  assert.equal(isOperatorConfigured({ whisperEnabled: true }), false);
  assert.equal(isOperatorConfigured({ whisperEnabled: false, slackBotToken: "xoxb-x" }), true, "an operator pasted a token");
  assert.equal(isOperatorConfigured({ adminPassword: "scrypt$…" }), true);
  assert.equal(isOperatorConfigured({ publicUrl: "" }), true, "any non-installer key counts, whatever its value");

  let saved = "";
  const generated = await ensureAdminPasswordOnFirstBoot({
    configured: isOperatorConfigured({ whisperEnabled: false }),
    hasPassword: false,
    generate: () => "minted-after-setup",
    save: async (pw) => { saved = pw; },
  });
  assert.equal(generated, "minted-after-setup", "the install that ran `npm run setup` still gets its password");
  assert.equal(saved, "minted-after-setup");
});

test("an operator-configured install without a password is never given one (the lockout guard)", async () => {
  const { isOperatorConfigured, ensureAdminPasswordOnFirstBoot } = await import("../src/config/harden.js");
  let saved = null;
  const generated = await ensureAdminPasswordOnFirstBoot({
    configured: isOperatorConfigured({ whisperEnabled: true, slackBotToken: "xoxb-x", slackAppToken: "xapp-x", slackSigningSecret: "s" }),
    hasPassword: false,
    generate: () => "must-not-happen",
    save: async (pw) => { saved = pw; },
  });
  assert.equal(generated, "");
  assert.equal(saved, null);
});
