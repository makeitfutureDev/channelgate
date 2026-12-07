// A skill written straight into a conversation's skill folder is moved aside by the workspace
// reconciliation (src/gateway/skills/displaced.ts). It is no longer silent: the next turn says so
// to the person and tells the agent, once, and `skill` create `from_displaced` saves it to the
// catalog from the daemon's moved copy. Uses the prompt-echo `claude` stub, whose "answer" is the
// prompt it received, so the agent note and the person's line are both visible in a turn's reply.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chmod, lstat, mkdir, readdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures", "prompt-echo")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
const scratch = ensureTestEnv() as string;
const load = (name: string) => import(name);
const { useFakeRuntime } = await load("./runtime-fake.js");
await useFakeRuntime();
process.env.CG_WORKSPACE_DIR = path.join(scratch, "displaced-workspaces");

const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await load("../src/config/store.js");
const { saveSettings } = await load("../src/config/settings.js");
const { runMessage } = await load("../src/gateway/run.js");
const { ensureChannelFolder, effectiveWorkDir, workspaceSkillBackupDir, conversationSkillBackupDirs } = await load("../src/gateway/folders.js");
const { pruneManagedSkills, MANAGED_SKILL_MARKER } = await load("../src/gateway/skills/materialize.js");
const { DISPLACED_LEDGER, displacedSkillPreamble, displacedSkillWarning, readDisplacedSkill } = await load("../src/gateway/skills/displaced.ts");
const catalog = await load("../src/gateway/skills/catalog.js");
const { ctxFromClaims, gateAuthz, gateCardTier, gateEntryFor } = await load("../src/mcp/gateway-server.js");
const { register: registerSkillTools } = await load("../src/mcp/tools/skills.js");
const { GATE_CONTEXTS, gatePlaneFor } = await load("./fixtures/gate-decision-matrix.ts");

const MEMBER = "U_DISPLACED_MEMBER";
const say = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");
const exists = async (file: string) => Boolean(await lstat(file).catch(() => null));
const skillMd = (name: string, body = "1. Tag the release.\n2. Write the notes.\n3. Announce it.\n") => `---\nname: ${name}\ndescription: A three-step ${name} checklist\n---\n\n# ${name}\n\n${body}`;

async function conversation(id: string, name: string) {
  await setUser(MEMBER, { name: "Displaced Member", approved: true, isAdmin: false });
  const entry = await upsertChannelEntry(id, { name, type: "channel" });
  const meta = { channelId: id, name, type: "channel", isDM: false, template: "custom", engine: "claude", cleanMode: false, allowNetwork: false, memory: false, access: "approved" };
  await saveChannelMeta(entry.slug, meta);
  const cwd = effectiveWorkDir(entry.slug, meta);
  await mkdir(path.join(cwd, ".claude", "skills"), { recursive: true });
  return { entry, meta, cwd, skills: path.join(cwd, ".claude", "skills") };
}

async function plantSkill(skillsDir: string, name: string, extra: (dir: string) => Promise<void> = async () => {}) {
  const dir = path.join(skillsDir, name);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "SKILL.md"), skillMd(name));
  await extra(dir);
  return dir;
}

function skillTools(channelId: string, slug: string, authorId = MEMBER) {
  const tools = new Map<string, (args: Record<string, unknown>) => Promise<any>>();
  registerSkillTools({ registerTool: (name: string, _definition: unknown, handler: any) => tools.set(name, handler) },
    ctxFromClaims({ channelId, slug, authorId, threadKey: "1700000000.000700", principalTrusted: true, engine: "claude", toolset: "full" }));
  return (name: string, args: Record<string, unknown>) => tools.get(name)!(args);
}

test("pruneManagedSkills reports each entry it archives and still returns the count", async () => {
  const skills = path.join(scratch, "prune-report", ".claude", "skills");
  const backupDir = path.join(scratch, "prune-report-backup");
  await plantSkill(skills, "drafted");
  await writeFile(path.join(skills, "notes.txt"), "loose file\n");
  const archived: { name: string; archivePath: string }[] = [];
  assert.equal(await pruneManagedSkills(skills, [], { authoritative: true, backupDir, onArchived: (entry: any) => archived.push(entry) }), 2);
  assert.deepEqual(archived.map((entry) => entry.name).sort(), ["drafted", "notes.txt"]);
  for (const entry of archived) {
    assert.equal(path.dirname(entry.archivePath), backupDir);
    assert.match(path.basename(entry.archivePath), new RegExp(`^${entry.name.replace(".", "\\.")}-\\d{13}-[0-9a-f-]{36}$`));
  }
});

