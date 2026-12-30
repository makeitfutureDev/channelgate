// Which choices a person may pick (src/gateway/settings/service.ts describeSettings, settingOptions):
// a view lists only the values a change through that door would be accepted for (`accepts`), the
// stored value marked `locked` when the person could not choose it again, and a value the
// deployment withholds (an Enterprise entitlement) for nobody. Proven as a conformance matrix
// against the change path itself: for every actor, door, conversation and entitlement, every
// value a view accepts is prepared without a refusal, and every value it does not offer is refused.
import test from "node:test";
import assert from "node:assert/strict";
import { clearTestLicense, ensureTestEnv, testLicenseEnv } from "./helpers.js";
import type { DoorContext, PreparedChange, SettingActor, SettingDoor, SettingRefusal, SettingTarget, SettingValue, SettingView } from "../src/gateway/settings/types.ts";

ensureTestEnv();
testLicenseEnv({ tier: "enterprise" });
const { saveSettings } = await import("../src/config/settings.js");
const { getChannelMeta, patchChannelMeta } = await import("../src/config/store.js");
const { enterpriseFeatureEnabled } = await import("../src/ee/feature-entitlements.js");
const { SETTINGS } = await import("../src/gateway/settings/registry.ts");
const { describeSettings, prepareSettingsChange, settingOptions } = await import("../src/gateway/settings/service.ts");
const { POSTURE_LEAN, POSTURE_MODE, POSTURE_NETWORK, POSTURE_SKILL_SWAP } = await import("../src/gateway/settings/posture.ts");
const { POLICY_APPROVED_HARNESSES } = await import("../src/gateway/settings/policy.ts");
const { RUNTIME_HARNESS } = await import("../src/gateway/settings/runtime.ts");
const fx = await import("./fixtures/settings-fixture.ts");
const { PEOPLE, doorOf, person } = fx;

type Loose = Record<string, unknown>;
const patchMeta = patchChannelMeta as unknown as (slug: string, patch: Loose) => Promise<unknown>;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? "") === JSON.stringify(b ?? "");
const refusalOf = (result: PreparedChange | { refusal: SettingRefusal }): SettingRefusal | null => ("refusal" in result ? result.refusal : null);

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol" });
await fx.seedPeople();

const ADMIN_CONSOLE: SettingActor = { accountId: "admin UI", principal: "admin-console", trusted: true };
const ACTORS: Record<string, SettingActor> = {
  "organization admin": person(PEOPLE.admin),
  "direct-message owner": person(PEOPLE.owner),
  "channel manager": person(PEOPLE.manager),
  "approved member": person(PEOPLE.member),
  "admin console": ADMIN_CONSOLE,
};
const DOORS: SettingDoor[] = ["menu", "activity", "admin", "command", "voice"];
const SKILL_SWAP_WORDS = "Skill-specific engine and model switching requires an active Enterprise license.";
const HARNESS_POLICY_WORDS = "Changing a channel's approved harnesses requires an active Enterprise license.";

/** Each conversation the matrix runs in, as a target with a session. */
async function conversations(): Promise<Record<string, SettingTarget>> {
  const shared = await fx.channel();
  const raised = await fx.channel({ adminMode: true, allowBash: true, autoMode: true, cleanMode: true, allowNetwork: true, skillRuntimeSwap: true });
  const dm = await fx.directMessage(PEOPLE.owner);
  await patchMeta(dm.slug, { template: "custom" });
  const raisedDm = await fx.directMessage(PEOPLE.owner);
  await patchMeta(raisedDm.slug, { template: "custom", adminMode: true, allowBash: true, cleanMode: true, allowNetwork: true, skillRuntimeSwap: true });
  const templated = await fx.directMessage(PEOPLE.owner);
  await patchMeta(templated.slug, { template: "user" });
  const withSession = (at: { channelId: string; slug: string }): SettingTarget => ({ ...at, sessionKey: "root" });
  return {
    "shared channel": withSession(shared), "shared channel in Admin mode with every switch on": withSession(raised),
    "direct message": withSession(dm), "direct message in Admin mode with every switch on": withSession(raisedDm),
    "template-following direct message": withSession(templated),
  };
}

