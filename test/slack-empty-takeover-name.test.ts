// EMPTY-RESULT-02, Slack's leg of the naming (Microsoft Teams and Google Chat:
// test/empty-result-harness-name.test.ts). A turn that started on one harness and came back EMPTY
// from the other after a takeover is a failed run that names the harness that actually answered —
// the result's `engine` — never the one the turn started on (`fallbackFrom`).
//
// Slack's pipeline calls run.js `runMessage` directly, with no seam for a scripted run, so this
// file swaps that one import (and nothing else) for the result run.js hands back after a takeover.
// Everything around it is the real Slack intake, queue, run preparation, shared lifecycle and reply
// surface over a recording client. The same path end to end through the real attempt loop is
// test/run-failover-paths.test.ts ("… takes over and comes back empty").
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as nodeModule from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

type Row = Record<string, any>;
const RUN_IMPORT = 'import { runMessage } from "../gateway/run.js";';
let swapped = false;
(nodeModule as any).registerHooks({
  load(url: string, context: unknown, nextLoad: (url: string, context: unknown) => { source?: unknown }) {
    const result = nextLoad(url, context);
    if (!url.endsWith("/src/slack/message-pipeline.js")) return result;
    const source = String(result.source);
    if (!source.includes(RUN_IMPORT)) throw new Error("message-pipeline.js no longer imports runMessage this way: update this test's seam");
    swapped = true;
    return { ...result, source: source.replace(RUN_IMPORT, "const runMessage = (...args) => globalThis.__cgSlackEmptyTakeoverRun(...args);") };
  },
});

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
await useFakeRuntime();
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";

const { setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { getDb } = await import("../src/db/index.js");
const slackPipeline = await import("../src/slack/message-pipeline.js");
const processMessageEvent = slackPipeline.processMessageEvent as (event: Row, client: Row, options: Row) => Promise<unknown>;

saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal", engineFallback: true, engineFallbackMode: "auto", engineEnabled: { claude: true, codex: true } });
const REST = " returned an empty result — 0 tokens, no output; the thread's session may be in a bad state. Try again, or `/clear` to start fresh.";
const NAME: Record<string, string> = { claude: "Claude", codex: "Codex" };

function fakeSlack(user: string) {
  const said: string[] = [];
  let seq = 0;
  const client: Row = {
    said,
    chat: {
      postMessage: async (message: Row) => { said.push(String(message.text ?? "")); return { ok: true, ts: `bot.${++seq}` }; },
      update: async (message: Row) => { said.push(String(message.text ?? "")); return { ok: true }; },
      delete: async () => ({ ok: true }),
      postEphemeral: async (message: Row) => { said.push(String(message.text ?? "")); return { ok: true }; },
    },
    reactions: { add: async () => ({ ok: true }), remove: async () => ({ ok: true }) },
    users: {
      info: async ({ user: id }: Row) => ({ user: { id, real_name: "Empty Takeover" } }),
      list: async () => ({ members: [{ id: user, real_name: "Empty Takeover" }], response_metadata: {} }),
    },
    conversations: {
      history: async () => ({ messages: [] }),
      replies: async () => ({ messages: [], response_metadata: {} }),
      info: async ({ channel }: Row) => ({ channel: { id: channel } }),
      members: async () => ({ members: [user], response_metadata: {} }),
    },
    files: { info: async () => ({ file: {} }) },
    apiCall: async () => ({ ok: true }),
    chatStream: () => {
      let streamed = "";
      return { ts: `stream.${++seq}`,
        append: async ({ markdown_text = "" }: Row) => { streamed += markdown_text; },
        stop: async ({ markdown_text = "" }: Row = {}) => { said.push(streamed + markdown_text); return { ok: true }; } };
    },
  };
  return client;
}

for (const [from, to] of [["codex", "claude"], ["claude", "codex"]]) {
  test(`Slack: a turn that started on ${NAME[from]} and came back empty from ${NAME[to]} after a takeover is a failed run naming ${NAME[to]}`, async () => {
    const user = `U_EMPTYTAKE_${to.toUpperCase()}`;
    const channel = `D_EMPTYTAKE_${to.toUpperCase()}`;
    await setUser(user, { name: "Empty Takeover", approved: true });
    let runs = 0;
    // What run.js returns after a cross-harness takeover whose taker produced nothing.
    (globalThis as Row).__cgSlackEmptyTakeoverRun = async () => {
      runs += 1;
      return { content: "", engine: to, fallbackFrom: from, fellBack: true, usage: { input_tokens: 0, output_tokens: 0 } };
    };
    const client = fakeSlack(user);
    await processMessageEvent({ type: "message", channel, channel_type: "im", user, text: "summarize the thread", ts: "200.1" }, client, { botUserId: "U_BOT", teamId: "T_EMPTYTAKE" });
    assert.ok(swapped, "the run seam was installed before the pipeline loaded");
    assert.equal(runs, 1, "one run, no automatic retry");
    const told = (client.said as string[]).filter((text) => text.includes(REST));
    assert.equal(told.length, 1, `the person is told once: ${JSON.stringify(client.said)}`);
    assert.ok(told[0].includes(`${NAME[to]}${REST}`), `names ${NAME[to]}, the harness that answered: ${told[0]}`);
    assert.equal((client.said as string[]).some((text) => text.includes(`${NAME[from]} returned an empty result`)), false, "never the harness the turn started on");
    const events = (getDb().prepare("SELECT event, data FROM events WHERE channel = ? ORDER BY id").all(channel) as Row[]);
    const runEvents = events.map((row) => row.event).filter((event) => event.startsWith("run_"));
    assert.deepEqual(runEvents, ["run_start", "run_error"], "audited as a failed run, never a delivered one");
    const error = events.find((row) => row.event === "run_error");
    assert.equal(JSON.parse(error?.data || "{}").error, `${NAME[to]}${REST}`);
  });
}
