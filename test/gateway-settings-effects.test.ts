// What a gateway settings save does afterwards, as declared in the settings table
// (src/config/gateway-settings.ts `effects`, run by src/web/settings-write.ts), and the restart
// notice every settings answer carries (`restartNeeded`).
//
//   1. the declarations: the closed effect map, which keys carry which effect, env ⇔ the env effect;
//   2. per effect id, through PUT /api/settings: a body that changes a key runs its effect once, a
//      body that sends the stored value again runs nothing, and all of them together run in the
//      pinned order (env, default-license, run-slots, sessions, license-key, the Slack reconnect,
//      workspace-skills) — observed in a child process, because module mocks need their own loader;
//   3. `restartNeeded`: exactly the changed settings that count only after a restart, in table
//      order; a GET and a stale (409) save carry it empty.
import test from "node:test";
import { mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { testEnvironment } from "../scripts/test-env.mjs";
import { SECRET_MARKERS, SEED_ADMIN_PASSWORD, gatewaySettingsSeed } from "./fixtures/gateway-settings-fixture.ts";

type Json = Record<string, any>;

const SELF = fileURLToPath(import.meta.url);
const CHILD = process.env.CG_GWSET_EFFECTS_CHILD || "";

ensureTestEnv();

async function seedSettings(): Promise<Json> {
  const { hashPassword } = await import("../src/web/security.js");
  const { saveSettings } = await import("../src/config/settings.js");
  const seed = gatewaySettingsSeed({ adminPasswordHash: await hashPassword(SEED_ADMIN_PASSWORD) as string, fsRoot: tempDir("cg-gwset-effects-root-") as string });
  saveSettings(seed);
  return seed;
}

async function listen(router: express.Router): Promise<{ base: string; close: () => void }> {
  const app = express();
  app.use(express.json());
  app.use("/api", router);
  app.use((error: { statusCode?: number; status?: number; message: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.statusCode || error.status || 500).json({ error: error.message });
  });
  const server = await new Promise<Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`, close: () => { server.closeAllConnections(); server.close(); } };
}

async function call(base: string, method: "GET" | "PUT", body?: Json): Promise<{ status: number; body: Json }> {
  const response = await fetch(`${base}/settings`, {
    method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() as Json };
}

if (CHILD === "effects") await effectsChild();
else await parentTests();

// ── 2. Effects (child process, --experimental-test-module-mocks) ──────────────────────────────
// Every effect function is replaced by a recorder; the ones that touch only this process's own
// state (the environment, run slots, sessions, the default-license move) still call the real one.
async function effectsChild(): Promise<void> {
  const calls: string[] = [];
  const settings = await import("../src/config/settings.js");
  const run = await import("../src/gateway/run.js");
  const auth = await import("../src/web/auth.js");
  const license = await import("../src/ee/license.js");
  const sync = await import("../src/gateway/skills/workspace-sync.js");
  const defaults = await import("../src/gateway/default-license.ts");
  mock.module("../src/config/settings.js", { namedExports: { ...settings, applySettingsToEnv: () => { calls.push("applySettingsToEnv"); return settings.applySettingsToEnv(); } } });
  mock.module("../src/gateway/run.js", { namedExports: { ...run, refreshRunSlots: () => { calls.push("refreshRunSlots"); return run.refreshRunSlots(); } } });
  mock.module("../src/web/auth.js", { namedExports: { ...auth, invalidateAllSessions: () => { calls.push("invalidateAllSessions"); return auth.invalidateAllSessions(); } } });
  mock.module("../src/ee/license.js", { namedExports: { ...license, onLicenseKeyChanged: () => { calls.push("onLicenseKeyChanged"); return {}; } } });
  mock.module("../src/gateway/skills/workspace-sync.js", { namedExports: { ...sync, syncWorkspaceSkillsOrThrow: async () => { calls.push("syncWorkspaceSkillsOrThrow"); return { ok: true, stub: true }; } } });
  mock.module("../src/gateway/default-license.ts", { namedExports: { ...defaults, makeDefaultLicense: (engine: string, options: Json) => {
    calls.push(`makeDefaultLicense:${engine}`);
    return (defaults.makeDefaultLicense as (engine: string, options: Json) => Promise<Json>)(engine, options);
  } } });
  const { createSettingsRouter } = await import("../src/web/routes/settings.js");
  // The Slack manager's state before each save (a scenario's fourth element names another).
  let slackStatus = "connected";
  const slack = {
    snapshot: () => ({ status: slackStatus, connected: slackStatus === "connected" }),
    connect: async () => { calls.push("slack.connect"); return { status: "connected", connected: true }; },
  };
  const { base, close } = await listen((createSettingsRouter as (options: Json) => express.Router)({ slack }));
  const seed = await seedSettings();
  const storedGrants = (settings.getSettings() as Json).accessGrants;
  // [name, body, the stored settings to start from (default: the seed), the Slack manager's status
  // (default: connected)]. `connectSlack: undefined` sends the body without the flag.
  const scenarios: Array<[string, Json, Json?, string?]> = [
    ["env changed", { sessionKeepalive: "5m" }],
    ["env unchanged", { sessionKeepalive: seed.sessionKeepalive }],
    ["default-license changed", { engine: "claude" }],
    ["default-license unchanged", { engine: seed.engine }],
    // The stored default is disabled, so the default in effect is another license: re-enabling the
    // stored one changes the default without changing the stored key, and storing the license
    // already in effect changes the key without changing the default.
    ["default-license, stored default re-enabled", { engine: seed.engine, engineEnabled: { [seed.engine]: true } }, { ...seed, engineEnabled: { ...seed.engineEnabled, [seed.engine]: false } }],
    ["default-license, the default in effect stored", { engine: "claude" }, { ...seed, engineEnabled: { ...seed.engineEnabled, [seed.engine]: false } }],
    ["run-slots changed", { maxConcurrentRuns: 21 }],
    ["run-slots, both keys changed", { maxConcurrentRuns: 21, reservedInteractiveRuns: 6 }],
    ["run-slots unchanged", { maxConcurrentRuns: seed.maxConcurrentRuns, reservedInteractiveRuns: seed.reservedInteractiveRuns }],
    ["sessions changed", { adminPassword: "a-new-admin-password", currentAdminPassword: SEED_ADMIN_PASSWORD }],
    // No password is stored, so clearing it stores what was already there.
    ["sessions unchanged", { clearAdminPassword: true }, { ...seed, adminPassword: "" }],
    ["license-key changed", { licenseKey: "a-new-license-key" }],
    ["license-key unchanged", { licenseKey: SECRET_MARKERS.licenseKey }],
    ["workspace-skills changed", { accessGrants: { skills: [], allowedMcps: [] } }],
    ["workspace-skills unchanged", { accessGrants: storedGrants }],
    ["restart-needed changed", { skillsSyncIntervalMinutes: 30, logoColor: "#abcdef" }],
    ["restart-needed unchanged", { skillsSyncIntervalMinutes: seed.skillsSyncIntervalMinutes, logoColor: "#abcdef" }],
    ["every effect at once", {
      engine: "claude", maxConcurrentRuns: 21, reservedInteractiveRuns: 6, adminPassword: "a-new-admin-password", currentAdminPassword: SEED_ADMIN_PASSWORD,
      licenseKey: "a-new-license-key", accessGrants: { skills: [], allowedMcps: [] }, sessionKeepalive: "5m", skillsSyncIntervalMinutes: 30, connectSlack: true,
    }],
    // The Slack reconnect: `connectSlack` true always, false never, and absent only when the save
    // changed a Slack connection key or Slack is configured but neither connected nor connecting.
    ["slack: flag absent, an unrelated key changed", { connectSlack: undefined, logoColor: "#abcdef", maxConcurrentRuns: 21 }],
    ["slack: flag absent, a Slack token changed", { connectSlack: undefined, slackBotToken: "xoxb-cg-effects-new-bot-token" }],
    ["slack: flag absent, the same Slack token again", { connectSlack: undefined, slackBotToken: SECRET_MARKERS.slackBotToken }],
    ["slack: flag absent, another chat system's connection key changed", { connectSlack: undefined, teamsTenantId: "cg-effects-tenant" }],
    ["slack: flag true, an unrelated key changed", { connectSlack: true, logoColor: "#abcdef" }],
    ["slack: flag false, a Slack token changed", { connectSlack: false, slackBotToken: "xoxb-cg-effects-new-bot-token" }],
    ["slack: flag absent, configured but disconnected", { connectSlack: undefined, logoColor: "#abcdef" }, seed, "disconnected"],
    ["slack: flag absent, configured after a failed connect", { connectSlack: undefined, logoColor: "#abcdef" }, seed, "error"],
    ["slack: flag absent, configured and reconnecting on its own", { connectSlack: undefined, logoColor: "#abcdef" }, seed, "connecting"],
  ];
  const out: Json = {};
  for (const [name, body, start = seed, status = "connected"] of scenarios) {
    settings.saveSettings(start);
    slackStatus = status;
    calls.length = 0;
    process.env.SESSION_KEEPALIVE = "env-sentinel";
    const answer = await call(base, "PUT", { connectSlack: false, ...body });
    out[name] = {
      status: answer.status,
      calls: [...calls],
      env: process.env.SESSION_KEEPALIVE ?? null,
      restartNeeded: answer.body.restartNeeded ?? null,
      defaultLicense: answer.body.defaultLicense ?? null,
      workspaceSync: answer.body.workspaceSync ?? null,
      ...(answer.status >= 400 ? { error: answer.body.error } : {}),
    };
  }
  close();
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

function runChild(mode: string): Json {
  const env = { ...testEnvironment(process.env), CG_GWSET_EFFECTS_CHILD: mode };
  const out = execFileSync(process.execPath, ["--experimental-test-module-mocks", "--no-warnings", SELF], { env, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });
  const line = out.trim().split("\n").filter((text) => text.startsWith("{")).at(-1);
  assert.ok(line, `the ${mode} child printed its record:\n${out}`);
  return JSON.parse(line) as Json;
}

async function parentTests(): Promise<void> {
  const { GATEWAY_SETTINGS_FIELDS, GATEWAY_SETTING_EFFECTS } = await import("../src/config/gateway-settings.ts");
  const { SETTINGS_EFFECTS, changedSettingKeys, connectionSettingsChanged, restartNeededOf, settingsEffectsOf, slackReconnectWanted } = await import("../src/web/settings-write.ts");

  // ── 1. The declarations ───────────────────────────────────────────────────────────────────────
  test("the effect map holds exactly the declared effects, and each is carried by the keys it serves", () => {
    assert.deepEqual(Object.keys(SETTINGS_EFFECTS), [...GATEWAY_SETTING_EFFECTS]);
    assert.deepEqual([...GATEWAY_SETTING_EFFECTS], ["env", "default-license", "run-slots", "sessions", "license-key", "workspace-skills"]);
    const carriers = Object.fromEntries(GATEWAY_SETTING_EFFECTS.map((effect) => [effect, GATEWAY_SETTINGS_FIELDS.filter((field) => field.effects?.includes(effect)).map((field) => field.name)]));
    assert.deepEqual(carriers, {
      env: GATEWAY_SETTINGS_FIELDS.filter((field) => field.env).map((field) => field.name),
      "default-license": ["engine"],
      "run-slots": ["maxConcurrentRuns", "reservedInteractiveRuns"],
      sessions: ["adminPassword"],
      "license-key": ["licenseKey"],
      "workspace-skills": ["accessGrants"],
    });
    assert.equal(carriers.env.length, 8);
  });

  test("only keys whose stored value moved count as changed; their effects come once each, in order", () => {
    const before = { a: 1, grants: { skills: ["x"] }, gone: "y" };
    const after = { a: 1, grants: { skills: ["x"] }, gone: "", added: 2 };
    assert.deepEqual(changedSettingKeys({ a: 1, grants: { skills: ["x"] }, gone: "", added: 2 }, before, after), ["gone", "added"]);
    assert.deepEqual(settingsEffectsOf(["accessGrants", "reservedInteractiveRuns", "maxConcurrentRuns", "slackBotToken", "sessionKeepalive", "engine", "logoColor"]),
      ["env", "default-license", "run-slots", "workspace-skills"]);
    assert.deepEqual(settingsEffectsOf(["logoColor", "no-such-key"]), []);
    // The default-license move follows the default in effect before the save, not the stored key.
    assert.deepEqual(settingsEffectsOf([], { patch: { engine: "codex" }, defaultBefore: "claude" }), ["default-license"]);
    assert.deepEqual(settingsEffectsOf(["engine"], { patch: { engine: "claude" }, defaultBefore: "claude" }), []);
    assert.deepEqual(settingsEffectsOf(["engine"], { patch: {}, defaultBefore: "claude" }), []);
  });

  test("each reconnect key names the chat system it configures, and only those keys do", () => {
    const byTransport: Json = {};
    for (const field of GATEWAY_SETTINGS_FIELDS) {
      assert.equal(field.applies === "reconnect", Boolean(field.transport), field.name);
      if (field.transport) (byTransport[field.transport] ??= []).push(field.name);
    }
    assert.deepEqual(byTransport.slack, ["slackBotToken", "slackAppToken", "slackSigningSecret"]);
    assert.ok(byTransport.googlechat.length && byTransport.msteams.length);
    assert.equal(connectionSettingsChanged(["logoColor", "teamsTenantId"], "slack"), false);
    assert.equal(connectionSettingsChanged(["logoColor", "slackSigningSecret"], "slack"), true);
  });

  test("the Slack reconnect decision: true always, false never, absent only for a connection change or a dropped connection", () => {
    const up = { status: "connected", connected: true };
    for (const status of ["connected", "connecting", "disconnected", "error"]) {
      const snapshot = { status, connected: status === "connected" };
      assert.equal(slackReconnectWanted(true, false, snapshot), true);
      assert.equal(slackReconnectWanted(false, true, snapshot), false);
      assert.equal(slackReconnectWanted(undefined, true, snapshot), true);
    }
    assert.equal(slackReconnectWanted(undefined, false, up), false);
    assert.equal(slackReconnectWanted(undefined, false, { status: "connecting", connected: false }), false);
    assert.equal(slackReconnectWanted(undefined, false, { status: "disconnected", connected: false }), true);
    assert.equal(slackReconnectWanted(undefined, false, { status: "error", connected: false }), true);
    assert.equal(slackReconnectWanted("yes", false, up), false, "a flag that is not a boolean counts as absent");
  });

  test("restartNeeded lists the changed restart settings in table order, and nothing else", () => {
    const restart = GATEWAY_SETTINGS_FIELDS.filter((field) => field.applies === "restart").map((field) => field.name);
    assert.deepEqual(restartNeededOf([...restart].reverse().concat(["logoColor", "maxConcurrentRuns"])), restart);
    assert.deepEqual(restartNeededOf(["skillsSyncIntervalMinutes", "logoColor"]), ["skillsSyncIntervalMinutes"]);
    assert.deepEqual(restartNeededOf(["logoColor"]), []);
  });

  // ── 2. Through the route ──────────────────────────────────────────────────────────────────────
  test("PUT /api/settings runs a changed key's effects once and an unchanged key's never, in the pinned order", () => {
    const record = runChild("effects");
    const ok = (calls: string[], extra: Json = {}): Json => ({ status: 200, calls, env: "env-sentinel", restartNeeded: [], defaultLicense: null, workspaceSync: null, ...extra });
    const moved = { previous: "codex", threadsMoving: 0 };
    const synced = { ok: true, stub: true };
    assert.deepEqual(record, {
      "env changed": ok(["applySettingsToEnv"], { env: "5m" }),
      "env unchanged": ok([]),
      "default-license changed": ok(["makeDefaultLicense:claude"], { defaultLicense: moved }),
      "default-license unchanged": ok([]),
      "default-license, stored default re-enabled": ok(["makeDefaultLicense:codex"], { defaultLicense: { previous: "claude", threadsMoving: 0 } }),
      "default-license, the default in effect stored": ok([]),
      "run-slots changed": ok(["refreshRunSlots"]),
      "run-slots, both keys changed": ok(["refreshRunSlots"]),
      "run-slots unchanged": ok([]),
      "sessions changed": ok(["invalidateAllSessions"]),
      "sessions unchanged": ok([]),
      "license-key changed": ok(["onLicenseKeyChanged"]),
      "license-key unchanged": ok([]),
      "workspace-skills changed": ok(["syncWorkspaceSkillsOrThrow"], { workspaceSync: synced }),
      "workspace-skills unchanged": ok([]),
      "restart-needed changed": ok([], { restartNeeded: ["skillsSyncIntervalMinutes"] }),
      "restart-needed unchanged": ok([]),
      "every effect at once": ok(["applySettingsToEnv", "makeDefaultLicense:claude", "refreshRunSlots", "invalidateAllSessions", "onLicenseKeyChanged", "slack.connect", "syncWorkspaceSkillsOrThrow"],
        { env: "5m", restartNeeded: ["skillsSyncIntervalMinutes"], defaultLicense: moved, workspaceSync: synced }),
      "slack: flag absent, an unrelated key changed": ok(["refreshRunSlots"]),
      // applySettingsToEnv rewrites every variable from the stored settings, the seed's keepalive included.
      "slack: flag absent, a Slack token changed": ok(["applySettingsToEnv", "slack.connect"], { env: "17m" }),
      "slack: flag absent, the same Slack token again": ok([]),
      "slack: flag absent, another chat system's connection key changed": ok([]),
      "slack: flag true, an unrelated key changed": ok(["slack.connect"]),
      "slack: flag false, a Slack token changed": ok(["applySettingsToEnv"], { env: "17m" }),
      "slack: flag absent, configured but disconnected": ok(["slack.connect"]),
      "slack: flag absent, configured after a failed connect": ok(["slack.connect"]),
      "slack: flag absent, configured and reconnecting on its own": ok([]),
    });
  });

  // ── 3. The answers keep one shape ─────────────────────────────────────────────────────────────
  test("a GET and a stale save answer restartNeeded: [], a save names what it changed", async () => {
    const { saveSettings } = await import("../src/config/settings.js");
    const { createSettingsRouter } = await import("../src/web/routes/settings.js");
    const { base, close } = await listen((createSettingsRouter as (options: Json) => express.Router)({}));
    try {
      const seed = await seedSettings();
      const loaded = await call(base, "GET");
      assert.equal(loaded.status, 200);
      assert.deepEqual(loaded.body.restartNeeded, []);
      saveSettings({ logoColor: "#fedcba" });
      const stale = await call(base, "PUT", { connectSlack: false, skillsSyncIntervalMinutes: 30, settingsVersion: loaded.body.settingsVersion });
      assert.equal(stale.status, 409);
      assert.equal(stale.body.code, "settings_version_conflict");
      assert.deepEqual(stale.body.restartNeeded, []);
      const saved = await call(base, "PUT", { connectSlack: false, skillsSyncIntervalMinutes: 30 });
      assert.equal(saved.status, 200);
      assert.deepEqual(saved.body.restartNeeded, ["skillsSyncIntervalMinutes"]);
      assert.equal(seed.skillsSyncIntervalMinutes !== 30, true);
      const again = await call(base, "PUT", { connectSlack: false, skillsSyncIntervalMinutes: 30 });
      assert.deepEqual(again.body.restartNeeded, [], "the same value again needs no restart");
      const listed = await call(base, "GET");
      assert.deepEqual(Object.keys(saved.body), ["ok", ...Object.keys(listed.body)], "a save answers ok plus the GET's keys");
      assert.deepEqual(Object.keys(stale.body), ["error", "code", "stale", ...Object.keys(listed.body)], "a stale save answers the GET's keys");
    } finally {
      close();
    }
  });
}
