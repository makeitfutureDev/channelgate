// Which Composio app tools a department's manager may run on one of its people's connected
// accounts (the `member` selector of the script relay, src/mcp/composio-exec.js). The owner's
// decision (2026-12-12) is READ ONLY, so this is a fail-closed allow rule, not a deny list: a tool
// passes only when EVERY check below says it reads, and anything unknown, missing or odd refuses.
//
//   1. The tool definition's `tags` (the connector's MCP-style hints, verified against the live
//      connector on 2026-12-12) include exactly `readOnlyHint` and no write hint. Write hints are
//      matched in ANY letter case and with or without the `Hint` suffix (a looser spelling can only
//      refuse more); the read hint is matched in its exact spelling only (a different spelling can
//      only refuse). No tags, tags that are not a list, or no read hint → refused.
//   2. No whole word of the slug (split on `_`) is a write verb, and no word CONTAINS one of a
//      short list of unambiguous write stems run together with another word (`BATCHMODIFY`,
//      `EMPTYTRASH`, `QUICKADD`, `SCHEDULEMESSAGE`; a stem followed by `D` / `ED`, as in
//      `CREATED` or `TRASHED`, is a past participle and does not count). The slug is checked
//      whole, app prefix included: an app whose own name is a verb word is refused rather than
//      guessed about. A read verb is never REQUIRED (names end in LIST or FIND as often as they
//      start so). Some verbs are also nouns (ORDER, CHARGE, REFUND, COMMENT, DRAFT, BOOK, QUERY):
//      a read named with one is refused too — when in doubt, refuse.
//   3. Never a Composio meta tool (`COMPOSIO_*`: search, multi-execute, Workbench, Remote Bash,
//      connection management), never an app slug of Composio itself, and never a generic
//      pass-through (proxy, raw HTTP/API request or call, query language, code or shell
//      execution) whose effect its arguments choose and no tag can describe.
//
// The tags are the connector's; checks 2 and 3 are ours. They are a SECOND FILTER that catches
// writes whose names say so, not a guarantee: a write the connector mislabels read only and whose
// name hides it (a verb this list lacks, or an unusual spelling) would pass. What none of this
// can see is a provider-side side effect of a genuine read (a provider that marks a message read
// when it is fetched, a "last accessed" time): that is a recorded limit.
// Pure: no I/O, no settings, no clock.

export type ReadOnlyRefusal = "invalid-slug" | "meta-tool" | "opaque-tool" | "no-tags" | "not-read-only" | "write-hint" | "write-verb";

export type ReadOnlyVerdict =
  | { ok: true }
  | { ok: false; reason: ReadOnlyRefusal; message: string };

/** The connector's tag that marks a tool as reading only (exact spelling). */
export const READ_ONLY_HINT = "readOnlyHint";

/** The connector's write hints, lower-cased, without the `hint` suffix. */
export const WRITE_HINTS: ReadonlySet<string> = new Set(["create", "update", "destructive"]);

