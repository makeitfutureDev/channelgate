// The daemon's own Anthropic API key never enters a container whose only way out is the egress
// proxy (src/runtimes/container/engine-key-env.ts, security review 2026-12-05 recommendation 4).
//
// What must hold, for BOTH harnesses' environments (buildClaudeEnv and buildCodexEnv):
//   - behind the egress proxy the engine holds the channel's relay placeholder under
//     ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN, never the key;
//   - the proxy swaps that placeholder for the daemon's CURRENT key on api.anthropic.com only, in
//     the two headers a key rides in, only for the channel it was minted for and only while that
//     channel has live work and approves the gateway's Claude;
//   - a lookup that fails removes the name instead of leaving the key (fail closed);
//   - the environment is EXACTLY what it was where the rule does not apply: the legacy bridge
//     mode, a raw-network channel, a host run, a key that belongs to a custom endpoint, a provider
//     run that brings its own credential — and OPENAI_API_KEY / CODEX_API_KEY everywhere, for
//     which the proxy has no relay.
// Real sockets and real TLS for the swap: `api.anthropic.com` resolves through an injected lookup
// to a 127.0.0.1 upstream that the TEST-ONLY allowLoopbackHosts admits.
import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import path from "node:path";
import { mkdtempSync, readFileSync } from "node:fs";
import { ensureTestEnv, tempDir, trackTempDir } from "./helpers.js";

ensureTestEnv();

type Loose = Record<string, any>;
const keyEnv = await import("../src/runtimes/container/engine-key-env.ts");
const service = (await import("../src/gateway/egress/service.js")) as Loose;
const grants = (await import("../src/gateway/egress/grants.js")) as Loose;
const liveness = (await import("../src/gateway/egress/liveness.js")) as Loose;
const { corePlaceholder } = (await import("../src/gateway/egress/placeholders.js")) as Loose;
const { CLAUDE_API_RELAY_NAMES } = (await import("../src/gateway/egress/catalog-rules.js")) as Loose;
const { createCaCertificate, issueLeafCertificate } = (await import("../src/gateway/egress/x509.js")) as Loose;
const { egressProvider, setEgressProvider } = (await import("../src/runtimes/container/egress-hook.js")) as Loose;
const { upsertChannelEntry, patchChannelMeta, defaultChannelMeta } = (await import("../src/config/store.js")) as Loose;
const { resolveRuntime } = (await import("../src/runtimes/resolve.js")) as Loose;
const credentials = (await import("../src/runtimes/container/credentials.js")) as Loose;
const { buildClaudeEnv } = (await import("../src/engines/claude.js")) as Loose;
const { buildCodexEnv } = (await import("../src/engines/codex.js")) as Loose;
const { ENGINE_SERVICE_SECRET_NAMES } = (await import("../src/engines/child-env.js")) as Loose;
const { qwenProviderEnv } = (await import("../src/engines/qwen.js")) as Loose;
const { getDb } = (await import("../src/db/index.js")) as Loose;

const SETTINGS = { cli: "auto", image: "channelgate/runtime:latest", idleMinutes: 10, maxRunning: 8, pidsLimit: 1024, memory: "", cpus: "", hasClaudeOauthToken: false, egressMode: "proxy", egressSecretsStrict: false };
// Dummy values in the shape of the real ones; nothing here is a credential.
const API_KEY = "sk-ant-api03-FAKE-daemon-key-0001";
const AUTH_TOKEN = "FAKE-daemon-bearer-token-0001";
const OPENAI_KEY = "sk-FAKE-openai-daemon-key-0001";
const CODEX_KEY = "sk-FAKE-codex-daemon-key-0001";
const REAL = [API_KEY, AUTH_TOKEN];
const DAEMON: Record<string, string> = { PATH: "/usr/bin", ANTHROPIC_API_KEY: API_KEY, ANTHROPIC_AUTH_TOKEN: AUTH_TOKEN, OPENAI_API_KEY: OPENAI_KEY, CODEX_API_KEY: CODEX_KEY };
const CHANNEL = "C_KEYENV";
const OTHER = "C_KEYENV_OTHER";
const HOSTS = ["api.anthropic.com", "elsewhere.test"];
const PLACEHOLDER = /^cgph_r[a-z2-7]{32}$/;
// The variables that only say "the proxy is this container's egress" (egress-env.js and the
// builders' own proxy-mode additions): not part of what the key rule changes.
const { EGRESS_ENV_NAMES } = (await import("../src/runtimes/container/egress-env.js")) as Loose;
const EGRESS_ONLY = new Set<string>([...EGRESS_ENV_NAMES, "CG_CLAUDE_MAIN", "DISABLE_TELEMETRY", "NODE_OPTIONS", "AGENT_BROWSER_ARGS"]);

