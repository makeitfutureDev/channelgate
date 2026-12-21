// The gateway-wide settings table — one declaration per key of ~/.channelgate/config/settings.json:
// what shape its value has, where it starts, which environment variable it feeds or falls back to,
// whether it is a secret and of which kind, who writes it, who may change it, from when a change
// counts, and which admin screen shows it.
//
// The file stays one JSON object read wholesale by ./settings.js, and each getter there keeps its
// own normalisation: nobody reads a value through this table. What it replaces so far is the
// hand-written environment map (`ENV_MAP` in ./settings.js, derived from `env` below), the
// listing (`listing`) and the plain part of the settings form's validation (`write`, applied by
// src/web/settings-write.ts), and what a save does afterwards (`effects`, run by
// src/web/settings-write.ts for the keys a save actually changed). test/gateway-settings-table.test.ts proves the table against the
// code: every key the settings form or another writer stores, and every key the code reads through
// getSettings(), is declared, the secrets match the
// reveal allowlist (src/web/secrets.js), the Enterprise features match saveSettings, and each key
// family matches the live engine and provider tables.
//
// This module imports nothing, so ./settings.js, the web layer and the admin pages under ui/ can
// all read it without closing a cycle (as ./channel-settings.ts does for a conversation's record).

export const GEMINI_TRANSCRIPTION_MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-helium"] as const;

/** The shape of a stored value. Describes; validates nothing. */
export type GatewaySettingType = "string" | "boolean" | "integer" | "number" | "list" | "record" | "mixed";

/**
 * A secret, by how it may leave the process:
 *   revealable — listings carry `has…`/`…Last4` only; an admin fetches the value one at a time from
 *                POST /api/secrets/reveal. Must equal src/web/secrets.js READERS.settings, which
 *                stays hand-written on purpose (declaring it here never makes a value revealable);
 *   write-only — listings carry presence (and `…Last4` where they do today); no reveal path at all;
 *   hash       — stored as a one-way hash (the admin password): nothing to reveal.
 */
export type GatewaySecretKind = "revealable" | "write-only" | "hash";

/**
 * Who writes the key into settings.json:
 *   form                   — PUT /api/settings (src/web/routes/settings.js);
 *   internal               — saveSettings itself, or a stamp no person edits;
 *   legacy                 — nobody any more: an older release wrote it, a getter may still read it;
 *   server-boot            — src/server.js and the boot-time helpers it calls in ./settings.js;
 *   operator               — the operator, by editing settings.json by hand (no screen, no API);
 *   installer              — the install scripts, before the first boot (./harden.js
 *                            INSTALLER_SETTINGS_KEYS);
 *   the owning module      — the module that holds the key's rules.
 */
export type GatewaySettingWriter =
  | "form" | "internal" | "legacy" | "server-boot" | "operator" | "installer"
  | "admin-auth" | "channel-codex-migration" | "default-license" | "ee-license" | "engine-licenses"
  | "scoped-env" | "skills" | "user-auto-approval";

/** `admin-recent-auth`: an admin whose sign-in was verified again just now (passkey or password). */
export type GatewaySettingAuthority = "admin" | "admin-recent-auth";

/**
 * From when a saved change counts:
 *   live      — the next read (a request, an event, a timer tick, a new conversation or call);
 *   next-turn — the next turn, background job or review that starts;
 *   reconnect — the next (re)connection of the chat system it configures;
 *   container — the next time a channel container is created (a changed value recreates it);
 *   restart   — only after the daemon restarts (each such entry says why).
 */
export type GatewaySettingApplies = "live" | "next-turn" | "reconnect" | "container" | "restart";

/**
 * The chat system whose connection a `reconnect` key configures (the platform id of
 * src/platforms/adapters.js). Declared on exactly the `reconnect` keys: a settings save that
 * changes one may reconnect that chat system (PUT /api/settings, settings-write.ts
 * `connectionSettingsChanged`), and a save that changes none of them leaves its connection alone.
 */
export type GatewaySettingTransport = "slack" | "googlechat" | "msteams";

/**
 * What a save does after it is stored, for a key whose stored value it changed. The functions are
 * a closed map in src/web/settings-write.ts (SETTINGS_EFFECTS), run once each, in this order
 * (the Slack reconnect, governed by the request and the stored tokens, runs between
 * `license-key` and `workspace-skills`):
 *   env              — the environment the key feeds is rewritten (config/settings.js applySettingsToEnv);
 *                      every key with an `env` lists it, and no other key does;
 *   default-license  — a new gateway default moves the threads that follow it (gateway/default-license.ts);
 *   run-slots        — the run slots are resized (gateway/run.js refreshRunSlots);
 *   sessions         — every admin session is signed out (web/auth.js invalidateAllSessions);
 *   license-key      — the product license is verified again under the new key (ee/license.js);
 *   workspace-skills — the organization's skills are synchronized into the work folders.
 */
export const GATEWAY_SETTING_EFFECTS = Object.freeze(["env", "default-license", "run-slots", "sessions", "license-key", "workspace-skills"] as const);
export type GatewaySettingEffect = (typeof GATEWAY_SETTING_EFFECTS)[number];

/**
 * Where an admin edits it: a section of the Settings page (ui/admin-pages/settings.ts
 * SECTION_ORDER), another admin page (`page:<page>`, ui/admin-pages/<page>.ts), or `internal`
 * when no admin screen shows it (a stamp, a retired key, or a value only the API still accepts).
 */
export type GatewaySettingSection =
  | "connection" | "messaging" | "calls" | "integrations" | "appearance" | "agent" | "engine-licenses"
  | "automation" | "access" | "admin-access" | "license" | "system"
  | `page:${string}` | "internal";

/**
 * How GET /api/settings lists the key (./settings.js settingsForApi), its value read through the
 * key's getter (./settings.js GATEWAY_SETTING_READERS):
 *   { path }        — the value at this dotted path. Unset on a plain key: `{ path: name }`;
 *   { has, last4? } — a secret: `has` is whether a value exists, `last4` its last four characters,
 *                     and the value itself never leaves. Unset on a secret: `has<Name>` and
 *                     `<name>Last4` at the top level, so a new secret is masked by default;
 *   "omitted"       — not listed: a stamp, a key another page lists, or a family (its keys are
 *                     listed by the hand-written derived part: the per-engine defaults, the
 *                     provider cards). A family is always omitted.
 * A secret is listed as has/last4 only: this module refuses a secret with a `path` when it loads.
 */
export type GatewaySettingListing = { path: string } | { has: string; last4?: string } | "omitted";

/** What a body value the rule does not admit gets: a 400 naming the key, or left out of the save. */
export type GatewaySettingRefusal = "refuse" | "ignore";

interface GatewaySettingWriteRule {
  /** A value of the wrong type (for `number`, one that is not a finite number once read as one). */
  wrongType: GatewaySettingRefusal;
  /** A value of the right type outside the rule (range, choice, pattern, length); `wrongType` when unset. */
  invalid?: GatewaySettingRefusal;
  /** The 400 text, word for word; unset, each kind words its own (src/web/settings-write.ts). */
  message?: string;
}

/**
 * How PUT /api/settings reads the key from a request body: a data-only parser declaration that
 * src/web/settings-write.ts planPlainWrite applies, or `custom` when the key's rule needs code
 * (runtime state, another module's validator, a security decision) and stays written out in the
 * handler (src/web/routes/settings.js). Only a key the settings form writes has one, and a key
 * absent from the body (an own property) is never read.
 *   boolean — `true` or `false`;
 *   integer — a JSON integer from `min` to `max`, never coerced;
 *   number  — the value read as a number (Number(), so "12" and null count), then: `blank: "skip"`
 *             leaves "" out, `min` / `above` / `max` bound it (`above` is exclusive), `floor` rounds
 *             it down and `cap` stores a larger one as the cap;
 *   choice  — one of `values`, exactly;
 *   string  — text, `trim`med and `lowercase`d when declared; `empty: "store"` stores an empty
 *             value without the `pattern`; otherwise the value must fit `maxLength` and `pattern`;
 *   list    — an array of strings, each `trim`med and matched against `pattern`, deduplicated with
 *             `unique`, at most `max` long; with `split`, any other value is read as text split at
 *             commas and whitespace, every item is read as text and empty items are dropped;
 *   secret  — a secret's write-only box (GatewaySecretWrite). Only a secret declares it, and a
 *             family of secrets may: the handler names which of the family's keys a save may write.
 */
