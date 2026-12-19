// The gateway-wide settings seed the characterization of GET/PUT /api/settings is built on
// (test/gateway-settings-characterization.test.ts). It lives here, not in the test, so the slices
// that later declare these settings once (a table, a generated listing, declared parsers and
// effects) import the SAME seed and are judged against the same golden.
//
// Every key the PUT handler stores and every key another module writes into settings.json is set
// to a value nobody would type by accident, and every secret carries a unique marker: a listing
// that ever leaks one is caught by a substring search over the whole response.
//
// Dependency-free on purpose (no src/ import): the seed must not change when the code under test
// does.

// A seeded license, so the per-license default model/effort keys exist (engines/license-adapters.js).
export const SEED_LICENSE_ID = "claude-api-0000c0de";
export const SEED_LICENSE_MODEL = "golden-large";

// The admin password is stored as a scrypt hash; the test hashes this plaintext and seeds that.
export const SEED_ADMIN_PASSWORD = "cg-marker-adminPassword-1019";

// settings.json key → the environment variable it feeds (src/config/settings.js ENV_MAP, in order).
export const ENV_MAP_PAIRS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ["slackBotToken", "SLACK_BOT_TOKEN"],
  ["slackAppToken", "SLACK_APP_TOKEN"],
  ["slackSigningSecret", "SLACK_SIGNING_SECRET"],
  ["sessionKeepalive", "SESSION_KEEPALIVE"],
  ["composioMcpUrl", "COMPOSIO_MCP_URL"],
  ["publicUrl", "GATEWAY_PUBLIC_URL"],
  ["platformUrl", "CHANNELGATE_PLATFORM_URL"],
  ["appleAppIds", "GATEWAY_APPLE_APP_IDS"],
] as const);

// One unique marker per secret. The last four characters differ per field, so the golden shows
// which stored value each `…Last4` was computed from.
export const SECRET_MARKERS = Object.freeze({
  slackBotToken: "xoxb-cg-marker-slackBotToken-1001",
  slackAppToken: "xapp-cg-marker-slackAppToken-1002",
  slackSigningSecret: "cg-marker-slackSigningSecret-1003",
  slackAdminUserToken: "xoxp-cg-marker-slackAdminUserToken-1004",
  perplexitySessionToken: "cg-marker-perplexitySessionToken-1005",
  geminiApiKey: "cg-marker-geminiApiKey-1006",
  apnsPrivateKey: "cg-marker-apnsPrivateKey-1007",
  teamsAppPassword: "cg-marker-teamsAppPassword-1008",
  composioSdkApiKey: "cg-marker-composioSdkApiKey-1009",
  skillsGithubToken: "cg-marker-skillsGithubToken-1010",
  skillsPublishGithubToken: "cg-marker-skillsPublishGithubToken-1011",
  skillsWebhookSecret: "cg-marker-skillsWebhookSecret-1012",
  containerClaudeOauthToken: "cg-marker-containerClaudeOauthToken-1013",
  qwenApiKey: "cg-marker-qwenApiKey-1014",
  qwenEuApiKey: "cg-marker-qwenEuApiKey-1015",
  apiKey: "cg-marker-apiKey-1016",
  licenseKey: "cg-marker-licenseKey-1017",
  // Inside a service-account JSON (the private key member) and a license record / org secret.
  googleChatServiceAccountJson: "cg-marker-googleChatServiceAccountJson-1020",
  driveSyncKeyJson: "cg-marker-driveSyncKeyJson-1021",
  engineLicenseApiKey: "cg-marker-engineLicenseApiKey-1022",
  orgEnvValue: "cg-marker-orgEnvValue-1023",
});

// A service-account key file's shape (the members the gateway reads), with a marker for a key.
export function serviceAccountJson(email: string, marker: string): string {
  return JSON.stringify({
    type: "service_account",
    project_id: "golden-project",
    private_key_id: "0123456789abcdef",
    private_key: `-----BEGIN PRIVATE KEY-----\n${marker}\n-----END PRIVATE KEY-----\n`,
    client_email: email,
    client_id: "123456789012345678901",
    token_uri: "https://oauth2.googleapis.com/token",
  });
}

