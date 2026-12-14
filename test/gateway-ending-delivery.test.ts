// A turn that ends in the gateway's words after the engine streamed text (src/gateway/turn-ending.ts),
// on the shared delivery path Microsoft Teams and Google Chat take (src/platforms/conversation-turn.ts):
// the streamed text never reaches those surfaces (a delta only marks activity), so the ending is
// the reply alone, and it is what the durable outbox saves. Slack's live stream is covered in
// test/slack-progress.test.js. Live case HARNESS-REVOKED-MID-TURN-01 (Codex late leg).
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
// The JavaScript module's inferred parameter type omits `connector`, which it reads.
const { createIngest } = (await import("../src/platforms/ingest.js")) as any;
const { makeInbound } = await import("../src/platforms/inbound.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { getDb } = await import("../src/db/index.js");
const { notApprovedResult, revokedHarnessRefusal } = await import("../src/gateway/run-attempts/revoked-harness.ts");
const { budgetRefusal } = await import("../src/gateway/channel-budget.js");
const { endsInGatewayWords } = await import("../src/gateway/turn-ending.ts");

const quiet = { error() {}, warn() {} } as unknown as Console;
const STREAMED ="I'll list this folder's files, wait 60 seconds, then report the count.";

async function revokedMidTurn(): Promise<Record<string, unknown>> {
  const entry = await upsertChannelEntry("D_SHARED_ENDING", { name: "shared-ending", type: "im", isDM: true });
  await saveChannelMeta(entry.slug, { channelId: "D_SHARED_ENDING", name: entry.name, type: "im", isDM: true, approvedEngines: ["harness:claude"] });
  const err: any = Object.assign(new Error("401 Unauthorized"), { details: { providerError: true, providerKind: "authentication", engine: "codex", usageRecorded: true } });
  const refusal = await revokedHarnessRefusal(err, { engine: "codex", slug: entry.slug, fallbackMeta: {} });
  assert.ok(refusal);
  return { ...notApprovedResult(refusal, entry.slug), engineStarted: true };
}
const endings: [string, () => Promise<Record<string, unknown>>, RegExp][] = [
  ["harness revoked mid-turn", revokedMidTurn, /^This turn stopped part-way: Codex is not approved/],
  ["spending limit before a later attempt", async () => budgetRefusal({ notice: "This channel reached its monthly spending limit of $5.00." }, { engine: "codex", engineStarted: true }), /monthly spending limit/],
];

test("the gateway's own endings are recognised; an engine answer, a failure and nothing are not", () => {
  assert.equal(endsInGatewayWords({ content: "x", answerless: true }), true);
  assert.equal(endsInGatewayWords({ content: "x", engineRefused: true, channelEngineRefused: true }), true);
  assert.equal(endsInGatewayWords({ content: "x", budgetRefused: true }), true);
  assert.equal(endsInGatewayWords({ content: "x", licenseRefused: true }), true);
  assert.equal(endsInGatewayWords({ content: "x", accessRefused: true }), true);
  assert.equal(endsInGatewayWords({ content: "There are 4 files.", engine: "codex" }), false);
  assert.equal(endsInGatewayWords({ content: "x", engineError: true }), false);
  assert.equal(endsInGatewayWords(null), false);
});

const surfaces: [string, (id: string) => Record<string, unknown>][] = [
  ["msteams", (id) => ({ platform: "msteams", kind: "dm", conversationId: `a:${id}`, messageId: "request" })],
  ["googlechat", (id) => ({ platform: "googlechat", kind: "dm", conversationId: `spaces/${id}`, messageId: `spaces/${id}/messages/q` })],
];

for (const [platform, address] of surfaces) {
  for (const [label, makeResult, sentence] of endings) {
    test(`${platform}, ${label} after streamed text: the ending alone is posted`, async () => {
      const userId = `${platform}-ending-user`;
      await setUser(userId, { approved: true });
      const posted: any[] = []; const edited: any[] = [];
      const connector = {
        platform,
        post: async (body: any) => { posted.push(body); return { messageId: `m${posted.length}`, conversationId: body.conversationId, threadKey: body.threadKey }; },
        edit: async (body: any) => { edited.push(body); },
      };
      const result = await makeResult();
      await createIngest({ connector, log: quiet, run: async (args: any) => {
        args.onDelta?.(STREAMED);
        return result;
      } })(makeInbound({ ...address(`ending-${platform}-${label.replace(/\W+/g, "-")}`), userId, userName: "Developer", text: "list the files" }));
      const texts = [...posted.slice(1), ...edited].map((body) => String(body.text || ""));
      const reply = texts.find((text) => sentence.test(text));
      assert.ok(reply, `the ending was posted (${JSON.stringify(texts)})`);
      assert.ok(texts.every((text) => !text.includes("I'll list this folder")), "the streamed text is never posted on this surface");
    });
  }

  test(`${platform}: a refusal after streamed text is what the outbox saves`, async () => {
    const userId = `${platform}-saved-user`;
    await setUser(userId, { approved: true });
    let posts = 0;
    const connector = {
      platform,
      // The working line posts; every later write fails, so the answer stays saved for a retry.
      post: async (body: any) => { if (++posts > 1) throw new Error("offline"); return { messageId: "w1", conversationId: body.conversationId, threadKey: body.threadKey }; },
      edit: async () => { throw new Error("offline"); },
    };
    const result = await revokedMidTurn();
    await createIngest({ connector, log: quiet, run: async (args: any) => {
      args.onDelta?.(STREAMED);
      return result;
    } })(makeInbound({ ...address(`saved-${platform}`), userId, userName: "Developer", text: "list the files" })).catch(() => {});
    const rows = (getDb().prepare("SELECT payload FROM turn_answers WHERE platform=?").all(platform) as { payload: string }[])
      .map((row) => JSON.parse(row.payload)).filter((saved) => saved.authorId === userId);
    assert.equal(rows.length, 1, "one saved answer");
    assert.match(rows[0].text, /^This turn stopped part-way: Codex is not approved/);
    assert.doesNotMatch(rows[0].text, /I'll list this folder/);
  });
}
