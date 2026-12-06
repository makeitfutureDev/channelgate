// A typed setting command on Slack reaches the settings layer as the person typed it: runs of
// spaces and line breaks are kept (src/slack/message-normalize.js typedCommandArg), as on Teams
// and Google Chat. Driven through Slack's own message pipeline, not the registry's parser.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir, testLicenseEnv } from "./helpers.js";

ensureTestEnv();
const ROOT = realpathSync(tempDir("cg-slack-typed-"));
process.env.CG_FS_ROOT = ROOT;
const { useFakeRuntime } = await import("./runtime-fake.js");
const runtime = await useFakeRuntime();

const { defaultChannelMeta, getChannelMeta, saveChannelMeta, upsertChannelEntry, setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { parseSlashCommand, typedCommandArg } = await import("../src/slack/message-normalize.js");
const { processMessageEvent } = await import("../src/slack/message-pipeline.js");

const BOT = "BTYPED";
const ADMIN = "U_TYPED_ADMIN";
await setUser(ADMIN, { name: "Typed Admin", isAdmin: true, approved: true });
saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });
testLicenseEnv({ tier: "enterprise" });

const dir = (...parts: string[]) => { const at = path.join(ROOT, ...parts); mkdirSync(at, { recursive: true }); return realpathSync(at); };
const SPACED = dir("Work", "two  spaces");
const SINGLE = dir("Work", "two spaces");
const A = dir("Extra", "a");
const B = dir("Extra", "b");

type Loose = Record<string, unknown>;

async function slackChannel() {
  const channelId = "C_TYPED_1";
  const entry = await upsertChannelEntry(channelId, { name: "typed-settings", type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId, name: entry.name, type: "channel", isDM: false, platform: "slack" }), engine: "claude", template: "custom" });
  const messages: Loose[] = [];
  const client = {
    chat: { postMessage: async (message: Loose) => { messages.push(message); return { ok: true, ts: "bot.1" }; }, update: async () => ({ ok: true }) },
    apiCall: async () => ({ ok: true }),
    users: { info: async ({ user }: { user: string }) => ({ user: { id: user, real_name: "Typed Person" } }), list: async () => ({ members: [] }) },
    conversations: { info: async () => ({ channel: { id: channelId, is_channel: true, is_member: true } }), replies: async () => ({ messages: [] }), history: async () => ({ messages: [] }), members: async () => ({ members: [ADMIN], response_metadata: {} }) },
  };
  let seq = 0;
  const say = async (text: string) => {
    const ts = `2100.${String(++seq).padStart(3, "0")}`;
    await processMessageEvent({ type: "message", channel: channelId, channel_type: "channel", user: ADMIN, text: `<@${BOT}> ${text}`, ts, thread_ts: ts }, client, { botUserId: BOT });
    return String(messages.at(-1)?.text ?? "");
  };
  return { slug: entry.slug, say, meta: async () => (await getChannelMeta(entry.slug)) as Loose };
}

test("Slack's own commands still read the collapsed text; the registry's read it as typed", () => {
  assert.deepEqual(parseSlashCommand("/fork  look\nagain"), { cmd: "fork", arg: "look again" });
  assert.equal(typedCommandArg("/workdir  /srv/two  spaces  "), "/srv/two  spaces");
  assert.equal(typedCommandArg("/agent-examples One\nTwo"), "One\nTwo");
  assert.equal(typedCommandArg("/workdir"), "");
});

test("on Slack, a path with two spaces and one-per-line lists reach the setting as typed", async () => {
  const at = await slackChannel();
  const spawned = runtime.calls.spawn.length;
  assert.match(await at.say(`/workdir ${SPACED}`), new RegExp(`^✅ Work folder is now ${SPACED.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} for this conversation`));
  assert.equal((await at.meta()).workDir, SPACED);
  assert.notEqual(SPACED, SINGLE);
  assert.match(await at.say(`/folders rw ${A}\nro ${B}`), /^✅ Additional folders is now /);
  assert.deepEqual((await at.meta()).extraFolders, [{ path: A, mode: "rw" }, { path: B, mode: "ro" }]);
  assert.match(await at.say("/agent-examples Summarize issues\nDraft a note"), /^✅ Agent examples is now /);
  assert.deepEqual(((await at.meta()).agentDirectory as Loose).examples, ["Summarize issues", "Draft a note"]);
  // Slack's markup around a pasted link is not stored.
  assert.match(await at.say("/drive <https://drive.google.com/drive/folders/AbC123_-xyz>"), /^✅ Google Drive folder is now https:\/\/drive\.google\.com\/drive\/folders\/AbC123_-xyz for/);
  assert.equal((await at.meta()).syncDriveFolder, "https://drive.google.com/drive/folders/AbC123_-xyz");
  assert.equal(runtime.calls.spawn.length, spawned, "a setting command starts no engine");
});
