// Security hardening of the admin web surface (audit 2026-10-23, batch 1):
//   - case-variant URLs ("/API/settings") can no longer slip past the path guards into the router;
//   - the admin shell and login page carry a Content-Security-Policy with no inline script, and
//     every response carries nosniff / frame-denial headers;
//   - an unexpected error answers with a bare status, never a stack trace;
//   - the background-job "Check status" button is gated like /status and scoped to its channel;
//   - the file explorer's share/preview/edit paths re-prove the opened descriptor under the root;
//   - the License card escapes the platform-supplied free text; the service unit runs in
//     production mode; the internal IPC secret is compared in constant time.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";
import { settingsPageSource, settingsReleased } from "./settings-release.js";

ensureTestEnv();
process.env.CG_BIND_HOST = "127.0.0.1";
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

const { saveSettings } = await import("../src/config/settings.js");
const { noPasswordLockdown, authMiddleware, isApiPath } = await import("../src/web/auth.js");
const { importMapFor, shellContentSecurityPolicy } = await import("../src/web/assets.js");
const { createWebApp } = await import("../src/web/app.js");

function fakeRes() {
  const res = { statusCode: 200, body: null, redirectedTo: "", headers: {} };
  res.status = (code) => { res.statusCode = code; return res; };
  res.set = (name, value) => { res.headers[String(name).toLowerCase()] = value; return res; };
  res.json = (payload) => { res.body = payload; return res; };
  res.redirect = (to) => { res.redirectedTo = to; return res; };
  return res;
}
function call(middleware, req) {
  const res = fakeRes();
  let passed = false;
  middleware({ method: "GET", headers: {}, ...req }, res, () => { passed = true; });
  return { res, passed };
}

// ── Case-variant paths ──────────────────────────────────────────────────────────
test("the path guards treat /API/... exactly like /api/...", () => {
  for (const p of ["/api/settings", "/API/settings", "/Api/Settings", "/API/runs"]) assert.equal(isApiPath(p), true, p);
  assert.equal(isApiPath("/apix"), false);
  assert.equal(isApiPath("/login.html"), false);

  saveSettings({ bindHost: "127.0.0.1", adminPassword: "", apiKey: "" });
  for (const p of ["/API/settings", "/Api/channels", "/API/runs"]) {
    const { res, passed } = call(noPasswordLockdown, { path: p });
    assert.equal(passed, false, `${p} must be refused by the lockdown`);
    assert.equal(res.statusCode, 403);
  }

  saveSettings({ bindHost: "127.0.0.1", adminPassword: "a-real-password", apiKey: "" });
  for (const p of ["/API/settings", "/API/users"]) {
    const { res, passed } = call(authMiddleware, { path: p });
    assert.equal(passed, false, `${p} must not pass without a session`);
    assert.equal(res.statusCode, 401, `${p} answers the API 401, not the page redirect`);
    assert.equal(res.headers["cache-control"], "no-store", `${p}: a refusal is never cached`);
  }
  saveSettings({ bindHost: "127.0.0.1", adminPassword: "", apiKey: "" });
});

// ── Live app: routing, headers, error handler ───────────────────────────────────
const slackStub = { snapshot: () => ({ status: "disconnected", connected: false }), getClient: () => null };
const app = createWebApp({ slack: slackStub });
const server = await new Promise((resolve) => {
  const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
});
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

test("a case variant of an API path never reaches the router: refused by the guards, else a 404", async () => {
  assert.equal(app.get("case sensitive routing"), true);
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.ok((await health.json()).instanceId);
  // Two layers: the lowercase-aware guards answer first (403 here — the test install has no admin
  // password, so the lockdown refuses every API path), and case-sensitive routing would 404 anything
  // they let through. Either way the handler behind the path is never reached.
  for (const p of ["/API/health", "/Api/health", "/API/settings", "/API/runs", "/API/users"]) {
    const response = await fetch(base + p);
    assert.ok([401, 403, 404].includes(response.status), `${p}: ${response.status}`);
    assert.doesNotMatch(await response.text(), /instanceId|"ok":true/, p);
  }
  // Non-API paths keep their exact-case routes; a case variant of a page is a plain 404.
  assert.equal((await fetch(`${base}/Overview`)).status, 404);
});

