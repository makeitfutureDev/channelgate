// Security review 2026-12-05 (recommendation 20). The Resume page wrote the session's command into
// an inline script with JSON.stringify alone, which leaves `</script>` intact (the HTML parser ends
// the script element there, inside a string or not), and it sent no Content-Security-Policy. The
// command names the channel's work folder, which an administrator chooses.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
process.env.CG_BIND_HOST = "127.0.0.1";
delete process.env.ADMIN_PASSWORD;

const { inlineScriptJson, resumePage, resumePageCsp } = await import("../src/web/resume-page.ts");
const createWebApp = (await import("../src/web/app.js")).createWebApp as unknown as (options: { slack: unknown }) => { listen(port: number, host: string, ready: () => void): import("node:http").Server };
const { saveSettings } = await import("../src/config/settings.js");
const { hashPassword } = await import("../src/web/security.js");
const { upsertChannelEntry } = await import("../src/config/store.js");

const BREAKOUT = 'cd "/srv/x</script><script>globalThis.pwned=1</script><!--" && claude -r 1234 & echo \u2028\u2029 > /dev/null';

test("a value written into an inline script cannot end the script or the statement", () => {
  const literal = inlineScriptJson(BREAKOUT);
  assert.doesNotMatch(literal, /[<>&\u2028\u2029]/, "no character the HTML parser or a line terminator could act on");
  assert.match(literal, /\\u003c\/script\\u003e/);
  assert.match(literal, /\\u0026/);
  assert.match(literal, /\\u2028\\u2029/);
  // Still exactly the same string to JavaScript.
  assert.equal(vm.runInNewContext(`(${literal})`), BREAKOUT);
  assert.equal(JSON.parse(literal), BREAKOUT);
  assert.equal(inlineScriptJson(undefined), "null");
  assert.equal(inlineScriptJson({ a: "</script>" }), '{"a":"\\u003c/script\\u003e"}');
});

test("the page carries the command as data in both places and runs only its own nonce'd script", () => {
  const { html, csp, nonce } = resumePage({ slug: "ops", session: "1234-abcd", command: BREAKOUT });
  assert.match(nonce, /^[A-Za-z0-9_-]{16,}$/);
  assert.equal(csp, resumePageCsp(nonce));
  assert.equal(csp, `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*/);
  assert.notEqual(resumePage({ slug: "ops", session: "1", command: "x" }).nonce, nonce, "a fresh nonce per response");

  // Exactly one script element and one style element, both bearing the nonce; no inline handler
  // (a nonce policy would refuse one, and the Copy button would silently do nothing).
  assert.equal(html.match(/<script\b/g)?.length, 1);
  assert.equal(html.match(/<\/script>/g)?.length, 1);
  assert.equal(html.match(/<style\b/g)?.length, 1);
  assert.ok(html.includes(`<script nonce="${nonce}">`));
  assert.ok(html.includes(`<style nonce="${nonce}">`));
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /pwned=1<\/script>/);

  // The <pre> shows the command HTML-escaped; the script holds it as an escaped literal that
  // evaluates back to the exact command, and wires the button itself.
  assert.ok(html.includes("&lt;/script&gt;&lt;script&gt;globalThis.pwned=1"));
  const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!;
  const copied: string[] = [];
  const clicks: (() => void)[] = [];
  const context = {
    navigator: { clipboard: { writeText: (text: string) => { copied.push(text); return Promise.resolve(); } } },
    document: { getElementById: () => ({ textContent: "", addEventListener: (_type: string, fn: () => void) => { clicks.push(fn); } }) },
    pwned: 0,
  };
  vm.runInNewContext(script, context);
  assert.deepEqual(copied, [BREAKOUT], "the page copies the exact command when it opens");
  assert.equal(context.pwned, 0);
  assert.equal(clicks.length, 1, "the Copy button is wired from the script");
  clicks[0]!();
  assert.deepEqual(copied, [BREAKOUT, BREAKOUT]);
});

test("GET /resume answers a signed-in admin with the policy header that matches its page", async () => {
  saveSettings({ adminPassword: await hashPassword("resume-page-password") });
  await upsertChannelEntry("C_RESUME_PAGE", { name: "resume-page", type: "channel", isDM: false });
  const { saveSession } = await import("../src/gateway/sessions.js");
  await saveSession("resume-page", "public-thread", "abc-123", "claude");
  const app = createWebApp({ slack: { snapshot: () => ({ status: "disconnected", connected: false }), getClient: () => null } });
  const server = await new Promise<import("node:http").Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  after(() => server.close());
  const address = server.address() as import("node:net").AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;

  const anonymous = await fetch(`${base}/resume?slug=resume-page&session=abc-123`, { redirect: "manual" });
  assert.equal(anonymous.status, 302, "the page is the admin's");
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "resume-page-password" }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")!.split(";", 1)[0]!;

  const unknown = await fetch(`${base}/resume?slug=resume-page&session=unlisted`, { headers: { cookie } });
  assert.equal(unknown.status, 404);
  const page = await fetch(`${base}/resume?slug=resume-page&session=abc-123`, { headers: { cookie } });
  assert.equal(page.status, 200);
  const csp = page.headers.get("content-security-policy") || "";
  const nonce = /script-src 'nonce-([A-Za-z0-9_-]+)'/.exec(csp)?.[1];
  assert.ok(nonce, `a nonce policy is sent (got ${JSON.stringify(csp)})`);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(page.headers.get("cache-control"), "no-store, no-transform");
  const html = await page.text();
  assert.ok(html.includes(`<script nonce="${nonce}">`), "the page's script bears the header's nonce");
  assert.ok(html.includes(`<style nonce="${nonce}">`));
  assert.doesNotMatch(html, /onclick=/);
  assert.match(html, /abc-123/);
  const again = await fetch(`${base}/resume?slug=resume-page&session=abc-123`, { headers: { cookie } });
  assert.notEqual(/script-src 'nonce-([A-Za-z0-9_-]+)'/.exec(again.headers.get("content-security-policy") || "")?.[1], nonce);
});
