// Writes, creates, renames and removals the daemon makes beneath an agent-writable folder stay
// inside that folder even when a PARENT component is swapped for a link at the wrong moment.
// ensureRealDir checked each component and handed back a path; every write made afterwards by that
// path resolved the components again, so a channel's agent that replaced `uploads/<thread>`,
// `.claude/skills`, a skill's `references` or `.git/info` with a link between the check and the
// write made the unconfined daemon create, overwrite or delete files wherever the link pointed.
// The helpers in src/gateway/safe-fs.js (mkdirWithin, writeNoFollowWithin, writeStreamNoFollowWithin,
// createExclusiveWithin, openFileWithin, removeWithin) do every step in directories they opened
// and checked. Each site below gets a planted-link test and, where the window is reachable from a
// test, a race: a child process flips the folder between the real directory and a link to another
// folder as fast as it can while the daemon-side code runs, and the other folder must come out
// byte-for-byte unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, readFile, readdir, rename, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const safeFs: any = await import("../src/gateway/safe-fs.js");
const { downloadSlackFiles }: any = await import("../src/slack/download.js");
const { saveInboundAttachments }: any = await import("../src/platforms/attachments.js");
const { saveAttachment }: any = await import("../src/gateway/api-runs.js");
const { applyChannelMemory }: any = await import("../src/gateway/channel-memory.js");
const { applyGatewayGuide }: any = await import("../src/gateway/guide.js");
const { excludeProjectInstructionFiles }: any = await import("../src/gateway/folders.js");
const { pruneLegacyLibraryStubs }: any = await import("../src/gateway/library-skills.js");
const { sweepStaleRunCredentialFiles }: any = await import("../src/runtimes/container/stale-run-files.js");
const channelFiles: any = await import("../src/gateway/channel-files.ts");
const { transcribeAudioFiles }: any = await import("../src/gateway/transcribe.js");
const { prepareCodeChannelWorktree }: any = await import("../src/gateway/code-channels.js");
const { register: registerWorkspaceRead }: any = await import("../src/mcp/tools/workspace-read.js");
const { workspaceFolder, runTmpDir }: any = await import("../src/config/paths.js");

const SECRET = "other-folder-bytes-4c1d";

// `cwd` is the agent-writable folder; `other` stands for any folder on the host the daemon can
// write (another conversation's work folder, the operator's home).
function folders(prefix: string) {
  const root = tempDir(prefix);
  const cwd = path.join(root, "workspace");
  const other = path.join(root, "other");
  return { root, cwd, other };
}

async function listTree(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    out.push(rel);
    if (entry.isDirectory()) out.push(...await listTree(path.join(dir, entry.name), rel));
  }
  return out;
}

// What the other folder holds, names and bytes, to compare before and after.
async function snapshot(dir: string): Promise<string> {
  const names = await listTree(dir);
  const parts = [];
  for (const name of names) {
    const info = await lstat(path.join(dir, name));
    parts.push(info.isFile() ? `${name}=${await readFile(path.join(dir, name), "utf8")}:${(info.mode & 0o777).toString(8)}` : name);
  }
  return parts.join("\n");
}

// ── The swapping child (same idiom as test/memory-read-containment.test.ts) ─────────────────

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

// Flip `dir` between the real directory (parked at `dir-saved`) and a link to `target`.
function swapLoop(dir: string, target: string, ready: string, stop: string) {
  return `import fs from "node:fs"; const dir=${JSON.stringify(dir)}, out=${JSON.stringify(target)}, saved=dir+"-saved"; fs.writeFileSync(${JSON.stringify(ready)},""); const until=Date.now()+4000; while(Date.now()<until&&!fs.existsSync(${JSON.stringify(stop)})) { try {if(fs.lstatSync(dir).isDirectory()) fs.renameSync(dir,saved);} catch{} try {fs.symlinkSync(out,dir);} catch{} try {if(fs.lstatSync(dir).isSymbolicLink()) fs.unlinkSync(dir);} catch{} try {fs.renameSync(saved,dir);} catch{} }`;
}

// Run `step` repeatedly for `ms` while `dir` is being swapped for a link to `target`, then put the
// real directory back.
async function duringSwaps(root: string, dir: string, target: string, step: (n: number) => Promise<unknown>, ms = 1500) {
  const ready = path.join(root, `ready-${path.basename(dir)}`);
  const stop = path.join(root, `stop-${path.basename(dir)}`);
  const worker = swapper(swapLoop(dir, target, ready, stop));
  while (!existsSync(ready)) await new Promise((resolve) => setTimeout(resolve, 5));
  try {
    const until = Date.now() + ms;
    for (let n = 0; Date.now() < until; n++) await step(n).catch(() => {});
  } finally {
    await writeFile(stop, "done");
    await worker;
  }
  const saved = `${dir}-saved`;
  if (existsSync(saved)) {
    try { if ((await lstat(dir)).isSymbolicLink()) await (await import("node:fs/promises")).unlink(dir); } catch {}
    if (!existsSync(dir)) await rename(saved, dir);
  }
}

