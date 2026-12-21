// The workspace reconciliation moves aside whatever sits where the gateway's skill folders go
// (skills/workspace-backup.js archiveWorkspaceEntry). A planted symbolic link used to be moved into
// the daemon's `skill-backups/<hash>/` like a real folder: the live check left 44 links there, each
// pointing at another conversation's `.claude`. Now a link whose target is outside the
// conversation's folder is removed — the node, never its target — with one `[safe-fs]` line naming
// the conversation's own path; a link that stays inside is archived as before, and so are real
// files and folders. The readers of the archive list and read nothing through a link.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

const root: string = ensureTestEnv() as string;
const { useFakeRuntime } = await import("./runtime-fake.js");
await useFakeRuntime();
const { upsertChannelEntry, saveChannelMeta, defaultChannelMeta } = await import("../src/config/store.js") as any;
const { ensureChannelFolder, effectiveWorkDir, workspaceSkillBackupDir } = await import("../src/gateway/folders.js") as any;
const { archiveWorkspaceEntry } = await import("../src/gateway/skills/workspace-backup.js") as any;
const { listDisplacedSkills, readDisplacedSkill } = await import("../src/gateway/skills/displaced.ts");

const SKILL = "---\nname: planted\ndescription: a skill-shaped folder\n---\n\n# planted\n";

async function conversation(id: string) {
  const entry = await upsertChannelEntry(id, { name: id.toLowerCase(), type: "channel", isDM: false });
  const meta = defaultChannelMeta({ channelId: id, name: entry.name, type: "channel", isDM: false, platform: "slack" });
  await saveChannelMeta(entry.slug, meta);
  return { entry, meta, work: effectiveWorkDir(entry.slug, meta) };
}

function backupEntries(work: string) {
  const dir = workspaceSkillBackupDir(work);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => !name.startsWith(".")).map((name) => ({ name, info: lstatSync(path.join(dir, name)) }));
}

function captureWarnings() {
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  return { lines, restore: () => { console.warn = warn; } };
}

test("a `.claude` linked to another conversation's is removed, not archived; the other conversation is untouched", async () => {
  const victim = await conversation("C_LINK_VICTIM");
  await ensureChannelFolder(victim.entry.slug, victim.meta);
  writeFileSync(path.join(victim.work, ".claude", "keep.txt"), "victim's own file");
  const planter = await conversation("C_LINK_PLANTER");
  mkdirSync(planter.work, { recursive: true });
  symlinkSync(path.join(victim.work, ".claude"), path.join(planter.work, ".claude"));
  const warnings = captureWarnings();
  try {
    await ensureChannelFolder(planter.entry.slug, planter.meta);
  } finally { warnings.restore(); }
  assert.ok(lstatSync(path.join(planter.work, ".claude")).isDirectory(), "the conversation gets its own real `.claude`");
  assert.deepEqual(backupEntries(planter.work).filter((e) => e.info.isSymbolicLink()), [], "no link kept in the archive");
  assert.equal(readFileSync(path.join(victim.work, ".claude", "keep.txt"), "utf8"), "victim's own file", "the target is never touched");
  assert.ok(existsSync(path.join(victim.work, ".claude", "skills")));
  const line = warnings.lines.find((l) => l.startsWith("[safe-fs] removed the link at "));
  assert.ok(line, `one [safe-fs] line: ${warnings.lines.join(" | ")}`);
  assert.ok(line.includes(path.join(planter.work, ".claude")), "names the conversation's own path");
  assert.ok(!line.includes(victim.work), "never the other conversation's folder");
});

