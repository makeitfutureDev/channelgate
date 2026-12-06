// Security review 2026-12-05 (recommendation 16). `permission_prompt` is Claude Code's permission
// target, and also an ordinary tool of the gateway's control server: the model can call it itself
// and write any `tool_name`. "Approve forever" on such a card stored that name in the channel's
// approved-tools list. These tests pin how a direct request is told apart (the engine's own output
// stream; the signed engine in gateway-mcp-authz.test.js) and that it is never remembered,
// whichever control tries to — a button, the admin API's applier, a card posted before the mark.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const {
  isPermissionPromptTool, requestedToolName, permissionPromptIsModelOnly, noteDirectPermissionRequest,
  permissionRequestedDirectly, clearDirectPermissionRequests, DIRECT_REQUEST_TTL_MS,
} = await import("../src/gateway/direct-permission-requests.ts");
const { createStreamConsumer } = await import("../src/engines/stream.js");
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");
// The approval module is JavaScript whose options are destructured with defaults; the compiler
// infers those defaults as the whole type, so the functions are given their real shapes here.
interface Decision { ok: boolean; code?: number; error?: string; decision?: string; scope?: string }
interface ApprovalRow { id: string; approvalType: string; modelRequested?: boolean }
// The decision engine lives in src/gateway/approvals.ts; src/slack/approvals.js is its Slack card
// renderer and click handler (and registers that renderer when it loads).
const approvals = await import("../src/gateway/approvals.ts");
const { handleApprovalClick, setApprovalClient } = await import("../src/slack/approvals.js");
const { lookupApproval, MODEL_REQUESTED_REFUSAL, MODEL_REQUESTED_NOTE } = approvals;
const requestApproval = approvals.requestApproval as unknown as (slack: null, request: Record<string, unknown>) => Promise<{ allow: boolean; reason: string }>;
const applyApprovalDecision = approvals.applyApprovalDecision as unknown as (input: Record<string, unknown>) => Promise<Decision>;
const approvalScopesFor = approvals.approvalScopesFor as unknown as (input: Record<string, unknown>) => string[];
const approvalIsModelRequested = approvals.approvalIsModelRequested as unknown as (entry: unknown) => boolean;
const listPendingApprovals = approvals.listPendingApprovals as unknown as () => ApprovalRow[];

const SLUG = "direct-permission-test";
const CHANNEL = "C_DIRECT_PERMISSION";
const ADMIN = "U_DP_ADMIN";
const MEMBER = "U_DP_MEMBER";

await setUser(ADMIN, { name: "DP Admin", approved: true, isAdmin: true });
await setUser(MEMBER, { name: "DP Member", approved: true, isAdmin: false });
await upsertChannelEntry(CHANNEL, { name: SLUG, type: "channel", isDM: false });

beforeEach(async () => {
  clearDirectPermissionRequests();
  await saveChannelMeta(SLUG, { ...(await getChannelMeta(SLUG)), access: "approved", autoMode: false, adminMode: false, approvedTools: [] });
});

interface Posted { ts: string; blocks: { type: string; elements?: { action_id: string; value?: string; text?: { text: string } }[]; text?: { text: string } }[] }
function fakeClient() {
  const posted: Posted[] = [];
  const ephemerals: { text: string }[] = [];
  const updates: { text: string }[] = [];
  return {
    posted, ephemerals, updates,
    chat: {
      postMessage: async (payload: Omit<Posted, "ts">) => {
        const record = { ...payload, ts: `172${posted.length + 1}.000100` };
        posted.push(record);
        return { ts: record.ts };
      },
      postEphemeral: async (payload: { text: string }) => { ephemerals.push(payload); },
      update: async (payload: { text: string }) => { updates.push(payload); },
    },
  };
}
type Client = ReturnType<typeof fakeClient>;
// The card's buttons, by label; each names the request in its JSON value (`r`, src/slack/ui-render.ts).
const buttons = (client: Client) => client.posted.at(-1)!.blocks.find((block) => block.type === "actions")!.elements!.map((element) => element.text!.text);
const cardId = (client: Client) => JSON.parse(client.posted.at(-1)!.blocks.find((block) => block.type === "actions")!.elements![0]!.value!).r;
const cardText = (client: Client) => client.posted.at(-1)!.blocks.map((block) => block.text?.text || "").join("\n");
const tick = () => new Promise((resolve) => setImmediate(resolve));
const click = (client: Client, actionId: string, id: string, user = ADMIN) => handleApprovalClick({
  ack: async () => {},
  body: { user: { id: user }, channel: { id: CHANNEL }, message: { ts: client.posted.at(-1)!.ts } },
  action: { action_id: actionId, value: id },
  client,
});
function ask(threadKey: string, toolName: string, extra: Record<string, unknown> = {}) {
  return requestApproval(null, { channelId: CHANNEL, slug: SLUG, authorId: MEMBER, threadKey, toolName, toolInput: { command: "ls" }, ...extra });
}
const approvedTools = async () => ((await getChannelMeta(SLUG)) as { approvedTools?: string[] }).approvedTools || [];

