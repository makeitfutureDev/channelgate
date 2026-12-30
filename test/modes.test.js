import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { MODE_FLAGS, MODES, channelMode, modeLabel, modeNetworkGuidance, networkLabel, networkState, PROFILE_FLAGS, PROFILES, channelProfile, canManage, modeSettingsPatch, normalizeModeMeta, authorModeMeta, sudoModeMeta, API_PRINCIPAL, isApiPrincipal, isAuthorized, ownsDirectMessage } =
  await import("../src/gateway/modes.js");
const { NETWORK_ADVISORY_NOTE, NETWORK_POLICY_ENFORCED } = await import("../src/engines/network-policy.js");
const { hasSudoRuntimeAuthority } = await import("../src/runtimes/sudo-authority.js");
const { setEgressProvider } = await import("../src/runtimes/container/egress-hook.js");

// modes.js is the mode/profile → capability-flag mapping plus the "who may manage a channel"
// authz check. Both feed directly into what a spawned engine is allowed to do, so the exact
// derivations are pinned here.

test("channelMode picks the highest capability, admin > worker > read", () => {
  assert.equal(channelMode({}), "read");
  assert.equal(channelMode({ allowBash: true }), "worker");
  assert.equal(channelMode({ autoMode: true }), "worker");
  assert.equal(channelMode({ adminMode: true }), "admin");
  // admin wins even when every flag is set
  assert.equal(channelMode({ adminMode: true, autoMode: true, allowBash: true }), "admin");
  assert.equal(channelMode({ autoMode: true, allowBash: true }), "worker");
});

test("every mode round-trips through its own flags", () => {
  for (const mode of MODES) {
    assert.equal(channelMode(MODE_FLAGS[mode]), mode, `MODE_FLAGS.${mode} must derive back to ${mode}`);
  }
});

test("modeLabel states the network in BOTH directions, never by omission", () => {
  // The bug this pins: the suffix used to appear only when the switch was ON, so "off" and "no
  // one ever configured it" rendered identically — in the label, in /mode, and in the app-home
  // channel list. Every state now has a word.
  assert.equal(modeLabel({}), "Read-only · network off");
  assert.equal(modeLabel({ allowBash: true, engine: "claude" }), "Worker · network off");
  // The network is a switch on the channel's container; both container engines support "on".
  assert.equal(modeLabel({ allowBash: true, allowNetwork: true, engine: "claude" }), "Worker · network on");
  assert.equal(modeLabel({ allowBash: true, allowNetwork: true, engine: "codex" }), "Worker · network on");
  // The switch is the channel's, not the harness's: every other harness reads the same.
  assert.equal(modeLabel({ allowBash: true, allowNetwork: true, engine: "qwen" }), "Worker · network on");
  // Admin mode lifts the engine's own sandbox, not the network switch.
  assert.equal(modeLabel({ adminMode: true, engine: "codex" }), "Admin · network off");
  assert.equal(modeLabel({ adminMode: true, allowNetwork: true, engine: "codex" }), "Admin · network on");
});

test("the detailed label admits the switch is advisory, and only where it matters", () => {
  assert.equal(NETWORK_POLICY_ENFORCED, true, "the egress proxy enforces the switch by default");
  // With no egress service (this process registers none) the switch is advisory for the channel,
  // and OFF — the state people misread as a boundary — is the one that carries the caveat.
  assert.equal(modeLabel({}, { detail: true }), `Read-only · network off (${NETWORK_ADVISORY_NOTE})`);
  assert.match(NETWORK_ADVISORY_NOTE, /not enforced/i);
  // ON is simply true — the container is on the bridge network — so it gains nothing.
  assert.equal(modeLabel({ allowNetwork: true, engine: "claude" }, { detail: true }), "Read-only · network on");
  // The compact form is the default: it rides the app-home channel list.
  assert.equal(modeLabel({}), "Read-only · network off");
});

