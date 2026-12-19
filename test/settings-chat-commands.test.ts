// The typed runtime commands with their scope word, on every chat system:
//   /model [channel] [harness] [model|default]
//   /license [channel] [any|name[, name…]|default]
//   /effort [channel] [level|default]
// Without `channel` they change one session's pin; with it, the conversation's default, through
// the settings layer's one audited channel write. What a session's change ANSWERS is pinned in
// test/settings-runtime-characterization.test.ts; here: the scope word, the conversation's
// default, both intakes of the registry, Slack's typed and native (slash) forms, and /help.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";
import type { CommandContext, CommandIntake, CommandReply, SessionLane } from "../src/gateway/commands.ts";

ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
const runtime = await useFakeRuntime();
const { saveSettings } = await import("../src/config/settings.js");
const { getChannelMeta, patchChannelMeta, setUser } = await import("../src/config/store.js");
const { createLicense, updateLicense } = await import("../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");
const { effortsForModel } = await import("../src/engines/registry.js");
const { COMMANDS } = await import("../src/gateway/commands.ts");
const { readRuntimeScope } = await import("../src/gateway/runtime-commands.ts");
const { saveSession } = await import("../src/gateway/sessions.js");
const { setThreadRuntimeOverrides, setThreadSudo } = await import("../src/gateway/thread-engine.js");
const { createConversationControls } = await import("../src/platforms/conversation-controls.js");
const { sessionCommandReplyText } = await import("../src/platforms/command-replies.ts");
const { GOOGLE_CHAT_HELP_TEXT } = await import("../src/platforms/googlechat/help.js");
const { TEAMS_HELP_TEXT } = await import("../src/platforms/msteams/help.js");
const { slackCommandReplyText, typedText } = await import("../src/slack/command-replies.ts");
const { HELP_TEXT } = await import("../src/slack/help.js");
const { processMessageEvent, runQueue } = await import("../src/slack/message-pipeline.js");
const { RUNTIME_NOT_APPROVED, RUNTIME_SUDO_THREAD, answerRuntimeSlashCommand } = await import("../src/slack/runtime-slash.ts");
const fx = await import("./fixtures/settings-fixture.ts");
const { PEOPLE, threadRows } = fx;

type Loose = Record<string, unknown>;
const BOT = "U0CHATCMDBOT";
const STRANGER = "U0CHATCMDSTRANGER";
await fx.seedPeople();
await setUser(STRANGER, { name: "Stranger", approved: false });

