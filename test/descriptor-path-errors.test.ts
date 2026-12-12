// An error raised by a filesystem call on a pinned directory used to carry the gateway's internal
// `/proc/self/fd/<n>/…` spelling all the way to the person: the live check saw
// `Could not synchronize skill "…": ENOTDIR: not a directory, open '/proc/self/fd/124/.claude'` in
// the daemon log, and the same text as the admin API's 503 body when a conversation's settings were
// saved. Every helper that walks a pinned folder now re-spells what it throws with the caller's own
// path (gateway/descriptor-paths.ts). These cases plant the link (or the unreadable folder) the
// helper meets mid-walk and check the message names the work folder's own path and no descriptor.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { respellDescriptors, namesDescriptor } = await import("../src/gateway/descriptor-paths.ts");
const { openWorkspaceDirectory, archiveWorkspaceEntry } = await import("../src/gateway/skills/workspace-backup.js") as any;
const { materializeBundle, pruneManagedSkills, readSkillManifest } = await import("../src/gateway/skills/materialize.js") as any;
const { enableSkills } = await import("../src/gateway/folders.js") as any;
const { openSharedDir, readSharedFile, listSharedFiles } = await import("../src/gateway/shared-files.ts");
const catalog = await import("../src/gateway/skills/catalog.js") as any;
const { applyMemoryOperations } = await import("../src/gateway/channel-memory.js") as any;

const scratch = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "cg-fd-errors-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

let count = 0;
// A work folder whose `.claude` is a link to another conversation's `.claude`, as the live race left it.
function linkedWorkFolder() {
  const root = path.join(scratch, `case-${++count}`);
  const work = path.join(root, "work");
  const other = path.join(root, "other-conversation", ".claude");
  mkdirSync(path.join(other, "skills"), { recursive: true });
  mkdirSync(work, { recursive: true });
  symlinkSync(other, path.join(work, ".claude"));
  return { root, work, other, skills: path.join(work, ".claude", "skills") };
}

async function failure(fn: () => unknown): Promise<any> {
  try { await fn(); } catch (error) { return error; }
  assert.fail("expected a failure");
}

function assertOwnPath(error: any, own: string, foreign?: string) {
  const text = `${error?.message}\n${error?.path ?? ""}\n${error?.stack ?? ""}`;
  assert.ok(!namesDescriptor(text), `names a descriptor: ${error?.message}`);
  assert.ok(String(error?.message).includes(own), `does not name ${own}: ${error?.message}`);
  if (foreign) assert.ok(!String(error?.message).includes(foreign), `names another conversation's folder: ${error?.message}`);
}

test("respellDescriptors: a known descriptor keeps the rest of the path; an unknown one becomes the fallback; the cause chain too", () => {
  const cause = Object.assign(new Error("ENOTDIR: not a directory, open '/proc/self/fd/77/x'"), { path: "/proc/self/fd/77/x" });
  const error = Object.assign(new Error("Could not open '/proc/self/fd/12/.claude/skills' or /proc/self/fd/99/y", { cause }), {});
  respellDescriptors(error, "/work/folder", [[{ fd: 12 }, "/work/folder"]]);
  assert.equal(error.message, "Could not open '/work/folder/.claude/skills' or /work/folder");
  assert.equal(cause.message, "ENOTDIR: not a directory, open '/work/folder'");
  assert.equal(cause.path, "/work/folder");
});

test("the workspace walk names the component that failed under the caller's path", async () => {
  const { work, skills, other } = linkedWorkFolder();
  const error = await failure(() => openWorkspaceDirectory(skills));
  assert.ok(["ENOTDIR", "ELOOP"].includes(error.code));
  assertOwnPath(error, path.join(work, ".claude"), other);
});

test("the live error: synchronizing a skill into a work folder whose `.claude` became a link", async () => {
  const { work, skills, other } = linkedWorkFolder();
  const error = await failure(() => materializeBundle(skills, "probe-skill", {
    revision: { id: 1, contentHash: "a".repeat(64) },
    files: [{ path: "SKILL.md", content: "---\nname: probe-skill\ndescription: probe\n---\n" }],
  }));
  assertOwnPath(error, path.join(work, ".claude"), other);
  // enableSkills wraps it exactly as the live log showed ("Could not synchronize skill …").
  catalog.putSkillRevision({ files: [{ path: "SKILL.md", content: "---\nname: fd-probe\ndescription: probe\n---\n\n# fd-probe\n" }], ownerKind: "local" });
  const wrapped = await failure(() => enableSkills(skills, ["fd-probe"], { authoritative: true, backupDir: path.join(work, "..", "backup") }));
  assert.match(wrapped.message, /^Could not synchronize skill "fd-probe": /);
  assertOwnPath(wrapped, path.join(work, ".claude"), other);
  // Pruning treats a skills folder it cannot open as absent: nothing to say, nothing thrown.
  assert.equal(await pruneManagedSkills(skills, new Set(), { authoritative: true }), 0);
});