// ── The helpers ───────────────────────────────────────────────────────────────────────────────

test("mkdirWithin replaces a link that leaves the root, keeps one that stays inside, and refuses `..`", async () => {
  const { cwd, other } = folders("cg-wc-mkdir-");
  await mkdir(cwd, { recursive: true });
  await mkdir(other, { recursive: true });
  await symlink(other, path.join(cwd, "uploads"));
  const dir = await safeFs.mkdirWithin(cwd, "uploads/thread");
  try {
    await writeFile(`${dir.path}/file.txt`, "ours");
  } finally {
    await dir.close();
  }
  assert.equal((await lstat(path.join(cwd, "uploads"))).isDirectory(), true, "the escaping link was replaced by a real directory");
  assert.equal(await readFile(path.join(cwd, "uploads", "thread", "file.txt"), "utf8"), "ours");
  assert.deepEqual(await readdir(other), [], "nothing was created in the link's target");

  await mkdir(path.join(cwd, "real-notes"));
  await symlink("real-notes", path.join(cwd, "notes"));
  await (await safeFs.mkdirWithin(cwd, "notes/deep")).close();
  assert.equal((await lstat(path.join(cwd, "notes"))).isSymbolicLink(), true, "an operator's link inside the root is kept");
  assert.equal((await stat(path.join(cwd, "real-notes", "deep"))).isDirectory(), true);

  await assert.rejects(safeFs.mkdirWithin(cwd, "../escape"), (error: any) => error.code === "EOUTSIDE");
  await assert.rejects(safeFs.writeNoFollowWithin(cwd, "/etc/x", "x"), (error: any) => error.code === "EOUTSIDE");
});

test("the write helpers create real folders through a planted link, refuse one with create:false, and replace a link at the name", async () => {
  const { cwd, other } = folders("cg-wc-write-");
  await mkdir(path.join(cwd, "a"), { recursive: true });
  await mkdir(other, { recursive: true });
  await writeFile(path.join(other, "victim.txt"), SECRET);
  const before = await snapshot(other);

  await symlink(other, path.join(cwd, "a", "b"));
  assert.equal(await safeFs.writeNoFollowWithin(cwd, "a/b/new.txt", "one"), path.join(cwd, "a", "b", "new.txt"));
  assert.equal(await readFile(path.join(cwd, "a", "b", "new.txt"), "utf8"), "one");

  await rename(path.join(cwd, "a", "b"), path.join(cwd, "a", "b-real"));
  await symlink(other, path.join(cwd, "a", "b"));
  await assert.rejects(safeFs.writeNoFollowWithin(cwd, "a/b/victim.txt", "x", { create: false }), (error: any) => error.code === "EOUTSIDE");
  await assert.rejects(safeFs.createExclusiveWithin(cwd, "a/b/excl.txt", "x", { create: false }), (error: any) => error.code === "EOUTSIDE");
  assert.equal(await safeFs.createExclusiveWithin(cwd, "a/c/excl.txt", "excl"), path.join(cwd, "a", "c", "excl.txt"));
  await assert.rejects(safeFs.createExclusiveWithin(cwd, "a/c/excl.txt", "again"), (error: any) => error.code === "EEXIST");

  await symlink(path.join(other, "victim.txt"), path.join(cwd, "a", "c", "leaf.txt"));
  await safeFs.writeNoFollowWithin(cwd, "a/c/leaf.txt", "replaced");
  assert.equal((await lstat(path.join(cwd, "a", "c", "leaf.txt"))).isFile(), true, "the link node was replaced");
  const streamed = await safeFs.writeStreamNoFollowWithin(cwd, "a/c/stream.bin", Buffer.from("streamed"), { maxBytes: 100 });
  assert.deepEqual(streamed, { bytes: 8, path: path.join(cwd, "a", "c", "stream.bin") });
  assert.equal(await snapshot(other), before, "the other folder is unchanged");
});

test("a pinned folder keeps naming the folder after its name is swapped for a link", async () => {
  const { cwd, other } = folders("cg-wc-pinned-");
  await mkdir(other, { recursive: true });
  const dir = await safeFs.mkdirWithin(cwd, "uploads/thread");
  try {
    await rename(path.join(cwd, "uploads"), path.join(cwd, "uploads-moved"));
    await symlink(other, path.join(cwd, "uploads"));
    await safeFs.writeNoFollow(`${dir.path}/late.txt`, "late");
  } finally {
    await dir.close();
  }
  assert.equal(await readFile(path.join(cwd, "uploads-moved", "thread", "late.txt"), "utf8"), "late");
  assert.deepEqual(await readdir(other), []);
});

