// channel_connections is this conversation's MCP connection list, one tool with an `action`
// (available, list, add, remove), merged in 0.7.3 from list_available_mcps, list_channel_mcps,
// add_channel_mcps and remove_channel_mcps (src/mcp/tools/channel-admin.js):
//   - every caller of a turn is offered it, on Slack, Microsoft Teams and Google Chat; a member
//     sees the actions `available` and `list`, a channel manager and an admin all four;
//   - `add` and `remove` called by a member are refused by the gate in words, and nothing changes;
//   - the description keeps every statement of the four tools it replaces;
//   - the four older names are refused with channel_connections and the action, and run nothing.
// The actions' own behaviour is held by test/one-connection-list.test.js,
// test/one-connection-list-review.test.js and test/mcp-control-plane-approval.test.js; the gate's
// frozen decisions of add_channel_mcps and remove_channel_mcps by test/retired-tool-names.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MANAGER, LISTING_MEMBER, seedToolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const { retiredToolAnswer } = await import("../src/mcp/tool-names.ts");

const OLD: Record<string, string> = {
  list_available_mcps: "available", list_channel_mcps: "list", add_channel_mcps: "add", remove_channel_mcps: "remove",
};
const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");

let places: ListingPlace[] = [];
test.before(async () => { places = await seedToolListing(); });

test("every caller is offered channel_connections; a member sees available and list, a manager and an admin all four", async () => {
  for (const place of places) {
    for (const [authorId, actions] of [[LISTING_ADMIN, ["available", "list", "add", "remove"]], [LISTING_MANAGER, ["available", "list", "add", "remove"]], [LISTING_MEMBER, ["available", "list"]]] as const) {
      await withGatewayClient({ ...place.channel, authorId }, async (client) => {
        const tools = (await client.listTools()).tools as { name: string; description: string; inputSchema: any }[];
        const tool = tools.find((candidate) => candidate.name === "channel_connections");
        assert.deepEqual(tool?.inputSchema.properties.action.enum, actions, `${place.platform} / ${authorId}`);
        const offeredAdd = /^- `add`: /m.test(tool!.description);
        assert.equal(offeredAdd, actions.includes("add" as never), `${place.platform} / ${authorId}: the description's lines follow the offered actions`);
        for (const old of Object.keys(OLD)) assert.ok(!tools.some((candidate) => candidate.name === old), `${old} is never listed`);
      });
    }
  }
});

test("the description keeps every statement of the four tools it replaces", async () => {
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (client) => {
    const tool = ((await client.listTools()).tools as { name: string; description: string }[]).find((candidate) => candidate.name === "channel_connections")!;
    const description = tool.description;
    assert.match(description, /^- `available`: List the MCP servers available to allow in this channel \(from the host's configured servers\), with any harness that cannot open one\.$/m);
    assert.match(description, /^- `list`: List the MCP servers currently allowed in this channel\.$/m);
    assert.match(description, /^- `add`: ADMINS \/ CHANNEL MANAGERS\. Allow one or more MCP servers in this channel \(by their names from action `available`\), for every harness that can open them\. Takes effect on the next message\.$/m);
    assert.match(description, /^- `remove`: ADMINS \/ CHANNEL MANAGERS\. Stop allowing one or more MCP servers in this channel, for every harness\. Takes effect on the next message\.$/m);
    assert.match(description, /Replaces: list_available_mcps, list_channel_mcps, add_channel_mcps, remove_channel_mcps$/);
  });
});

test("add and remove called by a member are refused by the gate in words, and nothing is read or written", async () => {
  for (const place of places) {
    let reads = 0;
    // The handlers read the conversation first; a stand-in counts the reads (no record: nothing to write).
    const overrides = { loadMeta: async () => { reads += 1; return null; } };
    await withGatewayClient({ ...place.channel, authorId: LISTING_MEMBER }, async (client) => {
      for (const action of ["add", "remove"]) {
        const before = reads;
        const result = await client.callTool({ name: "channel_connections", arguments: { action, names: ["github"] } });
        assert.equal(bodyText(result), `🚫 Only this channel's managers (or an admin) can run \`channel_connections\` with action \`${action}\`. Nothing was changed.`, `${place.platform}: ${action}`);
        assert.equal(reads, before, `${place.platform}: ${action} reached no handler`);
      }
      // A field of another action is answered in words before the gate.
      const wrong = await client.callTool({ name: "channel_connections", arguments: { action: "list", names: ["github"] } });
      assert.match(bodyText(wrong), /`channel_connections` with action `list`: .*`names`/);
      // The member's own actions answer.
      const before = reads;
      assert.match(bodyText(await client.callTool({ name: "channel_connections", arguments: { action: "list" } })), /No extra MCP servers are allowed in this channel/);
      assert.ok(reads > before, `${place.platform}: the handler reads through the stand-in`);
    }, { overrides });
  }
});

test("a call by each older name, on every chat system, is refused with channel_connections and its action and runs nothing", async () => {
  for (const place of places) {
    for (const authorId of [LISTING_ADMIN, LISTING_MEMBER]) {
      let reads = 0;
      const overrides = { loadMeta: async () => { reads += 1; return null; } };
      await withGatewayClient({ ...place.channel, authorId }, async (client) => {
        for (const [old, action] of Object.entries(OLD)) {
          const args = action === "add" || action === "remove" ? { names: ["github"] } : {};
          const before = reads;
          const result = await client.callTool({ name: old, arguments: args });
          assert.equal(result.isError, true, old);
          assert.equal(bodyText(result), retiredToolAnswer(old, { args, offered: true }), `${place.platform}: ${old}`);
          assert.match(bodyText(result), new RegExp(`nothing was run\\. Call \`channel_connections\` with action \`${action}\``), old);
          assert.equal(reads, before, `${place.platform}: ${old} reached no handler`);
        }
      }, { overrides });
    }
  }
});
