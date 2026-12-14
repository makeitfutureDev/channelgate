import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const discovery = await import("../src/gateway/mcp-discovery.js");

test("Codex discovery exposes runtime app families and configured servers separately", () => {
  assert.equal(typeof discovery.catalogFromCodexStatus, "function");

  const catalog = discovery.catalogFromCodexStatus([
    {
      name: "codex_apps",
      authStatus: "bearerToken",
      tools: {
        "github.fetch_issue": { name: "github.fetch_issue", inputSchema: { type: "object" }, _meta: { connector_id: "connector_github" } },
        "boost_space.list_spaces": { name: "boost_space.list_spaces", inputSchema: { type: "object" }, _meta: { connector_id: "asdk_app_boost" } },
        "github.create_issue": { name: "github.create_issue", inputSchema: { type: "object" }, _meta: { connector_id: "connector_github" } },
      },
    },
    {
      name: "local-docs",
      authStatus: "unsupported",
      tools: {
        search: { name: "search", inputSchema: { type: "object" } },
      },
    },
  ]);

  assert.deepEqual(
    catalog.map(({ id, kind, serverName }) => [id, kind, serverName]),
    [
      ["boost_space", "tool-group", "codex_apps"],
      ["github", "tool-group", "codex_apps"],
      ["local-docs", "server", "local-docs"],
    ],
  );
  assert.deepEqual(catalog[0].tools, ["boost_space.list_spaces"]);
  assert.deepEqual(catalog[0].connectorIds, ["asdk_app_boost"]);
  assert.deepEqual(catalog[1].tools, ["github.create_issue", "github.fetch_issue"]);
  assert.deepEqual(catalog[1].connectorIds, ["connector_github"]);
  assert.equal(catalog[0].authStatus, undefined);
  assert.equal(catalog[0].inputSchema, undefined);
});

test("Codex discovery deduplicates valid connector IDs within a selected tool family", () => {
  const catalog = discovery.catalogFromCodexStatus([{
    name: "codex_apps",
    tools: {
      "example.one": { _meta: { connector_id: "connector_one" } },
      "example.two": { _meta: { connector_id: "connector_two" } },
      "example.duplicate": { _meta: { connector_id: "connector_one" } },
      "example.invalid": { _meta: { connector_id: "bad.connector" } },
      "example.missing": {},
    },
  }]);

  assert.deepEqual(catalog[0].connectorIds, ["connector_one", "connector_two"]);
});

test("Codex app-server inventory performs initialize then requests tool status", async () => {
  assert.equal(typeof discovery.listCodexRuntimeMcps, "function");

  const requests = [];
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => child.emit("close", 0);
  child.stdin = {
    write(chunk) {
      const message = JSON.parse(String(chunk));
      requests.push(message);
      if (message.method === "initialize") {
        queueMicrotask(() => child.stdout.write(`${JSON.stringify({ id: message.id, result: { userAgent: "codex", platformFamily: "unix", platformOs: "linux", codexHome: "/tmp/codex" } })}\n`));
      } else if (message.method === "mcpServerStatus/list") {
        queueMicrotask(() => child.stdout.write(`${JSON.stringify({
          id: message.id,
          result: {
            data: [{
              name: "codex_apps",
              authStatus: "bearerToken",
              tools: { "boost_space.list_spaces": { name: "boost_space.list_spaces", inputSchema: {} } },
              resources: [],
              resourceTemplates: [],
            }],
            nextCursor: null,
          },
        })}\n`));
      }
      return true;
    },
    end() {},
  };

  let spawnedArgs = null;
  let spawnedOptions = null;
  const result = await discovery.listCodexRuntimeMcps({
    channelId: "C_DISCOVERY_ACCOUNT",
    spawnImpl: (_cmd, args, options) => { spawnedArgs = args; spawnedOptions = options; return child; },
    timeoutMs: 250,
  });

  assert.deepEqual(spawnedArgs, ["-c", "analytics.enabled=false", "app-server"], "discovery sends no usage metrics");
  const { channelCodexHome } = await import("../src/gateway/channel-codex-auth.js");
  assert.equal(spawnedOptions.env.CODEX_HOME, channelCodexHome("C_DISCOVERY_ACCOUNT"));
  assert.equal(spawnedOptions.env.OPENAI_API_KEY, undefined, "the gateway key cannot leak into channel discovery");
  assert.deepEqual(result.map((entry) => entry.id), ["boost_space"]);
  assert.deepEqual(requests.map((message) => message.method), [
    "initialize",
    "initialized",
    "mcpServerStatus/list",
  ]);
  assert.equal(requests[0].params.capabilities.experimentalApi, true);
  assert.equal(requests[2].params.detail, "toolsAndAuthOnly");
});

