// The shared platform layer used to branch on a chat system's id in seven places (answer-delivery,
// conversation-progress, conversation-turn, notify-mentions twice, notify, reply-sessions). Each
// now reads a declared fact instead: a connector property or a capability key. This truth table
// evaluates every OLD expression (copied here verbatim, with the mention-syntax value each adapter
// declared before the rename) and its replacement on the three real adapters, their real
// connectors, and a least-capable probe adapter, and requires the same answer on every row.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { capabilitiesFor, platformOr } = await load("../src/platforms/registry.js");
const { validatePlatformAdapter } = await load("../src/platforms/contract.js");
const { createSlackConnector } = await load("../src/platforms/slack.js");
const { createTeamsConnector, TEAMS_TURN_FACTS } = await load("../src/platforms/msteams/connector.js");
const { createGoogleChatConnector } = await load("../src/platforms/googlechat/connector.js");
const { retiresWorkingMessage } = await load("../src/platforms/answer-delivery.js");
const { typingProgress } = await load("../src/platforms/conversation-progress.js");
const { workingPlaceholderText } = await load("../src/platforms/conversation-turn.ts");
const { slackNotifyMarkup, notifyMention } = await load("../src/platforms/notify-mentions.ts");
const { followsQuotedControl } = await load("../src/platforms/reply-sessions.js");
const { hasVoiceAttachments } = await load("../src/platforms/voice.js");
const { postNotice } = await load("../src/platforms/notify.js");
const { nativeMentionTokens, nameConversationMentions } = await load("../src/platforms/automation-mentions.ts");

type Row = Record<string, any>;
const probe = validatePlatformAdapter({
  id: "probe", label: "Probe", idPrefix: "probe:", folderName: "probe", transport: "test", status: "scaffold",
  conversationKinds: ["channel"], capabilities: {},
  formatOutbound: () => ({ text: "", chunks: [] }), createConnector: () => null, health: async () => ({ ready: false }),
});
const slackClient = { chat: { postMessage: async () => ({ ts: "1" }), update: async () => ({}), delete: async () => ({}) } };
const teamsApi = (typing = true) => ({
  listMembers: async () => [], sendActivity: async () => ({ messageId: "1" }), updateActivity: async () => ({}), deleteActivity: async () => ({}),
  ...(typing ? { sendTypingActivity: async () => ({}) } : {}),
});
const gchatApi = { listMembers: async () => [], createMessage: async () => ({ messageId: "spaces/A/messages/1" }), patchMessage: async () => ({}), deleteMessage: async () => ({}) };

// [label, adapter, connector]. Teams twice: the real API client, and one without the typing call
// (an injected client the connector builds no `typing` method for).
const CASES: [string, Row, Row][] = [
  ["slack", platformOr("slack"), createSlackConnector(slackClient, { capabilities: capabilitiesFor("slack") })],
  ["msteams", platformOr("msteams"), createTeamsConnector({ capabilities: capabilitiesFor("msteams"), api: teamsApi(), log: { warn() {} } as any })],
  ["msteams-no-typing-call", platformOr("msteams"), createTeamsConnector({ capabilities: capabilitiesFor("msteams"), api: teamsApi(false), log: { warn() {} } as any })],
  ["googlechat", platformOr("googlechat"), createGoogleChatConnector({ capabilities: capabilitiesFor("googlechat"), api: gchatApi, log: { warn() {} } as any })],
  ["probe", probe, { platform: "probe", capabilities: probe.capabilities, post: async () => ({}), edit: async () => ({}) }],
];

// The values each adapter declared for `mentionSyntax` before the neutral rename. The old readers
// (`capabilitiesFor(platform).mentionSyntax === "slack"`) are evaluated on each adapter's
// capabilities with that pre-rename value put back, since the shipped adapters no longer carry it.
const OLD_MENTION_SYNTAX: Row = { slack: "slack", msteams: "teams", googlechat: "gchat", probe: "none" };
const NEW_MENTION_SYNTAX: Row = { slack: "inline-id", msteams: "teams", googlechat: "gchat", probe: "none" };
const VOICE = { attachments: [{ name: "note.webm", contentType: "audio/webm" }] };
const TEXT = { attachments: [] };

