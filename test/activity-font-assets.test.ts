import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;

const { saveSettings } = await import("../src/config/settings.js");
const { hashPassword } = await import("../src/web/security.js");
const { createWebApp } = await import("../src/web/app.js");
const { activityLayout } = await import("../src/web/activity-layout.ts");

// ACTIVITY-WEB-04: an Activity member has an Activity session, never an admin session, so every
// font the Activity stylesheet loads must be served without one. Before the fix the Geist and
// Geist Mono files fell through to the admin gate and the browser got the sign-in page instead.
test("every font the Activity stylesheet loads is served without an admin session, and nothing more", async (t) => {
  saveSettings({ adminPassword: await hashPassword("disposable-activity-font-fixture"), apiKey: "" });
  const app = createWebApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const css = activityLayout(null).css;
  assert.equal(css, readFileSync(new URL("../public/activity/dashboard.css", import.meta.url), "utf8"));
  const fonts = [...css.matchAll(/url\("([^"?]+\.woff2)"\)/g)].map((match) => match[1]);
  assert.deepEqual(fonts.sort(), ["/fonts/geist-latin.woff2", "/fonts/geistmono-latin.woff2"],
    "exercise the Activity page's actual Geist and Geist Mono dependencies");

  for (const font of fonts) {
    const response = await fetch(`${base}${font}`, { redirect: "manual" });
    assert.equal(response.status, 200, `${font} must load for a signed-out Activity browser`);
    assert.equal(response.headers.get("location"), null, `${font} must not redirect to /login.html`);
    assert.match(response.headers.get("content-type") ?? "", /font\/woff2/);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.subarray(0, 4).toString(), "wOF2", `${font} must be the font, not sign-in HTML`);
  }

  // Exact entries only: the rest of /fonts/, a directory listing, look-alike names and the
  // admin shell keep their session gate.
  for (const route of ["/fonts/", "/fonts", "/fonts/OFL.txt", "/fonts/poppins-500-latin.woff2",
    "/fonts/geist-latin.woff2-extra", "/fonts/geist-latin-ext.woff2", "/app.js", "/"]) {
    const response = await fetch(`${base}${route}`, { redirect: "manual" });
    assert.equal(response.status, 302, `${route} must remain session-gated`);
    assert.equal(response.headers.get("location"), "/login.html");
    await response.arrayBuffer();
  }
});

// ACTIVITY-WEB-04 (fire148): the same rule for EVERY static file an Activity page loads, not only
// the two typefaces the defect named. The pages are rendered exactly as served — every dashboard
// view (dashboard, subscriptions, settings, calls, automations, ROI, skills) and every public or
// signed-out screen (opening, sign-in, expired session) — and every root-relative font, stylesheet,
// script, image and manifest they reference must load for a browser that has an Activity session
// at most and never an admin one.
test("every static asset any Activity page references loads without an admin session", async (t) => {
  saveSettings({ adminPassword: await hashPassword("disposable-activity-asset-fixture"), apiKey: "" });
  const { activityPage } = await import("../src/web/activity-page.js");
  const { activityAccessPage } = await import("../src/web/activity-access-page.js");
  const app = createWebApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  saveSettings({ publicUrl: base }); // the Activity router answers only on the public origin

  const pages: string[] = [];
  for (const view of ["activity", "subscriptions", "settings", "calls", "automations", "roi", "skills"]) {
    pages.push(activityPage({ sessionId: "fixture-session", csrf: "fixture-csrf", view, teamId: "T0FIXTURE", voiceCalls: true }).html);
  }
  pages.push(activityPage({ sessionId: "fixture-session", csrf: "fixture-csrf", view: "settings", connectionsPage: true }).html);
  for (const mode of ["login", "open", "browser-login", "manage"]) pages.push(activityAccessPage({ mode, base: "/activity/fixture-session", csrf: "fixture-csrf" }).html);
  // The public screens as the server sends them, with no cookie at all (an expired or unknown
  // session falls back to the sign-in page).
  for (const route of ["/activity/login", "/activity/open", "/activity/expired-session-id", "/activity/expired-session-id/settings"]) {
    const response = await fetch(`${base}${route}`, { redirect: "manual" });
    assert.match(response.headers.get("content-type") ?? "", /text\/html/, `${route} renders a page`);
    pages.push(await response.text());
  }

  const STATIC = /\.(?:woff2?|css|m?js|svg|png|ico|webp|jpe?g|webmanifest)$/i;
  const assets = new Set<string>();
  for (const html of pages) {
    // Markup and CSS references, plus quoted paths the inline scripts load (the call worklet).
    for (const match of html.matchAll(/(?:url\(\s*["']?|(?:href|src)=["']|["'`])(\/(?!\/)[^"'`()\s?#$]+)/g)) {
      if (STATIC.test(match[1])) assets.add(match[1]);
    }
  }
  for (const font of ["/fonts/geist-latin.woff2", "/fonts/geistmono-latin.woff2", "/fonts/poppins-400-latin.woff2",
    "/fonts/poppins-600-latin.woff2", "/fonts/poppins-700-latin.woff2"]) {
    assert.ok(assets.has(font), `the scan sees ${font}`);
  }
  for (const asset of ["/activity/manifest.webmanifest", "/activity/icon.svg", "/activity/call-worklet.js"]) {
    assert.ok(assets.has(asset), `the scan sees ${asset}`);
  }

  for (const asset of assets) {
    const response = await fetch(`${base}${asset}`, { redirect: "manual" });
    assert.equal(response.status, 200, `${asset} must load for a browser with no admin session`);
    assert.equal(response.headers.get("location"), null, `${asset} must not redirect to /login.html`);
    assert.doesNotMatch(response.headers.get("content-type") ?? "", /text\/html/, `${asset} must be the asset, not a sign-in page`);
    await response.arrayBuffer();
  }
});
