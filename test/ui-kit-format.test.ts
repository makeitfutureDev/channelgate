// The dashboard kit's pure helpers (ui/kit/format.ts, ui/kit/platform-copy.ts): the clocks match
// the server-rendered Activity pages, and chat-system copy is built only from the labels and
// capability facts the server declares, never from an id.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
import type { ActivityShellBoot as ServerShellBoot } from "../src/web/activity-boot.ts";
import type { AdminUiRelease as ServerAdminRelease } from "../src/web/admin-assets.ts";
import type { ActivityPlatformFacts, ActivityShellBoot, AdminUiRelease } from "../ui/contracts/boot.ts";

ensureTestEnv();
const format = await import("../ui/kit/format.ts");
const copy = await import("../ui/kit/platform-copy.ts");

// The page contract matches what the server sends: `npm run check:types` fails here when a server
// change would hand a page something it misreads.
export const serverBootIsContract = (boot: ServerShellBoot): ActivityShellBoot => boot;
export const serverAdminIsContract = (block: ServerAdminRelease): AdminUiRelease => block;

test("clocks and ages read like the server's own Activity pages", () => {
  assert.equal(format.formatDuration(0), "0s");
  assert.equal(format.formatDuration(42_900), "42s");
  assert.equal(format.formatDuration(4 * 60_000 + 12_000), "4m 12s");
  assert.equal(format.formatDuration(3 * 3_600_000 + 5 * 60_000), "3h 05m");
  assert.equal(format.formatDuration(52 * 3_600_000), "2d 4h");
  assert.equal(format.formatDuration(-5), "0s");
  assert.equal(format.formatDuration(Number.NaN), "0s");
  const now = Date.UTC(2026, 11, 6, 12);
  assert.equal(format.formatAgo(now - 30_000, now), "now");
  assert.equal(format.formatAgo(now - 5 * 60_000, now), "5m");
  assert.equal(format.formatAgo(now - 8 * 3_600_000, now), "8h");
  assert.equal(format.formatAgo(now - 6 * 86_400_000, now), "6d");
  assert.equal(format.formatAgo(now - 20 * 86_400_000, now, "en-US"), format.formatShortDate(now - 20 * 86_400_000, "en-US"));
  assert.match(format.formatShortDate(Date.UTC(2026, 11, 6, 12), "en-US"), /^Dec \d+$/);
  assert.match(format.formatDate(Date.UTC(2026, 11, 6, 12), "en-US"), /^Dec \d+, 2026$/);
  assert.match(format.formatDateTime(Date.UTC(2026, 11, 6, 12), "en-US"), /^Dec \d+, \d+:\d\d\s?[AP]M$/);
});

test("counts, money, plurals and lists", () => {
  assert.equal(format.formatCount(12345.6, "en-US"), "12,346");
  assert.equal(format.formatCount(Number.NaN, "en-US"), "0");
  assert.equal(format.formatCompact(950, "en-US"), "950");
  assert.equal(format.formatCompact(12_345, "en-US"), "12.3K");
  assert.equal(format.formatUsd(1.5, "en-US"), "$1.50");
  assert.equal(format.formatUsd(0, "en-US"), "$0.00");
  assert.equal(format.formatUsd(0.0042, "en-US"), "$0.0042", "a cost below one cent does not read as zero");
  assert.equal(format.plural(1, "thread"), "1 thread");
  assert.equal(format.plural(2, "thread"), "2 threads");
  assert.equal(format.plural(0, "reply", "replies"), "0 replies");
  assert.equal(format.joinList([]), "");
  assert.equal(format.joinList(["A"]), "A");
  assert.equal(format.joinList(["A", "B"]), "A and B");
  assert.equal(format.joinList(["A", "B", "C"]), "A, B and C");
  assert.equal(format.joinList(["A", " ", "A", "B"], "or"), "A or B", "empty and repeated items are dropped");
});

const facts = (id: string, label: string, over: Partial<ActivityPlatformFacts> = {}): ActivityPlatformFacts => ({
  id, label, conversationLinks: "none", voiceClipAutoStart: false, nativePersonalSettings: false, completionMark: "none", ...over,
});

test("labelsWith joins the declared labels of the chat systems whose fact holds, never their ids", () => {
  // Labels deliberately unlike the ids: a phrase built from ids would show "alpha" or "beta".
  const platforms = [
    facts("alpha", "Workspace One", { voiceClipAutoStart: true, conversationLinks: "app-and-web", completionMark: "reaction", nativePersonalSettings: true }),
    facts("beta", "Team Rooms", { conversationLinks: "web" }),
    facts("gamma", "Spaces", { voiceClipAutoStart: true, conversationLinks: "web" }),
  ];
  assert.equal(copy.labelsWith(platforms, "voiceClipAutoStart"), "Workspace One and Spaces");
  assert.equal(copy.labelsWith(platforms, "conversationLinks"), "Workspace One, Team Rooms and Spaces");
  assert.equal(copy.labelsWith(platforms, "completionMark"), "Workspace One", "a valued fact holds unless it is none");
  assert.equal(copy.labelsWith(platforms, "nativePersonalSettings"), "Workspace One");
  for (const fact of ["voiceClipAutoStart", "conversationLinks", "completionMark", "nativePersonalSettings"] as const) {
    assert.doesNotMatch(copy.labelsWith(platforms, fact), /alpha|beta|gamma/, `${fact}: no id`);
  }
  // A chat system without a label is never named, even when its fact holds.
  assert.equal(copy.labelsWith([facts("alpha", "", { voiceClipAutoStart: true }), facts("beta", "Team Rooms", { voiceClipAutoStart: true })], "voiceClipAutoStart"), "Team Rooms");
  // Nobody declares it: nothing to say.
  assert.equal(copy.labelsWith([facts("beta", "Team Rooms")], "voiceClipAutoStart"), "");
  assert.equal(copy.labelsWith([], "voiceClipAutoStart"), "");
});

test("platformCopy binds one person's facts", () => {
  const person = copy.platformCopy([facts("alpha", "Workspace One", { completionMark: "reaction" }), facts("beta", "Team Rooms")]);
  assert.equal(person.labelsWith("completionMark"), "Workspace One");
  assert.equal(person.any("completionMark"), true);
  assert.equal(person.all("completionMark"), false);
  assert.equal(person.any("voiceClipAutoStart"), false);
  assert.equal(person.allLabels(), "Workspace One and Team Rooms");
  assert.equal(person.labelFor("beta"), "Team Rooms");
  assert.equal(person.labelFor("delta"), "chat", "an account the person does not have reads neutrally");
  const nobody = copy.platformCopy([]);
  assert.equal(nobody.all("voiceClipAutoStart"), false, "no chat system declares anything");
  assert.equal(nobody.allLabels(), "");
});
