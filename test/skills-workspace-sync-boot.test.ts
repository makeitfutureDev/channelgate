// The forced workspace skill pass at boot (src/gateway/skills/workspace-sync.js): conversations are
// provisioned a few at a time (one lane per resolved folder), and what is the same for every
// folder — the Enterprise entitlements, the chat operating manual's pages — is computed once per
// pass (src/gateway/skills/pass-scope.ts). None of that may change a single byte any folder ends
// up holding, stop the other conversations when one fails, reuse a licence answer across passes,
// or leave a deleted or edited file unrepaired.
import test from "node:test";
import assert from "node:assert/strict";
import crypto, { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const ROOT = realpathSync(tempDir("cg-boot-pass-root-"));
process.env.CG_FS_ROOT = ROOT;
const { saveChannelMeta, defaultChannelMeta, upsertChannelEntry, getChannelMeta, listChannels } = await import("../src/config/store.js");
const { channelSettingsFile } = await import("../src/config/paths.js");
const { createLocalSkill } = await import("../src/gateway/skills/authoring.js");
const { ensureChannelFolder, effectiveWorkDir } = await import("../src/gateway/folders.js");
const { syncWorkspaceSkills } = await import("../src/gateway/skills/workspace-sync.js");
const { enterpriseFeatureEnabled } = await import("../src/ee/feature-entitlements.js");

type Meta = Record<string, any>;
const quiet = () => {};
const PLATFORMS = ["slack", "msteams", "googlechat"];

for (const n of [1, 2, 3]) {
  const files = [{ path: "SKILL.md", content: `---\nname: boot-pass-${n}\ndescription: Boot pass fixture ${n}\n---\n\nFixture ${n}\n` }];
  await createLocalSkill({ files, createdBy: "U_BOOT_PASS" } as Parameters<typeof createLocalSkill>[0]);
}

// Thirty-odd conversations: three chat systems, different grants and memory switches, two that
// share one custom work folder (one lane), and one whose folder cannot be written.
const slugs: string[] = [];
async function conversation(id: string, patch: Meta = {}) {
  const name = id.toLowerCase();
  const entry = await upsertChannelEntry(id, { name, type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId: id, name, type: "channel", isDM: false, platform: patch.platform }), ...patch });
  slugs.push(entry.slug);
  return entry.slug;
}
for (let n = 0; n < 30; n++) {
  const skills = [[], ["boot-pass-1"], ["boot-pass-1", "boot-pass-2"], ["boot-pass-3"]][n % 4];
  await conversation(`C_BOOT_PASS_${n}`, { platform: PLATFORMS[n % 3], skills, memory: n % 5 !== 0 });
}
const shared = path.join(ROOT, "shared-project");
mkdirSync(shared, { recursive: true });
const sharedOwner = await conversation("C_BOOT_PASS_SHARED_A", { workDir: shared, skills: ["boot-pass-2"] });
const sharedFollower = await conversation("C_BOOT_PASS_SHARED_B", { workDir: shared, skills: ["boot-pass-2"] });
const lockedDir = path.join(ROOT, "locked-project");
const locked = await conversation("C_BOOT_PASS_LOCKED", { workDir: (mkdirSync(lockedDir, { recursive: true }), lockedDir), skills: ["boot-pass-1"] });

const folderOf = async (slug: string) => effectiveWorkDir(slug, { ...(await getChannelMeta(slug)), cleanMode: false });

// A materialized skill's manifest records WHEN it was written; everything else in it must match.
const withoutTime = (file: string) => { const { materializedAt: _when, ...rest } = JSON.parse(readFileSync(file, "utf8")); return JSON.stringify(rest); };

