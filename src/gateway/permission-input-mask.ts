// The copy of a tool request an approval card shows (and that may be logged), with every secret
// value masked. One rule for every harness that asks through the daemon: Claude's
// permission_prompt (src/mcp/tools/background.js) and Antigravity's approval hook
// (gateway/agy-tool-policy.ts). A value is secret when its own argument name says so
// (token/secret/password/api-key/credential), or when it is the `value` of a pair whose `key` or
// `name` names a secret — change_setting's `personal.composioToken`, an environment secret's
// `value` (add_credential with type `secret`, or the older set_secret). The caller keeps the
// original input: only the card's copy is masked.

export const SECRET_KEY_RE = /token|secret|password|api[-_]?key|credential/i;

function secretPair(object: Record<string, unknown>, toolName: string): boolean {
  return /(^|__)set_secret$/.test(toolName)
    || (/(^|__)add_credential$/.test(toolName) && object.type === "secret")
    || ["key", "name"].some((field) => typeof object[field] === "string" && SECRET_KEY_RE.test(object[field] as string));
}

/** `value` with its secrets masked; `toolName` is Claude's name for the call (`mcp__<server>__<tool>`). */
export function maskPermissionInput(value: unknown, toolName?: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => maskPermissionInput(item));
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const pair = secretPair(object, String(toolName || ""));
    for (const [key, item] of Object.entries(object)) {
      const secret = SECRET_KEY_RE.test(key) || (pair && key === "value");
      out[key] = secret && typeof item === "string" && item ? "(redacted)" : maskPermissionInput(item);
    }
    return out;
  }
  return value;
}
