// An admin-saved page of the chat operating manual records the shipped page it was based on, and a
// page the shipped manual has moved past is flagged (src/gateway/guide-overrides.ts, wired in
// src/gateway/guide.js, the `gateway_guide` tool and the startup log):
//   - the first save records today's shipped page as its base; saving over an override keeps its
//     base; `keep` re-bases it on today's shipped page; reset forgets it;
//   - states: current, stale (the shipped page changed since the base), redundant (the same bytes
//     as the shipped page), new-page (nothing shipped under that name: never stale), unknown;
//   - an override saved before records existed is inferred once from git: an exact earlier shipped
//     version (identicalTo) or the version committed last before the override was written; without
//     git, the files' modification times decide between stale and unknown and nothing is recorded;
//   - the record and its copies are dot names: never listed, never materialized into a channel;
//   - `compare` shows a clipped unified diff; the boot logger prints one line per flagged page and
//     never throws;
//   - the tool: everyone sees the flags and may compare, `keep` is an admin's (refused for members
//     before any card), and the gate's frozen rows stay byte-identical with the two new actions'
//     rows appended.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MEMBER, seedToolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";
import { decisionKey, decisionNow, readGateBase } from "./fixtures/gate-decision-matrix.ts";

ensureTestEnv();
const overrides = await import("../src/gateway/guide-overrides.ts");
const { unifiedLineDiff } = await import("../src/gateway/line-diff.ts");
const guide = await import("../src/gateway/guide.js");
type Dirs = Parameters<typeof overrides.guideOverrideStatus>[0];

const PAGE = "references/page.md";
const V1 = "# Page\n\nUse `old_tool`.\n";
const V2 = "# Page\n\nUse `new_tool`.\n\nA second paragraph.\n";
const V3 = "# Page\n\nUse `new_tool`.\n\nA second paragraph.\n\nA third.\n";

