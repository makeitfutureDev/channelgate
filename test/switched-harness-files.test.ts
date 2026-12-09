// A file an earlier message of a Slack thread saved is named to a session that is new to the
// harness answering: after a `claude` / `codex` directive switches the thread, the new harness's
// prompt carries the file's EXISTING path once (no second download), and a follow-up on the same
// harness, which resumes the session that was told, does not repeat it. Both directions, the
// file on the thread root and on a middle message.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
const runtime = await useFakeRuntime();
process.env.PATH = `${fileURLToPath(new URL("./fixtures", import.meta.url))}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.PROGRESS_VIEW = "shimmer";
const { saveSettings } = await import("../src/config/settings.js");
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { getThreadEngine } = await import("../src/gateway/thread-engine.js");
const { effectiveWorkDir } = await import("../src/gateway/folders.js");
const { processMessageEvent } = await import("../src/slack/message-pipeline.js");
const { attachmentPath, uploadsSubFor } = await import("../src/slack/download.js");
const { classifyCarriedRootFiles, savedThreadFiles } = await import("../src/slack/turn/attachments.ts");
const { earlierAttachmentNote, attachmentNote } = await import("../src/gateway/attachment-note.ts");

const USER = "U_SWITCHFILES";
const BOT = "B_SWITCHFILES";
let sequence = 0;

type SlackMessage = { ts: string; user?: string; bot_id?: string; text?: string; files?: object[] };
type Spawn = { cmd: string; args: string[] };

function slackClient(thread: SlackMessage[]) {
  const posted: { text?: string }[] = [];
  const ok = async () => ({ ok: true });
  return {
    posted, apiCall: ok,
    chat: { postMessage: async (message: { text?: string }) => { posted.push(message); return { ok: true, ts: `bot.${posted.length}` }; }, update: ok },
    users: { info: async () => ({ user: { real_name: "Switch tester" } }), list: async () => ({ members: [] }) },
    conversations: { history: async () => ({ messages: [] }), replies: async () => ({ messages: thread }) },
  };
}

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

async function setupThread(firstHarness: string) {
  saveSettings({ engine: firstHarness, engineEnabled: { claude: true, codex: true }, memoryReviewEvery: 0 });
  await setUser(USER, { name: "Switch tester", approved: true });
  const channel = `D_SWITCHFILES_${++sequence}`, root = `200.${sequence}`;
  const entry = await upsertChannelEntry(channel, { name: `switch-files-${sequence}`, type: "im", isDM: true });
  await saveChannelMeta(entry.slug, { channelId: channel, name: entry.name, isDM: true, type: "im", template: "custom", engine: firstHarness });
  return { channel, root, entry, meta: await getChannelMeta(entry.slug) };
}

// The file as an earlier turn saved it: uploads/<thread>/<file id>-<name>, real bytes.
function saveEarlierFile(slug: string, meta: object, root: string, file: { id: string; name: string }) {
  const dir = effectiveWorkDir(slug, meta);
  const sub = uploadsSubFor(root);
  mkdirSync(path.join(dir, "uploads", sub), { recursive: true });
  const saved = attachmentPath(dir, sub, file);
  writeFileSync(saved, "earlier-file-sentinel");
  return saved;
}

async function send(channel: string, root: string, text: string, thread: SlackMessage[], harness: string) {
  // Later than every message already in the thread, whatever the clock says: a timestamp built
  // from the time of day sorted BEFORE the thread's earlier messages about one run in nine, and
  // the file those messages carry was then not an earlier file.
  const event = { type: "message", channel, channel_type: "im", user: USER, text, ts: `${Number(root.split(".")[0]) + ++sequence}.000001`, thread_ts: root, files: [] };
  const client = slackClient([...thread, { ts: event.ts, user: USER, text }]);
  const before = runtime.calls.spawn.length;
  await processMessageEvent(event, client, { botUserId: BOT });
  const spawns = (runtime.calls.spawn.slice(before) as Spawn[]).filter((call) => call.cmd.endsWith(harness));
  assert.equal(spawns.length, 1, `one ${harness} spawn: ${JSON.stringify(client.posted)}`);
  thread.push({ ts: event.ts, user: USER, text }, { ts: `${event.ts}9`, user: BOT, bot_id: BOT, text: "Answered." });
  return spawns[0].args.join("\n");
}

for (const [first, second] of [["codex", "claude"], ["claude", "codex"]]) {
  test(`root file on disk: pinned ${first} → ${second} directive names its existing path once; a same-harness follow-up does not repeat it`, async () => {
    const { channel, root, entry, meta } = await setupThread(first);
    const file = { id: `FROOT${sequence}`, name: "brief.txt", mimetype: "text/plain", url_private_download: "data:text/plain,should-not-download-again" };
    const saved = saveEarlierFile(entry.slug, meta, root, file);
    const thread: SlackMessage[] = [
      { ts: root, user: USER, text: "Review this file", files: [file] },
      { ts: `${root}1`, user: BOT, bot_id: BOT, text: "Reviewed." },
    ];
    // The thread on its first harness, as the root turn left it (the session saw the file then).
    await send(channel, root, `${first}: keep going`, thread, first);
    assert.equal(await getThreadEngine(entry.slug, root), first);
    const resumed = await send(channel, root, "and one more thing", thread, first);
    assert.equal(count(resumed, saved), 0, "a resumed session is not told again");
    const switched = await send(channel, root, `${second}: summarize the file`, thread, second);
    assert.equal(await getThreadEngine(entry.slug, root), second);
    assert.equal(count(switched, saved), 1, `the switched harness gets the existing path once:\n${switched}`);
    assert.match(switched, /this session has not seen them yet/);
    // Still only the one copy: nothing was downloaded beside it.
    assert.deepEqual(readdirSync(path.dirname(saved)).filter((name) => !name.startsWith(".")), [path.basename(saved)]);
    const followUp = await send(channel, root, "thanks, and the second paragraph?", thread, second);
    assert.equal(count(followUp, saved), 0, "the same harness's follow-up resumes and is not told again");
  });
}

test("a middle message's file already on disk is named to the switched harness", async () => {
  const { channel, root, entry, meta } = await setupThread("claude");
  const file = { id: `FMID${sequence}`, name: "numbers.csv", mimetype: "text/csv", url_private_download: "data:text/csv,should-not-download" };
  const saved = saveEarlierFile(entry.slug, meta, root, file);
  const thread: SlackMessage[] = [
    { ts: root, user: USER, text: "Kickoff notes" },
    { ts: `${root}1`, user: USER, text: "here are the numbers", files: [file] },
    { ts: `${root}2`, user: BOT, bot_id: BOT, text: "Got them." },
  ];
  await send(channel, root, "claude: start", thread, "claude");
  const resumed = await send(channel, root, "next step", thread, "claude");
  assert.equal(count(resumed, saved), 0);
  const switched = await send(channel, root, "codex: total the numbers", thread, "codex");
  assert.equal(count(switched, saved), 1, switched);
});

test("a carried root file is split: missing bytes are retried as before, bytes on disk become an earlier file", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "cg-switch-files-"));
  const sub = uploadsSubFor("300.1");
  mkdirSync(path.join(root, "uploads", sub), { recursive: true });
  const present = { id: "FPRESENT", name: "here.png", mimetype: "image/png", carriedFrom: "root" };
  const missing = { id: "FMISSING", name: "failed.pdf", carriedFrom: "root" };
  writeFileSync(attachmentPath(root, sub, present), "png");
  const split = await classifyCarriedRootFiles([present, missing], { root, sub });
  assert.deepEqual(split.wantedFiles.map((f) => f.id), ["FMISSING"], "a file whose earlier download failed is still retried");
  assert.deepEqual(split.onDisk.map((f) => f.id), ["FPRESENT"]);
  const earlier = await savedThreadFiles(split.onDisk, { root, sub });
  assert.deepEqual(earlier, [{ path: attachmentPath(root, sub, present), mimetype: "image/png", name: "here.png" }]);
  // Audio never becomes an engine attachment, so never an earlier file either.
  writeFileSync(attachmentPath(root, sub, { id: "FAUDIO", name: "clip.m4a" }), "aac");
  assert.deepEqual(await savedThreadFiles([{ id: "FAUDIO", name: "clip.m4a", mimetype: "audio/mp4" }], { root, sub }), []);
});

test("the earlier-file note lists each path once with the shared wording, and is empty without files", () => {
  assert.equal(earlierAttachmentNote([]), "");
  assert.equal(earlierAttachmentNote(null), "");
  const note = earlierAttachmentNote([{ path: "/w/uploads/1/F1-a.mp4", mimetype: "video/mp4" }, { path: "/w/uploads/1/F1-a.mp4" }]);
  assert.equal(count(note, "/w/uploads/1/F1-a.mp4"), 1);
  assert.match(note, /Earlier in this thread, 1 file\(s\) were attached/);
  assert.match(note, /analyze_video\.py/, "the same video hint as a new attachment");
  assert.ok(note.endsWith("]\n\n"));
  // The note for a file that arrived with this turn is unchanged.
  assert.match(attachmentNote([{ path: "/w/x.txt" }]), /^\n\n\[The user attached 1 file\(s\), saved locally/);
});
