// A control-plane card is never answered by Auto mode. The mechanism is proved elsewhere for a
// handful of tools (mcp-control-plane-approval.test.js, approvals-layer.test.js); this holds the
// WHOLE gate table to it, so a card-bearing tool added later is covered without an edit here:
// every entry of the table whose `details()` can return text is called in a conversation with
// Auto on and with the tool's name cached as approved for ever, and
//   - the daemon is asked for exactly one approval, of type "agent" (the type Auto mode and the
//     approved-tools cache never satisfy), carrying the entry's own card tier;
//   - nothing is applied: the conversation's record and the gateway settings are unchanged and no
//     other daemon effect is reached;
//   - handed to the real approval engine, that request posts a card and waits for a click.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { LISTING_ADMIN, seedToolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
type Row = Record<string, any>;
const load = (name: string) => import(name);
const { buildControlPlane, gateCardTier, DAEMON_IPC_KINDS } = await load("../src/mcp/gateway-server.js");
const store = await load("../src/config/store.js");
const { getSettings } = await load("../src/config/settings.js");
const { getApprovalRequest } = await load("../src/gateway/approval-requests.js");
const { requestApproval } = await import("../src/gateway/approvals.ts");
const { setApprovalClient } = await load("../src/slack/approvals.js");

const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");
// The smallest arguments a tool's schema accepts.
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

// Entries whose card depends on the arguments: what to add to the minimal call so the card is asked for.
const CARD_ARGUMENTS: Record<string, Row> = {
  // Host work (0.7.3: the `schedules` tool's `create` action; `update` with sudo carries the same tier).
  schedules: { action: "create", prompt: "Check the host", in_minutes: 60, sudo: true },
  // Opening a code channel (its `archive` action is a card too; one action per tool is proved here).
  code_channel: { action: "open", task: "Fix the export bug" },
  // A secret made readable (change_credential's `secret` type).
  change_credential: { type: "secret", name: "SOME_SECRET", mode: "readable" },
  // A tool with actions: the action and scope whose entry carries the card (an organization grant).
  skill_grants: { action: "add", scope: "organization", slugs: ["some-skill"] },
  // Adding skills to a template, approving a proposal no channel decides, admitting a source.
  skill_templates: { action: "update", template: "some-template", add: ["some-skill"] },
  skill_proposals: { action: "decide", id: 999_999, decision: "approve" },
  skill_sources: { action: "add", kind: "git", url: "https://github.com/example/skills" },
  // A conversation setting: only entering or leaving Admin mode carries the card (the fixture is in Worker).
  change_setting: { key: "posture.mode", value: "admin" },
  // Overwriting a file of the guide every channel reads (its `get` and `reset` post none).
  gateway_guide: { action: "update", file: "references/auto-mode-test.md", content: "x" },
  // A batch of the gateway's own settings (its `list` posts none; the fixture stores the default of 8).
  gateway_settings: { action: "change", settings: { maxConcurrentRuns: 5 } },
};
// Entries that need more than arguments before their card is posted. Each is named with where its
// card is proved; a new name is added here only with such a reason.
const NEEDS_A_PREPARED_FIXTURE: Record<string, string> = {
  channel_hosts: "allow_ssh resolves and checks the host, allow_private validates the private address, before the card (egress-hosts, mcp-control-plane-approval tests)",
  propose_thread_forks: "needs a forkable source session (thread-forks tests)",
  call_user: "needs a registered iPhone and a live call slot (incoming-call tests)",
  add_credential: "only its public_link type cards, for a share link of a file that exists in the work folder; an inline card (public-file-links, file-sharing-tools tests)",
  channel_ssh: "only a member's request for their OWN access (action grant) posts a card (ssh-self-grant.test.ts drives it)",
};

let place: ListingPlace;
test.before(async () => {
  place = (await seedToolListing()).find((candidate) => candidate.platform === "slack") as ListingPlace;
});