// A git checkout holding the shipped guide at <root>/guide, with one commit per version of PAGE.
function gitRepo() {
  const root = tempDir("cg-guide-repo-");
  const run = (args: string[], env: Record<string, string> = {}) => execFileSync("git", args, { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  run(["init", "-q"]);
  const commit = (content: string, date: string) => {
    mkdirSync(path.join(root, "guide", "references"), { recursive: true });
    writeFileSync(path.join(root, "guide", PAGE), content);
    run(["add", "."]);
    run(["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", `page ${date}`],
      { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
    return run(["rev-parse", "HEAD"]);
  };
  return { root, defaultDir: path.join(root, "guide"), commit };
}

function dirsFor(defaultDir: string, git: Dirs["git"]): Dirs {
  return { defaultDir, overrideDir: tempDir("cg-guide-ovr-"), git };
}

function writeOverride(dirs: Dirs, rel: string, content: string, mtime?: Date) {
  const file = path.join(dirs.overrideDir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (mtime) utimesSync(file, mtime, mtime);
}

// What an admin's save does (src/gateway/guide.js updateGatewayGuide), on these directories.
async function save(dirs: Dirs, rel: string, content: string) {
  const { existed } = await overrides.beforeOverrideWrite(dirs, rel);
  writeOverride(dirs, rel, content);
  if (!existed) await overrides.recordShippedBase(dirs, rel, "recorded", "U_ADMIN");
}

const record = (dirs: Dirs) => JSON.parse(readFileSync(path.join(dirs.overrideDir, ".base.json"), "utf8"));
const one = async (dirs: Dirs, rel = PAGE) => (await overrides.overrideStatusOf(dirs, rel))!;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

test("the first save records today's shipped page; a shipped change makes it stale; a later save keeps the base; keep makes it current; reset forgets it", async () => {
  const repo = gitRepo();
  repo.commit(V1, "2026-01-01T10:00:00Z");
  const c2 = repo.commit(V2, "2026-02-01T10:00:00Z");
  const dirs = dirsFor(repo.defaultDir, overrides.gitAt(repo.root));

  await save(dirs, PAGE, "# Page\n\nOur own text.\n");
  let entry = await one(dirs);
  assert.equal(entry.state, "current");
  assert.deepEqual([entry.base?.source, entry.base?.commit, entry.base?.sha256, entry.base?.by], ["recorded", c2, sha(V2), "U_ADMIN"]);
  assert.equal(entry.shippedCommit, c2);
  assert.equal(readFileSync(path.join(dirs.overrideDir, ".base", PAGE), "utf8"), V2, "a copy of the shipped bytes the base names");
  assert.equal(statSync(path.join(dirs.overrideDir, ".base.json")).mode & 0o777, 0o600);
  assert.equal(statSync(path.join(dirs.overrideDir, ".base", PAGE)).mode & 0o777, 0o600);

  // The shipped page changes.
  const c3 = repo.commit(V3, "2026-03-01T10:00:00Z");
  entry = await one(dirs);
  assert.equal(entry.state, "stale");
  assert.equal(entry.shippedChangedAt?.slice(0, 10), "2026-03-01");
  assert.equal(entry.identicalTo, undefined);

  // Editing the stale override keeps its base: it is still older than the shipped page.
  await save(dirs, PAGE, "# Page\n\nOur own text, edited.\n");
  entry = await one(dirs);
  assert.equal(entry.state, "stale");
  assert.equal(entry.base?.sha256, sha(V2));
  assert.equal(entry.base?.source, "recorded");

  // Keep: reviewed against today's shipped page.
  const kept = await overrides.recordShippedBase(dirs, PAGE, "kept", "U_ADMIN");
  assert.deepEqual([kept?.source, kept?.commit], ["kept", c3]);
  entry = await one(dirs);
  assert.equal(entry.state, "current");
  assert.equal(readFileSync(path.join(dirs.overrideDir, ".base", PAGE), "utf8"), V3);

  // Reset forgets the record and the copy.
  rmSync(path.join(dirs.overrideDir, PAGE));
  await overrides.forgetOverrideBase(dirs, PAGE);
  assert.deepEqual(record(dirs).files, {});
  assert.equal(existsSync(path.join(dirs.overrideDir, ".base", PAGE)), false);
  assert.equal(await overrides.overrideStatusOf(dirs, PAGE), null, "not overridden any more");
});

test("an override with the shipped page's bytes is redundant; one with no shipped counterpart is a new page and never stale", async () => {
  const repo = gitRepo();
  repo.commit(V1, "2026-01-01T10:00:00Z");
  const dirs = dirsFor(repo.defaultDir, overrides.gitAt(repo.root));
  await save(dirs, PAGE, V1);
  assert.equal((await one(dirs)).state, "redundant");
  await save(dirs, "references/ours.md", "# Ours\n");
  repo.commit(V2, "2026-02-01T10:00:00Z");
  const status = await overrides.guideOverrideStatus(dirs, [PAGE, "references/ours.md"]);
  assert.deepEqual(status.map((entry) => [entry.file, entry.state]), [[PAGE, "stale"], ["references/ours.md", "new-page"]]);
  assert.equal(status[1].base, null);
});

test("an override saved before records existed is inferred once from git: an exact older version, else the version before it was written", async () => {
  const repo = gitRepo();
  const c1 = repo.commit(V1, "2026-01-01T10:00:00Z");
  repo.commit(V2, "2026-02-01T10:00:00Z");
  repo.commit(V3, "2026-03-01T10:00:00Z");

  // Identical to the first shipped version, saved long after it.
  const exact = dirsFor(repo.defaultDir, overrides.gitAt(repo.root));
  writeOverride(exact, PAGE, V1, new Date("2026-03-15T00:00:00Z"));
  let entry = await one(exact);
  assert.equal(entry.state, "stale");
  assert.deepEqual(entry.identicalTo, { commit: c1, date: entry.identicalTo?.date });
  assert.equal(entry.identicalTo?.date?.slice(0, 10), "2026-01-01");
  assert.deepEqual([record(exact).files[PAGE].source, record(exact).files[PAGE].commit, record(exact).files[PAGE].identical], ["inferred", c1, true]);
  // Persisted once: a later read uses the record, even with git gone.
  entry = await one({ ...exact, git: null });
  assert.equal(entry.state, "stale");
  assert.equal(entry.identicalTo?.commit, c1);

  // Edited text saved between the first and second version: based on the first.
  const dated = dirsFor(repo.defaultDir, overrides.gitAt(repo.root));
  writeOverride(dated, PAGE, "# Page\n\nOur text.\n", new Date("2026-01-15T00:00:00Z"));
  entry = await one(dated);
  assert.equal(entry.state, "stale");
  assert.equal(entry.identicalTo, undefined);
  assert.deepEqual([entry.base?.source, entry.base?.commit, entry.base?.sha256], ["inferred", c1, sha(V1)]);
  assert.equal(readFileSync(path.join(dated.overrideDir, ".base", PAGE), "utf8"), V1);

  // A save over a legacy override infers before it writes (the modification time is the evidence).
  const legacy = dirsFor(repo.defaultDir, overrides.gitAt(repo.root));
  writeOverride(legacy, PAGE, "# Page\n\nLegacy.\n", new Date("2026-02-15T00:00:00Z"));
  await save(legacy, PAGE, "# Page\n\nLegacy, edited today.\n");
  entry = await one(legacy);
  assert.equal(entry.state, "stale", "still based on the February version");
  assert.equal(entry.base?.sha256, sha(V2));
});

test("an admin's save over an override inferred identical to an older version keeps the base but is no longer called identical", async () => {
  const repo = gitRepo();
  const c1 = repo.commit(V1, "2026-01-01T10:00:00Z");
  repo.commit(V2, "2026-02-01T10:00:00Z");
  const dirs = dirsFor(repo.defaultDir, overrides.gitAt(repo.root));
  writeOverride(dirs, PAGE, V1, new Date("2026-03-01T00:00:00Z"));
  assert.equal((await one(dirs)).identicalTo?.commit, c1);

  await save(dirs, PAGE, "# Page\n\nTotally rewritten by an admin.\n");
  const entry = await one(dirs);
  assert.equal(entry.state, "stale", "still based on the first shipped version");
  assert.deepEqual([entry.base?.source, entry.base?.commit, entry.base?.sha256, entry.base?.identical], ["inferred", c1, sha(V1), true], "the base is kept");
  assert.equal(entry.identicalTo, undefined);
  assert.match(overrides.overrideFlag(entry), /OLDER than the shipped page \(shipped page changed 2026-02-01\)$/);
  assert.doesNotMatch(overrides.overrideFlag(entry), /identical/);
  assert.match(overrides.overrideLogLine(entry), / is older than the shipped page and hides later shipped changes \(last 2026-02-01\)\./);
  assert.doesNotMatch(overrides.overrideLogLine(entry), /identical/);

  // Saving the old version's bytes again makes it identical to that version once more.
  await save(dirs, PAGE, V1);
  assert.equal((await one(dirs)).identicalTo?.commit, c1);
});

test("without git, modification times decide: a shipped page newer than the override is stale, else unknown; nothing is recorded", async () => {
  const defaultDir = tempDir("cg-guide-default-");
  mkdirSync(path.join(defaultDir, "references"), { recursive: true });
  writeFileSync(path.join(defaultDir, PAGE), V2);
  utimesSync(path.join(defaultDir, PAGE), new Date("2026-02-01T00:00:00Z"), new Date("2026-02-01T00:00:00Z"));
  const dirs = dirsFor(defaultDir, null);
  writeOverride(dirs, PAGE, "# Old\n", new Date("2026-01-01T00:00:00Z"));
  let entry = await one(dirs);
  assert.deepEqual([entry.state, entry.base, entry.shippedChangedAt?.slice(0, 10)], ["stale", null, "2026-02-01"]);
  writeOverride(dirs, PAGE, "# Newer\n", new Date("2026-03-01T00:00:00Z"));
  entry = await one(dirs);
  assert.equal(entry.state, "unknown");
  assert.equal(existsSync(path.join(dirs.overrideDir, ".base.json")), false);

  // A git that throws on every call is the same as none.
  const broken = { root: defaultDir, run: () => { throw new Error("git exploded"); } } as unknown as Dirs["git"];
  assert.equal((await one({ ...dirs, git: broken })).state, "unknown");

  // A save over a stale page says it was stale (the write's new modification time alone would make it unknown).
  writeOverride(dirs, PAGE, "# Old\n", new Date("2026-01-01T00:00:00Z"));
  assert.deepEqual(await overrides.beforeOverrideWrite(dirs, PAGE), { existed: true, wasStale: true });
  writeOverride(dirs, PAGE, "# Old, edited\n");
  assert.equal((await one(dirs)).state, "unknown");
  assert.deepEqual(await overrides.beforeOverrideWrite(dirs, PAGE), { existed: true, wasStale: false });
  assert.deepEqual(await overrides.beforeOverrideWrite(dirs, "references/none.md"), { existed: false, wasStale: false });
});

test("the line diff: unified hunks with 3 lines of context, identical texts, and output clipped at a hunk with the rest counted", () => {
  const a = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const b = a.replace("line 5\n", "line five\n").replace("line 30\n", "").replace("line 40\n", "line 40\nline 41\n");
  const diff = unifiedLineDiff(a, b, { fromLabel: "saved", toLabel: "shipped" });
  assert.equal(diff.hunks, 3);
  assert.equal(diff.omittedHunks, 0);
  assert.equal(diff.text.split("\n").slice(0, 11).join("\n"), [
    "--- saved", "+++ shipped", "@@ -2,7 +2,7 @@", " line 2", " line 3", " line 4", "-line 5", "+line five", " line 6", " line 7", " line 8",
  ].join("\n"));
  assert.match(diff.text, /@@ -27,7 \+27,6 @@\n line 27\n line 28\n line 29\n-line 30\n line 31/);
  assert.match(diff.text, /@@ -38,3 \+37,4 @@\n line 38\n line 39\n line 40\n\+line 41\n$/);
  assert.deepEqual(unifiedLineDiff(a, a), { text: "", identical: true, hunks: 0, omittedHunks: 0, inputClipped: false });
  assert.match(unifiedLineDiff("", "one\n").text, /@@ -0,0 \+1,1 @@\n\+one\n$/);

  const many = Array.from({ length: 400 }, (_, i) => `row ${i}`).join("\n");
  const changed = many.split("\n").map((line, i) => (i % 10 === 0 ? `${line} changed` : line)).join("\n");
  const clipped = unifiedLineDiff(many, changed, { maxChars: 1000 });
  assert.ok(clipped.text.length < 1200, `clipped (${clipped.text.length})`);
  assert.ok(clipped.omittedHunks > 0 && clipped.omittedHunks < clipped.hunks);
  assert.match(clipped.text, new RegExp(`… ${clipped.omittedHunks} more changes not shown \\(the diff is clipped at 1000 characters\\)\\.\\n$`));

  // A completely different long text stays bounded (the whole-middle fallback).
  const left = Array.from({ length: 5200 }, (_, i) => `l${i}`).join("\n");
  const right = Array.from({ length: 5200 }, (_, i) => `r${i}`).join("\n");
  const big = unifiedLineDiff(left, right);
  assert.equal(big.inputClipped, true);
  assert.ok(big.text.length <= 12_200);
});

test("compare: the saved page against shipped, or what shipped changed since the base; refused in words when it cannot be shown", async () => {
  const repo = gitRepo();
  repo.commit(V1, "2026-01-01T10:00:00Z");
  const dirs = dirsFor(repo.defaultDir, overrides.gitAt(repo.root));
  await save(dirs, PAGE, "# Page\n\nUse `old_tool`, our way.\n");
  repo.commit(V2, "2026-02-01T10:00:00Z");

  const shipped = await overrides.compareGuideOverride(dirs, PAGE);
  assert.ok(shipped.ok);
  assert.match(shipped.diff, /^--- references\/page\.md \(admin-saved, \d{4}-\d\d-\d\d\)\n\+\+\+ references\/page\.md \(shipped, last changed 2026-02-01\)\n/);
  assert.match(shipped.diff, /\n-Use `old_tool`, our way\.\n\+Use `new_tool`\.\n/);
  const since = await overrides.compareGuideOverride(dirs, PAGE, "base");
  assert.ok(since.ok);
  assert.match(since.diff, /\(the shipped version the saved page is based on, [0-9a-f]{8} of 2026-01-01\)/);
  assert.match(since.diff, /\n-Use `old_tool`\.\n\+Use `new_tool`\.\n\+\n\+A second paragraph\.\n/);

  const noBase = dirsFor(repo.defaultDir, null);
  writeOverride(noBase, PAGE, "# Mine\n");
  const refused = await overrides.compareGuideOverride(noBase, PAGE, "base");
  assert.equal(refused.ok, false);
  assert.match((refused as { reason: string }).reason, /^It is not known which shipped version `references\/page\.md` was based on/);
  assert.match(((await overrides.compareGuideOverride(noBase, "references/none.md")) as { reason: string }).reason, /is not customized/);
  writeOverride(noBase, "references/ours.md", "# Ours\n");
  assert.match(((await overrides.compareGuideOverride(noBase, "references/ours.md")) as { reason: string }).reason, /no shipped page has that name/);
});

test("the boot logger prints one line per flagged page, nothing for current ones, and never throws", async () => {
  const repo = gitRepo();
  repo.commit(V1, "2026-01-01T10:00:00Z");
  const dirs = dirsFor(repo.defaultDir, overrides.gitAt(repo.root));
  await save(dirs, PAGE, "# Mine\n");
  const lines: string[] = [];
  assert.equal(await overrides.logGuideOverrideStatus(dirs, async () => [PAGE], (line) => lines.push(line)), 0);
  assert.equal(lines.length, 0, "every override is current: nothing is printed");

  repo.commit(V2, "2026-02-01T10:00:00Z");
  writeOverride(dirs, "references/same.md", "x\n");
  writeFileSync(path.join(repo.defaultDir, "references/same.md"), "x\n");
  assert.equal(await overrides.logGuideOverrideStatus(dirs, async () => [PAGE, "references/same.md"], (line) => lines.push(line)), 2);
  assert.match(lines[0], /^\[guide\] references\/page\.md: admin-saved page \(\d{4}-\d\d-\d\d\) is older than the shipped page and hides later shipped changes \(last 2026-02-01\)\. Compare: gateway_guide compare; restore: gateway_guide reset; keep as reviewed: gateway_guide keep\.$/);
  assert.match(lines[1], /^\[guide\] references\/same\.md: admin-saved page \(.+\) is the same as the shipped page/);

  // An identical older version is named as such.
  const exact = dirsFor(repo.defaultDir, overrides.gitAt(repo.root));
  writeOverride(exact, PAGE, V1, new Date("2026-03-01T00:00:00Z"));
  const exactLines: string[] = [];
  await overrides.logGuideOverrideStatus(exact, async () => [PAGE], (line) => exactLines.push(line));
  assert.match(exactLines[0], /admin-saved page \(2026-03-01\) is identical to an older shipped version and hides later shipped changes \(last 2026-02-01\)\./);

  // A git that throws, a lister that throws, a logger that throws: the promise still resolves.
  const throwing = { root: repo.root, run: () => { throw new Error("git exploded"); } } as unknown as Dirs["git"];
  const fresh = dirsFor(repo.defaultDir, throwing);
  writeOverride(fresh, PAGE, "# Mine\n", new Date("2020-01-01T00:00:00Z"));
  const freshLines: string[] = [];
  assert.equal(await overrides.logGuideOverrideStatus(fresh, async () => [PAGE], (line) => freshLines.push(line)), 1);
  assert.match(freshLines[0], /is older than the shipped page/);
  const failed: string[] = [];
  assert.equal(await overrides.logGuideOverrideStatus(fresh, async () => { throw new Error("no listing"); }, (line) => failed.push(line)), 0);
  assert.deepEqual(failed, ["[guide] could not check the admin-saved manual pages: no listing"]);
  assert.equal(await overrides.logGuideOverrideStatus(fresh, async () => [PAGE], () => { throw new Error("logger broke"); }), 0);
});

// ── src/gateway/guide.js and the gateway_guide tool, on the real shipped guide ────────────────

const REAL = "references/reminders.md";
const ovr = () => guide.overrideGuideDir();
// readGatewayGuide's two shapes (a file, or the list), as the tests read them.
const readPage = async (file: string) => (await guide.readGatewayGuide({ file })) as unknown as { status: { state: string } | null };
const readList = async () => (await guide.readGatewayGuide({})) as unknown as { files: { file: string }[]; status: { file: string; state: string }[] };
const shippedReal = () => readFileSync(path.join(guide.defaultGuideDir(), REAL), "utf8");

// Plant an admin-saved page whose recorded base is not today's shipped page: stale.
function plantStale(file = REAL) {
  mkdirSync(path.join(ovr(), path.dirname(file)), { recursive: true });
  writeFileSync(path.join(ovr(), file), "# Reminders\n\nAn old admin-saved page.\n");
  mkdirSync(path.join(ovr(), ".base", path.dirname(file)), { recursive: true });
  writeFileSync(path.join(ovr(), ".base", file), "# Reminders\n\nThe old shipped page.\n");
  writeFileSync(path.join(ovr(), ".base.json"), JSON.stringify({ version: 1, files: { [file]: { sha256: sha("# Reminders\n\nThe old shipped page.\n"), commit: "0".repeat(40), committedAt: "2026-01-01T00:00:00Z", at: "2026-01-02T00:00:00Z", source: "recorded" } } }));
}

test("guide.js: a save records the base, the record never reaches a channel, read reports the status, reset forgets it", async () => {
  try {
    const saved = await guide.updateGatewayGuide({ file: REAL, content: "# Reminders\n\nOur rules.", by: "U_ADMIN" });
    assert.equal(saved.status?.state, "current");
    assert.equal(record({ overrideDir: ovr() } as Dirs).files[REAL].sha256, sha(shippedReal()));
    assert.equal(readFileSync(path.join(ovr(), ".base", REAL), "utf8"), shippedReal());

    // Neither the record nor the copies are guide files: never listed, never materialized.
    const cwd = tempDir("cg-guide-channel-");
    await guide.applyGatewayGuide(cwd, { platform: "slack" });
    const skill = path.join(cwd, ".claude", "skills", "gateway-usage");
    const all: string[] = [];
    const walk = (dir: string) => { for (const e of readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else all.push(path.relative(skill, p)); } };
    walk(skill);
    assert.ok(all.includes(REAL));
    assert.equal(readFileSync(path.join(skill, REAL), "utf8"), "# Reminders\n\nOur rules.\n", "the override still wins");
    assert.deepEqual(all.filter((file) => file.includes(".base")), []);
    assert.ok(!(await readList()).files.some((entry) => entry.file.includes(".base")));

    assert.deepEqual((await readList()).status.map((entry) => [entry.file, entry.state]), [[REAL, "current"]]);
    assert.equal((await readPage(REAL)).status?.state, "current");
    assert.equal((await readPage("SKILL.md")).status, null, "a shipped page has no override status");

    await guide.updateGatewayGuide({ file: "references/new-page-test.md", content: "# New" });
    await guide.resetGatewayGuide({ file: REAL });
    assert.deepEqual(Object.keys(record({ overrideDir: ovr() } as Dirs).files), [], "reset forgets the base");
    assert.equal(existsSync(path.join(ovr(), ".base", REAL)), false);
    await guide.resetGatewayGuide({ file: "references/new-page-test.md" });
    assert.equal(existsSync(ovr()), false, "the last reset removes the overlay with its records");
  } finally {
    await guide.resetGatewayGuide({});
  }
});

let places: ListingPlace[] = [];
const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");

test("the tool: a member sees the flag and may compare, keep is an admin's, and an admin keeps or resets", async () => {
  places = await seedToolListing();
  try {
    plantStale();
    for (const place of places) {
      const approvals: unknown[] = [];
      await withGatewayClient({ ...place.channel, authorId: LISTING_MEMBER }, async (client) => {
        const list = bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "get" } }));
        assert.match(list, /^This guide has admin customizations \(override active\)\.\n⚠️ 1 admin-saved page is older than the shipped page\. See the difference with gateway_guide action `compare`; an admin can keep the saved page or reset it to the shipped one\.\n/);
        assert.match(list, /• references\/reminders\.md {2}— customized \(saved \d{4}-\d\d-\d\d; OLDER than the shipped page/);
        const page = bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "get", file: REAL } }));
        assert.match(page, /^📄 references\/reminders\.md \(customized override\):\n⚠️ Admin-saved page: saved .*OLDER than the shipped page.*an admin can keep the saved page or reset it to the shipped one\.\n\n# Reminders\n\nAn old admin-saved page\.\n$/);
        const compared = bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "compare", file: REAL, against: "base" } }));
        assert.match(compared, /^What the shipped page `references\/reminders\.md` changed since the version the admin-saved page is based on/);
        assert.match(compared, /```diff\n--- references\/reminders\.md \(the shipped version the saved page is based on, 00000000 of 2026-01-01\)\n/);
        assert.equal(bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "keep", file: REAL } })),
          "🚫 Only admins can run `gateway_guide` with action `keep`. Nothing was changed.");
      }, { handlers: { approval: (body: unknown) => { approvals.push(body); return { pending: true }; } } });
      assert.deepEqual(approvals, [], `${place.platform}: no card`);
      assert.equal((await readPage(REAL)).status?.state, "stale", `${place.platform}: the member's keep changed nothing`);
    }

    const approvals: unknown[] = [];
    await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (client) => {
      const list = bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "get" } }));
      assert.match(list, /⚠️ 1 admin-saved page is older than the shipped page\. See the difference with gateway_guide action `compare`, then `reset` the page to the shipped one or `keep` the saved page as reviewed\./);
      const compared = bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "compare", file: REAL } }));
      assert.match(compared, /^How the admin-saved page `references\/reminders\.md` differs from the shipped page/);
      assert.match(compared, /\n-An old admin-saved page\.\n/);
      // The shipped page holds code of its own: the diff's fence is longer than any backtick run in it.
      const fence = /\n\n(`{3,})diff\n/.exec(compared)![1];
      const body = compared.slice(compared.indexOf(`${fence}diff\n`) + fence.length + 5, compared.lastIndexOf(fence));
      assert.ok(Math.max(0, ...(body.match(/`+/g) || []).map((run: string) => run.length)) < fence.length, `fence ${fence.length}`);
      assert.ok(compared.trimEnd().endsWith(fence));
      const kept = bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "keep", file: REAL } }));
      assert.match(kept, /^✅ Kept the admin-saved page `references\/reminders\.md` as reviewed against the current shipped page/);
      assert.equal((await readPage(REAL)).status?.state, "current");
      assert.doesNotMatch(bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "get" } })), /older than the shipped page/);
      assert.match(bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "keep", file: "references/tables.md" } })), /is not customized/);
      assert.match(bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "compare", file: REAL, against: "elsewhere" } })), /against/i, "an unknown value is refused");

      plantStale();
      assert.equal(bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "reset", file: REAL } })),
        "✅ Restored the built-in default for `references/reminders.md`. Active in every channel on the next message.");
      assert.match(bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "get" } })), /^This guide is the built-in default \(no customizations\)\.\n• /);
    }, { handlers: { approval: (body: unknown) => { approvals.push(body); return { pending: true }; } } });
    assert.deepEqual(approvals, [], "compare and keep post no card");
  } finally {
    await guide.resetGatewayGuide({});
  }
});

