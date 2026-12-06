// gateway_guide is the gateway-usage guide (the chat operating manual every conversation receives),
// one tool with an `action` (get, update, reset), merged in 0.7.3 from get_gateway_guide,
// update_gateway_guide and reset_gateway_guide (src/mcp/tools/channel-admin.js):
//   - every caller of a turn is offered it, on Slack, Microsoft Teams and Google Chat; a member and
//     a channel manager see the actions `get` and `compare`, an admin also `update`, `reset` and
//     `keep` (compare and keep: test/guide-override-staleness.test.ts);
//   - the description keeps every statement of the three tools it replaces, and calls the guide the
//     chat operating manual for each chat system, never the Slack one;
//   - `update` and `reset` called by a member are refused by the gate in words and change nothing;
//   - an admin's `update` posts an admin's card and writes nothing until it is applied; applied, it
//     overrides the file, `get` says so, and an admin's `reset` (no card) restores the default;
//   - the three older names are refused with gateway_guide and the action, and run nothing.
// The gate's frozen decisions of update_gateway_guide and reset_gateway_guide are held by
// test/retired-tool-names.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MANAGER, LISTING_MEMBER, seedToolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const { retiredToolAnswer } = await import("../src/mcp/tool-names.ts");
const { readGatewayGuide, resetGatewayGuide } = await import("../src/gateway/guide.js");

const OLD: Record<string, string> = { get_gateway_guide: "get", update_gateway_guide: "update", reset_gateway_guide: "reset" };
const FILE = "references/guide-tool-test.md";
const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");
// Whether the guide's file list shows `file` as an admin's override (reading an unknown file throws).
const overridden = async (file: string) => ((await readGatewayGuide({})) as { files: { file: string; overridden?: boolean }[] }).files.some((entry) => entry.file === file && entry.overridden === true);

let places: ListingPlace[] = [];
test.before(async () => { places = await seedToolListing(); });
test.after(async () => { await resetGatewayGuide({ file: FILE }).catch(() => {}); });

test("every caller is offered gateway_guide; a member and a manager see get and compare, an admin every action", async () => {
  for (const place of places) {
    for (const [authorId, actions] of [[LISTING_ADMIN, ["get", "compare", "update", "reset", "keep"]], [LISTING_MANAGER, ["get", "compare"]], [LISTING_MEMBER, ["get", "compare"]]] as const) {
      await withGatewayClient({ ...place.channel, authorId }, async (client) => {
        const tools = (await client.listTools()).tools as { name: string; description: string; inputSchema: any }[];
        const tool = tools.find((candidate) => candidate.name === "gateway_guide");
        assert.deepEqual(tool?.inputSchema.properties.action.enum, actions, `${place.platform} / ${authorId}`);
        assert.equal(/^- `update`: /m.test(tool!.description), actions.includes("update" as never), `${place.platform} / ${authorId}: the description's lines follow the offered actions`);
        for (const old of Object.keys(OLD)) assert.ok(!tools.some((candidate) => candidate.name === old), `${old} is never listed`);
      });
    }
  }
});

test("the description keeps every statement of the three tools and names the chat operating manual, not Slack's", async () => {
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (client) => {
    const { description } = ((await client.listTools()).tools as { name: string; description: string }[]).find((candidate) => candidate.name === "gateway_guide")!;
    assert.match(description, /^The gateway-usage guide: the chat operating manual injected into every channel, resolved for each conversation's chat system\. Its built-in default ships with the gateway/);
    assert.doesNotMatch(description, /Slack operating manual|operate the gateway in Slack/);
    assert.match(description, /^- `get`: Show the guide\. With no `file`, lists its files and flags whether the active version is the built-in default or a customized override\. Pass `file` \(e\.g\. "SKILL\.md" or "references\/reminders\.md"\) to read that file's current content\.$/m);
    assert.match(description, /^- `update`: ADMIN ONLY\. Customize the guide\. Replaces one file's content in the override overlay on top of the built-in default; it propagates to every channel on the next message\. `file` is the path within the skill — "SKILL\.md" \(the always-on overview; default\) or "references\/<name>\.md" \(a reference page; creating a new reference name is allowed\)\. `content` is the full new Markdown for that file\. Keep it GENERAL \(how to operate the gateway in chat\) — org-specific facts belong in channel memory\/instructions\. An admin approves the change on a card before the file is written\. Use action `reset` to restore the built-in default\.$/m);
    assert.match(description, /^- `reset`: ADMIN ONLY\. Restore the guide to its built-in default \(the version shipped in the repo\)\. Pass `file` \(e\.g\. "SKILL\.md" or "references\/reminders\.md"\) to reset just that file; omit `file` to drop ALL customizations and restore the entire guide\. Takes effect in every channel on the next message\.$/m);
    assert.match(description, /Replaces: get_gateway_guide, update_gateway_guide, reset_gateway_guide$/);
  });
});

test("update and reset called by a member are refused by the gate in words, and nothing changes", async () => {
  for (const place of places) {
    const approvals: unknown[] = [];
    await withGatewayClient({ ...place.channel, authorId: LISTING_MEMBER }, async (client) => {
      for (const [action, args] of [["update", { file: FILE, content: "# Member text" }], ["reset", { file: FILE }]] as const) {
        const result = await client.callTool({ name: "gateway_guide", arguments: { action, ...args } });
        assert.equal(bodyText(result), `🚫 Only admins can run \`gateway_guide\` with action \`${action}\`. Nothing was changed.`, `${place.platform}: ${action}`);
      }
      assert.equal(await overridden(FILE), false, `${place.platform}: nothing was written`);
      // The member's own action answers.
      assert.match(bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "get" } })), /built-in default|customizations/);
    }, { handlers: { approval: (body: unknown) => { approvals.push(body); return { pending: true }; } } });
    assert.deepEqual(approvals, [], `${place.platform}: a refused call posts no card`);
  }
});

