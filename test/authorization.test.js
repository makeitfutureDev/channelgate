// The full "who may talk" matrix against the real isAuthorized (the 2026-08 restructure notes (internal repo) Phase 0).
// This is the product's stated authorization contract from AGENTS.md: admins and approved users
// may talk in channels and DMs; anyone else is denied everywhere INCLUDING DMs, with no
// exception: there is no per-channel guest and no "everyone" mode. A channel's named members
// (meta.allowedUsers) let an admin or approved user into a restricted channel and admit nobody
// else; the list never applies to DMs. Channel access policy: "approved" (default) | "admins" |
// "none" — "none" is locked, only its named members get in, even among admins.
import { test } from "node:test";
import assert from "node:assert/strict";

import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();

const { isAuthorized } = await import("../src/slack/app.js");
const { canManage, authorizationDenialReason } = await import("../src/gateway/modes.js");

const ADMIN = { isAdminUser: true, isApprovedUser: false };
const APPROVED = { isAdminUser: false, isApprovedUser: true };
const UNKNOWN = { isAdminUser: false, isApprovedUser: false };
const ADMIN_AND_APPROVED = { isAdminUser: true, isApprovedUser: true };

test("DM: admins and approved users are allowed, unknown users are denied", () => {
  assert.equal(isAuthorized({}, "U1", true, ADMIN), true);
  assert.equal(isAuthorized({}, "U1", true, APPROVED), true);
  assert.equal(isAuthorized({}, "U1", true, ADMIN_AND_APPROVED), true);
  assert.equal(isAuthorized({}, "U1", true, UNKNOWN), false);
});

test("DM: the guest grant does NOT apply — a channel allowedUsers entry never opens a DM", () => {
  const meta = { allowedUsers: ["U1"] };
  assert.equal(isAuthorized(meta, "U1", true, UNKNOWN), false);
});

test("DM: channel access policy is channel-scoped and ignored in DMs", () => {
  // Even a "none" policy on the DM's meta does not lock out an admin/approved user in the DM,
  // and an "approved" policy does not let an unknown user in.
  assert.equal(isAuthorized({ access: "none" }, "U1", true, ADMIN), true);
  assert.equal(isAuthorized({ access: "none" }, "U1", true, APPROVED), true);
  assert.equal(isAuthorized({ access: "approved" }, "U1", true, UNKNOWN), false);
});

test("channel, default policy (missing access = approved): admins + approved in, unknown out", () => {
  assert.equal(isAuthorized({}, "U1", false, ADMIN), true);
  assert.equal(isAuthorized({}, "U1", false, APPROVED), true);
  assert.equal(isAuthorized({}, "U1", false, UNKNOWN), false);
  // Explicit "approved" behaves identically to missing.
  assert.equal(isAuthorized({ access: "approved" }, "U1", false, APPROVED), true);
  assert.equal(isAuthorized({ access: "approved" }, "U1", false, UNKNOWN), false);
});

test("channel, admins policy: admins only — approval alone is not enough", () => {
  const meta = { access: "admins" };
  assert.equal(isAuthorized(meta, "U1", false, ADMIN), true);
  assert.equal(isAuthorized(meta, "U1", false, ADMIN_AND_APPROVED), true);
  assert.equal(isAuthorized(meta, "U1", false, APPROVED), false);
  assert.equal(isAuthorized(meta, "U1", false, UNKNOWN), false);
});

test("channel, none policy: dormant — denies everyone including admins", () => {
  const meta = { access: "none" };
  assert.equal(isAuthorized(meta, "U1", false, ADMIN), false);
  assert.equal(isAuthorized(meta, "U1", false, ADMIN_AND_APPROVED), false);
  assert.equal(isAuthorized(meta, "U1", false, APPROVED), false);
  assert.equal(isAuthorized(meta, "U1", false, UNKNOWN), false);
});

test("one kind of user: a person who is not approved is refused everywhere, named on a list or not", () => {
  for (const access of [undefined, "approved", "admins", "none", "everyone", "bogus"]) {
    for (const lists of [{}, { allowedUsers: ["UGUEST"] }, { allowedUsers: ["UGUEST"], managers: ["UGUEST"], manageAccess: "custom" }]) {
      const meta = { ...(access ? { access } : {}), ...lists };
      assert.equal(isAuthorized(meta, "UGUEST", false, UNKNOWN), false, `channel access=${access} ${JSON.stringify(lists)}`);
      assert.equal(isAuthorized(meta, "UGUEST", true, UNKNOWN), false, `DM access=${access}`);
      assert.equal(isAuthorized(meta, "UGUEST", false), false, "no roles handed in is nobody");
    }
  }
});

test("the retired \"everyone\" mode reads as \"approved\": approved users and admins, nobody else", () => {
  const open = { access: "everyone" };
  assert.equal(isAuthorized(open, "U1", false, APPROVED), true);
  assert.equal(isAuthorized(open, "U1", false, ADMIN), true);
  assert.equal(isAuthorized(open, "stranger@else.example", false, UNKNOWN), false);
  assert.equal(isAuthorized(open, "gchat:users/9", false, UNKNOWN), false);
  assert.equal(isAuthorized({ ...open, excludedUsers: ["U1"] }, "U1", false, APPROVED), false, "an exclusion applies as under approved");
  assert.match(authorizationDenialReason(open, false), /not approved to use ChannelGate/);
});