test("a skill-shaped folder is reported as displaced, anything else is archived silently, and only the turn takes it", async () => {
  const { entry, meta, cwd, skills } = await conversation("C_DISPLACED_FOLDER", "displaced-folder");
  await plantSkill(skills, "release-checklist");
  await mkdir(path.join(skills, "no-frontmatter"));
  await writeFile(path.join(skills, "no-frontmatter", "SKILL.md"), "Just text, no name or description\n");
  await writeFile(path.join(skills, "stray.md"), "not a skill\n");

  // An intake or a settings save moves them and keeps the skill pending for the next turn.
  const intake = await ensureChannelFolder(entry.slug, meta);
  assert.deepEqual(intake.displaced.map((d: any) => d.name), ["release-checklist"]);
  assert.match(intake.displaced[0].at, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual((await readdir(skills)).sort(), ["gateway-usage"], "all three are gone from the workspace");
  const backupDir = workspaceSkillBackupDir(cwd);
  const archives = (await readdir(backupDir)).filter((name) => !name.startsWith("."));
  assert.equal(archives.length, 3, "the non-skill entries are archived too, as before");
  assert.equal(await exists(path.join(backupDir, DISPLACED_LEDGER)), true);

  // The turn's own provisioning takes them once.
  const turn = await ensureChannelFolder(entry.slug, meta, { takeDisplaced: true });
  assert.deepEqual(turn.displaced.map((d: any) => d.name), ["release-checklist"]);
  assert.equal(turn.displaced[0].archivePath, intake.displaced[0].archivePath);
  assert.deepEqual((await ensureChannelFolder(entry.slug, meta, { takeDisplaced: true })).displaced, []);
  assert.equal(await exists(path.join(backupDir, DISPLACED_LEDGER)), false);
});

test("the turn that finds a moved skill says so and tells the agent; the next turn does neither", async () => {
  saveSettings({ engine: "claude", agentMemory: false, memoryReviewEvery: 0, composioMode: "personal" });
  const { entry, meta, skills } = await conversation("C_DISPLACED_TURN", "displaced-turn");
  await plantSkill(skills, "release-checklist");
  await ensureChannelFolder(entry.slug, meta); // the intake's reconciliation, as on every chat system

  const first = await runMessage({ channelId: "C_DISPLACED_TURN", authorId: MEMBER, text: "hi", threadKey: "8100.001", origin: "slack_foreground", preferCold: true });
  assert.match(first.content, /^`release-checklist` was saved straight into this conversation's skill folder, so it was never a real skill and has been moved aside\. Ask me to save it as a skill and I will add it to the catalog\.\n\n/);
  assert.match(first.content, /\[Gateway note: before this turn the skill folder `\.claude\/skills\/release-checklist` was moved out of the workspace: skills are saved in the catalog, not written to disk, and it is not active\. If the person wants it, save it with the `skill` tool, action `create`, `from_displaced: "release-checklist"` \(the gateway reads the moved copy; you cannot\), confirming scope as for any new skill\.\]\n\n/);
  assert.match(first.content, /\n\nhi$/);
  const said = displacedSkillWarning([{ name: "a", archivePath: "", at: "" }]) + displacedSkillPreamble([{ name: "a", archivePath: "", at: "" }]);
  assert.doesNotMatch(said, /Slack|Teams|Google Chat|Claude|Codex/, "neutral wording: no chat system or harness named");

  const second = await runMessage({ channelId: "C_DISPLACED_TURN", authorId: MEMBER, text: "and now?", threadKey: "8100.001", origin: "slack_foreground", preferCold: true });
  assert.doesNotMatch(second.content, /moved aside|Gateway note: before this turn/);
});

test("from_displaced creates a channel skill with the exact bytes; the archive stays; the next message materializes it", async () => {
  const { entry, meta, cwd, skills } = await conversation("C_DISPLACED_IMPORT", "displaced-import");
  const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10, 0x00]);
  await plantSkill(skills, "release-checklist", async (dir) => {
    await mkdir(path.join(dir, "scripts"));
    await writeFile(path.join(dir, "scripts", "tag.sh"), "#!/bin/sh\ngit tag \"$1\"\n");
    await chmod(path.join(dir, "scripts", "tag.sh"), 0o755);
    await writeFile(path.join(dir, "logo.png"), binary);
  });
  await ensureChannelFolder(entry.slug, meta);
  const call = skillTools("C_DISPLACED_IMPORT", entry.slug);

  const created = await call("skill", { action: "create", from_displaced: "release-checklist", roi_minutes_saved: 5 });
  assert.match(say(created), /Created channel skill `release-checklist` \(revision 1, 3 file\(s\)\)/);
  assert.doesNotMatch(say(created), /symbolic link/);
  const skill = catalog.getSkill("release-checklist");
  assert.equal(skill.channelScope, "C_DISPLACED_IMPORT");
  const files = Object.fromEntries(catalog.skillBundle(skill).files.map((f: any) => [f.path, f]));
  assert.deepEqual(Object.keys(files).sort(), ["SKILL.md", "logo.png", "scripts/tag.sh"]);
  assert.equal(Buffer.from(files["SKILL.md"].content).toString("utf8"), skillMd("release-checklist"));
  assert.ok(Buffer.from(files["logo.png"].content).equals(binary));
  assert.equal(files["scripts/tag.sh"].executable, true);
  assert.match(say(await call("skill_catalog", { action: "info", skill: "release-checklist" })), /release-checklist/);

  const backupDir = workspaceSkillBackupDir(cwd);
  assert.ok((await readdir(backupDir)).some((name) => name.startsWith("release-checklist-")), "the moved copy is left in place");

  const next = await ensureChannelFolder(entry.slug, await getChannelMeta(entry.slug));
  assert.equal(await exists(path.join(skills, "release-checklist", MANAGED_SKILL_MARKER)), true);
  assert.equal(await readFile(path.join(skills, "release-checklist", "SKILL.md"), "utf8"), skillMd("release-checklist"));
  assert.deepEqual(next.displaced, [], "the catalog copy is the gateway's own: nothing is moved");
});

