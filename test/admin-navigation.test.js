import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";
import {
  ADMIN_VIEW_PATHS,
  conversationKindForChannel,
  conversationRouteForPath,
  pathForConversation,
  pathForView,
  titleForView,
  viewForPath,
} from "../public/admin-routes.js";
import { isAdminShellPath } from "../src/web/admin-paths.ts";

// The Conversations list is a page of the dashboard release once the checkout's release provides it
// (public/ui/release.json, ui/admin-pages/channels.ts): the legacy list's source is then gone from
// public/app.js and public/index.html, and the same rule is read from the release page.
const CONVERSATIONS_ON_RELEASE = JSON.parse(readFileSync(new URL("../public/ui/release.json", import.meta.url), "utf8"))
  .admin.pages.some((page) => page.view === "channels");
const conversationsPage = (file) => readFileSync(new URL(`../ui/admin-pages/${file}`, import.meta.url), "utf8");

ensureTestEnv();
process.env.CG_BIND_HOST = "127.0.0.1";
delete process.env.ADMIN_PASSWORD;

const EXPECTED = {
  dashboard: "/overview",
  channels: "/conversations",
  users: "/users",
  departments: "/departments",
  schedules: "/automations",
  roi: "/roi",
  audit: "/activity",
  variables: "/variables",
  skills: "/skills",
  api: "/api-docs",
  settings: "/settings",
  "system-health": "/system-health",
  subscriptions: "/subscriptions",
};

test("every admin view has a canonical path and round-trips from it", () => {
  assert.deepEqual(ADMIN_VIEW_PATHS, Object.values(EXPECTED));
  for (const [view, path] of Object.entries(EXPECTED)) {
    assert.equal(pathForView(view), path);
    assert.equal(viewForPath(path), view);
    assert.equal(viewForPath(`${path}/`), view);
    assert.ok(titleForView(view));
  }
  assert.equal(viewForPath("/"), "dashboard");
  assert.equal(viewForPath("/not-an-admin-page"), null);
});

test("admin navigation uses real links and browser history", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  for (const [view, path] of Object.entries(EXPECTED)) {
    assert.match(html, new RegExp(`data-view="${view}" href="${path}"`));
  }
  assert.match(app, /history\.pushState/);
  assert.match(app, /history\.replaceState/);
  assert.match(app, /addEventListener\("popstate"/);
  if (CONVERSATIONS_ON_RELEASE) assert.match(conversationsPage("channels.ts"), /href: pathForKey\(key, state\.channels\)/);
  else assert.match(app, /el\.href = conversationPathForKey\(key\)/);
  assert.match(app, /initialConversationRoute/);
});

test("MCP checklists show one list of selected connections for every harness", () => {
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

  assert.match(app, /AVAILABLE_MCPS\s*=\s*\{\s*connections:\s*null\s*\}/);
  assert.match(app, /\/api\/mcp\/available\?engine=\$\{encodeURIComponent\(list\)\}/);
  assert.match(app, /loadMcpCatalog\("connections"\)/);
  assert.match(app, /data-mcp-engine/);
  assert.match(app, /loading MCP lists/);
  assert.match(app, /allowedMcps: selectedMcpEntries\(mcpsBox, "connections"\)/);
  assert.doesNotMatch(app, /allowedCodexMcps:/, "the retired per-harness list is never sent");
  assert.match(app, /captureMcpSelection/);
  assert.match(app, /paintAllMcpBoxes/);
});

test("admin capability labels state the effective network boundary", () => {
  // The legacy editors' labels in app.js, and the Conversations page's (ui/admin-pages/channels/
  // model.ts), the one source once the dashboard release paints the editors too.
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8")
    + readFileSync(new URL("../ui/admin-pages/channels/model.ts", import.meta.url), "utf8");
  assert.match(app, /approved-domain network/);
  assert.match(app, /unrestricted network/);
  // The switch belongs to the channel's container: no harness makes the label say otherwise.
  assert.doesNotMatch(app, /network unsupported/);
});

test("channel, DM, and group detail paths round-trip to selection keys", () => {
  assert.equal(conversationKindForChannel({ type: "channel" }), "channel");
  assert.equal(conversationKindForChannel({ type: "group" }), "group");
  assert.equal(conversationKindForChannel({ type: "mpim" }), "group");
  assert.equal(conversationKindForChannel({ type: "im", isDM: true }), "dm");
  const cases = [
    ["channel", "C123", "ch:C123"],
    ["dm", "D456", "dm:D456"],
    ["group", "G789", "ch:G789"],
    ["group", "mpdm-A1.B2-3", "ch:mpdm-A1.B2-3"],
  ];
  for (const [kind, channelId, key] of cases) {
    const path = `/conversations/${kind}/${channelId}`;
    assert.equal(pathForConversation(kind, channelId), path);
    assert.deepEqual(conversationRouteForPath(path), { kind, channelId, key });
    assert.deepEqual(conversationRouteForPath(`${path}/`), { kind, channelId, key });
    assert.equal(viewForPath(path), "channels");
  }
  for (const id of ["channel", "user", "admin"]) {
    const path = pathForConversation("template", id);
    assert.equal(path, `/conversations/template/${id}`);
    assert.deepEqual(conversationRouteForPath(path), { kind: "template", template: id, key: "tpl:" + id });
    assert.equal(viewForPath(path), "channels");
  }
  assert.equal(pathForConversation("template", "unknown"), "/conversations");
  assert.equal(pathForConversation("unknown", "C123"), "/conversations");
  assert.equal(pathForConversation("channel", "bad/id"), "/conversations");
  assert.equal(conversationRouteForPath("/conversations/channel/bad/id"), null);
});

