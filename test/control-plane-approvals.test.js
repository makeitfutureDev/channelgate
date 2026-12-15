// Durable control-plane approvals (src/gateway/control-plane-approvals.js) and the tier-by-scope
// secret cards (src/gateway/secret-host-approvals.js) — operator decision 2026-10-07, minimum
// second-approval cards. The end-to-end gate (the stdio MCP server posting the saved action and
// the executor applying it) is test/mcp-control-plane-approval.test.js; this file pins the pieces
// that file cannot reach: the secret-argument stash across a restart, the action key, and who may
// click a secret's card.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const cp = await import("../src/gateway/control-plane-approvals.js");
const { approvalActionKey } = await import("../src/gateway/approval-requests.js");
const { translateRetiredCard } = await import("../src/db/retired-tool-cards-migration.ts");
const secretHost = await import("../src/gateway/secret-host-approvals.js");
const scoped = await import("../src/config/scoped-env.js");
const { patchChannelEnv } = await import("../src/config/channel-env.js");
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");

const SLUG = "cp-approvals";
const CHANNEL = "C_CP_APPROVALS";
const ADMIN = "U_CP_ADMIN";
const MEMBER = "U_CP_MEMBER";
const OTHER = "U_CP_OTHER"; // approved, works in the channel, owns nothing here
const STRANGER = "U_CP_STRANGER";

await setUser(ADMIN, { name: "CP Admin", approved: true, isAdmin: true });
await setUser(MEMBER, { name: "CP Member", approved: true, isAdmin: false });
await setUser(OTHER, { name: "CP Other", approved: true, isAdmin: false });
const entry = await upsertChannelEntry(CHANNEL, { name: SLUG, type: "channel", isDM: false });
await saveChannelMeta(entry.slug, { ...(await getChannelMeta(entry.slug)), channelId: CHANNEL, access: "approved" });

const ctx = { channelId: CHANNEL, slug: SLUG, createdBy: ADMIN, threadKey: "1700000000.000100" };

test("a secret argument never rides the saved action: it is stashed under the approval id and a restart loses it loudly", async () => {
  // skill_sources action `add` (formerly add_skill_source): a peer gateway's token is the one
  // secret argument of the action; the persisted row never holds it.
  const action = cp.buildControlPlaneAction(ctx, { tool: "skill_sources", args: { action: "add", kind: "gateway", url: "https://peer.example", token: "peer-token-value", mode: "review" }, tier: "admin" });
  const { action: stored, secrets } = cp.splitControlPlaneSecrets(action);
  assert.deepEqual(stored.args, { action: "add", kind: "gateway", url: "https://peer.example", mode: "review" });
  assert.deepEqual(stored.secretArgNames, ["token"]);
  assert.deepEqual(secrets, { token: "peer-token-value" });
  assert.doesNotMatch(JSON.stringify(stored), /peer-token-value/, "the persisted row carries no token");
  // No token given → nothing stashed, nothing recorded.
  const plain = cp.splitControlPlaneSecrets(cp.buildControlPlaneAction(ctx, { tool: "skill_sources", args: { action: "add", kind: "github", url: "https://github.com/x/y" }, tier: "admin" }));
  assert.equal(plain.secrets, null);
  assert.deepEqual(plain.action.secretArgNames, []);

  cp.stashControlPlaneSecrets("appr-1", secrets);
  assert.deepEqual(cp.takeControlPlaneSecrets("appr-1"), { token: "peer-token-value" });
  assert.equal(cp.takeControlPlaneSecrets("appr-1"), null, "taken once");

  // After a restart the stash is empty: the executor names the remedy instead of adding a
  // half-formed source.
  const calls = [];
  cp.setControlPlaneInvoker(async (call) => { calls.push(call); return { ok: true, text: "✅ added" }; });
  try {
    const lost = await cp.executeControlPlaneApproval({ id: "appr-2", status: "executing", channelId: CHANNEL, slug: SLUG, authorId: ADMIN, decidedBy: ADMIN, action: stored });
    assert.equal(lost.ok, false);
    assert.match(lost.error, /`token` given with this request was not kept across a gateway restart\. Call skill_sources \(action `add`\) again/);
    assert.equal(calls.length, 0, "nothing was invoked");
    // Re-armed (the same exact request after the restart re-stashes it): applied with the token.
    cp.stashControlPlaneSecrets("appr-3", secrets);
    const applied = await cp.executeControlPlaneApproval({ id: "appr-3", status: "executing", channelId: CHANNEL, slug: SLUG, authorId: ADMIN, decidedBy: ADMIN, action: stored });
    assert.equal(applied.ok, true, applied.error);
    assert.equal(calls[0].tool, "skill_sources");
    assert.deepEqual(calls[0].args, { action: "add", kind: "gateway", url: "https://peer.example", mode: "review", token: "peer-token-value" });
    assert.equal(calls[0].authorId, ADMIN);
    assert.match(applied.message, /added/);
  } finally {
    cp.__resetControlPlaneApprovals();
  }
});