// The grants read the daemon's key live from process.env at every swap: these tests own the four
// names for the life of this file (each test file is its own process).
const saved = Object.fromEntries(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "CODEX_API_KEY"].map((name) => [name, process.env[name]]));
delete process.env.ANTHROPIC_BASE_URL;
for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY"]) process.env[name] = DAEMON[name];

const listen = (server: net.Server) => new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
const pki = createCaCertificate({ commonName: "fake public root", days: 30 });
const contexts = Object.fromEntries(HOSTS.map((hostname) => {
  const leaf = issueLeafCertificate({ caCertPem: pki.certPem, caKeyPem: pki.keyPem, hostname });
  return [hostname, tls.createSecureContext({ key: leaf.keyPem, cert: leaf.certPem })];
}));
const seen: { host: string; headers: http.IncomingHttpHeaders }[] = [];
// Echoes the credential headers it received, like an API that reports a bad key back.
const upstream = https.createServer({ SNICallback: (name, done) => done(null, contexts[name]) }, (req, res) => {
  seen.push({ host: String(req.headers.host || ""), headers: req.headers });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ "x-api-key": req.headers["x-api-key"] || "", authorization: req.headers.authorization || "" }));
});
const upstreamPort = await listen(upstream);
const bundlePath = path.join(tempDir("cg-keyenv-run-"), "egress-ca.pem");
const status = await service.startEgressService({
  log: { log() {}, warn() {} },
  caDir: path.join(tempDir("cg-keyenv-ca-"), "egress-ca"),
  socketRoot: trackTempDir(mkdtempSync("/tmp/cgke-")),
  bundlePath,
  mountpoint: path.join(tempDir("cg-keyenv-mp-"), "egress"),
  systemBundle: "",
  lookup: async (hostname: string) => {
    if (HOSTS.includes(hostname)) return [{ address: "127.0.0.1", family: 4 }];
    throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  },
  upstreamCa: [pki.certPem],
  allowLoopbackHosts: HOSTS,
});

async function registerChannel(channelId: string, extra: Loose = {}) {
  const entry = await upsertChannelEntry(channelId, { name: channelId, type: "channel", isDM: false, platform: "slack" });
  await patchChannelMeta(entry.slug, (existing: Loose) => ({ ...(existing || defaultChannelMeta({ channelId, name: channelId, type: "channel", isDM: false })), allowNetwork: true, ...extra }));
  return entry;
}
const targetFor = (channelId: string, slug: string, meta: Loose = {}, settings: Loose = SETTINGS) =>
  resolveRuntime(slug, { platform: "slack", channelId, allowNetwork: true, ...meta }, { settings });

const entry = await registerChannel(CHANNEL);
const other = await registerChannel(OTHER);
const target = await targetFor(CHANNEL, entry.slug);
const otherTarget = await targetFor(OTHER, other.slug);
const bound = await service.ensureChannelEgress(target);
const otherBound = await service.ensureChannelEgress(otherTarget);

const noRealValue = (env: Record<string, string>, label: string) => {
  const text = JSON.stringify(env);
  for (const value of REAL) assert.ok(!text.includes(value), `${label}: the real Anthropic key is in the environment`);
};
const egressRows = () => getDb().prepare("SELECT data FROM events WHERE event = 'egress' ORDER BY id").all().map((row: Loose) => JSON.parse(row.data || "{}"));