// The old expressions, verbatim apart from the adapter/connector/message they read.
const OLD = {
  // answer-delivery.js: retire the working placeholder after the answer was posted beside it.
  retire: (adapter: Row, connector: Row) => adapter.id === "msteams" || connector.progressStyle === "working",
  // conversation-progress.js: the static placeholder with a typing indicator, never heartbeat edits.
  typing: (adapter: Row, connector: Row) => {
    const working = connector.progressStyle === "working";
    return adapter.id === "msteams" || (working && typeof connector.typing === "function");
  },
  // conversation-turn.ts: the working placeholder's text.
  placeholder: (adapter: Row, connector: Row, message: Row) => adapter.id === "msteams"
    ? hasVoiceAttachments(message) ? "_⏳ Preparing voice transcription…_" : "_⏳ Agent is working…_"
    : hasVoiceAttachments(message) ? "_Preparing voice transcription…_" : connector.workingText || "_Working on it…_",
  // notify-mentions.ts slackNotifyMarkup / notify.js: Slack's inline mention markup.
  inlineMarkup: (capabilities: Row) => capabilities.mentionSyntax === "slack",
  // reply-sessions.js: an un-threaded top-level control follows the quoted message.
  quoted: (platform: string | undefined) => platform === "googlechat",
};
// The placeholder a delegated request (thread-conversation-surface.ts) and an agent-mail hop
// (src/gateway/agent-mail.js) post: unchanged by this work, so the same expression on both sides;
// the row pins that Teams' turn-only wording never reaches them.
const delegatedPlaceholder = (connector: Row) => connector.workingText || "_Working on it…_";

// The rows themselves, frozen: a later change that moves one fails here before it ships.
const EXPECTED: Row = {
  slack: { retire: false, typing: false, placeholder: "_Working on it…_", voicePlaceholder: "_Preparing voice transcription…_", delegatedPlaceholder: "_Working on it…_", inlineMarkup: true, quoted: false },
  msteams: { retire: true, typing: true, placeholder: "_⏳ Agent is working…_", voicePlaceholder: "_⏳ Preparing voice transcription…_", delegatedPlaceholder: "_Working on it…_", inlineMarkup: false, quoted: false },
  "msteams-no-typing-call": { retire: true, typing: true, placeholder: "_⏳ Agent is working…_", voicePlaceholder: "_⏳ Preparing voice transcription…_", delegatedPlaceholder: "_Working on it…_", inlineMarkup: false, quoted: false },
  googlechat: { retire: true, typing: false, placeholder: "_⏳ Agent is working…_", voicePlaceholder: "_Preparing voice transcription…_", delegatedPlaceholder: "_⏳ Agent is working…_", inlineMarkup: false, quoted: true },
  probe: { retire: false, typing: false, placeholder: "_Working on it…_", voicePlaceholder: "_Preparing voice transcription…_", delegatedPlaceholder: "_Working on it…_", inlineMarkup: false, quoted: false },
};
const platformOf = (label: string) => label.replace(/-no-typing-call$/, "");
const conversationOf = (id: string) => id === "slack" ? "C0EQUIV" : `${id === "msteams" ? "teams" : id === "googlechat" ? "gchat" : id}:EQUIV`;

