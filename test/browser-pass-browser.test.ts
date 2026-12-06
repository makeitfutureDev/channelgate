// The browser pass (scripts/browser-pass.ts) run as an operator runs it, against the release
// fixture's server: the working tree's release plus one planted Activity page that logs a console
// error, meets a 500 and tries a POST. As admin and as person it visits every page of the release
// the server serves, reports the planted error and the 500, refuses the POST before it reaches
// the server (a named write flow lets its own request through and nothing else), and writes no
// session value into the evidence folder.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
const { saveSettings } = await import("../src/config/settings.js");
const { setUser } = await import("../src/config/store.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp }: Record<string, any> = await import("../src/web/app.js");
const { createActivityGrantUrl } = await import("../src/web/activity.js");
const { overlaySource } = await import("./ui-browser-fixture.ts");
const { redactUrl, sweep, parseArgs } = await import("../scripts/browser-pass.ts");

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ADMIN = "U_PASS_ADMIN", PERSON = "U_PASS_PERSON";
const URL_SECRET = "planted-sign-in-secret-value";

// The planted page: a console error, a 500 (its URL carries a sign-in token) and a write.
const PLANTED_JS = `const boot = JSON.parse(document.getElementById("cg-boot").textContent);
console.error("planted console error");
fetch("/planted-500?token=${URL_SECRET}").catch(() => {});
fetch(boot.base + "/api/theme", { method: "POST", headers: { "Content-Type": "application/json", "X-CG-CSRF": boot.csrf }, body: JSON.stringify({ theme: "dark" }) }).catch(() => {});
const title = document.createElement("h1");
title.id = "planted";
title.textContent = "Planted";
document.getElementById("cg-app").append(title);
`;
const PLANTED = { view: "planted", label: "Planted", order: 99, paths: ["planted"], entry: "activity/pages/planted.js", styles: [] };

interface Visit { kind: string; view: string; path: string; flows: { name: string; ran: boolean }[]; allowedWrites: { url: string; flow?: string }[]; consoleErrors: string[]; failedRequests: { method: string; url: string; status: number }[]; blockedWrites: { method: string; url: string }[] }

function runPass(args: string[]): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(repoRoot, "scripts", "browser-pass.ts"), ...args], { cwd: repoRoot, env: process.env });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdout.resume();
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

test("the redaction keeps sign-in tokens and session values out of URLs and text", () => {
  assert.equal(redactUrl("http://h/x?token=abc&view=1#k3yK3yK3yK3yK3yK3y"), "http://h/x?token=REDACTED&view=1#REDACTED");
  assert.equal(redactUrl("http://h/activity/login?setupGrant=zzz"), "http://h/activity/login?setupGrant=REDACTED");
  assert.equal(redactUrl("http://h/settings#mcps"), "http://h/settings#mcps", "a section hash stays");
  assert.equal(redactUrl("http://h/approve/abcdefghijklmnopqrstu"), "http://h/approve/REDACTED");
  assert.equal(sweep('{"a":"cookie-value-1234 and cookie-value-1234"}', ["cookie-value-1234", "short"]), '{"a":"[REDACTED] and [REDACTED]"}');
  assert.throws(() => parseArgs(["--base", "http://h", "--storage", "/etc/hostname", "--out", "/etc"]), /inside --out/);
  assert.throws(() => parseArgs(["--base", "http://h", "--storage", "/etc/hostname", "--out", "/tmp/x", "--allow-writes=nope"]), /no flow named nope/);
});

