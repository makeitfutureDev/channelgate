// The Settings page's VPN row is the settings layer's view of `vpn.enabled`
// (src/gateway/settings/vpn.ts), read after the modal opened (src/slack/app.js settingsVpnView),
// and its switch is a change of that setting through the page's door. The VPN control is a fake
// throughout, behind a settings service built with it: no host helper runs.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { buildChannelSettingsView, assertVpnActionBinding, parseActionValue, settingsMetadata,
  CHANNEL_SETTINGS_VPN_TOGGLE_ACTION_ID: TOGGLE, CHANNEL_SETTINGS_VPN_REFRESH_ACTION_ID: REFRESH } = await import("../src/slack/channel-settings.js");
const { handleChannelVpnSettingsAction, channelVpnSettingsContext, hydrateChannelVpnSettings, settingsVpnView } = await import("../src/slack/app.js");
const store = await import("../src/config/store.js");
const { createSettingsService } = await import("../src/gateway/settings/service.ts");
const { SETTINGS, createSettingsRegistry } = await import("../src/gateway/settings/registry.ts");
const { VPN_ENABLED, createVpnSetting } = await import("../src/gateway/settings/vpn.ts");

const state = { channelId: "CVPNSETTINGS", slug: "vpn-settings", ownerId: "UVPNMANAGER", tab: "network" };
const OFF = "VPN is off.";
const CONNECTING = "VPN is connecting. The connection is not ready yet.";
const NETWORK_FIRST = "Turn on Network for this channel before enabling VPN.";
const buttons = (view) => view.blocks.flatMap((b) => b.elements || []).filter((el) => el.type === "button");
const toggleOf = (view) => buttons(view).find((b) => b.action_id === TOGGLE);
const render = (vpn, actorState = state) => buildChannelSettingsView({ mode: { allowNetwork: true }, vpn }, actorState, { tab: "agent" });
// A view as the layer draws it for one person (src/gateway/settings/types.ts SettingView).
const vpnView = (value, extra = {}) => ({ key: VPN_ENABLED, scope: "channel", group: "vpn", label: "VPN", description: "", kind: "toggle", value, effective: value,
  inheritedFrom: null, options: null, accepts: [true, false], dependsOn: [], editable: true, reason: "", said: "", detail: value ? CONNECTING : OFF, ...extra });

/** A VPN control that records every call and behaves like ../src/gateway/channel-vpn-control.js: two authorize checks around its lock. */
function fakeControl(initial = {}) {
  const control = {
    status: { configured: true, allowNetwork: true, missingSecrets: [], enabled: false, running: false, busy: false, state: "off", message: OFF, ...initial },
    statusCalls: 0, setCalls: [], whileLocked: null,
    async getStatus() { control.statusCalls += 1; return { ...control.status }; },
    async setEnabled(channelId, enabled, options) {
      const record = { channelId, enabled, actor: options.actor, source: options.source, done: false };
      control.setCalls.push(record);
      if (!await options.authorize()) throw Object.assign(new Error("Only this channel's managers or an administrator can control its VPN."), { statusCode: 403 });
      await control.whileLocked?.();
      if (!await options.authorize()) throw Object.assign(new Error("Your permission to control this channel's VPN has changed."), { statusCode: 403 });
      control.status = enabled ? { ...control.status, enabled: true, state: "starting", message: CONNECTING } : { ...control.status, enabled: false, running: false, state: "off", message: OFF };
      record.done = true;
      return { ...control.status };
    },
  };
  return control;
}
/** The settings layer with the VPN setting over `control` (and every other setting as built). */
function layer(control) {
  const vpn = createVpnSetting(control);
  const service = createSettingsService(createSettingsRegistry([...SETTINGS.all().filter((definition) => definition.key !== VPN_ENABLED), ...vpn.settings]), { writers: { vpn: vpn.writer } });
  return { describe: service.describeSettings, change: service.changeSettings };
}

test("the row draws the layer's view: its value, its status words, and the switch only when the layer accepts it", () => {
  // Nothing provisioned: one line, nothing to press. Still being read: the status is asked for.
  assert.match(JSON.stringify(render({ configured: false, state: "unconfigured" })), /VPN · Not configured/);
  const reading = render(undefined);
  assert.match(JSON.stringify(reading), /VPN\* — Checking status/);
  assert.deepEqual(buttons(reading).map((b) => b.action_id), [REFRESH]);
  // Off, and the layer accepts turning it on: Turn on, with the status words.
  const off = render(vpnView(false));
  assert.match(JSON.stringify(off), /\*VPN\* — Off/);
  assert.match(JSON.stringify(off), /VPN is off\./);
  assert.equal(parseActionValue(toggleOf(off).value).enabled, true);
  assert.equal(toggleOf(off).text.text, "Turn on");
  // On (connecting): Turn off.
  const on = render(vpnView(true));
  assert.match(JSON.stringify(on), /\*VPN\* — On/);
  assert.match(JSON.stringify(on), /connecting/);
  assert.equal(parseActionValue(toggleOf(on).value).enabled, false);
  // Withheld (Network off) or refused (not a manager): no switch, the layer's reason instead.
  for (const reason of [NETWORK_FIRST, "Only someone who manages this conversation can change that."]) {
    const held = render(vpnView(false, { accepts: [false], editable: false, reason }));
    assert.equal(toggleOf(held), undefined);
    assert.ok(JSON.stringify(held).includes(`🔒 ${reason}`));
    assert.deepEqual(buttons(held).map((b) => b.action_id), [REFRESH]);
  }
  // Missing secrets are named by the status words; a reason those words already say is not repeated.
  const unreadable = "VPN status is unavailable. Ask an administrator to check the service.";
  const unavailable = JSON.stringify(render(vpnView(false, { accepts: [false], editable: false, reason: unreadable, detail: unreadable })));
  assert.equal(unavailable.split(unreadable).length - 1, 1);
  assert.match(JSON.stringify(render(vpnView(false, { detail: "VPN is off. Missing channel Secrets: VPN_PASSWORD." }))), /VPN_PASSWORD/);
});

