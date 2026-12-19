// Characterization of every table that classifies a run's origin: the exact membership each one
// had before they became views of one table (src/gateway/origins.ts). A changed expectation here
// is a behaviour change (who queues where, who may escalate, which principal a run is audited as)
// and needs its own reason; a refactor leaves this file untouched.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const contract = await import("../src/engines/contract.js");
const run = await import("../src/gateway/run.js");
const ingest = await import("../src/platforms/ingest.js");
const delegated = await import("../src/gateway/delegated-turn.ts");
const { threadForkOrigin } = await import("../src/gateway/thread-fork-approvals.js");

const sorted = (values: Iterable<string>) => [...values].sort();

test("the run origins, in the order the refusal message lists them", () => {
  assert.deepEqual([...contract.RUN_ORIGINS], [
    "slack_foreground", "googlechat_foreground", "msteams_foreground", "msteams_meeting_transcript",
    "api_foreground", "voice_call", "dm_request", "ssh_session", "side_question", "schedule", "background_agent",
    "agent_message", "continuation", "approved_continuation", "recovery", "diagnosis", "memory_review",
  ]);
  assert.ok(Object.isFrozen(contract.RUN_ORIGINS));
  assert.equal(run.RUN_ORIGINS, contract.RUN_ORIGINS);
});

test("the principal kind each origin is audited as", () => {
  assert.deepEqual({ ...contract.PRINCIPAL_KIND_BY_ORIGIN }, {
    slack_foreground: "user", googlechat_foreground: "user", msteams_foreground: "user",
    api_foreground: "user", voice_call: "user", dm_request: "user", ssh_session: "user", side_question: "user",
    schedule: "daemon", background_agent: "daemon", agent_message: "daemon",
    msteams_meeting_transcript: "daemon", continuation: "daemon", approved_continuation: "daemon", recovery: "daemon",
    memory_review: "daemon", diagnosis: "daemon",
  });
  assert.ok(Object.isFrozen(contract.PRINCIPAL_KIND_BY_ORIGIN));
  assert.deepEqual([...contract.PRINCIPAL_KINDS], ["user", "daemon"]);
});

test("the origins that queue in the interactive lane", () => {
  assert.ok(run.INTERACTIVE_RUN_ORIGINS instanceof Set);
  assert.deepEqual(sorted(run.INTERACTIVE_RUN_ORIGINS),
    ["api_foreground", "dm_request", "googlechat_foreground", "msteams_foreground", "side_question", "slack_foreground", "voice_call"]);
});

test("the origins that may escalate", () => {
  assert.ok(run.ESCALATABLE_ORIGINS instanceof Set);
  // Admins are the same on every chat system: every chat system's foreground turn escalates for an
  // admin author in an Admin-mode conversation of its own chat system (gateway/run.js mayEscalate).
  assert.deepEqual(sorted(run.ESCALATABLE_ORIGINS), ["api_foreground", "googlechat_foreground", "msteams_foreground", "slack_foreground"]);
  const admin = { meta: { adminMode: true }, isAdminAuthor: true };
  const conversation: Record<string, string> = { slack_foreground: "C0ORIGINS", msteams_foreground: "teams:19:origins@thread.tacv2", googlechat_foreground: "gchat:spaces/ORIGINS" };
  const escalating = contract.RUN_ORIGINS.filter((origin: string) => run.mayEscalate({ ...admin, origin, channelId: conversation[origin] || "" }));
  assert.deepEqual(sorted(escalating), ["api_foreground", "googlechat_foreground", "msteams_foreground", "slack_foreground"]);
  assert.equal(run.mayEscalate({ ...admin, origin: "" }), false);
  assert.equal(run.mayEscalate({ ...admin, origin: "toString" }), false);
});

test("the origins a provider event may start a turn with", () => {
  assert.ok(ingest.AUTOMATED_ORIGINS instanceof Set);
  assert.deepEqual(sorted(ingest.AUTOMATED_ORIGINS), ["msteams_meeting_transcript"]);
});

