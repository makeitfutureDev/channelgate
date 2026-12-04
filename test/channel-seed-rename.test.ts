// QA CH-09 (2026-12-04): a channel's own CLAUDE.md section is seeded once with
// "# <name> — channel instructions". After a Slack rename that untouched seed kept the old name,
// and both engines then called the conversation by it. Provisioning now regenerates the section
// when — and only when — it is still exactly the seed the gateway wrote for the name it had stored
// before the rename; a section anyone edited (the heading alone included) is never touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { ensureChannelFolder, channelSeed, splitGatewayBlock, refreshUntouchedSeed } = await import("../src/gateway/folders.js");
const { workspaceFolder } = await import("../src/config/paths.js");

const ownSection = (file: string): string => splitGatewayBlock(readFileSync(file, "utf8")).rest.trim();

test("an untouched seed heading follows a channel rename", async () => {
  const slug = "seed-rename-probe";
  const file = path.join(workspaceFolder(slug, "slack"), "CLAUDE.md");
  await ensureChannelFolder(slug, { name: "#old-channel-name", allowedMcps: [] });
  assert.equal(ownSection(file), channelSeed("#old-channel-name"));

  await ensureChannelFolder(slug, { name: "new-channel-name", allowedMcps: [] }, { renamedFrom: "#old-channel-name" });
  const after = ownSection(file);
  assert.equal(after, channelSeed("new-channel-name"), "the seed now names the current channel");
  assert.doesNotMatch(readFileSync(file, "utf8"), /old-channel-name/, "the stale name is gone from the file");
  assert.equal(splitGatewayBlock(readFileSync(file, "utf8")).found, true, "the managed block is kept");

  // Unchanged name: nothing rewritten (byte-identical file).
  const before = readFileSync(file, "utf8");
  await ensureChannelFolder(slug, { name: "new-channel-name", allowedMcps: [] });
  assert.equal(readFileSync(file, "utf8"), before);
});

test("a section a person edited keeps its old heading after a rename", async () => {
  const slug = "seed-rename-edited";
  const file = path.join(workspaceFolder(slug, "slack"), "CLAUDE.md");
  await ensureChannelFolder(slug, { name: "#before", allowedMcps: [] });
  const edited = `${readFileSync(file, "utf8").replace(/\s+$/, "")}\n\n- Always answer in Romanian.\n`;
  writeFileSync(file, edited);
  await ensureChannelFolder(slug, { name: "after", allowedMcps: [] }, { renamedFrom: "#before" });
  assert.equal(ownSection(file), `${channelSeed("#before")}\n\n- Always answer in Romanian.`, "an edited section is preserved verbatim");

  // A one-character edit of the seed itself also counts as a person's edit.
  const slug2 = "seed-rename-tweaked";
  const file2 = path.join(workspaceFolder(slug2, "slack"), "CLAUDE.md");
  await ensureChannelFolder(slug2, { name: "#before", allowedMcps: [] });
  writeFileSync(file2, readFileSync(file2, "utf8").replace("go below.", "go below!"));
  await ensureChannelFolder(slug2, { name: "after", allowedMcps: [] }, { renamedFrom: "#before" });
  assert.equal(ownSection(file2), channelSeed("#before").replace("go below.", "go below!"));
});

test("refreshUntouchedSeed rewrites only the seed for the name the gateway stored", () => {
  assert.equal(refreshUntouchedSeed(channelSeed("#a"), "#a", "b"), channelSeed("b"));
  assert.equal(refreshUntouchedSeed(channelSeed(""), "", "named-now"), channelSeed("named-now"), "the unnamed 'Channel' seed takes the name");
  assert.equal(refreshUntouchedSeed(channelSeed("b"), "b", "b"), channelSeed("b"));
  assert.equal(refreshUntouchedSeed(channelSeed("My heading"), "#a", "b"), channelSeed("My heading"), "a heading-only edit is a person's edit");
  const custom = `${channelSeed("#a")}\n\n- a rule`;
  assert.equal(refreshUntouchedSeed(custom, "#a", "b"), custom);
  assert.equal(refreshUntouchedSeed("# #a — channel instructions", "#a", "b"), "# #a — channel instructions", "a heading alone is not the seed");
  assert.equal(refreshUntouchedSeed("Only my rule.", "#a", "b"), "Only my rule.");
});