test("the old chat-system id expressions produce the frozen table", () => {
  for (const [label, adapter, connector] of CASES) {
    const id = platformOf(label);
    assert.deepEqual({
      retire: OLD.retire(adapter, connector),
      typing: OLD.typing(adapter, connector),
      placeholder: OLD.placeholder(adapter, connector, TEXT),
      voicePlaceholder: OLD.placeholder(adapter, connector, VOICE),
      delegatedPlaceholder: delegatedPlaceholder(connector),
      inlineMarkup: OLD.inlineMarkup({ ...adapter.capabilities, mentionSyntax: OLD_MENTION_SYNTAX[id] }),
      quoted: OLD.quoted(id),
    }, EXPECTED[label], label);
  }
});

test("the declared facts that replace them produce the same table", () => {
  for (const [label, adapter, connector] of CASES) {
    const id = platformOf(label);
    assert.equal(adapter.capabilities.mentionSyntax, NEW_MENTION_SYNTAX[id], `${label} mention syntax`);
    assert.deepEqual({
      retire: retiresWorkingMessage(connector),
      typing: typingProgress(connector),
      placeholder: workingPlaceholderText(connector, TEXT),
      voicePlaceholder: workingPlaceholderText(connector, VOICE),
      delegatedPlaceholder: delegatedPlaceholder(connector),
      inlineMarkup: id === "probe" ? adapter.capabilities.mentionSyntax === "inline-id" : slackNotifyMarkup(conversationOf(id)),
      quoted: id === "probe" ? adapter.capabilities.quotedControlTarget === true : followsQuotedControl(id),
    }, EXPECTED[label], label);
  }
  // An unknown or missing platform on a stored record is Slack's, so it never follows a quote.
  assert.equal(followsQuotedControl(undefined), false);
  assert.equal(followsQuotedControl("unknown-surface"), false);
});

test("the probe adapter declares the least value of every new fact", () => {
  assert.equal(probe.capabilities.mentionSyntax, "none");
  assert.equal(probe.capabilities.quotedControlTarget, false);
  for (const id of ["slack", "msteams"]) assert.equal(capabilitiesFor(id).quotedControlTarget, false, id);
  assert.equal(capabilitiesFor("googlechat").quotedControlTarget, true);
});

test("the mention payloads are unchanged by the rename", async () => {
  const loadUser = async () => ({ name: "Ana Pop" });
  const user = { notify: "user", notifyUserId: "U0PERSON" };
  const channel = { notify: "channel" };
  assert.deepEqual(await notifyMention("C0EQUIV", user, { connector: null, loadUser }), { tag: "<@U0PERSON>", mentions: [] });
  assert.deepEqual(await notifyMention("C0EQUIV", channel, { connector: null, loadUser }), { tag: "<!channel>", mentions: [] });
  assert.deepEqual(await notifyMention("gchat:spaces/EQUIV", channel, { connector: null, loadUser }), { tag: '<chat-user data-user="users/all">', mentions: [] });
  assert.equal(await notifyMention("teams:19:equiv@thread.tacv2", channel, { connector: null, loadUser }), null);
  const teams = await notifyMention("teams:19:equiv@thread.tacv2", { notify: "user", notifyUserId: "29:ana" }, { connector: null, loadUser });
  assert.equal(teams?.mentions.length, 1);
  assert.equal(teams?.mentions[0].mentioned.id, "29:ana");
});

test("a fake Teams connector built from the exported facts matches the real one", () => {
  const real = CASES.find(([label]) => label === "msteams")![2];
  for (const [key, value] of Object.entries(TEAMS_TURN_FACTS)) assert.equal(real[key], value, key);
  assert.equal(real.workingText, undefined, "Teams declares no shared workingText");
});

test("an unattended notice carries mention entities only where the syntax is not inline markup", async () => {
  const mentions = [{ type: "mention", text: "<at>Ana Pop</at>", mentioned: { id: "29:ana", name: "Ana Pop" } }];
  for (const [label, adapter] of CASES) {
    const posted: Row[] = [];
    const recorder = { platform: adapter.id, capabilities: adapter.capabilities, post: async (payload: Row) => { posted.push(payload); return { messageId: "1" }; } };
    await postNotice(recorder, { conversationId: "EQUIV", text: "Reminder", mentions, ownPost: false });
    // The old condition was `mentionSyntax !== "slack"`: Slack's notices never carried entities.
    const expected = OLD_MENTION_SYNTAX[platformOf(label)] !== "slack";
    assert.equal(posted.length, 1, label);
    assert.equal("mentions" in posted[0], expected, label);
    if (expected) assert.deepEqual(posted[0].mentions, mentions, label);
  }
});

