// The gateway tool listing every caller kind is offered, on every chat system, frozen.
//
// test/fixtures/gateway-tool-listing-base.json holds what `tools/list` answered — every name, and
// every tool's description, input schema and other fields as the client receives them — for ten
// kinds of caller on Slack, Microsoft Teams and Google Chat, read over a real MCP connection
// (test/fixtures/gateway-tool-listing.ts). It was frozen from the code before action tools existed
// (src/mcp/tool-actions.ts) and must not change with the listing machinery: a later slice that
// merges a family of tools changes it on purpose, in its own reviewed diff, and nothing else may.
//
// Regenerate only for a reviewed listing change:
//   WRITE_GATEWAY_TOOL_LISTING_BASE=1 node scripts/run-tests.mjs test/gateway-tool-listing-base.test.ts
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MANAGER, LISTING_MEMBER, seedToolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const load = (name: string) => import(name);
const { SSH_TOOLSET, AGENT_MESSAGE_TOOLSET } = await load("../src/mcp/gateway-server.js");
const { agentPrincipal, API_PRINCIPAL } = await load("../src/config/api-principal.js");

const BASE_FILE = new URL("./fixtures/gateway-tool-listing-base.json", import.meta.url);

// The caller kinds of test/gateway-tool-audience.test.ts.
function callersOf(place: ListingPlace): [string, Record<string, unknown>][] {
  return [
    ["admin in a channel", { ...place.channel, authorId: LISTING_ADMIN }],
    ["manager in a channel", { ...place.channel, authorId: LISTING_MANAGER }],
    ["member in a channel", { ...place.channel, authorId: LISTING_MEMBER }],
    ["member in their own direct message", { ...place.dm, authorId: LISTING_MEMBER }],
    ["ssh session, admin", { ...place.channel, authorId: LISTING_ADMIN, toolset: SSH_TOOLSET, origin: "ssh_session" }],
    ["ssh session, member", { ...place.channel, authorId: LISTING_MEMBER, toolset: SSH_TOOLSET, origin: "ssh_session" }],
    ["run API principal", { ...place.channel, authorId: API_PRINCIPAL, origin: "api_foreground" }],
    ["unvouched run naming a member", { ...place.channel, authorId: LISTING_MEMBER, principalTrusted: false, origin: "api_foreground" }],
    ["agent message", { ...place.channel, authorId: agentPrincipal("other-channel"), toolset: AGENT_MESSAGE_TOOLSET, origin: "agent_message" }],
    ["memory review", { ...place.channel, authorId: LISTING_MEMBER, toolset: "memory-review", origin: "memory_review" }],
  ];
}

interface ListingBase {
  /** Every distinct tool as listed, by name (`name~2` … when one name is listed two ways). */
  tools: Record<string, unknown>;
  /** `<chat system> / <caller kind>` → the keys of `tools` it was listed, in listing order. */
  listings: Record<string, string[]>;
}

async function listingNow(): Promise<ListingBase> {
  const places = await seedToolListing();
  const tools: Record<string, unknown> = {};
  const seen = new Map<string, string>();
  const listings: Record<string, string[]> = {};
  for (const place of places) {
    for (const [label, claims] of callersOf(place)) {
      const listed = await withGatewayClient(claims, async (client) => (await client.listTools()).tools as { name: string }[]);
      listings[`${place.platform} / ${label}`] = listed.map((tool) => {
        const json = JSON.stringify(tool);
        let key = seen.get(json);
        if (!key) {
          key = tool.name;
          for (let n = 2; Object.hasOwn(tools, key); n += 1) key = `${tool.name}~${n}`;
          tools[key] = JSON.parse(json);
          seen.set(json, key);
        }
        return key;
      });
    }
  }
  return { tools, listings };
}

test("every caller kind on every chat system is listed the same names, descriptions and schemas as the frozen base", async () => {
  const now = await listingNow();
  if (process.env.WRITE_GATEWAY_TOOL_LISTING_BASE === "1") writeFileSync(BASE_FILE, `${JSON.stringify(now, null, 1)}\n`);
  const base = JSON.parse(readFileSync(BASE_FILE, "utf8")) as ListingBase;
  assert.deepEqual(Object.keys(now.listings), Object.keys(base.listings), "the same caller kinds and chat systems");
  for (const [where, names] of Object.entries(base.listings)) {
    assert.deepEqual(now.listings[where].map((key) => key.split("~")[0]), names.map((key) => key.split("~")[0]), `${where}: the same tools, in the same order`);
    for (const [index, key] of names.entries()) {
      assert.deepEqual(now.tools[now.listings[where][index]], base.tools[key], `${where}: ${key} is listed exactly as before`);
    }
  }
});

test("the first tool listing maps shell access off to Read-only and distinguishes a one-task instruction", async () => {
  const [place] = await seedToolListing();
  for (const engine of ["claude", "codex"]) {
    await withGatewayClient({ ...place.channel, authorId: LISTING_ADMIN, engine }, async (client) => {
      const { tools } = await client.listTools();
      const change = tools.find((tool: { name: string }) => tool.name === "change_setting");
      assert.ok(change?.description.includes("turn shell access off"), engine + " is missing the shell-access example");
      assert.match(change.description, /turn shell access off[^.]*posture\.mode[^.]*\bread\b/i);
      assert.match(change.description, /don't use the shell for this[^.]*task[^.]*without changing/i);
    });
  }
});