test("a write that fails inside an opened skills folder names that folder", async () => {
  const skills = path.join(scratch, `readonly-${++count}`, ".claude", "skills");
  mkdirSync(skills, { recursive: true });
  chmodSync(skills, 0o500); // opened fine; the staging folder cannot be made in it
  try {
    const error = await failure(() => materializeBundle(skills, "probe-skill", {
      revision: { id: 1, contentHash: "a".repeat(64) },
      files: [{ path: "SKILL.md", content: "---\nname: probe-skill\ndescription: probe\n---\n" }],
    }));
    assert.equal(error.code, "EACCES");
    assertOwnPath(error, skills);
  } finally { chmodSync(skills, 0o755); }
});

test("reading a manifest through a folder that cannot be opened names that folder", async () => {
  const dir = path.join(scratch, `manifest-${++count}`);
  mkdirSync(path.join(dir, "skill"), { recursive: true });
  writeFileSync(path.join(dir, "skill", "SKILL.md"), "x");
  chmodSync(path.join(dir, "skill"), 0o000);
  try {
    const error = await failure(() => readSkillManifest(path.join(dir, "skill")));
    assertOwnPath(error, path.join(dir, "skill"));
  } finally { chmodSync(path.join(dir, "skill"), 0o755); }
});

test("archiving names the entry and the archive by their own paths", async () => {
  const root = path.join(scratch, `archive-${++count}`);
  const work = path.join(root, "work");
  mkdirSync(path.join(work, ".claude", "skills", "old"), { recursive: true });
  const backup = path.join(root, "backup");
  mkdirSync(backup);
  chmodSync(backup, 0o500); // the archive folder exists but nothing may be moved into it
  try {
    const error = await failure(() => archiveWorkspaceEntry(path.join(work, ".claude", "skills", "old"), backup));
    assert.equal(error.code, "EACCES");
    assertOwnPath(error, root);
  } finally { chmodSync(backup, 0o755); }
});

test("artifact-dir helpers name the path they were asked about", () => {
  const base = path.join(scratch, `shared-${++count}`);
  mkdirSync(path.join(base, "a", "locked"), { recursive: true });
  writeFileSync(path.join(base, "a", "locked", "f"), "x");
  chmodSync(path.join(base, "a", "locked"), 0o000);
  try {
    for (const run of [
      () => openSharedDir(base, "a/locked/inner"),
      () => readSharedFile(base, "a/locked/f"),
      () => listSharedFiles(base, "a/locked"),
    ]) {
      let error: any;
      try { run(); } catch (caught) { error = caught; }
      assert.ok(error, "expected a failure");
      assert.equal(error.code, "EACCES");
      assertOwnPath(error, path.join(base, "a"));
    }
  } finally { chmodSync(path.join(base, "a", "locked"), 0o755); }
});

test("a memory save that fails names the work folder, never a descriptor", async () => {
  const work = path.join(scratch, `memory-${++count}`);
  mkdirSync(path.join(work, "memory"), { recursive: true });
  chmodSync(path.join(work, "memory"), 0o500); // the topic file cannot be written
  try {
    const error = await failure(() => applyMemoryOperations(work, {}, [{ action: "write_topic", topic: "notes", content: "hello" }]));
    assertOwnPath(error, work);
  } finally { chmodSync(path.join(work, "memory"), 0o755); }
});

test("the admin API's 503 after a settings save names only the conversation's own folder", async () => {
  const { upsertChannelEntry, saveChannelMeta, defaultChannelMeta } = await import("../src/config/store.js") as any;
  const { ensureChannelFolder, effectiveWorkDir } = await import("../src/gateway/folders.js") as any;
  const { syncWorkspaceSkillsOrThrow } = await import("../src/gateway/skills/workspace-sync.js") as any;
  catalog.putSkillRevision({ files: [{ path: "SKILL.md", content: "---\nname: fd-sync\ndescription: probe\n---\n\n# fd-sync\n" }], ownerKind: "local" });
  const entry = await upsertChannelEntry("C_FD_SYNC", { name: "fd-sync", type: "channel", isDM: false });
  const meta = { ...defaultChannelMeta({ channelId: "C_FD_SYNC", name: "fd-sync", type: "channel", isDM: false, platform: "slack" }), skills: ["fd-sync"] };
  await saveChannelMeta(entry.slug, meta);
  await ensureChannelFolder(entry.slug, meta);
  const work = effectiveWorkDir(entry.slug, meta);
  const skills = path.join(work, ".claude", "skills");
  rmSync(path.join(skills, "fd-sync"), { recursive: true, force: true });
  chmodSync(skills, 0o500); // the skill cannot be written back: the save's sync fails
  try {
    const error = await failure(() => syncWorkspaceSkillsOrThrow({ channelSlugs: [entry.slug] }));
    assert.equal(error.status, 503);
    assert.match(error.message, /^Saved, but workspace skills could not be synchronized: /);
    assertOwnPath(error, work);
  } finally { chmodSync(skills, 0o755); }
});