test("a symbolic link in the moved copy is skipped and named", async () => {
  const { entry, meta, skills } = await conversation("C_DISPLACED_LINK", "displaced-link");
  await plantSkill(skills, "linked-skill", async (dir) => {
    await writeFile(path.join(dir, "notes.md"), "kept\n");
    await symlink("/etc/hostname", path.join(dir, "host-file"));
  });
  await ensureChannelFolder(entry.slug, meta);
  const created = await skillTools("C_DISPLACED_LINK", entry.slug)("skill", { action: "create", from_displaced: "linked-skill" });
  assert.match(say(created), /Created channel skill `linked-skill` \(revision 1, 2 file\(s\)\)/);
  assert.match(say(created), /Skipped a symbolic link in the moved copy \(not part of the skill\): `host-file`\./);
  assert.deepEqual(catalog.skillBundle(catalog.getSkill("linked-skill")).files.map((f: any) => f.path).sort(), ["SKILL.md", "notes.md"]);
});

test("an entry swapped for a symbolic link after the move is never read through", async () => {
  // A folder moved by rename keeps its inode, so a process whose working directory was inside it
  // can still change it after the move. Swap a file and a folder for links between the listing
  // and the read: neither link's target is imported, both are named.
  const { entry, meta, cwd, skills } = await conversation("C_DISPLACED_RACE", "displaced-race");
  const secretDir = path.join(scratch, "displaced-race-secret");
  await mkdir(secretDir, { recursive: true });
  await writeFile(path.join(secretDir, "settings.json"), "SECRET-BYTES\n");
  await plantSkill(skills, "racy-skill", async (dir) => {
    await writeFile(path.join(dir, "notes.md"), "plain notes\n");
    await mkdir(path.join(dir, "refs"));
    await writeFile(path.join(dir, "refs", "a.md"), "ref\n");
  });
  await ensureChannelFolder(entry.slug, meta);
  const dirs = await conversationSkillBackupDirs(entry.slug, meta);
  const swapped: string[] = [];
  const found = await readDisplacedSkill(dirs, "racy-skill", {
    beforeOpen: async (relPath: string) => {
      if (relPath !== "notes.md" && relPath !== "refs") return;
      const archive = (await readdir(workspaceSkillBackupDir(cwd))).find((name) => name.startsWith("racy-skill-"))!;
      const target = path.join(workspaceSkillBackupDir(cwd), archive, relPath);
      await rename(target, `${target}.old`);
      await symlink(relPath === "refs" ? secretDir : path.join(secretDir, "settings.json"), target);
      swapped.push(relPath);
    },
  });
  assert.deepEqual(swapped.sort(), ["notes.md", "refs"]);
  assert.deepEqual(found.files.map((f: any) => f.path).sort(), ["SKILL.md"]);
  assert.ok(found.files.every((f: any) => !Buffer.from(f.content).toString("utf8").includes("SECRET-BYTES")));
  assert.deepEqual(found.skipped.sort(), ["notes.md", "refs"]);
});

