// GET /api/settings/schema (src/web/gateway-settings-schema.ts): the gateway settings table's
// metadata for the admin page, never a value. With every secret seeded to a marker, the answer
// holds no marker, no default and no environment variable's name, and no member outside the
// allow-list; every key the settings form writes is described exactly once, families expanded
// from the live engine and provider tables; and the route is refused exactly like /api/settings.
import test from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { SECRET_MARKERS, SEED_ADMIN_PASSWORD, SEED_LICENSE_ID, gatewaySettingsSeed } from "./fixtures/gateway-settings-fixture.ts";

type Json = Record<string, any>;

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;

const { GATEWAY_SETTINGS_FIELDS: FIELDS } = await import("../src/config/gateway-settings.ts");
const { gatewaySettingsSchema } = await import("../src/web/gateway-settings-schema.ts");
const { hashPassword } = await import("../src/web/security.js");
const settings = await import("../src/config/settings.js");
const { ENGINE_IDS, adapterOr, isRemovedLicense } = await import("../src/engines/registry.js");
const { QWEN_PROVIDERS } = await import("../src/engines/qwen.js");

const adminPasswordHash = await hashPassword(SEED_ADMIN_PASSWORD) as string;
settings.saveSettings(gatewaySettingsSeed({ adminPasswordHash, fsRoot: tempDir("cg-gwset-schema-") }));

