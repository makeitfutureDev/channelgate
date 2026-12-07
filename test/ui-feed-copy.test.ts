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
