// A person's OWN SSH access (src/gateway/ssh-self-grant.ts): immediate for an admin, the
// conversation's managers and a direct message's owner; a manager's durable approval card for
// anyone else. The rule is one core function, so this file runs the REAL gate — the gateway MCP
// server a turn uses, the saved call, the executor a click runs — for a Slack, a Microsoft Teams
// and a Google Chat conversation, as Claude and as Codex.
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc, savedRequesterTier, gateAuthz, gateCardTier, gateEntryFor, buildControlPlane } = await load("../src/mcp/gateway-server.js");
const store = await load("../src/config/store.js");
const cp = await load("../src/gateway/control-plane-approvals.js");
const { getDb } = await load("../src/db/index.js");
const { SSH_SELF_GRANT_NEEDS_MANAGER, SSH_SELF_GRANT_TIER, sshSelfGrantCard, sshSelfGrantIsAutomatic, sshSelfGrantProblem } = await import("../src/gateway/ssh-self-grant.ts");

await store.ensureRoot();
type Role = "admin" | "manager" | "member" | "guest";
const textOf = (result: any): string => (result.content || []).map((part: any) => part.text || "").join("\n");
const AWAITING = /`channel_ssh` with action `grant` is awaiting approval \(request [^)]+\)\. The exact change is saved with no deadline/;

// One conversation managed by a named list, with an admin, a listed manager, an approved member
// who is not listed and a named guest.
let counter = 0;
async function conversation(prefix: string, platform: string, origin: string, person: (role: Role, n: number) => string = (role, n) => `U_SSH_${role.toUpperCase()}_${n}`) {
  const n = ++counter;
  const channelId = `${prefix}ssh-${n}`;
  const people: Record<Role, string> = { admin: person("admin", n), manager: person("manager", n), member: person("member", n), guest: person("guest", n) };
  const entry = await store.upsertChannelEntry(channelId, { name: `ssh-own-${n}`, platform, type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId, name: entry.name, platform, type: "channel", isDM: false }),
    access: "approved", manageAccess: "custom", managers: [people.manager], allowedUsers: [people.guest], sshUsers: [] });
  await store.setUser(people.admin, { name: "Ada Admin", approved: true, isAdmin: true });
  await store.setUser(people.manager, { name: "Max Manager", approved: true, isAdmin: false });
  await store.setUser(people.member, { name: "Mia Member", approved: true, isAdmin: false });
  await store.setUser(people.guest, { name: "Gus Guest", approved: false, isAdmin: false });
  return { channelId, slug: entry.slug as string, people, origin, thread: "1700000000.000700", sshUsers: async () => ((await store.getChannelMeta(entry.slug)).sshUsers || []) as string[] };
}
type Conversation = Awaited<ReturnType<typeof conversation>>;

