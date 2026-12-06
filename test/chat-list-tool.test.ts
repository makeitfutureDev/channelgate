// chat_list is a native List of THIS conversation, offered by the chat system's declared `lists`
// capability and its connector's `lists` provider, never by comparing its name
// (src/mcp/tools/chat-lists.ts):
//   - on Slack it is listed to every caller of a turn with its five actions; on Microsoft Teams and
//     Google Chat it is not, also when their connector had a provider;
//   - a chat system that declares `lists` and ships a whole provider gets it; a missing capability
//     or a provider missing a method offers nothing (fail closed);
//   - every action hands the provider the signed conversation, never an argument, and a field of
//     another action is refused before the provider is reached;
//   - the five older Slack names are refused with chat_list and the action, and run nothing.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MEMBER, seedToolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const load = (name: string) => import(name);
const { registerChatList } = await import("../src/mcp/tools/chat-lists.ts");
const { validatePlatformAdapter } = await load("../src/platforms/contract.js");
const { validateConnector } = await load("../src/platforms/connector.js");
const { retiredToolAnswer } = await import("../src/mcp/tool-names.ts");

const ACTIONS = ["create", "add_item", "update_item", "items", "info"];
const OLD: Record<string, string> = {
  slack_list_create: "create", slack_list_add_item: "add_item", slack_list_update_item: "update_item", slack_list_items: "items", slack_list_info: "info",
};
const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");

let places: ListingPlace[] = [];
test.before(async () => { places = await seedToolListing(); });

function fakeAdapter(capabilities: Record<string, unknown>) {
  return validatePlatformAdapter({
    id: "probe", label: "Probe", idPrefix: "probe:", folderName: "probe", transport: "test", status: "scaffold",
    conversationKinds: ["channel"], capabilities,
    formatOutbound: () => ({ text: "", chunks: [] }),
    createConnector: () => null,
    health: async () => ({ ready: false }),
  });
}

function recordingConnector(calls: any[]) {
  const record = (method: string, answer: unknown) => async (args: any) => { calls.push([method, args]); return answer; };
  return {
    ready: () => true,
    lists: {
      create: record("create", { listId: "FNEW", schema: [{ name: "Name", type: "text" }] }),
      addItem: record("addItem", { listId: "FONE", itemId: "RecONE" }),
      updateItem: record("updateItem", { listId: "FONE" }),
      items: record("items", { listId: "FONE", items: [{ id: "RecONE", title: "First", cols: { Status: "Done" } }] }),
      info: record("info", { listId: "FONE", columns: ["Name (text)"] }),
    },
  };
}

/** What registerChatList registers for `ctx`, by name, with each tool's definition and handler. */
function registered(ctx: Record<string, unknown>, deps: Record<string, unknown> = {}) {
  const tools = new Map<string, { definition: any; handler: (args: any) => Promise<any> }>();
  registerChatList({ registerTool: (name: string, definition: any, handler: any) => { tools.set(name, { definition, handler }); } } as any, ctx as any, deps as any);
  return tools;
}
const ctxFor = (extra: Record<string, unknown> = {}) => ({
  channelId: "probe:C1", text: (value: string) => ({ content: [{ type: "text", text: value }] }), ...extra,
});

test("on Slack chat_list is listed to every caller of a turn with its five actions; on Teams and Google Chat it is not", async () => {
  for (const place of places) {
    for (const authorId of [LISTING_ADMIN, LISTING_MEMBER]) {
      await withGatewayClient({ ...place.channel, authorId }, async (client) => {
        const tools = (await client.listTools()).tools as { name: string; inputSchema: any }[];
        const chatList = tools.find((tool) => tool.name === "chat_list");
        if (place.platform === "slack") assert.deepEqual(chatList?.inputSchema.properties.action.enum, ACTIONS, `${place.platform} / ${authorId}`);
        else assert.equal(chatList, undefined, `${place.platform} / ${authorId}`);
        for (const old of Object.keys(OLD)) assert.ok(!tools.some((tool) => tool.name === old), `${old} is never listed`);
      });
    }
  }
});

test("Teams and Google Chat get no chat_list even from a connector with a whole provider", async () => {
  for (const place of places.filter((candidate) => candidate.platform !== "slack")) {
    await withGatewayClient({ ...place.channel, authorId: LISTING_ADMIN }, async (_client, _server, ctx) => {
      assert.deepEqual([...registered(ctx, { connector: recordingConnector([]) }).keys()], [], place.platform);
    });
  }
});

test("a chat system that declares lists and ships a whole provider gets chat_list; anything less fails closed", () => {
  const connector = recordingConnector([]);
  assert.deepEqual([...registered(ctxFor(), { adapter: fakeAdapter({ lists: true }), connector }).keys()], ["chat_list"]);
  assert.deepEqual([...registered(ctxFor(), { adapter: fakeAdapter({}), connector }).keys()], [], "lists undeclared: the least capable value");
  assert.deepEqual([...registered(ctxFor(), { adapter: fakeAdapter({ lists: true }), connector: { ready: () => true } }).keys()], [], "no provider");
  const { info: _info, ...partial } = connector.lists;
  assert.deepEqual([...registered(ctxFor(), { adapter: fakeAdapter({ lists: true }), connector: { ready: () => true, lists: partial } }).keys()], [], "a provider missing a method");
  // The connector contract refuses a provider missing a method.
  const base = { platform: "probe", capabilities: {}, post() {}, edit() {}, remove() {}, openDm() {}, threadFor() {}, supportsThreads() {}, directory() {} };
  assert.throws(() => validateConnector({ ...base, lists: partial }), /lists missing info\(\)/);
  assert.ok(validateConnector({ ...base, lists: connector.lists }));
});