export type GatewaySettingWrite =
  | (GatewaySettingWriteRule & { kind: "boolean" })
  | (GatewaySettingWriteRule & { kind: "integer"; min: number; max: number })
  | (GatewaySettingWriteRule & { kind: "number"; min?: number; above?: number; max?: number; floor?: boolean; cap?: number; blank?: "skip" })
  | (GatewaySettingWriteRule & { kind: "choice"; values: readonly string[] })
  | (GatewaySettingWriteRule & { kind: "string"; trim?: boolean; lowercase?: boolean; empty?: "store"; maxLength?: number; pattern?: RegExp })
  | (GatewaySettingWriteRule & { kind: "list"; of: "string"; split?: boolean; trim?: boolean; pattern?: RegExp; unique?: boolean; max?: number })
  | GatewaySecretWrite
  | { kind: "custom" };

/**
 * The shape checks a secret's box may name: a closed set, each implemented once in
 * src/web/settings-write.ts (secretShapeChecks), which also words its refusal.
 *   slack-user-token       — a Slack user token (xoxp-…);
 *   gemini-key             — a Gemini API key (config/settings.js isGeminiApiKey);
 *   perplexity-session     — a Perplexity session cookie value (isPerplexitySessionToken);
 *   apns-p8                — an APNs P-256 .p8 signing key (gateway/voice/apns.ts parsePushKey);
 *   service-account-json   — a Google service-account key for Drive sync (gateway/drivesync.js
 *                            isServiceAccountJson, judged on the text as sent);
 *   google-service-account — a Google service-account key for Google Chat (the Chat transport's
 *                            parseServiceAccount, whose words are the refusal).
 */
export const GATEWAY_SECRET_SHAPES = Object.freeze(["slack-user-token", "gemini-key", "perplexity-session", "apns-p8", "service-account-json", "google-service-account"] as const);
export type GatewaySecretShape = (typeof GATEWAY_SECRET_SHAPES)[number];

/**
 * A secret's write-only box, the one rule every such key follows (src/web/settings-write.ts):
 * a typed value is stored (`trim`med when declared) once its `shape`, if any, accepts it; an empty
 * box keeps the stored value (`empty: "keep"`) or stores "" (`empty: "store"`); with `clear`,
 * `clear<Name>: true` stores "" whatever else was sent. The value never comes back: listings carry
 * presence and last four only (GatewaySettingListing).
 *   wrongType       — a value that is not text: left out, or a 400 (`typeMessage`, else
 *                     "<key> must be a string");
 *   emptyBeforeTrim — "keep" judges the box as sent: only "" keeps the value, spaces store "" (or
 *                     meet the shape);
 *   shape           — the check a typed value must pass; refused with the check's own words, or
 *                     `message` (where `{reason}` stands for them);
 *   clear           — `true`: the flag counts when it is exactly `true`; `"strict"`: a flag that is
 *                     not a boolean is a 400 ("clear<Name> must be a boolean").
 */
export interface GatewaySecretWrite {
  kind: "secret";
  wrongType: GatewaySettingRefusal;
  typeMessage?: string;
  trim?: boolean;
  empty: "keep" | "store";
  emptyBeforeTrim?: boolean;
  shape?: GatewaySecretShape;
  message?: string;
  clear?: true | "strict";
}

/** A declaration that stands for every key of one shape. */
export interface GatewaySettingFamily {
  /** Keys made of this text followed by an engine license id. */
  prefix?: string;
  /** Keys matching this pattern exactly. */
  pattern?: RegExp;
}

export interface GatewaySettingField {
  /** The key; for a family, a readable placeholder (the keys are matched by `family`). */
  name: string;
  family?: GatewaySettingFamily;
  type: GatewaySettingType;
  /** The value an unset key reads as, where its getter states it literally. */
  default?: unknown;
  /** The environment variable the value is copied into (applySettingsToEnv); unset restores the boot value. */
  env?: string;
  /** The environment variable read when the key is unset. */
  envFallback?: string;
  secret?: GatewaySecretKind;
  /** The key's owner. */
  writer: GatewaySettingWriter;
  /** Other modules that also store it (a move, a migration, a removal). */
  alsoWrittenBy?: readonly GatewaySettingWriter[];
  authority: GatewaySettingAuthority;
  /** The Enterprise feature saveSettings requires for a new value. Declaration only: saveSettings enforces it. */
  entitlement?: string;
  applies: GatewaySettingApplies;
  /** The chat system a `reconnect` key configures; set on those keys and no other. */
  transport?: GatewaySettingTransport;
  /** What a save that changes the stored value does next (GATEWAY_SETTING_EFFECTS). */
  effects?: readonly GatewaySettingEffect[];
  section: GatewaySettingSection;
  /** How GET /api/settings lists it; see GatewaySettingListing for the default. */
  listing?: GatewaySettingListing;
  /** How PUT /api/settings reads it: every key the form writes declares one, no other key does. */
  write?: GatewaySettingWrite;
}

// The argv-bound container values (`--memory 2g`, `--cpus 1.5`, the image ref) are validated at
// the admin boundary (src/web/routes/settings.js) against these, so a pasted value can never carry
// a flag, a space or a shell metacharacter into the run command. Re-exported by ./settings.js.
export const CONTAINER_IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,200}$/;
export const CONTAINER_MEMORY_RE = /^[0-9]+(\.[0-9]+)?[bkmgBKMG]?$/;
export const CONTAINER_CPUS_RE = /^[0-9]+(\.[0-9]+)?$/;
// Opt-in recipients of supplemental Slack button links. Missing/invalid legacy values fail closed.
export const AI_TESTING_USER_ID_RE = /^[UW][A-Z0-9]+$/;

type Field = GatewaySettingField;
const admin = "admin" as const;

// Write declarations several keys share (GatewaySettingWrite).
const custom = Object.freeze({ kind: "custom" } as const);
// A switch whose non-boolean is left out, or answered 400 ("<key> must be a boolean").
const flag = Object.freeze({ kind: "boolean", wrongType: "ignore" } as const);
const strictFlag = Object.freeze({ kind: "boolean", wrongType: "refuse" } as const);
// Free text, stored trimmed; another type is left out.
const text = Object.freeze({ kind: "string", trim: true, wrongType: "ignore" } as const);
// A write-only secret's box: a value is stored trimmed, an empty box keeps the stored one, and
// `clear<Name>: true` removes it.
const secretBox = Object.freeze({ kind: "secret", trim: true, empty: "keep", clear: true, wrongType: "ignore" } as const);
// The older token boxes keep the stored value only when nothing at all was typed.
const sentToken = Object.freeze({ kind: "secret", trim: true, empty: "keep", emptyBeforeTrim: true, wrongType: "ignore" } as const);
// An optional identifier: stored trimmed, empty clears it, a malformed one is answered 400.
const optionalId = Object.freeze({ kind: "string", trim: true, empty: "store", wrongType: "ignore", invalid: "refuse" } as const);
// A model alias or id that rides argv as one token ("" returns to the harness's own default).
const reviewModel = Object.freeze({ kind: "string", trim: true, pattern: /^[A-Za-z0-9._:-]{0,80}$/, wrongType: "ignore" } as const);

