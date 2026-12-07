// Channel skills on every chat system (docs/SKILLS.md → Repository sections). A Teams or Google
// Chat conversation id is namespaced (`teams:…`, `gchat:spaces/…`, src/platforms/ids.js), so the
// old Slack-shaped check refused it and `skill` create answered "is not a channel id" there. What
// this file holds the change to:
//   1. every conversation id the platform layer produces is a channel scope; anything else
//      (traversal, separators in a bare id, a doubled prefix, an unknown prefix) is still refused;
//   2. the repository section key: a Slack id is its own folder name (unchanged), a namespaced id
//      becomes `<prefix name>.<base64url of the native id>` and reads back to the same scope;
//   3. create + grant + list + publish + move for a channel skill on Slack, Teams and Google Chat;
//   4. the voice-call briefing names the bound conversation's chat system, never Slack by default.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { LISTING_MEMBER, seedToolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const load = (name: string) => import(name);
const catalog = await load("../src/gateway/skills/catalog.js");
const authoring = await load("../src/gateway/skills/authoring.js");
const publish = await load("../src/gateway/skills/publish.js");
const templates = await load("../src/gateway/skills/templates.js");
const { saveSettings } = await load("../src/config/settings.js");
const { getChannelMeta } = await load("../src/config/store.js");
const { qualifyConversationId } = await load("../src/platforms/ids.js");
const { platformOr } = await load("../src/platforms/registry.js");
const { buildSystemInstruction, buildChatgptInstruction } = await load("../src/gateway/voice/calls.js");

const TEAMS = qualifyConversationId("msteams", "19:abcDEF0123@thread.tacv2");
const GCHAT = qualifyConversationId("googlechat", "spaces/AAAAbbbb123");
const md = (name: string, description: string) => ({ path: "SKILL.md", content: `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n` });
const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");

let places: ListingPlace[] = [];
test.before(async () => { places = await seedToolListing(); });
test.after(() => { saveSettings({ skillsPublishGithubToken: "", skillsPublishRepo: "", skillsPublishSubpath: "skills" }); });

// ── 1. What is a channel scope ──────────────────────────────────────────────────────────────

test("every conversation id the platform layer produces is a channel scope, and nothing else is", () => {
  assert.equal(TEAMS, "teams:19:abcDEF0123@thread.tacv2");
  assert.equal(GCHAT, "gchat:spaces/AAAAbbbb123");
  for (const id of ["C123ABC", "G_SECTION-1", TEAMS, GCHAT, qualifyConversationId("msteams", "a:1personal-chat_id"), qualifyConversationId("googlechat", "spaces/DM1")]) {
    assert.equal(catalog.normalizeChannelScope(` ${id} `), id, id);
  }
  assert.equal(catalog.normalizeChannelScope(""), "");
  for (const bad of ["../C1", "C1/../x", "C1/x", "a b", "teams:", "gchat:", "teams:teams:19:x@thread.v2", "gchat:spaces/../x", "gchat:spaces/./x", "teams:19:a b", "teams:19:\u0001x", "other:abc", `teams:${"x".repeat(181)}`, "C".repeat(65)]) {
    assert.throws(() => catalog.normalizeChannelScope(bad), /is not a conversation id/, bad);
  }
});

// ── 2. The repository section key ───────────────────────────────────────────────────────────

test("a Slack id is its own section folder; a namespaced id becomes a safe single folder name that reads back", () => {
  assert.equal(catalog.channelSectionKey("C_SECTION_1"), "C_SECTION_1", "existing Slack sections keep their folder");
  assert.equal(catalog.channelScopeOfPath("channels/C_SECTION_1/x"), "C_SECTION_1");
  for (const id of [TEAMS, GCHAT, qualifyConversationId("msteams", `a:${"z".repeat(178)}`)]) {
    const key = catalog.channelSectionKey(id);
    assert.match(key, /^(teams|gchat)\.[A-Za-z0-9_-]+$/, id);
    assert.ok(key.length <= 250, "fits one path component on every filesystem");
    assert.equal(catalog.channelScopeOfPath(`channels/${key}/some-skill`), id, id);
    assert.equal(catalog.channelScopeOfPath(`/channels/${key}/some-skill/references/a.md`), id, id);
  }
  assert.equal(catalog.channelSectionKey(TEAMS), `teams.${Buffer.from("19:abcDEF0123@thread.tacv2").toString("base64url")}`);
  // Anything else under channels/ is the library: never a scope nobody can have.
  for (const p of ["channels/../x/y", "channels/teams.%%%/x", "channels/teams./x", "channels/nope.YWJj/x", "channels/teams.YWJj=/x", "channels/C1.YWJj/x", "skills/channels/C1/x", "channels/C1"]) {
    assert.equal(catalog.channelScopeOfPath(p), "", p);
  }
});

