// A conversation's VPN switch as a settings-layer setting (src/gateway/settings/vpn.ts): who sees
// and changes it, what the deployment withholds whoever asks, the external writer that hands the
// change to the VPN control with an `authorize` judged again at that instant, the control's errors
// in words, the typed /vpn on both intakes, and the owner of a legacy direct message (only an
// organization admin there; test/settings-vpn-legacy-dm.test.ts has the whole matrix). The control
// is a fake throughout: no host helper runs. The typed command is checked in a child process,
// because replacing the control the built-in command uses needs a module mock and its own loader.
import test from "node:test";
import { mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import express from "express";
import { ensureTestEnv } from "./helpers.js";
import { testEnvironment } from "../scripts/test-env.mjs";
import type { DoorContext, SettingRefusal, SettingsChangeResult, SettingTarget, SettingView } from "../src/gateway/settings/types.ts";
import type { VpnControl, VpnStatus } from "../src/gateway/settings/vpn.ts";

type Loose = Record<string, unknown>;
const SELF = fileURLToPath(import.meta.url);
const CHILD = process.env.CG_SETTINGS_VPN_CHILD || "";

ensureTestEnv();

const CONNECTING = "VPN is connecting. The connection is not ready yet.";
const STARTING_NOTE = "A starting VPN is not connected yet: check its status before relying on it.";
const UNCONFIGURED = "VPN is not configured. An administrator must import the profile and prepare the service first.";

/** A VPN control that records every call and behaves like ../src/gateway/channel-vpn-control.js: two authorize checks around its lock. */
function fakeControl(initial: Partial<VpnStatus> = {}) {
  const control = {
    status: { configured: true, allowNetwork: true, missingSecrets: [], enabled: false, running: false, busy: false, state: "off", message: "VPN is off.", ...initial } as VpnStatus,
    statusCalls: [] as string[],
    setCalls: [] as { channelId: string; enabled: boolean; actor: string; source: string; first: boolean; second: boolean }[],
    error: null as Error | null,
    /** When set, what the control answers after acting, the state left as it was (a read after the change that failed). */
    answer: null as VpnStatus | null,
    /** Runs while the control "waits for its lock", between its two checks. */
    whileLocked: null as (() => Promise<void>) | null,
    async getStatus(channelId: string): Promise<VpnStatus> { control.statusCalls.push(channelId); return { ...control.status }; },
    async setEnabled(channelId: string, enabled: boolean, options: { actor: string; source: string; authorize(): Promise<boolean> }): Promise<VpnStatus> {
      const first = await options.authorize();
      const record = { channelId, enabled, actor: options.actor, source: options.source, first, second: false };
      control.setCalls.push(record);
      if (!first) throw Object.assign(new Error("Only this channel's managers or an administrator can control its VPN."), { statusCode: 403 });
      await control.whileLocked?.();
      record.second = await options.authorize();
      if (!record.second) throw Object.assign(new Error("Your permission to control this channel's VPN has changed."), { statusCode: 403 });
      if (control.error) throw control.error;
      if (control.answer) return { ...control.answer };
      control.status = enabled
        ? { ...control.status, enabled: true, running: false, state: "starting", message: CONNECTING }
        : { ...control.status, enabled: false, running: false, state: "off", message: "VPN is off." };
      return { ...control.status };
    },
  };
  return control;
}

if (CHILD === "commands") await commandsChild();
else await parentTests();

// ── The typed /vpn, in a child process with the built-in control replaced ────────────────────
async function commandsChild(): Promise<void> {
  const control = fakeControl();
  const real = await import("../src/gateway/channel-vpn-control.js");
  mock.module("../src/gateway/channel-vpn-control.js", { namedExports: { ...real, getChannelVpnStatus: control.getStatus, setChannelVpnEnabled: control.setEnabled } });
  const { saveSettings } = await import("../src/config/settings.js");
  saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol" });
  const { COMMANDS } = await import("../src/gateway/commands.ts");
  const { getChannelMeta } = await import("../src/config/store.js");
  const fx = await import("./fixtures/settings-fixture.ts");
  await fx.seedPeople();
  const out: Loose = {};
  for (const intake of ["slack-pipeline", "platform-ingest"] as const) {
    const at = await fx.channel({ vpnService: { version: 1 }, allowNetwork: true });
    const bare = await fx.channel();
    control.status = { ...control.status, enabled: false, running: false, state: "off", message: "VPN is off." };
    control.setCalls.length = 0;
    const say = async (where: { channelId: string; slug: string }, actor: string, arg: string): Promise<string> => {
      const said: string[] = [];
      const parsed = COMMANDS.parse(`/vpn${arg ? ` ${arg}` : ""}`, intake);
      if (parsed?.name !== "vpn") return `not parsed: ${JSON.stringify(parsed)}`;
      const handled = await COMMANDS.dispatch(parsed, { intake, channelId: where.channelId, slug: where.slug, sessionKey: "1.0", actor, isAdmin: actor === fx.PEOPLE.admin, meta: await getChannelMeta(where.slug) },
        async (reply) => { said.push((reply as { text?: string }).text || ""); });
      return handled ? said.join("\n") : "not handled";
    };
    out[intake] = {
      shown: await say(at, fx.PEOPLE.member, ""),
      memberOff: await say(at, fx.PEOPLE.member, "on"),
      managerOn: await say(at, fx.PEOPLE.manager, "on"),
      again: await say(at, fx.PEOPLE.manager, "on"),
      shownAfter: await say(at, fx.PEOPLE.member, ""),
      // The control acted, but its read afterwards did not see the VPN on: said in its words.
      unmoved: await (async () => {
        control.status = { ...control.status, enabled: false, running: false, state: "off", message: "VPN is off." };
        control.answer = { ...control.status, state: "unavailable", message: "VPN status is unavailable. Ask an administrator to check the service." };
        try { return await say(at, fx.PEOPLE.manager, "on"); } finally { control.answer = null; }
      })(),
      // A service that reads as on but failed: "already on" with the failure.
      failed: await (async () => {
        control.status = { ...control.status, enabled: true, running: false, state: "failed", message: "VPN failed to connect: authentication failed." };
        return say(at, fx.PEOPLE.manager, "on");
      })(),
      unconfigured: await say(bare, fx.PEOPLE.admin, ""),
      unconfiguredOn: await say(bare, fx.PEOPLE.admin, "on"),
      setCalls: control.setCalls.map(({ enabled, actor, source }) => ({ enabled, actor, source })),
      unconfiguredStatusCalls: control.statusCalls.filter((id) => id === bare.channelId).length,
    };
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

function runChild(mode: string): Loose {
  const env = { ...testEnvironment(process.env), CG_SETTINGS_VPN_CHILD: mode };
  const out = execFileSync(process.execPath, ["--experimental-test-module-mocks", "--no-warnings", SELF], { env, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });
  const line = out.trim().split("\n").filter((text) => text.startsWith("{")).at(-1);
  assert.ok(line, `the ${mode} child printed its record:\n${out}`);
  return JSON.parse(line) as Loose;
}

async function parentTests(): Promise<void> {
  const { saveSettings } = await import("../src/config/settings.js");
  saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol" });
  const { SETTINGS, SETTING_DOORS, createSettingsRegistry } = await import("../src/gateway/settings/registry.ts");
  const { createSettingsService } = await import("../src/gateway/settings/service.ts");
  const { createVpnSetting, VPN_ENABLED, VPN_SETTINGS } = await import("../src/gateway/settings/vpn.ts");
  const { WORKSPACE_SETTINGS } = await import("../src/gateway/settings/workspace.ts");
  const { doorRuleOf: doorOfRule } = await import("../src/gateway/settings/authority.ts");
  const { settingsRoutes } = await import("../src/web/settings-api.ts");
  const { getChannelMeta, patchChannelMeta } = await import("../src/config/store.js");
  const { canManage } = await import("../src/gateway/modes.js");
  const fx = await import("./fixtures/settings-fixture.ts");
  const { PEOPLE, doorOf, person } = fx;
  await fx.seedPeople();

  const patchMeta = patchChannelMeta as unknown as (slug: string, patch: Loose) => Promise<unknown>;
  const refusalOf = (result: SettingsChangeResult | { refusal: SettingRefusal } | object): SettingRefusal => {
    if ("refusal" in result) return result.refusal as SettingRefusal;
    assert.fail(`expected a refusal, got ${JSON.stringify(result)}`);
  };
  const okOf = (result: SettingsChangeResult) => {
    if (!result.ok) assert.fail(`expected a change, got ${JSON.stringify(result.refusal)}`);
    return result;
  };
  /** A service over the workspace settings and a VPN setting bound to a fake control. */
  function serviceWith(control: VpnControl) {
    const vpn = createVpnSetting(control);
    const posted: { channelId: string; sessionKey: string; text: string }[] = [];
    const service = createSettingsService(createSettingsRegistry([...WORKSPACE_SETTINGS, ...vpn.settings]), { writers: { vpn: vpn.writer }, post: async (notice) => { posted.push(notice); } });
    return { service, posted };
  }
  const vpnChannel = (extra: Loose = {}) => fx.channel({ vpnService: { version: 1 }, allowNetwork: true, ...extra });
  const menu = (account: string, extra: Partial<DoorContext> = {}) => doorOf("menu", person(account), extra);
  const change = (service: ReturnType<typeof serviceWith>["service"], target: SettingTarget, value: unknown, door: DoorContext) =>
    service.changeSettings({ scope: "channel", target, changes: [{ key: VPN_ENABLED, value }] }, door);
  const viewOf = async (service: ReturnType<typeof serviceWith>["service"], target: SettingTarget, door: DoorContext) =>
    (await service.describeSettings(target, door, { scope: "channel", group: "vpn" }))[0];

  test("the definition: one toggle of the conversation, every door but voice, the /vpn command", () => {
    assert.deepEqual(VPN_SETTINGS.map((definition) => definition.key), [VPN_ENABLED]);
    const definition = SETTINGS.get(VPN_ENABLED)!;
    assert.deepEqual([definition.group, definition.writer, definition.kind, definition.scopes, definition.dependsOn, definition.command],
      ["vpn", "vpn", "toggle", ["channel"], ["posture.network"], { name: "vpn", usage: "/vpn [on|off]", appliesNow: true }]);
    assert.deepEqual([definition.authority("channel", { from: false, to: true }), definition.readable!("channel")], ["owner-or-manager-strict", "participant"]);
    const doors = Object.fromEntries(SETTING_DOORS.map((door) => {
      const rule = doorOfRule(definition, doorOf(door, person(PEOPLE.admin, { origin: "slack_foreground" })), { scope: "channel", from: false, to: true });
      return [door, rule === "open" ? "open" : "excluded" in rule ? `excluded:${rule.excluded}` : "other"];
    }));
    assert.deepEqual(doors, { command: "open", menu: "open", activity: "open", admin: "open", tool: "open",
      voice: "excluded:The voice agent changes only what a thread runs on (harness, license, model and effort). Change this in the conversation's settings or by typing it in the chat." });
  });

  test("a conversation without a prepared VPN has no VPN setting, and the helper is never asked", async () => {
    const control = fakeControl();
    const { service } = serviceWith(control);
    const at = await fx.channel({ allowNetwork: true });
    assert.equal(await viewOf(service, at, menu(PEOPLE.admin)), undefined);
    assert.deepEqual((await service.describeSettings(at, menu(PEOPLE.admin), { scope: "channel" })).map((view) => view.key).filter((key) => key.startsWith("vpn.")), []);
    for (const who of [PEOPLE.admin, PEOPLE.manager]) {
      const refusal = refusalOf(await change(service, at, true, menu(who)));
      assert.deepEqual([refusal.code, refusal.text], ["not-applicable", UNCONFIGURED], who);
    }
    assert.deepEqual([control.statusCalls.length, control.setCalls.length], [0, 0]);
  });

  test("a listing that names neither its group nor its key never runs the helper (the Activity thread dialog's channel listing)", async () => {
    const control = fakeControl({ enabled: true, state: "on", message: "VPN connected." });
    const { service } = serviceWith(control);
    const at = await vpnChannel();
    const door = doorOf("activity", person(PEOPLE.manager), { source: "activity" });
    const vpnKeys = (views: SettingView[]) => views.map((view) => view.key).filter((key) => key.startsWith("vpn."));
    // The page's own route, asked as the Activity thread dialog asks for the conversation's default.
    const app = express();
    app.use("/page", settingsRoutes(async () => ({ target: at, door }), service, { scopes: ["thread", "channel"] }));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const listed = await (await fetch(`http://127.0.0.1:${port}/page/settings?scope=channel`)).json() as { settings: SettingView[] };
      assert.deepEqual(vpnKeys(listed.settings), []);
      assert.ok(listed.settings.length > 0, "the other settings are still listed");
    } finally { server.close(); }
    assert.deepEqual(vpnKeys(await service.describeSettings(at, door, { scope: "channel" })), []);
    assert.equal(control.statusCalls.length, 0);
    // Named by group or key, or asked for outright (list_settings), it is read: once per listing.
    assert.deepEqual(vpnKeys(await service.describeSettings(at, door, { scope: "channel", group: "vpn" })), [VPN_ENABLED]);
    assert.deepEqual(vpnKeys(await service.describeSettings(at, door, { scope: "channel", keys: [VPN_ENABLED] })), [VPN_ENABLED]);
    assert.deepEqual(vpnKeys(await service.describeSettings(at, door, { scope: "channel", onRequest: true })), [VPN_ENABLED]);
    assert.equal(control.statusCalls.length, 3);
  });

  test("everybody reads it with its status words; a member sees it read-only with the manager's rule", async () => {
    const control = fakeControl({ enabled: true, state: "on", message: "VPN connected. The isolated database service is ready." });
    const { service } = serviceWith(control);
    const at = await vpnChannel();
    const member = await viewOf(service, at, menu(PEOPLE.member));
    assert.deepEqual({ value: member.value, editable: member.editable, reason: member.reason, accepts: member.accepts, detail: member.detail },
      { value: true, editable: false, reason: "Only someone who manages this conversation can change that.", accepts: [], detail: "VPN connected. The isolated database service is ready." });
    const manager = await viewOf(service, at, menu(PEOPLE.manager));
    assert.deepEqual([manager.editable, manager.accepts], [true, [true, false]]);
    // One status read per call of the layer, however many checks ask for it.
    assert.equal(control.statusCalls.length, 2);
    // On is the Teams rule: enabled, running, or on its way.
    for (const [status, on] of [[{ enabled: false, running: true, state: "on" }, true], [{ enabled: false, running: false, state: "starting" }, true], [{ enabled: false, running: false, state: "off" }, false],
      [{ enabled: true, running: false, state: "failed" }, true]] as const) {
      control.status = { ...control.status, ...status };
      assert.equal((await viewOf(service, at, menu(PEOPLE.member))).value, on, JSON.stringify(status));
    }
    // Missing secrets are named, never a value.
    control.status = { ...control.status, enabled: false, state: "off", message: "VPN is off.", missingSecrets: ["VPN_USERNAME", "VPN_PASSWORD"] };
    assert.equal((await viewOf(service, at, menu(PEOPLE.member))).detail, "VPN is off. Missing channel Secrets: VPN_USERNAME, VPN_PASSWORD.");
  });

  test("a manager turns it on: the control is asked once, with the door's source and an authorize that re-checks", async () => {
    const control = fakeControl();
    const { service, posted } = serviceWith(control);
    const at = await vpnChannel();
    const before = fx.events("channel_meta_changed").length;
    const stored = okOf(await change(service, at, "on", menu(PEOPLE.manager, { source: "slack-settings", announce: true })));
    assert.deepEqual(stored.changed.map(({ key, from, to, effective }) => ({ key, from, to, effective })), [{ key: VPN_ENABLED, from: false, to: true, effective: true }]);
    assert.deepEqual(stored.notes, [CONNECTING, STARTING_NOTE]);
    assert.deepEqual(control.setCalls, [{ channelId: at.channelId, enabled: true, actor: PEOPLE.manager, source: "slack-settings", first: true, second: true }]);
    // The control writes its own audit events: the conversation's record is not written.
    assert.equal(fx.events("channel_meta_changed").length, before);
    assert.deepEqual(posted, [{ channelId: at.channelId, sessionKey: "", text: `Settings changed for this conversation: VPN is now on. ${CONNECTING} ${STARTING_NOTE}` }]);
    // What it already is: nothing asked of the control, nothing said.
    const again = okOf(await change(service, at, true, menu(PEOPLE.manager, { announce: true })));
    assert.deepEqual([again.changed.length, control.setCalls.length, posted.length], [0, 1, 1]);
    // A member is refused before the control is asked, whatever they send.
    const refused = refusalOf(await change(service, at, false, menu(PEOPLE.member)));
    assert.deepEqual([refused.code, refused.needs, refused.text], ["authority", "owner-or-manager-strict", "Only someone who manages this conversation can change that."]);
    // The admin console and an organization admin may.
    okOf(await change(service, at, false, doorOf("admin", { accountId: "admin-ui", principal: "admin-console", trusted: true })));
    okOf(await change(service, at, true, menu(PEOPLE.admin)));
    assert.deepEqual(control.setCalls.map(({ enabled, actor }) => [enabled, actor]), [[true, PEOPLE.manager], [false, "admin-ui"], [true, PEOPLE.admin]]);
  });

  test("a manager whose standing goes is refused: before the commit, and inside the control's lock (its authorize answers false)", async () => {
    const control = fakeControl();
    const { service } = serviceWith(control);
    const at = await vpnChannel();
    const plan = await service.prepareSettingsChange({ scope: "channel", target: at, changes: [{ key: VPN_ENABLED, value: true }] }, menu(PEOPLE.manager));
    assert.ok(!("refusal" in plan));
    assert.equal(plan.channelPatch((await getChannelMeta(at.slug)) as never), null, "no door folds the VPN into a write of its own");
    await patchMeta(at.slug, { managers: [] });
    assert.equal(refusalOf(await plan.commit()).code, "authority");
    assert.equal(control.setCalls.length, 0);

    await patchMeta(at.slug, { managers: [PEOPLE.manager] });
    control.whileLocked = async () => { await patchMeta(at.slug, { managers: [] }); };
    const revoked = refusalOf(await change(service, at, true, menu(PEOPLE.manager)));
    assert.deepEqual([revoked.code, revoked.text], ["authority", "Your permission to control this channel's VPN has changed."]);
    assert.deepEqual(control.setCalls.map(({ first, second }) => [first, second]), [[true, false]]);
    assert.equal(control.status.enabled, false);
    // A door whose own admission fails by then: the control's check answers false as well.
    control.whileLocked = null;
    control.setCalls.length = 0;
    await patchMeta(at.slug, { managers: [PEOPLE.manager] });
    let admissions = 0;
    const leaving = menu(PEOPLE.manager, { admission: async () => { if (++admissions > 2) throw new Error("You are no longer in this conversation."); } });
    assert.equal(refusalOf(await change(service, at, true, leaving)).code, "authority");
    assert.deepEqual(control.setCalls.map(({ first }) => first), [false]);
  });

  test("what the deployment withholds whoever asks: Network off, missing secrets, a VPN changing state, an unreadable service", async () => {
    const control = fakeControl();
    const { service } = serviceWith(control);
    const at = await vpnChannel();
    const cases: [Partial<VpnStatus>, boolean, string][] = [
      [{ allowNetwork: false }, true, "Turn on Network for this channel before enabling VPN."],
      [{ missingSecrets: ["VPN_USERNAME", "MYSQL_PASSWORD"] }, true, "Missing channel Secrets: VPN_USERNAME, MYSQL_PASSWORD."],
      [{ busy: true }, true, "The VPN is changing state. Refresh its status before retrying."],
      [{ state: "stopping", enabled: true }, false, "The VPN is changing state. Refresh its status before retrying."],
      [{ state: "unavailable", message: "VPN status is unavailable. Check the host VPN service." }, true, "VPN status is unavailable. Check the host VPN service."],
    ];
    for (const [status, to, text] of cases) {
      control.status = { ...fakeControl().status, ...status };
      for (const who of [PEOPLE.admin, PEOPLE.manager]) {
        const refusal = refusalOf(await change(service, at, to, menu(who)));
        assert.deepEqual([refusal.code, refusal.text], ["withheld", text], `${JSON.stringify(status)} ${who}`);
      }
      // The view says so, and offers nothing else.
      const view = await viewOf(service, at, menu(PEOPLE.admin));
      assert.deepEqual([view.editable, view.reason], [false, text], JSON.stringify(status));
    }
    // Turning OFF is never held back by Network or the secrets.
    control.status = { ...fakeControl().status, enabled: true, state: "on", allowNetwork: false, missingSecrets: ["VPN_USERNAME"] };
    okOf(await change(service, at, false, menu(PEOPLE.manager)));
    // A status read that throws counts as unavailable, in the tool's words.
    control.getStatus = async () => { throw new Error("boom"); };
    const unreadable = refusalOf(await change(service, at, true, menu(PEOPLE.admin)));
    assert.deepEqual([unreadable.code, unreadable.text], ["withheld", "VPN status is unavailable. Ask an administrator to check the service."]);
    assert.equal(control.setCalls.length, 1);
  });

  test("the control's own errors: by status code in its words, otherwise the tool's words", async () => {
    const control = fakeControl();
    const { service } = serviceWith(control);
    const at = await vpnChannel();
    const cases: [Error, string, string][] = [
      [Object.assign(new Error("Could not change VPN state. Check the service setup and refresh its status."), { statusCode: 503 }), "unavailable", "Could not change VPN state. Check the service setup and refresh its status."],
      [Object.assign(new Error("Turn on Network for this channel before enabling VPN."), { statusCode: 409 }), "withheld", "Turn on Network for this channel before enabling VPN."],
      [Object.assign(new Error("enabled must be a boolean."), { statusCode: 400 }), "invalid", "enabled must be a boolean."],
      [new Error("spawn /usr/bin/node ENOENT"), "unavailable", "VPN control failed. Refresh its status before retrying."],
    ];
    for (const [error, code, text] of cases) {
      control.error = error;
      const refusal = refusalOf(await change(service, at, true, menu(PEOPLE.manager)));
      assert.deepEqual([refusal.code, refusal.text], [code, text], error.message);
    }
  });

  test("the VPN changes on its own: never beside another setting", async () => {
    const control = fakeControl();
    const { service } = serviceWith(control);
    const at = await vpnChannel();
    for (const changes of [[{ key: VPN_ENABLED, value: true }, { key: "workspace.workDir", value: "none" }], [{ key: "workspace.driveFolder", value: "off" }, { key: VPN_ENABLED, value: false }]]) {
      const refusal = refusalOf(await service.changeSettings({ scope: "channel", target: at, changes }, menu(PEOPLE.admin)));
      assert.deepEqual([refusal.code, refusal.key, refusal.text], ["invalid", VPN_ENABLED, "VPN changes on its own: change it separately."]);
    }
    assert.equal(control.setCalls.length, 0);
  });

  test("direct messages: the owner changes it; in a legacy record only an organization admin does (owner decision 2026-12-06)", async () => {
    const control = fakeControl();
    const { service } = serviceWith(control);
    const dm = await fx.directMessage(PEOPLE.owner);
    await patchMeta(dm.slug, { vpnService: { version: 1 }, allowNetwork: true });
    // A direct message created today: its owner may manage it (manageAccess "members"), as before.
    assert.equal(((await getChannelMeta(dm.slug)) as Loose).manageAccess, "members");
    okOf(await change(service, dm, true, menu(PEOPLE.owner)));
    // A record from before manageAccess was stored reads as admins-only, as the older doors
    // (canManage) read it: its non-admin owner is refused, an organization admin may.
    await patchMeta(dm.slug, { manageAccess: "" });
    const legacy = (await getChannelMeta(dm.slug)) as Loose;
    assert.equal(legacy.manageAccess || "", "");
    assert.equal(canManage(legacy, { authorId: PEOPLE.owner, isAdminUser: false, isApprovedUser: true }), false, "the older doors' rule");
    const refused = refusalOf(await change(service, dm, false, menu(PEOPLE.owner)));
    assert.deepEqual([refused.code, refused.needs, refused.text], ["authority", "owner-or-manager-strict", "Only an organization admin can change that in this older direct message."]);
    okOf(await change(service, dm, false, menu(PEOPLE.admin)));
    assert.deepEqual(control.setCalls.map(({ enabled, actor }) => [enabled, actor]), [[true, PEOPLE.owner], [false, PEOPLE.admin]]);
    // Anybody else is no owner of it.
    assert.equal(refusalOf(await change(service, dm, true, menu(PEOPLE.member))).code, "authority");
  });

  test("through the JSON settings routes: a withheld change answers 403, a stored one 200", async () => {
    const control = fakeControl({ allowNetwork: false });
    const { service } = serviceWith(control);
    const at = await vpnChannel();
    const app = express();
    app.use("/page", settingsRoutes(async () => ({ target: at, door: doorOf("activity", person(PEOPLE.manager), { source: "activity" }) }), service));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    const post = async (value: unknown) => {
      const response = await fetch(`http://127.0.0.1:${port}/page/settings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: "channel", changes: [{ key: VPN_ENABLED, value }] }) });
      return { status: response.status, body: await response.json() as Loose };
    };
    try {
      const listed = await (await fetch(`http://127.0.0.1:${port}/page/settings?group=vpn`)).json() as { settings: Loose[] };
      assert.deepEqual(listed.settings.map((view) => [view.key, view.value, view.editable]), [[VPN_ENABLED, false, false]]);
      const withheld = await post(true);
      assert.deepEqual([withheld.status, (withheld.body.refusal as Loose).code, (withheld.body.refusal as Loose).text], [403, "withheld", "Turn on Network for this channel before enabling VPN."]);
      control.status = { ...control.status, allowNetwork: true, missingSecrets: ["VPN_PASSWORD"] };
      assert.deepEqual([(await post(true)).status, ((await post(true)).body.refusal as Loose).text], [403, "Missing channel Secrets: VPN_PASSWORD."]);
      control.status = { ...control.status, missingSecrets: [] };
      const stored = await post(true);
      assert.deepEqual([stored.status, stored.body.ok], [200, true]);
      assert.equal(control.setCalls.length, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test("the typed /vpn shows and changes it through the layer, on both intakes", () => {
    const out = runChild("commands");
    for (const intake of ["slack-pipeline", "platform-ingest"]) {
      assert.deepEqual(out[intake], {
        shown: "VPN: off. VPN is off. Change it with /vpn [on|off].",
        memberOff: "Nothing was changed: Only someone who manages this conversation can change that.",
        managerOn: `✅ VPN is now on for this conversation. ${CONNECTING} ${STARTING_NOTE}`,
        again: `VPN is already on. ${CONNECTING}`,
        shownAfter: `VPN: on. ${CONNECTING} Change it with /vpn [on|off].`,
        unmoved: "VPN is already off. VPN status is unavailable. Ask an administrator to check the service.",
        failed: "VPN is already on. VPN failed to connect: authentication failed.",
        unconfigured: "VPN does not apply here.",
        unconfiguredOn: `Nothing was changed: ${UNCONFIGURED}`,
        setCalls: [1, 2].map(() => ({ enabled: true, actor: PEOPLE.manager, source: intake === "slack-pipeline" ? "slack-command" : "chat-command" })),
        unconfiguredStatusCalls: 0,
      }, intake);
    }
  });
}
