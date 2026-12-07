// Six skill actions with a fixed tier, each refused for a caller below it, with real arguments and
// a catalog that would change if the refusal failed:
//   admin:   skill_sources add, set, remove, sync, exclude (were add_skill_source,
//            set_skill_source, remove_skill_source, sync_skill_sources, set_skill_excluded)
//   manager: skill publish (was publish_skill)
// The by-name loop in gateway-tool-audience.test.ts refuses every hidden tool with minimal
// arguments; before this file it was the only test these six had. Here each is called by a member
// (and the admin actions by a channel manager) with the arguments an admin would use, the sources
// and the skill are read back unchanged, and the same call by an admin is shown to take effect, so
// "refused" is the caller's rank and not a broken argument.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MANAGER, LISTING_MEMBER, seedToolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const load = (name: string) => import(name);
const catalog = await load("../src/gateway/skills/catalog.js");
const { DAEMON_IPC_KINDS } = await load("../src/mcp/gateway-server.js");

const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");
const skillFile = (name: string) => ({ path: "SKILL.md", content: `---\nname: ${name}\ndescription: a fixture skill for the refusal tests\n---\n\n# ${name}\n` });

let places: ListingPlace[] = [];
let sourceId = 0;
const SLUG = "refusal-fixture-skill";
test.before(async () => {
  places = await seedToolListing();
  sourceId = catalog.addSource({ kind: "folder", url: tempDir("cg-refusal-source-"), label: "Fixture source", mode: "review", createdBy: LISTING_ADMIN }).id;
  catalog.putSkillRevision({ slug: SLUG, files: [skillFile("Refusal Fixture Skill")], ownerKind: "local", createdBy: LISTING_ADMIN });
});

const snapshot = () => JSON.stringify({
  sources: catalog.listSources().map((source: any) => [source.id, source.url, source.mode, source.enabled, source.label, source.lastSyncAt || ""]),
  skill: [catalog.getSkill(SLUG)?.excluded, catalog.getSkill(SLUG)?.deleted],
});
const ADMIN_ONLY = /^🚫 Only admins can run `([a-z_]+)` with action `([a-z_]+)`\. Nothing was changed\.$/;
const MANAGERS_ONLY = /^🚫 Only this channel's managers \(or an admin\) can run `([a-z_]+)` with action `([a-z_]+)`\. Nothing was changed\.$/;

// Arguments an admin would really send: each one changes the catalog when the call is admitted.
const calls = (): [string, Record<string, unknown>, RegExp][] => [
  ["skill_sources", { action: "add", kind: "folder", url: tempDir("cg-refusal-added-"), label: "Added by a member" }, ADMIN_ONLY],
  ["skill_sources", { action: "set", id: sourceId, mode: "auto", enabled: false, label: "Renamed by a member" }, ADMIN_ONLY],
  ["skill_sources", { action: "remove", id: sourceId }, ADMIN_ONLY],
  ["skill_sources", { action: "sync", id: sourceId }, ADMIN_ONLY],
  ["skill_sources", { action: "exclude", skill: SLUG, excluded: true }, ADMIN_ONLY],
  ["skill", { action: "publish", skill: SLUG }, MANAGERS_ONLY],
];

test("a member is refused each of the six skill actions by name, on every chat system, and the catalog is unchanged", async () => {
  const reached: string[] = [];
  const handlers = Object.fromEntries((DAEMON_IPC_KINDS as string[]).map((kind) => [kind, () => { reached.push(kind); return { ok: false, allow: false }; }]));
  for (const place of places) {
    for (const [where, claims] of [["channel", place.channel], ["direct message", place.dm]] as const) {
      const before = snapshot();
      await withGatewayClient({ ...claims, authorId: LISTING_MEMBER }, async (client) => {
        const offered = new Set(((await client.listTools()).tools as { name: string }[]).map((tool) => tool.name));
        for (const [name, args, refusal] of calls()) {
          // skill_sources is an admin's tool: not offered at all. skill is, without its publish action.
          if (name === "skill_sources") assert.equal(offered.has(name), false, `${place.platform} ${where}: ${name} is not offered to a member`);
          const answer = bodyText(await client.callTool({ name, arguments: args }));
          assert.match(answer, refusal, `${place.platform} ${where}: ${name} ${args.action}`);
          assert.deepEqual(refusal.exec(answer)?.slice(1), [name, args.action]);
        }
      }, { handlers });
      assert.equal(snapshot(), before, `${place.platform} ${where}: nothing in the catalog moved`);
    }
  }
  assert.deepEqual(reached, [], "no refused call reached the daemon");
});

test("a channel manager is refused the five admin actions the same way, and is not refused skill publish for their rank", async () => {
  for (const place of places) {
    const before = snapshot();
    await withGatewayClient({ ...place.channel, authorId: LISTING_MANAGER }, async (client) => {
      for (const [name, args, refusal] of calls()) {
        const answer = bodyText(await client.callTool({ name, arguments: args }));
        if (refusal === ADMIN_ONLY) assert.match(answer, ADMIN_ONLY, `${place.platform}: ${name} ${args.action}`);
        // A manager passes the gate; with no publishing repository configured the tool says so.
        else assert.equal(answer, "Git publishing is not configured (Admin → Skills → Sources → Publishing).", `${place.platform}: ${name} ${args.action}`);
      }
    });
    assert.equal(snapshot(), before, `${place.platform}: nothing in the catalog moved`);
  }
});

test("the same calls by an admin take effect: the refusals above are about rank, not the arguments", async () => {
  const cards: any[] = [];
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (client) => {
    const call = async (name: string, args: Record<string, unknown>) => bodyText(await client.callTool({ name, arguments: args }));
    assert.match(await call("skill_sources", { action: "set", id: sourceId, mode: "auto", label: "Renamed by an admin" }), new RegExp(`^✅ Source #${sourceId}: mode auto`));
    assert.deepEqual([catalog.getSource(sourceId).mode, catalog.getSource(sourceId).label], ["auto", "Renamed by an admin"]);

    assert.match(await call("skill_sources", { action: "exclude", skill: SLUG, excluded: true }), /excluded — it stays out of the catalog across syncs/);
    assert.equal(catalog.getSkill(SLUG).excluded, true);
    assert.match(await call("skill_sources", { action: "exclude", skill: SLUG, excluded: false }), /included again/);
    assert.equal(catalog.getSkill(SLUG).excluded, false);

    // Adding a source is confirmed on a card even for an admin: the card is asked for, at the
    // admin tier (a member's call never got that far), and the click applies it later.
    const sources = catalog.listSources().length;
    assert.match(await call("skill_sources", { action: "add", kind: "folder", url: tempDir("cg-refusal-admin-added-"), label: "Added by an admin" }), /^⏳ `skill_sources` with action `add` is awaiting approval/);
    assert.deepEqual(cards.map((card) => [card.toolName, card.authorId, card.approvalType, card.requiredTier]), [["skill_sources", LISTING_ADMIN, "agent", "admin"]]);
    assert.equal(catalog.listSources().length, sources, "saved for the click, not applied by the call");
    assert.doesNotMatch(await call("skill_sources", { action: "sync", id: sourceId }), /Only admins/);

    assert.match(await call("skill_sources", { action: "remove", id: sourceId }), new RegExp(`Source #${sourceId} removed`));
    assert.equal(catalog.getSource(sourceId), null);
  }, { handlers: { approval: (body: any) => { cards.push(body); return { pending: true, approvalId: "saved-1" }; } } });
});
