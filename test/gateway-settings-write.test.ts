// The plain part of PUT /api/settings (src/web/settings-write.ts planPlainWrite) and the `write`
// declarations of the gateway settings table (src/config/gateway-settings.ts) it applies: each
// parser kind on a table of its own, the request keys it never reads (undeclared ones, inherited
// ones, `__proto__`, `constructor`), and the table itself: every key the settings form writes has a
// declaration, no other key has one, the closed lists are the live ones, and a plain key is read by
// the plan only, never again by the handler. Every secret's write-only box is then judged from the
// table, key by key: an empty box keeps, a typed value is stored (trimmed where declared), the clear
// flag removes, a bad shape gets its exact 400, and a save answers presence and last four only.
// What a save of each key does end to end is pinned by test/gateway-settings-characterization.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { ensureTestEnv } from "./helpers.js";
import type { GatewaySecretShape, GatewaySecretWrite, GatewaySettingField, GatewaySettingWrite } from "../src/config/gateway-settings.ts";

ensureTestEnv();

const { GATEWAY_SECRET_SHAPES, GATEWAY_SETTINGS_FIELDS: FIELDS, gatewaySettingListing } = await import("../src/config/gateway-settings.ts");
const { planPlainWrite, clearFlagOf, secretShapeChecks } = await import("../src/web/settings-write.ts");
const { parseServiceAccount } = await import("../src/config/chat-config/googlechat-names.ts");
const { QWEN_PROVIDERS } = await import("../src/engines/qwen.js");
const SHAPES = secretShapeChecks(parseServiceAccount);

type Json = Record<string, unknown>;
// A one-key table, so each kind is judged on its own.
const one = (write: GatewaySettingWrite, name = "key"): GatewaySettingField[] => [{ name, type: "mixed", writer: "form", authority: "admin", applies: "live", section: "internal", write }];
const plan = (write: GatewaySettingWrite, body: unknown, name = "key") => planPlainWrite(body, one(write, name));
const stored = (write: GatewaySettingWrite, value: unknown) => {
  const result = plan(write, { key: value });
  assert.ok("patch" in result, `${JSON.stringify(value)} → ${JSON.stringify(result)}`);
  return Object.hasOwn(result.patch, "key") ? result.patch.key : "(left out)";
};
const refused = (write: GatewaySettingWrite, value: unknown) => {
  const result = plan(write, { key: value });
  assert.ok("error" in result, `${JSON.stringify(value)} is refused`);
  assert.equal(result.status, 400);
  return result.error;
};

test("boolean: true and false are stored; another type is refused or left out as declared", () => {
  for (const value of [true, false]) {
    assert.equal(stored({ kind: "boolean", wrongType: "refuse" }, value), value);
    assert.equal(stored({ kind: "boolean", wrongType: "ignore" }, value), value);
  }
  for (const value of ["true", 1, null, [], {}]) {
    assert.equal(refused({ kind: "boolean", wrongType: "refuse" }, value), "key must be a boolean");
    assert.equal(stored({ kind: "boolean", wrongType: "ignore" }, value), "(left out)");
  }
  assert.equal(refused({ kind: "boolean", wrongType: "refuse", message: "Say yes or no" }, "yes"), "Say yes or no");
});

test("integer: a JSON integer within the bounds, never coerced", () => {
  const write: GatewaySettingWrite = { kind: "integer", min: 1, max: 500, wrongType: "refuse" };
  assert.equal(stored(write, 1), 1);
  assert.equal(stored(write, 500), 500);
  for (const value of [0, 501, 1.5, "20", true, null, ""]) assert.equal(refused(write, value), "key must be an integer between 1 and 500");
  // A right-typed value out of range can be judged apart from a wrong type.
  assert.equal(stored({ ...write, wrongType: "refuse", invalid: "ignore" }, 0), "(left out)");
  assert.equal(refused({ ...write, invalid: "ignore" }, "20"), "key must be an integer between 1 and 500");
});

