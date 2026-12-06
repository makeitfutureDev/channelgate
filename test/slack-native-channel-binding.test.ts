// The gateway's own bot-token Slack tools act as the BOT, so they are hard-scoped to the signed
// conversation: none of them may take a destination. Two of the registrations had their schema
// pinned (gateway-mcp-authz.test.js); this reads EVERY registration of src/mcp/tools/slack-native.js
// from the module itself, plus the neutral history, earlier-file and share tools that the Slack
// connector answers on Slack, so a tool added there later is held to the same rule:
//   - no input property, at any depth, names a channel, a conversation, a workspace or a user to
//     post as;
//   - a call that smuggles a foreign channel in undeclared arguments never sees it;
//   - on Microsoft Teams and Google Chat none of the Slack-native ones is registered at all.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MEMBER, seedToolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const load = (name: string) => import(name);
const slackNative = await load("../src/mcp/tools/slack-native.js");
const { readSlackHistory } = await load("../src/slack/read.js");
const { slackHistoryFile } = await load("../src/slack/download.js");
// The neutral tools registered on Slack too (conversation-history.js, teams-native.js), answered by
// the Slack connector's bot-token methods (src/platforms/slack.js).
const NEUTRAL = ["share_file", "conversation_history", "conversation_download_file"];
const { audienceOf } = await import("../src/mcp/tool-audience.ts");

const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");
// A property that would let the caller choose where the bot acts: at any depth a name that says
// channel, conversation, workspace, team or recipient; at the top level also a person or "to".
// (A table cell's `user` is a mention inside the content, not a destination.)
const DESTINATION = /channel|conversation|workspace|team|recipient/i;
const TOP_LEVEL_DESTINATION = /^(to|dm|im|user|users|user_id|user_ids)$/i;

function propertyNames(schema: any, trail = ""): string[] {
  if (!schema || typeof schema !== "object") return [];
  const out: string[] = [];
  for (const [name, child] of Object.entries(schema.properties || {})) out.push(`${trail}${name}`, ...propertyNames(child, `${trail}${name}.`));
  for (const key of ["items", "additionalProperties"]) out.push(...propertyNames(schema[key], trail));
  for (const key of ["anyOf", "oneOf", "allOf"]) for (const option of schema[key] || []) out.push(...propertyNames(option, trail));
  return out;
}
function minimal(schema: any): any {
  if (!schema || typeof schema !== "object") return "x";
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  const union = schema.anyOf || schema.oneOf;
  if (Array.isArray(union)) return minimal(union[0]);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "object" || schema.properties) return Object.fromEntries((schema.required || []).map((key: string) => [key, minimal(schema.properties?.[key])]));
  if (type === "array") return Array.from({ length: Math.max(1, schema.minItems || 0) }, () => minimal(schema.items));
  if (type === "boolean") return true;
  if (type === "number" || type === "integer") return Math.max(1, schema.minimum ?? 1);
  return "x".repeat(Math.max(1, schema.minLength || 0));
}

let places: ListingPlace[] = [];
let slack: ListingPlace;
let registered: string[] = [];
test.before(async () => {
  places = await seedToolListing();
  slack = places.find((place) => place.platform === "slack") as ListingPlace;
  // What the module registers for a Slack conversation, read by running its own `register`.
  await withGatewayClient({ ...slack.channel, authorId: LISTING_ADMIN }, async (_client, _server, ctx) => {
    slackNative.register({ registerTool: (name: string, definition: unknown) => { assert.ok(audienceOf(definition), name); registered.push(name); } }, ctx);
  });
  registered.push(...NEUTRAL);
});

test("the module's registrations are found, and include the tools the product names", () => {
  assert.ok(registered.length >= 12, `registrations: ${registered.join(", ")}`);
  for (const name of ["slack_post_chart", "slack_post_table", "slack_upload_snippet", "slack_list_create"]) {
    assert.ok(registered.includes(name), name);
  }
  assert.equal(new Set(registered).size, registered.length);
});

test("no Slack-native tool takes a destination: no input property names a channel, a conversation or a person to act as", async () => {
  for (const authorId of [LISTING_ADMIN, LISTING_MEMBER]) {
    await withGatewayClient({ ...slack.channel, authorId }, async (client) => {
      const tools = new Map<string, any>(((await client.listTools()).tools as any[]).map((tool) => [tool.name, tool]));
      for (const name of registered) {
        const tool = tools.get(name);
        assert.ok(tool, `${name} is listed for ${authorId}`);
        const names = propertyNames(tool.inputSchema);
        const destinations = names.filter((property) => DESTINATION.test(property.split(".").at(-1) as string) || (!property.includes(".") && TOP_LEVEL_DESTINATION.test(property)));
        assert.deepEqual(destinations, [], `${name}: ${names.join(", ")}`);
        // Unknown keys are not passed through either: the schema is closed to what it declares.
        assert.notEqual(tool.inputSchema.additionalProperties, true, `${name}: accepts undeclared arguments`);
      }
    });
  }
});