test("VPN actions bind channel, slug, owner and requested operation", () => {
  const command = parseActionValue(toggleOf(render(vpnView(false))).value);
  assert.doesNotThrow(() => assertVpnActionBinding(state, command, TOGGLE));
  for (const forged of [{ ...state, channelId: "COTHER" }, { ...state, slug: "other" }, { ...state, ownerId: "UOTHER" }]) {
    assert.throws(() => assertVpnActionBinding(forged, { ...command, c: forged.channelId, u: forged.ownerId }, TOGGLE), /expired/);
  }
  for (const patch of [{ enabled: false }, { signature: "" }, { signature: "00" }, { o: "vpn_refresh" }, { enabled: "true" }]) {
    assert.throws(() => assertVpnActionBinding(state, { ...command, ...patch }, TOGGLE), /expired/);
  }
});

let counter = 0;
/** A channel with a prepared VPN service, managed by its named managers; `owner` is one of them. */
async function fixture(meta = {}) {
  await store.ensureRoot();
  const channelId = `CVPNSET${++counter}`;
  const entry = await store.upsertChannelEntry(channelId, { name: `vpn-settings-${counter}`, type: "channel", isDM: false });
  await store.setUser(state.ownerId, { approved: true, isAdmin: false });
  await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId, name: entry.name }), access: "approved", manageAccess: "custom", managers: [state.ownerId],
    allowNetwork: true, vpnService: { version: 1 }, ...meta });
  const client = { conversations: { members: async () => ({ members: [state.ownerId] }) } };
  return { entry, client, actorState: { ...state, channelId, slug: entry.slug } };
}

/** A click on one of the row's buttons, on the view the row was drawn in. */
function click(actorState, vpn, actionId, client) {
  const updates = [];
  const events = [];
  const view = render(vpn, actorState);
  return { updates, events, params: {
    ack: async () => events.push("ack"), action: buttons(view).find((b) => b.action_id === actionId),
    body: { user: { id: actorState.ownerId }, view: { ...view, id: "VVPN", hash: "view-hash" } },
    client: { ...client, views: { update: async (payload) => { updates.push(payload); return { view: payload.view }; } } },
  } };
}
const rootView = async (_entry, _meta, actorState, _admin, { vpn }) => render(vpn, actorState);

test("hydration reads the layer's view once the modal is open; a conversation with no service runs no helper", async () => {
  const { entry, client, actorState } = await fixture();
  const control = fakeControl();
  const { describe } = layer(control);
  const updates = [];
  await hydrateChannelVpnSettings({ ...client, views: { update: async (payload) => { updates.push(payload); return {}; } } },
    { id: "VOPEN", hash: "opened-hash" }, actorState, { describe, rootView });
  assert.equal(control.statusCalls, 1);
  assert.equal(updates[0].hash, "opened-hash");
  assert.match(JSON.stringify(updates[0].view), /\*VPN\* — Off/);
  assert.equal(toggleOf(updates[0].view).text.text, "Turn on");
  // Without a prepared service the row is answered from the record alone.
  const bare = await store.getChannelMeta(entry.slug);
  const answer = await settingsVpnView(entry, { ...bare, vpnService: undefined }, state.ownerId, { describe: async () => assert.fail("no read without a service") });
  assert.equal(answer.configured, false);
  assert.equal(control.statusCalls, 1);
});

test("status hydration targets the opened view hash and never overwrites newer navigation", async () => {
  const { client, actorState } = await fixture();
  const updates = [];
  await hydrateChannelVpnSettings({ ...client, views: { update: async (payload) => { updates.push(payload); throw Object.assign(new Error("stale view"), { data: { error: "hash_conflict" } }); } } },
    { id: "VALREADYOPEN", hash: "opened-hash" }, actorState, { describe: layer(fakeControl()).describe, rootView });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].view_id, "VALREADYOPEN");
  assert.equal(updates[0].hash, "opened-hash");
});

