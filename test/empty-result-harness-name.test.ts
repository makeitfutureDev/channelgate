// The empty-result sentence names the HARNESS that produced the result, whatever license of it
// ran: "Claude returned an empty result …" or "Codex returned an empty result …". The existing
// tests cover the two built-in ids and the sign-in license ids. This holds it for every engine id
// the registry ships (the Qwen providers run on Claude Code) and for one id of every license kind
// read from the kind table, so a kind added later is covered without an edit here; and, on
// Microsoft Teams and Google Chat, for the takeover the other way round: the turn started on
// Codex, Claude took over and returned nothing, and the person is told Claude did.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Row = Record<string, any>;
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser } = await load("../src/config/store.js");
const { saveSettings } = await load("../src/config/settings.js");
const { emptyResultText } = await import("../src/gateway/turn-lifecycle.ts");
const { ENGINE_IDS, harnessOf } = await load("../src/engines/registry.js");
const { LICENSE_KINDS } = await load("../src/engines/license-state.js");
const createIngest = (await load("../src/platforms/ingest.js")).createIngest as (options: Row) => (message: Row) => Promise<Row>;

saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, engineFallbackMode: "auto" });
const REST = " returned an empty result — 0 tokens, no output; the thread's session may be in a bad state. Try again, or `/clear` to start fresh.";
const NAME: Record<string, string> = { claude: "Claude", codex: "Codex", agy: "Antigravity" };

test("every engine id this build ships names its harness, Qwen included", () => {
  assert.ok((ENGINE_IDS as string[]).includes("qwen"), "the registry ships Qwen");
  for (const id of ENGINE_IDS as string[]) {
    const harness = harnessOf(id) as string;
    assert.ok(NAME[harness], `${id} runs on a known harness (${harness})`);
    assert.equal(emptyResultText(id), `${NAME[harness]}${REST}`, id);
  }
  assert.equal(emptyResultText("qwen"), `Claude${REST}`, "a Qwen provider is a Claude Code run");
});

test("one id of every license kind names its harness: sign-ins and provider kinds alike", () => {
  const kinds = Object.values(LICENSE_KINDS) as { id: string; harness: string; prefix: string; provider?: string }[];
  assert.ok(kinds.some((kind) => kind.provider && kind.harness === "claude") && kinds.some((kind) => kind.provider && kind.harness === "codex"), "both harnesses have provider kinds");
  for (const kind of kinds) {
    assert.equal(emptyResultText(`${kind.prefix}0a1b2c3d`), `${NAME[kind.harness]}${REST}`, kind.id);
  }
  for (const id of ["claude-api-0a1b2c3d", "claude-aws-0a1b2c3d", "codex-aws-0a1b2c3d", "codex-azure-0a1b2c3d"]) {
    assert.match(emptyResultText(id), id.startsWith("claude") ? /^Claude returned/ : /^Codex returned/, id);
  }
  // An id that only looks like a license, and a harness this build no longer ships, name nobody.
  for (const unknown of ["claude-api-nothex", "opencode"]) assert.equal(emptyResultText(unknown), `The harness${REST}`, unknown);
});

for (const platform of ["msteams", "googlechat"]) {
  test(`${platform}: a turn that started on Codex and came back empty from Claude after a takeover is a failed run naming Claude`, async () => {
    const name = `EMPTYTAKEOVER${platform.toUpperCase()}`;
    const rawConversationId = platform === "googlechat" ? `spaces/${name}` : `19:${name.toLowerCase()}@thread.tacv2`;
    const conversationId = platform === "googlechat" ? `gchat:${rawConversationId}` : `teams:${rawConversationId}`;
    const threadKey = platform === "googlechat" ? `${rawConversationId}/threads/work` : "1000";
    await setUser(`empty-${platform}`, { approved: true });
    const said: string[] = [];
    const reviews: Row[] = [];
    const connector: Row = { platform, deliveryIdentity: `test:${name}`,
      async post({ text }: Row) { said.push(text); return { conversationId: rawConversationId, messageId: `m-${said.length}`, threadKey }; },
      async edit({ text }: Row) { said.push(text); } };
    const quiet = { error() {}, warn() {}, info() {}, log() {} };
    const ingest = createIngest({ connector, log: quiet, diagnoseRunError: () => null, queueMemoryReview: (args: Row) => { reviews.push(args); return null; },
      // What run.js returns after a cross-harness takeover: `engine` is the harness that answered.
      run: async () => ({ content: "", engine: "claude", fallbackFrom: "codex", usage: { input_tokens: 0, output_tokens: 0 } }) });
    const outcome = await ingest({ platform, rawConversationId, conversationId, threadKey, isDM: false, kind: "channel", conversationName: name,
      userId: `empty-${platform}`, userName: "Empty", mentionsBot: true, trigger: "message", messageId: `${name}-1`, text: "summarize the thread", attachments: [], mentions: [] });
    assert.equal(outcome.error?.message, `Claude${REST}`);
    assert.equal(said.at(-1), `⚠️ Claude${REST}`, "the person is told, in the thread");
    assert.equal(said.some((text) => /Codex returned/.test(text)), false, "never the harness the turn started on");
    assert.equal(reviews.length, 0, "no post-delivery hook ran");
    const events = (getDb().prepare("SELECT event FROM events WHERE channel = ? ORDER BY id").all(conversationId) as Row[]).map((row) => row.event);
    assert.deepEqual(events.filter((event) => event.startsWith("run_")), ["run_start", "run_error"]);
  });
}
