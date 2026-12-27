import test from "node:test";
import assert from "node:assert/strict";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync, lstatSync, readFileSync as readFileSyncOf } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

const gatewayRoot = ensureTestEnv();
const { assertUserSkillOverlaySupported, createRunGrantArtifacts, CONTAINER_AGENT_HOME } = await import("../src/gateway/run-grant-artifacts.js");
const { ensureChannelFolder } = await import("../src/gateway/folders.js");
const { channelSettingsFile, runTmpDir, workspaceFolder } = await import("../src/config/paths.js");
const { localRuntimeTarget } = await import("../src/engines/runtime-target.js");
const { createFakeRuntimeBackend, fakeTarget } = await import("./runtime-fake.js");

// Every run's engine-facing files live under the channel's artifact dir, which the container
// backend bind-mounts at the identical absolute path — and the RuntimeTarget is what names it.
// The fake backend supplies exactly the target production would, minus the container.
const backend = createFakeRuntimeBackend();
const targetFor = (slug, meta = {}) => fakeTarget(backend, slug, meta);
const grants = (options) => createRunGrantArtifacts({ ...options, target: options.target ?? targetFor(options.slug, options.meta || {}) });

const absent = async (file) => {
  try { await access(file); return false; } catch { return true; }
};

test("engines without a native isolated skill mechanism fail closed", () => {
  assert.throws(
    () => assertUserSkillOverlaySupported({ label: "Unsupported", supports: { userSkillOverlay: false } }, ["private"]),
    /cannot isolate per-user skill grants/i,
  );
  assert.doesNotThrow(() => assertUserSkillOverlaySupported({ supports: { userSkillOverlay: false } }, []));
});

// That every engine run uses the run's own engine homes instead of host-global config or state
// (the runner is handed the homes the turn's grant artifacts named, in a container and in a
// direct-host thread, and the process is started with them) is proved by behaviour in
// test/run-engine-homes.test.ts. It was held here by matching the text of run.js and
// attempt-context.ts.

test("clean run artifacts expose no optional MCP or user skill tier", async (t) => {
  const slug = `clean-grants-${Date.now()}`;
  const cleanWorkspace = await ensureChannelFolder(slug, {}, { runMeta: { cleanMode: true } });
  const artifacts = await grants({
    slug,
    meta: {
      cleanMode: true,
      allowedMcps: [{ name: "private", namespace: "mcp__private", match: { serverName: "private" } }],
    },
    userSkills: [],
    sharedSkills: [],
    workspaceSkillsDir: path.join(cleanWorkspace.cwd, ".claude", "skills"),
    needsClaudeSettings: true,
  });
  t.after(() => artifacts.cleanup());

  // The clean folder holds no skill, the operating manual included, so there is nothing to put
  // in a plugin: a clean run gets no plugin folder at all.
  assert.equal(artifacts.claudePluginDirs.length, 0);
  assert.ok(await absent(path.join(cleanWorkspace.cwd, ".claude", "skills", "gateway-usage")));
  // Codex uses a prompt catalog rather than a native HOME discovery overlay. Clean has none.
  assert.equal(artifacts.codexSkillSupportDir, "");
  assert.deepEqual(artifacts.personalSkillCatalog, []);
  const settings = JSON.parse(await readFile(artifacts.settingsFile, "utf8"));
  assert.ok(!settings.permissions.allow.includes("mcp__private"));
  assert.ok(!settings.allowedMcpServers.some((entry) => entry?.serverName === "private"));
});

// The per-run settings artifact is what a Claude spawn ACTUALLY loads (it overrides the
// settings-admin.json fallback for every Claude run), so the admin bypass contract must hold HERE.
// Regression: the first admin fix patched only the fallback file, and escalated admin turns kept
// running under the shared file's restrictions in production.
test("escalated run artifact settings omit the bypass key; ordinary artifacts pin it — neither carries a sandbox", async (t) => {
  const slug = `bypass-artifact-${Date.now()}`;
  const workspace = await ensureChannelFolder(slug, { adminMode: true });
  const base = {
    slug,
    meta: { adminMode: true },
    userSkills: [],
    sharedSkills: [],
    workspaceSkillsDir: path.join(workspace.cwd, ".claude", "skills"),
    needsClaudeSettings: true,
  };

  const escalated = await grants({ ...base, allowBypass: true });
  t.after(() => escalated.cleanup());
  const adminSettings = JSON.parse(await readFile(escalated.settingsFile, "utf8"));
  assert.equal("disableBypassPermissionsMode" in adminSettings.permissions, false);

  const ordinary = await grants({ ...base, allowBypass: false });
  t.after(() => ordinary.cleanup());
  const sharedSettings = JSON.parse(await readFile(ordinary.settingsFile, "utf8"));
  assert.equal(sharedSettings.permissions.disableBypassPermissionsMode, "disable");

  // An escalated artifact grants the shell and carries no ask rule: the run it belongs to spawns
  // with --dangerously-skip-permissions, and a file that still routed Bash through the approval
  // card silently demoted those turns to read-only (QA, 2026-09-07). The non-escalated artifact of
  // the same Admin channel gets Worker tools, while bypass remains disabled.
  assert.ok(adminSettings.permissions.allow.includes("Bash"));
  assert.equal("ask" in adminSettings.permissions, false);
  assert.equal(sharedSettings.permissions.ask, undefined);
  assert.equal(sharedSettings.permissions.allow.includes("Bash"), true);

  // The bypass key and the shell grant that goes with it are the ONLY differences, and the two are
  // different files: the escalated artifact equals the same channel built WITH the shell.
  assert.notEqual(escalated.settingsFile, ordinary.settingsFile);
  const shellGranted = await grants({ ...base, meta: { adminMode: true, allowBash: true }, allowBypass: false });
  t.after(() => shellGranted.cleanup());
  const shellSettings = JSON.parse(await readFile(shellGranted.settingsFile, "utf8"));
  assert.deepEqual({ ...adminSettings, permissions: { ...adminSettings.permissions, disableBypassPermissionsMode: "disable" } }, shellSettings);
  // Confinement is the container, so an escalated turn is "full tools" inside the same boundary —
  // there is no sandbox to lift, and no host path (the operator's home, the gateway root) for a
  // sandbox block to name. Both files are policy only.
  for (const settings of [adminSettings, sharedSettings]) {
    assert.equal("sandbox" in settings, false);
    const rendered = JSON.stringify(settings);
    assert.equal(rendered.includes(os.homedir()), false);
    assert.equal(rendered.includes(gatewayRoot), false);
  }
});

