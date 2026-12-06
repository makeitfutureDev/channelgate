// The approved list of a channel — which harnesses and licenses it may run on — outside the
// Settings window: `change_setting` with key `policy.approvedHarnesses` and `list_settings` on the
// gateway control MCP (the older `set_channel_approved_harnesses` / `get_channel_approved_harnesses`
// are retired names, refused with the call to use now). Anyone in a channel may pick among the approved entries;
// only an organization admin may change which entries those are, and the tool must hold every rule
// the Settings control holds: the Enterprise entitlement, the audit row, and never a list that
// excludes the license the channel runs on. Called over a real MCP connection, through the gate.
import test from "node:test";
import assert from "node:assert/strict";
import { clearTestLicense, ensureTestEnv, testLicenseEnv } from "./helpers.js";
import { withGatewayClient } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();

const { readEvents } = await import("../src/util/logger.js");
const { defaultChannelMeta, getChannelMeta, saveChannelMeta, upsertChannelEntry, setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { createLicense, deleteLicense } = await import("../src/config/engine-licenses.js");
const { isChannelEngineApproved } = await import("../src/gateway/channel-engines.js");

const ADMIN_ID = "U_HARNESS_ADMIN";
const MEMBER_ID = "U_HARNESS_MEMBER";
await setUser(ADMIN_ID, { name: "Harness Admin", isAdmin: true, approved: true });
await setUser(MEMBER_ID, { name: "Harness Member", isAdmin: false, approved: true });
saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });

const KEY = "policy.approvedHarnesses";
let seq = 0;
async function fixture() {
  testLicenseEnv({ tier: "enterprise" });
  const channelId = `C_HARNESS_TOOL_${++seq}`;
  const entry = await upsertChannelEntry(channelId, { name: `harness-tool-${seq}`, type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId, name: entry.name, type: "channel", isDM: false }), engine: "claude", template: "custom" });
  const toolsFor = (authorId) => async (name, args = {}) => withGatewayClient(
    { channelId, slug: entry.slug, authorId, threadKey: "1700000000.000100", principalTrusted: true, engine: "claude", origin: "slack_foreground", toolset: "" },
    async (client) => ((await client.callTool({ name, arguments: args })).content || []).map((part) => part.text || "").join("\n"),
  );
  const admin = toolsFor(ADMIN_ID), member = toolsFor(MEMBER_ID);
  const set = (who, value) => who("change_setting", { key: KEY, value });
  const events = () => readEvents({ limit: 200 }).filter((e) => e.event === "channel_meta_changed" && e.slug === entry.slug);
  return { entry, admin, member, set, events, policy: async () => (await getChannelMeta(entry.slug)).approvedEngines ?? null };
}
/** The approved-harness line of `list_settings`. */
const policyLine = (listing) => listing.split("\n").find((line) => line.startsWith(`- \`${KEY}\``)) || "";

test("an admin narrows a channel to a harness and one license, by id or by name, and it is audited", async () => {
  const f = await fixture();
  const seat = createLicense({ kind: "codex-login", label: "Team seat", type: "business" });
  saveSettings({ engineEnabled: { [seat.id]: true } });
  try {
    const said = await f.set(f.admin, "harness:claude, Team seat");
    assert.match(said, /✅ Approved for this channel: Claude Code \(any license\), Team seat\./);
    assert.deepEqual(await f.policy(), ["harness:claude", seat.id]);
    const meta = await getChannelMeta(f.entry.slug);
    assert.equal(isChannelEngineApproved(meta, seat.id), true);
    assert.equal(isChannelEngineApproved(meta, "codex"), false, "the Codex default sign-in was not approved");

    const [event] = f.events();
    assert.deepEqual(event.keys, ["approvedEngines"]);
    assert.equal(event.actor, ADMIN_ID);
    assert.equal(event.source, "mcp");

    // The full "Harness · name" form and the id are the same entry; a repeat changes nothing.
    const before = f.events().length;
    await f.set(f.admin, `Codex · Team seat, ${seat.id}, harness:claude`);
    assert.deepEqual(await f.policy(), ["harness:claude", seat.id]);
    assert.equal(f.events().length, before, "the same list is not a change");

    assert.match(await f.set(f.admin, "all"), /every harness and license \(no restriction\)/);
    assert.equal(await f.policy(), null);
  } finally {
    await deleteLicense(seat.id);
  }
});

test("someone who is not an admin can read the list and cannot change it", async () => {
  const f = await fixture();
  await f.set(f.admin, "claude, codex");
  const refused = await f.set(f.member, "all");
  assert.equal(refused, "🚫 Only admins can run `change_setting` for `policy.approvedHarnesses`. Nothing was changed.");
  assert.deepEqual(await f.policy(), ["claude", "codex"]);

  const seen = policyLine(await f.member("list_settings"));
  assert.match(seen, /— Approved harnesses: Claude, Codex\./);
  assert.match(seen, /Not changeable from here: Only organization admins can change that\./);
  assert.ok(!seen.includes("harness:codex"), "what could be approved is an admin's list");

  const adminSees = policyLine(await f.admin("list_settings"));
  assert.match(adminSees, /harness:codex \(Codex \(any license\)\)/);
  assert.match(adminSees, /claude \(Claude Code · /);
  assert.doesNotMatch(adminSees, /Not changeable/);
  // The older read is refused with the call to use now.
  assert.equal(await f.admin("get_channel_approved_harnesses"), "`get_channel_approved_harnesses` is not a gateway tool any more (renamed in 0.7.3); nothing was run. "
    + "Call `list_settings`. Keep your other arguments.");
});

test("an entry that names nothing changes nothing and lists what can be approved", async () => {
  const f = await fixture();
  const said = await f.set(f.admin, "harness:claude, gpt-seat-that-is-not-there");
  assert.match(said, /^🚫 /);
  assert.match(said, /Nothing was changed\.$/);
  assert.match(said, /gpt-seat-that-is-not-there/);
  assert.match(said, /`harness:codex` — Codex \(any license\)/, "the entries that do exist are listed");
  assert.equal(await f.policy(), null);
  assert.equal(f.events().length, 0);
});

test("a list that leaves out the license the channel runs on is refused", async () => {
  const f = await fixture();
  const said = await f.set(f.admin, "harness:codex");
  assert.equal(said, "🚫 This channel currently runs on Claude, which that list leaves out. Include it, or change the channel's license with /model first. Nothing was changed.");
  assert.equal(await f.policy(), null);
  assert.equal(f.events().length, 0, "a refused change leaves no audit row");
});

test("without the Enterprise entitlement the list cannot be changed, and an existing one stays", async () => {
  const f = await fixture();
  await f.set(f.admin, "claude");
  clearTestLicense();
  try {
    const said = await f.set(f.admin, "all");
    assert.equal(said, "🚫 Changing a channel's approved harnesses requires an active Enterprise license. Nothing was changed.");
    assert.deepEqual(await f.policy(), ["claude"], "a downgrade never widens a restriction");
    // The older tool name is refused with the call to use now, and changes nothing either.
    assert.match(await f.admin("set_channel_approved_harnesses", { approved: "all" }), /^`set_channel_approved_harnesses` is not a gateway tool any more .* Call `change_setting` with key `policy\.approvedHarnesses`\. Pass `approved` as `value`\./);
    assert.deepEqual(await f.policy(), ["claude"]);
  } finally {
    testLicenseEnv({ tier: "enterprise" });
  }
});
