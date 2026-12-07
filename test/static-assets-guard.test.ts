import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;

const { createStaticFiles } = await import("../src/web/static-files.ts");
const { saveSettings } = await import("../src/config/settings.js");
const { hashPassword } = await import("../src/web/security.js");
const { createWebApp } = await import("../src/web/app.js");
const { assetVersion } = await import("../src/web/admin-assets.ts");

async function listen(t: TestContext, app: ReturnType<typeof express>) {
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("only plain font and image files under public/ are served from disk, never through a link", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "cg-static-public-"));
  const outside = mkdtempSync(path.join(tmpdir(), "cg-static-outside-"));
  t.after(() => { for (const folder of [dir, outside]) rmSync(folder, { recursive: true, force: true }); });
  mkdirSync(path.join(dir, "fonts")); mkdirSync(path.join(dir, "images"));
  writeFileSync(path.join(dir, "favicon.svg"), "<svg/>");
  writeFileSync(path.join(dir, "fonts/sans.woff2"), "wOF2");
  writeFileSync(path.join(dir, "fonts/payload.js"), "alert(1)");
  writeFileSync(path.join(dir, "images/logo.png"), "png");
  writeFileSync(path.join(outside, "settings.json"), '{"secret":true}');
  writeFileSync(path.join(outside, "logo.png"), "outside");
  symlinkSync(path.join(outside, "settings.json"), path.join(dir, "leak.svg"));
  symlinkSync(path.join(dir, "favicon.svg"), path.join(dir, "inside-link.svg"));
  symlinkSync(outside, path.join(dir, "linked"));
  symlinkSync(path.join(dir, "images"), path.join(dir, "alias"));
  execFileSync("mkfifo", [path.join(dir, "pipe.png")]);
  const app = express();
  app.use(createStaticFiles(dir));
  app.use((_req, res) => { res.status(404).end("not found"); });
  const base = await listen(t, app);

  const ok = await fetch(`${base}/favicon.svg`);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "<svg/>");
  assert.match(ok.headers.get("content-type") ?? "", /image\/svg\+xml/);
  assert.match(ok.headers.get("content-security-policy") ?? "", /sandbox/);
  assert.equal((await fetch(`${base}/favicon.svg`, { headers: { "If-None-Match": ok.headers.get("etag")! } })).status, 304);
  assert.equal((await fetch(`${base}/fonts/sans.woff2`, { method: "HEAD" })).headers.get("content-length"), "4");
  assert.equal(await (await fetch(`${base}/images/logo.png`)).text(), "png");
  for (const refused of ["/leak.svg", "/inside-link.svg", "/linked/logo.png", "/alias/logo.png", "/pipe.png",
    "/fonts/payload.js", "/fonts", "/images", "/%2e%2e/etc/passwd.png"]) {
    const response = await fetch(`${base}${refused}`);
    assert.equal(response.status, 404, refused);
    assert.equal(await response.text(), "not found", refused);
  }
});

test("the gateway reserves /ui/, serves admin modules only from the served commit, and reports it", async (t) => {
  const secret = randomUUID();
  process.env.CG_APPROVAL_SECRET = secret;
  t.after(() => { delete process.env.CG_APPROVAL_SECRET; });
  saveSettings({ adminPassword: await hashPassword("disposable-static-guard-fixture"), apiKey: "" });
  const base = await listen(t, createWebApp());
  const checkout = fileURLToPath(new URL("..", import.meta.url));
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" }).trim();

  for (const reserved of ["/ui/kit/dom.js", "/ui/", "/ui", "/ui/0123/kit/dom.js", "/ui/release.json"]) {
    const response = await fetch(`${base}${reserved}`, { redirect: "manual", headers: { "x-cg-secret": secret } });
    assert.equal(response.status, 404, reserved);
  }
  // Not a script, style or page from disk, signed in or not.
  for (const file of ["/fonts/OFL.txt", "/activity/dashboard.css", "/ui/activity/layout.css", "/activity/call-history.ts"]) {
    assert.notEqual((await fetch(`${base}${file}`, { redirect: "manual" })).status, 200, file);
  }
  const font = await fetch(`${base}/fonts/geist-latin.woff2`);
  assert.equal(font.status, 200);
  assert.match(font.headers.get("content-security-policy") ?? "", /sandbox/);

  // The updater proves what is served with the same-machine secret; nobody else gets a module
  // without a session.
  const version = assetVersion();
  const internal = await fetch(`${base}/app.js?v=${version}`, { headers: { "x-cg-secret": secret } });
  assert.equal(internal.status, 200);
  assert.equal(await internal.text(), execFileSync("git", ["show", "HEAD:public/app.js"], { cwd: checkout, encoding: "utf8" }));
  assert.notEqual((await fetch(`${base}/app.js?v=${version}`, { redirect: "manual", headers: { "x-cg-secret": "wrong" } })).status, 200);
  assert.equal((await fetch(`${base}/app.js?v=000000000000`, { headers: { "x-cg-secret": secret } })).status, 404);

  const open = await (await fetch(`${base}/api/health`)).json();
  assert.equal(open.dashboard, undefined, "an unidentified caller learns nothing about the served commit");
  const identified = await (await fetch(`${base}/api/health`, { headers: { "x-cg-secret": secret } })).json();
  assert.equal(identified.dashboard.anchor, head);
  assert.equal(identified.dashboard.refused, undefined);
  assert.equal(identified.adminView.revision, version);
});