test("a saved call that opened a conversation hands the settled card that conversation, never anything else", async () => {
  const action = cp.buildControlPlaneAction(ctx, { tool: "code_channel", args: { action: "open", task: "Fix the export" }, tier: "owner" });
  const record = { id: "appr-open", status: "executing", channelId: CHANNEL, slug: SLUG, authorId: ADMIN, decidedBy: ADMIN, action };
  try {
    cp.setControlPlaneInvoker(async () => ({ ok: true, text: "✅ Opened code channel #fix-export for: Fix the export", opened: { conversationId: "C0CODE", label: "Open the code channel" } }));
    const applied = await cp.executeControlPlaneApproval(record);
    assert.equal(applied.ok, true, applied.error);
    assert.deepEqual(applied.opened, { conversationId: "C0CODE", label: "Open the code channel" });
    // A malformed hand-over is dropped, the outcome otherwise unchanged.
    cp.setControlPlaneInvoker(async () => ({ ok: true, text: "✅ done", opened: { conversationId: "<#C0CODE>" } }));
    const plain = await cp.executeControlPlaneApproval(record);
    assert.equal(plain.ok, true);
    assert.equal("opened" in plain, false);
  } finally {
    cp.__resetControlPlaneApprovals();
  }
});

test("a card saved under add_skill_source before the upgrade is refused at the click, token or not, and runs nothing", async () => {
  // A row as the earlier release saved it: the token split off, its name recorded.
  const stored = { ...cp.buildControlPlaneAction(ctx, { tool: "add_skill_source", args: { kind: "gateway", url: "https://peer.example", mode: "review" }, tier: "admin" }), secretArgNames: ["token"] };
  assert.equal(Object.hasOwn(cp.SECRET_ARGS, "add_skill_source"), false, "no card is saved under the retired name any more");
  const calls = [];
  cp.setControlPlaneInvoker(async (call) => { calls.push(call); return { ok: true, text: "✅ added" }; });
  try {
    const refusal = "This request was saved under `add_skill_source`, which became `skill_sources` in 0.7.3, and is no longer applied under the old name. Ask again; nothing was changed.";
    const lost = await cp.executeControlPlaneApproval({ id: "appr-old-1", status: "executing", channelId: CHANNEL, slug: SLUG, authorId: ADMIN, decidedBy: ADMIN, action: stored });
    assert.deepEqual(lost, { ok: false, error: refusal });
    cp.stashControlPlaneSecrets("appr-old-2", { token: "peer-token-value" });
    const kept = await cp.executeControlPlaneApproval({ id: "appr-old-2", status: "executing", channelId: CHANNEL, slug: SLUG, authorId: ADMIN, decidedBy: ADMIN, action: stored });
    assert.deepEqual(kept, { ok: false, error: refusal }, "a kept token does not apply the old name either");
    assert.equal(calls.length, 0, "nothing was invoked");
    // The update's migration (src/db/retired-tool-cards-migration.ts) translates such a pending row
    // to skill_sources action `add`, still naming the token it never kept: the click then says to
    // ask again instead of adding a source without it.
    const translation = translateRetiredCard("add_skill_source", stored.args);
    assert.deepEqual(translation, { tool: "skill_sources", args: { kind: "gateway", url: "https://peer.example", mode: "review", action: "add" } });
    const migrated = { ...stored, tool: translation.tool, args: translation.args };
    const notKept = await cp.executeControlPlaneApproval({ id: "appr-old-3", status: "executing", channelId: CHANNEL, slug: SLUG, authorId: ADMIN, decidedBy: ADMIN, action: migrated });
    assert.match(notKept.error, /`token` given with this request was not kept across a gateway restart\. Call skill_sources \(action `add`\) again/);
    assert.equal(calls.length, 0, "nothing was invoked");
  } finally {
    cp.__resetControlPlaneApprovals();
  }
});

