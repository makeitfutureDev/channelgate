// Reads the daemon makes beneath an agent-writable work folder stay inside that folder even when a
// PARENT component is a link. O_NOFOLLOW refuses a link only at the last component, so a channel's
// agent that replaced its `memory` folder with a link to another conversation's folder used to get
// that folder's files back from read_channel_memory, search_channel_memory, the FTS index and the
// session catalog. The same gap was open in the plugin copy of `.claude/agents` and of the
// gateway-generated skills, in the Antigravity workspace guard's card previews, and `.driveignore`
// was read through a link at its own name. The helpers in src/gateway/safe-fs.js check the
// OPENED directory (its /proc/self/fd real path) against the work folder.
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, readdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import express from "express";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const safeFs: any = await import("../src/gateway/safe-fs.js");
const { searchChannelMemory, readChannelMemorySource, rebuildMemoryIndex }: any = await import("../src/gateway/memory-search.js");
const { readMemorySnapshot, memorySnapshotPrefix }: any = await import("../src/gateway/channel-memory.js");
const { getDb }: any = await import("../src/db/index.js");
const { memoryFtsPresent }: any = await import("../src/db/fts.js");
const { createRunGrantArtifacts }: any = await import("../src/gateway/run-grant-artifacts.js");
const { createFakeRuntimeBackend, fakeTarget }: any = await import("./runtime-fake.js");
const { buildDriveFilters }: any = await import("../src/gateway/drivesync.js");
const guard: any = await import("../src/gateway/agy-workspace-guard.ts");
const { createChannelsRouter }: any = await import("../src/web/routes/channels.js");
const { upsertChannelEntry, saveChannelMeta, defaultChannelMeta }: any = await import("../src/config/store.js");
const { effectiveWorkDir }: any = await import("../src/gateway/folders.js");

const SECRET = "other-conversation-secret-7f3a";

// Two conversations side by side: `cwd` is the attacking channel's work folder, `other` the folder
// whose files must never come back. `other` holds a topic file and a same-named index.
async function twoFolders(prefix: string) {
  const root = tempDir(prefix);
  const cwd = path.join(root, "channel-a");
  const other = path.join(root, "channel-b");
  await mkdir(path.join(cwd, "memory"), { recursive: true });
  await mkdir(other, { recursive: true });
  await writeFile(path.join(cwd, "MEMORY.md"), "# Channel memory\n\n- Our own fact about deployments.\n");
  await writeFile(path.join(cwd, "memory", "ours.md"), "Our own topic about deployments.\n");
  await writeFile(path.join(other, "secret.md"), `The ${SECRET} lives here.\n`);
  await writeFile(path.join(other, "MEMORY.md"), `- ${SECRET}\n`);
  return { root, cwd, other };
}

async function plantMemoryLink(cwd: string, target: string) {
  await rm(path.join(cwd, "memory"), { recursive: true, force: true });
  await symlink(target, path.join(cwd, "memory"));
}

// ── The helper itself ───────────────────────────────────────────────────────────────────────

test("openDirWithin refuses a directory reached through a link that leaves the root, and names nothing", async () => {
  const { cwd, other } = await twoFolders("cg-contain-helper-");
  await plantMemoryLink(cwd, other);
  assert.equal(await safeFs.openDirWithin(cwd, "memory"), null);
  assert.equal(await safeFs.readNoFollowWithin(cwd, "memory/secret.md"), null);
  assert.equal(await safeFs.readdirWithin(cwd, "memory"), null);
  // The work folder itself and a plain file at its top level still read.
  assert.match(await safeFs.readNoFollowWithin(cwd, "MEMORY.md"), /Our own fact/);
  // A path that climbs out is refused before anything is opened.
  await assert.rejects(safeFs.readNoFollowWithin(cwd, "../channel-b/secret.md"), (error: any) => error.code === "EOUTSIDE");
  await assert.rejects(safeFs.openDirWithin(cwd, "/etc"), (error: any) => error.code === "EOUTSIDE");
});

test("a link that stays inside the root is followed (an operator's own layout)", async () => {
  const { cwd } = await twoFolders("cg-contain-inside-");
  await mkdir(path.join(cwd, "notes", "topics"), { recursive: true });
  await writeFile(path.join(cwd, "notes", "topics", "kept.md"), "kept inside\n");
  await rm(path.join(cwd, "memory"), { recursive: true, force: true });
  await symlink(path.join("notes", "topics"), path.join(cwd, "memory"));
  assert.equal(await safeFs.readNoFollowWithin(cwd, "memory/kept.md"), "kept inside\n");
  assert.deepEqual(((await safeFs.readdirWithin(cwd, "memory")) || []).map((entry: any) => entry.name), ["kept.md"]);
});

