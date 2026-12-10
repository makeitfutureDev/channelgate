// The settings cards every chat system draws from the one conversation settings engine
// (src/platforms/conversation-settings/), recorded as they are sent: Teams' card and its private
// settings window (`batch`), and Google Chat's posted card and its dialog, page by page, plus the
// confirmation card a destructive control asks first and an action's answer. Moving or reshaping
// the engine must leave every one of them as it is. Re-record with UPDATE_SETTINGS_CARDS=1.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

// The automations page names the daemon's own time zone (daemonTimeZone(), read from TZ when it
// is set): pin the one the cards were recorded in, so they do not depend on the host running them.
process.env.TZ = "Europe/Bucharest";
ensureTestEnv();
// The settings doors refresh a model list before offering it: keep this machine's own CLIs out of it.
await import("./fixtures/shipped-model-lists.ts");
const load = (name: string) => import(name);
const store = await load("../src/config/store.js");
const { addSchedule, updateSchedule } = await load("../src/config/schedules.js");
const { createTeamsSettingsContext, buildTeamsSettings, handleTeamsSettings } = await load("../src/platforms/msteams/settings.js");
const { buildGoogleChatSettings, handleGoogleChatSettings, googleChatSettingsPages } = await load("../src/platforms/googlechat/settings.js");

type Json = Record<string, unknown>;
const GOLDEN = new URL("./fixtures/conversation-settings-cards.json", import.meta.url);
const UPDATE = process.env.UPDATE_SETTINGS_CARDS === "1";
const STATE_ID = "state-golden";

// A random confirmation token and a schedule's random id are what a card carries that is not its content.
const scheduleIds = new Set<string>();
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const stable = (card: unknown): unknown => JSON.parse(JSON.stringify(card, (key, value) => key === "token" && typeof value === "string" ? "<token>"
  : typeof value === "string" ? [...scheduleIds].reduce((text, id) => text.replaceAll(id, "<schedule>"), value).replace(UUID, "<token>") : value));

