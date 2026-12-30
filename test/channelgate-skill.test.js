import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { parseFrontmatter } from "../src/gateway/skills/frontmatter.js";
import { normalizeSkillFiles } from "../src/gateway/skills/files.js";
import { registerMemoryReadTools } from "../src/mcp/tools/channel-admin.js";

const root = path.resolve("src/gateway/skills/bundled/channelgate");

async function skillFiles(dir = root, prefix = "") {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) out.push(...await skillFiles(path.join(dir, entry.name), relative));
    else if (entry.isFile()) out.push({ path: relative, content: await readFile(path.join(dir, entry.name)) });
  }
  return out;
}

test("the ChannelGate skill is a valid, fully routed package", async () => {
  const files = normalizeSkillFiles(await skillFiles());
  const manifest = files.find((file) => file.path === "SKILL.md").content.toString("utf8");
  const { data, body } = parseFrontmatter(manifest);

  assert.equal(data.name, "channelgate");
  assert.equal(data.metadata.version, "3.7.0");
  assert.match(data.description, /device-login links/);
  assert.match(data.description, /Do not\s+use for ordinary work/);
  assert.match(data.description, /server sizing and hosting-provider choice/);

  const linked = new Set([...body.matchAll(/\]\((references\/[^)#]+\.md)\)/g)].map((match) => match[1]));
  const references = new Set(files.filter((file) => file.path.startsWith("references/")).map((file) => file.path));
  assert.deepEqual([...linked].sort(), [...references].sort(), "every reference must be routed from SKILL.md");

  for (const required of [
    "references/architecture-security.md",
    "references/credentials-connections.md",
    "references/mcp-skills.md",
    "references/channel-memory.md",
    "references/conversation-operations.md",
    "references/folder-headless.md",
    "references/hosting-sizing.md",
    "references/vpn-ssh-access.md",
  ]) assert.ok(references.has(required), `${required} is missing`);
});

test("the domain skill states the same conditional home grant as the operating guide", async () => {
  const skill = await readFile(path.join(root, "SKILL.md"), "utf8");
  const architecture = await readFile(path.join(root, "references/architecture-security.md"), "utf8");
  assert.match(skill, /operator-home mount ONLY while the\s+gateway-wide `containerFullAccessHome` switch is on/);
  assert.match(skill, /Host visibility follows the resolved mounts/);
  assert.doesNotMatch(skill, /Admin mode changes tool approval, not\s+mounts|other conversations are absent/);
  assert.match(architecture, /containerFullAccessHome/);
  assert.match(architecture, /No MCP tool can flip/);
  assert.match(architecture, /ONLY a current\s+organization admin's trusted run in an Admin\/Full-access channel/);
  assert.match(architecture, /trusted admin runtime scope, Admin\s+channel mode and gateway switch must all apply/);
  assert.match(architecture, /Non-admin members run in a separate project container/);
  assert.match(architecture, /including in an Admin channel; they receive no operator-home mount/);
  assert.doesNotMatch(architecture, /every admitted author can read/);
  assert.match(architecture, /\$HOME.*~.*remain that runtime's own channel HOME at `\/home\/agent`/);
  assert.doesNotMatch(architecture, /Modes are tool presets, never mount profiles/);
});

test("the hosting reference keeps the recommended server and the four providers", async () => {
  const guide = await readFile(path.join(root, "references/hosting-sizing.md"), "utf8");

  for (const fact of [/4 \*\*dedicated\*\* vCPU/, /\| RAM \| 16 GB \|/, /150 GB NVMe/, /Ubuntu 24\.04 LTS/,
    /Static public IPv4/, /`MAX_CONCURRENT_RUNS=4`/]) assert.match(guide, fact);
  for (const provider of [/Hetzner Cloud CCX23.*≈ €25/, /netcup VPS 2000 G12.*≈ €16/, /RoLeaf Enterprise.*≈ €32/,
    /Google Cloud `n4-standard-4`.*≈ \$159/]) assert.match(guide, provider);
  assert.match(guide, /estimates checked on 2026-09-22/);
  assert.match(guide, /re-check the provider page/);
});

test("the memory retrieval tools retain the gateway text response adapter", async () => {
  const handlers = new Map();
  const server = { registerTool(name, _schema, handler) { handlers.set(name, handler); } };
  const text = (value) => ({ content: [{ type: "text", text: value }] });
  registerMemoryReadTools(server, { slug: "", text });

  assert.deepEqual(
    await handlers.get("search_channel_memory")({ query: "containers" }),
    text("No channel context — can't search memory here."),
  );
  assert.deepEqual(
    await handlers.get("read_channel_memory")({ source: "MEMORY.md" }),
    text("No channel context — can't read memory here."),
  );
});

test("the ChannelGate skill defines deterministic Composio identity discovery", async () => {
  const guide = await readFile(path.join(root, "references/mcp-skills.md"), "utf8");

  assert.match(guide, /`composio-user`.*active requester's personal account/is);
  assert.match(guide, /`composio-agent`.*shared agent account/is);
  assert.match(guide, /Unrestricted reads and searches may use either\s+or both identities without asking which account/is);
  assert.match(guide, /Writes, sends and other state changes require the intended identity and connected\s+account/is);
  assert.match(guide, /Explicit account and record restrictions remain\s+binding/is);
  assert.match(guide, /Never substitute or silently fall back/is);
  assert.match(guide, /mcp__composio_user__/);
  // The search tool is the only side-effect-free existence check.
  assert.match(guide, /COMPOSIO_SEARCH_TOOLS.*toolkit_connection_statuses\[\]\.has_active_connection/is);
  assert.match(guide, /only side-effect-free existence check/i);
  // MANAGE_CONNECTIONS list initiates a pending connection, so it is never an inventory step.
  assert.match(guide, /COMPOSIO_MANAGE_CONNECTIONS` with `action: "list"` must\s+never be used for discovery or inventory/is);
  assert.match(guide, /creates a pending authorization \(`status: "initiated"`\)/i);
  assert.match(guide, /inventory request never authorizes initiating connections/i);
  // The retired instruction is gone: nothing confirms a toolkit through MANAGE_CONNECTIONS.
  assert.doesNotMatch(guide, /(confirm|verify|inspect|check)[^.]{0,160}COMPOSIO_MANAGE_CONNECTIONS/is);
});

test("both bundled skills keep device-code login in one live assistant turn", async () => {
  const domain = await readFile(path.join(root, "references/credentials-connections.md"), "utf8");
  const operating = await readFile(path.resolve("src/gateway/gateway-usage/SKILL.md"), "utf8");
  const procedure = await readFile(path.resolve("src/gateway/gateway-usage/references/cli-device-login.md"), "utf8");

  for (const text of [domain, operating, procedure]) {
    assert.match(text, /same\s+assistant\s+turn/i);
    assert.match(text, /commentary/i);
    assert.match(text, /60\s+seconds/i);
    assert.match(text, /CLI.*confirm/is);
  }
  assert.match(procedure, /provider token.*override/is);
  assert.match(procedure, /omit only.*subprocess/is);
  assert.match(procedure, /process\/session is unknown.*start a new login/is);
  assert.match(procedure, /identity\/status command/i);
  assert.match(procedure, /never as the final response/i);
});

test("the bundled skills state 0.7.3's access, sign-in and settings facts", async () => {
  const architecture = await readFile(path.join(root, "references/architecture-security.md"), "utf8");
  const operations = await readFile(path.join(root, "references/conversation-operations.md"), "utf8");
  const credentials = await readFile(path.join(root, "references/credentials-connections.md"), "utf8");
  const skills = await readFile(path.join(root, "references/mcp-skills.md"), "utf8");

  // The modes are three base modes plus two options; the file lists the mounted additional folders.
  assert.doesNotMatch(architecture, /Autonomous:/);
  assert.doesNotMatch(architecture, /leaves `additionalDirectories` empty/);
  assert.match(architecture, /Auto: tool requests are approved automatically/);
  assert.match(architecture, /Clean and the network switch are an organization admin's everywhere/);
  assert.match(architecture, /`workspace\.extraFolders`/);
  // An admin is the same on every chat system, with the recorded Teams/Google Chat sender limit.
  assert.match(architecture, /same standing on Slack, Microsoft Teams and Google Chat/);
  assert.match(architecture, /Known limit on Teams and Google Chat/);
  assert.match(architecture, /Pub\/Sub topic/);
  // Dashboards are served from commits; passkey changes need a recent sign-in or a step-up.
  assert.match(architecture, /verified Git objects\s+of the commit the gateway booted from/);
  assert.match(architecture, /passkey step-up within the last five/);

  assert.match(operations, /`list_settings` \/ `change_setting`/);
  assert.match(operations, /ONE list of selected catalog connections/);
  assert.match(operations, /`channel_connections`/);

  // The Claude login is the one resolver's precedence, and a channel's own Codex account is a license.
  assert.doesNotMatch(credentials, /Operator subscription\s+files and legacy setup-token settings are not relayed/);
  assert.doesNotMatch(credentials, /Runtime → Codex authentication can select/);
  assert.match(credentials, /`src\/gateway\/claude-login\.js`, first usable\s+wins/);
  assert.match(credentials, /operator's own `\$CLAUDE_CONFIG_DIR`\/`~\/\.claude`/);
  assert.match(credentials, /license limited to that conversation/);
  assert.match(credentials, /`add_credential` \/ `remove_credential` with type `secret`/);

  // composio-agent is the conversation's own token only.
  assert.match(skills, /no organization-wide default/);
  assert.doesNotMatch(skills, /then organization configuration/);
});

test("skill authoring is catalog-first everywhere, with the moved-aside recovery as shipped", async () => {
  const authoring = await readFile(path.resolve("src/gateway/skills/bundled/skill-authoring/SKILL.md"), "utf8");
  const skills = await readFile(path.join(root, "references/mcp-skills.md"), "utf8");
  for (const text of [authoring, skills]) {
    assert.match(text, /`skill` (tool )?\(?action `create`/);
    assert.match(text, /Do not install active skills by writing directly into `\.claude\/skills`, `\.agents\/skills`, or engine HOME skill folders/);
    assert.match(text, /`from_displaced: "<name>"` instead of `files` \(exactly one of the two\)/);
    assert.match(text, /The moved copy stays, so a refused create can be retried/);
    assert.match(text, /up to 10 names moved out of this conversation's skill folder, newest first/);
    // Nothing tells an agent to save a skill on disk.
    assert.doesNotMatch(text, /\b(save|write|put|install) (it|the skill|a skill|skills) (in|into|under) `?(~\/)?\.(claude|agents|codex)\/skills/i);
  }
});

test("the headless runner reference cites the flags the runners really pass", async () => {
  const { ensureTestEnv } = await import("./helpers.js");
  ensureTestEnv();
  const { buildClaudeArgs, buildPersistentArgs } = await import("../src/engines/claude.js");
  const runner = await readFile(path.resolve("src/gateway/skills/bundled/headless-app-creator/references/claude-runner.md"), "utf8");
  const sources = (await readFile(path.resolve("src/engines/claude.js"), "utf8")) + (await readFile(path.resolve("src/engines/codex-args.ts"), "utf8"));
  const full = {
    prompt: "hi", sessionId: "s", isNewSession: true, mcpConfig: "/tmp/mcp.json", strictMcp: true, dangerouslySkip: true,
    settingsFile: "/tmp/settings.json", model: "m", effort: "high", permissionPromptTool: "mcp__gateway__permission_prompt",
    pluginDirs: ["/tmp/p"], instructionFile: "/tmp/CLAUDE.md", disallowedTools: ["Bash"],
  };
  const emitted = new Set([
    ...buildClaudeArgs(full), ...buildClaudeArgs({ ...full, isNewSession: false }), ...buildClaudeArgs({ ...full, forkSourceSessionId: "f" }),
    ...buildPersistentArgs(full),
  ].filter((arg) => /^--?[a-zA-Z]/.test(arg)));
  for (const flag of emitted) assert.ok(runner.includes(flag), `${flag} is passed by the Claude runner but missing from claude-runner.md`);
  for (const [flag] of runner.matchAll(/(?<![\w-])--[a-z][a-zA-Z-]+/g)) {
    assert.ok(sources.includes(`"${flag}"`), `${flag} is cited in claude-runner.md but no runner passes it`);
  }
  assert.doesNotMatch(runner, /`src\/gateway\/run\.js`/);
});
