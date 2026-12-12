// Which Composio app tools a department's manager may run on one of its people's accounts
// (src/mcp/composio-read-only.ts): read only, fail closed. A tool passes only when the connector
// tags it `readOnlyHint`, tags it with no write hint, and no whole word of its slug is a write verb;
// meta tools, Composio's own apps and generic pass-throughs never pass. The tag shapes are the ones
// the live connector returned on 2026-12-12.
import assert from "node:assert/strict";
import test from "node:test";
import { departmentReadVerdict, READ_ONLY_HINT, WRITE_HINTS, WRITE_VERBS, writeVerbsIn } from "../src/mcp/composio-read-only.ts";

const tool = (slug: string, tags: unknown, toolkit = slug.split("_")[0].toLowerCase()) => ({ slug, tags, toolkit: { slug: toolkit } });
const verdict = (slug: string, tags: unknown, toolkit?: string) => departmentReadVerdict(slug, tool(slug, tags, toolkit));
const reason = (slug: string, tags: unknown, toolkit?: string) => {
  const answer = verdict(slug, tags, toolkit);
  return answer.ok ? "ok" : answer.reason;
};

test("the connector's read tools pass (tags as the live connector returns them)", () => {
  for (const slug of ["GMAIL_FETCH_EMAILS", "GMAIL_LIST_THREADS", "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", "GOOGLECALENDAR_EVENTS_LIST", "GOOGLEDRIVE_DOWNLOAD_FILE", "SLACK_SEARCH_MESSAGES", "GOOGLECALENDAR_FIND_FREE_SLOTS"]) {
    assert.deepEqual(verdict(slug, ["readOnlyHint", "openWorldHint"]), { ok: true }, slug);
    assert.deepEqual(verdict(slug, [READ_ONLY_HINT]), { ok: true }, slug);
  }
});

test("the connector's write tools are refused by their hint, whatever their name", () => {
  assert.equal(reason("GMAIL_SEND_EMAIL", ["createHint", "openWorldHint"]), "write-hint");
  assert.equal(reason("GMAIL_CREATE_EMAIL_DRAFT", ["createHint"]), "write-hint");
  assert.equal(reason("SLACK_SEND_MESSAGE", ["createHint"]), "write-hint");
  assert.equal(reason("GOOGLECALENDAR_CREATE_EVENT", ["createHint"]), "write-hint");
  assert.equal(reason("GMAIL_DELETE_MESSAGE", ["destructiveHint"]), "write-hint");
  assert.equal(reason("NOTION_UPDATE_PAGE", ["updateHint"]), "write-hint");
  // A write hint beside the read hint: the write wins.
  assert.equal(reason("GMAIL_FETCH_EMAILS", ["readOnlyHint", "createHint"]), "write-hint");
  assert.equal(reason("GMAIL_FETCH_EMAILS", ["readOnlyHint", "destructiveHint"]), "write-hint");
  const answer = verdict("GMAIL_SEND_EMAIL", ["createHint"]);
  assert.ok(!answer.ok && /changes data \(create\)/.test(answer.message) && /read only/.test(answer.message));
});

test("write hints are matched in any letter case and spelling; the read hint only in its exact spelling", () => {
  // A looser spelling of a WRITE hint can only refuse more: refuse.
  for (const tag of ["CREATEHINT", "createhint", "Create_Hint", "create", " destructiveHint ", "UPDATE-HINT", "Destructive"]) {
    assert.equal(reason("GMAIL_FETCH_EMAILS", ["readOnlyHint", tag]), "write-hint", tag);
  }
  // A looser spelling of the READ hint can only allow more: not counted.
  for (const tag of ["readonlyhint", "READONLYHINT", "ReadOnlyHint", "readOnly", "read_only_hint", " readOnlyHint"]) {
    assert.equal(reason("GMAIL_FETCH_EMAILS", [tag]), "not-read-only", tag);
  }
});