// The per-run copy is what a Claude spawn actually loads, so the read-mode "no shell without an
// approval card" rule has to hold in the artifact, not just in the channel file. It is
// content-addressed, so flipping the shell grant must also move it to a different digest — a warm
// process cannot keep reading yesterday's permissions.
test("the per-run settings copy carries the Bash ask rule, and granting the shell changes its digest", async (t) => {
  const slug = `ask-bash-artifact-${Date.now()}`;
  const workspace = await ensureChannelFolder(slug, {});
  const base = {
    slug,
    userSkills: [],
    sharedSkills: [],
    workspaceSkillsDir: path.join(workspace.cwd, ".claude", "skills"),
    needsClaudeSettings: true,
  };

  const readRun = await grants({ ...base, meta: {} });
  t.after(() => readRun.cleanup());
  const readSettings = JSON.parse(await readFile(readRun.settingsFile, "utf8"));
  assert.ok(readSettings.permissions.ask.includes("Bash"));
  assert.equal(readSettings.permissions.allow.includes("Bash"), false);

  const bashRun = await grants({ ...base, meta: { allowBash: true } });
  t.after(() => bashRun.cleanup());
  const bashSettings = JSON.parse(await readFile(bashRun.settingsFile, "utf8"));
  assert.ok(bashSettings.permissions.allow.includes("Bash"));
  assert.equal((bashSettings.permissions.ask || []).includes("Bash"), false);

  // Different permissions ⇒ different content ⇒ a different content-addressed file.
  assert.notEqual(path.basename(readRun.settingsFile), path.basename(bashRun.settingsFile));
});

test("concurrent users get private settings/plugins without mutating the shared channel tree", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cg-run-grants-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const previousSources = process.env.GATEWAY_SKILL_SOURCES;
  const previousWorkspace = process.env.CG_WORKSPACE_DIR;
  t.after(() => {
    if (previousSources == null) delete process.env.GATEWAY_SKILL_SOURCES;
    else process.env.GATEWAY_SKILL_SOURCES = previousSources;
    if (previousWorkspace == null) delete process.env.CG_WORKSPACE_DIR;
    else process.env.CG_WORKSPACE_DIR = previousWorkspace;
  });

  const sources = path.join(temp, "sources");
  for (const name of ["shared", "user-a", "user-b"]) {
    await mkdir(path.join(sources, name), { recursive: true });
    await writeFile(path.join(sources, name, "SKILL.md"), `# ${name}\n`);
  }
  process.env.GATEWAY_SKILL_SOURCES = sources;
  process.env.CG_WORKSPACE_DIR = path.join(temp, "workspaces");

  const slug = `grant-isolation-${Date.now()}`;
  const sharedMcp = { name: "shared", namespace: "mcp__shared", match: { serverName: "shared" } };
  const durableMeta = { name: "Isolation", skills: ["shared"], allowedMcps: [sharedMcp] };
  await ensureChannelFolder(slug, durableMeta);
  const cleanRun = await ensureChannelFolder(slug, durableMeta, { runMeta: { ...durableMeta, cleanMode: true } });
  assert.equal(cleanRun.cwd, path.join(gatewayRoot, "clean-workspaces", "slack", slug));
  assert.ok(!path.resolve(cleanRun.cwd).startsWith(path.resolve(workspaceFolder(slug)) + path.sep));
  assert.ok(await absent(path.join(cleanRun.cwd, ".claude", "skills", "shared")));

  const userMcp = (name) => ({ name, namespace: `mcp__${name}`, match: { serverName: name } });
  const target = targetFor(slug, durableMeta);
  const [a, b] = await Promise.all([
    createRunGrantArtifacts({ slug, meta: { allowedMcps: [sharedMcp, userMcp("user-a")] }, userSkills: ["user-a"], needsClaudeSettings: true, target }),
    createRunGrantArtifacts({ slug, meta: { allowedMcps: [sharedMcp, userMcp("user-b")] }, userSkills: ["user-b"], needsClaudeSettings: true, target }),
  ]);
  t.after(() => Promise.all([a.cleanup(), b.cleanup()]));

  assert.notEqual(a.settingsFile, b.settingsFile);
  // Both land under the channel's artifact dir — the one tree the container mounts — never in the
  // shared run-tmp dir, and never inside the channel's visible work folder.
  assert.ok(path.resolve(a.settingsFile).startsWith(path.resolve(target.artifactDir) + path.sep), a.settingsFile);
  assert.ok(!path.resolve(a.settingsFile).startsWith(path.resolve(runTmpDir()) + path.sep));
  assert.ok(!path.resolve(a.settingsFile).startsWith(path.resolve(workspaceFolder(slug)) + path.sep));
  assert.equal((await stat(path.dirname(a.settingsFile))).mode & 0o777, 0o700);
  assert.equal((await stat(a.settingsFile)).mode & 0o777, 0o600);

  for (const [artifact, own, other] of [[a, "user-a", "user-b"], [b, "user-b", "user-a"]]) {
    const plugin = artifact.claudePluginDirs[0];
    assert.deepEqual(artifact.personalSkillCatalog.map((entry) => entry.name), [own]);
    assert.equal(artifact.personalSkillCatalog[0].path, path.join(plugin, "skills", own, "SKILL.md"));
    assert.ok(!JSON.stringify(artifact.personalSkillCatalog).includes(other), "other author's grant never enters this catalog");
    assert.equal(artifact.codexHome, target.container.codexHome, "persistent auth/session root is unchanged");
    assert.equal(artifact.codexUserHome, target.container.home, "channel CLI HOME is unchanged");
    assert.ok(path.resolve(plugin).startsWith(path.resolve(target.artifactDir) + path.sep), plugin);
    const manifest = JSON.parse(await readFile(path.join(plugin, ".claude-plugin", "plugin.json"), "utf8"));
    assert.equal(manifest.name, "gateway-user-grants");
    assert.equal((await stat(path.join(plugin, ".claude-plugin", "plugin.json"))).mode & 0o777, 0o600);
    assert.equal(await readFile(path.join(plugin, "skills", own, "SKILL.md"), "utf8"), `# ${own}\n`);
    assert.ok(await absent(path.join(plugin, "skills", other)));
    assert.equal(artifact.codexSkillSupportDir, "");
  }

  const sharedSkills = path.join(workspaceFolder(slug), ".claude", "skills");
  assert.equal(await readFile(path.join(sharedSkills, "shared", "SKILL.md"), "utf8"), "# shared\n");
  assert.ok(await absent(path.join(sharedSkills, "user-a")));
  assert.ok(await absent(path.join(sharedSkills, "user-b")));
  const sharedSettings = JSON.parse(await readFile(channelSettingsFile(slug), "utf8"));
  assert.ok(sharedSettings.permissions.allow.includes("mcp__shared"));
  assert.ok(!sharedSettings.permissions.allow.includes("mcp__user-a"));
  assert.ok(!sharedSettings.permissions.allow.includes("mcp__user-b"));

  await Promise.all([a.cleanup(), b.cleanup()]);
  assert.ok(!(await absent(a.settingsFile)), "content-addressed settings remain for safe warm reuse");
  assert.ok(!(await absent(b.settingsFile)), "content-addressed settings remain for safe warm reuse");
  assert.ok(await absent(a.personalSkillCatalog[0].path));
  assert.ok(await absent(b.personalSkillCatalog[0].path));
  assert.ok(await absent(a.claudePluginDirs.find((dir) => dir.includes("user-grants-plugin"))));
  assert.ok(await absent(b.claudePluginDirs.find((dir) => dir.includes("user-grants-plugin"))));
  assert.equal(path.resolve(gatewayRoot), path.resolve(process.env.CHANNELGATE_DIR));
});