// The brief's list (verified against the live connector), then the extra words this module adds
// for state changes the brief's list does not name (publishing, approving, restoring, watching,
// pinning, muting, transferring and the like). Whole words only.
export const WRITE_VERBS: ReadonlySet<string> = new Set([
  "SEND", "CREATE", "DELETE", "UPDATE", "MODIFY", "MOVE", "TRASH", "ADD", "REMOVE", "REPLY", "FORWARD",
  "INVITE", "JOIN", "LEAVE", "ARCHIVE", "MARK", "LABEL", "UPLOAD", "SET", "SHARE", "PATCH", "POST", "PUT",
  "WRITE", "EDIT", "INSERT", "APPEND", "CLEAR", "RENAME", "COPY", "IMPORT", "SUBSCRIBE", "UNSUBSCRIBE",
  "ENABLE", "DISABLE", "GRANT", "REVOKE", "EXECUTE", "RUN", "START", "STOP", "CANCEL", "ACCEPT", "DECLINE",
  // Added here (2026-12-12).
  "PUBLISH", "UNPUBLISH", "SUBMIT", "APPROVE", "REJECT", "ASSIGN", "UNASSIGN", "RESTORE", "UNTRASH",
  "UNDELETE", "EMPTY", "PURGE", "MERGE", "SYNC", "TRIGGER", "WATCH", "UNWATCH", "STAR", "UNSTAR", "PIN",
  "UNPIN", "REACT", "SNOOZE", "MUTE", "UNMUTE", "BLOCK", "UNBLOCK", "BAN", "KICK", "TRANSFER", "RESET",
  "DUPLICATE", "CLONE", "SAVE", "NOTIFY", "SCHEDULE", "RESCHEDULE", "CONNECT", "DISCONNECT", "AUTHORIZE",
  "LOCK", "UNLOCK", "APPLY", "ENROLL", "REGISTER", "RSVP", "INITIATE", "INVOKE",
  // Added after the adversarial review (2026-12-12): task, ticket, social, payment, commerce,
  // deployment and repository verbs of the large toolkits.
  "CLOSE", "REOPEN", "COMPLETE", "UNCOMPLETE", "RESOLVE", "UNRESOLVE", "TRANSITION", "FOLLOW", "UNFOLLOW",
  "LIKE", "UNLIKE", "COMMENT", "UPSERT", "REPLACE", "CONVERT", "REFUND", "CHARGE", "PAY", "GENERATE",
  "DISMISS", "TOGGLE", "DRAFT", "ACKNOWLEDGE", "ESCALATE", "VOTE", "UPVOTE", "DOWNVOTE", "CHECKOUT",
  "CHECKIN", "BOOK", "ORDER", "PURCHASE", "DEPLOY", "REDEPLOY", "MIGRATE", "REVERT", "ROLLBACK",
  "FORK", "PROMOTE", "DEMOTE", "SUSPEND", "RESUME", "PAUSE", "UNPAUSE", "RETRY", "PROVISION", "INSTALL",
  "UNINSTALL", "SIGN", "REDEEM", "ACTIVATE", "DEACTIVATE", "REACTIVATE", "RESEND", "REASSIGN", "SPLIT",
  "LINK", "UNLINK", "ATTACH", "DETACH", "ENQUEUE", "DEQUEUE", "PUSH", "UNARCHIVE", "UNSHARE", "UNENROLL",
  "DEREGISTER", "UNREGISTER", "RESTART", "REBOOT", "SHUTDOWN", "TERMINATE", "KILL", "DESTROY", "WIPE",
  "ERASE", "DROP", "TRUNCATE", "OVERWRITE", "HIDE", "UNHIDE", "SUBSTITUTE", "FLAG", "UNFLAG", "SPAM",
  "UNSPAM", "RENEW", "EXTEND", "CLAIM", "SQUASH", "REBASE", "COMMIT", "UNTAG", "CONFIRM", "REFRESH",
  "REGENERATE", "ROTATE", "INCREMENT", "DECREMENT",
]);

// Write stems that stay writes when run together with another word in one slug word
// (`BATCHMODIFY`, `EMPTYTRASH`, `QUICKADD`, `SCHEDULEMESSAGE`). Only stems that do not occur
// inside common read words; a stem followed by `D` or `ED` (`CREATED`, `TRASHED`) is not one.
const RUN_TOGETHER = /(?:CREATE|UPDATE|DELETE|REMOVE|INSERT|UPSERT|UPLOAD|TRASH|MODIFY|QUICKADD|SENDMAIL|SENDEMAIL|SENDMESSAGE|SCHEDULEMESSAGE|SCHEDULEMAIL|POSTMESSAGE|REPLYTO|FORWARDTO|MARKAS|ADDLABEL|SETSTATUS)(?!E?D)/;