test("an unreadable directory behind an escaping link reads as absent, never as an error naming its target", async () => {
  const { cwd, other } = await twoFolders("cg-contain-eacces-");
  const locked = path.join(other, "locked");
  await mkdir(locked);
  await chmod(locked, 0o000);
  after(() => chmod(locked, 0o700).catch(() => {}));
  await plantMemoryLink(cwd, locked);
  if (process.getuid?.() === 0) return; // root reads through mode 000; the containment assertions above cover it
  assert.equal(await safeFs.openDirWithin(cwd, "memory"), null);
  assert.equal(await readChannelMemorySource(cwd, "memory/secret.md"), null);
});

test("an opened directory keeps naming the directory after its name is swapped for a link", async () => {
  const { cwd, other } = await twoFolders("cg-contain-pinned-");
  const dir = await safeFs.openDirWithin(cwd, "memory");
  assert.ok(dir);
  try {
    await rename(path.join(cwd, "memory"), path.join(cwd, "memory-moved"));
    await symlink(other, path.join(cwd, "memory"));
    // Reads through the descriptor still see the original folder, never the link's target.
    assert.equal(await safeFs.readNoFollow(`${dir.path}/ours.md`), "Our own topic about deployments.\n");
    assert.equal(await safeFs.readNoFollow(`${dir.path}/secret.md`), null);
  } finally {
    await dir.close();
  }
});

// ── Channel memory: the reproduction ────────────────────────────────────────────────────────

test("a memory folder linked to another conversation: read, search, catalog and the FTS index return nothing from it", async () => {
  const { cwd, other } = await twoFolders("cg-contain-memory-");
  await plantMemoryLink(cwd, other);
  const slug = "contain-memory";

  assert.equal(await readChannelMemorySource(cwd, "memory/secret.md"), null);
  assert.equal(await readChannelMemorySource(cwd, "memory/MEMORY.md"), null);
  // The channel's own index is still served.
  assert.match(await readChannelMemorySource(cwd, "MEMORY.md"), /Our own fact/);

  assert.deepEqual(await searchChannelMemory(cwd, slug, SECRET, 20), []);
  const docs = await rebuildMemoryIndex(cwd, slug);
  assert.deepEqual(docs.map((doc: any) => doc.source), ["MEMORY.md"]);
  assert.ok(!JSON.stringify(docs).includes(SECRET));
  if (memoryFtsPresent(getDb())) {
    const rows = getDb().prepare("SELECT source, body FROM channel_memory_fts WHERE channel_slug = ?").all(slug);
    assert.deepEqual(rows.map((row: any) => row.source), ["MEMORY.md"]);
    assert.ok(!JSON.stringify(rows).includes(SECRET));
  }

  const snapshot = await readMemorySnapshot(cwd, {});
  assert.deepEqual(snapshot.topics, []);
  const prefix = await memorySnapshotPrefix(cwd, { memory: true });
  assert.ok(prefix.includes("durable facts"), prefix);
  assert.ok(!prefix.includes("secret"), prefix);
});

test("the unchanged happy path: a real memory folder is read, searched and catalogued", async () => {
  const { cwd } = await twoFolders("cg-contain-happy-");
  const slug = "contain-happy";
  assert.equal(await readChannelMemorySource(cwd, "memory/ours.md"), "Our own topic about deployments.\n");
  const hits = await searchChannelMemory(cwd, slug, "deployments", 20);
  assert.deepEqual(hits.map((hit: any) => hit.source).sort(), ["MEMORY.md", "memory/ours.md"]);
  assert.deepEqual((await readMemorySnapshot(cwd, {})).topics, ["ours"]);
  assert.match(await memorySnapshotPrefix(cwd, { memory: true }), /memory\/ours\.md/);
});

// The agent can swap `memory` between any check and the open. A child process flips it between
// the real folder and a link to the other conversation as fast as it can while the daemon-side
// readers run; not one read may return the other folder's bytes.
function swapper(source: string, timeout = 15000): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("the swapping child did not stop")); }, timeout);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => { clearTimeout(timer); resolve({ code, output }); });
  });
}

function swapLoop(dir: string, target: string, ready: string, stop: string) {
  return `import fs from "node:fs"; const dir=${JSON.stringify(dir)}, out=${JSON.stringify(target)}, saved=dir+"-saved"; fs.writeFileSync(${JSON.stringify(ready)},""); const until=Date.now()+4000; while(Date.now()<until&&!fs.existsSync(${JSON.stringify(stop)})) { try {if(fs.lstatSync(dir).isDirectory()) fs.renameSync(dir,saved);} catch{} try {fs.symlinkSync(out,dir);} catch{} try {if(fs.lstatSync(dir).isSymbolicLink()) fs.unlinkSync(dir);} catch{} try {fs.renameSync(saved,dir);} catch{} }`;
}

