// One line the gateway adds to the answer of the requester's OWN `COMPOSIO_SEARCH_TOOLS`
// (SDK-mode `composio-user`), at the moment an agent decides whether an application is connected.
//
// Why here and not in a prompt: a person's connection whose sign-in EXPIRED shows in the search
// answer as a toolkit without an active connection. A run that never opened the operating manual
// read that as "no connection", said it could not tell whether the sign-in expired, and offered to
// START A NEW connection — while the right answer is "it expired; Reconnect it on your Activity
// page", which `list_credentials` (type `app_connection`) confirms. The search answer is the one
// text every harness reads exactly then, so the hint rides it, and only when a toolkit there has
// no active connection. No provider call is made: the hint reads the answer it is attached to.
//
// Pure: no I/O, no chat system, no harness. The approval transport (./composio-approval.js)
// decides which answers it is applied to.

// Exported, and first: a module's first statement being an export is what lets `node --check`
// (npm run check:static) read this import-free file as an ES module with types.
export const WHERE = "Activity page → Settings → Connections";
/** Account states (as Composio reports them) whose sign-in is of no use until the owner signs in again. */
const NEEDS_SIGN_IN = new Set(["EXPIRED", "INACTIVE", "FAILED", "REVOKED"]);
const MAX_SCAN = 30;
const MAX_NAMED = 8;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => Boolean(value) && typeof value === "object" && !Array.isArray(value);
// A toolkit slug is provider text shown back to the engine: keep it a short plain slug.
const slug = (value: unknown): string => (typeof value === "string" ? value.toLowerCase().replace(/[^a-z0-9_-]+/g, "").slice(0, 40) : "");

/** The `toolkit_connection_statuses[]` of a search answer, wherever the envelope put it; null when absent. */
export function connectionStatuses(result: unknown): Json[] | null {
  const queue: unknown[] = [result];
  for (let index = 0; index < queue.length && index < MAX_SCAN; index++) {
    const item = queue[index];
    if (!isObject(item)) continue;
    if (Array.isArray(item.toolkit_connection_statuses)) return item.toolkit_connection_statuses.filter(isObject);
    for (const key of ["structuredContent", "data", "result", "response"]) if (item[key]) queue.push(item[key]);
    if (Array.isArray(item.content)) {
      for (const block of item.content) {
        if (isObject(block) && block.type === "text" && typeof block.text === "string" && block.text.includes("toolkit_connection_statuses")) {
          try { queue.push(JSON.parse(block.text)); } catch { /* Other text is not the inventory. */ }
        }
      }
    }
  }
  return null;
}

const listed = (names: string[]): string => {
  const shown = names.slice(0, MAX_NAMED);
  return shown.join(", ") + (names.length > shown.length ? ` and ${names.length - shown.length} more` : "");
};

/**
 * The line to add to a search answer, or null when every toolkit in it is connected (or the
 * answer carries no connection statuses). Names an expired sign-in when the answer shows one.
 */
export function connectionHint(result: unknown): string | null {
  if (!isObject(result) || result.isError === true) return null;
  const statuses = connectionStatuses(result);
  if (!statuses) return null;
  const inactive = statuses.filter((entry) => entry.has_active_connection !== true);
  if (!inactive.length) return null;
  const expired: string[] = [];
  const missing: string[] = [];
  for (const entry of inactive) {
    const name = slug(entry.toolkit) || slug((entry as { slug?: unknown }).slug) || slug((entry as { name?: unknown }).name);
    if (!name) continue;
    const accounts = Array.isArray(entry.accounts) ? entry.accounts.filter(isObject) : [];
    const dead = accounts.some((account) => NEEDS_SIGN_IN.has(String(account.status ?? "").toUpperCase()));
    (dead ? expired : missing).push(name);
  }
  const lines: string[] = [];
  if (expired.length) {
    lines.push(`Gateway note: your ${listed(expired)} connection exists but its sign-in expired (or failed). Tell the person exactly that, not "not connected", `
      + `and that they sign in again with Reconnect on their ${WHERE} → the application; never start a new connection for it.`);
  }
  if (missing.length) {
    lines.push(`Gateway note: no active connection for ${listed(missing)}. If the person expected one, call list_credentials with type app_connection before answering: `
      + `it says whether its sign-in expired, and an expired one is reconnected with Reconnect on their ${WHERE} → the application, never by starting a new connection.`);
  }
  return lines.length ? lines.join("\n") : null;
}

/** Whether a tool call is the Composio search meta tool (either server prefix, any case). */
export function isComposioSearch(name: unknown): boolean {
  return /(?:^|_)COMPOSIO_SEARCH_TOOLS$/.test(String(name || "").toUpperCase().replace(/[^A-Z0-9]+/g, "_"));
}