/** Every value of a setting a form could ever send: a toggle's two, a choice's whole list. */
async function everyValue(view: SettingView, target: SettingTarget, door: DoorContext): Promise<SettingValue[]> {
  if (view.kind === "toggle") return [true, false];
  const definition = SETTINGS.get(view.key)!;
  const meta = await getChannelMeta(target.slug) as Loose;
  const listed = await definition.options!({ scope: view.scope, target, door, meta, cache: new Map() }, {});
  return listed.map((option) => option.value);
}

async function matrix(enterprise: boolean): Promise<{ accepted: number; refused: number; keys: Set<string> }> {
  const targets = await conversations();
  if (!enterprise) clearTestLicense();
  assert.equal(enterpriseFeatureEnabled("skillModelRouting"), enterprise);
  const counted = { accepted: 0, refused: 0, keys: new Set<string>() };
  for (const [where, target] of Object.entries(targets)) {
    for (const [who, actor] of Object.entries(ACTORS)) {
      for (const name of DOORS) {
        const door = doorOf(name, actor);
        for (const view of await describeSettings(target, door)) {
          const at = `${enterprise ? "Enterprise" : "no Enterprise"} / ${where} / ${who} / ${name} / ${view.scope}:${view.key}`;
          if (view.accepts === null) continue;
          const offered = view.options ? view.options.map((option) => option.value) : view.accepts;
          // A locked option is only ever the stored value.
          for (const option of view.options || []) if (option.locked) assert.ok(same(option.value, view.value), `${at}: ${option.value} locked`);
          // Editable means a value other than the stored one is accepted.
          if (view.editable) assert.ok(view.accepts.some((value) => !same(value, view.value)), `${at}: editable, yet nothing else accepted`);
          for (const value of await everyValue(view, target, door)) {
            const refusal = refusalOf(await prepareSettingsChange({ target, scope: view.scope, changes: [{ key: view.key, value }] }, door));
            counted.keys.add(view.key);
            if (view.accepts.some((accepted) => same(accepted, value))) {
              counted.accepted += 1;
              assert.equal(refusal, null, `${at}: ${JSON.stringify(value)} is accepted by the view, yet ${JSON.stringify(refusal)}`);
            } else if (!same(value, view.value) && !offered.some((option) => same(option, value))) {
              // The stored value submitted again is no change; anything else not offered is refused.
              counted.refused += 1;
              assert.notEqual(refusal, null, `${at}: ${JSON.stringify(value)} is not offered, yet a change to it was prepared`);
            }
          }
        }
      }
    }
  }
  return counted;
}
/** Both branches ran, over the posture and the runtime choices. */
const covered = (counted: Awaited<ReturnType<typeof matrix>>): void => {
  assert.ok(counted.accepted > 500 && counted.refused > 100, JSON.stringify([counted.accepted, counted.refused]));
  for (const key of [POSTURE_MODE, POSTURE_NETWORK, POSTURE_LEAN, POSTURE_SKILL_SWAP, RUNTIME_HARNESS, "posture.auto", "runtime.model", "runtime.effort"]) assert.ok(counted.keys.has(key), key);
};

test("conformance: every value a view accepts is prepared, every value it does not offer is refused (Enterprise)", async () => {
  covered(await matrix(true));
});

test("conformance: every value a view accepts is prepared, every value it does not offer is refused (no Enterprise)", async () => {
  try { covered(await matrix(false)); } finally { testLicenseEnv({ tier: "enterprise" }); }
});

const views = async (target: SettingTarget, actor: SettingActor, door: SettingDoor = "menu"): Promise<Record<string, SettingView>> =>
  Object.fromEntries((await describeSettings(target, doorOf(door, actor), { scope: "channel" })).map((view) => [view.key, view]));
const pick = (view: SettingView) => ({ options: view.options, accepts: view.accepts, editable: view.editable, reason: view.reason });

