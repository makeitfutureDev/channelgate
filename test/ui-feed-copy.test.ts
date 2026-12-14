// The Activity feed's chat-system copy from the dashboard release (ui/activity/feed/dialogs.ts,
// ui/activity/feed/rows.ts): Mark All Done promises ✅ only where a chat system declares a
// reaction mark, and a conversation link names its chat system once.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { completionMarkCopy } = await import("../ui/activity/feed/dialogs.ts");
const { conversationLinkText } = await import("../ui/activity/feed/rows.ts");

test("Mark All Done promises ✅ only on chat systems that declare a reaction mark", () => {
  const slack = { label: "Slack", completionMark: "reaction" }, teams = { label: "Microsoft Teams", completionMark: "none" };
  assert.equal(completionMarkCopy([slack, teams] as any), "Slack threads get ✅ on their main messages; Microsoft Teams completion is saved in Activity.");
  assert.equal(completionMarkCopy([teams] as any), "Microsoft Teams completion is saved in Activity.");
  assert.equal(completionMarkCopy([slack] as any), "Slack threads get ✅ on their main messages.");
  assert.equal(completionMarkCopy([]), "");
  // A mark that is not a reaction (none today, a future value tomorrow) never claims a ✅.
  assert.equal(completionMarkCopy([{ label: "Other chat", completionMark: "label" }] as any), "Other chat completion is saved in Activity.");
});

test("a conversation link names its chat system once", () => {
  // The server suffixes a Teams or Google Chat name with " · <label>": not repeated.
  assert.equal(conversationLinkText("Finance desk · Microsoft Teams", "Microsoft Teams", false).label, "Open Finance desk · Microsoft Teams");
  // A name that merely ends with the chat system's words still names it.
  assert.equal(conversationLinkText("Help with Microsoft Teams", "Microsoft Teams", false).label, "Open Help with Microsoft Teams in Microsoft Teams");
  assert.equal(conversationLinkText("general", "Slack", true).title, "Open general in Slack · Ctrl/⌘-click opens it in the browser");
  assert.equal(conversationLinkText("general", "", false).label, "Open general");
});

// CONV-SERVICE-ACTIVITY-01 (2026-12-14): the feed showed 1,000 of 1,028 open conversations with
// nothing saying so. When the server's list was cut (`beyond`), one line says how many of the
// filter's group are loaded of how many, and how to reach the rest; the server search's matches
// join the loaded rows.
test("the feed says when its list was cut, and the server search's matches join the loaded rows", async () => {
  const { countRows, cutText, withFound } = await import("../ui/activity/feed/filters.ts");
  const row = (i: number, extra: Record<string, unknown> = {}) => ({ channelId: "C1", threadTs: `${i}.1`, status: "idle", title: `T${i}`, channelName: "#c", hidden: false, dismissed: false, ...extra }) as any;
  const rows = Array.from({ length: 100 }, (_, i) => row(i));
  const counts = countRows(rows, { active: 1028, open: 1028, idle: 1028 });
  assert.equal(cutText(rows, counts, { open: 28, done: 0, hidden: 0 }, "active"),
    "Showing the newest 100 of 1,028 open conversations. Search looks through all of them; Load more shows older ones.");
  assert.equal(cutText(rows, counts, { open: 28, done: 0, hidden: 0 }, "open"), cutText(rows, counts, { open: 28 }, "idle"), "every open filter reads the open group");
  assert.equal(cutText(rows, counts, { open: 0, done: 0, hidden: 0 }, "active"), "", "nothing cut, nothing said");
  assert.equal(cutText(rows, counts, { open: 28 }, "done"), "", "the line is about the filter's own group");
  assert.equal(cutText(rows, counts, undefined, "active"), "");
  const found = withFound(rows, [row(5, { title: "newer copy" }), row(5000, { title: "Quarterly otter budget" })]);
  assert.equal(found.length, 101, "a loaded row is not doubled");
  assert.equal(found.find((r: any) => r.threadTs === "5.1")?.title, "T5", "the loaded row wins");
  assert.equal(found.at(-1)?.title, "Quarterly otter budget");
});
