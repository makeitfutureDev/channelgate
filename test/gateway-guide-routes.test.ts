// Settings → Chat operating manual's admin API (src/web/routes/gateway-guide.ts), a second door to
// the gateway_guide tool's own functions (src/gateway/guide.js over guide-overrides.ts):
//   - GET /api/gateway-guide lists every admin-saved page with its state (current, stale, new page;
//     a platform page carries its chat system's registry label) and counts the stale ones;
//   - GET …/compare answers the unified diff against the shipped page, and against the page's base
//     ("what shipped changed since"); a page with no shipped counterpart is refused in words;
//   - POST …/keep marks a saved page reviewed (current); POST …/reset deletes one page, and the
//     answer is the fresh status; resetting never reaches the whole manual from here;
//   - an invalid file is a 400 and a page nobody saved a 404, before anything changes;
//   - each POST writes one audit row naming the admin and the file, never the page's content;
//   - a signed-out caller, a session whose account is no longer an admin's and an unlinked session
//     get exactly the answer every other admin route gives them.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test, { after } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;
process.env.CG_BIND_HOST = "127.0.0.1";

const { saveSettings } = await import("../src/config/settings.js");
const { setUser } = await import("../src/config/store.js");
const { createAdminAccount, ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp } = await import("../src/web/app.js");
const { readEvents } = await import("../src/util/logger.js");
const guide = await import("../src/gateway/guide.js");

const ADMIN = "UGUIDEROUTESADMIN";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const shipped = (rel: string) => readFileSync(path.join(guide.defaultGuideDir(), rel), "utf8");
const SECRET_LINE = "Saved-page body that must never reach the audit trail.";

// Plant admin-saved pages in the scratch runtime root: `stale` is based on an older shipped text,
// `current` on today's shipped page, `added` has no shipped counterpart.
function plant() {
  const dir = guide.overrideGuideDir();
  const write = (rel: string, text: string) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  };
  const older = "# Reminders\n\nAn older shipped page.\n";
  write("references/reminders.md", `${older}${SECRET_LINE}\n`);
  write(".base/references/reminders.md", older);
  write("platforms/msteams/platform.md", `${shipped("platforms/msteams/platform.md")}\nOne admin line.\n`);
  write("references/house-rules.md", "# House rules\n\nOur own page.\n");
  const at = new Date().toISOString();
  write(".base.json", JSON.stringify({ version: 1, files: {
    "references/reminders.md": { sha256: sha256(older), at, source: "recorded" },
    "platforms/msteams/platform.md": { sha256: sha256(shipped("platforms/msteams/platform.md")), at, source: "recorded" },
  } }));
}

saveSettings({ adminPassword: "guide-routes-test-password", publicUrl: "" });
await setUser(ADMIN, { name: "Guide routes admin", isAdmin: true });
const sessionCookie = (account: unknown) => {
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, account);
  return cookie;
};
const adminCookie = sessionCookie(ensureUserAdminAccount(ADMIN));

const app = createWebApp({ slack: { snapshot: () => ({ connected: false }), getClient: () => null } } as never);
const server: Server = await new Promise(resolve => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));

async function call(method: string, route: string, { cookie = adminCookie, body }: { cookie?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { "X-CG-Request": "1" };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${route}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, json, text };
}

const byFile = (answer: any) => Object.fromEntries(answer.files.map((entry: any) => [entry.file, entry]));
const guideEvents = () => readEvents({ limit: 50 }).filter((event: any) => String(event.event).startsWith("gateway_guide_"));

test("an admin lists the saved pages with their states and the stale count", async () => {
  plant();
  const { status, json } = await call("GET", "/api/gateway-guide");
  assert.equal(status, 200);
  const pages = byFile(json);
  assert.deepEqual(Object.keys(pages).sort(), ["platforms/msteams/platform.md", "references/house-rules.md", "references/reminders.md"]);
  assert.equal(pages["references/reminders.md"].state, "stale");
  assert.equal(pages["platforms/msteams/platform.md"].state, "current");
  assert.equal(pages["platforms/msteams/platform.md"].platformLabel, "Microsoft Teams");
  assert.equal(pages["references/house-rules.md"].state, "new-page");
  assert.ok(pages["references/reminders.md"].savedAt);
  assert.equal(json.stale, 1);
  // The list carries no page's text.
  assert.ok(!JSON.stringify(json).includes(SECRET_LINE));
});

