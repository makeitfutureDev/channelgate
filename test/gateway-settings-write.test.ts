// The plain part of PUT /api/settings (src/web/settings-write.ts planPlainWrite) and the `write`
// declarations of the gateway settings table (src/config/gateway-settings.ts) it applies: each
// parser kind on a table of its own, the request keys it never reads (undeclared ones, inherited
// ones, `__proto__`, `constructor`), and the table itself: every key the settings form writes has a
// declaration, no other key has one, the closed lists are the live ones, and a plain key is read by
// the plan only, never again by the handler. What a save of each key does end to end is pinned by
// test/gateway-settings-characterization.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";
import type { GatewaySettingField, GatewaySettingWrite } from "../src/config/gateway-settings.ts";

ensureTestEnv();

const { GATEWAY_SETTINGS_FIELDS: FIELDS } = await import("../src/config/gateway-settings.ts");
const { planPlainWrite, clearFlagOf } = await import("../src/web/settings-write.ts");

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
  // The write-only box: nothing typed keeps the stored value.
  const box: GatewaySettingWrite = { kind: "string", trim: true, empty: "keep", wrongType: "ignore" };
  assert.equal(stored(box, " value "), "value");
  assert.equal(stored(box, ""), "(left out)");
  assert.equal(stored(box, "   "), "(left out)");
  // …judged before trimming: only "" keeps it, spaces store "".
  const sent: GatewaySettingWrite = { ...box, emptyBeforeTrim: true };
  assert.equal(stored(sent, ""), "(left out)");
  assert.equal(stored(sent, "   "), "");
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

test("string clear flag: exactly true empties the key, after and over a value", () => {
  const write: GatewaySettingWrite = { kind: "string", trim: true, empty: "keep", clear: true, wrongType: "ignore" };
  assert.equal(clearFlagOf("skillsWebhookSecret"), "clearSkillsWebhookSecret");
  assert.deepEqual(plan(write, { clearKey: true }), { patch: { key: "" } });
  assert.deepEqual(plan(write, { key: "new", clearKey: true }), { patch: { key: "" } });
  for (const flag of ["true", 1, false, null]) assert.deepEqual(plan(write, { clearKey: flag }), { patch: {} });
  // A refused value is refused even with the flag (the handler judged the value first, too).
  assert.ok("error" in plan({ ...write, pattern: /^xoxp-/, invalid: "refuse", message: "a user token" }, { key: "xoxb-1", clearKey: true }));
  // No clear flag is read for a key that does not declare one.
  assert.deepEqual(plan({ kind: "string", wrongType: "ignore" }, { clearKey: true }), { patch: {} });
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
    if (field.write.kind === "string" && field.write.clear) plainKeys.add(clearFlagOf(field.name));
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
  for (const field of FIELDS) if (field.family && field.write) assert.equal(field.write.kind, "custom", `${field.name}: a family is read by the handler`);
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
    if (write.kind === "string" && write.clear) assert.equal(field.secret !== undefined, true, `${field.name}: only a secret's box has a clear flag`);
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
  const start = source.indexOf('router.put("/settings"');
  const handler = source.slice(start, source.indexOf("// ── License (src/ee/)", start));
  assert.ok(start > 0 && handler.includes("planPlainWrite(body)"), "the handler plans the plain keys");
  // The Composio SDK entitlement looks at what the body asks for before anything is saved.
  const readForEntitlement = new Set(["composioMode", "composioSdkApiKey"]);
  // A save that changes the run slots but not the reserve gets the reserve that still fits.
  const derivedFromTheWholeSave = new Set(["reservedInteractiveRuns"]);
  for (const field of FIELDS) {
    if (!field.write || field.write.kind === "custom" || field.family || readForEntitlement.has(field.name)) continue;
    const names = [field.name, ...(field.write.kind === "string" && field.write.clear ? [clearFlagOf(field.name)] : [])];
    for (const name of names) {
      assert.ok(!new RegExp(`\\bbody\\.${name}\\b|"${name}"`).test(handler), `${name} is planned, so the handler must not read it again`);
      if (!derivedFromTheWholeSave.has(name)) assert.ok(!new RegExp(`\\bpatch\\.${name} =`).test(handler), `${name} is planned, so the handler must not store it again`);
    }
  }
});