const jwt = () => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_account_id: "lic-test" } })).toString("base64url")}.fixture`;
function signedInLicense(label: string): { id: string } {
  const license = (createLicense as unknown as (input: Record<string, string>) => { id: string })({ kind: "codex-login", label, type: "business" });
  mkdirSync(licenseLoginHome(license.id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(license.id), "auth.json"), JSON.stringify({ tokens: { access_token: jwt(), refresh_token: "fixture-refresh", account_id: "lic-test" } }), { mode: 0o600 });
  return license;
}
// Codex with three licenses: its own sign-in, "Work", and one an administrator labelled "channel".
saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6.1-terra" });
const work = signedInLicense("Work"), labelledChannel = signedInLicense("channel");
const CODEX_EFFORTS = effortsForModel("codex", "gpt-6.1-terra") as string[];
/** One license under another label for the length of `during`. */
async function relabelled<T>(license: { id: string }, label: string, was: string, during: () => Promise<T>): Promise<T> {
  const rename = updateLicense as unknown as (id: string, input: { label: string }) => unknown;
  rename(license.id, { label });
  try { return await during(); } finally { rename(license.id, { label: was }); }
}

const stored = async (slug: string) => { const meta = (await getChannelMeta(slug)) as Loose; return { engine: meta.engine, licensePool: meta.licensePool, model: meta.model, effort: meta.effort }; };
const defaultAudits = (slug: string) => fx.events("channel_meta_changed").filter((row) => row.slug === slug).map((row) => [row.author, row.data.source]);
const pinAudits = (slug: string) => fx.events("thread_setting_changed").filter((row) => row.slug === slug).map((row) => [row.author, row.data.source]);
const lane = (state: { active?: boolean } = {}) => ({
  work: () => ({ active: state.active ? [{ author: "U0SOMEBODY", kind: "turn" }] : [], clearing: false }),
  waiting: async () => ({ count: 0, authors: [] as string[] }),
  reset: async () => {},
}) as unknown as SessionLane;
/** One typed command through the registry, as an intake hands it over. */
async function type(intake: CommandIntake, at: { channelId: string; slug: string }, text: string, options: { sessionKey?: string; busy?: boolean; actor?: string } = {}) {
  const invocation = COMMANDS.parse(text, intake);
  if (!invocation) return null;
  const replies: CommandReply[] = [];
  const context: CommandContext = { intake, channelId: at.channelId, slug: at.slug, sessionKey: options.sessionKey ?? "root", actor: options.actor ?? PEOPLE.member, isAdmin: false,
    meta: (await getChannelMeta(at.slug)) as Loose, lane: lane({ active: options.busy }) };
  await COMMANDS.dispatch(invocation, context, async (reply) => { replies.push(reply); });
  assert.equal(replies.length, 1, text);
  return replies[0];
}

test("the scope word: `channel` first, in any case, is always the scope; everything else is about the session", () => {
  const read = (text: string) => { const { scope, value } = readRuntimeScope(text); return [scope, value]; };
  for (const [text, expected] of [
    ["", ["thread", ""]],
    ["high", ["thread", "high"]],
    ["default", ["thread", "default"]],
    ["any", ["thread", "any"]],
    ["codex gpt-6.1-terra", ["thread", "codex gpt-6.1-terra"]],
    ["channel", ["channel", ""]],
    ["  Channel  ", ["channel", ""]],
    ["CHANNEL high", ["channel", "high"]],
    ["channel default", ["channel", "default"]],
    ["channel any", ["channel", "any"]],
    ["channel  codex   gpt-6.1-terra", ["channel", "codex   gpt-6.1-terra"]],
    ["channel Work, Spare", ["channel", "Work, Spare"]],
    // The word is the scope even where a license carries it as its name: what follows it is the value.
    ["channel channel", ["channel", "channel"]],
    // Only the whole first word: a name that merely begins with it, or a list, is a value.
    ["channels", ["thread", "channels"]],
    ["channel, Work", ["thread", "channel, Work"]],
    ["channel-default", ["thread", "channel-default"]],
    // Later in the text it is never the scope.
    ["high channel", ["thread", "high channel"]],
    ["default channel", ["thread", "default channel"]],
  ] as const) assert.deepEqual(read(text), expected, JSON.stringify(text));
});

for (const intake of ["platform-ingest", "slack-pipeline"] as const) {
  test(`the grammar on ${intake}: a session's pin without the word, the conversation's default with it`, async () => {
    const at = await fx.channel({ engine: "codex" });
    const kind = async (text: string, options = {}) => (await type(intake, at, text, options))?.kind;

    // Nothing after the name, or after `channel`: what applies and the choices; nothing is stored.
    assert.deepEqual([await kind("/model"), await kind("/license"), await kind("/effort")], ["model", "license", "effort"]);
    assert.deepEqual([await kind("/model channel"), await kind("/LICENSE Channel"), await kind("/effort CHANNEL")], ["model-default", "license-default", "effort-default"]);
    const shown = await type(intake, at, "/license channel");
    assert.equal(shown?.kind === "license-default" && shown.licenses?.map((item) => item.label).join(), "Default sign-in,Work,channel");
    assert.deepEqual([threadRows(at.slug, "root"), await stored(at.slug)], [{}, { engine: "codex", licensePool: "", model: "", effort: "" }]);

    // Without the word: this session's pin, and the conversation's default is untouched.
    assert.deepEqual(await type(intake, at, "/model gpt-6.2-sol"), { kind: "model-saved", selection: "Codex · Default sign-in", model: "gpt-6.2-sol" });
    assert.deepEqual(await type(intake, at, "/effort high"), { kind: "effort-saved", effort: "high" });
    assert.deepEqual(await type(intake, at, "/license Work"), { kind: "license-saved", selection: "Codex · Work", inherited: false });
    assert.deepEqual(threadRows(at.slug, "root"), { engine: work.id, model: "gpt-6.2-sol", effort: "high" });
    assert.deepEqual(await stored(at.slug), { engine: "codex", licensePool: "", model: "", effort: "" });
    assert.deepEqual(defaultAudits(at.slug), []);

    // With the word: the conversation's default, through the audited channel write; another
    // session's pins are not reset, and a session without pins has nothing to name.
    const fresh = { sessionKey: "another" };
    assert.deepEqual(await type(intake, at, "/model channel codex gpt-6.1-terra", fresh), { kind: "model-default-saved", selection: "Codex · Default sign-in", model: "gpt-6.1-terra", keeps: [] });
    assert.deepEqual(await type(intake, at, "/effort Channel max", fresh), { kind: "effort-default-saved", effort: "max", keeps: [] });
    assert.deepEqual(await type(intake, at, "/license channel any", fresh), { kind: "license-default-saved", selection: "Codex · any license", inherited: false, keeps: [] });
    assert.deepEqual(await stored(at.slug), { engine: "codex", licensePool: "any", model: "gpt-6.1-terra", effort: "max" });
    assert.deepEqual(defaultAudits(at.slug), [[PEOPLE.member, "chat-command"], [PEOPLE.member, "chat-command"], [PEOPLE.member, "chat-command"]]);
    assert.deepEqual(threadRows(at.slug, "root"), { engine: work.id, model: "gpt-6.2-sol", effort: "high" }, "the other session keeps its pins");
    assert.deepEqual(threadRows(at.slug, "another"), {}, "a conversation default pins nothing");

    // A license an administrator labelled `channel`: the word alone is the scope, so the license
    // is chosen by its number or its id (or, for the conversation, after the scope word).
    assert.equal(await kind("/license channel", fresh), "license-default");
    assert.deepEqual(await type(intake, at, "/license 3", fresh), { kind: "license-saved", selection: "Codex · channel", inherited: false });
    assert.equal(threadRows(at.slug, "another").engine, labelledChannel.id);
    // (The session asked from was pinned to that one license: the new default applies to it too,
    // so its own pin is dropped and the answer says so.)
    assert.deepEqual(await type(intake, at, `/license channel ${labelledChannel.id}, Work`, fresh), { kind: "license-default-saved", selection: "Codex · channel, then Work", inherited: false,
      keeps: [], session: { kind: "follows" } });
    assert.deepEqual(threadRows(at.slug, "another"), {}, "the session the default was typed in follows it");
    assert.deepEqual(await type(intake, at, "/license channel channel", fresh), { kind: "license-default-saved", selection: "Codex · channel", inherited: false, keeps: [] });
    assert.equal((await stored(at.slug)).engine, labelledChannel.id);

    // `default` always means "follow the level above": the session follows the conversation, the
    // conversation the gateway.
    assert.deepEqual(await type(intake, at, "/license default", fresh), { kind: "license-saved", selection: "Codex · channel", inherited: true });
    assert.deepEqual(threadRows(at.slug, "another"), {});
    assert.deepEqual(await type(intake, at, "/effort channel default", fresh), { kind: "effort-default-saved", effort: "", keeps: [] });
    assert.deepEqual(await type(intake, at, "/model channel default", fresh), { kind: "model-default-saved", selection: "Codex · channel", model: "", keeps: [] });
    assert.deepEqual(await type(intake, at, "/license channel default", fresh), { kind: "license-default-saved", selection: "Claude Code", inherited: true, keeps: [] });
    assert.deepEqual(await stored(at.slug), { engine: "", licensePool: "", model: "", effort: "" });

    // A refusal is the same at either scope, and stores nothing.
    const before = defaultAudits(at.slug).length;
    assert.equal(await kind("/effort channel no-such-level", fresh), "effort-unknown");
    // (The usage line names the form that was typed: following it must not change a session instead.)
    assert.equal(await kind("/model channel codex sonnet", fresh), "model-default-usage");
    assert.equal(await kind("/model codex sonnet", fresh), "model-usage");
    assert.equal(await kind("/license channel Nobody", fresh), "license-single", "the conversation is on Claude Code again, which has one license");
    assert.equal(defaultAudits(at.slug).length, before);
  });
}

test("a conversation default changed from inside a session applies to that session too, and the answer says what happened to it", async () => {
  const at = await fx.channel({ engine: "claude" });
  const pin = (values: Loose) => (setThreadRuntimeOverrides as unknown as (slug: string, key: string, values: Loose) => void)(at.slug, "root", values);
  pin({ engine: "claude", model: "opus", effort: "high" });

  // A harness word alone picks the harness, with every license of it that is usable here. The
  // session it was typed in held its own harness, model and effort: all dropped, so it follows.
  const model = await type("platform-ingest", at, "/model channel codex gpt-6.1-terra");
  assert.deepEqual(model, { kind: "model-default-saved", selection: "Codex · Default sign-in, then Work, channel", model: "gpt-6.1-terra", keeps: [], session: { kind: "follows" } });
  assert.equal(sessionCommandReplyText(model!), "Conversation default harness: Codex · Default sign-in, then Work, channel; model: gpt-6.1-terra. "
    + "This session’s own harness, license, model and effort were cleared: it follows the conversation’s default now.");
  assert.equal(slackCommandReplyText(model!), "Conversation default harness: Codex · Default sign-in, then Work, channel; model: gpt-6.1-terra. "
    + "This thread’s own harness, license, model and effort were cleared: it follows the conversation’s default now.");
  // The card and the dialog that replay `/model …` tell a session's change by this prefix: a
  // conversation's answer never starts with it.
  assert.doesNotMatch(sessionCommandReplyText(model!) || "", /^Session harness:/);
  assert.deepEqual(threadRows(at.slug, "root"), {});

  // A session that holds nothing of its own has nothing to drop: the answer names nothing.
  const license = await type("platform-ingest", at, "/license channel Work");
  assert.deepEqual(license, { kind: "license-default-saved", selection: "Codex · Work", inherited: false, keeps: [] });

  // A model or an effort alone drops only the session's own model and effort: the license it is
  // set to itself stays, and the answer names it.
  pin({ engine: "claude", model: "opus", effort: "high" });
  const effort = await type("platform-ingest", at, "/effort channel low");
  assert.deepEqual(effort, { kind: "effort-default-saved", effort: "low", keeps: [], session: { kind: "values" } });
  assert.equal(sessionCommandReplyText(effort!), "Conversation default effort: low. This session’s own model and effort were cleared: it follows the conversation’s default for them now.");
  assert.deepEqual(threadRows(at.slug, "root"), { engine: "claude" });
  const named = await type("platform-ingest", at, "/model channel gpt-6.1-terra");
  assert.deepEqual(named, { kind: "model-default-saved", selection: "Codex · Work", model: "gpt-6.1-terra", keeps: [{ setting: "harness", value: "Claude Code", why: "pin" }] });

  // A session whose live engine session was started on another license than the default now
  // names is set to the new selection itself: unpinned it would stay where it started.
  await saveSession(at.slug, "live", "live-session", "claude");
  const moved = await type("platform-ingest", at, "/license channel Work", { sessionKey: "live" });
  assert.deepEqual(moved, { kind: "license-default-saved", selection: "Codex · Work", inherited: false, keeps: [], session: { kind: "moved", selection: "Codex · Work" } });
  assert.equal(slackCommandReplyText(moved!), "Conversation default license: Codex · Work. This thread was started on another license, so it is now set to Codex · Work itself and starts a fresh session there with its next message.");
  assert.deepEqual(threadRows(at.slug, "live"), { engine: work.id });

  assert.deepEqual(await stored(at.slug), { engine: work.id, licensePool: "", model: "gpt-6.1-terra", effort: "low" });
  // A session of the same conversation without pins follows the new default: nothing to name.
  assert.deepEqual(await type("platform-ingest", at, "/effort channel medium", { sessionKey: "unpinned" }), { kind: "effort-default-saved", effort: "medium", keeps: [] });
  assert.equal(sessionCommandReplyText({ kind: "effort-default-saved", effort: "medium", keeps: [] }), "Conversation default effort: medium.");
  // One row for each session change the default made, by the person and the door that made it.
  assert.deepEqual(pinAudits(at.slug), Array(3).fill([PEOPLE.member, "chat-command"]));
});

test("while the session works: its own pin and the conversation's default are both saved, and a pin's answer says when it applies", async () => {
  const at = await fx.channel({ engine: "claude" });
  const busy = { busy: true };
  // A value that is wrong is refused for what it is.
  assert.equal((await type("platform-ingest", at, "/effort no-such-level", busy))?.kind, "effort-unknown");
  assert.equal((await type("slack-pipeline", at, "/model not-a-model", busy))?.kind, "model-usage");
  // Antigravity's own id is a license-only template: with no license of it, the remedy, and nothing saved.
  assert.deepEqual(await type("slack-pipeline", at, "/model agy", busy), { kind: "said", text: "Antigravity runs through an added license. An organization admin adds one on the gateway's Licenses page, then picks Antigravity again." });
  assert.deepEqual([threadRows(at.slug, "root"), defaultAudits(at.slug)], [{}, []]);
  // A valid one is saved: the request that is running finishes on what it started with.
  assert.deepEqual(await type("platform-ingest", at, "/effort high", busy), { kind: "effort-saved", effort: "high", working: true });
  const moved = await type("slack-pipeline", at, "/model codex", busy);
  assert.deepEqual([moved?.kind, (moved as { working?: true }).working], ["model-saved", true]);
  assert.equal(threadRows(at.slug, "root").engine, "codex");
  assert.deepEqual(await type("platform-ingest", at, "/license default", busy), { kind: "license-saved", selection: "Claude Code", inherited: true, working: true });
  assert.deepEqual(await type("platform-ingest", at, "/effort high"), { kind: "effort-saved", effort: "high" });
  assert.deepEqual(threadRows(at.slug, "root"), { effort: "high" });
  const applies = "the request that is running finishes on what it started with. Requests already queued here, and every later message, use the new setting.";
  assert.equal(sessionCommandReplyText({ kind: "effort-saved", effort: "high", working: true }), `Session effort: high. This session is working: ${applies}`);
  assert.equal(slackCommandReplyText({ kind: "effort-saved", effort: "high", working: true }), `Thread effort: high. This thread is working: ${applies}`);
  assert.equal(sessionCommandReplyText({ kind: "model-saved", selection: "Codex", model: "", working: true }), `Session harness: Codex; model: inherited default. This session is working: ${applies}`);
  assert.equal(slackCommandReplyText({ kind: "license-saved", selection: "Codex · Work", inherited: false, working: true }), `Thread license: Codex · Work. This thread is working: ${applies}`);
  assert.equal(sessionCommandReplyText({ kind: "effort-saved", effort: "high" }), "Session effort: high.");
  // Reading is never refused, and the conversation's default takes effect for later requests.
  assert.equal((await type("platform-ingest", at, "/effort", busy))?.kind, "effort");
  assert.equal((await type("platform-ingest", at, "/effort channel no-such-level", busy))?.kind, "effort-unknown");
  // Typed in the working session, the default also resets that session (it held an effort of
  // its own): the answer says what happened to it and, last, when that applies.
  const reset = await type("platform-ingest", at, "/effort channel xhigh", busy);
  assert.deepEqual(reset, { kind: "effort-default-saved", effort: "xhigh", keeps: [], session: { kind: "values" }, working: true });
  assert.equal(sessionCommandReplyText(reset!), `Conversation default effort: xhigh. This session’s own model and effort were cleared: it follows the conversation’s default for them now. This session is working: ${applies}`);
  assert.equal(slackCommandReplyText(reset!), `Conversation default effort: xhigh. This thread’s own model and effort were cleared: it follows the conversation’s default for them now. This thread is working: ${applies}`);
  assert.equal((await stored(at.slug)).effort, "xhigh");
  // The session holds nothing of its own any more, so the next default changes nothing in it: no sentence about work.
  assert.deepEqual(await type("platform-ingest", at, "/effort channel high", busy), { kind: "effort-default-saved", effort: "high", keeps: [] });
  // A conversation that was never stored has no default to change: a settings change creates no record.
  const replies: CommandReply[] = [];
  await COMMANDS.dispatch({ name: "effort", arg: "channel high" }, { intake: "platform-ingest", channelId: "teams:19:never-stored@thread.v2", slug: "chat-commands-never-stored", sessionKey: "root",
    actor: PEOPLE.member, isAdmin: false, meta: { engine: "claude" }, lane: lane() }, async (reply) => { replies.push(reply); });
  assert.deepEqual(replies, [{ kind: "said", text: "This conversation has no settings to change yet." }]);
  assert.equal(await getChannelMeta("chat-commands-never-stored"), null);
});

test("a model alone leaves a conversation that follows the gateway where it is: no license of its own, and the gateway's licenses to move to still apply", async () => {
  saveSettings({ engine: "codex", enginePool: "any" });
  try {
    const at = await fx.channel({ engine: "" });
    const untouched = { engine: "", licensePool: "", model: "", effort: "" };
    const changedKeys = () => fx.events("channel_meta_changed").filter((row) => row.slug === at.slug).map((row) => row.data.keys);
    const shown = await type("platform-ingest", at, "/model channel");
    assert.equal(shown?.kind === "model-default" && shown.selection, "Codex · any license");

    // `default` on a conversation with no model of its own asks for what it already has: nothing is written.
    assert.deepEqual(await type("platform-ingest", at, "/model channel default"), { kind: "model-default-saved", selection: "Codex · any license", model: "", keeps: [] });
    assert.deepEqual([await stored(at.slug), changedKeys()], [untouched, []]);

    // A model alone: only the model is stored. The conversation still names no license, so it
    // keeps following the gateway's — with every license a turn there may move to.
    assert.deepEqual(await type("platform-ingest", at, "/model channel gpt-6.2-sol"), { kind: "model-default-saved", selection: "Codex · any license", model: "gpt-6.2-sol", keeps: [] });
    assert.deepEqual([await stored(at.slug), changedKeys()], [{ ...untouched, model: "gpt-6.2-sol" }, [["model"]]]);
    // The model is judged against the license that runs, and an effort the conversation holds stays while it fits.
    assert.equal((await type("platform-ingest", at, "/model channel sonnet"))?.kind, "model-default-usage");
    assert.deepEqual(await type("platform-ingest", at, "/effort channel high"), { kind: "effort-default-saved", effort: "high", keeps: [] });
    assert.deepEqual(await type("slack-pipeline", at, "/model channel gpt-6.1-terra"), { kind: "model-default-saved", selection: "Codex · any license", model: "gpt-6.1-terra", keeps: [] });
    assert.deepEqual(await stored(at.slug), { ...untouched, model: "gpt-6.1-terra", effort: "high" });
    assert.deepEqual(await type("platform-ingest", at, "/model channel default"), { kind: "model-default-saved", selection: "Codex · any license", model: "", keeps: [] });
    assert.deepEqual(await stored(at.slug), { ...untouched, effort: "high" });
    assert.deepEqual(changedKeys(), [["model"], ["effort"], ["model"], ["model"]]);

    // The gateway's default moves: the conversation moves with it, because it never left.
    saveSettings({ engine: "claude", enginePool: "" });
    assert.equal(((await type("platform-ingest", at, "/model channel")) as { selection?: string }).selection, "Claude Code");
    saveSettings({ engine: "codex", enginePool: "any" });

    // A harness word is a pick: then the conversation has a selection of its own.
    assert.deepEqual(await type("platform-ingest", at, "/model channel codex gpt-6.2-sol"), { kind: "model-default-saved", selection: "Codex · any license", model: "gpt-6.2-sol", keeps: [] });
    assert.deepEqual(await stored(at.slug), { engine: "codex", licensePool: "any", model: "gpt-6.2-sol", effort: "high" });
    // From there a model alone keeps that selection, as before.
    assert.deepEqual(await type("platform-ingest", at, "/model channel gpt-6.1-terra"), { kind: "model-default-saved", selection: "Codex · any license", model: "gpt-6.1-terra", keeps: [] });
    assert.deepEqual(await stored(at.slug), { engine: "codex", licensePool: "any", model: "gpt-6.1-terra", effort: "high" });

    // A direct message that follows a template is the same: the model becomes its own, the
    // license stays the template's.
    saveSettings({ dmTemplates: { user: { engine: work.id } } });
    const dm = await fx.directMessage();
    await patchChannelMeta(dm.slug, () => ({ template: "user", engine: "" }));
    assert.deepEqual(await type("platform-ingest", dm, "/model channel gpt-6.2-sol", { actor: PEOPLE.owner }), { kind: "model-default-saved", selection: "Codex · Work", model: "gpt-6.2-sol", keeps: [] });
    assert.deepEqual(await stored(dm.slug), { ...untouched, model: "gpt-6.2-sol" });
  } finally { saveSettings({ engine: "claude", enginePool: "", dmTemplates: {} }); }
});

test("a license whose whole name begins with the scope word is never guessed: nothing changes and the answer names it by its id", async () => {
  const at = await fx.channel({ engine: "codex" });
  await relabelled(labelledChannel, "Channel sales", "channel", async () => {
    const asked = { kind: "license-scope-word", license: { id: labelledChannel.id, label: "Channel sales" } };
    for (const intake of ["platform-ingest", "slack-pipeline"] as const) {
      // The text a person types to pin their own session to that license: `channel` is the scope
      // word and `sales` is a part of the same name, so it would become everybody's default.
      assert.deepEqual(await type(intake, at, "/license Channel sales"), asked);
      assert.deepEqual(await type(intake, at, "/license  channel   SALES "), asked);
    }
    assert.deepEqual([threadRows(at.slug, "root"), await stored(at.slug), defaultAudits(at.slug)], [{}, { engine: "codex", licensePool: "", model: "", effort: "" }, []]);
    assert.equal(sessionCommandReplyText(asked as CommandReply), `“Channel sales” is the name of a license here, and the word \`channel\` first means the conversation’s default, so nothing was changed. `
      + `Name that license by its id: /license ${labelledChannel.id} for this session, /license channel ${labelledChannel.id} for the conversation’s default.`);
    assert.equal(slackCommandReplyText(asked as CommandReply), `“Channel sales” is the name of a license here, and the word \`channel\` first means the conversation’s default, so nothing was changed. `
      + `Name that license by its id: /license ${labelledChannel.id} for one thread, /license channel ${labelledChannel.id} for the conversation’s default.`);
    // By its id (or its number) it is chosen at either scope; any other text after the word is the value.
    assert.deepEqual(await type("platform-ingest", at, `/license ${labelledChannel.id}`), { kind: "license-saved", selection: "Codex · Channel sales", inherited: false });
    assert.deepEqual(await type("platform-ingest", at, "/license channel Work", { sessionKey: "another" }), { kind: "license-default-saved", selection: "Codex · Work", inherited: false, keeps: [] });
    assert.deepEqual(await type("platform-ingest", at, "/license channel 3", { sessionKey: "another" }), { kind: "license-default-saved", selection: "Codex · Channel sales", inherited: false, keeps: [] });
    assert.equal((await type("platform-ingest", at, "/license channel"))?.kind, "license-default");
  });
});