// ── 3. Create, grant, list, publish and move on every chat system ─────────────────────────

function fakeGitHub() {
  const store = new Map<string, { sha: string; content: string }>();
  const fetchImpl = async (url: string, init: any = {}) => {
    const m = /\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/.exec(new URL(url).pathname);
    if (!m) return { ok: false, status: 404, text: async () => "nope" };
    const p = m[1].split("/").map(decodeURIComponent).join("/");
    const method = init.method || "GET";
    if (method === "GET") {
      const under = [...store.keys()].filter((k) => k.startsWith(`${p}/`));
      if (!under.length) return { ok: false, status: 404, text: async () => "not found" };
      const entries = new Map<string, unknown>();
      for (const k of under) {
        const rest = k.slice(p.length + 1);
        if (rest.includes("/")) entries.set(rest.split("/")[0], { type: "dir", path: `${p}/${rest.split("/")[0]}` });
        else entries.set(rest, { type: "file", path: k, sha: store.get(k)!.sha });
      }
      return { ok: true, status: 200, text: async () => JSON.stringify([...entries.values()]) };
    }
    if (method === "PUT") store.set(p, { sha: `sha-${store.size + 1}`, content: JSON.parse(init.body).content });
    if (method === "DELETE") store.delete(p);
    return { ok: true, status: 200, text: async () => JSON.stringify({ commit: { sha: `commit-${store.size}` } }) };
  };
  return { fetchImpl, store };
}