test("every card-bearing entry of the gate table asks for an agent-type approval at its own tier with Auto on, and applies nothing", async () => {
  const slug = String(place.channel.slug);
  const table = buildControlPlane({ loadMeta: async () => ({}) }) as Map<string, Row>;
  // Auto on, and every gated tool's name already "approved for ever": neither may answer a card.
  await store.patchChannelMeta(slug, { autoMode: true, allowBash: true, approvedTools: [...table.keys()] });
  // The entries with no card share one `details` function (the table's "automatic" constant).
  const counts = new Map<unknown, number>();
  for (const gate of table.values()) counts.set(gate.details, (counts.get(gate.details) || 0) + 1);
  const automatic = [...counts].sort((a, b) => b[1] - a[1])[0][0];
  // A tool with actions bears a card when one of its actions does (`skill` has none).
  const bearsCard = (gate: Row) => (gate.byAction ? Object.values(gate.byAction as Record<string, Row>).some((entry) => entry.details !== automatic) : gate.details !== automatic);
  const cardBearing = [...table].filter(([, gate]) => bearsCard(gate)).map(([name]) => name);
  assert.ok(cardBearing.length >= 15, `card-bearing entries found: ${cardBearing.length}`);

  const requests: Row[] = [];
  const reached: string[] = [];
  const handlers = Object.fromEntries((DAEMON_IPC_KINDS as string[]).map((kind) => [kind, (body: Row) => {
    reached.push(kind);
    if (kind !== "approval") return { ok: false, allow: false };
    requests.push(body);
    return { pending: true, approvalId: `saved-${requests.length}` };
  }]));
  const state = async () => JSON.stringify([await store.getChannelMeta(slug), getSettings()]);
  const proved: string[] = [];

  await withGatewayClient({ ...place.channel, authorId: LISTING_ADMIN }, async (client) => {
    const schemas = new Map<string, any>(((await client.listTools()).tools as any[]).map((tool) => [tool.name, tool.inputSchema]));
    for (const name of cardBearing) {
      if (NEEDS_A_PREPARED_FIXTURE[name]) continue;
      assert.ok(schemas.has(name), `${name} is registered for an admin's turn`);
      const gate = table.get(name) as Row;
      const args = { ...minimal(schemas.get(name)), ...(CARD_ARGUMENTS[name] || {}) };
      assert.notEqual(await gate.details(args), null, `${name}: these arguments ask for no card. Add the arguments that do to CARD_ARGUMENTS, or name the fixture it needs.`);
      const [before, asked] = [await state(), requests.length];
      reached.length = 0;
      const answer = bodyText(await client.callTool({ name, arguments: args }));
      assert.equal(requests.length, asked + 1, `${name}: exactly one approval is asked for — got: ${answer.slice(0, 200)}`);
      const request = requests.at(-1) as Row;
      assert.equal(request.approvalType, "agent", `${name}: the type Auto mode never answers`);
      assert.equal(request.toolName, name);
      assert.equal(request.requiredTier, gateCardTier(gate, args), `${name}: the card carries the entry's tier`);
      assert.deepEqual([request.channelId, request.slug, request.authorId], [place.channel.channelId, slug, LISTING_ADMIN], name);
      assert.match(answer, new RegExp(`^⏳ \`${name}\`(?: with action \`${String(args.action ?? "")}\`| with type \`${String(args.type ?? "")}\`| for \`${String(args.key ?? "")}\`)? is awaiting approval \\(request saved-${requests.length}\\)`), name);
      assert.deepEqual(reached, ["approval"], `${name}: no other daemon effect`);
      assert.equal(await state(), before, `${name}: nothing was applied`);
      proved.push(name);
    }
  }, { handlers });
  assert.deepEqual([...proved, ...Object.keys(NEEDS_A_PREPARED_FIXTURE)].sort(), [...cardBearing].sort(), "every card-bearing entry is proved here or named with its reason");
  for (const name of Object.keys(NEEDS_A_PREPARED_FIXTURE)) assert.ok(cardBearing.includes(name), `${name} is still a card-bearing entry`);

  // The daemon's side of the same requests: with Auto on and the name cached, the approval engine
  // still posts a card for each and answers "pending", never "allowed".
  const posted: Row[] = [];
  setApprovalClient({ chat: {
    postMessage: async (payload: Row) => { posted.push(payload); return { ts: `2300.${posted.length}` }; },
    postEphemeral: async () => {}, update: async () => {},
  } });
  assert.equal((await store.getChannelMeta(slug)).autoMode, true);
  for (const request of requests) {
    const cards = posted.length;
    const decision = await requestApproval(null, request as any) as Row;
    assert.equal(decision.allow === true, false, `${request.toolName}: not allowed without a click`);
    assert.equal(decision.pending, true, `${request.toolName}: saved and waiting`);
    assert.equal(posted.length, cards + 1, `${request.toolName}: a card was posted`);
    assert.equal(getApprovalRequest(decision.approvalId)?.status, "pending", `${request.toolName}: the saved request is undecided`);
  }
});
