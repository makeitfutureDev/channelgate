// What the harness processes are actually started with when an organization admin's own live turn
// runs in an Admin-mode conversation, on every chat system and with both harnesses.
//
// The decision (gateway/run.js originMayEscalate + mayEscalate) is covered as a matrix in
// test/admin-escalation.test.ts. This file drives real turns through runMessage — a fake container
// backend that records every spawn, and the fake `claude` / `codex` CLIs from test/fixtures — and
// reads the argv each harness received:
//   • Slack, Teams and Google Chat alike: the admin's own turn escalates (Claude
//     --dangerously-skip-permissions, Codex --dangerously-bypass-approvals-and-sandbox);
//   • the admin's unattended runs (a restart replay: Slack's, and Teams' and Google Chat's re-run,
//     which run as `recovery` — test/teams-durable-intake.test.js, googlechat-restart-rerun) run
//     at the admin tier instead: no bypass flag,
//     prompts routed to the gateway (Claude) or to Codex's own reviewer, never to a card;
//   • everyone else, and every run the rank must not reach — a demoted author's replay, a linked
//     account of an admin, an unvouched run, a foreground origin aimed at another chat system's
//     conversation — gets neither.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
const scratch = String(ensureTestEnv());
process.env.CG_WORKSPACE_DIR = path.join(scratch, "admin-turn-workspaces");
const load = (name: string) => import(name);
// A valid operator Claude login, so a Claude turn reaches its spawn (gateway/claude-login.js).
{
  const { operatorClaudeConfigDir } = await load("../src/gateway/claude-login.js");
  const file = path.join(operatorClaudeConfigDir(), ".credentials.json");
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-admin-turn", expiresAt: Date.now() + 4 * 3600_000, refreshTokenExpiresAt: Date.now() + 20 * 24 * 3600_000 } }), { mode: 0o600 });
}