test("named members: the list lets an admin or approved user into a restricted channel, whatever its policy", () => {
  for (const access of ["approved", "admins", "none"]) {
    const meta = { access, allowedUsers: ["UNAMED"] };
    assert.equal(isAuthorized(meta, "UNAMED", false, APPROVED), true, `access=${access}`);
    assert.equal(isAuthorized(meta, "UNAMED", false, ADMIN), true, `access=${access}`);
  }
  // Naming is per person.
  assert.equal(isAuthorized({ access: "admins", allowedUsers: ["UNAMED"] }, "UOTHER", false, APPROVED), false);
  assert.equal(isAuthorized({ access: "none", allowedUsers: ["UNAMED"] }, "UOTHER", false, APPROVED), false);
  // Under "none" the list is the ONLY way in — an admin who is not named stays out, a named one
  // gets in.
  const locked = { access: "none", allowedUsers: ["UADMIN"] };
  assert.equal(isAuthorized(locked, "UADMIN", false, ADMIN), true);
  assert.equal(isAuthorized(locked, "UOTHER", false, ADMIN), false);
});

test("named members need a real array membership — a malformed list never admits", () => {
  assert.equal(isAuthorized({ access: "none", allowedUsers: "UNAMED" }, "UNAMED", false, APPROVED), false);
  assert.equal(isAuthorized({ access: "none", allowedUsers: null }, "UNAMED", false, APPROVED), false);
  assert.equal(isAuthorized({ access: "none", allowedUsers: [] }, "UNAMED", false, APPROVED), false);
});

// ── The paired boundary: "who may talk" (isAuthorized) vs "who may change settings" (canManage).
// canManage's full matrix lives in test/modes.test.js; these assert the two contracts stay
// distinct — talking never implies managing, and managing is admin-true regardless of channel
// access policy (call sites gate dangerous escalations separately).

test("talk vs manage: an approved user may talk but not manage under default policies", () => {
  assert.equal(isAuthorized({}, "U1", false, APPROVED), true);
  assert.equal(canManage({}, { authorId: "U1", ...APPROVED }), false);
});

test("talk vs manage: a listed person who is not approved neither talks nor manages", () => {
  const meta = { allowedUsers: ["UGUEST"] };
  assert.equal(isAuthorized(meta, "UGUEST", false, UNKNOWN), false);
  assert.equal(canManage(meta, { authorId: "UGUEST", ...UNKNOWN }), false);
  // Not even when manageAccess is relaxed to members — the person is not APPROVED.
  assert.equal(canManage({ ...meta, manageAccess: "members" }, { authorId: "UGUEST", ...UNKNOWN }), false);
});

test("talk vs manage: an admin in a dormant (none) channel cannot talk yet still counts as manager", () => {
  const meta = { access: "none" };
  assert.equal(isAuthorized(meta, "U1", false, ADMIN), false);
  assert.equal(canManage(meta, { authorId: "U1", ...ADMIN }), true);
});

test("denial reasons distinguish channel restrictions from deployment approval", () => {
  for (const [meta, role, expected] of [
    [{ access: "admins" }, APPROVED, /restricted to admins/],
    [{ access: "none" }, ADMIN_AND_APPROVED, /restricted to named members/],
    [{}, UNKNOWN, /not approved to use ChannelGate/],
    [{ access: "approved" }, UNKNOWN, /not approved to use ChannelGate/],
  ]) {
    assert.equal(isAuthorized(meta, "U_DENIED", false, role), false);
    const reason = authorizationDenialReason(meta, false);
    assert.match(reason, expected);
    if (role.isApprovedUser) assert.doesNotMatch(reason, /not approved/);
  }
  for (const access of ["admins", "none", "approved"]) {
    const meta = { access };
    assert.equal(isAuthorized(meta, "U_DENIED_DM", true, UNKNOWN), false);
    assert.match(authorizationDenialReason(meta, true), /not approved to use ChannelGate/);
    assert.doesNotMatch(authorizationDenialReason(meta, true), /restricted to/);
  }
});

// Settings → Access: an unticked Use box excludes an approved member from ONE channel.
test("a per-channel exclusion refuses an approved member there, never an admin, and never in a DM", () => {
  const meta = { access: "approved", excludedUsers: ["U_OUT"] };
  assert.equal(isAuthorized(meta, "U_OUT", false, { isApprovedUser: true }), false);
  assert.equal(isAuthorized(meta, "U_IN", false, { isApprovedUser: true }), true);
  assert.equal(isAuthorized(meta, "U_OUT", false, { isAdminUser: true }), true, "admins cannot be excluded");
  assert.equal(isAuthorized(meta, "U_OUT", true, { isApprovedUser: true }), true, "a DM has no exclusion list");
  // The exclusion wins over a place on the named-members list for the same person.
  assert.equal(isAuthorized({ ...meta, allowedUsers: ["U_OUT"] }, "U_OUT", false, { isApprovedUser: true }), false);
  // A malformed list is ignored rather than trusted.
  assert.equal(isAuthorized({ access: "approved", excludedUsers: "U_OUT" }, "U_OUT", false, { isApprovedUser: true }), true);
});