// Every file, link and directory under a conversation's folder (and its settings file), by content.
function tree(root: string, out: Record<string, string> = {}, rel = ""): Record<string, string> {
  if (!existsSync(root)) return out;
  for (const entry of readdirSync(root).sort()) {
    const at = path.join(root, entry);
    const key = rel ? `${rel}/${entry}` : entry;
    const stat = lstatSync(at);
    if (stat.isSymbolicLink()) out[key] = `link:${readlinkSync(at)}`;
    else if (stat.isDirectory()) { out[key] = "dir"; tree(at, out, key); }
    else out[key] = createHash("sha256").update(entry === ".gateway-skill.json" ? withoutTime(at) : readFileSync(at)).digest("hex");
  }
  return out;
}
async function snapshot() {
  const out: Record<string, Record<string, string>> = {};
  for (const slug of slugs) {
    const meta = await getChannelMeta(slug);
    out[slug] = { ...tree(await folderOf(slug)), settings: createHash("sha256").update(readFileSync(channelSettingsFile(slug, meta.platform))).digest("hex") };
  }
  return out;
}
// Back to empty folders (custom ones kept as directories), the locked one unwritable again.
async function wipe() {
  chmodSync(lockedDir, 0o755);
  for (const slug of slugs) {
    const meta = await getChannelMeta(slug);
    const dir = await folderOf(slug);
    if (meta.workDir) { for (const entry of readdirSync(dir)) rmSync(path.join(dir, entry), { recursive: true, force: true }); }
    else rmSync(dir, { recursive: true, force: true });
    rmSync(channelSettingsFile(slug, meta.platform), { force: true });
  }
  chmodSync(lockedDir, 0o555);
}

// The pass as it was before it ran conversations concurrently and shared per-pass answers: one
// conversation after another, every fact asked again for each, failures caught per conversation.
async function sequentialReference() {
  const failed: string[] = [];
  for (const channel of await listChannels()) {
    if (!channel.meta || channel.meta.archived || channel.meta.botMembership === "pending") continue;
    try {
      const meta = await getChannelMeta(channel.slug);
      if (!meta || meta.archived) continue;
      await ensureChannelFolder(channel.slug, meta, { workspaceConflictsChecked: true });
    } catch {
      failed.push(channel.slug);
    }
  }
  return failed;
}

// Counts the licence plane's Ed25519 verifications (node:crypto verify, the one src/ee calls).
function countVerifications() {
  const original = crypto.verify;
  let calls = 0;
  (crypto as any).verify = (...args: Parameters<typeof crypto.verify>) => { calls++; return (original as any)(...args); };
  syncBuiltinESMExports();
  return { calls: () => calls, restore: () => { (crypto as any).verify = original; syncBuiltinESMExports(); } };
}

test("the concurrent pass leaves every folder byte-identical to the one-by-one pass, and a failing folder stops nobody", async (t) => {
  t.after(() => chmodSync(lockedDir, 0o755));
  assert.equal((await getChannelMeta(sharedFollower)).workspaceLink?.slug, sharedOwner, "the two share one folder");
  await wipe();
  const referenceFailed = await sequentialReference();
  const reference = await snapshot();
  assert.deepEqual(referenceFailed, [locked]);

  await wipe();
  const logged: string[] = [];
  const result = await syncWorkspaceSkills({ log: (line: string) => logged.push(line) });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failed.map((failure: { slug: string }) => failure.slug), [locked]);
  assert.equal(logged.length, 1);
  assert.match(logged[0], new RegExp(`workspace sync failed for ${locked}:`));
  // Every other conversation was provisioned, reported in channel order.
  const expected = (await listChannels()).map((channel: { slug: string }) => channel.slug).filter((slug: string) => slugs.includes(slug) && slug !== locked);
  assert.deepEqual(result.synced.filter((slug: string) => slugs.includes(slug)), expected);
  const after = await snapshot();
  assert.ok(Object.keys(after[slugs[1]]).some((key) => key.endsWith("boot-pass-1/SKILL.md")), "the fixture materializes granted skills");
  assert.ok(Object.keys(after[slugs[1]]).some((key) => key.startsWith(".claude/skills/gateway-usage/")), "and the manual");
  assert.deepEqual(after, reference);
});