test("no tags, empty tags, tags that are not a list, or no read hint: refused (fail closed)", () => {
  assert.equal(reason("GMAIL_FETCH_EMAILS", undefined), "no-tags");
  assert.equal(reason("GMAIL_FETCH_EMAILS", null), "no-tags");
  assert.equal(reason("GMAIL_FETCH_EMAILS", []), "no-tags");
  assert.equal(reason("GMAIL_FETCH_EMAILS", "readOnlyHint"), "no-tags", "a string is not a list of tags");
  assert.equal(reason("GMAIL_FETCH_EMAILS", { readOnlyHint: true }), "no-tags");
  assert.equal(reason("GMAIL_FETCH_EMAILS", ["openWorldHint", "idempotentHint"]), "not-read-only");
  assert.equal(reason("GMAIL_FETCH_EMAILS", [1, true, null, { tag: "readOnlyHint" }]), "not-read-only", "non-text tags are ignored, never read as a hint");
  assert.equal((departmentReadVerdict("GMAIL_FETCH_EMAILS", null) as { reason: string }).reason, "no-tags", "no definition at all");
  const answer = verdict("GMAIL_FETCH_EMAILS", []);
  assert.ok(!answer.ok && /read only/.test(answer.message));
});

test("a read-tagged tool whose name names a write is still refused (our second check)", () => {
  for (const slug of ["GMAIL_SEND_EMAIL", "GMAIL_ADD_LABEL_TO_EMAIL", "GMAIL_MOVE_TO_TRASH", "GMAIL_MARK_AS_READ", "GOOGLEDRIVE_SHARE_FILE", "GMAIL_REPLY_TO_THREAD",
    "SLACK_SET_STATUS", "GITHUB_STAR_A_REPOSITORY", "GOOGLEDRIVE_COPY_FILE", "OUTLOOK_FORWARD_MESSAGE", "GOOGLECALENDAR_PATCH_EVENT", "GMAIL_UNTRASH_MESSAGE"]) {
    assert.equal(reason(slug, ["readOnlyHint"]), "write-verb", slug);
  }
  const answer = verdict("GMAIL_SEND_EMAIL", ["readOnlyHint"]);
  assert.ok(!answer.ok && /SEND/.test(answer.message) && /even though Composio marks it read only/.test(answer.message));
  // The definition's own slug is checked too, in case Composio answers a different name.
  assert.equal(departmentReadVerdict("GMAIL_FETCH_EMAILS", { slug: "GMAIL_SEND_EMAIL", tags: ["readOnlyHint"], toolkit: { slug: "gmail" } }).ok, false);
});

test("whole words only: a verb inside a longer word does not count, and no read verb is required", () => {
  assert.deepEqual(writeVerbsIn("SENDGRID_LIST_CONTACTS"), []);
  assert.deepEqual(writeVerbsIn("GMAIL_LIST_DRAFTS"), []);
  assert.deepEqual(writeVerbsIn("GOOGLECALENDAR_LIST_SCHEDULED"), []);
  assert.equal(reason("SENDGRID_LIST_CONTACTS", ["readOnlyHint"]), "ok");
  assert.equal(reason("GOOGLECALENDAR_EVENTS_LIST", ["readOnlyHint"]), "ok", "a name that ends in LIST");
  assert.equal(reason("HUBSPOT_CONTACTS", ["readOnlyHint"]), "ok", "a name with no verb at all");
  assert.deepEqual(writeVerbsIn("gmail_send_email"), ["SEND"], "upper-cased before the check");
});

test("an app whose own name is a verb word is refused, not guessed about (the slug is checked whole)", () => {
  // Hypothetical apps literally named with a write verb: their reads are refused too.
  assert.equal(reason("SHARE_POINT_LIST_FILES", ["readOnlyHint"], "share_point"), "write-verb");
  assert.equal(reason("POST_HOG_LIST_EVENTS", ["readOnlyHint"], "post_hog"), "write-verb");
  // Real apps whose names only contain a verb inside a word pass.
  assert.equal(reason("SHAREPOINT_LIST_FILES", ["readOnlyHint"], "sharepoint"), "ok");
  assert.equal(reason("POSTHOG_LIST_EVENTS", ["readOnlyHint"], "posthog"), "ok");
});