test("a card the update closed for a retired tool name is marked with the exported prefix and answers its own notice", async () => {
  const { RETIRED_TOOL_CARD_PREFIX } = await import("../src/db/retired-tool-cards-migration.ts");
  const { replacedCardNotice } = await import("../src/gateway/user-approval-requests.ts");
  assert.equal(cp.RETIRED_TOOL_CARD_PREFIX, RETIRED_TOOL_CARD_PREFIX);
  assert.equal(replacedCardNotice({ status: "failed", error: `${cp.RETIRED_TOOL_CARD_PREFIX} saved under \`set_channel_bash\`` }), cp.RETIRED_TOOL_CARD_NOTICE);
  assert.equal(cp.RETIRED_TOOL_CARD_NOTICE, "This request was made with a tool name retired in 0.7.3 and decides nothing any more. Ask the agent again.");
});

test("the executor fails closed without an invoker, and a refusal from the handler is a failure, not a consumed success", async () => {
  cp.__resetControlPlaneApprovals();
  const action = cp.buildControlPlaneAction(ctx, { tool: "change_setting", args: { key: "posture.mode", value: "admin" }, tier: "admin" });
  const record = { id: "appr-4", status: "executing", channelId: CHANNEL, slug: SLUG, authorId: ADMIN, decidedBy: ADMIN, action };
  const unwired = await cp.executeControlPlaneApproval(record);
  assert.equal(unwired.ok, false);
  assert.match(unwired.error, /cannot apply saved control-plane approvals right now/);
  cp.setControlPlaneInvoker(async () => ({ ok: true, text: "🚫 Only admins can change this channel's admin mode." }));
  try {
    const refused = await cp.executeControlPlaneApproval(record);
    assert.equal(refused.ok, false);
    assert.match(refused.error, /Only admins/);
    // Wrong tier value, not-executing rows and foreign kinds are refused before any invocation.
    assert.match((await cp.executeControlPlaneApproval({ ...record, status: "pending" })).error, /Invalid saved/);
    assert.match((await cp.executeControlPlaneApproval({ ...record, action: { ...action, tier: "root" } })).error, /Invalid saved/);
    assert.match((await cp.executeControlPlaneApproval({ ...record, action: { ...action, kind: "secret_host" } })).error, /Invalid saved/);
    assert.throws(() => cp.buildControlPlaneAction(ctx, { tool: "x", tier: "root" }), /Unknown approval tier/);
  } finally {
    cp.__resetControlPlaneApprovals();
  }
});