test("the browser pass visits every served page as admin and as person and reports what it met", { skip: !process.env.CG_BROWSER_MODULE, timeout: 600_000 }, async (t) => {
  saveSettings({ publicUrl: "", adminPassword: "disposable-browser-pass-fixture", apiKey: "" });
  await setUser(ADMIN, { name: "Pass administrator", isAdmin: true, approved: true });
  await setUser(PERSON, { name: "Pass person", isAdmin: false, approved: true });
  let adminCookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { adminCookie = value.split(";")[0]; } }, ensureUserAdminAccount(ADMIN));
  const client = { auth: { test: async () => ({ user_id: "B_GATEWAY" }) }, conversations: { members: async () => ({ members: [ADMIN, PERSON] }) } };
  const slack = { snapshot: () => ({ connected: true, status: "connected", teamId: "T_WORK" }), getClient: () => client };
  const app = createWebApp({ uiSource: overlaySource({ files: { "activity/pages/planted.js": PLANTED_JS }, activity: [PLANTED] }), slack });
  // Every write that reaches the server, and the planted 500.
  const writes: string[] = [];
  const server = await new Promise<Server>((resolve) => {
    const started = http.createServer((req, res) => {
      if (req.method !== "GET" && req.method !== "HEAD") writes.push(`${req.method} ${req.url}`);
      if (req.url?.startsWith("/planted-500")) { res.statusCode = 500; res.end("planted"); return; }
      app(req, res);
    }).listen(0, "127.0.0.1", () => resolve(started));
  });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  saveSettings({ publicUrl: base });

  // A person's session through the real exchange of a sign-in link, as Playwright would store it.
  const link = await createActivityGrantUrl({ baseUrl: base, ownerId: PERSON, teamId: "T_WORK" });
  const exchanged = await fetch(`${base}/activity/exchange`, { method: "POST", headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ token: new URL(link).hash.slice(1) }) });
  assert.equal(exchanged.status, 200);
  const personUrl = ((await exchanged.json()) as { url: string }).url;
  const personSession = personUrl.split("/")[2];
  const cookieOf = (header: string) => {
    const [pair, ...attributes] = header.split(";").map(part => part.trim());
    const at = pair.indexOf("=");
    const pathAttr = attributes.find(item => /^path=/i.test(item));
    return { name: pair.slice(0, at), value: pair.slice(at + 1), domain: "localhost", path: pathAttr ? pathAttr.slice(5) : "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" };
  };
  const personCookies = exchanged.headers.getSetCookie().map(cookieOf);
  const shell = await (await fetch(`${base}${personUrl}`, { headers: { cookie: personCookies.map(c => `${c.name}=${c.value}`).join("; ") } })).text();
  const personCsrf = /"csrf":"([A-Za-z0-9_-]+)"/.exec(shell)?.[1] ?? "";
  assert.ok(personCsrf, "the shell carries a CSRF token");

  // The session files live apart from the evidence folders.
  const sessions = mkdtempSync(path.join(os.tmpdir(), "cg-pass-sessions-"));
  const folders = [sessions];
  t.after(() => { for (const folder of folders) rmSync(folder, { recursive: true, force: true }); });
  const adminState = path.join(sessions, "admin.json"), personState = path.join(sessions, "person.json");
  writeFileSync(adminState, JSON.stringify({ cookies: [{ ...cookieOf(adminCookie), path: "/" }], origins: [] }));
  writeFileSync(personState, JSON.stringify({ cookies: personCookies, origins: [{ origin: base, localStorage: [{ name: "cg-note", value: "stored-local-value-123" }] }] }));
  const secrets = [adminCookie.split("=")[1], ...personCookies.map(c => c.value), personCsrf, personSession, URL_SECRET, "stored-local-value-123"];

  writes.length = 0; // the sign-in above was the test's own
  const runs = [
    { role: "admin", state: adminState, args: ["--widths", "1280x800", "--themes", "dark"] },
    // One named write flow: its own request goes through, every other write stays blocked.
    { role: "person", state: personState, args: ["--widths", "390x844", "--themes", "light", "--allow-writes=feed-history"] },
  ];
  for (const run of runs) {
    const out = mkdtempSync(path.join(os.tmpdir(), `cg-pass-${run.role}-`));
    folders.push(out);
    const result = await runPass(["--base", base, "--storage", run.state, "--out", out, "--as", run.role, ...run.args]);
    assert.ok(result.code === 0 || result.code === 1, `${run.role}: the pass finished (${result.code}): ${result.stderr.slice(-2000)}`);
    const text = readFileSync(path.join(out, "report.json"), "utf8");
    const sheet = readFileSync(path.join(out, "index.html"), "utf8");
    const report = JSON.parse(text);
    const visits = report.visits as Visit[];

    // Every page of the served release, at each of its paths (the planted page is in it).
    const manifest = await (await fetch(`${base}/ui/${report.release.revision}/release.json`)).json() as { admin: { pages: { view: string; paths: string[] }[] }; activity: { pages: { view: string; paths: string[] }[] } };
    assert.ok(manifest.activity.pages.some(page => page.view === "planted"), "the served release carries the planted page");
    const areas = run.role === "admin" ? (["admin", "activity"] as const) : (["activity"] as const);
    for (const area of areas) {
      for (const page of manifest[area].pages) {
        for (const at of page.paths) {
          assert.ok(visits.some(item => item.kind === `${area}-page` && item.view === page.view && (at ? item.path.endsWith(`/${at}`) : /^\/activity\/[^/]+$/.test(item.path))),
            `${run.role}: ${area} page ${page.view} at "${at}" visited`);
        }
      }
    }
    if (run.role === "person") assert.deepEqual(report.skipped.filter((item: { kind: string }) => item.kind === "admin-page").map((item: { view: string }) => item.view), manifest.admin.pages.map(page => page.view));
    else assert.ok(visits.some(item => item.kind === "admin-view" && item.path === "/automations"), "the admin nav views that are not release pages");
    assert.ok(visits.some(item => item.kind === "activity-settings-section" && item.path.endsWith("/settings#mcps")), `${run.role}: a Settings section`);
    assert.ok(visits.some(item => item.kind === "passkeys"), `${run.role}: passkey management`);
    assert.deepEqual(visits.filter(item => item.kind === "login").map(item => item.path), ["/login.html", "/activity/login"], `${run.role}: the sign-in pages`);

    // What the planted page met.
    const planted = visits.find(item => item.view === "planted")!;
    assert.ok(planted.consoleErrors.some(line => line.includes("planted console error")), `${run.role}: the planted console error`);
    const failed = planted.failedRequests.find(item => item.status === 500);
    assert.ok(failed && /\/planted-500\?token=REDACTED$/.test(failed.url), `${run.role}: the planted 500, its token redacted: ${JSON.stringify(planted.failedRequests)}`);
    assert.ok(planted.blockedWrites.some(item => item.method === "POST" && item.url.endsWith("/api/theme")), `${run.role}: the POST was blocked`);
    const feed = visits.find(item => item.kind === "activity-page" && item.view === "activity")!;
    if (run.role === "person") {
      assert.deepEqual(feed.flows.map(flow => [flow.name, flow.ran]), [["feed-history", true]], "the named flow ran");
      assert.ok(feed.allowedWrites.some(item => item.flow === "feed-history" && item.url.endsWith("/api/history")), "its request was let through");
    } else assert.deepEqual(feed.flows, [], "no flow runs without --allow-writes");

    // Nothing a session is made of reached the evidence folder.
    for (const value of secrets) {
      assert.ok(!text.includes(value), `${run.role}: report.json holds no session value`);
      assert.ok(!sheet.includes(value), `${run.role}: index.html holds no session value`);
    }
    assert.doesNotMatch(text, /\/activity\/(?!login|app|from-admin|open|\[REDACTED\])[A-Za-z0-9_-]{16}/, `${run.role}: no Activity session id`);
    assert.deepEqual(readdirSync(out).sort(), ["index.html", "report.json", "shots"], `${run.role}: only the report, the sheet and the screenshots`);
    const shots = readdirSync(path.join(out, "shots"));
    assert.ok(shots.every(name => name.endsWith(".png")), `${run.role}: screenshots only`);
    assert.equal(shots.length, visits.length + visits.reduce((sum, item) => sum + item.flows.filter(flow => flow.ran).length, 0), `${run.role}: one per visit and per flow`);
    assert.equal(sheet.includes("<script"), false, "the contact sheet runs no script");
    if (run.role === "admin") assert.deepEqual(writes, [], "read-only: no write reached the server");
  }
  // The person's run named feed-history: its one request, and nothing else, reached the server.
  assert.deepEqual(writes, [`POST /activity/${personSession}/api/history`]);
});