test("number: read with Number(), bounded, rounded down and capped as declared", () => {
  const bounded: GatewaySettingWrite = { kind: "number", min: 1, max: 1440, floor: true, wrongType: "refuse" };
  assert.equal(stored(bounded, "30.9"), 30);
  assert.equal(stored(bounded, 1440), 1440);
  assert.equal(stored(bounded, true), 1, "Number(true) is 1, as the handler always read it");
  for (const value of [0, 0.5, 1441, "x", null, [], {}]) assert.equal(refused(bounded, value), "key must be a number between 1 and 1440");
  // No upper bound: its own message, or the plain default.
  assert.equal(refused({ kind: "number", min: 0, wrongType: "refuse" }, "x"), "key must be a number");
  // Exclusive lower bound, no rounding.
  const positive: GatewaySettingWrite = { kind: "number", above: 0, wrongType: "ignore" };
  assert.equal(stored(positive, "1.5"), 1.5);
  assert.equal(stored(positive, 0), "(left out)");
  assert.equal(stored(positive, "x"), "(left out)");
  // Ignored fields still read null and "" as 0, as the handler did.
  assert.equal(stored({ kind: "number", min: 0, floor: true, wrongType: "ignore" }, null), 0);
  assert.equal(stored({ kind: "number", min: 0, floor: true, wrongType: "ignore" }, ""), 0);
  // A blank box is left out; a larger value is stored as the cap.
  const capped: GatewaySettingWrite = { kind: "number", blank: "skip", min: 0, floor: true, cap: 1440, wrongType: "refuse", message: "minutes (0 = off)" };
  assert.equal(stored(capped, ""), "(left out)");
  assert.equal(stored(capped, 5000), 1440);
  assert.equal(stored(capped, "12.9"), 12);
  assert.equal(refused(capped, -1), "minutes (0 = off)");
  // Rounded down AFTER the bound: 0.5 passes "above 0" and is stored as 0.
  assert.equal(stored({ kind: "number", above: 0, floor: true, wrongType: "refuse" }, 0.5), 0);
});

test("choice: exactly one of the values; another value or type is refused or left out", () => {
  const write: GatewaySettingWrite = { kind: "choice", values: ["auto", "always", "off"], wrongType: "refuse" };
  assert.equal(stored(write, "off"), "off");
  for (const value of ["OFF", "never", "", 5, null, ["off"]]) assert.equal(refused(write, value), "key must be one of: auto, always, off");
  assert.equal(stored({ ...write, wrongType: "ignore" }, "never"), "(left out)");
  assert.equal(stored({ ...write, wrongType: "ignore" }, ["off"]), "(left out)");
  assert.equal(refused({ ...write, message: 'key must be "auto" or "off"' }, "x"), 'key must be "auto" or "off"');
});

test("string: trimmed, lowercased, length and pattern checked; empty kept, stored or judged", () => {
  assert.equal(stored({ kind: "string", wrongType: "ignore" }, " as sent "), " as sent ");
  assert.equal(stored({ kind: "string", trim: true, wrongType: "ignore" }, "  text  "), "text");
  assert.equal(stored({ kind: "string", trim: true, wrongType: "ignore" }, "  "), "");
  assert.equal(stored({ kind: "string", trim: true, wrongType: "ignore" }, 5), "(left out)");
  assert.equal(refused({ kind: "string", wrongType: "refuse" }, 5), "key must be a string");
  // An optional identifier: empty clears it without the pattern, a malformed one is refused
  // while another type is still left out.
  const id: GatewaySettingWrite = { kind: "string", trim: true, lowercase: true, empty: "store", pattern: /^[a-z]+@example\.test$/, wrongType: "ignore", invalid: "refuse", message: "an address" };
  assert.equal(stored(id, " Someone@Example.TEST "), "someone@example.test");
  assert.equal(stored(id, "  "), "");
  assert.equal(refused(id, "someone"), "an address");
  assert.equal(stored(id, 5), "(left out)");
  // Without `empty`, an empty value meets the pattern like any other.
  assert.equal(refused({ kind: "string", pattern: /^[A-Z0-9]{10}$/, wrongType: "refuse", message: "ten" }, ""), "ten");
  const long: GatewaySettingWrite = { kind: "string", maxLength: 5, wrongType: "refuse", message: "too long" };
  assert.equal(stored(long, "12345"), "12345");
  assert.equal(refused(long, "123456"), "too long");
});

// A secret's box, planned with the gateway's own shape checks.
const planSecret = (write: GatewaySecretWrite, body: unknown, name = "key") => planPlainWrite(body, one(write, name), { shapes: SHAPES });

