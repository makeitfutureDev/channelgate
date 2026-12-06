// Settings as JSON (src/web/settings-api.ts): the three routes a browser page mounts over the
// settings service. The router decides nothing: who is asking and about what comes from the
// mounting page's `resolve`, and every rule is the service's. Mounted by the Activity page's
// thread Settings panel (src/web/activity-thread-settings.ts, test/activity-thread-settings.test.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import express, { type Request } from "express";
import { clearTestLicense, ensureTestEnv, testLicenseEnv } from "./helpers.js";
import type { DoorContext, SettingTarget } from "../src/gateway/settings/types.ts";

ensureTestEnv();
const { saveSettings } = await import("../src/config/settings.js");
const { getChannelMeta } = await import("../src/config/store.js");
const { settingsRoutes } = await import("../src/web/settings-api.ts");
const { RUNTIME_EFFORT, RUNTIME_MODEL } = await import("../src/gateway/settings/runtime.ts");
const { createVpnSetting, VPN_ENABLED } = await import("../src/gateway/settings/vpn.ts");
const { createSettingsRegistry } = await import("../src/gateway/settings/registry.ts");
const { createSettingsService } = await import("../src/gateway/settings/service.ts");
const fx = await import("./fixtures/settings-fixture.ts");
const { MEMORY, PEOPLE, TOOLBOX_KEY, doorOf, person } = fx;

type Loose = Record<string, unknown>;
type Call = (method: "GET" | "POST", route: string, body?: unknown) => Promise<{ status: number; body: Loose; text: string }>;
saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol" });
await fx.seedPeople();
const service = fx.testService();

