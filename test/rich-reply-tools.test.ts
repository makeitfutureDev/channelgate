// post_table, post_chart, upload_snippet and compose_reply are offered by a chat system's declared
// capability and its connector's method, never by comparing its name (src/mcp/tools/chat-replies.ts
// registerRichReplies):
//   - on Slack all four are listed (compose_reply only to a run with a live progress writer) and
//     reach the Slack connector's methods with the signed conversation and the run's session key;
//   - on Microsoft Teams and Google Chat none is listed, also when their connector had the methods;
//   - a chat system that declares the capabilities gets them, one capability per tool, and an
//     adapter that leaves a capability out gets the least capable value (fail closed);
//   - the four older Slack names are refused with the new tool and run nothing.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MEMBER, seedToolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const load = (name: string) => import(name);
const { registerRichReplies } = await load("../src/mcp/tools/chat-replies.ts");
const { validatePlatformAdapter } = await load("../src/platforms/contract.js");
const { retiredToolAnswer } = await import("../src/mcp/tool-names.ts");

const RICH = ["upload_snippet", "post_table", "post_chart", "compose_reply"];
const OLD: Record<string, string> = { slack_upload_snippet: "upload_snippet", slack_post_table: "post_table", slack_post_chart: "post_chart", slack_compose_reply: "compose_reply" };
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
  return {
    ready: () => true,
    async postTable(args: any) { calls.push(["postTable", args]); return { ts: "1" }; },
    async postChart(args: any) { calls.push(["postChart", args]); return { ts: "1" }; },
    async uploadSnippet(args: any) { calls.push(["uploadSnippet", args]); return { permalink: "https://probe.example/f" }; },
    composeReply(sections: unknown[]) { calls.push(["composeReply", sections]); return { blocks: sections.length }; },
  };
}

/** What registerRichReplies registers for `ctx`, by name, with each tool's definition and handler. */
function registered(ctx: Record<string, unknown>, deps: Record<string, unknown> = {}) {
  const tools = new Map<string, { definition: any; handler: (args: any) => Promise<any> }>();
  registerRichReplies({ registerTool: (name: string, definition: unknown, handler: any) => { tools.set(name, { definition, handler }); } }, ctx, deps);
  return tools;
}
const ctxFor = (extra: Record<string, unknown> = {}) => ({
  channelId: "probe:C1", threadKey: "1700000000.000100::agent-1", progressReport: true,
  text: (value: string) => ({ content: [{ type: "text", text: value }] }), ...extra,
});

test("on Slack the four tools are listed to every caller of a turn with a progress writer; on Teams and Google Chat none is", async () => {
  for (const place of places) {
    for (const authorId of [LISTING_ADMIN, LISTING_MEMBER]) {
      await withGatewayClient({ ...place.channel, authorId }, async (client) => {
        const names = ((await client.listTools()).tools as { name: string }[]).map((tool) => tool.name);
        const here = RICH.filter((name) => names.includes(name));
        assert.deepEqual(here, place.platform === "slack" ? RICH : [], `${place.platform} / ${authorId}`);
        for (const old of Object.keys(OLD)) assert.ok(!names.includes(old), `${old} is never listed`);
      });
    }
  }
  // A run without a progress writer (a schedule, a background agent) has nothing to render a composed reply.
  const slack = places.find((place) => place.platform === "slack")!;
  await withGatewayClient({ ...slack.channel, authorId: LISTING_MEMBER, progressReport: false }, async (client) => {
    const names = ((await client.listTools()).tools as { name: string }[]).map((tool) => tool.name);
    assert.deepEqual(RICH.filter((name) => names.includes(name)), ["upload_snippet", "post_table", "post_chart"]);
  });
});

test("Teams and Google Chat get none of the tools even from a connector that has every method", async () => {
  for (const place of places.filter((candidate) => candidate.platform !== "slack")) {
    await withGatewayClient({ ...place.channel, authorId: LISTING_ADMIN }, async (_client, _server, ctx) => {
      assert.deepEqual([...registered(ctx, { connector: recordingConnector([]) }).keys()], [], place.platform);
    });
  }
});

test("a chat system that declares the capabilities gets the tools, one capability per tool; an undeclared one fails closed", () => {
  const all = { nativeTables: true, nativeCharts: true, snippets: true, composedReplies: true, fileUpload: true };
  const connector = recordingConnector([]);
  assert.deepEqual([...registered(ctxFor(), { adapter: fakeAdapter(all), connector }).keys()], RICH);
  // Nothing declared: the least capable values, no tool.
  assert.deepEqual([...registered(ctxFor(), { adapter: fakeAdapter({}), connector }).keys()], []);
  for (const [capability, tool] of [["snippets", "upload_snippet"], ["nativeTables", "post_table"], ["nativeCharts", "post_chart"], ["composedReplies", "compose_reply"]]) {
    assert.deepEqual([...registered(ctxFor(), { adapter: fakeAdapter({ ...all, [capability]: false }), connector }).keys()], RICH.filter((name) => name !== tool), capability);
  }
  // The capability without the connector's method offers nothing either.
  const { postTable: _postTable, ...noTable } = connector;
  assert.deepEqual([...registered(ctxFor(), { adapter: fakeAdapter(all), connector: noTable }).keys()], RICH.filter((name) => name !== "post_table"));
  // No progress writer: no compose_reply.
  assert.deepEqual([...registered(ctxFor({ progressReport: false }), { adapter: fakeAdapter(all), connector }).keys()], RICH.filter((name) => name !== "compose_reply"));
  // An unknown capability key is a validation error, never a silent false.
  assert.throws(() => fakeAdapter({ composedReply: true }), /unknown capability "composedReply"/);
});