test("secret: an empty box keeps (as sent or trimmed), stores \"\" where declared; text only", () => {
  const box: GatewaySecretWrite = { kind: "secret", trim: true, empty: "keep", wrongType: "ignore" };
  assert.deepEqual(planSecret(box, { key: " value " }), { patch: { key: "value" } });
  assert.deepEqual(planSecret(box, { key: "" }), { patch: {} });
  assert.deepEqual(planSecret(box, { key: "   " }), { patch: {} });
  // …judged before trimming: only "" keeps it, spaces store "".
  const sent: GatewaySecretWrite = { ...box, emptyBeforeTrim: true };
  assert.deepEqual(planSecret(sent, { key: "" }), { patch: {} });
  assert.deepEqual(planSecret(sent, { key: "   " }), { patch: { key: "" } });
  // Stored as sent when not trimmed; "" stored when the box declares it.
  assert.deepEqual(planSecret({ ...box, trim: false }, { key: " v " }), { patch: { key: " v " } });
  assert.deepEqual(planSecret({ ...box, empty: "store" }, { key: "  " }), { patch: { key: "" } });
  // Another type: left out, or its 400.
  for (const value of [5, null, true, ["v"], { v: 1 }]) {
    assert.deepEqual(planSecret(box, { key: value }), { patch: {} });
    assert.deepEqual(planSecret({ ...box, wrongType: "refuse" }, { key: value }), { status: 400, error: "key must be a string" });
    assert.deepEqual(planSecret({ ...box, wrongType: "refuse", typeMessage: "the key must be text" }, { key: value }), { status: 400, error: "the key must be text" });
  }
});

test("secret: a typed value meets its shape; the refusal is the check's words or the declared message", () => {
  const box: GatewaySecretWrite = { kind: "secret", trim: true, empty: "keep", wrongType: "ignore", shape: "slack-user-token" };
  assert.deepEqual(planSecret(box, { key: " xoxp-1 " }), { patch: { key: "xoxp-1" } });
  assert.deepEqual(planSecret(box, { key: "xoxb-1" }), { status: 400, error: "the admin user token must be a user token (xoxp-…)" });
  // Spaces judged as sent are a value to store, so they meet the shape.
  assert.deepEqual(planSecret({ ...box, emptyBeforeTrim: true }, { key: "  " }), { status: 400, error: "the admin user token must be a user token (xoxp-…)" });
  // `{reason}` stands for the check's words, taken literally.
  const drive: GatewaySecretWrite = { ...box, shape: "service-account-json", message: "Drive key: {reason} ($&)" };
  assert.deepEqual(planSecret(drive, { key: "nope" }), { status: 400, error: "Drive key: Not valid JSON. ($&)" });
  // A declared shape with no check is a programming error, never a silent store.
  assert.throws(() => planPlainWrite({ key: "xoxp-1" }, one(box)), /no check for the secret shape slack-user-token/);
});

test("secret clear flag: exactly true empties the key, after and over a value; strict refuses a non-boolean", () => {
  const write: GatewaySecretWrite = { kind: "secret", trim: true, empty: "keep", clear: true, wrongType: "ignore" };
  assert.equal(clearFlagOf("skillsWebhookSecret"), "clearSkillsWebhookSecret");
  assert.deepEqual(planSecret(write, { clearKey: true }), { patch: { key: "" } });
  assert.deepEqual(planSecret(write, { key: "new", clearKey: true }), { patch: { key: "" } });
  for (const flag of ["true", 1, false, null]) assert.deepEqual(planSecret(write, { clearKey: flag }), { patch: {} });
  const strict: GatewaySecretWrite = { ...write, clear: "strict" };
  assert.deepEqual(planSecret(strict, { clearKey: false, key: "v" }), { patch: { key: "v" } });
  for (const flag of ["true", 1, null]) assert.deepEqual(planSecret(strict, { clearKey: flag }), { status: 400, error: "clearKey must be a boolean" });
  // A refused value is refused even with the flag (the handler judged the value first, too).
  assert.ok("error" in planSecret({ ...write, shape: "slack-user-token" }, { key: "xoxb-1", clearKey: true }));
  // No clear flag is read for a key that does not declare one.
  assert.deepEqual(planSecret({ kind: "secret", empty: "keep", wrongType: "ignore" }, { clearKey: true }), { patch: {} });
});