test("a conversation-scope refusal names the conversation form of the command on every chat system", () => {
  const usage = "Use /model channel [harness] [model|default] with a model belonging to that harness.";
  assert.equal(sessionCommandReplyText({ kind: "model-default-usage" }), usage);
  assert.equal(slackCommandReplyText({ kind: "model-default-usage" }), usage);
  assert.equal(sessionCommandReplyText({ kind: "model-usage" }), "Use /model [harness] [model|default] with a model belonging to that harness.");
});

// ── Microsoft Teams and Google Chat: the shared ingest ────────────────────────────────────────
for (const [label, prefix] of [["Microsoft Teams", "teams:19:"], ["Google Chat", "googlechat:spaces/"]] as const) {
  test(`${label}: /model, /license and /effort with \`channel\` change the conversation's default through the same door`, async () => {
    const at = await fx.channel({ engine: "codex" });
    const controls = createConversationControls();
    const say = async (text: string) => {
      const replies: string[] = [];
      const handled = await (controls.command as unknown as (input: Loose) => Promise<boolean>)({ message: { conversationId: `${prefix}${at.slug}`, userId: PEOPLE.member, text, trigger: "message" },
        sessionKey: "root", slug: at.slug, meta: await getChannelMeta(at.slug), authorIsAdmin: false, reply: async (value: string) => { replies.push(value); } });
      return { handled, replies };
    };
    assert.deepEqual(await say("/effort channel"), { handled: true, replies: [`Conversation default effort: engine default. Available: ${CODEX_EFFORTS.join(", ")}. Change it with /effort channel [level|default].`] });
    assert.deepEqual(await say("/effort channel high"), { handled: true, replies: ["Conversation default effort: high."] });
    assert.deepEqual(await say("/model channel gpt-6.2-sol"), { handled: true, replies: ["Conversation default harness: Codex · Default sign-in; model: gpt-6.2-sol."] });
    assert.deepEqual(await say("/license channel Work"), { handled: true, replies: ["Conversation default license: Codex · Work."] });
    assert.deepEqual(await stored(at.slug), { engine: work.id, licensePool: "", model: "gpt-6.2-sol", effort: "high" });
    assert.deepEqual(threadRows(at.slug, "root"), {});
    assert.deepEqual(await say("/license channel default"), { handled: true, replies: ["Conversation default license: inherited default (Claude Code)."] });
    assert.deepEqual(defaultAudits(at.slug), Array(4).fill([PEOPLE.member, "chat-command"]));
    // The session's own pin, exactly as before the scope word existed.
    assert.deepEqual(await say("/effort high"), { handled: true, replies: ["Session effort: high."] });
    assert.deepEqual(threadRows(at.slug, "root"), { effort: "high" });
  });
}

