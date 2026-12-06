// PUT /api/settings, the plain part: every key whose gateway settings table entry declares a
// data-only parser (src/config/gateway-settings.ts `write`) is read from the request body here,
// in table order, and nowhere else. That includes every secret's write-only box (`kind: "secret"`:
// a typed value is stored once its shape check passes, an empty box keeps the stored value, the
// clear flag removes it). The keys whose rule needs code (`kind: "custom"`: runtime state, another
// module's validator, a security decision) stay written out in the handler
// (src/web/routes/settings.js), which runs them after this plan and then the checks that look at
// the whole save.
//
// Only declared keys are read, each as an OWN property of the body, so `__proto__`, `constructor`
// and any other undeclared key in a request is never looked at. Nothing is saved here: the plan is
// the patch the handler continues, or the first refusal (a 400 with the declaration's text). A
// secret's value is never part of a refusal's text.
import {
  GATEWAY_SECRET_SHAPES, GATEWAY_SETTINGS_FIELDS, gatewaySettingFamilyHas,
  type GatewaySecretShape, type GatewaySecretWrite, type GatewaySettingField, type GatewaySettingWrite,
} from "../config/gateway-settings.ts";
import { isGeminiApiKey, isPerplexitySessionToken } from "../config/settings.js";
import { isServiceAccountJson } from "../gateway/drivesync.js";
import { parsePushKey } from "../gateway/voice/apns.ts";

export type PlainWritePlan = { patch: Record<string, unknown> } | { status: 400; error: string };

/**
 * A secret shape check: the refusal's words, or undefined when the value passes. `value` is what
 * would be stored (trimmed where declared), `sent` the box's text as sent.
 */
export type SecretShapeCheck = (value: string, sent: string) => string | undefined;
export type SecretShapeChecks = Readonly<Record<GatewaySecretShape, SecretShapeCheck>>;

/**
 * The closed map of secret shape checks, one per GATEWAY_SECRET_SHAPES id. The Google Chat key
 * parser is handed in: it belongs to the Google Chat transport, which only the settings route
 * (src/web/routes/settings.js) reaches, so this module imports no chat system.
 */
export function secretShapeChecks(parseGoogleServiceAccount: (raw: string) => unknown): SecretShapeChecks {
  const checks: SecretShapeChecks = {
    "slack-user-token": (value) => (value.startsWith("xoxp-") ? undefined : "the admin user token must be a user token (xoxp-…)"),
    "gemini-key": (value) => (isGeminiApiKey(value) ? undefined : "Paste only the Gemini API key value (letters, digits, dots, - and _; 20 to 256 characters)"),
    "perplexity-session": (value) => (isPerplexitySessionToken(value) ? undefined
      : "Paste only the Perplexity session token value: at most 16384 printable ASCII characters, without whitespace, quotes, commas, semicolons or backslashes"),
    "apns-p8": (value) => {
      try { parsePushKey(value); return undefined; } catch { return "Use a valid APNs P-256 .p8 key"; }
    },
    // Judged on the text as sent, as it always was; the trimmed text is what is stored.
    "service-account-json": (_value, sent) => {
      const check = isServiceAccountJson(sent) as { ok: boolean; error?: string };
      return check.ok ? undefined : String(check.error);
    },
    "google-service-account": (value) => {
      try { parseGoogleServiceAccount(value); return undefined; } catch (error) { return (error as Error).message; }
    },
  };
  for (const id of Object.keys(checks)) if (!GATEWAY_SECRET_SHAPES.includes(id as GatewaySecretShape)) throw new Error(`undeclared secret shape ${id}`);
  return Object.freeze(checks);
}

export interface PlainWriteOptions {
  /** The shape checks (secretShapeChecks); a declared shape with none is a programming error. */
  shapes?: SecretShapeChecks;
  /** The keys of a secret family this save may write (a family no answer names writes nothing). */
  familyKeys?: (field: Readonly<GatewaySettingField>) => readonly string[];
}

type Plain = Exclude<GatewaySettingWrite, { kind: "custom" } | { kind: "secret" }>;
// What one body value comes to: a value to store, nothing to store, or a refusal of either kind.
type Reading = { store: unknown } | "skip" | "wrongType" | "invalid";

/** The body flag that empties a secret's box: `clear<Name>`. */
export function clearFlagOf(name: string): string {
  return `clear${name[0].toUpperCase()}${name.slice(1)}`;
}

/** The 400 text a declaration answers with when it states none. */
function defaultMessage(name: string, write: Plain): string {
  switch (write.kind) {
    case "boolean": return `${name} must be a boolean`;
    case "integer": return `${name} must be an integer between ${write.min} and ${write.max}`;
    case "number": return write.min !== undefined && write.max !== undefined ? `${name} must be a number between ${write.min} and ${write.max}` : `${name} must be a number`;
    case "choice": return `${name} must be one of: ${write.values.join(", ")}`;
    case "string": return `${name} must be a string`;
    case "list": return `${name} must be a list of strings`;
  }
}