test("Turn on is a change of the setting through the Settings door; the row shows what the layer reads afterwards", async () => {
  const { client, actorState } = await fixture();
  const control = fakeControl();
  const { updates, events, params } = click(actorState, vpnView(false), TOGGLE, client);
  await handleChannelVpnSettingsAction(params, { ...layer(control), rootView,
    context: async (...args) => { assert.equal(events[0], "ack"); return channelVpnSettingsContext(...args); } });
  assert.deepEqual(control.setCalls.map(({ channelId, enabled, actor, source, done }) => ({ channelId, enabled, actor, source, done })),
    [{ channelId: actorState.channelId, enabled: true, actor: state.ownerId, source: "slack-settings", done: true }]);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].hash, "view-hash");
  assert.match(JSON.stringify(updates[0].view), /\*VPN\* — On/);
  assert.match(JSON.stringify(updates[0].view), /connecting/);
  assert.equal(parseActionValue(toggleOf(updates[0].view).value).enabled, false);
});

test("Network off: the row offers no switch and says why; a click from an older view is refused in the layer's words", async () => {
  const { client, actorState } = await fixture({ allowNetwork: false });
  const control = fakeControl({ allowNetwork: false });
  const { describe } = layer(control);
  const updates = [];
  await hydrateChannelVpnSettings({ ...client, views: { update: async (payload) => { updates.push(payload); return {}; } } }, { id: "VOPEN" }, actorState, { describe, rootView });
  assert.equal(toggleOf(updates[0].view), undefined);
  assert.ok(JSON.stringify(updates[0].view).includes(`🔒 ${NETWORK_FIRST}`));
  const stale = click(actorState, vpnView(false), TOGGLE, client);
  await handleChannelVpnSettingsAction(stale.params, { ...layer(control), rootView });
  assert.deepEqual(control.setCalls, []);
  assert.match(JSON.stringify(stale.updates), /Turn on Network for this channel before enabling VPN/);
});

test("a manager demoted while the switch waits for the control's lock changes nothing", async () => {
  const { entry, client, actorState } = await fixture();
  const control = fakeControl();
  control.whileLocked = async () => { await store.patchChannelMeta(entry.slug, { managers: [] }); };
  const { params, updates } = click(actorState, vpnView(false), TOGGLE, client);
  await handleChannelVpnSettingsAction(params, { ...layer(control), rootView });
  assert.equal(control.setCalls.length, 1);
  assert.equal(control.setCalls[0].done, false);
  assert.equal(control.status.state, "off");
  assert.match(JSON.stringify(updates), /permission to control this channel's VPN has changed/);
});

test("a member who manages nothing refreshes the status, is offered no switch, and a forged switch is refused", async () => {
  const { entry, client, actorState } = await fixture();
  await store.patchChannelMeta(entry.slug, { managers: [] });
  const control = fakeControl();
  const refresh = click(actorState, vpnView(false), REFRESH, client);
  await handleChannelVpnSettingsAction(refresh.params, { ...layer(control), rootView, change: async () => assert.fail("refresh changes nothing") });
  assert.match(JSON.stringify(refresh.updates), /\*VPN\* — Off/);
  assert.equal(toggleOf(refresh.updates[0].view), undefined);
  assert.match(JSON.stringify(refresh.updates[0].view), /🔒 Only someone who manages this conversation can change that\./);
  // A switch from a view drawn while they still managed the channel: the layer refuses it.
  const forged = click(actorState, vpnView(false), TOGGLE, client);
  await handleChannelVpnSettingsAction(forged.params, { ...layer(control), rootView });
  assert.deepEqual(control.setCalls, []);
  assert.match(JSON.stringify(forged.updates), /manages this conversation/);
});

test("forged owner or metadata never reaches the layer; the error view answers", async () => {
  const { client, actorState } = await fixture();
  for (const forge of [
    (p) => { p.body.user.id = "UOTHER"; },
    (p) => { p.body.view.private_metadata = settingsMetadata({ ...actorState, slug: "forged" }); },
    (p) => { p.action.value = JSON.stringify({ ...parseActionValue(p.action.value), enabled: false }); },
  ]) {
    const { params, updates } = click(actorState, vpnView(false), TOGGLE, client); forge(params);
    await handleChannelVpnSettingsAction(params, { context: async () => assert.fail("must fail before context"), change: async () => assert.fail("must not change"), describe: async () => assert.fail("must not read") });
    assert.match(JSON.stringify(updates), /expired|isn't yours/);
  }
});

test("the row's context re-reads membership and roles after the Slack lookup", async () => {
  const { entry, client, actorState } = await fixture();
  await channelVpnSettingsContext(client, actorState, state.ownerId);
  client.conversations.members = async () => ({ members: [] });
  await assert.rejects(() => channelVpnSettingsContext(client, actorState, state.ownerId), /no longer a member/);
  client.conversations.members = async () => {
    await store.setUser(state.ownerId, { approved: false, isAdmin: false });
    return { members: [state.ownerId] };
  };
  await assert.rejects(() => channelVpnSettingsContext(client, actorState, state.ownerId), /not authorized/);
  await store.setUser(state.ownerId, { approved: true, isAdmin: false });
  assert.ok(entry.slug);
});
