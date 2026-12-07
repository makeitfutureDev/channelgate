// Fields a stored record may still carry from a RETIRED integration.
//
// A dead field is worse than a useless one when the record is a config blob that listing endpoints
// spread wholesale: nothing reads it, so nothing masks it either, and it rides out of the API in
// cleartext next to the fields that ARE masked. That is exactly what happened to `skillsToken` —
// the Skills Manager MCP token, replaced by the local skills catalog — which stayed in the
// `channel_meta` and `users` JSON blobs after the last reader was deleted and was handed back by
// `GET /api/channels`.
//
// Two defences, because either one alone rots. Migration 20 removes these fields from the rows
// that already exist, and every write goes through stripDeadFields() so a record read before the
// upgrade, or imported from a pre-SQLite JSON tree, cannot put one back.
//
// Removing an integration means adding its secret field here in the same change.
import { withOneConnectionList } from "./connection-list.ts";

export const DEAD_RECORD_FIELDS = Object.freeze([
  // Skills Manager MCP token (channel meta and user records). Retired with that integration.
  "skillsToken",
  // Retired built-in Toolbox connection. Imported records cannot restore its credentials.
  "toolboxToken",
  "toolboxTokenLabel",
  // The retired OpenCode engine's connector selection (channel meta and user records). It never
  // held a value — the engine admitted no MCP — and nothing reads it any more.
  "allowedOpenCodeMcps",
  // The per-channel opt-out from the organization-default Composio token. That default is
  // retired: composio-agent is the channel's own token only, so there is nothing to opt out of.
  "noDefaultTokens",
]);

// A retired field that still holds something a record must KEEP is folded, not dropped. The
// per-harness connection list `allowedCodexMcps` (channel meta, user records, a thread's additions)
// is the one such field: a record now holds ONE list of selected catalog connections under
// `allowedMcps` (./connection-list.ts), so the retired list's entries join that list — the union,
// in a stable order — and only then does the key go. Dropping it like a dead field would take
// every connection chosen for Codex away from the conversation.
//
// Applied on every read (config/store.js, gateway/thread-settings.js) and on every write
// (stripDeadFields below), so no migration rewrites the JSON blobs: a stored record keeps its two
// lists until its next write, reads as one list in the meantime, and a caller that still sends the
// retired key has it mapped onto the one list.
export function foldRetiredConnectionLists(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return record;
  return withOneConnectionList(record);
}

// Returns the record without any dead field. The same object is returned untouched when there is
// nothing to strip, so this is free on the hot write path.
export function stripDeadFields(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const record = foldRetiredConnectionLists(input);
  if (!DEAD_RECORD_FIELDS.some((field) => Object.hasOwn(record, field))) return record;
  const out = { ...record };
  for (const field of DEAD_RECORD_FIELDS) delete out[field];
  return out;
}

// settings.json is separate from record storage. Ignore old fields on read and strip them on
// every save so a stale browser or imported settings cannot restore the retired integration.
// `defaultOpenCode*` were the retired OpenCode engine's default model and effort.
// `defaultComposioToken*` were the organization-default Composio token and its owner label;
// composio-agent is now the channel's own token only and composio-user the author's.
const DEAD_SETTINGS_FIELDS = Object.freeze([
  "toolboxMcpUrl", "defaultToolboxToken", "defaultToolboxTokenLabel",
  "defaultOpenCodeModel", "defaultOpenCodeEffort",
  "defaultComposioToken", "defaultComposioTokenLabel",
]);
export function stripDeadSettings(settings) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return settings;
  if (!DEAD_SETTINGS_FIELDS.some((field) => Object.hasOwn(settings, field))) return settings;
  const out = { ...settings };
  for (const field of DEAD_SETTINGS_FIELDS) delete out[field];
  return out;
}