// ── Slack: typed in a thread (the message pipeline) ───────────────────────────────────────────
function slackClient(channelId: string) {
  const posts: { text?: string; thread_ts?: string; blocks?: unknown[] }[] = [];
  const ok = async () => ({ ok: true });
  const client = {
    chat: { postMessage: async (message: { text?: string }) => { posts.push(message); return { ok: true, ts: `bot.${posts.length}`, channel: channelId }; }, postEphemeral: ok, update: ok,
      getPermalink: async () => ({ ok: true, permalink: "https://example.slack.com/archives/x" }) },
    apiCall: ok,
    auth: { test: async () => ({ ok: true, user_id: BOT, bot_id: "B1" }) },
    users: { info: async ({ user }: { user: string }) => ({ user: { id: user, real_name: "Chat Command Person" } }), list: async () => ({ members: [], response_metadata: {} }) },
    conversations: {
      info: async () => ({ channel: { id: channelId, name: "chat-commands", is_channel: true, is_member: true } }),
      replies: async () => ({ messages: [], response_metadata: {} }), history: async () => ({ messages: [] }),
      members: async () => ({ members: [PEOPLE.member, PEOPLE.admin], response_metadata: {} }),
    },
  };
  return { client, posts };
}
let ts = 7000;
const nextTs = () => `${++ts}.000100`;
async function slackSay(at: { channelId: string }, thread: string, text: string, user: string = PEOPLE.member) {
  const { client, posts } = slackClient(at.channelId);
  await processMessageEvent({ type: "message", channel: at.channelId, channel_type: "channel", user, text: `<@${BOT}> ${text}`, ts: nextTs(), thread_ts: thread }, client, { botUserId: BOT, teamId: "T_CHATCMD" });
  return posts.map((message) => ({ text: String(message.text || ""), thread: message.thread_ts, blocks: Array.isArray(message.blocks) && message.blocks.length > 0 }));
}