test("a member creates a channel skill in a conversation on every chat system; it is active, listed, published under its section and moves back and forth", async () => {
  saveSettings({ skillsPublishGithubToken: "ghp_test", skillsPublishRepo: "example/xplat-skills", skillsPublishBranch: "main", skillsPublishSubpath: ".", skillsPublishMode: "commit" });
  const source = catalog.addSource({ kind: "git", url: "https://github.com/example/xplat-skills", mode: "auto" });
  const gh = fakeGitHub();
  assert.equal(places.length >= 3, true, "one conversation set per chat system");
  for (const place of places) {
    const channelId = String(place.channel.channelId);
    const slugOfSkill = `xplat-${place.platform}`;
    await withGatewayClient({ ...place.channel, authorId: LISTING_MEMBER }, async (client) => {
      const created = bodyText(await client.callTool({ name: "skill", arguments: { action: "create", files: [md(slugOfSkill, `channel skill on ${place.label}`)] } }));
      assert.match(created, new RegExp(`Created channel skill \`${slugOfSkill}\``), `${place.platform}: ${created}`);
      assert.equal(catalog.getSkill(slugOfSkill).channelScope, channelId, `${place.platform}: scoped to the conversation's own id`);
      // The channel tier grants it there and nowhere else; the grants view lists it as this conversation's own.
      assert.ok(templates.channelSkillGrants(await getChannelMeta(String(place.channel.slug))).includes(slugOfSkill), place.platform);
      for (const other of places.filter((p) => p !== place)) assert.equal(templates.channelSkillGrants(await getChannelMeta(String(other.channel.slug))).includes(slugOfSkill), false, `${place.platform} → ${other.platform}`);
      assert.match(bodyText(await client.callTool({ name: "skill_grants", arguments: { action: "show" } })), new RegExp(slugOfSkill), place.platform);
      assert.deepEqual(catalog.listSkills({ channelScope: channelId, viewer: "" }).map((s: any) => s.slug), [slugOfSkill], place.platform);
    });
    // Publishing writes the section folder and its README (naming the conversation's chat system); adoption keeps the scope.
    const key = catalog.channelSectionKey(channelId);
    const r = await publish.publishRevision({ slug: slugOfSkill, fetchImpl: gh.fetchImpl });
    assert.deepEqual(r.files, [`channels/${key}/${slugOfSkill}/SKILL.md`], place.platform);
    const readme = Buffer.from(gh.store.get(`channels/${key}/README.md`)!.content, "base64").toString("utf8");
    assert.match(readme, new RegExp(`${platformOr(place.platform).label} conversation`), place.platform);
    assert.ok(readme.includes(channelId), place.platform);
    assert.equal(catalog.getSkill(slugOfSkill).sourceId, source.id);
    assert.equal(catalog.getSkill(slugOfSkill).channelScope, channelId, `${place.platform}: the scope follows the published path`);
    // A sync of the same bytes at the section path keeps the scope.
    assert.equal(catalog.putSkillRevision({ files: [md(slugOfSkill, `channel skill on ${place.label}`)], ownerKind: "git", sourceId: source.id, sourcePath: `channels/${key}/${slugOfSkill}`, sourceRef: "s1" }).skill.channelScope, channelId);
    // To the library and back into the section.
    const out = await authoring.moveSkillScope({ slug: slugOfSkill, channelId: "", actor: "U_ADMIN", fetchImpl: gh.fetchImpl });
    assert.equal(out.repo.path, slugOfSkill);
    assert.equal(catalog.getSkill(slugOfSkill).channelScope, "");
    const back = await authoring.moveSkillScope({ slug: slugOfSkill, channelId, actor: "U_ADMIN", fetchImpl: gh.fetchImpl });
    assert.equal(back.repo.path, `channels/${key}/${slugOfSkill}`, place.platform);
    assert.equal(catalog.getSkill(slugOfSkill).channelScope, channelId, place.platform);
  }
  // A Slack section keeps the bare id as its folder: the keys stored before this change are untouched.
  const slack = places.find((p) => !String(p.channel.channelId).includes(":"))!;
  assert.ok(gh.store.has(`channels/${slack.channel.channelId}/xplat-${slack.platform}/SKILL.md`));
});

test("createLocalSkill and moveSkillScope take a namespaced id directly; an unknown conversation is still refused", async () => {
  const created = await authoring.createLocalSkill({ files: [md("Gchat Direct", "direct create")], createdBy: "U_S", channelId: GCHAT, publish: false });
  assert.equal(created.skill.channelScope, GCHAT);
  assert.deepEqual(templates.channelSkillGrants({ channelId: GCHAT, skills: [] }), ["gchat-direct"]);
  await assert.rejects(authoring.moveSkillScope({ slug: "gchat-direct", channelId: TEAMS }), /no channel with id/);
  await assert.rejects(authoring.createLocalSkill({ files: [md("Bad Scope", "x")], createdBy: "U_S", channelId: "gchat:spaces/../x", publish: false }), /is not a conversation id/);
});

// ── 4. The voice-call briefing ─────────────────────────────────────────────────────────────

test("the voice briefing names the bound conversation's chat system and no chat system when unbound", () => {
  for (const [channelId, label] of [["C_WORK", "Slack"], [TEAMS, "Microsoft Teams"], [GCHAT, "Google Chat"]]) {
    for (const build of [buildSystemInstruction, buildChatgptInstruction]) {
      const prompt = build({ callerName: "A", channelName: "#work", channelId, title: "Plan" });
      assert.match(prompt, new RegExp(`currently in the ${label} conversation #work, in the thread "Plan"`), `${label}`);
      assert.doesNotMatch(prompt, /their Slack conversations/, label);
      if (label !== "Slack") assert.doesNotMatch(prompt, /Slack/, `${label}: the prompt never names Slack`);
    }
  }
  for (const build of [buildSystemInstruction, buildChatgptInstruction]) assert.doesNotMatch(build({ callerName: "A" }), /Slack/, "an unbound call names no chat system");
});