test("an admin's update waits for an admin's card; applied, get shows the override, and reset (no card) restores the default", async () => {
  const approvals: any[] = [];
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (client, server) => {
    const asked = await client.callTool({ name: "gateway_guide", arguments: { action: "update", file: FILE, content: "# Guide tool test\n\nGeneral text." } });
    assert.match(bodyText(asked), /^⏳ `gateway_guide` with action `update` is awaiting approval/);
    assert.equal(approvals.length, 1, "one card");
    const [card] = approvals;
    assert.deepEqual([card.toolName, card.requiredTier, card.durableAction.tool], ["gateway_guide", "admin", "gateway_guide"]);
    assert.match(String(card.toolInput?.details || ""), /Overwrite gateway-usage guide file references\/guide-tool-test\.md for EVERY channel\./);
    assert.deepEqual(card.durableAction.args, { action: "update", file: FILE, content: "# Guide tool test\n\nGeneral text." });
    assert.equal(await overridden(FILE), false, "nothing is written before the click");

    // The click applies the saved call as the requester.
    const applied = await server.invokeApproved(card.durableAction.tool, card.durableAction.args);
    assert.equal(applied.ok, true);
    assert.match(applied.text, /Updated the gateway-usage guide file `references\/guide-tool-test\.md`.*Restore the built-in default with gateway_guide action `reset`/s);
    assert.equal(await overridden(FILE), true);
    const read = bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "get", file: FILE } }));
    assert.match(read, /^📄 references\/guide-tool-test\.md \(customized override\):\n\n# Guide tool test/);

    const reset = await client.callTool({ name: "gateway_guide", arguments: { action: "reset", file: FILE } });
    assert.equal(bodyText(reset), "✅ Restored the built-in default for `references/guide-tool-test.md`. Active in every channel on the next message.");
    assert.equal(approvals.length, 1, "reset posts no card");
    assert.equal(await overridden(FILE), false);
    assert.match(bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "get" } })), /Read one with gateway_guide action `get` file:"references\/<name>\.md"\./);
  }, { handlers: { approval: (body: any) => { approvals.push(body); return { pending: true, approvalId: `guide-${approvals.length}` }; } } });
});

test("a call by each older name, on every chat system, is refused with gateway_guide and its action and runs nothing", async () => {
  for (const place of places) {
    for (const authorId of [LISTING_ADMIN, LISTING_MEMBER]) {
      const approvals: unknown[] = [];
      await withGatewayClient({ ...place.channel, authorId }, async (client) => {
        for (const [old, action] of Object.entries(OLD)) {
          const args = action === "update" ? { file: FILE, content: "# Old name" } : action === "reset" ? { file: FILE } : {};
          const result = await client.callTool({ name: old, arguments: args });
          assert.equal(result.isError, true, old);
          assert.equal(bodyText(result), retiredToolAnswer(old, { args, offered: true }), `${place.platform}: ${old}`);
          assert.match(bodyText(result), new RegExp(`nothing was run\\. Call \`gateway_guide\` with action \`${action}\``), old);
          assert.doesNotMatch(bodyText(result), /# Old name/, "the answer never repeats the content");
        }
        assert.equal(await overridden(FILE), false, `${place.platform}: nothing was written`);
      }, { handlers: { approval: (body: unknown) => { approvals.push(body); return { pending: true }; } } });
      assert.deepEqual(approvals, [], `${place.platform}: no card`);
    }
  }
});
