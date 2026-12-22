// The gateway setup: the gateway's own configuration read, planned and applied as ONE document,
// for the doors that are not the admin dashboard.
//
//   - the operator's terminal on the gateway machine (`npm run settings`, scripts/settings.ts):
//     through the daemon's local socket while the gateway runs (./settings-socket.ts), and
//     directly on the runtime root while it does not — a fresh install is configured before its
//     first start, by a person or by an agent working over SSH;
//   - the agent's `gateway_settings` tool (src/mcp/tools/gateway-settings.ts): several settings in
//     one call, behind one organization admin's approval card.
//
// A setup document has four sections, each optional:
//   settings       — gateway settings by their settings.json key (src/config/gateway-settings.ts);
//   admins, users  — chat accounts that become organization admins / approved users;
//   engineLicenses — engine licenses, matched by kind and name: created when missing, updated
//                    when present.
// Nothing here is a second copy of a rule. A setting is read by the function the dashboard's save
// calls (src/web/routes/settings.js planSettingsSave) and stored by the one it calls
// (commitSettingsSave); a person is approved by the Users page's write
// (config/user-approval.ts); a license is created and updated by the Engine licenses page's
// functions (config/engine-licenses.js). What this module adds is what a document needs and a
// form does not: a key nobody declared is refused instead of ignored, a value the reading left
// out is refused instead of dropped, and the answer says what would change before it changes.
//
// Secrets. A secret in a document is its value (the terminal door resolves a reference to an
// environment variable or a file before the document gets here: ./gateway-setup-secrets.ts) or
// `null` to remove it. No answer of this module carries a secret's value or any part of one: a
// plan says set, replaced or removed. The tool door takes no secret at all.
//
// The tool door is narrower on purpose (toolDoorRefusal below): no secret, no setting whose
// change needs a sign-in verified just now, none of the switches that widen what a channel's
// container reaches, and no people or licenses.
import { statSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  GATEWAY_SETTINGS_FIELDS, gatewaySettingField,
  type GatewaySettingApplies, type GatewaySettingField, type GatewaySettingWrite,
} from "../config/gateway-settings.ts";
import { ENGINES, getAdminPassword, getSettings, hasGoogleChatConfig, hasSlackConfig, hasTeamsConfig } from "../config/settings.js";
import { getUser, getUsers, setUser } from "../config/store.js";
import { setManualUserApproval } from "../config/user-approval.ts";
import { EngineLicenseError, createLicense, licenseCatalog, listLicenseRecords, updateLicense, verifyLicense } from "../config/engine-licenses.js";
import { isProviderKind } from "../engines/license-state.js";
import { QWEN_PROVIDERS } from "../engines/qwen.js";
import { requireAdapter } from "../engines/registry.js";
import { logEvent } from "../util/logger.js";
import { passkeysConfigured } from "../web/auth.js";
import { verifyPassword } from "../web/security.js";
import { makeDefaultLicense } from "./default-license.ts";

export type SetupDoor = "terminal" | "tool";
export const SETUP_SECTIONS = Object.freeze(["settings", "admins", "users", "engineLicenses"] as const);
export type SetupSection = (typeof SETUP_SECTIONS)[number];

export interface SetupPerson { id: string; name?: string }
export interface SetupLicense { kind: string; label: string; default?: boolean; [field: string]: unknown }
export interface SetupDocument {
  settings?: Record<string, unknown>;
  admins?: SetupPerson[];
  users?: SetupPerson[];
  engineLicenses?: SetupLicense[];
}

export type SetupRefusal = { ok: false; error: string; section?: SetupSection; key?: string };
const refuse = (error: string, section?: SetupSection, key?: string): SetupRefusal => ({ ok: false, error, ...(section ? { section } : {}), ...(key ? { key } : {}) });

type Stored = Record<string, unknown>;
const storedSettings = (): Stored => (getSettings as () => Stored)();
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const MAX_PEOPLE = 500;
const MAX_LICENSES = 50;
// A chat account id, on whichever chat system: Slack's bare id, or a namespaced one (platforms/ids.js).
const PERSON_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:_.@=+/-]{1,199}$/;

// ── The document's shape ──────────────────────────────────────────────────────────────────────
function readPeople(raw: unknown, section: "admins" | "users"): SetupPerson[] | SetupRefusal {
  if (!Array.isArray(raw)) return refuse(`\`${section}\` is a list of chat account ids, or of { "id", "name" } entries.`, section);
  if (raw.length > MAX_PEOPLE) return refuse(`\`${section}\` holds at most ${MAX_PEOPLE} people.`, section);
  const people: SetupPerson[] = [];
  for (const entry of raw) {
    const id = String(typeof entry === "string" ? entry : isRecord(entry) ? entry.id ?? "" : "").trim();
    if (!PERSON_ID_RE.test(id)) return refuse(`\`${section}\`: ${JSON.stringify(typeof entry === "string" ? entry : isRecord(entry) ? entry.id ?? null : entry).slice(0, 80)} is not a chat account id (for Slack, the member id that starts with U).`, section);
    const name = isRecord(entry) && typeof entry.name === "string" ? entry.name.trim().slice(0, 200) : "";
    if (isRecord(entry)) {
      const extra = Object.keys(entry).filter((key) => key !== "id" && key !== "name");
      if (extra.length) return refuse(`\`${section}\`: an entry holds "id" and "name" only, not ${extra.map((key) => `"${key}"`).join(", ")}.`, section);
    }
    if (!people.some((person) => person.id === id)) people.push({ id, ...(name ? { name } : {}) });
  }
  return people;
}