test("openFileWithin opens only a regular file whose folders stay inside the root", async () => {
  const { cwd, other } = folders("cg-wc-openfile-");
  await mkdir(path.join(cwd, "uploads", "t"), { recursive: true });
  await mkdir(other, { recursive: true });
  await writeFile(path.join(cwd, "uploads", "t", "a.m4a"), "ours");
  await writeFile(path.join(other, "a.m4a"), SECRET);
  const handle = await safeFs.openFileWithin(cwd, "uploads/t/a.m4a");
  assert.ok(handle);
  assert.equal(await handle.readFile("utf8"), "ours");
  await handle.close();
  await symlink(path.join(other, "a.m4a"), path.join(cwd, "uploads", "t", "link.m4a"));
  assert.equal(await safeFs.openFileWithin(cwd, "uploads/t/link.m4a"), null, "a link at the name");
  assert.equal(await safeFs.openFileWithin(cwd, "uploads/t"), null, "a directory");
  await symlink(other, path.join(cwd, "uploads", "x"));
  assert.equal(await safeFs.openFileWithin(cwd, "uploads/x/a.m4a"), null, "a folder that leaves the root");
});

test("removeWithin removes only what is really beneath the root", async () => {
  const { cwd, other } = folders("cg-wc-remove-");
  await mkdir(path.join(other, "skills", "channel-memory"), { recursive: true });
  await writeFile(path.join(other, "skills", "channel-memory", "SKILL.md"), SECRET);
  await mkdir(cwd, { recursive: true });
  await symlink(other, path.join(cwd, ".claude"));
  const before = await snapshot(other);
  assert.equal(await safeFs.removeWithin(cwd, ".claude/skills/channel-memory"), false);
  assert.equal(await snapshot(other), before);

  await (await import("node:fs/promises")).unlink(path.join(cwd, ".claude"));
  await mkdir(path.join(cwd, ".claude", "skills", "channel-memory", "deep"), { recursive: true });
  await writeFile(path.join(cwd, ".claude", "skills", "channel-memory", "deep", "x.md"), "x");
  await symlink(other, path.join(cwd, ".claude", "skills", "channel-memory", "deep", "out"));
  assert.equal(await safeFs.removeWithin(cwd, ".claude/skills/channel-memory"), true);
  assert.equal(existsSync(path.join(cwd, ".claude", "skills", "channel-memory")), false);
  assert.equal(await snapshot(other), before, "a link inside the removed tree is removed as a link");
  await assert.rejects(safeFs.removeWithin(cwd, ""), (error: any) => error.code === "EOUTSIDE");
});

test("a contained write while its folder is swapped for a link never lands in the other folder", async () => {
  const { root, cwd, other } = folders("cg-wc-race-helper-");
  await mkdir(path.join(cwd, "deep"), { recursive: true });
  await mkdir(other, { recursive: true });
  await duringSwaps(root, path.join(cwd, "deep"), other, (n) => safeFs.writeNoFollowWithin(cwd, `deep/f-${n % 5}.txt`, "ours"));
  assert.deepEqual(await readdir(other), []);
});

// ── Attachments: Slack, Teams / Google Chat, the run API ──────────────────────────────────────

test("Slack attachment downloads never land in another folder while uploads/<thread> is swapped", async () => {
  const { root, cwd, other } = folders("cg-wc-slack-");
  const sub = "1700000000.000100";
  await mkdir(path.join(cwd, "uploads", sub), { recursive: true });
  await mkdir(other, { recursive: true });
  const fetchImpl = async () => new Response("attachment bytes");
  // Planted: the link is replaced as a node, the file lands in a real folder.
  await rename(path.join(cwd, "uploads", sub), path.join(cwd, "uploads", "parked"));
  await symlink(other, path.join(cwd, "uploads", sub));
  const [first] = await downloadSlackFiles([{ id: "F0", name: "a.txt", url_private_download: "https://files.slack.test/F0" }], "xoxb", { root: cwd, sub, fetchImpl });
  assert.equal(first.path, path.join(cwd, "uploads", sub, "F0-a.txt"));
  assert.equal(first.root, cwd);
  assert.equal((await lstat(path.join(cwd, "uploads", sub))).isDirectory(), true);
  await duringSwaps(root, path.join(cwd, "uploads", sub), other, (n) =>
    downloadSlackFiles([{ id: `F${n}`, name: "a.txt", url_private_download: "https://files.slack.test/F" }], "xoxb", { root: cwd, sub, fetchImpl }));
  assert.deepEqual(await readdir(other), [], "no attachment, temp file or delivery marker in the other folder");
});

test("Teams and Google Chat attachments never land in another folder while uploads/<thread> is swapped", async () => {
  const { root, other } = folders("cg-wc-platform-");
  const slug = "wc-platform";
  const cwd = workspaceFolder(slug, "msteams");
  await mkdir(path.join(cwd, "uploads", "thread-1"), { recursive: true });
  await mkdir(other, { recursive: true });
  const message = { platform: "msteams", threadKey: "thread-1", attachments: [{ name: "a.txt", download: async () => Buffer.from("bytes") }] };
  const saved = await saveInboundAttachments(message, { slug, meta: { platform: "msteams" } });
  assert.equal(saved.paths.length, 1);
  assert.ok(saved.paths[0].startsWith(path.join(cwd, "uploads", "thread-1") + path.sep));
  await duringSwaps(root, path.join(cwd, "uploads", "thread-1"), other, () => saveInboundAttachments(message, { slug, meta: { platform: "msteams" } }));
  assert.deepEqual(await readdir(other), []);
});