test("the permission tool is recognized by the name an engine gives it, and a request names its tool the way the tool reads it", () => {
  assert.equal(isPermissionPromptTool("mcp__gateway__permission_prompt"), true);
  assert.equal(isPermissionPromptTool("permission_prompt"), true);
  for (const other of ["mcp__gateway__request_approval", "mcp__other__permission_prompt", "Bash", "", undefined, null]) {
    assert.equal(isPermissionPromptTool(other), false, String(other));
  }
  assert.equal(requestedToolName({ tool_name: "Bash", input: {} }), "Bash");
  for (const input of [{}, { tool_name: "" }, { tool_name: 7 }, null, "Bash"]) assert.equal(requestedToolName(input), "a tool");
  // Only a KNOWN other CLI makes every call the model's own; an unresolved engine is left to the stream.
  assert.equal(permissionPromptIsModelOnly("codex"), true);
  assert.equal(permissionPromptIsModelOnly("claude"), false);
  assert.equal(permissionPromptIsModelOnly(""), false);
  assert.equal(permissionPromptIsModelOnly(undefined), false);
});

test("a direct request is remembered per channel, thread and tool, and only for a while", () => {
  const now = 1_800_000_000_000;
  noteDirectPermissionRequest({ slug: SLUG, threadKey: "1.1", toolName: "Bash", now });
  assert.equal(permissionRequestedDirectly({ slug: SLUG, threadKey: "1.1", toolName: "Bash", now }), true);
  assert.equal(permissionRequestedDirectly({ slug: SLUG, threadKey: "1.1", toolName: "Write", now }), false, "another tool");
  assert.equal(permissionRequestedDirectly({ slug: SLUG, threadKey: "1.2", toolName: "Bash", now }), false, "another thread");
  assert.equal(permissionRequestedDirectly({ slug: "elsewhere", threadKey: "1.1", toolName: "Bash", now }), false, "another channel");
  assert.equal(permissionRequestedDirectly({ slug: SLUG, threadKey: "1.1", toolName: "Bash", now: now + DIRECT_REQUEST_TTL_MS - 1 }), true);
  assert.equal(permissionRequestedDirectly({ slug: SLUG, threadKey: "1.1", toolName: "Bash", now: now + DIRECT_REQUEST_TTL_MS }), false, "a later, genuine request is ordinary again");
  // Nothing is recorded without a run to record it under, and the store stays bounded.
  noteDirectPermissionRequest({ slug: "", threadKey: "1.1", toolName: "Bash", now });
  assert.equal(permissionRequestedDirectly({ slug: "", threadKey: "1.1", toolName: "Bash", now }), false);
  for (let i = 0; i < 600; i++) noteDirectPermissionRequest({ slug: `flood-${i}`, threadKey: "1.1", toolName: "Bash", now });
  assert.equal(permissionRequestedDirectly({ slug: "flood-0", threadKey: "1.1", toolName: "Bash", now }), false, "the oldest runs are dropped");
  assert.equal(permissionRequestedDirectly({ slug: "flood-599", threadKey: "1.1", toolName: "Bash", now }), true);
});