test("a link that stays inside the conversation's folder is archived as before; a real folder too", async () => {
  const c = await conversation("C_LINK_INSIDE");
  await ensureChannelFolder(c.entry.slug, c.meta);
  // `.codex/skills` (Codex loads it; the gateway archives every entry): one link inside, one out, one real.
  mkdirSync(path.join(c.work, "my-skills", "inside"), { recursive: true });
  writeFileSync(path.join(c.work, "my-skills", "inside", "SKILL.md"), SKILL);
  const outside = path.join(root, "outside-skill");
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(outside, "SKILL.md"), SKILL);
  const codex = path.join(c.work, ".codex", "skills");
  mkdirSync(path.join(codex, "real-one"), { recursive: true });
  writeFileSync(path.join(codex, "real-one", "SKILL.md"), SKILL);
  symlinkSync("../../my-skills/inside", path.join(codex, "inside-link"));
  symlinkSync(outside, path.join(codex, "outside-link"));
  const warnings = captureWarnings();
  try {
    await ensureChannelFolder(c.entry.slug, c.meta);
  } finally { warnings.restore(); }
  const archived = backupEntries(c.work);
  const of = (prefix: string) => archived.find((e) => e.name.startsWith(`${prefix}-`));
  assert.ok(of("real-one")?.info.isDirectory(), "the real folder is archived");
  assert.ok(of("inside-link")?.info.isSymbolicLink(), "the inside link is archived as the link");
  assert.equal(of("outside-link"), undefined, "the outside link is not archived");
  assert.deepEqual(readdirSync(codex), [], "all three left the skills folder");
  assert.ok(existsSync(path.join(outside, "SKILL.md")), "the outside target is untouched");
  assert.ok(existsSync(path.join(c.work, "my-skills", "inside", "SKILL.md")), "the inside target is untouched");
  assert.equal(warnings.lines.filter((l) => l.startsWith("[safe-fs] removed the link at ")).length, 1);
});

test("the archiver judges a relative link from the folder it was found in, and a dangling one by its spelling", async () => {
  const base = path.join(root, "archiver-unit");
  const work = path.join(base, "work");
  const backup = path.join(base, "backup");
  mkdirSync(path.join(work, ".codex", "skills"), { recursive: true });
  mkdirSync(path.join(work, "lib"), { recursive: true });
  symlinkSync("../../lib", path.join(work, ".codex", "skills", "rel-inside"));
  symlinkSync("../../../elsewhere", path.join(work, ".codex", "skills", "rel-outside"));
  symlinkSync("/nonexistent/far/away", path.join(work, ".codex", "skills", "dangling-outside"));
  const warnings = captureWarnings();
  try {
    assert.match(await archiveWorkspaceEntry(path.join(work, ".codex", "skills", "rel-inside"), backup, { root: work }), /rel-inside-/);
    assert.equal(await archiveWorkspaceEntry(path.join(work, ".codex", "skills", "rel-outside"), backup, { root: work }), "");
    assert.equal(await archiveWorkspaceEntry(path.join(work, ".codex", "skills", "dangling-outside"), backup, { root: work }), "");
  } finally { warnings.restore(); }
  assert.deepEqual(readdirSync(backup).map((n) => n.replace(/-\d+-[0-9a-f-]+$/, "")), ["rel-inside"]);
  // Without a root (the container HOME sweep's staged copies) every entry is archived as before.
  symlinkSync("/nonexistent/far/away", path.join(work, ".codex", "skills", "no-root"));
  assert.match(await archiveWorkspaceEntry(path.join(work, ".codex", "skills", "no-root"), backup), /no-root-/);
});

test("the archive's readers never list or read a skill through a link an older gateway archived", async () => {
  const backup = path.join(root, "old-backups", "abc");
  mkdirSync(backup, { recursive: true });
  const target = path.join(root, "old-target", "planted");
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, "SKILL.md"), SKILL);
  symlinkSync(target, path.join(backup, `planted-${Date.now()}-00000000-0000-4000-8000-000000000000`));
  assert.deepEqual(await listDisplacedSkills([backup]), []);
  assert.equal(await readDisplacedSkill([backup], "planted"), null);
  // A backup folder that is itself a link lists nothing.
  const linkedBackup = path.join(root, "old-backups", "linked");
  mkdirSync(path.join(root, "old-backups", "real"), { recursive: true });
  // One name for both calls: two clock reads can fall in different milliseconds.
  const archived = path.join(root, "old-backups", "real", `planted-${Date.now()}-00000000-0000-4000-8000-000000000001`);
  mkdirSync(archived);
  writeFileSync(path.join(archived, "SKILL.md"), SKILL);
  symlinkSync(path.join(root, "old-backups", "real"), linkedBackup);
  assert.deepEqual(await listDisplacedSkills([path.join(root, "old-backups", "real")]), ["planted"], "a real archive still lists");
  assert.deepEqual(await listDisplacedSkills([linkedBackup]), []);
  rmSync(path.join(root, "old-backups"), { recursive: true, force: true });
});