test("Admin mode is not offered to a direct message's owner who is no organization admin; stored, it stays listed and locked", async () => {
  const dm = await fx.directMessage(PEOPLE.owner);
  await patchMeta(dm.slug, { template: "custom", adminMode: false, allowBash: true });
  const worker = (await views(dm, person(PEOPLE.owner)))[POSTURE_MODE];
  assert.deepEqual(pick(worker), { options: [{ value: "read", label: "Read-only" }, { value: "worker", label: "Worker" }], accepts: ["read", "worker"], editable: true, reason: "" });
  await patchMeta(dm.slug, { adminMode: true, allowBash: true });
  const admin = (await views(dm, person(PEOPLE.owner)))[POSTURE_MODE];
  assert.equal(admin.value, "admin");
  assert.deepEqual(pick(admin), {
    options: [{ value: "read", label: "Read-only" }, { value: "worker", label: "Worker" }, { value: "admin", label: "Admin", locked: true }],
    accepts: ["read", "worker"], editable: true, reason: "",
  });
  // In a shared conversation an organization admin is offered all three, the stored one included;
  // a member nothing: the stored mode alone, locked, and the reason.
  const shared = await fx.channel();
  assert.deepEqual((await views(shared, person(PEOPLE.admin)))[POSTURE_MODE].accepts, ["read", "worker", "admin"]);
  const member = (await views(shared, person(PEOPLE.member)))[POSTURE_MODE];
  assert.deepEqual([member.accepts, member.options?.map((option) => [option.value, option.locked]), member.editable],
    [[], [[member.value, true]], false]);
  assert.equal(member.reason, "Only organization admins change a shared conversation's mode, Auto and Clean.");
});

test("the network switch and Clean accept nothing from anybody but an organization admin", async () => {
  const shared = await fx.channel({ allowNetwork: true, cleanMode: false });
  const dm = await fx.directMessage(PEOPLE.owner);
  await patchMeta(dm.slug, { template: "custom", cleanMode: true });
  for (const [target, actor] of [[shared, PEOPLE.manager], [shared, PEOPLE.member], [dm, PEOPLE.owner]] as const) {
    for (const door of ["menu", "activity", "command"] as const) {
      const shown = await views(target, person(actor), door);
      for (const key of [POSTURE_NETWORK, POSTURE_LEAN]) {
        assert.deepEqual([shown[key].accepts, shown[key].editable, shown[key].reason], [[], false, "Only organization admins can change that."], `${actor} ${door} ${key}`);
      }
    }
  }
  for (const target of [shared, dm]) {
    const shown = await views(target, person(PEOPLE.admin));
    for (const key of [POSTURE_NETWORK, POSTURE_LEAN]) assert.deepEqual([shown[key].accepts, shown[key].editable], [[true, false], true], key);
  }
});

test("without Enterprise, skill model swap that is on can only be turned off, and one that is off cannot be changed, in the Enterprise words", async () => {
  const on = await fx.channel({ skillRuntimeSwap: true });
  const off = await fx.channel({ skillRuntimeSwap: false });
  clearTestLicense();
  try {
    for (const actor of [person(PEOPLE.manager), person(PEOPLE.admin), ADMIN_CONSOLE]) {
      const door = actor === ADMIN_CONSOLE ? "admin" : "menu";
      assert.deepEqual(pick((await views(on, actor, door))[POSTURE_SKILL_SWAP]), { options: null, accepts: [false], editable: true, reason: "" });
      assert.deepEqual(pick((await views(off, actor, door))[POSTURE_SKILL_SWAP]), { options: null, accepts: [false], editable: false, reason: SKILL_SWAP_WORDS });
      // The change path says the same, whoever asks: refused as withheld, before the store's gate.
      const refusal = refusalOf(await prepareSettingsChange({ target: off, scope: "channel", changes: [{ key: POSTURE_SKILL_SWAP, value: true }] }, doorOf(door, actor)));
      assert.deepEqual([refusal?.code, refusal?.text], ["withheld", SKILL_SWAP_WORDS]);
      assert.equal(refusalOf(await prepareSettingsChange({ target: on, scope: "channel", changes: [{ key: POSTURE_SKILL_SWAP, value: false }] }, doorOf(door, actor))), null);
    }
  } finally {
    testLicenseEnv({ tier: "enterprise" });
  }
  assert.deepEqual(pick((await views(off, person(PEOPLE.manager)))[POSTURE_SKILL_SWAP]), { options: null, accepts: [true, false], editable: true, reason: "" });
});