// PR #472 review (2026-12-04): (1) a heading-only edit is a person's edit — the old refresh took
// channelSeed(<any name>) for untouched and reverted it on the next message; (2) on Slack the
// stored name never followed a rename, so the seed refresh never triggered there. Both paths now
// go through the shared core (conversation-name.ts), with the name the gateway itself had stored.
const { ensureRegistered } = await import("../src/slack/message-pipeline.js");
const ingest = await import("../src/platforms/ingest.js");
// The ingest module is JavaScript; its optional connector argument is untyped (inferred as null).
type NameConnector = { conversationName: () => Promise<string> };
const ensureConversation = ingest.ensureConversation as unknown as (message: unknown, connector?: NameConnector) => ReturnType<typeof ingest.ensureConversation>;
const { getChannelMeta } = await import("../src/config/store.js");
const { makeInbound } = await import("../src/platforms/inbound.js");

test("a heading-only edit is kept, with and without a rename", async () => {
  const slug = "seed-heading-edit";
  const file = path.join(workspaceFolder(slug, "slack"), "CLAUDE.md");
  await ensureChannelFolder(slug, { name: "#before", allowedMcps: [] });
  writeFileSync(file, readFileSync(file, "utf8").replace("# #before — channel instructions", "# Delivery team — channel instructions"));
  const edited = channelSeed("Delivery team");
  assert.equal(ownSection(file), edited);

  await ensureChannelFolder(slug, { name: "#before", allowedMcps: [] });
  assert.equal(ownSection(file), edited, "the next message does not revert the person's heading");
  await ensureChannelFolder(slug, { name: "#after", allowedMcps: [] }, { renamedFrom: "#before" });
  assert.equal(ownSection(file), edited, "a rename does not revert it either");
});

// A minimal Slack WebClient whose channel name is whatever `state.name` says right now.
function slackClient(state: { name: string; fail?: boolean }) {
  return {
    conversations: {
      info: async () => {
        if (state.fail) throw new Error("ratelimited");
        return { channel: { id: "C0SEEDREN1", name: state.name, is_private: false } };
      },
      members: async () => ({ members: [], response_metadata: {} }),
    },
    users: { info: async () => ({ user: { real_name: "Seed tester" } }) },
  };
}

test("Slack: a renamed channel's stored name and untouched seed follow the platform name", async () => {
  const state = { name: "seed-old-slack", fail: false };
  const client = slackClient(state);
  const event = { type: "message", channel: "C0SEEDREN1", channel_type: "channel", user: "U_SEED", ts: "1.1", text: "hi" };
  const first = await ensureRegistered(client, event);
  const file = path.join(workspaceFolder(first.entry.slug, "slack"), "CLAUDE.md");
  assert.equal(ownSection(file), channelSeed("#seed-old-slack"));

  state.name = "seed-new-slack";
  const renamed = await ensureRegistered(client, event);
  assert.equal(renamed.entry.slug, first.entry.slug, "the slug never changes");
  assert.equal(renamed.meta.name, "#seed-new-slack");
  assert.equal((await getChannelMeta(first.entry.slug)).name, "#seed-new-slack", "the stored name follows Slack");
  assert.equal(ownSection(file), channelSeed("#seed-new-slack"), "the untouched seed follows the rename");

  // A failed lookup falls back to the raw channel id: never adopted as the stored name.
  state.fail = true;
  await ensureRegistered(client, event);
  assert.equal((await getChannelMeta(first.entry.slug)).name, "#seed-new-slack");
  assert.equal(ownSection(file), channelSeed("#seed-new-slack"));
});

for (const platform of ["msteams", "googlechat"] as const) {
  test(`${platform}: a renamed conversation's untouched seed follows the platform name`, async () => {
    const input = { platform, conversationId: platform === "msteams" ? "19:seed-rename@thread.tacv2" : "gchat:spaces/SEEDRENAME", kind: "channel" };
    const message = makeInbound(input);
    const first = await ensureConversation(message, { conversationName: async () => "seed-old" });
    const file = path.join(workspaceFolder(first.entry.slug, platform), "CLAUDE.md");
    assert.equal(ownSection(file), channelSeed("seed-old"));
    await ensureConversation(message, { conversationName: async () => "seed-new" });
    assert.equal((await getChannelMeta(first.entry.slug)).name, "seed-new");
    assert.equal(ownSection(file), channelSeed("seed-new"));
  });
}
