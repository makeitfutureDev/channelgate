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
