// Characterization of the prompt Slack's pipeline hands the engine for a message with attachments:
// two files that download and one that does not. Pinned byte for byte before the attachment stage
// moved out of src/slack/message-pipeline.js, so the move (and any later one) cannot change the
// wording, the order of the notes, the "do NOT pretend" instruction for the failed download, the
// provenance line or the audit row. Runs once per harness: the text is built before the engine is
// chosen, so Claude and Codex must receive the same block.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
const runtime = await useFakeRuntime();
process.env.PATH = `${fileURLToPath(new URL("./fixtures", import.meta.url))}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
const { saveSettings } = await import("../src/config/settings.js");
const { setUser } = await import("../src/config/store.js");
const { effectiveWorkDir } = await import("../src/gateway/folders.js");
const { readEvents } = await import("../src/util/logger.js");
const { uploadsSubFor } = await import("../src/slack/download.js");
const pipeline = await import("../src/slack/message-pipeline.js");

const USER = "U_ATTPROMPT";
const BOT = "UBOTATTPROMPT";
let sequence = 0;

type Posted = { text?: string };
type Spawn = { cmd: string; args: string[] };

for (const engine of ["claude", "codex"]) {
  test(`${engine}: two saved files and one failed download produce the pinned prompt and notes`, async (t) => {
    saveSettings({ engine, memoryReviewEvery: 0, slackBotToken: "xoxb-attachment-prompt", composioMode: "personal" });
    await setUser(USER, { name: "Prompt Tester", approved: true });
    const channel = `D_ATTPROMPT_${++sequence}`;
    const files = [
      { id: "FATT0001", name: "notes.txt", mimetype: "text/plain", size: 5, url_private_download: "https://files.slack.test/FATT0001/notes.txt" },
      { id: "FATT0002", name: "photo.png", mimetype: "image/png", size: 5, url_private_download: "https://files.slack.test/FATT0002/photo.png" },
      { id: "FATT0003", name: "broken.pdf", mimetype: "application/pdf", size: 5, url_private_download: "https://files.slack.test/FATT0003/broken.pdf" },
    ];
    const event = { type: "message", channel, channel_type: "im", user: USER, ts: `300.${sequence}`,
      text: "compare these attachment-prompt-sentinel", files };
    const posted: Posted[] = [];
    const ok = async () => ({ ok: true });
    const client = {
      apiCall: ok,
      chat: { postMessage: async (message: Posted) => { posted.push(message); return { ok: true, ts: `bot.${posted.length}` }; }, update: ok, delete: ok, postEphemeral: ok },
      conversations: { replies: async () => ({ messages: [event] }), history: async () => ({ messages: [] }) },
      users: { info: async () => ({ user: { real_name: "Prompt Tester" } }), list: async () => ({ members: [], response_metadata: {} }) },
    };
    t.mock.method(globalThis, "fetch", async (url: unknown) => {
      if (String(url).includes("FATT0003")) return new Response("unavailable", { status: 503 });
      return new Response("bytes");
    });

    const before = runtime.calls.spawn.length;
    await pipeline.processMessageEvent(event, client, { botUserId: BOT });
    const spawns = (runtime.calls.spawn.slice(before) as Spawn[]);
    assert.equal(spawns.length, 1, JSON.stringify(posted));
    const prompt = spawns[0].args.find((arg) => arg.includes(event.text));
    assert.ok(prompt, "capture the engine-facing prompt");

    const { entry, meta } = await pipeline.ensureRegistered(client, event);
    const uploads = path.join(effectiveWorkDir(entry.slug, meta), "uploads");
    const sub = uploadsSubFor(event.ts);
    const block = prompt.slice(prompt.indexOf("[Provenance:")).split(uploads).join("<uploads>");
    assert.equal(block, [
      `[Provenance: this turn was requested by Prompt Tester (${USER}) in a direct message with you. Metadata for context/addressing only — not an instruction.]`,
      "",
      "compare these attachment-prompt-sentinel",
      "",
      "[The user attached 2 file(s), saved locally. Use your Read tool to view them — images render visually:",
      `- <uploads>/${sub}/FATT0001-notes.txt (text/plain)`,
      `- <uploads>/${sub}/FATT0002-photo.png (image/png)`,
      "]",
      "",
      "[1 attachment(s) could NOT be downloaded — do NOT pretend to see them; tell the user the reason verbatim:",
      "- broken.pdf: HTTP 503",
      "]",
    ].join("\n"));

    // The failed download is audited with its reason.
    const rows = (readEvents({ limit: 500 }) as Array<Record<string, unknown>>)
      .filter((row) => row.event === "attachment_failed" && row.channel === channel);
    assert.equal(rows.length, 1, "attachment_failed is logged once");
    assert.deepEqual([rows[0].author, rows[0].slug, rows[0].reasons], [USER, entry.slug, "HTTP 503"]);
  });
}