test("the description names the chat system, the conversation boundary and the five names it replaces", () => {
  const description = registered(ctxFor(), { adapter: fakeAdapter({ lists: true }), connector: recordingConnector([]) }).get("chat_list")!.definition.description as string;
  assert.match(description, /^Create and edit a native Probe List/);
  assert.match(description, /Only a List that belongs to this conversation is reached: one created here, or one shared with it; any other List is refused\./);
  assert.match(description, /The current conversation receives write access automatically/);
  for (const action of ACTIONS) assert.match(description, new RegExp(`^- \`${action}\`: `, "m"));
  assert.match(description, /Replaces: slack_list_create, slack_list_add_item, slack_list_update_item, slack_list_items, slack_list_info$/);
});

test("each action hands the provider the signed conversation; another action's field is refused before the provider", async () => {
  const calls: any[] = [];
  const tool = registered(ctxFor(), { adapter: fakeAdapter({ lists: true }), connector: recordingConnector(calls) }).get("chat_list")!;
  const answers = [
    await tool.handler({ action: "create", name: "Launch", todo_mode: true }),
    await tool.handler({ action: "add_item", list_id: "https://probe.example/lists/FONE", name: "First", fields: { Status: "New" } }),
    await tool.handler({ action: "update_item", list_id: "FONE", item_id: "RecONE", fields: { Status: "Done" } }),
    await tool.handler({ action: "items", list_id: "FONE" }),
    await tool.handler({ action: "info", list_id: "FONE" }),
  ];
  assert.deepEqual(calls, [
    ["create", { conversationId: "probe:C1", name: "Launch", description: undefined, todoMode: true, columns: undefined }],
    ["addItem", { conversationId: "probe:C1", list: "https://probe.example/lists/FONE", name: "First", fields: { Status: "New" } }],
    ["updateItem", { conversationId: "probe:C1", list: "FONE", itemId: "RecONE", name: undefined, fields: { Status: "Done" } }],
    ["items", { conversationId: "probe:C1", list: "FONE", limit: 100 }],
    ["info", { conversationId: "probe:C1", list: "FONE" }],
  ]);
  assert.match(bodyText(answers[0]), /Created List "Launch" — list_id `FNEW`\.\nColumns: Name \(text\)\nThe current conversation has write access\. Add rows now with chat_list actions `add_item` \/ `update_item`\./);
  assert.equal(bodyText(answers[1]), "✅ Added item \"First\" (id `RecONE`) to List `FONE`.");
  assert.equal(bodyText(answers[2]), "✅ Updated item `RecONE` in List `FONE`.");
  assert.equal(bodyText(answers[3]), "List `FONE` (1 item):\n• `RecONE` — First  [Status: Done]");
  assert.equal(bodyText(answers[4]), "List `FONE` columns:\n• Name (text)");

  const before = calls.length;
  const wrong = await tool.handler({ action: "add_item", list_id: "FONE", item_id: "RecONE", channel: "probe:OTHER" });
  assert.equal(wrong.isError, true);
  assert.match(bodyText(wrong), /`chat_list` with action `add_item`: .*`item_id`, `channel` are not an argument of this action/);
  const missing = await tool.handler({ action: "update_item", list_id: "FONE" });
  assert.match(bodyText(missing), /`item_id`/);
  assert.equal(calls.length, before, "nothing reached the provider");
  // A connector that went away answers in words and reaches nothing.
  const gone = registered(ctxFor(), { adapter: fakeAdapter({ lists: true }), connector: { ...recordingConnector(calls), ready: () => false } }).get("chat_list")!;
  assert.match(bodyText(await gone.handler({ action: "items", list_id: "FONE" })), /Probe is not connected right now/);
  assert.equal(calls.length, before);
  // A provider failure is answered in words, as the older tools did.
  const failing = recordingConnector(calls);
  failing.lists.addItem = async () => { throw new Error("The List is not shared with the current channel."); };
  const refused = await registered(ctxFor(), { adapter: fakeAdapter({ lists: true }), connector: failing }).get("chat_list")!.handler({ action: "add_item", list_id: "FOTHER", name: "x" });
  assert.equal(bodyText(refused), "Couldn't add the item: The List is not shared with the current channel.");
});

test("a call by each older Slack List name, on every chat system, is refused with chat_list and its action and reaches nothing", async (t) => {
  const realFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input: any) => { requests.push(String(input)); return new Response("{}", { status: 500 }); }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  for (const place of places) {
    await withGatewayClient({ ...place.channel, authorId: LISTING_MEMBER }, async (client) => {
      for (const [old, action] of Object.entries(OLD)) {
        const args = { list_id: "FONE", item_id: "RecONE", name: "x", fields: { Status: "Done" } };
        const result = await client.callTool({ name: old, arguments: args });
        assert.equal(result.isError, true, old);
        assert.equal(bodyText(result), retiredToolAnswer(old, { args, offered: place.platform === "slack" }), `${place.platform}: ${old}`);
        if (place.platform === "slack") assert.match(bodyText(result), new RegExp(`nothing was run\\. Call \`chat_list\` with action \`${action}\``), old);
        else assert.match(bodyText(result), /renamed to `chat_list`, which this session does not offer/, `${place.platform}: ${old}`);
      }
    });
  }
  assert.deepEqual(requests, [], "nothing reached a chat system");
});