async function listen(router: express.Router): Promise<{ base: string; close: () => void }> {
  const app = express();
  app.use(express.json());
  app.use("/api", router);
  const server = await new Promise<Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`, close: () => { server.closeAllConnections(); server.close(); } };
}

async function schemaOverHttp(): Promise<{ status: number; text: string }> {
  const { createSettingsRouter } = await import("../src/web/routes/settings.js");
  const { base, close } = await listen((createSettingsRouter as (options: Json) => express.Router)({}));
  try {
    const response = await fetch(`${base}/settings/schema`);
    return { status: response.status, text: await response.text() };
  } finally { close(); }
}

// The keys the settings form writes today: every plain form key, every engine's default model and
// effort keys, and each provider's key and endpoint (a removed provider's left out).
function expectedNames(): string[] {
  const names = FIELDS.filter((field) => !field.family && field.writer === "form").map((field) => field.name);
  for (const id of ENGINE_IDS as string[]) names.push(adapterOr(id).defaultModelKey, adapterOr(id).defaultEffortKey);
  for (const entry of QWEN_PROVIDERS as { id: string; settings: { apiKey: string; baseUrl: string } }[]) {
    if (!isRemovedLicense(entry.id)) names.push(entry.settings.apiKey, entry.settings.baseUrl);
  }
  return names;
}
const namesOf = (schema: { fields: { name: string }[] }) => schema.fields.map((field) => field.name);

// ── The allow-list ────────────────────────────────────────────────────────────────────────────
const ALLOWED: Record<string, readonly string[]> = {
  top: ["fields"],
  field: ["name", "type", "section", "applies", "authority", "entitlement", "secret", "listing", "write"],
  listing: ["path", "has", "last4"],
  write: ["kind", "min", "above", "max", "cap", "integer", "values", "maxLength", "clear"],
};

function scan(value: unknown, where: string, allowed: readonly string[]): void {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), `${where} is an object`);
  for (const key of Object.keys(value as Json)) assert.ok(allowed.includes(key), `${where} carries "${key}", outside the allow-list`);
}

test("the schema carries no secret, default or environment name, and nothing outside the allow-list", async () => {
  const { status, text } = await schemaOverHttp();
  assert.equal(status, 200);
  // No stored secret, in whole or in part (the last four of each marker differ per field).
  const markers = [...Object.values(SECRET_MARKERS), SEED_ADMIN_PASSWORD, adminPasswordHash];
  for (const marker of markers) {
    assert.equal(text.includes(marker), false, `the schema leaks ${marker.slice(0, 24)}…`);
    assert.equal(text.includes(marker.slice(-4)), false, `the schema carries the last four of ${marker.slice(0, 24)}…`);
  }
  assert.equal(text.includes("cg-marker"), false);
  // No environment variable a key feeds or falls back to.
  for (const field of FIELDS) for (const name of [field.env, field.envFallback]) if (name) assert.equal(text.includes(name), false, `the schema names ${name}`);
  // No default: a string default shows only where it is also one of a choice's values.
  const choices = new Set(FIELDS.flatMap((field) => (field.write?.kind === "choice" ? field.write.values : [])));
  for (const field of FIELDS) {
    if (typeof field.default === "string" && field.default.length >= 4 && !choices.has(field.default)) {
      assert.equal(text.includes(JSON.stringify(field.default)), false, `${field.name}: the schema carries its default`);
    }
  }
  // Deep scan of every member.
  const body = JSON.parse(text) as Json;
  scan(body, "the answer", ALLOWED.top);
  assert.ok(Array.isArray(body.fields) && body.fields.length > 0);
  for (const field of body.fields as Json[]) {
    const where = `field ${field.name}`;
    scan(field, where, ALLOWED.field);
    for (const member of ["name", "type", "section", "applies", "authority"]) assert.equal(typeof field[member], "string", `${where}.${member}`);
    if ("entitlement" in field) assert.equal(typeof field.entitlement, "string");
    if ("secret" in field) assert.ok(["revealable", "write-only", "hash"].includes(field.secret), `${where}.secret`);
    if (field.listing !== "omitted") {
      scan(field.listing, `${where}.listing`, ALLOWED.listing);
      for (const value of Object.values(field.listing as Json)) assert.equal(typeof value, "string");
      if (field.secret) assert.equal("path" in field.listing, false, `${where}: a secret is listed by presence only`);
    }
    scan(field.write, `${where}.write`, ALLOWED.write);
    for (const member of ["min", "above", "max", "cap", "maxLength"]) if (member in field.write) assert.equal(typeof field.write[member], "number");
    if ("values" in field.write) assert.ok(field.write.values.every((value: unknown) => typeof value === "string"));
    if ("clear" in field.write) assert.match(field.write.clear, /^clear[A-Z]\w*$/);
  }
});

test("every key the settings form writes is described exactly once, in table order", async () => {
  const schema = gatewaySettingsSchema();
  const names = namesOf(schema);
  assert.equal(new Set(names).size, names.length, "no key twice");
  assert.deepEqual([...names].sort(), [...new Set(expectedNames())].sort());
  // Every form family stands for at least one live key, and the seeded license's pair is listed.
  for (const field of FIELDS.filter((f) => f.family && f.writer === "form")) {
    assert.ok(names.some((name) => (field.family!.pattern ?? /$^/).test(name) || (field.family!.prefix !== undefined && name.startsWith(field.family!.prefix))), `${field.name} expands to no key`);
  }
  assert.ok(names.includes(`licenseDefaultModel:${SEED_LICENSE_ID}`));
  // A few declarations, projected.
  const byName = new Map(schema.fields.map((field) => [field.name, field]));
  assert.deepEqual(byName.get("slackBotToken"), {
    name: "slackBotToken", type: "string", section: "connection", applies: "reconnect", authority: "admin", secret: "revealable",
    listing: { has: "tokens.hasBotToken", last4: "tokens.botTokenLast4" }, write: { kind: "secret" },
  });
  assert.deepEqual(byName.get("geminiApiKey")?.write, { kind: "secret", clear: "clearGeminiApiKey" });
  assert.deepEqual(byName.get("perplexitySessionToken")?.listing, { has: "perplexityResearch.hasSessionToken" });
  assert.equal(byName.get("perplexitySessionToken")?.secret, "write-only");
  assert.deepEqual(byName.get("adminPassword"), {
    name: "adminPassword", type: "string", section: "admin-access", applies: "live", authority: "admin-recent-auth", secret: "hash",
    listing: { has: "hasAdminPassword" }, write: { kind: "custom" },
  });
  assert.deepEqual(byName.get("maxConcurrentRuns")?.write, { kind: "integer", min: 1, max: 500 });
  assert.deepEqual(byName.get("containerIdleMinutes")?.write, { kind: "number", min: 1, max: 1440, integer: true });
  // An exclusive lower bound is described too, so the page never offers 0 for a key that refuses it.
  assert.deepEqual(byName.get("contextWindow")?.write, { kind: "number", above: 0 });
  assert.deepEqual(byName.get("voiceCallVoice")?.write, { kind: "choice", values: ["Kore", "Puck", "Charon", "Fenrir", "Aoede", "Leda", "Orus", "Zephyr"] });
  assert.deepEqual(byName.get("apnsBundleId")?.write, { kind: "string", maxLength: 200 });
  assert.deepEqual(byName.get("voiceCallsEnabled")?.listing, { path: "voiceCalls.enabled" });
  assert.equal(byName.get("driveSyncEnabled")?.entitlement, "driveSync");
  assert.equal(byName.get("skillsSyncIntervalMinutes")?.applies, "restart");
  assert.deepEqual(byName.get("qwenApiKey"), {
    name: "qwenApiKey", type: "string", section: "engine-licenses", applies: "next-turn", authority: "admin", secret: "revealable",
    listing: "omitted", write: { kind: "secret", clear: "clearQwenApiKey" },
  });
  assert.deepEqual(byName.get(`licenseDefaultEffort:${SEED_LICENSE_ID}`)?.write, { kind: "custom" });
  // Table order: a plain key keeps its declaration's place.
  const plain = names.filter((name) => FIELDS.some((field) => !field.family && field.name === name));
  assert.deepEqual(plain, FIELDS.filter((field) => !field.family && field.writer === "form").map((field) => field.name));
});

test("a secret's clear flag is the name the save reads", async () => {
  const { clearFlagOf } = await import("../src/web/settings-write.ts");
  for (const field of gatewaySettingsSchema().fields) if (field.write.clear) assert.equal(field.write.clear, clearFlagOf(field.name));
});

test("the families follow the licenses added, deleted, removed and restored through config/engine-licenses.js", async () => {
  const store = await import("../src/config/engine-licenses.js");
  const apiKey = "cg-marker-schemaLicenseKey-2001";
  const added = store.createLicense({ kind: "claude-api", label: "Schema server", type: "api", baseUrl: "https://llm.schema.example.test/v1", apiKey, authScheme: "bearer", models: ["schema-model"] }) as unknown as { id: string };
  let schema = gatewaySettingsSchema();
  let names = namesOf(schema);
  assert.ok(names.includes(`licenseDefaultModel:${added.id}`), "the added license's default model key is described");
  assert.ok(names.includes(`licenseDefaultEffort:${added.id}`));
  assert.equal(schema.fields.find((field) => field.name === `licenseDefaultModel:${added.id}`)?.section, "engine-licenses");
  assert.equal(JSON.stringify(schema).includes(apiKey), false);
  assert.deepEqual([...names].sort(), [...new Set(expectedNames())].sort());

  await store.deleteLicense(added.id);
  names = namesOf(gatewaySettingsSchema());
  assert.equal(names.includes(`licenseDefaultModel:${added.id}`), false, "a deleted license's keys are gone");

  // A removed provider has no card and stores nothing: its key and endpoint are not described.
  await store.removeBuiltinLicense("qwen-eu");
  names = namesOf(gatewaySettingsSchema());
  assert.equal(names.includes("qwenEuApiKey"), false);
  assert.equal(names.includes("qwenEuBaseUrl"), false);
  assert.ok(names.includes("qwenApiKey"));
  store.restoreBuiltinLicense("qwen-eu");
  names = namesOf(gatewaySettingsSchema());
  assert.ok(names.includes("qwenEuApiKey") && names.includes("qwenEuBaseUrl"));
});

test("the schema route is refused exactly like /api/settings, and answered after sign-in", async (t) => {
  const password = "disposable-schema-password";
  const apiKey = "cg-schema-run-api-key-0001";
  settings.saveSettings({ publicUrl: "", adminPassword: await hashPassword(password), apiKey });
  const { createWebApp } = await import("../src/web/app.js");
  const app = (createWebApp as () => express.Express)();
  const server = await new Promise<Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (route: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}${route}`, { headers: { "X-CG-Request": "1", ...headers } });
    return { status: response.status, body: await response.text() };
  };
  const attempts: Record<string, string>[] = [{}, { Authorization: `Bearer ${apiKey}` }, { Cookie: "cg_session=forged" }];
  for (const headers of attempts) {
    const listing = await get("/api/settings", headers);
    const schema = await get("/api/settings/schema", headers);
    assert.ok(listing.status >= 400, "the listing is refused");
    assert.deepEqual(schema, listing, `refused the same way with ${Object.keys(headers).join(", ") || "no credential"}`);
  }
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json", "X-CG-Request": "1" }, body: JSON.stringify({ username: "admin", password }) });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  // (The listing is not fetched signed in: it would start a model discovery of every engine.)
  const schema = await get("/api/settings/schema", { Cookie: cookie });
  assert.equal(schema.status, 200);
  assert.ok(Array.isArray(JSON.parse(schema.body).fields));
});
