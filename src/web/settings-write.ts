// PUT /api/settings, the plain part: every key whose gateway settings table entry declares a
// data-only parser (src/config/gateway-settings.ts `write`) is read from the request body here,
// in table order, and nowhere else. The keys whose rule needs code (`kind: "custom"`: runtime
// state, another module's validator, a security decision) stay written out in the handler
// (src/web/routes/settings.js), which runs them after this plan and then the checks that look at
// the whole save.
//
// Only declared keys are read, each as an OWN property of the body, so `__proto__`, `constructor`
// and any other undeclared key in a request is never looked at. Nothing is saved here: the plan is
// the patch the handler continues, or the first refusal (a 400 with the declaration's text).
import { GATEWAY_SETTINGS_FIELDS, type GatewaySettingField, type GatewaySettingWrite } from "../config/gateway-settings.ts";

export type PlainWritePlan = { patch: Record<string, unknown> } | { status: 400; error: string };

type Plain = Exclude<GatewaySettingWrite, { kind: "custom" }>;
// What one body value comes to: a value to store, nothing to store, or a refusal of either kind.
type Reading = { store: unknown } | "skip" | "wrongType" | "invalid";

/** The body flag that empties a `clear: true` key: `clear<Name>`. */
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
      if (write.empty === "keep" && write.emptyBeforeTrim && value === "") return "skip";
      let text = write.trim ? value.trim() : value;
      if (write.lowercase) text = text.toLowerCase();
      if (text === "" && write.empty === "keep" && !write.emptyBeforeTrim) return "skip";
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
 * `fields` is the gateway settings table; a test passes its own.
 */
export function planPlainWrite(body: unknown, fields: readonly Readonly<GatewaySettingField>[] = GATEWAY_SETTINGS_FIELDS): PlainWritePlan {
  const patch: Record<string, unknown> = {};
  if (!body || typeof body !== "object") return { patch };
  const sent = body as Record<string, unknown>;
  for (const field of fields) {
    const write = field.write;
    if (!write || write.kind === "custom" || field.family) continue;
    const name = field.name;
    if (Object.hasOwn(sent, name)) {
      const reading = read(write, sent[name]);
      if (reading === "wrongType" || reading === "invalid") {
        if ((reading === "wrongType" ? write.wrongType : write.invalid ?? write.wrongType) === "refuse") {
          return { status: 400, error: write.message ?? defaultMessage(name, write) };
        }
      } else if (reading !== "skip") patch[name] = reading.store;
    }
    if (write.kind === "string" && write.clear) {
      const flag = clearFlagOf(name);
      if (Object.hasOwn(sent, flag) && sent[flag] === true) patch[name] = "";
    }
  }
  return { patch };
}