test("secret family: only the keys the handler names, and only those of the family, are planned", () => {
  const family: GatewaySettingField[] = [{ name: "fam<id>", family: { prefix: "fam:" }, type: "string", secret: "revealable", writer: "form", authority: "admin", applies: "live", section: "internal", write: { kind: "secret", trim: true, empty: "store", clear: true, wrongType: "ignore" } }];
  const body = { "fam:a": " A ", "fam:b": "B", "fam:removed": "R", other: "O", "clearFam:b": true };
  assert.deepEqual(planPlainWrite(body, family), { patch: {} }, "no family keys named: nothing written");
  assert.deepEqual(planPlainWrite(body, family, { familyKeys: () => ["fam:a", "fam:b", "other"] }), { patch: { "fam:a": "A", "fam:b": "" } });
});

test("list: an array of strings, trimmed, matched, deduplicated, bounded; or text split leniently", () => {
  const strict: GatewaySettingWrite = { kind: "list", of: "string", trim: true, pattern: /^U[A-Z0-9]+$/, unique: true, wrongType: "refuse", message: "Slack user IDs" };
  assert.deepEqual(stored(strict, [" U1 ", "U1", "U2"]), ["U1", "U2"]);
  assert.deepEqual(stored(strict, []), []);
  for (const value of ["U1", null, {}, [5], ["U1", "x"], [""]]) assert.equal(refused(strict, value), "Slack user IDs");
  assert.equal(refused({ kind: "list", of: "string", wrongType: "refuse" }, "x"), "key must be a list of strings");
  assert.equal(refused({ kind: "list", of: "string", max: 2, wrongType: "refuse" }, ["a", "b", "c"]), "key must be a list of strings");
  assert.deepEqual(stored({ kind: "list", of: "string", max: 2, wrongType: "refuse" }, ["a", "b"]), ["a", "b"]);
  // Split: a string at commas and whitespace, every item as text, empty items dropped; nothing refused.
  const split: GatewaySettingWrite = { kind: "list", of: "string", split: true, trim: true, wrongType: "ignore" };
  assert.deepEqual(stored(split, "A1, B2 C3"), ["A1", "B2", "C3"]);
  assert.deepEqual(stored(split, [" D4 ", "", 5]), ["D4", "5"]);
  assert.deepEqual(stored(split, ""), []);
  assert.deepEqual(stored(split, null), ["null"], "String(null), as the handler always read it");
});

test("custom keys, families and keys absent from the body are never planned", () => {
  assert.deepEqual(plan({ kind: "custom" }, { key: "anything" }), { patch: {} });
  const family: GatewaySettingField[] = [{ name: "fam<id>", family: { prefix: "fam:" }, type: "string", writer: "form", authority: "admin", applies: "live", section: "internal", write: { kind: "string", wrongType: "refuse" } }];
  assert.deepEqual(planPlainWrite({ "fam:a": 5, "fam<id>": 5 }, family), { patch: {} });
  assert.deepEqual(plan({ kind: "boolean", wrongType: "refuse" }, {}), { patch: {} });
  // A body that is not an object plans nothing.
  for (const body of [null, undefined, "key", 5, [true]]) assert.deepEqual(plan({ kind: "boolean", wrongType: "refuse" }, body), { patch: {} });
});

test("the first refusal in table order answers; later keys are not judged", () => {
  const fields: GatewaySettingField[] = [
    ...one({ kind: "boolean", wrongType: "refuse" }, "first"),
    ...one({ kind: "boolean", wrongType: "refuse" }, "second"),
  ];
  assert.deepEqual(planPlainWrite({ second: "x", first: "x" }, fields), { status: 400, error: "first must be a boolean" });
  assert.deepEqual(planPlainWrite({ second: "x", first: true }, fields), { status: 400, error: "second must be a boolean" });
});

