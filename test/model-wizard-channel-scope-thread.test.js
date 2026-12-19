// `/model` → "This channel" clicked from INSIDE a thread must land in that thread too, not only in
// threads opened later. Drives the real wizard handler against a fake Slack client and then asks
// the run-time resolvers what the current thread would actually spawn with.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

ensureTestEnv();

const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { saveSession } = await import("../src/gateway/sessions.js");
const { getThreadEngine, getThreadModel, getThreadEffort, setThreadModel, setThreadEffort, setThreadEngine } = await import("../src/gateway/thread-engine.js");
const { decideThreadEngine } = await import("../src/gateway/run.js");
const { resolveThreadEngine } = await import("../src/gateway/thread-engine.js");
const {
  MODEL_WIZARD_SCOPE_CHANNEL_ACTION,
  MODEL_PICKER_ACTION,
  EFFORT_PICKER_ACTION,
  MODEL_WIZARD_ENGINE_RESET_ACTION,
  handleModelWizard,
  modelWizardEngineBlocks,
} = await import("../src/slack/model-wizard.js");

const THREAD = "1901000000.000100";
const ADMIN = "U_MW_ADMIN";

// Every button the wizard renders carries this compact state; the handler reads scope + thread off
// it, so a test click is just the same JSON.
const wizardValue = (value) => JSON.stringify({ s: "c", t: THREAD, ...(value === undefined ? {} : { v: value }) });

function fakeClient() {
  const updates = [];
  const ephemerals = [];
  return {
    updates,
    ephemerals,
    chat: {
      update: async (args) => { updates.push(args); return { ok: true }; },
      postEphemeral: async (args) => { ephemerals.push(args); return { ok: true }; },
      postMessage: async () => ({ ok: true }),
    },
  };
}

async function click(client, channelId, actionId, value, user = ADMIN) {
  await handleModelWizard({
    ack: async () => {},
    body: { user: { id: user }, channel: { id: channelId }, container: { channel_id: channelId, message_ts: "1901000000.000200" } },
    action: { action_id: actionId, value },
    client,
    respond: async () => {},
  });
}

async function channel(id, name, meta = {}) {
  const entry = await upsertChannelEntry(id, { name, type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, {
    channelId: id, name: entry.name, type: "channel", isDM: false, template: "custom",
    engine: "claude", model: "sonnet", effort: "medium", allowNetwork: false, ...meta,
  });
  return entry;
}

test("a channel-scope model pick applies to the thread it was made in", async () => {
  saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });
  await setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
  const entry = await channel("C_MW_SAME", "mw-same-harness");
  // A live Claude session in this thread, plus the stale thread overrides a previous
  // thread-scoped pick (or a "claude" directive) would have left behind.
  await saveSession(entry.slug, THREAD, "session-claude-1", "claude");
  await setThreadEngine(entry.slug, THREAD, "claude");
  await setThreadModel(entry.slug, THREAD, "haiku");
  await setThreadEffort(entry.slug, THREAD, "low");

  const client = fakeClient();
  await click(client, "C_MW_SAME", MODEL_WIZARD_SCOPE_CHANNEL_ACTION, wizardValue());
  await click(client, "C_MW_SAME", "cg_mw_engine_claude", wizardValue());
  await click(client, "C_MW_SAME", `${MODEL_PICKER_ACTION}_1`, wizardValue("claude-opus-5-5"));
  await click(client, "C_MW_SAME", `${EFFORT_PICKER_ACTION}_1`, wizardValue("high"));

  const meta = await getChannelMeta(entry.slug);
  assert.deepEqual([meta.engine, meta.model, meta.effort], ["claude", "claude-opus-5-5", "high"]);
  // Nothing of the thread's own is left to shadow the channel: the next turn in THIS thread
  // resolves Opus 5.5/high from the channel, and the harness it was already on needs no pin.
  assert.equal(await getThreadModel(entry.slug, THREAD), "");
  assert.equal(await getThreadEffort(entry.slug, THREAD), "");
  assert.equal(await getThreadEngine(entry.slug, THREAD), "", "a thread already on the chosen harness stays unpinned");

  const done = client.updates.at(-1);
  assert.match(done.text, /Runtime updated/);
  assert.doesNotMatch(JSON.stringify(done.blocks), /fresh Claude session/, "nothing moved, so nothing to warn about");
});

