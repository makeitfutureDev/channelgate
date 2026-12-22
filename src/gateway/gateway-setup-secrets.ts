// Secret references in a setup document, resolved on the operator's side of the settings socket
// (scripts/settings.ts) before the document is planned or applied (./gateway-setup.ts).
//
// A value anywhere a document takes one may be a reference instead of the value itself:
//   { "fromEnv": "SLACK_BOT_TOKEN" }   the named variable of the command's environment, or of
//                                      the NAME=value lines piped in with --secrets-stdin
//   { "fromFile": "/run/secrets/key" } the file's contents, without a trailing newline
// So a document can be written, read back, pasted into a conversation and copied to another
// machine without holding a credential, and the credentials travel separately: in the
// environment of the one command that applies it, or on its standard input.
//
// A secret written into the document itself is accepted too, and named in `literals` so the
// command can say that the file now holds credentials. Nothing here prints or returns a value
// except inside the resolved document.
//
// Node built-ins and the settings table only (which imports nothing), so the command resolves a
// document without opening the database.
import path from "node:path";
import { gatewaySettingField } from "../config/gateway-settings.ts";

export const SECRET_FILE_LIMIT = 256 * 1024;
/** The license fields that hold a credential (the same two ./gateway-setup.ts withholds). */
const LICENSE_SECRETS: readonly string[] = Object.freeze(["apiKey", "serviceAccount"]);

export interface SecretSources {
  env: Readonly<Record<string, string | undefined>>;
  /** Reads a referenced file as text; throws when it cannot. */
  readFile: (file: string) => string;
  /** The directory a relative `fromFile` is read from: the document's own. */
  baseDir: string;
}

export interface ResolvedSetup {
  ok: true;
  document: unknown;
  /** Where the document itself holds a secret: "settings.slackBotToken", "engineLicenses \"Main\" apiKey". */
  literals: string[];
  /** The references that were filled in, by where and from what — never a value. */
  resolved: string[];
}
export interface UnresolvedSetup { ok: false; error: string }

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

type Reference = { kind: "env"; name: string } | { kind: "file"; file: string };

/** A reference: an object with exactly one of the two keys, holding text. Anything else is a value. */
export function secretReferenceOf(value: unknown): Reference | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 1) return null;
  if (keys[0] === "fromEnv" && typeof value.fromEnv === "string") return { kind: "env", name: value.fromEnv };
  if (keys[0] === "fromFile" && typeof value.fromFile === "string") return { kind: "file", file: value.fromFile };
  return null;
}

function resolveReference(reference: Reference, where: string, sources: SecretSources): { value: string; from: string } | UnresolvedSetup {
  if (reference.kind === "env") {
    if (!ENV_NAME_RE.test(reference.name)) return { ok: false, error: `${where}: "fromEnv" names an environment variable, such as SLACK_BOT_TOKEN.` };
    const value = sources.env[reference.name];
    if (typeof value !== "string" || !value.length) {
      return { ok: false, error: `${where}: the environment variable ${reference.name} is not set. Set it for this command, or pipe a line ${reference.name}=… in with --secrets-stdin.` };
    }
    return { value, from: `the environment variable ${reference.name}` };
  }
  const file = path.isAbsolute(reference.file) ? reference.file : path.resolve(sources.baseDir, reference.file);
  let text = "";
  try { text = sources.readFile(file); } catch (error) {
    return { ok: false, error: `${where}: the file ${file} could not be read (${(error as NodeJS.ErrnoException)?.code || "error"}).` };
  }
  if (Buffer.byteLength(text) > SECRET_FILE_LIMIT) return { ok: false, error: `${where}: the file ${file} is larger than ${SECRET_FILE_LIMIT / 1024} KiB.` };
  const value = text.replace(/\r?\n$/, "");
  if (!value.length) return { ok: false, error: `${where}: the file ${file} is empty.` };
  return { value, from: `the file ${file}` };
}

/**
 * The document with every reference replaced by its value. The document's shape is not judged
 * here (./gateway-setup.ts readSetupDocument does that): a section that is not what it should be
 * passes through untouched and is refused there.
 */
export function resolveSetupSecrets(raw: unknown, sources: SecretSources): ResolvedSetup | UnresolvedSetup {
  if (!isRecord(raw)) return { ok: true, document: raw, literals: [], resolved: [] };
  const literals: string[] = [], resolved: string[] = [];
  const document: Record<string, unknown> = { ...raw };
  if (isRecord(raw.settings)) {
    const settings: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw.settings)) {
      const reference = secretReferenceOf(value);
      const field = gatewaySettingField(key);
      // A key the table does not know is left as written: the document's reading refuses it by name.
      if (reference && !field) { settings[key] = value; continue; }
      // A reference fills in a SECRET only. A plain setting is listed and printed, so a reference
      // there would copy an environment variable or a file into a value everyone can read.
      if (reference && !field?.secret) {
        return { ok: false, error: `settings.${key}: "fromEnv" and "fromFile" fill in a secret only, and \`${key}\` is not one. Write its value in the document.` };
      }
      if (reference) {
        const read = resolveReference(reference, `settings.${key}`, sources);
        if ("ok" in read) return read;
        settings[key] = read.value;
        resolved.push(`settings.${key} from ${read.from}`);
        continue;
      }
      if (typeof value === "string" && value.length && gatewaySettingField(key)?.secret) literals.push(`settings.${key}`);
      settings[key] = value;
    }
    document.settings = settings;
  }
  if (Array.isArray(raw.engineLicenses)) {
    const licenses: unknown[] = [];
    for (const entry of raw.engineLicenses) {
      if (!isRecord(entry)) { licenses.push(entry); continue; }
      const name = typeof entry.label === "string" && entry.label.trim() ? `"${entry.label.trim()}"` : "(unnamed)";
      const license: Record<string, unknown> = {};
      for (const [field, value] of Object.entries(entry)) {
        const reference = secretReferenceOf(value);
        if (reference && !LICENSE_SECRETS.includes(field)) {
          return { ok: false, error: `engineLicenses ${name} ${field}: "fromEnv" and "fromFile" fill in a license's ${LICENSE_SECRETS.join(" or ")} only. Write this value in the document.` };
        }
        if (reference) {
          const read = resolveReference(reference, `engineLicenses ${name} ${field}`, sources);
          if ("ok" in read) return read;
          license[field] = read.value;
          resolved.push(`engineLicenses ${name} ${field} from ${read.from}`);
          continue;
        }
        if (LICENSE_SECRETS.includes(field) && typeof value === "string" && value.length) literals.push(`engineLicenses ${name} ${field}`);
        license[field] = value;
      }
      licenses.push(license);
    }
    document.engineLicenses = licenses;
  }
  return { ok: true, document, literals, resolved };
}

/**
 * NAME=value lines piped to the command (`--secrets-stdin`), as the variables references read.
 * Blank lines and lines that start with # are skipped; a value may be quoted, as in a .env file.
 * A line that is not NAME=value is refused by its number, never echoed.
 */
export function readSecretLines(text: string): { ok: true; env: Record<string, string> } | UnresolvedSetup {
  const env: Record<string, string> = {};
  const lines = String(text).split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const at = line.indexOf("=");
    const name = at > 0 ? line.slice(0, at).trim().replace(/^export\s+/, "") : "";
    if (!ENV_NAME_RE.test(name)) return { ok: false, error: `Line ${index + 1} of the piped secrets is not NAME=value.` };
    let value = line.slice(at + 1);
    const quoted = /^\s*(["'])(.*)\1\s*$/.exec(value);
    if (quoted) value = quoted[2];
    env[name] = value;
  }
  return { ok: true, env };
}