test("a namespaced conversation id (Teams, Google Chat) gets an address that reopens the same conversation", async () => {
  const model = await import("../ui/admin-pages/channels/model.ts");
  const cases = [
    ["dm", "teams:a:1Xy-Z_9abc", "/conversations/dm/teams:a:1Xy-Z_9abc", "dm:teams:a:1Xy-Z_9abc"],
    ["channel", "teams:19:abc123@thread.tacv2", "/conversations/channel/teams:19:abc123@thread.tacv2", "ch:teams:19:abc123@thread.tacv2"],
    ["dm", "gchat:spaces/AAAAbC-d_1", "/conversations/dm/gchat:spaces%2FAAAAbC-d_1", "dm:gchat:spaces/AAAAbC-d_1"],
    ["group", "gchat:spaces/AAQ9", "/conversations/group/gchat:spaces%2FAAQ9", "ch:gchat:spaces/AAQ9"],
  ];
  for (const [kind, channelId, path, key] of cases) {
    assert.equal(pathForConversation(kind, channelId), path, `the shell writes ${channelId}`);
    assert.equal(model.pathForConversation(kind, channelId), path, `the release page writes ${channelId} the same way`);
    assert.deepEqual(conversationRouteForPath(path), { kind, channelId, key }, `${path} reads back the exact id`);
    assert.deepEqual(conversationRouteForPath(`${path}/`), { kind, channelId, key });
    // A pasted link with ':' and '@' escaped too reads back the same id.
    assert.deepEqual(conversationRouteForPath(`/conversations/${kind}/${encodeURIComponent(channelId)}`), { kind, channelId, key });
    assert.equal(viewForPath(path), "channels");
    assert.equal(isAdminShellPath(path), true, `the server serves the shell at ${path}`);
  }
  // The release list's row link names the same address the shell writes.
  assert.equal(model.pathForKey("dm:gchat:spaces/AAAAbC-d_1", []), "/conversations/dm/gchat:spaces%2FAAAAbC-d_1");
  assert.equal(model.pathForKey("ch:teams:19:abc123@thread.tacv2", [{ channelId: "teams:19:abc123@thread.tacv2", type: "channel" }]),
    "/conversations/channel/teams:19:abc123@thread.tacv2");
  // Not a shape the gateway issues: no address, and nothing an address can smuggle in.
  for (const id of ["..", ".", "bad/id", "../etc", "x y", "<script>", "Teams:x", "teams:", ":x", "a%2Fb", `teams:${"a".repeat(400)}`]) {
    assert.equal(pathForConversation("dm", id), "/conversations", id);
    assert.equal(model.pathForConversation("dm", id), "/conversations", id);
  }
  for (const path of ["/conversations/dm/..", "/conversations/dm/%2E%2E", "/conversations/dm/%2e", "/conversations/dm/..%2Fsettings", "/conversations/dm/bad%2Fid",
    "/conversations/dm/%E0%A4%A", "/conversations/dm/x%20y", "/conversations/dm/%3Cscript%3E", "/conversations/dm/gchat:spaces/AAA"]) {
    assert.equal(conversationRouteForPath(path), null, path);
  }
  // A dot is a file to the server: only a segment that decodes to an issued id earns the shell.
  for (const path of ["/conversations/dm/..", "/conversations/dm/..%2Fsettings", "/conversations/dm/a.b%2Fc", "/conversations/dm/x.y%20z", "/conversations/dm/teams:x.y%3Cb%3E"]) {
    assert.equal(isAdminShellPath(path), false, path);
  }
});

test("the server's shell predicate answers every address the browser router builds, and no sign-in path", () => {
  for (const path of ADMIN_VIEW_PATHS) assert.equal(isAdminShellPath(path), true, path);
  for (const [kind, id] of [["channel", "C123"], ["dm", "D456"], ["group", "mpdm-A1.B2-3"], ["template", "admin"]]) {
    const path = pathForConversation(kind, id);
    assert.ok(conversationRouteForPath(path), path);
    assert.equal(isAdminShellPath(path), true, path);
  }
  // src/web/auth.js OPEN_PATHS, reachable without a session: never the shell.
  for (const path of ["/login", "/login.html", "/api/login", "/api/health", "/api/skills/webhook/github", "/mcp/skills", "/login.js", "/passkeys.js", "/favicon.svg",
    "/fonts/geist-latin.woff2"]) {
    assert.equal(isAdminShellPath(path), false, path);
  }
  for (const path of ["/conversations/channel/a.b/c", "/conversations/other/a.b", "/x.y", "/2fa", "/activity/x", "/file-editor", "/internal/x"]) {
    assert.equal(isAdminShellPath(path), false, path);
  }
});