test("a dedicated channel Codex login offers harness switching and accepts a Claude button", async () => {
  saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });
  await setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
  const entry = await channel("C_MW_LOCKED", "mw-codex-locked", { codexAuthSource: "channel", engine: "codex", model: "" });
  await saveSession(entry.slug, THREAD, "old-claude-session", "claude");
  await setThreadEngine(entry.slug, THREAD, "claude");
  assert.equal(await resolveThreadEngine(entry.slug, THREAD, await getChannelMeta(entry.slug)), "claude");
  const client = fakeClient();
  await click(client, "C_MW_LOCKED", MODEL_WIZARD_SCOPE_CHANNEL_ACTION, wizardValue());
  const card = JSON.stringify(client.updates.at(-1).blocks);
  assert.match(card, /Which harness/);
  assert.match(card, /cg_mw_engine_claude/);
  // The channel's own sign-in is a LICENSE of Codex: the harness step offers the two harnesses.
  assert.match(card, /cg_mw_engine_codex"/);
  assert.doesNotMatch(card, /cg_mw_engine_codex-channel/);
  await click(client, "C_MW_LOCKED", "cg_mw_engine_claude", wizardValue());
  assert.equal((await getChannelMeta(entry.slug)).engine, "claude");
  assert.equal(client.ephemerals.length, 0);
});

test("Fable 5.2 saves its exact ID while an older Fable button remains usable", async () => {
  const entry = await channel("C_MW_FABLE", "mw-fable-model");
  const client = fakeClient();
  await click(client, "C_MW_FABLE", MODEL_WIZARD_SCOPE_CHANNEL_ACTION, wizardValue());
  await click(client, "C_MW_FABLE", "cg_mw_engine_claude", wizardValue());
  await click(client, "C_MW_FABLE", `${MODEL_PICKER_ACTION}_2`, wizardValue("claude-fable-5-2"));
  assert.equal((await getChannelMeta(entry.slug)).model, "claude-fable-5-2");
  await click(client, "C_MW_FABLE", `${MODEL_PICKER_ACTION}_7`, wizardValue("fable"));
  assert.equal((await getChannelMeta(entry.slug)).model, "fable");
  assert.equal(client.ephemerals.length, 0);
});

test("a channel-scope harness pick moves a thread whose session belongs to the other harness", async () => {
  saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });
  await setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
  const entry = await channel("C_MW_MOVE", "mw-cross-harness");
  await saveSession(entry.slug, THREAD, "session-claude-2", "claude");

  const client = fakeClient();
  await click(client, "C_MW_MOVE", MODEL_WIZARD_SCOPE_CHANNEL_ACTION, wizardValue());
  await click(client, "C_MW_MOVE", "cg_mw_engine_codex", wizardValue());
  await click(client, "C_MW_MOVE", `${MODEL_PICKER_ACTION}_1`, wizardValue("gpt-6.2-sol"));
  await click(client, "C_MW_MOVE", `${EFFORT_PICKER_ACTION}_1`, wizardValue("high"));

  const meta = await getChannelMeta(entry.slug);
  assert.equal(meta.engine, "codex");
  assert.equal(meta.model, "gpt-6.2-sol");
  // The pin is what makes run.js actually switch a LIVE thread — without it the session's own
  // harness wins (decideThreadEngine) and the Codex model is dropped as foreign to Claude.
  const pinned = await getThreadEngine(entry.slug, THREAD);
  assert.equal(pinned, "codex");
  assert.equal(
    decideThreadEngine({ requested: pinned, sessionEngine: "claude", isNew: false, explicit: true }).switch,
    true,
  );
  // Model + effort still come from the channel, so a later channel change reaches this thread too.
  assert.equal(await getThreadModel(entry.slug, THREAD), "");
  assert.equal(await getThreadEffort(entry.slug, THREAD), "");

  assert.match(JSON.stringify(client.updates.at(-1).blocks), /fresh Codex session/);
});

