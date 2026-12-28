import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { historyMounts, seedProjectHistory, buildLaneArchiveArgs } = await import("../src/runtimes/container/history.js");

test("Codex exposes one transcript mount and keeps its settings parent on the lane HOME", () => {
  const target = { slug: "archive-test", platform: "slack" };
  assert.deepEqual(historyMounts(target).map(m => m.target), [
    "/home/agent/.claude/projects", "/home/agent/.codex/sessions",
  ]);
});

test("v1 active and archived files survive migration, repeat preparation and native rename", async t => {
  const { migrateSharedArchive, prepareLaneArchive } = await import("../src/runtimes/container/history-archive.ts");
  const root = await mkdtemp(path.join(tmpdir(), "archive-layout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  const admin = path.join(root, "admin");
  const shared = path.join(root, "shared");
  for (const home of [project, admin]) {
    const codex = path.join(home, ".codex");
    await mkdir(path.join(codex, "archived_sessions"), { recursive: true });
    await writeFile(path.join(codex, "archived_sessions/private.jsonl"), home);
    for (const file of ["auth.json", "config.toml", "state_5.sqlite"]) await writeFile(path.join(codex, file), home);
  }
  await seedProjectHistory({ sourceRoot: project, sharedRoot: shared });
  const active = path.join(shared, "codex-sessions");
  await writeFile(path.join(active, "live.jsonl"), "original");
  const old = path.join(shared, "codex-archived-sessions/private.jsonl");
  const inode = (await stat(old)).ino;
  await migrateSharedArchive(shared);
  await migrateSharedArchive(shared);
  for (const home of [project, admin]) {
    // The old mountpoint directory is not writable by the lane user on a real volume.
    await chmod(path.join(home, ".codex/archived_sessions"), 0o555);
    await prepareLaneArchive(home);
    await prepareLaneArchive(home);
    const codex = path.join(home, ".codex");
    // A scratch alias models the sessions bind. Native rename follows the two public CLI paths.
    await rmdir(path.join(codex, "sessions"));
    await symlink(active, path.join(codex, "sessions"));
    assert.equal((await stat(path.join(codex, "archived_sessions/private.jsonl"))).ino, inode);
    const [backup] = (await readdir(codex)).filter(name => name.startsWith(".cg-legacy-archive-"));
    assert.equal(await readFile(path.join(codex, backup, "private.jsonl"), "utf8"), home);
    await chmod(path.join(codex, backup), 0o700);
    for (const file of ["auth.json", "config.toml", "state_5.sqlite"]) assert.equal(await readFile(path.join(codex, file), "utf8"), home);
  }
  const inProject = path.join(project, ".codex");
  const inAdmin = path.join(admin, ".codex");
  await rename(path.join(inProject, "sessions/live.jsonl"), path.join(inProject, "archived_sessions/live.jsonl"));
  assert.equal(await readFile(path.join(inAdmin, "archived_sessions/live.jsonl"), "utf8"), "original");
  const { listCodexRollouts, findCodexRollout } = await import("../src/engines/codex-usage.js");
  assert.deepEqual(await listCodexRollouts(inAdmin), []);
  assert.equal(await findCodexRollout(inAdmin, "live"), "");
  await rename(path.join(inAdmin, "archived_sessions/live.jsonl"), path.join(inAdmin, "sessions/live.jsonl"));
  assert.deepEqual((await readdir(active)).sort(), [".cg-archive", "live.jsonl"]);
});

test("migration refuses an occupied archive destination or an unexpected private link", async t => {
  const { migrateSharedArchive, prepareLaneArchive } = await import("../src/runtimes/container/history-archive.ts");
  const root = await mkdtemp(path.join(tmpdir(), "archive-conflict-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "codex-archived-sessions"));
  await writeFile(path.join(root, "codex-archived-sessions/old"), "preserve");
  await mkdir(path.join(root, "codex-sessions/.cg-archive"), { recursive: true });
  await assert.rejects(migrateSharedArchive(root), /conflict/i);
  assert.equal(await readFile(path.join(root, "codex-archived-sessions/old"), "utf8"), "preserve");
  await mkdir(path.join(root, ".codex"));
  await symlink("../codex-sessions", path.join(root, ".codex/archived_sessions"));
  await assert.rejects(prepareLaneArchive(root), /unsafe/i);
});

test("the kernel rejects the old two-bind rename and accepts the linked archive on one bind", async t => {
  const ns = ["--user", "--map-root-user", "--mount", "--net", "--propagation", "private"];
  if (spawnSync("unshare", [...ns, "true"], { timeout: 5000 }).status !== 0) {
    t.skip("unprivileged Linux mount namespaces unavailable");
    return;
  }
  const { migrateSharedArchive, prepareLaneArchive } = await import("../src/runtimes/container/history-archive.ts");
  const root = await mkdtemp(path.join(tmpdir(), "archive-binds-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shared = path.join(root, "store");
  const home = path.join(root, "lane");
  const codex = path.join(home, ".codex");
  const active = path.join(shared, "codex-sessions");
  const old = path.join(shared, "codex-archived-sessions");
  for (const dir of [active, old, path.join(codex, "sessions"), path.join(codex, "archived_sessions")]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(path.join(active, "active.jsonl"), "fixture");
  function run(twoBinds: boolean) {
    const script = [
      'mount --bind "$1" "$3/sessions"',
      ...(twoBinds ? ['mount --bind "$2" "$3/archived_sessions"'] : []),
      'cd "$3"',
      'exec "$4" --input-type=module -e "$5"',
    ].join("\n");
    const code = [
      'import { rename } from "node:fs/promises";',
      'import assert from "node:assert/strict";',
      'const move = rename("sessions/active.jsonl", "archived_sessions/active.jsonl");',
      twoBinds ? 'await assert.rejects(move, { code: "EXDEV" });' : 'await move;',
    ].join("\n");
    const result = spawnSync("unshare", [...ns, "sh", "-ec", script, "archive-test", active, old, codex, process.execPath, code], { timeout: 10000, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  run(true);
  await migrateSharedArchive(shared);
  await prepareLaneArchive(home);
  run(false);
  assert.equal(await readFile(path.join(active, ".cg-archive/active.jsonl"), "utf8"), "fixture");
});

test("lane link helper runs with only the selected HOME and the image's Node", () => {
  const args = buildLaneArchiveArgs({ container: { homeVolume: "selected-home", image: "fixture" } }, { uidStrategy: "keep-id" });
  assert.deepEqual(args.flatMap((arg, i) => arg === "-v" ? [args[i + 1]] : []), ["selected-home:/home/agent"]);
  assert.equal(args[args.indexOf("--network") + 1], "none");
  assert.equal(args[args.indexOf("--entrypoint") + 1], "/usr/local/bin/node");
});

test("an interrupted move resumes only with the recorded archive directory", async t => {
  const { migrateSharedArchive } = await import("../src/runtimes/container/history-archive.ts");
  const root = await mkdtemp(path.join(tmpdir(), "archive-retry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dest = path.join(root, "codex-sessions/.cg-archive");
  await mkdir(dest, { recursive: true });
  await writeFile(path.join(dest, "existing.jsonl"), "original");
  await assert.rejects(migrateSharedArchive(root), /Missing original/);
  const info = await stat(dest, { bigint: true });
  const intent = path.join(root, ".archive-move-v2");
  await writeFile(intent, "other-directory");
  await assert.rejects(migrateSharedArchive(root), /identity/);
  await assert.rejects(stat(path.join(root, ".archive-ready-v2")), { code: "ENOENT" });
  await writeFile(intent, `${info.dev}:${info.ino}`);
  await migrateSharedArchive(root);
  assert.ok((await stat(path.join(root, ".archive-ready-v2"))).isDirectory());
  assert.equal(await readFile(path.join(dest, "existing.jsonl"), "utf8"), "original");
});