test("Slack `@agent /license any`, `/effort` and `/model` with text in a thread are served by the registry, never sent to the model", async () => {
  const at = await fx.channel({ engine: "codex" });
  const thread = nextTs(), spawned = runtime.calls.spawn.length;
  const said = async (text: string, where = thread) => slackSay(at, where, text);

  assert.deepEqual(await said("/license any"), [{ text: "Thread license: Codex · any license.", thread, blocks: false }]);
  assert.deepEqual(await said("/effort high"), [{ text: "Thread effort: high.", thread, blocks: false }]);
  assert.deepEqual(await said("/model codex gpt-6.2-sol"), [{ text: "Thread harness: Codex · any license; model: gpt-6.2-sol.", thread, blocks: false }]);
  assert.deepEqual(threadRows(at.slug, thread), { engine: "codex", license_pool: "any", model: "gpt-6.2-sol", effort: "high" });
  assert.deepEqual(await stored(at.slug), { engine: "codex", licensePool: "", model: "", effort: "" });

  // Shown, not changed.
  const licenses = (await said("/license"))[0].text;
  assert.match(licenses, /^License selection: Codex · any license\. Codex licenses here: 1\) Default sign-in \(codex\); 2\) Work /);
  // Slack reads `<…>` and `&` as markup: the shared wording's placeholders and a license's label are sent as text.
  assert.match(licenses, /Use \/license any, \/license &lt;name, id or number&gt;\[, &lt;more to move to when it fails&gt;…\], or \/license default\./);
  assert.equal(slackCommandReplyText({ kind: "license-saved", selection: "Codex · R&D <!channel>", inherited: false }), "Thread license: Codex · R&amp;D &lt;!channel&gt;.");
  assert.equal(sessionCommandReplyText({ kind: "license-saved", selection: "Codex · R&D", inherited: false }), "Session license: Codex · R&D.");
  assert.match((await said("/effort"))[0].text, /^Effort: high\. Available: /);
  // A bare /model is still the wizard, with "just this thread" offered.
  const wizard = await said("/model");
  assert.equal(wizard.length, 1);
  assert.deepEqual([wizard[0].blocks, /pick scope, then harness/.test(wizard[0].text)], [true, true]);

  // The conversation's default, from inside the thread: stored by the audited write, applied to
  // this thread too, and the answer says so.
  assert.deepEqual(await said("/effort channel low"), [{ text: "Conversation default effort: low. This thread’s own model and effort were cleared: it follows the conversation’s default for them now.", thread, blocks: false }]);
  assert.equal((await stored(at.slug)).effort, "low");
  assert.deepEqual(defaultAudits(at.slug), [[PEOPLE.member, "chat-command"]]);
  assert.equal(threadRows(at.slug, thread).effort, undefined, "the thread's own effort was dropped: it follows the default");
  // A thread without pins has nothing to name.
  const other = nextTs();
  assert.deepEqual(await said("/model channel codex gpt-6.1-terra", other), [{ text: "Conversation default harness: Codex · Default sign-in; model: gpt-6.1-terra.", thread: other, blocks: false }]);

  // A refusal reads as on every chat system; the retired /engine keeps its pointer.
  // (The thread's own model was dropped with its effort above: the list is the one of the model it follows now.)
  assert.deepEqual(await said("/effort no-such-level"), [{ text: `Choose an effort from: ${(effortsForModel("codex") as string[]).join(", ")}, default.`, thread, blocks: false }]);
  assert.deepEqual(await said("/engine codex"), [{ text: "`/engine` was removed — `/model` now does it all: scope (channel or just this thread) → harness (Claude/Codex) → model → effort.", thread, blocks: false }]);

  // While the thread works, a wrong value is refused for what it is and a valid change is saved:
  // the request that is running finishes on what it started with.
  const key = `${at.slug}::${thread}`, running = { aborted: false, controller: new AbortController(), authorId: PEOPLE.admin };
  await runQueue.acquire(key, running);
  try {
    // (The thread's own model was dropped with its effort above: the list is the one of the model it follows now.)
  assert.deepEqual(await said("/effort no-such-level"), [{ text: `Choose an effort from: ${(effortsForModel("codex") as string[]).join(", ")}, default.`, thread, blocks: false }]);
    assert.deepEqual(await said("/effort low"), [{ text: "Thread effort: low. This thread is working: the request that is running finishes on what it started with. Requests already queued here, and every later message, use the new setting.", thread, blocks: false }]);
    assert.deepEqual(await said("/effort high"), [{ text: "Thread effort: high. This thread is working: the request that is running finishes on what it started with. Requests already queued here, and every later message, use the new setting.", thread, blocks: false }]);
  } finally { runQueue.release(key, running); }
  assert.equal(threadRows(at.slug, thread).engine, "codex");
  assert.equal(runtime.calls.spawn.length, spawned, "no engine was started for any of them");
});