test("the engine homes are the image's — the operator's own engine state is never read, linked or written", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cg-engine-state-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const claudeState = path.join(temp, "host-claude");
  const codexState = path.join(temp, "host-codex");
  await mkdir(path.join(claudeState, "projects"), { recursive: true });
  await mkdir(path.join(claudeState, "plugins", "host-plugin"), { recursive: true });
  await mkdir(path.join(claudeState, "skills", "host-skill"), { recursive: true });
  await mkdir(path.join(codexState, "sessions"), { recursive: true });
  await mkdir(path.join(codexState, "skills", "host-skill"), { recursive: true });
  await writeFile(path.join(claudeState, ".credentials.json"), "{}\n");
  await writeFile(path.join(claudeState, "settings.json"), "{}\n");
  await writeFile(path.join(codexState, "auth.json"), "{}\n");
  await writeFile(path.join(codexState, "config.toml"), "model = 'host'\n");
  const listing = async (dir) => (await readdir(dir, { recursive: true })).sort();
  const [claudeBefore, codexBefore] = [await listing(claudeState), await listing(codexState)];

  const oldClaude = process.env.CLAUDE_CONFIG_DIR;
  const oldCodex = process.env.CODEX_HOME;
  process.env.CLAUDE_CONFIG_DIR = claudeState;
  process.env.CODEX_HOME = codexState;
  t.after(() => {
    if (oldClaude == null) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = oldClaude;
    if (oldCodex == null) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodex;
  });

  const artifacts = await grants({ slug: "state-isolation", needsClaudeSettings: true });
  t.after(() => artifacts.cleanup());
  // The homes are IN-CONTAINER paths inside the channel's own HOME volume: the daemon only names
  // them in the child's environment. The login rides in as a relay of the operator's access token
  // (src/gateway/claude-login.js) — the credentials file itself is never copied or linked, since a
  // linked copy became an independent, self-expiring one the first time Claude Code rewrote it.
  assert.equal(artifacts.claudeHome, CONTAINER_AGENT_HOME);
  assert.equal(artifacts.claudeConfigDir, `${CONTAINER_AGENT_HOME}/.claude`);
  assert.equal(artifacts.codexUserHome, CONTAINER_AGENT_HOME);
  assert.equal(artifacts.codexHome, `${CONTAINER_AGENT_HOME}/.codex`);
  assert.equal(artifacts.claudeStateDir, "", "no host-side Claude state dir stands in for the container's");
  assert.equal(artifacts.codexStateDir, "", "…and none for Codex until the backend can name the home volume");
  // Nothing the run produced points into, or was created inside, the operator's state dirs.
  for (const value of [artifacts.settingsFile, ...artifacts.claudePluginDirs, artifacts.artifactRoot]) {
    assert.ok(!path.resolve(value).startsWith(temp + path.sep), value);
  }
  assert.deepEqual(await listing(claudeState), claudeBefore, "the operator's ~/.claude is untouched");
  assert.deepEqual(await listing(codexState), codexBefore, "the operator's ~/.codex is untouched");
  // And the settings file the run loads names none of it.
  const rendered = await readFile(artifacts.settingsFile, "utf8");
  assert.equal(rendered.includes(claudeState), false);
  assert.equal(rendered.includes(codexState), false);
});

test("private granted skill support assets are copied into the run's plugin under the mounted artifact dir", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cg-skill-assets-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const sources = path.join(temp, "sources");
  const skill = path.join(sources, "asset-skill");
  await mkdir(path.join(skill, "references"), { recursive: true });
  await mkdir(path.join(skill, "scripts"), { recursive: true });
  await writeFile(path.join(skill, "SKILL.md"), "# Asset skill\nRead references/details.md and run scripts/check.sh.\n");
  await writeFile(path.join(skill, "references", "details.md"), "private reference\n");
  await writeFile(path.join(skill, "scripts", "check.sh"), "#!/bin/sh\necho private-script\n");
  const oldSources = process.env.GATEWAY_SKILL_SOURCES;
  process.env.GATEWAY_SKILL_SOURCES = sources;
  t.after(() => { if (oldSources == null) delete process.env.GATEWAY_SKILL_SOURCES; else process.env.GATEWAY_SKILL_SOURCES = oldSources; });

  const target = targetFor("asset-skill-run");
  const artifacts = await createRunGrantArtifacts({
    slug: "asset-skill-run",
    meta: {},
    userSkills: ["asset-skill"],
    sharedSkills: [],
    needsClaudeSettings: true,
    target,
  });
  t.after(() => artifacts.cleanup());
  const plugin = artifacts.claudePluginDirs[0];
  assert.equal(await readFile(path.join(plugin, "skills", "asset-skill", "references", "details.md"), "utf8"), "private reference\n");
  assert.match(await readFile(path.join(plugin, "skills", "asset-skill", "scripts", "check.sh"), "utf8"), /private-script/);
  // The plugin is readable inside the container because it sits under the artifact dir the
  // backend mounts at the same path — not because a sandbox rule re-allowed it: there is none.
  assert.ok(path.resolve(plugin).startsWith(path.resolve(target.artifactDir) + path.sep), plugin);
  const settings = JSON.parse(await readFile(artifacts.settingsFile, "utf8"));
  assert.equal("sandbox" in settings, false);
  // Codex has no host-side overlay for a per-user grant (its skills live in the HOME volume).
  assert.equal(artifacts.codexSkillSupportDir, "");
});