test("Codex app-server discovery fails closed on a cold timeout", async () => {
  assert.equal(typeof discovery.listCodexRuntimeMcps, "function");

  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = { write: () => true, end() {} };
  child.kill = () => child.emit("close", 0);

  // The discovery timeout is deliberately unref'd (it must never keep the daemon alive), and this
  // fake child has no live libuv handle — so without a ref'd keep-alive the event loop can drain
  // before the 10ms timer fires, leaving this promise pending forever. Hold the loop open until
  // the fail-closed race settles, then release it.
  const keepAlive = setTimeout(() => {}, 30_000);
  try {
    const result = await discovery.listCodexRuntimeMcps({
      spawnImpl: () => child,
      timeoutMs: 10,
    });

    assert.deepEqual(result, []);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("Codex app-server failures use a semantic message when diagnostics are requested", async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = { write: () => true, end() {} };
  child.kill = () => {};
  const pending = discovery.listCodexRuntimeMcps({
    spawnImpl: () => child,
    timeoutMs: 1_000,
    failClosed: false,
  });
  queueMicrotask(() => {
    child.stderr.write("app-server configuration is invalid\n");
    child.emit("close", 1, null);
  });
  await assert.rejects(pending, (error) => {
    assert.equal(error.message, "Codex MCP discovery failed because it reported a general error: app-server configuration is invalid");
    assert.doesNotMatch(error.message, /exit code|code 1/i);
    return true;
  });
});

test("Codex policy resolves selected app families and explicitly gates every discovered server", () => {
  assert.equal(typeof discovery.codexMcpPolicyFor, "function");
  const catalog = [
    { id: "boost_space", kind: "tool-group", serverName: "codex_apps", connectorIds: ["asdk_app_boost"], tools: ["boost_space.list_spaces", "boost_space.list_products"] },
    { id: "github", kind: "tool-group", serverName: "codex_apps", connectorIds: ["connector_github"], tools: ["github.fetch_issue"] },
    { id: "local-docs", kind: "server", serverName: "local-docs" },
    { id: "browser", kind: "server", serverName: "browser" },
  ];

  assert.deepEqual(
    discovery.codexMcpPolicyFor(catalog, [
      { id: "boost_space", kind: "tool-group", serverName: "codex_apps", toolPrefix: "boost_space" },
      { id: "local-docs", kind: "server", serverName: "local-docs" },
    ]),
    {
      apps: ["asdk_app_boost"],
      servers: [
        { name: "browser", enabled: false },
        { name: "local-docs", enabled: true },
      ],
      // Every selected entry opens: nothing to report (gateway/connection-availability.ts).
      unavailable: [],
    },
  );
  assert.deepEqual(
    discovery.codexMcpPolicyFor(catalog, []),
    {
      apps: [],
      servers: [
        { name: "browser", enabled: false },
        { name: "local-docs", enabled: false },
      ],
      unavailable: [],
    },
  );
});

test("Codex optional MCP definitions are complete and credential-safe under ignore-user-config", () => {
  assert.deepEqual(discovery.safeCodexMcpDefinition({ command: "node", args: ["server.js"] }), {
    transport: "stdio", command: "node", args: ["server.js"],
  });
  assert.deepEqual(discovery.safeCodexMcpDefinition({ url: "https://mcp.example.test/rpc" }), {
    transport: "http", url: "https://mcp.example.test/rpc",
  });
  assert.equal(discovery.safeCodexMcpDefinition({ command: "node", env: { TOKEN: "secret" } }), null);
  assert.equal(discovery.safeCodexMcpDefinition({ url: "https://user:pass@example.test" }), null);
});

test("channel MCP helpers preserve the engine-specific persisted selection shape", () => {
  assert.equal(discovery.selectionFieldForEngine("claude"), "allowedMcps");
  assert.equal(discovery.selectionFieldForEngine("codex"), "allowedMcps", "one list of selected connections for every harness");

  assert.deepEqual(
    discovery.persistedSelectionForEngine("claude", {
      name: "local-docs",
      match: { serverName: "local-docs" },
      namespace: "mcp__local_docs",
    }),
    {
      name: "local-docs",
      match: { serverName: "local-docs" },
      namespace: "mcp__local_docs",
    },
  );
  assert.deepEqual(
    discovery.persistedSelectionForEngine("codex", {
      id: "boost_space",
      name: "Boost.space",
      kind: "tool-group",
      serverName: "codex_apps",
      toolPrefix: "boost_space",
      connectorIds: ["must_not_persist"],
      tools: ["must.not.persist"],
    }),
    {
      id: "boost_space",
      name: "Boost.space",
      kind: "tool-group",
      serverName: "codex_apps",
      toolPrefix: "boost_space",
    },
  );
});

test("Codex status inventory resolves launch definitions from effective config without copying credentials", async () => {
  const requests = [];
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => child.emit("close", 0);
  const configured = {
    echo: { command: "node", args: ["/workspace/echo.mjs"], enabled: true, environment_id: "local" },
    http: { url: "https://mcp.example.test/rpc" },
    secret: { url: "https://mcp.example.test/rpc", http_headers: { Authorization: "secret-canary" } },
    inherited: { command: "node", args: ["inherited.js"], env_vars: ["PRIVATE_TOKEN"] },
    absent: { command: "must-not-add" },
  };
  child.stdin = { end() {}, write(chunk) {
    const msg = JSON.parse(String(chunk)); requests.push(msg);
    if (!msg.id) return true;
    const result = msg.method === "initialize" ? {} : msg.method === "config/read"
      ? { config: { mcp_servers: configured, unrelated_secret: "never-expose" }, layers: null }
      : { data: [{ name: "codex_apps", tools: { "github.read": {} } }, ...["echo", "http", "secret", "inherited"].map(name => ({ name, tools: { ping: {} } }))], nextCursor: null };
    queueMicrotask(() => child.stdout.write(JSON.stringify({ id: msg.id, result }) + "\n"));
    return true;
  } };
  const result = await discovery.listCodexRuntimeMcps({ spawnImpl: () => child, timeoutMs: 250 });
  assert.deepEqual(result.find(x => x.id === "echo").definition, { transport: "stdio", command: "node", args: ["/workspace/echo.mjs"] });
  assert.deepEqual(result.find(x => x.id === "http").definition, { transport: "http", url: "https://mcp.example.test/rpc" });
  assert.equal(result.find(x => x.id === "secret").definition, undefined);
  assert.equal(result.find(x => x.id === "inherited").definition, undefined);
  assert.equal(result.some(x => x.id === "absent"), false);
  assert.doesNotMatch(JSON.stringify(result), /secret-canary|PRIVATE_TOKEN|never-expose|http_headers/);
  assert.deepEqual(requests.find(x => x.method === "config/read").params, { includeLayers: false });
  const policy = discovery.codexMcpPolicyFor(result, [{ kind: "server", id: "echo" }]);
  assert.deepEqual(policy.servers.find(x => x.name === "echo"), { name: "echo", enabled: true, definition: { transport: "stdio", command: "node", args: ["/workspace/echo.mjs"] } });
});

test("Codex configured transport rejects auth-bearing effective configuration and unsafe shadowing", () => {
  for (const credentials of [
    { http_headers: { Authorization: "private" } }, { env_http_headers: { Authorization: "TOKEN" } },
    { env_vars: ["TOKEN"] }, { bearer_token_env_var: "TOKEN" }, { bearer_token: "private" },
    { http_headers_helper: "/host/credential-helper" },
  ]) assert.equal(discovery.safeCodexMcpDefinition({ url: "https://example.test/mcp", ...credentials }), null);
  const result = discovery.catalogFromCodexStatus([{ name: "echo", command: "node" }], { echo: { command: "node", env: { TOKEN: "private" } } });
  assert.equal(result[0].definition, undefined);
  const inherited = discovery.catalogFromCodexStatus([{ name: "echo" }], Object.create({ echo: { command: "must-not-copy" } }));
  assert.equal(inherited[0].definition, undefined);
});

test("unsupported effective config read preserves app discovery and unresolved servers", async () => {
  const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => child.emit("close", 0);
  child.stdin = { end() {}, write(chunk) {
    const msg = JSON.parse(String(chunk)); if (!msg.id) return true;
    const reply = msg.method === "config/read" ? { error: { message: "Method not found" } }
      : { result: msg.method === "initialize" ? {} : { data: [{ name: "echo", tools: {} }, { name: "codex_apps", tools: { "github.read": {} } }], nextCursor: null } };
    queueMicrotask(() => child.stdout.write(JSON.stringify({ id: msg.id, ...reply }) + "\n")); return true;
  } };
  const result = await discovery.listCodexRuntimeMcps({ spawnImpl: () => child, timeoutMs: 250 });
  assert.deepEqual(result.map(x => x.id), ["echo", "github"]);
  assert.equal(result[0].definition, undefined);
});

test("a catalog capability rejected by transport admission cannot become a new Claude selection", () => {
  assert.equal(discovery.persistedSelectionForEngine("claude", {
    name: "credentialed", namespace: "mcp__credentialed", match: { serverName: "credentialed" },
    connected: true, selectable: false,
  }), null);
});

// The lister table, its harness routing and the fail-closed answer: test/mcp-discovery-lister.test.ts.

// The shape `claude mcp list` prints (recorded 2026-12-14 from Claude Code in a scratch HOME with
// one stdio server and one HTTP server whose URL names a missing variable), plus the two other row
// shapes it lists: a plugin server and a claude.ai connector. The diagnostics section after the
// rows once came back as three "servers": the indented warning, the help line and "Location".
const CLAUDE_MCP_LIST_OUTPUT = [
  "Checking MCP server health…",
  "",
  "fixture-echo: true - - Not checked (folder not trusted; run `claude` here)",
  "fixture-broken: https://example.invalid/${CG_MISSING_FIXTURE_VAR}/mcp (HTTP) - ✘ Failed to connect — ENOTFOUND: TypeError dialing https://example.invalid/REDACTED/mcp (ENOTFOUND)",
  "plugin:fixture-plugin:docs: node /opt/fixture/docs.mjs - ✔ Connected",
  "claude.ai Fixture Drive: https://drive.example.test/mcp - ! Needs authentication",
  "",
  "MCP config diagnostics ⚠",
  "",
  "For help configuring MCP servers, see: https://code.claude.com/docs/en/mcp",
  "",
  "[Has warnings] User config (available in all your projects)",
  "Location: /home/operator/.claude.json",
  " └ [Warning] [fixture-broken] mcpServers.fixture-broken: Missing environment variables: CG_MISSING_FIXTURE_VAR",
  "",
].join("\n");

test("Claude discovery lists only server rows of `claude mcp list`, never its diagnostics, help or warning lines", async () => {
  const catalog = await discovery.catalogFromClaudeList(CLAUDE_MCP_LIST_OUTPUT);
  assert.deepEqual(catalog.map((entry) => entry.name), [
    "claude.ai Fixture Drive", "fixture-broken", "fixture-echo", "plugin:fixture-plugin:docs",
  ]);
  assert.deepEqual(catalog.map((entry) => entry.connected), [false, false, false, true]);
  for (const entry of catalog) assert.doesNotMatch(entry.name, /Warning|Location|For help|\[|└/);
});

test("Claude discovery skips a row with no health status and any indented or bracketed line before the diagnostics", async () => {
  const catalog = await discovery.catalogFromClaudeList([
    "healthy: node echo.mjs - ✔ Connected",
    "no-status: node echo.mjs",
    "  indented: node echo.mjs - ✔ Connected",
    "[Note] something: node echo.mjs - ✔ Connected",
    "└ [Warning] [healthy] mcpServers.healthy: a warning - with a dash",
  ].join("\n"));
  assert.deepEqual(catalog.map((entry) => entry.name), ["healthy"]);
});