/** A page that mounted the routes: `who` is the page's whole contribution. */
async function page(who: (req: Request) => { target: SettingTarget; door: DoorContext }, run: (call: Call) => Promise<void>, parent = false, over: Parameters<typeof settingsRoutes>[1] = service) {
  const app = express();
  // A page whose app already parses JSON, and one whose app does not: the routes work under both.
  if (parent) app.use(express.json());
  app.use("/page", settingsRoutes(async (req) => who(req), over));
  app.use((error: Error, _req: unknown, res: { status(code: number): { json(body: unknown): void } }, _next: unknown) => { res.status(500).json({ error: error.message }); });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await run(async (method, route, body) => {
      const response = await fetch(`http://127.0.0.1:${port}/page${route}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }) });
      const text = await response.text();
      let parsed: Loose = {};
      try { parsed = JSON.parse(text) as Loose; } catch { /* not JSON: the test looks at the text */ }
      return { status: response.status, body: parsed, text };
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
const activity = (account: string, extra: Partial<DoorContext> = {}) => doorOf("activity", person(account), { source: "activity", ...extra });

test("GET settings and GET settings/options answer what the service shows this door", async () => {
  const at = await fx.channel({ memory: true, model: "sonnet" });
  const target = { ...at, sessionKey: "root" };
  await page(() => ({ target, door: activity(PEOPLE.manager) }), async (call) => {
    const all = await call("GET", "/settings");
    assert.equal(all.status, 200);
    const views = all.body.settings as Loose[];
    // The session's runtime settings, the conversation's default and the conversation's own.
    assert.deepEqual(views.map((view) => `${view.scope}:${view.key}`), ["thread:runtime.harness", "thread:runtime.license", "thread:runtime.model", "thread:runtime.effort",
      "channel:runtime.harness", "channel:runtime.license", "channel:runtime.model", "channel:runtime.effort", `channel:${MEMORY}`, `channel:${TOOLBOX_KEY}`, "person:test.replyMentions"]);
    const model = views.find((view) => view.key === RUNTIME_MODEL)!;
    assert.deepEqual([model.value, model.effective, model.inheritedFrom, model.editable, model.said], ["", "sonnet", "channel", true, "Model: sonnet (from the conversation)"]);
    // What this person may choose: every listed model; memory only off, since turning it on here needs a card.
    assert.deepEqual(model.accepts, (model.options as Loose[]).map((option) => option.value));
    assert.deepEqual(views.find((view) => view.key === MEMORY)!.accepts, [false]);

    const filtered = await call("GET", `/settings?scope=channel&keys=${MEMORY},runtime.model`);
    assert.deepEqual((filtered.body.settings as Loose[]).map((view) => [view.key, view.value]), [["runtime.model", "sonnet"], [MEMORY, true]]);
    assert.deepEqual(((await call("GET", "/settings?scope=thread&group=runtime")).body.settings as Loose[]).length, 4);
    assert.deepEqual((await call("GET", "/settings?group=policy")).body.settings, [views.find((view) => view.key === MEMORY)]);
    // The groups the settings layer names, those this test service declares nothing in included.
    for (const group of ["workspace", "vpn", "directory"]) {
      const listed = await call("GET", `/settings?group=${group}`);
      assert.deepEqual([listed.status, listed.body.settings], [200, []], group);
    }

    const efforts = await call("GET", `/settings/options?key=${RUNTIME_EFFORT}&scope=thread`);
    assert.deepEqual([efforts.status, (efforts.body.options as Loose[]).map((option) => option.value)], [200, ["low", "medium", "high", "xhigh"]]);
    const drafted = await call("GET", `/settings/options?key=${RUNTIME_EFFORT}&scope=thread&draft=${encodeURIComponent(JSON.stringify({ "runtime.harness": "codex", "runtime.model": "gpt-6.2-sol" }))}`);
    assert.deepEqual((drafted.body.options as Loose[]).map((option) => option.value), ["low", "medium", "high", "xhigh", "max", "ultra"]);
    // The conversation's default has its own choices on this page.
    assert.deepEqual(((await call("GET", `/settings/options?key=${RUNTIME_EFFORT}&scope=channel`)).body.options as Loose[]).map((option) => option.value), ["low", "medium", "high", "xhigh"]);
    // A setting at a scope it does not have offers nothing.
    assert.deepEqual((await call("GET", `/settings/options?key=${MEMORY}&scope=thread`)).body, { options: [] });

    for (const route of ["/settings?scope=everything", "/settings?group=everything", "/settings/options?scope=thread", `/settings/options?key=${RUNTIME_EFFORT}`,
      `/settings/options?key=${RUNTIME_EFFORT}&scope=thread&draft=nonsense`, `/settings/options?key=${RUNTIME_EFFORT}&scope=thread&draft=[1]`]) {
      const refused = await call("GET", route);
      assert.equal(refused.status, 400, route);
      assert.equal(typeof refused.body.error, "string", route);
    }
  });
});

test("POST settings changes through the service and answers a refusal with its code's status", async () => {
  const at = await fx.channel({ memory: false });
  const target = { ...at, sessionKey: "root" };
  const who = { account: PEOPLE.manager as string, extra: {} as Partial<DoorContext> };
  for (const parent of [false, true]) {
    await page(() => ({ target, door: activity(who.account, who.extra) }), async (call) => {
      who.account = PEOPLE.manager; who.extra = {};
      const effort = parent ? "low" : "high";
      const saved = await call("POST", "/settings", { scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: effort }] });
      assert.equal(saved.status, 200);
      assert.deepEqual([saved.body.ok, (saved.body.changed as Loose[]).map((outcome) => [outcome.key, outcome.to]), saved.body.notes], [true, [[RUNTIME_EFFORT, effort]], []]);
      assert.equal(fx.threadRows(at.slug, "root").effort, effort);
      assert.deepEqual(fx.events("thread_setting_changed").at(-1)?.data, { thread: "root", door: "activity", source: "activity", changed: [{ key: RUNTIME_EFFORT, from: parent ? "high" : "", to: effort }] });

      // Each refusal code as a status: wrong (400), not allowed (403), lost a race (409).
      const refused = async (body: unknown, extra: Partial<DoorContext> = {}, account: string = PEOPLE.manager) => {
        who.account = account; who.extra = extra;
        const response = await call("POST", "/settings", body);
        return [response.status, response.body.ok, (response.body.refusal as Loose | undefined)?.code];
      };
      assert.deepEqual(await refused({ scope: "thread", changes: [{ key: "runtime.speed", value: "fast" }] }), [400, false, "unknown"]);
      assert.deepEqual(await refused({ scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: "no-such-effort" }] }), [400, false, "invalid"]);
      assert.deepEqual(await refused({ scope: "thread", changes: [{ key: MEMORY, value: true }] }), [400, false, "not-applicable"]);
      // A scope a door does not reach (the admin page changes no session).
      assert.deepEqual(await refused({ scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: "medium" }] }, { door: "admin" }), [403, false, "door"]);
      assert.deepEqual(await refused({ scope: "channel", changes: [{ key: MEMORY, value: true }] }), [403, false, "card"]);
      assert.deepEqual(await refused({ scope: "channel", changes: [{ key: MEMORY, value: true }] }, { cardApproved: true }, PEOPLE.member), [403, false, "authority"]);
      assert.deepEqual(await refused({ scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: "medium" }], expected: { engine: "", model: "", effort: "xhigh" } }), [409, false, "stale"]);
      assert.equal((await metaOf(at.slug)).memory, false);
      assert.equal(fx.threadRows(at.slug, "root").effort, effort);

      // A request that is not a change at all never reaches the service.
      who.account = PEOPLE.manager; who.extra = {};
      for (const body of [{}, { scope: "thread" }, { scope: "thread", changes: [] }, { scope: "thread", changes: "effort" }, { scope: "thread", changes: [{ value: "high" }] },
        { scope: "everything", changes: [{ key: RUNTIME_EFFORT, value: "high" }] }, { scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: "high" }], expected: ["high"] }]) {
        const response = await call("POST", "/settings", body);
        assert.deepEqual([response.status, typeof response.body.error], [400, "string"], JSON.stringify(body));
      }
    }, parent);
  }
});

test("a value the deployment withholds whoever asks answers 403 'withheld', in the entitlement's words", async () => {
  const at = await fx.channel({ skillRuntimeSwap: false });
  const app = express();
  // The built-in service: skill model swap is a setting of the build.
  app.use("/page", settingsRoutes(async () => ({ target: at, door: activity(PEOPLE.manager) })));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/page`;
  clearTestLicense();
  try {
    const view = ((await (await fetch(`${base}/settings?scope=channel&keys=posture.skillSwap`)).json()) as { settings: Loose[] }).settings[0];
    assert.deepEqual([view.accepts, view.editable, view.reason], [[false], false, "Skill-specific engine and model switching requires an active Enterprise license."]);
    const response = await fetch(`${base}/settings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: "channel", changes: [{ key: "posture.skillSwap", value: true }] }) });
    const body = await response.json() as Loose;
    assert.deepEqual([response.status, body.ok, (body.refusal as Loose).code, (body.refusal as Loose).text], [403, false, "withheld", "Skill-specific engine and model switching requires an active Enterprise license."]);
    assert.equal((await metaOf(at.slug)).skillRuntimeSwap, false);
  } finally {
    testLicenseEnv({ tier: "enterprise" });
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a setting kept outside the record (an external writer): its refusals answer with their code's status, and it changes alone", async () => {
  // The VPN switch over a fake control (src/gateway/settings/vpn.ts): the host service is never asked.
  const state = { on: false, error: null as Error | null, allowNetwork: true };
  const vpn = createVpnSetting({
    getStatus: async () => ({ configured: true, allowNetwork: state.allowNetwork, missingSecrets: [], enabled: state.on, running: false, busy: false, state: state.on ? "on" : "off", message: state.on ? "VPN connected." : "VPN is off." }),
    setEnabled: async (_channelId, enabled, { authorize }) => {
      if (!(await authorize())) throw Object.assign(new Error("Only this channel's managers or an administrator can control its VPN."), { statusCode: 403 });
      if (state.error) throw state.error;
      state.on = enabled;
      return { configured: true, allowNetwork: true, missingSecrets: [], enabled, running: enabled, busy: false, state: enabled ? "on" : "off", message: enabled ? "VPN connected." : "VPN is off." };
    },
  });
  const withVpn = createSettingsService(createSettingsRegistry([...service.registry.all(), ...vpn.settings]), { writers: { ...fx.TEST_WRITERS, vpn: vpn.writer } });
  const at = await fx.channel({ vpnService: { version: 1 }, allowNetwork: true, memory: true });
  const vpnChange = (value: unknown) => ({ scope: "channel", changes: [{ key: VPN_ENABLED, value }] });
  await page(() => ({ target: at, door: activity(PEOPLE.manager) }), async (call) => {
    const listed = await call("GET", "/settings?group=vpn");
    assert.deepEqual((listed.body.settings as Loose[]).map((view) => [view.key, view.value, view.editable]), [[VPN_ENABLED, false, true]]);
    const stored = await call("POST", "/settings", vpnChange(true));
    assert.deepEqual([stored.status, stored.body.ok, (stored.body.changed as Loose[]).map((outcome) => [outcome.key, outcome.to])], [200, true, [[VPN_ENABLED, true]]]);
    assert.deepEqual(stored.body.notes, ["VPN connected."]);
    const answers: [Error, number, string][] = [
      [Object.assign(new Error("enabled must be a boolean."), { statusCode: 400 }), 400, "invalid"],
      [Object.assign(new Error("No."), { statusCode: 403 }), 403, "authority"],
      [Object.assign(new Error("Not configured."), { statusCode: 409 }), 403, "withheld"],
      [Object.assign(new Error("Could not control it."), { statusCode: 503 }), 501, "unavailable"],
      [new Error("spawn failed"), 501, "unavailable"],
    ];
    for (const [error, status, code] of answers) {
      state.error = error;
      const refused = await call("POST", "/settings", vpnChange(false));
      assert.deepEqual([refused.status, (refused.body.refusal as Loose).code], [status, code], error.message);
    }
    state.error = null;
    // Never beside another setting: 400, nothing applied, nothing written.
    const mixed = await call("POST", "/settings", { scope: "channel", changes: [{ key: MEMORY, value: false }, { key: VPN_ENABLED, value: false }] });
    assert.deepEqual([mixed.status, (mixed.body.refusal as Loose).code, (mixed.body.refusal as Loose).text], [400, "invalid", "VPN changes on its own: change it separately."]);
    assert.deepEqual([state.on, (await metaOf(at.slug)).memory], [true, true]);
  }, false, withVpn);
});

test("nothing in a request names who is asking or about what", async () => {
  const mine = await fx.channel({ memory: false }), theirs = await fx.channel({ memory: false });
  await page(() => ({ target: { ...mine, sessionKey: "root" }, door: activity(PEOPLE.member) }), async (call) => {
    // A body and a query that try to point somewhere else, or to act as somebody else.
    const smuggled = { scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: "high" }], target: { ...theirs, sessionKey: "root" }, slug: theirs.slug, channelId: theirs.channelId, sessionKey: "other",
      door: { door: "admin", actor: { accountId: "admin-ui", principal: "admin-console", trusted: true }, cardApproved: true }, actor: PEOPLE.admin, cardApproved: true };
    assert.equal((await call("POST", `/settings?slug=${theirs.slug}&userId=${PEOPLE.admin}`, smuggled)).status, 200);
    assert.deepEqual(fx.threadRows(mine.slug, "root"), { effort: "high" });
    assert.deepEqual(fx.threadRows(theirs.slug, "root"), {});
    assert.deepEqual(fx.threadRows(theirs.slug, "other"), {});
    assert.equal(fx.events("thread_setting_changed").at(-1)?.author, PEOPLE.member);
    // Still a member on the Activity page: no manager's change, card or not.
    const memory = await call("POST", "/settings", { ...smuggled, scope: "channel", changes: [{ key: MEMORY, value: true }] });
    assert.deepEqual([memory.status, (memory.body.refusal as Loose).code], [403, "card"]);
    assert.equal((await metaOf(mine.slug)).memory, false);
    assert.equal((await metaOf(theirs.slug)).memory, false);
    // A read for another person is the asker's own.
    const person_ = await call("GET", `/settings?scope=person&userId=${PEOPLE.admin}`);
    assert.deepEqual((person_.body.settings as Loose[]).map((view) => view.key), ["test.replyMentions"]);
  });
  // What the page cannot resolve is the page's error, through its own error handler.
  await page(() => { throw new Error("Sign in first."); }, async (call) => {
    for (const [method, route, body] of [["GET", "/settings", undefined], ["GET", `/settings/options?key=${RUNTIME_EFFORT}&scope=thread`, undefined], ["POST", "/settings", { scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: "low" }] }]] as const) {
      const response = await call(method, route, body);
      assert.deepEqual([response.status, response.body], [500, { error: "Sign in first." }], route);
    }
  });
});

test("a page whose admission refuses answers 403 on every route, with the page's own words", async () => {
  const at = await fx.channel({ memory: false });
  const target = { ...at, sessionKey: "root" };
  const state = { member: false };
  const admission = async () => { if (!state.member) throw new Error("You are no longer in this conversation."); };
  const refusal = (key: string) => ({ ok: false, refusal: { code: "authority", key, text: "You are no longer in this conversation.", detail: { kind: "worded", text: "You are no longer in this conversation." } } });
  await page(() => ({ target, door: activity(PEOPLE.manager, { admission }) }), async (call) => {
    const listed = await call("GET", "/settings");
    assert.deepEqual([listed.status, listed.body], [403, refusal("")]);
    const options = await call("GET", `/settings/options?key=${RUNTIME_EFFORT}&scope=thread`);
    assert.deepEqual([options.status, options.body], [403, refusal(RUNTIME_EFFORT)]);
    const changed = await call("POST", "/settings", { scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: "high" }] });
    assert.deepEqual([changed.status, changed.body], [403, refusal(RUNTIME_EFFORT)]);
    assert.deepEqual(fx.threadRows(at.slug, "root"), {});
    // Admitted again, the same requests are answered.
    state.member = true;
    assert.equal((await call("GET", "/settings")).status, 200);
    assert.equal((await call("GET", `/settings/options?key=${RUNTIME_EFFORT}&scope=thread`)).status, 200);
  });
});

test("a secret's value is in no answer: not a view, an outcome or a refusal", async () => {
  const OLD = "old-toolbox-key-7Qm4", NEW = "new-toolbox-key-9Zx2";
  const at = await fx.channel({ makeToolboxKey: OLD });
  const said: string[] = [];
  const leaked = () => said.some((text) => [OLD, NEW, "9Zx2-short"].some((secret) => text.includes(secret)));
  await page(() => ({ target: at, door: activity(PEOPLE.manager) }), async (plain) => {
    const call: Call = async (...args) => { const response = await plain(...args); said.push(response.text); return response; };
    const view = ((await call("GET", `/settings?keys=${TOOLBOX_KEY}`)).body.settings as Loose[])[0];
    // On the Activity page: whether one is set, and its last four characters.
    assert.deepEqual([view.value, view.effective, view.last4, view.said], [{ configured: true }, { configured: true }, "7Qm4", "Toolbox key: set"]);
    const changed = await call("POST", "/settings", { scope: "channel", changes: [{ key: TOOLBOX_KEY, value: NEW }], expected: { makeToolboxKey: { configured: true } } });
    assert.deepEqual([changed.status, (changed.body.changed as Loose[]).map((outcome) => [outcome.from, outcome.to])], [200, [[{ configured: true }, { configured: true }]]]);
    assert.equal((await metaOf(at.slug)).makeToolboxKey, NEW);
    // Refusals that had the value in hand.
    const short = await call("POST", "/settings", { scope: "channel", changes: [{ key: TOOLBOX_KEY, value: "9Zx2-short" }] });
    assert.deepEqual([short.status, (short.body.refusal as Loose).text], [400, "That value was not accepted."]);
    assert.equal((await call("POST", "/settings", { scope: "channel", changes: [{ key: TOOLBOX_KEY, value: OLD }], expected: { makeToolboxKey: { configured: false } } })).status, 409);
    assert.equal((await call("GET", "/settings")).status, 200);
  });
  // Somebody who may not change it, and a page everybody can see.
  await page(() => ({ target: at, door: activity(PEOPLE.member) }), async (plain) => {
    const denied = await plain("POST", "/settings", { scope: "channel", changes: [{ key: TOOLBOX_KEY, value: OLD }] });
    said.push(denied.text);
    assert.equal(denied.status, 403);
    said.push((await plain("GET", "/settings")).text);
  });
  await page(() => ({ target: at, door: activity(PEOPLE.manager, { surface: "shared" }) }), async (plain) => {
    const shared = await plain("POST", "/settings", { scope: "channel", changes: [{ key: TOOLBOX_KEY, value: OLD }] });
    said.push(shared.text);
    assert.deepEqual([shared.status, (shared.body.refusal as Loose).code], [403, "door"]);
    const listed = await plain("GET", "/settings");
    said.push(listed.text);
    assert.equal((listed.body.settings as Loose[]).some((view) => view.key === TOOLBOX_KEY), false);
  });
  assert.equal(said.length, 9);
  assert.equal(leaked(), false);
  // The last four characters: in the manager's own view of it on the Activity page, and nowhere else.
  assert.deepEqual([said.filter((text) => text.includes("7Qm4")).length, said.filter((text) => text.includes("9Zx2")).length], [1, 1]);
  assert.equal((await metaOf(at.slug)).makeToolboxKey, NEW);
});

test("the routes read no store themselves, and only the Activity page's thread panel mounts them", () => {
  const source = readFileSync(new URL("../src/web/settings-api.ts", import.meta.url), "utf8");
  assert.equal(source.includes(".prepare("), false);
  // The registry tells an access setting from the others, and an access change waits for the
  // conversation's membership lock (neither reads a store).
  assert.deepEqual([...source.matchAll(/from "(\.[^"]+)"/g)].map((match) => match[1]).sort(),
    ["../gateway/settings/registry.ts", "../gateway/settings/service.ts", "../gateway/settings/types.ts", "../platforms/membership-lock.ts"]);
  for (const file of ["../src/web/app.js", "../src/web/activity.js", "../src/web/routes/admin.js"]) {
    assert.equal(readFileSync(new URL(file, import.meta.url), "utf8").includes("settings-api"), false, file);
  }
  assert.ok(readFileSync(new URL("../src/web/activity-thread-settings.ts", import.meta.url), "utf8").includes('from "./settings-api.ts"'));
});

async function metaOf(slug: string): Promise<Loose> { return (await getChannelMeta(slug)) as Loose; }