test("without Enterprise the approved harnesses are not editable, even for an organization admin", async () => {
  const shared = await fx.channel({ approvedEngines: ["harness:claude"] });
  assert.deepEqual([(await views(shared, person(PEOPLE.admin)))[POLICY_APPROVED_HARNESSES].editable, (await views(shared, ADMIN_CONSOLE, "admin"))[POLICY_APPROVED_HARNESSES].editable], [true, true]);
  clearTestLicense();
  try {
    for (const [actor, door] of [[person(PEOPLE.admin), "menu"], [ADMIN_CONSOLE, "admin"]] as const) {
      const view = (await views(shared, actor, door))[POLICY_APPROVED_HARNESSES];
      assert.deepEqual([view.value, view.accepts, view.editable, view.reason], [["harness:claude"], null, false, HARNESS_POLICY_WORDS], door);
      const refusal = refusalOf(await prepareSettingsChange({ target: shared, scope: "channel", changes: [{ key: POLICY_APPROVED_HARNESSES, value: "all" }] }, doorOf(door, actor)));
      assert.deepEqual([refusal?.code, refusal?.text], ["withheld", HARNESS_POLICY_WORDS], door);
    }
    // Somebody who may not change it at all is told that first.
    assert.deepEqual([(await views(shared, person(PEOPLE.member)))[POLICY_APPROVED_HARNESSES].reason], ["Only organization admins can change that."]);
  } finally {
    testLicenseEnv({ tier: "enterprise" });
  }
});

test("a draft approved-harness list narrows the harness choices it lists, and never what a change is judged on", async () => {
  const shared = await fx.channel({ approvedEngines: ["harness:claude"] });
  const admin = doorOf("admin", ADMIN_CONSOLE);
  const listed = async (draft: Record<string, SettingValue>) => (await settingOptions(RUNTIME_HARNESS, "channel", shared, admin, draft)).map((option) => option.value);
  assert.deepEqual(await listed({}), ["claude"]);
  assert.deepEqual(await listed({ [POLICY_APPROVED_HARNESSES]: ["harness:claude", "harness:codex"] }), ["claude", "codex"]);
  assert.deepEqual(await listed({ [POLICY_APPROVED_HARNESSES]: "all" }), ["claude", "codex"]);
  assert.deepEqual(await listed({ [POLICY_APPROVED_HARNESSES]: ["harness:codex"] }), ["codex"]);
  // The stored lock still decides the change.
  assert.notEqual(refusalOf(await prepareSettingsChange({ target: shared, scope: "channel", changes: [{ key: RUNTIME_HARNESS, value: "codex" }] }, admin)), null);
  assert.deepEqual((await getChannelMeta(shared.slug) as Loose).approvedEngines, ["harness:claude"]);
});

test("a draft lifts the stored harness lock only for somebody who could change that lock", async () => {
  const shared = { ...(await fx.channel({ approvedEngines: ["harness:claude"] })), sessionKey: "root" };
  const listed = async (actor: SettingActor, name: SettingDoor, draft: Record<string, SettingValue>) =>
    (await settingOptions(RUNTIME_HARNESS, "thread", shared, doorOf(name, actor), draft)).map((option) => option.value);
  for (const name of ["activity", "menu"] as SettingDoor[]) {
    for (const who of ["approved member", "channel manager"]) {
      const actor = ACTORS[who];
      // A member's unsaved "no lock" (or a wider one) lists exactly what no draft lists.
      for (const lock of ["all", null, ["harness:claude", "harness:codex"]] as SettingValue[]) {
        assert.deepEqual(await listed(actor, name, { [POLICY_APPROVED_HARNESSES]: lock }), await listed(actor, name, {}), `${who} on ${name}: ${JSON.stringify(lock)}`);
      }
      assert.deepEqual(await listed(actor, name, {}), ["claude"]);
    }
    // An organization admin's unsaved lock is what their form shows.
    assert.deepEqual(await listed(ACTORS["organization admin"], name, { [POLICY_APPROVED_HARNESSES]: "all" }), ["claude", "codex"]);
  }
  // Whatever a member listed is accepted: nothing outside the stored lock was offered.
  const member = doorOf("activity", ACTORS["approved member"]);
  for (const value of await listed(ACTORS["approved member"], "activity", { [POLICY_APPROVED_HARNESSES]: "all" })) {
    assert.equal(refusalOf(await prepareSettingsChange({ target: shared, scope: "thread", changes: [{ key: RUNTIME_HARNESS, value }] }, member)), null, String(value));
  }
});