test("run API attachments never land in another folder while uploads/api_<job> is swapped", async () => {
  const { root, cwd, other } = folders("cg-wc-api-");
  await mkdir(path.join(cwd, "uploads", "api_job1"), { recursive: true });
  await mkdir(other, { recursive: true });
  const file = { name: "p.txt", dataBase64: Buffer.from("api bytes").toString("base64") };
  assert.equal(await saveAttachment({ cwd, jobId: "job1", file }), path.join(cwd, "uploads", "api_job1", "p.txt"));
  await duringSwaps(root, path.join(cwd, "uploads", "api_job1"), other, () => saveAttachment({ cwd, jobId: "job1", file }));
  assert.deepEqual(await readdir(other), []);
});

// ── The gateway-written skills ────────────────────────────────────────────────────────────────

test("the channel-memory skill is never written into another folder while .claude/skills is swapped", async () => {
  const { root, cwd, other } = folders("cg-wc-memskill-");
  await mkdir(path.join(cwd, ".claude", "skills"), { recursive: true });
  await mkdir(other, { recursive: true });
  await duringSwaps(root, path.join(cwd, ".claude", "skills"), other, async () => {
    await safeFs.removeWithin(cwd, ".claude/skills/channel-memory").catch(() => {});
    await applyChannelMemory(cwd, { memory: true });
  });
  assert.deepEqual(await readdir(other), []);
  await applyChannelMemory(cwd, { memory: true });
  assert.match(await readFile(path.join(cwd, ".claude", "skills", "channel-memory", "SKILL.md"), "utf8"), /channel-memory/);
});

test("turning memory off removes nothing from another folder that .claude points at", async () => {
  const { cwd, other } = folders("cg-wc-memoff-");
  // The other folder looks exactly like a conversation's .claude with our marked skill in it.
  await mkdir(path.join(other, "skills", "channel-memory"), { recursive: true });
  await writeFile(path.join(other, "skills", "channel-memory", ".gateway-memory-skill"), "");
  await writeFile(path.join(other, "skills", "channel-memory", "SKILL.md"), SECRET);
  await mkdir(cwd, { recursive: true });
  await symlink(other, path.join(cwd, ".claude"));
  const before = await snapshot(other);
  await applyChannelMemory(cwd, { memory: false });
  assert.equal(await snapshot(other), before);
  // Its own marked skill folder is still removed.
  await (await import("node:fs/promises")).unlink(path.join(cwd, ".claude"));
  await applyChannelMemory(cwd, { memory: true });
  await applyChannelMemory(cwd, { memory: false });
  assert.equal(existsSync(path.join(cwd, ".claude", "skills", "channel-memory")), false);
});

test("the gateway-usage refresh neither writes into nor prunes another folder swapped in at references/", async () => {
  const { root, cwd, other } = folders("cg-wc-guide-");
  await applyGatewayGuide(cwd);
  const refs = path.join(cwd, ".claude", "skills", "gateway-usage", "references");
  assert.equal((await lstat(refs)).isDirectory(), true);
  await mkdir(other, { recursive: true });
  await writeFile(path.join(other, "stale.md"), SECRET); // a host .md file the prune would delete
  const before = await snapshot(other);
  await duringSwaps(root, refs, other, async (n) => {
    // Remove a reference so every pass has something to write — contained, since a plain unlink
    // would itself follow the swapped link.
    const rel = ".claude/skills/gateway-usage/references";
    const name = ((await safeFs.readdirWithin(cwd, rel).catch(() => null)) ?? [])[n % 3]?.name;
    if (name) await safeFs.removeWithin(cwd, `${rel}/${name}`).catch(() => {});
    await applyGatewayGuide(cwd);
  });
  assert.equal(await snapshot(other), before, "nothing written to or pruned from the other folder");
  await applyGatewayGuide(cwd);
  assert.ok((await readdir(refs)).length > 3, "the real references folder is complete again");
});