test("only own properties of declared keys are read: __proto__, constructor, inherited and undeclared keys are not", () => {
  const body = JSON.parse('{"__proto__": {"agentsFile": true, "polluted": 1}, "constructor": {"prototype": {"polluted": 1}}, "agentMemory": false, "notASetting": 1}') as Json;
  assert.ok(Object.hasOwn(body, "__proto__"), "JSON.parse makes __proto__ an own key");
  const result = planPlainWrite(body);
  assert.deepEqual(result, { patch: { agentMemory: false } });
  assert.equal(Object.getPrototypeOf((result as { patch: Json }).patch), Object.prototype);
  assert.equal(({} as Json).polluted, undefined);
  // An inherited value is not the body's.
  assert.deepEqual(planPlainWrite(Object.create({ agentsFile: true, maxConcurrentRuns: 0 })), { patch: {} });
  // Every key the plan touches is a declared plain key or its clear flag.
  const plainKeys = new Set<string>();
  for (const field of FIELDS) {
    if (!field.write || field.write.kind === "custom" || field.family) continue;
    plainKeys.add(field.name);
    if (field.write.kind === "secret" && field.write.clear) plainKeys.add(clearFlagOf(field.name));
  }
  const touched = new Set<string | symbol>();
  const watched = new Proxy({ constructor: 1, __proto__x: 1, agentMemory: true } as Json, {
    get(target, key) { touched.add(key); return Reflect.get(target, key); },
    has(target, key) { touched.add(key); return Reflect.has(target, key); },
    getOwnPropertyDescriptor(target, key) { touched.add(key); return Reflect.getOwnPropertyDescriptor(target, key); },
  });
  assert.deepEqual(planPlainWrite(watched), { patch: { agentMemory: true } });
  assert.deepEqual([...touched].filter((key) => typeof key !== "string" || !plainKeys.has(key)), []);
});

// ── The table's declarations ──────────────────────────────────────────────────────────────────
const writtenByForm = (field: GatewaySettingField) => field.writer === "form" || Boolean(field.alsoWrittenBy?.includes("form"));

test("every key the settings form writes has a write declaration, and no other key has one", () => {
  const missing = FIELDS.filter((field) => writtenByForm(field) && !field.write).map((field) => field.name);
  assert.deepEqual(missing, [], "a key the form writes declares how (a plain parser, or custom)");
  const stray = FIELDS.filter((field) => !writtenByForm(field) && field.write).map((field) => field.name);
  assert.deepEqual(stray, [], "the plan must never store a key another module owns");
  for (const field of FIELDS) if (field.family && field.write) assert.ok(["custom", "secret"].includes(field.write.kind), `${field.name}: a family is read by the handler, or is a secret whose keys it names`);
});

test("the table's plain declarations are well formed", () => {
  for (const field of FIELDS) {
    const write = field.write;
    if (!write || write.kind === "custom") continue;
    assert.ok(["refuse", "ignore"].includes(write.wrongType), field.name);
    if (write.kind === "integer") assert.ok(write.min <= write.max, field.name);
    if (write.kind === "number" && write.min !== undefined && write.max !== undefined) assert.ok(write.min <= write.max, field.name);
    if (write.kind === "choice") assert.ok(write.values.length > 0 && new Set(write.values).size === write.values.length, field.name);
    // A refused value names what is wrong in words, never in the generic text of its kind.
    if ((write.kind === "string" || write.kind === "list") && (write.wrongType === "refuse" || write.invalid === "refuse")) assert.ok(write.message, `${field.name}: a refusing ${write.kind} states its message`);
    if (write.kind === "secret") {
      assert.ok(field.secret, `${field.name}: only a secret is written through a secret's box`);
      assert.ok(["keep", "store"].includes(write.empty), field.name);
      if (write.shape) assert.ok(GATEWAY_SECRET_SHAPES.includes(write.shape), `${field.name}: ${write.shape} is a declared shape`);
      if (write.message) assert.ok(write.shape, `${field.name}: a message words a shape's refusal`);
    }
  }
});