// The refusal an excluded approved member reads says what is true: they ARE a ChannelGate user,
// and this conversation's own Access settings leave them out.
test("each denial branch, with the author's facts: excluded, admins-only, named members only, not a user", () => {
  const excluded = { access: "approved", excludedUsers: ["U_OUT"] };
  const facts = (authorId, role) => ({ authorId, ...role });
  // Excluded approved member: the new branch, never the "not approved" sentence.
  assert.equal(isAuthorized(excluded, "U_OUT", false, APPROVED), false);
  const out = authorizationDenialReason(excluded, false, facts("U_OUT", APPROVED));
  assert.match(out, /approved ChannelGate user, but this conversation's Access settings leave you out/);
  assert.match(out, /an admin or one of its managers/);
  assert.doesNotMatch(out, /not approved/);
  // The exclusion is the decisive reason even in a narrowed conversation.
  assert.match(authorizationDenialReason({ ...excluded, access: "admins" }, false, facts("U_OUT", APPROVED)), /leave you out/);
  // A person who is not a user yet, though listed as excluded, is told the truth about that.
  assert.match(authorizationDenialReason(excluded, false, facts("U_OUT", UNKNOWN)), /not approved to use ChannelGate/);
  // Someone else excluded says nothing about this author.
  assert.match(authorizationDenialReason({ access: "admins", excludedUsers: ["U_OTHER"] }, false, facts("U_OUT", APPROVED)), /restricted to admins/);
  // The policy branches are unchanged with the facts given.
  assert.match(authorizationDenialReason({ access: "admins" }, false, facts("U1", APPROVED)), /restricted to admins/);
  assert.match(authorizationDenialReason({ access: "none" }, false, facts("U1", APPROVED)), /restricted to named members/);
  assert.match(authorizationDenialReason({}, false, facts("U1", UNKNOWN)), /not approved to use ChannelGate/);
  // A direct message has no exclusion list, and a linked source DM neither.
  assert.match(authorizationDenialReason(excluded, true, facts("U_OUT", APPROVED)), /not approved/);
  assert.match(authorizationDenialReason({ ...excluded, workspaceLink: { isDM: true } }, false, facts("U_OUT", APPROVED)), /not approved/);
  // A linked source CHANNEL keeps its exclusion through a DM-shaped surface.
  assert.match(authorizationDenialReason({ ...excluded, workspaceLink: { isDM: false } }, true, facts("U_OUT", APPROVED)), /leave you out/);
});

// Linked execution surfaces inherit the source workspace's policy, including its DM semantics.
test("linked workspace authorization uses the source DM flag rather than the inbound surface", () => {
  for (const source of [
    { workspaceLink: { isDM: true } },
    { workspacePolicyIsDM: true },
  ]) {
    const meta = { ...source, access: "none", allowedUsers: ["UGUEST"], excludedUsers: ["UAPPROVED"] };
    assert.equal(isAuthorized(meta, "UAPPROVED", false, APPROVED), true, "source DMs ignore per-channel exclusions");
    assert.equal(isAuthorized(meta, "UGUEST", false, UNKNOWN), false, "a person who is not approved is refused in a source DM too");
    assert.match(authorizationDenialReason(meta, false), /not approved to use ChannelGate/);
  }
  for (const source of [
    { workspaceLink: { isDM: false } },
    { workspaceLink: {} },
    { workspacePolicyIsDM: false },
  ]) {
    const meta = { ...source, access: "admins", excludedUsers: ["UAPPROVED"] };
    assert.equal(isAuthorized(meta, "UAPPROVED", true, APPROVED), false, "source channel exclusions apply even through a DM-shaped execution surface");
    assert.match(authorizationDenialReason(meta, true), /restricted to admins/);
    assert.equal(isAuthorized({ ...meta, access: "none", allowedUsers: ["UNAMED"] }, "UNAMED", true, APPROVED), true, "the source channel's named members apply through a DM-shaped surface");
    assert.equal(isAuthorized({ ...meta, access: "none", allowedUsers: ["UGUEST"] }, "UGUEST", true, UNKNOWN), false);
    assert.match(authorizationDenialReason({ ...meta, access: "none" }, true), /restricted to named members/);
  }
  const conflicting = { workspaceLink: { isDM: false }, workspacePolicyIsDM: true, access: "none" };
  assert.equal(isAuthorized(conflicting, "UADMIN", true, ADMIN), false, "an explicit workspace link takes precedence over the policy hint");
  assert.match(authorizationDenialReason(conflicting, true), /restricted to named members/);
});
