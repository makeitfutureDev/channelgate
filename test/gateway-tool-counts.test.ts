// How many gateway tools each kind of caller is offered, on every chat system: a budget.
//
// Every tool a turn is offered costs context on every turn and makes the right tool harder to
// pick. 0.7.3 merged the gateway's ~150 tools into families with an `action`; these numbers are
// what `tools/list` answers after those merges, read over a real MCP connection
// (test/fixtures/gateway-tool-listing.ts: no email accounts and no live Teams or Google Chat
// connector, so the email tools and the connector-backed history tools are not counted).
//
// A change that offers a caller MORE tools fails here. Raise the budget deliberately, in the same
// change, and say why in the pull request; a change that offers fewer lowers it to the new count.
// Print the counts with: PRINT_GATEWAY_TOOL_COUNTS=1 node scripts/run-tests.mjs test/gateway-tool-counts.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MANAGER, LISTING_MEMBER, seedToolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const load = (name: string) => import(name);
const { SSH_TOOLSET, AGENT_MESSAGE_TOOLSET } = await load("../src/mcp/gateway-server.js");
const { agentPrincipal } = await load("../src/config/api-principal.js");

type Caller = "admin" | "manager" | "member" | "member, own DM" | "SSH admin" | "SSH manager" | "SSH member" | "agent message" | "memory review";

function callersOf(place: ListingPlace): [Caller, Record<string, unknown>][] {
  const ssh = { toolset: SSH_TOOLSET, origin: "ssh_session" };
  return [
    ["admin", { ...place.channel, authorId: LISTING_ADMIN }],
    ["manager", { ...place.channel, authorId: LISTING_MANAGER }],
    ["member", { ...place.channel, authorId: LISTING_MEMBER }],
    ["member, own DM", { ...place.dm, authorId: LISTING_MEMBER }],
    ["SSH admin", { ...place.channel, authorId: LISTING_ADMIN, ...ssh }],
    ["SSH manager", { ...place.channel, authorId: LISTING_MANAGER, ...ssh }],
    ["SSH member", { ...place.channel, authorId: LISTING_MEMBER, ...ssh }],
    ["agent message", { ...place.channel, authorId: agentPrincipal("other-channel"), toolset: AGENT_MESSAGE_TOOLSET, origin: "agent_message" }],
    ["memory review", { ...place.channel, authorId: LISTING_MEMBER, toolset: "memory-review", origin: "memory_review" }],
  ];
}

// Measured on release/0.7.3 after the tool merges and the conversation settings fold (the plan's
// estimate was Slack 51/48/48, Teams and Google Chat 43/40/40 for admin/manager/member, made
// before the work folder, folder, Drive, VPN and agent profile tools were folded into the two
// settings tools instead of becoming tools of their own). Teams and Google Chat turns list the same
// count with one tool apart (Google Chat has code_channel, Teams has no code channel but lists
// ask_questions where Google Chat's fixture thread does not); an SSH session never gets
// ask_questions, so Teams's is one tool shorter. An SSH session was offered my_conversations on
// 2026-12-07 (owner decision: what the developer types there is their own request): +1 per SSH caller.
// One additional read-only tool for API job inspection in a chat turn.
// One additional tool for organization admins only, gateway_settings (2026-12-22): an admin's
// chat turn and an admin's SSH session (where `list` reads and `change` is refused in words, as
// from every origin that is not a person's own chat message); never a manager or a member.
const BUDGET: Record<string, Record<Caller, number>> = {
  slack: { admin: 52, manager: 47, member: 47, "member, own DM": 47, "SSH admin": 42, "SSH manager": 37, "SSH member": 37, "agent message": 12, "memory review": 1 },
  msteams: { admin: 44, manager: 39, member: 39, "member, own DM": 39, "SSH admin": 34, "SSH manager": 29, "SSH member": 29, "agent message": 5, "memory review": 1 },
  googlechat: { admin: 44, manager: 39, member: 39, "member, own DM": 39, "SSH admin": 35, "SSH manager": 30, "SSH member": 30, "agent message": 5, "memory review": 1 },
};

test("each caller kind on each chat system is offered exactly its budgeted number of gateway tools", async () => {
  const places = await seedToolListing();
  const measured: Record<string, Record<string, number>> = {};
  for (const place of places) {
    measured[place.platform] = {};
    for (const [caller, claims] of callersOf(place)) {
      const names = await withGatewayClient(claims, async (client) => ((await client.listTools()).tools as { name: string }[]).map((tool) => tool.name));
      assert.equal(new Set(names).size, names.length, `${place.platform} / ${caller}: no tool is listed twice`);
      measured[place.platform][caller] = names.length;
    }
  }
  if (process.env.PRINT_GATEWAY_TOOL_COUNTS === "1") console.log(JSON.stringify(measured, null, 1));
  assert.deepEqual(Object.keys(measured).sort(), Object.keys(BUDGET).sort(), "a budget per chat system");
  for (const [platform, counts] of Object.entries(measured)) {
    for (const [caller, count] of Object.entries(counts)) {
      const budget = BUDGET[platform][caller as Caller];
      assert.ok(count <= budget, `${platform} / ${caller}: ${count} tools listed, over the budget of ${budget}. A new tool raises the budget deliberately.`);
      assert.equal(count, budget, `${platform} / ${caller}: ${count} tools listed, under the budget of ${budget}: lower the budget to the new count.`);
    }
  }
});

test("the budgets keep the merged shape: members are offered no more than managers, managers no more than admins", () => {
  for (const [platform, counts] of Object.entries(BUDGET)) {
    assert.ok(counts.member <= counts.manager && counts.manager <= counts.admin, platform);
    assert.ok(counts["SSH member"] <= counts["SSH manager"] && counts["SSH manager"] <= counts["SSH admin"], platform);
    assert.ok(counts["SSH admin"] < counts.admin, `${platform}: an SSH session is offered fewer tools than a turn`);
    assert.ok(counts["agent message"] < counts.member && counts["memory review"] === 1, platform);
  }
});