test("meta tools, Composio's own apps and generic pass-throughs never pass, whatever their tags", () => {
  for (const slug of ["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_REMOTE_WORKBENCH", "COMPOSIO_REMOTE_BASH_TOOL", "COMPOSIO_MANAGE_CONNECTIONS"]) {
    assert.equal(reason(slug, ["readOnlyHint"], "composio"), "meta-tool", slug);
  }
  assert.equal(reason("SEARCH_WEB", ["readOnlyHint"], "composio_search"), "meta-tool", "an app of Composio itself");
  assert.equal(departmentReadVerdict("GMAIL_FETCH_EMAILS", { slug: "COMPOSIO_SEARCH_TOOLS", tags: ["readOnlyHint"], toolkit: { slug: "gmail" } }).ok, false);
  for (const slug of ["GITHUB_PROXY", "SLACK_API_REQUEST", "HTTP_REQUEST", "NOTION_CUSTOM_API", "CODEINTERPRETER_EXECUTE_CODE", "SUPABASE_SQL", "RUNTIME_BASH", "GOOGLESHEETS_SHELL"]) {
    assert.equal(reason(slug, ["readOnlyHint"]), "opaque-tool", slug);
  }
});

test("a slug that is not an app tool slug is refused before anything else", () => {
  for (const slug of ["", "gmail_fetch_emails", "GMAIL FETCH", "G", "GMAIL-FETCH", `${"A".repeat(130)}`]) {
    assert.equal(departmentReadVerdict(slug, tool("GMAIL_FETCH_EMAILS", ["readOnlyHint"])).ok, false, slug);
  }
  assert.equal((departmentReadVerdict(42 as unknown as string, null) as { reason: string }).reason, "invalid-slug");
});

test("the lists hold what the brief verified, and nothing reads as a hint by accident", () => {
  for (const verb of ["SEND", "CREATE", "DELETE", "UPDATE", "MODIFY", "MOVE", "TRASH", "ADD", "REMOVE", "REPLY", "FORWARD", "INVITE", "JOIN", "LEAVE", "ARCHIVE", "MARK", "LABEL",
    "UPLOAD", "SET", "SHARE", "PATCH", "POST", "PUT", "WRITE", "EDIT", "INSERT", "APPEND", "CLEAR", "RENAME", "COPY", "IMPORT", "SUBSCRIBE", "UNSUBSCRIBE", "ENABLE",
    "DISABLE", "GRANT", "REVOKE", "EXECUTE", "RUN", "START", "STOP", "CANCEL", "ACCEPT", "DECLINE"]) {
    assert.ok(WRITE_VERBS.has(verb), verb);
  }
  for (const read of ["GET", "LIST", "FETCH", "FIND", "SEARCH", "READ", "DOWNLOAD", "EXPORT", "QUERY", "VIEW"]) assert.ok(!WRITE_VERBS.has(read), read);
  assert.deepEqual([...WRITE_HINTS].sort(), ["create", "destructive", "update"]);
});

// The adversarial review of 2026-12-12 named these as tools a connector could tag read only
// while they change data or pass a request through; each must be refused by its name alone.
const REVIEW_WRITES = [
  "TODOIST_CLOSE_TASK", "TODOIST_REOPEN_TASK", "JIRA_TRANSITION_ISSUE", "GITHUB_FOLLOW_USER", "TWITTER_USER_LIKE", "ASANA_COMPLETE_TASK",
  "LINEAR_RESOLVE_ISSUE", "NOTION_UPSERT_ROW", "GOOGLESHEETS_REPLACE_VALUES", "GMAIL_BATCHMODIFY_MESSAGES", "GOOGLEDRIVE_EMPTYTRASH",
  "GITHUB_COMMENT_ON_ISSUE", "GMAIL_DRAFT_REPLY", "STRIPE_REFUND_CHARGE", "SLACK_DISMISS", "GITHUB_TOGGLE", "SALESFORCE_CONVERT_LEAD",
  "GOOGLECALENDAR_QUICKADD", "SLACK_CHAT_SCHEDULEMESSAGE", "DROPBOX_GENERATE_LINK", "GOOGLEDRIVE_CREATE_PERMISSION",
  "GITHUB_CREATE_A_FORK", "VERCEL_DEPLOY", "SHOPIFY_CHECKOUT", "CALENDLY_BOOK_EVENT", "GITHUB_REVERT_COMMIT", "PAGERDUTY_ACKNOWLEDGE_INCIDENT",
];
const REVIEW_PASS_THROUGHS = ["GOOGLEBIGQUERY_QUERY", "SHOPIFY_GRAPH_QL_QUERY", "HUBSPOT_MAKE_API_CALL", "POSTGRES_EXECUTE_QUERY", "GITHUB_GRAPHQL", "SALESFORCE_SOQL_QUERY", "ZENDESK_MAKE_REQUEST"];
// Common read tools of the large toolkits: they must keep passing.
const COMMON_READS = [
  "GMAIL_FETCH_EMAILS", "GMAIL_LIST_THREADS", "GMAIL_GET_PROFILE", "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", "GMAIL_LIST_DRAFTS", "GMAIL_LIST_LABELS",
  "GOOGLECALENDAR_EVENTS_LIST", "GOOGLECALENDAR_FIND_EVENT", "GOOGLECALENDAR_LIST_CALENDARS", "GOOGLECALENDAR_FIND_FREE_SLOTS",
  "SLACK_SEARCH_MESSAGES", "SLACK_LIST_ALL_CHANNELS", "SLACK_FETCH_CONVERSATION_HISTORY", "SLACK_LIST_SCHEDULED_MESSAGES",
  "GOOGLEDRIVE_FIND_FILE", "GOOGLEDRIVE_DOWNLOAD_FILE", "GOOGLEDRIVE_LIST_FILES", "GOOGLEDRIVE_LIST_RECENTLY_CREATED", "GOOGLESHEETS_BATCH_GET",
  "HUBSPOT_SEARCH_CONTACTS_BY_CRITERIA", "HUBSPOT_GET_REPORT", "OUTLOOK_LIST_MESSAGES", "OUTLOOK_GET_MESSAGE",
  "GITHUB_LIST_PULL_REQUESTS", "GITHUB_GET_A_PULL_REQUEST", "NOTION_FETCH_COMMENTS", "LINEAR_LIST_LINEAR_ISSUES", "JIRA_GET_ISSUE",
  "SLACK_LIST_UPDATED_CHANNELS", "GMAIL_LIST_DELETED_MESSAGES", "GOOGLEDRIVE_LIST_TRASHED_FILES", "GITHUB_LIST_COMMENTS_ON_ISSUE", "SHOPIFY_LIST_ORDERS",
];

