// The create-once CLAUDE.md a custom (real-project) work folder gets names the conversation's OWN
// chat system and kind (src/gateway/folders.js instructionsBody), never "this Slack channel" on every
// chat system; an unknown or missing platform is Slack's. The gateway-owned default folder treats
// both the old Slack stub and the current one as generated boilerplate (legacyChannelContent), and
// a file that already exists in a custom folder is never rewritten.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const ROOT = realpathSync(tempDir("cg-stub-root-"));
process.env.CG_FS_ROOT = ROOT;
const { ensureChannelFolder, splitGatewayBlock } = await import("../src/gateway/folders.js");
const { channelSeed } = await import("../src/gateway/channel-seed.ts");
const { workspaceFolder } = await import("../src/config/paths.js");

type Meta = Record<string, unknown>;
const project = (name: string) => {
  const at = path.join(ROOT, "Code", name);
  mkdirSync(at, { recursive: true });
  return realpathSync(at);
};
const read = (file: string) => readFileSync(file, "utf8");

const cases: { platform?: string; isDM?: boolean; type?: string; line: string }[] = [
  { platform: "slack", line: "You are a helpful assistant operating in this Slack conversation." },
  { platform: "msteams", line: "You are a helpful assistant operating in this Microsoft Teams conversation." },
  { platform: "googlechat", line: "You are a helpful assistant operating in this Google Chat conversation." },
  { platform: "nonesuch", line: "You are a helpful assistant operating in this Slack conversation." },
  { line: "You are a helpful assistant operating in this Slack conversation." },
  { platform: "msteams", isDM: true, line: "You are a helpful assistant operating in this Microsoft Teams direct message." },
  { platform: "slack", type: "im", line: "You are a helpful assistant operating in this Slack direct message." },
];

for (const [index, { platform, isDM, type, line }] of cases.entries()) {
  test(`a fresh custom folder's stub names its chat system (${platform ?? "no platform"}${isDM || type ? ", direct message" : ""})`, async () => {
    const slug = `stub-${index}`;
    const workDir = project(slug);
    const meta: Meta = { name: `Stub ${index}`, workDir, allowedMcps: [], ...(platform ? { platform } : {}), ...(isDM ? { isDM } : {}), ...(type ? { type } : {}) };
    await ensureChannelFolder(slug, meta);
    assert.equal(read(path.join(workDir, "CLAUDE.md")), `# Stub ${index}\n\n${line}\n`);
    assert.equal(read(path.join(workDir, "AGENTS.md")), read(path.join(workDir, "CLAUDE.md")), "AGENTS.md mirrors CLAUDE.md");
    assert.doesNotMatch(read(path.join(workDir, "CLAUDE.md")), /Slack channel/);
  });
}

test("an existing CLAUDE.md in a custom folder is never rewritten, the old Slack stub included", async () => {
  for (const [slug, content] of [
    ["stub-keep-own", "# My project\n\nBuild with make.\n"],
    ["stub-keep-old", "# Old\n\nYou are a helpful assistant operating in this Slack channel.\n"],
  ]) {
    const workDir = project(slug);
    writeFileSync(path.join(workDir, "CLAUDE.md"), content);
    await ensureChannelFolder(slug, { name: slug, workDir, platform: "googlechat", allowedMcps: [] });
    assert.equal(read(path.join(workDir, "CLAUDE.md")), content);
  }
});

for (const [label, stub] of [
  ["the old Slack stub", "You are a helpful assistant operating in this Slack channel."],
  ["the current conversation stub", "You are a helpful assistant operating in this Microsoft Teams conversation."],
  ["the current direct-message stub", "You are a helpful assistant operating in this Google Chat direct message."],
]) {
  test(`the default folder strips ${label} as generated content`, async () => {
    const slug = `stub-legacy-${label.replace(/\W+/g, "-")}`;
    const platform = "msteams";
    const folder = workspaceFolder(slug, platform);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "CLAUDE.md"), `# Legacy\n\n${stub}\n`);
    await ensureChannelFolder(slug, { name: "Legacy", platform, allowedMcps: [] });
    assert.equal(splitGatewayBlock(read(path.join(folder, "CLAUDE.md"))).rest.trim(), channelSeed("Legacy"));
  });
}

test("the default folder keeps channel content that only resembles a stub", async () => {
  const slug = "stub-legacy-kept";
  const platform = "googlechat";
  const folder = workspaceFolder(slug, platform);
  mkdirSync(folder, { recursive: true });
  const own = "# Legacy\n\nYou are a helpful assistant operating in this Google Chat conversation.\n\nAlways answer in French.";
  writeFileSync(path.join(folder, "CLAUDE.md"), `${own}\n`);
  await ensureChannelFolder(slug, { name: "Legacy", platform, allowedMcps: [] });
  assert.equal(splitGatewayBlock(read(path.join(folder, "CLAUDE.md"))).rest.trim(), own);
});

for (const [label, line] of [
  ["a one-line rule that starts like the stub", "You are a helpful assistant operating in this channel; always close the conversation."],
  ["a one-line rule naming its own kind of conversation", "You are a helpful assistant operating in this customer support conversation."],
  ["a one-line rule naming an unknown chat system", "You are a helpful assistant operating in this Discord direct message."],
]) {
  test(`the default folder keeps ${label} under its heading`, async () => {
    const slug = `stub-own-${label.replace(/\W+/g, "-")}`;
    const platform = "slack";
    const folder = workspaceFolder(slug, platform);
    mkdirSync(folder, { recursive: true });
    const own = `# Support\n\n${line}`;
    writeFileSync(path.join(folder, "CLAUDE.md"), `${own}\n`);
    await ensureChannelFolder(slug, { name: "Support", platform, allowedMcps: [] });
    assert.equal(splitGatewayBlock(read(path.join(folder, "CLAUDE.md"))).rest.trim(), own);
  });
}