test("Slack delivers `&`, `<` and `>` as entities: a typed argument is read as the characters a person typed", async () => {
  assert.equal(typedText("R&amp;D &lt;eu&gt; &amp;lt;"), "R&D <eu> &lt;");
  const at = await fx.channel({ engine: "codex" });
  const thread = nextTs();
  await relabelled(work, "R&D", "Work", async () => {
    // After a mention in a thread: found by its name, and the answer sends the label as text again.
    assert.deepEqual(await slackSay(at, thread, "/license R&amp;D"), [{ text: "Thread license: Codex · R&amp;D.", thread, blocks: false }]);
    assert.equal(threadRows(at.slug, thread).engine, work.id);
    assert.deepEqual(await slackSay(at, thread, "/license channel R&amp;D, 1"), [{ text: "Conversation default license: Codex · R&amp;D, then Default sign-in. "
      + "This thread’s own harness, license, model and effort were cleared: it follows the conversation’s default now.", thread, blocks: false }]);
    assert.deepEqual(await stored(at.slug), { engine: work.id, licensePool: ["codex"], model: "", effort: "" });
    // A name nobody has is quoted once, not escaped twice.
    assert.match((await slackSay(at, thread, "/license Q&amp;A"))[0].text, /^No license here is called “Q&amp;A”\. /);
    // The registered slash command reads its text the same way.
    const other = nextTs();
    assert.deepEqual(await slash("license", at, "R&amp;D", { thread: other }), { blocks: null, text: "Thread license: Codex · R&amp;D." });
    assert.equal(threadRows(at.slug, other).engine, work.id);
  });
  // On Microsoft Teams and Google Chat the text arrives as typed and was always matched.
  await relabelled(work, "R&D", "Work", async () => {
    assert.deepEqual(await type("platform-ingest", at, "/license R&D", { sessionKey: "ingest" }), { kind: "license-saved", selection: "Codex · R&D", inherited: false });
  });
});

