// The approval card defined once (src/gateway/approval-card.ts) and drawn on Microsoft Teams and
// Google Chat by their own renderers: the requester, the tier notice, one button per scope, Deny,
// Comment on a sign-off card, and the settled notice. Every kind of approval is posted through the
// real approvals core (requestApproval → platforms/approval-delivery.js) and decided with the card's
// own click data, so what a button carries is what decides. Cards posted before the card model keep
// deciding as they always did (test/platform-approvals.test.js, test/teams-ui-actions.test.ts,
// test/googlechat-ui-actions.test.ts). Slack draws the same card (its golden against the Block Kit
// card it had, its clicks through the router, and its legacy buttons are at the end of this file).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { setUser, saveChannelMeta } = await load("../src/config/store.js");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
const { requestApproval, lookupApproval, handlePlatformApproval, approvalScopesFor, MODEL_REQUESTED_NOTE: CORE_NOTE } = await import("../src/gateway/approvals.ts");
const { approvalRequestCard, approvalOutcomeNotice, approvalTierNotice, MODEL_REQUESTED_NOTE, APPROVAL_ACTION, DURABLE_NOTE, COMMENT_LABEL } = await import("../src/gateway/approval-card.ts");
// The renderers' outputs are read as plain JSON here (their exact shapes are what is asserted).
const { renderUiCard: teamsCard, decodeTeamsUiClick } = await load("../src/platforms/msteams/ui-render.ts");
const { renderUiCard: chatCard } = await load("../src/platforms/googlechat/ui-render.ts");
const { renderUiBlocks } = await import("../src/slack/ui-render.ts");
const { googleChatActionData, createGoogleChatControls } = await load("../src/platforms/googlechat/controls.js");
const { BACKGROUND_STATUS_ACTION } = await load("../src/gateway/background-status.js");
const { withChatUi, withTeamsUi } = await import("./fixtures/ui-connectors.ts");

type Json = Record<string, any>;
const ID = "5f0c9a52-6d3e-4b1a-8f27-0c1d2e3f4a5b";
const tick = () => new Promise((resolve) => setImmediate(resolve));
const buttons = (card: Json) => card.actions.filter((item: Json) => item.kind === "action");
const chatButtons = (card: Json) => card.sections.flatMap((section: Json) => section.widgets).flatMap((widget: Json) => widget.buttonList?.buttons || []);
const chatParameters = (button: Json) => Object.fromEntries(button.onClick.action.parameters.map(({ key, value }: Json) => [key, value]));

// ── The card ────────────────────────────────────────────────────────────────────────────────────

test("a permission card offers one Approve button per scope and Deny, each naming the request and its answer", () => {
  const card = approvalRequestCard({ id: ID, toolName: "Bash", target: "touch fixture.txt", authorId: "29:card-author", approvalType: "permission" },
    { scopes: approvalScopesFor({ approvalType: "permission" }) });
  assert.equal(card.ref, ID);
  assert.equal(card.title, "🔒 Permission needed — Bash");
  assert.deepEqual(buttons(card).map((item: Json) => [item.action, item.label, item.data]), [
    [APPROVAL_ACTION, "Approve once", { scope: "once" }], [APPROVAL_ACTION, "Approve for this thread", { scope: "thread" }],
    [APPROVAL_ACTION, "Approve forever", { scope: "forever" }], [APPROVAL_ACTION, "Deny", { decision: "deny" }]]);
  assert.ok(buttons(card).every((item: Json) => item.submitsInputs === false), "no permission button reads an input");
  assert.equal(card.fields, undefined, "a permission card has no comment box (as on Slack)");
  assert.deepEqual(card.body[0], { kind: "preview", text: "touch fixture.txt", max: 2800 });
  assert.deepEqual(card.body[1], { kind: "person", userId: "29:card-author", suffix: "'s request wants to do this. Approve?" });
  assert.doesNotMatch(card.text, /29:card-author/, "the plain text never shows a raw id");
});

test("the model's own request offers Approve once only and says the model asked", () => {
  assert.equal(CORE_NOTE, MODEL_REQUESTED_NOTE, "the core re-exports the card's note");
  // Even handed every scope, the card offers the one decision such a request can have.
  const card = approvalRequestCard({ id: ID, toolName: "deploy", authorId: "29:card-author", approvalType: "permission", modelRequested: true }, { scopes: ["once", "thread", "forever"] });
  assert.match(card.title, /asked for by the model/);
  assert.deepEqual(buttons(card).map((item: Json) => item.label), ["Approve once", "Deny"]);
  assert.ok(JSON.stringify(card.body).includes(MODEL_REQUESTED_NOTE));
});

test("a sign-off card keeps the request's own words and carries the durable note, the tier notice and Comment", () => {
  const card = approvalRequestCard({ id: ID, toolName: "Create 2 forks", target: "Fork the thread twice", authorId: "29:card-author", approvalType: "agent",
    approveText: "Create 2 forks", denyText: "Cancel", requiredTier: "owner", durable: true }, { scopes: ["once"] });
  assert.equal(card.title, "Create 2 forks");
  assert.deepEqual(buttons(card).map((item: Json) => [item.label, item.data, item.submitsInputs]),
    [["Create 2 forks", { scope: "once" }, false], ["Cancel", { decision: "deny" }, false], ["Comment", { decision: "comment" }, true]]);
  assert.deepEqual(card.fields?.map((field: Json) => [field.id, field.kind, field.required, field.maxLength]), [["comment", "text", true, 4000]]);
  // The box rides the card beside Approve and Deny: its label says only Comment sends it.
  assert.equal(card.fields?.[0].label, COMMENT_LABEL);
  assert.match(COMMENT_LABEL, /only the Comment button sends it; Approve and Deny ignore this box/);
  const said = card.body.map((block: Json) => block.md || block.suffix || "");
  assert.ok(said.includes(" asked for approval."), JSON.stringify(said));
  assert.ok(said.includes(DURABLE_NOTE));
  assert.ok(said.includes(approvalTierNotice("owner")));
  // A dialog where the connection opens one (the Block Kit card's Comment).
  const dialog = approvalRequestCard({ id: ID, toolName: "x", approvalType: "agent" }, { scopes: ["once"], commentDialog: true });
  assert.equal(buttons(dialog).at(-1).opens, "dialog");
  // A volatile sign-off waits before continuing; no tier, no tier line.
  const volatile = approvalRequestCard({ id: ID, toolName: "Plan", authorId: "29:card-author", approvalType: "agent" }, { scopes: ["once"] });
  assert.deepEqual(volatile.body.map((block: Json) => block.suffix || block.md), [" asked for approval before continuing."]);
  assert.deepEqual(buttons(volatile).map((item: Json) => item.label), ["Approve", "Deny", "Comment"]);
});