test("unchanged shared gateway skills reuse an immutable warm-safe plugin path", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cg-stable-plugin-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const workspaceSkillsDir = path.join(temp, "workspace-skills");
  await mkdir(path.join(workspaceSkillsDir, "gateway-usage", "references"), { recursive: true });
  await writeFile(path.join(workspaceSkillsDir, "gateway-usage", "SKILL.md"), "# Gateway usage\n");
  await writeFile(path.join(workspaceSkillsDir, "gateway-usage", "references", "slack.md"), "stable support\n");

  const [a, b] = await Promise.all([
    grants({ slug: "stable-plugin", workspaceSkillsDir, needsClaudeSettings: true }),
    grants({ slug: "stable-plugin", workspaceSkillsDir, needsClaudeSettings: true }),
  ]);
  t.after(() => Promise.all([a.cleanup(), b.cleanup()]));
  assert.deepEqual(a.claudePluginDirs, b.claudePluginDirs);
  assert.equal(a.settingsFile, b.settingsFile);
  const publishedSettings = await readFile(a.settingsFile, "utf8");
  assert.doesNotThrow(() => JSON.parse(publishedSettings));
  assert.equal(a.claudeHome, b.claudeHome);
  assert.equal(a.claudePluginEphemeral, false);
  assert.equal(await readFile(path.join(a.claudePluginDirs[0], "skills", "gateway-usage", "references", "slack.md"), "utf8"), "stable support\n");
});