// ── Slack: the registered slash commands ──────────────────────────────────────────────────────
async function slash(name: "model" | "license" | "effort", at: { channelId: string }, text: string, options: { thread?: string; user?: string } = {}) {
  const { client, posts } = slackClient(at.channelId);
  const answers: { response_type: string; text: string; blocks?: unknown[] }[] = [];
  await answerRuntimeSlashCommand(name, { command: { channel_id: at.channelId, user_id: options.user ?? PEOPLE.member, text, ...(options.thread ? { thread_ts: options.thread } : {}) },
    client, channelType: "channel", respond: async (message) => { answers.push(message); } });
  assert.equal(posts.length, 0, "a slash command never posts where others can read it");
  assert.equal(answers.length, 1, `${name} ${text}`);
  assert.equal(answers[0].response_type, "ephemeral");
  return { text: answers[0].text, blocks: Array.isArray(answers[0].blocks) ? answers[0].blocks : null };
}
const buttons = (blocks: unknown[] | null) => (blocks as { type: string; elements?: { text?: { text?: string } }[] }[] || [])
  .filter((block) => block.type === "actions").flatMap((block) => (block.elements || []).map((element) => element.text?.text));

test("native /model, /license and /effort at the top of a conversation are about its default", async () => {
  const at = await fx.channel({ engine: "codex" });
  const spawned = runtime.calls.spawn.length;

  // A bare /model opens the wizard, as before; with no thread it offers the conversation only.
  const wizard = await slash("model", at, "");
  assert.match(wizard.text, /pick scope, then harness/);
  assert.deepEqual(buttons(wizard.blocks), ["This channel"]);
  // A bare /effort or /license shows the conversation's default.
  assert.match((await slash("effort", at, "")).text, /^Conversation default effort: engine default\. Available: /);
  assert.match((await slash("license", at, "  ")).text, /^Conversation default license selection: Codex · Default sign-in\. Codex licenses here: 1\) Default sign-in \(codex\); 2\) Work /);

  // A value without `channel`: the usage line, and that inside a thread it changes that thread. Nothing is stored.
  assert.deepEqual(await slash("model", at, "codex gpt-6.2-sol"), { blocks: null,
    text: "Use `/model channel [harness] [model|default]` to change this conversation’s default. To change one thread, send `@agent /model [harness] [model|default]` inside that thread." });
  assert.deepEqual(await slash("effort", at, "high"), { blocks: null,
    text: "Use `/effort channel [level|default]` to change this conversation’s default. To change one thread, send `@agent /effort [level|default]` inside that thread." });
  assert.deepEqual(await slash("license", at, "any"), { blocks: null,
    text: "Use `/license channel [any|name[, name…]|default]` to change this conversation’s default. To change one thread, send `@agent /license [any|name[, name…]|default]` inside that thread." });
  assert.deepEqual([await stored(at.slug), defaultAudits(at.slug), pinAudits(at.slug)], [{ engine: "codex", licensePool: "", model: "", effort: "" }, [], []]);

  // With `channel`: the conversation's default, through the audited channel write.
  assert.deepEqual(await slash("model", at, "channel codex gpt-6.2-sol"), { blocks: null, text: "Conversation default harness: Codex · Default sign-in; model: gpt-6.2-sol." });
  assert.deepEqual(await slash("effort", at, "Channel high"), { blocks: null, text: "Conversation default effort: high." });
  assert.deepEqual(await slash("license", at, "channel Work, 1"), { blocks: null, text: "Conversation default license: Codex · Work, then Default sign-in." });
  assert.deepEqual(await stored(at.slug), { engine: work.id, licensePool: ["codex"], model: "gpt-6.2-sol", effort: "high" });
  assert.deepEqual(defaultAudits(at.slug), Array(3).fill([PEOPLE.member, "chat-command"]));
  assert.deepEqual(pinAudits(at.slug), []);
  assert.match((await slash("model", at, "channel")).text, /^Conversation default harness: Codex · Work, then Default sign-in; model: gpt-6\.2-sol\. /);
  assert.equal(runtime.calls.spawn.length, spawned, "no engine was started");
});

