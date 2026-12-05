// Who may run with the permission bypass, decided once from the origin's facts (gateway/origins.ts)
// and the conversation's chat system (gateway/run.js originMayEscalate + mayEscalate).
//
// Admins are the same on every chat system: an organization admin's own foreground turn in an
// Admin-mode conversation escalates on Slack, Microsoft Teams and Google Chat alike. The full
// matrix: every origin x every chat system's conversation x role x mode x trust. What the harness
// processes are actually started with is test/admin-turn-spawn-flags.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const origins = await import("../src/gateway/origins.ts");
const { mayEscalate, originMayEscalate, adminUnattendedTier } = await load("../src/gateway/run.js");
const { CAPABILITY_SPEC, validatePlatformAdapter } = await load("../src/platforms/contract.js");
const { PLATFORM_IDS, capabilitiesFor } = await load("../src/platforms/registry.js");
const { sudoModeMeta } = await load("../src/gateway/modes.js");

// One conversation id per chat system, as the store keeps them.
const CONVERSATION: Record<string, string> = { slack: "C0ADMINTURN", msteams: "teams:19:adminturn@thread.tacv2", googlechat: "gchat:spaces/ADMINTURN" };
const admin = { meta: { adminMode: true }, isAdminAuthor: true };
type OriginName = keyof typeof origins.ORIGIN_TABLE;

test("no chat system declares, and no adapter can declare, a proof that decides who escalates", () => {
  assert.deepEqual([...PLATFORM_IDS].sort(), Object.keys(CONVERSATION).sort(), "a new chat system needs a row in this test");
  assert.equal(Object.hasOwn(CAPABILITY_SPEC, "authorProof"), false);
  for (const id of PLATFORM_IDS) assert.equal(Object.hasOwn(capabilitiesFor(id), "authorProof"), false, id);
  // An unknown capability key refuses to register the adapter (platforms/contract.js).
  const base = { id: "probe", label: "Probe", idPrefix: "probe:", folderName: "probe", transport: "none", status: "scaffold", conversationKinds: ["dm"],
    formatOutbound: (text: string) => text, createConnector: () => ({}), health: async () => ({}) };
  assert.throws(() => validatePlatformAdapter({ ...base, capabilities: { authorProof: "connection" } }), /authorProof/);
});

test("every chat system's foreground origin is escalatable in the table, and no unattended or delegated one is", () => {
  for (const id of PLATFORM_IDS) assert.equal(origins.ORIGIN_TABLE[origins.requireForegroundOrigin(id)].escalatable, true, id);
  assert.deepEqual([...origins.ESCALATABLE_ORIGINS].sort(), ["api_foreground", "googlechat_foreground", "msteams_foreground", "slack_foreground"]);
  // Never, whoever the stored author is: a transcript summary, a schedule, a background agent,
  // agent mail, a continuation, a recovery, a diagnosis, a memory review, an SSH session, and a
  // delegated (direct message) or voice-dispatched turn.
  for (const origin of ["msteams_meeting_transcript", "schedule", "background_agent", "agent_message", "continuation", "recovery", "diagnosis", "memory_review", "ssh_session", "dm_request", "voice_call"]) {
    assert.equal(origins.ORIGIN_TABLE[origin as OriginName].escalatable, false, origin);
  }
});

test("origin x chat system x role x mode x trust: an admin's own turn escalates on every chat system, and the run API key", () => {
  for (const origin of origins.RUN_ORIGINS) {
    const facts = origins.ORIGIN_TABLE[origin];
    for (const [platform, channelId] of Object.entries(CONVERSATION)) {
      for (const isAdminAuthor of [true, false]) for (const adminMode of [true, false]) for (const untrustedPrincipal of [false, true]) {
        // The run API's own conversations are synthetic and belong to no chat system.
        const ownConversation = facts.foregroundOf === null || facts.foregroundOf === platform;
        const expected = facts.escalatable && ownConversation && isAdminAuthor && adminMode && !untrustedPrincipal;
        assert.equal(mayEscalate({ meta: { adminMode }, isAdminAuthor, untrustedPrincipal, origin, channelId }), expected,
          `${origin} in a ${platform} conversation: admin=${isAdminAuthor} adminMode=${adminMode} untrusted=${untrustedPrincipal}`);
      }
    }
  }
  for (const id of PLATFORM_IDS) {
    assert.equal(mayEscalate({ ...admin, origin: origins.requireForegroundOrigin(id), channelId: CONVERSATION[id] }), true, `${id}: an admin's own turn`);
  }
});