// Order is free except for the eight `env` entries, which keep the historical ENV_MAP order
// (applySettingsToEnv walks them in table order).
export const GATEWAY_SETTINGS_FIELDS: readonly Readonly<Field>[] = Object.freeze(([
  // ── Slack connection ──
  { name: "slackBotToken", type: "string", env: "SLACK_BOT_TOKEN", secret: "revealable", writer: "form", write: sentToken, authority: admin, applies: "reconnect", transport: "slack", effects: ["env"], section: "connection", listing: { has: "tokens.hasBotToken", last4: "tokens.botTokenLast4" } },
  { name: "slackAppToken", type: "string", env: "SLACK_APP_TOKEN", secret: "revealable", writer: "form", write: sentToken, authority: admin, applies: "reconnect", transport: "slack", effects: ["env"], section: "connection", listing: { has: "tokens.hasAppToken", last4: "tokens.appTokenLast4" } },
  { name: "slackSigningSecret", type: "string", env: "SLACK_SIGNING_SECRET", secret: "revealable", writer: "form", write: sentToken, authority: admin, applies: "reconnect", transport: "slack", effects: ["env"], section: "connection", listing: { has: "tokens.hasSigningSecret" } },
  // Read on each /delete, never handed to a run.
  { name: "slackAdminUserToken", type: "string", secret: "revealable", writer: "form", write: { ...sentToken, clear: true, shape: "slack-user-token" }, authority: admin, applies: "live", section: "connection", listing: { has: "tokens.hasAdminUserToken", last4: "tokens.adminUserTokenLast4" } },

  // ── Agent defaults ──
  // How long a warm session stays idle; read when one goes idle (gateway/run-attempts/classify.ts keepAliveMs).
  { name: "sessionKeepalive", type: "string", default: "10m", env: "SESSION_KEEPALIVE", writer: "form", write: text, authority: admin, applies: "next-turn", effects: ["env"], section: "agent" },
  { name: "contextWindow", type: "number", default: 200_000, writer: "form", write: { kind: "number", above: 0, wrongType: "ignore" }, authority: admin, applies: "next-turn", section: "agent" },
  { name: "engine", type: "string", default: "claude", writer: "form", write: custom, alsoWrittenBy: ["default-license", "engine-licenses"], authority: admin, applies: "next-turn", effects: ["default-license"], section: "agent" },
  { name: "enginePool", type: "mixed", writer: "form", write: custom, alsoWrittenBy: ["default-license", "engine-licenses"], authority: admin, applies: "next-turn", section: "agent" },
  { name: "engineEnabled", type: "record", writer: "form", write: custom, alsoWrittenBy: ["engine-licenses", "channel-codex-migration"], authority: admin, applies: "next-turn", section: "agent" },
  { name: "modelShortcuts", type: "record", writer: "form", write: custom, authority: admin, applies: "next-turn", section: "agent" },
  // The gateway default model and effort of each shipped engine (the adapters' defaultModelKey /
  // defaultEffortKey: engines/adapters.js, engines/qwen.js). A license an admin adds has its own
  // pair under the `licenseDefault…:` families below.
  { name: "default<Engine>Model", family: { pattern: /^default(?:Claude|Codex|CodexEu|Bedrock|Qwen|QwenEu|Agy)Model$/ }, type: "string", writer: "form", write: custom, alsoWrittenBy: ["engine-licenses"], authority: admin, applies: "next-turn", section: "agent" },
  { name: "default<Engine>Effort", family: { pattern: /^default(?:Claude|Codex|CodexEu|Bedrock|Qwen|QwenEu|Agy)Effort$/ }, type: "string", writer: "form", write: custom, alsoWrittenBy: ["engine-licenses"], authority: admin, applies: "next-turn", section: "agent" },
  { name: "engineFallback", type: "boolean", default: true, writer: "form", write: custom, authority: admin, applies: "next-turn", section: "agent" },
  { name: "engineFallbackMode", type: "string", default: "auto", writer: "form", write: custom, authority: admin, applies: "next-turn", section: "agent" },
  // The pre-rename failover switch: read only while engineFallback was never written.
  { name: "codexFallback", type: "boolean", writer: "legacy", authority: admin, applies: "next-turn", section: "internal", listing: "omitted" },
  // Run slots are resized at once after a save (gateway/run.js refreshRunSlots).
  { name: "maxConcurrentRuns", type: "integer", default: 8, envFallback: "MAX_CONCURRENT_RUNS", writer: "form", write: { kind: "integer", min: 1, max: 500, wrongType: "refuse" }, authority: admin, applies: "live", effects: ["run-slots"], section: "agent" },
  { name: "reservedInteractiveRuns", type: "integer", default: 2, envFallback: "RESERVED_INTERACTIVE_RUNS", writer: "form", write: { kind: "integer", min: 0, max: 499, wrongType: "refuse" }, authority: admin, applies: "live", effects: ["run-slots"], section: "agent" },
  { name: "agentsFile", type: "boolean", default: true, writer: "form", write: flag, authority: admin, applies: "next-turn", section: "agent" },
  { name: "agentsInstructions", type: "string", default: "", writer: "form", write: { kind: "string", wrongType: "ignore" }, authority: admin, entitlement: "organizationInstructions", applies: "next-turn", section: "agent" },
  { name: "agentMemory", type: "boolean", default: true, writer: "form", write: flag, authority: admin, applies: "next-turn", section: "agent" },
  { name: "memoryReviewEvery", type: "integer", default: 5, writer: "form", write: { kind: "number", min: 0, floor: true, wrongType: "ignore" }, authority: admin, applies: "next-turn", section: "agent" },
  { name: "memoryReviewModel", type: "string", writer: "form", write: reviewModel, authority: admin, applies: "next-turn", section: "agent" },
  { name: "memoryReviewCodexModel", type: "string", writer: "form", write: reviewModel, authority: admin, applies: "next-turn", section: "agent" },
  // Antigravity's review model (engines/utility-turn.ts AGY_UTILITY_TURN: its default and key).
  { name: "memoryReviewAgyModel", type: "string", writer: "form", write: reviewModel, authority: admin, applies: "next-turn", section: "agent" },
  { name: "memoryReviewNotify", type: "boolean", default: true, writer: "form", write: flag, authority: admin, applies: "next-turn", section: "agent" },

  // ── Integrations ──
  { name: "googleWorkspaceOAuthClientId", type: "string", default: "", writer: "form", write: text, authority: admin, applies: "live", section: "integrations" },
  { name: "googleWorkspaceOAuthClientSecret", type: "string", secret: "write-only", writer: "form", write: secretBox, authority: admin, applies: "live", section: "integrations", listing: { has: "hasGoogleWorkspaceOAuthClientSecret" } },
  { name: "composioMcpUrl", type: "string", default: "https://connect.composio.dev/mcp", env: "COMPOSIO_MCP_URL", writer: "form", write: text, authority: admin, applies: "next-turn", effects: ["env"], section: "integrations" },
  { name: "composioMode", type: "string", default: "personal", writer: "form", write: { kind: "choice", values: ["personal", "sdk"], wrongType: "ignore" }, authority: admin, applies: "next-turn", section: "integrations" },
  { name: "composioSdkApiKey", type: "string", secret: "revealable", writer: "form", write: secretBox, authority: admin, applies: "next-turn", section: "integrations" },
  { name: "composioSdkPolicy", type: "record", writer: "form", write: custom, authority: admin, applies: "next-turn", section: "integrations" },
  { name: "perplexityResearchEnabled", type: "boolean", default: false, writer: "form", write: strictFlag, authority: admin, applies: "next-turn", section: "integrations", listing: { path: "perplexityResearch.enabled" } },
  // A subscription session cookie: listed as presence only, never revealable.
  { name: "perplexitySessionToken", type: "string", secret: "write-only", writer: "form", write: { kind: "secret", empty: "keep", shape: "perplexity-session", clear: "strict", wrongType: "refuse" }, authority: admin, applies: "next-turn", section: "integrations", listing: { has: "perplexityResearch.hasSessionToken" } },
  { name: "emailAccountsEnabled", type: "boolean", default: false, writer: "form", write: flag, authority: admin, applies: "live", section: "integrations" },
  { name: "publicFileLinksEnabled", type: "boolean", default: false, writer: "form", write: flag, authority: admin, applies: "live", section: "integrations" },
  // Google Drive sync: every sweep re-reads them, the interval included (gateway/drivesync.js).
  { name: "driveSyncEnabled", type: "boolean", default: false, writer: "form", write: flag, authority: admin, entitlement: "driveSync", applies: "live", section: "integrations" },
  { name: "driveSyncKeyFile", type: "string", default: "", writer: "form", write: text, authority: admin, entitlement: "driveSync", applies: "live", section: "integrations" },
  { name: "driveSyncKeyJson", type: "string", secret: "revealable", writer: "form", write: { ...secretBox, shape: "service-account-json", message: "Drive service-account key: {reason}" }, authority: admin, entitlement: "driveSync", applies: "live", section: "integrations", listing: { has: "hasDriveSyncKeyJson" } },
  { name: "driveSyncSubject", type: "string", default: "", writer: "form", write: text, authority: admin, entitlement: "driveSync", applies: "live", section: "integrations" },
  { name: "driveSyncRclonePath", type: "string", default: "rclone", writer: "form", write: text, authority: admin, entitlement: "driveSync", applies: "live", section: "integrations" },
  { name: "driveSyncIntervalMinutes", type: "integer", default: 15, writer: "form", write: { kind: "number", min: 1, floor: true, wrongType: "ignore" }, authority: admin, entitlement: "driveSync", applies: "live", section: "integrations" },
  { name: "driveSyncConflict", type: "string", default: "newer", writer: "form", write: { kind: "choice", values: ["newer", "older", "larger", "path1", "path2"], wrongType: "ignore" }, authority: admin, entitlement: "driveSync", applies: "live", section: "integrations" },

  // ── The gateway's address, the license platform, Apple app links ──
  // A changed address needs a recently verified passkey once passkeys are configured.
  { name: "publicUrl", type: "string", default: "", env: "GATEWAY_PUBLIC_URL", writer: "form", write: custom, authority: "admin-recent-auth", applies: "live", effects: ["env"], section: "system" },
  { name: "platformUrl", type: "string", env: "CHANNELGATE_PLATFORM_URL", writer: "form", write: custom, authority: admin, applies: "live", effects: ["env"], section: "license" },
  { name: "appleAppIds", type: "string", env: "GATEWAY_APPLE_APP_IDS", writer: "form", write: custom, authority: admin, applies: "live", effects: ["env"], section: "system" },
  { name: "trustProxy", type: "string", default: "", envFallback: "CG_TRUST_PROXY", writer: "form", write: custom, authority: admin, applies: "live", section: "system" },

  // ── Messages ──
  // Activation reactions, one list per chat system; read on each reaction event.
  { name: "mentionReactions", type: "list", default: Object.freeze(["robot_face"]), writer: "form", write: custom, authority: admin, applies: "live", section: "messaging" },
  { name: "teamsMentionReactions", type: "list", writer: "form", write: custom, authority: admin, applies: "live", section: "messaging" },
  { name: "googleChatMentionReactions", type: "list", default: Object.freeze(["🤖"]), writer: "form", write: custom, authority: admin, applies: "live", section: "messaging" },
  // The reactions that show a thread's state on its first message (./status-reactions.ts holds
  // the built-in ones and the rules): only the states an administrator changed are stored.
  { name: "threadStatusReactions", type: "record", writer: "form", write: custom, authority: admin, applies: "live", section: "messaging" },
  { name: "approvalLinks", type: "string", default: "auto", writer: "form", write: { kind: "choice", values: ["auto", "always", "off"], wrongType: "ignore" }, authority: admin, applies: "live", section: "messaging" },
  { name: "aiTestingUsers", type: "list", writer: "form", write: { kind: "list", of: "string", trim: true, pattern: AI_TESTING_USER_ID_RE, unique: true, wrongType: "refuse", message: "Testing with AI must be a list of Slack user IDs" }, authority: admin, applies: "live", section: "messaging" },
  { name: "showMessageCost", type: "boolean", default: true, writer: "form", write: flag, authority: admin, applies: "next-turn", section: "messaging" },
  { name: "whisperEnabled", type: "boolean", default: true, writer: "form", write: flag, alsoWrittenBy: ["installer"], authority: admin, applies: "live", section: "messaging" },
  { name: "transcriptionProvider", type: "string", default: "local", writer: "form", write: { kind: "choice", values: ["local", "cloud"], wrongType: "refuse" }, authority: admin, applies: "live", section: "messaging" },
  { name: "transcriptionGeminiModel", type: "string", default: GEMINI_TRANSCRIPTION_MODELS[0], writer: "form", write: { kind: "choice", values: GEMINI_TRANSCRIPTION_MODELS, wrongType: "refuse" }, authority: admin, applies: "live", section: "messaging" },
  { name: "transcriptionGeminiApiKey", type: "string", secret: "write-only", writer: "form", write: { ...secretBox, shape: "gemini-key", wrongType: "refuse" }, authority: admin, applies: "live", section: "messaging", listing: { has: "hasTranscriptionGeminiApiKey" } },
  // The retired progress view: the getter is a constant now.
  { name: "progressView", type: "string", writer: "legacy", authority: admin, applies: "live", section: "internal" },

  // ── Google Chat connection ──
  { name: "googleChatServiceAccountJson", type: "string", envFallback: "GOOGLE_CHAT_SERVICE_ACCOUNT_JSON", secret: "revealable", writer: "form", write: { ...secretBox, shape: "google-service-account" }, authority: admin, applies: "reconnect", transport: "googlechat", section: "connection", listing: { has: "googleChat.hasServiceAccount" } },
  { name: "googleChatConnection", type: "string", envFallback: "GOOGLE_CHAT_CONNECTION", writer: "form", write: { kind: "choice", values: ["pubsub", "http"], wrongType: "refuse", message: 'googleChatConnection must be "pubsub" or "http"' }, authority: admin, applies: "reconnect", transport: "googlechat", section: "connection", listing: { path: "googleChat.connection" } },
  { name: "googleChatSubscription", type: "string", envFallback: "GOOGLE_CHAT_SUBSCRIPTION", writer: "form", write: custom, authority: admin, applies: "reconnect", transport: "googlechat", section: "connection", listing: { path: "googleChat.subscription" } },
  { name: "googleChatReactionTopic", type: "string", envFallback: "GOOGLE_CHAT_REACTION_TOPIC", writer: "form", write: custom, authority: admin, applies: "reconnect", transport: "googlechat", section: "connection", listing: { path: "googleChat.reactionTopic" } },
  // Read through a callback on every message (platforms/boot.js).
  { name: "googleChatTextTriggers", type: "string", envFallback: "GOOGLE_CHAT_TEXT_TRIGGERS", writer: "form", write: custom, authority: admin, applies: "live", section: "connection", listing: { path: "googleChat.textTriggers" } },
  { name: "googleChatAppServiceAccount", type: "string", envFallback: "GOOGLE_CHAT_APP_SERVICE_ACCOUNT", writer: "form", write: { ...optionalId, lowercase: true, pattern: /^[a-z0-9._%+-]+@[a-z0-9.-]+\.gserviceaccount\.com$/, message: 'the Chat app service account must be a Google service-account address such as "service-<project-number>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com"' }, authority: admin, applies: "reconnect", transport: "googlechat", section: "connection", listing: { path: "googleChat.appServiceAccount" } },
  { name: "googleChatCodeSpaces", type: "boolean", default: false, envFallback: "GOOGLE_CHAT_CODE_SPACES", writer: "form", write: strictFlag, authority: admin, applies: "live", section: "connection", listing: { path: "googleChat.codeSpaces" } },
  { name: "googleChatProjectNumber", type: "string", envFallback: "GOOGLE_CHAT_PROJECT_NUMBER", writer: "form", write: { ...optionalId, pattern: /^\d{6,20}$/, message: "the Google Cloud project number must be numeric" }, authority: admin, applies: "reconnect", transport: "googlechat", section: "connection", listing: { path: "googleChat.projectNumber" } },
  { name: "googleChatBotUserId", type: "string", envFallback: "GOOGLE_CHAT_BOT_USER_ID", writer: "form", write: { ...optionalId, pattern: /^users\/[A-Za-z0-9_-]+$/, message: 'the bot user id must look like "users/1234567890"' }, authority: admin, applies: "reconnect", transport: "googlechat", section: "connection", listing: { path: "googleChat.botUserId" } },

  // ── Microsoft Teams connection ──
  { name: "teamsAppId", type: "string", envFallback: "TEAMS_APP_ID", writer: "form", write: { ...optionalId, pattern: /^[A-Za-z0-9-]{8,64}$/, message: "the Teams app id must be the Azure application (client) id" }, authority: admin, applies: "reconnect", transport: "msteams", section: "connection", listing: { path: "teams.appId" } },
  { name: "teamsAppPassword", type: "string", envFallback: "TEAMS_APP_PASSWORD", secret: "revealable", writer: "form", write: { ...sentToken, clear: true }, authority: admin, applies: "reconnect", transport: "msteams", section: "connection", listing: { has: "teams.hasAppPassword", last4: "teams.appPasswordLast4" } },
  { name: "teamsTenantId", type: "string", envFallback: "TEAMS_TENANT_ID", writer: "form", write: text, authority: admin, applies: "reconnect", transport: "msteams", section: "connection", listing: { path: "teams.tenantId" } },
  { name: "teamsAllMessageEvents", type: "boolean", default: false, writer: "form", write: flag, authority: admin, applies: "reconnect", transport: "msteams", section: "connection", listing: { path: "teams.allMessageEvents" } },
  // Read through a callback for each meeting (platforms/boot.js).
  { name: "teamsMeetingTranscripts", type: "record", writer: "form", write: custom, authority: admin, applies: "live", section: "connection", listing: { path: "teams.meetingTranscripts" } },
  { name: "teamsFilesEnabled", type: "boolean", default: false, writer: "form", write: strictFlag, authority: admin, applies: "reconnect", transport: "msteams", section: "connection", listing: { path: "teams.filesEnabled" } },
  { name: "teamsFileDriveIds", type: "list", writer: "form", write: custom, authority: admin, applies: "reconnect", transport: "msteams", section: "connection", listing: { path: "teams.fileDriveIds" } },

  // ── Calls ──
  { name: "voiceCallsEnabled", type: "boolean", default: false, writer: "form", write: strictFlag, authority: admin, applies: "live", section: "calls", listing: { path: "voiceCalls.enabled" } },
  { name: "geminiApiKey", type: "string", envFallback: "GEMINI_API_KEY", secret: "revealable", writer: "form", write: { ...secretBox, shape: "gemini-key", wrongType: "refuse" }, authority: admin, applies: "live", section: "calls", listing: { has: "voiceCalls.hasApiKey", last4: "voiceCalls.apiKeyLast4" } },
  { name: "voiceCallModel", type: "string", writer: "form", write: { kind: "choice", values: ["gemini-4-live", "gemini-3.8-live", "gemini-2.5-flash-native-audio-preview-12-2025"], wrongType: "refuse" }, authority: admin, applies: "live", section: "calls", listing: { path: "voiceCalls.model" } },
  { name: "voiceCallVoice", type: "string", writer: "form", write: { kind: "choice", values: ["Kore", "Puck", "Charon", "Fenrir", "Aoede", "Leda", "Orus", "Zephyr"], wrongType: "refuse" }, authority: admin, applies: "live", section: "calls", listing: { path: "voiceCalls.voice" } },
  { name: "voiceDefaultProvider", type: "string", writer: "form", write: { kind: "choice", values: ["gemini", "chatgpt"], wrongType: "refuse" }, authority: admin, applies: "live", section: "calls", listing: { path: "voiceCalls.defaultProvider" } },
  { name: "voiceChatgptEnabled", type: "boolean", default: false, writer: "form", write: strictFlag, authority: admin, applies: "live", section: "calls", listing: { path: "voiceCalls.chatgpt.enabled" } },
  { name: "voiceChatgptLogin", type: "string", writer: "form", write: custom, authority: admin, applies: "live", section: "calls", listing: { path: "voiceCalls.chatgpt.login" } },
  { name: "voiceChatgptModel", type: "string", writer: "form", write: { kind: "choice", values: ["gpt-live-1.1-codex", "gpt-live-1-codex"], wrongType: "refuse" }, authority: admin, applies: "live", section: "calls", listing: { path: "voiceCalls.chatgpt.model" } },
  { name: "voiceChatgptAllowanceMinutes", type: "integer", default: 0, writer: "form", write: { kind: "integer", min: 0, max: 1440, wrongType: "refuse", message: "voiceChatgptAllowanceMinutes must be a whole number from 0 (unknown) to 1440" }, authority: admin, applies: "live", section: "calls", listing: { path: "voiceCalls.chatgpt.allowanceMinutes" } },
  { name: "iosCallsEnabled", type: "boolean", default: false, writer: "form", write: strictFlag, authority: admin, applies: "live", section: "calls", listing: { path: "iosCalls.enabled" } },
  { name: "apnsTeamId", type: "string", default: "", writer: "form", write: { kind: "string", pattern: /^[A-Z0-9]{10}$/, wrongType: "refuse", message: "apnsTeamId must be a 10-character Apple identifier" }, authority: admin, applies: "live", section: "calls", listing: { path: "iosCalls.teamId" } },
  { name: "apnsKeyId", type: "string", default: "", writer: "form", write: { kind: "string", pattern: /^[A-Z0-9]{10}$/, wrongType: "refuse", message: "apnsKeyId must be a 10-character Apple identifier" }, authority: admin, applies: "live", section: "calls", listing: { path: "iosCalls.keyId" } },
  { name: "apnsBundleId", type: "string", default: "com.makeitfuture.channelgate", writer: "form", write: { kind: "string", maxLength: 200, pattern: /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/, wrongType: "refuse", message: "Invalid APNs bundle ID" }, authority: admin, applies: "live", section: "calls", listing: { path: "iosCalls.bundleId" } },
  // The APNs signing key: listed as presence only, never revealable.
  { name: "apnsPrivateKey", type: "string", secret: "write-only", writer: "form", write: { ...secretBox, shape: "apns-p8", wrongType: "refuse", typeMessage: "APNs key must be text" }, authority: admin, applies: "live", section: "calls", listing: { has: "iosCalls.hasPrivateKey" } },

  // ── Appearance ──
  { name: "logoColor", type: "string", writer: "form", write: custom, authority: admin, applies: "live", section: "appearance" },

  // ── Engine licenses ──
  // The Anthropic-compatible providers' credentials and endpoints (engines/qwen.js QWEN_PROVIDERS
  // `settings`), cleared by engine-licenses when a provider license is removed. The key box stores
  // what it is sent, "" included; the form writes it only for a provider not removed.
  { name: "qwen<Provider>ApiKey", family: { pattern: /^qwen(?:|Eu)ApiKey$/ }, type: "string", secret: "revealable", writer: "form", write: { kind: "secret", trim: true, empty: "store", clear: true, wrongType: "ignore" }, alsoWrittenBy: ["engine-licenses"], authority: admin, applies: "next-turn", section: "engine-licenses" },
  { name: "qwen<Provider>BaseUrl", family: { pattern: /^qwen(?:|Eu)BaseUrl$/ }, type: "string", writer: "form", write: custom, alsoWrittenBy: ["engine-licenses"], authority: admin, applies: "next-turn", section: "engine-licenses" },
  // An added license's own default model and effort (engines/license-adapters.js licenseDefault…Key).
  { name: "licenseDefaultModel:<license id>", family: { prefix: "licenseDefaultModel:" }, type: "string", writer: "engine-licenses", authority: admin, applies: "next-turn", section: "engine-licenses" },
  { name: "licenseDefaultEffort:<license id>", family: { prefix: "licenseDefaultEffort:" }, type: "string", writer: "engine-licenses", authority: admin, applies: "next-turn", section: "engine-licenses" },
  // The added licenses (their own credentials inside: listed by /api/engine-licenses as presence only).
  { name: "engineLicenses", type: "list", secret: "write-only", writer: "engine-licenses", alsoWrittenBy: ["channel-codex-migration"], authority: admin, applies: "live", section: "engine-licenses", listing: "omitted" },
  { name: "licenseNames", type: "record", writer: "engine-licenses", authority: admin, applies: "live", section: "engine-licenses", listing: "omitted" },
  { name: "removedLicenses", type: "list", writer: "engine-licenses", authority: admin, applies: "live", section: "engine-licenses", listing: "omitted" },

  // ── Schedules and reminders ──
  { name: "scheduleMinIntervalMinutes", type: "integer", default: 60, writer: "form", write: { kind: "number", min: 1, floor: true, wrongType: "ignore" }, authority: admin, applies: "live", section: "automation" },
  { name: "scheduleMaxPerChannel", type: "integer", default: 20, writer: "form", write: { kind: "number", min: 1, floor: true, wrongType: "ignore" }, authority: admin, applies: "live", section: "automation" },
  { name: "noResponseReminderHours", type: "number", default: 24, writer: "form", write: { kind: "number", min: 1, wrongType: "ignore" }, authority: admin, applies: "live", section: "automation" },
  { name: "defaultNudges", type: "boolean", default: false, writer: "form", write: flag, authority: admin, applies: "live", section: "automation" },
  // Accepted by PUT /api/settings; no admin screen shows them.
  { name: "followupRemindersEnabled", type: "boolean", default: true, writer: "form", write: flag, authority: admin, applies: "live", section: "internal" },
  { name: "followupDigestHours", type: "list", default: Object.freeze([8, 14]), writer: "form", write: custom, authority: admin, applies: "live", section: "internal" },
  { name: "followupTimeZone", type: "string", default: "Europe/Bucharest", writer: "form", write: custom, authority: admin, applies: "live", section: "internal" },
  { name: "followupDoneReactions", type: "list", default: Object.freeze(["white_check_mark", "heavy_check_mark"]), writer: "form", write: custom, authority: admin, applies: "live", section: "internal" },
  { name: "errorDiagnosisChannel", type: "string", envFallback: "ERROR_DIAGNOSIS_CHANNEL", writer: "form", write: text, authority: admin, applies: "live", section: "internal", listing: "omitted" },

  // ── Access ──
  { name: "trustedBotApps", type: "list", writer: "form", write: { kind: "list", of: "string", split: true, trim: true, wrongType: "ignore" }, authority: admin, applies: "live", section: "access" },
  // Copied onto a conversation when the gateway first meets it.
  { name: "defaultChannelAccess", type: "string", default: "approved", writer: "form", write: { kind: "choice", values: ["approved", "admins", "none"], wrongType: "ignore" }, authority: admin, applies: "live", section: "access" },

  // ── Admin access ──
  // The shared admin password, as a scrypt hash. Changing it needs the current one (or, with
  // passkeys, is refused); the boot writes the first one, a login upgrades a legacy cleartext one.
  { name: "adminPassword", type: "string", envFallback: "ADMIN_PASSWORD", secret: "hash", writer: "form", write: custom, alsoWrittenBy: ["admin-auth", "server-boot"], authority: "admin-recent-auth", applies: "live", effects: ["sessions"], section: "admin-access", listing: { has: "hasAdminPassword" } },
  { name: "adminPasswordSlackEnabled", type: "boolean", writer: "admin-auth", authority: "admin-recent-auth", applies: "live", section: "admin-access", listing: "omitted" },
  // Bumped by saveSettings whenever the password or the switch above changes.
  { name: "adminPasswordSlackVersion", type: "integer", writer: "internal", authority: admin, applies: "live", section: "internal", listing: "omitted" },

  // ── License and usage pricing ──
  { name: "licenseKey", type: "string", envFallback: "CHANNELGATE_LICENSE_KEY", secret: "revealable", writer: "form", write: custom, alsoWrittenBy: ["ee-license"], authority: admin, applies: "live", effects: ["license-key"], section: "license" },
  // The legacy blended Codex rate: accepted by PUT /api/settings; no admin screen shows it.
  { name: "codexRatePer1MTokens", type: "number", default: 0, writer: "form", write: { kind: "number", min: 0, wrongType: "ignore" }, authority: admin, applies: "live", section: "internal" },
  { name: "codexModelRates", type: "record", writer: "form", write: custom, authority: admin, applies: "live", section: "license" },
  { name: "claudeModelRates", type: "record", writer: "form", write: custom, authority: admin, applies: "live", section: "license" },
  { name: "assumedModels", type: "record", writer: "form", write: custom, authority: admin, applies: "live", section: "license" },

  // ── Container runtime ──
  // The CLI is probed again for each spawn under the stored choice (runtimes/container/cli.js).
  { name: "containerCli", type: "string", default: "auto", writer: "form", write: custom, authority: admin, applies: "next-turn", section: "system" },
  { name: "containerImage", type: "string", writer: "form", write: custom, authority: admin, applies: "container", section: "system" },
  // Handed to the idle reaper and the slot gate with each spawn's target.
  { name: "containerIdleMinutes", type: "integer", default: 10, writer: "form", write: { kind: "number", min: 1, max: 1440, floor: true, wrongType: "refuse" }, authority: admin, applies: "next-turn", section: "system" },
  { name: "containerMaxRunning", type: "integer", default: 8, writer: "form", write: { kind: "number", min: 1, max: 500, floor: true, wrongType: "refuse" }, authority: admin, applies: "next-turn", section: "system" },
  { name: "containerPidsLimit", type: "integer", writer: "form", write: { kind: "number", min: 64, max: 65536, floor: true, wrongType: "refuse" }, alsoWrittenBy: ["server-boot"], authority: admin, applies: "container", section: "system" },
  { name: "containerMemory", type: "string", default: "", writer: "form", write: custom, authority: admin, applies: "container", section: "system" },
  { name: "containerCpus", type: "string", default: "", writer: "form", write: custom, authority: admin, applies: "container", section: "system" },
  { name: "containerFullAccessHome", type: "boolean", default: false, writer: "form", write: custom, authority: admin, applies: "container", section: "system" },
  // The one root the admin API may browse and point a work folder at (web/security.js
  // allowedFsRoot, read on each check); unset is the daemon user's home. Hand-edited only.
  { name: "fsRoot", type: "string", envFallback: "CG_FS_ROOT", writer: "operator", authority: admin, applies: "live", section: "internal", listing: "omitted" },
  { name: "fsRoots", type: "list", writer: "form", write: custom, authority: admin, applies: "live", section: "system" },
  { name: "privateMcpHosts", type: "list", writer: "form", write: custom, authority: admin, applies: "live", section: "system" },
  { name: "containerEgressMode", type: "string", default: "proxy", writer: "form", write: custom, authority: admin, applies: "container", section: "system" },
  // Pinned once at boot when unset (old installs off, new ones on); read at each spawn.
  { name: "containerEgressSecretsStrict", type: "boolean", default: true, writer: "form", write: custom, alsoWrittenBy: ["server-boot"], authority: admin, applies: "next-turn", section: "system" },
  { name: "containerClaudeOauthToken", type: "string", secret: "revealable", writer: "form", write: custom, authority: admin, applies: "next-turn", section: "system" },
  // restart: read only by the boot-time upgrade of a stored legacy process limit (raiseLegacyPidsLimitDefault).
  { name: "containerPidsLimitRev", type: "integer", writer: "server-boot", authority: admin, applies: "restart", section: "internal", listing: "omitted" },

  // ── Admin web server ──
  // The Host guard (web/security.js allowedHosts) reads it on each request. Hand-edited only.
  // restart: the admin web server binds once, at boot (server.js getBindHost → app.listen).
  { name: "bindHost", type: "string", default: "127.0.0.1", envFallback: "CG_BIND_HOST", writer: "operator", authority: admin, applies: "restart", section: "internal", listing: "omitted" },

  // ── Self-update ──
  // "auto" (quick checks for a candidate whose CI passed) or "full" (always the full suites); read
  // by scripts/update-runner.mjs from settings.json at each update, never by the daemon. Hand-edited only.
  { name: "updateChecks", type: "string", default: "auto", writer: "operator", authority: admin, applies: "live", section: "internal", listing: "omitted" },

  // ── Run API (Admin → API) ──
  { name: "apiKey", type: "string", envFallback: "CG_API_KEY", secret: "revealable", writer: "form", write: custom, authority: admin, applies: "live", section: "page:api" },

  // ── Skills (Admin → Skills) ──
  // The legacy shared GitHub token: kept revealable for rollback and export; nothing reads it now.
  { name: "skillsGithubToken", type: "string", secret: "revealable", writer: "form", write: secretBox, authority: admin, applies: "live", section: "internal" },
  // restart: the skills sync timer reads it once, when it starts at boot (skills/index.js startSkillsSync).
  { name: "skillsSyncIntervalMinutes", type: "integer", default: 60, writer: "form", write: { kind: "number", blank: "skip", min: 0, floor: true, cap: 1440, wrongType: "refuse", message: "skillsSyncIntervalMinutes must be a number of minutes (0 = off)" }, authority: admin, applies: "restart", section: "page:skills" },
  { name: "skillsContextWarnTokens", type: "integer", default: 6000, writer: "form", write: { kind: "number", blank: "skip", above: 0, floor: true, wrongType: "refuse", message: "skillsContextWarnTokens must be a positive number" }, authority: admin, applies: "live", section: "page:skills" },
  { name: "skillsPublishRepo", type: "string", default: "", writer: "form", write: { ...optionalId, pattern: /^(https?:\/\/(www\.)?github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\.git)?\/?|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/, message: "skillsPublishRepo must be a GitHub repository (owner/repo or its URL)" }, authority: admin, applies: "live", section: "page:skills" },
  { name: "skillsPublishBranch", type: "string", default: "main", writer: "form", write: text, authority: admin, applies: "live", section: "page:skills" },
  { name: "skillsPublishSubpath", type: "string", default: "skills", writer: "form", write: custom, authority: admin, applies: "live", section: "page:skills" },
  { name: "skillsPublishMode", type: "string", default: "commit", writer: "form", write: { kind: "choice", values: ["commit", "off"], wrongType: "ignore" }, authority: admin, applies: "live", section: "page:skills" },
  { name: "skillsPublishGithubToken", type: "string", secret: "revealable", writer: "form", write: secretBox, authority: admin, applies: "live", section: "page:skills" },
  { name: "skillsWebhookSecret", type: "string", secret: "revealable", writer: "form", write: secretBox, authority: admin, applies: "live", section: "page:skills" },
  // The organization tier of skill and connector grants, also changed by the agent's skill tools.
  { name: "accessGrants", type: "record", writer: "form", write: custom, alsoWrittenBy: ["skills"], authority: admin, entitlement: "mandatoryOrgSkills", applies: "next-turn", effects: ["workspace-skills"], section: "page:skills" },

  // ── Conversation templates (Admin → Conversations) ──
  // DM templates are resolved on every turn; the channel template is copied once into a new channel.
  { name: "dmTemplates", type: "record", writer: "form", write: custom, alsoWrittenBy: ["skills"], authority: admin, entitlement: "skillTemplates", applies: "next-turn", section: "page:channels" },
  { name: "channelTemplate", type: "record", writer: "form", write: custom, alsoWrittenBy: ["skills"], authority: admin, entitlement: "skillTemplates", applies: "live", section: "page:channels" },

  // ── People (Admin → Users) and organization variables (Admin → Variables) ──
  { name: "userAutoApprovalEnabled", type: "boolean", writer: "user-auto-approval", authority: admin, entitlement: "companyDomainApproval", applies: "live", section: "page:users", listing: "omitted" },
  { name: "userAutoApprovalDomains", type: "list", writer: "user-auto-approval", authority: admin, applies: "live", section: "page:users", listing: "omitted" },
  // Organization-wide environment secrets: name, provider and last four only, never revealable.
  { name: "orgEnv", type: "record", secret: "write-only", writer: "scoped-env", authority: admin, applies: "next-turn", section: "page:variables", listing: "omitted" },

  // ── Stamps saveSettings writes ──
  // The settings version a compare-and-swap save checks.
  { name: "settingsRev", type: "integer", writer: "internal", authority: admin, applies: "live", section: "internal", listing: "omitted" },
  // When the Teams activation reactions last changed (the Graph subscription refresh compares it).
  { name: "teamsMentionReactionsUpdatedAt", type: "string", writer: "internal", authority: admin, applies: "live", section: "internal", listing: "omitted" },
] satisfies Field[]).map((field) => Object.freeze(field)));

