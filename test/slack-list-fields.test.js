import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { saveSettings } = await import("../src/config/settings.js");
const { addItem, updateItem, listItems, describeSchema } = await import("../src/slack/lists.js");
const channelId = "C_LIST_FIELDS";
const listId = "FLISTFIELDS";
const itemId = "RecFIELDS";
const message = "https://example.slack.com/archives/C_LIST_FIELDS/p1700000000123456";
const schema = [
  { id: "ColNAME", key: "name", name: "Name", type: "text", is_primary_column: true },
  { id: "ColASSIGNEE", key: "todo_assignee", name: "Assignee", type: "todo_assignee" },
  { id: "ColDUE", key: "todo_due_date", name: "Due Date", type: "todo_due_date" },
  { id: "ColCOMPLETED", key: "todo_completed", name: "Completed", type: "todo_completed" },
  { id: "ColMESSAGE", key: "message", name: "Message", type: "message" },
  { id: "ColFILE", key: "files", name: "Attachments", type: "attachment" },
  { id: "ColLINK", key: "url", name: "Link", type: "link" },
  { id: "ColSTATUS", key: "status", name: "Status", type: "select", options: { choices: [{ value: "ongoing", label: "Ongoing" }] } },
];
function mockSlack(t, items = []) {
  saveSettings({ slackBotToken: "xoxb-test-list-token" });
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const method = String(url).split("/").at(-1);
    const body = init.headers["Content-Type"].startsWith("application/json") ? JSON.parse(init.body) : Object.fromEntries(new URLSearchParams(init.body));
    calls.push({ method, body });
    const data = method === "files.info" ? { file: { channels: [channelId], list_metadata: { schema } } }
      : method === "slackLists.items.list" ? { items }
        : { item: { id: itemId } };
    return { json: async () => ({ ok: true, ...data }) };
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  return calls;
}

test("creating a row sends native message, attachment and link values alongside title and status", async (t) => {
  const calls = mockSlack(t);
  const result = await addItem({ listId, channelId, name: "Source task", fields: {
    Message: message, files: ["FONE", "FTWO"], ColLINK: { original_url: "https://example.com", display_name: "Details", display_as_url: false }, Status: "Ongoing",
  } });
  assert.equal(result.itemId, itemId);
  const body = calls.find((c) => c.method === "slackLists.items.create").body;
  assert.deepEqual(body.initial_fields.slice(0, 4), [
    { column_id: "ColMESSAGE", message: [message] },
    { column_id: "ColFILE", attachment: ["FONE", "FTWO"] },
    { column_id: "ColLINK", link: [{ original_url: "https://example.com", display_name: "Details", display_as_url: false }] },
    { column_id: "ColSTATUS", select: ["ongoing"] },
  ]);
  assert.equal(body.initial_fields[4].rich_text[0].elements[0].elements[0].text, "Source task");
  assert.equal(calls[0].method, "files.info");
});

test("updating typed columns addresses the existing row and supports scalar and array values", async (t) => {
  const calls = mockSlack(t);
  await updateItem({ listId, channelId, itemId, fields: { message: [message], Attachments: "FONE", Link: ["https://one.example", { original_url: "https://two.example", display_name: "Two" }] } });
  assert.deepEqual(calls.at(-1), { method: "slackLists.items.update", body: { list_id: listId, cells: [
    { row_id: itemId, column_id: "ColMESSAGE", message: [message] },
    { row_id: itemId, column_id: "ColFILE", attachment: ["FONE"] },
    { row_id: itemId, column_id: "ColLINK", link: [
      { original_url: "https://one.example", display_as_url: true, display_name: "https://one.example" },
      { original_url: "https://two.example", display_name: "Two", display_as_url: true },
    ] },
  ] } });
  await updateItem({ listId, channelId, itemId, fields: { Message: [], Attachments: [], Link: [] } });
  assert.deepEqual(calls.at(-1).body.cells, [
    { row_id: itemId, column_id: "ColMESSAGE", message: [] },
    { row_id: itemId, column_id: "ColFILE", attachment: [] },
    { row_id: itemId, column_id: "ColLINK", link: [] },
  ]);
});