test("a nested skill folder in the moved copy is left out and named; links inside it are not", async () => {
  const { entry, meta, skills } = await conversation("C_DISPLACED_NESTED", "displaced-nested");
  await plantSkill(skills, "outer-skill", async (dir) => {
    await mkdir(path.join(dir, "sub"));
    await writeFile(path.join(dir, "sub", "SKILL.md"), skillMd("sub"));
    await writeFile(path.join(dir, "sub", "notes.md"), "inner\n");
    await symlink("/etc/hostname", path.join(dir, "sub", "x"));
  });
  await ensureChannelFolder(entry.slug, meta);
  const created = say(await skillTools("C_DISPLACED_NESTED", entry.slug)("skill", { action: "create", from_displaced: "outer-skill" }));
  assert.match(created, /Created channel skill `outer-skill` \(revision 1, 1 file\(s\)\)/);
  assert.match(created, /Left out a folder that is a skill of its own in the moved copy: `sub\/`\./);
  assert.doesNotMatch(created, /symbolic link/);
});

test("an unknown name lists what was moved here; files and from_displaced together, or neither, are refused", async () => {
  const { entry, meta, skills } = await conversation("C_DISPLACED_REFUSE", "displaced-refuse");
  await plantSkill(skills, "first-draft");
  await ensureChannelFolder(entry.slug, meta);
  await plantSkill(skills, "second-draft");
  await ensureChannelFolder(entry.slug, meta);
  const call = skillTools("C_DISPLACED_REFUSE", entry.slug);

  const unknown = say(await call("skill", { action: "create", from_displaced: "never-written" }));
  assert.match(unknown, /No skill named `never-written` was moved out of this conversation's skill folder\. Moved skills here, newest first: `second-draft`, `first-draft`\. Nothing was changed\./);
  assert.match(say(await call("skill", { action: "create", from_displaced: "../first-draft" })), /No skill named `\.\.\/first-draft`/);

  const both = say(await call("skill", { action: "create", from_displaced: "first-draft", files: [{ path: "SKILL.md", content: skillMd("other") }] }));
  assert.match(both, /pass exactly one of `files` .* or `from_displaced`/);
  assert.match(say(await call("skill", { action: "create" })), /pass exactly one of `files`/);
  assert.equal(catalog.getSkill("first-draft"), null);
  assert.equal(catalog.getSkill("other"), null);
});

test("another conversation's moved skills are out of reach", async () => {
  const owner = await conversation("C_DISPLACED_OWNER", "displaced-owner");
  await plantSkill(owner.skills, "private-draft");
  await ensureChannelFolder(owner.entry.slug, owner.meta);
  const other = await conversation("C_DISPLACED_OTHER", "displaced-other");
  assert.notDeepEqual(await conversationSkillBackupDirs(other.entry.slug), await conversationSkillBackupDirs(owner.entry.slug));
  const refused = say(await skillTools("C_DISPLACED_OTHER", other.entry.slug)("skill", { action: "create", from_displaced: "private-draft" }));
  assert.match(refused, /No skill named `private-draft`[\s\S]*No skill has been moved out of it\./);
  assert.equal(catalog.getSkill("private-draft"), null);
});

test("a member asking for an organization skill from a moved copy still files a promotion request", async () => {
  const { entry, meta, skills } = await conversation("C_DISPLACED_ORG", "displaced-org");
  await plantSkill(skills, "org-draft");
  await ensureChannelFolder(entry.slug, meta);
  const created = say(await skillTools("C_DISPLACED_ORG", entry.slug)("skill", { action: "create", from_displaced: "org-draft", scope: "organization" }));
  assert.match(created, /Created channel skill `org-draft`/);
  assert.match(created, /promotion request #\d+ is filed/);
  assert.equal(catalog.getSkill("org-draft").channelScope, "C_DISPLACED_ORG");
});

test("skill create decides the same with from_displaced as with files, in every kind of conversation", async () => {
  for (const context of GATE_CONTEXTS) {
    const gate = (await gatePlaneFor(context)).get("skill");
    for (const extra of [{}, { scope: "organization" }, { personal: true }]) {
      const withFiles = { action: "create", files: [{ path: "SKILL.md", content: skillMd("gate") }], ...extra };
      const fromDisplaced = { action: "create", from_displaced: "gate", ...extra };
      const a = gateEntryFor(gate, withFiles);
      const b = gateEntryFor(gate, fromDisplaced);
      assert.equal(gateAuthz(b, fromDisplaced), gateAuthz(a, withFiles), `${context.name}: ${JSON.stringify(extra)}`);
      assert.equal(gateCardTier(b, fromDisplaced), gateCardTier(a, withFiles));
      assert.equal(await b.details(fromDisplaced), await a.details(withFiles));
    }
  }
});
