// PUT /api/settings, the plain part: every key whose gateway settings table entry declares a
// data-only parser (src/config/gateway-settings.ts `write`) is read from the request body here,
// in table order, and nowhere else. That includes every secret's write-only box (`kind: "secret"`:
// a typed value is stored once its shape check passes, an empty box keeps the stored value, the
// clear flag removes it). The keys whose rule needs code (`kind: "custom"`: runtime state, another
// module's validator, a security decision) stay written out in the handler
// (src/web/routes/settings.js), which runs them after this plan and then the checks that look at
// the whole save.
//
// After a save the handler asks this module what the save changed (changedSettingKeys: the keys
// whose STORED value moved, not the keys the body named), which declared effects those keys carry
// (settingsEffectsOf, in the one pinned order), runs them (runSettingsEffects, through the closed
// map SETTINGS_EFFECTS) and which of them only count after a restart (restartNeededOf).
//
// Only declared keys are read, each as an OWN property of the body, so `__proto__`, `constructor`
// and any other undeclared key in a request is never looked at. Nothing is saved here: the plan is
// the patch the handler continues, or the first refusal (a 400 with the declaration's text). A
// secret's value is never part of a refusal's text.
import { isDeepStrictEqual } from "node:util";
import {
  GATEWAY_SECRET_SHAPES, GATEWAY_SETTING_EFFECTS, GATEWAY_SETTINGS_FIELDS, gatewaySettingFamilyHas, gatewaySettingField,
  type GatewaySecretShape, type GatewaySecretWrite, type GatewaySettingEffect, type GatewaySettingField, type GatewaySettingTransport, type GatewaySettingWrite,
} from "../config/gateway-settings.ts";
import { applySettingsToEnv, isGeminiApiKey, isPerplexitySessionToken } from "../config/settings.js";
import { isServiceAccountJson } from "../gateway/drivesync.js";
import { parsePushKey } from "../gateway/voice/apns.ts";
import { DefaultLicenseError, makeDefaultLicense } from "../gateway/default-license.ts";
import { syncWorkspaceSkillsOrThrow } from "../gateway/skills/workspace-sync.js";
import { invalidateAllSessions } from "./auth.js";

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

// ── After the save ────────────────────────────────────────────────────────────────────────────

/**
 * The keys a save changed: each key of the patch whose stored value after the save differs from
 * the one before it. A key sent with the value it already had changed nothing, so it has no effect
 * and needs no restart.
 */
export function changedSettingKeys(patch: Readonly<Record<string, unknown>>, before: Readonly<Record<string, unknown>>, after: Readonly<Record<string, unknown>>): string[] {
  return Object.keys(patch).filter((key) => !isDeepStrictEqual(before[key], after[key]));
}

/**
 * The effects whose trigger is not "a key carrying it changed": each is decided by its own rule over
 * the save instead. The default-license move follows the EFFECTIVE default (getEngine, the value the
 * page lists), not the stored `engine` key: the two differ while the stored default is disabled or
 * not gateway-wide, so a save that re-enables it changes the default without changing the key, and
 * a save that stores the license already in effect changes the key without changing the default.
 */
const EFFECT_TRIGGERS: Readonly<Partial<Record<GatewaySettingEffect, (context: Pick<SettingsEffectContext, "patch" | "defaultBefore">) => boolean>>> = Object.freeze({
  "default-license": ({ patch, defaultBefore }) => typeof patch.engine === "string" && Boolean(patch.engine) && patch.engine !== defaultBefore,
});

/**
 * The effects a save runs, each once, in GATEWAY_SETTING_EFFECTS order: the ones the changed keys
 * declare, except that an effect with its own trigger (EFFECT_TRIGGERS) runs exactly when that
 * trigger holds for the save (`context`; without one, the declarations alone decide).
 */
export function settingsEffectsOf(changed: readonly string[], context?: Pick<SettingsEffectContext, "patch" | "defaultBefore">): GatewaySettingEffect[] {
  const wanted = new Set(changed.flatMap((key) => gatewaySettingField(key)?.effects ?? []));
  return GATEWAY_SETTING_EFFECTS.filter((effect) => {
    const trigger = EFFECT_TRIGGERS[effect];
    return trigger && context ? trigger(context) : wanted.has(effect);
  });
}

/**
 * Did the save change a key the given chat system's connection is built from (the table's
 * `transport` declaration on its `reconnect` keys)? A save that changed none of them has no reason
 * to reconnect that chat system.
 */
export function connectionSettingsChanged(changed: readonly string[], transport: GatewaySettingTransport): boolean {
  return changed.some((key) => gatewaySettingField(key)?.transport === transport);
}

