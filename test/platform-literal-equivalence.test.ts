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

// ── Thread keys (background delivery, the gateway's thread index, the secret-host continuation,
// Activity's native thread address). The core used to compare chat-system ids in seven places
// here. The old expressions are copied verbatim below and must give the same answers on every row.
const { platformOfConversation, parseConversationId } = await load("../src/platforms/ids.js");
const { isSlackTs, slackThreadFor, displayThreadFor } = await load("../src/platforms/thread-keys.ts");
const { backgroundDeliveryThread } = await load("../src/gateway/background.js");
const { createSecretHostContinuation } = await load("../src/gateway/secret-host-continuation.js");
const platformThreads = await load("../src/gateway/platform-threads.js");
const { activeNativeTurns } = await load("../src/gateway/thread-turn-view.ts");
const { runQueue } = await load("../src/gateway/thread-turn-owner.ts");
const { getDb } = await load("../src/db/index.js");

const OLD_THREADS = {
  // background.js backgroundDeliveryThread.
  delivery: (rec: Row) => {
    if (platformOfConversation(rec.channelId) === "slack" && rec.threadKey?.startsWith("sched-") && isSlackTs(rec.admissionThreadKey)) {
      return rec.admissionThreadKey;
    }
    return rec.threadKey;
  },
  // secret-host-continuation.js enqueue: other platforms own different session queues.
  continues: (channelId: string) => !(platformOfConversation(channelId) !== "slack"),
  // thread-turn-view.ts visibleTurnThread: the thread a visible turn is shown in.
  shown: (channelId: string, threadKey: string) => platformOfConversation(channelId) === "slack" ? slackThreadFor(threadKey) : threadKey,
  // platform-threads.js recordPlatformThreadMessage / recordPlatformThreadRequest: indexed here.
  indexed: (platform: unknown) => ["googlechat", "msteams"].includes(platform as string),
  // platform-threads.js recordPlatformThreadMessage: is the message its thread's root?
  rootKnown: (message: Row, threadKey: string) => message.isDM === true && threadKey === message.conversationId || (message.platform === "googlechat"
    ? message.raw?.message?.threadReply === false && Boolean(message.threadKey)
    : message.kind === "channel" ? message.messageId === message.threadKey
      : message.kind === "group" && !message.replyToId),
  // platform-threads.js sourceUrl.
  sourceUrl: (message: Row, threadKey: string) => {
    if (message.platform === "googlechat") {
      const space = /^spaces\/([A-Za-z0-9_-]+)$/.exec(message.rawConversationId);
      const thread = /^spaces\/([A-Za-z0-9_-]+)\/threads\/([A-Za-z0-9_-]+)$/.exec(threadKey);
      if (!space || thread && thread[1] !== space[1]) return "";
      return `https://chat.google.com/room/${encodeURIComponent(space[1])}${thread ? `/${encodeURIComponent(thread[2])}` : ""}`;
    }
    if (message.platform === "msteams") {
      const conversation = message.rawConversationId;
      if (!conversation || !message.messageId) return "";
      const root = message.kind === "channel" ? threadKey : message.messageId;
      const url = new URL(`https://teams.microsoft.com/l/message/${encodeURIComponent(conversation)}/${encodeURIComponent(root)}`);
      const tenant = message.raw?.tenantId;
      const team = message.raw?.teamId;
      if (tenant) url.searchParams.set("tenantId", String(tenant));
      if (team) url.searchParams.set("groupId", String(team));
      if (message.kind !== "channel") url.searchParams.set("context", JSON.stringify({ contextType: "chat" }));
      return url.href;
    }
    return "";
  },
  // platform-threads.js onVisibleTurnStarted: a starting turn reopens a Done thread here.
  reopens: (channelId: string) => parseConversationId(channelId).platform !== "slack",
};

const THREAD_CHANNELS = ["C0THREADS", "D0THREADS", "teams:19:room@thread.tacv2", "teams:a:personal", "gchat:spaces/ROOM", "probe:X", ""];
const SESSION_KEYS = ["sched-7-1700000000.000100", "sched-x", "1700000000.000100", "1700000000.000100::agent-1", "spaces/ROOM/threads/T", "19:abc", ""];

test("background delivery picks the same thread as the old Slack-only scheduled-fire rule", () => {
  const admissions = ["1700000000.000200", "schedule-fire-9", "spaces/ROOM/threads/T", "1700000001", "", undefined];
  for (const channelId of THREAD_CHANNELS) for (const threadKey of [...SESSION_KEYS, undefined]) for (const admissionThreadKey of admissions) {
    const rec = { channelId, threadKey, admissionThreadKey };
    assert.equal(backgroundDeliveryThread(rec), OLD_THREADS.delivery(rec), JSON.stringify(rec));
  }
  // The frozen rows: only a Slack schedule fire posts into its signed thread.
  assert.equal(backgroundDeliveryThread({ channelId: "C0THREADS", threadKey: "sched-7-1", admissionThreadKey: "1700000000.000200" }), "1700000000.000200");
  assert.equal(backgroundDeliveryThread({ channelId: "C0THREADS", threadKey: "sched-7-1", admissionThreadKey: "schedule-fire-9" }), "sched-7-1");
  assert.equal(backgroundDeliveryThread({ channelId: "teams:19:room@thread.tacv2", threadKey: "sched-7-1", admissionThreadKey: "1700000000" }), "sched-7-1");
  assert.equal(backgroundDeliveryThread({ channelId: "gchat:spaces/ROOM", threadKey: "sched-7-1", admissionThreadKey: "spaces/ROOM/threads/T" }), "sched-7-1");
});