test("automation text still finds Slack's inline mention tokens under the neutral syntax name", async () => {
  assert.deepEqual(nativeMentionTokens("ping <@U0ANA|ana> now", "inline-id"), [{ token: "<@U0ANA|ana>", id: "U0ANA", name: "ana" }]);
  assert.deepEqual(nativeMentionTokens("ping <@U0ANA> now", "slack"), [], "the retired value names no syntax");
  const directory = { map: new Map([["ana pop", "U0ANA"]]), maxWords: 2 };
  const rewritten = await nameConversationMentions("ping <@U0ANA> now", "C0EQUIV", { connector: { directory: async () => directory } });
  assert.equal(rewritten, "ping @ana pop now");
});

// ── Identity and workspace facts (Composio workspace, Activity identities, channel membership,
// fork hint). The core used to compare chat-system ids in nine places here; each now reads a
// declared fact. The old expressions are copied verbatim below and must give the same answers.
const settingsModule = await load("../src/config/settings.js");
const { composioSubjectPlatform } = await load("../src/ee/composio-sessions.js");
const { composioWorkspaceId, composioWorkspaceMissing, composioSubject, GOOGLE_CHAT_AUTHOR_UNRECORDED } = await load("../src/gateway/composio-workspace.js");
const { activityIdentityPlatform } = await load("../src/config/activity-identities.js");
const { isSlackMembershipChannel } = await load("../src/gateway/channel-membership.js");

const TENANT = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
const PROJECT = "cg-chat-equiv-1";
const SERVICE_KEY = JSON.stringify({ type: "service_account", project_id: PROJECT, client_email: `chat-bot@${PROJECT}.iam.gserviceaccount.com` });
const MISSING = {
  slack: "The Slack workspace identity required for Composio SDK connections is not available.",
  msteams: "The Microsoft Teams tenant ID required for Composio SDK connections is not configured (Settings → Microsoft Teams).",
  googlechat: "The Google Cloud project ID required for Composio SDK connections is not available: save a Google Chat service-account key that contains its project_id (Settings → Google Chat).",
};
const OLD_IDENTITY = {
  // composio-workspace.js composioWorkspaceId / composioWorkspaceMissing.
  workspaceId: ({ kind = "", id = "", slackTeamId = "" }: Row) => {
    const platform = composioSubjectPlatform({ kind, id });
    if (platform === "msteams") return settingsModule.resolveTeamsConfig().tenantId;
    if (platform === "googlechat") return settingsModule.googleChatProjectId();
    return String(slackTeamId || process.env.CG_SLACK_TEAM_ID || "").trim();
  },
  workspaceMissing: ({ kind = "", id = "" }: Row) => {
    const platform = composioSubjectPlatform({ kind, id });
    if (platform === "msteams") return MISSING.msteams;
    if (platform === "googlechat") return MISSING.googlechat;
    return MISSING.slack;
  },
  // composio-workspace.js composioSubject: is this a Google Chat author named by a recorded resource?
  recordedAuthor: ({ kind = "", id = "" }: Row) => kind === "user" && composioSubjectPlatform({ kind, id: String(id || "").trim() }) === "googlechat",
  // activity-identities.js activityIdentityPlatform, first line.
  linkedPlatform: (user: Row) => user?.platform === "googlechat" || user?.platform === "msteams",
  // channel-membership.js isSlackMembershipChannel, platform half.
  membershipPlatform: (meta: Row) => !meta.platform || meta.platform === "slack",
  // thread-fork-approvals.js threadForkTarget: the flat-conversation hint.
  forkHint: (platform: string) => platform === "msteams" ? "Use a Teams channel with reply chains." : "Use a named space that has threads.",
};
const SUBJECTS: Row[] = [
  { kind: "user", id: "U0PERSON1" }, { kind: "channel", id: "C0ROOM123" },
  { kind: "user", id: "29:1AbC-x_Y" }, { kind: "channel", id: "teams:19:abc@thread.tacv2" },
  { kind: "user", id: "users/1234567890" }, { kind: "user", id: " ana@example.test " }, { kind: "channel", id: "gchat:spaces/AAAA" },
  { kind: "", id: "" }, { kind: "org", id: "users/1" },
];