test("with a bot token set, every Slack API call these tools make names the signed channel, whatever the arguments smuggle", async (t) => {
  const FOREIGN = "C_FOREIGN_SMUGGLED";
  const signed = String(slack.channel.channelId);
  // Every request the tools send, answered as Slack would answer an empty conversation.
  const calls: { method: string; text: string }[] = [];
  const realFetch = globalThis.fetch;
  const previousToken = process.env.SLACK_BOT_TOKEN;
  process.env.SLACK_BOT_TOKEN = "xoxb-binding-test";
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(typeof input === "string" ? input : input?.url || input);
    const body = typeof init.body === "string" ? init.body : init.body instanceof URLSearchParams ? init.body.toString() : "";
    calls.push({ method: url.replace("https://slack.com/api/", ""), text: `${url} ${decodeURIComponent(body.replace(/\+/g, " "))}` });
    return new Response(JSON.stringify({ ok: true, messages: [], items: [], files: [], channel: { id: signed }, ts: "1700000000.000200", list: { id: "F0LIST", list_metadata: { schema: [] } }, file: { id: "F0FILE", channels: [signed] } }),
      { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; if (previousToken === undefined) delete process.env.SLACK_BOT_TOKEN; else process.env.SLACK_BOT_TOKEN = previousToken; });

  const reached: string[] = [];
  await withGatewayClient({ ...slack.channel, authorId: LISTING_MEMBER }, async (client) => {
    const schemas = new Map<string, any>(((await client.listTools()).tools as any[]).map((tool) => [tool.name, tool.inputSchema]));
    // Every tool with its minimal arguments, and the reads and the download once more with a thread or a file.
    const extra: [string, Record<string, unknown>][] = [["conversation_history", { thread: "current" }], ["conversation_history", { thread: "1700000000.000050" }], ["conversation_download_file", { file: "F0FILE12345" }]];
    for (const [name, args] of [...registered.map((name): [string, Record<string, unknown>] => [name, minimal(schemas.get(name))]), ...extra]) {
      const before = calls.length;
      const result = await client.callTool({ name, arguments: { ...args, channel: FOREIGN, channel_id: FOREIGN, channelId: FOREIGN, channels: FOREIGN, conversation_id: FOREIGN } });
      const answer = bodyText(result);
      assert.equal(answer.includes(FOREIGN), false, `${name}: ${answer.slice(0, 200)}`);
      for (const call of calls.slice(before)) {
        assert.equal(call.text.includes(FOREIGN), false, `${name} → ${call.method}: the foreign channel reached Slack`);
        const named = /(?:^|[ &?])channels?(?:_id)?=([^& ]+)/.exec(call.text)?.[1];
        if (named !== undefined) assert.equal(named, signed, `${name} → ${call.method}: a channel other than the signed one`);
      }
      if (calls.length > before) reached.push(name);
    }
  });
  // The reads really went out, to the signed conversation: the assertions above were not vacuous.
  for (const name of ["conversation_history", "conversation_download_file"]) assert.ok(reached.includes(name), `${name} called Slack (${reached.join(", ")})`);
  assert.ok(calls.some((call) => call.method === "conversations.history" && call.text.includes(`channel=${signed}`)), calls.map((call) => call.method).join(", "));
  assert.ok(calls.some((call) => call.method === "conversations.replies" && call.text.includes(`channel=${signed}`) && call.text.includes("ts=1700000000.000100")), "the current thread");
  assert.ok(calls.some((call) => call.method === "conversations.replies" && call.text.includes(`channel=${signed}`) && call.text.includes("ts=1700000000.000050")), "a named thread");
  assert.ok(calls.some((call) => call.method === "files.info" && call.text.includes("file=F0FILE12345")));
});

test("on Microsoft Teams and Google Chat none of the Slack-native tools is registered", async () => {
  const others = places.filter((place) => place.platform !== "slack");
  assert.ok(others.length >= 2);
  for (const place of others) {
    for (const claims of [place.channel, place.dm]) {
      await withGatewayClient({ ...claims, authorId: LISTING_ADMIN }, async (_client, _server, ctx) => {
        const here: string[] = [];
        slackNative.register({ registerTool: (name: string) => { here.push(name); } }, ctx);
        assert.deepEqual(here, [], `${place.platform}: slack-native registered ${here.join(", ")}`);
      });
    }
  }
});

test("the Slack connector's reads and downloads refuse another conversation, a foreign thread handle and a file not shared here", async (t) => {
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  const previousToken = process.env.SLACK_BOT_TOKEN;
  process.env.SLACK_BOT_TOKEN = "xoxb-binding-test";
  globalThis.fetch = (async (input: any, init: any = {}) => {
    calls.push(`${String(input)} ${String(init.body || "")}`);
    return new Response(JSON.stringify({ ok: true, messages: [], file: { id: "F0ELSEWHERE1", channels: ["C_OTHER"] } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; if (previousToken === undefined) delete process.env.SLACK_BOT_TOKEN; else process.env.SLACK_BOT_TOKEN = previousToken; });

  // A conversation of another chat system, or none, never reaches Slack.
  for (const conversationId of ["gchat:spaces/AAA", "teams:19:x@thread.v2", ""]) {
    await assert.rejects(readSlackHistory({ conversationId }), /not a Slack conversation/);
    await assert.rejects(slackHistoryFile({ conversationId, file: "F0ELSEWHERE1" }), /not a Slack conversation/);
  }
  await assert.rejects(readSlackHistory({ conversationId: "C_SIGNED", threadKey: "spaces/AAA/threads/T1" }), /not a Slack thread/);
  assert.equal(calls.length, 0, "nothing reached Slack");

  // A file Slack reports as shared only in another channel is refused before any download.
  await assert.rejects(slackHistoryFile({ conversationId: "C_SIGNED", file: "F0ELSEWHERE1" }), /not shared in this channel/);
  assert.deepEqual(calls.map((call) => call.split(" ")[0].replace("https://slack.com/api/", "")), ["files.info"]);
});