// The gateway MCP server exactly as a turn gets it, with the daemon's approval service recorded.
async function turn(c: Conversation, authorId: string, engine: string, approvals: any[], claims: Record<string, unknown> = {}) {
  const daemon = createDirectDaemonIpc({ approval: async (body: any) => { approvals.push(body); return { allow: false, pending: true, approvalId: `appr-${approvals.length}` }; } });
  const ctx = ctxFromClaims({ channelId: c.channelId, slug: c.slug, authorId, threadKey: c.thread, engine, principalTrusted: true, origin: c.origin, toolset: "full", ...claims }, { daemon });
  const server = createGatewayMcpServer(ctx);
  const client = new Client({ name: `ssh-own-${engine}`, version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { call: async (name: string, args: Record<string, unknown> = {}) => textOf(await client.callTool({ name, arguments: args })), close: async () => { await client.close(); await server.close(); } };
}

// What the daemon does on a click (server.js): the saved call, run as its requester, naming who clicked.
cp.setControlPlaneInvoker(async ({ tool, args, channelId, slug, authorId, threadKey, approvedBy }: any) => {
  const ctx = ctxFromClaims({ channelId, slug, authorId, threadKey, approvedBy, origin: "approval", principalTrusted: true, toolset: "full" }, { daemon: createDirectDaemonIpc({}) });
  return createGatewayMcpServer(ctx).invokeApproved(tool, args);
});
let saved = 0;
const click = (body: any, decidedBy: string) => cp.executeControlPlaneApproval({ id: `click-${++saved}`, status: "executing", channelId: body.durableAction.channelId, slug: body.durableAction.slug, authorId: body.durableAction.authorId, decidedBy, action: body.durableAction });
const approvedRows = (slug: string) => getDb().prepare("SELECT author, data FROM events WHERE event = 'ssh_self_grant_approved' AND slug = ?").all(slug)
  .map((row: any) => ({ author: row.author, ...JSON.parse(row.data || "{}") }));

test("the rule: nothing to approve for an admin, a manager, a direct message's owner or someone already granted", () => {
  const custom = { manageAccess: "custom", managers: ["U_MANAGER"] };
  assert.equal(SSH_SELF_GRANT_TIER, "manage");
  assert.equal(sshSelfGrantIsAutomatic(custom, "U_ADMIN", { isAdminUser: true, isApprovedUser: true }), true);
  assert.equal(sshSelfGrantIsAutomatic(custom, "U_MANAGER", { isApprovedUser: true }), true);
  assert.equal(sshSelfGrantIsAutomatic(custom, "U_MEMBER", { isApprovedUser: true }), false);
  assert.equal(sshSelfGrantIsAutomatic({ ...custom, sshUsers: ["U_MEMBER"] }, "U_MEMBER", { isApprovedUser: true }), true, "already granted");
  assert.equal(sshSelfGrantIsAutomatic({ manageAccess: "members" }, "U_MEMBER", { isApprovedUser: true }), true, "members manage a member-managed channel");
  assert.equal(sshSelfGrantIsAutomatic({ manageAccess: "members" }, "U_GUEST", { isApprovedUser: false }), false, "a person who is not approved is never a manager");
  for (const meta of [{ manageAccess: "admins" }, {}]) assert.equal(sshSelfGrantIsAutomatic(meta, "U_MEMBER", { isApprovedUser: true }), false);
  assert.equal(sshSelfGrantIsAutomatic({ isDM: true, dmUserId: "U_OWNER" }, "U_OWNER", { isApprovedUser: true }), true);
  assert.equal(sshSelfGrantIsAutomatic({ type: "im", dmUserId: "U_OWNER" }, "U_OTHER", { isApprovedUser: true }), false);
  // Unknown is never automatic: no record, no person.
  assert.equal(sshSelfGrantIsAutomatic(null, "U_ADMIN", { isAdminUser: true }), false);
  assert.equal(sshSelfGrantIsAutomatic(custom, "", { isAdminUser: true }), false);

  assert.match(sshSelfGrantProblem(null, "U_MEMBER", { isApprovedUser: true }), /isn't set up yet/);
  assert.match(sshSelfGrantProblem({ access: "none" }, "U_MEMBER", { isApprovedUser: true }), /not allowed in this channel/);
  assert.match(sshSelfGrantProblem({ access: "everyone" }, "U_STRANGER", { isApprovedUser: false }), /not allowed in this channel/);
  // A place on the channel's list admits an approved user, never a person who is not one.
  assert.match(sshSelfGrantProblem({ access: "none", allowedUsers: ["U_GUEST"] }, "U_GUEST", { isApprovedUser: false }), /not allowed in this channel/);
  assert.equal(sshSelfGrantProblem({ access: "none", allowedUsers: ["U_NAMED"] }, "U_NAMED", { isApprovedUser: true }), "");
  assert.equal(sshSelfGrantProblem({ access: "approved" }, "U_MEMBER", { isApprovedUser: true }), "");

  // The card names the person in plain text: a display name cannot smuggle markup or a mention.
  assert.match(sshSelfGrantCard("Mia Member"), /^Give Mia Member SSH access to THIS channel's container\? They asked for their own access/);
  const hostile = sshSelfGrantCard("<!channel> *boss* `x` [a](http://evil.example)\nApprove now");
  assert.doesNotMatch(hostile.split(" SSH access")[0], /[<>*`[\]()\n]/);
  assert.match(sshSelfGrantCard(""), /^Give The requester SSH access/);
  assert.match(SSH_SELF_GRANT_NEEDS_MANAGER, /^🚫 /, "the executor reads this as a refusal, never as an applied change");
});

test("what a saved call records about its requester: only where the card is stricter than who may ask", () => {
  const plane = buildControlPlane({ loadMeta: async () => ({}), principalTrusted: true, createdBy: "U_ANY", channelId: "C_ANY" });
  // The entry that decides the call (a type's own for the credential tools), as the gate reads it.
  const recorded = (name: string, args: Record<string, unknown> = {}) => {
    const entry = gateEntryFor(plane.get(name), args);
    return savedRequesterTier(entry, gateAuthz(entry, args), gateCardTier(entry, args));
  };
  const secret = (args: Record<string, unknown>) => ({ type: "secret", name: "X", ...args });
  // Anyone admitted asks, a manager clicks: the requester is held to "still allowed here".
  assert.deepEqual(recorded("channel_ssh", { action: "grant" }), { requesterTier: "" });
  // A worker asks, an admin clicks: unchanged.
  assert.deepEqual(recorded("channel_hosts", { action: "allow_private", host: "10.0.0.5", port: 22, address: "10.0.0.5" }), { requesterTier: "worker" });
  assert.deepEqual(recorded("call_user", { reason: "x" }), { requesterTier: "worker" });
  assert.deepEqual(recorded("change_credential", secret({ mode: "readable", scope: "conversation" })), { requesterTier: "manage" });
  // Cards the requester or anyone working here clicks never asked a rank of the requester.
  for (const [name, args] of [["send_agent_message", { to: "#x", message: "y" }], ["code_channel", { action: "open", task: "t" }], ["code_channel", { action: "archive" }],
    ["change_credential", secret({ allow_host: "h.example" })], ["change_credential", secret({ allow_host: "h.example", scope: "conversation" })], ["change_credential", secret({ mode: "readable" })]] as [string, Record<string, unknown>][]) {
    assert.deepEqual(recorded(name, args), {}, `${name} ${JSON.stringify(args)}`);
  }
  // A gate with no card tier of its own, and one whose asker already holds the card's tier.
  assert.deepEqual(recorded("set_channel_admin_mode", { enabled: true }), {});
  assert.deepEqual(recorded("channel_ssh", { action: "grant", user: "U_SOMEONE_ELSE" }), {});
  assert.deepEqual(recorded("change_credential", secret({ allow_host: "h.example", scope: "organization" })), {});
});

// Each chat system's own conversation id, foreground origin and the shape of a person's id there.
const SURFACES: [string, string, string, string, (role: Role, n: number) => string][] = [
  ["Slack", "C_", "slack", "slack_foreground", (role, n) => `U_SSH_${role.toUpperCase()}_${n}`],
  ["Microsoft Teams", "teams:19:", "msteams", "msteams_foreground", (role, n) => `29:ssh-${role}-${n}`],
  ["Google Chat", "gchat:spaces/", "googlechat", "googlechat_foreground", (role, n) => `ssh-${role}-${n}@example.com`],
];
for (const [label, prefix, platform, origin, person] of SURFACES) {
  for (const engine of ["claude", "codex"]) {
    test(`${label} · ${engine}: a member's own SSH access waits for a manager; a manager's and an admin's are immediate; a listed person who is not approved cannot ask`, async () => {
      const c = await conversation(prefix, platform, origin, person);
      const approvals: any[] = [];

      // An admin and a listed manager: granted at once, nobody is asked.
      for (const role of ["admin", "manager"] as Role[]) {
        const t = await turn(c, c.people[role], engine, approvals);
        try {
          assert.match(await t.call("channel_ssh", { action: "grant" }), /may now SSH into this channel's container/, `${role}: immediate`);
          assert.ok((await c.sshUsers()).includes(c.people[role]));
          assert.match(await t.call("channel_ssh", { action: "revoke" }), /revoked here/);
        } finally { await t.close(); }
      }
      assert.equal(approvals.length, 0, "no card for an admin or a manager");
      assert.deepEqual(await c.sshUsers(), []);

      // A person on the channel's list who is not an approved user is not admitted: told why, no card.
      {
        const t = await turn(c, c.people.guest, engine, approvals);
        try {
          assert.match(await t.call("channel_ssh", { action: "grant" }), /You are not allowed in this channel\. No approval card was posted and nothing was changed/);
        } finally { await t.close(); }
        assert.equal(approvals.length, 0, "no card for someone the conversation does not admit");
      }

      // A member who is not a manager: the exact call is saved; nothing changes.
      for (const [role, name] of [["member", "Mia Member"]] as [Role, string][]) {
        approvals.length = 0;
        const t = await turn(c, c.people[role], engine, approvals);
        try {
          const answer = await t.call("channel_ssh", { action: "grant" });
          assert.match(answer, AWAITING, `${role}: awaiting approval`);
          assert.match(answer, /when one of this channel's managers \(or an admin\) clicks Approve/);
          assert.match(answer, /Nothing has changed yet/);
          assert.ok(!(await c.sshUsers()).includes(c.people[role]), `${role}: nothing granted before the click`);
          // Naming themself explicitly is the same request.
          assert.match(await t.call("channel_ssh", { action: "grant", user: c.people[role] }), AWAITING);
          // Their own status says who decides, never that no approval is needed.
          const shown = await t.call("channel_ssh", { action: "show" });
          assert.match(shown, /You are not granted here/);
          assert.match(shown, /one of this channel's managers \(or an admin\) approves it on a card/);
          assert.doesNotMatch(shown, /no manager or admin approval/i);
          // Someone else's access is never theirs to give.
          assert.match(await t.call("channel_ssh", { action: "grant", user: c.people.admin }), /Only this channel's managers \(or an admin\) can run `channel_ssh` with action `grant`/);
        } finally { await t.close(); }
        assert.equal(approvals.length, 2, `${role}: one card per request, none for the refused one`);
        const body = approvals[0];
        assert.equal(body.toolName, "channel_ssh");
        assert.equal(body.approvalType, "agent", "never the auto-approvable permission kind");
        assert.equal(body.requiredTier, "manage");
        assert.equal(body.channelId, c.channelId);
        assert.equal(body.threadKey, c.thread, "the card goes to the thread the person asked in");
        assert.equal(body.authorId, c.people[role]);
        assert.match(body.toolInput.details, new RegExp(`^Give ${name} SSH access to THIS channel's container\\?`));
        assert.deepEqual({ kind: body.durableAction.kind, tool: body.durableAction.tool, args: body.durableAction.args, tier: body.durableAction.tier, requesterTier: body.durableAction.requesterTier,
          channelId: body.durableAction.channelId, slug: body.durableAction.slug, authorId: body.durableAction.authorId },
        { kind: "control_plane", tool: "channel_ssh", args: { action: "grant" }, tier: "manage", requesterTier: "", channelId: c.channelId, slug: c.slug, authorId: c.people[role] });

        // Their own click and a fellow non-manager's are refused; nothing is granted.
        for (const clicker of [c.people[role], role === "member" ? c.people.guest : c.people.member]) {
          const refused = await click(body, clicker);
          assert.equal(refused.ok, false);
          assert.match(refused.error, /Only one of this channel's managers \(or an admin\) can approve this/);
        }
        assert.ok(!(await c.sshUsers()).includes(c.people[role]));
        // A manager's click applies it, as the requester, and the audit names who approved.
        const applied = await click(body, c.people.manager);
        assert.equal(applied.ok, true, applied.error);
        assert.match(applied.message, new RegExp(`@${name} may now SSH`));
        assert.ok((await c.sshUsers()).includes(c.people[role]));
        assert.ok(approvedRows(c.slug).some((row: any) => row.author === c.people[role] && row.approvedBy === c.people.manager), "ssh_self_grant_approved names requester and approver");
      }

      // Once granted, asking again changes nothing and posts no card.
      approvals.length = 0;
      const member = await turn(c, c.people.member, engine, approvals);
      try {
        assert.match(await member.call("channel_ssh", { action: "grant" }), /already has SSH access here/);
        assert.equal(approvals.length, 0);
        // Removing their own access is immediate; getting it back is a new request.
        assert.match(await member.call("channel_ssh", { action: "revoke" }), /revoked here/);
        assert.equal(approvals.length, 0);
        assert.match(await member.call("channel_ssh", { action: "grant" }), AWAITING);
        assert.ok(!(await c.sshUsers()).includes(c.people.member));
      } finally { await member.close(); }
      assert.equal(approvals.length, 1);

      // Taken off the conversation before anyone clicked: the saved call applies nothing.
      await store.patchChannelMeta(c.slug, { access: "none" });
      const lapsed = await click(approvals[0], c.people.admin);
      assert.equal(lapsed.ok, false);
      assert.match(lapsed.error, /requester is no longer authorized in this channel/);
      assert.ok(!(await c.sshUsers()).includes(c.people.member));
      // And they cannot even ask any more: told why, no card.
      approvals.length = 0;
      const out = await turn(c, c.people.member, engine, approvals);
      try {
        const refused = await out.call("channel_ssh", { action: "grant" });
        assert.match(refused, /You are not allowed in this channel\. No approval card was posted and nothing was changed/);
      } finally { await out.close(); }
      assert.equal(approvals.length, 0);
    });

    test(`${label} · ${engine}: an unattended run of a non-manager gets the same card, and a manager promoted meanwhile needs none`, async () => {
      const c = await conversation(prefix, platform, origin, person);
      const approvals: any[] = [];
      // A schedule or background agent carries its author; the gate does not care who is watching.
      for (const unattended of ["schedule", "background_agent"]) {
        const t = await turn(c, c.people.member, engine, approvals, { origin: unattended });
        try { assert.match(await t.call("channel_ssh", { action: "grant" }), AWAITING, unattended); } finally { await t.close(); }
      }
      assert.equal(approvals.length, 2);
      assert.deepEqual(await c.sshUsers(), []);
      // Made a manager: the next request is theirs to decide.
      await store.patchChannelMeta(c.slug, { managers: [c.people.manager, c.people.member] });
      approvals.length = 0;
      const t = await turn(c, c.people.member, engine, approvals);
      try { assert.match(await t.call("channel_ssh", { action: "grant" }), /may now SSH/); } finally { await t.close(); }
      assert.equal(approvals.length, 0);
      assert.deepEqual(await c.sshUsers(), [c.people.member]);
    });
  }
}

// The role the conversations above do not have: a conversation only admins talk in, where an
// approved user was NAMED on its list (so they may talk there) and manages nothing. Being named
// admits them; it does not make them a manager.
for (const [label, prefix, platform, origin, person] of SURFACES) {
  for (const manageAccess of ["admins", "custom"]) {
    test(`${label}: an approved user named in an admins-only conversation (managed by ${manageAccess === "admins" ? "admins" : "a named list"}) asks for their own SSH access and gets the manager card`, async () => {
      const c = await conversation(prefix, platform, origin, person);
      const named = person("member", 9000 + counter);
      await store.setUser(named, { name: "Nia Named", approved: true, isAdmin: false });
      await store.patchChannelMeta(c.slug, { access: "admins", allowedUsers: [named], manageAccess, managers: manageAccess === "custom" ? [c.people.manager] : [] });
      const approvals: any[] = [];
      for (const engine of ["claude", "codex"]) {
        const t = await turn(c, named, engine, approvals);
        try {
          const answer = await t.call("channel_ssh", { action: "grant" });
          assert.match(answer, AWAITING, engine);
          assert.match(answer, /Nothing has changed yet/);
          assert.match(await t.call("channel_ssh", { action: "show" }), /You are not granted here/);
          // Someone else's access is not theirs to give.
          assert.match(await t.call("channel_ssh", { action: "grant", user: c.people.admin }), /Only this channel's managers \(or an admin\) can run `channel_ssh` with action `grant`/);
        } finally { await t.close(); }
      }
      assert.equal(approvals.length, 2, "one card per request");
      for (const body of approvals) {
        assert.deepEqual([body.toolName, body.approvalType, body.requiredTier, body.authorId, body.durableAction.requesterTier], ["channel_ssh", "agent", "manage", named, ""]);
        assert.match(body.toolInput.details, /^Give Nia Named SSH access to THIS channel's container\?/);
      }
      assert.deepEqual(await c.sshUsers(), [], "nothing is granted before a click");

      // Their own click decides nothing; an approved user who was not named is not admitted at all.
      const own = await click(approvals[0], named);
      assert.equal(own.ok, false);
      assert.match(own.error, /Only one of this channel's managers \(or an admin\) can approve this/);
      const outsider = await turn(c, c.people.member, "claude", approvals);
      try { assert.match(await outsider.call("channel_ssh", { action: "grant" }), /You are not allowed in this channel\. No approval card was posted and nothing was changed/); } finally { await outsider.close(); }
      assert.equal(approvals.length, 2);
      assert.deepEqual(await c.sshUsers(), []);

      // Whoever manages this conversation clicks: applied for the named person.
      const approver = manageAccess === "custom" ? c.people.manager : c.people.admin;
      const applied = await click(approvals[0], approver);
      assert.equal(applied.ok, true, applied.error);
      assert.deepEqual(await c.sshUsers(), [named]);
      assert.ok(approvedRows(c.slug).some((row: any) => row.author === named && row.approvedBy === approver));

      // Taken off the list before the second card is clicked: that saved call applies nothing.
      await store.patchChannelMeta(c.slug, { allowedUsers: [], sshUsers: [] });
      const lapsed = await click(approvals[1], c.people.admin);
      assert.equal(lapsed.ok, false);
      assert.match(lapsed.error, /requester is no longer authorized in this channel/);
      assert.deepEqual(await c.sshUsers(), []);
    });
  }
}

test("a direct message's owner needs nobody; the tool itself refuses a non-manager's grant that skipped the card", async () => {
  const owner = "U_SSH_DM_OWNER";
  await store.setUser(owner, { name: "Dee Owner", approved: true, isAdmin: false });
  const entry = await store.upsertChannelEntry("D_SSH_OWN", { name: "ssh-own-dm", type: "im", isDM: true });
  // A direct message stored before member-managed defaults: no manager policy at all.
  await store.saveChannelMeta(entry.slug, { channelId: "D_SSH_OWN", isDM: true, type: "im", dmUserId: owner, access: "approved", sshUsers: [] });
  const dm = { channelId: "D_SSH_OWN", slug: entry.slug as string, origin: "slack_foreground", thread: "1700000000.000800" } as Conversation;
  const approvals: any[] = [];
  const t = await turn(dm, owner, "claude", approvals);
  try { assert.match(await t.call("channel_ssh", { action: "grant" }), /may now SSH/); } finally { await t.close(); }
  assert.equal(approvals.length, 0);
  assert.deepEqual((await store.getChannelMeta(entry.slug)).sshUsers, [owner]);

  // The same rule where the grant is written: a saved call replayed for a non-manager with nobody
  // who clicked changes nothing, even though it never passes the gate again.
  const c = await conversation("C_", "slack", "slack_foreground");
  const raw = ctxFromClaims({ channelId: c.channelId, slug: c.slug, authorId: c.people.member, threadKey: c.thread, principalTrusted: true, origin: "approval", toolset: "full" }, { daemon: createDirectDaemonIpc({}) });
  const replay = await createGatewayMcpServer(raw).invokeApproved("channel_ssh", { action: "grant" });
  assert.match(replay.text, /needs the approval of one of this channel's managers \(or an admin\)\. Nothing was changed/);
  assert.deepEqual(await c.sshUsers(), []);
});

test("a card saved under grant_channel_ssh before the upgrade is refused at the click; its call translates to channel_ssh without reading the conversation", async () => {
  const { retiredCall, retiredTool } = await import("../src/mcp/tool-names.ts");
  const c = await conversation("C_", "slack", "slack_foreground");
  const action = cp.buildControlPlaneAction({ channelId: c.channelId, slug: c.slug, createdBy: c.people.member, threadKey: c.thread }, { tool: "grant_channel_ssh", args: {}, tier: "manage", requesterTier: "" });
  const refused = await click({ durableAction: action }, c.people.manager);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /saved under `grant_channel_ssh`, which became `channel_ssh`/);
  assert.deepEqual(await c.sshUsers(), []);
  assert.equal(retiredTool("grant_channel_ssh")?.savedCard, undefined, "no close mark: the saved call translates");
  const translated = retiredCall("grant_channel_ssh", action.args);
  assert.deepEqual(translated, { tool: "channel_ssh", args: { action: "grant" } });
  const applied = await click({ durableAction: { ...action, ...translated } }, c.people.manager);
  assert.equal(applied.ok, true, applied.error);
  assert.deepEqual(await c.sshUsers(), [c.people.member]);
});