test("with the egress proxy running, the label drops the caveat — except for raw-socket or legacy channels", () => {
  setEgressProvider({ running: () => true, socketDirFor: () => "/gw/eg/abc", caBundlePath: () => "/gw/run/egress-ca.pem", caSpki: () => "spki", settings: () => ({}) });
  try {
    assert.equal(modeLabel({}, { detail: true }), "Read-only · network off", "enforced: no caveat");
    assert.equal(networkLabel({ rawNetwork: true }, { detail: true }), `network off (${NETWORK_ADVISORY_NOTE})`, "raw bridge beside the proxy: advisory");
    setEgressProvider({ running: () => true, socketDirFor: () => "/gw/eg/abc", caBundlePath: () => "/gw/run/egress-ca.pem", settings: () => ({ egressMode: "bridge" }) });
    assert.equal(networkLabel({}, { detail: true }), `network off (${NETWORK_ADVISORY_NOTE})`, "legacy bridge egress: advisory");
  } finally {
    setEgressProvider(null);
  }
});

test("mode guidance follows live proxy enforcement and preserves advisory exceptions", () => {
  let legacy = false;
  setEgressProvider({ running: () => true, socketDirFor: () => "/gw/eg/abc", caBundlePath: () => "/gw/run/egress-ca.pem", caSpki: () => "spki", settings: () => ({ egressMode: legacy ? "bridge" : "proxy" }) });
  try {
    for (const engine of ["claude", "codex"]) {
      for (const allowNetwork of [false, true]) {
        const meta = Object.freeze({ engine, allowNetwork });
        const proxy = modeNetworkGuidance(meta);
        assert.match(proxy, /gateway proxy enforces/);
        assert.match(proxy, /off permits only engine endpoints and selected connectors/);
        assert.match(proxy, /Private, loopback and cloud-metadata addresses are refused/);
        assert.doesNotMatch(proxy, /advisory|not cut off yet/);
        assert.match(modeNetworkGuidance({ ...meta, rawNetwork: true }), /advisory, with no OS egress cutoff/);
      }
    }
    legacy = true;
    assert.match(modeNetworkGuidance({}), /advisory, with no OS egress cutoff/);
  } finally {
    setEgressProvider(null);
  }
});

test("networkState/networkLabel are the one derivation every surface shares", () => {
  assert.equal(networkState({}), "off");
  assert.equal(networkState({ allowNetwork: true, engine: "claude" }), "on");
  assert.equal(networkState({ allowNetwork: true, engine: "codex" }), "on");
  assert.equal(networkLabel({}), "network off");
  assert.equal(networkLabel({ allowNetwork: true, engine: "codex" }), "network on");
  assert.equal(networkLabel({}, { detail: true }), `network off (${NETWORK_ADVISORY_NOTE})`);
});

test("legacy presets resolve to three base modes without losing modifiers", () => {
  assert.deepEqual(PROFILES, ["read", "worker", "admin"]);
  assert.equal(channelProfile({ profile: "custom", allowBash: true }), "worker");
  assert.equal(channelProfile({ profile: "lean", cleanMode: true }), "read");
  assert.equal(channelProfile({ profile: "full", adminMode: true }), "admin");
  assert.equal(channelProfile(PROFILE_FLAGS.auto), "worker");
  assert.equal(channelProfile(PROFILE_FLAGS.read), "read");
  assert.equal(modeLabel({ adminMode: true, autoMode: true, cleanMode: true }), "Admin · Auto · Clean · network off");
});

test("base changes retain independent modifiers and Read-only/Auto stay coherent", () => {
  const current = { autoMode: true, cleanMode: true };
  const admin = { ...current, ...modeSettingsPatch(current, { mode: "admin" }, { isAdminUser: true }) };
  assert.deepEqual(admin, { adminMode: true, allowBash: true, autoMode: true, cleanMode: true, profile: "admin" });
  const worker = { ...admin, ...modeSettingsPatch(admin, { mode: "worker" }) };
  assert.equal(worker.autoMode, true);
  assert.equal(worker.cleanMode, true);
  const read = { ...worker, ...modeSettingsPatch(worker, { mode: "read" }) };
  assert.equal(read.autoMode, false);
  assert.equal(read.cleanMode, true);
  assert.equal(read.allowBash, false);
  assert.equal(modeSettingsPatch(read, { autoMode: true }).profile, "worker");
  assert.throws(() => modeSettingsPatch({}, { mode: "admin" }), /Only administrators/);
  assert.throws(() => modeSettingsPatch({}, { mode: "invalid" }), /Mode must/);
  assert.deepEqual(modeSettingsPatch(admin, { autoMode: false }), { autoMode: false });
});

