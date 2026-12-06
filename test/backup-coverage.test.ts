// Every path the gateway puts directly under its runtime root (CHANNELGATE_DIR, ~/.channelgate) is
// classified here as backed up, deliberately excluded, or regenerable, so a new one cannot appear
// without someone deciding whether `npm run backup` must carry it. The classification is the one
// docs/OPERATIONS.md ("Backup and restore") states.
//
// The paths are found in the source: `path.join(gatewayRoot(), "<name>", …)` anywhere under src/
// and scripts/, `path.join(root, "<name>", …)` in a module that resolves the runtime root (or is
// handed it, ROOT_PARAMETER_MODULES), and `$GW_HOME/<name>` in the operator shell scripts. A name
// found there and missing below fails; a name below that the source no longer writes fails too, so
// the table only holds real paths. The backed-up set must equal scripts/backup-config.sh TAR_ITEMS.
//
// It also runs the backup and the restore drill against a scratch runtime root the gateway's own
// database code built, and checks that the drill refuses a backup whose schema version is not this
// checkout's latest migration.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const { configDir, gatewayRoot } = await import("../src/config/paths.js") as unknown as { configDir: () => string; gatewayRoot: () => string };
const { overrideGuideDir } = await import("../src/gateway/guide.js") as unknown as { overrideGuideDir: () => string };
const { migrations } = await import("../src/db/migrations.js") as unknown as { migrations: { version: number }[] };
const dashboard = await import("../src/web/dashboard-release.ts");

const REPO = path.resolve(import.meta.dirname, "..");

type Kind = "backed-up" | "excluded" | "regenerable";
interface Entry { kind: Kind; why: string; derived?: true }

// The runtime root's top-level entries. `derived` marks a name no source line spells out (SQLite's
// own sidecars of gateway.db).
const RUNTIME_ROOT: Readonly<Record<string, Entry>> = Object.freeze({
  // Backed up: scripts/backup-config.sh TAR_ITEMS.
  "gateway.db": { kind: "backed-up", why: "every operational record; archived as a VACUUM INTO snapshot" },
  config: { kind: "backed-up", why: "settings.json, the MCP catalog, the egress CA, the daemon IPC secret, DR and editor keys, the admin-saved manual pages under config/gateway-usage/ with their shipped bases (.base.json, .base/)" },
  channels: { kind: "backed-up", why: "per-conversation metadata mirrors; uploads/, .claude/ lockdowns and sessions.json are left out (regenerated or machine-bound)" },
  // Deliberately excluded.
  ".backup-key": { kind: "excluded", why: "the key cannot travel inside the blob it opens; copy it off-host separately" },
  "engine-state": { kind: "excluded", why: "engine homes and license sign-ins: logins rotate on refresh and belong to this machine; sign in again after a restore" },
  backups: { kind: "excluded", why: "the encrypted backup blobs themselves and usage-repair snapshots" },
  "update-backups": { kind: "excluded", why: "this machine's per-update rollback snapshots (copies of config and .env)" },
  logs: { kind: "excluded", why: "log files and background-job output; the event history is in gateway.db" },
  "clean-workspaces": { kind: "excluded", why: "Lean runs' bare work folders: work files, like the visible workspace" },
  "skill-backups": { kind: "excluded", why: "local skill files archived on this machine before the gateway replaced them" },
  services: { kind: "excluded", why: "channel VPN service state bound to this host (profile revisions, fingerprint key, supervisor bundle); configure the service again after a restore" },
  // Regenerable: recreated at boot or on first use.
  "gateway.db-wal": { kind: "regenerable", why: "SQLite sidecar; the snapshot holds its committed pages and restore removes the stale one", derived: true },
  "gateway.db-shm": { kind: "regenerable", why: "SQLite sidecar; restore removes the stale one", derived: true },
  "gateway.lock": { kind: "regenerable", why: "the single-instance lock, taken at boot" },
  run: { kind: "regenerable", why: "the control MCP socket and the CA trust bundle, written at boot" },
  eg: { kind: "regenerable", why: "per-channel egress proxy sockets, bound at boot" },
  "run-tmp": { kind: "regenerable", why: "per-run credential files, removed after the run" },
  tmp: { kind: "regenerable", why: "working directories of sign-in and token-refresh turns" },
  runtime: { kind: "regenerable", why: "editor attach leases" },
  drivesync: { kind: "regenerable", why: "Drive bisync listing state; a missing listing makes the next pass a resync" },
  tools: { kind: "regenerable", why: "the Whisper binaries the installer builds" },
  models: { kind: "regenerable", why: "the Whisper models the installer downloads" },
  "update-state.json": { kind: "regenerable", why: "this machine's last update transaction" },
  "update.lock": { kind: "regenerable", why: "the update transaction lock" },
  "update-pending.json": { kind: "regenerable", why: "a restart marker of an update in flight" },
  "update-smoke": { kind: "regenerable", why: "the updater's smoke-test scratch root" },
  "service-reload-required.json": { kind: "regenerable", why: "a marker asking the operator to reload the service unit" },
  "dashboard-anchors.json": { kind: "regenerable", why: "the dashboard versions served before, kept so open tabs reload less; missing means none" },
  "activity-calls-release.json": { kind: "regenerable", why: "the dashboard pin of one process; missing means the daemon serves its boot commit" },
});

