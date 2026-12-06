// A chat system's own admin console routes are the adapter's optional `adminRouter` service
// (src/platforms/contract.js ADAPTER_SERVICES), mounted by src/web/routes/admin.js inside the admin
// router. Today only Teams declares one (the doctor, src/platforms/msteams/doctor-route.ts):
//   • Slack and Google Chat mount nothing, and the service is refused for them like any other;
//   • the router is built synchronously and a non-function value fails adapter validation;
//   • the doctor is refused to a signed-out caller exactly as every other admin route is, and is
//     reachable only under /api, i.e. behind the admin auth stack.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;
process.env.CG_BIND_HOST = "127.0.0.1";

const { validatePlatformAdapter } = await import("../src/platforms/contract.js");
const { PLATFORM_IDS, platformFor, platformService } = await import("../src/platforms/registry.js");
const { saveSettings } = await import("../src/config/settings.js");
const { createWebApp } = await import("../src/web/app.js");

test("only Teams declares admin routes; Slack and Google Chat mount nothing", () => {
  const declaring = PLATFORM_IDS.filter((id: string) => typeof platformFor(id).adminRouter === "function");
  assert.deepEqual(declaring, ["msteams"]);
  for (const id of ["slack", "googlechat"]) {
    assert.equal(platformFor(id).adminRouter, undefined, id);
    assert.throws(() => platformService(id, "adminRouter"), (error: Error & { status?: number }) =>
      error.status === 501 && /cannot add admin console routes\.$/.test(error.message), id);
  }
});

test("the Teams admin router is an Express router built synchronously; a non-function fails validation", () => {
  const router = platformFor("msteams").adminRouter({ transports: null });
  assert.equal(typeof router, "function");
  assert.ok(!(router instanceof Promise));
  assert.ok(Array.isArray(router.stack) && router.stack.length > 0);
  const probe = {
    id: "probe", label: "Probe", idPrefix: "probe:", folderName: "probe", transport: "t", status: "scaffold",
    conversationKinds: ["channel"], formatOutbound: () => ({ text: "", chunks: [] }), createConnector: () => null,
    health: async () => ({ ready: false, detail: "" }),
  };
  assert.throws(() => validatePlatformAdapter({ ...probe, adminRouter: {} }), /adminRouter must be a function when declared/);
  assert.equal(typeof validatePlatformAdapter({ ...probe, adminRouter: () => null }).adminRouter, "function");
});

const transport = { graphSubscriptions: { status: async () => ({ subscriptions: [], lastReconcile: { ok: true } }), reconcile: async () => ({ ok: true, recreated: 0 }) } };
// createWebApp's options are typed from its JSDoc defaults (`transports` null), so the fixtures are cast.
const app = createWebApp({ slack: { snapshot: () => ({ connected: false }), getClient: () => null },
  transports: { msteams: { snapshot: () => ({ connected: false }), getTransport: () => transport } } } as never);
const server: Server = await new Promise(resolve => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => server.close());

const answer = async (path: string, init: RequestInit = {}) => {
  const response = await fetch(`${base}${path}`, init);
  return { status: response.status, body: await response.text() };
};

test("a signed-out caller is refused the doctor exactly like any other admin route", async () => {
  saveSettings({ adminPassword: "adapter-routes-test-password", teamsAppId: "", teamsAppPassword: "" });
  const reference = await answer("/api/users");
  assert.equal(reference.status, 401);
  assert.deepEqual(await answer("/api/teams/doctor"), reference);
  const referencePost = await answer("/api/users/someone", { method: "PUT", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.deepEqual(await answer("/api/teams/doctor/reconcile", { method: "POST" }), { status: referencePost.status, body: referencePost.body });

  // Only under /api: the router is never mounted beside the admin stack.
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "adapter-routes-test-password" }) });
  const cookie = login.headers.get("set-cookie")!.split(";", 1)[0];
  const outside = await fetch(`${base}/teams/doctor`, { headers: { cookie } });
  assert.ok(!(outside.status === 200 && /json/.test(outside.headers.get("content-type") || "")), "no doctor report outside /api");
  const inside = await fetch(`${base}/api/teams/doctor`, { headers: { cookie } });
  assert.equal(inside.status, 200);
  assert.ok(Array.isArray((await inside.json()).checks));
});