test("a carried-over Auto value never overrides a Read-only choice; a deliberate Auto change still selects Worker", () => {
  // A whole-form submission (Slack Access, the admin API) sends the stored Auto beside the pick.
  for (const current of [{ ...PROFILE_FLAGS.auto, profile: "auto" }, { ...PROFILE_FLAGS.worker, autoMode: true }, { adminMode: true, allowBash: true, autoMode: true, cleanMode: true }]) {
    const patch = modeSettingsPatch(current, { mode: "read", autoMode: true, cleanMode: Boolean(current.cleanMode) }, { isAdminUser: true });
    assert.deepEqual(patch, { adminMode: false, allowBash: false, profile: "read", autoMode: false, cleanMode: Boolean(current.cleanMode) });
    assert.equal(channelMode({ ...current, ...patch }), "read");
  }
  assert.equal(modeSettingsPatch(PROFILE_FLAGS.auto, { mode: "read", autoMode: false }).autoMode, false);
  // Turning Auto on in the same submission is a request: "enabling Auto on Read-only selects Worker".
  for (const current of [PROFILE_FLAGS.read, PROFILE_FLAGS.worker]) {
    assert.deepEqual(modeSettingsPatch(current, { mode: "read", autoMode: true }), { adminMode: false, allowBash: true, profile: "worker", autoMode: true });
  }
  // Other base modes keep honouring the submitted Auto exactly as before.
  assert.equal(modeSettingsPatch(PROFILE_FLAGS.auto, { mode: "worker", autoMode: true }).autoMode, true);
  assert.equal(modeSettingsPatch(PROFILE_FLAGS.auto, { mode: "admin", autoMode: true }, { isAdminUser: true }).autoMode, true);
});

test("Admin gives non-admins Worker plus modifiers and trusted admins full context", () => {
  const legacy = { adminMode: true, allowBash: false, autoMode: true, cleanMode: true };
  assert.equal(normalizeModeMeta(legacy).allowBash, true);
  assert.equal(legacy.allowBash, false, "normalization does not mutate stored settings");
  for (const isAdminAuthor of [false, true]) {
    const resolved = authorModeMeta(legacy, { isAdminAuthor });
    assert.equal(resolved.allowBash, true);
    assert.equal(resolved.autoMode, true);
    assert.equal(resolved.cleanMode, !isAdminAuthor);
  }
  assert.equal(authorModeMeta(legacy, { isAdminAuthor: true, untrustedPrincipal: true }).cleanMode, true);
  assert.equal(authorModeMeta({ cleanMode: true }, { isAdminAuthor: true }).cleanMode, true);
});

test("sudo posture is a transient full host-work bundle without mutating stored metadata", () => {
  const stored = { allowBash: false, autoMode: false, cleanMode: true, allowNetwork: false, marker: "kept" };
  const sudo = sudoModeMeta(stored);
  assert.deepEqual(Object.fromEntries(Object.entries(sudo)), {
    allowBash: true,
    autoMode: true,
    cleanMode: false,
    allowNetwork: true,
    adminMode: true,
    sudoMode: true,
    marker: "kept",
  });
  assert.equal(hasSudoRuntimeAuthority(sudo), true);
  assert.equal(hasSudoRuntimeAuthority(JSON.parse(JSON.stringify(sudo))), false, "serialization cannot persist host authority");
  assert.deepEqual(stored, { allowBash: false, autoMode: false, cleanMode: true, allowNetwork: false, marker: "kept" });
});

test("canManage: admins always; default policy is admins-only", () => {
  assert.equal(canManage({}, { isAdminUser: true }), true);
  assert.equal(canManage({}, { isApprovedUser: true }), false);
  assert.equal(canManage({}, { authorId: "U1" }), false);
  // an unknown manageAccess value must fail closed
  assert.equal(canManage({ manageAccess: "everyone" }, { isApprovedUser: true }), false);
});