test("a foreground origin vouches only for a conversation of its own chat system, and for none without one", () => {
  for (const id of PLATFORM_IDS) {
    const origin = origins.requireForegroundOrigin(id);
    for (const [platform, channelId] of Object.entries(CONVERSATION)) {
      assert.equal(originMayEscalate({ origin, channelId }), id === platform, `${id} origin in a ${platform} conversation`);
      assert.equal(mayEscalate({ ...admin, origin, channelId }), id === platform, `${id} origin in a ${platform} conversation`);
    }
    assert.equal(originMayEscalate({ origin }), false, `${id}: no conversation`);
    assert.equal(mayEscalate({ ...admin, origin, channelId: "" }), false, `${id}: no conversation`);
  }
  // The run API's origin belongs to no chat system: its proof is the admin key.
  assert.equal(originMayEscalate({ origin: "api_foreground" }), true);
});

test("an unattended, delegated, provider-started or unknown origin never escalates", () => {
  const never = origins.RUN_ORIGINS.filter((origin) => !origins.ORIGIN_TABLE[origin].escalatable);
  for (const origin of [...never, "", "loop_tick", "constructor", "toString", "SLACK_FOREGROUND", undefined, null, 7]) {
    for (const channelId of ["", ...Object.values(CONVERSATION)]) {
      assert.equal(originMayEscalate({ origin, channelId }), false, `${String(origin)} ${channelId}`);
      assert.equal(mayEscalate({ ...admin, origin, channelId }), false, `${String(origin)} ${channelId}`);
    }
  }
  assert.equal(originMayEscalate(), false);
  assert.equal(mayEscalate(), false);
  // The one unattended exception is unchanged: an explicit sudo schedule whose authority the run
  // re-established (test/schedule-sudo.test.js).
  assert.equal(mayEscalate({ meta: sudoModeMeta({}), isAdminAuthor: true, origin: "schedule", sudoSchedule: true, channelId: CONVERSATION.msteams }), true);
  assert.equal(mayEscalate({ meta: { adminMode: true, sudoMode: true }, isAdminAuthor: true, origin: "schedule", sudoSchedule: true, channelId: CONVERSATION.msteams }), false);
});

test("on every chat system an admin's own turn gets the bypass, and the admin's unattended runs keep the admin tier", () => {
  for (const id of PLATFORM_IDS) {
    const channelId = CONVERSATION[id];
    const dangerouslySkip = mayEscalate({ ...admin, origin: origins.requireForegroundOrigin(id), channelId });
    assert.equal(dangerouslySkip, true, id);
    assert.equal(adminUnattendedTier({ ...admin, dangerouslySkip }), false, `${id}: the bypass, not the tier`);
    for (const origin of ["schedule", "background_agent", "recovery", "voice_call", "dm_request"]) {
      const skip = mayEscalate({ ...admin, origin, channelId });
      assert.equal(skip, false, `${id}: ${origin}`);
      assert.equal(adminUnattendedTier({ ...admin, dangerouslySkip: skip }), true, `${id}: ${origin} keeps the admin tier`);
    }
    assert.equal(adminUnattendedTier({ meta: { adminMode: true }, isAdminAuthor: false, dangerouslySkip: false }), false, `${id}: a member keeps the approval cards`);
    assert.equal(adminUnattendedTier({ ...admin, untrustedPrincipal: true, dangerouslySkip: false }), false, `${id}: an unvouched run has no tier`);
  }
});
