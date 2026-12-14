// After a chart or a table is posted, the reply does not restate its values (QA RICH-REPLY-01: an
// agent posted both natively and then wrote "Sunday was the highest at 16 and Wednesday the lowest
// at 9"). The rule was only on the composed-replies page; an agent posting with post_chart and
// post_table reads charts.md and tables.md, and the tools told it to add "a short takeaway". The
// three shipped pages and both tools now say the same thing.
//
// The same run's table ended with a row of nothing. The gateway adds no row, but it accepts a row
// whose cells are all empty; the trailing run of such rows is dropped in the one table schema that
// post_table and every composed reply's table are read through (src/platforms/reply-blocks.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { z } from "zod";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { registerRichReplies, AFTER_VISUAL } = await load("../src/mcp/tools/chat-replies.ts");
const { validatePlatformAdapter } = await load("../src/platforms/contract.js");
const { tableFieldsSchema, withoutTrailingEmptyRows } = await load("../src/platforms/reply-blocks.ts");
const { normalizeReplyBlocks } = await load("../src/slack/reply-blocks.js");

const page = (name: string) => readFileSync(new URL(`../src/gateway/gateway-usage/references/${name}`, import.meta.url), "utf8");
const flat = (text: string) => text.replace(/\s+/g, " ");

test("charts.md, tables.md and composed-replies.md each say not to restate a posted visual's values", () => {
  for (const name of ["charts.md", "tables.md", "composed-replies.md"]) {
    const text = flat(page(name));
    assert.match(text, /\*\*(does not|Do not) restate (its|the chart or table) values( in prose\.)?\*\*/, `${name} states the rule`);
    assert.match(text, /anything (the chart|the table|they) cannot show \(a caveat, a next step\)/, `${name} says what the reply does say`);
    assert.match(text, /One short takeaway sentence is fine only when the person asked for a conclusion/, `${name} allows a takeaway only on request`);
  }
  assert.doesNotMatch(flat(page("charts.md")), /write only a short takeaway/, "the old invitation to summarize is gone");
  assert.doesNotMatch(flat(page("tables.md")), /reply with only a short takeaway/);
});

test("post_chart and post_table say the same in their descriptions and in their success answers", async () => {
  const adapter = validatePlatformAdapter({
    id: "probe", label: "Probe", idPrefix: "probe:", folderName: "probe", transport: "test", status: "scaffold",
    conversationKinds: ["channel"], capabilities: { nativeTables: true, nativeCharts: true },
    formatOutbound: () => ({ text: "", chunks: [] }), createConnector: () => null, health: async () => ({ ready: false }),
  });
  const connector = { ready: () => true, async postTable() { return {}; }, async postChart() { return {}; } };
  const tools = new Map<string, { definition: any; handler: (args: any) => Promise<any> }>();
  registerRichReplies({ registerTool: (name: string, definition: unknown, handler: any) => { tools.set(name, { definition, handler }); } },
    { channelId: "probe:C1", threadKey: "1700000000.000100", text: (value: string) => ({ content: [{ type: "text", text: value }] }) },
    { adapter, connector });
  assert.match(AFTER_VISUAL.chart, /does not restate its values; one takeaway sentence only when the person asked for a conclusion\.$/);
  assert.match(AFTER_VISUAL.table, /does not restate its values or paste it again; one takeaway sentence only when the person asked for a conclusion\.$/);
  for (const [name, rule, args] of [
    ["post_chart", AFTER_VISUAL.chart, { chart_type: "bar", title: "t", series: [{ name: "s", data: [{ label: "a", value: 1 }] }] }],
    ["post_table", AFTER_VISUAL.table, { caption: "c", headers: ["a"], rows: [["1"]] }],
  ] as const) {
    const tool = tools.get(name)!;
    assert.ok(tool.definition.description.includes(rule), `${name} description`);
    assert.doesNotMatch(tool.definition.description, /short takeaway/, `${name} no longer asks for a takeaway`);
    assert.ok((await tool.handler(args)).content[0].text.endsWith(rule), `${name} success answer`);
  }
});

test("trailing rows whose cells are all empty are dropped; a middle one and a row with a value stay", () => {
  assert.deepEqual(withoutTrailingEmptyRows([["Sun", 16], ["Wed", 9], ["", "—", ""], [" ", "-", { text: "" }]]), [["Sun", 16], ["Wed", 9]]);
  assert.deepEqual(withoutTrailingEmptyRows([["Sun", 16], [null, "—", null]]), [["Sun", 16]], "null cells count as empty");
  assert.deepEqual(withoutTrailingEmptyRows([["Sun", 16], ["", ""], ["Wed", 9]]), [["Sun", 16], ["", ""], ["Wed", 9]], "an empty row in the middle is the sender's");
  for (const kept of [0, { user: "U123" }, { button: { label: "Open", url: "https://x.example" } }, { text: "", url: "https://x.example" }, "n/a"]) {
    assert.equal(withoutTrailingEmptyRows([["a", "b"], ["", kept]]).length, 2, `${JSON.stringify(kept)} is a value`);
  }

  // The shared schema post_table is read through: trimmed before any chat system renders it.
  const table = z.object(tableFieldsSchema);
  assert.deepEqual(table.parse({ caption: "Week", headers: ["Day", "Count", "Note"], rows: [["Sun", 16, "busy"], ["", "—", ""]] }).rows, [["Sun", 16, "busy"]]);
  assert.equal(table.safeParse({ caption: "Week", headers: ["Day"], rows: [[""], ["—"]] }).success, false, "a table of only empty rows is refused");

  // A composed reply's table: the rendered data_table has the header row and the one real row.
  const event = normalizeReplyBlocks({ sections: [{ type: "table", caption: "Week", headers: ["Day", "Count", "Note"], rows: [["Sun", 16, "busy"], ["", "—", ""]] }] });
  assert.equal(event.blocks[0].type, "data_table");
  assert.equal(event.blocks[0].rows.length, 2);
});
