// Pure client-state reconciliation helpers. Kept DOM-free so save behavior can be regression
// tested without a browser harness.

export function reconcileChannelMeta(current = {}, saved = {}) {
  const next = { ...current, ...saved };
  for (const prefix of ["composio"]) {
    const tokenKey = `${prefix}Token`;
    if (!Object.prototype.hasOwnProperty.call(saved, tokenKey)) continue;
    const token = String(saved[tokenKey] || "");
    const cap = prefix[0].toUpperCase() + prefix.slice(1);
    next[`has${cap}Token`] = Boolean(token);
    next[`${prefix}TokenLast4`] = token ? token.slice(-4) : "";
  }
  if (Object.prototype.hasOwnProperty.call(saved, "makeToolboxKey")) {
    const key = String(saved.makeToolboxKey || "");
    next.hasMakeToolboxKey = Boolean(key);
    next.makeToolboxKeyLast4 = key ? key.slice(-4) : "";
  }
  return next;
}

// One checklist row per roster member. A row the chat system cannot turn into a named member (a
// Google Group, a member the gateway cannot match yet) is shown disabled with its reason. A person
// who is not an approved user cannot be newly ticked: no channel list admits one. One who is
// ALREADY on the saved list (`listedIds`; named before the rule, admitted nowhere) stays editable
// so the list can be cleared of them, and once unticked and saved cannot be ticked again.
export function channelGuestItems(members, listedIds = []) {
  const listed = new Set((listedIds || []).map(String));
  return members.map((member) => {
    const selectable = member.selectable !== false;
    const user = Boolean(member.admin || member.approved);
    const isListed = listed.has(String(member.id));
    const flags = !selectable
      ? ` · ${member.note || "cannot be named here"}`
      : `${member.admin ? " · admin" : member.approved ? " · approved"
        : isListed ? " · listed, not admitted until an admin approves them as a user (untick to remove)"
          : " · not an approved user (an admin approves users first)"}${member.isExternal ? " · external" : ""}`;
    return {
      value: String(member.id),
      label: `${member.name || member.id} (${member.id})${flags}`,
      locked: !selectable || (!user && !isListed),
    };
  });
}

// The conversation's live roster on its own chat system (GET /api/channels/:id/members), as
// checklist rows against the conversation's saved named members. `members` is the roster itself,
// for repainting the rows after a save; `notes` say when the list is partial. Never the org user list.
export async function loadChannelGuestRoster(request, channelId, listedIds = []) {
  const result = await request(`/api/channels/${encodeURIComponent(channelId)}/members`);
  const label = typeof result?.platformLabel === "string" && result.platformLabel ? result.platformLabel : "The chat system";
  if (!Array.isArray(result?.members)) throw new Error(`${label} did not return a valid member roster.`);
  const notes = Array.isArray(result.notes) ? result.notes.map(String).filter(Boolean) : [];
  return { items: channelGuestItems(result.members, listedIds), members: result.members, notes, complete: result.complete !== false, platformLabel: label };
}

// What the page says while the roster loads, and under the list: named for the conversation's
// own chat system (the channel list carries `platformLabel`).
export function channelGuestLoadingText(platformLabel) {
  return `Loading current ${platformLabel || "conversation"} members…`;
}

export function channelGuestSavePatch(ready, selectedIds, changed = false) {
  // A successful roster may omit a saved member. Only an explicit edit of the list authorizes
  // replacing the list; an unrelated save must not turn a partial display into revocation.
  if (!ready || !changed) return {};
  return {
    allowedUsers: [...new Set((selectedIds || []).map(String))],
  };
}

export function channelGuestAcceptedIds(ready, allowedUsers) {
  if (!ready) return null;
  return [...new Set((allowedUsers || []).map(String))];
}

// The key of one entry of the ONE list of selected connections, the same rule as the gateway's
// connectionKey (src/config/connection-list.ts): an app family by its id, a server by its name,
// whichever harness catalog it was chosen from. A catalog row carries its key already.
export function connectionEntryKey(entry) {
  if (!entry || typeof entry !== "object") return typeof entry === "string" && entry ? `string:${entry}` : "";
  if (typeof entry.key === "string" && entry.key) return entry.key;
  const text = (value) => (typeof value === "string" ? value : "");
  if (entry.kind === "tool-group" && text(entry.id) && text(entry.serverName) && text(entry.toolPrefix)) return `app:${entry.id}`;
  const runtimeServer = entry.kind === "server" && text(entry.id) && text(entry.serverName) ? entry.serverName : "";
  const name = runtimeServer || text(entry.name) || text(entry.serverName) || text(entry.id);
  return name ? `server:${name}` : "";
}

// MCP discovery is asynchronous. While an engine's catalog is loading the checklist DOM is
// intentionally replaced by a loading message, so reading checked inputs at that moment would
// produce [] and erase a saved selection on an unrelated Save. Keep the authoritative state until
// real checkboxes are ready; once ready, adopt the visible selection (including an intentional []).
export function captureGrantMcpSelection(current = {}, engine = "", visible = [], loading = false) {
  const state = {
    claude: Array.isArray(current.claude) ? [...new Set(current.claude.map(String))] : [],
    codex: Array.isArray(current.codex) ? [...new Set(current.codex.map(String))] : [],
  };
  if (loading || !["claude", "codex"].includes(engine)) return state;
  state[engine] = [...new Set((visible || []).map(String))];
  return state;
}