// A direct message has no Access page: its stored owner decides there what a manager decides in a
// channel (its shared connections, their own SSH access). The rule must not hold anywhere else.
test("ownsDirectMessage: only the stored owner, and only in a direct message", () => {
  assert.equal(ownsDirectMessage({ isDM: true, dmUserId: "U1" }, "U1"), true);
  assert.equal(ownsDirectMessage({ type: "im", dmUserId: "U1" }, "U1"), true);
  // another person, a missing author and a record without a stored owner own nothing
  assert.equal(ownsDirectMessage({ isDM: true, dmUserId: "U1" }, "U2"), false);
  assert.equal(ownsDirectMessage({ isDM: true, dmUserId: "U1" }, ""), false);
  assert.equal(ownsDirectMessage({ isDM: true }, "U1"), false);
  assert.equal(ownsDirectMessage({ isDM: true, dmUserId: "" }, ""), false);
  // a peer id stored on a channel or a group means nothing: it is not a direct message
  assert.equal(ownsDirectMessage({ dmUserId: "U1" }, "U1"), false);
  assert.equal(ownsDirectMessage({ type: "channel", dmUserId: "U1" }, "U1"), false);
  assert.equal(ownsDirectMessage({ isDM: "true", dmUserId: "U1" }, "U1"), false);
  // no record at all
  assert.equal(ownsDirectMessage(undefined, "U1"), false);
  assert.equal(ownsDirectMessage(null, "U1"), false);
});

test("canManage: members policy requires an APPROVED author, not just any author", () => {
  const meta = { manageAccess: "members" };
  assert.equal(canManage(meta, { isApprovedUser: true }), true);
  assert.equal(canManage(meta, { authorId: "U1", isApprovedUser: false }), false);
});

test("canManage: custom policy grants only the listed managers", () => {
  const meta = { manageAccess: "custom", managers: ["U1", "U2"] };
  assert.equal(canManage(meta, { authorId: "U1" }), true);
  assert.equal(canManage(meta, { authorId: "U3", isApprovedUser: true }), false);
  // malformed managers list fails closed
  assert.equal(canManage({ manageAccess: "custom", managers: "U1" }, { authorId: "U1" }), false);
  assert.equal(canManage({ manageAccess: "custom" }, { authorId: "U1" }), false);
});

test("the HTTP run API principal is one fixed id that no real author can match", () => {
  assert.equal(API_PRINCIPAL, "api");
  assert.equal(isApiPrincipal("api"), true);
  for (const id of ["", null, undefined, "U04ADMIN", "API", " api", "gchat:users/api", "msteams:api"]) {
    assert.equal(isApiPrincipal(id), false, `${JSON.stringify(id)} is not the API principal`);
  }
  // It carries no rank of its own: a channel admits it only through the same member rules, and it
  // is never an admin.
  assert.equal(isAuthorized({}, API_PRINCIPAL, false, { isApprovedUser: true }), true);
  assert.equal(isAuthorized({}, API_PRINCIPAL, false), false);
  assert.equal(isAuthorized({ access: "admins" }, API_PRINCIPAL, false, { isApprovedUser: true }), false);
  assert.equal(isAuthorized({ access: "none" }, API_PRINCIPAL, false, { isApprovedUser: true }), false);
  // A named member is admitted only as an admin or approved user: the list alone admits nobody.
  assert.equal(isAuthorized({ access: "none", allowedUsers: [API_PRINCIPAL] }, API_PRINCIPAL, false), false);
  assert.equal(isAuthorized({ access: "none", allowedUsers: [API_PRINCIPAL] }, API_PRINCIPAL, false, { isApprovedUser: true }), true);
  assert.equal(isAuthorized({ allowedUsers: [API_PRINCIPAL] }, API_PRINCIPAL, true), false, "a guest grant never opens a DM");
  assert.equal(isAuthorized({}, API_PRINCIPAL, true, { isApprovedUser: true }), true);
  assert.equal(canManage({ manageAccess: "admins" }, { authorId: API_PRINCIPAL, isApprovedUser: true }), false);
  assert.equal(canManage({ manageAccess: "members" }, { authorId: API_PRINCIPAL, isApprovedUser: true }), true);
});