test("the admin shell and the login page carry a no-inline-script CSP and frame denial", async () => {
  // The shell narrows script-src to an origin it knows: the configured public address.
  saveSettings({ publicUrl: base });
  for (const p of ["/", "/overview", "/login.html"]) {
    const response = await fetch(base + p);
    assert.equal(response.status, 200, p);
    const csp = response.headers.get("content-security-policy") || "";
    assert.match(csp, /default-src 'self'/, p);
    if (p === "/login.html") assert.match(csp, /script-src 'self'(;|$)/, `${p}: scripts are same-origin`);
    else {
      // The admin shell names this origin's exact modules, the release path and the import-map hash.
      const sources = /script-src ([^;]*)/.exec(csp)[1].split(" ");
      assert.equal(sources.filter((source) => /^'sha256-[A-Za-z0-9+/=]+'$/.test(source)).length, 1, p);
      const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      for (const source of sources.filter((source) => !source.startsWith("'sha256-"))) {
        assert.match(source, new RegExp(`^${escaped}/(?:[a-z][a-z0-9-]*\\.js|ui/[0-9a-f]{64}/)$`), `${p}: ${source}`);
      }
      assert.ok(sources.includes(`${base}/app.js`) && sources.includes(`${base}/passkeys.js`) && sources.includes(`${base}/automation-board.js`), p);
    }
    assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/, p);
    assert.match(csp, /frame-ancestors 'none'/, p);
    assert.match(csp, /object-src 'none'/, p);
    assert.equal(response.headers.get("x-frame-options"), "DENY", p);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", p);
    assert.equal(response.headers.get("referrer-policy"), "same-origin", p);
  }
  // A Host the gateway does not recognise names no origin: the shell then keeps 'self'.
  const foreign = await new Promise((resolve, reject) => {
    const request = http.get(`${base}/overview`, { headers: { Host: "rebound.example" } }, (response) => { response.resume(); resolve(response.headers["content-security-policy"] || ""); });
    request.on("error", reject);
  });
  assert.match(foreign, /script-src 'self' 'sha256-[A-Za-z0-9+/=]+'(;|$)/);
  assert.doesNotMatch(foreign, /rebound\.example/);
  // A recognised Host that is not the public address names no origin either: a reverse proxy that
  // rewrites the Host to its upstream (loopback) address, with or without forwarding headers, must
  // not get a policy naming an origin the browser is not on. Nor does a loopback Host when no
  // public address is configured.
  const cspFor = (headers) => new Promise((resolve, reject) => {
    const request = http.get(`${base}/overview`, { headers }, (response) => { response.resume(); resolve(response.headers["content-security-policy"] || ""); });
    request.on("error", reject);
  });
  saveSettings({ publicUrl: "https://gateway.example.test" });
  for (const headers of [{ Host: new URL(base).host }, { Host: new URL(base).host, "X-Forwarded-For": "203.0.113.9", "X-Forwarded-Proto": "https" }, { Host: "localhost" }]) {
    const csp = await cspFor(headers);
    assert.match(csp, /script-src 'self' 'sha256-[A-Za-z0-9+/=]+'(;|$)/, JSON.stringify(headers));
    assert.doesNotMatch(csp, /127\.0\.0\.1|localhost/, JSON.stringify(headers));
  }
  // The public address's Host, kept by the tunnel, names that address's origin.
  const kept = await cspFor({ Host: "gateway.example.test", "X-Forwarded-Proto": "https" });
  assert.match(kept, /script-src [^;]*https:\/\/gateway\.example\.test\/app\.js[ ;]/);
  assert.doesNotMatch(kept, /script-src [^;]*'self'/);
  saveSettings({ publicUrl: "" });
  assert.match(await cspFor({ Host: new URL(base).host }), /script-src 'self' 'sha256-[A-Za-z0-9+/=]+'(;|$)/);
  // The shell's one inline script is the import map (read from the served anchor commit),
  // admitted by the hash of its exact content.
  const json = importMapFor().replace(/^<script type="importmap">/, "").replace(/<\/script>$/, "");
  const expected = `'sha256-${createHash("sha256").update(json).digest("base64")}'`;
  assert.ok(shellContentSecurityPolicy().includes(`script-src 'self' ${expected}`));
  const shell = await (await fetch(`${base}/`)).text();
  assert.ok(shell.includes(json), "the served shell embeds the import map the hash was taken over");
  // No other inline script anywhere in the two pages (the login handler moved to /login.js).
  for (const file of ["index.html", "login.html"]) {
    const inline = (read(`public/${file}`).match(/<script\b(?![^>]*\bsrc=)[^>]*>/g) || []).filter((tag) => !/importmap/.test(tag));
    assert.deepEqual(inline, [], `${file} has no inline <script>`);
    assert.doesNotMatch(read(`public/${file}`), /\son[a-z]+="/i, `${file} has no inline event handlers`);
  }
  assert.equal((await fetch(`${base}/login.js`)).status, 200);
});

