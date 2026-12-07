// Every HTML page the gateway serves says `Cache-Control: no-transform`, so a proxy in front does
// not rewrite it (a content network's e-mail hiding adds a script the dashboards' own
// Content-Security-Policy then blocks). Found live in QA campaign qa073 (SEC-AUDIT-02).
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;

const { htmlNoTransform, withNoTransform } = await import("../src/web/html-no-transform.ts");

test("withNoTransform keeps what a handler set and adds the directive once", () => {
  assert.equal(withNoTransform(undefined), "no-transform");
  assert.equal(withNoTransform(""), "no-transform");
  assert.equal(withNoTransform("no-store"), "no-store, no-transform");
  assert.equal(withNoTransform("no-store, max-age=0"), "no-store, max-age=0, no-transform");
  assert.equal(withNoTransform("no-store, no-transform"), "no-store, no-transform");
  assert.equal(withNoTransform("No-Transform"), "No-Transform");
  assert.equal(withNoTransform(["no-store", "max-age=0"]), "no-store, max-age=0, no-transform");
});

test("the middleware marks HTML however the response was written, and nothing else", async (t) => {
  const app = express();
  app.use(htmlNoTransform);
  app.get("/send", (_req, res) => { res.set("Cache-Control", "no-store").type("html").send("<p>a@example.com</p>"); });
  app.get("/bare", (_req, res) => { res.type("html").send("<p>x</p>"); });
  app.get("/xhtml", (_req, res) => { res.set("Content-Type", "application/xhtml+xml").send("<html/>"); });
  app.get("/head-args", (_req, res) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); res.end("<p>x</p>"); });
  app.get("/head-type-only", (_req, res) => { res.writeHead(200, "OK", { "Content-Type": "text/html" }); res.end("<p>x</p>"); });
  app.get("/already", (_req, res) => { res.set("Cache-Control", "no-store, no-transform").type("html").send("<p>x</p>"); });
  app.get("/json", (_req, res) => { res.set("Cache-Control", "no-store").json({ mail: "a@example.com" }); });
  app.get("/script", (_req, res) => { res.set("Cache-Control", "no-cache").type("js").send("1"); });
  app.get("/stream", (_req, res) => { res.status(200).set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform" }).end(); });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cache = async (route: string) => {
    const response = await fetch(base + route, { redirect: "manual" });
    await response.arrayBuffer();
    return response.headers.get("cache-control");
  };
  assert.equal(await cache("/send"), "no-store, no-transform");
  assert.equal(await cache("/bare"), "no-transform");
  assert.equal(await cache("/xhtml"), "no-transform");
  assert.equal(await cache("/head-args"), "no-store, no-transform");
  assert.equal(await cache("/head-type-only"), "no-transform");
  assert.equal(await cache("/already"), "no-store, no-transform");
  assert.equal(await cache("/json"), "no-store", "JSON is not rewritten by a proxy and keeps its header");
  assert.equal(await cache("/script"), "no-cache");
  assert.equal(await cache("/stream"), "no-store, no-transform");
});

test("the gateway's own sign-in page carries it; its scripts and the API are left alone", async (t) => {
  const { saveSettings } = await import("../src/config/settings.js");
  const { hashPassword } = await import("../src/web/security.js");
  const { createWebApp } = await import("../src/web/app.js");
  saveSettings({ adminPassword: await hashPassword("disposable-no-transform-fixture"), apiKey: "" });
  const app = createWebApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const login = await fetch(`${base}/login.html`);
  assert.equal(login.status, 200);
  assert.match(login.headers.get("content-type") ?? "", /text\/html/);
  const loginCache = login.headers.get("cache-control") ?? "";
  assert.match(loginCache, /no-store/, "the sign-in page is still never stored");
  assert.match(loginCache, /(^|,\s*)no-transform(\s*,|$)/, "and may not be rewritten on the way");
  await login.arrayBuffer();

  for (const script of ["/login.js", "/passkeys.js"]) {
    const response = await fetch(`${base}${script}`);
    assert.equal(response.status, 200, script);
    assert.doesNotMatch(response.headers.get("cache-control") ?? "", /no-transform/, `${script} keeps its own header`);
    await response.arrayBuffer();
  }

  const health = await fetch(`${base}/api/health`);
  assert.doesNotMatch(health.headers.get("cache-control") ?? "", /no-transform/, "an API answer is JSON and is left alone");
  await health.arrayBuffer();
});
