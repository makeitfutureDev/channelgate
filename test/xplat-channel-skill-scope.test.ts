// Channel skills and voice wording on every chat system, through the doors the turn-side test
// (test/skills-channel-scope-xplat.test.ts) does not walk:
//   1. the admin route that moves a skill into a conversation's section takes a Teams and a Google
//      Chat conversation id as it takes a Slack one, refuses a hostile id with 400 and stores
//      nothing, and the repository folder it derives is one safe path component;
//   2. the voice call's own texts (tool descriptions, standing rules, the browser overlay) name no
//      chat system, because one call works across the caller's conversations on every chat system.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import type { AddressInfo } from "node:net";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { createAdminRouter } = await load("../src/web/routes/admin.js");
const { defaultChannelMeta, saveChannelMeta, upsertChannelEntry } = await load("../src/config/store.js");
const catalog = await load("../src/gateway/skills/catalog.js");
const publish = await load("../src/gateway/skills/publish.js");
const { qualifyConversationId } = await load("../src/platforms/ids.js");
const { PLATFORM_IDS, platformOr } = await load("../src/platforms/registry.js");
const voice = await load("../src/gateway/voice/calls.js");
const overlay = await load("../src/web/call-overlay.js");

// One conversation per chat system, as the platform layer stores it.
const NATIVE: Record<string, string> = { slack: "C0XPLATSKL", msteams: "19:xplatScope42@thread.tacv2", googlechat: "spaces/AAAAxplat42" };
const PLACES = PLATFORM_IDS.filter((id: string) => NATIVE[id]).map((id: string) => ({ platform: id, channelId: qualifyConversationId(id, NATIVE[id]) as string }));
for (const place of PLACES) {
  const entry = await upsertChannelEntry(place.channelId, { name: `xplat-${place.platform}`, type: "channel", isDM: false, platform: place.platform });
  await saveChannelMeta(entry.slug, defaultChannelMeta({ channelId: place.channelId, name: `xplat-${place.platform}`, type: "channel", isDM: false, platform: place.platform }));
}

const app = express();
app.use(express.json());
app.use(createAdminRouter({ slack: { snapshot: () => ({ status: "disconnected", connected: false }) } }));
const server = await new Promise<import("node:http").Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
server.keepAliveTimeout = 0;
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => { server.closeAllConnections(); server.close(); });

async function post(path: string, body: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, json: await response.json() };
}
const md = (name: string) => ({ path: "SKILL.md", content: `---\nname: ${name}\ndescription: ${name} for the scope test\n---\n\n# ${name}\n` });

// ── 1. The admin route ─────────────────────────────────────────────────────────────────────────

test("the admin route moves a skill into the section of a conversation on every chat system and back", async () => {
  assert.equal(PLACES.length, 3, "a Slack, a Teams and a Google Chat conversation");
  const created = await post("/skills/catalog", { files: [md("Xplat Route Skill")], publish: false });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const slug = created.json.skill.slug;
  for (const place of PLACES) {
    const moved = await post(`/skills/catalog/${slug}/scope`, { channelId: place.channelId });
    assert.equal(moved.status, 200, `${place.platform}: ${JSON.stringify(moved.json)}`);
    assert.equal(moved.json.moved, true, place.platform);
    assert.equal(catalog.getSkill(slug).channelScope, place.channelId, `${place.platform}: stored exactly as the conversation id`);
    assert.deepEqual(catalog.listSkills({ channelScope: place.channelId, viewer: "" }).map((s: any) => s.slug), [slug], place.platform);
  }
  const back = await post(`/skills/catalog/${slug}/scope`, { channelId: "" });
  assert.equal(back.status, 200);
  assert.equal(catalog.getSkill(slug).channelScope, "");
});