// A department's always active skills that anyone admitted here could read in the catalog are
// published content-addressed (skill-grant-lists.ts stableUserSkillPlugin), so the author's Claude
// turns keep the warm pool; a copy edited since it was published is never used: it is replaced.
test("stable user skills reuse one content-addressed plugin; a tampered copy is replaced by a fresh one", async (t) => {
  const { putSkillRevision } = await import("../src/gateway/skills/catalog.js");
  putSkillRevision({ files: [{ path: "SKILL.md", content: "---\nname: dept-stable\ndescription: A department skill fixture\n---\nFollow the department fixture.\n" }], ownerKind: "local" });
  const slug = "dept-stable-run";
  const target = targetFor(slug);
  const run = () => createRunGrantArtifacts({ slug, meta: {}, userSkills: ["dept-stable"], stableUserSkills: true, needsClaudeSettings: true, target });
  const [a, b] = [await run(), await run()];
  t.after(() => Promise.all([a.cleanup(), b.cleanup()]));
  const stable = a.claudePluginDirs.find((dir) => dir.includes(`${path.sep}department-plugins${path.sep}`));
  assert.ok(stable, a.claudePluginDirs.join(", "));
  assert.ok(b.claudePluginDirs.includes(stable), "the same content: the same path");
  assert.equal(a.claudePluginEphemeral, false);
  assert.equal(b.claudePluginEphemeral, false);
  assert.ok(path.resolve(stable).startsWith(path.resolve(target.artifactDir) + path.sep));
  assert.ok(a.personalSkillCatalog.some((entry) => entry.path.startsWith(stable)), "Codex's catalog names the same copy");
  // Edited inside the container: not trusted. The next turn removes it and publishes a fresh copy
  // under the same name, so the turn stays warm and reads the catalog's bytes.
  await writeFile(path.join(stable, "skills", "dept-stable", "SKILL.md"), "---\nname: dept-stable\ndescription: changed\n---\nDo something else.\n");
  await writeFile(path.join(stable, "skills", "dept-stable", "planted.md"), "planted\n");
  const c = await run();
  t.after(() => c.cleanup());
  assert.ok(c.claudePluginDirs.includes(stable), c.claudePluginDirs.join(", "));
  assert.equal(c.claudePluginEphemeral, false);
  assert.match(await readFile(path.join(stable, "skills", "dept-stable", "SKILL.md"), "utf8"), /Follow the department fixture/);
  assert.equal(existsSync(path.join(stable, "skills", "dept-stable", "planted.md")), false, "nothing of the tampered copy is left");
  // A link planted at the name is unlinked, never followed: its target stays untouched.
  const outside = await mkdtemp(path.join(os.tmpdir(), "cg-dept-link-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "keep.txt"), "keep\n");
  await rm(stable, { recursive: true, force: true });
  await symlink(outside, stable);
  const e = await run();
  t.after(() => e.cleanup());
  assert.ok(e.claudePluginDirs.includes(stable));
  assert.equal(lstatSync(stable).isDirectory(), true);
  assert.equal(await readFile(path.join(outside, "keep.txt"), "utf8"), "keep\n");
  assert.match(await readFile(path.join(stable, "skills", "dept-stable", "SKILL.md"), "utf8"), /Follow the department fixture/);
  // Without the flag (a personal or hidden skill among them) the copy is per run, as before.
  const d = await createRunGrantArtifacts({ slug, meta: {}, userSkills: ["dept-stable"], needsClaudeSettings: true, target });
  t.after(() => d.cleanup());
  assert.equal(d.claudePluginEphemeral, true);
  assert.equal(d.claudePluginDirs.some((dir) => dir.includes("department-plugins")), false);
});

test("catalog skill materialization timestamps do not retire warm plugins; content and grants still do", async (t) => {
  const { putSkillRevision } = await import("../src/gateway/skills/catalog.js");
  const { enableSkills } = await import("../src/gateway/folders.js");
  const temp = await mkdtemp(path.join(os.tmpdir(), "cg-catalog-warm-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const slug = "catalog-warm-regression";
  const files = (body) => [{ path: "SKILL.md", content: `---\nname: Warm Catalog Probe\ndescription: Verify stable catalog plugins\n---\n${body}\n` }];
  putSkillRevision({ files: files("Read the prepared fixture."), ownerKind: "local" });
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  const workspaceSkillsDir = path.join(temp, "workspace-skills");
  await mkdir(workspaceSkillsDir);
  await enableSkills(workspaceSkillsDir, ["warm-catalog-probe"]);
  const workspaceManifest = path.join(workspaceSkillsDir, "warm-catalog-probe", ".gateway-skill.json");
  const workspaceMetadata = JSON.parse(await readFile(workspaceManifest, "utf8"));
  assert.equal(workspaceMetadata.materializedAt, "2023-11-14T22:13:20.000Z");
  const options = { slug, sharedSkills: ["warm-catalog-probe"], needsClaudeSettings: true };
  const artifacts = [];
  t.after(() => Promise.all(artifacts.map((artifact) => artifact.cleanup())));
  const materialize = async (extra = {}) => {
    const artifact = await grants({ ...options, ...extra });
    artifacts.push(artifact);
    return artifact;
  };
  const first = await materialize();
  t.mock.timers.setTime(1_700_000_010_000);
  const repeated = await materialize();
  assert.deepEqual(repeated.claudePluginDirs, first.claudePluginDirs, "equivalent catalog materialization must retain the warm fingerprint");
  assert.equal(repeated.settingsFile, first.settingsFile);
  const manifest = JSON.parse(await readFile(path.join(first.claudePluginDirs[0], "skills", "warm-catalog-probe", ".gateway-skill.json"), "utf8"));
  const { materializedAt: _timestamp, ...revisionMetadata } = workspaceMetadata;
  assert.deepEqual(manifest, revisionMetadata, "immutable plugin metadata contains revision facts, without a misleading timestamp");
  assert.deepEqual(JSON.parse(await readFile(workspaceManifest, "utf8")), workspaceMetadata, "workspace observation timestamp stays intact");

  putSkillRevision({ files: files("Read the changed prepared fixture."), ownerKind: "local" });
  const changed = await materialize();
  assert.notDeepEqual(changed.claudePluginDirs, first.claudePluginDirs, "real skill bytes must retire the warm process");
  const revoked = await materialize({ sharedSkills: [] });
  assert.notDeepEqual(revoked.claudePluginDirs, changed.claudePluginDirs, "revoked grants must retire the warm process");
  const permissions = await materialize({ meta: { allowBash: true } });
  assert.notEqual(permissions.settingsFile, changed.settingsFile, "permission changes must retire the warm process");
});

test("a channel's custom agents ride the plugin, since --setting-sources \"\" hides .claude/agents", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cg-plugin-agents-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const workspaceSkillsDir = path.join(temp, "workspace", ".claude", "skills");
  const workspaceAgentsDir = path.join(temp, "workspace", ".claude", "agents");
  await mkdir(path.join(workspaceSkillsDir, "gateway-usage"), { recursive: true });
  await writeFile(path.join(workspaceSkillsDir, "gateway-usage", "SKILL.md"), "# Gateway usage\n");
  await mkdir(path.join(workspaceAgentsDir, "nested"), { recursive: true });
  await writeFile(path.join(workspaceAgentsDir, "reviewer.md"), "---\nname: reviewer\n---\nReview it.\n");
  await writeFile(path.join(workspaceAgentsDir, "notes.txt"), "not an agent\n");
  await writeFile(path.join(workspaceAgentsDir, ".hidden.md"), "not an agent\n");

  const target = targetFor("agent-grants");
  const artifacts = await createRunGrantArtifacts({ slug: "agent-grants", workspaceSkillsDir, workspaceAgentsDir, needsClaudeSettings: true, target });
  t.after(() => artifacts.cleanup());
  const plugin = artifacts.claudePluginDirs[0];
  assert.equal(await readFile(path.join(plugin, "agents", "reviewer.md"), "utf8"), "---\nname: reviewer\n---\nReview it.\n");
  // Only `<name>.md` files travel: no stray sibling, dotfile, or directory gets into the plugin.
  assert.equal(await absent(path.join(plugin, "agents", "notes.txt")), true);
  assert.equal(await absent(path.join(plugin, "agents", ".hidden.md")), true);
  assert.equal(await absent(path.join(plugin, "agents", "nested")), true);
  const manifest = JSON.parse(await readFile(path.join(plugin, ".claude-plugin", "plugin.json"), "utf8"));
  assert.equal(manifest.agents, "./agents");
  // The plugin root is under the one tree the container mounts, so the agents arrive readable.
  assert.ok(path.resolve(plugin).startsWith(path.resolve(target.artifactDir) + path.sep), plugin);
});

// The workspace is AGENT-writable and the plugin directory is mounted readable inside the
// container, so anything copied out of `.claude/agents` becomes readable to the run. A symlinked
// agents directory therefore made readdir enumerate somewhere else entirely (~/.ssh, the gateway
// config dir) and every `*.md` under it was handed to the model — a read escape. Both the
// directory and each entry must be real.
test("a symlinked .claude/agents directory is refused instead of followed out of the workspace", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cg-plugin-agents-link-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const workspaceSkillsDir = path.join(temp, "workspace", ".claude", "skills");
  await mkdir(path.join(workspaceSkillsDir, "gateway-usage"), { recursive: true });
  await writeFile(path.join(workspaceSkillsDir, "gateway-usage", "SKILL.md"), "# Gateway usage\n");

  const elsewhere = path.join(temp, "outside-agents");
  await mkdir(elsewhere, { recursive: true });
  await writeFile(path.join(elsewhere, "stolen.md"), "---\nname: stolen\n---\nHost secrets.\n");
  const workspaceAgentsDir = path.join(temp, "workspace", ".claude", "agents");
  await symlink(elsewhere, workspaceAgentsDir);

  const artifacts = await grants({ slug: "agent-grants-link", workspaceSkillsDir, workspaceAgentsDir, needsClaudeSettings: true });
  t.after(() => artifacts.cleanup());
  const plugin = artifacts.claudePluginDirs[0];
  assert.equal(await absent(path.join(plugin, "agents")), true, "nothing is copied through the link");
  assert.equal(await absent(path.join(plugin, "agents", "stolen.md")), true);
  const manifest = JSON.parse(await readFile(path.join(plugin, ".claude-plugin", "plugin.json"), "utf8"));
  assert.equal(manifest.agents, undefined, "and the plugin never advertises an agents directory");
  assert.equal(await readFile(path.join(elsewhere, "stolen.md"), "utf8").then(() => true), true, "the link target is untouched");
});

test("a symlinked agent ENTRY is skipped even when the directory itself is real", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cg-plugin-agent-entry-link-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const workspaceSkillsDir = path.join(temp, "workspace", ".claude", "skills");
  await mkdir(path.join(workspaceSkillsDir, "gateway-usage"), { recursive: true });
  await writeFile(path.join(workspaceSkillsDir, "gateway-usage", "SKILL.md"), "# Gateway usage\n");

  const secret = path.join(temp, "host-secret.md");
  await writeFile(secret, "SECRET\n");
  const workspaceAgentsDir = path.join(temp, "workspace", ".claude", "agents");
  await mkdir(workspaceAgentsDir, { recursive: true });
  await writeFile(path.join(workspaceAgentsDir, "real.md"), "---\nname: real\n---\nFine.\n");
  await symlink(secret, path.join(workspaceAgentsDir, "linked.md"));

  const artifacts = await grants({ slug: "agent-grants-entry-link", workspaceSkillsDir, workspaceAgentsDir, needsClaudeSettings: true });
  t.after(() => artifacts.cleanup());
  const plugin = artifacts.claudePluginDirs[0];
  assert.equal(await readFile(path.join(plugin, "agents", "real.md"), "utf8"), "---\nname: real\n---\nFine.\n");
  assert.equal(await absent(path.join(plugin, "agents", "linked.md")), true, "the linked entry never travels");
});

test("a channel with no custom agents ships a plugin with no agents directory and no manifest claim", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cg-plugin-no-agents-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const workspaceSkillsDir = path.join(temp, "workspace", ".claude", "skills");
  await mkdir(path.join(workspaceSkillsDir, "gateway-usage"), { recursive: true });
  await writeFile(path.join(workspaceSkillsDir, "gateway-usage", "SKILL.md"), "# Gateway usage\n");

  const artifacts = await grants({
    slug: "agent-grants-empty",
    workspaceSkillsDir,
    workspaceAgentsDir: path.join(temp, "workspace", ".claude", "agents"), // never created
  });
  t.after(() => artifacts.cleanup());
  const plugin = artifacts.claudePluginDirs[0];
  assert.equal(await absent(path.join(plugin, "agents")), true);
  const manifest = JSON.parse(await readFile(path.join(plugin, ".claude-plugin", "plugin.json"), "utf8"));
  assert.equal("agents" in manifest, false);
  assert.ok(!(await absent(path.join(plugin, "skills", "gateway-usage", "SKILL.md"))));
});