/** Whether a settings.json key is one of a family's keys. */
export function gatewaySettingFamilyHas(family: Readonly<GatewaySettingFamily>, key: string): boolean {
  return (family.prefix !== undefined && key.startsWith(family.prefix) && key.length > family.prefix.length)
    || (family.pattern !== undefined && family.pattern.test(key));
}

/** The declaration a settings.json key belongs to: its own entry, or the family that matches it. */
export function gatewaySettingField(key: string): Readonly<GatewaySettingField> | undefined {
  const named = GATEWAY_SETTINGS_FIELDS.find((field) => !field.family && field.name === key);
  if (named) return named;
  return GATEWAY_SETTINGS_FIELDS.find(({ family }) => family && gatewaySettingFamilyHas(family, key));
}

/** A key's listing with the defaults applied: where its value goes, or where its presence goes. */
export type ResolvedGatewaySettingListing = { path: string } | { has: string; last4: string | undefined } | "omitted";

const LISTING_PATH_RE = /^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)*$/;

/**
 * How GET /api/settings lists this declaration, defaults applied. Throws on a declaration that
 * could put a secret value into the listing (a secret with a `path`) or that is malformed, which
 * is why every entry of the table is passed through it when this module loads.
 */
export function gatewaySettingListing(field: Readonly<GatewaySettingField>): ResolvedGatewaySettingListing {
  const listing = field.listing;
  const refuse = (why: string): never => { throw new Error(`gateway setting ${field.name}: ${why}`); };
  if (listing === "omitted") return "omitted";
  if (field.family) return listing === undefined ? "omitted" : refuse("a family is listed by the derived part, never by a path");
  if (listing !== undefined && (typeof listing !== "object" || listing === null)) return refuse("listing must be { path }, { has, last4? } or \"omitted\"");
  const checkPath = (at: unknown, what: string): string => (typeof at === "string" && LISTING_PATH_RE.test(at) ? at : refuse(`${what} is not a dotted path`));
  if (field.secret) {
    if (listing && Object.hasOwn(listing, "path")) return refuse("a secret is listed as has/last4 only, never at a path");
    if (!listing) return { has: `has${field.name[0].toUpperCase()}${field.name.slice(1)}`, last4: `${field.name}Last4` };
    const { has, last4 } = listing as { has?: unknown; last4?: unknown };
    return { has: checkPath(has, "has"), last4: last4 === undefined ? undefined : checkPath(last4, "last4") };
  }
  if (listing && (Object.hasOwn(listing, "has") || Object.hasOwn(listing, "last4"))) return refuse("only a secret is listed as has/last4");
  return { path: listing ? checkPath((listing as { path?: unknown }).path, "path") : checkPath(field.name, "name") };
}