// CONNECT through a channel's socket, then one HTTPS request trusting the written bundle.
async function request({ socketPath = bound.socketPath, host = "api.anthropic.com", headers = {} }: { socketPath?: string; host?: string; headers?: Record<string, string> } = {}) {
  const socket = net.connect(socketPath);
  const head = await new Promise<{ status: number }>((resolve, reject) => {
    let buf = Buffer.alloc(0);
    socket.on("error", reject);
    socket.on("connect", () => socket.write(`CONNECT ${host}:${upstreamPort} HTTP/1.1\r\nHost: ${host}:${upstreamPort}\r\n\r\n`));
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.indexOf("\r\n\r\n") < 0) return;
      socket.off("data", onData);
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(buf.toString("latin1"))?.[1]) });
    };
    socket.on("data", onData);
  });
  assert.equal(head.status, 200, "the tunnel to an engine host opens");
  const secure = tls.connect({ socket, servername: host, ca: readFileSync(bundlePath, "utf8"), ALPNProtocols: ["http/1.1"] });
  await new Promise<void>((resolve, reject) => { secure.once("secureConnect", () => resolve()); secure.once("error", reject); });
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ createConnection: () => secure, host, port: upstreamPort, method: "POST", path: "/v1/messages", headers }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => { secure.destroy(); resolve({ status: Number(res.statusCode), body }); });
    });
    req.on("error", reject);
    req.end();
  });
}