test("native /effort, /license and /model inside a thread are about that thread", async () => {
  const at = await fx.channel({ engine: "codex" });
  const thread = nextTs();
  assert.deepEqual(await slash("effort", at, "high", { thread }), { blocks: null, text: "Thread effort: high." });
  assert.deepEqual(await slash("license", at, "Work", { thread }), { blocks: null, text: "Thread license: Codex · Work." });
  assert.deepEqual(await slash("model", at, "gpt-6.2-sol", { thread }), { blocks: null, text: "Thread harness: Codex · Work; model: gpt-6.2-sol." });
  assert.deepEqual(threadRows(at.slug, thread), { engine: work.id, model: "gpt-6.2-sol", effort: "high" });
  assert.deepEqual(await stored(at.slug), { engine: "codex", licensePool: "", model: "", effort: "" });
  assert.deepEqual(pinAudits(at.slug), Array(3).fill([PEOPLE.member, "chat-command"]));
  assert.match((await slash("effort", at, "", { thread })).text, /^Effort: high\. Available: /);
  // A bare /model in a thread is the wizard with both scopes.
  assert.deepEqual(buttons((await slash("model", at, "", { thread })).blocks), ["This channel", "Just this thread"]);
  // The conversation's default from inside the thread applies to the thread too.
  assert.deepEqual(await slash("effort", at, "channel low", { thread }), { blocks: null,
    text: "Conversation default effort: low. This thread’s own model and effort were cleared: it follows the conversation’s default for them now." });

  // While the thread works its own pin is saved, as by the typed form, and the answer says when it applies.
  const key = `${at.slug}::${thread}`, running = { aborted: false, controller: new AbortController(), authorId: PEOPLE.admin };
  await runQueue.acquire(key, running);
  try {
    assert.deepEqual(await slash("effort", at, "medium", { thread }), { blocks: null, text: "Thread effort: medium. This thread is working: the request that is running finishes on what it started with. Requests already queued here, and every later message, use the new setting." });
    // (The thread's own model was dropped with its effort: the list is the one of the model it follows now.)
    assert.match((await slash("effort", at, "no-such-level", { thread })).text, /^Choose an effort from: .*\bmedium\b.*, default\.$/);
  } finally { runQueue.release(key, running); }
});

test("a native runtime command is admitted like a message: no standing or a sudo thread answers its own refusal and changes nothing", async () => {
  const at = await fx.channel({ engine: "codex" });
  const thread = nextTs();
  for (const [name, text] of [["model", ""], ["model", "channel codex"], ["effort", "channel high"], ["license", ""], ["effort", ""]] as const) {
    assert.deepEqual(await slash(name, at, text, { user: STRANGER }), { blocks: null, text: RUNTIME_NOT_APPROVED }, `${name} ${text}`);
  }
  assert.deepEqual(await slash("effort", at, "high", { user: STRANGER, thread }), { blocks: null, text: RUNTIME_NOT_APPROVED });
  // A conversation only admins may talk in.
  await patchChannelMeta(at.slug, () => ({ access: "admins" }));
  assert.deepEqual(await slash("effort", at, "channel high"), { blocks: null, text: RUNTIME_NOT_APPROVED });
  assert.deepEqual(await slash("effort", at, "channel high", { user: PEOPLE.admin }), { blocks: null, text: "Conversation default effort: high." });
  await patchChannelMeta(at.slug, () => ({ access: "approved" }));

  // A sudo thread is touched by organization admins only, also by a command about that thread.
  await setThreadSudo(at.slug, thread, true);
  assert.deepEqual(await slash("effort", at, "max", { thread }), { blocks: null, text: RUNTIME_SUDO_THREAD });
  assert.deepEqual(await slash("effort", at, "max", { thread, user: PEOPLE.admin }), { blocks: null, text: "Thread effort: max." });
  assert.deepEqual(threadRows(at.slug, thread), { effort: "max", sudo: "1" });
  assert.deepEqual(defaultAudits(at.slug).map(([author]) => author), [PEOPLE.admin]);
});

test("/help lists the three commands with their scope word on each chat system", () => {
  const ingest = sessionCommandReplyText({ kind: "help", commands: COMMANDS.help("platform-ingest") }) || "";
  for (const usage of ["/model [channel] [harness] [model|default]", "/license [channel] [any|name[, name…]|default]", "/effort [channel] [level|default]"]) {
    assert.ok(ingest.includes(usage), `shared /help: ${usage}`);
    assert.ok(TEAMS_HELP_TEXT.includes(`\`${usage}\``), `Teams guide: ${usage}`);
    assert.ok(GOOGLE_CHAT_HELP_TEXT.includes(`\`${usage}\``), `Google Chat guide: ${usage}`);
    assert.ok(HELP_TEXT.includes(`\`${usage}\``), `Slack guide: ${usage}`);
  }
  assert.equal(slackCommandReplyText({ kind: "help", commands: COMMANDS.help("slack-pipeline") }), HELP_TEXT);
  assert.doesNotMatch(HELP_TEXT, /`\/effort` was removed/);
});