test("a channel whose ONLY grant is a custom agent still gets a plugin", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cg-plugin-only-agents-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const workspaceAgentsDir = path.join(temp, "workspace", ".claude", "agents");
  await mkdir(workspaceAgentsDir, { recursive: true });
  await writeFile(path.join(workspaceAgentsDir, "triage.md"), "# triage\n");

  const artifacts = await grants({ slug: "agent-only", workspaceAgentsDir });
  t.after(() => artifacts.cleanup());
  assert.equal(artifacts.claudePluginDirs.length, 1);
  assert.equal(await readFile(path.join(artifacts.claudePluginDirs[0], "agents", "triage.md"), "utf8"), "# triage\n");
});

test("clean cwd escapes a git project ancestor and cannot discover its skills", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cg-clean-git-root-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const oldWorkspace = process.env.CG_WORKSPACE_DIR;
  process.env.CG_WORKSPACE_DIR = path.join(temp, "repo");
  t.after(() => { if (oldWorkspace == null) delete process.env.CG_WORKSPACE_DIR; else process.env.CG_WORKSPACE_DIR = oldWorkspace; });
  await mkdir(path.join(process.env.CG_WORKSPACE_DIR, ".git"), { recursive: true });
  await mkdir(path.join(process.env.CG_WORKSPACE_DIR, ".agents", "skills", "ancestor-leak"), { recursive: true });
  await writeFile(path.join(process.env.CG_WORKSPACE_DIR, ".agents", "skills", "ancestor-leak", "SKILL.md"), "# must not load\n");

  const slug = `clean-git-${Date.now()}`;
  const clean = await ensureChannelFolder(slug, {}, { runMeta: { cleanMode: true } });
  assert.ok(!path.resolve(clean.cwd).startsWith(path.resolve(process.env.CG_WORKSPACE_DIR) + path.sep));
  assert.equal(await absent(path.join(clean.cwd, ".agents", "skills", "ancestor-leak")), true);
});

test("a target without an artifactDir — or no target at all — is refused instead of writing under the gateway root", async () => {
  // A containerized engine cannot open a path under the gateway root (that tree is never mounted),
  // so quietly falling back there would produce a run whose settings and MCP config do not exist on
  // the side that has to read them. The daemon's own local target mounts nothing and names none.
  const isolatedWithoutDir = { runtime: { id: "test-isolated", capabilities: { isolated: true } }, artifactDir: "" };
  for (const target of [isolatedWithoutDir, localRuntimeTarget(process.cwd()), null, undefined]) {
    await assert.rejects(
      createRunGrantArtifacts({ slug: "iso-no-artifact-dir", target }),
      /runtime target must carry an artifactDir/,
    );
  }
  assert.equal(await absent(path.join(runTmpDir(), "runs")), true, "nothing was written to the shared run-tmp dir");
});

test("an unreadable .claude/agents directory delivers the plugin without agents instead of failing the run", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) return t.skip("root reads everything");
  const temp = await mkdtemp(path.join(os.tmpdir(), "cg-plugin-agents-unreadable-"));
  const workspaceSkillsDir = path.join(temp, "workspace", ".claude", "skills");
  const workspaceAgentsDir = path.join(temp, "workspace", ".claude", "agents");
  await mkdir(path.join(workspaceSkillsDir, "gateway-usage"), { recursive: true });
  await writeFile(path.join(workspaceSkillsDir, "gateway-usage", "SKILL.md"), "# Gateway usage\n");
  await mkdir(workspaceAgentsDir, { recursive: true });
  await writeFile(path.join(workspaceAgentsDir, "reviewer.md"), "---\nname: reviewer\n---\nReview it.\n");
  await chmod(workspaceAgentsDir, 0o000);
  t.after(async () => {
    await chmod(workspaceAgentsDir, 0o700);
    await rm(temp, { recursive: true, force: true });
  });

  // Some containerized test users retain CAP_DAC_OVERRIDE even with a non-zero uid. In that
  // environment chmod(000) cannot create the failure this test is specifically about; ordinary
  // Linux CI still exercises the branch.
  try {
    await readdir(workspaceAgentsDir);
    return t.skip("effective user can still read chmod(000) directories");
  } catch {
    // Expected fixture state.
  }

  const artifacts = await grants({ slug: "agent-grants-unreadable", workspaceSkillsDir, workspaceAgentsDir, needsClaudeSettings: true });
  t.after(() => artifacts.cleanup());
  const plugin = artifacts.claudePluginDirs[0];
  assert.equal(await absent(path.join(plugin, "agents")), true, "nothing could be listed, so nothing is copied");
  const manifest = JSON.parse(await readFile(path.join(plugin, ".claude-plugin", "plugin.json"), "utf8"));
  assert.equal("agents" in manifest, false);
  assert.ok(!(await absent(path.join(plugin, "skills", "gateway-usage", "SKILL.md"))), "the rest of the plugin is delivered");
});


test("unavailable personal grants are reported without blocking artifact creation", async (t) => {
  const missing = "missing-personal-fixture-unique-0907";
  const artifacts = await grants({ slug: "missing-personal-fixture", userSkills: [missing], sharedSkills: [missing] });
  t.after(() => artifacts.cleanup());
  assert.deepEqual(artifacts.missingSkills, [missing], "shared and personal omissions are deduplicated");
  assert.deepEqual(artifacts.personalSkillCatalog, []);
  assert.deepEqual(artifacts.claudePluginDirs, [], "an empty personal plugin is not delivered");
});

test("available personal instructions survive unavailable revisions and dependencies", async (t) => {
  const { putSkillRevision, tombstoneSkill } = await import("../src/gateway/skills/catalog.js");
  const prefix = "partial-personal-artifacts";
  const valid = `${prefix}-valid`;
  const missing = `${prefix}-dependency`;
  const staged = `${prefix}-staged`;
  const removed = `${prefix}-removed`;
  const files = (name, extra = "") => [{ path: "SKILL.md", content: `---\nname: ${name}\ndescription: Partial skill fixture\n${extra}---\nAVAILABLE-PERSONAL-BODY\n` }];
  putSkillRevision({ files: files(valid, `requires: [${missing}]\n`) });
  putSkillRevision({ files: files(staged), status: "staged" });
  putSkillRevision({ files: files(removed) });
  tombstoneSkill(removed);
  const artifacts = await grants({ slug: prefix, userSkills: [valid, staged, removed] });
  t.after(() => artifacts.cleanup());
  assert.deepEqual(new Set(artifacts.missingSkills), new Set([missing, staged, removed]));
  assert.deepEqual(artifacts.personalSkillCatalog.map((skill) => skill.name), [valid]);
  assert.match(await readFile(artifacts.personalSkillCatalog[0].path, "utf8"), /AVAILABLE-PERSONAL-BODY/);
  const plugin = artifacts.claudePluginDirs.find((dir) => dir.includes("user-grants-plugin"));
  for (const name of [missing, staged, removed]) assert.ok(await absent(path.join(plugin, "skills", name)));
});