test("list summaries retain URLs from Slack response objects and file IDs", async (t) => {
  mockSlack(t, [{ id: itemId, fields: [
    { column_id: "ColNAME", text: "Source task" },
    { column_id: "ColMESSAGE", text: "message preview", message: [{ value: message, channel_id: channelId, ts: "1700000000.123456" }] },
    { column_id: "ColFILE", attachment: ["FONE", "FTWO"] },
    { column_id: "ColLINK", link: [{ originalUrl: "https://one.example", displayName: "One" }, { original_url: "https://two.example" }] },
  ] }, { id: "RecSTRINGS", fields: [
    { column_id: "ColMESSAGE", message: [message] },
    { column_id: "ColLINK", link: ["https://three.example"] },
  ] }]);
  const { items } = await listItems({ listId, channelId });
  assert.deepEqual(items[0], { id: itemId, title: "Source task", cols: { Message: message, Attachments: "FONE, FTWO", Link: "https://one.example, https://two.example" } });
  assert.equal(items[1].cols.Message, message);
  assert.equal(items[1].cols.Link, "https://three.example");
});

test("typed message and link writes cannot access a List outside the current channel", async (t) => {
  const calls = mockSlack(t);
  const fields = { Message: message, Link: "https://example.com", Attachments: "FONE" };
  await assert.rejects(
    () => addItem({ listId, channelId: "C_OTHER_CHANNEL", name: "Denied", fields }),
    /not shared with the current channel/,
  );
  await assert.rejects(
    () => updateItem({ listId, channelId: "C_OTHER_CHANNEL", itemId, fields }),
    /not shared with the current channel/,
  );
  assert.deepEqual(calls.map(({ method }) => method), ["files.info", "files.info"]);
});


test("creating to-do items sends user, date and checkbox values instead of rich text", async (t) => {
  const calls = mockSlack(t);
  await addItem({ listId, channelId, name: "Assigned task", fields: {
    Assignee: "U012A34BCDE", todo_due_date: "2026-12-01", ColCOMPLETED: false,
  } });
  assert.deepEqual(calls.at(-1), { method: "slackLists.items.create", body: { list_id: listId, initial_fields: [
    { column_id: "ColASSIGNEE", user: ["U012A34BCDE"] },
    { column_id: "ColDUE", date: ["2026-12-01"] },
    { column_id: "ColCOMPLETED", checkbox: false },
    { column_id: "ColNAME", rich_text: [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "Assigned task" }] }] }] },
  ] } });
  await addItem({ listId, channelId, fields: {
    todo_assignee: ["U012A34BCDE", "U023B45CDEF"], "Due Date": ["2026-12-02"], Completed: true,
  } });
  assert.deepEqual(calls.at(-1).body.initial_fields, [
    { column_id: "ColASSIGNEE", user: ["U012A34BCDE", "U023B45CDEF"] },
    { column_id: "ColDUE", date: ["2026-12-02"] },
    { column_id: "ColCOMPLETED", checkbox: true },
  ]);
});

test("updating to-do items uses native values and supports clearing and reopening", async (t) => {
  const calls = mockSlack(t);
  for (const assignee of ["U012A34BCDE", ["U012A34BCDE"]]) {
    await updateItem({ listId, channelId, itemId, fields: {
      Assignee: assignee, "Due Date": "2026-12-01", Completed: true,
    } });
    assert.deepEqual(calls.at(-1), { method: "slackLists.items.update", body: { list_id: listId, cells: [
      { row_id: itemId, column_id: "ColASSIGNEE", user: ["U012A34BCDE"] },
      { row_id: itemId, column_id: "ColDUE", date: ["2026-12-01"] },
      { row_id: itemId, column_id: "ColCOMPLETED", checkbox: true },
    ] } });
  }
  await updateItem({ listId, channelId, itemId, fields: {
    ColASSIGNEE: [], todo_due_date: [], todo_completed: false,
  } });
  assert.deepEqual(calls.at(-1).body.cells, [
    { row_id: itemId, column_id: "ColASSIGNEE", user: [] },
    { row_id: itemId, column_id: "ColDUE", date: [] },
    { row_id: itemId, column_id: "ColCOMPLETED", checkbox: false },
  ]);
});