/**
 * Whether PUT /api/settings reconnects Slack after the save. `asked` is the body's `connectSlack`:
 * `false` never reconnects and `true` always does (both only with complete tokens, which the
 * handler checks). When the caller says nothing, the save reconnects only when it changed a Slack
 * connection key, or when Slack is configured but neither connected nor on its way to it
 * (`status` of the manager's snapshot: `disconnected` or `error`); a save of an unrelated key never
 * drops a working connection, whose reconnect pauses every Slack conversation's runs while their
 * membership is verified again.
 */
export function slackReconnectWanted(asked: unknown, connectionChanged: boolean, snapshot: { connected?: boolean; status?: string } | null | undefined): boolean {
  if (asked === false) return false;
  if (asked === true) return true;
  if (connectionChanged) return true;
  return !snapshot?.connected && snapshot?.status !== "connecting";
}

/** The changed keys that count only after the daemon restarts (`applies: "restart"`), in table order. */
export function restartNeededOf(changed: readonly string[], fields: readonly Readonly<GatewaySettingField>[] = GATEWAY_SETTINGS_FIELDS): string[] {
  const out: string[] = [];
  for (const field of fields) {
    if (field.applies !== "restart") continue;
    if (field.family) out.push(...changed.filter((key) => gatewaySettingFamilyHas(field.family!, key) && !out.includes(key)).sort());
    else if (changed.includes(field.name)) out.push(field.name);
  }
  return out;
}

/** What an effect knows about the save that triggered it. */
export interface SettingsEffectContext {
  /** The keys the save stored, with their values as stored. */
  patch: Readonly<Record<string, unknown>>;
  /** The gateway default license before the save (config/settings.js getEngine). */
  defaultBefore: string;
  /** Who saved, for the audit of what the effect does. */
  author: string;
}

/** What an effect adds to the save's answer. */
export interface SettingsEffectAnswer {
  defaultLicense?: { previous: string; threadsMoving: number; notMoved?: string };
  workspaceSync?: unknown;
}

type SettingsEffect = (context: SettingsEffectContext) => SettingsEffectAnswer | void | Promise<SettingsEffectAnswer | void>;

/**
 * The closed map of after-save effects, one function per GATEWAY_SETTING_EFFECTS id. Run slots and
 * the license hand-off are loaded when they run, as the handler always did.
 */
export const SETTINGS_EFFECTS: Readonly<Record<GatewaySettingEffect, SettingsEffect>> = Object.freeze({
  env: () => { applySettingsToEnv(); },
  // A new gateway default moves everything that follows it, as "Make default" does
  // (gateway/default-license.ts): every unpinned thread of a conversation without a license of its
  // own moves on its next turn, and the change is logged. It runs at once after the write, before
  // the Slack reconnect (which takes seconds), and writes no setting: a default somebody else
  // changed in between is left as they set it. The save is stored either way, so a move that
  // cannot be made is reported in the answer and never fails the save or skips the rest.
  "default-license": async ({ patch, defaultBefore, author }) => {
    const engine = patch.engine;
    if (typeof engine !== "string" || !engine || engine === defaultBefore) return;
    try {
      const moved = await makeDefaultLicense(engine, { author, replaced: defaultBefore });
      return { defaultLicense: { previous: defaultBefore, threadsMoving: moved.threadsMoving, ...("superseded" in moved && moved.superseded ? { notMoved: "The default license was changed again before this save finished." } : {}) } };
    } catch (error) {
      if (!(error instanceof DefaultLicenseError)) console.warn(`[settings] threads not moved to the new default license: ${(error as Error)?.message || error}`);
      return { defaultLicense: { previous: defaultBefore, threadsMoving: 0, notMoved: error instanceof DefaultLicenseError ? error.message : "The threads that follow the default could not be moved." } };
    }
  },
  "run-slots": async () => {
    const { refreshRunSlots } = await import("../gateway/run.js");
    refreshRunSlots();
  },
  sessions: () => { invalidateAllSessions(); },
  "license-key": async () => {
    const { onLicenseKeyChanged } = await import("../ee/license.js");
    onLicenseKeyChanged();
  },
  // Throws `workspace_sync_failed` when the sync fails; the handler answers 503 with `saved: true`.
  "workspace-skills": async () => ({ workspaceSync: await syncWorkspaceSkillsOrThrow() }),
});

/** The effects that run after the Slack reconnect; every other one runs before it. */
const AFTER_RECONNECT: readonly GatewaySettingEffect[] = Object.freeze(["workspace-skills"]);

/**
 * Run the given effects (settingsEffectsOf), in order, and merge what they add to the answer.
 * `phase` splits them around the Slack reconnect, which the handler runs in between.
 */
export async function runSettingsEffects(effects: readonly GatewaySettingEffect[], phase: "before-reconnect" | "after-reconnect", context: SettingsEffectContext): Promise<SettingsEffectAnswer> {
  const answer: SettingsEffectAnswer = {};
  for (const effect of effects) {
    if (AFTER_RECONNECT.includes(effect) !== (phase === "after-reconnect")) continue;
    Object.assign(answer, await SETTINGS_EFFECTS[effect](context));
  }
  return answer;
}
