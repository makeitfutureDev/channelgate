// Who may run with the permission bypass, decided once from the origin's facts and the chat
// system's declared proof of who typed a message (src/gateway/author-proof.ts).
//
// The full matrix: every origin x every chat system's conversation x role x mode x trust, for the
// adapters as they ship and for every declaration an adapter could make. What the harness
// processes are actually started with is test/admin-turn-spawn-flags.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { originMayEscalate } = await import("../src/gateway/author-proof.ts");
const origins = await import("../src/gateway/origins.ts");
const { mayEscalate, adminUnattendedTier } = await load("../src/gateway/run.js");
const { CAPABILITY_SPEC, validatePlatformAdapter } = await load("../src/platforms/contract.js");
const { PLATFORM_IDS, platformSupports, requirePlatform } = await load("../src/platforms/registry.js");
const { sudoModeMeta } = await load("../src/gateway/modes.js");

// One conversation id per chat system, as the store keeps them.
const CONVERSATION: Record<string, string> = { slack: "C0ADMINTURN", msteams: "teams:19:adminturn@thread.tacv2", googlechat: "gchat:spaces/ADMINTURN" };
const admin = { meta: { adminMode: true }, isAdminAuthor: true };
type OriginName = keyof typeof origins.ORIGIN_TABLE;

