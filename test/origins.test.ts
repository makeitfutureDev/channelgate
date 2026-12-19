// The one origin table (src/gateway/origins.ts): its readers, and the lists that must stay
// inside it — every registered chat system has a foreground origin, and every origin the product
// license exempts (src/ee/limits.js keeps that list itself) is a real origin.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const origins = await import("../src/gateway/origins.ts");
const { PLATFORM_IDS } = await import("../src/platforms/registry.js");
const { EXEMPT_ORIGINS } = await import("../src/ee/limits.js");
const { MEETING_TRANSCRIPT_ORIGIN } = await import("../src/platforms/msteams/meeting-transcripts.ts");

test("every row declares every fact, and the table cannot be edited at run time", () => {
  const facts = ["principalKind", "interactive", "escalatable", "foregroundOf", "automated", "delegated", "runTaskKind", "personMessage", "departmentReads", "readsOnly", "startedBy"];
  for (const origin of origins.RUN_ORIGINS) {
    assert.deepEqual(Object.keys(origins.ORIGIN_TABLE[origin]).sort(), [...facts].sort(), origin);
    assert.ok(Object.isFrozen(origins.ORIGIN_TABLE[origin]), origin);
  }
  assert.ok(Object.isFrozen(origins.ORIGIN_TABLE));
  for (const list of [origins.RUN_ORIGINS, origins.INTERACTIVE_ORIGINS, origins.ESCALATABLE_ORIGINS, origins.AUTOMATED_ORIGINS, origins.DELEGATED_ORIGINS, origins.FOREGROUND_ORIGINS, origins.PERSON_MESSAGE_ORIGINS]) {
    assert.ok(Object.isFrozen(list));
  }
});

test("the readers answer from the table and fail closed on anything that is not an origin", () => {
  assert.equal(origins.isRunOrigin("schedule"), true);
  for (const bad of ["", "constructor", "toString", "__proto__", "SCHEDULE", "loop_tick", undefined, null, 7, {}]) {
    assert.equal(origins.isRunOrigin(bad), false, String(bad));
    assert.equal(origins.originFacts(bad), null);
    assert.equal(origins.isInteractiveOrigin(bad), false);
    assert.equal(origins.isEscalatableOrigin(bad), false);
    assert.equal(origins.isAutomatedOrigin(bad), false);
    assert.equal(origins.isDelegatedOrigin(bad), false);
    assert.equal(origins.isPersonMessageOrigin(bad), false);
  }
  for (const origin of origins.RUN_ORIGINS) {
    assert.equal(origins.isInteractiveOrigin(origin), origins.INTERACTIVE_ORIGINS.includes(origin as never), origin);
    assert.equal(origins.isEscalatableOrigin(origin), origins.ESCALATABLE_ORIGINS.includes(origin as never), origin);
    assert.equal(origins.isAutomatedOrigin(origin), origins.AUTOMATED_ORIGINS.includes(origin as never), origin);
    assert.equal(origins.isDelegatedOrigin(origin), origins.DELEGATED_ORIGINS.includes(origin as never), origin);
  }
  // An escalatable origin is always an interactive one, and never an automated or delegated one.
  for (const origin of origins.ESCALATABLE_ORIGINS) {
    const facts = origins.ORIGIN_TABLE[origin];
    assert.ok(facts.interactive && !facts.automated && !facts.delegated && facts.principalKind === "user", origin);
  }
  assert.equal(MEETING_TRANSCRIPT_ORIGIN, "msteams_meeting_transcript");
  assert.equal(origins.isAutomatedOrigin(MEETING_TRANSCRIPT_ORIGIN), true);
});

test("the orchestrator's usage task kind per origin is what its inline rule produced", () => {
  const inline = (origin: string) => origin === "schedule" ? "scheduled" : origin === "background_agent" ? "background-agent" : origin === "agent_message" ? "agent-message" : "interactive";
  for (const origin of [...origins.RUN_ORIGINS, "", "loop_tick", "constructor"]) assert.equal(origins.runTaskKindOf(origin), inline(origin), origin);
});

test("every registered chat system has exactly one foreground origin", () => {
  assert.deepEqual([...PLATFORM_IDS].sort(), ["googlechat", "msteams", "slack"]);
  for (const id of PLATFORM_IDS) {
    const origin = origins.originForForeground(id);
    assert.equal(origin, `${id}_foreground`);
    assert.equal(origins.requireForegroundOrigin(id), origin);
    assert.equal(origins.FOREGROUND_ORIGINS.filter((o: string) => origins.ORIGIN_TABLE[o as keyof typeof origins.ORIGIN_TABLE].foregroundOf === id).length, 1);
  }
  assert.deepEqual(origins.FOREGROUND_ORIGINS.map((o: string) => origins.ORIGIN_TABLE[o as keyof typeof origins.ORIGIN_TABLE].foregroundOf).sort(), [...PLATFORM_IDS].sort());
  // The run API is a foreground origin of no chat system.
  for (const none of ["api", "nowhere", "", undefined, null, "constructor"]) assert.equal(origins.originForForeground(none), null);
  assert.throws(() => origins.requireForegroundOrigin("nowhere"), /No foreground run origin is declared for the chat system "nowhere"/);
});

test("every origin the product license exempts is an origin of the table", () => {
  assert.ok(EXEMPT_ORIGINS.length > 0);
  for (const origin of EXEMPT_ORIGINS) assert.equal(origins.isRunOrigin(origin), true, origin);
});