// Modules handed the runtime root as a parameter without resolving it themselves.
const ROOT_PARAMETER_MODULES = new Set(["src/util/singleton.js"]);

const NAME = String.raw`["'\x60]([A-Za-z0-9._-]+)["'\x60]`;
const DIRECT = new RegExp(String.raw`path\.(?:join|resolve)\(\s*(?:paths\.)?gatewayRoot\(\)\s*,\s*${NAME}`, "g");
const VIA_ROOT = new RegExp(String.raw`path\.(?:join|resolve)\(\s*root\s*,\s*${NAME}`, "g");
const SHELL = /(?:\$GW_HOME|\$\{CHANNELGATE_DIR:-[^}]*\}\})\/([A-Za-z0-9._-]+)/g;

function sourceFiles(dir: string): string[] {
  return (readdirSync(path.join(REPO, dir), { recursive: true }) as string[])
    .map((name) => path.posix.join(dir, name.split(path.sep).join("/")))
    .filter((file) => /\.(?:js|mjs|ts|sh)$/.test(file));
}

// name -> the files that write it.
function runtimeRootNames(): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  const add = (name: string, file: string) => {
    const clean = name.replace(/\.+$/, ""); // a sentence's full stop after "$GW_HOME/.backup-key."
    if (!found.has(clean)) found.set(clean, new Set());
    found.get(clean)!.add(file);
  };
  // scripts/check-* are the hosted lifecycle checks: they build disposable roots of their own.
  for (const file of [...sourceFiles("src"), ...sourceFiles("scripts")].filter((f) => !f.startsWith("scripts/check-"))) {
    const text = readFileSync(path.join(REPO, file), "utf8");
    if (file.endsWith(".sh")) {
      for (const match of text.matchAll(SHELL)) add(match[1], file);
      continue;
    }
    for (const match of text.matchAll(DIRECT)) add(match[1], file);
    if (/gatewayRoot|CHANNELGATE_DIR/.test(text) || ROOT_PARAMETER_MODULES.has(file)) {
      for (const match of text.matchAll(VIA_ROOT)) add(match[1], file);
    }
  }
  return found;
}

test("every runtime-root path the source writes is classified, and every classified one is still written", () => {
  const found = runtimeRootNames();
  const unclassified = [...found].filter(([name]) => !Object.hasOwn(RUNTIME_ROOT, name))
    .map(([name, files]) => `${name} (${[...files].join(", ")})`);
  assert.deepEqual(unclassified, [], "classify each new runtime-root path in test/backup-coverage.test.ts and docs/OPERATIONS.md");
  const stale = Object.entries(RUNTIME_ROOT).filter(([name, entry]) => !entry.derived && !found.has(name)).map(([name]) => name);
  assert.deepEqual(stale, [], "these classified paths are no longer written; remove them here and in docs/OPERATIONS.md");
});