test("the declared closed lists and bounds are the gateway's live ones", async () => {
  const settings = await import("../src/config/settings.js");
  const voice = await import("../src/gateway/voice/providers.ts");
  const minutes = await import("../src/gateway/voice/voice-minutes.ts");
  const write = (name: string) => FIELDS.find((field) => field.name === name && !field.family)?.write as GatewaySettingWrite;
  const values = (name: string) => { const declared = write(name); assert.equal(declared.kind, "choice", name); return [...(declared as { values: readonly string[] }).values]; };
  assert.deepEqual(values("voiceCallModel"), [...settings.VOICE_CALL_MODELS]);
  assert.deepEqual(values("voiceCallVoice"), [...settings.VOICE_CALL_VOICES]);
  assert.deepEqual(values("voiceChatgptModel"), [...voice.CHATGPT_VOICE_MODELS]);
  assert.deepEqual(values("voiceDefaultProvider"), [...voice.VOICE_PROVIDERS]);
  // Text only: a non-string whose String() names a provider (["gemini"]) used to be stored as an array.
  const refused = planPlainWrite({ voiceDefaultProvider: [voice.VOICE_PROVIDERS[0]] }) as { status?: number; patch?: Record<string, unknown> };
  assert.equal(refused.status, 400, "a list naming a provider is refused, not stored");
  assert.equal(Object.hasOwn(refused.patch || {}, "voiceDefaultProvider"), false);
  assert.deepEqual(values("approvalLinks"), [...settings.APPROVAL_LINK_MODES]);
  assert.deepEqual(values("defaultChannelAccess"), [...settings.CHANNEL_ACCESS_MODES]);
  assert.deepEqual(values("driveSyncConflict"), [...settings.DRIVE_SYNC_CONFLICTS]);
  assert.deepEqual(values("composioMode"), [...settings.COMPOSIO_MODES]);
  const allowance = write("voiceChatgptAllowanceMinutes");
  assert.equal(allowance.kind === "integer" && allowance.max, minutes.MAX_ALLOWANCE_MINUTES);
  assert.equal(allowance.kind === "integer" && allowance.message, `voiceChatgptAllowanceMinutes must be a whole number from 0 (unknown) to ${minutes.MAX_ALLOWANCE_MINUTES}`);
  const testers = write("aiTestingUsers");
  assert.equal(testers.kind === "list" && testers.pattern, settings.AI_TESTING_USER_ID_RE);
});

test("the PUT handler does not read a plain key itself", () => {
  const source = readFileSync(new URL("../src/web/routes/settings.js", import.meta.url), "utf8");
  // The reading of a save is planSettingsSave, the function every door calls; the route is its caller.
  const start = source.indexOf("export async function planSettingsSave(");
  const route = source.indexOf('router.put("/settings"');
  assert.ok(route > start && source.slice(route, source.indexOf("// ── License (src/ee/)", route)).includes("await planSettingsSave(body)"), "the route reads a save through the shared plan");
  const handler = source.slice(start, source.indexOf("// ── License (src/ee/)", start));
  assert.ok(start > 0 && handler.includes("planPlainWrite(body, undefined, {"), "the handler plans the plain keys");
  assert.ok(handler.includes("shapes: SECRET_SHAPES") && /secretShapeChecks\(parseServiceAccount\)/.test(source), "the handler hands the plan the shape checks");
  // The Composio SDK entitlement looks at what the body asks for before anything is saved.
  const readForEntitlement = new Set(["composioMode", "composioSdkApiKey"]);
  // A save that changes the run slots but not the reserve gets the reserve that still fits.
  const derivedFromTheWholeSave = new Set(["reservedInteractiveRuns"]);
  for (const field of FIELDS) {
    if (!field.write || field.write.kind === "custom" || field.family || readForEntitlement.has(field.name)) continue;
    const names = [field.name, ...(field.write.kind === "secret" && field.write.clear ? [clearFlagOf(field.name)] : [])];
    for (const name of names) {
      assert.ok(!new RegExp(`\\bbody\\.${name}\\b|"${name}"`).test(handler), `${name} is planned, so the handler must not read it again`);
      if (!derivedFromTheWholeSave.has(name)) assert.ok(!new RegExp(`\\bpatch\\.${name} =`).test(handler), `${name} is planned, so the handler must not store it again`);
    }
  }
});

// ── Every secret's box, from the table ────────────────────────────────────────────────────────
// The secrets whose rule stays code in the handler: the admin password (hashing, sessions, the
// re-auth answer), the run API key, the license key (the Enterprise hand-off) and the container
// Claude token (container credential code).
const CUSTOM_SECRETS = new Set(["adminPassword", "apiKey", "licenseKey", "containerClaudeOauthToken"]);