test("API docs preserve the verified Make Slack trigger requirements", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  // The legacy view in index.html, or the admin page of the checkout's dashboard release once that
  // release provides the API view (ui/admin-pages/api/reference.ts), with the chat system's own
  // names and the bot's member ID passed in by the admin shell (public/app.js apiDocsHost).
  const release = JSON.parse(readFileSync(new URL("../public/ui/release.json", import.meta.url), "utf8"));
  if (release.admin?.pages?.some((page) => page.view === "api")) {
    const reference = readFileSync(new URL("../ui/admin-pages/api/reference.ts", import.meta.url), "utf8");
    const shell = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
    assert.match(shell, /messageModule: "slack:CreateMessage"/);
    assert.match(shell, /botMemberId: typeof settings\?\.slack\?\.botUserId === "string"/, "the Make help names the connected bot's member ID dynamically");
    assert.match(reference, /code\(botMemberId \|\| "your bot's member ID"\)/);
    for (const source of [reference, shell]) assert.doesNotMatch(source, /U0BAQFWHNAK|U05ABGR1NSC/, "no workspace-specific member IDs are baked into the product");
    assert.match(reference, /A0X0JM3SB/);
    assert.match(reference, /B059F7J9QR4/);
    assert.match(reference, /ifempty\(62\.thread_ts; 62\.ts\)/);
    assert.match(reference, /Both the gateway bot and the Make app must be members/);
    return;
  }
  assert.match(html, /slack:CreateMessage/);
  assert.match(html, /data-bot-user-id/, "the Make help names the connected bot's member ID dynamically");
  assert.doesNotMatch(html, /U0BAQFWHNAK|U05ABGR1NSC/, "no workspace-specific member IDs are baked into the product");
  assert.match(html, /A0X0JM3SB/);
  assert.match(html, /B059F7J9QR4/);
  assert.match(html, /ifempty\(62\.thread_ts; 62\.ts\)/);
  assert.match(html, /Both the gateway bot and the Make app must be members/);
});

const { createWebApp } = await import("../src/web/app.js");
const slackStub = { snapshot: () => ({ status: "disconnected", connected: false }), getClient: () => null };
const app = createWebApp({ slack: slackStub });
const server = await new Promise((resolve) => {
  const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
});
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

test("direct visits and refreshes serve the admin shell at every page path", async () => {
  // A conversation id may carry a dot (a group conversation's name): its address is a view, not a file.
  const paths = [...ADMIN_VIEW_PATHS, "/conversations/channel/C123", "/conversations/dm/D456", "/conversations/group/G789", "/conversations/group/mpdm-A1.B2-3",
    "/conversations/group/mpdm-A1.B2-3/", "/conversations/template/user"];
  for (const path of paths) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type") || "", /^text\/html/);
    assert.match(response.headers.get("cache-control") || "", /no-cache/);
    assert.match(await response.text(), /id="view-dashboard"/);
  }
});

test("an unknown view-shaped path gets the shell, whose router shows its not-found state instead of Overview", async () => {
  for (const path of ["/not-an-admin-page", "/conversations/unknown/C123", "/conversations/channel/bad/id", "/conversations/template/unknown", "/ops/runs"]) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    assert.match(await response.text(), /id="view-dashboard"/, path);
    assert.equal(viewForPath(path), null, `${path}: no view claims it, so app.js shows the not-found state`);
  }
  // A release page claims its own paths, ahead of a legacy view of the same path.
  const pages = [{ view: "ops", label: "Operations", paths: ["ops", "ops/runs"], entry: "admin-pages/ops.js" }, { view: "people", label: "People", paths: ["users"], entry: "admin-pages/people.js" }];
  assert.equal(viewForPath("/ops/runs", pages), "ops");
  assert.equal(viewForPath("/users", pages), "people");
  assert.equal(pathForView("ops", pages), "/ops");
  assert.equal(titleForView("ops", pages), "Operations");
  assert.equal(viewForPath("/index.html"), "dashboard");
  // Files, other routers, the sign-in paths and case variants never get the shell.
  for (const path of ["/not.a.page", "/Overview", "/api", "/api/not-a-route", "/ui", "/ui/x", "/f", "/approve", "/resume/x", "/file-anything", "/conversation-settings", "/login"]) {
    const response = await fetch(base + path, { redirect: "manual" });
    assert.notEqual(response.status, 200, path);
    assert.doesNotMatch(await response.text(), /id="view-dashboard"/, path);
  }
});