test("the tool: an admin's save over a page that was older than the shipped page keeps the warning when no git can tell its base", async () => {
  places = places.length ? places : await seedToolListing();
  // Every git call fails: the modification-time rule. (A daemon GIT_DIR no longer reaches git at
  // all, src/gateway/safe-git.ts, so the test takes git off the PATH instead.)
  const savedPath = process.env.PATH;
  process.env.PATH = tempDir("cg-guide-nogit-");
  try {
    mkdirSync(path.join(ovr(), "references"), { recursive: true });
    writeFileSync(path.join(ovr(), REAL), "# Reminders\n\nA page saved long ago.\n");
    utimesSync(path.join(ovr(), REAL), new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    assert.equal((await readPage(REAL)).status?.state, "stale");
    // The admin's update is a card; the click applies the saved call through invokeApproved (src/server.js).
    await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN, approvedBy: LISTING_ADMIN, origin: "approval", principalTrusted: true }, async (_client, server) => {
      const saved = (await server.invokeApproved("gateway_guide", { action: "update", file: REAL, content: "# Reminders\n\nA page saved long ago, one typo fixed.\n" })).text;
      assert.match(saved, /^✅ Updated the gateway-usage guide file `references\/reminders\.md`\./);
      assert.match(saved, / ⚠️ The page this save replaced was older than the shipped page, and it is not known which shipped version it was based on: see the difference with gateway_guide action `compare`, or `keep` it once reviewed\.$/m);
      const again = (await server.invokeApproved("gateway_guide", { action: "update", file: REAL, content: "# Reminders\n\nSaved again.\n" })).text;
      assert.match(again, /^✅ Updated/);
      assert.doesNotMatch(again, /older than the shipped|not known which shipped version/, "a page saved after the shipped one changed is not called older");
      // These test texts drop the shipped page's placeholder, so that (separate) warning follows.
      assert.match(again, /^⚠️ The new text of `references\/reminders\.md` has lost `\{\{PLATFORM\}\}`/m);
    });
    assert.equal((await readPage(REAL)).status?.state, "unknown");
  } finally {
    process.env.PATH = savedPath;
    await guide.resetGatewayGuide({});
  }
});

