// Who may switch a direct message's VPN (`vpn.enabled`, src/gateway/settings/vpn.ts) when the
// direct message is an OLDER one: stored before a conversation's manager rule was recorded, so its
// record has no `manageAccess` and reads as admins-only (config/channel-settings.ts
// LEGACY_MANAGE_ACCESS). Every door reads the same settings-layer rule, so the matrix is judged
// once through the service and the decisive row again through each door, the typed /vpn included
// (in a child process: replacing the control the built-in command uses needs a module mock).
// Owner decision 2026-12-06: in such an older direct message only an organization admin may (the
// rule owner-or-manager-strict); a direct message whose record names its manager rule keeps "its
// owner controls its VPN", a channel keeps its managers, and an organization admin always may.
// The VPN control is a fake throughout: no host helper runs.
import test from "node:test";
import { mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";
import { testEnvironment } from "../scripts/test-env.mjs";
import type { DoorContext, SettingActor, SettingsChangeResult, SettingTarget } from "../src/gateway/settings/types.ts";
import type { VpnControl, VpnStatus } from "../src/gateway/settings/vpn.ts";

type Loose = Record<string, unknown>;
const SELF = fileURLToPath(import.meta.url);
const CHILD = process.env.CG_SETTINGS_VPN_LEGACY_CHILD || "";

ensureTestEnv();

function fakeControl(): VpnControl & { status: VpnStatus; setCalls: { enabled: boolean; actor: string }[] } {
  const control = {
    status: { configured: true, allowNetwork: true, missingSecrets: [], enabled: false, running: false, busy: false, state: "off", message: "VPN is off." } as VpnStatus,
    setCalls: [] as { enabled: boolean; actor: string }[],
    async getStatus(): Promise<VpnStatus> { return { ...control.status }; },
    async setEnabled(_channelId: string, enabled: boolean, options: { actor: string; authorize(): Promise<boolean> }): Promise<VpnStatus> {
      if (!await options.authorize()) throw Object.assign(new Error("Only this channel's managers or an administrator can control its VPN."), { statusCode: 403 });
      control.setCalls.push({ enabled, actor: options.actor });
      control.status = { ...control.status, enabled, state: enabled ? "on" : "off", message: enabled ? "VPN connected." : "VPN is off." };
      return { ...control.status };
    },
  };
  return control;
}

/** The conversations of the matrix, each with a prepared VPN service and Network on. */
async function conversations(fx: typeof import("./fixtures/settings-fixture.ts"), patch: (slug: string, fields: Loose) => Promise<unknown>) {
  const vpn = { vpnService: { version: 1 }, allowNetwork: true };
  const make = async (owner: string, fields: Loose = {}) => { const dm = await fx.directMessage(owner); await patch(dm.slug, { ...vpn, ...fields }); return dm; };
  return {
    channel: await fx.channel(vpn),
    // A direct message created today: its record says who manages it ("members": its owner).
    dm: await make(fx.PEOPLE.owner),
    // The same, stored before the manager rule was recorded.
    legacyDm: await make(fx.PEOPLE.owner, { manageAccess: "" }),
    adminLegacyDm: await make(fx.PEOPLE.admin, { manageAccess: "" }),
    // Older still: no stored owner either (Slack fills it in at the next message; Teams and Google Chat do not).
    ownerlessLegacyDm: await make(fx.PEOPLE.owner, { manageAccess: "", dmUserId: "" }),
    // A stored rule that leaves the owner out: "admins" (an older record saved from the admin
    // dashboard stores it), or named managers without the owner.
    adminsDm: await make(fx.PEOPLE.owner, { manageAccess: "admins" }),
    customDm: await make(fx.PEOPLE.owner, { manageAccess: "custom", managers: [fx.PEOPLE.member] }),
    customOwnerDm: await make(fx.PEOPLE.owner, { manageAccess: "custom", managers: [fx.PEOPLE.owner] }),
  };
}

if (CHILD === "commands") await commandsChild();
else await parentTests();

// ── The typed /vpn, in a child process with the built-in control replaced ────────────────────
async function commandsChild(): Promise<void> {
  const control = fakeControl();
  const real = await import("../src/gateway/channel-vpn-control.js");
  mock.module("../src/gateway/channel-vpn-control.js", { namedExports: { ...real, getChannelVpnStatus: control.getStatus, setChannelVpnEnabled: control.setEnabled } });
  const { COMMANDS } = await import("../src/gateway/commands.ts");
  const { getChannelMeta, patchChannelMeta } = await import("../src/config/store.js");
  const fx = await import("./fixtures/settings-fixture.ts");
  await fx.seedPeople();
  const at = await conversations(fx, patchChannelMeta as unknown as (slug: string, fields: Loose) => Promise<unknown>);
  const say = async (where: { channelId: string; slug: string }, actor: string, arg: string): Promise<string> => {
    const said: string[] = [];
    control.status = { ...control.status, enabled: false, state: "off", message: "VPN is off." };
    const parsed = COMMANDS.parse(`/vpn ${arg}`, "slack-pipeline");
    const handled = await COMMANDS.dispatch(parsed!, { intake: "slack-pipeline", channelId: where.channelId, slug: where.slug, sessionKey: "1.0", actor, isAdmin: actor === fx.PEOPLE.admin, meta: await getChannelMeta(where.slug) },
      async (reply) => { said.push((reply as { text?: string }).text || ""); });
    return handled ? said.join("\n") : "not handled";
  };
  const out = {
    ownerOn: await say(at.legacyDm, fx.PEOPLE.owner, "on"),
    adminOn: await say(at.adminLegacyDm, fx.PEOPLE.admin, "on"),
    setCalls: control.setCalls,
  };
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

function runChild(mode: string): Loose {
  const env = { ...testEnvironment(process.env), CG_SETTINGS_VPN_LEGACY_CHILD: mode };
  const out = execFileSync(process.execPath, ["--experimental-test-module-mocks", "--no-warnings", SELF], { env, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });
  const line = out.trim().split("\n").filter((text) => text.startsWith("{")).at(-1);
  assert.ok(line, `the ${mode} child printed its record:\n${out}`);
  return JSON.parse(line) as Loose;
}

async function parentTests(): Promise<void> {
  const { createSettingsRegistry } = await import("../src/gateway/settings/registry.ts");
  const { createSettingsService } = await import("../src/gateway/settings/service.ts");
  const { createVpnSetting, VPN_ENABLED } = await import("../src/gateway/settings/vpn.ts");
  const { patchChannelMeta } = await import("../src/config/store.js");
  const fx = await import("./fixtures/settings-fixture.ts");
  const { PEOPLE, doorOf, person } = fx;
  await fx.seedPeople();
  const patch = patchChannelMeta as unknown as (slug: string, fields: Loose) => Promise<unknown>;
  const at = await conversations(fx, patch);

  function serviceWith(control: VpnControl) {
    const vpn = createVpnSetting(control);
    return createSettingsService(createSettingsRegistry(vpn.settings), { writers: { vpn: vpn.writer } });
  }
  const change = (service: ReturnType<typeof serviceWith>, target: SettingTarget, value: boolean, door: DoorContext): Promise<SettingsChangeResult> =>
    service.changeSettings({ scope: "channel", target, changes: [{ key: VPN_ENABLED, value }] }, door);
  /** "ok", or the refusal's code and words. */
  const outcome = (result: SettingsChangeResult): string => (result.ok ? "ok" : `${result.refusal.code}: ${result.refusal.text}`);
  const menu = (account: string) => doorOf("menu", person(account));
  const CONSOLE: SettingActor = { accountId: "admin-ui", principal: "admin-console", trusted: true };

  const OWNER_TEXT = "authority: Only the owner of this direct message, or an organization admin, can change that.";
  const OLDER_TEXT = "authority: Only an organization admin can change that in this older direct message.";
  const MANAGER_TEXT = "authority: Only someone who manages this conversation can change that.";
  const ADMIN_TEXT = "authority: Only organization admins can change that.";

  test("who may switch the VPN: the conversation matrix", async () => {
    const rows: [string, { channelId: string; slug: string }, DoorContext, string][] = [
      ["a channel's manager", at.channel, menu(PEOPLE.manager), "ok"],
      ["a channel's member", at.channel, menu(PEOPLE.member), MANAGER_TEXT],
      ["an organization admin in a channel", at.channel, menu(PEOPLE.admin), "ok"],
      ["a direct message's owner", at.dm, menu(PEOPLE.owner), "ok"],
      ["somebody else in a direct message", at.dm, menu(PEOPLE.member), OWNER_TEXT],
      // Was refused (owner-or-manager: a direct message's owner only); an organization admin always may.
      ["an organization admin in somebody's direct message", at.dm, menu(PEOPLE.admin), "ok"],
      // Was "ok": the owner decision this file exists for.
      ["an older direct message's non-admin owner", at.legacyDm, menu(PEOPLE.owner), OLDER_TEXT],
      ["somebody else in an older direct message", at.legacyDm, menu(PEOPLE.member), OLDER_TEXT],
      // Was refused, as above.
      ["an organization admin in somebody's older direct message", at.legacyDm, menu(PEOPLE.admin), "ok"],
      ["an organization admin in their own older direct message", at.adminLegacyDm, menu(PEOPLE.admin), "ok"],
      ["a person in an older direct message without a stored owner", at.ownerlessLegacyDm, menu(PEOPLE.owner), OLDER_TEXT],
      // Was refused, as above.
      ["an organization admin in an older direct message without a stored owner", at.ownerlessLegacyDm, menu(PEOPLE.admin), "ok"],
      ["the admin console in an older direct message", at.legacyDm, doorOf("admin", CONSOLE), "ok"],
      // Was "ok" (owner-or-manager ignored the stored rule in a direct message): the rule matches canManage.
      ["the owner of a direct message storing \"admins\"", at.adminsDm, menu(PEOPLE.owner), ADMIN_TEXT],
      ["an organization admin in a direct message storing \"admins\"", at.adminsDm, menu(PEOPLE.admin), "ok"],
      ["the owner of a direct message naming other managers", at.customDm, menu(PEOPLE.owner), ADMIN_TEXT],
      // A named manager who is not the owner: a direct message is its owner's.
      ["a named manager of somebody's direct message", at.customDm, menu(PEOPLE.member), ADMIN_TEXT],
      ["an organization admin in a direct message naming other managers", at.customDm, menu(PEOPLE.admin), "ok"],
      ["the owner of a direct message naming its owner", at.customOwnerDm, menu(PEOPLE.owner), "ok"],
    ];
    const seen: string[] = [];
    for (const [who, where, door] of rows) seen.push(`${who} -> ${outcome(await change(serviceWith(fakeControl()), where, true, door))}`);
    assert.deepEqual(seen, rows.map(([who, , , expected]) => `${who} -> ${expected}`));
  });

  test("an older direct message's non-admin owner: the same answer on every door, and the view says so", async () => {
    const tool = doorOf("tool", person(PEOPLE.owner, { origin: "slack_foreground" }));
    const doors: [string, DoorContext][] = [["command", doorOf("command", person(PEOPLE.owner))], ["menu", menu(PEOPLE.owner)],
      ["activity", doorOf("activity", person(PEOPLE.owner))], ["tool", tool]];
    for (const [name, door] of doors) {
      const control = fakeControl();
      assert.equal(outcome(await change(serviceWith(control), at.legacyDm, true, door)), OLDER_TEXT, name);
      // Refused before the control is asked.
      assert.deepEqual(control.setCalls, [], name);
    }
    // Never by voice, whoever asks.
    const voice = await change(serviceWith(fakeControl()), at.legacyDm, true, doorOf("voice", person(PEOPLE.owner, { origin: "voice_call" })));
    assert.equal(voice.ok ? "ok" : voice.refusal.code, "door");
    const [view] = await serviceWith(fakeControl()).describeSettings(at.legacyDm, menu(PEOPLE.owner), { scope: "channel", group: "vpn" });
    assert.deepEqual({ editable: view.editable, reason: view.reason || "", accepts: view.accepts }, { editable: false, reason: OLDER_TEXT.replace("authority: ", ""), accepts: [] });
    // Its owner once the record names its manager rule (a direct message created today says "members").
    await patch(at.legacyDm.slug, { manageAccess: "members" });
    try {
      assert.equal(outcome(await change(serviceWith(fakeControl()), at.legacyDm, true, menu(PEOPLE.owner))), "ok");
    } finally { await patch(at.legacyDm.slug, { manageAccess: "" }); }
  });

  test("the refusal names why, judged on the record it was read from", async () => {
    const { authorityRefusal, LINKED_DM_REFUSAL, OLDER_DM_ADMIN_REFUSAL } = await import("../src/gateway/settings/authority.ts");
    const dm = { isDM: true, dmUserId: "U_OWNER" };
    const rows: [string, Loose, string][] = [
      ["no stored manager rule", { ...dm }, OLDER_DM_ADMIN_REFUSAL],
      ["no stored owner", { ...dm, dmUserId: "", manageAccess: "members" }, OLDER_DM_ADMIN_REFUSAL],
      ["stored \"admins\"", { ...dm, manageAccess: "admins" }, ADMIN_TEXT.replace("authority: ", "")],
      ["named managers without the owner", { ...dm, manageAccess: "custom", managers: ["U_OTHER"] }, ADMIN_TEXT.replace("authority: ", "")],
      ["named managers with the owner", { ...dm, manageAccess: "custom", managers: ["U_OWNER"] }, OWNER_TEXT.replace("authority: ", "")],
      ["stored \"members\"", { ...dm, manageAccess: "members" }, OWNER_TEXT.replace("authority: ", "")],
      // A direct message created today whose work folder an admin linked to an older conversation's:
      // the projected record carries that conversation's (missing) rule, and the refusal says so.
      ["a linked work folder", { ...dm, workspaceOwnerSlug: "older", workspaceLink: { slug: "older" } }, LINKED_DM_REFUSAL],
      ["a channel", { manageAccess: "admins" }, MANAGER_TEXT.replace("authority: ", "")],
    ];
    assert.deepEqual(rows.map(([why, meta]) => `${why} -> ${authorityRefusal("owner-or-manager-strict", meta as never)}`),
      rows.map(([why, , text]) => `${why} -> ${text}`));
  });

  // Skill model swap (posture.skillSwap) follows the same rule since 0.7.3 (owner question
  // r4_skillswap): it was owner-or-manager, under which an older direct message's owner could turn
  // it on through every door but the agent's tool, whose gate asked canManage.
  test("skill model swap follows the VPN's rule: the same matrix, on every door", async () => {
    const { changeSettings } = await import("../src/gateway/settings/service.ts");
    const { POSTURE_SKILL_SWAP } = await import("../src/gateway/settings/posture.ts");
    // Turned off from on: the Enterprise entitlement only withholds turning it on.
    const swapAt = await conversations(fx, async (slug, fields) => patch(slug, { ...fields, skillRuntimeSwap: true }));
    const swap = async (where: { channelId: string; slug: string }, door: DoorContext): Promise<string> => {
      const result = await changeSettings({ scope: "channel", target: where, changes: [{ key: POSTURE_SKILL_SWAP, value: false }] }, door);
      if (result.ok) await patch(where.slug, { skillRuntimeSwap: true });
      return outcome(result);
    };
    const rows: [string, { channelId: string; slug: string }, DoorContext, string][] = [
      ["a channel's manager", swapAt.channel, menu(PEOPLE.manager), "ok"],
      ["a channel's member", swapAt.channel, menu(PEOPLE.member), MANAGER_TEXT],
      ["a direct message's owner", swapAt.dm, menu(PEOPLE.owner), "ok"],
      ["an organization admin in somebody's direct message", swapAt.dm, menu(PEOPLE.admin), "ok"],
      // Was "ok": the owner of an older direct message is no longer told yes here and no by the agent.
      ["an older direct message's non-admin owner", swapAt.legacyDm, menu(PEOPLE.owner), OLDER_TEXT],
      ["an organization admin in somebody's older direct message", swapAt.legacyDm, menu(PEOPLE.admin), "ok"],
      ["a person in an older direct message without a stored owner", swapAt.ownerlessLegacyDm, menu(PEOPLE.owner), OLDER_TEXT],
      ["the owner of a direct message storing \"admins\"", swapAt.adminsDm, menu(PEOPLE.owner), ADMIN_TEXT],
      ["the owner of a direct message naming other managers", swapAt.customDm, menu(PEOPLE.owner), ADMIN_TEXT],
      ["the owner of a direct message naming its owner", swapAt.customOwnerDm, menu(PEOPLE.owner), "ok"],
    ];
    const seen: string[] = [];
    for (const [who, where, door] of rows) seen.push(`${who} -> ${await swap(where, door)}`);
    assert.deepEqual(seen, rows.map(([who, , , expected]) => `${who} -> ${expected}`));
    // The older direct message's owner: the same words on every door, the agent's tool included.
    const tool = doorOf("tool", person(PEOPLE.owner, { origin: "slack_foreground" }));
    for (const [name, door] of [["command", doorOf("command", person(PEOPLE.owner))], ["menu", menu(PEOPLE.owner)], ["activity", doorOf("activity", person(PEOPLE.owner))], ["tool", tool]] as [string, DoorContext][]) {
      assert.equal(await swap(swapAt.legacyDm, door), OLDER_TEXT, name);
    }
  });

  test("the typed /vpn in an older direct message", () => {
    const out = runChild("commands");
    assert.deepEqual(out, {
      ownerOn: "Nothing was changed: Only an organization admin can change that in this older direct message.",
      adminOn: "✅ VPN is now on for this conversation. VPN connected.",
      setCalls: [{ enabled: true, actor: PEOPLE.admin }],
    });
  });
}