test("every secret the settings form writes declares a secret's box, except the four that stay custom", () => {
  const boxes = FIELDS.filter((field) => field.write?.kind === "secret").map((field) => field.name);
  assert.deepEqual(boxes.sort(), [
    "apnsPrivateKey", "composioSdkApiKey", "driveSyncKeyJson", "geminiApiKey", "googleChatServiceAccountJson", "googleWorkspaceOAuthClientSecret", "perplexitySessionToken",
    "qwen<Provider>ApiKey", "skillsGithubToken", "skillsPublishGithubToken", "skillsWebhookSecret",
    "slackAdminUserToken", "slackAppToken", "slackBotToken", "slackSigningSecret", "teamsAppPassword", "transcriptionGeminiApiKey",
  ]);
  for (const field of FIELDS) {
    if (!field.secret || !writtenByForm(field)) continue;
    assert.equal(field.write?.kind, CUSTOM_SECRETS.has(field.name) ? "custom" : "secret", field.name);
  }
});

const p8 = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const serviceAccount = JSON.stringify({
  type: "service_account", project_id: "write-test", client_email: "write-test@write-test.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----\nwrite-test\n-----END PRIVATE KEY-----\n",
});
// Per shape: a value it accepts, and one it refuses with these exact words.
const SHAPE_CASES: Record<GatewaySecretShape, { good: string; bad: string; words: string }> = {
  "slack-user-token": { good: "xoxp-write-test-9876", bad: "xoxb-a-bot-token", words: "the admin user token must be a user token (xoxp-…)" },
  "gemini-key": { good: "AIzaWriteTestKey-0123456789", bad: "short", words: "Paste only the Gemini API key value (letters, digits, dots, - and _; 20 to 256 characters)" },
  "perplexity-session": { good: "write-test.session_0123", bad: "has a space", words: "Paste only the Perplexity session token value: at most 16384 printable ASCII characters, without whitespace, quotes, commas, semicolons or backslashes" },
  "apns-p8": { good: p8.trim(), bad: "not a key", words: "Use a valid APNs P-256 .p8 key" },
  "service-account-json": { good: serviceAccount, bad: "{}", words: 'Not a service-account key (expected "type": "service_account").' },
  "google-service-account": { good: serviceAccount, bad: "{}", words: "Google service-account key has no client_email" },
};
// The full refusal of the fields whose declaration words it, pinned literally.
const FIELD_REFUSALS: Record<string, string> = { driveSyncKeyJson: 'Drive service-account key: Not a service-account key (expected "type": "service_account").' };

// Each declared secret's key, a family's live keys included.
const SECRET_KEYS = FIELDS.flatMap((field) => {
  if (field.write?.kind !== "secret") return [];
  const keys = field.family ? QWEN_PROVIDERS.map((entry: { settings: { apiKey: string } }) => entry.settings.apiKey).filter((key: string) => field.family!.pattern!.test(key)) : [field.name];
  return keys.map((key: string) => ({ key, field, write: field.write as GatewaySecretWrite }));
});

test("the Qwen key family plans exactly the provider keys the handler names", () => {
  const keys = SECRET_KEYS.filter(({ field }) => field.family).map(({ key }) => key);
  assert.deepEqual(keys, QWEN_PROVIDERS.map((entry: { settings: { apiKey: string } }) => entry.settings.apiKey));
});

for (const { key, field, write } of SECRET_KEYS) {
  const shape = write.shape ? SHAPE_CASES[write.shape] : undefined;
  const good = shape?.good ?? `typed-${key}-value-0123`;
  const planOf = (body: Record<string, unknown>) => planPlainWrite(body, [field], { shapes: SHAPES, familyKeys: () => [key] });
  test(`${key}: empty keeps, a typed value is stored, clear removes, a bad shape is refused in words`, () => {
    // An empty box keeps the stored value: nothing is written (Qwen's box stores "", as it always did).
    assert.deepEqual(planOf({ [key]: "" }), write.empty === "keep" ? { patch: {} } : { patch: { [key]: "" } });
    // A typed value is stored, trimmed where declared.
    if (write.trim) assert.deepEqual(planOf({ [key]: `  ${good}\n` }), { patch: { [key]: good } });
    else assert.deepEqual(planOf({ [key]: good }), { patch: { [key]: good } });
    // The clear flag removes it, over a typed value too.
    const flag = clearFlagOf(key);
    if (write.clear) {
      assert.deepEqual(planOf({ [flag]: true }), { patch: { [key]: "" } });
      assert.deepEqual(planOf({ [key]: good, [flag]: true }), { patch: { [key]: "" } });
    } else assert.deepEqual(planOf({ [flag]: true }), { patch: {} });
    // A bad shape: the exact 400, nothing stored.
    if (shape) {
      const words = FIELD_REFUSALS[key] ?? shape.words;
      assert.deepEqual(planOf({ [key]: shape.bad }), { status: 400, error: words });
      assert.equal(words, write.message ? write.message.replace("{reason}", shape.words) : shape.words);
    }
    // Not text: left out, or its 400.
    assert.deepEqual(planOf({ [key]: 5 }), write.wrongType === "refuse" ? { status: 400, error: write.typeMessage ?? `${key} must be a string` } : { patch: {} });
  });
}