test("legacy stub pruning removes nothing in another folder swapped in at .claude/skills", async () => {
  const { root, cwd, other } = folders("cg-wc-stubs-");
  await mkdir(path.join(cwd, ".claude", "skills", "old-stub"), { recursive: true });
  await writeFile(path.join(cwd, ".claude", "skills", "old-stub", ".gateway-library-stub"), "");
  await mkdir(path.join(other, "victim-skill"), { recursive: true });
  await writeFile(path.join(other, "victim-skill", ".gateway-library-stub"), "");
  await writeFile(path.join(other, "victim-skill", "SKILL.md"), SECRET);
  const before = await snapshot(other);
  // Planted: nothing in the target is pruned.
  await rename(path.join(cwd, ".claude", "skills"), path.join(cwd, ".claude", "skills-real"));
  await symlink(other, path.join(cwd, ".claude", "skills"));
  assert.equal(await pruneLegacyLibraryStubs(path.join(cwd, ".claude", "skills")), 0);
  await (await import("node:fs/promises")).unlink(path.join(cwd, ".claude", "skills"));
  await rename(path.join(cwd, ".claude", "skills-real"), path.join(cwd, ".claude", "skills"));
  await duringSwaps(root, path.join(cwd, ".claude", "skills"), other, () => pruneLegacyLibraryStubs(path.join(cwd, ".claude", "skills")));
  assert.equal(await snapshot(other), before);
  await pruneLegacyLibraryStubs(path.join(cwd, ".claude", "skills"));
  assert.equal(existsSync(path.join(cwd, ".claude", "skills", "old-stub")), false, "its own stub is pruned");
});

test("a host-folder skill copy is contained in the trusted root, not in the destination's own path", async () => {
  const { root, other } = folders("cg-wc-copytree-");
  const src = path.join(root, "host-skill");
  await mkdir(src, { recursive: true });
  await writeFile(path.join(src, "SKILL.md"), "# skill\n");
  const artifact = path.join(root, "artifact");
  await mkdir(artifact, { recursive: true });
  await mkdir(other, { recursive: true });
  await symlink(other, path.join(artifact, "plugin"));
  await safeFs.copyTreeContained(src, path.join(artifact, "plugin", "skills"), ["one"], { root: artifact });
  assert.deepEqual(await readdir(other), [], "the escaping `plugin` link was replaced, not built through");
  assert.equal(await readFile(path.join(artifact, "plugin", "skills", "one", "SKILL.md"), "utf8"), "# skill\n");
  await duringSwaps(root, path.join(artifact, "plugin"), other, (n) =>
    safeFs.copyTreeContained(src, path.join(artifact, "plugin", "skills"), [`s${n % 4}`], { root: artifact }));
  assert.deepEqual(await readdir(other), []);
});

// ── .git/info/exclude: the project instructions and code channels ─────────────────────────────

test("the project exclude write never lands outside while .git/info is swapped", async () => {
  const { root, cwd, other } = folders("cg-wc-gitinfo-");
  execFileSync("git", ["init", "-q", cwd]);
  await mkdir(other, { recursive: true });
  // Planted link at info: refused (as before), nothing written in its target.
  await rename(path.join(cwd, ".git", "info"), path.join(cwd, ".git", "info-real"));
  await symlink(other, path.join(cwd, ".git", "info"));
  await excludeProjectInstructionFiles(cwd);
  assert.deepEqual(await readdir(other), []);
  await (await import("node:fs/promises")).unlink(path.join(cwd, ".git", "info"));
  await rename(path.join(cwd, ".git", "info-real"), path.join(cwd, ".git", "info"));
  await duringSwaps(root, path.join(cwd, ".git", "info"), other, async () => {
    // Reset through the contained writer (a plain write would itself follow the swapped link).
    await safeFs.writeNoFollowWithin(cwd, ".git/info/exclude", "", { create: false }).catch(() => {});
    await excludeProjectInstructionFiles(cwd);
  });
  assert.deepEqual(await readdir(other), []);
  await excludeProjectInstructionFiles(cwd);
  assert.match(await readFile(path.join(cwd, ".git", "info", "exclude"), "utf8"), /^\/CLAUDE\.md$/m);
});

const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });

test("a code channel's .worktrees/ line never goes through a link or into a git directory outside the folder", async () => {
  const { root, cwd, other } = folders("cg-wc-codechan-");
  await mkdir(cwd, { recursive: true });
  gitIn(cwd, "init", "-q");
  await writeFile(path.join(cwd, "README.md"), "x\n");
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-q", "-m", "init");
  await mkdir(other, { recursive: true });
  const hostFile = path.join(other, "rc-file");
  await writeFile(hostFile, SECRET);
  await (await import("node:fs/promises")).rm(path.join(cwd, ".git", "info", "exclude"), { force: true });
  await symlink(hostFile, path.join(cwd, ".git", "info", "exclude"));
  const made = await prepareCodeChannelWorktree({ root: cwd, slug: "task" });
  assert.equal(made.ok, true, made.error);
  assert.equal(await readFile(hostFile, "utf8"), SECRET, "the link's target is untouched");
  assert.equal((await lstat(path.join(cwd, ".git", "info", "exclude"))).isFile(), true);
  assert.match(await readFile(path.join(cwd, ".git", "info", "exclude"), "utf8"), /^\.worktrees\/$/m);

  // A `.git` file naming a git directory outside the folder: no line is written there.
  const outsideRepo = path.join(root, "outside-repo");
  await mkdir(outsideRepo);
  gitIn(outsideRepo, "init", "-q");
  await writeFile(path.join(outsideRepo, "f"), "x\n");
  gitIn(outsideRepo, "add", "-A");
  gitIn(outsideRepo, "commit", "-q", "-m", "init");
  const linked = path.join(root, "linked");
  await mkdir(linked);
  await writeFile(path.join(linked, ".git"), `gitdir: ${path.join(outsideRepo, ".git")}\n`);
  const excludeBefore = readFileSync(path.join(outsideRepo, ".git", "info", "exclude"), "utf8");
  await prepareCodeChannelWorktree({ root: linked, slug: "elsewhere" });
  assert.equal(readFileSync(path.join(outsideRepo, ".git", "info", "exclude"), "utf8"), excludeBefore);
});