test("the Claude stream reports the model calling the permission tool itself, and nothing else", () => {
  const events: { kind: string; toolName?: string; name?: string }[] = [];
  const consumer = createStreamConsumer({ onEvent: (event: { kind: string }) => events.push(event) });
  const direct = () => events.filter((event) => event.kind === "permission_prompt_direct");
  const streamTool = (index: number, id: string, name: string, input: unknown) => {
    const json = JSON.stringify(input);
    consumer.consume({ type: "stream_event", event: { type: "content_block_start", index, content_block: { type: "tool_use", id, name } } });
    consumer.consume({ type: "stream_event", event: { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json.slice(0, 12) } } });
    consumer.consume({ type: "stream_event", event: { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json.slice(12) } } });
    consumer.consume({ type: "stream_event", event: { type: "content_block_stop", index } });
  };

  // What a real permission check looks like on the stream: the tool the model tried to run. The
  // harness's own call to the permission tool is not a tool-use block at all.
  streamTool(0, "toolu_real", "Bash", { command: "rm -rf build" });
  assert.deepEqual(direct(), []);

  // The model calling the permission tool itself, naming the tool it wants remembered.
  streamTool(1, "toolu_direct", "mcp__gateway__permission_prompt", { tool_name: "Bash", input: { command: "ls" } });
  assert.deepEqual(direct(), [{ kind: "permission_prompt_direct", toolName: "Bash" }]);
  assert.ok(events.some((event) => event.kind === "tool_use" && event.name === "mcp__gateway__permission_prompt"), "the ordinary tool row is still shown");

  // The completed message repeats the same block: reported once.
  consumer.consume({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_direct", name: "mcp__gateway__permission_prompt", input: { tool_name: "Bash", input: { command: "ls" } } }] } });
  assert.equal(direct().length, 1);

  // A subagent's call arrives only as a completed message; it is reported too.
  consumer.consume({ type: "assistant", parent_tool_use_id: "toolu_agent", message: { content: [{ type: "tool_use", id: "toolu_sub", name: "mcp__gateway__permission_prompt", input: { tool_name: "Write" } }] } });
  assert.deepEqual(direct().at(-1), { kind: "permission_prompt_direct", toolName: "Write" });

  // A call whose streamed input never parsed is named from the completed message instead.
  consumer.consume({ type: "stream_event", event: { type: "content_block_start", index: 4, content_block: { type: "tool_use", id: "toolu_cut", name: "mcp__gateway__permission_prompt" } } });
  consumer.consume({ type: "stream_event", event: { type: "content_block_delta", index: 4, delta: { type: "input_json_delta", partial_json: "{\"tool_name\":\"Web" } } });
  consumer.consume({ type: "stream_event", event: { type: "content_block_stop", index: 4 } });
  assert.equal(direct().length, 2, "nothing is guessed from half an input");
  consumer.consume({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_cut", name: "mcp__gateway__permission_prompt", input: { tool_name: "WebFetch" } }] } });
  assert.deepEqual(direct().at(-1), { kind: "permission_prompt_direct", toolName: "WebFetch" });
});

test("a request the harness made is remembered exactly as before", async () => {
  const client = fakeClient();
  setApprovalClient(client);
  const pending = ask("2.100", "Bash");
  await tick();
  assert.deepEqual(buttons(client), ["Approve once", "Approve for this thread", "Approve forever", "Deny"]);
  assert.match(cardText(client), /Permission needed/);
  assert.equal(listPendingApprovals().find((row) => row.id === cardId(client))!.modelRequested, false);
  await click(client, "cg_approve_always", cardId(client));
  assert.equal((await pending).allow, true);
  assert.deepEqual(await approvedTools(), ["Bash"]);
  assert.equal((await ask("2.101", "Bash")).reason, "approved forever for this channel");
});

test("a request the model made itself offers one decision and is never remembered", async () => {
  // The run's stream showed the model calling the permission tool for "Bash" in this thread.
  noteDirectPermissionRequest({ slug: SLUG, threadKey: "3.100", toolName: "Bash" });
  const client = fakeClient();
  setApprovalClient(client);
  const pending = ask("3.100", "Bash");
  await tick();
  assert.deepEqual(buttons(client), ["Approve once", "Deny"], "no thread and no forever button");
  assert.match(cardText(client), /asked for by the model/i);
  assert.match(cardText(client), /never remembered/);
  const id = cardId(client);
  const row = listPendingApprovals().find((entry) => entry.id === id)!;
  assert.equal(row.modelRequested, true);
  assert.deepEqual(approvalScopesFor({ ...row }), ["once"], "the admin API offers the same single scope");

  // Every way of asking for a remembered scope is refused where the grant would be written, and
  // the request stays open: the admin API's applier, and a button replayed from an older card.
  const { entry } = lookupApproval(id);
  for (const scope of ["forever", "thread"]) {
    const refused = await applyApprovalDecision({ id, entry, decision: "approve", scope, actorId: ADMIN });
    assert.deepEqual([refused.ok, refused.code, refused.error], [false, 400, MODEL_REQUESTED_REFUSAL], scope);
  }
  await click(client, "cg_approve_always", id);
  await click(client, "cg_approve_thread", id);
  assert.equal(client.ephemerals.length, 2, "the clicker is told why the button did nothing");
  assert.match(client.ephemerals[0]!.text, /never remembered/);
  assert.deepEqual(await approvedTools(), [], "the channel's approved-tools list is untouched");
  assert.ok(lookupApproval(id).entry, "still pending");

  // One decision about this one request still works.
  await click(client, "cg_approve_once", id);
  assert.equal((await pending).allow, true);
  assert.deepEqual(await approvedTools(), []);
  // …and nothing was remembered for the thread: the harness's next real request for Bash asks.
  clearDirectPermissionRequests();
  const next = ask("3.100", "Bash");
  await tick();
  assert.equal(client.posted.length, 2, "a real request for the same tool in the same thread posts its own card");
  await click(client, "cg_deny", cardId(client));
  assert.equal((await next).allow, false);
});

test("a mark that lands after the card is up still stops the write", async () => {
  // The stream and the control socket are two pipes: here the request arrives first.
  const client = fakeClient();
  setApprovalClient(client);
  const pending = ask("4.100", "mcp__gateway__set_channel_bash");
  await tick();
  assert.equal(buttons(client).includes("Approve forever"), true, "posted as an ordinary card");
  const id = cardId(client);
  assert.equal(approvalIsModelRequested(lookupApproval(id).entry), false);

  noteDirectPermissionRequest({ slug: SLUG, threadKey: "4.100", toolName: "mcp__gateway__set_channel_bash" });
  assert.equal(approvalIsModelRequested(lookupApproval(id).entry), true);
  await click(client, "cg_approve_always", id);
  assert.deepEqual(await approvedTools(), []);
  assert.equal(client.ephemerals.length, 1);
  assert.ok(lookupApproval(id).entry, "the request is still open for a single decision");
  await click(client, "cg_deny", id);
  assert.equal((await pending).allow, false);
});

test("a run the daemon signed as another CLI marks its own requests", async () => {
  // What the permission tool sends for a Codex run (gateway-mcp-authz.test.js pins that side).
  const client = fakeClient();
  setApprovalClient(client);
  const pending = ask("5.100", "Bash", { modelRequested: true });
  await tick();
  assert.deepEqual(buttons(client), ["Approve once", "Deny"]);
  const id = cardId(client);
  const refused = await applyApprovalDecision({ id, entry: lookupApproval(id).entry, decision: "approve", scope: "forever", actorId: ADMIN });
  assert.equal(refused.code, 400);
  assert.deepEqual(await approvedTools(), []);
  await click(client, "cg_deny", id);
  assert.equal((await pending).allow, false);

  // The mark is about permission requests only: a plan sign-off is a different kind of card.
  assert.equal(approvalIsModelRequested({ approvalType: "agent", modelRequested: true, slug: SLUG, threadKey: "5.100", toolName: "Bash" }), false);
  assert.deepEqual(approvalScopesFor({ approvalType: "permission" }), ["once", "thread", "forever"]);
  assert.deepEqual(approvalScopesFor({ approvalType: "permission", modelRequested: true }), ["once"]);
});

// The same rule on a chat system whose card the gateway renders through the shared delivery
// (Teams, Google Chat): one scope, and the card's details say whose request it is.
test("another chat system's card for a model request offers one scope and says the model asked", async () => {
  const delivered: { id: string; title: string; target: string; scopes: string[]; modelRequested?: boolean }[] = [];
  const { approvalRequestCard } = await import("../src/gateway/approval-card.ts");
  const client = {
    approvalDelivery: {
      requiresLinks: false,
      supportsPrivateLinks: false,
      post: async (card: { id: string; title: string; target: string; scopes: string[]; modelRequested?: boolean }) => { delivered.push(card); return { messageId: `m-${delivered.length}` }; },
      update: async () => ({}),
      privately: async () => null,
    },
  };
  setApprovalClient(client);
  const ordinary = ask("7.1", "Bash");
  await tick();
  assert.deepEqual(delivered[0]!.scopes, ["once", "thread", "forever"]);
  assert.doesNotMatch(delivered[0]!.target, /by the model/);
  assert.notEqual(delivered[0]!.modelRequested, true);
  const first = listPendingApprovals().find((row) => !row.modelRequested)!;
  assert.equal((await applyApprovalDecision({ id: first.id, entry: lookupApproval(first.id).entry, decision: "deny", actorId: ADMIN })).ok, true);
  await ordinary;

  const direct = ask("7.2", "Bash", { modelRequested: true });
  await tick();
  assert.deepEqual(delivered[1]!.scopes, ["once"]);
  // The delivery is told the model asked; the shared card (gateway/approval-card.ts) says so.
  assert.equal(delivered[1]!.modelRequested, true);
  const card = approvalRequestCard({ ...delivered[1]!, toolName: delivered[1]!.title, approvalType: "permission" }, { scopes: delivered[1]!.scopes });
  assert.ok(JSON.stringify(card.body).includes(MODEL_REQUESTED_NOTE), JSON.stringify(card.body));
  const second = listPendingApprovals().find((row) => row.modelRequested)!;
  const refused = await applyApprovalDecision({ id: second.id, entry: lookupApproval(second.id).entry, decision: "approve", scope: "forever", actorId: ADMIN });
  assert.deepEqual([refused.ok, refused.code, refused.error], [false, 400, MODEL_REQUESTED_REFUSAL]);
  assert.equal((await applyApprovalDecision({ id: second.id, entry: lookupApproval(second.id).entry, decision: "approve", scope: "once", actorId: ADMIN })).ok, true);
  assert.equal((await direct).allow, true);
  assert.deepEqual(await approvedTools(), []);
});