const { setUser, upsertChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { saveSettings } = await load("../src/config/settings.js");
const { runMessage, setRuntimeResolver } = await load("../src/gateway/run.js");
const { resolveRuntime } = await load("../src/runtimes/resolve.js");
const { readEvents } = await load("../src/util/logger.js");
const { requireForegroundOrigin } = await import("../src/gateway/origins.ts");
const { createFakeRuntimeBackend, fakeTarget } = await load("./runtime-fake.js");

type Spawn = { args: string[] };
type Backend = { calls: { spawn: Spawn[] } };

const ADMIN = { slack: "U_ATC_ADMIN", msteams: "29:atc-admin", googlechat: "atc-admin@example.com" } as const;
const MEMBER = { slack: "U_ATC_MEMBER", msteams: "29:atc-member", googlechat: "atc-member@example.com" } as const;
type Platform = keyof typeof ADMIN;
const PLATFORMS = Object.keys(ADMIN) as Platform[];
const CONVERSATION: Record<Platform, string> = { slack: "C_ATC_ADMIN", msteams: "teams:19:atc-admin@thread.tacv2", googlechat: "gchat:spaces/ATCADMIN" };
const ENGINES = ["claude", "codex"] as const;
type Engine = (typeof ENGINES)[number];
let threadSeq = 0;

saveSettings({ memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, codexEnabled: true });
for (const platform of PLATFORMS) {
  await setUser(ADMIN[platform], { name: `Admin ${platform}`, approved: true, isAdmin: true, ...(platform === "slack" ? {} : { platform }) });
  await setUser(MEMBER[platform], { name: `Member ${platform}`, approved: true, isAdmin: false, ...(platform === "slack" ? {} : { platform }) });
}

async function conversation(platform: Platform, engine: Engine, meta: Record<string, unknown> = {}) {
  const id = `${CONVERSATION[platform]}${engine === "codex" ? "x" : ""}`;
  const name = `atc-${platform}-${engine}`;
  const entry = await upsertChannelEntry(id, { name, type: "channel", platform });
  const full = { channelId: id, name, type: "channel", template: "custom", engine, allowedMcps: [], platform, adminMode: true, allowBash: true, ...meta };
  await saveChannelMeta(entry.slug, full);
  await mkdir(resolveRuntime(entry.slug, full).cwd, { recursive: true });
  return id;
}

// One turn; the argv of the single harness process it started, and its run_config record.
async function turn({ channelId, authorId, origin, untrustedPrincipal = false, threadKey = `atc.${++threadSeq}` }: { channelId: string; authorId: string; origin: string; untrustedPrincipal?: boolean; threadKey?: string }) {
  const backend: Backend = createFakeRuntimeBackend();
  setRuntimeResolver((slug: string, meta: unknown, options: unknown) => fakeTarget(backend, slug, meta, options));
  try {
    await runMessage({ channelId, authorId, text: "list the files here", threadKey, origin, untrustedPrincipal, preferCold: true });
  } finally { setRuntimeResolver(null); }
  assert.equal(backend.calls.spawn.length, 1, `${origin} ${channelId}: one harness process`);
  const config = (readEvents({ limit: 200 }) as Record<string, any>[])
    .find((event) => event.event === "run_config" && event.channel === channelId && event.threadKey === threadKey);
  assert.ok(config, "the turn recorded its run_config");
  return { argv: backend.calls.spawn[0].args.map(String), config };
}

const has = (argv: string[], flag: string) => argv.includes(flag);
const pair = (argv: string[], flag: string, value: string) => argv.some((arg, i) => arg === flag && argv[i + 1] === value);

function assertEscalated(engine: Engine, argv: string[], label: string) {
  if (engine === "claude") {
    assert.ok(has(argv, "--dangerously-skip-permissions"), `${label}: Claude runs with the bypass flag`);
    assert.ok(!has(argv, "--permission-prompt-tool"), `${label}: no prompt is routed anywhere`);
  } else {
    assert.ok(has(argv, "--dangerously-bypass-approvals-and-sandbox"), `${label}: Codex runs with the bypass flag`);
    assert.ok(pair(argv, "-c", `approval_policy="never"`), `${label}: Codex never asks`);
  }
}

function assertNotEscalated(engine: Engine, argv: string[], label: string) {
  assert.ok(!has(argv, "--dangerously-skip-permissions"), `${label}: no Claude bypass flag`);
  assert.ok(!has(argv, "--dangerously-bypass-approvals-and-sandbox"), `${label}: no Codex bypass flag`);
  if (engine === "claude") assert.ok(pair(argv, "--permission-prompt-tool", "mcp__gateway__permission_prompt"), `${label}: Claude routes prompts to the gateway`);
}

// The admin tier: prompts answered without a card. Claude's go to the gateway, which answers an
// admin author in an Admin channel itself (test/admin-turn-approval-cards.test.ts); Codex's go to
// its own automatic reviewer, with a writable sandbox inside the container.
function assertAdminTier(engine: Engine, argv: string[], config: Record<string, any>, label: string) {
  assertNotEscalated(engine, argv, label);
  assert.equal(config.dangerouslySkip, false, label);
  assert.equal(config.adminUnattended, true, `${label}: the admin tier`);
  assert.equal(config.autoMode, true, `${label}: prompts are auto-approved`);
  if (engine === "codex") {
    assert.ok(pair(argv, "-c", `approval_policy="on-request"`), `${label}: Codex asks its reviewer`);
    assert.ok(pair(argv, "-c", `approvals_reviewer="auto_review"`), `${label}: never a person`);
    assert.ok(pair(argv, "--sandbox", "danger-full-access"), `${label}: writable inside the container`);
  }
}

// A member (and every run the rank must not reach): no bypass, no admin tier, prompts to a card.
function assertMemberTier(engine: Engine, argv: string[], config: Record<string, any>, label: string) {
  assertNotEscalated(engine, argv, label);
  assert.equal(config.dangerouslySkip, false, label);
  assert.equal(config.adminUnattended, false, `${label}: no admin tier`);
  assert.equal(config.autoMode, false, `${label}: prompts are not auto-approved`);
  if (engine === "codex") assert.ok(pair(argv, "-c", `approval_policy="never"`), `${label}: Codex fails a prompt closed`);
}

test("an admin's own live turn in an Admin-mode conversation gets the bypass on Slack, Teams and Google Chat", async () => {
  for (const engine of ENGINES) for (const platform of PLATFORMS) {
    const channelId = await conversation(platform, engine);
    const origin = requireForegroundOrigin(platform);
    const label = `${engine} on ${platform}`;
    const admin = await turn({ channelId, authorId: ADMIN[platform], origin });
    assertEscalated(engine, admin.argv, `${label}, admin`);
    assert.equal(admin.config.dangerouslySkip, true, `${label}, admin`);
    const member = await turn({ channelId, authorId: MEMBER[platform], origin });
    assertMemberTier(engine, member.argv, member.config, `${label}, member`);
  }
});

test("outside Admin mode an admin's turn is an ordinary one on every chat system", async () => {
  for (const engine of ENGINES) for (const platform of PLATFORMS) {
    const channelId = await conversation(platform, engine, { adminMode: false });
    const { argv, config } = await turn({ channelId, authorId: ADMIN[platform], origin: requireForegroundOrigin(platform) });
    assertMemberTier(engine, argv, config, `${engine} on ${platform}, Worker channel`);
  }
});

test("rank is re-read at every spawn: a demoted author's next turn and its restart replay do not escalate", async (t) => {
  const demoted = "U_ATC_DEMOTED";
  t.after(() => setUser(demoted, { isAdmin: false }));
  for (const engine of ENGINES) {
    const channelId = await conversation("slack", engine);
    await setUser(demoted, { name: "Soon demoted", approved: true, isAdmin: true });
    const threadKey = `atc.demoted.${engine}`;
    assertEscalated(engine, (await turn({ channelId, authorId: demoted, origin: "slack_foreground", threadKey })).argv, `${engine}: while an admin`);
    await setUser(demoted, { isAdmin: false });
    // The same message replayed live, and the daemon's own restart replay of it (slack/run-recovery.ts).
    for (const origin of ["slack_foreground", "recovery"]) {
      const { argv, config } = await turn({ channelId, authorId: demoted, origin, threadKey });
      assertMemberTier(engine, argv, config, `${engine}: ${origin} after demotion`);
    }
  }
});

test("a restart replay never escalates, even for an author who is still an admin: it keeps the admin tier", async () => {
  for (const engine of ENGINES) for (const platform of PLATFORMS) {
    const channelId = await conversation(platform, engine);
    const { argv, config } = await turn({ channelId, authorId: ADMIN[platform], origin: "recovery" });
    assertAdminTier(engine, argv, config, `${engine} on ${platform}: recovery`);
  }
});

test("an account linked to an admin's account on another chat system has only its own rank", async (t) => {
  const slackOwner = "U_ATC_LINK_OWNER", teamsLinked = "29:atc-linked", chatLinked = "atc-linked@example.com";
  await setUser(teamsLinked, { name: "Linked Teams", approved: true, isAdmin: false, platform: "msteams" });
  await setUser(chatLinked, { name: "Linked Chat", approved: true, isAdmin: false, platform: "googlechat" });
  await setUser(slackOwner, { name: "Link owner", approved: true, isAdmin: true, activityIdentities: [teamsLinked, chatLinked] });
  t.after(() => setUser(slackOwner, { activityIdentities: [] }));
  const { personIdentities } = await import("../src/gateway/person-identities.ts");
  assert.deepEqual((await personIdentities(teamsLinked)).map((identity) => identity.userId).sort(), [chatLinked, slackOwner, teamsLinked].sort(), "the link is live");
  for (const engine of ENGINES) for (const [platform, authorId] of [["msteams", teamsLinked], ["googlechat", chatLinked]] as const) {
    const channelId = await conversation(platform, engine);
    const { argv, config } = await turn({ channelId, authorId, origin: requireForegroundOrigin(platform) });
    assertMemberTier(engine, argv, config, `${engine}: ${platform} account linked to a Slack admin`);
  }
  // And the other way round: a Slack account linked to a Teams admin's.
  const teamsOwner = "29:atc-link-admin", slackLinked = "U_ATC_LINKED_MEMBER";
  await setUser(slackLinked, { name: "Linked Slack", approved: true, isAdmin: false });
  await setUser(teamsOwner, { name: "Teams link owner", approved: true, isAdmin: true, platform: "msteams", activityIdentities: [slackLinked] });
  t.after(() => setUser(teamsOwner, { activityIdentities: [] }));
  for (const engine of ENGINES) {
    const { argv, config } = await turn({ channelId: await conversation("slack", engine), authorId: slackLinked, origin: "slack_foreground" });
    assertMemberTier(engine, argv, config, `${engine}: Slack account linked to a Teams admin`);
  }
});

test("a run nobody vouched for gets neither the bypass nor the admin tier, whoever it names", async () => {
  for (const engine of ENGINES) {
    for (const platform of PLATFORMS) {
      const channelId = await conversation(platform, engine);
      const { argv, config } = await turn({ channelId, authorId: ADMIN[platform], origin: requireForegroundOrigin(platform), untrustedPrincipal: true });
      assertMemberTier(engine, argv, config, `${engine} on ${platform}: unvouched`);
    }
    // A Teams meeting-transcript summary attributed to an admin organizer.
    const channelId = await conversation("msteams", engine);
    const { argv, config } = await turn({ channelId, authorId: ADMIN.msteams, origin: "msteams_meeting_transcript", untrustedPrincipal: true });
    assertMemberTier(engine, argv, config, `${engine}: meeting transcript`);
  }
});

test("a foreground origin vouches only for its own chat system's conversations", async () => {
  for (const engine of ENGINES) for (const platform of PLATFORMS) for (const other of PLATFORMS) {
    if (other === platform) continue;
    // Another chat system's foreground origin aimed at this chat system's conversation.
    const { argv, config } = await turn({ channelId: await conversation(platform, engine), authorId: ADMIN[platform], origin: requireForegroundOrigin(other) });
    assertNotEscalated(engine, argv, `${engine}: ${other} origin in a ${platform} conversation`);
    assert.equal(config.dangerouslySkip, false);
  }
});