test("a hostile or unknown id is refused by the admin route and changes nothing", async () => {
  const created = await post("/skills/catalog", { files: [md("Xplat Hostile Skill")], publish: false });
  const slug = created.json.skill.slug;
  const teams = PLACES.find((p: any) => p.platform === "msteams")!.channelId;
  assert.equal((await post(`/skills/catalog/${slug}/scope`, { channelId: teams })).status, 200);
  const hostile = ["../C1", "C1/../x", "C1/x", "gchat:spaces/../x", "gchat:spaces/./x", `${teams}/..`, "teams:19:a b", "teams:19:\u0000x", "gchat:", "teams:teams:19:x@thread.v2", "other:abc", `gchat:spaces/${"a".repeat(200)}`, "C".repeat(65)];
  for (const bad of hostile) {
    const answer = await post(`/skills/catalog/${slug}/scope`, { channelId: bad });
    assert.equal(answer.status, 400, `${JSON.stringify(bad)}: ${JSON.stringify(answer.json)}`);
    assert.match(answer.json.error, /is not a conversation id/, JSON.stringify(bad));
    assert.equal(catalog.getSkill(slug).channelScope, teams, `${JSON.stringify(bad)} left the stored scope alone`);
  }
  // Well-formed but not a conversation this gateway knows.
  const unknown = await post(`/skills/catalog/${slug}/scope`, { channelId: qualifyConversationId("googlechat", "spaces/NOPE") });
  assert.equal(unknown.status, 404);
  assert.equal(catalog.getSkill(slug).channelScope, teams);
});

test("the repository folder of every conversation's section is one safe path component; a Slack one is the id itself", () => {
  for (const place of PLACES) {
    const key = catalog.channelSectionKey(place.channelId);
    assert.match(key, /^[A-Za-z0-9_.-]+$/, place.platform);
    assert.ok(key !== "." && key !== "..", place.platform);
    assert.equal(catalog.channelScopeOfPath(`channels/${key}/some-skill`), place.channelId, `${place.platform}: reads back`);
    const dir = publish.skillDir({ subpath: "skills" }, { slug: "some-skill", channelScope: place.channelId });
    assert.equal(dir, `channels/${key}/some-skill`, place.platform);
    if (place.platform === "slack") assert.equal(key, place.channelId, "a Slack section keeps its folder name byte for byte");
    else assert.ok(!key.includes(":") && !key.includes("/") && !key.includes("@"), place.platform);
  }
});

// ── 2. The voice call's own texts ───────────────────────────────────────────────────────────────

test("the voice call's tool descriptions, standing rules and overlay name no chat system", () => {
  const labels = PLATFORM_IDS.map((id: string) => platformOr(id).label as string);
  assert.ok(labels.length >= 3);
  const texts: Array<[string, string]> = [
    ...voice.TOOL_DECLARATIONS.map((tool: any) => [`tool ${tool.name}`, JSON.stringify(tool)] as [string, string]),
    ...Object.entries(voice).filter(([, value]) => typeof value === "string").map(([name, value]) => [name, value as string] as [string, string]),
    ["chatgptSettingsConfirmRule", voice.chatgptSettingsConfirmRule()],
    ["overlay markup", overlay.callOverlayMarkup({ agentName: "Agent" })],
    ["overlay script", String(overlay.callOverlayBrowser)],
  ];
  assert.ok(texts.length > 10);
  for (const [name, text] of texts) {
    for (const label of labels) assert.ok(!text.includes(`${label} conversation`), `${name} says "${label} conversation"`);
  }
  for (const [name, text] of texts.filter(([n]) => n.startsWith("overlay"))) {
    for (const label of labels) assert.ok(!text.includes(label), `${name} names ${label}`);
  }
});

test("the voice briefing names the bound conversation's own chat system on each one", () => {
  for (const place of PLACES) {
    for (const build of [voice.buildSystemInstruction, voice.buildChatgptInstruction]) {
      const prompt = build({ callerName: "A", channelName: "#plan", channelId: place.channelId, title: "Roadmap" });
      assert.ok(prompt.includes(`the ${platformOr(place.platform).label} conversation #plan`), place.platform);
      for (const other of PLACES.filter((p: any) => p !== place)) assert.ok(!prompt.includes(`${platformOr(other.platform).label} conversation`), `${place.platform} prompt names ${other.platform}`);
    }
  }
});