test("the review's write and pass-through tools are refused by name, even tagged read only", () => {
  for (const slug of REVIEW_WRITES) assert.equal(reason(slug, ["readOnlyHint"]), "write-verb", slug);
  for (const slug of REVIEW_PASS_THROUGHS) assert.equal(reason(slug, ["readOnlyHint"]), "opaque-tool", slug);
});

test("common read tools of the large toolkits still pass", () => {
  for (const slug of COMMON_READS) assert.equal(reason(slug, ["readOnlyHint", "openWorldHint"]), "ok", slug);
});

test("run-together write stems are found inside a word; a past participle is not a write", () => {
  assert.deepEqual(writeVerbsIn("GMAIL_BATCHMODIFY_MESSAGES"), ["MODIFY"]);
  assert.deepEqual(writeVerbsIn("GOOGLEDRIVE_EMPTYTRASH"), ["TRASH"]);
  assert.deepEqual(writeVerbsIn("GOOGLECALENDAR_QUICKADD"), ["QUICKADD"]);
  assert.deepEqual(writeVerbsIn("SLACK_CHAT_SCHEDULEMESSAGE"), ["SCHEDULEMESSAGE"]);
  assert.deepEqual(writeVerbsIn("SLACK_CHAT_POSTMESSAGE"), ["POSTMESSAGE"]);
  assert.deepEqual(writeVerbsIn("GMAIL_LIST_DELETED_MESSAGES"), []);
  assert.deepEqual(writeVerbsIn("SLACK_LIST_UPDATED_CHANNELS"), []);
  assert.deepEqual(writeVerbsIn("GOOGLEDRIVE_LIST_TRASHED_FILES"), []);
  assert.deepEqual(writeVerbsIn("GOOGLEDRIVE_LIST_RECENTLY_CREATED"), []);
});

test("when in doubt, refuse: a read named with a verb that is also a noun, or a search named QUERY", () => {
  // Decided 2026-12-12: these are reads, refused because their names carry a write word or a
  // query language. A manager reads them through the member's own session instead.
  for (const slug of ["SHOPIFY_GET_ORDER", "STRIPE_RETRIEVE_CHARGE", "GMAIL_GET_DRAFT"]) assert.equal(reason(slug, ["readOnlyHint"]), "write-verb", slug);
  for (const slug of ["NOTION_QUERY_DATABASE", "AIRTABLE_QUERY_RECORDS"]) assert.equal(reason(slug, ["readOnlyHint"]), "opaque-tool", slug);
});