// Generic pass-throughs (the same family src/mcp/composio-approval.js treats as opaque): a proxy or
// raw request can do anything its arguments say, and no tag describes that.
// A query language counts: a query tool's arguments can select a write (SQL DML, a GraphQL
// mutation), so a tool named QUERY is refused even when it is a search (when in doubt, refuse).
const OPAQUE = /(?:^|_)(?:WORKBENCH|REMOTE_BASH|BASH|SHELL|PROXY|EXECUTE_CODE|CODE_INTERPRETER|CUSTOM_API|HTTP_REQUEST|API_REQUEST|API_CALL|MAKE_API_CALL|MAKE_REQUEST|RAW_REQUEST|SEND_REQUEST|GRAPHQL|GRAPH_QL|SQL|SOQL|QUERY|QUERY_RAW|MUTATION|MUTATE|EVAL|SCRIPT)(?:_|$)/;

const SLUG_RE = /^[A-Z0-9][A-Z0-9_]{1,127}$/;

const refuse = (reason: ReadOnlyRefusal, message: string): ReadOnlyVerdict => ({ ok: false, reason, message });

/** The write verbs among the slug's whole words, and run-together write stems inside a word (empty when none). */
export function writeVerbsIn(slug: string): string[] {
  const words = String(slug || "").toUpperCase().split("_");
  const out = words.filter((word) => WRITE_VERBS.has(word));
  for (const word of words) {
    const stem = RUN_TOGETHER.exec(word)?.[0];
    if (stem && !WRITE_VERBS.has(word)) out.push(stem);
  }
  return out;
}

/** A tag, reduced to the write hint it names (`create`, `update`, `destructive`), or "". */
function writeHintOf(tag: string): string {
  const bare = tag.trim().toLowerCase().replace(/[^a-z]/g, "").replace(/hint$/, "");
  return WRITE_HINTS.has(bare) ? bare : "";
}

/**
 * Is the tool `slug` (as it will be executed) with definition `tool` (as Composio returned it for
 * that slug) readable on a department member's account? `{ ok: true }` or the reason it is not.
 */
export function departmentReadVerdict(slug: string, tool: { slug?: unknown; tags?: unknown; toolkit?: { slug?: unknown } | null } | null | undefined): ReadOnlyVerdict {
  const name = typeof slug === "string" ? slug : "";
  if (!SLUG_RE.test(name)) return refuse("invalid-slug", "Pass an app tool slug, e.g. GMAIL_FETCH_EMAILS.");
  const defined = typeof tool?.slug === "string" ? tool.slug.toUpperCase() : "";
  const toolkit = typeof tool?.toolkit?.slug === "string" ? tool.toolkit.slug.toLowerCase() : "";
  if (name.startsWith("COMPOSIO_") || defined.startsWith("COMPOSIO_") || toolkit.startsWith("composio")) {
    return refuse("meta-tool", "Composio's own tools (search, multi-execute, Workbench, Remote Bash, connections) never run on a department member's account.");
  }
  if (OPAQUE.test(name) || OPAQUE.test(defined)) {
    return refuse("opaque-tool", `${name} is a generic pass-through (proxy, raw request, code or shell): it cannot be held to read only, so it never runs on a department member's account.`);
  }
  const tags = tool?.tags;
  if (!Array.isArray(tags) || !tags.length) {
    return refuse("no-tags", `${name} does not say whether it only reads (Composio gave it no hint tags); a department member's account is read only, so it is refused.`);
  }
  const text = tags.filter((tag): tag is string => typeof tag === "string");
  const hints = [...new Set(text.map(writeHintOf).filter(Boolean))];
  if (hints.length) {
    return refuse("write-hint", `${name} is marked as a tool that changes data (${hints.join(", ")}); a department member's account is read only.`);
  }
  if (!text.includes(READ_ONLY_HINT)) {
    return refuse("not-read-only", `${name} is not marked read only by Composio; a department member's account is read only, so it is refused.`);
  }
  const verbs = [...new Set([...writeVerbsIn(name), ...writeVerbsIn(defined)])];
  if (verbs.length) {
    return refuse("write-verb", `${name} names an action that changes data (${verbs.join(", ")}); a department member's account is read only, so it is refused even though Composio marks it read only.`);
  }
  return { ok: true };
}