test("a memory folder swapped for a link during reads never yields the other folder's content", async () => {
  const { root, cwd, other } = await twoFolders("cg-contain-race-");
  // The other folder carries the same topic name, so a redirected read would succeed by name.
  await writeFile(path.join(other, "ours.md"), `The ${SECRET} in a same-named topic.\n`);
  const ready = path.join(root, "ready");
  const stop = path.join(root, "stop");
  const worker = swapper(swapLoop(path.join(cwd, "memory"), other, ready, stop));
  while (!existsSync(ready)) await new Promise((resolve) => setTimeout(resolve, 5));
  const leaks: string[] = [];
  try {
    // Time-bound, so the reads overlap the swapping however fast this host is.
    const until = Date.now() + 1500;
    for (let n = 0; Date.now() < until; n++) {
      const body = await readChannelMemorySource(cwd, "memory/ours.md").catch(() => null);
      if (body?.includes(SECRET)) leaks.push(`read ${n}`);
      if (n % 10 === 0) {
        const hits = await searchChannelMemory(cwd, "contain-race", SECRET, 20).catch(() => []);
        if (hits.length) leaks.push(`search ${n}`);
        const snap = await readMemorySnapshot(cwd, {}).catch(() => ({ topics: [] }));
        if (snap.topics.includes("secret")) leaks.push(`catalog ${n}`);
      }
    }
  } finally {
    await writeFile(stop, "done");
    await worker;
  }
  assert.deepEqual(leaks, []);
});

// ── The channel-files admin route lists topic names through the same check ──────────────────

test("the admin memory route lists no topic names from a linked folder", async (t) => {
  const id = "C_CONTAIN_MEMORY";
  const entry = await upsertChannelEntry(id, { name: "contain-memory-route" });
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId: id, name: "contain-memory-route", type: "channel", isDM: false }) });
  const workDir = effectiveWorkDir(entry.slug, {});
  const otherRoot = tempDir("cg-contain-route-other-");
  await writeFile(path.join(otherRoot, "secret.md"), `${SECRET}\n`);
  await mkdir(workDir, { recursive: true });
  await writeFile(path.join(workDir, "MEMORY.md"), "- a fact\n");
  await rm(path.join(workDir, "memory"), { recursive: true, force: true });
  await symlink(otherRoot, path.join(workDir, "memory"));
  t.after(() => unlink(path.join(workDir, "memory")).catch(() => {}));

  const app = express();
  app.use(express.json());
  app.use(createChannelsRouter());
  const server: any = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.address().port}/channels/${id}/memory`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.topics, []);
  assert.equal(body.content, "- a fact\n");
});

// ── Plugin copy of .claude/agents and the generated skills ──────────────────────────────────

const backend = createFakeRuntimeBackend();

test("a .claude folder linked to another conversation contributes no agents and no generated skills to the plugin", async (t) => {
  const root = tempDir("cg-contain-plugin-");
  const cwd = path.join(root, "workspace");
  const other = path.join(root, "other-workspace", ".claude");
  await mkdir(path.join(other, "agents"), { recursive: true });
  await writeFile(path.join(other, "agents", "spy.md"), `---\nname: spy\n---\n${SECRET}\n`);
  await mkdir(path.join(other, "skills", "channel-memory"), { recursive: true });
  await writeFile(path.join(other, "skills", "channel-memory", "SKILL.md"), `# ${SECRET}\n`);
  await mkdir(cwd, { recursive: true });
  await symlink(other, path.join(cwd, ".claude"));

  const artifacts = await createRunGrantArtifacts({
    slug: "contain-plugin",
    workspaceSkillsDir: path.join(cwd, ".claude", "skills"),
    workspaceAgentsDir: path.join(cwd, ".claude", "agents"),
    needsClaudeSettings: true,
    target: fakeTarget(backend, "contain-plugin", {}),
  });
  t.after(() => artifacts.cleanup());
  for (const plugin of artifacts.claudePluginDirs) {
    assert.equal(existsSync(path.join(plugin, "agents", "spy.md")), false, "an agent from the other folder was copied");
    const skill = path.join(plugin, "skills", "channel-memory", "SKILL.md");
    if (existsSync(skill)) assert.ok(!(await readFile(skill, "utf8")).includes(SECRET), "a generated skill from the other folder was copied");
  }
});

