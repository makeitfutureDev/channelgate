// Slack's `/my` through the real message pipeline: Slack delivers `&`, `<` and `>` as entities,
// and `/my` stores the characters a person typed, as Microsoft Teams and Google Chat do.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
await useFakeRuntime();
process.env.SESSION_KEEPALIVE = "0";
const { setUser, getUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { processMessageEvent } = await import("../src/slack/message-pipeline.js");
saveSettings({ memoryReviewEvery: 0, composioMode: "personal" });

test("Slack /my stores the typed characters, not Slack's entities", async () => {
  const channel = "D0MYENTITIES", userId = "U0MYENTITIES";
  const entry = await upsertChannelEntry(channel, { name: channel, type: "im", isDM: true });
  await saveChannelMeta(entry.slug, { channelId: channel, name: channel, type: "im", isDM: true, dmUserId: userId, engine: "claude", access: "approved", template: "custom" });
  await setUser(userId, { name: "Entity fixture", approved: true });
  const sent = [];
  const ok = async () => ({ ok: true });
  const client = {
    apiCall: ok,
    chat: { postMessage: async (message) => { sent.push(message.text || ""); return { ok: true, ts: `7000.${sent.length}` }; }, update: ok, delete: ok, postEphemeral: ok },
    users: { info: async ({ user }) => ({ user: { id: user, real_name: "Entity fixture" } }), list: async () => ({ members: [] }) },
    conversations: { info: async () => ({ channel: { id: channel, is_im: true } }), members: async () => ({ members: [userId], response_metadata: {} }),
      history: async () => ({ messages: [] }), replies: async () => ({ messages: [], response_metadata: {} }) },
    chatStream: () => ({ ts: "7100.1", append: ok, stop: ok }),
  };
  await processMessageEvent({ type: "message", channel, channel_type: "im", user: userId, ts: "7200.000001",
    text: "/my voice-instructions Answer in A &amp; B style, never use &lt;bullets&gt;" }, client, { botUserId: "U0MYBOT", teamId: "T0MY" });
  assert.equal((await getUser(userId))?.voicePreferences?.instructions, "Answer in A & B style, never use <bullets>");
  assert.match(sent.join("\n"), /Changed for you/);
});
