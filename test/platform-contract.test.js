// The four dashboard facts of the platform contract (src/platforms/contract.js): each is a closed,
// validated key that defaults to the least capable value, and each built-in chat system declares
// what it really offers.
import test from "node:test";
import assert from "node:assert/strict";

import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { CAPABILITY_SPEC, validatePlatformAdapter } = await import("../src/platforms/contract.js");
const { capabilitiesFor, platformSupports, PLATFORM_IDS } = await import("../src/platforms/registry.js");

const base = (capabilities = {}) => ({
  id: "probe", label: "Probe", idPrefix: "probe:", folderName: "probe", transport: "test", status: "scaffold",
  conversationKinds: ["channel"], capabilities,
  formatOutbound: () => ({ text: "", chunks: [] }),
  createConnector: () => null,
  health: async () => ({ ready: false }),
});

const FACTS = {
  conversationLinks: { least: "none", values: ["none", "web", "app-and-web"] },
  voiceClipAutoStart: { least: false },
  nativePersonalSettings: { least: false },
  completionMark: { least: "none", values: ["none", "reaction"] },
};

test("the dashboard facts are contract keys that default to the least capable value", () => {
  const caps = validatePlatformAdapter(base()).capabilities;
  for (const [key, { least, values }] of Object.entries(FACTS)) {
    assert.ok(Object.hasOwn(CAPABILITY_SPEC, key), key);
    assert.equal(CAPABILITY_SPEC[key].default, least, `${key} default`);
    assert.deepEqual(CAPABILITY_SPEC[key].values, values, `${key} values`);
    assert.equal(caps[key], least, `${key} undeclared`);
  }
});

test("the dashboard facts are validated", () => {
  for (const value of ["web", "app-and-web", "none"]) assert.equal(validatePlatformAdapter(base({ conversationLinks: value })).capabilities.conversationLinks, value);
  assert.throws(() => validatePlatformAdapter(base({ conversationLinks: "app" })), /conversationLinks" must be one of none\|web\|app-and-web/);
  assert.throws(() => validatePlatformAdapter(base({ conversationLinks: true })), /conversationLinks/);
  assert.throws(() => validatePlatformAdapter(base({ completionMark: "emoji" })), /completionMark" must be one of none\|reaction/);
  assert.throws(() => validatePlatformAdapter(base({ voiceClipAutoStart: "yes" })), /voiceClipAutoStart" must be a boolean/);
  assert.throws(() => validatePlatformAdapter(base({ nativePersonalSettings: 1 })), /nativePersonalSettings" must be a boolean/);
  // A static fact, never a connection-dependent one.
  assert.throws(() => validatePlatformAdapter({ ...base(), liveCapabilityKeys: ["conversationLinks"], liveCapabilities: () => ({}) }), /live capability/);
  // Voice-clip auto-start needs a voice clip and a thread reply that reaches the gateway unmentioned.
  assert.throws(() => validatePlatformAdapter(base({ voiceClipAutoStart: true })), /voiceClipAutoStart requires voiceClips and unmentionedThreadReplies/);
  assert.throws(() => validatePlatformAdapter(base({ voiceClipAutoStart: true, voiceClips: "audio-attachments" })), /voiceClipAutoStart requires/);
  assert.equal(validatePlatformAdapter(base({ voiceClipAutoStart: true, voiceClips: "audio-attachments", unmentionedThreadReplies: "all-message-events" })).capabilities.voiceClipAutoStart, true);
});

test("each chat system declares its dashboard facts", () => {
  const declared = Object.fromEntries(PLATFORM_IDS.map((id) => [id, Object.fromEntries(Object.keys(FACTS).map((key) => [key, capabilitiesFor(id)[key]]))]));
  assert.deepEqual(declared.slack, { conversationLinks: "app-and-web", voiceClipAutoStart: true, nativePersonalSettings: true, completionMark: "reaction" });
  assert.deepEqual(declared.msteams, { conversationLinks: "web", voiceClipAutoStart: true, nativePersonalSettings: false, completionMark: "none" });
  assert.deepEqual(declared.googlechat, { conversationLinks: "web", voiceClipAutoStart: true, nativePersonalSettings: false, completionMark: "none" });
  assert.equal(platformSupports("msteams", "completionMark"), "none");
  // Every surface can react; reacting is not the completion mark.
  for (const id of ["slack", "msteams", "googlechat"]) assert.equal(capabilitiesFor(id).reactions, true, id);
});