test("compare answers the diff against the shipped page and against the base", async () => {
  plant();
  const shippedDiff = await call("GET", "/api/gateway-guide/compare?file=references/reminders.md");
  assert.equal(shippedDiff.status, 200);
  assert.equal(shippedDiff.json.against, "shipped");
  assert.equal(shippedDiff.json.file, "references/reminders.md");
  assert.match(shippedDiff.json.diff, /^--- references\/reminders\.md \(admin-saved/m);
  assert.match(shippedDiff.json.diff, new RegExp(`^-${SECRET_LINE}$`, "m"));
  assert.equal(typeof shippedDiff.json.truncated, "boolean");

  const since = await call("GET", "/api/gateway-guide/compare?file=references/reminders.md&against=base");
  assert.equal(since.status, 200);
  assert.equal(since.json.against, "base");
  assert.match(since.json.diff, /the shipped version the saved page is based on/);
  assert.ok(!since.json.diff.includes(SECRET_LINE), "the base side is the older shipped page, not the saved one");

  // A page an admin added has nothing shipped to compare with: refused in words.
  const added = await call("GET", "/api/gateway-guide/compare?file=references/house-rules.md");
  assert.equal(added.status, 409);
  assert.match(added.json.error, /no shipped page has that name/);
});

test("an invalid file is a 400 and a page nobody saved a 404, and nothing changes", async () => {
  plant();
  const before = readFileSync(path.join(guide.overrideGuideDir(), ".base.json"), "utf8");
  for (const file of ["../settings.json", "references/../SKILL.md", "notes.txt", "platforms/nosuch/page.md", "", ".base.json"]) {
    for (const [method, route, body] of [
      ["GET", `/api/gateway-guide/compare?file=${encodeURIComponent(file)}`, undefined],
      ["POST", "/api/gateway-guide/keep", { file }],
      ["POST", "/api/gateway-guide/reset", { file }],
    ] as const) {
      const answer = await call(method, route, { body });
      assert.equal(answer.status, 400, `${method} ${route} ${JSON.stringify(file)}`);
    }
  }
  // No file at all never resets the whole manual.
  assert.equal((await call("POST", "/api/gateway-guide/reset", { body: {} })).status, 400);
  for (const [method, route, body] of [
    ["GET", "/api/gateway-guide/compare?file=references/approvals.md", undefined],
    ["POST", "/api/gateway-guide/keep", { file: "references/approvals.md" }],
    ["POST", "/api/gateway-guide/reset", { file: "references/approvals.md" }],
  ] as const) {
    const answer = await call(method, route, { body });
    assert.equal(answer.status, 404, `${method} ${route}`);
    assert.match(answer.json.error, /is not customized/);
  }
  assert.equal(readFileSync(path.join(guide.overrideGuideDir(), ".base.json"), "utf8"), before);
  assert.ok(existsSync(path.join(guide.overrideGuideDir(), "references/reminders.md")));
});

test("keep marks a stale page current, reset deletes one page; each is audited without content", async () => {
  plant();
  const seen = guideEvents().length;
  const kept = await call("POST", "/api/gateway-guide/keep", { body: { file: "references/reminders.md" } });
  assert.equal(kept.status, 200);
  assert.equal(kept.json.file, "references/reminders.md");
  assert.equal(byFile(kept.json)["references/reminders.md"].state, "current");
  assert.equal(kept.json.stale, 0);
  // The saved page itself is unchanged.
  assert.match(readFileSync(path.join(guide.overrideGuideDir(), "references/reminders.md"), "utf8"), new RegExp(SECRET_LINE));

  // A page an admin added cannot be kept: there is nothing to review it against.
  const keepAdded = await call("POST", "/api/gateway-guide/keep", { body: { file: "references/house-rules.md" } });
  assert.equal(keepAdded.status, 409);

  const reset = await call("POST", "/api/gateway-guide/reset", { body: { file: "references/reminders.md" } });
  assert.equal(reset.status, 200);
  assert.equal(reset.json.file, "references/reminders.md");
  assert.deepEqual(Object.keys(byFile(reset.json)).sort(), ["platforms/msteams/platform.md", "references/house-rules.md"]);
  assert.ok(!existsSync(path.join(guide.overrideGuideDir(), "references/reminders.md")));
  // The other saved pages stay.
  assert.ok(existsSync(path.join(guide.overrideGuideDir(), "references/house-rules.md")));

  const events = guideEvents().slice(0, guideEvents().length - seen);
  assert.deepEqual(events.map((event: any) => event.event).sort(), ["gateway_guide_kept", "gateway_guide_reset"]);
  for (const event of events) {
    assert.equal(event.file, "references/reminders.md");
    assert.match(event.actor, /^admin:/);
    assert.equal(event.author, event.actor);
    assert.equal(event.userId, ADMIN);
    assert.ok(!JSON.stringify(event).includes(SECRET_LINE), "no page content in the audit row");
    assert.ok(!JSON.stringify(event).includes("older shipped page"));
  }

  // Resetting the last pages leaves every page shipped.
  await call("POST", "/api/gateway-guide/reset", { body: { file: "platforms/msteams/platform.md" } });
  const last = await call("POST", "/api/gateway-guide/reset", { body: { file: "references/house-rules.md" } });
  assert.deepEqual(last.json.files, []);
  assert.equal(last.json.stale, 0);
});

test("signed-out, demoted and unlinked callers get every admin route's own refusal", async () => {
  plant();
  const routes = [["GET", "/api/gateway-guide"], ["GET", "/api/gateway-guide/compare?file=references/reminders.md"],
    ["POST", "/api/gateway-guide/keep"], ["POST", "/api/gateway-guide/reset"]] as const;
  const reference = async (method: string, cookie: string) =>
    call(method, method === "GET" ? "/api/users" : "/api/users/someone", { cookie, body: method === "GET" ? undefined : {} });

  // Signed out.
  for (const [method, route] of routes) {
    const ref = await reference(method, "");
    assert.equal(ref.status, 401);
    const answer = await call(method, route, { cookie: "", body: method === "GET" ? undefined : { file: "references/reminders.md" } });
    assert.deepEqual([answer.status, answer.text], [ref.status, ref.text], `${method} ${route}`);
  }

  // An account that is not linked to an administrator user while one exists.
  const unlinked = sessionCookie(createAdminAccount("guide-unlinked", "Unlinked"));
  for (const [method, route] of routes) {
    const ref = await reference(method, unlinked);
    assert.equal(ref.status, 403);
    const answer = await call(method, route, { cookie: unlinked, body: method === "GET" ? undefined : { file: "references/reminders.md" } });
    assert.deepEqual([answer.status, answer.text], [ref.status, ref.text], `${method} ${route}`);
  }

  // A member: the account's person is no longer an organization admin.
  const MEMBER = "UGUIDEROUTESMEMBER";
  await setUser(MEMBER, { name: "Guide routes member", isAdmin: true });
  const member = sessionCookie(ensureUserAdminAccount(MEMBER));
  await setUser(MEMBER, { name: "Guide routes member", isAdmin: false, approved: true });
  for (const [method, route] of routes) {
    const ref = await reference(method, member);
    assert.ok(ref.status === 401 || ref.status === 403, `a member is refused /api/users (${ref.status})`);
    const answer = await call(method, route, { cookie: member, body: method === "GET" ? undefined : { file: "references/reminders.md" } });
    assert.deepEqual([answer.status, answer.text], [ref.status, ref.text], `${method} ${route}`);
  }
  // Nothing was reset by any of them.
  assert.ok(existsSync(path.join(guide.overrideGuideDir(), "references/reminders.md")));
});