/**
 * The order GET /api/settings lists its values in, at every level: the admin page diffs nested
 * objects by JSON.stringify, so the order is part of the answer. Each entry is a listing path
 * (a declared one above, or one of the derived values ./settings.js derivedListing() computes);
 * a `...name` entry splices the members of a derived object in its place (the per-engine default
 * model and effort keys, whose names come from the live engine list). A nested object sits where
 * its first member is listed. A listed path missing here lands after the others of its level.
 */
export const GATEWAY_SETTINGS_LISTING_ORDER: readonly string[] = Object.freeze([
  "settingsVersion",
  "tokens.hasBotToken", "tokens.botTokenLast4", "tokens.hasAppToken", "tokens.appTokenLast4",
  "tokens.hasSigningSecret", "tokens.hasAdminUserToken", "tokens.adminUserTokenLast4",
  "sessionKeepalive", "composioMode", "composioSdkPolicy", "hasComposioSdkApiKey", "composioSdkApiKeyLast4",
  "composioMcpUrl", "googleWorkspaceOAuthClientId", "hasGoogleWorkspaceOAuthClientSecret", "publicUrl", "appleAppIds", "logoColor", "trustProxy", "approvalLinks", "aiTestingUsers",
  "progressView", "mentionReactions", "teamsMentionReactions", "googleChatMentionReactions", "threadStatusReactions", "trustedBotApps",
  "defaultChannelAccess", "hasSkillsGithubToken", "skillsGithubTokenLast4", "hasSkillsPublishGithubToken",
  "skillsPublishGithubTokenLast4", "skillsSyncIntervalMinutes", "skillsContextWarnTokens", "skillsPublishRepo",
  "skillsPublishBranch", "skillsPublishSubpath", "skillsPublishMode", "hasSkillsWebhookSecret", "skillsWebhookSecretLast4",
  "googleChat.hasServiceAccount", "googleChat.serviceAccountEmail", "googleChat.subscription", "googleChat.botUserId",
  "googleChat.reactionTopic", "googleChat.textTriggers", "googleChat.appServiceAccount", "googleChat.projectNumber",
  "googleChat.codeSpaces", "googleChat.eventsEndpoint", "googleChat.connection", "googleChat.interactive",
  "googleChat.connectionSummary", "googleChat.configured", "googleChat.missing",
  "teams.appId", "teams.hasAppPassword", "teams.appPasswordLast4", "teams.tenantId", "teams.allMessageEvents",
  "teams.meetingTranscripts", "teams.filesEnabled", "teams.fileDriveIds", "teams.configured", "teams.messagingEndpoint",
  "accessGrants", "engine", "...engineDefaultModels", "...engineDefaultEfforts", "qwenProviders", "terminalHarnesses",
  "perplexityResearch.enabled", "perplexityResearch.hasSessionToken",
  "iosCalls.enabled", "iosCalls.teamId", "iosCalls.keyId", "iosCalls.bundleId", "iosCalls.hasPrivateKey",
  "voiceCalls.enabled", "voiceCalls.hasApiKey", "voiceCalls.apiKeyLast4", "voiceCalls.model", "voiceCalls.voice",
  "voiceCalls.models", "voiceCalls.voices", "voiceCalls.defaultProvider",
  "voiceCalls.chatgpt.enabled", "voiceCalls.chatgpt.login", "voiceCalls.chatgpt.model", "voiceCalls.chatgpt.allowanceMinutes",
  "voiceCalls.chatgpt.models", "voiceCalls.chatgpt.logins", "voiceCalls.chatgpt.meter",
  "modelShortcuts", "engineEnabled", "enginePool", "engineFallback", "engineFallbackMode", "codexFallback",
  "showMessageCost", "whisperEnabled", "transcriptionProvider", "transcriptionGeminiModel", "hasTranscriptionGeminiApiKey", "maxConcurrentRuns", "reservedInteractiveRuns",
  "containerCli", "containerImage", "containerIdleMinutes", "containerMaxRunning", "containerPidsLimit", "containerMemory",
  "containerCpus", "containerFullAccessHome", "fsRoots", "privateMcpHosts", "containerEgressMode",
  "containerEgressSecretsStrict", "hasContainerClaudeOauthToken", "containerClaudeOauthTokenLast4",
  "agentsFile", "agentsInstructions", "agentMemory", "memoryReviewEvery", "memoryReviewModel", "memoryReviewCodexModel",
  "memoryReviewAgyModel", "memoryReviewNotify", "publicFileLinksEnabled", "emailAccountsEnabled",
  "driveSyncEnabled", "driveSyncKeyFile", "hasDriveSyncKeyJson", "driveSyncKeyEmail", "driveSyncSubject",
  "driveSyncIntervalMinutes", "driveSyncConflict", "driveSyncRclonePath",
  "codexRatePer1MTokens", "codexModelRates", "claudeModelRates", "assumedModels",
  "scheduleMinIntervalMinutes", "scheduleMaxPerChannel", "noResponseReminderHours", "defaultNudges",
  "followupRemindersEnabled", "followupDigestHours", "followupTimeZone", "followupDoneReactions",
  "contextWindow", "channelTemplate", "dmTemplates",
  "hasAdminPassword", "hasApiKey", "hasStoredApiKey", "apiKeyLast4", "hasLicenseKey", "licenseKeyLast4", "platformUrl",
]);