// ── Stale per-run credential files in the artifact dir ────────────────────────────────────────

test("the stale credential sweep deletes nothing in another folder swapped in at run/", async () => {
  const { root, other } = folders("cg-wc-stale-");
  const artifact = path.join(root, "artifact");
  await mkdir(path.join(artifact, "run"), { recursive: true });
  await mkdir(other, { recursive: true });
  const old = new Date(Date.now() - 24 * 3600 * 1000);
  for (let i = 0; i < 20; i++) {
    await writeFile(path.join(other, `cg-mcp-${i}.json`), SECRET);
    await utimes(path.join(other, `cg-mcp-${i}.json`), old, old);
  }
  const before = await snapshot(other);
  await duringSwaps(root, path.join(artifact, "run"), other, async () => { sweepStaleRunCredentialFiles(artifact); });
  assert.equal(await snapshot(other), before);
  await writeFile(path.join(artifact, "run", "cg-mcp-own.json"), "{}");
  await utimes(path.join(artifact, "run", "cg-mcp-own.json"), old, old);
  assert.equal(sweepStaleRunCredentialFiles(artifact), 1, "its own stale file is still swept");
});

// ── The browser file editor and the explorer's folder creation ────────────────────────────────

test("a browser edit saved while its folder is swapped for a link never writes, renames or chmods outside", async () => {
  const { root, cwd, other } = folders("cg-wc-editor-");
  await mkdir(path.join(cwd, "docs"), { recursive: true });
  await writeFile(path.join(cwd, "docs", "note.txt"), "start\n");
  await chmod(path.join(cwd, "docs", "note.txt"), 0o640);
  await mkdir(other, { recursive: true });
  await writeFile(path.join(other, "note.txt"), SECRET);
  await chmod(path.join(other, "note.txt"), 0o600);
  const before = await snapshot(other);
  await duringSwaps(root, path.join(cwd, "docs"), other, async (n) => {
    const current = await channelFiles.readEditableFile(cwd, "docs/note.txt");
    await channelFiles.writeEditableFile(cwd, "docs/note.txt", current.hash, `edit ${n}\n`);
  });
  assert.equal(await snapshot(other), before);
  const current = await channelFiles.readEditableFile(cwd, "docs/note.txt");
  const saved = await channelFiles.writeEditableFile(cwd, "docs/note.txt", current.hash, "final\n");
  assert.equal(await readFile(path.join(cwd, "docs", "note.txt"), "utf8"), "final\n");
  assert.equal(statSync(path.join(cwd, "docs", "note.txt")).mode & 0o777, 0o640, "the file keeps its mode");
  assert.equal(saved.stat.isFile(), true);
});

test("explorer folder creation while the parent is swapped for a link creates nothing outside", async () => {
  const { root, cwd, other } = folders("cg-wc-mkfolder-");
  await mkdir(path.join(cwd, "docs"), { recursive: true });
  await mkdir(other, { recursive: true });
  await duringSwaps(root, path.join(cwd, "docs"), other, (n) => channelFiles.createVisibleDirectory(cwd, "docs", `new-${n}`));
  assert.deepEqual(await readdir(other), []);
  const created = await channelFiles.createVisibleDirectory(cwd, "docs", "kept");
  assert.equal(created.stat.isDirectory(), true);
  const upload = await channelFiles.saveBrowserUploadedFile(cwd, "docs", "nested/deeper/u.txt", Buffer.from("u"));
  assert.equal(await readFile(path.join(cwd, "docs", "nested", "deeper", "u.txt"), "utf8"), "u");
  assert.equal(upload.name, "u.txt");
});

// ── Processed uploads ─────────────────────────────────────────────────────────────────────────

test("removing processed uploads deletes nothing in another folder swapped in at uploads/<thread>", async () => {
  const { root, cwd, other } = folders("cg-wc-rmupload-");
  const thread = path.join(cwd, "uploads", "t1");
  await mkdir(thread, { recursive: true });
  await mkdir(other, { recursive: true });
  for (let i = 0; i < 400; i++) {
    await writeFile(path.join(thread, `a-${i}.m4a`), "ours");
    await writeFile(path.join(other, `a-${i}.m4a`), SECRET);
  }
  const before = await snapshot(other);
  await duringSwaps(root, thread, other, (n) => safeFs.removeRegularFileWithin(path.join(cwd, "uploads"), path.join(thread, `a-${n % 400}.m4a`)));
  assert.equal(await snapshot(other), before);
});

