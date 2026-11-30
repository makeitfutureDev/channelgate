import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

// QA fire85 (Codex): a pasted URL reaches the engine as Slack mrkdwn `<url|label>` markup, and the
// engine passed it verbatim to slack_list_add_item. The Link cell then stored the literal markup
// and opened `app.slack.com/client/…/%3Chttps://…%3E`. The List boundary must store the bare URL.
ensureTestEnv();
const { saveSettings } = await import("../src/config/settings.js");
const { addItem, updateItem } = await import("../src/slack/lists.js");
const { parseSlackLinkMarkup, stripSlackLinkMarkup } = await import("../src/slack/link-markup.ts");

const channelId = "C_LIST_LINK_MARKUP";
const listId = "FLISTLINKMARKUP";
const itemId = "RecLINKMARKUP";
const permalink = "https://example.slack.com/archives/C_LIST_LINK_MARKUP/p1700000000123456";
const schema = [
  { id: "ColNAME", key: "name", name: "Name", type: "text", is_primary_column: true },
  { id: "ColMESSAGE", key: "message", name: "Message", type: "message" },
  { id: "ColLINK", key: "url", name: "Link", type: "link" },
  { id: "ColNOTES", key: "notes", name: "Notes", type: "text" },
];

function mockSlack(t) {
  saveSettings({ slackBotToken: "xoxb-test-list-token" });
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const method = String(url).split("/").at(-1);
    const body = init.headers["Content-Type"].startsWith("application/json") ? JSON.parse(init.body) : Object.fromEntries(new URLSearchParams(init.body));
    calls.push({ method, body });
    const data = method === "files.info" ? { file: { channels: [channelId], list_metadata: { schema } } } : { item: { id: itemId } };
    return { json: async () => ({ ok: true, ...data }) };
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  return calls;
}

const bare = (url) => ({ original_url: url, display_as_url: true, display_name: url });

test("adding a row unwraps Slack link markup in a Link cell to the bare URL", async (t) => {
  const calls = mockSlack(t);
  await addItem({ listId, channelId, name: "Docs", fields: { Link: "<https://docs.slack.dev/|docs.slack.dev>" } });
  const cell = calls.find((c) => c.method === "slackLists.items.create").body.initial_fields.find((f) => f.column_id === "ColLINK");
  assert.deepEqual(cell.link, [bare("https://docs.slack.dev/")]);
});

test("updating a row unwraps every Slack link markup shape and keeps a meaningful label", async (t) => {
  const calls = mockSlack(t);
  await updateItem({ listId, channelId, itemId, fields: {
    Link: [
      "<https://docs.slack.dev/>",
      " <https://example.com/search?q=a&amp;b=c|example.com/search?q=a&amp;b=c> ",
      "<https://example.com/guide|Setup guide>",
      { original_url: "<https://example.com/x|X docs>", display_name: "Explicit" },
      { original_url: "<https://example.com/y|Y docs>", display_as_url: false },
      "https://already.bare/",
    ],
    Message: [`<${permalink}|message>`, permalink],
  } });
  const cells = calls.at(-1).body.cells;
  assert.deepEqual(cells.find((c) => c.column_id === "ColLINK").link, [
    bare("https://docs.slack.dev/"),
    bare("https://example.com/search?q=a&b=c"),
    { original_url: "https://example.com/guide", display_as_url: false, display_name: "Setup guide" },
    { original_url: "https://example.com/x", display_as_url: true, display_name: "Explicit" },
    { original_url: "https://example.com/y", display_as_url: false, display_name: "Y docs" },
    bare("https://already.bare/"),
  ]);
  assert.deepEqual(cells.find((c) => c.column_id === "ColMESSAGE").message, [permalink, permalink]);
});

test("mentions, channel and special tokens, other schemes and plain text are left alone", async (t) => {
  for (const value of ["<@U012A34BCDE>", "<#C012AB3CD|general>", "<!here>", "<mailto:a@example.com|a@example.com>",
    "see <https://x.dev/> here", "not a url", "", 42, null, undefined]) {
    assert.equal(parseSlackLinkMarkup(value), null, String(value));
    assert.equal(stripSlackLinkMarkup(value), value);
  }
  const calls = mockSlack(t);
  await addItem({ listId, channelId, fields: { Link: "<@U012A34BCDE>", Notes: "<https://docs.slack.dev/|docs>" } });
  const fields = calls.at(-1).body.initial_fields;
  assert.deepEqual(fields.find((f) => f.column_id === "ColLINK").link, [bare("<@U012A34BCDE>")]);
  // Rich-text columns are out of scope: their text is written as given.
  assert.equal(fields.find((f) => f.column_id === "ColNOTES").rich_text[0].elements[0].elements[0].text, "<https://docs.slack.dev/|docs>");
});
