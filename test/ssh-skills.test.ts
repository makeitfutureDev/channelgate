// An SSH session's `claude` gets the skills a chat turn by the same developer in the same channel
// gets (gateway/ssh-skills.ts). Live finding (QA SSH-GOV-06, Claude leg): over SSH, `claude` listed
// only Claude Code's built-in skills while a turn in the same channel had every granted skill — the
// wrapper started it with `--setting-sources ""` and no `--plugin-dir`.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { ensureTestEnv } from "./helpers.js";

const scratch: string = ensureTestEnv() as string;
const temp = mkdtempSync(path.join(os.tmpdir(), "cg-ssh-skills-"));
// Folder-owned catalog skills, as test/run-grant-isolation.test.js sets them up.
const sources = path.join(temp, "sources");
for (const name of ["shared", "user-a", "user-b"]) {
  mkdirSync(path.join(sources, name), { recursive: true });
  writeFileSync(path.join(sources, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill\n---\n# ${name}\n`);
}
const previousSources = process.env.GATEWAY_SKILL_SOURCES;
process.env.GATEWAY_SKILL_SOURCES = sources;

const session: any = await import("../src/gateway/ssh-session.js");
const skills = await import("../src/gateway/ssh-skills.ts");
const { renderClaudeWrapper } = await import("../src/runtimes/container/vscode.js");
const { createFakeRuntime } = await import("./fixtures/fake-runtime-backend.js");
const { setUser } = await import("../src/config/store.js");

test.after(() => {
  if (previousSources == null) delete process.env.GATEWAY_SKILL_SOURCES;
  else process.env.GATEWAY_SKILL_SOURCES = previousSources;
  rmSync(temp, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

const runtime = createFakeRuntime();
function target(slug: string) {
  const artifactDir = path.join(temp, "artifacts", slug);
  const workDir = path.join(temp, "work", slug);
  mkdirSync(artifactDir, { recursive: true });
  // The gateway-generated operating skill a turn's folder provisioning keeps in the work folder.
  mkdirSync(path.join(workDir, ".claude", "skills", "gateway-usage"), { recursive: true });
  writeFileSync(path.join(workDir, ".claude", "skills", "gateway-usage", "SKILL.md"), "---\nname: gateway-usage\ndescription: chat manual\n---\n# manual\n");
  return { ...runtime.backend.prepareTarget({ slug, platform: "slack", artifactDir, workDir }), container: { name: `cg-${slug}` } };
}
const devA = { id: "U_SKILL_A", admin: false, approved: true, name: "A" };
const devB = { id: "U_SKILL_B", admin: false, approved: true, name: "B" };
const listsFor = (userSkills: string[]) => async () => ({ sharedSkills: ["shared"], userSkills, clean: false, runGrants: {} });

// What the claude wrapper hands the CLI: argv, one per line.
function runWrapper(t: any, userId: string) {
  const fakeCli = path.join(temp, "fake-claude.sh");
  writeFileSync(fakeCli, '#!/bin/sh\nfor a in "$@"; do printf "arg=%s\\n" "$a"; done\n', { mode: 0o700 });
  const wrapper = path.join(temp, `wrapper-${t.slug}.sh`);
  writeFileSync(wrapper, renderClaudeWrapper({ tokenFile: path.join(temp, "absent-token"), usersDir: session.sshUsersDir(t), loginEnvFile: path.join(temp, "absent-login.env"), claudeBin: fakeCli }), { mode: 0o700 });
  const run = spawnSync("sh", [wrapper, "-p", "list your skills"], { encoding: "utf8", cwd: temp, env: { PATH: process.env.PATH, HOME: temp, CG_SSH_USER: userId } });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.split("\n").filter(Boolean).map((line) => line.replace(/^arg=/, ""));
}
function writeSessionBasics(t: any, userId: string) {
  const dir = session.sshUserDir(t, userId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [name, body] of [["env", "export X='1'\n"], ["mcp.json", "{}"], ["settings.json", "{}"]]) writeFileSync(path.join(dir, name), body);
  return dir;
}

test("the wrapper passes the session's plugin dirs — paths with spaces and quotes intact — and nothing extra when none were prepared", () => {
  const t = target("ssh-skills-wrapper");
  const dir = writeSessionBasics(t, devA.id);
  const without = runWrapper(t, devA.id);
  assert.ok(!without.includes("--plugin-dir"), "no plugin file → no --plugin-dir");
  assert.deepEqual(without.slice(-2), ["-p", "list your skills"]);
  const odd = path.join(temp, "dir with 'quote' and space");
  writeFileSync(path.join(dir, skills.SSH_CLAUDE_PLUGINS_FILE), skills.renderClaudePluginArgs(["/a/claude-plugins/abc", odd]));
  const args = runWrapper(t, devA.id);
  const at = args.indexOf("--plugin-dir");
  assert.deepEqual(args.slice(at, at + 4), ["--plugin-dir", "/a/claude-plugins/abc", "--plugin-dir", odd]);
  assert.ok(args.includes("--strict-mcp-config") && args.includes("--setting-sources"), "still a turn's flags");
  assert.deepEqual(args.slice(-2), ["-p", "list your skills"], "the developer's own arguments come last");
});

test("preparation writes the channel's shared plugin and the developer's own grants; another developer's grant never appears in their files", async () => {
  const t = target("ssh-skills-prep");
  const base = t.artifactDir;
  const dirA = session.sshUserDir(t, devA.id);
  const dirB = session.sshUserDir(t, devB.id);
  const a = await skills.prepareSessionSkills({ base, userDir: dirA, workDir: t.workDir, meta: {}, user: devA }, { resolveLists: listsFor(["user-a"]) as any });
  const b = await skills.prepareSessionSkills({ base, userDir: dirB, workDir: t.workDir, meta: {}, user: devB }, { resolveLists: listsFor(["user-b"]) as any });
  assert.equal(a.ready, true);
  assert.deepEqual(a.missing, []);
  // The shared plugin is the content-addressed one a turn uses: same digest for both developers.
  const [sharedA, personalA] = a.pluginDirs;
  const [sharedB, personalB] = b.pluginDirs;
  assert.equal(sharedA, sharedB);
  assert.equal(path.dirname(sharedA), path.join(base, "claude-plugins"));
  assert.equal(JSON.parse(readFileSync(path.join(sharedA, ".claude-plugin", "plugin.json"), "utf8")).name, "gateway-shared-skills");
  assert.deepEqual(readdirSync(path.join(sharedA, "skills")).sort(), ["gateway-usage", "shared"]);
  // Personal: inside the developer's own 0700 dir, named only by their own plugin file.
  assert.equal(path.dirname(personalA), path.join(dirA, skills.SSH_USER_PLUGINS_DIR));
  assert.equal(statSync(dirA).mode & 0o777, 0o700);
  assert.equal(JSON.parse(readFileSync(path.join(personalA, ".claude-plugin", "plugin.json"), "utf8")).name, "gateway-user-grants");
  // A turn's personal plugin carries the generated protocols too (createRunGrantArtifacts).
  assert.deepEqual(readdirSync(path.join(personalA, "skills")).sort(), ["gateway-usage", "user-a"]);
  assert.deepEqual(readdirSync(path.join(personalB, "skills")).sort(), ["gateway-usage", "user-b"]);
  const fileA = readFileSync(path.join(dirA, skills.SSH_CLAUDE_PLUGINS_FILE), "utf8");
  assert.ok(fileA.includes(sharedA) && fileA.includes(personalA));
  const everything = (dir: string): string => readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => `${path.join(entry.parentPath, entry.name)}\n${readFileSync(path.join(entry.parentPath, entry.name), "utf8")}`).join("\n");
  assert.doesNotMatch(everything(dirA), /user-b/, "developer B's grant is nowhere in A's session files");
  assert.doesNotMatch(everything(dirB), /user-a/, "developer A's grant is nowhere in B's session files");
  assert.doesNotMatch(everything(sharedA), /user-a|user-b/, "no personal grant in the shared plugin");
  assert.deepEqual(readdirSync(path.join(base, "runs")), [], "the scratch staging root is removed");

  // A refresh with the same grants reuses both digests; a changed grant adds a new personal digest
  // beside the one a running claude holds, and the file names only the new one.
  const again = await skills.prepareSessionSkills({ base, userDir: dirA, workDir: t.workDir, meta: {}, user: devA }, { resolveLists: listsFor(["user-a"]) as any });
  assert.deepEqual(again.pluginDirs, a.pluginDirs);
  const changed = await skills.prepareSessionSkills({ base, userDir: dirA, workDir: t.workDir, meta: {}, user: devA }, { resolveLists: listsFor(["user-a", "user-b-not-mine"]) as any });
  assert.deepEqual(changed.missing, ["user-b-not-mine"]);
  assert.ok(existsSync(personalA), "the digest an already started claude holds is kept");

  // No grants and no work folder → no plugin, no file.
  const bare = await skills.prepareSessionSkills({ base, userDir: dirB, workDir: "", meta: {}, user: devB }, { resolveLists: (async () => ({ sharedSkills: [], userSkills: [], clean: true, runGrants: {} })) as any });
  assert.deepEqual(bare.pluginDirs, []);
  assert.equal(existsSync(path.join(dirB, skills.SSH_CLAUDE_PLUGINS_FILE)), false);
});

test("the grant lists follow a turn's rule: shared and personal grants, none in Clean, kept for an admin in an Admin channel", async () => {
  await setUser(devA.id, { approved: true, skills: ["user-a"] });
  const meta = { skills: ["shared"] };
  const ordinary = await skills.sessionSkillLists({ meta, authorId: devA.id });
  assert.deepEqual(ordinary.sharedSkills, ["shared"]);
  assert.deepEqual(ordinary.userSkills, ["user-a"]);
  const lean = await skills.sessionSkillLists({ meta: { ...meta, cleanMode: true }, authorId: devA.id });
  assert.deepEqual([lean.sharedSkills, lean.userSkills, lean.clean], [[], [], true]);
  const adminLean = await skills.sessionSkillLists({ meta: { ...meta, cleanMode: true, adminMode: true }, authorId: devA.id, isAdminAuthor: true });
  assert.deepEqual([adminLean.sharedSkills, adminLean.userSkills, adminLean.clean], [["shared"], ["user-a"], false]);
  const memberInAdminLean = await skills.sessionSkillLists({ meta: { ...meta, cleanMode: true, adminMode: true }, authorId: devA.id, isAdminAuthor: false });
  assert.equal(memberInAdminLean.clean, true);
});

function prepDeps(extra: Record<string, any> = {}) {
  const relay = { token: "sk-ant-oat01-skills-test", expiresAt: 1_800_000_000_000, scopes: [], subscriptionType: "max", rateLimitTier: "x", login: { home: "/h", configDir: "/h/.claude" } };
  return {
    runCommand: async () => {},
    installRelay: async () => ({ source: "operator", expiresAt: relay.expiresAt, relay }),
    resolveIntegrations: async () => ({ composioUserToken: "", composioToken: "", composioUserEndpoint: null, composioEndpoint: null, makeToolboxUrl: "", makeToolboxKey: "" }),
    resolveEnv: async () => ({ env: {}, scopes: {} }),
    buildLockdown: async () => ({ permissions: { allow: [], deny: [] }, allowedMcpServers: [] }),
    readAccount: () => null,
    now: () => 1_700_000_000_000,
    listCodexMcps: async () => [],
    ...extra,
  };
}

test("prepareSshSession writes the plugin file, a skills failure costs only the skills, and removal cleans the developer's plugins up", async () => {
  const t = target("ssh-skills-session");
  const entry = { slug: "ssh-skills-session", channelId: "C_SSH_SKILLS" };
  const prepareSkills = (args: any) => skills.prepareSessionSkills(args, { resolveLists: listsFor(["user-a"]) as any });
  const result = await session.prepareSshSession({ target: t, entry, meta: {}, user: devA, cliBin: "podman", log: { warn() {} } }, prepDeps({ prepareSkills }));
  assert.deepEqual(result.problems, []);
  assert.equal(result.skills.ready, true);
  assert.deepEqual(result.skills.userSkills, ["user-a"]);
  const dir = session.sshUserDir(t, devA.id);
  const args = runWrapper(t, devA.id);
  assert.deepEqual(args.filter((_, i) => args[i - 1] === "--plugin-dir"), result.skills.pluginDirs, "the wrapper starts claude with exactly the prepared plugins");
  const shared = result.skills.pluginDirs[0];

  // A failing skills step: the session keeps its tools; claude starts without plugins.
  const broken = await session.prepareSshSession({ target: t, entry, meta: {}, user: devA, cliBin: "podman", log: { warn() {} } }, prepDeps({ prepareSkills: async () => { throw new Error("catalog unavailable"); } }));
  assert.deepEqual(broken.problems, []);
  assert.equal(broken.skills.ready, false);
  assert.match(broken.skills.reason, /catalog unavailable/);
  assert.equal(existsSync(path.join(dir, skills.SSH_CLAUDE_PLUGINS_FILE)), false);
  assert.ok(!runWrapper(t, devA.id).includes("--plugin-dir"));

  await session.prepareSshSession({ target: t, entry, meta: {}, user: devA, cliBin: "podman", log: { warn() {} } }, prepDeps({ prepareSkills }));
  await session.releaseSshSession({ target: t, user: devA, cliBin: "podman", lastForUser: true, lastInChannel: false, log: { log() {}, warn() {} } });
  assert.equal(existsSync(dir), false, "the developer's session files, personal plugins included, are removed");
  assert.ok(existsSync(shared), "the channel's content-addressed shared plugin stays for turns and other sessions");
});