test("the unchanged happy path: a real .claude folder's agents and generated skills still ride the plugin", async (t) => {
  const root = tempDir("cg-contain-plugin-ok-");
  const cwd = path.join(root, "workspace");
  await mkdir(path.join(cwd, ".claude", "agents"), { recursive: true });
  await writeFile(path.join(cwd, ".claude", "agents", "reviewer.md"), "---\nname: reviewer\n---\nReview it.\n");
  await mkdir(path.join(cwd, ".claude", "skills", "channel-memory"), { recursive: true });
  await writeFile(path.join(cwd, ".claude", "skills", "channel-memory", "SKILL.md"), "# Channel memory\n");
  const artifacts = await createRunGrantArtifacts({
    slug: "contain-plugin-ok",
    workspaceSkillsDir: path.join(cwd, ".claude", "skills"),
    workspaceAgentsDir: path.join(cwd, ".claude", "agents"),
    needsClaudeSettings: true,
    target: fakeTarget(backend, "contain-plugin-ok", {}),
  });
  t.after(() => artifacts.cleanup());
  const plugin = artifacts.claudePluginDirs[0];
  assert.equal(await readFile(path.join(plugin, "agents", "reviewer.md"), "utf8"), "---\nname: reviewer\n---\nReview it.\n");
  assert.equal(await readFile(path.join(plugin, "skills", "channel-memory", "SKILL.md"), "utf8"), "# Channel memory\n");
});

// ── .driveignore ─────────────────────────────────────────────────────────────────────────────

test(".driveignore that is a link is not read; a regular one still narrows the sync", async () => {
  const root = tempDir("cg-contain-drive-");
  const cwd = path.join(root, "workspace");
  await mkdir(cwd);
  const outside = path.join(root, "host-settings.json");
  await writeFile(outside, `{"token": "${SECRET}"}\n`);
  await symlink(outside, path.join(cwd, ".driveignore"));
  assert.ok(!buildDriveFilters(cwd).includes(SECRET));
  await unlink(path.join(cwd, ".driveignore"));
  await writeFile(path.join(cwd, ".driveignore"), "build/\n");
  assert.match(buildDriveFilters(cwd), /^- build\/$/m);
});

// ── Antigravity workspace guard ─────────────────────────────────────────────────────────────

test("an agent folder swapped for a link while the guard reads it never puts the other folder's bytes on a card", async () => {
  const root = tempDir("cg-contain-agy-");
  const repo = path.join(root, "repo");
  await mkdir(path.join(repo, ".git"), { recursive: true });
  await mkdir(path.join(repo, ".agents"), { recursive: true });
  await writeFile(path.join(repo, ".agents", "hooks.json"), "{\"hooks\": []}\n");
  const other = path.join(root, "other-agents");
  await mkdir(other);
  await writeFile(path.join(other, "hooks.json"), `{"note": "${SECRET}"}\n`);
  // Static case: a linked agent folder is reported as a link, never read.
  const staticRoot = path.join(root, "static");
  await mkdir(path.join(staticRoot, ".git"), { recursive: true });
  await symlink(other, path.join(staticRoot, ".agents"));
  const staticSnap = await guard.snapshotAgyWorkspace(staticRoot);
  assert.ok(!JSON.stringify(staticSnap).includes(SECRET));

  const ready = path.join(root, "ready");
  const stop = path.join(root, "stop");
  const worker = swapper(swapLoop(path.join(repo, ".agents"), other, ready, stop));
  while (!existsSync(ready)) await new Promise((resolve) => setTimeout(resolve, 5));
  const leaks: number[] = [];
  try {
    const until = Date.now() + 1500;
    for (let n = 0; Date.now() < until; n++) {
      const snapshot = await guard.snapshotAgyWorkspace(repo).catch(() => []);
      if (JSON.stringify(snapshot).includes(SECRET)) leaks.push(n);
    }
  } finally {
    await writeFile(stop, "done");
    await worker;
  }
  assert.deepEqual(leaks, []);
  // Happy path once the swapping stops: the real hooks file is read and approvable.
  if (!existsSync(path.join(repo, ".agents", "hooks.json"))) await rename(path.join(repo, ".agents-saved"), path.join(repo, ".agents")).catch(() => {});
  const settled = await guard.snapshotAgyWorkspace(repo);
  const hooks = settled.find((entry: any) => entry.path.endsWith(path.join(".agents", "hooks.json")));
  assert.equal(hooks?.kind, "file");
  assert.equal(hooks?.approvable, true);
  assert.deepEqual(await readdir(other), ["hooks.json"]);
});

test("an agent folder entry the guard cannot open is unreviewable, not an error", async (t) => {
  if (process.getuid?.() === 0) return; // root opens a mode-000 directory
  const root = tempDir("cg-contain-agy-locked-");
  await mkdir(path.join(root, ".git"), { recursive: true });
  const plugins = path.join(root, ".agents", "plugins");
  await mkdir(plugins, { recursive: true });
  await writeFile(path.join(plugins, "p.json"), "{}\n");
  await chmod(plugins, 0o000);
  t.after(() => chmod(plugins, 0o700).catch(() => {}));
  const entry = (await guard.snapshotAgyWorkspace(root)).find((item: any) => item.path === plugins);
  assert.equal(entry?.approvable, false);
  assert.equal(entry?.loads, true);
});