// Refuse, at load, a declaration that could list a secret's value, a secret's box on a key that is
// not a secret, and a listing order that names one path twice.
for (const field of GATEWAY_SETTINGS_FIELDS) {
  gatewaySettingListing(field);
  if (field.write?.kind === "secret" && !field.secret) throw new Error(`gateway setting ${field.name}: only a secret is written through a secret's box`);
  for (const effect of field.effects ?? []) if (!GATEWAY_SETTING_EFFECTS.includes(effect)) throw new Error(`gateway setting ${field.name}: unknown effect ${effect}`);
  if (Boolean(field.env) !== Boolean(field.effects?.includes("env"))) throw new Error(`gateway setting ${field.name}: a key feeds the environment exactly when it lists the env effect`);
  if ((field.applies === "reconnect") !== Boolean(field.transport)) throw new Error(`gateway setting ${field.name}: a key names the chat system it configures exactly when it applies on reconnect`);
}
{
  const seen = new Set<string>();
  for (const at of GATEWAY_SETTINGS_LISTING_ORDER) {
    if (seen.has(at)) throw new Error(`gateway settings listing order names ${at} twice`);
    seen.add(at);
  }
}

/** settings.json key → the environment variable it feeds, in table order (./settings.js ENV_MAP). */
export function gatewaySettingsEnvMap(): Record<string, string> {
  const map: Record<string, string> = {};
  for (const field of GATEWAY_SETTINGS_FIELDS) if (field.env) map[field.name] = field.env;
  return map;
}
