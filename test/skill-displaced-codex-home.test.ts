// Skills an agent writes into the skill folders an engine loads from the conversation's container
// HOME (Codex: `$CODEX_HOME/skills` of every Codex home, and `~/.agents/skills`) are moved aside by
// the turn's own provisioning, announced on that turn, and importable with `skill` create
// `from_displaced` — like a skill written into the workspace's `.claude/skills`
// (test/skill-displaced-import.test.ts). Claude Code under `--setting-sources ""` loads no HOME
// skill folder, so `~/.claude/skills` is left alone.
//
// The in-container script is EXECUTED by this machine's /bin/sh against a scratch directory that
// stands in for the HOME volume (as test/container-carry.test.js does), and a fake runtime backend
// carries the turn, so no container CLI is needed.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, readdir, readFile, readlink, rename, symlink, writeFile } from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv, tempDir } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures", "prompt-echo")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
const scratch = ensureTestEnv() as string;
const load = (name: string) => import(name);
const { createFakeRuntimeBackend, useFakeRuntime } = await load("./runtime-fake.js");
const fake = createFakeRuntimeBackend();
await useFakeRuntime(fake);
process.env.CG_WORKSPACE_DIR = path.join(scratch, "home-skill-workspaces");

const { setUser, upsertChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { saveSettings } = await load("../src/config/settings.js");
const { runMessage } = await load("../src/gateway/run.js");
const { conversationSkillBackupDirs, homeSkillBackupDir, ensureChannelFolder } = await load("../src/gateway/folders.js");
const { displaceHomeSkills, displacedSkillPreamble, displacedSkillWarning, readDisplacedSkill } = await load("../src/gateway/skills/displaced.ts");
const { archiveWorkspaceEntry } = await load("../src/gateway/skills/workspace-backup.js");
const { buildMoveAsideScript, createContainerHomeVolume, homeSkillFolders, homeSkillsLoadedBy } = await load("../src/runtimes/container/home-volume.ts");
const { containerImagePaths } = await load("../src/runtimes/container/image-paths.js");
const { OPTIONAL_METHODS } = await load("../src/runtimes/contract.js");
const { containerBackend } = await load("../src/runtimes/container/index.js");
const catalog = await load("../src/gateway/skills/catalog.js");
const { ctxFromClaims } = await load("../src/mcp/gateway-server.js");
const { register: registerSkillTools } = await load("../src/mcp/tools/skills.js");

const MEMBER = "U_HOME_SKILL_MEMBER";
const ADMIN = "U_HOME_SKILL_ADMIN";
const say = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");
const exists = async (file: string) => Boolean(await lstat(file).catch(() => null));
const skillMd = (name: string) => `---\nname: ${name}\ndescription: A three-step ${name} checklist\n---\n\n# ${name}\n\n1. Tag.\n2. Note.\n3. Announce.\n`;

async function plantSkill(dir: string, name: string) {
  await mkdir(path.join(dir, name), { recursive: true });
  await writeFile(path.join(dir, name, "SKILL.md"), skillMd(name));
  return path.join(dir, name);
}

// A container whose HOME is a scratch directory: every path the image declares, moved under it.
function scratchContainer(home: string, extra: Record<string, unknown> = {}) {
  const image = containerImagePaths();
  const moved = Object.fromEntries(Object.entries(image).map(([key, value]) => [key, typeof value === "string" && value.startsWith(`${image.home}/`) ? `${home}${value.slice(image.home.length)}` : value]));
  return { ...moved, home, name: "cg-test-home", baseCodexHome: `${home}/.codex`, ...extra };
}

// The exec the real backend would run inside the container, run here by /bin/sh.
function shellExec(calls: string[][] = []) {
  return {
    async runExec(_target: unknown, args: string[]) {
      calls.push([...args]);
      try {
        const stderr = execFileSync("/bin/sh", ["-c", args[3]], { stdio: ["ignore", "pipe", "pipe"] });
        return { code: 0, stdout: "", stderr: String(stderr || "") };
      } catch (error: any) {
        return { code: error.status ?? 1, stdout: "", stderr: String(error.stderr || error.message) };
      }
    },
  };
}

// The fake runtime's HOME sweep: the real home-volume module over a scratch HOME per lane.
const homes = new Map<string, string>();
const homeOf = (target: any) => {
  const key = `${target.slug}:${target.runtimeScope}`;
  if (!homes.has(key)) homes.set(key, tempDir(`cg-home-${target.runtimeScope}-`));
  return homes.get(key)!;
};
const sweeps: { slug: string; lane: string }[] = [];
fake.moveAsideHomeSkills = async (target: any, options: any) => {
  sweeps.push({ slug: target.slug, lane: target.runtimeScope });
  const volume = createContainerHomeVolume({ exec: shellExec(), lifecycle: { async ensureUp() {} } });
  return volume.moveAsideHomeSkills({ ...target, container: scratchContainer(homeOf(target)) }, options);
};

async function conversation(id: string, name: string) {
  await setUser(MEMBER, { name: "Home Member", approved: true, isAdmin: false });
  await setUser(ADMIN, { name: "Home Admin", approved: true, isAdmin: true });
  const entry = await upsertChannelEntry(id, { name, type: "channel" });
  const meta = { channelId: id, name, type: "channel", isDM: false, template: "custom", engine: "codex", cleanMode: false, allowNetwork: false, memory: false, access: "approved" };
  await saveChannelMeta(entry.slug, meta);
  return { entry, meta };
}

function skillTools(channelId: string, slug: string, authorId = MEMBER) {
  const tools = new Map<string, (args: Record<string, unknown>) => Promise<any>>();
  registerSkillTools({ registerTool: (name: string, _definition: unknown, handler: any) => tools.set(name, handler) },
    ctxFromClaims({ channelId, slug, authorId, threadKey: "1700000000.000800", principalTrusted: true, engine: "codex", toolset: "full" }));
  return (name: string, args: Record<string, unknown>) => tools.get(name)!(args);
}

test("the swept folders are the ones Codex loads, read from the engine facts; Claude's home folder is not one", () => {
  const image = containerImagePaths();
  const rels = homeSkillFolders({ ...image, baseCodexHome: image.codexHome }).map((folder: any) => folder.rel);
  for (const rel of [".agents/skills", ".codex/skills", ".codex-channel/skills", ".codex-eu/skills"]) assert.ok(rels.includes(rel), rel);
  assert.ok(!rels.some((rel: string) => rel.startsWith(".claude")), "Claude Code under --setting-sources \"\" loads no HOME skill folder");
  // prepareTarget points codexHome at the selected license's directory: both it and the shared one are swept.
  const licensed = homeSkillFolders({ ...image, baseCodexHome: image.codexHome, codexHome: `${image.home}/.cg-licenses/codex-api-1234abcd` });
  assert.ok(licensed.some((folder: any) => folder.rel === ".cg-licenses/codex-api-1234abcd/skills"));
  assert.ok(licensed.some((folder: any) => folder.rel === ".codex/skills"));
  // Nothing outside the HOME is ever listed, and every key is the gateway's own, not a name from the volume.
  const outside = homeSkillFolders({ ...image, baseCodexHome: "/etc/codex", codexHome: "/etc/codex" });
  assert.ok(!outside.some((folder: any) => folder.rel.includes("etc")));
  for (const folder of licensed) assert.match(folder.key, /^f[0-9a-f]{12}$/);
  // The same folder has the same key in every sweep, so a later sweep knows where a staged entry came from.
  assert.equal(homeSkillFolders({ ...image, baseCodexHome: image.codexHome }).find((folder: any) => folder.rel === ".codex/skills").key, licensed.find((folder: any) => folder.rel === ".codex/skills").key);
  assert.equal(licensed.find((folder: any) => folder.rel === ".agents/skills").label, "~/.agents/skills");
  assert.ok(OPTIONAL_METHODS.includes("moveAsideHomeSkills"));
  assert.equal(typeof containerBackend.moveAsideHomeSkills, "function");
});

test("the in-container script moves every loaded entry aside, keeps dot entries and Claude's folder, and moves a linked folder as the link", async () => {
  const home = tempDir("cg-home-script-");
  const staging = tempDir("cg-home-staging-");
  const outside = tempDir("cg-home-outside-");
  const folders = homeSkillFolders(scratchContainer(home));
  const key = (rel: string) => folders.find((folder: any) => folder.rel === rel).key;
  await plantSkill(path.join(home, ".codex", "skills"), "codex-drafted");
  await plantSkill(path.join(home, ".codex", "skills", ".system"), "skill-creator");
  await writeFile(path.join(home, ".codex", "skills", "SKILL.md"), skillMd("loose"));
  await plantSkill(path.join(home, ".agents", "skills", "group"), "inner");
  await plantSkill(path.join(home, ".claude", "skills"), "claude-home");
  await plantSkill(outside, "linked-target");
  await mkdir(path.join(home, ".codex-channel"), { recursive: true });
  await symlink(outside, path.join(home, ".codex-channel", "skills"));
  await symlink(outside, path.join(home, ".codex-eu"));

  // The daemon creates every staging folder; the script creates none.
  for (const folder of folders) await mkdir(path.join(staging, folder.key));
  execFileSync("/bin/sh", ["-c", buildMoveAsideScript(home, staging, folders)]);

  assert.deepEqual((await readdir(path.join(home, ".codex", "skills"))).sort(), [".system"], "Codex's own bundled set stays");
  assert.deepEqual((await readdir(path.join(staging, key(".codex/skills")))).sort(), ["SKILL.md", "codex-drafted"]);
  assert.deepEqual(await readdir(path.join(home, ".agents", "skills")), []);
  assert.deepEqual(await readdir(path.join(staging, key(".agents/skills"))), ["group"]);
  assert.equal(await exists(path.join(home, ".claude", "skills", "claude-home", "SKILL.md")), true);
  // A linked folder, or a linked folder above it, is moved as the link; what it points at is untouched.
  assert.equal(await exists(path.join(home, ".codex-channel", "skills")), false);
  assert.equal(await readlink(path.join(staging, key(".codex-channel/skills"), "skills")), outside);
  assert.equal(await exists(path.join(home, ".codex-eu")), false);
  assert.equal(await readlink(path.join(staging, key(".codex-eu/skills"), ".codex-eu")), outside);
  assert.equal(await readFile(path.join(outside, "linked-target", "SKILL.md"), "utf8"), skillMd("linked-target"));
  // A second run finds nothing to move and still succeeds.
  execFileSync("/bin/sh", ["-c", buildMoveAsideScript(home, tempDir("cg-home-staging-"), folders)]);
});

test("a script whose staging the daemon already removed moves nothing and re-creates nothing", async () => {
  const home = tempDir("cg-home-late-");
  const staging = path.join(tempDir("cg-home-late-staging-"), "gone");
  const folders = homeSkillFolders(scratchContainer(home));
  await plantSkill(path.join(home, ".codex", "skills"), "keepme");
  const stderr = execFileSync("/bin/sh", ["-c", buildMoveAsideScript(home, staging, folders)], { stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(await exists(path.join(home, ".codex", "skills", "keepme", "SKILL.md")), true, "left in place");
  assert.equal(await exists(staging), false, "the staging is not re-created");
  assert.equal(String(stderr), "");
});

test("the backend archives each staged entry through the daemon's archiver and removes its staging", async () => {
  const home = tempDir("cg-home-backend-");
  const artifactDir = tempDir("cg-home-artifacts-");
  const backupDir = path.join(tempDir("cg-home-backup-"), "archive");
  await plantSkill(path.join(home, ".codex", "skills"), "codex-drafted");
  await mkdir(path.join(home, ".agents", "skills"), { recursive: true });
  await writeFile(path.join(home, ".agents", "skills", "notes.txt"), "not a skill\n");
  const calls: string[][] = [];
  const ensured: unknown[] = [];
  const volume = createContainerHomeVolume({ exec: shellExec(calls), lifecycle: { async ensureUp(_t: unknown, opts: unknown) { ensured.push(opts); } } });
  const target = { slug: "home-backend", artifactDir, container: scratchContainer(home) };
  const archived = await volume.moveAsideHomeSkills(target, { archive: async (entry: any) => ({ ...entry, archivePath: await archiveWorkspaceEntry(entry.stagedPath, backupDir) }) });
  assert.deepEqual(archived.map((entry: any) => [entry.folder, entry.name]).sort(), [["~/.agents/skills", "notes.txt"], ["~/.codex/skills", "codex-drafted"]]);
  for (const entry of archived) assert.equal(path.dirname(entry.archivePath), backupDir);
  assert.deepEqual(await readdir(path.join(artifactDir, "home-skills")), [], "the staging is removed");
  assert.equal(calls.length, 1, "one exec");
  assert.deepEqual(calls[0].slice(0, 3), ["cg-test-home", "/bin/sh", "-c"]);
  assert.equal(ensured.length, 1);

  const failing = createContainerHomeVolume({ exec: { async runExec() { return { code: 1, stderr: "no such container" }; } }, lifecycle: { async ensureUp() {} } });
  await assert.rejects(failing.moveAsideHomeSkills(target, { archive: async () => null }), /no such container/);
  assert.deepEqual(await readdir(path.join(artifactDir, "home-skills")), []);
});

test("a failed or timed-out move still archives what it moved; nothing staged is deleted unarchived; a later sweep takes what was left", async () => {
  const home = tempDir("cg-home-timeout-");
  const artifactDir = tempDir("cg-home-timeout-artifacts-");
  const backupDir = path.join(tempDir("cg-home-timeout-backup-"), "archive");
  await plantSkill(path.join(home, ".codex", "skills"), "keepme");
  await plantSkill(path.join(home, ".agents", "skills"), "stuck");
  const logs: string[] = [];
  // The real script runs, then the exec answers as a timed-out `podman exec` does.
  const timedOut = {
    async runExec(target: unknown, args: string[]) {
      await shellExec().runExec(target, args);
      return { code: 124, stdout: "", stderr: "\n[timed out after 60000ms]" };
    },
  };
  const volume = createContainerHomeVolume({ exec: timedOut, lifecycle: { async ensureUp() {} }, log: (line: string) => logs.push(line) });
  const target = { slug: "home-timeout", artifactDir, container: scratchContainer(home) };
  const archived = await volume.moveAsideHomeSkills(target, {
    archive: async (entry: any) => {
      if (entry.name === "stuck") throw new Error("workspace entry changed while archiving");
      return { ...entry, archivePath: await archiveWorkspaceEntry(entry.stagedPath, backupDir) };
    },
  });
  assert.deepEqual(archived.map((entry: any) => entry.name), ["keepme"], "the timed-out sweep still archives what it moved");
  assert.equal(await readFile(path.join(archived[0].archivePath, "SKILL.md"), "utf8"), skillMd("keepme"));
  assert.ok(logs.some((line) => /timed out/.test(line) && /1 left staged/.test(line)), logs.join("\n"));
  // The entry whose archive failed is still staged, out of the HOME, not deleted.
  const [staged] = await readdir(path.join(artifactDir, "home-skills"));
  const stuckKey = homeSkillFolders(target.container).find((folder: any) => folder.rel === ".agents/skills").key;
  assert.equal(await readFile(path.join(artifactDir, "home-skills", staged, stuckKey, "stuck", "SKILL.md"), "utf8"), skillMd("stuck"));

  // A sweep soon after leaves that staging alone (its script may still be moving into it)...
  const ok = createContainerHomeVolume({ exec: shellExec(), lifecycle: { async ensureUp() {} } });
  const archiveOk = async (entry: any) => ({ ...entry, archivePath: await archiveWorkspaceEntry(entry.stagedPath, backupDir) });
  assert.deepEqual(await ok.moveAsideHomeSkills(target, { archive: archiveOk }), []);
  assert.deepEqual(await readdir(path.join(artifactDir, "home-skills")), [staged]);
  // ...and archives it once it is older than the move's own bound, with the folder it came from.
  const old = `${(Date.now() - 2 * 60_000).toString(36)}-${staged.split("-")[1]}`;
  await rename(path.join(artifactDir, "home-skills", staged), path.join(artifactDir, "home-skills", old));
  const later = await ok.moveAsideHomeSkills(target, { archive: archiveOk });
  assert.deepEqual(later.map((entry: any) => [entry.folder, entry.name]), [["~/.agents/skills", "stuck"]]);
  assert.deepEqual(await readdir(path.join(artifactDir, "home-skills")), [], "every staging is gone once archived");
});

test("a conversation none of whose engines loads a HOME skill folder is not swept: no container start, no exec", async () => {
  const image = containerImagePaths();
  const container = { ...image, baseCodexHome: image.codexHome };
  assert.equal(homeSkillsLoadedBy(["claude"], container), false);
  assert.equal(homeSkillsLoadedBy(["claude", "codex"], container), true);
  const calls: string[][] = [];
  let ensured = 0;
  const volume = createContainerHomeVolume({ exec: shellExec(calls), lifecycle: { async ensureUp() { ensured += 1; } } });
  const home = tempDir("cg-home-claude-only-");
  await plantSkill(path.join(home, ".codex", "skills"), "untouched");
  const target = { slug: "home-claude-only", artifactDir: tempDir("cg-home-claude-only-artifacts-"), container: scratchContainer(home) };
  assert.deepEqual(await volume.moveAsideHomeSkills(target, { archive: async () => null, engines: ["claude"] }), []);
  assert.equal(ensured, 0);
  assert.equal(calls.length, 0);
  assert.equal(await exists(path.join(home, ".codex", "skills", "untouched")), true);
  assert.deepEqual(await readdir(target.artifactDir), [], "no staging made");
  const swept = await volume.moveAsideHomeSkills(target, { archive: async (entry: any) => entry.name, engines: ["claude", "codex"] });
  assert.deepEqual(swept, ["untouched"]);
});

test("only skill-shaped entries are announced; a runtime without a HOME, or an unreachable one, moves nothing; Stop ends it", async () => {
  const home = tempDir("cg-home-display-");
  const backupDir = path.join(tempDir("cg-home-display-backup-"), "archive");
  await plantSkill(path.join(home, ".agents", "skills"), "agents-drafted");
  await mkdir(path.join(home, ".codex", "skills", "no-frontmatter"), { recursive: true });
  const volume = createContainerHomeVolume({ exec: shellExec(), lifecycle: { async ensureUp() {} } });
  const target = { slug: "home-display", artifactDir: tempDir("cg-home-display-artifacts-"), container: scratchContainer(home), runtime: { moveAsideHomeSkills: (t: any, o: any) => volume.moveAsideHomeSkills(t, o) } };
  const moved = await displaceHomeSkills(target, backupDir);
  assert.deepEqual(moved.map((entry: any) => [entry.name, entry.folder]), [["agents-drafted", "~/.agents/skills"]]);
  assert.equal((await readDisplacedSkill([backupDir], "agents-drafted")).files[0].content.toString("utf8"), skillMd("agents-drafted"));
  assert.deepEqual(await readdir(path.join(home, ".codex", "skills")), [], "the non-skill entry is moved aside too, silently");

  assert.deepEqual(await displaceHomeSkills({ slug: "host", runtime: {} }, backupDir), []);
  assert.deepEqual(await displaceHomeSkills({ slug: "down", runtime: { async moveAsideHomeSkills() { throw new Error("the container CLI is missing"); } } }, backupDir), []);
  const stop = new AbortController();
  stop.abort(new Error("stopped by the person"));
  await assert.rejects(displaceHomeSkills({ slug: "stopped", runtime: { async moveAsideHomeSkills() { throw new Error("aborted"); } } }, backupDir, { signal: stop.signal }), /stopped by the person/);
});

test("the line and the note name the container folder; workspace wording is unchanged; no chat system or harness named", () => {
  const home = [{ name: "a", archivePath: "", at: "", folder: "~/.codex/skills" }];
  const workspace = [{ name: "b", archivePath: "", at: "" }];
  assert.equal(displacedSkillWarning(home), "`a` was saved straight into a skill folder of this conversation's container (`~/.codex/skills`), so it was never a real skill and has been moved aside. Ask me to save it as a skill and I will add it to the catalog.\n\n");
  assert.match(displacedSkillPreamble(home), /^\[Gateway note: before this turn the skill folder `~\/\.codex\/skills\/a` was moved out of this conversation's container home: .*`from_displaced: "a"`/);
  assert.equal(displacedSkillWarning(workspace), "`b` was saved straight into this conversation's skill folder, so it was never a real skill and has been moved aside. Ask me to save it as a skill and I will add it to the catalog.\n\n");
  const both = displacedSkillWarning([...workspace, ...home, { name: "c", archivePath: "", at: "", folder: "~/.agents/skills" }]);
  assert.match(both, /^`b` was saved straight into this conversation's skill folder[^\n]*\n\n`a`, `c` were saved straight into skill folders of this conversation's container \(`~\/\.codex\/skills`, `~\/\.agents\/skills`\)/);
  assert.doesNotMatch(both + displacedSkillPreamble([...workspace, ...home]), /Slack|Teams|Google Chat|Claude|Codex/);
});

test("the turn that sweeps its lane's HOME says so and tells the agent; the next turn does neither; the member imports it", async () => {
  saveSettings({ engine: "claude", agentMemory: false, memoryReviewEvery: 0, composioMode: "personal" });
  const { entry } = await conversation("C_HOME_SKILL_TURN", "home-skill-turn");
  const home = homeOf({ slug: entry.slug, runtimeScope: "project" });
  await plantSkill(path.join(home, ".codex", "skills"), "release-checklist");

  const first = await runMessage({ channelId: "C_HOME_SKILL_TURN", authorId: MEMBER, text: "hi", threadKey: "8200.001", origin: "slack_foreground", preferCold: true });
  assert.deepEqual(sweeps.filter((sweep) => sweep.slug === entry.slug), [{ slug: entry.slug, lane: "project" }]);
  assert.match(first.content, /^`release-checklist` was saved straight into a skill folder of this conversation's container \(`~\/\.codex\/skills`\), so it was never a real skill and has been moved aside\./);
  assert.match(first.content, /\[Gateway note: before this turn the skill folder `~\/\.codex\/skills\/release-checklist` was moved out of this conversation's container home: [^\]]*`from_displaced: "release-checklist"`/);
  assert.match(first.content, /\n\nhi$/);
  assert.equal(await exists(path.join(home, ".codex", "skills", "release-checklist")), false);

  const second = await runMessage({ channelId: "C_HOME_SKILL_TURN", authorId: MEMBER, text: "and now?", threadKey: "8200.001", origin: "slack_foreground", preferCold: true });
  assert.doesNotMatch(second.content, /moved aside|Gateway note: before this turn/);

  const created = say(await skillTools("C_HOME_SKILL_TURN", entry.slug)("skill", { action: "create", from_displaced: "release-checklist" }));
  assert.match(created, /Created channel skill `release-checklist` \(revision 1, 1 file\(s\)\)/);
  assert.equal(Buffer.from(catalog.skillBundle(catalog.getSkill("release-checklist")).files[0].content).toString("utf8"), skillMd("release-checklist"));
});

test("an admin lane's moved HOME skills are out of a member's reach, within an admin's", async () => {
  const { entry, meta } = await conversation("C_HOME_SKILL_LANES", "home-skill-lanes");
  const adminHome = homeOf({ slug: entry.slug, runtimeScope: "admin" });
  await plantSkill(path.join(adminHome, ".agents", "skills"), "admin-draft");
  const adminTarget = { slug: entry.slug, platform: "slack", runtimeScope: "admin", artifactDir: tempDir("cg-home-lanes-"), runtime: fake };
  const moved = await displaceHomeSkills(adminTarget, homeSkillBackupDir(adminTarget));
  assert.deepEqual(moved.map((e: any) => e.name), ["admin-draft"]);

  const adminDir = homeSkillBackupDir({ slug: entry.slug, platform: "slack", runtimeScope: "admin" });
  const projectDir = homeSkillBackupDir({ slug: entry.slug, platform: "slack", runtimeScope: "project" });
  assert.notEqual(adminDir, projectDir);
  assert.ok(!(await conversationSkillBackupDirs(entry.slug, meta)).includes(adminDir));
  assert.ok((await conversationSkillBackupDirs(entry.slug, meta)).includes(projectDir));
  assert.ok((await conversationSkillBackupDirs(entry.slug, meta, { adminLane: true })).includes(adminDir));

  const refused = say(await skillTools("C_HOME_SKILL_LANES", entry.slug, MEMBER)("skill", { action: "create", from_displaced: "admin-draft" }));
  assert.match(refused, /No skill named `admin-draft`/);
  assert.equal(catalog.getSkill("admin-draft"), null);
  const created = say(await skillTools("C_HOME_SKILL_LANES", entry.slug, ADMIN)("skill", { action: "create", from_displaced: "admin-draft" }));
  assert.match(created, /Created channel skill `admin-draft`/);
});

test("only the turn's own provisioning sweeps the HOME: intake, a settings save and the sync pass do not", async () => {
  const { entry, meta } = await conversation("C_HOME_SKILL_INTAKE", "home-skill-intake");
  const before = sweeps.length;
  const target = { slug: entry.slug, platform: "slack", runtimeScope: "project", artifactDir: tempDir("cg-home-intake-"), runtime: fake };
  const intake = await ensureChannelFolder(entry.slug, meta, { target });
  assert.deepEqual(intake.displaced, []);
  assert.equal(sweeps.length, before);
});

test("Codex's workspace `.codex/skills` is reconciled like `.claude/skills`: moved aside, said once with its folder, importable", async () => {
  const { entry, meta } = await conversation("C_HOME_SKILL_WS_CODEX", "home-skill-ws-codex");
  const { cwd } = await ensureChannelFolder(entry.slug, meta);
  const codexSkills = path.join(cwd, ".codex", "skills");
  await plantSkill(codexSkills, "ws-codex-skill");
  await writeFile(path.join(codexSkills, "notes.txt"), "not a skill\n");
  await plantSkill(path.join(codexSkills, ".hidden"), "dot");
  await writeFile(path.join(cwd, ".codex", "config.toml"), "model = \"x\"\n");

  // Intake moves it and keeps it pending; the turn's own provisioning takes it, with its folder.
  const intake = await ensureChannelFolder(entry.slug, meta);
  assert.deepEqual(intake.displaced.map((e: any) => [e.name, e.folder]), [["ws-codex-skill", ".codex/skills"]]);
  assert.deepEqual((await readdir(codexSkills)).sort(), [".hidden"], "every entry Codex would load is moved; a dot entry stays");
  assert.equal(await readFile(path.join(cwd, ".codex", "config.toml"), "utf8"), "model = \"x\"\n", "the rest of .codex is left alone");
  const turn = await ensureChannelFolder(entry.slug, meta, { takeDisplaced: true });
  assert.deepEqual(turn.displaced.map((e: any) => [e.name, e.folder]), [["ws-codex-skill", ".codex/skills"]]);
  assert.match(displacedSkillPreamble(turn.displaced), /^\[Gateway note: before this turn the skill folder `\.codex\/skills\/ws-codex-skill` was moved out of the workspace: /);
  assert.match(displacedSkillWarning(turn.displaced), /^`ws-codex-skill` was saved straight into this conversation's skill folder, so it was never a real skill/);
  assert.deepEqual((await ensureChannelFolder(entry.slug, meta, { takeDisplaced: true })).displaced, [], "said once");

  const created = say(await skillTools("C_HOME_SKILL_WS_CODEX", entry.slug)("skill", { action: "create", from_displaced: "ws-codex-skill" }));
  assert.match(created, /Created channel skill `ws-codex-skill`/);

  // A `.codex/skills` that is a link is moved as the link; what it points at is untouched.
  const outside = tempDir("cg-ws-codex-outside-");
  await plantSkill(outside, "linked");
  await rename(codexSkills, path.join(tempDir("cg-ws-codex-old-"), "skills"));
  await symlink(outside, codexSkills);
  await ensureChannelFolder(entry.slug, meta);
  assert.equal(await exists(codexSkills), false);
  assert.equal(await readFile(path.join(outside, "linked", "SKILL.md"), "utf8"), skillMd("linked"));
});