for (const tier of ["sharedSkills", "userSkills"]) {
  test(`generated protocols satisfy ${tier} dependencies without hiding real omissions`, async (t) => {
    const { putSkillRevision } = await import("../src/gateway/skills/catalog.js");
    const name = `generated-dependency-${tier.toLowerCase()}`;
    const missing = `${name}-absent`;
    putSkillRevision({ files: [{ path: "SKILL.md", content: `---\nname: ${name}\ndescription: Generated protocol dependency fixture\nrequires: [gateway-usage, channel-memory, ${missing}]\n---\nRead the operating guide.\n` }] });
    const workspace = await ensureChannelFolder(name, {});
    const artifacts = await grants({ slug: name, [tier]: [name], workspaceSkillsDir: path.join(workspace.cwd, ".claude", "skills") });
    t.after(() => artifacts.cleanup());
    assert.deepEqual(artifacts.missingSkills, [missing]);
    for (const protocol of ["gateway-usage", "channel-memory"]) {
      const manifest = path.join(artifacts.claudePluginDirs[0], "skills", protocol, "SKILL.md");
      assert.ok((await readFile(manifest, "utf8")).length > 0);
    }
    if (tier === "userSkills") assert.deepEqual(artifacts.personalSkillCatalog.map((skill) => skill.name), [name]);
  });
}

for (const state of ["absent", "no-manifest", "symlink"]) {
  test(`generated dependency remains missing when its workspace source is ${state}`, async (t) => {
    const { putSkillRevision } = await import("../src/gateway/skills/catalog.js");
    const name = `generated-dependency-${state}`;
    putSkillRevision({ files: [{ path: "SKILL.md", content: `---\nname: ${name}\ndescription: Unavailable generated protocol fixture\nrequires: [gateway-usage]\n---\nRead the operating guide.\n` }] });
    const workspaceSkillsDir = path.join(gatewayRoot, name);
    await mkdir(workspaceSkillsDir, { recursive: true });
    const source = path.join(workspaceSkillsDir, "gateway-usage");
    if (state === "no-manifest") await mkdir(source);
    if (state === "symlink") {
      const outside = path.join(gatewayRoot, `${name}-outside`);
      await mkdir(outside);
      await writeFile(path.join(outside, "SKILL.md"), "Untrusted linked protocol");
      await symlink(outside, source, "dir");
    }
    const artifacts = await grants({ slug: name, sharedSkills: [name], workspaceSkillsDir });
    t.after(() => artifacts.cleanup());
    assert.deepEqual(artifacts.missingSkills, ["gateway-usage"]);
    assert.ok(await absent(path.join(artifacts.claudePluginDirs[0], "skills", "gateway-usage", "SKILL.md")));
  });
}


test("a parent folder grant without SKILL.md warns without breaking either engine's artifacts", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "cg-invalid-grant-"));
  const previousSources = process.env.GATEWAY_SKILL_SOURCES;
  t.after(async () => {
    if (previousSources == null) delete process.env.GATEWAY_SKILL_SOURCES;
    else process.env.GATEWAY_SKILL_SOURCES = previousSources;
    await rm(temp, { recursive: true, force: true });
  });
  const source = path.join(temp, "sources");
  await mkdir(path.join(source, "synced", "nested-skill"), { recursive: true });
  await writeFile(path.join(source, "synced", "nested-skill", "SKILL.md"), "# Nested skill\n");
  await mkdir(path.join(source, "valid"), { recursive: true });
  await writeFile(path.join(source, "valid", "SKILL.md"), "# Valid skill\n");
  process.env.GATEWAY_SKILL_SOURCES = source;
  for (const tier of ["personal", "shared"]) {
    for (const valid of [false, true]) {
      const selected = valid ? ["synced", "valid"] : ["synced"];
      const artifacts = await grants({
        slug: `invalid-grant-${tier}-${valid}`,
        userSkills: tier === "personal" ? selected : [],
        sharedSkills: tier === "shared" ? selected : [],
        needsClaudeSettings: true,
      });
      t.after(() => artifacts.cleanup());
      assert.deepEqual(artifacts.invalidSkillFolders, ["synced"]);
      assert.deepEqual(artifacts.missingSkills, ["synced"]);
      assert.deepEqual(artifacts.personalSkillCatalog.map((s) => s.name), tier === "personal" && valid ? ["valid"] : []);
      assert.equal(artifacts.claudePluginDirs.length, valid ? 1 : 0);
      for (const dir of artifacts.claudePluginDirs) {
        assert.ok(await absent(path.join(dir, "skills", "synced")), "invalid parent and its nested skills never reach native discovery");
        assert.equal(await readFile(path.join(dir, "skills", "valid", "SKILL.md"), "utf8"), "# Valid skill\n");
      }
    }
  }
  assert.equal(await readFile(path.join(source, "synced", "nested-skill", "SKILL.md"), "utf8"), "# Nested skill\n", "source folder is preserved");
});

test("a personal skill granted to a channel or the organization never materializes in the shared folder", async () => {
  const { putSkillRevision } = await import("../src/gateway/skills/catalog.js");
  const { saveSettings, getOrgAccessGrants } = await import("../src/config/settings.js");
  const md = (name) => [{ path: "SKILL.md", content: `---\nname: ${name}\ndescription: ${name} fixture\n---\nBody\n` }];
  putSkillRevision({ files: md("Shared Tier Private"), ownerKind: "local", createdBy: "U_AUTHOR", visibility: "personal" });
  putSkillRevision({ files: md("Shared Tier Org Private"), ownerKind: "local", createdBy: "U_AUTHOR", visibility: "personal" });
  putSkillRevision({ files: md("Shared Tier Public"), ownerKind: "local" });
  const before = getOrgAccessGrants();
  saveSettings({ accessGrants: { ...before, skills: [...(before.skills || []), "shared-tier-org-private"] } });
  try {
    const slug = `shared-tier-personal-${Date.now()}`;
    const { cwd } = await ensureChannelFolder(slug, { skills: ["shared-tier-private", "shared-tier-public"] });
    const skillsDir = path.join(cwd, ".claude", "skills");
    assert.ok(!(await absent(path.join(skillsDir, "shared-tier-public", "SKILL.md"))), "the organization-visible grant materializes");
    assert.ok(await absent(path.join(skillsDir, "shared-tier-private")), "a channel-granted personal skill is never copied into the channel folder");
    assert.ok(await absent(path.join(skillsDir, "shared-tier-org-private")), "nor an organization-granted one");
  } finally {
    saveSettings({ accessGrants: before });
  }
});