test("a thread with no session of its own is never pinned by a channel-scope pick", async () => {
  saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });
  await setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
  const entry = await channel("C_MW_FRESH", "mw-fresh-thread");

  const client = fakeClient();
  await click(client, "C_MW_FRESH", MODEL_WIZARD_SCOPE_CHANNEL_ACTION, wizardValue());
  await click(client, "C_MW_FRESH", "cg_mw_engine_codex", wizardValue());

  assert.equal((await getChannelMeta(entry.slug)).engine, "codex");
  assert.equal(await getThreadEngine(entry.slug, THREAD), "", "nothing to move, so the thread keeps following the channel");
});


test("an unconfigured provider choice preserves thread and channel pins", async () => {
  saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true, "qwen-eu": true }, qwenEuApiKey: "", qwenEuBaseUrl: "" });
  await setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
  const entry = await channel("C_MW_PROVIDER_MISSING", "mw-provider-missing");
  await setThreadEngine(entry.slug, THREAD, "codex");
  await setThreadModel(entry.slug, THREAD, "gpt-6.1-terra");
  await setThreadEffort(entry.slug, THREAD, "high");
  const client = fakeClient();
  for (const scope of ["c", "t"]) {
    await click(client, "C_MW_PROVIDER_MISSING", "cg_mw_engine_qwen-eu", JSON.stringify({ s: scope, t: THREAD }));
    assert.equal((await getChannelMeta(entry.slug)).engine, "claude");
    assert.equal(await getThreadEngine(entry.slug, THREAD), "codex");
    assert.equal(await getThreadModel(entry.slug, THREAD), "gpt-6.1-terra");
    assert.equal(await getThreadEffort(entry.slug, THREAD), "high");
    assert.match(client.ephemerals.at(-1).text, /not configured|no API key or endpoint/);
  }
});

