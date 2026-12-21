// The gateway-wide settings table (src/config/gateway-settings.ts) against the code it declares:
// every key a writer stores is declared, the secrets are the reveal allowlist exactly, the
// Enterprise features are saveSettings' own, the key families are the live engine and provider
// keys, the environment map is the historical one, and every listed value of GET /api/settings
// comes from a declared key (or is named here as derived from something else).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { ENV_MAP_PAIRS, gatewaySettingsSeed } from "./fixtures/gateway-settings-fixture.ts";

ensureTestEnv();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

const table = await import("../src/config/gateway-settings.ts");
const { GATEWAY_SETTINGS_FIELDS: FIELDS, gatewaySettingField, gatewaySettingsEnvMap } = table;
type Field = (typeof FIELDS)[number];

// Every declaration a key matches (a key must match exactly one).
function matches(key: string): Field[] {
  return FIELDS.filter((field) => field.family
    ? (field.family.prefix !== undefined && key.startsWith(field.family.prefix) && key.length > field.family.prefix.length)
      || (field.family.pattern !== undefined && field.family.pattern.test(key))
    : field.name === key);
}
function declared(key: string, where: string): Field {
  const found = matches(key);
  assert.equal(found.length, 1, `${where}: "${key}" must match exactly one declaration, matched ${found.map((f) => f.name).join(", ") || "none"}`);
  assert.equal(gatewaySettingField(key), found[0]);
  return found[0];
}

// ── Static source scanning ────────────────────────────────────────────────────────────────────
// The text of the balanced bracket starting at `open` (strings, templates and comments skipped).
function balanced(src: string, open: number): string {
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const stack: string[] = [];
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") { i = src.indexOf("\n", i); if (i < 0) break; continue; }
    if (c === "/" && src[i + 1] === "*") { i = src.indexOf("*/", i + 2) + 1; continue; }
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === "\\") i++;
      continue;
    }
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === ")" || c === "]" || c === "}") {
      assert.equal(c, stack.pop(), `unbalanced source near ${src.slice(open, open + 80)}`);
      if (!stack.length) return src.slice(open + 1, i);
    }
  }
  throw new Error(`unterminated bracket near ${src.slice(open, open + 80)}`);
}
// Split at top-level commas.
function parts(body: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '"' || c === "'" || c === "`") { for (i++; i < body.length && body[i] !== c; i++) if (body[i] === "\\") i++; continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) { out.push(body.slice(start, i)); start = i + 1; }
  }
  out.push(body.slice(start));
  return out.map((p) => p.replace(/^\s*(\/\/[^\n]*\n\s*)*/, "").trim()).filter(Boolean);
}
// The literal keys of an object literal's body; a spread contributes the literals inside it,
// a computed key (`[expr]: …`) contributes nothing (the families test covers those).
function objectKeys(body: string): string[] {
  const keys: string[] = [];
  for (const part of parts(body)) {
    if (part.startsWith("...")) {
      for (let i = 3; i < part.length; i++) {
        if (part[i] === "{") { const inner = balanced(part, i); keys.push(...objectKeys(inner)); i += inner.length + 1; }
      }
      continue;
    }
    const key = /^(?:["']([^"']+)["']|([A-Za-z_$][\w$]*))\s*(?::|$)/.exec(part);
    if (key) keys.push(key[1] ?? key[2]);
  }
  return keys;
}
function sourceFiles(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.(?:js|ts|mjs)$/.test(entry.name))
    .map((entry) => path.relative(ROOT, path.join(entry.parentPath, entry.name)));
}

// Which writer each file that calls saveSettings( is (the table's `writer` / `alsoWrittenBy`).
const WRITER_OF_FILE: Record<string, string> = {
  "src/web/routes/settings.js": "form",
  "src/config/settings.js": "server-boot",
  "src/server.js": "server-boot",
  "src/web/auth.js": "admin-auth",
  "src/web/admin-auth.js": "admin-auth",
  "src/config/engine-licenses.js": "engine-licenses",
  "src/gateway/channel-codex-migration.js": "channel-codex-migration",
  "src/gateway/default-license.ts": "default-license",
  "src/ee/license.js": "ee-license",
  "src/config/scoped-env.js": "scoped-env",
  "src/gateway/skills/authoring.js": "skills",
  "src/gateway/skills/retire.js": "skills",
  "src/web/routes/user-auto-approval.js": "user-auto-approval",
};

