// Approval delivery on every chat system (src/platforms/approval-delivery.js): whether supplemental
// private decision links may be sent, per chat system and connection, and the exact card each chat
// system draws for an approval request. The card goldens (test/fixtures/approval-delivery-cards.json)
// were recorded before the private-link rule became a declared capability and must not move with it;
// re-record only for a deliberate card change with UPDATE_APPROVAL_DELIVERY_GOLDEN=1.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { approvalDeliveryFor } = await import("../src/platforms/approval-delivery.js");
const { approvalRequestCard } = await import("../src/gateway/approval-card.ts");
const { approvalScopesFor } = await import("../src/gateway/approvals.ts");
const { renderUiBlocks } = await import("../src/slack/ui-render.ts");
const { setUser } = await import("../src/config/store.js");
const { withChatUi, withTeamsUi } = await import("./fixtures/ui-connectors.ts");

type Json = Record<string, any>;
const GOLDEN = new URL("./fixtures/approval-delivery-cards.json", import.meta.url);
const TEAMS = "teams:19:delivery@thread.v2", CHAT = "gchat:spaces/delivery", SLACK = "C0DELIVERY";
const ID = "appr_delivery_fixture";
await setUser("29:delivery-author", { name: "Delivery Author", approved: true });
await setUser("users/delivery-author", { name: "Delivery Author", approved: true });

after(() => { unregisterTransport("msteams"); unregisterTransport("googlechat"); });

// A connector double: `postCard` present or not, and the connection's own capabilities.
function connectorFor(platform: string, { cards = true, capabilities = null as Json | null } = {}) {
  const posted: Json[] = [];
  const base: Json = { platform, ready: () => true,
    post: async (payload: Json) => { posted.push({ post: payload }); return { messageId: "text" }; },
    openDm: async () => "", ...(capabilities ? { capabilities } : {}) };
  if (cards) base.postCard = async (payload: Json) => { posted.push({ postCard: payload }); return { messageId: "card" }; };
  const connector = platform === "msteams" ? withTeamsUi(base) : withChatUi(base, capabilities || { buttons: true, modals: true });
  return { connector, posted };
}
function deliveryOn(platform: string, conversationId: string, options = {}) {
  const made = connectorFor(platform, options);
  registerTransport(platform, { getConnector: () => made.connector });
  return { delivery: approvalDeliveryFor(conversationId), posted: made.posted };
}

test("truth table: supplemental private decision links per chat system and connection", () => {
  // Slack posts its own Block Kit card and sends links through its own client (gateway/approvals.ts).
  assert.equal(approvalDeliveryFor(SLACK), null);
  const rows: [string, string, Json, boolean][] = [
    // Teams decides by verified in-thread invokes: links never leave the source thread.
    ["msteams", TEAMS, { cards: true }, false],
    ["msteams", TEAMS, { cards: false }, false],
    // Google Chat over HTTP: its card's clicks decide, so no supplemental links beside it.
    ["googlechat", CHAT, { cards: true, capabilities: { buttons: true, modals: true } }, false],
    // Google Chat over Pub/Sub: no clicks arrive, so the decision goes through private links.
    ["googlechat", CHAT, { cards: true, capabilities: { buttons: false, modals: false } }, true],
    ["googlechat", CHAT, { cards: false, capabilities: { buttons: false, modals: false } }, true],
  ];
  for (const [platform, conversationId, options, expected] of rows) {
    const { delivery } = deliveryOn(platform, conversationId, options);
    assert.equal(delivery?.supportsPrivateLinks, expected, `${platform} ${JSON.stringify(options)}`);
  }
});

test("truth table: `privateDecisionLinks` is declared per chat system and least capable when undeclared", async () => {
  const { validatePlatformAdapter, CAPABILITY_SPEC } = await import("../src/platforms/contract.js");
  const { privateDecisionLinksFor } = await import("../src/platforms/approval-delivery.js");
  const { capabilitiesFor } = await import("../src/platforms/registry.js");
  assert.equal(CAPABILITY_SPEC.privateDecisionLinks.default, false);
  const fake = validatePlatformAdapter({
    id: "probe", label: "Probe", idPrefix: "probe:", folderName: "probe", transport: "test", status: "scaffold",
    conversationKinds: ["channel"], capabilities: { richCards: "cards-v2", buttons: true },
    formatOutbound: () => ({ text: "", chunks: [] }), createConnector: () => null, health: async () => ({ ready: false }),
  });
  const declared: [string, Json, boolean][] = [
    ["slack", capabilitiesFor("slack"), true],
    ["msteams", capabilitiesFor("msteams"), false],
    ["googlechat", capabilitiesFor("googlechat"), true],
    ["least-capable fake", fake.capabilities, false],
  ];
  for (const [name, capabilities, expected] of declared) {
    assert.equal(capabilities.privateDecisionLinks, expected, `${name} declares`);
    assert.equal(privateDecisionLinksFor(capabilities, false), expected, `${name} without a clickable card`);
    assert.equal(privateDecisionLinksFor(capabilities, true), false, `${name} beside a clickable card`);
  }
  assert.equal(privateDecisionLinksFor(null as any, false), false, "no capabilities read as least capable");
});

const REQUESTS: [string, Json][] = [
  ["permission", { toolName: "Bash", target: "touch fixture.txt", authorId: "AUTHOR", approvalType: "permission" }],
  ["model-requested", { toolName: "Deploy", target: "npm run deploy", authorId: "AUTHOR", approvalType: "agent", modelRequested: true }],
  ["sign-off", { toolName: "Background shell", target: "$ make build", authorId: "AUTHOR", approvalType: "agent", requiredTier: "admin", durable: true }],
  ["own-words", { toolName: "Create 2 forks", target: "Fork twice", authorId: "AUTHOR", approvalType: "agent", requiredTier: "owner", approveText: "Create 2 forks", denyText: "Cancel", durable: true }],
];

test("golden: the approval card each chat system draws is unchanged", async () => {
  const drawn: Json = { slack: {}, msteams: {}, googlechat: {} };
  for (const [kind, request] of REQUESTS) {
    const scopes = approvalScopesFor({ approvalType: request.approvalType, durable: request.durable === true, modelRequested: request.modelRequested === true });
    drawn.slack[kind] = renderUiBlocks(approvalRequestCard({ id: ID, ...request, authorId: "U0DELIVERY" } as any, { scopes, commentDialog: true }));
    for (const [platform, conversationId, authorId] of [["msteams", TEAMS, "29:delivery-author"], ["googlechat", CHAT, "users/delivery-author"]]) {
      const { delivery, posted } = deliveryOn(platform, conversationId, { cards: true, capabilities: platform === "googlechat" ? { buttons: true, modals: true } : null });
      await delivery!.post({ ...request, threadKey: "thread-1", id: ID, title: request.toolName, target: request.target, approvalType: request.approvalType, scopes, authorId });
      assert.equal(posted.length, 1, `${platform} ${kind}: one card post`);
      assert.ok(posted[0].postCard, `${platform} ${kind}: posted as a card`);
      drawn[platform][kind] = posted[0].postCard;
    }
  }
  if (process.env.UPDATE_APPROVAL_DELIVERY_GOLDEN === "1") writeFileSync(GOLDEN, `${JSON.stringify(drawn, null, 2)}\n`);
  assert.deepEqual(JSON.parse(JSON.stringify(drawn)), JSON.parse(readFileSync(GOLDEN, "utf8")));
});
