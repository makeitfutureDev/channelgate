// The usage ledger's task kind of a Teams or Google Chat turn comes from the turn's own origin,
// so a second automated origin is not recorded as a meeting transcript.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { turnTaskKind } = await import("../src/platforms/conversation-turn.ts");
const { MEETING_TRANSCRIPT_ORIGIN } = await import("../src/platforms/msteams/meeting-transcripts.ts");

test("a typed turn is interactive; an automated turn is named after its origin", () => {
  assert.equal(turnTaskKind(null, "msteams"), "interactive");
  assert.equal(turnTaskKind(undefined, "googlechat"), "interactive");
  // Today's one automated origin keeps the ledger value it has always had.
  assert.equal(turnTaskKind({ origin: MEETING_TRANSCRIPT_ORIGIN }, "msteams"), "meeting-transcript");
  // Another automated origin gets its own name, on either chat system.
  assert.equal(turnTaskKind({ origin: "msteams_calendar_digest" }, "msteams"), "calendar-digest");
  assert.equal(turnTaskKind({ origin: "googlechat_space_event" }, "googlechat"), "space-event");
  assert.equal(turnTaskKind({ origin: "shared_event" }, "msteams"), "shared-event");
  assert.equal(turnTaskKind({ origin: "" }, "msteams"), "automated");
});
