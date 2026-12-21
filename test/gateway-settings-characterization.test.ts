// GET and PUT /api/settings and what a save does afterwards, as they behave BEFORE the gateway-wide
// settings are declared once (a table, a generated listing, declared parsers and effects). Later
// slices must keep every case here green without editing it, unless the slice states the one
// behaviour it changes: an edit to an expected value in this file is a behaviour change, never a
// refactor.
//
// Four parts, all seeded from test/fixtures/gateway-settings-fixture.ts (every key the PUT handler
// stores and every key another module writes, each secret carrying a unique marker):
//   1. the GET answer, deep-equal to an inline golden, key order at every level, no marker anywhere;
//   2. the PUT matrix: per accepted body key one accepted value and what it stored, the refusals
//      with their exact status and text, and the wrong types that are silently ignored;
//   3. the after-save effects (run slots, sessions, the license hand-off, the Slack reconnect, the
//      workspace skill sync, the default-license move) and the environment the settings feed,
//      each observed in a child process: module mocks need their own loader;
//   4. the compare-and-swap refusal of a stale settingsVersion;
//   5. what changes once passkeys are enrolled: the shared password is refused and a new gateway
//      URL needs a recently verified passkey.
//
// The price tables and the voice option lists are DATA the gateway ships (and a weekly audit
// reprices), so the golden takes their defaults from the exported constants and pins only what
// the stored settings change in them; everything else is literal.
import test, { after, mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { testEnvironment } from "../scripts/test-env.mjs";
import {
  ENV_MAP_PAIRS, INTERNAL_KEYS, LEGACY_KEYS, SAVE_WRITTEN_KEYS, SECRET_MARKERS, SEED_ADMIN_PASSWORD, SEED_LICENSE_ID, SEED_LICENSE_MODEL,
  gatewaySettingsSeed, serviceAccountJson,
} from "./fixtures/gateway-settings-fixture.ts";

type Json = Record<string, any>;
type Seeded = { seed: Json; fsRoot: string; scratch: string; adminPasswordHash: string };

const SELF = fileURLToPath(import.meta.url);
const CHILD = process.env.CG_GWSET_CHILD || "";

ensureTestEnv();

// The seed every part starts from. The admin password is stored hashed; the additional allowed
// root must be a real directory, so it is this process's own scratch directory.
async function seedSettings(): Promise<Seeded> {
  const { hashPassword } = await import("../src/web/security.js");
  const { saveSettings } = await import("../src/config/settings.js");
  const adminPasswordHash = await hashPassword(SEED_ADMIN_PASSWORD) as string;
  const fsRoot = tempDir("cg-gwset-root-") as string;
  const seed = gatewaySettingsSeed({ adminPasswordHash, fsRoot });
  saveSettings(seed);
  return { seed, fsRoot, scratch: process.env.CG_TEST_SCRATCH as string, adminPasswordHash };
}

async function listen(router: express.Router): Promise<{ base: string; close: () => void }> {
  const app = express();
  app.use(express.json());
  app.use("/api", router);
  app.use((error: { statusCode?: number; status?: number; message: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.statusCode || error.status || 500).json({ error: error.message });
  });
  const server = await new Promise<Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
  // The server never times out an idle kept-alive connection. The effects and environment parts
  // run their children synchronously (execFileSync), which blocks this process's event loop; under
  // load that takes longer than the default 5-second keep-alive timeout, and the next fetch then
  // reused a connection the server closed as soon as its overdue timer ran (ECONNRESET).
  server.keepAliveTimeout = 0;
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`, close: () => { server.closeAllConnections(); server.close(); } };
}

async function call(base: string, method: "GET" | "PUT", body?: Json): Promise<{ status: number; body: Json }> {
  const response = await fetch(`${base}/settings`, {
    method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() as Json };
}

if (CHILD === "effects") await effectsChild();
else if (CHILD === "env") await envChild();
else await parentTests();

// ── 3a. Effects (child process, --experimental-test-module-mocks) ─────────────────────────────
// Each effect is replaced by a recorder that (except the license hand-off, which would start a
// verification, and the workspace sync, which is answered by a stub) still calls the real one.
// Every scenario CHANGES the values it sends, so a later "effects of changed keys only" rule
// keeps these answers. The environment (SESSION_KEEPALIVE, an environment-mapped key) is recorded
// for every scenario but pinned by the parent only where it means something under such a rule:
// a save that changes that key, and the saves that store nothing.
async function effectsChild(): Promise<void> {
  const calls: string[] = [];
  let failSync = false;
  // Runs between the current-password check and the save: another session changing the password.
  let duringPasswordCheck: (() => void) | null = null;
  const run = await import("../src/gateway/run.js");
  const auth = await import("../src/web/auth.js");
  const license = await import("../src/ee/license.js");
  const sync = await import("../src/gateway/skills/workspace-sync.js");
  const defaults = await import("../src/gateway/default-license.ts");
  const security = await import("../src/web/security.js");
  mock.module("../src/web/security.js", { namedExports: { ...security, verifyPassword: async (...args: unknown[]) => {
    const verified = await (security.verifyPassword as (...values: unknown[]) => Promise<boolean>)(...args);
    duringPasswordCheck?.();
    return verified;
  } } });
  mock.module("../src/gateway/run.js", { namedExports: { ...run, refreshRunSlots: () => { calls.push("refreshRunSlots"); return run.refreshRunSlots(); } } });
  mock.module("../src/web/auth.js", { namedExports: { ...auth, invalidateAllSessions: () => { calls.push("invalidateAllSessions"); return auth.invalidateAllSessions(); } } });
  mock.module("../src/ee/license.js", { namedExports: { ...license, onLicenseKeyChanged: () => { calls.push("onLicenseKeyChanged"); return {}; } } });
  mock.module("../src/gateway/skills/workspace-sync.js", { namedExports: { ...sync, syncWorkspaceSkillsOrThrow: async () => {
    calls.push("syncWorkspaceSkillsOrThrow");
    if (failSync) throw Object.assign(new Error("Saved, but workspace skills could not be synchronized: stub: refused"), { code: "workspace_sync_failed", status: 503, saved: true, workspaceSync: { ok: false, stub: true } });
    return { ok: true, stub: true };
  } } });
  mock.module("../src/gateway/default-license.ts", { namedExports: { ...defaults, makeDefaultLicense: (engine: string, options: Json) => {
    calls.push(`makeDefaultLicense:${engine}`);
    return (defaults.makeDefaultLicense as (engine: string, options: Json) => Promise<Json>)(engine, options);
  } } });
  const { createSettingsRouter } = await import("../src/web/routes/settings.js");
  const { saveSettings, getSettings, getSettingsVersion } = await import("../src/config/settings.js");
  const slack = {
    snapshot: () => ({ status: "disconnected", connected: false }),
    connect: async () => { calls.push("slack.connect"); return { status: "connected", connected: true }; },
  };
  const { base, close } = await listen((createSettingsRouter as (options: Json) => express.Router)({ slack }));
  const { seed } = await seedSettings();
  const concurrentHash = await (security.hashPassword as (value: string) => Promise<string>)("a-concurrent-admin-password");
  const scenarios: Array<[string, Json, { failSync?: boolean; stale?: boolean; passwordRace?: boolean }?]> = [
    ["nothing with an effect", { logoColor: "#abcdef", connectSlack: false }],
    ["sessionKeepalive (environment-mapped)", { sessionKeepalive: "5m", connectSlack: false }],
    ["Slack reconnect (connectSlack omitted)", { logoColor: "#abcdef" }],
    ["Slack reconnect (connectSlack true)", { logoColor: "#abcdef", connectSlack: true }],
    ["maxConcurrentRuns", { maxConcurrentRuns: 21, connectSlack: false }],
    ["reservedInteractiveRuns", { reservedInteractiveRuns: 2, connectSlack: false }],
    ["adminPassword", { adminPassword: "a-new-admin-password", currentAdminPassword: SEED_ADMIN_PASSWORD, connectSlack: false }],
    ["clearAdminPassword", { clearAdminPassword: true, currentAdminPassword: SEED_ADMIN_PASSWORD, connectSlack: false }],
    ["licenseKey", { licenseKey: "a-new-license-key", connectSlack: false }],
    ["clearLicenseKey", { clearLicenseKey: true, connectSlack: false }],
    ["accessGrants", { accessGrants: { skills: [], allowedMcps: [] }, connectSlack: false }],
    ["accessGrants, sync fails", { accessGrants: { skills: [], allowedMcps: [] }, connectSlack: false }, { failSync: true }],
    ["engine", { engine: "claude", connectSlack: false }],
    ["every effect at once", {
      engine: "claude", maxConcurrentRuns: 21, adminPassword: "a-new-admin-password", currentAdminPassword: SEED_ADMIN_PASSWORD,
      licenseKey: "a-new-license-key", accessGrants: { skills: [], allowedMcps: [] }, connectSlack: true,
    }],
    ["a refused save", { maxConcurrentRuns: 0, licenseKey: "a-new-license-key", connectSlack: true }],
    ["a stale version", { maxConcurrentRuns: 21, licenseKey: "a-new-license-key", connectSlack: true }, { stale: true }],
    // Another session changes the admin password while this save checks the current one.
    ["the password changed during the save", { adminPassword: "a-new-admin-password", currentAdminPassword: SEED_ADMIN_PASSWORD, maxConcurrentRuns: 21, connectSlack: true },
      { passwordRace: true }],
  ];
  const out: Json = {};
  for (const [name, body, options = {}] of scenarios) {
    saveSettings(seed);
    calls.length = 0;
    failSync = options.failSync === true;
    duringPasswordCheck = options.passwordRace ? () => saveSettings({ adminPassword: concurrentHash }) : null;
    // A save rewrites the mapped variables from the stored settings (applySettingsToEnv).
    process.env.SESSION_KEEPALIVE = "env-sentinel";
    const sent = options.stale ? { ...body, settingsVersion: String(Number(getSettingsVersion()) - 1) } : body;
    const answer = await call(base, "PUT", sent);
    out[name] = {
      status: answer.status,
      calls: [...calls],
      env: process.env.SESSION_KEEPALIVE ?? null,
      ok: answer.body.ok ?? null,
      defaultLicense: answer.body.defaultLicense ?? null,
      workspaceSync: answer.body.workspaceSync ?? null,
      ...(answer.status >= 400 ? { error: answer.body.error, code: answer.body.code ?? null, saved: answer.body.saved ?? null } : {}),
      ...(options.passwordRace ? { concurrentPasswordKept: (getSettings() as Json).adminPassword === concurrentHash, maxConcurrentRuns: (getSettings() as Json).maxConcurrentRuns } : {}),
    };
  }
  duringPasswordCheck = null;
  close();
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

// ── 3b. The environment the settings feed (child process: the boot values are per process) ─────
async function envChild(): Promise<void> {
  // The boot environment: half of the mapped variables have a value, half have none.
  const boot = Object.fromEntries(ENV_MAP_PAIRS.map(([, name], index) => [name, index % 2 === 0 ? `boot-${name}` : undefined]));
  for (const [name, value] of Object.entries(boot)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const { saveSettings, applySettingsToEnv } = await import("../src/config/settings.js");
  const mapped = new Set(ENV_MAP_PAIRS.map(([, name]) => name));
  const snapshot = () => Object.fromEntries(ENV_MAP_PAIRS.map(([, name]) => [name, process.env[name] ?? null]));
  const others = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !mapped.has(name)));
  const before = others();
  await seedSettings();
  applySettingsToEnv();
  const seeded = snapshot();
  const otherChanges = Object.keys(others()).filter((name) => others()[name] !== before[name])
    .concat(Object.keys(before).filter((name) => !(name in others())));
  saveSettings(Object.fromEntries(ENV_MAP_PAIRS.map(([key]) => [key, ""])));
  applySettingsToEnv();
  const cleared = snapshot();
  process.stdout.write(`${JSON.stringify({ boot, seeded, cleared, otherChanges: [...new Set(otherChanges)].sort() })}\n`);
}

function runChild(mode: string): Json {
  // A fresh runtime of its own: the child must not write into this process's scratch settings.
  const env = { ...testEnvironment(process.env), CG_GWSET_CHILD: mode };
  const out = execFileSync(process.execPath, ["--experimental-test-module-mocks", "--no-warnings", SELF], { env, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });
  const line = out.trim().split("\n").filter((text) => text.startsWith("{")).at(-1);
  assert.ok(line, `the ${mode} child printed its record:\n${out}`);
  return JSON.parse(line) as Json;
}

async function parentTests(): Promise<void> {
  const settings = await import("../src/config/settings.js");
  const { saveSettings, getSettings, getSettingsVersion } = settings;
  const { settingsFile } = await import("../src/config/paths.js");
  const { verifyPassword } = await import("../src/web/security.js");
  const { createSettingsRouter } = await import("../src/web/routes/settings.js");
  const { ENGINE_IDS, requireAdapter, isRemovedLicense } = await import("../src/engines/registry.js");
  const { QWEN_PROVIDERS } = await import("../src/engines/qwen.js");
  const { DEFAULT_CODEX_RATES, DEFAULT_CLAUDE_RATES, DEFAULT_ASSUMED_MODELS, VOICE_CALL_MODELS, VOICE_CALL_VOICES } = settings;
  const { CHATGPT_VOICE_MODELS, VOICE_PROVIDERS } = await import("../src/gateway/voice/providers.ts");
  const { MAX_ALLOWANCE_MINUTES } = await import("../src/gateway/voice/voice-minutes.ts");
  const { MAX_MODEL_SHORTCUTS } = await import("../src/config/model-shortcuts.js");
  const { DEFAULT_MEETING_PROMPT } = await import("../src/config/chat-config/teams-meeting-transcripts.ts");

  const slack = { snapshot: () => ({ status: "disconnected", connected: false }), connect: async () => ({ status: "disconnected", connected: false }) };
  const { base, close } = await listen((createSettingsRouter as (options: Json) => express.Router)({ slack }));
  after(close);
  const { seed, fsRoot, scratch, adminPasswordHash } = await seedSettings();

  const codexRatesWith = (overrides: Json): Json => Object.fromEntries(Object.entries(DEFAULT_CODEX_RATES as Json)
    .map(([model, rate]) => [model, overrides[model] ?? { input: rate.input, cachedInput: rate.cachedInput, output: rate.output }]));
  const claudeDefaultRates = (): Json => Object.fromEntries(Object.entries(DEFAULT_CLAUDE_RATES as Json)
    .map(([model, rate]) => [model, { input: rate.input, cacheWrite5m: rate.cacheWrite5m, cacheWrite1h: rate.cacheWrite1h, cacheRead: rate.cacheRead, output: rate.output }]));

  // The listing the page paints from, minus what it reads live elsewhere (connection state per
  // platform, the Slack snapshot, the engine manifest, the Whisper probe, the Composio entitlement)
  // and the version stamp, which section 4 pins. Machine paths are placeholders.
  const GOLDEN: Json = {
    tokens: {
      hasBotToken: true,
      botTokenLast4: "1001",
      hasAppToken: true,
      appTokenLast4: "1002",
      hasSigningSecret: true,
      hasAdminUserToken: true,
      adminUserTokenLast4: "1004"
    },
    sessionKeepalive: "17m",
    composioMode: "sdk",
    composioSdkPolicy: {
      multiAccount: false,
      maxAccountsPerToolkit: 3,
      allowedApps: [
        "github",
        "gmail"
      ]
    },
    hasComposioSdkApiKey: true,
    composioSdkApiKeyLast4: "1009",
    composioMcpUrl: "https://composio.example.test/golden-mcp",
    googleWorkspaceOAuthClientId: "",
    hasGoogleWorkspaceOAuthClientSecret: false,
    publicUrl: "https://golden.example.test",
    appleAppIds: "ABCDE12345.com.example.golden",
    logoColor: "#123abc",
    trustProxy: "cloudflare",
    approvalLinks: "always",
    aiTestingUsers: [
      "UGOLDEN01",
      "WGOLDEN02"
    ],
    progressView: "stream",
    mentionReactions: [
      "eyes",
      "golden_ticket"
    ],
    teamsMentionReactions: [
      "laugh",
      "surprised"
    ],
    googleChatMentionReactions: [
      "⭐"
    ],
    threadStatusReactions: {
      working: "arrow_forward",
      waiting: "large_orange_circle",
      done: "white_check_mark",
      later: "clock3"
    },
    trustedBotApps: [
      "AGOLDEN01",
      "BGOLDEN02"
    ],
    defaultChannelAccess: "admins",
    hasSkillsGithubToken: true,
    skillsGithubTokenLast4: "1010",
    hasSkillsPublishGithubToken: true,
    skillsPublishGithubTokenLast4: "1011",
    skillsSyncIntervalMinutes: 47,
    skillsContextWarnTokens: 7777,
    skillsPublishRepo: "golden-org/golden-skills",
    skillsPublishBranch: "golden-branch",
    skillsPublishSubpath: "golden/path",
    skillsPublishMode: "off",
    hasSkillsWebhookSecret: true,
    skillsWebhookSecretLast4: "1012",
    googleChat: {
      hasServiceAccount: true,
      serviceAccountEmail: "golden-chat@golden-project.iam.gserviceaccount.com",
      subscription: "projects/golden-project/subscriptions/golden-sub",
      botUserId: "users/987654321",
      reactionTopic: "projects/golden-project/topics/golden-topic",
      textTriggers: "@golden, #golden",
      appServiceAccount: "service-123456@gcp-sa-gsuiteaddons.iam.gserviceaccount.com",
      projectNumber: "123456789",
      codeSpaces: true,
      eventsEndpoint: "https://golden.example.test/api/googlechat/events",
      connection: "pubsub",
      interactive: false,
      connectionSummary: "Pub/Sub connection (pulling projects/golden-project/subscriptions/golden-sub; buttons and dialogs unavailable — typed commands and browser links)",
      configured: true,
      missing: ""
    },
    teams: {
      appId: "00000000-gold-0000-0000-000000000001",
      hasAppPassword: true,
      appPasswordLast4: "1008",
      tenantId: "golden-tenant",
      allMessageEvents: true,
      meetingTranscripts: {
        enabled: true,
        organizers: [
          "00000000-0000-0000-0000-00000000abcd"
        ],
        destination: "",
        subjectFilter: "Golden sync",
        prompt: "Golden summary instruction.",
        maxChars: 12345
      },
      filesEnabled: true,
      fileDriveIds: [
        "b!golden-drive-1",
        "b!golden-drive-2"
      ],
      configured: true,
      messagingEndpoint: "https://golden.example.test/api/teams/messages"
    },
    accessGrants: {
      skills: [
        "golden-org-skill"
      ],
      allowedMcps: []
    },
    engine: "codex",
    defaultClaudeModel: "claude-opus-5-5",
    defaultCodexModel: "gpt-6.2-sol",
    defaultCodexEuModel: "gpt-6.3-astra",
    defaultBedrockModel: "sonnet",
    defaultQwenModel: "qwen3.8-flash",
    defaultQwenEuModel: "qwen3.7-max",
    defaultAgyModel: "",
    "licenseDefaultModel:claude-api-0000c0de": "golden-large",
    defaultClaudeEffort: "high",
    defaultCodexEffort: "max",
    defaultCodexEuEffort: "medium",
    defaultBedrockEffort: "low",
    defaultQwenEffort: "xhigh",
    defaultQwenEuEffort: "medium",
    defaultAgyEffort: "",
    "licenseDefaultEffort:claude-api-0000c0de": "low",
    qwenProviders: [
      {
        id: "qwen",
        label: "Qwen (Claude Code)",
        description: "The same Claude Code CLI, pointed at QwenCloud's Anthropic-compatible endpoint.",
        endpointHint: "Token Plan keys use token-plan.maas.qwencloudapi.com; pay-as-you-go keys use maas.qwencloudapi.com.",
        defaultBaseUrl: "https://token-plan.maas.qwencloudapi.com/apps/anthropic",
        apiKeyField: "qwenApiKey",
        baseUrlField: "qwenBaseUrl",
        defaultModelField: "defaultQwenModel",
        defaultEffortField: "defaultQwenEffort",
        hasApiKey: true,
        apiKeyLast4: "1014",
        baseUrl: "https://golden-qwen.example.test/apps/anthropic",
        defaultModel: "qwen3.8-flash",
        defaultEffort: "xhigh"
      },
      {
        id: "qwen-eu",
        label: "Qwen EU (Claude Code)",
        description: "Alibaba Cloud Model Studio's EU (Frankfurt) region, over the same Anthropic-compatible protocol. Data stays in the EU region the workspace was created in, and the catalog is the region's own — Qwen, Kimi, GLM and DeepSeek families.",
        endpointHint: "Your workspace's own EU endpoint, e.g. https://ws-<workspace>.eu-central-1.maas.aliyuncs.com/apps/anthropic — copy it from the Model Studio console.",
        defaultBaseUrl: "",
        apiKeyField: "qwenEuApiKey",
        baseUrlField: "qwenEuBaseUrl",
        defaultModelField: "defaultQwenEuModel",
        defaultEffortField: "defaultQwenEuEffort",
        hasApiKey: true,
        apiKeyLast4: "1015",
        baseUrl: "https://golden-qwen-eu.example.test/apps/anthropic",
        defaultModel: "qwen3.7-max",
        defaultEffort: "medium"
      }
    ],
    terminalHarnesses: [
      {
        id: "codex-eu",
        label: "Codex EU",
        modelField: "defaultCodexEuModel",
        effortField: "defaultCodexEuEffort",
        directory: "<scratch>/engine-state/codex-eu-login",
        command: "install -d -m 700 '<scratch>/engine-state/codex-eu-login' && CODEX_HOME='<scratch>/engine-state/codex-eu-login' codex -c cli_auth_credentials_store='\"file\"' login --device-auth",
        description: "Sign in on the gateway host as the gateway service user, choosing your intended ChatGPT workspace (including Pro Lite). Enterprise is not required. EU data and inference residency depend on that workspace’s available controls and configuration. A separate login alone does not enforce residency. This harness never falls back to another account."
      },
      {
        id: "claude-bedrock",
        label: "Claude Extra",
        modelField: "defaultBedrockModel",
        effortField: "defaultBedrockEffort",
        directory: "<scratch>/engine-state/claude-bedrock",
        command: "install -d -m 700 '<scratch>/engine-state/claude-bedrock' && CLAUDE_CONFIG_DIR='<scratch>/engine-state/claude-bedrock' claude",
        description: "Run on the gateway host as the gateway service user and sign in with a separate Claude subscription. For Amazon Bedrock instead, type /setup-bedrock and choose an API key, your AWS region and model pins. AWS profile, SSO and IAM access-key signing are not supported. A saved AWS setup stays on Bedrock until you remove its provider environment settings. This login never borrows the regular Claude account. Bedrock usage is billed by AWS; dollar costs remain unknown."
      }
    ],
    perplexityResearch: {
      enabled: true,
      hasSessionToken: true
    },
    iosCalls: {
      enabled: true,
      teamId: "GOLDTEAM01",
      keyId: "GOLDKEY001",
      bundleId: "com.example.golden",
      hasPrivateKey: true
    },
    voiceCalls: {
      enabled: true,
      hasApiKey: true,
      apiKeyLast4: "1006",
      model: "gemini-3.8-live",
      voice: "Puck",
      models: [...VOICE_CALL_MODELS],
      voices: [...VOICE_CALL_VOICES],
      defaultProvider: "chatgpt",
      chatgpt: {
        enabled: true,
        login: "codex",
        model: "gpt-live-1-codex",
        allowanceMinutes: 321,
        models: [...CHATGPT_VOICE_MODELS],
        logins: [
          {
            id: "codex",
            label: "Golden ChatGPT"
          }
        ],
        meter: {
          login: "codex",
          windowMs: 18000000,
          usedMs: 0,
          ownUsedMs: 0,
          weekMs: 0,
          calls: 0,
          allowanceMs: 19260000,
          remainingMs: 19260000,
          limit: null,
          text: "0 min used in the last 5 hours · about 321 min left of 321 min"
        }
      }
    },
    modelShortcuts: {
      golden: {
        engine: "claude",
        model: "claude-sonnet-5-5"
      }
    },
    engineEnabled: {
      claude: true,
      codex: true,
      "codex-channel": true,
      "codex-eu": false,
      "claude-bedrock": false,
      qwen: false,
      "qwen-eu": false,
      agy: false,
      "claude-api-0000c0de": true
    },
    enginePool: "",
    engineFallback: false,
    engineFallbackMode: "ask",
    codexFallback: false,
    showMessageCost: false,
    whisperEnabled: false,
    transcriptionProvider: "local",
    transcriptionGeminiModel: "gemini-3.5-flash-lite",
    hasTranscriptionGeminiApiKey: false,
    maxConcurrentRuns: 13,
    reservedInteractiveRuns: 4,
    containerCli: "podman",
    containerImage: "golden/runtime:9",
    containerIdleMinutes: 29,
    containerMaxRunning: 11,
    containerPidsLimit: 3333,
    containerMemory: "3g",
    containerCpus: "1.5",
    containerFullAccessHome: true,
    fsRoots: [
      "<fsRoot>"
    ],
    privateMcpHosts: [
      "10.20.30.40:8443"
    ],
    containerEgressMode: "bridge",
    containerEgressSecretsStrict: false,
    hasContainerClaudeOauthToken: true,
    containerClaudeOauthTokenLast4: "1013",
    agentsFile: false,
    agentsInstructions: "Golden organization instructions.",
    agentMemory: false,
    memoryReviewEvery: 9,
    memoryReviewModel: "golden-review-model",
    memoryReviewCodexModel: "gpt-6.1-terra",
    memoryReviewAgyModel: "gemini-3.8-flash-medium",
    memoryReviewNotify: false,
    publicFileLinksEnabled: true,
    emailAccountsEnabled: true,
    driveSyncEnabled: true,
    driveSyncKeyFile: "/golden/drive-key.json",
    hasDriveSyncKeyJson: true,
    driveSyncKeyEmail: "golden-drive@golden-project.iam.gserviceaccount.com",
    driveSyncSubject: "golden-user@example.test",
    driveSyncIntervalMinutes: 41,
    driveSyncConflict: "path2",
    driveSyncRclonePath: "/golden/bin/rclone",
    codexRatePer1MTokens: 3.25,
    codexModelRates: codexRatesWith({ "gpt-6.2-sol": { input: 1.11, cachedInput: 0.22, output: 3.33 } }),
    claudeModelRates: { ...claudeDefaultRates(), "claude-golden-9": { input: 1, cacheWrite5m: 2, cacheWrite1h: 3, cacheRead: 4, output: 5 } },
    assumedModels: { ...DEFAULT_ASSUMED_MODELS, codex: "gpt-6.1-terra", golden: "golden-assumed" },
    scheduleMinIntervalMinutes: 7,
    scheduleMaxPerChannel: 19,
    noResponseReminderHours: 5,
    defaultNudges: false,
    followupRemindersEnabled: true,
    followupDigestHours: [
      8,
      13,
      17
    ],
    followupTimeZone: "Europe/Bucharest",
    followupDoneReactions: [
      "golden_done",
      "white_check_mark"
    ],
    contextWindow: 123456,
    channelTemplate: {
      skills: [],
      skillTemplate: "",
      allowedMcps: [],
      model: "",
      effort: "medium",
      adminMode: false,
      allowBash: false,
      allowNetwork: true,
      autoMode: true,
      cleanMode: false,
      engine: "codex"
    },
    dmTemplates: {
      user: {
        skills: [],
        skillTemplate: "",
        allowedMcps: [],
        model: "",
        effort: "low",
        adminMode: false,
        allowBash: true,
        allowNetwork: false,
        autoMode: true,
        cleanMode: false,
        engine: "codex"
      },
      admin: {
        skills: [],
        skillTemplate: "",
        allowedMcps: [],
        model: "",
        effort: "",
        adminMode: true,
        allowBash: true,
        allowNetwork: true,
        autoMode: false,
        cleanMode: true,
        engine: "claude"
      }
    },
    hasAdminPassword: true,
    hasApiKey: true,
    hasStoredApiKey: true,
    apiKeyLast4: "1016",
    hasLicenseKey: true,
    licenseKeyLast4: "1017",
    platformUrl: "http://127.0.0.1:9/golden-platform"
  };

  // Stated change (073-gwset-effects-restart): every answer now ends with `restartNeeded`, the
  // settings a save changed that count only after a restart (empty on a GET and a refusal). It is
  // pinned by test/gateway-settings-effects.test.ts and tolerated here, after the live parts.
  const LIVE_KEYS = ["platforms", "slack", "engines", "whisperStatus", "composioSdk", "settingsVersion", "restartNeeded"];
  const normalize = (body: Json): Json => JSON.parse(JSON.stringify(body).replaceAll(fsRoot, "<fsRoot>").replaceAll(scratch, "<scratch>")) as Json;
  const withoutLive = (body: Json): Json => Object.fromEntries(Object.entries(body).filter(([key]) => !LIVE_KEYS.includes(key)));
  // Every object's key order, by path: deepEqual alone does not compare order, and the page diffs
  // nested objects by JSON.stringify.
  const keyOrders = (value: unknown, path = "$", out: Json = {}): Json => {
    if (Array.isArray(value)) value.forEach((item, index) => keyOrders(item, `${path}[${index}]`, out));
    else if (value && typeof value === "object") {
      out[path] = Object.keys(value);
      for (const [key, item] of Object.entries(value)) keyOrders(item, `${path}.${key}`, out);
    }
    return out;
  };
  const SECRET_VALUES = [...Object.values(SECRET_MARKERS), SEED_ADMIN_PASSWORD, adminPasswordHash];
  const assertNoSecret = (body: Json): void => {
    const text = JSON.stringify(body);
    assert.equal(text.includes("cg-marker-"), false, "no secret marker in the answer");
    for (const value of SECRET_VALUES) assert.equal(text.includes(value), false, `the answer never carries ${value.slice(0, 24)}…`);
  };

  test("the seed holds every internally written and legacy key, and stores each as given", () => {
    const stored = getSettings() as Json;
    for (const key of [...INTERNAL_KEYS, ...LEGACY_KEYS]) assert.ok(Object.hasOwn(stored, key), key);
    for (const key of INTERNAL_KEYS.filter((name) => !SAVE_WRITTEN_KEYS.includes(name))) assert.ok(Object.hasOwn(seed, key), key);
    assert.deepEqual(Object.keys(stored).filter((key) => !Object.hasOwn(seed, key)).sort(), [...SAVE_WRITTEN_KEYS].sort());
    for (const [key, value] of Object.entries(seed)) assert.deepEqual(stored[key], value, key);
  });

  // ── 1. GET ────────────────────────────────────────────────────────────────────────────────────
  test("GET /api/settings answers the golden listing, key order included, and no secret", async () => {
    const answer = await call(base, "GET");
    assert.equal(answer.status, 200);
    const listed = normalize(withoutLive(answer.body));
    assert.deepEqual(listed, GOLDEN);
    assert.deepEqual(keyOrders(listed), keyOrders(GOLDEN));
    assert.deepEqual(Object.keys(answer.body), ["settingsVersion", ...Object.keys(GOLDEN), "engines", "composioSdk", "whisperStatus", "platforms", "slack", "restartNeeded"]);
    assert.equal(answer.body.settingsVersion, getSettingsVersion());
    assertNoSecret(answer.body);
  });

  test("a successful save answers ok plus the same listing a GET gives", async () => {
    saveSettings(seed);
    const saved = await call(base, "PUT", { connectSlack: false });
    assert.equal(saved.status, 200);
    const listed = await call(base, "GET");
    assert.deepEqual(Object.keys(saved.body), ["ok", ...Object.keys(listed.body)]);
    assert.equal(saved.body.ok, true);
    assert.deepEqual(normalize(withoutLive(saved.body)), { ok: true, ...GOLDEN });
    assertNoSecret(saved.body);
  });

  // ── 2. PUT matrix ─────────────────────────────────────────────────────────────────────────────
  type Accept = { body: Json; stored: Json | ((stored: Json) => void | Promise<void>); before?: Json };
  type Refuse = { body: Json; status: number; error: string; before?: Json };
  type Row = { key: string; accept?: Accept[]; refuse?: Refuse[]; ignore?: Json[] };
  const bad400 = (body: Json, error: string): Refuse => ({ body, status: 400, error });
  // A boolean whose wrong type is refused, or silently ignored.
  const boolRefused = (key: string): Row => ({ key, accept: [{ body: { [key]: !seed[key] }, stored: { [key]: !seed[key] } }], refuse: [bad400({ [key]: "yes" }, `${key} must be a boolean`)] });
  const boolIgnored = (key: string): Row => ({ key, accept: [{ body: { [key]: !seed[key] }, stored: { [key]: !seed[key] } }], ignore: [{ [key]: String(!seed[key]) }] });
  // A write-only secret: a non-empty value is stored trimmed; an empty box keeps the stored one.
  const secret = (key: string): Row => ({ key, accept: [{ body: { [key]: `  new-${key}-value  ` }, stored: { [key]: `new-${key}-value` } }], ignore: [{ [key]: "" }, { [key]: 5 }] });
  const clearFlag = (flag: string, key: string): Row => ({ key: flag, accept: [{ body: { [flag]: true }, stored: { [key]: "" } }], ignore: [{ [flag]: "true" }, { [flag]: false }] });
  // A trimmed free-text value: any string is stored trimmed, another type is ignored.
  const trimmed = (key: string, value: string): Row => ({ key, accept: [{ body: { [key]: `  ${value}  ` }, stored: { [key]: value } }], ignore: [{ [key]: 5 }] });
  const choice = (key: string, value: string, wrong: string): Row => ({ key, accept: [{ body: { [key]: value }, stored: { [key]: value } }], ignore: [{ [key]: wrong }] });
  const listedChoice = (key: string, value: string, list: readonly string[]): Row => ({ key, accept: [{ body: { [key]: value }, stored: { [key]: value } }], refuse: [bad400({ [key]: "not-a-choice" }, `${key} must be one of: ${list.join(", ")}`)] });

  const p8 = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const rsaPem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const realServiceAccount = (email: string): string => JSON.stringify({ ...JSON.parse(serviceAccountJson(email, "x")), private_key: rsaPem });
  const chatAccount = realServiceAccount("new-chat@golden-project.iam.gserviceaccount.com");
  const driveAccount = realServiceAccount("new-drive@golden-project.iam.gserviceaccount.com");
  const otherRoot = tempDir("cg-gwset-other-root-") as string;
  const ENABLED = seed.engineEnabled as Json;
  const TEMPLATE_DEFAULTS = { skills: [], skillTemplate: "", allowedMcps: [], model: "", effort: "", adminMode: false, allowBash: false, allowNetwork: false, autoMode: false, cleanMode: false, engine: "" };

  const MATRIX: Row[] = [
    // ── Slack ──
    secret("slackBotToken"),
    secret("slackAppToken"),
    secret("slackSigningSecret"),
    { key: "slackAdminUserToken", accept: [{ body: { slackAdminUserToken: " xoxp-new-admin " }, stored: { slackAdminUserToken: "xoxp-new-admin" } }],
      refuse: [bad400({ slackAdminUserToken: "xoxb-a-bot-token" }, "the admin user token must be a user token (xoxp-…)")], ignore: [{ slackAdminUserToken: "" }, { slackAdminUserToken: 7 }] },
    clearFlag("clearSlackAdminUserToken", "slackAdminUserToken"),
    // ── Subscription research, iOS calls, voice calls ──
    boolRefused("perplexityResearchEnabled"),
    { key: "perplexitySessionToken", accept: [{ body: { perplexitySessionToken: "new-perplexity-session" }, stored: { perplexitySessionToken: "new-perplexity-session" } }],
      refuse: [bad400({ perplexitySessionToken: 5 }, "perplexitySessionToken must be a string"),
        bad400({ perplexitySessionToken: "has a space" }, "Paste only the Perplexity session token value: at most 16384 printable ASCII characters, without whitespace, quotes, commas, semicolons or backslashes")],
      ignore: [{ perplexitySessionToken: "" }] },
    { key: "clearPerplexitySessionToken", accept: [{ body: { clearPerplexitySessionToken: true }, stored: { perplexitySessionToken: "" } }],
      refuse: [bad400({ clearPerplexitySessionToken: "true" }, "clearPerplexitySessionToken must be a boolean")], ignore: [{ clearPerplexitySessionToken: false }] },
    boolRefused("iosCallsEnabled"),
    { key: "apnsTeamId", accept: [{ body: { apnsTeamId: "NEWTEAM001" }, stored: { apnsTeamId: "NEWTEAM001" } }], refuse: [bad400({ apnsTeamId: "short" }, "apnsTeamId must be a 10-character Apple identifier")] },
    { key: "apnsKeyId", accept: [{ body: { apnsKeyId: "NEWKEY0001" }, stored: { apnsKeyId: "NEWKEY0001" } }], refuse: [bad400({ apnsKeyId: "newkey0001" }, "apnsKeyId must be a 10-character Apple identifier")] },
    { key: "apnsBundleId", accept: [{ body: { apnsBundleId: "com.example.newgold" }, stored: { apnsBundleId: "com.example.newgold" } }], refuse: [bad400({ apnsBundleId: "nodots" }, "Invalid APNs bundle ID")] },
    { key: "apnsPrivateKey", accept: [{ body: { apnsPrivateKey: `\n${p8}\n` }, stored: { apnsPrivateKey: p8.trim() } }],
      refuse: [bad400({ apnsPrivateKey: 5 }, "APNs key must be text"), bad400({ apnsPrivateKey: "not a key" }, "Use a valid APNs P-256 .p8 key")], ignore: [{ apnsPrivateKey: "   " }] },
    clearFlag("clearApnsPrivateKey", "apnsPrivateKey"),
    boolRefused("voiceCallsEnabled"),
    { key: "geminiApiKey", accept: [{ body: { geminiApiKey: "  new-gemini-key-abcdefghij  " }, stored: { geminiApiKey: "new-gemini-key-abcdefghij" } }],
      refuse: [bad400({ geminiApiKey: 5 }, "geminiApiKey must be a string"), bad400({ geminiApiKey: "short" }, "Paste only the Gemini API key value (letters, digits, dots, - and _; 20 to 256 characters)")],
      ignore: [{ geminiApiKey: "  " }] },
    clearFlag("clearGeminiApiKey", "geminiApiKey"),
    listedChoice("voiceCallModel", "gemini-4-live", VOICE_CALL_MODELS as string[]),
    boolRefused("voiceChatgptEnabled"),
    { key: "voiceChatgptLogin", accept: [{ before: { voiceChatgptLogin: "stale-login" }, body: { voiceChatgptLogin: "codex" }, stored: { voiceChatgptLogin: "codex" } }],
      refuse: [bad400({ voiceChatgptLogin: SEED_LICENSE_ID }, "voiceChatgptLogin must be the default Codex sign-in or a ChatGPT sign-in license")] },
    listedChoice("voiceChatgptModel", "gpt-live-1.1-codex", CHATGPT_VOICE_MODELS as string[]),
    { key: "voiceChatgptAllowanceMinutes", accept: [{ body: { voiceChatgptAllowanceMinutes: 0 }, stored: { voiceChatgptAllowanceMinutes: 0 } }],
      refuse: [bad400({ voiceChatgptAllowanceMinutes: 1.5 }, `voiceChatgptAllowanceMinutes must be a whole number from 0 (unknown) to ${MAX_ALLOWANCE_MINUTES}`)] },
    listedChoice("voiceDefaultProvider", "gemini", VOICE_PROVIDERS as string[]),
    listedChoice("voiceCallVoice", "Kore", VOICE_CALL_VOICES as string[]),
    // ── Google Chat ──
    { key: "googleChatServiceAccountJson", accept: [{ body: { googleChatServiceAccountJson: ` ${chatAccount} ` }, stored: { googleChatServiceAccountJson: chatAccount } }],
      refuse: [bad400({ googleChatServiceAccountJson: "{}" }, "Google service-account key has no client_email")], ignore: [{ googleChatServiceAccountJson: "  " }, { googleChatServiceAccountJson: 5 }] },
    clearFlag("clearGoogleChatServiceAccountJson", "googleChatServiceAccountJson"),
    { key: "googleChatConnection", accept: [{ body: { googleChatConnection: "http" }, stored: { googleChatConnection: "http" } }], refuse: [bad400({ googleChatConnection: "socket" }, 'googleChatConnection must be "pubsub" or "http"')] },
    { key: "googleChatSubscription", accept: [{ body: { googleChatSubscription: " projects/p2/subscriptions/s2 " }, stored: { googleChatSubscription: "projects/p2/subscriptions/s2" } }, { body: { googleChatSubscription: "" }, stored: { googleChatSubscription: "" } }],
      refuse: [bad400({ googleChatSubscription: "s2" }, 'the subscription must look like "projects/<project>/subscriptions/<name>"')], ignore: [{ googleChatSubscription: 5 }] },
    { key: "googleChatReactionTopic", accept: [{ body: { googleChatReactionTopic: " projects/golden-project/topics/other-topic " }, stored: { googleChatReactionTopic: "projects/golden-project/topics/other-topic" } }],
      refuse: [bad400({ googleChatReactionTopic: "t2" }, 'the reaction events topic must look like "projects/<project>/topics/<name>"')], ignore: [{ googleChatReactionTopic: 5 }] },
    { key: "googleChatTextTriggers", accept: [{ body: { googleChatTextTriggers: " @atlas,#atlas " }, stored: { googleChatTextTriggers: "@atlas, #atlas" } }],
      refuse: [bad400({ googleChatTextTriggers: "atlas" }, 'text triggers are up to 10 comma-separated words, each starting with @ or # (for example "@atlas, #atlas")')], ignore: [{ googleChatTextTriggers: 5 }] },
    { key: "googleChatAppServiceAccount", accept: [{ body: { googleChatAppServiceAccount: " Service-9@gcp-sa-gsuiteaddons.iam.gserviceaccount.com " }, stored: { googleChatAppServiceAccount: "service-9@gcp-sa-gsuiteaddons.iam.gserviceaccount.com" } }],
      refuse: [bad400({ googleChatAppServiceAccount: "someone@example.test" }, 'the Chat app service account must be a Google service-account address such as "service-<project-number>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com"')], ignore: [{ googleChatAppServiceAccount: 5 }] },
    boolRefused("googleChatCodeSpaces"),
    { key: "googleChatProjectNumber", accept: [{ body: { googleChatProjectNumber: " 987654 " }, stored: { googleChatProjectNumber: "987654" } }],
      refuse: [bad400({ googleChatProjectNumber: "12ab" }, "the Google Cloud project number must be numeric")], ignore: [{ googleChatProjectNumber: 5 }] },
    { key: "googleChatBotUserId", accept: [{ body: { googleChatBotUserId: " users/42 " }, stored: { googleChatBotUserId: "users/42" } }],
      refuse: [bad400({ googleChatBotUserId: "42" }, 'the bot user id must look like "users/1234567890"')], ignore: [{ googleChatBotUserId: 5 }] },
    { key: "googleChatMentionReactions", accept: [{ body: { googleChatMentionReactions: ["👍"] }, stored: { googleChatMentionReactions: ["👍"] } }], refuse: [bad400({ googleChatMentionReactions: 5 }, "googleChatMentionReactions must be an array of strings or a comma-separated string")] },
    // ── Microsoft Teams ──
    { key: "teamsAppId", accept: [{ body: { teamsAppId: " abcdef12-3456 " }, stored: { teamsAppId: "abcdef12-3456" } }],
      refuse: [bad400({ teamsAppId: "a" }, "the Teams app id must be the Azure application (client) id")], ignore: [{ teamsAppId: 5 }] },
    secret("teamsAppPassword"),
    clearFlag("clearTeamsAppPassword", "teamsAppPassword"),
    trimmed("teamsTenantId", "tenant-2"),
    boolIgnored("teamsAllMessageEvents"),
    { key: "teamsMeetingTranscripts", accept: [{ body: { teamsMeetingTranscripts: { enabled: false } }, stored: { teamsMeetingTranscripts: { enabled: false, organizers: [], destination: "", subjectFilter: "", prompt: DEFAULT_MEETING_PROMPT, maxChars: 60000 } } }],
      refuse: [bad400({ teamsMeetingTranscripts: "on" }, "teamsMeetingTranscripts must be an object")] },
    boolRefused("teamsFilesEnabled"),
    { key: "teamsFileDriveIds", accept: [{ body: { teamsFileDriveIds: ["b!x", "b!x"] }, stored: { teamsFileDriveIds: ["b!x"] } }],
      refuse: [bad400({ teamsFileDriveIds: "b!x" }, "Teams file drives must be an array of at most 32 valid drive IDs")] },
    { key: "teamsMentionReactions", accept: [{ body: { teamsMentionReactions: ["like"] }, stored: { teamsMentionReactions: ["like"] } }], refuse: [bad400({ teamsMentionReactions: 5 }, "teamsMentionReactions must be an array of strings or a comma-separated string")] },
    // ── Composio, appearance, URLs, approvals ──
    trimmed("sessionKeepalive", "3m"),
    { key: "composioMode", accept: [{ body: { composioMode: "personal" }, stored: { composioMode: "personal" } }], ignore: [{ composioMode: "bogus" }] },
    { key: "composioSdkApiKey", accept: [{ body: { composioSdkApiKey: " new-composio-key " }, stored: { composioSdkApiKey: "new-composio-key" } }], ignore: [{ composioSdkApiKey: "  " }, { composioSdkApiKey: 5 }] },
    clearFlag("clearComposioSdkApiKey", "composioSdkApiKey"),
    { key: "composioSdkPolicy", accept: [{ body: { composioSdkPolicy: { multiAccount: true, maxAccountsPerToolkit: 2, allowedApps: null } }, stored: { composioSdkPolicy: { multiAccount: true, maxAccountsPerToolkit: 2, allowedApps: null } } }],
      refuse: [bad400({ composioSdkPolicy: "open" }, "Composio SDK policy must be an object")] },
    trimmed("composioMcpUrl", "https://composio.example.test/other-mcp"),
    { key: "logoColor", accept: [{ body: { logoColor: "#ABCDEF" }, stored: { logoColor: "#abcdef" } }], refuse: [bad400({ logoColor: "red" }, "Logo color must be a six-digit hex color, such as #ff642f")] },
    { key: "publicUrl", accept: [{ body: { publicUrl: " golden2.example.test/ " }, stored: { publicUrl: "https://golden2.example.test" } }], ignore: [{ publicUrl: 5 }] },
    { key: "appleAppIds", accept: [{ body: { appleAppIds: "ABCDE12345.com.example.a,FGHIJ67890.com.example.b" }, stored: { appleAppIds: "ABCDE12345.com.example.a, FGHIJ67890.com.example.b" } }],
      refuse: [bad400({ appleAppIds: "not-an-id" }, "Each Apple app identifier must be <Team ID>.<bundle id>, such as ABCDE12345.com.example.app")], ignore: [{ appleAppIds: 5 }] },
    { key: "trustProxy", accept: [{ body: { trustProxy: "1" }, stored: { trustProxy: "xff" } }], refuse: [bad400({ trustProxy: "bogus" }, "Behind a reverse proxy must be one of: none, cloudflare, xff")], ignore: [{ trustProxy: 5 }] },
    choice("approvalLinks", "off", "sometimes"),
    { key: "aiTestingUsers", accept: [{ body: { aiTestingUsers: [" UTEST123 ", "UTEST123"] }, stored: { aiTestingUsers: ["UTEST123"] } }],
      refuse: [bad400({ aiTestingUsers: "UTEST123" }, "Testing with AI must be a list of Slack user IDs")] },
    trimmed("errorDiagnosisChannel", "other-diagnosis"),
    choice("defaultChannelAccess", "none", "everyone"),
    { key: "mentionReactions", accept: [{ body: { mentionReactions: ["thumbsup"] }, stored: { mentionReactions: ["thumbsup"] } }], refuse: [bad400({ mentionReactions: 5 }, "mentionReactions must be an array of strings or a comma-separated string")] },
    { key: "threadStatusReactions",
      accept: [
        { body: { threadStatusReactions: { working: ":Loading:", waiting: "hourglass", done: "", later: "clock3" } }, stored: { threadStatusReactions: { working: "loading", waiting: "hourglass" } } },
        { body: { threadStatusReactions: { working: "", waiting: null } }, stored: { threadStatusReactions: {} } },
      ],
      refuse: [
        bad400({ threadStatusReactions: "hourglass" }, "Thread status reactions must be given as one emoji name per state"),
        bad400({ threadStatusReactions: { waiting: "white_check_mark" } }, "Waiting for a person reaction: a check mark is how people mark a thread Done; choose another emoji"),
        bad400({ threadStatusReactions: { working: "eyes", later: "eyes" } }, "Working and Later cannot use the same reaction (eyes)"),
      ] },
    { key: "trustedBotApps", accept: [{ body: { trustedBotApps: "A1, B2 C3" }, stored: { trustedBotApps: ["A1", "B2", "C3"] } }, { body: { trustedBotApps: [" D4 ", ""] }, stored: { trustedBotApps: ["D4"] } }] },
    // ── Skills ──
    { key: "skillsGithubToken", accept: [{ body: { skillsGithubToken: " new-github-token " }, stored: { skillsGithubToken: "new-github-token" } }], ignore: [{ skillsGithubToken: "  " }] },
    clearFlag("clearSkillsGithubToken", "skillsGithubToken"),
    { key: "skillsSyncIntervalMinutes", accept: [{ body: { skillsSyncIntervalMinutes: 5000 }, stored: { skillsSyncIntervalMinutes: 1440 } }, { body: { skillsSyncIntervalMinutes: "12.9" }, stored: { skillsSyncIntervalMinutes: 12 } }],
      refuse: [bad400({ skillsSyncIntervalMinutes: -1 }, "skillsSyncIntervalMinutes must be a number of minutes (0 = off)")], ignore: [{ skillsSyncIntervalMinutes: "" }] },
    { key: "skillsContextWarnTokens", accept: [{ body: { skillsContextWarnTokens: "99.7" }, stored: { skillsContextWarnTokens: 99 } }],
      refuse: [bad400({ skillsContextWarnTokens: 0 }, "skillsContextWarnTokens must be a positive number")], ignore: [{ skillsContextWarnTokens: "" }] },
    { key: "skillsPublishRepo", accept: [{ body: { skillsPublishRepo: " https://github.com/other/skills.git " }, stored: { skillsPublishRepo: "https://github.com/other/skills.git" } }],
      refuse: [bad400({ skillsPublishRepo: "not a repo" }, "skillsPublishRepo must be a GitHub repository (owner/repo or its URL)")], ignore: [{ skillsPublishRepo: 5 }] },
    trimmed("skillsPublishBranch", "release"),
    { key: "skillsPublishSubpath", accept: [{ body: { skillsPublishSubpath: " /a/b/ " }, stored: { skillsPublishSubpath: "a/b" } }], ignore: [{ skillsPublishSubpath: 5 }] },
    choice("skillsPublishMode", "commit", "push"),
    { key: "skillsPublishGithubToken", accept: [{ body: { skillsPublishGithubToken: " new-publish-token " }, stored: { skillsPublishGithubToken: "new-publish-token" } }], ignore: [{ skillsPublishGithubToken: "  " }] },
    clearFlag("clearSkillsPublishGithubToken", "skillsPublishGithubToken"),
    { key: "skillsWebhookSecret", accept: [{ body: { skillsWebhookSecret: " new-webhook-secret " }, stored: { skillsWebhookSecret: "new-webhook-secret" } }], ignore: [{ skillsWebhookSecret: "  " }] },
    clearFlag("clearSkillsWebhookSecret", "skillsWebhookSecret"),
    { key: "accessGrants", accept: [{ body: { accessGrants: { skills: [], allowedMcps: [] } }, stored: { accessGrants: { skills: [], allowedMcps: [] } } }], ignore: [{ accessGrants: [] }, { accessGrants: "all" }] },
    // ── Engines ──
    { key: "engineEnabled", accept: [{ body: { engineEnabled: { "codex-eu": true, unknown: true } }, stored: { engineEnabled: { ...ENABLED, "codex-eu": true, agy: false } } }],
      refuse: [bad400({ engineEnabled: { claude: false, codex: false, "codex-channel": false, [SEED_LICENSE_ID]: false } }, "at least one engine must stay enabled")], ignore: [{ engineEnabled: [] }] },
    { key: "engine", accept: [{ before: { enginePool: "any" }, body: { engine: "claude" }, stored: { engine: "claude", enginePool: "" } }],
      refuse: [bad400({ engine: "qwen" }, 'engine "qwen" is disabled — enable it or pick another default')], ignore: [{ engine: "nope" }, { engine: 5 }] },
    { key: "enginePool", accept: [{ body: { enginePool: "any" }, stored: { enginePool: "any" } }], refuse: [bad400({ enginePool: ["claude"] }, "Every license in one selection must be a Codex license.")] },
    { key: "modelShortcuts", accept: [{ body: { modelShortcuts: { Quick: { engine: "codex", model: "gpt-6.3-astra" } } }, stored: { modelShortcuts: { quick: { engine: "codex", model: "gpt-6.3-astra" } } } }],
      refuse: [bad400({ modelShortcuts: [] }, `modelShortcuts must contain at most ${MAX_MODEL_SHORTCUTS} names`),
        bad400({ modelShortcuts: { high: { engine: "codex", model: "gpt-6.3-astra" } } }, 'model shortcut "high" is reserved for effort (:low, :mid, :medium, :high)'),
        bad400({ modelShortcuts: { quick: { engine: "codex", model: "claude-opus-5-5" } } }, 'invalid model target for shortcut "quick"')] },
    { key: "engineFallback", accept: [{ body: { engineFallback: true }, stored: { engineFallback: true } }, { body: { engineFallback: true, codexFallback: false }, stored: { engineFallback: true } }], ignore: [{ engineFallback: "true" }] },
    // The pre-rename name is read into engineFallback and never written itself: the stored legacy
    // value (true in the seed) stays as it was, even when the body sends the opposite.
    { key: "codexFallback", accept: [{ body: { codexFallback: true }, stored: { engineFallback: true, codexFallback: seed.codexFallback } },
      { before: { engineFallback: true }, body: { codexFallback: false }, stored: { engineFallback: false, codexFallback: true } }], ignore: [{ codexFallback: "true" }] },
    choice("engineFallbackMode", "auto", "never"),
    boolIgnored("showMessageCost"),
    boolIgnored("whisperEnabled"),
    { key: "maxConcurrentRuns", accept: [{ body: { maxConcurrentRuns: 20 }, stored: { maxConcurrentRuns: 20, reservedInteractiveRuns: 4 } }, { body: { maxConcurrentRuns: 3 }, stored: { maxConcurrentRuns: 3, reservedInteractiveRuns: 2 } }],
      refuse: [bad400({ maxConcurrentRuns: 0 }, "maxConcurrentRuns must be an integer between 1 and 500"), bad400({ maxConcurrentRuns: "20" }, "maxConcurrentRuns must be an integer between 1 and 500")] },
    { key: "reservedInteractiveRuns", accept: [{ body: { reservedInteractiveRuns: 0 }, stored: { reservedInteractiveRuns: 0, maxConcurrentRuns: 13 } }],
      refuse: [bad400({ reservedInteractiveRuns: 13 }, "reservedInteractiveRuns must be less than maxConcurrentRuns so background work can run"),
        bad400({ reservedInteractiveRuns: -1 }, "reservedInteractiveRuns must be an integer between 0 and 499")] },
    // ── Container runtime ──
    { key: "containerCli", accept: [{ body: { containerCli: "docker" }, stored: { containerCli: "docker" } }], refuse: [bad400({ containerCli: "lxc" }, "containerCli must be one of auto, podman, docker")] },
    { key: "containerImage", accept: [{ body: { containerImage: " golden/runtime:10 " }, stored: { containerImage: "golden/runtime:10" } }],
      refuse: [bad400({ containerImage: "bad image;rm" }, "containerImage must be a plain image reference (e.g. channelgate/runtime:latest)")], ignore: [{ containerImage: 5 }] },
    { key: "containerIdleMinutes", accept: [{ body: { containerIdleMinutes: "30.9" }, stored: { containerIdleMinutes: 30 } }], refuse: [bad400({ containerIdleMinutes: 0 }, "containerIdleMinutes must be a number between 1 and 1440")] },
    { key: "containerMaxRunning", accept: [{ body: { containerMaxRunning: 12 }, stored: { containerMaxRunning: 12 } }], refuse: [bad400({ containerMaxRunning: 501 }, "containerMaxRunning must be a number between 1 and 500")] },
    { key: "containerPidsLimit", accept: [{ body: { containerPidsLimit: 65536 }, stored: { containerPidsLimit: 65536 } }], refuse: [bad400({ containerPidsLimit: 63 }, "containerPidsLimit must be a number between 64 and 65536")] },
    { key: "containerMemory", accept: [{ body: { containerMemory: " 4g " }, stored: { containerMemory: "4g" } }, { body: { containerMemory: "" }, stored: { containerMemory: "" } }],
      refuse: [bad400({ containerMemory: "lots" }, "containerMemory must look like 2g, 512m, or a byte count (blank = no limit)")], ignore: [{ containerMemory: 5 }] },
    { key: "containerCpus", accept: [{ body: { containerCpus: "2" }, stored: { containerCpus: "2" } }], refuse: [bad400({ containerCpus: "two" }, "containerCpus must be a number like 1 or 1.5 (blank = no limit)")], ignore: [{ containerCpus: 2 }] },
    boolIgnored("containerFullAccessHome"),
    { key: "fsRoots", accept: [{ body: { fsRoots: [otherRoot, ` ${otherRoot} `, ""] }, stored: { fsRoots: [otherRoot] } }],
      refuse: [bad400({ fsRoots: otherRoot }, "fsRoots must be an array of absolute directory paths"), bad400({ fsRoots: ["relative/dir"] }, "fsRoots: relative/dir is not an absolute path"),
        bad400({ fsRoots: ["/nonexistent-golden-root"] }, "fsRoots: /nonexistent-golden-root is not an existing directory")] },
    { key: "privateMcpHosts", accept: [{ body: { privateMcpHosts: ["10.1.2.3:443"] }, stored: { privateMcpHosts: ["10.1.2.3:443"] } }], refuse: [bad400({ privateMcpHosts: ["8.8.8.8:443"] }, 'privateMcpHosts: "8.8.8.8:443": only private LAN addresses (10/8, 172.16/12, 192.168/16, fc00::/7) may be approved, not a public address')] },
    { key: "containerEgressMode", accept: [{ body: { containerEgressMode: "proxy" }, stored: { containerEgressMode: "proxy" } }], refuse: [bad400({ containerEgressMode: "open" }, 'containerEgressMode must be "proxy" or "bridge"')] },
    boolIgnored("containerEgressSecretsStrict"),
    // ── Anthropic-compatible providers: unlike the tokens above, an empty key box CLEARS ──
    { key: "qwenApiKey", accept: [{ body: { qwenApiKey: " new-qwen-key " }, stored: { qwenApiKey: "new-qwen-key" } }, { body: { qwenApiKey: "" }, stored: { qwenApiKey: "" } }], ignore: [{ qwenApiKey: 5 }] },
    clearFlag("clearQwenApiKey", "qwenApiKey"),
    { key: "qwenBaseUrl", accept: [{ body: { qwenBaseUrl: " https://q2.example.test/apps/anthropic " }, stored: { qwenBaseUrl: "https://q2.example.test/apps/anthropic" } }, { body: { qwenBaseUrl: "" }, stored: { qwenBaseUrl: "" } }],
      refuse: [bad400({ qwenBaseUrl: "http://plain.example.test/apps/anthropic" }, "Qwen (Claude Code) base URL must be an https:// endpoint")], ignore: [{ qwenBaseUrl: 5 }] },
    { key: "qwenEuApiKey", accept: [{ body: { qwenEuApiKey: " new-qwen-eu-key " }, stored: { qwenEuApiKey: "new-qwen-eu-key" } }, { body: { qwenEuApiKey: "" }, stored: { qwenEuApiKey: "" } }], ignore: [{ qwenEuApiKey: 5 }] },
    clearFlag("clearQwenEuApiKey", "qwenEuApiKey"),
    { key: "qwenEuBaseUrl", accept: [{ body: { qwenEuBaseUrl: " https://q3.example.test/apps/anthropic " }, stored: { qwenEuBaseUrl: "https://q3.example.test/apps/anthropic" } }],
      refuse: [bad400({ qwenEuBaseUrl: "http://plain.example.test/apps/anthropic" }, "Qwen EU (Claude Code) base URL must be an https:// endpoint")], ignore: [{ qwenEuBaseUrl: 5 }] },
    { key: "containerClaudeOauthToken", accept: [{ body: { containerClaudeOauthToken: " new-oauth-token " }, stored: { containerClaudeOauthToken: "new-oauth-token" } }, { body: { containerClaudeOauthToken: "" }, stored: { containerClaudeOauthToken: "" } }],
      ignore: [{ containerClaudeOauthToken: 5 }] },
    clearFlag("clearContainerClaudeOauthToken", "containerClaudeOauthToken"),
    // ── Agent, memory, files, Drive sync ──
    boolIgnored("agentsFile"),
    { key: "agentsInstructions", accept: [{ body: { agentsInstructions: " Other instructions. " }, stored: { agentsInstructions: " Other instructions. " } }, { body: { agentsInstructions: "" }, stored: { agentsInstructions: "" } }],
      ignore: [{ agentsInstructions: 5 }] },
    boolIgnored("agentMemory"),
    { key: "memoryReviewEvery", accept: [{ body: { memoryReviewEvery: "3.7" }, stored: { memoryReviewEvery: 3 } }, { body: { memoryReviewEvery: 0 }, stored: { memoryReviewEvery: 0 } }], ignore: [{ memoryReviewEvery: -1 }, { memoryReviewEvery: "x" }] },
    { key: "memoryReviewModel", accept: [{ body: { memoryReviewModel: " sonnet " }, stored: { memoryReviewModel: "sonnet" } }], ignore: [{ memoryReviewModel: "bad model!" }, { memoryReviewModel: 5 }] },
    { key: "memoryReviewCodexModel", accept: [{ body: { memoryReviewCodexModel: " gpt-6.2-sol " }, stored: { memoryReviewCodexModel: "gpt-6.2-sol" } }], ignore: [{ memoryReviewCodexModel: "bad model!" }] },
    { key: "memoryReviewAgyModel", accept: [{ body: { memoryReviewAgyModel: " gemini-3.8-flash-high " }, stored: { memoryReviewAgyModel: "gemini-3.8-flash-high" } }], ignore: [{ memoryReviewAgyModel: "bad model!" }] },
    boolIgnored("memoryReviewNotify"),
    boolIgnored("emailAccountsEnabled"),
    boolIgnored("publicFileLinksEnabled"),
    boolIgnored("driveSyncEnabled"),
    trimmed("driveSyncKeyFile", "/other/key.json"),
    { key: "driveSyncKeyJson", accept: [{ body: { driveSyncKeyJson: ` ${driveAccount} ` }, stored: { driveSyncKeyJson: driveAccount } }],
      refuse: [bad400({ driveSyncKeyJson: "{}" }, 'Drive service-account key: Not a service-account key (expected "type": "service_account").')], ignore: [{ driveSyncKeyJson: "  " }] },
    clearFlag("clearDriveSyncKeyJson", "driveSyncKeyJson"),
    trimmed("driveSyncSubject", "other-user@example.test"),
    trimmed("driveSyncRclonePath", "/other/bin/rclone"),
    { key: "driveSyncIntervalMinutes", accept: [{ body: { driveSyncIntervalMinutes: "2.5" }, stored: { driveSyncIntervalMinutes: 2 } }], ignore: [{ driveSyncIntervalMinutes: 0 }] },
    choice("driveSyncConflict", "older", "local"),
    // ── Usage pricing ──
    { key: "codexRatePer1MTokens", accept: [{ body: { codexRatePer1MTokens: "1.5" }, stored: { codexRatePer1MTokens: 1.5 } }], ignore: [{ codexRatePer1MTokens: -1 }] },
    { key: "codexModelRates", accept: [{ body: { codexModelRates: { "gpt-6.2-sol": { input: "2", cachedInput: -1, output: "x" }, "unknown-model": { input: 1, cachedInput: 1, output: 1 } } },
      stored: { codexModelRates: { "gpt-6.2-sol": { input: 2, cachedInput: 0, output: 0 } } } }], ignore: [{ codexModelRates: [] }] },
    { key: "claudeModelRates", accept: [{ body: { claudeModelRates: { "claude-new-1": { input: 1, cacheWrite5m: 1, cacheWrite1h: 1, cacheRead: 1, output: "2" }, "claude-half": { input: 1 } } },
      stored: { claudeModelRates: { "claude-new-1": { input: 1, cacheWrite5m: 1, cacheWrite1h: 1, cacheRead: 1, output: 2 } } } }], ignore: [{ claudeModelRates: [] }] },
    { key: "assumedModels", accept: [{ body: { assumedModels: { " claude ": " opus ", codex: 5, " ": "x" } }, stored: { assumedModels: { claude: "opus" } } }], ignore: [{ assumedModels: [] }] },
    // ── Templates ──
    { key: "dmTemplates", accept: [{ body: { dmTemplates: { user: { effort: "high", engine: "claude", allowBash: "yes", unknown: 1 } } },
      stored: { dmTemplates: { user: { ...TEMPLATE_DEFAULTS, effort: "high", engine: "claude", allowBash: true }, admin: { ...TEMPLATE_DEFAULTS, adminMode: true, allowBash: true, allowNetwork: true, cleanMode: true, engine: "claude" } } } }],
      refuse: [bad400({ dmTemplates: { user: { effort: "bogus" } } }, "effort must be one of: none, low, medium, high, xhigh, max, ultra (or empty)")], ignore: [{ dmTemplates: [] }] },
    { key: "channelTemplate", accept: [{ body: { channelTemplate: { effort: "low", engine: "nope", autoMode: 1 } }, stored: { channelTemplate: { ...TEMPLATE_DEFAULTS, effort: "low", autoMode: true } } }],
      refuse: [bad400({ channelTemplate: { model: "bad model!" } }, 'unrecognized model "bad model!"')], ignore: [{ channelTemplate: [] }] },
    // ── Automation ──
    { key: "contextWindow", accept: [{ body: { contextWindow: "1000" }, stored: { contextWindow: 1000 } }], ignore: [{ contextWindow: 0 }] },
    { key: "scheduleMinIntervalMinutes", accept: [{ body: { scheduleMinIntervalMinutes: "2.9" }, stored: { scheduleMinIntervalMinutes: 2 } }], ignore: [{ scheduleMinIntervalMinutes: 0 }] },
    { key: "scheduleMaxPerChannel", accept: [{ body: { scheduleMaxPerChannel: 25 }, stored: { scheduleMaxPerChannel: 25 } }], ignore: [{ scheduleMaxPerChannel: 0 }] },
    { key: "noResponseReminderHours", accept: [{ body: { noResponseReminderHours: "1.5" }, stored: { noResponseReminderHours: 1.5 } }], ignore: [{ noResponseReminderHours: 0 }] },
    boolIgnored("defaultNudges"),
    boolIgnored("followupRemindersEnabled"),
    { key: "followupDigestHours", accept: [{ body: { followupDigestHours: "9, 9, 25, 7" }, stored: { followupDigestHours: [9, 7] } }, { body: { followupDigestHours: [6.5] }, stored: { followupDigestHours: [6] } }],
      ignore: [{ followupDigestHours: "x" }] },
    { key: "followupTimeZone", accept: [{ body: { followupTimeZone: " UTC " }, stored: { followupTimeZone: "UTC" } }], ignore: [{ followupTimeZone: "  " }] },
    { key: "followupDoneReactions", accept: [{ body: { followupDoneReactions: ":Done:, ok" }, stored: { followupDoneReactions: ["done", "ok"] } }] },
    // ── Admin credentials, license ──
    { key: "adminPassword", accept: [{ body: { adminPassword: "a-new-admin-password", currentAdminPassword: SEED_ADMIN_PASSWORD },
      stored: async (stored) => { assert.equal(await verifyPassword("a-new-admin-password", stored.adminPassword), true); } }],
      refuse: [{ body: { adminPassword: "a-new-admin-password" }, status: 403, error: "The current admin password is required to change or remove it." },
        { body: { adminPassword: "a-new-admin-password", currentAdminPassword: "wrong" }, status: 403, error: "The current admin password is required to change or remove it." },
        bad400({ adminPassword: "a-new-admin-password", clearAdminPassword: true, currentAdminPassword: SEED_ADMIN_PASSWORD }, "Choose either a new password or password removal.")],
      ignore: [{ adminPassword: "" }, { adminPassword: 5 }] },
    { key: "clearAdminPassword", accept: [{ body: { clearAdminPassword: true, currentAdminPassword: SEED_ADMIN_PASSWORD }, stored: { adminPassword: "" } }],
      refuse: [{ body: { clearAdminPassword: true }, status: 403, error: "The current admin password is required to change or remove it." }], ignore: [{ clearAdminPassword: "true" }] },
    { key: "currentAdminPassword", ignore: [{ currentAdminPassword: SEED_ADMIN_PASSWORD }] },
    { key: "apiKey", accept: [{ body: { apiKey: " new-api-key " }, stored: { apiKey: "new-api-key" } }], ignore: [{ apiKey: "" }, { apiKey: 5 }] },
    clearFlag("clearApiKey", "apiKey"),
    { key: "licenseKey", accept: [{ body: { licenseKey: " new-license-key " }, stored: { licenseKey: "new-license-key" } }], ignore: [{ licenseKey: "  " }, { licenseKey: 5 }] },
    clearFlag("clearLicenseKey", "licenseKey"),
    { key: "platformUrl", accept: [{ body: { platformUrl: " http://127.0.0.1:9/other-platform/ " }, stored: { platformUrl: "http://127.0.0.1:9/other-platform" } }],
      refuse: [bad400({ platformUrl: "http://platform.example.test" }, "The platform URL must start with https://, because the license key is sent to it. Plain http:// is accepted only for this machine's own loopback address (localhost, 127.0.0.1 or [::1]), for local testing.")], ignore: [{ platformUrl: 5 }] },
    // ── Request controls ──
    { key: "settingsVersion", accept: [{ body: { settingsVersion: "__current__", logoColor: "#abcdef" }, stored: { logoColor: "#abcdef" } }] },
    { key: "connectSlack", ignore: [{ connectSlack: false }] },
  ];

  // The per-license default model and effort keys come from the engine registry (one pair per
  // license, the seeded one included), so their rows are built from it.
  const MODEL_ROWS: Json = {
    defaultClaudeModel: ["claude-sonnet-5-5", "gpt-6.2-sol", "Claude"],
    defaultCodexModel: ["gpt-6.3-astra", "claude-opus-5-5", "Codex"],
    defaultCodexEuModel: ["gpt-6.2-sol", "claude-opus-5-5", "Codex EU"],
    defaultBedrockModel: ["opus", "gpt-6.2-sol", "Claude Extra"],
    defaultQwenModel: ["qwen3.8-max", "opus", "Qwen (Claude Code)"],
    defaultQwenEuModel: ["qwen3.8-max", "opus", "Qwen EU (Claude Code)"],
    defaultAgyModel: ["gemini-3.1-pro-low", "opus", "Antigravity"],
    [`licenseDefaultModel:${SEED_LICENSE_ID}`]: ["", "gpt-6.2-sol", "Golden server"],
  };
  const modelKeys = [...new Set((ENGINE_IDS as string[]).map((id) => requireAdapter(id).defaultModelKey as string))];
  const effortKeys = [...new Set((ENGINE_IDS as string[]).map((id) => requireAdapter(id).defaultEffortKey as string))];
  for (const key of modelKeys) {
    const [value, foreign, label] = MODEL_ROWS[key] ?? ["?", "?", "?"];
    MATRIX.push({ key, accept: [{ body: { [key]: ` ${value} ` }, stored: { [key]: value } }],
      refuse: [bad400({ [key]: "bad model!" }, 'unrecognized model "bad model!"'), bad400({ [key]: foreign }, `model "${foreign}" is not a ${label} model`)],
      ignore: [{ [key]: 5 }] });
  }
  for (const key of effortKeys) {
    const label = MODEL_ROWS[key.replace("Effort", "Model")]?.[2] ?? "?";
    // A value other than the seed's, so the row proves the write.
    const value = seed[key] === "xhigh" ? "high" : "xhigh";
    assert.notEqual(seed[key], value, key);
    MATRIX.push({ key, accept: [{ body: { [key]: ` ${value.toUpperCase()} ` }, stored: { [key]: value } }],
      refuse: [bad400({ [key]: 42 }, `${key} must be a string`), bad400({ [key]: "bogus" }, `effort "bogus" is not supported by the selected ${label} model`)] });
  }

  const storedWithoutRev = (): Json => { const { settingsRev: _rev, ...rest } = getSettings() as Json; return rest; };
  const prepare = (before?: Json): void => { saveSettings(seed); if (before) saveSettings(before); };
  const send = (body: Json) => call(base, "PUT", { connectSlack: false, ...Object.fromEntries(Object.entries(body).map(([key, value]) => [key, value === "__current__" ? getSettingsVersion() : value])) });

  for (const row of MATRIX) {
    test(`PUT /api/settings ${row.key}`, async () => {
      assert.ok(row.accept || row.refuse || row.ignore, "every row pins at least one outcome");
      for (const accept of row.accept ?? []) {
        prepare(accept.before);
        const answer = await send(accept.body);
        assert.equal(answer.status, 200, `${JSON.stringify(accept.body)} → ${JSON.stringify(answer.body.error)}`);
        const stored = getSettings() as Json;
        if (typeof accept.stored === "function") await accept.stored(stored);
        else assert.deepEqual(Object.fromEntries(Object.keys(accept.stored).map((key) => [key, stored[key]])), accept.stored, JSON.stringify(accept.body));
        assertNoSecret(answer.body);
      }
      for (const refuse of row.refuse ?? []) {
        prepare(refuse.before);
        const file = readFileSync(settingsFile(), "utf8");
        const answer = await send(refuse.body);
        assert.equal(answer.status, refuse.status, JSON.stringify(refuse.body));
        assert.deepEqual(answer.body, { error: refuse.error });
        assert.equal(readFileSync(settingsFile(), "utf8"), file, "a refused save writes nothing");
      }
      for (const body of row.ignore ?? []) {
        prepare();
        const stored = storedWithoutRev();
        const answer = await send(body);
        assert.equal(answer.status, 200, `${JSON.stringify(body)} → ${JSON.stringify(answer.body.error)}`);
        assert.deepEqual(storedWithoutRev(), stored, `${JSON.stringify(body)} is ignored`);
      }
    });
  }

  test("every key the PUT handler reads or stores has a matrix row", () => {
    const source = readFileSync(new URL("../src/web/routes/settings.js", import.meta.url), "utf8");
    const start = source.indexOf('router.put("/settings"');
    const handler = source.slice(start, source.indexOf("// ── License (src/ee/)", start));
    assert.ok(start > 0 && handler.length > 1000, "the handler was found");
    const named = new Set<string>();
    for (const pattern of [/\bbody\.([A-Za-z]\w*)/g, /Object\.hasOwn\(body, "([A-Za-z]\w*)"\)/g, /\bpatch\.([A-Za-z]\w*) =/g]) {
      for (const match of handler.matchAll(pattern)) named.add(match[1]);
    }
    // Keys read through a literal list in a loop that reads body[<the loop variable>]:
    // `for (const field of ["a", "b"])` and `for (const [key, min, max] of [["a", 1, 2], …])`.
    for (const match of handler.matchAll(/for \(const (?:(\w+)|\[(\w+)[^\]]*\]) of (\[[^\n]*\])\) \{/g)) {
      const variable = match[1] ?? match[2];
      if (!handler.slice(match.index, match.index + 400).includes(`body[${variable}]`)) continue;
      let list: unknown[];
      try { list = JSON.parse(match[3]) as unknown[]; } catch { assert.fail(`the guard cannot read the key list ${match[3]}`); }
      for (const item of list) {
        const name = Array.isArray(item) ? item[0] : item;
        assert.equal(typeof name, "string", `a key in ${match[3]}`);
        named.add(name as string);
      }
    }
    // The Anthropic-compatible providers' key, clear flag and base URL come from the provider table
    // the handler loops over, so their rows are checked against it.
    const qwenKeys = (QWEN_PROVIDERS as Array<{ id: string; settings: { apiKey: string; baseUrl: string } }>).filter((entry) => !isRemovedLicense(entry.id))
      .flatMap(({ settings: { apiKey, baseUrl } }) => [apiKey, `clear${apiKey[0].toUpperCase()}${apiKey.slice(1)}`, baseUrl]);
    for (const key of qwenKeys) named.add(key);
    const rows = new Set(MATRIX.map((row) => row.key));
    assert.deepEqual([...rows].filter((key) => /^(clearQ|q)wen/.test(key)).sort(), [...qwenKeys].sort(), "the hand-written provider rows are the provider table's");
    assert.deepEqual([...named].filter((key) => !rows.has(key)).sort(), []);
    // The per-engine keys come from the adapters, one pair per license.
    for (const key of [...modelKeys, ...effortKeys]) assert.ok(rows.has(key), key);
    assert.deepEqual(modelKeys, Object.keys(MODEL_ROWS));
  });

  // ── 4. Compare-and-swap ───────────────────────────────────────────────────────────────────────
  test("a stale settingsVersion answers 409 with the full current listing and writes nothing", async () => {
    saveSettings(seed);
    const loaded = await call(base, "GET");
    saveSettings({ logoColor: "#fedcba" });
    const file = readFileSync(settingsFile(), "utf8");
    const refused = await call(base, "PUT", { connectSlack: false, contextWindow: 999, settingsVersion: loaded.body.settingsVersion });
    assert.equal(refused.status, 409);
    assert.equal(readFileSync(settingsFile(), "utf8"), file);
    const current = await call(base, "GET");
    assert.equal(refused.body.logoColor, "#fedcba", "the refusal carries what is stored now");
    assert.deepEqual(Object.keys(refused.body), ["error", "code", "stale", ...Object.keys(current.body)]);
    assertNoSecret(refused.body);
    assert.deepEqual(refused.body, {
      error: "These settings changed elsewhere since this page loaded — nothing was saved. The latest values are shown; re-apply your change and save again.",
      code: "settings_version_conflict",
      stale: true,
      ...current.body,
    });
    // A numeric version is compared the same way, and a stale one is refused before its values
    // are judged (an invalid value still answers 409, not 400).
    const numeric = await call(base, "PUT", { connectSlack: false, maxConcurrentRuns: 0, settingsVersion: Number(loaded.body.settingsVersion) });
    assert.equal(numeric.status, 409);
    assert.equal(numeric.body.code, "settings_version_conflict");
  });

  // ── 3. Effects and environment, observed in child processes ───────────────────────────────────
  test("after a save: which body triggers which effect, in which order", () => {
    const effects = runChild("effects");
    // The environment is pinned where a save changes an environment-mapped key and where nothing
    // is stored; elsewhere today's unconditional rewrite is an implementation detail, so a rule
    // that rewrites it only for changed keys keeps this record.
    const ENV_PINNED = new Set(["sessionKeepalive (environment-mapped)", "a refused save", "a stale version", "the password changed during the save"]);
    const record = Object.fromEntries(Object.entries(effects).map(([name, entry]) => {
      assert.ok(Object.hasOwn(entry, "env"), `${name} recorded the environment`);
      if (ENV_PINNED.has(name)) return [name, entry];
      const { env: _env, ...rest } = entry as Json;
      return [name, rest];
    }));
    const ok = (calls: string[], extra: Json = {}): Json => ({ status: 200, calls, ok: true, defaultLicense: null, workspaceSync: null, ...extra });
    const moved = { previous: "codex", threadsMoving: 0 };
    const conflict = "These settings changed elsewhere since this page loaded — nothing was saved. The latest values are shown; re-apply your change and save again.";
    assert.deepEqual(record, {
      "nothing with an effect": ok([]),
      "sessionKeepalive (environment-mapped)": ok([], { env: "5m" }),
      "Slack reconnect (connectSlack omitted)": ok(["slack.connect"]),
      "Slack reconnect (connectSlack true)": ok(["slack.connect"]),
      maxConcurrentRuns: ok(["refreshRunSlots"]),
      reservedInteractiveRuns: ok(["refreshRunSlots"]),
      adminPassword: ok(["invalidateAllSessions"]),
      clearAdminPassword: ok(["invalidateAllSessions"]),
      licenseKey: ok(["onLicenseKeyChanged"]),
      clearLicenseKey: ok(["onLicenseKeyChanged"]),
      accessGrants: ok(["syncWorkspaceSkillsOrThrow"], { workspaceSync: { ok: true, stub: true } }),
      "accessGrants, sync fails": { status: 503, calls: ["syncWorkspaceSkillsOrThrow"], ok: null, defaultLicense: null, workspaceSync: { ok: false, stub: true },
        error: "Saved, but workspace skills could not be synchronized: stub: refused", code: "workspace_sync_failed", saved: true },
      engine: ok(["makeDefaultLicense:claude"], { defaultLicense: moved }),
      "every effect at once": ok(["makeDefaultLicense:claude", "refreshRunSlots", "invalidateAllSessions", "onLicenseKeyChanged", "slack.connect", "syncWorkspaceSkillsOrThrow"],
        { defaultLicense: moved, workspaceSync: { ok: true, stub: true } }),
      "a refused save": { status: 400, calls: [], env: "env-sentinel", ok: null, defaultLicense: null, workspaceSync: null, error: "maxConcurrentRuns must be an integer between 1 and 500", code: null, saved: null },
      "a stale version": { status: 409, calls: [], env: "env-sentinel", ok: null, defaultLicense: null, workspaceSync: null, error: conflict, code: "settings_version_conflict", saved: null },
      // The current password checked out, but the stored one is no longer the one it was checked
      // against: nothing of this save is stored, the other session's password stays.
      "the password changed during the save": { status: 409, calls: [], env: "env-sentinel", ok: null, defaultLicense: null, workspaceSync: null,
        error: "Admin authentication changed. Authenticate again before retrying.", code: null, saved: null, concurrentPasswordKept: true, maxConcurrentRuns: 13 },
    });
  });

  test("the settings feed exactly the mapped environment variables, and a cleared one restores its boot value", () => {
    const record = runChild("env");
    const seededValue: Json = { slackBotToken: SECRET_MARKERS.slackBotToken, slackAppToken: SECRET_MARKERS.slackAppToken, slackSigningSecret: SECRET_MARKERS.slackSigningSecret,
      sessionKeepalive: "17m", composioMcpUrl: "https://composio.example.test/golden-mcp", publicUrl: "https://golden.example.test",
      platformUrl: "http://127.0.0.1:9/golden-platform", appleAppIds: "ABCDE12345.com.example.golden" };
    assert.deepEqual(Object.keys(seededValue), ENV_MAP_PAIRS.map(([key]) => key));
    assert.deepEqual(record.seeded, Object.fromEntries(ENV_MAP_PAIRS.map(([key, name]) => [name, seededValue[key]])));
    assert.deepEqual(record.cleared, Object.fromEntries(ENV_MAP_PAIRS.map(([, name]) => [name, record.boot[name] ?? null])));
    assert.equal(Object.values(record.cleared).filter((value) => value !== null).length, 4, "half the variables had a boot value");
    assert.deepEqual(record.otherChanges, [], "no other settings key reaches the environment");
  });

  // ── 5. Once passkeys are enrolled (last: the enrollment is removed again afterwards) ──────────
  // The password checks of the matrix are the passkey-less gateway's. With a passkey enrolled the
  // shared password can no longer be changed here at all, and a new gateway URL needs a passkey
  // verified in the last five minutes. (The 409 for a password changed DURING a save is pinned
  // with the effects, where the check can be interleaved.)
  test("with passkeys enrolled: the password is refused and a new gateway URL needs a recent passkey", async () => {
    const { setUser } = await import("../src/config/store.js");
    const { ensureUserAdminAccount, saveAdminPasskey } = await import("../src/config/admin-accounts.js");
    const { createAdminSession, invalidateAllSessions } = await import("../src/web/auth.js");
    const { getDb } = await import("../src/db/index.js");
    const userId = "U_GWSET_PASSKEY";
    await setUser(userId, { name: "Gateway settings passkey fixture", isAdmin: true });
    const account = ensureUserAdminAccount(userId) as Json;
    assert.ok(account, "an admin account for the fixture user");
    const realNow = Date.now;
    try {
      // Storage-only credential: the browser suite verifies real WebAuthn signatures.
      const linked = saveAdminPasskey({ accountId: account.id, authVersion: account.authVersion,
        credential: { id: "Z3dzZXQtcGFzc2tleS1maXh0dXJl", publicKey: new Uint8Array([1]), counter: 0, transports: ["internal"] },
        deviceType: "multiDevice", backedUp: true, name: "Gateway settings fixture key", enrollmentDigest: undefined });
      let cookie = "";
      createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, linked);
      assert.ok(cookie.startsWith("cg_session="), "a session for the passkey account");
      const put = async (body: Json, withCookie = false): Promise<{ status: number; body: Json }> => {
        const response = await fetch(`${base}/settings`, { method: "PUT",
          headers: { "content-type": "application/json", ...(withCookie ? { cookie } : {}) }, body: JSON.stringify({ connectSlack: false, ...body }) });
        return { status: response.status, body: await response.json() as Json };
      };
      const refused = async (body: Json, status: number, expected: Json, withCookie = false): Promise<void> => {
        saveSettings(seed);
        const file = readFileSync(settingsFile(), "utf8");
        const answer = await put(body, withCookie);
        assert.equal(answer.status, status, JSON.stringify(body));
        assert.deepEqual(answer.body, expected, JSON.stringify(body));
        assert.equal(readFileSync(settingsFile(), "utf8"), file, "a refused save writes nothing");
      };
      const disabled = { error: "Password login is disabled. Manage individual accounts and passkeys in Admin access." };
      await refused({ adminPassword: "a-new-admin-password", currentAdminPassword: SEED_ADMIN_PASSWORD }, 409, disabled);
      await refused({ clearAdminPassword: true, currentAdminPassword: SEED_ADMIN_PASSWORD }, 409, disabled, true);
      // Refused before the current password is even checked.
      await refused({ adminPassword: "a-new-admin-password", currentAdminPassword: "wrong" }, 409, disabled);
      const reauth = { error: "Verify your passkey before changing the gateway URL.", code: "reauth_required" };
      await refused({ publicUrl: "https://other.example.test" }, 403, reauth);
      await refused({ publicUrl: "", logoColor: "#abcdef" }, 403, reauth);
      // A session verified more than five minutes ago is not recent.
      Date.now = () => realNow() + 6 * 60_000;
      await refused({ publicUrl: "https://other.example.test" }, 403, reauth, true);
      Date.now = realNow;
      // The same URL, however typed, is no change: saved without a session.
      saveSettings(seed);
      const same = await put({ publicUrl: " golden.example.test/ ", logoColor: "#abcdef" });
      assert.equal(same.status, 200, JSON.stringify(same.body.error));
      assert.equal((getSettings() as Json).publicUrl, "https://golden.example.test");
      assert.equal((getSettings() as Json).logoColor, "#abcdef");
      // A recent passkey session may change it.
      saveSettings(seed);
      const changed = await put({ publicUrl: "https://other.example.test" }, true);
      assert.equal(changed.status, 200, JSON.stringify(changed.body.error));
      assert.equal((getSettings() as Json).publicUrl, "https://other.example.test");
    } finally {
      Date.now = realNow;
      invalidateAllSessions();
      getDb().prepare("DELETE FROM admin_accounts WHERE id = ?").run(account.id);
      getDb().prepare("DELETE FROM _meta WHERE key = 'admin_passkeys_enrolled'").run();
      getDb().prepare("DELETE FROM users WHERE user_id = ?").run(userId);
      saveSettings(seed);
    }
  });
}