test.after(async () => {
  await service.stopEgressService();
  upstream.close();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test("the names stay in step with the relay rules, and only the Anthropic API itself is canonical", () => {
  assert.equal(status.running, true, status.error);
  assert.deepEqual([...keyEnv.ANTHROPIC_KEY_ENV_NAMES], [...CLAUDE_API_RELAY_NAMES], "every name the helper relays has a relay rule");
  for (const name of keyEnv.ANTHROPIC_KEY_ENV_NAMES) assert.ok(ENGINE_SERVICE_SECRET_NAMES.includes(name), `${name} is a key child-env.js passes through`);
  for (const [url, canonical] of [[undefined, true], ["", true], ["https://api.anthropic.com", true], ["https://api.anthropic.com/", true], [" https://api.anthropic.com// ", true],
    ["https://llm.example.test", false], ["http://api.anthropic.com", false], ["https://api.anthropic.com.evil.test", false], ["https://api.anthropic.com/v1", false]] as const) {
    assert.equal(keyEnv.isCanonicalAnthropicEndpoint(url), canonical, String(url));
  }
});

test("Claude behind the proxy: the engine holds the channel's placeholders, and no real key", () => {
  assert.equal(target.container.egress.active, true);
  const env = buildClaudeEnv({ target }, DAEMON);
  assert.equal(env.CG_EGRESS, "proxy");
  assert.match(env.ANTHROPIC_API_KEY, PLACEHOLDER);
  assert.match(env.ANTHROPIC_AUTH_TOKEN, PLACEHOLDER);
  assert.notEqual(env.ANTHROPIC_API_KEY, env.ANTHROPIC_AUTH_TOKEN, "one placeholder per name");
  noRealValue(env, "claude");
  // Everything else is what it was: the proxy has no relay for the daemon's OpenAI names.
  const bridged = buildClaudeEnv({ target: { ...target, container: { ...target.container, egress: { ...target.container.egress, active: false } } } }, DAEMON);
  assert.equal(env.OPENAI_API_KEY, OPENAI_KEY);
  assert.equal(env.CODEX_API_KEY, CODEX_KEY);
  const changed = Object.keys({ ...env, ...bridged }).filter((name) => env[name] !== bridged[name] && !EGRESS_ONLY.has(name)).sort();
  assert.deepEqual(changed, ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"], "only the two key names differ from an environment without the rule");
  // Stable per channel and name (a warm process and the next cold one agree), bound to the channel.
  assert.deepEqual(buildClaudeEnv({ target }, DAEMON), env);
  const elsewhere = buildClaudeEnv({ target: otherTarget }, DAEMON);
  assert.match(elsewhere.ANTHROPIC_API_KEY, PLACEHOLDER);
  assert.notEqual(elsewhere.ANTHROPIC_API_KEY, env.ANTHROPIC_API_KEY);
  assert.equal(grants.lookupGrant(env.ANTHROPIC_API_KEY).channelId, CHANNEL);
  assert.equal(grants.lookupGrant(env.ANTHROPIC_API_KEY).scope, "relay");
  // Beside a relayed sign-in both are placeholders; only the names the daemon carries are minted.
  const both = buildClaudeEnv({ target, oauthToken: "sk-ant-oat01-RELAYED-SIGN-IN" }, { PATH: "/usr/bin", ANTHROPIC_API_KEY: API_KEY });
  assert.equal(both.CLAUDE_CODE_OAUTH_TOKEN, "sk-ant-oat01-RELAYED-SIGN-IN");
  assert.equal(both.ANTHROPIC_API_KEY, env.ANTHROPIC_API_KEY);
  assert.equal("ANTHROPIC_AUTH_TOKEN" in both, false);
  // A channel secret cannot put a key back: the names are reserved, and this step runs last.
  noRealValue(buildClaudeEnv({ target, extraEnv: { ANTHROPIC_API_KEY: API_KEY, ANTHROPIC_AUTH_TOKEN: AUTH_TOKEN } }, DAEMON), "claude with hostile channel env");
});

test("Codex behind the proxy: the same placeholders under the Anthropic names, its own names as before", () => {
  const claude = buildClaudeEnv({ target }, DAEMON);
  for (const mode of ["relay", "missing", "shared-file", undefined]) {
    const withMode = (t: Loose) => ({ ...t, container: { ...t.container, credentialMode: { ...t.container.credentialMode, codex: mode } } });
    const env = buildCodexEnv({ target: withMode(target) }, DAEMON);
    assert.equal(env.CG_EGRESS, "proxy", String(mode));
    assert.equal(env.ANTHROPIC_API_KEY, claude.ANTHROPIC_API_KEY, "one placeholder per channel and name, whichever harness runs");
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, claude.ANTHROPIC_AUTH_TOKEN);
    noRealValue(env, `codex, mode ${mode}`);
    // Codex's own names follow the rule they followed before (codexLoginEnvStrip): gone while the
    // relayed sign-in is the login, otherwise the daemon's.
    assert.equal(env.OPENAI_API_KEY, mode === "relay" ? undefined : OPENAI_KEY, `OPENAI_API_KEY, mode ${mode}`);
    assert.equal(env.CODEX_API_KEY, mode === "relay" ? undefined : CODEX_KEY, `CODEX_API_KEY, mode ${mode}`);
    const bridged = buildCodexEnv({ target: withMode({ ...target, container: { ...target.container, egress: { ...target.container.egress, active: false } } }) }, DAEMON);
    const changed = Object.keys({ ...env, ...bridged }).filter((name) => env[name] !== bridged[name] && !EGRESS_ONLY.has(name)).sort();
    assert.deepEqual(changed, ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"], `mode ${mode}: only the two key names differ from an environment without the rule`);
  }
  // A provider license's own pins are untouched by the rule.
  const licensed = buildCodexEnv({ target, provider: { env: { OPENAI_API_KEY: "cgph_rlicenselicenselicenselicenseli", OPENAI_BASE_URL: "https://api.openai.com/v1" } } }, DAEMON);
  assert.equal(licensed.OPENAI_API_KEY, "cgph_rlicenselicenselicenselicenseli");
  noRealValue(licensed, "codex on a provider license");
});

test("unchanged where the proxy is not the only way out: the legacy bridge mode, a raw-network channel, a host run", async () => {
  const before = grants.listGrants({ scope: "relay", channelId: CHANNEL }).length;
  const bridge = await targetFor(CHANNEL, entry.slug, {}, { ...SETTINGS, egressMode: "bridge" });
  assert.equal(bridge.container.egress.active, false);
  // A channel an admin gave raw sockets: the proxy is still there, beside the bridge.
  const raw = await targetFor(CHANNEL, entry.slug, { rawNetwork: true });
  assert.equal(raw.container.egress.active, true);
  assert.equal(raw.container.egress.rawNetwork, true);
  for (const [label, t] of [["bridge mode", bridge], ["raw network", raw]] as const) {
    assert.equal(keyEnv.engineKeyRelayApplies(t), false, label);
    assert.equal(keyEnv.applyEngineKeyRelay(DAEMON, t), DAEMON, `${label}: the same object, nothing was touched`);
    const claude = buildClaudeEnv({ target: t }, DAEMON);
    assert.equal(claude.ANTHROPIC_API_KEY, API_KEY, label);
    assert.equal(claude.ANTHROPIC_AUTH_TOKEN, AUTH_TOKEN, label);
    assert.equal(claude.OPENAI_API_KEY, OPENAI_KEY, label);
    assert.equal(claude.CODEX_API_KEY, CODEX_KEY, label);
    const codex = buildCodexEnv({ target: { ...t, container: { ...t.container, credentialMode: { claude: "api-key", codex: "shared-file" } } } }, DAEMON);
    assert.equal(codex.ANTHROPIC_API_KEY, API_KEY, label);
    assert.equal(codex.ANTHROPIC_AUTH_TOKEN, AUTH_TOKEN, label);
    assert.equal(codex.OPENAI_API_KEY, OPENAI_KEY, label);
    assert.equal(codex.CODEX_API_KEY, CODEX_KEY, label);
  }
  assert.equal(buildClaudeEnv({ target: bridge }, DAEMON).CG_EGRESS, undefined);
  assert.equal(buildClaudeEnv({ target: raw }, DAEMON).CG_EGRESS, "proxy");
  for (const t of [null, undefined, {}, { container: {} }, { container: { egress: null } }, { container: { egress: { active: "true" } } }, { container: { egress: { mode: "proxy" } } }]) {
    assert.equal(keyEnv.applyEngineKeyRelay(DAEMON, t), DAEMON, JSON.stringify(t));
  }
  // A host run (the daemon's own account, a `/sudo` thread) is not a container at all.
  const host = buildClaudeEnv({ home: "/home/operator" }, DAEMON);
  assert.equal(host.ANTHROPIC_API_KEY, API_KEY);
  assert.equal(host.ANTHROPIC_AUTH_TOKEN, AUTH_TOKEN);
  assert.equal(buildCodexEnv({}, { ...DAEMON, HOME: "/home/operator" }).ANTHROPIC_API_KEY, API_KEY);
  assert.equal(grants.listGrants({ scope: "relay", channelId: CHANNEL }).length, before, "nothing is minted where nothing is replaced");
});

test("unchanged for a key the proxy cannot swap: one that belongs to a custom endpoint stays with its endpoint", () => {
  const custom = { ...DAEMON, ANTHROPIC_BASE_URL: "https://llm.example.test" };
  const before = grants.listGrants({ scope: "relay", channelId: CHANNEL }).length;
  assert.equal(keyEnv.applyEngineKeyRelay(custom, target), custom, "the same object, nothing was touched");
  for (const env of [buildClaudeEnv({ target }, custom), buildCodexEnv({ target }, custom)]) {
    assert.equal(env.ANTHROPIC_API_KEY, API_KEY);
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, AUTH_TOKEN);
    assert.equal(env.ANTHROPIC_BASE_URL, "https://llm.example.test");
  }
  assert.equal(buildClaudeEnv({ target }, custom).OPENAI_API_KEY, OPENAI_KEY);
  assert.equal(grants.listGrants({ scope: "relay", channelId: CHANNEL }).length, before, "nothing is minted for it");
  // The service gives no placeholder either when the DAEMON's endpoint is custom.
  assert.deepEqual(service.engineKeyEnvFor(target, { env: custom }), {});
});

test("unchanged for a provider run: it brings its own credential and nothing is minted for it", async () => {
  const fresh = await registerChannel("C_KEYENV_PROVIDER");
  const t = await targetFor("C_KEYENV_PROVIDER", fresh.slug);
  const providerEnv = qwenProviderEnv({ apiKey: "fake-qwen-key", baseUrl: "https://qwen.invalid/apps/anthropic" });
  const env = buildClaudeEnv({ target: t, providerEnv }, DAEMON);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, "fake-qwen-key");
  assert.equal(env.ANTHROPIC_BASE_URL, "https://qwen.invalid/apps/anthropic");
  assert.equal("ANTHROPIC_API_KEY" in env, false);
  assert.equal(env.OPENAI_API_KEY, OPENAI_KEY);
  noRealValue(env, "a provider run");
  assert.deepEqual(grants.listGrants({ scope: "relay", channelId: "C_KEYENV_PROVIDER" }), []);
});

test("fail closed: with no placeholder to hand out the name is removed, never left as the key", async () => {
  const real = egressProvider();
  const proxied = { container: { egress: { active: true } } };
  const REST = { PATH: "/usr/bin", OPENAI_API_KEY: OPENAI_KEY, CODEX_API_KEY: CODEX_KEY };
  const run = (engineKeyEnv: unknown) => {
    setEgressProvider({ ...real, engineKeyEnv });
    try { return keyEnv.applyEngineKeyRelay(DAEMON, proxied); } finally { setEgressProvider(real); }
  };
  for (const [label, hook] of [
    ["the hook throws", () => { throw new Error("database is locked"); }],
    ["the hook returns nothing", () => null],
    ["the hook returns an empty answer", () => ({})],
    ["the hook returns non-strings", () => ({ ANTHROPIC_API_KEY: 7, ANTHROPIC_AUTH_TOKEN: "" })],
    ["the hook answers only through the prototype", () => Object.create({ ANTHROPIC_API_KEY: "cgph_rprotoprotoprotoprotoprotoproto" })],
    ["there is no hook", undefined],
  ] as const) {
    const env = run(hook);
    assert.deepEqual(env, REST, label);
  }
  // One name answered, the other not: the answered one is the placeholder, the other is gone.
  assert.deepEqual(run(() => ({ ANTHROPIC_API_KEY: "cgph_rhalfhalfhalfhalfhalfhalfhalfhalf" })), { ...REST, ANTHROPIC_API_KEY: "cgph_rhalfhalfhalfhalfhalfhalfhalfhalf" });
  // No Anthropic name in the environment: the hook is not even asked (nothing is minted).
  let asked = 0;
  setEgressProvider({ ...real, engineKeyEnv: () => { asked += 1; return {}; } });
  try {
    assert.equal(keyEnv.applyEngineKeyRelay(REST, proxied), REST);
    assert.equal(keyEnv.applyEngineKeyRelay({ ...REST, ANTHROPIC_API_KEY: "" }, proxied).ANTHROPIC_API_KEY, "");
  } finally {
    setEgressProvider(real);
  }
  assert.equal(asked, 0);
  // Through the real service: a target whose channel is unknown gets no placeholder, so no key.
  const unknown = { ...target, slug: "never-registered", meta: { platform: "slack", allowNetwork: true } };
  assert.deepEqual(service.engineKeyEnvFor(unknown), {});
  const env = buildClaudeEnv({ target: unknown }, DAEMON);
  assert.equal("ANTHROPIC_API_KEY" in env, false);
  assert.equal("ANTHROPIC_AUTH_TOKEN" in env, false);
  noRealValue(env, "an unbound channel");
  // A legacy meta without a channel id uses the id its bound listener answers for.
  const legacy = { ...target, meta: { platform: "slack", allowNetwork: true } };
  assert.deepEqual(service.engineKeyEnvFor(legacy), service.engineKeyEnvFor(target));
});

test("the proxy swaps the placeholder for the daemon's key on api.anthropic.com only, and scrubs it from the answer", async () => {
  const env = buildClaudeEnv({ target }, DAEMON);
  const release = liveness.markLive({ channelId: CHANNEL, ownerId: "U_KEYENV", kind: "turn", id: "t1" });
  try {
    // The way a key rides: x-api-key.
    seen.length = 0;
    const keyed = await request({ headers: { "x-api-key": env.ANTHROPIC_API_KEY } });
    assert.equal(keyed.status, 200);
    assert.equal(seen.at(-1)?.headers["x-api-key"], API_KEY, "the upstream received the daemon's key");
    assert.ok(!keyed.body.includes(API_KEY), "an echoed key never comes back to the container");
    assert.equal(JSON.parse(keyed.body)["x-api-key"], env.ANTHROPIC_API_KEY, "the container reads its placeholder instead");
    // …and the way a bearer token rides: Authorization.
    const bearer = await request({ headers: { authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}` } });
    assert.equal(seen.at(-1)?.headers.authorization, `Bearer ${AUTH_TOKEN}`);
    assert.equal(JSON.parse(bearer.body).authorization, `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`);
    // Like the relayed sign-in, an engine's own swap is counted, not written as an events row
    // (one per model call would drown the audit) — and no row ever holds a value.
    assert.deepEqual(egressRows().filter((row: Loose) => row.swapped?.length), []);

    // Any other server receives the useless string, never the key.
    const stray = await request({ host: "elsewhere.test", headers: { "x-api-key": env.ANTHROPIC_API_KEY, authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}` } });
    assert.equal(stray.status, 200);
    assert.equal(seen.at(-1)?.host.split(":")[0], "elsewhere.test");
    assert.equal(seen.at(-1)?.headers["x-api-key"], env.ANTHROPIC_API_KEY);
    assert.equal(seen.at(-1)?.headers.authorization, `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`);

    // Another channel's container presenting this channel's placeholder is refused outright.
    const releaseOther = liveness.markLive({ channelId: OTHER, ownerId: "U_KEYENV_B", kind: "turn", id: "t2" });
    try {
      const before = seen.length;
      const foreign = await request({ socketPath: otherBound.socketPath, headers: { "x-api-key": env.ANTHROPIC_API_KEY } });
      assert.equal(foreign.status, 403);
      assert.deepEqual(JSON.parse(foreign.body), { error: "secret-refused", detail: "A credential in this request is not valid from this channel." });
      assert.equal(seen.length, before, "nothing was sent");
    } finally {
      releaseOther();
    }
    const audited = JSON.stringify(egressRows());
    assert.deepEqual(egressRows().at(-1)?.refused, [{ secretName: "ANTHROPIC_API_KEY", reason: "other-channel" }], "the refusal is an events row");
    for (const value of [...REAL, env.ANTHROPIC_API_KEY, env.ANTHROPIC_AUTH_TOKEN]) assert.ok(!audited.includes(value), "names and reasons only");

    // The key is read live: a rotated key is what the very next request carries.
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-FAKE-rotated-key-0002";
    await request({ headers: { "x-api-key": env.ANTHROPIC_API_KEY } });
    assert.equal(seen.at(-1)?.headers["x-api-key"], "sk-ant-api03-FAKE-rotated-key-0002");
    process.env.ANTHROPIC_API_KEY = API_KEY;
  } finally {
    process.env.ANTHROPIC_API_KEY = API_KEY;
    release();
  }
});