function readLicenses(raw: unknown): SetupLicense[] | SetupRefusal {
  if (!Array.isArray(raw)) return refuse("`engineLicenses` is a list of licenses, each with a \"kind\" and a \"label\".", "engineLicenses");
  if (raw.length > MAX_LICENSES) return refuse(`\`engineLicenses\` holds at most ${MAX_LICENSES} licenses per document.`, "engineLicenses");
  const licenses: SetupLicense[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) return refuse("`engineLicenses`: each license is an object with a \"kind\" and a \"label\".", "engineLicenses");
    const kind = String(entry.kind ?? "").trim(), label = String(entry.label ?? "").trim();
    if (!kind || !label) return refuse("`engineLicenses`: each license needs a \"kind\" and a \"label\" (its name).", "engineLicenses");
    if (entry.default !== undefined && typeof entry.default !== "boolean") return refuse(`\`engineLicenses\` "${label}": "default" is true or false.`, "engineLicenses");
    const unknown = Object.keys(entry).filter((key) => !LICENSE_FIELDS.includes(key));
    if (unknown.length) return refuse(`\`engineLicenses\` "${label}": ${unknown.map((key) => `"${key}"`).join(", ")} is not a license field. The fields are ${LICENSE_FIELDS.join(", ")}.`, "engineLicenses");
    if (licenses.some((other) => other.kind === kind && other.label.toLowerCase() === label.toLowerCase())) return refuse(`\`engineLicenses\`: "${label}" is listed twice.`, "engineLicenses");
    licenses.push({ ...entry, kind, label });
  }
  if (licenses.filter((license) => license.default === true).length > 1) return refuse("`engineLicenses`: only one license can be the default.", "engineLicenses");
  return licenses;
}
// What a license entry may hold: the Engine licenses form's fields, and whether it becomes the default.
const LICENSE_FIELDS: readonly string[] = Object.freeze(["kind", "label", "type", "baseUrl", "apiKey", "authScheme", "models", "region", "projectId", "serviceAccount", "apiVersion", "default"]);
/** The license fields that hold a credential: a plan and an export never carry one. */
export const LICENSE_SECRET_FIELDS: readonly string[] = Object.freeze(["apiKey", "serviceAccount"]);

/** A setup document as received: its sections checked for shape, nothing judged yet. */
export function readSetupDocument(raw: unknown): { ok: true; setup: SetupDocument } | SetupRefusal {
  if (!isRecord(raw)) return refuse("A setup document is a JSON object with any of the sections: settings, admins, users, engineLicenses.");
  const unknown = Object.keys(raw).filter((key) => !(SETUP_SECTIONS as readonly string[]).includes(key));
  if (unknown.length) return refuse(`Unknown section${unknown.length === 1 ? "" : "s"} ${unknown.map((key) => `"${key}"`).join(", ")}. The sections are: ${SETUP_SECTIONS.join(", ")}. A gateway setting goes inside "settings".`);
  const setup: SetupDocument = {};
  if (raw.settings !== undefined) {
    if (!isRecord(raw.settings)) return refuse("`settings` is an object of setting keys and their values.", "settings");
    setup.settings = { ...raw.settings };
  }
  for (const section of ["admins", "users"] as const) {
    if (raw[section] === undefined) continue;
    const people = readPeople(raw[section], section);
    if (!Array.isArray(people)) return people;
    setup[section] = people;
  }
  if (raw.engineLicenses !== undefined) {
    const licenses = readLicenses(raw.engineLicenses);
    if (!Array.isArray(licenses)) return licenses;
    setup.engineLicenses = licenses;
  }
  return { ok: true, setup };
}

// ── Which keys a document may name ────────────────────────────────────────────────────────────
// The three settings no screen writes (the table's writer `operator`): until now changed only by
// editing settings.json by hand. The terminal door stores them, each by the rule its reader has.
const OPERATOR_KEYS: Readonly<Record<string, (value: unknown) => { store: string } | string>> = Object.freeze({
  // Where the admin dashboard and the API listen. An address or a host name; "" is the default (this machine only).
  bindHost: (value) => {
    if (typeof value !== "string") return "bindHost is text: an address such as 127.0.0.1 or 0.0.0.0.";
    const host = value.trim();
    if (host && !net.isIP(host) && !/^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(host)) return "bindHost is an IP address or a host name.";
    return { store: host };
  },
  // The one root the dashboard may browse and place work folders under. An existing absolute directory; "" is the home.
  fsRoot: (value) => {
    if (typeof value !== "string") return "fsRoot is text: the absolute path of an existing directory.";
    const root = value.trim();
    if (!root) return { store: "" };
    if (!path.isAbsolute(root)) return "fsRoot is an absolute path.";
    try { if (!statSync(root).isDirectory()) return `fsRoot: ${root} is not a directory.`; } catch { return `fsRoot: ${root} does not exist.`; }
    return { store: root };
  },
  // Which checks an update runs.
  updateChecks: (value) => (value === "auto" || value === "full" ? { store: value } : "updateChecks is \"auto\" or \"full\"."),
});

/** The secrets whose rule is code in the save's reading rather than a declared box, each cleared by its own flag. */
const CUSTOM_SECRETS: readonly string[] = Object.freeze(["adminPassword", "apiKey", "licenseKey", "containerClaudeOauthToken"]);