test("Composio workspaces and subjects read the declared facts with the same results", async () => {
  const before = settingsModule.getSettings();
  try {
    for (const configured of [true, false]) {
      settingsModule.saveSettings({ teamsTenantId: configured ? TENANT : "", googleChatServiceAccountJson: configured ? SERVICE_KEY : "" });
      for (const subject of SUBJECTS) for (const slackTeamId of ["T0TEAM", ""]) {
        const label = JSON.stringify({ configured, subject, slackTeamId });
        assert.equal(composioWorkspaceId({ ...subject, slackTeamId }), OLD_IDENTITY.workspaceId({ ...subject, slackTeamId }), label);
        assert.equal(composioWorkspaceMissing(subject), OLD_IDENTITY.workspaceMissing(subject), label);
        const loadUser = async () => ({ googleChatUserName: "users/1234567890" });
        const result = await composioSubject({ ...subject, slackTeamId }, { loadUser });
        const unrecorded = await composioSubject({ ...subject, slackTeamId }, { loadUser: async () => null });
        if (OLD_IDENTITY.recordedAuthor(subject)) {
          assert.equal(result.id, "users/1234567890", label);
          if (!String(subject.id).trim().startsWith("users/")) {
            assert.equal(unrecorded.id, "", label);
            if (unrecorded.workspaceId) assert.equal(unrecorded.missing, GOOGLE_CHAT_AUTHOR_UNRECORDED, label);
          }
        } else {
          assert.equal(result.id, String(subject.id).trim(), label);
        }
      }
    }
    // The frozen values, written out.
    settingsModule.saveSettings({ teamsTenantId: TENANT, googleChatServiceAccountJson: SERVICE_KEY });
    assert.equal(composioWorkspaceId({ kind: "user", id: "U0PERSON1", slackTeamId: "T0TEAM" }), "T0TEAM");
    assert.equal(composioWorkspaceId({ kind: "channel", id: "teams:19:abc@thread.tacv2", slackTeamId: "T0TEAM" }), TENANT);
    assert.equal(composioWorkspaceId({ kind: "user", id: "ana@example.test", slackTeamId: "T0TEAM" }), PROJECT);
    assert.deepEqual(await composioSubject({ kind: "user", id: "ana@example.test" }, { loadUser: async () => null }),
      { workspaceId: PROJECT, id: "", missing: GOOGLE_CHAT_AUTHOR_UNRECORDED });
    for (const [subject, platform] of [[SUBJECTS[0], "slack"], [SUBJECTS[3], "msteams"], [SUBJECTS[6], "googlechat"]] as [Row, keyof typeof MISSING][]) {
      assert.equal(composioWorkspaceMissing(subject), MISSING[platform], platform);
    }
  } finally {
    settingsModule.saveSettings({ teamsTenantId: before.teamsTenantId || "", googleChatServiceAccountJson: before.googleChatServiceAccountJson || "" });
  }
});

