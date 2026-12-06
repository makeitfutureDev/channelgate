// GET /api/settings/schema: what the admin Settings page needs to know about each key the settings
// form writes, read from the gateway settings table (src/config/gateway-settings.ts) — never a
// value. One descriptor per key, in table order, each built from an explicit allow-list of the
// declaration's metadata: its name, type, section, from when a change counts, who may change it,
// the Enterprise feature it needs, its secret KIND, where GET /api/settings lists it, and the
// parser facts a form control needs. A declaration is never spread into the answer, so a fact
// added to the table later (a default, an environment variable's name, a pattern) stays out until
// it is named here on purpose. Defaults are left out because a secret's default could be one.
//
// A family (one declaration for many keys) is expanded into the keys the form writes today,
// through the same live sources the listing and the save read: the per-engine default model and
// effort keys of every registered engine (an added license included, config/engine-licenses.js),
// and the Qwen providers' key and endpoint, for each provider not removed.
//
// Imports only config and engine code: no chat system, no web state.
import { GATEWAY_SETTINGS_FIELDS, gatewaySettingField, gatewaySettingListing, type GatewaySecretKind, type GatewaySettingApplies, type GatewaySettingAuthority, type GatewaySettingField, type GatewaySettingSection, type GatewaySettingType } from "../config/gateway-settings.ts";
import { ENGINES, getSettings } from "../config/settings.js";
import { adapterOr, isRemovedLicense } from "../engines/registry.js";
import { QWEN_PROVIDERS } from "../engines/qwen.js";

/** Where GET /api/settings lists a key: the value's path, or a secret's presence (and last four). */
export type GatewaySettingSchemaListing = { path: string } | { has: string; last4?: string } | "omitted";

/** What a form control needs to know about how a save reads the key (src/web/settings-write.ts). */
export interface GatewaySettingSchemaWrite {
  kind: "boolean" | "integer" | "number" | "choice" | "string" | "list" | "secret" | "custom";
  min?: number;
  max?: number;
  values?: string[];
  maxLength?: number;
  /** A secret's clear flag (`clear<Name>: true` removes the stored value). */
  clear?: string;
}

export interface GatewaySettingSchemaField {
  name: string;
  type: GatewaySettingType;
  section: GatewaySettingSection;
  applies: GatewaySettingApplies;
  authority: GatewaySettingAuthority;
  entitlement?: string;
  secret?: GatewaySecretKind;
  listing: GatewaySettingSchemaListing;
  write: GatewaySettingSchemaWrite;
}

export interface GatewaySettingsSchema {
  fields: GatewaySettingSchemaField[];
}

const SECRET_KINDS: readonly GatewaySecretKind[] = ["revealable", "write-only", "hash"];

// The body flag that empties a secret's box (src/web/settings-write.ts clearFlagOf; the test
// holds the two to the same answer).
const clearFlagOf = (name: string): string => `clear${name[0].toUpperCase()}${name.slice(1)}`;

function listingOf(field: Readonly<GatewaySettingField>): GatewaySettingSchemaListing {
  const listing = gatewaySettingListing(field);
  if (listing === "omitted") return "omitted";
  if ("path" in listing) return { path: listing.path };
  return listing.last4 === undefined ? { has: listing.has } : { has: listing.has, last4: listing.last4 };
}

function writeOf(name: string, field: Readonly<GatewaySettingField>): GatewaySettingSchemaWrite {
  const write = field.write;
  // An added license's default model and effort have no parser of their own: the handler reads
  // them in its per-engine loop, like every engine's default.
  if (!write) return { kind: "custom" };
  switch (write.kind) {
    case "integer": return { kind: "integer", min: write.min, max: write.max };
    case "number": return { kind: "number", ...(write.min === undefined ? {} : { min: write.min }), ...(write.above === undefined ? {} : { above: write.above }),
      ...(write.max === undefined ? {} : { max: write.max }), ...(write.cap === undefined ? {} : { cap: write.cap }), ...(write.floor ? { integer: true } : {}) };
    case "choice": return { kind: "choice", values: [...write.values] };
    case "string": return { kind: "string", ...(write.maxLength === undefined ? {} : { maxLength: write.maxLength }) };
    case "list": return { kind: "list", ...(write.max === undefined ? {} : { max: write.max }) };
    case "secret": return { kind: "secret", ...(write.clear ? { clear: clearFlagOf(name) } : {}) };
    case "boolean": return { kind: "boolean" };
    default: return { kind: "custom" };
  }
}

function describe(name: string, field: Readonly<GatewaySettingField>): GatewaySettingSchemaField {
  const out: GatewaySettingSchemaField = {
    name,
    type: field.type,
    section: field.section,
    applies: field.applies,
    authority: field.authority,
    listing: listingOf(field),
    write: writeOf(name, field),
  };
  if (field.entitlement) out.entitlement = field.entitlement;
  if (field.secret) {
    if (!SECRET_KINDS.includes(field.secret)) throw new Error(`gateway setting ${name}: unknown secret kind`);
    out.secret = field.secret;
  }
  return out;
}

// The family keys the settings form writes now, from the sources GET and PUT /api/settings read.
function liveFamilyKeys(): string[] {
  // A read re-registers the licenses an admin added or removed since (config/settings.js), so the
  // engine list below is the current one.
  getSettings();
  const keys: string[] = [];
  for (const id of ENGINES as string[]) {
    const adapter = adapterOr(id);
    keys.push(adapter.defaultModelKey, adapter.defaultEffortKey);
  }
  for (const entry of QWEN_PROVIDERS as { id: string; settings: { apiKey: string; baseUrl: string } }[]) {
    if (isRemovedLicense(entry.id)) continue;
    keys.push(entry.settings.apiKey, entry.settings.baseUrl);
  }
  return keys;
}

/** One descriptor per key the settings form writes, in table order, families expanded. */
export function gatewaySettingsSchema(): GatewaySettingsSchema {
  const byFamily = new Map<Readonly<GatewaySettingField>, string[]>();
  for (const key of liveFamilyKeys()) {
    const field = gatewaySettingField(key);
    if (!field?.family) throw new Error(`gateway setting ${key}: no family declares it`);
    const keys = byFamily.get(field) ?? [];
    if (!keys.includes(key)) keys.push(key);
    byFamily.set(field, keys);
  }
  const fields: GatewaySettingSchemaField[] = [];
  for (const field of GATEWAY_SETTINGS_FIELDS) {
    if (field.family) for (const key of byFamily.get(field) ?? []) fields.push(describe(key, field));
    else if (field.writer === "form") fields.push(describe(field.name, field));
  }
  return { fields };
}
