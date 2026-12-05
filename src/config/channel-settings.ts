// The channel record's field table — one home for "which settings does a conversation have, what
// does a new one start with, which of them are policy (audited) and which must never ride a
// listing?".
//
// The record is the JSON `data` blob of a `channel_meta` row and stays one: a stored field this
// table does not declare is kept and round-trips untouched, exactly as before, so a field still
// needs no migration. What the table replaces is the restating of the field list: the defaults
// (`defaultChannelMeta` in ./store.js), the audited keys (./channel-audit.js) and the listing mask
// (web/routes/channels.js) are all read from it.
//
// This module imports nothing, so anything — the authorization rules in gateway/modes.js included —
// can read it without closing a cycle. The one writer that also audits is
// ./channel-settings-service.ts.
//
// It is not yet exhaustive: it declares every field that has a default, an audit entry or a listing
// rule. Other stored fields (lifecycle flags, workspace links, the secrets' own modes…) are typed
// only through the index signature below until their owners declare them here.

/** Who a new record is for. `platform` arrives already resolved to a known chat system. */
export interface ChannelIdentity {
  channelId: string;
  name?: string | null;
  type?: string | null;
  isDM?: unknown;
  platform: string;
}

/**
 * One conversation's stored settings. Every declared field is optional on a STORED record (rows
 * written before a field existed do not carry it); `channelSettingsDefaults` returns the complete
 * starting record.
 */
export interface ChannelSettings {
  channelId?: string;
  name?: string;
  type?: string;
  isDM?: boolean;
  platform?: string;
  monthlySpendingLimitUSD?: number | null;
  access?: string;
  manageAccess?: string;
  managers?: string[];
  profile?: string;
  allowedUsers?: string[];
  /** The named members the roster seed put there and no manager ticked (./named-members.ts). */
  seededUsers?: string[];
  /** The ONE list of selected catalog connections (./connection-list.ts). */
  allowedMcps?: unknown[];
  allowedChannelCodexMcps?: unknown[];
  skills?: string[];
  skillTemplate?: string;
  adminMode?: boolean;
  allowBash?: boolean;
  allowNetwork?: boolean;
  autoMode?: boolean;
  cleanMode?: boolean;
  skillRuntimeSwap?: boolean;
  memory?: boolean;
  engine?: string;
  licensePool?: "" | "any" | string[];
  codexAuthSource?: string;
  approvedTools?: string[];
  workDir?: string;
  extraFolders?: { path: string; mode: string }[];
  syncDriveFolder?: string;
  composioToken?: string;
  makeToolboxUrl?: string;
  makeToolboxKey?: string;
  model?: string;
  effort?: string;
  template?: string;
  dmUserId?: string;
  rawNetwork?: boolean;
  egressRawHosts?: string[];
  egressPrivateHosts?: string[];
  approvedEngines?: string[];
  runtime?: string;
  excludedUsers?: string[];
  sshUsers?: string[];
  env?: Record<string, unknown>;
  customMcps?: unknown[];
  emailAccounts?: unknown[];
  /** Any stored field the table does not declare. Kept as stored. */
  [field: string]: unknown;
}

/** The shape of a value, for readers that render or diff it. Describes; validates nothing. */
export type ChannelSettingType = "string" | "boolean" | "number" | "list" | "record" | "mixed";

/**
 * How a field leaves the process in a listing (`/api/channels` and every save response):
 *   masked    — a secret: the value is blanked and `has<Name>` + `<name>Last4` stand in for it;
 *   omitted   — never listed at all;
 *   projected — holds secrets inside a structure: replaced by its own safe projection, and blanked
 *               when the lister supplies none.
 * Absent = listed as stored.
 */
export type ChannelSettingListing = "masked" | "omitted" | "projected";

export interface ChannelSettingField {
  name: string;
  type: ChannelSettingType;
  /** Present = a new record carries the field, with this value. Called per record: never shared. */
  default?: (identity: ChannelIdentity) => unknown;
  /** A change to it is policy: it is written to the `channel_meta_changed` audit event. */
  audited?: true;
  listing?: ChannelSettingListing;
}

