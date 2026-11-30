// A conditional ("dm-on-match") schedule matches its prefix on the engine's OWN answer. A turn that
// moved to another license (same harness) or to the other harness prefixes a gateway note to the
// delivered `content`; that note must not hide a correct "FOUND: …" finding. Drives the real
// orchestrator against the stub CLIs for the answer/notes split, and the real scheduler for the
// match decision.
import path from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const fixtureBin = path.join(fileURLToPath(new URL("..", import.meta.url)), "test", "fixtures");
ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
await useFakeRuntime();
process.env.PATH = `${fixtureBin}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";

const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage, resetEngineCooldowns } = await import("../src/gateway/run.js");
const { createLicense } = await import("../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");
const { addSchedule, getSchedules, updateSchedule, deleteSchedule } = await import("../src/config/schedules.js");
const scheduler = await import("../src/gateway/scheduler.js");

after(() => scheduler.resetSchedulerState());

const jwt = () => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_account_id: "lic-match" } })).toString("base64url")}.fixture`;
const signedInLicense = (label) => {
  const record = createLicense({ kind: "codex-login", label, type: "business" });
  mkdirSync(licenseLoginHome(record.id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(record.id), "auth.json"), JSON.stringify({ tokens: { access_token: jwt(), refresh_token: "fixture-refresh", account_id: "lic-match" } }), { mode: 0o600 });
  return record;
};
const fresh = () => {
  resetEngineCooldowns();
  saveSettings({ engineLicenses: [], engine: "codex", enginePool: "", engineFallback: true, engineFallbackMode: "auto", engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
};
const channel = async (id, name, meta = {}) => {
  const entry = await upsertChannelEntry(id, { name, type: "im", isDM: true });
  await saveChannelMeta(entry.slug, { channelId: id, name: entry.name, type: "im", isDM: true, template: "custom", engine: "codex", cleanMode: true, allowNetwork: false, ...meta });
  return entry;
};
const turn = (channelId, authorId, text, threadKey) => runMessage({
  channelId, authorId, text, threadKey, origin: "schedule", preferCold: true,
  getFallbackContext: async () => "Conversation context\n\n",
});

test("a same-harness license move keeps the engine's own answer apart from the fallback note", async () => {
  fresh();
  const second = signedInLicense("Match seat");
  await setUser("U_MATCH_MOVE", { name: "Match Move", approved: true, isAdmin: false });
  await channel("D_MATCH_MOVE", "match-move", { licensePool: [second.id] });

  const result = await turn("D_MATCH_MOVE", "U_MATCH_MOVE", "CODEX_STUB_LIMIT_DEFAULT_LICENSE", "3001.010");
  assert.equal(result.engine, second.id);
  assert.equal(result.licenseSwitched, true);
  assert.match(result.content, /Codex hit its usage limit.*using Match seat/i, "the delivered reply still names the move");
  assert.doesNotMatch(result.content.trimStart(), /^Codex stub reply/, "the note is in front of the answer");
  assert.equal(typeof result.answerContent, "string");
  assert.match(result.answerContent.trimStart(), /^Codex stub reply/, "the answer itself starts where the model started it");
  assert.doesNotMatch(result.answerContent, /usage limit/i);
});

test("a cross-harness failover keeps the engine's own answer apart from the fallback note", async () => {
  fresh();
  const second = signedInLicense("Limited match seat");
  await setUser("U_MATCH_CROSS", { name: "Match Cross", approved: true, isAdmin: false });
  await channel("D_MATCH_CROSS", "match-cross", { licensePool: [second.id] });

  const result = await turn("D_MATCH_CROSS", "U_MATCH_CROSS", "CODEX_STUB_LIMIT_ALL_LICENSES", "3002.010");
  assert.equal(result.engine, "claude");
  assert.match(result.content, /could not answer — using Claude/);
  assert.match(result.answerContent.trimStart(), /^Stub engine reply/);
});

function slackFixture() {
  scheduler.resetSchedulerState();
  const posts = [];
  const client = {
    chat: { postMessage: async (body) => { posts.push(body); return { ok: true, ts: String(posts.length), channel: body.channel }; } },
    conversations: { open: async ({ users }) => ({ channel: { id: `D_${users}` } }) },
  };
  const timer = scheduler.startScheduler({ immediate: false, slack: { snapshot: () => ({ connected: true }), getClient: () => client } });
  return { posts, timer };
}

const NOTE = "⚠️ _Codex hit its usage limit — using Match seat for this turn._\n\n";

test("a conditional schedule still DMs a finding that a fallback note was put in front of", async () => {
  const now = Date.now();
  const sched = addSchedule({ channelId: "C_MATCH_NOTE", slug: "match-note", createdBy: "U_MATCH_CREATOR",
    intervalDays: 14, runAt: new Date(now - 60_000).toISOString(), delivery: "dm-on-match",
    matchPrefix: "FOUND:", prompt: "Check official docs", description: "Fallback match check" });
  updateSchedule(sched.id, { createdAt: new Date(now - 120_000).toISOString() });
  const { posts, timer } = slackFixture();
  try {
    let calls = 0;
    await scheduler.tick(now, { runner: async () => (calls++, { content: `${NOTE}FOUND: https://example.test/new`, answerContent: "FOUND: https://example.test/new", engine: "codex-lic-00000000", fellBack: true, licenseSwitched: true }) });
    assert.equal(calls, 1, "the schedule ran");
    assert.equal(posts.length, 1, "the creator is DM'd once");
    assert.equal(posts[0].channel, "D_U_MATCH_CREATOR");
    assert.match(posts[0].text, /usage limit/, "the delivered DM keeps the gateway note");
    assert.match(posts[0].text, /FOUND: https:\/\/example\.test\/new/);
    const row = getSchedules().find((r) => r.id === sched.id);
    assert.equal(row.enabled, false, "a finding stops future checks");
    assert.equal(row.lastStatus, "found");
  } finally {
    clearInterval(timer);
    deleteSchedule(sched.id);
  }
});

test("a fallback note alone never turns an ordinary result into a finding", async () => {
  const now = Date.now();
  const sched = addSchedule({ channelId: "C_MATCH_NONE", slug: "match-none", createdBy: "U_MATCH_CREATOR",
    intervalDays: 14, runAt: new Date(now - 60_000).toISOString(), delivery: "dm-on-match",
    matchPrefix: "⚠️", prompt: "Check official docs", description: "Fallback no-match check" });
  updateSchedule(sched.id, { createdAt: new Date(now - 120_000).toISOString() });
  const { posts, timer } = slackFixture();
  try {
    let calls = 0;
    await scheduler.tick(now, { runner: async () => (calls++, { content: `${NOTE}NO_UPDATE`, answerContent: "NO_UPDATE", engine: "codex-lic-00000000", fellBack: true }) });
    assert.equal(calls, 1, "the schedule ran");
    assert.deepEqual(posts, [], "the note in front of NO_UPDATE is not a finding");
    const row = getSchedules().find((r) => r.id === sched.id);
    assert.equal(row.enabled, true);
    assert.notEqual(row.lastStatus, "found");
  } finally {
    clearInterval(timer);
    deleteSchedule(sched.id);
  }
});

test("a saved result from before the split (no answerContent) still matches on its content", async () => {
  const now = Date.now();
  const sched = addSchedule({ channelId: "C_MATCH_OLD", slug: "match-old", createdBy: "U_MATCH_CREATOR",
    intervalDays: 14, runAt: new Date(now - 60_000).toISOString(), delivery: "dm-on-match",
    matchPrefix: "FOUND:", prompt: "Check official docs", description: "Legacy match check" });
  updateSchedule(sched.id, { createdAt: new Date(now - 120_000).toISOString() });
  const { posts, timer } = slackFixture();
  try {
    let calls = 0;
    await scheduler.tick(now, { runner: async () => (calls++, { content: "FOUND: legacy", engine: "claude" }) });
    assert.equal(calls, 1, "the schedule ran");
    assert.equal(posts.length, 1);
    assert.equal(getSchedules().find((r) => r.id === sched.id).enabled, false);
  } finally {
    clearInterval(timer);
    deleteSchedule(sched.id);
  }
});

test("a report block the model wrote before its answer does not hide the finding", async () => {
  const now = Date.now();
  const sched = addSchedule({ channelId: "C_MATCH_REPORT", slug: "match-report", createdBy: "U_MATCH_CREATOR",
    intervalDays: 14, runAt: new Date(now - 60_000).toISOString(), delivery: "dm-on-match",
    matchPrefix: "FOUND:", prompt: "Check official docs", description: "Report-first match check" });
  updateSchedule(sched.id, { createdAt: new Date(now - 120_000).toISOString() });
  const { posts, timer } = slackFixture();
  const report = "```automation-result\n{\"status\":\"succeeded\",\"summary\":\"checked\"}\n```\n";
  try {
    let calls = 0;
    await scheduler.tick(now, { runner: async () => (calls++, { content: `${NOTE}${report}FOUND: https://example.test/report`, answerContent: `${report}FOUND: https://example.test/report`, engine: "codex-lic-00000000", fellBack: true }) });
    assert.equal(calls, 1, "the schedule ran");
    assert.equal(posts.length, 1, "the creator is DM'd once");
    assert.match(posts[0].text, /FOUND: https:\/\/example\.test\/report/);
    assert.equal(getSchedules().find((r) => r.id === sched.id).enabled, false, "a finding stops future checks");
  } finally {
    clearInterval(timer);
    deleteSchedule(sched.id);
  }
});
