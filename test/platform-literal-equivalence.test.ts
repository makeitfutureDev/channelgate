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
const { createTeamsConnector } = await load("../src/platforms/msteams/connector.js");
const { createGoogleChatConnector } = await load("../src/platforms/googlechat/connector.js");
const { retiresWorkingMessage } = await load("../src/platforms/answer-delivery.js");
const { typingProgress } = await load("../src/platforms/conversation-progress.js");
const { workingPlaceholderText } = await load("../src/platforms/conversation-turn.ts");
const { slackNotifyMarkup, notifyMention } = await load("../src/platforms/notify-mentions.ts");
const { followsQuotedControl } = await load("../src/platforms/reply-sessions.js");
const { hasVoiceAttachments } = await load("../src/platforms/voice.js");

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

// The values each adapter declared for `mentionSyntax` before the neutral rename.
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
  inlineMarkup: (id: string) => OLD_MENTION_SYNTAX[id] === "slack",
  // reply-sessions.js: an un-threaded top-level control follows the quoted message.
  quoted: (platform: string | undefined) => platform === "googlechat",
};

// The rows themselves, frozen: a later change that moves one fails here before it ships.
const EXPECTED: Row = {
  slack: { retire: false, typing: false, placeholder: "_Working on it…_", voicePlaceholder: "_Preparing voice transcription…_", inlineMarkup: true, quoted: false },
  msteams: { retire: true, typing: true, placeholder: "_⏳ Agent is working…_", voicePlaceholder: "_⏳ Preparing voice transcription…_", inlineMarkup: false, quoted: false },
  "msteams-no-typing-call": { retire: true, typing: true, placeholder: "_⏳ Agent is working…_", voicePlaceholder: "_⏳ Preparing voice transcription…_", inlineMarkup: false, quoted: false },
  googlechat: { retire: true, typing: false, placeholder: "_⏳ Agent is working…_", voicePlaceholder: "_Preparing voice transcription…_", inlineMarkup: false, quoted: true },
  probe: { retire: false, typing: false, placeholder: "_Working on it…_", voicePlaceholder: "_Preparing voice transcription…_", inlineMarkup: false, quoted: false },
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
      inlineMarkup: OLD.inlineMarkup(id),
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
