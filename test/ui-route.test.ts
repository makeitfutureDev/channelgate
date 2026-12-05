import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { asMap, uiReleaseFiles } from "./ui-release-fixture.ts";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;

const { createWebApp } = await import("../src/web/app.js");
const { buildUiRelease } = await import("../src/web/ui-assets.ts");
const { UI_API_VERSION } = await import("../src/web/ui-contract.ts");

const files = uiReleaseFiles();
const release = buildUiRelease(asMap(files));

async function serve(t: TestContext) {
  const app = createWebApp({ uiSource: { current: () => ({ anchor: "memory", files: asMap(files) }), previous: () => [] } });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}

// The path exactly as written: fetch() would normalize dot segments before sending them.
function raw(port: number, path: string, method = "GET") {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("/ui serves a retained release's files with immutable, same-origin headers and no version headers", async (t) => {
  const port = await serve(t);
  const types: Record<string, RegExp> = {
    "activity/pages/x.js": /^application\/javascript(?:;|$)/,
    "activity/x.css": /^text\/css(?:;|$)/,
    "release.json": /^application\/json(?:;|$)/,
  };
  for (const [name, type] of Object.entries(types)) {
    const response = await raw(port, `/ui/${release.revision}/${name}`);
    assert.equal(response.status, 200, name);
    assert.equal(response.body, String(files[name]));
    assert.match(String(response.headers["content-type"]), type);
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.equal(response.headers["cross-origin-resource-policy"], "same-origin");
    assert.equal(response.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.deepEqual(Object.keys(response.headers).filter(header => header.startsWith("x-cg-")), [], name);
  }
  const head = await raw(port, `/ui/${release.revision}/kit/dom.js`, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers["content-length"], String(Buffer.byteLength(String(files["kit/dom.js"]))));
  assert.equal(head.body, "");
});

test("every other /ui request is a terminal 404 that never redirects", async (t) => {
  const port = await serve(t);
  const rev = release.revision;
  for (const [path, method] of [
    [`/ui/${"0".repeat(64)}/kit/dom.js`, "GET"], // unknown revision
    [`/ui/${rev}/kit/none.js`, "GET"],
    [`/ui/${rev}/`, "GET"], // trailing slash
    [`/ui/${rev}`, "GET"],
    ["/ui/", "GET"], ["/ui", "GET"],
    ["/ui/kit/dom.js", "GET"], // no revision
    [`/ui/${rev.toUpperCase()}/kit/dom.js`, "GET"],
    [`/ui/${rev}/activity/../kit/dom.js`, "GET"], // traversal, as sent
    [`/ui/${rev}/activity/%2e%2e/kit/dom.js`, "GET"],
    [`/ui/${rev}/../../package.json`, "GET"],
    [`/ui/${rev}/activity/pages/x.js/`, "GET"],
    [`/ui/${rev}/kit/dom.js`, "POST"],
  ] as const) {
    const response = await raw(port, path, method);
    assert.equal(response.status, 404, `${method} ${path}`);
    assert.equal(response.headers.location, undefined, path);
    assert.deepEqual(Object.keys(response.headers).filter(header => header.startsWith("x-cg-")), [], path);
  }
});

test("identified health reports the served release, an anonymous caller does not see it", async (t) => {
  const secret = randomUUID();
  process.env.CG_APPROVAL_SECRET = secret;
  t.after(() => { delete process.env.CG_APPROVAL_SECRET; });
  const port = await serve(t);
  const anonymous = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
  assert.equal(anonymous.uiView, undefined);
  const health = await (await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { "x-cg-secret": secret } })).json();
  assert.deepEqual({ ...health.uiView, session: "" }, { session: "", revision: release.revision, api: UI_API_VERSION, epoch: 0 });
  assert.equal(health.uiView.session, health.dashboard.session);
});