test("the executor checks the clicker's tier: owner, member, manager", async () => {
  cp.__resetControlPlaneApprovals();
  const calls = [];
  cp.setControlPlaneInvoker(async (call) => { calls.push(call); return { ok: true, text: "✅ done" }; });
  try {
    const owner = cp.buildControlPlaneAction({ ...ctx, createdBy: MEMBER }, { tool: "change_credential", args: { type: "secret", name: "MINE", mode: "readable" }, tier: "owner" });
    const ownerRecord = { id: "o1", status: "executing", channelId: CHANNEL, slug: SLUG, authorId: MEMBER, action: owner };
    assert.match((await cp.executeControlPlaneApproval({ ...ownerRecord, decidedBy: OTHER })).error, /Only you \(the requester\) can approve this/);
    assert.equal((await cp.executeControlPlaneApproval({ ...ownerRecord, decidedBy: MEMBER })).ok, true, "the owner's own click");
    assert.equal((await cp.executeControlPlaneApproval({ ...ownerRecord, decidedBy: ADMIN })).ok, true, "an admin can always");

    const member = cp.buildControlPlaneAction({ ...ctx, createdBy: MEMBER }, { tool: "change_credential", args: { type: "secret", name: "CHAN", mode: "readable", scope: "conversation" }, tier: "" });
    const memberRecord = { id: "m1", status: "executing", channelId: CHANNEL, slug: SLUG, authorId: MEMBER, action: member };
    assert.match((await cp.executeControlPlaneApproval({ ...memberRecord, decidedBy: STRANGER })).error, /Only anyone working in this channel can approve this/);
    assert.equal((await cp.executeControlPlaneApproval({ ...memberRecord, decidedBy: OTHER })).ok, true, "another member working here");

    await saveChannelMeta(SLUG, { ...(await getChannelMeta(SLUG)), manageAccess: "admins" });
    const manage = cp.buildControlPlaneAction(ctx, { tool: "change_setting", args: { key: "posture.skillSwap", value: "on" }, tier: "manage" });
    const manageRecord = { id: "g1", status: "executing", channelId: CHANNEL, slug: SLUG, authorId: ADMIN, action: manage };
    assert.match((await cp.executeControlPlaneApproval({ ...manageRecord, decidedBy: MEMBER })).error, /Only one of this channel's managers/);
    await saveChannelMeta(SLUG, { ...(await getChannelMeta(SLUG)), manageAccess: "members" });
    assert.equal((await cp.executeControlPlaneApproval({ ...manageRecord, decidedBy: MEMBER })).ok, true, "members manage where the channel lets them");
    // The requester's authority is re-checked too: a manager-tier row whose requester lost it.
    await saveChannelMeta(SLUG, { ...(await getChannelMeta(SLUG)), manageAccess: "admins" });
    const lapsed = { ...manageRecord, authorId: MEMBER, action: { ...manage, authorId: MEMBER }, decidedBy: ADMIN };
    assert.match((await cp.executeControlPlaneApproval(lapsed)).error, /requester no longer manages/);
    assert.equal(calls.length, 4, "owner, admin, other member, managing member — and nothing for the refusals");
    // The saved call still runs AS the requester, and carries who clicked so its audit names both.
    assert.deepEqual(calls.map((c) => [c.authorId, c.approvedBy]), [[MEMBER, MEMBER], [MEMBER, ADMIN], [MEMBER, OTHER], [ADMIN, MEMBER]]);
  } finally {
    cp.__resetControlPlaneApprovals();
    await saveChannelMeta(SLUG, { ...(await getChannelMeta(SLUG)), manageAccess: "members" });
  }
});

test("a card stricter than who may ask: the requester is held to their own tier, the clicker to the card's", async () => {
  // A person's own SSH access (mcp/gateway-server.js): anyone admitted may ask, one of the
  // channel's managers clicks. The saved call records requesterTier "" for exactly that.
  cp.__resetControlPlaneApprovals();
  const calls = [];
  cp.setControlPlaneInvoker(async (call) => { calls.push(call); return { ok: true, text: "✅ may now SSH" }; });
  const before = await getChannelMeta(SLUG);
  try {
    await saveChannelMeta(SLUG, { ...before, manageAccess: "admins", access: "approved" });
    const action = cp.buildControlPlaneAction({ ...ctx, createdBy: MEMBER }, { tool: "channel_ssh", args: { action: "grant" }, tier: "manage", requesterTier: "" });
    assert.equal(action.requesterTier, "");
    assert.equal(action.tier, "manage");
    const record = { id: "s1", status: "executing", channelId: CHANNEL, slug: SLUG, authorId: MEMBER, action };
    // The requester's own click and a fellow member's are not a manager's.
    for (const clicker of [MEMBER, OTHER, STRANGER]) {
      assert.match((await cp.executeControlPlaneApproval({ ...record, decidedBy: clicker })).error, /Only one of this channel's managers \(or an admin\) can approve this/);
    }
    assert.equal(calls.length, 0);
    // A manager's click applies it AS the non-manager requester.
    const applied = await cp.executeControlPlaneApproval({ ...record, decidedBy: ADMIN });
    assert.equal(applied.ok, true, applied.error);
    assert.deepEqual(calls.map((c) => [c.tool, c.authorId, c.approvedBy]), [["channel_ssh", MEMBER, ADMIN]]);
    // Without the recorded requester tier the same row would demand a manager of the requester.
    const { requesterTier: _dropped, ...strict } = action;
    assert.match((await cp.executeControlPlaneApproval({ ...record, action: strict, decidedBy: ADMIN })).error, /requester no longer manages this channel/);
    // The requester must still be allowed here when the click lands.
    await saveChannelMeta(SLUG, { ...(await getChannelMeta(SLUG)), access: "admins" });
    assert.match((await cp.executeControlPlaneApproval({ ...record, decidedBy: ADMIN })).error, /requester is no longer authorized in this channel/);
    assert.equal(calls.length, 1);
    // Equal tiers are not recorded twice, and an unknown requester tier is refused when built.
    assert.equal(Object.hasOwn(cp.buildControlPlaneAction(ctx, { tool: "set_channel_bash", args: {}, tier: "manage", requesterTier: "manage" }), "requesterTier"), false);
    assert.throws(() => cp.buildControlPlaneAction(ctx, { tool: "x", tier: "manage", requesterTier: "root" }), /Unknown requester tier/);
  } finally {
    cp.__resetControlPlaneApprovals();
    await saveChannelMeta(SLUG, before);
  }
});

test("the action key tells exact calls apart and ignores argument order", () => {
  const base = cp.buildControlPlaneAction(ctx, { tool: "add_org_skills", args: { slugs: ["a", "b"] }, tier: "admin" });
  assert.equal(approvalActionKey(base), approvalActionKey({ ...base }));
  assert.notEqual(approvalActionKey(base), approvalActionKey({ ...base, args: { slugs: ["a"] } }), "different arguments");
  assert.notEqual(approvalActionKey(base), approvalActionKey({ ...base, tool: "remove_org_skills" }), "different tool");
  assert.notEqual(approvalActionKey(base), approvalActionKey({ ...base, authorId: MEMBER }), "different requester");
  const ordered = cp.buildControlPlaneAction(ctx, { tool: "update_skill_template", args: { template: "dev", add: ["x"] }, tier: "admin" });
  const reordered = cp.buildControlPlaneAction(ctx, { tool: "update_skill_template", args: { add: ["x"], template: "dev" }, tier: "admin" });
  assert.equal(approvalActionKey(ordered), approvalActionKey(reordered));
});

test("a secret's host card is approved by its scope's tier: admin, anyone in the channel, or the owner", async () => {
  assert.deepEqual(["organization", "channel", "personal"].map(secretHost.secretHostTier), ["admin", "", "owner"]);
  const metaBefore = await getChannelMeta(SLUG);
  await saveChannelMeta(SLUG, { ...metaBefore, env: patchChannelEnv(metaBefore.env || {}, { set: { name: "CHAN_PAY", value: "chan-pay-value-1234567" } }) });
  await scoped.patchUserEnv(MEMBER, { set: { name: "MY_PAY", value: "my-pay-value-1234567" } });
  try {
    const chanEntry = await scoped.getSecretEntry({ scope: "channel", slug: SLUG, name: "CHAN_PAY" });
    const chan = { kind: secretHost.SECRET_HOST_ACTION, channelId: CHANNEL, slug: SLUG, authorId: MEMBER, threadKey: "1.1", secretName: "CHAN_PAY", scope: "channel", ownerId: "", host: "api.pay.example", entrySetAt: chanEntry.setAt };
    const chanRecord = { id: "s1", status: "executing", channelId: CHANNEL, slug: SLUG, authorId: MEMBER, action: chan };
    assert.match((await secretHost.executeSecretHostApproval({ ...chanRecord, decidedBy: STRANGER })).error, /Only someone working in this channel/);
    const byOther = await secretHost.executeSecretHostApproval({ ...chanRecord, decidedBy: OTHER });
    assert.equal(byOther.ok, true, byOther.error);
    assert.deepEqual((await scoped.getSecretEntry({ scope: "channel", slug: SLUG, name: "CHAN_PAY" })).approvedHosts, ["api.pay.example"]);

    const mineEntry = await scoped.getSecretEntry({ scope: "personal", userId: MEMBER, name: "MY_PAY" });
    const mine = { ...chan, secretName: "MY_PAY", scope: "personal", ownerId: MEMBER, host: "api.mine.example", entrySetAt: mineEntry.setAt };
    const mineRecord = { ...chanRecord, id: "s2", action: mine };
    assert.match((await secretHost.executeSecretHostApproval({ ...mineRecord, decidedBy: OTHER })).error, /Only the owner of a personal secret/);
    const byOwner = await secretHost.executeSecretHostApproval({ ...mineRecord, decidedBy: MEMBER });
    assert.equal(byOwner.ok, true, byOwner.error);
    assert.deepEqual((await scoped.getSecretEntry({ scope: "personal", userId: MEMBER, name: "MY_PAY" })).approvedHosts, ["api.mine.example"]);
  } finally {
    await saveChannelMeta(SLUG, { ...(await getChannelMeta(SLUG)), env: metaBefore.env || {} });
    await scoped.patchUserEnv(MEMBER, { remove: "MY_PAY" });
  }
});