// Order is the key order of a new record. Append; a field's position is part of what is stored.
export const CHANNEL_SETTINGS_FIELDS: readonly Readonly<ChannelSettingField>[] = Object.freeze([
  { name: "channelId", type: "string", default: (who) => who.channelId },
  { name: "name", type: "string", default: (who) => who.name ?? who.channelId },
  { name: "type", type: "string", default: (who) => who.type ?? "channel" },
  { name: "isDM", type: "boolean", default: (who) => Boolean(who.isDM) },
  // The chat surface. Read through platformOr()/capabilitiesFor() — never compared to a literal.
  { name: "platform", type: "string", default: (who) => who.platform },
  // null = unlimited; admin UI only, per UTC calendar month
  { name: "monthlySpendingLimitUSD", type: "number", default: () => null, audited: true },
  // who can USE the channel: "approved" | "admins" | "none" (set from the gateway default at join).
  // Read through channelAccessOf below. Only approved users and admins are ever admitted.
  { name: "access", type: "string", default: () => "approved", audited: true },
  // Who can MANAGE this channel (modes, network, MCP servers, secrets' modes) from chat:
  // "admins" | "members" | "custom". Approved members by default (operator decision 2026-10-07:
  // approved users are vetted by the operator, and a channel whose members cannot change their
  // own settings stalls on an admin for every switch). Rows stored before this default keep the
  // value they hold; a missing field reads as LEGACY_MANAGE_ACCESS (manageAccessOf below).
  { name: "manageAccess", type: "string", default: () => "members", audited: true },
  // when manageAccess="custom": Slack user ids allowed to manage this channel.
  { name: "managers", type: "list", default: () => [], audited: true },
  // capability preset: read|worker|auto|full|lean|custom (see modes.js); expands to the flags below
  // on save. undefined/legacy channels derive it from the flags.
  { name: "profile", type: "string", default: (who) => (who.isDM ? undefined : "read"), audited: true },
  // The channel's NAMED MEMBERS (the stored name predates the model): admins and approved users
  // who may use the agent here whatever the policy. It never admits an unapproved person.
  { name: "allowedUsers", type: "list", default: () => [], audited: true },
  // The conversation's ONE list of selected catalog connections, whichever harness runs
  // (./connection-list.ts): each entry carries the descriptor of every harness catalog it was
  // chosen from, and the engine adapter reports which of them it cannot serve. Both built-in
  // Composio identities, the Make toolbox and custom connections are separate. The retired
  // per-harness twin `allowedCodexMcps` is folded into this list on every read and write.
  { name: "allowedMcps", type: "list", default: () => [], audited: true },
  // Optional servers for the channel account only.
  { name: "allowedChannelCodexMcps", type: "list", default: () => [] },
  // skills added to this conversation (on top of its skill template); audited as a count
  { name: "skills", type: "list", default: () => [], audited: true },
  // slug of the skill template this conversation follows ("" = none)
  { name: "skillTemplate", type: "string", default: () => "", audited: true },
  // channel-level escalation (still also requires an admin author)
  { name: "adminMode", type: "boolean", default: () => false, audited: true },
  // allow Bash + file-edit tools, still confined to the folder by the sandbox
  { name: "allowBash", type: "boolean", default: () => false, audited: true },
  // allow sandbox network egress (to the configured domains) for git/gh/curl
  { name: "allowNetwork", type: "boolean", default: () => false, audited: true },
  // autonomous: auto-approve permission prompts (no Slack buttons); still sandboxed
  { name: "autoMode", type: "boolean", default: () => false, audited: true },
  // run bare: no MCP servers (gateway/composio/skills), no skills, no favorites block
  { name: "cleanMode", type: "boolean", default: () => false, audited: true },
  // let a skill's declared preferred model switch the turn's engine/model (src/gateway/skill-runtime.js)
  { name: "skillRuntimeSwap", type: "boolean", default: () => false, audited: true },
  // folder-scoped MEMORY.md: undefined = use the gateway default; true/false to override
  { name: "memory", type: "boolean", default: () => undefined },
  // per-channel license: "" = use the global default, or an engine id (a harness's license)
  { name: "engine", type: "string", default: () => "", audited: true },
  // more licenses of that harness to move to when it fails: "" | "any" | [ids]
  { name: "licensePool", type: "mixed", default: () => "", audited: true },
  // gateway login, or a separate host-side login for this channel
  { name: "codexAuthSource", type: "string", default: () => "gateway", audited: true },
  // tool names "approved forever" here — auto-approved without a prompt
  { name: "approvedTools", type: "list", default: () => [] },
  // custom absolute path to run Claude in (empty = the default gateway folder)
  { name: "workDir", type: "string", default: () => "", audited: true },
  // admin-declared additional host folders mounted beside it: [{ path, mode: "rw"|"ro" }] (src/gateway/extra-folders.js)
  { name: "extraFolders", type: "list", default: () => [], audited: true },
  // Google Drive folder link to 2-way sync (scheduled) with this channel's working folder (empty = off)
  { name: "syncDriveFolder", type: "string", default: () => "", audited: true },
  // shared `composio` token; personal `composio-user` remains available too
  { name: "composioToken", type: "string", default: () => "", listing: "masked" },
  // per-channel Make MCP toolbox server URL (key stays separate)
  { name: "makeToolboxUrl", type: "string", default: () => "" },
  // per-channel Make MCP toolbox Bearer key
  { name: "makeToolboxKey", type: "string", default: () => "", listing: "masked" },
  // model override for this channel (empty = engine default)
  { name: "model", type: "string", default: () => "", audited: true },
  // reasoning effort for this channel: none|low|medium|high|xhigh|max (engine-specific)
  { name: "effort", type: "string", default: () => "", audited: true },
  // DMs: "user"|"admin" org template, or "custom" (use own fields)
  { name: "template", type: "string", default: (who) => (who.isDM ? "user" : ""), audited: true },
  // for DMs: the Slack user id of the peer (for name resolution)
  { name: "dmUserId", type: "string", default: () => "" },

  // ── No default: absent from a record until something sets them ──────────────────────────────
  // raw sockets on the open bridge beside the egress proxy (admin escape)
  { name: "rawNetwork", type: "boolean", audited: true },
  // hosts whose SSH/Postgres ports get a raw tunnel through the proxy
  { name: "egressRawHosts", type: "list", audited: true },
  // admin-approved private/loopback host:port@pinned-address destinations
  { name: "egressPrivateHosts", type: "list", audited: true },
  // Enterprise channel harness approval policy
  { name: "approvedEngines", type: "list", audited: true },
  // where a turn runs, when a channel pins it
  { name: "runtime", type: "string", audited: true },
  // approved members taken out of this channel
  { name: "excludedUsers", type: "list", audited: true },
  // who may open an SSH session into this channel's container
  { name: "sshUsers", type: "list", audited: true },
  // Moved to user records; a row that still carries it never lists it.
  { name: "nudges", type: "mixed", listing: "omitted" },
  // The per-channel environment secrets (./channel-env.js): write-only, listed by NAME as `envVars`.
  { name: "env", type: "record", listing: "omitted" },
  // Name, server name, URL and last4 only — the token is write-only (gateway/custom-mcps.js).
  { name: "customMcps", type: "list", listing: "projected" },
  // Servers, users and "has password" only — passwords are write-only (gateway/email-accounts.js).
  { name: "emailAccounts", type: "list", listing: "projected" },
] satisfies ChannelSettingField[]);