export const SEED_CHAT_SA_EMAIL = "golden-chat@golden-project.iam.gserviceaccount.com";
export const SEED_DRIVE_SA_EMAIL = "golden-drive@golden-project.iam.gserviceaccount.com";

// Keys no form field writes: the modules that own them do (engine-licenses, scoped-env,
// user-auto-approval, admin-auth, the pids-limit upgrade). The last three are written by
// saveSettings itself on every save that warrants it, so the seed does not set them.
export const SAVE_WRITTEN_KEYS = Object.freeze(["adminPasswordSlackVersion", "teamsMentionReactionsUpdatedAt", "settingsRev"]);
export const INTERNAL_KEYS = Object.freeze([
  "engineLicenses", "licenseNames", "removedLicenses", "orgEnv",
  "userAutoApprovalEnabled", "userAutoApprovalDomains", "adminPasswordSlackEnabled",
  "adminPasswordSlackVersion", "teamsMentionReactionsUpdatedAt", "containerPidsLimitRev",
  "settingsRev",
]);

// Retired keys a stored file may still hold: the pre-rename failover switch (read only when
// engineFallback was never written) and the progress view (the getter is a constant now).
export const LEGACY_KEYS = Object.freeze(["codexFallback", "progressView"]);

// The seed, minus the admin password hash (async) and the additional-roots path (the scratch
// root): gatewaySettingsSeed() adds both.
const BASE_SEED = Object.freeze({
  // ── Slack ──
  slackBotToken: SECRET_MARKERS.slackBotToken,
  slackAppToken: SECRET_MARKERS.slackAppToken,
  slackSigningSecret: SECRET_MARKERS.slackSigningSecret,
  slackAdminUserToken: SECRET_MARKERS.slackAdminUserToken,
  sessionKeepalive: "17m",
  mentionReactions: ["eyes", "golden_ticket"],
  trustedBotApps: ["AGOLDEN01", "BGOLDEN02"],
  // ── Research, calls ──
  perplexityResearchEnabled: true,
  perplexitySessionToken: SECRET_MARKERS.perplexitySessionToken,
  iosCallsEnabled: true,
  apnsTeamId: "GOLDTEAM01",
  apnsKeyId: "GOLDKEY001",
  apnsBundleId: "com.example.golden",
  apnsPrivateKey: SECRET_MARKERS.apnsPrivateKey,
  voiceCallsEnabled: true,
  geminiApiKey: SECRET_MARKERS.geminiApiKey,
  voiceCallModel: "gemini-3.8-live",
  voiceCallVoice: "Puck",
  voiceDefaultProvider: "chatgpt",
  voiceChatgptEnabled: true,
  voiceChatgptLogin: "codex",
  voiceChatgptModel: "gpt-live-1-codex",
  voiceChatgptAllowanceMinutes: 321,
  // ── Google Chat ──
  googleChatServiceAccountJson: serviceAccountJson(SEED_CHAT_SA_EMAIL, SECRET_MARKERS.googleChatServiceAccountJson),
  googleChatConnection: "pubsub",
  googleChatSubscription: "projects/golden-project/subscriptions/golden-sub",
  googleChatReactionTopic: "projects/golden-project/topics/golden-topic",
  googleChatTextTriggers: "@golden, #golden",
  googleChatAppServiceAccount: "service-123456@gcp-sa-gsuiteaddons.iam.gserviceaccount.com",
  googleChatCodeSpaces: true,
  googleChatProjectNumber: "123456789",
  googleChatBotUserId: "users/987654321",
  googleChatMentionReactions: ["⭐"],
  // ── Microsoft Teams ──
  teamsAppId: "00000000-gold-0000-0000-000000000001",
  teamsAppPassword: SECRET_MARKERS.teamsAppPassword,
  teamsTenantId: "golden-tenant",
  teamsAllMessageEvents: true,
  teamsMeetingTranscripts: {
    enabled: true,
    organizers: ["00000000-0000-0000-0000-00000000abcd"],
    destination: "",
    subjectFilter: "Golden sync",
    prompt: "Golden summary instruction.",
    maxChars: 12345,
  },
  teamsFilesEnabled: true,
  teamsFileDriveIds: ["b!golden-drive-1", "b!golden-drive-2"],
  teamsMentionReactions: ["laugh", "surprised"],
  // ── Composio, appearance, URLs ──
  composioMode: "sdk",
  composioSdkApiKey: SECRET_MARKERS.composioSdkApiKey,
  composioSdkPolicy: { multiAccount: false, maxAccountsPerToolkit: 3, allowedApps: ["github", "gmail"] },
  composioMcpUrl: "https://composio.example.test/golden-mcp",
  logoColor: "#123abc",
  publicUrl: "https://golden.example.test",
  appleAppIds: "ABCDE12345.com.example.golden",
  trustProxy: "cloudflare",
  approvalLinks: "always",
  aiTestingUsers: ["UGOLDEN01", "WGOLDEN02"],
  errorDiagnosisChannel: "golden-diagnosis",
  defaultChannelAccess: "admins",
  // ── Skills ──
  skillsGithubToken: SECRET_MARKERS.skillsGithubToken,
  skillsSyncIntervalMinutes: 47,
  skillsContextWarnTokens: 7777,
  skillsPublishRepo: "golden-org/golden-skills",
  skillsPublishBranch: "golden-branch",
  skillsPublishSubpath: "golden/path",
  skillsPublishMode: "off",
  skillsPublishGithubToken: SECRET_MARKERS.skillsPublishGithubToken,
  skillsWebhookSecret: SECRET_MARKERS.skillsWebhookSecret,
  accessGrants: { skills: ["golden-org-skill"], allowedMcps: [] },
  // ── Engines ──
  engine: "codex",
  enginePool: "",
  engineEnabled: { claude: true, codex: true, "codex-channel": true, "codex-eu": false, "claude-bedrock": false, qwen: false, "qwen-eu": false, [SEED_LICENSE_ID]: true },
  modelShortcuts: { golden: { engine: "claude", model: "claude-sonnet-5-5" } },
  defaultClaudeModel: "claude-opus-5-5",
  defaultClaudeEffort: "high",
  defaultCodexModel: "gpt-6.2-sol",
  defaultCodexEffort: "max",
  defaultCodexEuModel: "gpt-6.3-astra",
  defaultCodexEuEffort: "medium",
  defaultBedrockModel: "sonnet",
  defaultBedrockEffort: "low",
  defaultQwenModel: "qwen3.8-flash",
  defaultQwenEffort: "xhigh",
  defaultQwenEuModel: "qwen3.7-max",
  defaultQwenEuEffort: "medium",
  [`licenseDefaultModel:${SEED_LICENSE_ID}`]: SEED_LICENSE_MODEL,
  [`licenseDefaultEffort:${SEED_LICENSE_ID}`]: "low",
  qwenApiKey: SECRET_MARKERS.qwenApiKey,
  qwenBaseUrl: "https://golden-qwen.example.test/apps/anthropic",
  qwenEuApiKey: SECRET_MARKERS.qwenEuApiKey,
  qwenEuBaseUrl: "https://golden-qwen-eu.example.test/apps/anthropic",
  engineFallback: false,
  engineFallbackMode: "ask",
  showMessageCost: false,
  whisperEnabled: false,
  maxConcurrentRuns: 13,
  reservedInteractiveRuns: 4,
  // ── Container runtime ──
  containerCli: "podman",
  containerImage: "golden/runtime:9",
  containerIdleMinutes: 29,
  containerMaxRunning: 11,
  containerPidsLimit: 3333,
  containerMemory: "3g",
  containerCpus: "1.5",
  containerFullAccessHome: true,
  privateMcpHosts: ["10.20.30.40:8443"],
  containerEgressMode: "bridge",
  containerEgressSecretsStrict: false,
  containerClaudeOauthToken: SECRET_MARKERS.containerClaudeOauthToken,
  // ── Agent and memory ──
  agentsFile: false,
  agentsInstructions: "Golden organization instructions.",
  agentMemory: false,
  memoryReviewEvery: 9,
  memoryReviewModel: "golden-review-model",
  memoryReviewCodexModel: "gpt-6.1-terra",
  memoryReviewAgyModel: "gemini-3.8-flash-medium",
  memoryReviewNotify: false,
  emailAccountsEnabled: true,
  publicFileLinksEnabled: true,
  // ── Drive sync ──
  driveSyncEnabled: true,
  driveSyncKeyFile: "/golden/drive-key.json",
  driveSyncKeyJson: serviceAccountJson(SEED_DRIVE_SA_EMAIL, SECRET_MARKERS.driveSyncKeyJson),
  driveSyncSubject: "golden-user@example.test",
  driveSyncRclonePath: "/golden/bin/rclone",
  driveSyncIntervalMinutes: 41,
  driveSyncConflict: "path2",
  // ── Usage pricing ──
  codexRatePer1MTokens: 3.25,
  codexModelRates: { "gpt-6.2-sol": { input: 1.11, cachedInput: 0.22, output: 3.33 } },
  claudeModelRates: { "claude-golden-9": { input: 1, cacheWrite5m: 2, cacheWrite1h: 3, cacheRead: 4, output: 5 } },
  assumedModels: { codex: "gpt-6.1-terra", golden: "golden-assumed" },
  // ── Templates ──
  dmTemplates: {
    user: { skills: [], skillTemplate: "", allowedMcps: [], model: "", effort: "low", adminMode: false, allowBash: true, allowNetwork: false, autoMode: true, cleanMode: false, engine: "codex" },
    admin: { skills: [], skillTemplate: "", allowedMcps: [], model: "", effort: "", adminMode: true, allowBash: true, allowNetwork: true, autoMode: false, cleanMode: true, engine: "claude" },
  },
  channelTemplate: { skills: [], skillTemplate: "", allowedMcps: [], model: "", effort: "medium", adminMode: false, allowBash: false, allowNetwork: true, autoMode: true, cleanMode: false, engine: "codex" },
  // ── Automation ──
  contextWindow: 123456,
  scheduleMinIntervalMinutes: 7,
  scheduleMaxPerChannel: 19,
  noResponseReminderHours: 5,
  defaultNudges: false,
  followupRemindersEnabled: true,
  followupDigestHours: [8, 13, 17],
  followupTimeZone: "Europe/Bucharest",
  followupDoneReactions: ["golden_done", "white_check_mark"],
  // ── Admin credentials, license ──
  apiKey: SECRET_MARKERS.apiKey,
  licenseKey: SECRET_MARKERS.licenseKey,
  // Loopback, so an accidental license verification is a fast local failure, never a request out.
  platformUrl: "http://127.0.0.1:9/golden-platform",
  // ── Written by other modules ──
  engineLicenses: [{
    id: SEED_LICENSE_ID, kind: "claude-api", label: "Golden server", type: "api", createdAt: "2026-12-01T00:00:00.000Z",
    baseUrl: "https://llm.golden.example.test/v1", apiKey: SECRET_MARKERS.engineLicenseApiKey, authScheme: "bearer", models: [SEED_LICENSE_MODEL],
  }],
  licenseNames: { codex: "Golden ChatGPT" },
  removedLicenses: [],
  orgEnv: { GOLDEN_ORG_TOKEN: { provider: "local", value: SECRET_MARKERS.orgEnvValue, setBy: "admin UI", setAt: 1764547200000 } },
  userAutoApprovalEnabled: true,
  userAutoApprovalDomains: ["golden.example.test"],
  adminPasswordSlackEnabled: false,
  containerPidsLimitRev: 2,
  // Legacy keys a getter still reads (codexFallback loses to engineFallback) or ignores.
  codexFallback: true,
  progressView: "timeline",
});

export type GatewaySettingsSeed = Record<string, unknown>;

// The full seed: BASE_SEED plus the admin password hash and the additional allowed root (a real
// directory: fsRoots is read back only when each entry still exists).
export function gatewaySettingsSeed({ adminPasswordHash, fsRoot }: { adminPasswordHash: string; fsRoot: string }): GatewaySettingsSeed {
  return { ...structuredClone(BASE_SEED) as GatewaySettingsSeed, adminPassword: adminPasswordHash, fsRoots: [fsRoot] };
}