// ── Local transcription ───────────────────────────────────────────────────────────────────────

// A runner that stands in for ffmpeg + whisper and records the bytes ffmpeg would have read: the
// descriptor the daemon handed it (fd 3, seen in this process as `inputFd`), or a path.
function recordingRunner(seen: string[], scratchDirs: string[]) {
  return async (command: string, args: string[], options: any) => {
    if (command === "ffmpeg") {
      const input = args[args.indexOf("-i") + 1];
      const file = input === "/proc/self/fd/3" ? `/proc/self/fd/${options.inputFd}` : input;
      seen.push(readFileSync(file, "utf8"));
      scratchDirs.push(options.cwd);
      await writeFile(args.at(-1) as string, "wav");
      return { stdout: "", stderr: "[Parsed_volumedetect_0 @ 0x1] max_volume: -12.0 dB" };
    }
    return { stdout: "spoken words", stderr: "" };
  };
}

test("transcription reads the upload the daemon opened, never another folder's file, and keeps its scratch out of the work folder", async () => {
  const { root, cwd, other } = folders("cg-wc-whisper-");
  const thread = path.join(cwd, "uploads", "t1");
  await mkdir(thread, { recursive: true });
  await mkdir(other, { recursive: true });
  await writeFile(path.join(thread, "1-voice.m4a"), "our audio");
  await writeFile(path.join(other, "1-voice.m4a"), SECRET);
  const seen: string[] = [];
  const scratchDirs: string[] = [];
  const options = { runner: recordingRunner(seen, scratchDirs), ffmpegPath: "ffmpeg", cliPath: "whisper", modelPath: "model", root: cwd };
  const ok = await transcribeAudioFiles([{ name: "1-voice.m4a", path: path.join(thread, "1-voice.m4a") }], options);
  assert.equal(ok.transcripts[0]?.text, "spoken words");
  assert.deepEqual(seen, ["our audio"]);
  assert.ok(scratchDirs.every((dir) => dir.startsWith(runTmpDir() + path.sep)), `scratch beside the upload: ${scratchDirs}`);
  assert.deepEqual(await readdir(thread), ["1-voice.m4a"], "no scratch folder beside the upload");

  // Planted: uploads/t1 is a link to the other folder → refused, nothing of the other folder read.
  await rename(thread, `${thread}-real`);
  await symlink(other, thread);
  const refused = await transcribeAudioFiles([{ name: "1-voice.m4a", path: path.join(thread, "1-voice.m4a") }], options);
  assert.equal(refused.transcripts.length, 0);
  assert.match(refused.failed[0].reason, /no longer available/);
  await (await import("node:fs/promises")).unlink(thread);
  await rename(`${thread}-real`, thread);

  await duringSwaps(root, thread, other, () => transcribeAudioFiles([{ name: "1-voice.m4a", path: path.join(thread, "1-voice.m4a") }], options));
  assert.ok(seen.length > 1, "the race ran transcriptions");
  assert.ok(!seen.some((body) => body.includes(SECRET)), "another folder's audio was transcribed");
  assert.deepEqual(await readdir(other), ["1-voice.m4a"]);
});

test("a clip over the per-file cap is refused before any tool runs", async () => {
  const { cwd } = folders("cg-wc-whisper-cap-");
  await mkdir(path.join(cwd, "uploads", "t"), { recursive: true });
  await writeFile(path.join(cwd, "uploads", "t", "big.m4a"), "x".repeat(64));
  const seen: string[] = [];
  const result = await transcribeAudioFiles([{ name: "big.m4a", path: path.join(cwd, "uploads", "t", "big.m4a") }],
    { runner: recordingRunner(seen, []), ffmpegPath: "ffmpeg", cliPath: "whisper", modelPath: "model", root: cwd, maxBytes: 16 });
  assert.equal(result.transcripts.length, 0);
  assert.match(result.failed[0].reason, /limit|larger|exceeds/i);
  assert.deepEqual(seen, []);
});

// ── Workspace read tools (registered for no shipped harness) ──────────────────────────────────