type Fields = readonly Readonly<ChannelSettingField>[];

/** The complete record a new conversation starts with, in the table's key order. */
export function channelSettingsDefaults(identity: ChannelIdentity, fields: Fields = CHANNEL_SETTINGS_FIELDS): ChannelSettings {
  const record: ChannelSettings = {};
  for (const field of fields) {
    if (field.default) record[field.name] = field.default(identity);
  }
  return record;
}

/** Names of the fields whose changes are policy, in table order. */
export function auditedChannelSettings(fields: Fields = CHANNEL_SETTINGS_FIELDS): string[] {
  return fields.filter((field) => field.audited).map((field) => field.name);
}

// ── Listing mask ──────────────────────────────────────────────────────────────────────────────
// The three parts a lister spreads over the stored record. They are separate because their
// position among the lister's own keys is part of the response it has always sent.

/** `{ name: undefined }` for every field that is never listed. */
export function omittedListingFields(fields: Fields = CHANNEL_SETTINGS_FIELDS): Record<string, undefined> {
  const out: Record<string, undefined> = {};
  for (const field of fields) if (field.listing === "omitted") out[field.name] = undefined;
  return out;
}

/**
 * For every secret field: the value blanked, with `has<Name>` and `<name>Last4` beside it — the
 * only shape a secret takes in a listing. Flagging a field `listing: "masked"` is all it takes.
 */
export function maskedSecretFields(meta: ChannelSettings | null | undefined, fields: Fields = CHANNEL_SETTINGS_FIELDS): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.listing !== "masked") continue;
    const value = meta?.[field.name];
    out[field.name] = undefined;
    out[`has${field.name[0].toUpperCase()}${field.name.slice(1)}`] = Boolean(value);
    out[`${field.name}Last4`] = value ? String(value).slice(-4) : "";
  }
  return out;
}

/**
 * For every field that holds secrets inside a structure: its safe projection. A field with no
 * projection supplied is blanked — it fails closed instead of riding out as stored.
 */
export function projectedListingFields(
  meta: ChannelSettings | null | undefined,
  projections: Record<string, (value: unknown) => unknown>,
  fields: Fields = CHANNEL_SETTINGS_FIELDS,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.listing !== "projected") continue;
    out[field.name] = Object.hasOwn(projections, field.name) ? projections[field.name](meta?.[field.name]) : undefined;
  }
  return out;
}

// ── Who can manage: the legacy default ────────────────────────────────────────────────────────
// A NEW record says "members" (the table above). A record stored before that field existed says
// nothing, and nothing means gateway admins only — relaxing it was opt-in per channel.
export const LEGACY_MANAGE_ACCESS = "admins";

/** A record's manage policy: its stored value, or the legacy default when it holds none. */
// Who can USE a conversation, as the one normalising reader of `access`. A record without the
// field reads "approved". So does a stored "everyone": that mode (every member, approved or not)
// was retired when unapproved people stopped being admitted anywhere, and the store rewrites it on
// the record's next read or write (config/store.js).
export const CHANNEL_ACCESS_MODES: readonly string[] = Object.freeze(["approved", "admins", "none"]);
export function channelAccessOf(meta: ChannelSettings | null | undefined): string {
  const access = meta?.access;
  return typeof access === "string" && CHANNEL_ACCESS_MODES.includes(access) ? access : "approved";
}

export function manageAccessOf(meta: ChannelSettings | null | undefined): string {
  return meta?.manageAccess || LEGACY_MANAGE_ACCESS;
}