test("the contract: author proof is a closed, static, fail-closed capability and only Slack declares one", () => {
  assert.deepEqual(CAPABILITY_SPEC.authorProof, { default: "none", values: ["none", "connection"] });
  assert.deepEqual([...PLATFORM_IDS].sort(), Object.keys(CONVERSATION).sort(), "a new chat system needs a row in this test");
  assert.equal(platformSupports("slack", "authorProof"), "connection");
  // Recorded limit: an activity's or an event's sender is a field of an unsigned payload there.
  for (const id of ["msteams", "googlechat"]) {
    assert.equal(platformSupports(id, "authorProof"), "none", id);
    assert.equal(requirePlatform(id).liveCapabilityKeys.includes("authorProof"), false, `${id}: a running connection cannot widen it`);
  }
  // An adapter that says nothing gets "none"; one that says something else does not register.
  const base = { id: "probe", label: "Probe", idPrefix: "probe:", folderName: "probe", transport: "none", status: "scaffold", conversationKinds: ["dm"],
    formatOutbound: (text: string) => text, createConnector: () => ({}), health: async () => ({}) };
  assert.equal(validatePlatformAdapter({ ...base, capabilities: {} }).capabilities.authorProof, "none");
  for (const value of [true, "yes", "CONNECTION", "message", "", 1]) {
    assert.throws(() => validatePlatformAdapter({ ...base, capabilities: { authorProof: value } }), /authorProof/, String(value));
  }
  // It cannot be made a live capability either: only a boolean declared true can be one.
  assert.throws(() => validatePlatformAdapter({ ...base, capabilities: { authorProof: "connection" }, liveCapabilityKeys: ["authorProof"], liveCapabilities: () => ({}) }), /live capability/);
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

test("as shipped: origin x chat system x role x mode x trust. Only a Slack admin's own turn and the run API key escalate", () => {
  for (const origin of origins.RUN_ORIGINS) {
    const facts = origins.ORIGIN_TABLE[origin];
    for (const [platform, channelId] of Object.entries(CONVERSATION)) {
      for (const isAdminAuthor of [true, false]) for (const adminMode of [true, false]) for (const untrustedPrincipal of [false, true]) {
        // The run API's own conversations are synthetic and belong to no chat system.
        const ownConversation = facts.foregroundOf === null || facts.foregroundOf === platform;
        const proven = origin === "api_foreground" || (origin === "slack_foreground" && platform === "slack");
        const expected = proven && ownConversation && isAdminAuthor && adminMode && !untrustedPrincipal;
        assert.equal(mayEscalate({ meta: { adminMode }, isAdminAuthor, untrustedPrincipal, origin, channelId }), expected,
          `${origin} in a ${platform} conversation: admin=${isAdminAuthor} adminMode=${adminMode} untrusted=${untrustedPrincipal}`);
      }
    }
  }
});

test("a declared proof: 'connection' escalates a live admin turn; 'none' and anything else never do", () => {
  for (const id of PLATFORM_IDS) {
    const origin = origins.requireForegroundOrigin(id);
    const channelId = CONVERSATION[id];
    for (const proof of ["none", "connection", "message", undefined, null, true, "Connection", "connection ", {}, 1]) {
      const expected = proof === "connection";
      const authorProofOf = (asked: string) => { assert.equal(asked, id, "the declaration is read for the origin's own chat system"); return proof; };
      assert.equal(originMayEscalate({ origin, channelId, authorProofOf }), expected, `${id}: proof=${String(proof)}`);
      assert.equal(mayEscalate({ ...admin, origin, channelId, authorProofOf }), expected, `${id}: admin turn, proof=${String(proof)}`);
      // Rank and mode are still both required, and an unvouched run never qualifies.
      assert.equal(mayEscalate({ meta: { adminMode: true }, isAdminAuthor: false, origin, channelId, authorProofOf }), false);
      assert.equal(mayEscalate({ meta: { adminMode: false }, isAdminAuthor: true, origin, channelId, authorProofOf }), false);
      assert.equal(mayEscalate({ ...admin, untrustedPrincipal: true, origin, channelId, authorProofOf }), false);
    }
    // A reader that throws has declared nothing.
    assert.equal(originMayEscalate({ origin, channelId, authorProofOf: () => { throw new Error("no adapter"); } }), false);
  }
});

test("a foreground origin vouches only for a conversation of its own chat system", () => {
  const everything = () => "connection";
  for (const id of PLATFORM_IDS) for (const [platform, channelId] of Object.entries(CONVERSATION)) {
    assert.equal(mayEscalate({ ...admin, origin: origins.requireForegroundOrigin(id), channelId, authorProofOf: everything }), id === platform, `${id} origin in a ${platform} conversation`);
  }
});

test("no proof makes an unattended, delegated, provider-started or unknown origin escalate", () => {
  const everything = () => "connection";
  const never = origins.RUN_ORIGINS.filter((origin) => !origins.ORIGIN_TABLE[origin].escalatable);
  for (const origin of [...never, "", "loop_tick", "constructor", "SLACK_FOREGROUND", undefined, null, 7]) {
    for (const channelId of ["", ...Object.values(CONVERSATION)]) {
      assert.equal(originMayEscalate({ origin, channelId, authorProofOf: everything }), false, `${String(origin)} ${channelId}`);
      assert.equal(mayEscalate({ ...admin, origin, channelId, authorProofOf: everything }), false, `${String(origin)} ${channelId}`);
    }
  }
  assert.equal(originMayEscalate(), false);
  // The one unattended exception is unchanged and is not a matter of proof: an explicit sudo
  // schedule whose authority the run re-established (test/schedule-sudo.test.js).
  assert.equal(mayEscalate({ meta: sudoModeMeta({}), isAdminAuthor: true, origin: "schedule", sudoSchedule: true, channelId: CONVERSATION.msteams }), true);
  assert.equal(mayEscalate({ meta: { adminMode: true, sudoMode: true }, isAdminAuthor: true, origin: "schedule", sudoSchedule: true, channelId: CONVERSATION.msteams }), false);
});

test("where a chat system declares no proof, an admin's own turn keeps the admin tier and nothing more", () => {
  for (const id of ["msteams", "googlechat"]) {
    const origin = origins.requireForegroundOrigin(id);
    const dangerouslySkip = mayEscalate({ ...admin, origin, channelId: CONVERSATION[id] });
    assert.equal(dangerouslySkip, false, id);
    assert.equal(adminUnattendedTier({ ...admin, dangerouslySkip }), true, `${id}: prompts are auto-approved for the admin author`);
    assert.equal(adminUnattendedTier({ meta: { adminMode: true }, isAdminAuthor: false, dangerouslySkip }), false, `${id}: a member keeps the approval cards`);
    assert.equal(adminUnattendedTier({ ...admin, untrustedPrincipal: true, dangerouslySkip }), false, `${id}: an unvouched run has no tier`);
  }
});