function read(write: Plain, value: unknown): Reading {
  switch (write.kind) {
    case "boolean":
      return typeof value === "boolean" ? { store: value } : "wrongType";
    case "integer":
      if (!Number.isInteger(value)) return "wrongType";
      return (value as number) < write.min || (value as number) > write.max ? "invalid" : { store: value };
    case "number": {
      if (write.blank === "skip" && value === "") return "skip";
      let n = Number(value);
      if (!Number.isFinite(n)) return "wrongType";
      if ((write.min !== undefined && n < write.min) || (write.above !== undefined && n <= write.above) || (write.max !== undefined && n > write.max)) return "invalid";
      if (write.floor) n = Math.floor(n);
      if (write.cap !== undefined) n = Math.min(n, write.cap);
      return { store: n };
    }
    case "choice":
      if (write.values.includes(value as string)) return { store: value };
      return typeof value === "string" ? "invalid" : "wrongType";
    case "string": {
      if (typeof value !== "string") return "wrongType";
      let text = write.trim ? value.trim() : value;
      if (write.lowercase) text = text.toLowerCase();
      if (text === "" && write.empty === "store") return { store: "" };
      if (write.maxLength !== undefined && text.length > write.maxLength) return "invalid";
      if (write.pattern && !write.pattern.test(text)) return "invalid";
      return { store: text };
    }
    case "list": {
      let items: unknown[];
      if (write.split) {
        items = (Array.isArray(value) ? value : String(value).split(/[\s,]+/)).map((item) => String(item));
      } else {
        if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return "wrongType";
        items = value;
      }
      let texts = (items as string[]).map((item) => (write.trim ? item.trim() : item));
      if (write.split) texts = texts.filter(Boolean);
      if (write.pattern && texts.some((item) => !write.pattern!.test(item))) return "invalid";
      if (write.unique) texts = [...new Set(texts)];
      if (write.max !== undefined && texts.length > write.max) return "invalid";
      return { store: texts };
    }
  }
}

/**
 * The plain part of a settings save: the patch of every declared plain key the body carries, or
 * the first refusal in table order. Keys a declaration ignores are left out of the patch.
 * `fields` is the gateway settings table; a test passes its own. `options` carries what only the
 * handler knows: the secret shape checks and which keys of a secret family the save may write.
 */
export function planPlainWrite(body: unknown, fields: readonly Readonly<GatewaySettingField>[] = GATEWAY_SETTINGS_FIELDS, options: PlainWriteOptions = {}): PlainWritePlan {
  const patch: Record<string, unknown> = {};
  if (!body || typeof body !== "object") return { patch };
  const sent = body as Record<string, unknown>;
  for (const field of fields) {
    const write = field.write;
    if (!write || write.kind === "custom") continue;
    if (write.kind === "secret") {
      const keys = !field.family ? [field.name]
        : (options.familyKeys?.(field) ?? []).filter((key) => gatewaySettingFamilyHas(field.family!, key));
      for (const key of keys) {
        const refusal = planSecret(key, write, sent, patch, options.shapes);
        if (refusal) return { status: 400, error: refusal };
      }
      continue;
    }
    if (field.family) continue;
    const name = field.name;
    if (Object.hasOwn(sent, name)) {
      const reading = read(write, sent[name]);
      if (reading === "wrongType" || reading === "invalid") {
        if ((reading === "wrongType" ? write.wrongType : write.invalid ?? write.wrongType) === "refuse") {
          return { status: 400, error: write.message ?? defaultMessage(name, write) };
        }
      } else if (reading !== "skip") patch[name] = reading.store;
    }
  }
  return { patch };
}

/**
 * One secret's box (GatewaySecretWrite) into the patch: the value, then its clear flag, which
 * wins. Answers the refusal's text, or nothing.
 */
function planSecret(name: string, write: Readonly<GatewaySecretWrite>, sent: Record<string, unknown>, patch: Record<string, unknown>, shapes: SecretShapeChecks | undefined): string | undefined {
  if (Object.hasOwn(sent, name)) {
    const value = sent[name];
    if (typeof value !== "string") {
      if (write.wrongType === "refuse") return write.typeMessage ?? `${name} must be a string`;
    } else {
      const text = write.trim ? value.trim() : value;
      const blank = (write.emptyBeforeTrim ? value : text) === "";
      if (!(blank && write.empty === "keep")) {
        if (write.shape) {
          const check = shapes?.[write.shape];
          if (typeof check !== "function") throw new Error(`no check for the secret shape ${write.shape} of ${name}`);
          const reason = check(text, value);
          if (reason !== undefined) return write.message ? write.message.replace("{reason}", () => reason) : reason;
        }
        patch[name] = text;
      }
    }
  }
  if (write.clear) {
    const flag = clearFlagOf(name);
    if (Object.hasOwn(sent, flag)) {
      if (write.clear === "strict" && typeof sent[flag] !== "boolean") return `${flag} must be a boolean`;
      if (sent[flag] === true) patch[name] = "";
    }
  }
  return undefined;
}