test("the tier notice states who may approve, in the Block Kit card's sentences without its markup", () => {
  assert.equal(approvalTierNotice("worker"), "Any authorized channel member with write access may approve this; no admin is required.");
  assert.equal(approvalTierNotice("admin"), "Only a gateway admin can approve this; anyone eligible may Deny or Comment.");
  assert.equal(approvalTierNotice("manage"), "Only a channel manager (or a gateway admin) can approve this; anyone eligible may Deny or Comment.");
  assert.equal(approvalTierNotice("owner"), "Only the requester (or a gateway admin) can approve this; anyone eligible may Deny or Comment.");
  assert.equal(approvalTierNotice(""), "");
});

test("the HTTP API run and another channel's agent are named, never mentioned", () => {
  const api = approvalRequestCard({ id: ID, toolName: "Bash", authorId: "api", approvalType: "permission" }, { scopes: ["once"] });
  assert.deepEqual(api.body.at(-1), { kind: "text", md: "An HTTP API run wants to do this. Approve?" });
  const agent = approvalRequestCard({ id: ID, toolName: "Plan", authorId: "agent:ops-room", approvalType: "agent" }, { scopes: ["once"] });
  assert.deepEqual(agent.body.at(-1), { kind: "text", md: "The agent from #ops-room asked for approval before continuing." });
  assert.throws(() => approvalRequestCard({ id: ID, toolName: "x" }, { scopes: ["always"] }), /supported scopes/);
  assert.throws(() => approvalRequestCard({ id: "", toolName: "x" }, { scopes: ["once"] }), /request id/);
});

test("the settled card says the outcome; a started job is one Check status click away", () => {
  const said = (outcome: Json) => { const notice = approvalOutcomeNotice(outcome as any); return `${notice.title} | ${notice.text}`; };
  assert.equal(said({ kind: "resolved", toolName: "Bash", reason: "Approved by A", approve: true, scope: "thread" }), "🔒 Bash | ✅ Approved by A — won't ask again for Bash in this thread.");
  assert.equal(said({ kind: "resolved", toolName: "Bash", reason: "Approved by A", approve: true, scope: "forever" }), "🔒 Bash | ✅ Approved by A — Bash is now approved forever in this channel.");
  assert.equal(said({ kind: "resolved", toolName: "Bash", reason: "Denied by A", approve: false, scope: "" }), "🔒 Bash | 🚫 Denied by A.");
  assert.equal(said({ kind: "denied", toolName: "Plan", reason: "Denied by A" }), "🔒 Plan | 🚫 Denied by A.");
  assert.equal(said({ kind: "comment", toolName: "Plan", who: "A", comment: "Smaller, please" }), "💬 Plan | Changes requested by A:\nSmaller, please");
  assert.equal(said({ kind: "failed", toolName: "Plan", who: "A", error: "no slot" }), "⚠️ Plan | Approved by A, but the exact action could not complete: no slot");
  assert.equal(said({ kind: "replaced", toolName: "Plan", notice: "Replaced." }), "↪️ Plan | Replaced.");
  assert.equal(said({ kind: "consumed", toolName: "Plan", who: "A", reason: "Approved by A", completed: true, message: "Applied." }),
    "✅ Plan | ✅ Approved by A. Applied. This exact approval is now consumed.");
  const started = approvalOutcomeNotice({ kind: "consumed", toolName: "Shell", who: "A", reason: "Approved by A", label: "build", jobId: "0a1b2c3d" });
  assert.equal(started.ref, "0a1b2c3d");
  assert.deepEqual(started.actions.map((item: Json) => [item.action, item.label]), [[BACKGROUND_STATUS_ACTION, "Check status"]]);
});