test("the licence is verified once per pass, not per conversation, and again on the next pass", async (t) => {
  t.after(() => chmodSync(lockedDir, 0o755));
  chmodSync(lockedDir, 0o755);
  // What ONE entitlement answer costs in verifications (the offline payload of the test licence).
  const one = countVerifications();
  enterpriseFeatureEnabled("skillTemplates");
  one.restore();
  assert.ok(one.calls() > 0, "an entitlement answer verifies the licence signature");

  const spy = countVerifications();
  try {
    await syncWorkspaceSkills({ log: quiet });
    const first = spy.calls();
    // Two entitlements are asked in a pass (templates, skill model routing), each once — while
    // thirty-three conversations each asked both, and model routing once per materialized skill.
    assert.ok(first > 0, "the pass still asks the licence plane");
    assert.ok(first <= 2 * one.calls(), `verified ${first} times; one answer costs ${one.calls()}`);
    await syncWorkspaceSkills({ log: quiet });
    assert.equal(spy.calls() - first, first, "the next pass verifies again instead of reusing the last answer");
  } finally {
    spy.restore();
  }
  // Outside a pass nothing is reused: every ask verifies.
  const outside = countVerifications();
  enterpriseFeatureEnabled("skillTemplates");
  enterpriseFeatureEnabled("skillTemplates");
  outside.restore();
  assert.equal(outside.calls(), 2 * one.calls());
});

test("a forced pass repairs a deleted or edited materialized file", async (t) => {
  t.after(() => chmodSync(lockedDir, 0o755));
  chmodSync(lockedDir, 0o755);
  assert.equal((await syncWorkspaceSkills({ log: quiet })).ok, true);
  const before = await snapshot();
  const dir = await folderOf(slugs[2]);
  const skill = path.join(dir, ".claude", "skills", "boot-pass-2", "SKILL.md");
  const manual = path.join(dir, ".claude", "skills", "gateway-usage", "SKILL.md");
  rmSync(skill);
  writeFileSync(manual, "edited by hand\n");
  const sharedSkill = path.join(shared, ".claude", "skills", "boot-pass-2", "SKILL.md");
  writeFileSync(sharedSkill, "edited by hand\n");
  assert.notDeepEqual(await snapshot(), before);
  const result = await syncWorkspaceSkills({ log: quiet });
  assert.equal(result.ok, true);
  assert.deepEqual(await snapshot(), before);
});

test("the boot's skills line says how many workspaces the forced pass provisioned and how long it took", async (t) => {
  t.after(() => chmodSync(lockedDir, 0o755));
  chmodSync(lockedDir, 0o755);
  const previous = process.env.GATEWAY_SKILL_SOURCES;
  process.env.GATEWAY_SKILL_SOURCES = tempDir("cg-boot-pass-sources-");
  t.after(() => { if (previous === undefined) delete process.env.GATEWAY_SKILL_SOURCES; else process.env.GATEWAY_SKILL_SOURCES = previous; });
  const { bootSkillsPlatform } = await import("../src/gateway/skills/index.js");
  const lines: string[] = [];
  const summary: Meta = await bootSkillsPlatform({ log: (line: string) => lines.push(line) });
  assert.ok(summary.workspaces.synced.length >= slugs.length);
  const ready = lines.find((line) => line.startsWith("[skills] catalog ready:"));
  assert.match(ready || "", new RegExp(`, ${summary.workspaces.synced.length} workspaces in \\d+\\.\\ds`));
});

test("a pass does not keep a failed answer: a throw and a rejected promise are both asked again", async () => {
  const { runInPass, passMemo } = await import("../src/gateway/skills/pass-scope.ts");
  await runInPass(async () => {
    let calls = 0;
    assert.throws(() => passMemo("sync", () => { calls += 1; throw new Error("down"); }));
    assert.equal(passMemo("sync", () => { calls += 1; return 7; }), 7);
    assert.equal(passMemo("sync", () => { calls += 1; return 8; }), 7, "a kept answer is reused");
    assert.equal(calls, 2);
    let asked = 0;
    await assert.rejects(passMemo("async", async () => { asked += 1; throw new Error("down"); }));
    assert.equal(await passMemo("async", async () => { asked += 1; return "ok"; }), "ok");
    assert.equal(await passMemo("async", async () => { asked += 1; return "again"; }), "ok");
    assert.equal(asked, 2);
  });
});
