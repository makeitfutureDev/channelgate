// Login and Codex-home selection read engine facts (src/engines/registry.js), not harness names.
// Each site is compared here with the code it replaced, frozen below as it was before the change:
// the container credential gate (credentialError), the Codex home a prepared target and a target
// re-pointed at another license pick, and the Claude license an SSH session's `claude` uses. The
// table is every registered engine (the built-ins and their variants, one license of each kind,
// a license-shaped id whose record is gone) plus ids no adapter answers to.
import test from "node:test";
import assert from "node:assert/strict";
import { accessSync, constants, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

process.env.CG_WORKSPACE_DIR ||= tempDir("cg-ws-");
ensureTestEnv();
type AnyModule = Record<string, any>;
const { saveSettings, getSettings }: AnyModule = await import("../src/config/settings.js");
const store: AnyModule = await import("../src/config/engine-licenses.js");
const registry: AnyModule = await import("../src/engines/registry.js");
const credentials: AnyModule = await import("../src/runtimes/container/credentials.js");
const { egressActive, egressErrorFor }: AnyModule = await import("../src/runtimes/container/egress-hook.js");
const { codexLoginCandidatesFor }: AnyModule = await import("../src/gateway/channel-codex-auth.js");
const { codexEuLoginHome, codexEuLoginHint }: AnyModule = await import("../src/gateway/channel-codex-paths.js");
const { isProviderKind, licenseKindOfId, licenseLoginCommand, licenseLoginHome, licenseRecord }: AnyModule = await import("../src/engines/license-state.js");
const { operatorClaudeConfigDir }: AnyModule = await import("../src/gateway/claude-login.js");
const { engineRuntimeTarget }: AnyModule = await import("../src/gateway/engine-target.js");
const { resolveRuntime }: AnyModule = await import("../src/runtimes/resolve.js");
const { selectableLicenses }: AnyModule = await import("../src/gateway/license-pool.js");
const { isChannelEngineApproved, harnessPolicyEntry }: AnyModule = await import("../src/gateway/channel-engines.js");
const session: AnyModule = await import("../src/gateway/ssh-session.js");

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "" });
const KEY = "fixture-login-home-facts-key-0001";
const add = (input: Record<string, unknown>) => (store.createLicense(input) as { id: string }).id;
const licenses = {
  codexLogin: add({ kind: "codex-login", label: "Facts ChatGPT", type: "business" }),
  claudeLogin: add({ kind: "claude-login", label: "Facts Claude", type: "business" }),
  codexApi: add({ kind: "codex-api", label: "Facts OpenAI key", type: "api", apiKey: KEY }),
  claudeApi: add({ kind: "claude-api", label: "Facts server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: KEY, authScheme: "bearer", models: ["team-large"] }),
};
getSettings();
// Every engine switched on, so the SSH table can select any of them.
saveSettings({ engineEnabled: Object.fromEntries(registry.ENGINE_IDS.map((id: string) => [id, true])) });
getSettings();
const GONE = ["codex-lic-0badc0de", "claude-lic-0badc0de"];
const engines: unknown[] = [...registry.ENGINE_IDS, ...GONE, "", "unknown-engine", "constructor", undefined, null];
const label = (id: unknown) => (typeof id === "string" && id ? id : `(${String(id) || "empty"})`);

// ── The code as it was before this change ────────────────────────────────────────────────────
const oldIsBuiltinClaude = (engine: unknown) => engine === "claude";
const oldCodexHome = (engine: unknown, container: AnyModule) => {
  const adapter = registry.adapterFor(engine);
  const state = adapter?.cli === "codex" ? adapter.sessionState : null;
  return typeof state?.containerDir === "function" ? state.containerDir(container) : container[state?.containerDirKey || ""];
};
// The branch credentialError took, in its order.
const oldGateBranch = (engineId: unknown) => {
  if (engineId === "claude") return "claude";
  if (engineId === "codex-channel") return "codex-channel";
  if (engineId === "codex-eu") return "codex-eu";
  if (licenseKindOfId(engineId)?.id === "codex-login") return "codex-login";
  if (engineId === "codex") return "codex";
  return "";
};
function readable(file: string) {
  if (!file) return "";
  try { accessSync(file, constants.R_OK); return realpathSync(file); } catch { return ""; }
}
function codexMissingMessage(target: AnyModule) {
  const home = codexLoginCandidatesFor(target?.meta)?.[0];
  return home ? `Codex is not signed in for this channel — run \`codex login\` with CODEX_HOME=${path.dirname(home)} on the gateway host.` : credentials.CODEX_MISSING_MESSAGE;
}
function oldCredentialError(target: AnyModule, engineId: unknown, env: AnyModule) {
  const egress = egressErrorFor(target);
  if (egress) return new Error(egress);
  const modes = target?.container?.credentialMode || {};
  if (engineId === "claude") {
    if (modes.claude === "token") return null;
    if (modes.claude === "relay" && credentials.resolveClaudeCredentialSource(env)) return null;
    if (credentials.hasClaudeApiKey(env)) return null;
    return new Error(credentials.CLAUDE_MISSING_MESSAGE);
  }
  if (engineId === "codex-channel") {
    if (!egressActive(target)) return new Error("Codex (channel account) requires the container egress proxy. Enable proxy egress or use an authorized /sudo host thread.");
    const file = codexLoginCandidatesFor({ ...target?.meta, engine: engineId })?.[0];
    return file && readable(file) ? null : new Error("Connect this channel’s Codex account in channel Settings before selecting Codex (channel account).");
  }
  if (engineId === "codex-eu") {
    if (!egressActive(target)) return new Error("Codex EU requires the container egress proxy to relay its isolated ChatGPT login. Enable proxy egress or use an authorized /sudo host thread.");
    const file = readable(path.join(codexEuLoginHome(), "auth.json"));
    return file ? null : new Error(`Codex EU is not signed in — run \`${codexEuLoginHint()}\` on the gateway host.`);
  }
  if (licenseKindOfId(engineId)?.id === "codex-login") {
    const record = licenseRecord(engineId);
    if (!record) return new Error("This Codex license no longer exists. Choose another license for this conversation.");
    if (!egressActive(target)) return new Error(`${record.label} requires the container egress proxy to relay its isolated ChatGPT login. Enable proxy egress or use an authorized /sudo host thread.`);
    return readable(path.join(licenseLoginHome(engineId), "auth.json")) ? null : new Error(`${record.label} is not signed in — run \`${licenseLoginCommand(record)}\` on the gateway host.`);
  }
  if (engineId === "codex") {
    const candidates = codexLoginCandidatesFor(target?.meta);
    const liveFile = candidates ? readable(candidates[0]) : credentials.resolveCodexAuthFile(env);
    if (modes.codex === "missing") return new Error(codexMissingMessage(target));
    if (modes.codex === "relay") return liveFile ? null : new Error(codexMissingMessage(target));
    const file = target?.container?.codexAuthFile || liveFile;
    return file ? null : new Error(codexMissingMessage(target));
  }
  return null;
}
const isSignInLicense = (id: string) => !isProviderKind(licenseKindOfId(id)?.id);
function oldSshClaudeLicense(meta: AnyModule, gatewayEngine: string) {
  const placeable = selectableLicenses("claude", meta).filter((id: string) => id !== "claude" && typeof registry.adapterFor(id)?.terminalAccess === "function");
  const selected = [meta?.engine, gatewayEngine].find((id) => registry.isEngineId(id)) || "";
  if (placeable.includes(selected)) return selected;
  if (isChannelEngineApproved(meta, "claude")) return "claude";
  return placeable.find(isSignInLicense) || placeable[0] || "";
}

test("the table covers each harness, its variants and one license of every kind", () => {
  for (const id of ["claude", "codex", "codex-channel", "codex-eu", ...Object.values(licenses)]) assert.ok(engines.includes(id), `${id} is registered`);
  assert.ok(registry.ENGINE_IDS.some((id: string) => registry.adapterFor(id)?.modelFamily === "qwen"), "a provider harness is registered");
  for (const id of GONE) assert.equal(registry.isEngineId(id), false, `${id} has no record`);
});

test("isBuiltinClaude is true for the gateway's own Claude sign-in only", () => {
  for (const engine of engines) assert.equal(registry.isBuiltinClaude(engine), oldIsBuiltinClaude(engine), label(engine));
  assert.equal(registry.isBuiltinClaude(licenses.claudeLogin), false);
});

test("signInKindOf names the sign-in each old credential-gate branch checked", () => {
  const kindOfBranch: Record<string, string> = { claude: "claude-relay", "codex-channel": "codex-channel", "codex-eu": "codex-eu", "codex-login": "codex-license", codex: "codex-shared", "": "" };
  for (const engine of engines) assert.equal(registry.signInKindOf(engine), kindOfBranch[oldGateBranch(engine)], label(engine));
  assert.equal(registry.signInKindOf(licenses.codexLogin), "codex-license");
  assert.equal(registry.signInKindOf(GONE[0]), "codex-license", "a removed Codex sign-in license is still refused as one");
  assert.equal(registry.signInKindOf(licenses.codexApi), "");
  assert.equal(registry.signInKindOf(licenses.claudeLogin), "");
});

test("engineCodexHome is the directory the old expression picked, or ''", () => {
  const container = { home: "/home/agent", codexHome: "/home/agent/.codex", claudeConfigDir: "/home/agent/.claude", codexEuHome: "/home/agent/.codex-eu", codexChannelHome: "/home/agent/.codex-channel" };
  for (const shape of [container, { home: "/home/agent", codexHome: "/home/agent/.codex" }, {}]) {
    for (const engine of engines) assert.equal(registry.engineCodexHome(engine, shape), oldCodexHome(engine, shape) || "", `${label(engine)} in ${JSON.stringify(shape)}`);
  }
  assert.notEqual(registry.engineCodexHome(licenses.codexLogin, container), container.codexHome, "a Codex license has its own directory");
  assert.equal(registry.engineCodexHome("claude", container), "");
});

// The container credential gate, old against new, for every engine under every mode the gate
// reads: Claude token / relay / api-key / missing, Codex missing / relay / shared-file, proxy on
// and off, a settled auth file or none, an environment with an API key and a Codex login or
// without — first with no login anywhere, then with every login written.
function credentialMatrix() {
  const noLogins = { CODEX_HOME: path.join(os.tmpdir(), "cg-login-facts-no-codex-home") };
  const codexHome = tempDir("cg-login-facts-codex-");
  writeFileSync(path.join(codexHome, "auth.json"), "{}", { mode: 0o600 });
  const withKey = { ANTHROPIC_API_KEY: KEY, CODEX_HOME: codexHome };
  let checked = 0;
  for (const engine of engines) {
    for (const claude of ["token", "relay", "api-key", "missing"]) {
      for (const codex of ["missing", "relay", "shared-file"]) {
        for (const active of [true, false]) {
          for (const codexAuthFile of ["", path.join(codexHome, "auth.json")]) {
            for (const meta of [{ channelId: "C-facts" }, { channelId: "C-facts", engine, codexAuthSource: "channel" }]) {
              for (const env of [noLogins, withKey]) {
                const target = { meta, container: { credentialMode: { claude, codex }, egress: { active }, codexAuthFile } };
                const expected = oldCredentialError(target, engine, env);
                const actual = credentials.credentialError(target, engine, env);
                assert.equal(actual?.message ?? null, expected?.message ?? null, `${label(engine)} claude=${claude} codex=${codex} proxy=${active} file=${Boolean(codexAuthFile)} meta=${JSON.stringify(meta)} env=${Object.keys(env)}`);
                checked += 1;
              }
            }
          }
        }
      }
    }
  }
  return checked;
}

test("credentialError answers as before for every engine and mode, with no login anywhere", () => {
  assert.ok(credentialMatrix() > 1000);
  assert.equal(credentials.credentialError({ container: { credentialMode: { claude: "missing" } } }, "claude", {})?.message, credentials.CLAUDE_MISSING_MESSAGE);
});

test("credentialError answers as before for every engine and mode, with every login written", () => {
  const write = (file: string, body = "{}") => { mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(file, body, { mode: 0o600 }); };
  write(path.join(operatorClaudeConfigDir(), ".credentials.json"), '{"claudeAiOauth":{"accessToken":"operator"}}');
  write(path.join(codexEuLoginHome(), "auth.json"));
  write(path.join(licenseLoginHome(licenses.codexLogin), "auth.json"));
  const channelLogin = codexLoginCandidatesFor({ channelId: "C-facts", engine: "codex-channel", codexAuthSource: "channel" })?.[0];
  if (channelLogin) write(channelLogin);
  assert.ok(credentialMatrix() > 1000);
  // The table reached the open answers too, not only the refusals.
  const open = { meta: { channelId: "C-facts" }, container: { credentialMode: { claude: "relay", codex: "relay" }, egress: { active: true }, codexAuthFile: "" } };
  assert.equal(credentials.credentialError(open, "codex-eu", {}), null);
  assert.equal(credentials.credentialError(open, licenses.codexLogin, {}), null);
  assert.equal(credentials.credentialError(open, "claude", {}), null);
});

test("a prepared target and a target re-pointed at another engine pick the Codex home they picked before", () => {
  const settings = { cli: "auto", image: "channelgate/runtime:latest", idleMinutes: 10, maxRunning: 8, pidsLimit: 1024, memory: "", cpus: "", hasClaudeOauthToken: false };
  const prepared = new Map<unknown, AnyModule>();
  for (const engine of engines) {
    const target = resolveRuntime("login-home-facts", { platform: "slack", channelId: "C-facts", runtime: "container", engine }, { settings });
    const container = target.container;
    assert.equal(container.codexHome, oldCodexHome(engine, { ...container, codexHome: container.baseCodexHome }) || container.baseCodexHome, `prepareTarget ${label(engine)}`);
    prepared.set(engine, target);
  }
  // Re-pointing: from each of a few starting engines to every engine, as before (the shared home
  // first, then the engine's own directory over it).
  for (const from of ["claude", "codex", licenses.codexLogin, "codex-eu"]) {
    const base = prepared.get(from)!;
    for (const engine of engines) {
      const start = { ...base.container, codexHome: base.container.baseCodexHome || base.container.codexHome };
      const expected = oldCodexHome(engine, start) || start.codexHome;
      assert.equal(engineRuntimeTarget(base, engine).container.codexHome, expected, `${label(from)} → ${label(engine)}`);
    }
  }
  assert.equal(engineRuntimeTarget(prepared.get(licenses.codexLogin)!, "codex").container.codexHome, prepared.get("codex")!.container.codexHome, "a license's directory never leaks into the shared one");
});

test("sshClaudeLicense picks the license it picked before, and the session's own-login test matches", () => {
  const qwen = registry.ENGINE_IDS.find((id: string) => registry.adapterFor(id)?.modelFamily === "qwen");
  const seat = licenses.claudeLogin;
  const api = licenses.claudeApi;
  const codexOnly = [harnessPolicyEntry("codex")];
  const metas: AnyModule[] = [
    {}, { engine: "claude" }, { engine: "codex" },
    { engine: seat }, { engine: api }, { engine: qwen }, { engine: licenses.codexLogin },
    { approvedEngines: [harnessPolicyEntry("claude")] },
    { engine: "claude", approvedEngines: [harnessPolicyEntry("claude"), seat] },
    { engine: seat, approvedEngines: [seat] },
    { engine: "codex", approvedEngines: codexOnly },
    { engine: "codex", approvedEngines: [...codexOnly, api] },
    { engine: "codex", approvedEngines: [...codexOnly, api, seat] },
    { engine: "codex", approvedEngines: [...codexOnly, qwen] },
    { engine: qwen, approvedEngines: [qwen, "claude"] },
    { engine: "codex", approvedEngines: [] },
  ];
  const outputs = new Set<string>();
  for (const meta of metas) {
    for (const gatewayEngine of ["claude", "codex", seat, api, qwen, licenses.codexLogin]) {
      const expected = oldSshClaudeLicense(meta, gatewayEngine);
      assert.equal(session.sshClaudeLicense(meta, { gatewayEngine }), expected, `${JSON.stringify(meta)} gateway=${gatewayEngine}`);
      outputs.add(expected);
    }
  }
  for (const expected of ["claude", seat, api, ""]) assert.ok(outputs.has(expected), `the table reaches ${label(expected)}`);
  assert.ok(!outputs.has(qwen), "a provider harness is never placed in a terminal");
  // installSession's "is this the gateway's own login" test, over every license the picker
  // returns: a Claude-harness id, "claude" or "" — never another harness's default license.
  for (const id of outputs) assert.equal(registry.isDefaultLicense(id), id === "claude", label(id));
});

test("every sign-in kind the registry names is one the container credential gate handles", () => {
  const handled = new Set(["", "claude-relay", "codex-channel", "codex-eu", "codex-license", "codex-shared"]);
  for (const engine of engines) assert.ok(handled.has(registry.signInKindOf(engine)), label(engine));
});