test("workspace_read and workspace_search never return another folder's file while a folder is swapped", async () => {
  const { root, other } = folders("cg-wc-wsread-");
  const slug = "wc-workspace-read";
  const cwd = workspaceFolder(slug, "slack");
  await mkdir(path.join(cwd, "docs"), { recursive: true });
  await writeFile(path.join(cwd, "docs", "guide.txt"), "our needle\n");
  await mkdir(other, { recursive: true });
  await writeFile(path.join(other, "guide.txt"), `${SECRET} needle\n`);
  const tools = new Map<string, any>();
  registerWorkspaceRead({ registerTool: (name: string, _def: unknown, handler: any) => tools.set(name, handler) }, { slug, text: (value: string) => value, loadMeta: async () => ({}) });
  assert.equal(await tools.get("workspace_read")({ path: "docs/guide.txt" }), "our needle\n");
  const leaks: string[] = [];
  await duringSwaps(root, path.join(cwd, "docs"), other, async (n) => {
    const body = await tools.get("workspace_read")({ path: "docs/guide.txt" });
    if (String(body).includes(SECRET)) leaks.push(`read ${n}`);
    if (n % 5 === 0) {
      const found = await tools.get("workspace_search")({ query: "needle" });
      if (String(found).includes(SECRET)) leaks.push(`search ${n}`);
    }
  });
  assert.deepEqual(leaks, []);
  assert.match(await tools.get("workspace_search")({ query: "needle" }), /docs\/guide\.txt:1:our needle/);
});

// ── Errors never name a descriptor path ───────────────────────────────────────────────────────

const FD_TEXT = /\/proc\/self\/fd\//;
const namesDescriptor = (error: any) => [error?.message, error?.path, error?.dest, error?.stack].some((text) => typeof text === "string" && FD_TEXT.test(text));

test("a folder moved while a read or write is in flight reads as absent and no error names /proc/self/fd", async () => {
  const { root, cwd, other } = folders("cg-wc-fderr-");
  await mkdir(path.join(cwd, "memory"), { recursive: true });
  await writeFile(path.join(cwd, "memory", "keep.md"), "keep\n");
  await mkdir(other, { recursive: true });
  await writeFile(path.join(other, "keep.md"), SECRET);
  const surfaced: string[] = [];
  const leaks: string[] = [];
  const record = (what: string) => (error: any) => { if (namesDescriptor(error)) surfaced.push(`${what}: ${error.message}`); };
  await duringSwaps(root, path.join(cwd, "memory"), other, async (n) => {
    const body = await safeFs.readNoFollowWithin(cwd, "memory/keep.md").catch((error: any) => { surfaced.push(`read threw: ${error.message}`); return null; });
    if (body?.includes(SECRET)) leaks.push(`read ${n}`);
    const listing = await safeFs.readdirWithin(cwd, "memory").catch((error: any) => { surfaced.push(`list threw: ${error.message}`); return null; });
    if (listing === undefined) leaks.push("list");
    const handle = await safeFs.openFileWithin(cwd, "memory/keep.md").catch((error: any) => { surfaced.push(`open threw: ${error.message}`); return null; });
    if (handle) { if ((await handle.readFile("utf8")).includes(SECRET)) leaks.push(`open ${n}`); await handle.close(); }
    await safeFs.writeNoFollowWithin(cwd, `memory/w-${n % 3}.md`, "w", { create: false }).catch(record("write"));
    await safeFs.createExclusiveWithin(cwd, `memory/x-${n}.md`, "x", { create: false }).catch(record("create"));
    await safeFs.removeWithin(cwd, `memory/x-${n}.md`).catch(record("remove"));
    await safeFs.mkdirWithin(cwd, "memory/sub").then((dir: any) => dir.close()).catch(record("mkdir"));
  });
  assert.deepEqual(leaks, []);
  assert.deepEqual(surfaced, [], "a read threw, or an error named the descriptor path");
  assert.deepEqual((await readdir(other)).sort(), ["keep.md"]);
});

test("a real failure inside a pinned folder is reported under the caller's path, not the descriptor's", async (t) => {
  if (process.getuid?.() === 0) return; // root writes into a mode-0500 folder
  const { cwd } = folders("cg-wc-fderr-eacces-");
  await mkdir(path.join(cwd, "locked"), { recursive: true });
  await chmod(path.join(cwd, "locked"), 0o500);
  t.after(() => chmod(path.join(cwd, "locked"), 0o700).catch(() => {}));
  for (const attempt of [
    () => safeFs.writeNoFollowWithin(cwd, "locked/a.txt", "a"),
    () => safeFs.writeStreamNoFollowWithin(cwd, "locked/b.txt", Buffer.from("b")),
    () => safeFs.createExclusiveWithin(cwd, "locked/c.txt", "c"),
    () => safeFs.mkdirWithin(cwd, "locked/sub"),
    () => channelFiles.createVisibleDirectory(cwd, "locked", "sub"),
  ]) {
    await assert.rejects(attempt(), (error: any) => {
      assert.equal(error.code, "EACCES");
      assert.equal(namesDescriptor(error), false, error.stack);
      assert.ok(String(error.message).includes(path.join(cwd, "locked")), error.message);
      return true;
    });
  }
  // A pinned folder handed back in as the root: the error names the relative path only.
  const pinned = await safeFs.mkdirWithin(cwd, "locked");
  try {
    await assert.rejects(safeFs.writeNoFollowWithin(pinned.path, "d.txt", "d"), (error: any) => !namesDescriptor(error) && /d\.txt/.test(error.message));
  } finally {
    await pinned.close();
  }
});