// The rule: anyone who may talk in a channel may pick its harness, license, model and effort —
// for the channel or for one thread — and what bounds the pick is the channel's allow list, which
// only administrators change. A value an earlier release stored for the retired "who can change
// the runtime" setting restricts nothing.
test("a member who is not an administrator changes the runtime, inside the channel's allow list", async () => {
  const MEMBER = "U_MW_MEMBER";
  const STRANGER = "U_MW_STRANGER";
  saveSettings({ engine: "claude", modelChangeAccess: "admins", engineEnabled: { claude: true, codex: true } });
  await setUser(MEMBER, { name: "Member", approved: true, isAdmin: false });
  await setUser(STRANGER, { name: "Stranger", approved: false, isAdmin: false });
  const entry = await channel("C_MW_MEMBER", "mw-member");
  const threadValue = (value) => JSON.stringify({ s: "t", t: THREAD, ...(value === undefined ? {} : { v: value }) });

  // Channel scope: the member's pick is the channel's new default.
  const client = fakeClient();
  await click(client, "C_MW_MEMBER", MODEL_WIZARD_SCOPE_CHANNEL_ACTION, wizardValue(), MEMBER);
  assert.match(JSON.stringify(client.updates.at(-1).blocks), /cg_mw_engine_codex"/);
  await click(client, "C_MW_MEMBER", "cg_mw_engine_claude", wizardValue(), MEMBER);
  await click(client, "C_MW_MEMBER", `${MODEL_PICKER_ACTION}_1`, wizardValue("claude-opus-5-5"), MEMBER);
  await click(client, "C_MW_MEMBER", `${EFFORT_PICKER_ACTION}_1`, wizardValue("high"), MEMBER);
  let meta = await getChannelMeta(entry.slug);
  assert.deepEqual([meta.engine, meta.model, meta.effort], ["claude", "claude-opus-5-5", "high"]);
  // Thread scope: the member pins the other harness for one thread.
  await click(client, "C_MW_MEMBER", "cg_mw_engine_codex", threadValue(), MEMBER);
  assert.equal(await getThreadEngine(entry.slug, THREAD), "codex");
  assert.equal(client.ephemerals.length, 0, "no refusal for a member");
  await setThreadEngine(entry.slug, THREAD, "");

  // An administrator narrows the allow list to Claude Code. The member is no longer offered Codex,
  // and a Codex button left on an older card is refused in words with nothing written.
  testLicenseEnv({ tier: "enterprise" });
  try { await saveChannelMeta(entry.slug, { ...meta, approvedEngines: ["harness:claude"] }); } finally { testLicenseEnv(); }
  await click(client, "C_MW_MEMBER", MODEL_WIZARD_SCOPE_CHANNEL_ACTION, wizardValue(), MEMBER);
  assert.doesNotMatch(JSON.stringify(client.updates.at(-1).blocks), /cg_mw_engine_codex"/);
  for (const value of [wizardValue(), threadValue()]) {
    await click(client, "C_MW_MEMBER", "cg_mw_engine_codex", value, MEMBER);
    assert.match(client.ephemerals.at(-1).text, /^Codex is not approved for this conversation\./);
  }
  assert.equal(client.ephemerals.length, 2);
  meta = await getChannelMeta(entry.slug);
  assert.equal(meta.engine, "claude");
  assert.deepEqual(meta.approvedEngines, ["harness:claude"], "a member's pick never changes the allow list");
  assert.equal(await getThreadEngine(entry.slug, THREAD), "");

  // Someone who may not talk here still may not change anything.
  await click(client, "C_MW_MEMBER", "cg_mw_engine_claude", threadValue(), STRANGER);
  assert.match(client.ephemerals.at(-1).text, /You're not approved to change runtime settings here\./);
  assert.equal(await getThreadEngine(entry.slug, THREAD), "");
});

test("\"Use defaults\" never clears a channel onto an inherited harness its Approved harnesses leave out", async () => {
  // The gateway default is Claude; the channel runs Codex and approves only the Codex harness.
  saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });
  await setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
  testLicenseEnv({ tier: "enterprise" });
  let entry;
  try { entry = await channel("C_MW_RESET_POLICY", "mw-reset-policy", { engine: "codex", model: "", effort: "", approvedEngines: ["harness:codex"] }); } finally { testLicenseEnv(); }
  await setThreadModel(entry.slug, THREAD, "gpt-6.1-terra");
  const resetIds = (meta, scope = "channel") => JSON.stringify(modelWizardEngineBlocks({ scope, threadTs: THREAD, meta }));

  // Not offered at channel scope while the inherited harness is unapproved…
  const meta = await getChannelMeta(entry.slug);
  assert.doesNotMatch(resetIds(meta), new RegExp(MODEL_WIZARD_ENGINE_RESET_ACTION));
  // …but still offered for a thread (it falls back to the channel's approved harness), for an
  // unrestricted channel, and where the policy approves the inherited harness.
  assert.match(resetIds(meta, "thread"), new RegExp(MODEL_WIZARD_ENGINE_RESET_ACTION));
  for (const approvedEngines of [null, ["harness:codex", "harness:claude"]]) {
    assert.match(resetIds({ ...meta, approvedEngines }), new RegExp(MODEL_WIZARD_ENGINE_RESET_ACTION));
  }

  // A button left on an older card is refused in words with nothing written, thread included.
  const client = fakeClient();
  await click(client, "C_MW_RESET_POLICY", MODEL_WIZARD_ENGINE_RESET_ACTION, wizardValue());
  assert.match(client.ephemerals.at(-1).text, /^Claude is not approved for this conversation\./);
  assert.equal((await getChannelMeta(entry.slug)).engine, "codex");
  assert.equal(await getThreadModel(entry.slug, THREAD), "gpt-6.1-terra");
});