test("every shape id has a check, and the checks are the declared ones only", () => {
  assert.deepEqual(Object.keys(SHAPES).sort(), [...GATEWAY_SECRET_SHAPES].sort());
  for (const id of GATEWAY_SECRET_SHAPES) {
    assert.equal(SHAPES[id](SHAPE_CASES[id].good, SHAPE_CASES[id].good), undefined, `${id} accepts its good value`);
    assert.equal(SHAPES[id](SHAPE_CASES[id].bad, SHAPE_CASES[id].bad), SHAPE_CASES[id].words, `${id} words its refusal`);
  }
});

// ── End to end: a save answers presence and last four, never the value ───────────────────────
test("PUT /api/settings stores each typed secret and answers has/last4, never the value", async () => {
  const { createSettingsRouter } = await import("../src/web/routes/settings.js");
  const { getSettings, saveSettings } = await import("../src/config/settings.js");
  const app = express();
  app.use(express.json());
  const slack = { snapshot: () => ({ status: "disconnected", connected: false }), connect: async () => ({ status: "disconnected", connected: false }) };
  app.use("/api", (createSettingsRouter as (options: Json) => express.Router)({ slack }));
  const server = await new Promise<Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/settings`;
  const put = async (body: Json) => {
    const response = await fetch(base, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ connectSlack: false, ...body }) });
    return { status: response.status, body: await response.json() as Json, text: "" };
  };
  const at = (body: Json, path: string) => path.split(".").reduce<unknown>((value, part) => (value as Json | undefined)?.[part], body);
  try {
    for (const { key, field, write } of SECRET_KEYS) {
      const shape = write.shape ? SHAPE_CASES[write.shape] : undefined;
      // A value unique to this key, so the answer can be searched for it.
      const value = shape ? shape.good : `typed-${key}-secret-7531`;
      saveSettings({ [key]: "stored-before-the-test-0000" });
      const saved = await put({ [key]: value });
      assert.equal(saved.status, 200, `${key}: ${JSON.stringify(saved.body)}`);
      assert.equal((getSettings() as Json)[key], value.trim(), `${key} is stored`);
      const text = JSON.stringify(saved.body);
      assert.equal(text.includes(value.trim()), false, `${key}: the answer never carries the value`);
      const listing = gatewaySettingListing(field);
      if (listing !== "omitted" && "has" in listing) {
        assert.equal(at(saved.body, listing.has), true, `${key}: ${listing.has}`);
        if (listing.last4) assert.equal(at(saved.body, listing.last4), value.trim().slice(-4), `${key}: ${listing.last4}`);
      }
      // An empty box keeps what was stored; the clear flag removes it.
      if (write.empty === "keep") {
        assert.equal((await put({ [key]: "" })).status, 200);
        assert.equal((getSettings() as Json)[key], value.trim(), `${key}: an empty box keeps the stored value`);
      }
      if (write.clear) {
        const cleared = await put({ [clearFlagOf(key)]: true });
        assert.equal(cleared.status, 200);
        assert.equal((getSettings() as Json)[key], "", `${key}: cleared`);
        if (listing !== "omitted" && "has" in listing) assert.equal(at(cleared.body, listing.has), false, `${key}: ${listing.has} after the clear`);
      }
      if (shape) {
        const bad = await put({ [key]: shape.bad });
        assert.deepEqual([bad.status, bad.body], [400, { error: FIELD_REFUSALS[key] ?? shape.words }], key);
      }
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