test("the descriptions name the chat system, say what a Slack-only aside depends on, and the tool each replaces", () => {
  const all = { nativeTables: true, nativeCharts: true, snippets: true, composedReplies: true };
  const tools = registered(ctxFor(), { adapter: fakeAdapter(all), connector: recordingConnector([]) });
  const description = (name: string) => tools.get(name)!.definition.description as string;
  assert.match(description("post_table"), /^Post a native Probe DATA TABLE into THIS thread\./);
  assert.match(description("post_table"), /Use `upload_snippet` instead for a big\/wide export\./);
  assert.doesNotMatch(description("post_table"), /List/, "no Lists here, so none is offered as the alternative");
  assert.match(description("compose_reply"), /^Attach native Probe blocks to YOUR FINAL ANSWER/);
  assert.match(description("compose_reply"), /breaks a Probe limit; fix and retry\./);
  assert.doesNotMatch(description("upload_snippet"), /List/);
  for (const [old, now] of Object.entries(OLD)) assert.ok(!description(now).includes(old) && !/Replaces:/.test(description(now)), `${now} names no older tool`);
  // Without snippets the table names no snippet tool.
  const noSnippets = registered(ctxFor(), { adapter: fakeAdapter({ ...all, snippets: false }), connector: recordingConnector([]) });
  assert.doesNotMatch(noSnippets.get("post_table")!.definition.description, /upload_snippet/);
});

test("each tool hands the connector the signed conversation and the run's session key, whatever the arguments say", async () => {
  const calls: any[] = [];
  const all = { nativeTables: true, nativeCharts: true, snippets: true, composedReplies: true };
  const tools = registered(ctxFor(), { adapter: fakeAdapter(all), connector: recordingConnector(calls) });
  const answers = [
    await tools.get("post_table")!.handler({ caption: "c", headers: ["A"], rows: [["1"]], page_size: 5, row_header_column: 0, summary: "s", channel: "probe:OTHER" }),
    await tools.get("post_chart")!.handler({ chart_type: "bar", title: "t", series: [{ name: "n", data: [{ label: "a", value: 1 }] }], x_label: "x", y_label: "y" }),
    await tools.get("upload_snippet")!.handler({ content: "a\tb\n", title: "T", filename: "t.tsv", comment: "here" }),
    await tools.get("compose_reply")!.handler({ sections: [{ type: "divider" }] }),
  ];
  assert.deepEqual(calls.map(([method]) => method), ["postTable", "postChart", "uploadSnippet", "composeReply"]);
  for (const [, args] of calls.slice(0, 3)) {
    assert.equal(args.conversationId, "probe:C1");
    assert.equal(args.threadKey, "1700000000.000100::agent-1");
  }
  assert.deepEqual(calls[0][1], { conversationId: "probe:C1", threadKey: "1700000000.000100::agent-1", caption: "c", headers: ["A"], rows: [["1"]], pageSize: 5, rowHeaderColumn: 0, summary: "s" });
  assert.deepEqual(calls[2][1], { conversationId: "probe:C1", threadKey: "1700000000.000100::agent-1", content: "a\tb\n", title: "T", filename: "t.tsv", comment: "here" });
  assert.match(bodyText(answers[0]), /Posted the native Probe table/);
  assert.match(bodyText(answers[1]), /Posted the native bar chart/);
  assert.match(bodyText(answers[2]), /https:\/\/probe\.example\/f.*a Probe file/);
  assert.match(bodyText(answers[3]), /Staged 1 block \(1 divider\)/);
  // A connector that went away answers in words and posts nothing.
  const gone = registered(ctxFor(), { adapter: fakeAdapter(all), connector: { ...recordingConnector(calls), ready: () => false } });
  const before = calls.length;
  assert.match(bodyText(await gone.get("post_table")!.handler({ caption: "c", headers: ["A"], rows: [["1"]] })), /Probe is not connected right now/);
  assert.equal(calls.length, before);
});

test("a call by each older Slack name, on Slack, is refused with the new tool and reaches no connector", async (t) => {
  const slack = places.find((place) => place.platform === "slack")!;
  const realFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input: any) => { requests.push(String(input)); return new Response("{}", { status: 500 }); }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  await withGatewayClient({ ...slack.channel, authorId: LISTING_MEMBER }, async (client) => {
    for (const [old, now] of Object.entries(OLD)) {
      const args = { sections: [{ type: "divider" }], caption: "c", headers: ["A"], rows: [["1"]], content: "x" };
      const result = await client.callTool({ name: old, arguments: args });
      assert.equal(result.isError, true, old);
      assert.equal(bodyText(result), retiredToolAnswer(old, { args }), old);
      assert.match(bodyText(result), new RegExp(`nothing was run\\. Call \`${now}\``), old);
    }
  });
  assert.deepEqual(requests, [], "nothing reached Slack");
});