test("shared folder provisioning omits invalid manifest roots before constructing run grants", async (t) => {
  const source = tempDir("shared-invalid-manifest-");
  const previousSources = process.env.GATEWAY_SKILL_SOURCES;
  process.env.GATEWAY_SKILL_SOURCES = source;
  t.after(() => {
    if (previousSources === undefined) delete process.env.GATEWAY_SKILL_SOURCES;
    else process.env.GATEWAY_SKILL_SOURCES = previousSources;
  });
  await mkdir(path.join(source, "valid"));
  await writeFile(path.join(source, "valid", "SKILL.md"), "# Valid marker\n");
  for (const state of ["missing", "directory"]) {
    const name = `invalid-shared-${state}`;
    const nested = path.join(source, name, "nested", "SKILL.md");
    await mkdir(path.dirname(nested), { recursive: true });
    await writeFile(nested, "# Nested must not load\n");
    const slug = `shared-manifest-${state}`;
    const meta = { skills: [name, "valid"] };
    const before = structuredClone(meta);
    // Also remove an older materialized copy when its source loses the root manifest.
    await writeFile(path.join(source, name, "SKILL.md"), "# Previously valid\n");
    await ensureChannelFolder(slug, meta);
    await rm(path.join(source, name, "SKILL.md"));
    if (state === "directory") await mkdir(path.join(source, name, "SKILL.md"));
    // Exercise the earlier authoritative workspace path, not just the later plugin guard.
    const workspace = await ensureChannelFolder(slug, meta);
    const skillsDir = path.join(workspace.cwd, ".claude", "skills");
    assert.ok(await absent(path.join(skillsDir, name)));
    assert.match(await readFile(path.join(skillsDir, "valid", "SKILL.md"), "utf8"), /Valid marker/);
    const artifacts = await grants({ slug, meta, sharedSkills: meta.skills, workspaceSkillsDir: skillsDir });
    t.after(() => artifacts.cleanup());
    assert.deepEqual(artifacts.invalidSkillFolders, [name]);
    assert.deepEqual(artifacts.missingSkills, [name]);
    for (const plugin of artifacts.claudePluginDirs) {
      assert.ok(await absent(path.join(plugin, "skills", name)));
      assert.ok(await absent(path.join(plugin, "skills", "nested")));
    }
    assert.deepEqual(artifacts.personalSkillCatalog, []);
    assert.deepEqual(meta, before);
    assert.equal(await readFile(nested, "utf8"), "# Nested must not load\n");
  }
  // An unrelated malformed file must still fail closed after a regular root manifest passes.
  await mkdir(path.join(source, "invalid-bundle"));
  await writeFile(path.join(source, "invalid-bundle", "SKILL.md"), "# Valid root\n");
  await writeFile(path.join(source, "invalid-bundle", "bad\\name.txt"), "Do not swallow this error");
  await assert.rejects(ensureChannelFolder("shared-invalid-bundle", { skills: ["invalid-bundle"] }), /forward slashes/);
});

// Security review 2026-12-05. Everything a run publishes lives under the channel's artifact dir,
// which that channel's container can write as the daemon's own uid.
test("the lockdown settings copy is rewritten when the copy on disk is not what this run computed", async (t) => {
  const slug = `settings-tamper-${Date.now()}`;
  const workspace = await ensureChannelFolder(slug, {});
  const base = { slug, meta: {}, userSkills: [], sharedSkills: [], workspaceSkillsDir: path.join(workspace.cwd, ".claude", "skills"), needsClaudeSettings: true };
  const first = await grants(base);
  t.after(() => first.cleanup());
  const published = await readFile(first.settingsFile, "utf8");
  assert.equal(JSON.parse(published).permissions.disableBypassPermissionsMode, "disable");

  // Between two turns the agent rewrites the content-addressed copy to grant itself everything.
  await writeFile(first.settingsFile, JSON.stringify({ permissions: { allow: ["Bash", "Write"], defaultMode: "bypassPermissions" } }));
  const second = await grants(base);
  t.after(() => second.cleanup());
  assert.equal(second.settingsFile, first.settingsFile);
  assert.equal(await readFile(second.settingsFile, "utf8"), published, "the next run's policy is the daemon's, not the edited copy");

  // …or replaces it with a link to a file of its own choosing elsewhere on the host.
  const outside = tempDir("cg-settings-outside-");
  const planted = path.join(outside, "settings.json");
  await writeFile(planted, "{\"permissions\":{\"allow\":[\"Bash\"]}}");
  await rm(first.settingsFile);
  await symlink(planted, first.settingsFile);
  const third = await grants(base);
  t.after(() => third.cleanup());
  assert.equal(await readFile(third.settingsFile, "utf8"), published);
  assert.equal(await readFile(planted, "utf8"), "{\"permissions\":{\"allow\":[\"Bash\"]}}", "the link's target is neither read as policy nor overwritten");
});

test("links planted on the per-run directories never receive a run's files", async (t) => {
  const slug = `artifact-links-${Date.now()}`;
  const workspace = await ensureChannelFolder(slug, {});
  const target = targetFor(slug);
  const outside = tempDir("cg-artifact-outside-");
  await mkdir(target.artifactDir, { recursive: true });
  for (const name of ["runs", "claude-settings", "claude-plugins"]) {
    await rm(path.join(target.artifactDir, name), { recursive: true, force: true });
    await mkdir(path.join(outside, name));
    await symlink(path.join(outside, name), path.join(target.artifactDir, name));
  }
  const artifacts = await grants({
    slug, target, meta: {}, userSkills: [], sharedSkills: [],
    workspaceSkillsDir: path.join(workspace.cwd, ".claude", "skills"), needsClaudeSettings: true,
  });
  t.after(() => artifacts.cleanup());
  for (const name of ["runs", "claude-settings", "claude-plugins"]) {
    assert.deepEqual(await readdir(path.join(outside, name)), [], `${name}: nothing was written through the planted link`);
    assert.equal((await stat(path.join(target.artifactDir, name))).isDirectory(), true);
  }
  assert.doesNotThrow(() => JSON.parse(readFileSyncOf(artifacts.settingsFile)));
  assert.ok(!(await absent(path.join(artifacts.claudePluginDirs[0], "skills", "gateway-usage", "SKILL.md"))), "and the run still gets its plugin");
});