// The base frozen before compare and keep existed: its 630 rows, byte for byte.
const FROZEN_ROWS = 630;
const FROZEN_SHA256 = "d793e70c0d647a23aa66676f90de95f62aaa15fde79db2d62389be2ad128db6a";

test("the gate base keeps every frozen row byte-identical and appends compare (anyone, automatic) and keep (admins, automatic)", async () => {
  const base = readGateBase();
  assert.equal(createHash("sha256").update(JSON.stringify(base.slice(0, FROZEN_ROWS), null, 1)).digest("hex"), FROZEN_SHA256, "the frozen rows are unchanged");
  // The rows this change appended come first after the frozen ones; a later tool's rows follow them.
  const added = base.slice(FROZEN_ROWS, FROZEN_ROWS + 12);
  assert.equal(added.length, 12, "compare and keep, in each of the six kinds of conversation");
  assert.ok(base.slice(FROZEN_ROWS + 12).every((row) => row.tool !== "gateway_guide"), "no other gateway_guide row was appended");
  for (const row of added) {
    assert.equal(row.tool, "gateway_guide");
    assert.ok(["compare", "keep"].includes(String(row.args.action)), decisionKey(row));
    assert.deepEqual(await decisionNow(row), row, `${decisionKey(row)} is decided as recorded`);
    const expected = row.args.action === "compare" ? { authz: "any", tier: "", card: false } : { authz: "admin", tier: "admin", card: false };
    assert.deepEqual({ authz: row.authz, tier: row.tier, card: row.card }, expected, decisionKey(row));
  }
});