test("the delegated request origins", () => {
  assert.deepEqual([...delegated.DELEGATED_ORIGINS], ["voice_call", "dm_request"]);
  assert.equal(delegated.VOICE_CALL_ORIGIN, "voice_call");
  assert.equal(delegated.DM_REQUEST_ORIGIN, "dm_request");
  assert.equal(delegated.isDelegatedOrigin("voice_call"), true);
  assert.equal(delegated.isDelegatedOrigin("slack_foreground"), false);
  assert.equal(delegated.isDelegatedOrigin(undefined), false);
  assert.equal(delegated.delegatedKind("dm_request")?.taskKind, "dm-request");
  assert.equal(delegated.delegatedKind("voice_call")?.taskKind, "voice-task");
  assert.equal(delegated.delegatedKind("schedule"), null);
});

test("the foreground origin of each chat system", () => {
  assert.equal(threadForkOrigin("slack"), "slack_foreground");
  assert.equal(threadForkOrigin("googlechat"), "googlechat_foreground");
  assert.equal(threadForkOrigin("msteams"), "msteams_foreground");
  assert.equal(threadForkOrigin("nowhere"), "");
  assert.equal(threadForkOrigin(""), "");
  assert.equal(threadForkOrigin(undefined), "");
});

test("the origins a department's manager may read its people's connected accounts from (an allow-list)", async () => {
  const origins = await import("../src/gateway/origins.ts");
  // Owner decision 2026-12-12 plus its review: the person's own foreground turn, its restart
  // recovery, their own schedule (loop ticks run as schedules) or background agent. Every run API
  // origin, agent mail, delegated requests, continuations, automated turns, SSH, diagnosis and the
  // memory review are refused.
  assert.deepEqual(sorted(origins.DEPARTMENT_READ_ORIGINS), ["background_agent", "googlechat_foreground", "msteams_foreground", "recovery", "schedule", "slack_foreground"]);
  assert.ok(Object.isFrozen(origins.DEPARTMENT_READ_ORIGINS));
  for (const refused of ["api_foreground", "agent_message", "voice_call", "dm_request", "continuation", "approved_continuation", "msteams_meeting_transcript", "ssh_session", "diagnosis", "memory_review", "toString", "constructor", "", undefined, null, 7]) {
    assert.equal(origins.isDepartmentReadOrigin(refused), false, String(refused));
  }
  for (const origin of origins.RUN_ORIGINS) assert.equal(typeof origins.ORIGIN_TABLE[origin].departmentReads, "boolean", origin);
});

test("only a side question reads only, and it reaches no setting", async () => {
  const origins = await import("../src/gateway/origins.ts");
  assert.deepEqual(origins.RUN_ORIGINS.filter((origin) => origins.originFacts(origin)?.readsOnly), ["side_question"]);
  assert.equal(origins.isInteractiveOrigin("side_question"), true);
  assert.equal(origins.reachesSettings("side_question"), false);
  assert.equal(origins.reachesSettings("slack_foreground"), true);
  assert.equal(origins.reachesSettings("schedule"), false);
  assert.equal(origins.reachesSettings("nope"), false);
});

test("the origins a person's own message started (only these may send into their other conversations)", async () => {
  const origins = await import("../src/gateway/origins.ts");
  // ssh_session and approved_continuation since the owner decision of 2026-12-07.
  assert.deepEqual(sorted(origins.PERSON_MESSAGE_ORIGINS), ["approved_continuation", "googlechat_foreground", "msteams_foreground", "recovery", "slack_foreground", "ssh_session"]);
  assert.equal(origins.isPersonMessageOrigin("continuation"), false);
  assert.ok(Object.isFrozen(origins.PERSON_MESSAGE_ORIGINS));
  assert.equal(origins.isPersonMessageOrigin("schedule"), false);
  assert.equal(origins.isPersonMessageOrigin("toString"), false);
  assert.equal(origins.isPersonMessageOrigin(undefined), false);
  assert.equal(origins.originFacts("schedule")?.startedBy, "a schedule");
  assert.equal(origins.originFacts("background_agent")?.startedBy, "a background agent");
});