// file → the literal keys it passes to saveSettings( (and, in settings.js, to the boot helpers'
// `save(`, which defaults to saveSettings).
function savedKeys(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const file of sourceFiles("src")) {
    const src = read(file);
    const call = file === "src/config/settings.js" ? /\b(?:saveSettings|save)\(/g : /\bsaveSettings\(/g;
    for (const found of src.matchAll(call)) {
      const before = src.slice(Math.max(0, found.index - 20), found.index);
      if (/function\s+$|\.\s*$/.test(before)) continue; // the definition, a method of another object
      const arg = parts(balanced(src, found.index + found[0].length - 1))[0] ?? ""; // the patch, not the options
      const keys = out.get(file) ?? new Set<string>();
      out.set(file, keys);
      // A named patch: its literal and every `name.key =` in the file.
      const namedPatch = (name: string) => {
        const literal = new RegExp(`\\b(?:const|let)\\s+${name}\\s*=\\s*\\{`).exec(src);
        if (literal) for (const key of objectKeys(balanced(src, literal.index + literal[0].length - 1))) keys.add(key);
        for (const assign of src.matchAll(new RegExp(`\\b${name}\\.([A-Za-z_$][\\w$]*)\\s*=(?!=)`, "g"))) keys.add(assign[1]);
      };
      if (arg.startsWith("{")) for (const key of objectKeys(balanced(arg, 0))) keys.add(key);
      else if (/^\(?[\w$, ]*\)?\s*=>/.test(arg)) {
        // A function patch: the literals it returns, and a named patch it returns.
        for (const ret of arg.matchAll(/\breturn\s+\{/g)) for (const key of objectKeys(balanced(arg, ret.index + ret[0].length - 1))) keys.add(key);
        for (const ret of arg.matchAll(/\breturn\s+([A-Za-z_$][\w$]*)\s*;/g)) namedPatch(ret[1]);
      } else if (/^[A-Za-z_$][\w$]*$/.test(arg)) namedPatch(arg);
    }
  }
  return out;
}

// ── The declarations themselves ───────────────────────────────────────────────────────────────
test("names are unique and every declaration is complete and well-formed", () => {
  const names = FIELDS.map((field) => field.name);
  assert.deepEqual(names.filter((name, i) => names.indexOf(name) !== i), []);
  assert.ok(Object.isFrozen(FIELDS) && FIELDS.every((field) => Object.isFrozen(field)));
  const sectionOrder = /export const SECTION_ORDER = \[([^\]]+)\]/.exec(read("ui/admin-pages/settings.ts"));
  assert.ok(sectionOrder, "ui/admin-pages/settings.ts declares SECTION_ORDER");
  const sections = new Set([...sectionOrder[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]));
  for (const field of FIELDS) {
    assert.ok(["string", "boolean", "integer", "number", "list", "record", "mixed"].includes(field.type), `${field.name}: type`);
    assert.ok(["admin", "admin-recent-auth"].includes(field.authority), `${field.name}: authority`);
    assert.ok(["live", "next-turn", "reconnect", "container", "restart"].includes(field.applies), `${field.name}: applies`);
    assert.ok(field.secret === undefined || ["revealable", "write-only", "hash"].includes(field.secret), `${field.name}: secret`);
    const page = /^page:(.+)$/.exec(field.section);
    assert.ok(field.section === "internal" || sections.has(field.section) || (page && existsSync(path.join(ROOT, "ui/admin-pages", `${page[1]}.ts`))),
      `${field.name}: section "${field.section}" is no Settings section and no admin page`);
    assert.ok(!field.alsoWrittenBy?.includes(field.writer), `${field.name}: alsoWrittenBy repeats the owner`);
    if (field.family) assert.ok((field.family.prefix === undefined) !== (field.family.pattern === undefined), `${field.name}: a family has a prefix or a pattern`);
    // A default is a literal of the declared shape.
    if (field.default !== undefined) {
      const kind = Array.isArray(field.default) ? "list" : typeof field.default;
      const expected = field.type === "integer" || field.type === "number" ? "number" : field.type;
      assert.equal(kind, expected, `${field.name}: default`);
    }
  }
});

test("a key that only restarts takes effect says why, beside its declaration", () => {
  const src = read("src/config/gateway-settings.ts").split("\n");
  for (const field of FIELDS.filter((f) => f.applies === "restart")) {
    const line = src.findIndex((text) => text.includes(`name: "${field.name}"`));
    assert.match(src[line - 1] ?? "", /^\s*\/\/ restart: \S/, `${field.name}: a "// restart: <reason>" comment on the line above`);
  }
});

// ── Coverage of what writers store ────────────────────────────────────────────────────────────
test("every key of the characterization seed is declared", () => {
  const seed = gatewaySettingsSeed({ adminPasswordHash: "scrypt$hash", fsRoot: "/tmp" });
  for (const key of Object.keys(seed)) declared(key, "seed");
  // …and the stamps saveSettings writes itself.
  for (const key of ["settingsRev", "adminPasswordSlackVersion", "teamsMentionReactionsUpdatedAt"]) assert.equal(declared(key, "stamp").writer, "internal");
});

test("every `patch.<name> =` key of the settings form is declared and owned or co-written by it", () => {
  const src = read("src/web/routes/settings.js");
  const keys = new Set([...src.matchAll(/\bpatch\.([A-Za-z_$][\w$]*)\s*=(?!=)/g)].map((m) => m[1]));
  // The scan itself must still find the handler's own writes (47 today) before the plain keys join.
  assert.ok(keys.size > 40, `the scan of the settings form found only ${keys.size} patch.<name> writes`);
  // The plain keys are stored by src/web/settings-write.ts from their own `write` declarations;
  // test/gateway-settings-write.test.ts proves only a key the form writes declares one.
  for (const field of FIELDS) if (field.write && field.write.kind !== "custom" && !field.family) keys.add(field.name);
  for (const key of keys) {
    const field = declared(key, "PUT /api/settings");
    assert.ok(field.writer === "form" || field.alsoWrittenBy?.includes("form"), `${key}: written by the form`);
  }
});

test("every literal key passed to saveSettings( anywhere in src/ is declared under that writer", () => {
  const found = savedKeys();
  assert.deepEqual([...found.keys()].sort(), Object.keys(WRITER_OF_FILE).sort(), "a new saveSettings( caller needs a writer in the table and in WRITER_OF_FILE");
  for (const [file, keys] of found) {
    const writer = WRITER_OF_FILE[file];
    for (const key of keys) {
      const field = declared(key, file);
      assert.ok(field.writer === writer || field.alsoWrittenBy?.includes(writer as Field["writer"]), `${key}: ${file} writes it, so "${writer}" is its writer or in alsoWrittenBy`);
    }
  }
  // The scan reaches the writers' keys (a broken scan would pass vacuously).
  assert.ok((found.get("src/web/routes/settings.js")?.size ?? 0) > 40); // the custom keys (the plain ones: settings-write.ts)
  assert.ok(found.get("src/gateway/default-license.ts")?.has("enginePool"));
  assert.ok(found.get("src/config/settings.js")?.has("containerPidsLimitRev"));
  assert.ok(found.get("src/web/admin-auth.js")?.has("adminPasswordSlackEnabled"));
  assert.ok(found.get("src/config/engine-licenses.js")?.has("removedLicenses"));
});

// file → the keys it reads off the settings object: `getSettings().X` / `getSettings()?.X` /
// `getSettings()["X"]`, a `const { X } = getSettings()`, and `<v>.X` / `<v>["X"]` within the block
// of a `const <v> = getSettings()`, and config/settings.js's `declaredValue("X", …)` /
// `declaredField("X")`. Only files that import getSettings from config/settings.js
// (another module's injected `getSettings` reads its own record).
function readKeys(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  // The rest of the block that holds `from` (strings, templates and comments skipped).
  const blockRest = (src: string, from: number): string => {
    let depth = 0;
    for (let i = from; i < src.length; i++) {
      const c = src[i];
      if (c === "/" && src[i + 1] === "/") { i = src.indexOf("\n", i); if (i < 0) break; continue; }
      if (c === "/" && src[i + 1] === "*") { i = src.indexOf("*/", i + 2) + 1; continue; }
      if (c === '"' || c === "'" || c === "`") { for (i++; i < src.length && src[i] !== c; i++) if (src[i] === "\\") i++; continue; }
      if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) { if (depth === 0) return src.slice(from, i); depth--; }
    }
    return src.slice(from);
  };
  for (const file of sourceFiles("src")) {
    const src = read(file);
    if (file !== "src/config/settings.js" && !/import\s*\{[^}]*\bgetSettings\b[^}]*\}\s*from\s*["'][^"']*config\/settings\.js["']/.test(src)) continue;
    const keys = new Set<string>();
    for (const m of src.matchAll(/\bgetSettings\(\)\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)/g)) keys.add(m[1]);
    for (const m of src.matchAll(/\bgetSettings\(\)\s*(?:\?\.)?\[\s*["']([^"']+)["']\s*\]/g)) keys.add(m[1]);
    // config/settings.js's simple getters read a key through its declaration.
    if (file === "src/config/settings.js") for (const m of src.matchAll(/\bdeclared(?:Value|Field)\(\s*["']([^"']+)["']/g)) keys.add(m[1]);
    for (const m of src.matchAll(/\b(?:const|let|var)\s+\{([^}]*)\}\s*=\s*getSettings\(\)/g)) {
      for (const part of m[1].split(",")) { const key = /^\s*([A-Za-z_$][\w$]*)/.exec(part); if (key) keys.add(key[1]); }
    }
    for (const m of src.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*getSettings\(\)(?!\s*(?:\?\.|\.|\[))/g)) {
      const scope = blockRest(src, m.index + m[0].length);
      for (const r of scope.matchAll(new RegExp(`(?<![\\w$.])${m[1]}\\s*(?:\\?\\.|\\.)\\s*([A-Za-z_$][\\w$]*)`, "g"))) keys.add(r[1]);
      for (const r of scope.matchAll(new RegExp(`(?<![\\w$.])${m[1]}\\s*(?:\\?\\.)?\\[\\s*["']([^"']+)["']\\s*\\]`, "g"))) keys.add(r[1]);
    }
    if (keys.size) out.set(file, keys);
  }
  return out;
}