test("the secret-host continuation is accepted on exactly the same chat systems", () => {
  // No transport target: accepted events stay pending and nothing runs.
  const inbox = createSecretHostContinuation({ target: () => null, runner: async () => { throw new Error("must not run"); } });
  inbox.start();
  try {
    // (An empty conversation id is refused by the inbox itself, before and after.)
    THREAD_CHANNELS.filter(Boolean).forEach((channelId, i) => {
      const record = { id: `equiv-continuation-${i}`, action: { channelId, authorId: "U0EQUIV", threadKey: "1700000000.000100", slug: "equiv" } };
      assert.equal(inbox.enqueue(record), OLD_THREADS.continues(channelId), channelId);
    });
  } finally { inbox.stop(); }
  assert.deepEqual(["C0THREADS", "teams:19:room@thread.tacv2", "gchat:spaces/ROOM"].map(OLD_THREADS.continues), [true, false, false]);
});

test("a visible turn is shown in the same thread as before", async () => {
  let n = 0;
  for (const channelId of THREAD_CHANNELS.filter(Boolean)) for (const threadKey of SESSION_KEYS.filter(Boolean)) {
    const key = `equiv-shown::${++n}`;
    const handle = { authorId: "U0EQUIV", runId: `equiv-shown-${n}`, origin: "slack_foreground", channelId, threadKey };
    await runQueue.acquire(key, handle);
    try {
      const shown = [...activeNativeTurns()].filter(turn => turn.channelId === channelId).map(turn => turn.threadKey);
      const old = OLD_THREADS.shown(channelId, threadKey);
      assert.deepEqual(shown, old ? [old] : [], `${channelId} ${threadKey}`);
    } finally { runQueue.release(key, handle); }
  }
});

test("the gateway's thread index records the same starters and links as before", () => {
  let n = 0;
  const gchat = (over: Row = {}) => {
    const i = ++n;
    return { platform: "googlechat", conversationId: `gchat:spaces/EQ${i}`, rawConversationId: `spaces/EQ${i}`, threadKey: `spaces/EQ${i}/threads/T${i}`,
      kind: "channel", raw: { message: { threadReply: false } }, ...over };
  };
  const teams = (over: Row = {}) => {
    const i = ++n;
    return { platform: "msteams", conversationId: `teams:19:eq${i}@thread.tacv2`, rawConversationId: `19:eq${i}@thread.tacv2`, threadKey: `${1000 + i}`,
      messageId: `${1000 + i}`, kind: "channel", raw: { tenantId: "tenant", teamId: "team" }, ...over };
  };
  const messages: Row[] = [
    gchat(), gchat({ raw: { message: { threadReply: true } } }), gchat({ threadKey: undefined }), gchat({ kind: "dm", isDM: true }),
    gchat({ rawConversationId: "spaces/ELSEWHERE" }), gchat({ rawConversationId: "not a space" }),
    teams(), teams({ messageId: "reply-1" }), teams({ kind: "group", raw: {} }), teams({ kind: "group", replyToId: "parent", raw: {} }),
    teams({ kind: "personal", isDM: true }), teams({ kind: "personal" }), teams({ rawConversationId: "" }),
    { platform: "slack", conversationId: "C0INDEX", threadKey: "1700000000.000100", kind: "channel" },
    { platform: "googlechat", conversationId: "teams:19:mixed@thread.tacv2", threadKey: "spaces/X/threads/Y", kind: "channel" },
    { platform: "probe", conversationId: "probe:X", threadKey: "T", kind: "channel" }, { conversationId: "C0NOPLATFORM", threadKey: "T", kind: "channel" },
  ];
  for (const [i, base] of messages.entries()) {
    const threadKey = base.isDM ? base.conversationId : base.threadKey || `${base.conversationId}/threads/fallback`;
    const message: Row = { messageId: `m-${i}`, userId: `person-${i}`, text: "Please help", trigger: "message", ...base };
    const row = platformThreads.recordPlatformThreadMessage({ message, slug: `equiv-index-${i}`, threadKey });
    const label = JSON.stringify(base);
    if (!OLD_THREADS.indexed(message.platform) || parseConversationId(message.conversationId).platform !== message.platform) {
      assert.equal(row, null, label);
      continue;
    }
    assert.equal(row.starter_id, OLD_THREADS.rootKnown(message, threadKey) ? message.userId : "", label);
    assert.equal(row.source_url, OLD_THREADS.sourceUrl(message, threadKey), label);
  }
  // The frozen rows.
  const root = platformThreads.getPlatformThread("gchat:spaces/EQ1", "spaces/EQ1/threads/T1");
  assert.deepEqual([root.starter_id, root.source_url], ["person-0", "https://chat.google.com/room/EQ1/T1"]);
  const teamsRoot = platformThreads.getPlatformThread("teams:19:eq7@thread.tacv2", "1007");
  assert.deepEqual([teamsRoot.starter_id, teamsRoot.source_url],
    ["person-6", "https://teams.microsoft.com/l/message/19%3Aeq7%40thread.tacv2/1007?tenantId=tenant&groupId=team"]);

  // A request the gateway posted for a person.
  for (const channelId of ["gchat:spaces/REQ", "teams:19:req@thread.tacv2", "C0REQ", "probe:X"]) for (const opened of [true, false]) for (const threaded of [true, false]) {
    const i = ++n;
    const { platform, id: rawConversationId } = parseConversationId(channelId);
    const threadKey = platform === "googlechat" ? `spaces/REQ/threads/R${i}` : `${2000 + i}`;
    const request = { channelId, slug: `equiv-request-${i}`, threadKey, messageId: `r-${i}`, userId: `requester-${i}`, title: "Asked", opened, threaded };
    const row = platformThreads.recordPlatformThreadRequest(request);
    const label = JSON.stringify(request);
    if (!OLD_THREADS.indexed(platform)) { assert.equal(row, null, label); continue; }
    assert.equal(row.starter_id, opened ? request.userId : "", label);
    assert.equal(row.source_url, opened ? OLD_THREADS.sourceUrl({ platform, rawConversationId, messageId: request.messageId, kind: threaded ? "channel" : "group" }, threadKey) : "", label);
  }
});

