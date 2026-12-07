// Shared shape-cleaners for the admin resource routers (settings / channels / dms). Split out
// of admin.js so each resource module can import exactly what it validates with; behavior is
// unchanged.
import { sanitizeMcpMatch, sanitizeCodexMcpSelection } from "../security.js";
import { ENGINES } from "../../config/settings.js";
import { isValidModel } from "../../engines/model-shape.ts";
import { isLicenseListedModel } from "../../engines/registry.js";
import { sanitizeSkillGrantNames } from "../../gateway/access-grants.js";
import { unionConnectionLists } from "../../config/connection-list.ts";

// Model/effort validation shared by the channel-meta, DM, and DM-template routes: an arbitrary
// string stored here goes straight to the engine's --model/--effort flags and breaks every later
// turn in the channel — same guard as the Slack /model command (isValidModel).
const EFFORTS = ["", "none", "low", "medium", "high", "xhigh", "max", "ultra"]; // mirrors the admin UI select
export function invalidModelOrEffort(body) {
  // The family shapes of the built-in harnesses, or a model an admin listed on a license (a custom
  // server's own names). Which license the model must belong to is the caller's check.
  if (typeof body.model === "string" && body.model.trim() && !isValidModel(body.model) && !isLicenseListedModel(body.model)) return `unrecognized model "${body.model.trim()}"`;
  if (typeof body.effort === "string" && !EFFORTS.includes(body.effort.trim())) return `effort must be one of: ${EFFORTS.filter(Boolean).join(", ")} (or empty)`;
  return "";
}

// allowedMcps entries feed the channel lockdown, so each field is shape-checked — `match` in
// particular (via sanitizeMcpMatch) since it becomes an allowedMcpServers matcher; entries
// with an unrecognized match are dropped.
export const sanitizeMcps = (arr) =>
  Array.isArray(arr)
    ? arr
        .map((m) => (m && m.name && m.namespace ? { name: String(m.name), match: sanitizeMcpMatch(m.match), namespace: String(m.namespace) } : null))
        .filter((m) => m && m.match)
    : [];
export const sanitizeCodexMcps = (arr) =>
  Array.isArray(arr) ? arr.map(sanitizeCodexMcpSelection).filter(Boolean) : [];

// One entry of the ONE list of selected catalog connections (config/connection-list.ts): the
// descriptor of each harness catalog it was chosen from, each shape-checked by its own rule above
// (the pinned server's `match` feeds the channel lockdown; the runtime identity becomes a launch
// override). An entry with neither valid descriptor is dropped.
export function sanitizeConnection(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const pinned = sanitizeMcps([entry])[0] || null;
  const runtime = sanitizeCodexMcpSelection(entry);
  if (!pinned && !runtime) return null;
  return { ...(runtime || {}), ...(pinned || {}) };
}
export const sanitizeConnectionList = (arr) => unionConnectionLists(Array.isArray(arr) ? arr.map(sanitizeConnection).filter(Boolean) : []);

// What a request body says the one list is, or null when it does not touch it. A dashboard page
// loaded before the lists became one still sends the retired per-harness `allowedCodexMcps`
// beside `allowedMcps`: both are read as the one list (their union) for this release.
export function connectionListFromBody(body) {
  const one = Array.isArray(body?.allowedMcps) ? body.allowedMcps : null;
  const retired = Array.isArray(body?.allowedCodexMcps) ? body.allowedCodexMcps : null;
  if (!one && !retired) return null;
  return sanitizeConnectionList([...(one || []), ...(retired || [])]);
}

export const cleanAccessGrants = (value) => ({
  skills: sanitizeSkillGrantNames(value?.skills),
  allowedMcps: connectionListFromBody(value) || [],
});

// Shape-clean one DM template (User/Admin) before persisting. Its model/effort are validated by the
// caller via invalidModelOrEffort; here we only coerce types and drop unknown engines/MCP matches.
// Shared by new channel and DM templates under Conversations → Templates.
export const cleanConversationTemplate = (t) => ({
  skills: Array.isArray(t?.skills) ? t.skills : [],
  skillTemplate: typeof t?.skillTemplate === "string" ? t.skillTemplate.trim() : "",
  allowedMcps: connectionListFromBody(t) || [],
  model: typeof t?.model === "string" ? t.model.trim() : "",
  effort: typeof t?.effort === "string" ? t.effort.trim() : "",
  adminMode: Boolean(t?.adminMode),
  allowBash: Boolean(t?.allowBash),
  allowNetwork: Boolean(t?.allowNetwork),
  autoMode: Boolean(t?.autoMode),
  cleanMode: Boolean(t?.cleanMode),
  engine: ENGINES.includes(t?.engine) ? t.engine : "",
});
export const cleanDmTemplate = cleanConversationTemplate;