test("every key the code reads off getSettings() is declared, hand-edited ones included", () => {
  const found = readKeys();
  for (const [file, keys] of found) for (const key of keys) declared(key, `${file} reads`);
  // The scan reaches the readers (a broken scan would pass vacuously), the hand-edited keys among them.
  const all = new Set([...found.values()].flatMap((keys) => [...keys]));
  assert.ok(all.size > 100, `the scan found the read keys (${all.size})`);
  for (const key of ["bindHost", "fsRoot"]) {
    assert.ok(found.get("src/web/security.js")?.has(key), `security.js reads ${key}`);
    assert.equal(declared(key, "hand-edited").writer, "operator");
  }
  assert.equal(declared("bindHost", "bind").applies, "restart");
});

test("every key the installer writes before the first boot declares the installer", async () => {
  const { INSTALLER_SETTINGS_KEYS } = await import("../src/config/harden.js");
  const src = read("scripts/configure-whisper.mjs");
  const saved = [...src.matchAll(/\bsave\(\s*\{/g)].flatMap((m) => objectKeys(balanced(src, m.index + m[0].length - 1)));
  assert.ok(saved.length > 0, "the scan found the installer's save( keys");
  for (const key of new Set([...INSTALLER_SETTINGS_KEYS, ...saved])) {
    const field = declared(key, "installer");
    assert.ok(field.writer === "installer" || field.alsoWrittenBy?.includes("installer"), `${key}: written by the installer`);
  }
});

test("no retired settings field is declared", () => {
  const dead = /const DEAD_SETTINGS_FIELDS = Object\.freeze\(\[([^\]]+)\]/.exec(read("src/config/dead-fields.js"));
  assert.ok(dead, "src/config/dead-fields.js declares DEAD_SETTINGS_FIELDS");
  const names = [...dead[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(names.length >= 7);
  for (const name of names) assert.deepEqual(matches(name).map((f) => f.name), [], `${name} is retired (dead-fields.js)`);
});

// ── Secrets, entitlements, environment ────────────────────────────────────────────────────────
test("the revealable secrets are exactly the reveal allowlist, both ways", async () => {
  const { revealableFields } = await import("../src/web/secrets.js");
  const { QWEN_PROVIDERS } = await import("../src/engines/qwen.js");
  const allowlist = revealableFields("settings") as string[];
  // Each allowlisted key is declared revealable…
  for (const key of allowlist) assert.equal(declared(key, "READERS.settings").secret, "revealable", `${key} is revealable`);
  // …and each revealable declaration is allowlisted: a name, or every live key of a family.
  const live = (field: Field) => field.family
    ? QWEN_PROVIDERS.flatMap((entry: { settings: Record<string, string> }) => Object.values(entry.settings)).filter((key: string) => matches(key)[0] === field)
    : [field.name];
  const revealable = FIELDS.filter((field) => field.secret === "revealable").flatMap(live);
  assert.deepEqual([...revealable].sort(), [...allowlist].sort());
  // The admin password is a hash and never revealable.
  assert.equal(declared("adminPassword", "hash").secret, "hash");
  assert.ok(!allowlist.includes("adminPassword"));
});

test("the declared Enterprise features are exactly the ones saveSettings requires", () => {
  const src = read("src/config/settings.js");
  const start = src.indexOf("export function saveSettings(");
  const body = balanced(src, src.indexOf("{", src.indexOf(")", start)));
  const required = new Set([...body.matchAll(/requireEnterpriseFeature\("([^"]+)"\)/g)].map((m) => m[1]));
  assert.ok(required.size >= 5);
  assert.deepEqual(new Set(FIELDS.flatMap((field) => field.entitlement ? [field.entitlement] : [])), required);
  // saveSettings requires Drive sync for EVERY driveSync* key: each one declares it.
  for (const field of FIELDS.filter((f) => f.name.startsWith("driveSync"))) assert.equal(field.entitlement, "driveSync", field.name);
});

test("the derived environment map is the historical ENV_MAP, in order", () => {
  assert.deepEqual(Object.entries(gatewaySettingsEnvMap()), ENV_MAP_PAIRS.map(([key, env]) => [key, env]));
  // settings.js derives it rather than restating it.
  assert.match(read("src/config/settings.js"), /const ENV_MAP = gatewaySettingsEnvMap\(\);/);
});

test("the moved validation patterns are the same objects under their old names", async () => {
  const settings = await import("../src/config/settings.js");
  for (const name of ["CONTAINER_IMAGE_RE", "CONTAINER_MEMORY_RE", "CONTAINER_CPUS_RE", "AI_TESTING_USER_ID_RE"] as const) {
    assert.equal((settings as Record<string, unknown>)[name], table[name], name);
  }
  assert.equal(table.CONTAINER_IMAGE_RE.source, "^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,200}$");
  assert.equal(table.CONTAINER_MEMORY_RE.source, "^[0-9]+(\\.[0-9]+)?[bkmgBKMG]?$");
  assert.equal(table.CONTAINER_CPUS_RE.source, "^[0-9]+(\\.[0-9]+)?$");
  assert.equal(table.AI_TESTING_USER_ID_RE.source, "^[UW][A-Z0-9]+$");
});

// ── Families against the live engine and provider tables ─────────────────────────────────────
test("every family matches the live keys: engine defaults, provider credentials, license defaults", async () => {
  const { saveSettings } = await import("../src/config/settings.js");
  saveSettings(gatewaySettingsSeed({ adminPasswordHash: "scrypt$hash", fsRoot: tempDir("cg-gwset-table-") }));
  const { ENGINE_IDS, adapterOr } = await import("../src/engines/registry.js");
  const { QWEN_PROVIDERS } = await import("../src/engines/qwen.js");
  const { licenseDefaultModelKey, licenseDefaultEffortKey } = await import("../src/engines/license-adapters.js");
  const used = new Set<Field>();
  for (const id of ENGINE_IDS as string[]) {
    const adapter = adapterOr(id);
    for (const key of [adapter.defaultModelKey, adapter.defaultEffortKey]) {
      const field = declared(key, `engine ${id}`);
      assert.ok(field.family, `${key} is a family member`);
      used.add(field);
    }
  }
  // A license added by an admin: its keys are the prefix families.
  const seeded = (ENGINE_IDS as string[]).find((id) => adapterOr(id).defaultModelKey === licenseDefaultModelKey(id));
  assert.ok(seeded, "the seeded license is registered");
  assert.equal(declared(licenseDefaultModelKey(seeded), "license").family?.prefix, "licenseDefaultModel:");
  assert.equal(declared(licenseDefaultEffortKey(seeded), "license").family?.prefix, "licenseDefaultEffort:");
  for (const entry of QWEN_PROVIDERS as { settings: Record<string, string> }[]) {
    for (const key of Object.values(entry.settings)) used.add(declared(key, "provider"));
  }
  // Every family stands for at least one live key.
  for (const field of FIELDS.filter((f) => f.family)) assert.ok(used.has(field), `${field.name} matches no live key`);
});

// ── The listing ───────────────────────────────────────────────────────────────────────────────
// Listed values that are not a declared key under its own name: the stored key they present
// (has/last4 of a secret, a grouped connection field), or DERIVED (computed from other keys,
// option lists, live state).
const LISTED_AS: Record<string, string> = {
  hasTranscriptionGeminiApiKey: "transcriptionGeminiApiKey",
  hasGoogleWorkspaceOAuthClientSecret: "googleWorkspaceOAuthClientSecret",
  "tokens.hasBotToken": "slackBotToken", "tokens.botTokenLast4": "slackBotToken",
  "tokens.hasAppToken": "slackAppToken", "tokens.appTokenLast4": "slackAppToken",
  "tokens.hasSigningSecret": "slackSigningSecret",
  "tokens.hasAdminUserToken": "slackAdminUserToken", "tokens.adminUserTokenLast4": "slackAdminUserToken",
  hasComposioSdkApiKey: "composioSdkApiKey", composioSdkApiKeyLast4: "composioSdkApiKey",
  hasSkillsGithubToken: "skillsGithubToken", skillsGithubTokenLast4: "skillsGithubToken",
  hasSkillsPublishGithubToken: "skillsPublishGithubToken", skillsPublishGithubTokenLast4: "skillsPublishGithubToken",
  hasSkillsWebhookSecret: "skillsWebhookSecret", skillsWebhookSecretLast4: "skillsWebhookSecret",
  "googleChat.hasServiceAccount": "googleChatServiceAccountJson",
  "googleChat.subscription": "googleChatSubscription", "googleChat.botUserId": "googleChatBotUserId",
  "googleChat.reactionTopic": "googleChatReactionTopic", "googleChat.textTriggers": "googleChatTextTriggers",
  "googleChat.appServiceAccount": "googleChatAppServiceAccount", "googleChat.projectNumber": "googleChatProjectNumber",
  "googleChat.codeSpaces": "googleChatCodeSpaces", "googleChat.connection": "googleChatConnection",
  "teams.appId": "teamsAppId", "teams.hasAppPassword": "teamsAppPassword", "teams.appPasswordLast4": "teamsAppPassword",
  "teams.tenantId": "teamsTenantId", "teams.allMessageEvents": "teamsAllMessageEvents",
  "teams.meetingTranscripts": "teamsMeetingTranscripts", "teams.filesEnabled": "teamsFilesEnabled", "teams.fileDriveIds": "teamsFileDriveIds",
  "perplexityResearch.enabled": "perplexityResearchEnabled", "perplexityResearch.hasSessionToken": "perplexitySessionToken",
  "iosCalls.enabled": "iosCallsEnabled", "iosCalls.teamId": "apnsTeamId", "iosCalls.keyId": "apnsKeyId",
  "iosCalls.bundleId": "apnsBundleId", "iosCalls.hasPrivateKey": "apnsPrivateKey",
  "voiceCalls.enabled": "voiceCallsEnabled", "voiceCalls.hasApiKey": "geminiApiKey", "voiceCalls.apiKeyLast4": "geminiApiKey",
  "voiceCalls.model": "voiceCallModel", "voiceCalls.voice": "voiceCallVoice", "voiceCalls.defaultProvider": "voiceDefaultProvider",
  "voiceCalls.chatgpt.enabled": "voiceChatgptEnabled", "voiceCalls.chatgpt.login": "voiceChatgptLogin",
  "voiceCalls.chatgpt.model": "voiceChatgptModel", "voiceCalls.chatgpt.allowanceMinutes": "voiceChatgptAllowanceMinutes",
  hasContainerClaudeOauthToken: "containerClaudeOauthToken", containerClaudeOauthTokenLast4: "containerClaudeOauthToken",
  hasDriveSyncKeyJson: "driveSyncKeyJson",
  hasAdminPassword: "adminPassword",
  hasApiKey: "apiKey", hasStoredApiKey: "apiKey", apiKeyLast4: "apiKey",
  hasLicenseKey: "licenseKey", licenseKeyLast4: "licenseKey",
};
const DERIVED = new Set([
  "settingsVersion", // settingsRev
  "googleChat.serviceAccountEmail", "googleChat.eventsEndpoint", "googleChat.interactive", "googleChat.connectionSummary",
  "googleChat.configured", "googleChat.missing",
  "teams.configured", "teams.messagingEndpoint",
  "qwenProviders", "terminalHarnesses", // per-provider cards over the qwen families and the license list
  "voiceCalls.models", "voiceCalls.voices", "voiceCalls.chatgpt.models", "voiceCalls.chatgpt.logins", "voiceCalls.chatgpt.meter",
  "driveSyncKeyEmail", // parsed out of driveSyncKeyJson
]);
// Objects whose members are listed one by one (the rest are a declared record's own value).
const GROUPS = new Set(["tokens", "googleChat", "teams", "perplexityResearch", "iosCalls", "voiceCalls", "voiceCalls.chatgpt"]);

test("every value GET /api/settings lists maps to a declared key or is named as derived", async () => {
  const { saveSettings, settingsForApi } = await import("../src/config/settings.js");
  saveSettings(gatewaySettingsSeed({ adminPasswordHash: "scrypt$hash", fsRoot: tempDir("cg-gwset-table-") }));
  const listing = settingsForApi() as Record<string, unknown>;
  const paths: string[] = [];
  const walk = (value: Record<string, unknown>, prefix: string) => {
    for (const [key, member] of Object.entries(value)) {
      const at = prefix ? `${prefix}.${key}` : key;
      if (GROUPS.has(at)) walk(member as Record<string, unknown>, at);
      else paths.push(at);
    }
  };
  walk(listing, "");
  const seen = new Set(paths);
  for (const at of paths) {
    if (DERIVED.has(at)) continue;
    const target = LISTED_AS[at] ?? at;
    const field = declared(target, `listing "${at}"`);
    // A secret is never listed under its own name, only as presence / last four.
    if (field.secret) assert.notEqual(at, field.name, `${at}: a secret listed by value`);
  }
  // No stale mapping: every named path is still listed.
  for (const at of [...Object.keys(LISTED_AS), ...DERIVED]) assert.ok(seen.has(at), `"${at}" is no longer listed`);
});