test("a starting turn reopens a Done thread on exactly the same chat systems", async () => {
  const db = getDb();
  let n = 0;
  for (const channelId of ["C0REOPEN", "teams:19:reopen@thread.tacv2", "gchat:spaces/REOPEN"]) {
    const threadKey = `reopen-${++n}`;
    db.prepare(`INSERT INTO platform_threads(channel_id,thread_ts,platform,slug,starter_id,title,updated_ms,last_message_ms,status,done_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(channelId, threadKey, parseConversationId(channelId).platform, `equiv-reopen-${n}`, "U0STARTER", "Done thread", 1000, 1000, "done", 1000);
    const key = `equiv-reopen::${n}`;
    const handle = { authorId: "U0EQUIV", runId: `equiv-reopen-${n}`, origin: "slack_foreground", channelId, threadKey };
    await runQueue.acquire(key, handle);
    runQueue.release(key, handle);
    const reopened = db.prepare("SELECT done_ms FROM platform_threads WHERE channel_id=? AND thread_ts=?").get(channelId, threadKey).done_ms === 0;
    assert.equal(reopened, OLD_THREADS.reopens(channelId), channelId);
  }
  assert.deepEqual(["C0REOPEN", "teams:19:reopen@thread.tacv2", "gchat:spaces/REOPEN"].map(OLD_THREADS.reopens), [false, true, true]);
});

test("the thread facts are declared per chat system and least on the probe", () => {
  const facts = (id: string, adapter: Row) => ({ sessionQueue: (id === "probe" ? adapter.capabilities : capabilitiesFor(id)).sessionQueue,
    displayThread: typeof adapter.displayThread, threadRoot: typeof adapter.threadRoot, indexedThreadLink: typeof adapter.indexedThreadLink });
  assert.deepEqual(facts("slack", platformOr("slack")), { sessionQueue: "gateway", displayThread: "function", threadRoot: "undefined", indexedThreadLink: "undefined" });
  for (const id of ["msteams", "googlechat"]) {
    assert.deepEqual(facts(id, platformOr(id)), { sessionQueue: "transport", displayThread: "undefined", threadRoot: "function", indexedThreadLink: "function" }, id);
  }
  assert.deepEqual(facts("probe", probe), { sessionQueue: "transport", displayThread: "undefined", threadRoot: "undefined", indexedThreadLink: "undefined" });
  // Without its own mapping a chat system shows the session key itself; Slack's mapping is slackThreadFor.
  assert.equal(displayThreadFor(probe, "sched-1"), "sched-1");
  for (const key of SESSION_KEYS) assert.equal(platformOr("slack").displayThread(key), slackThreadFor(key), key);
  const base = { id: "rules", label: "Rules", idPrefix: "rules:", folderName: "rules", transport: "test", status: "scaffold", conversationKinds: ["channel"],
    capabilities: {}, formatOutbound: () => ({ text: "", chunks: [] }), createConnector: () => null, health: async () => ({ ready: false }) };
  for (const method of ["displayThread", "threadRoot", "indexedThreadLink"]) {
    assert.throws(() => validatePlatformAdapter({ ...base, [method]: "yes" }), new RegExp(`${method} must be a function`), method);
  }
  assert.throws(() => validatePlatformAdapter({ ...base, capabilities: { sessionQueue: "slack" } }), /sessionQueue/);
});