test("the backed-up set is exactly what scripts/backup-config.sh archives", () => {
  const script = readFileSync(path.join(REPO, "scripts/backup-config.sh"), "utf8");
  const items = [...script.matchAll(/^\s*TAR_ITEMS\+?=\(([^)]*)\)/gm)].flatMap((match) => match[1].trim().split(/\s+/));
  const backedUp = Object.entries(RUNTIME_ROOT).filter(([, entry]) => entry.kind === "backed-up").map(([name]) => name);
  assert.deepEqual([...items].sort(), [...backedUp].sort());
});

test("the admin-saved manual pages and their shipped bases live under the backed-up config/", () => {
  const relative = path.relative(configDir(), overrideGuideDir());
  assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative), overrideGuideDir());
  assert.equal(path.relative(gatewayRoot(), configDir()), "config");
});

test("a runtime root restored without the dashboard pins serves the boot commit", () => {
  const root = tempDir("cg-restored-root-");
  const boot = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).trim();
  const restore = dashboard.useDashboardSource({ repo: REPO, boot });
  try {
    const state = dashboard.dashboardState(root, "restored-session");
    assert.equal(state.anchor, boot);
    assert.equal(state.refused, undefined);
    assert.deepEqual(dashboard.servedAnchors(root), []);
  } finally {
    restore();
  }
});

// ── The restore drill against a scratch runtime root ───────────────────────────────────────────
const LATEST = Math.max(...migrations.map((migration) => migration.version));

function scriptEnv(runtime: string): NodeJS.ProcessEnv {
  const db = path.join(runtime, "gateway.db");
  return {
    ...process.env,
    CHANNELGATE_DIR: runtime, CLAUDE_GATEWAY_DIR: runtime, CHANNELGATE_DB: db, CLAUDE_GATEWAY_DB: db,
    CG_WORKSPACE_DIR: path.join(runtime, "workspace"),
    CG_BACKUP_PASSPHRASE: "test-only-passphrase", CG_BACKUP_KEY_FILE: "",
  };
}
const runScript = (name: string, runtime: string) =>
  spawnSync("bash", [path.join(REPO, "scripts", name)], { env: scriptEnv(runtime), encoding: "utf8" });

test("the drill passes on a backup of a database the gateway migrated, and checks its schema version", async () => {
  // ensureTestEnv's scratch root, built by the gateway itself: ensureRoot creates config/,
  // channels/ and logs/ and opens gateway.db, which runs every migration.
  const store = await import("../src/config/store.js") as unknown as { ensureRoot: () => Promise<string> };
  const runtime = await store.ensureRoot();
  const backup = runScript("backup-config.sh", runtime);
  assert.equal(backup.status, 0, backup.stdout + backup.stderr);
  const drill = runScript("restore-drill.sh", runtime);
  assert.equal(drill.status, 0, drill.stdout + drill.stderr);
  assert.match(drill.stdout, new RegExp(`schema version ${LATEST} `));
});

test("the drill refuses a backup whose schema version is not this checkout's latest migration", () => {
  for (const version of [LATEST - 1, LATEST + 1]) {
    const runtime = tempDir("cg-drill-version-");
    mkdirSync(path.join(runtime, "config"), { recursive: true });
    writeFileSync(path.join(runtime, "config", "settings.json"), "{}\n");
    const db = new DatabaseSync(path.join(runtime, "gateway.db"));
    db.exec(`CREATE TABLE proof(value TEXT); PRAGMA user_version = ${version}`);
    db.close();
    const backup = runScript("backup-config.sh", runtime);
    assert.equal(backup.status, 0, backup.stdout + backup.stderr);
    const drill = runScript("restore-drill.sh", runtime);
    assert.notEqual(drill.status, 0, `version ${version} passed the drill`);
    assert.match(drill.stdout + drill.stderr, new RegExp(`schema version ${version}\\b.*latest migration is ${LATEST}`));
  }
});