test("to-do readback and schema descriptions preserve assignees, dates and completion", async (t) => {
  mockSlack(t, [false, true].map((completed) => ({ id: itemId, fields: [
    { column_id: "ColNAME", text: "Assigned task" },
    { column_id: "ColASSIGNEE", user: ["U012A34BCDE", "U023B45CDEF"] },
    { column_id: "ColDUE", date: ["2026-12-01"] },
    { column_id: "ColCOMPLETED", checkbox: completed },
  ] })));
  const { items } = await listItems({ listId, channelId });
  for (const [index, mark] of ["☐", "☑"].entries()) {
    assert.deepEqual(items[index], { id: itemId, title: "Assigned task", cols: {
      Assignee: "<@U012A34BCDE>, <@U023B45CDEF>", "Due Date": "2026-12-01", Completed: mark,
    } });
  }
  const description = await describeSchema(listId, channelId);
  assert.ok(description.includes("Assignee (key: todo_assignee, id: ColASSIGNEE, type: todo_assignee)"));
  assert.ok(description.includes("Due Date (key: todo_due_date, id: ColDUE, type: todo_due_date)"));
  assert.ok(description.includes("Completed (key: todo_completed, id: ColCOMPLETED, type: todo_completed)"));
});

// The same field handling and channel boundary through chat_list (src/mcp/tools/chat-lists.ts),
// with the Slack connector's `lists` provider: a pasted List link resolves to its id, and a List
// of another channel is refused before any write.
async function chatList(conversation) {
  const { registerChatList } = await import("../src/mcp/tools/chat-lists.ts");
  const tools = new Map();
  registerChatList({ registerTool: (name, definition, handler) => tools.set(name, handler) }, {
    channelId: conversation, text: (value) => ({ content: [{ type: "text", text: value }] }),
  });
  return tools.get("chat_list");
}

test("chat_list add_item and update_item send the same typed fields, from a pasted List link", async (t) => {
  const calls = mockSlack(t);
  const tool = await chatList(channelId);
  const added = await tool({ action: "add_item", list_id: `https://example.slack.com/lists/T0001/${listId}`, name: "Source task", fields: { Message: message, Status: "Ongoing" } });
  assert.equal(added.content[0].text, `✅ Added item "Source task" (id \`${itemId}\`) to List \`${listId}\`.`);
  assert.deepEqual(calls.find((c) => c.method === "slackLists.items.create").body.initial_fields.slice(0, 2), [
    { column_id: "ColMESSAGE", message: [message] },
    { column_id: "ColSTATUS", select: ["ongoing"] },
  ]);
  const updated = await tool({ action: "update_item", list_id: listId, item_id: itemId, fields: { Attachments: "FONE" } });
  assert.equal(updated.content[0].text, `✅ Updated item \`${itemId}\` in List \`${listId}\`.`);
  assert.deepEqual(calls.at(-1).body.cells, [{ row_id: itemId, column_id: "ColFILE", attachment: ["FONE"] }]);
});

test("chat_list items and info read the List of this channel", async (t) => {
  mockSlack(t, [{ id: itemId, fields: [{ column_id: "ColNAME", text: "Source task" }, { column_id: "ColLINK", link: ["https://three.example"] }] }]);
  const tool = await chatList(channelId);
  assert.equal((await tool({ action: "items", list_id: listId })).content[0].text, `List \`${listId}\` (1 item):\n• \`${itemId}\` — Source task  [Link: https://three.example]`);
  assert.match((await tool({ action: "info", list_id: listId })).content[0].text, new RegExp(`^List \`${listId}\` columns:\n• `));
});

test("chat_list refuses a List of another channel before any write", async (t) => {
  const calls = mockSlack(t);
  const tool = await chatList("C_OTHER_CHANNEL");
  const added = await tool({ action: "add_item", list_id: listId, name: "Denied", fields: { Status: "Ongoing" } });
  assert.match(added.content[0].text, /^Couldn't add the item: .*not shared with the current channel/);
  const updated = await tool({ action: "update_item", list_id: listId, item_id: itemId, fields: { Status: "Ongoing" } });
  assert.match(updated.content[0].text, /^Couldn't update the item: .*not shared with the current channel/);
  const read = await tool({ action: "items", list_id: listId });
  assert.match(read.content[0].text, /^Couldn't read the List: .*not shared with the current channel/);
  assert.deepEqual(calls.map(({ method }) => method), ["files.info", "files.info", "files.info"]);
});