test("Activity identities, channel membership and the fork hint read the declared facts with the same results", () => {
  const EXPECTED_ROWS: Row = {
    slack: { linked: "", membership: true }, msteams: { linked: "msteams", membership: false }, googlechat: { linked: "googlechat", membership: false },
    "": { linked: "", membership: true }, undefined: { linked: "", membership: true }, probe: { linked: "", membership: false },
  };
  for (const platform of ["slack", "msteams", "googlechat", "", undefined, "probe"]) {
    const label = String(platform);
    const linked = activityIdentityPlatform("X0NOPATTERN", platform === undefined ? {} : { platform });
    assert.equal(Boolean(linked), OLD_IDENTITY.linkedPlatform({ platform }), label);
    assert.equal(linked, EXPECTED_ROWS[label].linked, label);
    const meta = { platform, channelId: "C0ROOM123", type: "channel" };
    // An unknown named platform ("probe") is the one row that differs: the old expression read it
    // as not Slack, the declared fact reads it as a stored Slack row (platformOr), as every other
    // reader of a stored platform does.
    if (platform !== "probe") assert.equal(isSlackMembershipChannel(meta), OLD_IDENTITY.membershipPlatform(meta), label);
    assert.equal(isSlackMembershipChannel(meta), platform === "probe" ? true : EXPECTED_ROWS[label].membership, label);
  }
  // The rest of the membership rule is unchanged: direct messages and non-channel ids never gate.
  assert.equal(isSlackMembershipChannel({ channelId: "D0DM", isDM: true }), false);
  assert.equal(isSlackMembershipChannel({ platform: "slack", channelId: "C0ROOM", type: "im" }), false);
  assert.equal(isSlackMembershipChannel({ platform: "msteams", channelId: "C0ROOM" }), false);
  // The hint is read only where forks exist in some conversations only.
  for (const id of ["msteams", "googlechat"]) {
    assert.equal(capabilitiesFor(id).mixedThreading && capabilitiesFor(id).threadForks, true, id);
    assert.equal(platformOr(id).forkUnavailableHint, OLD_IDENTITY.forkHint(id), id);
  }
  assert.equal(capabilitiesFor("slack").mixedThreading, false);
  assert.equal(platformOr("slack").forkUnavailableHint, undefined);
});

test("the identity facts are declared per chat system and least on the probe", () => {
  const facts = (caps: Row) => ({ composioWorkspace: caps.composioWorkspace, recorded: caps.composioSubjectFromRecordedResource,
    linked: caps.linkedIdentities, membership: caps.botMembershipVerification });
  assert.deepEqual(facts(capabilitiesFor("slack")), { composioWorkspace: "slack-team", recorded: false, linked: false, membership: true });
  assert.deepEqual(facts(capabilitiesFor("msteams")), { composioWorkspace: "entra-tenant", recorded: false, linked: true, membership: false });
  assert.deepEqual(facts(capabilitiesFor("googlechat")), { composioWorkspace: "gcp-project", recorded: true, linked: true, membership: false });
  assert.deepEqual(facts(probe.capabilities), { composioWorkspace: "none", recorded: false, linked: false, membership: false });
  const base = { id: "forks", label: "Forks", idPrefix: "forks:", folderName: "forks", transport: "test", status: "scaffold",
    conversationKinds: ["channel"], formatOutbound: () => ({ text: "", chunks: [] }), createConnector: () => null, health: async () => ({ ready: false }) };
  const mixed = { threading: "native", mixedThreading: true, threadForks: true };
  assert.throws(() => validatePlatformAdapter({ ...base, capabilities: mixed }), /requires a forkUnavailableHint/);
  assert.throws(() => validatePlatformAdapter({ ...base, capabilities: mixed, forkUnavailableHint: " " }), /non-empty string/);
  assert.equal(validatePlatformAdapter({ ...base, capabilities: mixed, forkUnavailableHint: "Use a channel." }).forkUnavailableHint, "Use a channel.");
  assert.throws(() => validatePlatformAdapter({ ...base, capabilities: { composioWorkspace: "slack" } }), /composioWorkspace/);
});
