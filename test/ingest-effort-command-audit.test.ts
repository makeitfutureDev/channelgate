// A typed "/effort high" on Microsoft Teams and Google Chat, through the real intake
// (platforms/ingest.js `createIngest`), writes exactly one `thread_setting_changed` event for the
// session it was typed in: the acting person, door "command", the setting that moved, from and
// to. The command registry's own tests call the registry directly; this holds that the shared
// intake of the two other chat systems really ends in that row, that typing the same value again
// writes none, that an unknown level writes none, and that no engine turn is started for it.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Row = Record<string, any>;
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser, getChannelEntry } = await load("../src/config/store.js");
const { saveSettings } = await load("../src/config/settings.js");
const { effortsForModel } = await load("../src/engines/registry.js");
const createIngest = (await load("../src/platforms/ingest.js")).createIngest as (options: Row) => (message: Row) => Promise<Row>;

saveSettings({ engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, defaultClaudeModel: "sonnet", memoryReviewEvery: 0, composioMode: "personal", engineFallback: false });
const rows = (channelId: string) => (getDb().prepare("SELECT author, slug, data FROM events WHERE event = 'thread_setting_changed' AND channel = ? ORDER BY id").all(channelId) as Row[])
  .map((row) => ({ author: row.author, slug: row.slug, ...JSON.parse(row.data || "{}") }));

for (const platform of ["msteams", "googlechat"]) {
  test(`${platform}: "/effort high" through the intake writes one thread_setting_changed row for that session, door "command"`, async () => {
    const levels = effortsForModel("claude", "sonnet") as string[];
    assert.ok(levels.includes("high") && levels.includes("low"), `efforts: ${levels.join(", ")}`);
    const name = `EFFORTAUDIT${platform.toUpperCase()}`;
    const rawConversationId = platform === "googlechat" ? `spaces/${name}` : `19:${name.toLowerCase()}@thread.tacv2`;
    const conversationId = platform === "googlechat" ? `gchat:${rawConversationId}` : `teams:${rawConversationId}`;
    const threadKey = platform === "googlechat" ? `${rawConversationId}/threads/work` : "1000";
    const userId = `effort-audit-${platform}`;
    await setUser(userId, { name: "Member", approved: true });
    const said: string[] = [];
    const runs: Row[] = [];
    const connector: Row = { platform, deliveryIdentity: `test:${name}`,
      async post({ text }: Row) { said.push(text); return { conversationId: rawConversationId, messageId: `m-${said.length}`, threadKey }; },
      async edit({ text }: Row) { said.push(text); } };
    const quiet = { error() {}, warn() {}, info() {}, log() {} };
    const ingest = createIngest({ connector, log: quiet, diagnoseRunError: () => null, queueMemoryReview: () => null,
      run: async (args: Row) => { runs.push(args); return { content: "an answer", engine: "claude" }; } });
    let count = 0;
    const send = (text: string) => ingest({ platform, rawConversationId, conversationId, threadKey, isDM: false, kind: "channel", conversationName: name,
      userId, userName: "Member", mentionsBot: true, trigger: "message", messageId: `${name}-${++count}`, text, attachments: [], mentions: [] });

    await send("/effort high");
    const slug = String((await getChannelEntry(conversationId))?.slug || "");
    const first = rows(conversationId);
    assert.equal(first.length, 1, JSON.stringify(first));
    assert.deepEqual([first[0].author, first[0].slug, first[0].door], [userId, slug, "command"]);
    assert.ok(first[0].thread, "the row names the session");
    assert.deepEqual(first[0].changed.map((change: Row) => [change.key, change.to]), [["runtime.effort", "high"]]);
    assert.equal(runs.length, 0, "a command starts no engine turn");
    assert.ok(said.length >= 1, "the person is answered");

    // The same value again moves nothing; an unknown level is refused: neither writes a row.
    await send("/effort high");
    await send("/effort no-such-level");
    assert.equal(rows(conversationId).length, 1);

    // Another value: one more row, from the value the first row set.
    await send("/effort low");
    const second = rows(conversationId);
    assert.equal(second.length, 2);
    assert.deepEqual(second[1].changed.map((change: Row) => [change.key, change.from, change.to]), [["runtime.effort", "high", "low"]]);
    assert.equal(second[1].thread, first[0].thread, "the same session");
    assert.equal(runs.length, 0);
  });
}