test("the placeholder is worth nothing with no live work, in a channel that does not approve Claude, or once the key is gone", async () => {
  const env = buildClaudeEnv({ target }, DAEMON);
  const neverTheKey = async (label: string) => {
    const before = seen.length;
    const answer = await request({ headers: { "x-api-key": env.ANTHROPIC_API_KEY } });
    for (const hit of seen.slice(before)) assert.notEqual(hit.headers["x-api-key"], API_KEY, `${label}: the upstream received the key`);
    assert.ok(!answer.body.includes(API_KEY), label);
    return { answer, forwarded: seen.length - before };
  };
  // Nothing live in the channel: a container with no work has no business using the key.
  const idle = await neverTheKey("idle");
  assert.equal(idle.answer.status, 403);
  assert.match(idle.answer.body, /ANTHROPIC_API_KEY[^"]*channel-idle/);
  assert.equal(idle.forwarded, 0);

  const release = liveness.markLive({ channelId: CHANNEL, ownerId: "U_KEYENV", kind: "turn", id: "t3" });
  try {
    assert.equal((await request({ headers: { "x-api-key": env.ANTHROPIC_API_KEY } })).status, 200);
    assert.equal(seen.at(-1)?.headers["x-api-key"], API_KEY, "live work: swapped");

    // The channel's approved harnesses leave the gateway's Claude out: paused, not revoked.
    await patchChannelMeta(entry.slug, (existing: Loose) => ({ ...existing, approvedEngines: ["harness:codex"] }));
    grants.__resetGrantCaches();
    await neverTheKey("a channel that does not approve Claude");
    assert.ok(grants.lookupGrant(env.ANTHROPIC_API_KEY), "the placeholder survives the pause");
    await patchChannelMeta(entry.slug, (existing: Loose) => ({ ...existing, approvedEngines: null }));
    grants.__resetGrantCaches();
    await request({ headers: { "x-api-key": env.ANTHROPIC_API_KEY } });
    assert.equal(seen.at(-1)?.headers["x-api-key"], API_KEY, "approved again: the same placeholder works");

    // The daemon's endpoint becomes a custom one: the key must not go to Anthropic any more.
    process.env.ANTHROPIC_BASE_URL = "https://llm.example.test";
    await neverTheKey("a custom endpoint");
    delete process.env.ANTHROPIC_BASE_URL;

    // The key is removed from the daemon: the placeholder is revoked.
    delete process.env.ANTHROPIC_API_KEY;
    await neverTheKey("a removed key");
    assert.equal(grants.lookupGrant(env.ANTHROPIC_API_KEY), null);
  } finally {
    delete process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_API_KEY = API_KEY;
    release();
  }
  // Re-adding the key mints a new placeholder at the next spawn.
  const again = buildClaudeEnv({ target }, DAEMON);
  assert.match(again.ANTHROPIC_API_KEY, PLACEHOLDER);
  assert.notEqual(again.ANTHROPIC_API_KEY, env.ANTHROPIC_API_KEY);
  assert.equal(corePlaceholder(again.ANTHROPIC_API_KEY), again.ANTHROPIC_API_KEY, "the bare core: the shape the nested login and an API license already hand the CLI");
});

test("the credential note says a placeholder is held only where one is", async () => {
  const keyed = (t: Loose, codex: string) => ({ ...t, container: { ...t.container, credentialMode: { claude: "api-key", codex } } });
  const notes = (t: Loose, env?: Loose) => credentials.credentialNotes(t, env).filter((note: string) => /API key/.test(note));
  assert.deepEqual(notes(keyed(target, "relay")), [credentials.CLAUDE_API_KEY_RELAY_NOTE]);
  assert.match(credentials.CLAUDE_API_KEY_RELAY_NOTE, /holds a placeholder the egress proxy swaps on api\.anthropic\.com, never the key/);
  assert.deepEqual(notes(keyed(target, "relay"), { ANTHROPIC_BASE_URL: "https://llm.example.test" }), [credentials.CLAUDE_API_KEY_NOTE]);
  const bridge = await targetFor(CHANNEL, entry.slug, {}, { ...SETTINGS, egressMode: "bridge" });
  assert.deepEqual(notes(keyed(bridge, "shared-file")), [credentials.CLAUDE_API_KEY_NOTE]);
  const raw = await targetFor(CHANNEL, entry.slug, { rawNetwork: true });
  assert.deepEqual(notes(keyed(raw, "relay")), [credentials.CLAUDE_API_KEY_NOTE]);
});