test("an error on a public route answers with a bare status and message, never a stack trace", async () => {
  const response = await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
  assert.equal(response.status, 400);
  const text = await response.text();
  assert.doesNotMatch(text, /node_modules|\n\s+at\s|SyntaxError: Unexpected/);
  assert.match(text, /"error"/);
  // The factory registers a final 4-arity error handler (what makes the above hold for every route).
  assert.match(read("src/web/app.js"), /app\.use\(webErrorHandler\);\n  return app;/);
  assert.match(read("src/web/error-handler.ts"), /export function webErrorHandler\(err: [^,]+, req: [^,]+, res: [^,]+, _next: unknown\)/);
});

test("the internal IPC secret is compared in constant time", () => {
  const src = read("src/web/app.js");
  const guard = src.match(/const internalForbidden = \(req\) => \{[\s\S]*?\n  \};/)?.[0] || "";
  assert.match(guard, /timingSafeEqualStr\(/);
  assert.doesNotMatch(guard, /!== secret/);
});

// ── Slack: background-job status, file explorer ─────────────────────────────────
test("the background-job status button runs through the run-control gate and stays in its channel", () => {
  // Slack's legacy button is answered by the card action router's bgjob.status (src/slack/ui-actions.ts),
  // with the conversation and the clicker from Bolt's signed body; behaviour in test/slack-ui-actions.test.ts.
  assert.doesNotMatch(read("src/slack/app.js"), /app\.action\("cg_bgjob_status"/);
  const slack = read("src/slack/ui-actions.ts");
  assert.match(slack, /app\.action\(LEGACY_BGJOB_STATUS_ACTION_ID, /);
  assert.match(slack, /routeClick\(client, BACKGROUND_STATUS_ACTION, envelope, \{ id: text\(\(action as any\)\?\.value\) \}/);
  // The handler admits the clicker to the envelope's conversation (the same gate as /status) and
  // reads the job only for that conversation's slug.
  const handler = read("src/gateway/card-action-handlers.ts");
  assert.match(handler, /await access\(click\.conversationId, click\.actorId\)/);
  assert.match(handler, /backgroundJobStatus\(\{ jobId: click\.ref, slug: entry\.slug/);
  assert.match(read("src/gateway/background-status.js"), /if \(live && live\.slug === slug\)/);
  // status() reports the owning slug so the handler can compare it.
  assert.match(read("src/gateway/background.js"), /return \{ id: j\.id, slug: j\.slug \|\| "", kind:/);
});

// That preview, edit and share refuse a file swapped for a symlink (or whose parent directory was)
// between resolving and opening is proved by behaviour in test/file-explorer-swap-race.test.ts.
// What that test cannot drive is Slack's own click handler: this holds that both of its upload
// calls hand over the root the explorer resolved, which is what switches the re-proof on.
test("the file explorer's share and send-to-me hand the resolved channel root to the upload", () => {
  const src = read("src/slack/handlers/file-explorer.ts");
  const share = src.match(/command\.o === "share"\) \{[\s\S]*?await uploadLocalFile\(\{[\s\S]*?\}\);/)?.[0] || "";
  const sendDm = src.match(/command\.o === "send_dm"\) \{[\s\S]*?await uploadLocalFile\(\{[\s\S]*?\}\);/)?.[0] || "";
  assert.match(share, /rootPath: file\.rootReal/);
  assert.match(sendDm, /rootPath: file\.rootReal/);
});

// ── Browser side and service unit ───────────────────────────────────────────────
test("the License card escapes every platform-supplied value it renders as HTML", () => {
  if (settingsReleased()) {
    // On the dashboard release (ui/admin-pages/settings/license.ts) there is no HTML to escape: every
    // value becomes a text node of the kit's h(), and the UI boundary check refuses an HTML sink.
    const page = settingsPageSource();
    const facts = page.match(/export function licenseFacts\(l: Settings\)[\s\S]*?\n\}/)?.[0] || "";
    assert.match(facts, /\["Organization", String\(l\.organization \|\| "—"\)\]/);
    assert.match(page, /h\("dt", null, label\), h\("dd", null, value\)/);
    assert.doesNotMatch(page, /innerHTML|insertAdjacentHTML|outerHTML/);
    return;
  }
  const src = read("public/app.js");
  const paint = src.match(/function paintLicense\(l\) \{[\s\S]*?\n\}/)?.[0] || "";
  assert.match(paint, /escapeHtml\(l\.organization \|\| "—"\)/);
  assert.match(paint, /escapeHtml\(l\.tier\)/);
  assert.match(src, /const fmtLicenseLimit = \(v\) => \(v === null \|\| v === undefined \? "unlimited" : escapeHtml\(String\(v\)\)\)/);
  assert.match(src, /const fmtLicenseTime = \(v\) => \(v \? escapeHtml\(new Date\(v\)\.toLocaleString\(\)\) : "—"\)/);
});

test("the systemd unit runs the daemon with NODE_ENV=production", () => {
  assert.match(read("scripts/install-systemd.sh"), /^Environment=NODE_ENV=production$/m);
});