test("a settled card whose action opened a conversation links it, drawn as a link button on every chat system", () => {
  const url = "https://app.slack.com/client/T0TEAM/C0CODE";
  const opened = approvalOutcomeNotice({ kind: "consumed", toolName: "code_channel", who: "A", reason: "Approved by A", completed: true,
    message: "✅ Opened code channel #fix-export for: Fix the export", link: { label: "Open the code channel", url } } as any);
  assert.equal(opened.text, "✅ Approved by A. ✅ Opened code channel #fix-export for: Fix the export This exact approval is now consumed.");
  assert.deepEqual(opened.actions.map((item: Json) => [item.kind, item.label, item.url]), [["link", "Open the code channel", url]]);
  const slack = renderUiBlocks(opened) as Json;
  const linkButtons = slack.blocks.flatMap((block: Json) => block.elements || []).filter((item: Json) => item.url);
  assert.deepEqual(linkButtons.map((item: Json) => [item.text.text, item.url]), [["Open the code channel", url]]);
  assert.doesNotMatch(JSON.stringify(slack.blocks), /&lt;#/);
  // An address that is no http(s) link is left out rather than drawn.
  const bare = approvalOutcomeNotice({ kind: "consumed", toolName: "code_channel", who: "A", reason: "Approved by A", completed: true,
    message: "Opened.", link: { label: "Open", url: "slack://channel?id=C0CODE" } } as any);
  assert.deepEqual(bare.actions, []);
});

// ── Drawn on each chat system ───────────────────────────────────────────────────────────────────

test("Teams: per-scope buttons carry their answer and read no input; Comment reads the comment box", () => {
  const permission = teamsCard(approvalRequestCard({ id: ID, toolName: "Bash", target: "ls", authorId: "29:card-author", approvalType: "permission" },
    { scopes: ["once", "thread", "forever"] }), { personName: () => "Card Author" });
  assert.deepEqual(permission.card.actions.map((item: Json) => [item.title, item.data, item.associatedInputs]), [
    ["Approve once", { cgAction: APPROVAL_ACTION, r: ID, scope: "once" }, "none"],
    ["Approve for this thread", { cgAction: APPROVAL_ACTION, r: ID, scope: "thread" }, "none"],
    ["Approve forever", { cgAction: APPROVAL_ACTION, r: ID, scope: "forever" }, "none"],
    ["Deny", { cgAction: APPROVAL_ACTION, r: ID, decision: "deny" }, "none"]]);
  assert.equal(permission.card.actions[3].style, "destructive");
  assert.deepEqual(permission.mentions.map((item: Json) => item.mentioned), [{ id: "29:card-author", name: "Card Author" }], "the requester is mentioned");
  assert.ok(!permission.card.body.some((item: Json) => item.type === "Input.ChoiceSet"), "no scope dropdown");

  const signOff = approvalRequestCard({ id: ID, toolName: "Plan", authorId: "29:card-author", approvalType: "agent", requiredTier: "manage" }, { scopes: ["once"] });
  const drawn = teamsCard(signOff, { personName: () => "Card Author" }).card;
  const comment = drawn.actions.find((item: Json) => item.title === "Comment");
  assert.deepEqual(comment.data, { cgAction: APPROVAL_ACTION, r: ID, decision: "comment" });
  assert.equal(comment.associatedInputs, undefined, "Comment submits the comment box");
  assert.ok(drawn.body.some((item: Json) => item.type === "Input.Text" && item.id === "comment" && item.isRequired));
  assert.ok(JSON.stringify(drawn.body).includes(approvalTierNotice("manage")));
  // A click reads the button it came from: Comment's input, and nothing from an Approve click.
  assert.deepEqual(decodeTeamsUiClick({ action: APPROVAL_ACTION, data: { r: ID, decision: "comment", comment: "Smaller" } }, signOff).values, { comment: ["Smaller"] });
  assert.deepEqual(decodeTeamsUiClick({ action: APPROVAL_ACTION, data: { r: ID, scope: "once", comment: "Smaller" } }, signOff).values, {});
});

test("Google Chat: per-scope buttons carry their answer; beside a comment box Approve and Deny ignore it", () => {
  const permission = chatCard(approvalRequestCard({ id: ID, toolName: "Bash", authorId: "users/42", approvalType: "permission" },
    { scopes: ["once", "thread", "forever"] }), { capabilities: { buttons: true, modals: true } });
  assert.deepEqual(chatButtons(permission).map((button: Json) => [button.text, chatParameters(button)]), [
    ["Approve once", { cgAction: APPROVAL_ACTION, stateId: "", r: JSON.stringify(ID), scope: '"once"', cgInputs: '"none"' }],
    ["Approve for this thread", { cgAction: APPROVAL_ACTION, stateId: "", r: JSON.stringify(ID), scope: '"thread"', cgInputs: '"none"' }],
    ["Approve forever", { cgAction: APPROVAL_ACTION, stateId: "", r: JSON.stringify(ID), scope: '"forever"', cgInputs: '"none"' }],
    ["Deny", { cgAction: APPROVAL_ACTION, stateId: "", r: JSON.stringify(ID), decision: '"deny"' }]]);
  assert.ok(JSON.stringify(permission).includes("&lt;users/42&gt;") || JSON.stringify(permission).includes("<users/42>"), "the requester is mentioned");

  const signOff = chatCard(approvalRequestCard({ id: ID, toolName: "Plan", authorId: "users/42", approvalType: "agent", requiredTier: "admin" }, { scopes: ["once"] }),
    { capabilities: { buttons: true, modals: true } });
  assert.ok(JSON.stringify(signOff).includes(approvalTierNotice("admin")));
  const byLabel = Object.fromEntries(chatButtons(signOff).map((button: Json) => [button.text, button]));
  // What the click reader (controls.js googleChatActionData) hands the decision for each button,
  // with a comment typed in the box.
  const clicked = (label: string) => ({ ...googleChatActionData({ action: { function: APPROVAL_ACTION, parameters: byLabel[label].onClick.action.parameters },
    formInputs: { comment: { stringInputs: { value: ["Smaller, please"] } } } }).data });
  assert.deepEqual(clicked("Approve"), { stateId: "", r: ID, scope: "once" });
  assert.deepEqual(clicked("Deny"), { stateId: "", r: ID, decision: "deny" });
  assert.deepEqual(clicked("Comment"), { stateId: "", r: ID, decision: "comment", comment: "Smaller, please" });
  // Over Pub/Sub no click arrives: nothing to click is drawn (the core decides through links there).
  const pubsub = chatCard(approvalRequestCard({ id: ID, toolName: "Bash", approvalType: "permission" }, { scopes: ["once"] }), { capabilities: { buttons: false } });
  assert.ok(!pubsub || chatButtons(pubsub).length === 0);
});

test("Slack's renderer carries each button's answer too", () => {
  const { blocks } = renderUiBlocks(approvalRequestCard({ id: ID, toolName: "Bash", authorId: "U0CARD", approvalType: "permission" }, { scopes: ["once", "thread"] }));
  const elements = blocks.find((block: Json) => block.type === "actions")!.elements as Json[];
  assert.deepEqual(elements.map((item) => JSON.parse(item.value)), [{ r: ID, scope: "once" }, { r: ID, scope: "thread" }, { r: ID, decision: "deny" }]);
});

// ── Every kind, posted through the core and decided with its own click data ─────────────────────

const TEAMS = "teams:19:approval-card@thread.tacv2", TEAMS_SLUG = "approval-card-teams";
const CHAT = "gchat:spaces/APPROVALCARD", CHAT_SLUG = "approval-card-chat", CHAT_THREAD = "spaces/APPROVALCARD/threads/t1";
const SIDES = [
  { label: "Microsoft Teams", channelId: TEAMS, slug: TEAMS_SLUG, platform: "msteams", threadKey: "group:approval-card",
    author: "29:approval-card-author", admin: "29:approval-card-admin", member: "29:approval-card-member", person: (id: string) => `29:approval-card-${id}` },
  { label: "Google Chat", channelId: CHAT, slug: CHAT_SLUG, platform: "googlechat", threadKey: CHAT_THREAD,
    author: "approval-card-author@example.com", admin: "approval-card-admin@example.com", member: "approval-card-member@example.com", person: (id: string) => `approval-card-${id}@example.com` },
] as const;
const posted: Record<string, Json[]> = { msteams: [], googlechat: [] }, repainted: Record<string, Json[]> = { msteams: [], googlechat: [] };
// The id of the n-th card posted on a side (a Google Chat message name, as controls.js checks on a click).
const registered: Record<string, Json> = {};
const messageOf = (platform: string, n: number) => (platform === "googlechat" ? `spaces/APPROVALCARD/messages/card-${n}` : `${platform}-card-${n}`);
for (const side of SIDES) {
  for (const [id, role] of [[side.author, {}], [side.admin, { isAdmin: true }], [side.member, {}]] as const) {
    await setUser(id, { name: id === side.author ? "Card Author" : "Someone Else", approved: true, platform: side.platform, ...role });
  }
  await saveChannelMeta(side.slug, { channelId: side.channelId, platform: side.platform, access: "approved", adminMode: false, autoMode: false, allowBash: true });
  const connector: Json = { platform: side.platform, ready: () => true,
    postCard: async (payload: Json) => { posted[side.platform].push(payload); return { messageId: messageOf(side.platform, posted[side.platform].length), conversationId: side.channelId }; },
    updateCard: async (payload: Json) => { repainted[side.platform].push(payload); },
    edit: async () => {}, openDm: async () => "", post: async () => assert.fail("a native approval never posts a fallback") };
  if (side.platform === "msteams") withTeamsUi(connector);
  else withChatUi(connector, { buttons: true, modals: true });
  registered[side.platform] = connector;
  registerTransport(side.platform, { getConnector: () => connector });
}
after(() => { for (const side of SIDES) unregisterTransport(side.platform); });

// Each kind as its own module asks for it (approval type, tier, button words, the durable action).
function kinds(side: typeof SIDES[number]) {
  const where = { channelId: side.channelId, slug: side.slug, authorId: side.author, threadKey: side.threadKey };
  return [
    { kind: "permission", ask: { toolName: "Bash", toolInput: { command: "touch fixture.txt" }, approvalType: "permission" } },
    { kind: "agent sign-off", ask: { toolName: "Review plan", toolInput: { details: "Exact plan" }, approvalType: "agent", requiredTier: "owner" } },
    { kind: "Composio membership", ask: { toolName: "Approve connector access change", toolInput: { details: "Add the Slack toolkit" }, approvalType: "agent", approveText: "Approve once", denyText: "Deny" } },
    { kind: "background_shell", ask: { toolName: "Background shell", approvalType: "agent", requiredTier: "admin", durableAction: { kind: "background_shell", ...where, command: "true", label: "build" } } },
    { kind: "channel_instructions", ask: { toolName: "Channel instructions", approvalType: "agent", requiredTier: "manage",
      durableAction: { kind: "channel_instructions", ...where, text: "Answer briefly.", mode: "append", fingerprint: "f1" } } },
    { kind: "control_plane", ask: { toolName: "change_setting", approvalType: "agent", requiredTier: "admin",
      durableAction: { kind: "control_plane", ...where, tool: "change_setting", args: { key: "posture.network", value: "on" }, tier: "admin" } } },
    { kind: "thread_forks", ask: { toolName: "Create 2 forks", approvalType: "agent", requiredTier: "owner", approveText: "Create 2 forks", denyText: "Cancel",
      durableAction: { kind: "thread_forks", ...where, forks: 2, sourceSessionId: "s1", sourceEngine: "e1", sourceScope: "thread" } } },
    { kind: "secret_host", ask: { toolName: "Use variable API_KEY on api.example.com", approvalType: "agent", requiredTier: "manage",
      durableAction: { kind: "secret_host", ...where, secretName: "API_KEY", scope: "channel", host: "api.example.com" } } },
    { kind: "channel_access", ask: { toolName: "Channel access request", approvalType: "agent", requiredTier: "manage",
      durableAction: { kind: "channel_access", ...where, requesterId: side.author } } },
    { kind: "user_approval", ask: { toolName: "ChannelGate user approval", approvalType: "agent", requiredTier: "admin", approveText: "Approve as a user", denyText: "Decline",
      durableAction: { kind: "user_approval", ...where, requesterId: side.author } } },
  ];
}

for (const side of SIDES) {
  for (const { kind, ask } of kinds(side)) {
    test(`${side.label}, ${kind}: the card shows the requester, the tier and its buttons, and its own click data decides it`, async () => {
      const before = posted[side.platform].length;
      const pending = requestApproval(null, { channelId: side.channelId, slug: side.slug, authorId: side.author, threadKey: side.threadKey, ...ask } as any);
      await tick();
      const answer = (ask as Json).durableAction ? await pending : null;
      if (answer) assert.equal(answer.pending, true, String(answer.reason));
      assert.equal(posted[side.platform].length, before + 1, "one card");
      const { card, text } = posted[side.platform].at(-1)!;
      const messageId = messageOf(side.platform, posted[side.platform].length);
      assert.equal(text, `Approval requested: ${ask.toolName}`);
      const json = JSON.stringify(card);
      // The requester: a Teams mention entity, the Chat person's display name.
      if (side.platform === "msteams") assert.deepEqual(card.msteams?.entities?.map((item: Json) => item.mentioned.id), [side.author]);
      else assert.ok(json.includes("Card Author"), "the requester is named");
      assert.ok(!json.includes(side.author) || side.platform === "msteams", "a Chat card never shows the requester's raw id");
      const tier = approvalTierNotice((ask as Json).requiredTier || "");
      if (tier && ask.approvalType === "agent") assert.ok(json.includes(tier), `${kind}: the tier notice`);
      // The buttons: their labels and the answer each carries.
      const drawn = side.platform === "msteams"
        ? card.actions.map((item: Json) => [item.title, item.data])
        : chatButtons(card).map((button: Json) => [button.text, Object.fromEntries(Object.entries(chatParameters(button)).filter(([key]) => !["cgAction", "stateId", "cgInputs"].includes(key)).map(([key, value]) => [key, JSON.parse(value as string)]))]);
      const id = side.platform === "msteams" ? card.actions[0].data.r : JSON.parse(chatParameters(chatButtons(card)[0]).r);
      assert.ok(lookupApproval(id).entry, "the buttons name a pending request");
      const scopes = ask.approvalType === "permission" ? ["Approve once", "Approve for this thread", "Approve forever"] : [(ask as Json).approveText || "Approve"];
      assert.deepEqual(drawn.map(([label]: [string]) => label), [...scopes, ask.approvalType === "permission" ? "Deny" : (ask as Json).denyText || "Deny", ...(ask.approvalType === "agent" ? ["Comment"] : [])]);
      const data = (label: string) => {
        const found = drawn.find(([shown]: [string]) => shown === label)[1];
        const { cgAction: _action, r: _ref, ...rest } = found;
        return rest;
      };
      const click = { id, conversationId: side.channelId, messageId, actorId: side.admin };
      // A forged answer decides nothing: an unknown decision, nothing at all, an empty comment.
      for (const forged of [{ decision: "grant" }, {}, { decision: "comment", comment: "  " }]) {
        assert.equal((await handlePlatformApproval({ ...click, ...forged } as any)).code, 400, JSON.stringify(forged));
        assert.ok(lookupApproval(id).entry, "still pending");
      }
      const repaints = repainted[side.platform].length;
      if (ask.approvalType === "permission") {
        // A member may not remember a tool forever (a channel manager's call); the thread scope decides.
        assert.equal((await handlePlatformApproval({ ...click, actorId: side.member, ...data("Approve forever") })).code, 403);
        const decided = await handlePlatformApproval({ ...click, actorId: side.member, ...data("Approve for this thread") });
        assert.equal(decided.ok, true, decided.error);
        assert.equal(decided.scope, "thread");
        assert.equal((await pending as Json).allow, true);
      } else if (ask.approvalType === "agent" && !(ask as Json).durableAction) {
        const decided = await handlePlatformApproval({ ...click, ...data("Comment"), comment: "Smaller, please" });
        assert.equal(decided.ok, true, decided.error);
        assert.equal(decided.decision, "deny");
        const result = await pending as Json;
        assert.equal(result.allow, false);
        assert.equal(result.comment, "Smaller, please");
      } else {
        const decided = await handlePlatformApproval({ ...click, ...data((ask as Json).denyText || "Deny") });
        assert.equal(decided.ok, true, decided.error);
        assert.equal(decided.decision, "deny");
      }
      assert.equal(lookupApproval(id).entry, null, "decided once");
      // The card shows the outcome for everyone, as the shared notice.
      assert.equal(repainted[side.platform].length, repaints + 1, "the card is repainted");
      const settled = JSON.stringify(repainted[side.platform].at(-1)!.card);
      assert.match(settled, /(Approved|Denied|Changes requested) by Someone Else/, "the decider is named by their ChannelGate name");
      assert.ok(!settled.includes(side.admin) && !settled.includes(side.member), "never by a raw id");
    });
  }
}

// ── A real click through Google Chat's controls: the decision's outcome card is the one that stays ──

test("Google Chat: a click leaves the decision's own outcome card (the router does not paint over it)", async () => {
  const side = SIDES[1];
  const before = posted.googlechat.length;
  const pending = requestApproval(null, { channelId: side.channelId, slug: side.slug, authorId: side.author, threadKey: side.threadKey,
    // Not Bash: the permission case above approved Bash for this thread.
    toolName: "Write", toolInput: { file_path: "outcome.txt", content: "x" }, approvalType: "permission" } as any);
  await tick();
  assert.equal(posted.googlechat.length, before + 1);
  const card = posted.googlechat.at(-1)!.card;
  const button = chatButtons(card).find((item: Json) => item.text === "Approve for this thread");
  const messageId = messageOf("googlechat", posted.googlechat.length);
  const connector = registered.googlechat;
  const repaints = repainted.googlechat.length;
  const controls = createGoogleChatControls({ connector, authorize: async () => assert.fail("no workspace access"), log: { warn() {} } });
  await controls.onCard({ conversationId: side.channelId, rawConversationId: "spaces/APPROVALCARD", userId: side.member, userResourceName: "users/9001",
    messageId, threadKey: side.threadKey, action: { function: APPROVAL_ACTION, parameters: button.onClick.action.parameters }, formInputs: {}, raw: {} });
  assert.equal((await pending as Json).allow, true);
  const after = repainted.googlechat.slice(repaints);
  assert.equal(after.length, 1, "one repaint: the decision's own");
  assert.equal(after[0].messageId, messageId);
  const shown = JSON.stringify(after[0].card);
  assert.match(shown, /Approved by Someone Else — won(?:'|&#39;)t ask again for Write in this thread\./);
  assert.doesNotMatch(shown, /Approval recorded/);
});

// ── Slack: the same card, its words, its clicks through the router, and its legacy buttons ─────────

const { handleSlackUiAction, handleSlackUiView } = await import("../src/slack/ui-actions.ts");
const { handleApprovalClick, handleApprovalCommentSubmit, setApprovalClient, fencedPreview: slackPreview, requesterLabel: slackRequester } = await load("../src/slack/approvals.js");
const { API_PRINCIPAL, agentPrincipal, isApiPrincipal, isAgentPrincipal } = await load("../src/config/api-principal.js");
const { getDb } = await load("../src/db/index.js");

// The Block Kit card before the card model (src/slack/approvals.js approvalBlocks), verbatim: the
// oracle of what a Slack card says.
function legacyTierNotice(requiredTier = "") {
  if (requiredTier === "worker") return " Any authorized channel member with *write access* may approve this; no admin is required.";
  if (requiredTier === "admin") return " Only a gateway *admin* can approve this; anyone eligible may Deny or Comment.";
  if (requiredTier === "manage") return " Only a channel *manager* (or a gateway admin) can approve this; anyone eligible may Deny or Comment.";
  if (requiredTier === "owner") return " Only the requester (or a gateway admin) can approve this; anyone eligible may Deny or Comment.";
  return "";
}
function legacyApprovalBlocks(id: string, toolName: string, target: string, authorId: string, { approvalType = "permission", approveText = "Approve", denyText = "Deny", durable = false, requiredTier = "", modelRequested = false } = {}): Json[] {
  const preview = slackPreview(target);
  if (approvalType === "agent") {
    return [
      { type: "section", text: { type: "mrkdwn", text: `*${toolName}*${preview}\n${slackRequester(authorId)} asked for approval${durable ? ". This exact request remains actionable across gateway restarts until handled." : " before continuing."}${legacyTierNotice(requiredTier)}` } },
      { type: "actions", elements: [
        { type: "button", style: "primary", text: { type: "plain_text", text: approveText.slice(0, 75) || "Approve" }, action_id: "cg_approve", value: id },
        { type: "button", style: "danger", text: { type: "plain_text", text: denyText.slice(0, 75) || "Deny" }, action_id: "cg_deny", value: id },
        { type: "button", text: { type: "plain_text", text: "Comment" }, action_id: "cg_approval_comment", value: id },
      ] },
    ];
  }
  const requester = isApiPrincipal(authorId) || isAgentPrincipal(authorId) ? slackRequester(authorId) : `<@${authorId}>'s request`;
  if (modelRequested) {
    return [
      { type: "section", text: { type: "mrkdwn", text: `🔒 *Permission asked for by the model* — \`${toolName}\`${preview}\n${requester}: ${MODEL_REQUESTED_NOTE}` } },
      { type: "actions", elements: [
        { type: "button", style: "primary", text: { type: "plain_text", text: "Approve once" }, action_id: "cg_approve_once", value: id },
        { type: "button", style: "danger", text: { type: "plain_text", text: "Deny" }, action_id: "cg_deny", value: id },
      ] },
    ];
  }
  return [
    { type: "section", text: { type: "mrkdwn", text: `🔒 *Permission needed* — \`${toolName}\`${preview}\n${requester} wants to do this. Approve?` } },
    { type: "actions", elements: [
      { type: "button", style: "primary", text: { type: "plain_text", text: "Approve once" }, action_id: "cg_approve_once", value: id },
      { type: "button", text: { type: "plain_text", text: "Approve for this thread" }, action_id: "cg_approve_thread", value: id },
      { type: "button", text: { type: "plain_text", text: "Approve forever" }, action_id: "cg_approve_always", value: id },
      { type: "button", style: "danger", text: { type: "plain_text", text: "Deny" }, action_id: "cg_deny", value: id },
    ] },
  ];
}
// What a person reads on a card: every line and every button, Slack's escapes undone and its
// emphasis and inline-code marks (formatting, not words) dropped, whitespace collapsed.
function visibleText(blocks: Json[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "header" || block.type === "section") parts.push(block.text.text);
    if (block.type === "actions") for (const element of block.elements) parts.push(`[${element.text.text}]`);
  }
  return parts.join("\n").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/(?<!`)`(?!`)/g, "").replace(/\*/g, "").replace(/\s+/g, " ").trim();
}
const buttonLooks = (blocks: Json[]) => blocks.find((block) => block.type === "actions")!.elements.map((element: Json) => [element.text.text, element.style || ""]);

const GOLDEN = [
  { kind: "permission, the requester mentioned, a preview with Slack's control characters", request: { toolName: "Bash", target: "touch fixture.txt && echo <done> > out", authorId: "U0REQUEST", approvalType: "permission" } },
  { kind: "permission, the preview cut with its notice", request: { toolName: "Write", target: "x".repeat(3000), authorId: "U0REQUEST", approvalType: "permission" } },
  { kind: "permission, an embedded fence broken", request: { toolName: "Bash", target: "echo ```done```", authorId: "U0REQUEST", approvalType: "permission" } },
  { kind: "the model's own request", request: { toolName: "deploy", target: "deploy the site", authorId: "U0REQUEST", approvalType: "permission", modelRequested: true } },
  { kind: "the HTTP API run's request", request: { toolName: "Bash", target: "ls", authorId: API_PRINCIPAL, approvalType: "permission" } },
  { kind: "a sign-off with the worker tier notice", request: { toolName: "Review plan", target: "Exact plan", authorId: "U0REQUEST", approvalType: "agent", requiredTier: "worker" } },
  { kind: "a durable sign-off with the admin tier notice", request: { toolName: "Background shell", target: "$ make build", authorId: "U0REQUEST", approvalType: "agent", requiredTier: "admin", durable: true } },
  { kind: "a durable sign-off with the manager tier notice", request: { toolName: "Channel instructions", target: "Answer briefly.", authorId: "U0REQUEST", approvalType: "agent", requiredTier: "manage", durable: true } },
  { kind: "a sign-off with its own button words and the owner tier", request: { toolName: "Create 2 forks", target: "Fork twice", authorId: "U0REQUEST", approvalType: "agent", requiredTier: "owner", approveText: "Create 2 forks", denyText: "Cancel", durable: true } },
  { kind: "another channel's agent asking", request: { toolName: "Plan", target: "", authorId: agentPrincipal("ops-room"), approvalType: "agent" } },
] as const;

for (const { kind, request } of GOLDEN) {
  test(`Slack golden, ${kind}: the card reads exactly as the Block Kit card did, and its buttons answer through the router`, () => {
    const options = request as Json;
    const scopes = approvalScopesFor({ approvalType: options.approvalType, durable: options.durable === true, modelRequested: options.modelRequested === true });
    const { blocks } = renderUiBlocks(approvalRequestCard({ id: ID, ...options } as any, { scopes, commentDialog: true }));
    const legacy = legacyApprovalBlocks(ID, options.toolName, options.target, options.authorId, options);
    assert.equal(visibleText(blocks as Json[]), visibleText(legacy));
    assert.deepEqual(buttonLooks(blocks as Json[]), buttonLooks(legacy), "the same buttons, in the same order and colours");
    const elements = (blocks as Json[]).find((block) => block.type === "actions")!.elements as Json[];
    assert.deepEqual(elements.map((element) => element.action_id), elements.map((_element, index) => `cgui:${APPROVAL_ACTION}:${index}`));
    const legacyAnswers: Record<string, Json> = { cg_approve: { scope: "once" }, cg_approve_once: { scope: "once" }, cg_approve_thread: { scope: "thread" },
      cg_approve_always: { scope: "forever" }, cg_deny: { decision: "deny" }, cg_approval_comment: { decision: "comment" } };
    // Each new button carries what its old twin meant.
    assert.deepEqual(elements.map((element) => JSON.parse(element.value)),
      legacy.find((block) => block.type === "actions")!.elements.map((element: Json) => ({ r: ID, ...legacyAnswers[element.action_id] })));
    if (options.target.length > 2800) assert.match(JSON.stringify(blocks), /\+200 more characters NOT shown above\./);
  });
}

// ── A Slack conversation, through the real core ─────────────────────────────────────────────────

const SLACK = "C0APPROVALCARD", SLACK_SLUG = "approval-card-slack";
const S_AUTHOR = "U0CARDAUTHOR", S_ADMIN = "U0CARDADMIN", S_MEMBER = "U0CARDMEMBER", S_STRANGER = "U0CARDSTRANGER";
for (const [id, role] of [[S_AUTHOR, {}], [S_ADMIN, { isAdmin: true }], [S_MEMBER, {}]] as const) await setUser(id, { name: id, approved: true, ...role });
await saveChannelMeta(SLACK_SLUG, { channelId: SLACK, access: "approved", adminMode: false, autoMode: false, allowBash: true });

function slackClient() {
  const calls: { method: string; args: Json }[] = [];
  const record = (method: string, answer: (args: Json) => unknown = () => ({ ok: true })) => async (args: Json) => { calls.push({ method, args }); return answer(args); };
  let posts = 0;
  return {
    calls, of: (method: string): any[] => calls.filter((call) => call.method === method).map((call) => call.args),
    chat: { postMessage: record("chat.postMessage", () => ({ ok: true, ts: `1765000000.${String(++posts).padStart(6, "0")}` })),
      update: record("chat.update"), postEphemeral: record("chat.postEphemeral") },
    views: { open: record("views.open", () => ({ ok: true, view: { id: `V0COMMENT${posts}` } })), update: record("views.update") },
  };
}
const slackPosted = (client: Json) => { const args = client.of("chat.postMessage").at(-1); return { ...args, ts: `1765000000.${String(client.of("chat.postMessage").length).padStart(6, "0")}` }; };
const slackButton = (card: Json, label: string) => card.blocks.find((block: Json) => block.type === "actions").elements.find((element: Json) => element.text.text === label);
const slackClick = (client: any, card: Json, label: string, user: string, at: Json = {}) => handleSlackUiAction({
  ack: async () => {}, client, body: { type: "block_actions", user: { id: user }, channel: { id: at.channel || SLACK }, trigger_id: "T0TRIGGER",
    container: { type: "message", channel_id: at.channel || SLACK, message_ts: at.ts || card.ts, ...(at.thread ? { thread_ts: at.thread } : {}) },
    message: { ts: at.ts || card.ts, ...(at.thread ? { thread_ts: at.thread } : {}) },
    actions: [{ action_id: slackButton(card, label).action_id, value: slackButton(card, label).value }] } });
const slackAsk = (threadKey: string, ask: Json) => requestApproval(null, { channelId: SLACK, slug: SLACK_SLUG, authorId: S_AUTHOR, threadKey, ...ask } as any);

test("Slack: the card is posted with the core's line; its buttons decide through the router with Slack's own refusals; the decided card mentions the decider", async () => {
  const client = slackClient();
  setApprovalClient(client);
  const pending = slackAsk("1765.100", { toolName: "Bash", toolInput: { command: "touch fixture.txt" }, approvalType: "permission" });
  await tick();
  const card = slackPosted(client);
  assert.equal(card.text, "🔒 Permission needed: Bash", "the message's own line is unchanged");
  assert.equal(card.channel, SLACK);
  const whispers = () => client.of("chat.postEphemeral").map((args: Json) => args.text);

  // Someone who may not decide, a forever click by a member, and the card's id on another message: Slack's words.
  // The card is a reply in the run's thread: Slack's click names that thread, and a refusal is
  // addressed to it (an ephemeral message addressed to a reply's own timestamp is shown to nobody).
  assert.equal(card.thread_ts, "1765.100", "the card is posted in the run's thread");
  await slackClick(client, card, "Approve once", S_STRANGER, { thread: card.thread_ts });
  await slackClick(client, card, "Approve forever", S_MEMBER, { thread: card.thread_ts });
  await slackClick(client, card, "Approve once", S_ADMIN, { ts: "1765000000.999999" });
  assert.deepEqual(whispers(), [
    "You're not allowed to approve actions for this run.",
    "Only this channel's managers (or an admin) can approve a tool forever — use *Approve once* or *Approve for this thread*.",
    "This button is not on the card this approval was posted as, so it decides nothing. Use the approval card in the conversation where it was requested.",
  ]);
  assert.deepEqual(client.of("chat.postEphemeral").map((args: Json) => [args.user, args.thread_ts]),
    [[S_STRANGER, "1765.100"], [S_MEMBER, "1765.100"], [S_ADMIN, "1765000000.999999"]],
    "each told privately in the thread the clicked card is in; a top-level card is its own thread");
  assert.equal(client.of("chat.update").length, 0, "a refusal never repaints the card");
  const audited = (getDb().prepare("SELECT data FROM events WHERE event = 'approval_click_mismatch'").all() as Json[]).map((row) => JSON.parse(row.data).user);
  assert.ok(audited.includes(S_ADMIN), "the stray click is an audit row");

  // The member's thread approval decides, and the decided card is the decision's own, mentioning them.
  await slackClick(client, card, "Approve for this thread", S_MEMBER);
  const answer = await pending as Json;
  assert.deepEqual([answer.allow, answer.reason, answer.decidedBy], [true, `Approved by <@${S_MEMBER}>`, S_MEMBER], "the run hears the Slack mention, as it always has");
  const repaints = client.of("chat.update");
  assert.equal(repaints.length, 1, "one repaint: the decision's own (no router notice over it)");
  assert.deepEqual([repaints[0].channel, repaints[0].ts, repaints[0].text], [SLACK, card.ts, "Resolved"]);
  assert.equal(visibleText(repaints[0].blocks), `🔒 Bash ✅ Approved by <@${S_MEMBER}> — won't ask again for Bash in this thread.`);
  assert.ok(repaints[0].blocks.some((block: Json) => block.text?.type === "mrkdwn" && block.text.text.includes(`<@${S_MEMBER}>`)), "a live mention, not markup shown as text");

  // A second click finds it decided: the card says so, nobody is whispered to.
  await slackClick(client, card, "Approve once", S_ADMIN);
  assert.equal(whispers().length, 3);
  assert.equal(client.of("chat.update").at(-1).text, "Approval handled");
  assert.match(visibleText(client.of("chat.update").at(-1).blocks), /This approval expired or was already handled\./);
});

test("Slack: a sign-off's tier is stated and enforced in Slack's words; Deny stays open to the eligible", async () => {
  const client = slackClient();
  setApprovalClient(client);
  const pending = slackAsk("1765.200", { toolName: "Review plan", toolInput: { details: "Exact plan" }, approvalType: "agent", requiredTier: "admin" });
  await tick();
  const card = slackPosted(client);
  assert.match(visibleText(card.blocks), /Only a gateway admin can approve this; anyone eligible may Deny or Comment\./);
  await slackClick(client, card, "Approve", S_AUTHOR);
  assert.deepEqual(client.of("chat.postEphemeral").map((args: Json) => args.text), ["This approval needs a gateway *admin* to click Approve — you can still Deny or Comment."]);
  await slackClick(client, card, "Deny", S_MEMBER);
  const answer = await pending as Json;
  assert.deepEqual([answer.allow, answer.reason], [false, `Denied by <@${S_MEMBER}>`]);
  assert.equal(visibleText(client.of("chat.update").at(-1).blocks), `🔒 Review plan 🚫 Denied by <@${S_MEMBER}>.`);
});

test("Slack: Comment opens the card's dialog, checks the comment as the modal did, and refuses with the comment", async () => {
  const client = slackClient();
  setApprovalClient(client);
  const pending = slackAsk("1765.300", { toolName: "Review plan", toolInput: { details: "Exact plan" }, approvalType: "agent" });
  await tick();
  const card = slackPosted(client);
  await slackClick(client, card, "Comment", S_MEMBER);
  const opened = client.of("views.open").at(-1);
  assert.equal(opened.trigger_id, "T0TRIGGER");
  assert.equal(opened.view.callback_id, `cgui:${APPROVAL_ACTION}:2`);
  // The request and the Comment button's answer, beside the dialog's sealed origin (ui-plan.ts sealCardDialog).
  const { dc, du, dm, dt, de, dx, ds, ...metadata } = JSON.parse(opened.view.private_metadata);
  assert.deepEqual(metadata, { r: JSON.parse(slackButton(card, "Comment").value).r, decision: "comment" });
  assert.deepEqual([dc, du, dm, dt, de], [SLACK, S_MEMBER, card.ts, "", ""]);
  assert.match(dx, /^\d+$/);
  assert.match(ds, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(opened.view.blocks.some((block: Json) => block.type === "input" && block.block_id === "cgui:in:comment"), "the comment box");
  assert.ok(lookupApproval(JSON.parse(slackButton(card, "Comment").value).r).entry, "opening the dialog decides nothing");

  const acks: unknown[] = [];
  const submit = (user: string, value: string) => handleSlackUiView({ ack: async (response?: unknown) => { acks.push(response ?? null); }, client,
    body: { type: "view_submission", user: { id: user }, view: { id: "V0COMMENT1", callback_id: opened.view.callback_id, private_metadata: opened.view.private_metadata,
      title: opened.view.title, state: { values: { "cgui:in:comment": { comment: { type: "plain_text_input", value } } } } } } });
  // Another person's submission of this dialog is not theirs to make; blank words are not a comment.
  await submit(S_ADMIN, "Smaller");
  await submit(S_MEMBER, "   ");
  assert.deepEqual(acks.slice(1), [{ response_action: "errors", errors: { "cgui:in:comment": "Add a comment first." } }]);
  assert.ok(lookupApproval(JSON.parse(slackButton(card, "Comment").value).r).entry, "still pending");
  await submit(S_MEMBER, "  Smaller, please  ");
  assert.equal(acks.at(-1), null, "the dialog closes, as the modal did");
  const answer = await pending as Json;
  assert.deepEqual([answer.allow, answer.comment], [false, "Smaller, please"]);
  assert.equal(visibleText(client.of("chat.update").at(-1).blocks), `💬 Review plan Changes requested by <@${S_MEMBER}>: Smaller, please`);
});

test("Slack: the buttons and the comment modal of a card posted before the card model decide exactly as before", async () => {
  const client = slackClient();
  setApprovalClient(client);
  const legacyClick = (card: Json, action_id: string, user: string, id: string) => handleApprovalClick({ ack: async () => {}, client,
    body: { user: { id: user }, channel: { id: SLACK }, message: { ts: card.ts }, trigger_id: "T0LEGACY" }, action: { action_id, value: id } });
  const idOf = (card: Json) => JSON.parse(card.blocks.find((block: Json) => block.type === "actions").elements[0].value).r;

  // cg_approve_thread: the thread scope, remembered for the run's thread, as its twin.
  const thread = slackAsk("1765.400", { toolName: "Read", toolInput: { file_path: "a.txt" }, approvalType: "permission" });
  await tick();
  const first = slackPosted(client);
  await legacyClick(first, "cg_approve_always", S_MEMBER, idOf(first));
  assert.match(client.of("chat.postEphemeral").at(-1).text, /Only this channel's managers \(or an admin\) can approve a tool forever/);
  await legacyClick(first, "cg_approve_thread", S_MEMBER, idOf(first));
  assert.deepEqual([(await thread as Json).allow, (await thread as Json).reason], [true, `Approved by <@${S_MEMBER}>`]);
  assert.equal((await slackAsk("1765.400", { toolName: "Read", toolInput: { file_path: "b.txt" }, approvalType: "permission" }) as Json).reason, "pre-approved for this thread");

  // cg_deny and cg_approval_comment on a sign-off; the comment opens the card's dialog.
  const signOff = slackAsk("1765.401", { toolName: "Plan", toolInput: { details: "Plan" }, approvalType: "agent" });
  await tick();
  const second = slackPosted(client);
  await legacyClick(second, "cg_approval_comment", S_MEMBER, idOf(second));
  assert.equal(client.of("views.open").at(-1).view.callback_id, `cgui:${APPROVAL_ACTION}:2`, "the neutral dialog");
  assert.equal(client.of("views.open").at(-1).trigger_id, "T0LEGACY");
  // The modal opened before the upgrade: its own checks, then the same decision.
  const acks: unknown[] = [];
  const modal = (value: string) => handleApprovalCommentSubmit({ ack: async (response?: unknown) => { acks.push(response ?? null); }, client,
    body: { user: { id: S_MEMBER } }, view: { private_metadata: idOf(second), state: { values: { comment: { text: { value } } } } } });
  await modal(" ");
  assert.deepEqual(acks, [{ response_action: "errors", errors: { comment: "Add a comment first." } }]);
  await modal("Not now");
  assert.deepEqual([(await signOff as Json).allow, (await signOff as Json).comment], [false, "Not now"]);
  assert.equal(visibleText(client.of("chat.update").at(-1).blocks), `💬 Plan Changes requested by <@${S_MEMBER}>: Not now`);

  const denied = slackAsk("1765.402", { toolName: "Plan B", toolInput: { details: "Plan" }, approvalType: "agent" });
  await tick();
  const third = slackPosted(client);
  await legacyClick(third, "cg_deny", S_MEMBER, idOf(third));
  assert.deepEqual([(await denied as Json).allow, (await denied as Json).reason], [false, `Denied by <@${S_MEMBER}>`]);
});

test("a durable card whose message was never recorded is decided from its own conversation only: Slack's comment modal and a Teams click", async () => {
  const { createApprovalRequest, getApprovalRequest } = await load("../src/gateway/approval-requests.js");
  const client = slackClient();
  setApprovalClient(client);
  // A crash between posting the card and saving its id leaves a pending row with no msgTs.
  const unrecorded = (id: string, channelId: string, slug: string) => createApprovalRequest({ id, actionKey: `unrecorded:${id}`, status: "pending", channelId, msgTs: "", slug,
    toolName: "Background shell", authorId: S_AUTHOR, approvalType: "agent", requiredTier: "admin", target: "$ make build", action: { kind: "background_shell" } });

  // Slack: the comment modal opened before the upgrade carries no message; the comment still decides.
  const slackId = "0d5e2b8c-1111-4c2a-9f00-000000000001";
  unrecorded(slackId, SLACK, SLACK_SLUG);
  const acks: unknown[] = [];
  await handleApprovalCommentSubmit({ ack: async (response?: unknown) => { acks.push(response ?? null); }, client,
    body: { user: { id: S_MEMBER } }, view: { private_metadata: slackId, state: { values: { comment: { text: { value: "Not this build" } } } } } });
  assert.deepEqual(acks, [null], "the modal closes");
  assert.deepEqual([getApprovalRequest(slackId).status, getApprovalRequest(slackId).comment], ["denied", "Not this build"]);
  assert.deepEqual(client.of("chat.postEphemeral"), [], "nobody is left with a refusal");

  // Teams: the same rule, through the shared decision. Another conversation decides nothing.
  const TEAMS = "teams:19:unrecorded@thread.tacv2", TEAMS_SLUG = "approval-card-unrecorded-teams", TEAMS_MEMBER = "29:unrecorded-member";
  await setUser(TEAMS_MEMBER, { name: "Unrecorded Member", approved: true });
  await saveChannelMeta(TEAMS_SLUG, { channelId: TEAMS, platform: "msteams", access: "approved" });
  const teamsId = "0d5e2b8c-1111-4c2a-9f00-000000000002";
  unrecorded(teamsId, TEAMS, TEAMS_SLUG);
  const elsewhere = await handlePlatformApproval({ id: teamsId, conversationId: "teams:19:other@thread.tacv2", messageId: "1765000000001", actorId: TEAMS_MEMBER, decision: "deny" });
  assert.deepEqual([elsewhere.ok, elsewhere.code, elsewhere.error], [false, 403, "Approval does not belong to this message"]);
  assert.equal(getApprovalRequest(teamsId).status, "pending");
  const decided = await handlePlatformApproval({ id: teamsId, conversationId: TEAMS, messageId: "1765000000002", actorId: TEAMS_MEMBER, decision: "deny" });
  assert.equal(decided.ok, true, decided.error);
  assert.equal(getApprovalRequest(teamsId).status, "denied");
});
