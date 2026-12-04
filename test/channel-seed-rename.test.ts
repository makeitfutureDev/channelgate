// QA CH-09 (2026-12-04): a channel's own CLAUDE.md section is seeded once with
// "# <name> — channel instructions". After a Slack rename that untouched seed kept the old name,
// and both engines then called the conversation by it. Provisioning now regenerates the section
// when — and only when — it is still exactly a gateway seed for some name; a section anyone
// edited (even one word) is never touched.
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

  await ensureChannelFolder(slug, { name: "new-channel-name", allowedMcps: [] });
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
  await ensureChannelFolder(slug, { name: "after", allowedMcps: [] });
  assert.match(ownSection(file), /^# #before — channel instructions/, "an edited section is preserved verbatim");
  assert.match(ownSection(file), /Always answer in Romanian\.$/);

  // A one-character edit of the seed itself also counts as a person's edit.
  const slug2 = "seed-rename-tweaked";
  const file2 = path.join(workspaceFolder(slug2, "slack"), "CLAUDE.md");
  await ensureChannelFolder(slug2, { name: "#before", allowedMcps: [] });
  writeFileSync(file2, readFileSync(file2, "utf8").replace("go below.", "go below!"));
  await ensureChannelFolder(slug2, { name: "after", allowedMcps: [] });
  assert.match(ownSection(file2), /^# #before — channel instructions/);
  assert.match(ownSection(file2), /go below!/);
});

test("refreshUntouchedSeed recognizes only an exact seed", () => {
  assert.equal(refreshUntouchedSeed(channelSeed("#a"), "b"), channelSeed("b"));
  assert.equal(refreshUntouchedSeed(channelSeed(""), "named-now"), channelSeed("named-now"), "the unnamed 'Channel' seed takes the name");
  assert.equal(refreshUntouchedSeed(channelSeed("b"), "b"), channelSeed("b"));
  const custom = `${channelSeed("#a")}\n\n- a rule`;
  assert.equal(refreshUntouchedSeed(custom, "b"), custom);
  assert.equal(refreshUntouchedSeed("# #a — channel instructions", "b"), "# #a — channel instructions", "a heading alone is not the seed");
  assert.equal(refreshUntouchedSeed("Only my rule.", "b"), "Only my rule.");
});