/** Every key a document's `settings` may name: the keys the settings form writes and the operator's three. */
export function settableKeys(): string[] {
  const keys: string[] = [];
  for (const field of GATEWAY_SETTINGS_FIELDS) {
    if (field.family) continue;
    if (field.write || Object.hasOwn(OPERATOR_KEYS, field.name)) keys.push(field.name);
  }
  // The families a form writes, by the keys this build's engines and providers give them.
  for (const id of ENGINES as string[]) {
    const adapter = (requireAdapter as (id: string) => { defaultModelKey: string; defaultEffortKey: string })(id);
    for (const key of [adapter.defaultModelKey, adapter.defaultEffortKey]) if (key && !keys.includes(key)) keys.push(key);
  }
  for (const entry of QWEN_PROVIDERS as { settings: { apiKey: string; baseUrl: string } }[]) {
    for (const key of [entry.settings.apiKey, entry.settings.baseUrl]) if (key && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

const fieldOf = (key: string): Readonly<GatewaySettingField> | undefined => gatewaySettingField(key);
const isSecret = (key: string): boolean => Boolean(fieldOf(key)?.secret);

// The agent's door is an ALLOW-LIST: a setting is open to it only when it is named in
// TOOL_DOOR_OPEN (or is an engine's default model or effort). Every other key is closed, so a
// setting added to the table later is closed until someone decides otherwise here. Open are the
// settings that tune how the gateway behaves (limits, reminders, defaults, wording, accounting);
// closed is everything that decides what a conversation can reach, whom the gateway trusts, where
// a credential or a conversation's content is sent, and what every conversation is told.
export const TOOL_DOOR_OPEN: ReadonlySet<string> = new Set([
  // Turns and defaults.
  "sessionKeepalive", "contextWindow", "modelShortcuts", "engineFallback", "engineFallbackMode",
  "maxConcurrentRuns", "reservedInteractiveRuns", "agentsFile", "agentMemory",
  "memoryReviewEvery", "memoryReviewModel", "memoryReviewCodexModel", "memoryReviewAgyModel", "memoryReviewNotify",
  // Container resources (never its reach).
  "containerIdleMinutes", "containerMaxRunning", "containerPidsLimit", "containerMemory", "containerCpus",
  // Messages.
  "mentionReactions", "teamsMentionReactions", "googleChatMentionReactions", "threadStatusReactions", "showMessageCost",
  "whisperEnabled", "transcriptionGeminiModel",
  // Calls.
  "voiceCallsEnabled", "voiceCallModel", "voiceCallVoice", "voiceDefaultProvider", "voiceChatgptEnabled", "voiceChatgptModel",
  "voiceChatgptAllowanceMinutes", "iosCallsEnabled",
  // Schedules, reminders and digests.
  "scheduleMinIntervalMinutes", "scheduleMaxPerChannel", "noResponseReminderHours", "defaultNudges",
  "followupRemindersEnabled", "followupDigestHours", "followupTimeZone", "followupDoneReactions",
  // Drive sync's pace (never whether it runs or as whom).
  "driveSyncIntervalMinutes", "driveSyncConflict",
  // Skills.
  "skillsSyncIntervalMinutes", "skillsContextWarnTokens",
  // Appearance and accounting.
  "logoColor", "codexRatePer1MTokens", "codexModelRates", "claudeModelRates", "assumedModels",
]);

// Why a closed setting is closed, for the ones worth a sentence of their own. Beside these: every
// secret, every setting the table gives the authority `admin-recent-auth` (a change of it asks the
// dashboard for a sign-in verified just now, which a chat turn cannot give), the operator's keys,
// and every chat connection setting.
export const TOOL_DOOR_CLOSED: Readonly<Record<string, string>> = Object.freeze({
  containerFullAccessHome: "it mounts the operator's whole home into Admin channels",
  containerEgressMode: "the legacy open network mode hands containers raw secret values",
  containerEgressSecretsStrict: "it decides whether secrets without a destination reach containers",
  fsRoots: "it widens which host folders conversations can be pointed at",
  privateMcpHosts: "it approves private network destinations for every conversation",
  containerCli: "it names the program the gateway runs every container with",
  containerImage: "it names the image every conversation's container runs",
  trustedBotApps: "it decides which other apps' messages are answered",
  platformUrl: "the product license key is sent to that address",
  composioMcpUrl: "people's Composio keys are sent to that address",
  trustProxy: "it decides which address the sign-in backoff believes",
  driveSyncRclonePath: "it names a program the gateway runs on its own machine",
  driveSyncKeyFile: "it names the credential file Drive sync signs in with",
  driveSyncSubject: "it decides whose Google Drive the gateway acts as",
  driveSyncEnabled: "it starts copying conversations' folders to Google Drive",
  skillsPublishRepo: "the skills publishing credential is sent to that repository",
  skillsPublishBranch: "it decides where the skills publishing credential writes",
  skillsPublishSubpath: "it decides where the skills publishing credential writes",
  skillsPublishMode: "it decides how the skills publishing credential writes",
  channelTemplate: "it sets the mode, network access and grants every new channel starts with",
  dmTemplates: "it sets the mode and grants direct messages run with",
  accessGrants: "it grants connections and skills to every conversation",
  defaultChannelAccess: "it decides who may talk to the agent in new channels",
  agentsInstructions: "it is the instruction text given to every conversation, Admin channels included",
  engine: "it decides which engine license answers every conversation by default",
  engineEnabled: "it switches engine licenses on and off",
  enginePool: "it decides which engine licenses answer by default",
  composioMode: "it changes how every conversation reaches people's connected accounts",
  composioSdkPolicy: "it changes what conversations may do with connected accounts",
  voiceChatgptLogin: "it decides whose sign-in voice calls use",
  publicFileLinksEnabled: "it lets every conversation publish files outside the organization",
  emailAccountsEnabled: "it lets conversations connect mailboxes",
  perplexityResearchEnabled: "it sends conversations' research questions to another service",
  transcriptionProvider: "it decides which service voice notes are sent to",
  errorDiagnosisChannel: "it decides where failed runs' diagnoses are posted",
  approvalLinks: "it changes how approvals themselves are given",
  aiTestingUsers: "it decides whose approvals may be given by link",
  appleAppIds: "it decides which apps may use the dashboard's passkeys",
  googleWorkspaceOAuthClientId: "it decides which Google app people's accounts are connected through",
  apnsTeamId: "it names the Apple account call notifications are sent with",
  apnsKeyId: "it names the Apple key call notifications are sent with",
  apnsBundleId: "it names the app call notifications are sent to",
});
/** An engine provider's server address: its stored API key is sent there. */
const isProviderAddress = (key: string): boolean => (QWEN_PROVIDERS as { settings: { baseUrl: string } }[]).some((entry) => entry.settings.baseUrl === key);
/** An engine's default model or effort: which model answers when a conversation picked none. */
const isEngineDefault = (key: string): boolean => (ENGINES as string[]).some((id) => {
  const adapter = (requireAdapter as (id: string) => { defaultModelKey: string; defaultEffortKey: string })(id);
  return adapter.defaultModelKey === key || adapter.defaultEffortKey === key;
});

/** Why the agent's tool does not change this key, or "" when it may ask for it. */
export function toolDoorRefusal(key: string): string {
  const field = fieldOf(key);
  if (!field) return "";
  if (Object.hasOwn(OPERATOR_KEYS, key)) return "it is set on the gateway machine only";
  if (field.secret) return "it is a secret, and a secret is never typed into a conversation";
  if (field.authority === "admin-recent-auth") return "changing it needs a sign-in verified just now";
  if (isProviderAddress(key)) return "that provider's API key is sent to that address";
  if (Object.hasOwn(TOOL_DOOR_CLOSED, key)) return TOOL_DOOR_CLOSED[key];
  if (field.section === "connection") return "it decides which chat system and account the gateway accepts messages from";
  if (TOOL_DOOR_OPEN.has(key) || isEngineDefault(key)) return "";
  return "it is not among the settings an agent may change";
}
export const TOOL_DOOR_ELSEWHERE = "Change it in the admin dashboard, or with `npm run settings` on the gateway machine.";

/** How many single-letter edits turn one word into the other. */
function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
/** The key a mistyped one most likely means: the same letters in another case, one that contains it, or a few letters off. */
const closest = (key: string, known: readonly string[]): string => {
  const lower = key.toLowerCase();
  const exact = known.find((name) => name.toLowerCase() === lower);
  if (exact) return exact;
  let best = "", bestDistance = Math.max(2, Math.floor(lower.length / 5)) + 1;
  for (const name of known) {
    const distance = editDistance(lower, name.toLowerCase());
    if (distance < bestDistance) { best = name; bestDistance = distance; }
  }
  return best || (lower.length >= 5 ? known.find((name) => name.toLowerCase().includes(lower)) || "" : "");
};

// ── A settings section, read ──────────────────────────────────────────────────────────────────
interface SettingsReading {
  /** The body the save's reading takes: values, and the clear flag of each secret being removed. */
  body: Record<string, unknown>;
  /** The operator's keys, stored beside the save's own patch. */
  operatorPatch: Record<string, string>;
  /** The secrets this document removes. */
  removed: string[];
  keys: string[];
}

function readSettingsSection(section: Record<string, unknown>, door: SetupDoor, clearFlagOf: (key: string) => string): SettingsReading | SetupRefusal {
  const known = settableKeys();
  const reading: SettingsReading = { body: {}, operatorPatch: {}, removed: [], keys: [] };
  for (const [key, value] of Object.entries(section)) {
    const field = fieldOf(key);
    if (!field || !known.includes(key)) {
      // A key the gateway keeps for itself is named as that; anything else is a typing error.
      if (field && !field.family) return refuse(`\`${key}\` is kept by the gateway itself and is not set by a person.`, "settings", key);
      const near = closest(key, known);
      return refuse(`There is no setting named \`${key}\`.${near ? ` Did you mean \`${near}\`?` : ""} \`npm run settings -- schema\` lists every key.`, "settings", key);
    }
    if (door === "tool") {
      const why = toolDoorRefusal(key);
      if (why) return refuse(`\`${key}\` is not changed by an agent: ${why}. ${TOOL_DOOR_ELSEWHERE}`, "settings", key);
    }
    reading.keys.push(key);
    if (Object.hasOwn(OPERATOR_KEYS, key)) {
      const read = OPERATOR_KEYS[key](value);
      if (typeof read === "string") return refuse(read, "settings", key);
      reading.operatorPatch[key] = read.store;
      continue;
    }
    if (value === null) {
      // `null` removes a secret. A plain setting has no "nothing": it takes a value.
      if (!field.secret) return refuse(`\`${key}\` needs a value: null only removes a stored secret.`, "settings", key);
      const write = field.write as GatewaySettingWrite | undefined;
      if (write?.kind === "secret" && !write.clear && write.empty !== "store") return refuse(`\`${key}\` cannot be removed here: replace it with a new value.`, "settings", key);
      if (write?.kind === "secret" && !write.clear) reading.body[key] = "";
      else reading.body[clearFlagOf(key)] = true;
      reading.removed.push(key);
      continue;
    }
    if (field.secret && (typeof value !== "string" || !value.trim().length)) {
      return refuse(`\`${key}\` is a secret: give its value as text, or null to remove the stored one.`, "settings", key);
    }
    reading.body[key] = value;
  }
  return reading;
}

// ── What a plan says ──────────────────────────────────────────────────────────────────────────
export interface SettingLine {
  key: string;
  secret: boolean;
  /** `same`: the document names what is already stored. */
  change: "set" | "replaced" | "removed" | "changed" | "same";
  /** A plain setting's values, as short JSON. Never present for a secret. */
  from?: string;
  to?: string;
  applies: GatewaySettingApplies;
  /** The document did not name this key: the save changes it because of one it did name. */
  follows?: boolean;
}
export interface PersonLine { id: string; name?: string; change: "new-admin" | "new-user" | "same" }
export interface LicenseLine { kind: string; label: string; change: "create" | "update"; default: boolean; id?: string }

export interface SetupPlan {
  ok: true;
  settings: SettingLine[];
  admins: PersonLine[];
  users: PersonLine[];
  engineLicenses: LicenseLine[];
  /** Settings among the changed ones that count only after the gateway restarts. */
  restartNeeded: string[];
}

const SHOWN = 160;
const shown = (value: unknown): string => {
  const text = value === undefined ? "(not set)" : JSON.stringify(value);
  return text.length > SHOWN ? `${text.slice(0, SHOWN)}…` : text;
};

interface PlannedSave { ok: true; patch: Record<string, unknown>; passwordChanged: boolean; passwordBefore: string }
type SaveRefusal = { ok: false; status: number; error: string; code?: string; stale?: true };
interface SaveCommitted { ok: true; changed: string[]; restartNeeded: string[]; defaultLicense?: unknown; workspaceSync?: unknown }
interface CommitOptions { actor: string; source: string; effectAuthor: string; operator: boolean; connectSlack?: boolean; slack?: unknown; effects: boolean }

// The save is the admin route's own module, loaded when a plan first needs it and never with
// this file: this file is in the import graph of every run (the agent's tool imports it), and
// the admin routes with their after-save effects are not.
interface SaveModule {
  planSettingsSave: (body: Record<string, unknown>, options: { operator: boolean }) => Promise<PlannedSave | SaveRefusal>;
  commitSettingsSave: (plan: PlannedSave, options: CommitOptions) => Promise<SaveCommitted | SaveRefusal>;
}
const saveModule = async (): Promise<SaveModule> => await import("../web/routes/settings.js") as unknown as SaveModule;
const writeModule = (): Promise<typeof import("../web/settings-write.ts")> => import("../web/settings-write.ts");
const planSave: SaveModule["planSettingsSave"] = async (body, options) => (await saveModule()).planSettingsSave(body, options);
const commitSave: SaveModule["commitSettingsSave"] = async (plan, options) => (await saveModule()).commitSettingsSave(plan, options);

interface SettingsPlanned { reading: SettingsReading; save: PlannedSave; lines: SettingLine[] }

async function planSettingsSection(section: Record<string, unknown>, door: SetupDoor): Promise<SettingsPlanned | SetupRefusal> {
  const reading = readSettingsSection(section, door, (await writeModule()).clearFlagOf);
  if ("ok" in reading) return reading;
  // The admin password is stored hashed, so it cannot be compared as other values are: a
  // document that names the password already in force changes nothing, and applying the same
  // document twice signs nobody out.
  const unchanged: string[] = [];
  const stored = storedSettings();
  if (typeof reading.body.adminPassword === "string" && typeof stored.adminPassword === "string" && stored.adminPassword
    && await (verifyPassword as (password: string, hash: string) => Promise<boolean>)(reading.body.adminPassword, stored.adminPassword)) {
    delete reading.body.adminPassword;
    unchanged.push("adminPassword");
  }
  const save = await planSave(reading.body, { operator: door === "terminal" });
  if (!save.ok) return refuse(save.error, "settings");
  // The keys no screen writes are stored by the same save, beside the form's own.
  Object.assign(save.patch, reading.operatorPatch);
  // A form's save leaves out a value its rule does not admit. A document is told instead: every
  // key it names must have been read into the save.
  for (const key of reading.keys) {
    if (unchanged.includes(key) || Object.hasOwn(save.patch, key)) continue;
    const field = fieldOf(key);
    const hint = expectedOf(field?.write);
    return refuse(`\`${key}\`: the value was not accepted${hint ? ` (${hint})` : ""}. Nothing was changed.`, "settings", key);
  }
  const lines: SettingLine[] = [];
  for (const key of reading.keys) {
    const field = fieldOf(key) as Readonly<GatewaySettingField>;
    const before = stored[key];
    const after = save.patch[key];
    if (unchanged.includes(key)) { lines.push({ key, secret: true, change: "same", applies: field.applies }); continue; }
    if (field.secret) {
      const had = typeof before === "string" && before.length > 0;
      const removed = reading.removed.includes(key);
      // A hashed secret (the admin password) never compares equal: a new value is a change.
      const same = removed ? !had : field.secret !== "hash" && before === after;
      lines.push({ key, secret: true, change: same ? "same" : removed ? "removed" : had ? "replaced" : "set", applies: field.applies });
      continue;
    }
    const same = isDeepStrictEqual(before, after) || (before === undefined && isDeepStrictEqual(field.default, after));
    // The agent's door shows the new value WHOLE: what an admin approves on the card is what is
    // stored (the tool refuses a batch whose card would not fit). Elsewhere a long value is cut.
    const to = door === "tool" ? JSON.stringify(after) ?? "(not set)" : shown(after);
    lines.push({ key, secret: false, change: same ? "same" : "changed", from: shown(before === undefined ? field.default : before), to, applies: field.applies });
  }
  // What the save changes on its own (a lower run limit lowers the reserved runs, a new default
  // license drops the old one's pool): shown as a change like any other, never applied unseen.
  for (const key of Object.keys(save.patch)) {
    if (reading.keys.includes(key) || unchanged.includes(key)) continue;
    const field = fieldOf(key);
    if (!field || field.secret) continue;
    const before = stored[key], after = save.patch[key];
    if (isDeepStrictEqual(before, after) || (before === undefined && (after === undefined || isDeepStrictEqual(field.default, after)))) continue;
    if (before === undefined && field.default === undefined && (after === "" || after === null)) continue;
    const to = door === "tool" ? JSON.stringify(after) ?? "(not set)" : shown(after);
    lines.push({ key, secret: false, change: "changed", from: shown(before === undefined ? field.default : before), to, applies: field.applies, follows: true });
  }
  if (door === "tool") {
    // The card must name everything an approval changes, and a setting closed to this door stays
    // closed when another setting would change it.
    const follower = lines.find((line) => line.follows);
    if (follower) {
      const closed = toolDoorRefusal(follower.key);
      if (closed) return refuse(`This would also change \`${follower.key}\`, which is not changed by an agent: ${closed}. ${TOOL_DOOR_ELSEWHERE}`, "settings", follower.key);
      return refuse(`This would also change \`${follower.key}\` (${follower.from} → ${follower.to}). Name \`${follower.key}\` in the same call with that value, so the approval card shows it.`, "settings", follower.key);
    }
  }
  return { reading, save, lines };
}

/** What a declared rule expects, in a few words, for a refusal. */
function expectedOf(write: GatewaySettingWrite | undefined): string {
  if (!write) return "";
  switch (write.kind) {
    case "boolean": return "true or false";
    case "integer": return `a whole number from ${write.min} to ${write.max}`;
    case "number": return "a number";
    case "choice": return `one of: ${write.values.join(", ")}`;
    case "string": return "text";
    case "list": return "a list of text values";
    case "secret": return "text; an empty value keeps the stored secret, null removes it";
    // A key whose rule is code of its own: the table's type is what can be said in a word.
    default: return "";
  }
}

type UserRecord = { isAdmin?: boolean; approved?: boolean; name?: string } | null;
const userOf = getUser as (id: string) => Promise<UserRecord>;

async function planPeople(setup: SetupDocument): Promise<{ admins: PersonLine[]; users: PersonLine[] }> {
  const admins: PersonLine[] = [], users: PersonLine[] = [];
  for (const person of setup.admins || []) {
    const current = await userOf(person.id);
    admins.push({ ...person, change: current?.isAdmin ? "same" : "new-admin" });
  }
  for (const person of setup.users || []) {
    if ((setup.admins || []).some((admin) => admin.id === person.id)) continue;
    const current = await userOf(person.id);
    users.push({ ...person, change: current?.approved || current?.isAdmin ? "same" : "new-user" });
  }
  return { admins, users };
}

type LicenseRecord = { id: string; kind: string; label: string; harness?: string; type?: string; verification?: unknown };
const licenseRecords = (): LicenseRecord[] => (listLicenseRecords as () => LicenseRecord[])();
const sameLicense = (record: LicenseRecord, license: SetupLicense): boolean => record.kind === license.kind && String(record.label || "").toLowerCase() === license.label.toLowerCase();

function planLicenses(setup: SetupDocument): LicenseLine[] | SetupRefusal {
  const catalog = (licenseCatalog as () => { kinds?: { id: string; available?: boolean; label?: string }[] })();
  const kinds = Array.isArray(catalog?.kinds) ? catalog.kinds : [];
  const lines: LicenseLine[] = [];
  for (const license of setup.engineLicenses || []) {
    const kind = kinds.find((entry) => entry.id === license.kind);
    if (!kind) return refuse(`\`engineLicenses\` "${license.label}": "${license.kind}" is not a license kind. The kinds are: ${kinds.filter((entry) => entry.available !== false).map((entry) => entry.id).join(", ")}.`, "engineLicenses");
    if (kind.available === false) return refuse(`\`engineLicenses\` "${license.label}": ${kind.label || kind.id} licenses are not available in this release.`, "engineLicenses");
    const existing = licenseRecords().find((record) => sameLicense(record, license));
    lines.push({ kind: license.kind, label: license.label, change: existing ? "update" : "create", default: license.default === true, ...(existing ? { id: existing.id } : {}) });
  }
  return lines;
}

const DOOR_SECTIONS_REFUSAL = "People and engine licenses are not changed by an agent. Use the admin dashboard, or `npm run settings` on the gateway machine.";

/**
 * What applying a document would do, with nothing stored. A refusal names the first thing that
 * cannot be applied; a plan with every line `same` changes nothing.
 */
export async function planSetup(setup: SetupDocument, { door }: { door: SetupDoor }): Promise<SetupPlan | SetupRefusal> {
  const planned = await planAll(setup, door);
  return "ok" in planned ? planned : planned.plan;
}

interface PlannedSetup { plan: SetupPlan; settings: SettingsPlanned | null }

async function planAll(setup: SetupDocument, door: SetupDoor): Promise<PlannedSetup | SetupRefusal> {
  if (door === "tool" && (setup.admins?.length || setup.users?.length || setup.engineLicenses?.length)) return refuse(DOOR_SECTIONS_REFUSAL);
  const settings = setup.settings && Object.keys(setup.settings).length ? await planSettingsSection(setup.settings, door) : null;
  if (settings && "ok" in settings) return settings;
  const people = await planPeople(setup);
  const licenses = planLicenses(setup);
  if (!Array.isArray(licenses)) return licenses;
  const lines = settings?.lines || [];
  const restartNeeded = lines.filter((line) => line.change !== "same" && line.applies === "restart").map((line) => line.key);
  return { settings, plan: { ok: true, settings: lines, admins: people.admins, users: people.users, engineLicenses: licenses, restartNeeded } };
}

// ── Applying ──────────────────────────────────────────────────────────────────────────────────
export interface SetupApplied {
  ok: true;
  settings: SettingLine[];
  /** The setting keys whose stored value moved. */
  changed: string[];
  restartNeeded: string[];
  admins: PersonLine[];
  users: PersonLine[];
  engineLicenses: (LicenseLine & { id: string; verified?: boolean; note?: string })[];
  /** What happened beside the stored change, in words (a skill sync, a license that needs a sign-in). */
  notes: string[];
}
/** A document applied in part: what was stored before the step that failed. */
export type SetupPartial = SetupRefusal & { applied: Partial<SetupApplied> };

export interface ApplyOptions {
  door: SetupDoor;
  /** Who the audit rows name: the operator's terminal, or the admin who approved the agent's card. */
  actor: string;
  /** The tool door: the admin whose turn asked for the change (the actor is who approved it). */
  requestedBy?: string;
  source: string;
  /** The live Slack manager, when the caller has one to reconnect. */
  slack?: unknown;
  connectSlack?: boolean;
  /** False while no gateway runs: stored and audited, the effects left to the next boot. */
  effects?: boolean;
  verify?: (id: string) => Promise<{ verification?: { ok?: boolean; verified?: boolean; message?: string } | null }>;
}

const USER_LIMIT_CODE = "license_registration_limit";

async function applyPeople(plan: SetupPlan, options: ApplyOptions): Promise<void> {
  const approve = async (person: PersonLine, admin: boolean): Promise<void> => {
    if (person.change === "same" && !person.name) return;
    const patch = { ...(person.name ? { name: person.name } : {}), ...(admin ? { isAdmin: true } : {}) };
    if (person.change === "same") { await (setUser as (id: string, patch: object) => Promise<unknown>)(person.id, patch); return; }
    // The same write, with the same audit event, as the Users page's approval.
    await setManualUserApproval(person.id, { approved: true, decidedBy: options.actor, source: options.source, patch });
    if (admin) await logEvent("user_admin_granted", { author: person.id, decidedBy: options.actor, source: options.source });
  };
  for (const person of plan.admins) await approve(person, true);
  for (const person of plan.users) await approve(person, false);
}

async function applyLicenses(setup: SetupDocument, options: ApplyOptions, applied: SetupApplied): Promise<void> {
  const verify = options.verify || (verifyLicense as NonNullable<ApplyOptions["verify"]>);
  for (const license of setup.engineLicenses || []) {
    const { default: makeDefault, kind, ...fields } = license;
    const existing = licenseRecords().find((record) => sameLicense(record, license));
    const record = existing
      ? (updateLicense as unknown as (id: string, fields: object) => LicenseRecord)(existing.id, fields)
      : (createLicense as unknown as (fields: object) => LicenseRecord)({ kind, ...fields });
    await logEvent(existing ? "engine_license_changed" : "engine_license_added", {
      license: record.id, harness: record.harness, kind: record.kind, type: record.type, name: record.label,
      // Which fields the document named, and for a credential only THAT it named one.
      ...(existing ? { changed: Object.keys(fields).filter((key) => key !== "label") } : {}),
      author: options.actor, source: options.source,
    });
    const line: SetupApplied["engineLicenses"][number] = { kind, label: record.label, change: existing ? "update" : "create", default: makeDefault === true, id: record.id };
    if ((isProviderKind as (kind: string) => boolean)(record.kind)) {
      // A provider license is checked against its server as soon as it is stored, as on the page.
      const verdict = (await verify(record.id).catch(() => null))?.verification || null;
      line.verified = Boolean(verdict?.ok);
      if (!verdict?.ok) line.note = verdict?.message ? String(verdict.message).slice(0, 300) : "It could not be verified against its server just now.";
    } else {
      line.note = "It still needs its sign-in: open Engine licenses in the admin dashboard, or run the sign-in command it shows on the gateway machine.";
    }
    applied.engineLicenses.push(line);
    if (makeDefault === true && line.verified === false) {
      line.default = false;
      applied.notes.push(`${record.label} was not made the gateway's default: it could not be verified. Fix it and apply the document again.`);
    } else if (makeDefault === true) {
      await (makeDefaultLicense as (id: string, options: { author: string }) => Promise<unknown>)(record.id, { author: options.actor });
      applied.notes.push(`${record.label} is now the gateway's default license.`);
    }
  }
}

/**
 * Apply a document: everything is planned first, so a document with a refusable part stores
 * nothing; then settings, people, licenses, in that order. A step that fails after an earlier one
 * was stored answers with what was applied (a license is validated in full only when it is
 * written), never as if nothing happened.
 */
export async function applySetup(setup: SetupDocument, options: ApplyOptions): Promise<SetupApplied | SetupRefusal | SetupPartial> {
  const planned = await planAll(setup, options.door);
  if ("ok" in planned) return planned;
  const { plan, settings } = planned;
  const applied: SetupApplied = { ok: true, settings: plan.settings, changed: [], restartNeeded: [], admins: plan.admins, users: plan.users, engineLicenses: [], notes: [] };
  const partial = (error: string, section: SetupSection, done: Partial<SetupApplied>): SetupPartial => ({ ...refuse(error, section), applied: done });
  if (settings) {
    const before = { ...storedSettings() };
    try {
      const saved = await commitSave(settings.save, {
        actor: options.actor, source: options.source, effectAuthor: options.actor, operator: options.door === "terminal",
        connectSlack: options.connectSlack, slack: options.slack, effects: options.effects !== false,
      });
      if (!saved.ok) return refuse(saved.error, "settings");
      applied.changed = [...saved.changed];
      applied.restartNeeded = [...saved.restartNeeded];
      if (saved.workspaceSync) applied.notes.push("The organization's skills were synchronized into the work folders.");
      if (saved.defaultLicense) applied.notes.push("The gateway default moved: conversations and threads that follow it run on the new default from their next message.");
    } catch (error) {
      // The save stores first and runs its follow-up steps after (a reconnect, a workspace
      // sync): a step that throws has not undone the write, and the answer must not say it has.
      const { changedSettingKeys, restartNeededOf } = await writeModule();
      const moved = changedSettingKeys(settings.save.patch, before, storedSettings());
      const words = String((error as Error)?.message || error).slice(0, 300);
      if (!moved.length) return refuse(`The settings could not be saved: ${words}`, "settings");
      applied.changed = moved;
      applied.restartNeeded = restartNeededOf(moved);
      applied.notes.push(`The settings were stored, but a step after the save failed: ${words}`);
    }
  }
  try {
    await applyPeople(plan, options);
  } catch (error) {
    const limit = (error as { code?: string })?.code === USER_LIMIT_CODE;
    return partial(limit ? `The product license does not allow another user: ${(error as Error).message}` : `A person could not be saved: ${(error as Error)?.message || error}`, "admins", { settings: applied.settings, changed: applied.changed });
  }
  try {
    await applyLicenses(setup, options, applied);
  } catch (error) {
    const words = error instanceof EngineLicenseError || (error as { statusCode?: number })?.statusCode ? (error as Error).message : `A license could not be saved: ${(error as Error)?.message || error}`;
    return partial(words, "engineLicenses", { settings: applied.settings, changed: applied.changed, admins: applied.admins, users: applied.users, engineLicenses: applied.engineLicenses });
  }
  const touched = applied.changed.length || plan.admins.some((line) => line.change !== "same") || plan.users.some((line) => line.change !== "same") || applied.engineLicenses.length;
  if (touched) {
    // One row for the document as a whole: names and ids only, never a value.
    await logEvent("gateway_setup_applied", {
      settings: applied.changed, admins: plan.admins.filter((line) => line.change !== "same").map((line) => line.id),
      users: plan.users.filter((line) => line.change !== "same").map((line) => line.id), licenses: applied.engineLicenses.map((line) => line.id),
      actor: options.actor, author: options.actor, source: options.source, running: options.effects !== false,
      ...(options.requestedBy ? { requestedBy: options.requestedBy } : {}),
    });
  }
  return applied;
}

// ── Reading: the schema, the current values, an export ────────────────────────────────────────
export interface SettingFact {
  key: string;
  type: string;
  section: string;
  applies: GatewaySettingApplies;
  secret: boolean;
  /** What a value looks like, in a few words. */
  expects: string;
  /** Why the agent's tool does not change it; "" when it may. */
  agent: string;
}
export interface SettingValueRow extends SettingFact {
  /** A secret: whether one is stored. Never a value. */
  configured?: boolean;
  /** A plain setting: what is stored, or its declared default when nothing is. */
  value?: unknown;
  stored: boolean;
}

/** Every setting a document may name, with its facts and never a value. */
export function setupSchema(): SettingFact[] {
  return settableKeys().map((key) => {
    const field = fieldOf(key) as Readonly<GatewaySettingField>;
    return {
      key, type: field.type, section: field.section, applies: field.applies, secret: Boolean(field.secret),
      expects: Object.hasOwn(OPERATOR_KEYS, key) ? OPERATOR_EXPECTS[key] : expectedOf(field.write) || TYPE_WORDS[field.type] || field.type,
      agent: toolDoorRefusal(key),
    };
  });
}
const TYPE_WORDS: Readonly<Record<string, string>> = Object.freeze({
  string: "text", boolean: "true or false", integer: "a whole number", number: "a number", list: "a list",
  record: "an object (the admin Settings page shows its shape)", mixed: "a value or a list (the admin Settings page shows its shape)",
});
const OPERATOR_EXPECTS: Readonly<Record<string, string>> = Object.freeze({
  bindHost: "an IP address or host name the dashboard listens on (default: this machine only)",
  fsRoot: "the absolute path of an existing directory",
  updateChecks: "one of: auto, full",
});

/** The current settings: a plain one with its value, a secret with whether one is stored. */
export function setupValues(keys: readonly string[] = []): SettingValueRow[] | SetupRefusal {
  const known = settableKeys();
  for (const key of keys) {
    if (!known.includes(key)) {
      const near = closest(key, known);
      return refuse(`There is no setting named \`${key}\`.${near ? ` Did you mean \`${near}\`?` : ""}`, "settings", key);
    }
  }
  const stored = storedSettings();
  return setupSchema().filter((fact) => !keys.length || keys.includes(fact.key)).map((fact) => {
    const has = Object.hasOwn(stored, fact.key) && stored[fact.key] !== undefined;
    if (fact.secret) return { ...fact, stored: has, configured: typeof stored[fact.key] === "string" && (stored[fact.key] as string).length > 0 };
    return { ...fact, stored: has, value: has ? stored[fact.key] : fieldOf(fact.key)?.default };
  });
}

const envNameOf = (key: string): string => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toUpperCase();

/**
 * The current setup as a document a person can apply elsewhere: every stored plain setting with
 * its value, every stored secret as a reference to an environment variable to fill in
 * (`{ "fromEnv": "…" }`, never the value), the organization admins and approved users, and the
 * added engine licenses without their credentials.
 */
export async function exportSetup(): Promise<SetupDocument & { settings: Record<string, unknown> }> {
  const stored = storedSettings();
  const settings: Record<string, unknown> = {};
  for (const key of settableKeys()) {
    if (!Object.hasOwn(stored, key) || stored[key] === undefined) continue;
    if (isSecret(key)) {
      if (typeof stored[key] === "string" && (stored[key] as string).length > 0) settings[key] = { fromEnv: envNameOf(key) };
      continue;
    }
    settings[key] = stored[key];
  }
  const everyone = Object.entries(await (getUsers as () => Promise<Record<string, NonNullable<UserRecord>>>)() || {});
  const person = ([id, user]: [string, NonNullable<UserRecord>]): SetupPerson => ({ id, ...(user.name ? { name: user.name } : {}) });
  // One variable name per license secret: valid as a name whatever the label, and never shared.
  const taken = new Set<string>();
  const licenseEnvName = (label: string, key: string): string => {
    const base = `LICENSE_${envNameOf(label)}_${envNameOf(key)}`.replace(/_+/g, "_");
    let name = base;
    for (let n = 2; taken.has(name); n += 1) name = `${base}_${n}`;
    taken.add(name);
    return name;
  };
  const engineLicenses = licenseRecords().map((record) => {
    const plain = Object.fromEntries(Object.entries(record).filter(([key, value]) => LICENSE_FIELDS.includes(key) && !LICENSE_SECRET_FIELDS.includes(key) && key !== "default" && value !== "" && value !== undefined && value !== null));
    const secrets = Object.fromEntries(LICENSE_SECRET_FIELDS.filter((key) => typeof (record as unknown as Record<string, unknown>)[key] === "string" && (record as unknown as Record<string, string>)[key].length > 0)
      .map((key) => [key, { fromEnv: licenseEnvName(record.label, key) }]));
    return { ...plain, ...secrets } as SetupLicense;
  });
  return {
    settings,
    admins: everyone.filter(([, user]) => user.isAdmin).map(person),
    users: everyone.filter(([, user]) => user.approved && !user.isAdmin).map(person),
    engineLicenses,
  };
}

/** What a gateway still lacks before people can use it, in words. Facts only, never a value. */
export async function setupReadiness(): Promise<string[]> {
  const missing: string[] = [];
  if (!(hasSlackConfig as () => boolean)() && !(hasTeamsConfig as () => boolean)() && !(hasGoogleChatConfig as () => boolean)()) {
    missing.push("No chat system is configured: for Slack set slackBotToken, slackAppToken and slackSigningSecret.");
  }
  const users = Object.values(await (getUsers as () => Promise<Record<string, NonNullable<UserRecord>>>)() || {});
  if (!users.some((user) => user.isAdmin)) missing.push("No organization admin yet: name one under \"admins\" (for Slack, the member id that starts with U).");
  if (!(getAdminPassword as () => string)() && !(passkeysConfigured as () => boolean)()) missing.push("No admin dashboard password is set (adminPassword).");
  return missing;
}