// A granted skill may be temporarily absent from discovery (a source is offline, a plugin is
// being upgraded, or a saved config came from another host). Keep it selectable and checked so
// saving an unrelated setting does not silently revoke it. Available names retain their normal
// order; saved-only names append once with an explicit offline label.
//
// Personal skills (`personal`: [{ slug, createdBy }]) belong to their author alone. `ownerId` is the
// person whose grants are edited: their OWN personal skills are offered; everyone else's — and,
// for a shared tier (no owner), every personal skill — are never offered. A stored grant of one
// is listed UNCHECKED and marked `foreign`, so the next save removes it (the run already skips it).
export function accessGrantSkillOptions(available = [], saved = [], { personal = [], ownerId = "" } = {}) {
  const clean = (values) => [...new Set((values || []).filter((name) => typeof name === "string").map((name) => name.trim()).filter(Boolean))];
  const personalOwners = new Map((personal || []).filter((skill) => skill && typeof skill.slug === "string").map((skill) => [skill.slug.toLowerCase(), String(skill.createdBy || "")]));
  const isForeign = (name) => personalOwners.has(name.toLowerCase()) && (!ownerId || personalOwners.get(name.toLowerCase()) !== ownerId);
  const own = ownerId ? (personal || []).filter((skill) => skill && skill.createdBy === ownerId).map((skill) => skill.slug) : [];
  const availableNames = clean([...(available || []), ...own]).filter((name) => !isForeign(name));
  const savedNames = clean(saved);
  const known = new Set(availableNames);
  const enabled = new Set(savedNames);
  const ownKeys = new Set(own.map((name) => name.toLowerCase()));
  return [
    ...availableNames
      .map((name) => ({ value: name, label: ownKeys.has(name.toLowerCase()) ? `${name} · personal` : name, enabled: enabled.has(name) }))
      .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.label.localeCompare(b.label)),
    ...savedNames.filter((name) => !known.has(name)).map((name) => isForeign(name)
      ? { value: name, label: `${name} · ${ownerId ? "another person's" : "a"} personal skill — not loaded; removed on save`, foreign: true }
      : { value: name, label: `${name} · unavailable` }),
  ];
}

// The saved names to pre-check: everything except a foreign personal grant (see above).
export function accessGrantSkillSelection(options = [], saved = []) {
  const foreign = new Set(options.filter((option) => option.foreign).map((option) => option.value));
  return (saved || []).filter((name) => !foreign.has(typeof name === "string" ? name.trim() : name));
}

// ── Global settings: send the CHANGE, not the page ────────────────────────────────────────────
// The Settings page is one long form with a single Save. Re-submitting all of it re-asserted every
// field as the page happened to have loaded them, so anything written after that load — by another
// admin, by the skills sync, by a license or password write — was silently reverted by an
// unrelated save minutes later. So Save now sends only what actually differs from the snapshot the
// page was painted from, and the server merges it (settings.js saveSettings has always been a
// merge). A key the admin never touched is simply absent, and therefore cannot revert anything.
//
// A key MISSING from the baseline counts as changed: that is how the write-only fields work (a
// token, a clear flag, a new password appear only once they are set), and re-sending one is
// exactly what the admin asked for.
export function settingValuesEqual(a, b) {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  // Objects and arrays are built by the same reader on both sides, so their key order matches and
  // a serialized compare is a structural compare.
  if (typeof a === "object" || typeof b === "object") {
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false; // a cycle can only come from a bug — treat it as changed and let the server decide
    }
  }
  return false;
}

export function diffSettingsPayload(baseline = {}, next = {}) {
  const patch = {};
  for (const [key, value] of Object.entries(next || {})) {
    if (value === undefined) continue; // JSON.stringify would drop it anyway
    if (Object.prototype.hasOwnProperty.call(baseline || {}, key) && settingValuesEqual(baseline[key], value)) continue;
    patch[key] = value;
  }
  return patch;
}

// What a stale save collided with: the keys whose value moved between the server representation
// the page was painted from and the one the server just returned. Both sides are the SAME shape
// (an /api/settings payload), never the form-shaped snapshot the diff above uses. `ignore` drops
// the live, non-setting parts of that payload — a connection snapshot changes on its own and is
// not something anybody overwrote.
export function changedSettingKeys(before = {}, after = {}, ignore = []) {
  const skip = new Set(ignore);
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  return [...keys].filter((key) => !skip.has(key) && !settingValuesEqual(before?.[key], after?.[key])).sort();
}

// Legacy rows have no platform field. Qualified IDs also cover older DM API payloads.
export function conversationSource(conversation = {}) {
  const value = conversation.platform || conversation.meta?.platform;
  if (["slack", "googlechat", "msteams"].includes(value)) return value;
  if (String(conversation.channelId || "").startsWith("teams:")) return "msteams";
  if (String(conversation.channelId || "").startsWith("gchat:")) return "googlechat";
  return "slack";
}

export function matchesConversationSource(conversation, source = "all") {
  return source === "all" || conversationSource(conversation) === source;
}

export function conversationChannelName(conversation = {}) {
  const name = String(conversation.name || conversation.slug || "");
  // Older Teams entries may only know the native ID. Keep it in the slug/detail metadata,
  // with a readable title until the next named activity refreshes the stored display name.
  const label = conversationSource(conversation) === "msteams" && /^(?:teams:)?19:/.test(name)
    ? "teams-channel" : name;
  return label.startsWith("#") ? label : "#" + label;
}