async function conversation(platform: "msteams" | "googlechat", n: number) {
  const viewer = platform === "msteams" ? `29:golden-${n}` : `golden-${n}@example.com`;
  const channelId = platform === "msteams" ? `msteams:19:golden-${n}@thread.v2` : `gchat:spaces/golden-${n}`;
  const entry = await store.upsertChannelEntry(channelId, { name: `golden ${n}`, platform, type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { channelId, platform, isDM: false, engine: "claude", access: "approved", manageAccess: "members" });
  await store.setUser(viewer, { approved: true, isAdmin: false });
  // Paused, so the card names no next run (a time that moves with the clock).
  const schedule = addSchedule({ channelId, slug: entry.slug, cron: "0 9 * * 1-5", prompt: "Summarize the day", description: "Daily summary", createdBy: viewer });
  scheduleIds.add(schedule.id);
  updateSchedule(schedule.id, { enabled: false });
  const members = [{ id: viewer, name: "Viewer", email: viewer }, { id: `${viewer}-other`, name: "Other", email: `other-${viewer}` }];
  const state = async (extra: Json = {}): Promise<Json> => ({ message: { userId: viewer, conversationId: channelId }, entry, meta: await store.getChannelMeta(entry.slug), sessionKey: "golden-session", ...extra });
  const authorize = async () => ({ entry, meta: await store.getChannelMeta(entry.slug), members });
  return { entry, channelId, members, state, authorize };
}

const cards: Record<string, unknown> = {};

test("Teams: every page of the card and of the settings window, a confirmation and an action's answer", async () => {
  const c = await conversation("msteams", 1);
  const connector = { botId: "28:bot", api: { listMembers: async () => c.members } };
  for (const batch of [false, true]) {
    const state = await c.state();
    for (const page of ["general", "secrets", "mcp", "skills", "automations", "resume"]) {
      state.tab = page;
      const ctx = createTeamsSettingsContext(state, { connector, authorize: c.authorize, batch });
      await ctx.authorize();
      cards[`teams${batch ? "-window" : ""}-${page}`] = stable(await buildTeamsSettings(ctx, STATE_ID));
    }
    const ctx = createTeamsSettingsContext(state, { connector, authorize: c.authorize, batch });
    cards[`teams${batch ? "-window" : ""}-page-action`] = stable(await handleTeamsSettings("settings.page", { page: "automations" }, ctx, STATE_ID));
  }
  const state = await c.state();
  const ctx = createTeamsSettingsContext(state, { connector, authorize: c.authorize });
  cards["teams-confirm"] = stable(await handleTeamsSettings("settings.thread.reset", {}, ctx, STATE_ID));
  cards["teams-confirm-cancel"] = stable(await handleTeamsSettings("settings.confirm.cancel", {}, ctx, STATE_ID));
});

test("Google Chat: every page of the posted card and of the dialog, a confirmation and an action's answer", async () => {
  const c = await conversation("googlechat", 2);
  const connector = { botUserId: "users/bot", api: { listMembers: async () => c.members } };
  for (const dialog of [false, true]) {
    for (const [page] of googleChatSettingsPages({ dialog }) as string[][]) {
      const state = await c.state({ tab: page, ...(dialog ? { dialog: true } : {}) });
      cards[`googlechat${dialog ? "-dialog" : ""}-${page}`] = stable(await buildGoogleChatSettings(state, STATE_ID, { connector, authorize: c.authorize }));
    }
    const state = await c.state(dialog ? { dialog: true } : {});
    cards[`googlechat${dialog ? "-dialog" : ""}-page-action`] = stable(await handleGoogleChatSettings("settings.page", { page: "schedules" }, state, STATE_ID, { connector, authorize: c.authorize }));
  }
  const state = await c.state({ dialog: true });
  cards["googlechat-confirm"] = stable(await handleGoogleChatSettings("settings.thread.reset", {}, state, STATE_ID, { connector, authorize: c.authorize }));
});

// A third harness: once an Antigravity license exists (and is enabled), the runtime rows of both
// cards list it beside Claude Code and Codex. The license is registered the way license-adapters.js
// registers an added record, last in this file so the cards above stay as recorded.
test("Teams and Google Chat: the runtime rows with a third harness", async () => {
  const registry = await load("../src/engines/registry.js");
  const { saveSettings, getSettings } = await load("../src/config/settings.js");
  const license = "agy-api-0ca4d5e7";
  const agy = registry.adapterFor("agy");
  const before = registry.ENGINE_IDS.filter((id: string) => !registry.engineRegistry.isBuiltin(id)).map((id: string) => registry.adapterFor(id));
  const enabled = getSettings().engineEnabled;
  saveSettings({ engineEnabled: { ...(enabled || {}), claude: true, codex: true, [license]: true } });
  registry.engineRegistry.setDynamic([...before, { ...agy, id: license, label: "Cards Gemini key",
    license: Object.freeze({ kind: "agy-api", kindLabel: "Gemini API key or model gateway", type: "api", typeLabel: "API", channelId: "" }) }]);
  try {
    const teams = await conversation("msteams", 3);
    const teamsConnector = { botId: "28:bot", api: { listMembers: async () => teams.members } };
    const state = await teams.state();
    state.tab = "general";
    const ctx = createTeamsSettingsContext(state, { connector: teamsConnector, authorize: teams.authorize });
    await ctx.authorize();
    cards["teams-general-three-harnesses"] = stable(await buildTeamsSettings(ctx, STATE_ID));
    const chat = await conversation("googlechat", 4);
    const chatConnector = { botUserId: "users/bot", api: { listMembers: async () => chat.members } };
    cards["googlechat-agent-three-harnesses"] = stable(await buildGoogleChatSettings(await chat.state({ tab: "agent" }), STATE_ID, { connector: chatConnector, authorize: chat.authorize }));
    for (const name of ["teams-general-three-harnesses", "googlechat-agent-three-harnesses"]) assert.match(JSON.stringify(cards[name]), /"Antigravity"/, name);
  } finally {
    registry.engineRegistry.setDynamic(before);
    saveSettings({ engineEnabled: enabled });
  }
});

test("the recorded cards are the cards drawn", () => {
  if (UPDATE || !existsSync(GOLDEN)) {
    assert.ok(UPDATE, "no recorded cards: run with UPDATE_SETTINGS_CARDS=1 to record them");
    writeFileSync(GOLDEN, `${JSON.stringify(cards, null, 1)}\n`);
    return;
  }
  const recorded = JSON.parse(readFileSync(GOLDEN, "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(cards).sort(), Object.keys(recorded).sort());
  for (const [name, card] of Object.entries(recorded)) {
    assert.deepEqual(cards[name], card, name);
    // The serialized form too: the same keys in the same order, as the chat system receives it.
    assert.equal(JSON.stringify(cards[name]), JSON.stringify(card), name);
  }
});
