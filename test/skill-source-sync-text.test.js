// skill_sources `sync` (and the admin API's sync result) must report a folder source's counts as
// NUMBERS. syncFolderSource used to spread the importer's own result AFTER its stats, so the
// importer's `unchanged` slug list replaced the unchanged count and the tool replied
// "… 0 updated, 0 staged for review, [object Object] unchanged" on a re-sync.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const { setUser, upsertChannelEntry, saveChannelMeta, defaultChannelMeta } = await import("../src/config/store.js");
const { ctxFromClaims } = await import("../src/mcp/gateway-server.js");
const { register: registerSkillTools } = await import("../src/mcp/tools/skills.js");
const { addSource, removeSource } = await import("../src/gateway/skills/catalog.js");
const { syncOneSource } = await import("../src/gateway/skills/index.js");

const say = (r) => r.content[0].text;
const skillMd = (name, description) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;

async function toolsFor(channelId, authorId) {
  const entry = await upsertChannelEntry(channelId, { name: channelId.toLowerCase(), type: "channel" });
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId, name: entry.name, type: "channel", isDM: false }), access: "approved" });
  const tools = new Map();
  registerSkillTools({ registerTool: (name, _def, handler) => tools.set(name, handler) },
    ctxFromClaims({ channelId, slug: entry.slug, authorId, threadKey: "1700000000.000901", principalTrusted: true, engine: "claude", toolset: "full" }));
  return (name, args) => tools.get(name)(args);
}

test("a re-synced folder source reports numeric counts, and skill_sources sync never prints [object Object]", async () => {
  await setUser("U_SYNC_TEXT_ADMIN", { name: "Sync Admin", isAdmin: true, approved: true });
  const call = await toolsFor("C_SYNC_TEXT", "U_SYNC_TEXT_ADMIN");
  const dir = tempDir("cg-sync-text-");
  for (const slug of ["sync-text-one", "sync-text-two"]) {
    await mkdir(path.join(dir, slug), { recursive: true });
    await writeFile(path.join(dir, slug, "SKILL.md"), skillMd(slug, `fixture ${slug}`));
  }
  const source = addSource({ kind: "folder", url: dir, mode: "auto", createdBy: "U_SYNC_TEXT_ADMIN" });
  try {
    const first = await syncOneSource(source.id, { log: () => {} });
    assert.equal(first.ok, true, first.error);
    assert.deepEqual([first.discovered, first.created, first.updated, first.unchanged], [2, 2, 0, 0]);

    // Nothing changed on disk: both skills are unchanged, and the count says so as a number.
    const again = await syncOneSource(source.id, { log: () => {} });
    assert.equal(typeof again.unchanged, "number");
    assert.deepEqual([again.discovered, again.created, again.updated, again.unchanged], [2, 0, 0, 2]);
    assert.deepEqual(again.presentSlugs.slice().sort(), ["sync-text-one", "sync-text-two"], "the importer's slug lists are still returned");

    const reply = say(await call("skill_sources", { action: "sync", id: source.id }));
    assert.doesNotMatch(reply, /\[object Object\]/);
    assert.match(reply, /2 skill\(s\) — 0 new, 0 updated, 0 staged for review, 2 unchanged/);
  } finally {
    removeSource(source.id);
  }
});
