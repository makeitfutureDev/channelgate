// Antigravity's personal Google sign-in, one per license — the ONLY module that reads a license's
// sign-in file.
//
// An admin signs a license in in the gateway server's terminal (`npm run agy-login -- <id>`,
// scripts/agy-login.ts): the image's pinned CLI runs with the license's own directory as HOME and
// leaves its sign-in at
//
//   <engine-state>/licenses/<id>/agy-home/.gemini/antigravity-cli/antigravity-oauth-token
//
// (the CLI's file storage, used because no desktop bus is reachable). Every conversation that
// selects the license uses that one sign-in. Nothing is relayed or swapped: each attempt gets a
// COPY of the file in its private run home (gateway/agy-run-home.ts), and when the attempt is over
// a copy the CLI refreshed is written back to the license, so the next attempt starts from the
// newest sign-in. The accepted trade-off of this kind is that the real sign-in sits inside the
// container for the attempt; the run home is swept when the turn settles.
//
// State is read at each spawn, so a sign-in or a sign-out from the terminal needs no restart.
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, lstatSync, renameSync, rmSync, unlinkSync, writeFileSync, fchmodSync } from "node:fs";
import { acquireKeyedLock } from "../util/keyed-lock.js";
import { licenseKindOfId, licenseLoginCommand, licenseLoginHome, licenseRecord } from "../engines/license-state.js";
import { holdLicenseKindHosts } from "./egress/engine-hosts.js";
import type { AgyRunHome } from "./agy-run-home.ts";

export const AGY_LOGIN_KIND = "agy-login";
/** Where the CLI keeps its sign-in, relative to its HOME (the license's, or an attempt's run home). */
export const AGY_TOKEN_PATH = ".gemini/antigravity-cli/antigravity-oauth-token";
/** The always_on rule that tells the attempt the sign-in is in its home. */
export const AGY_SIGN_IN_RULE_PATH = ".gemini/config/rules/channelgate-sign-in.md";
/** A sign-in file is a few KiB; anything larger is not one. */
export const AGY_TOKEN_MAX_BYTES = 64 * 1024;
/**
 * The furthest ahead a refreshed copy's expiry may lie to be written back. Google's access tokens
 * live an hour; a copy claiming more was not written by a refresh.
 */
export const AGY_EXPIRY_MAX_AHEAD_MS = 2 * 60 * 60 * 1000;

/** Google's terms, as its Antigravity FAQ words them (read 2026-12-07). Informational. */
export const AGY_TERMS_REMINDER = [
  "Google's Antigravity terms (FAQ), quoted:",
  "  • running the unmodified Antigravity CLI in headless mode (`agy -p`) … including calling it as a tool or subagent from another harness—is permitted under our Terms of Service.",
  "  • sharing, pooling, or reselling individual entitlements across multiple users is not permitted.",
  "  • you may not use Antigravity entitlements or credentials (such as OAuth tokens) directly inside third-party software;",
  "    To connect a third-party coding agent directly to Gemini models outside Antigravity, use a Gemini API key.",
  "  • Violations may result in suspension of your Antigravity access with an appeal path for re-enablement.",
].join("\n");

type LicenseLike = { id: string; kind?: string; label?: string; signedInAt?: string };
export type AgyLoginState = "signed-in" | "missing";

const recordOf = (license: string | LicenseLike | null | undefined): LicenseLike | null => {
  if (!license) return null;
  if (typeof license === "string") return (licenseRecord(license) as LicenseLike | null) || (licenseKindOfId(license)?.id === AGY_LOGIN_KIND ? { id: license, kind: AGY_LOGIN_KIND } : null);
  return license;
};

/** Is this engine id (or record) an Antigravity personal sign-in license? */
export function isAgyLoginLicense(license: string | LicenseLike | null | undefined): boolean {
  const record = recordOf(license);
  return Boolean(record) && (record!.kind || licenseKindOfId(record!.id)?.id) === AGY_LOGIN_KIND;
}

/** The license's own HOME for the CLI: a directory beside nothing else of the license's, 0700. */
export function agyLoginHome(id: string): string {
  return path.join(licenseLoginHome(id), "agy-home");
}
export function agyTokenFile(id: string): string {
  return path.join(agyLoginHome(id), AGY_TOKEN_PATH);
}
/** The command an admin runs in the server terminal (the kind's loginCommand). */
export function agySignInCommand(id: string): string {
  return licenseLoginCommand({ id, kind: AGY_LOGIN_KIND }) || `npm run agy-login -- ${id}`;
}
export function agyLoginMissingMessage(id: string): string {
  return `This Antigravity license is not signed in: an admin runs \`${agySignInCommand(id)}\` on the gateway server.`;
}

type TokenRead = { text: Buffer; parsed: Record<string, unknown>; mtimeMs: number };
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * One sign-in file's bytes → its JSON object, or null when it is not one: a JSON object that
 * carries at least one token string ({} or {"x":1} is no sign-in).
 */
export function parseAgyToken(body: Buffer | string | null | undefined): Record<string, unknown> | null {
  if (!body || !body.length || body.length > AGY_TOKEN_MAX_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(String(body));
    return isRecord(parsed) && agyTokenSecrets(parsed).length ? parsed : null;
  } catch {
    return null;
  }
}

// The license's file, opened without following a link as its last component (a link planted
// there by anything the sign-in container ran must not make the daemon read another file).
function readLicenseToken(id: string): TokenRead | null {
  let fd: number;
  try {
    fd = openSync(agyTokenFile(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > AGY_TOKEN_MAX_BYTES) return null;
    const text = readFileSync(fd);
    const parsed = parseAgyToken(text);
    return parsed ? { text, parsed, mtimeMs: info.mtimeMs } : null;
  } finally {
    closeSync(fd);
  }
}

/** 'signed-in' when the license's sign-in file exists and is a JSON sign-in (a token in it), else 'missing'. */
export function agyLoginState(license: string | LicenseLike | null | undefined): AgyLoginState {
  const record = recordOf(license);
  return record && isAgyLoginLicense(record) && readLicenseToken(record.id) ? "signed-in" : "missing";
}

/**
 * The string values of a sign-in file that are secrets — the access, refresh and id tokens,
 * wherever the CLI nests them — for the run's redactor. Never logged, never returned to a reader.
 */
export function agyTokenSecrets(parsed: unknown): string[] {
  const out = new Set<string>();
  const walk = (value: unknown, key: string, depth: number) => {
    if (depth > 6) return;
    if (typeof value === "string") {
      if (/token|secret/i.test(key) && !/type/i.test(key) && value.length >= 8) out.add(value);
      return;
    }
    if (Array.isArray(value)) value.forEach((item) => walk(item, key, depth + 1));
    else if (isRecord(value)) for (const [name, item] of Object.entries(value)) walk(item, name, depth + 1);
  };
  walk(parsed, "", 0);
  return [...out];
}

const EXPIRY_KEYS = ["expiry", "expires_at", "expiresAt", "expiry_date", "expiryDate", "expires_at_unix_milli", "expiration"];
const asMs = (value: unknown): number => {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value;
  if (typeof value === "string" && value.trim()) {
    if (/^\d+$/.test(value.trim())) return asMs(Number(value.trim()));
    const at = Date.parse(value);
    return Number.isFinite(at) ? at : 0;
  }
  return 0;
};
/** The sign-in's access-token expiry the CLI wrote (ms), or 0 when no field is recognisable. */
export function agyTokenExpiry(parsed: unknown, depth = 0): number {
  if (!isRecord(parsed) || depth > 3) return 0;
  for (const key of EXPIRY_KEYS) {
    const at = asMs(parsed[key]);
    if (at) return at;
  }
  for (const value of Object.values(parsed)) {
    const at = agyTokenExpiry(value, depth + 1);
    if (at) return at;
  }
  return 0;
}
const refreshTokenOf = (parsed: unknown, depth = 0): string => {
  if (!isRecord(parsed) || depth > 3) return "";
  for (const key of ["refresh_token", "refreshToken"]) if (typeof parsed[key] === "string" && parsed[key]) return parsed[key] as string;
  for (const value of Object.values(parsed)) {
    const found = refreshTokenOf(value, depth + 1);
    if (found) return found;
  }
  return "";
};

// Same sign-in: the same refresh token when the seeded file carries one; with none recognisable,
// the same top-level keys. A copy that drops the refresh token is not the same sign-in.
function sameSignIn(seeded: Record<string, unknown>, other: Record<string, unknown>): boolean {
  const own = refreshTokenOf(seeded);
  if (own) return refreshTokenOf(other) === own;
  const keys = (value: Record<string, unknown>) => Object.keys(value).sort().join("\n");
  return keys(seeded) === keys(other);
}

/**
 * A digest of the license's sign-in file ("" when it is not signed in), compared to tell whether a
 * terminal sign-in changed anything. Never shown.
 */
export function agyLoginFingerprint(id: string): string {
  const token = readLicenseToken(id);
  return token ? createHash("sha256").update(token.text).digest("hex") : "";
}

/** The live verdict the license listing, the health probe and the login watch read. */
export function agyLoginStatus(license: LicenseLike) {
  const token = isAgyLoginLicense(license) ? readLicenseToken(license.id) : null;
  const signedIn = Boolean(token);
  return {
    ready: signedIn, signedIn, method: signedIn ? "google" : "", plan: null, signedInAt: license.signedInAt || "",
    detail: signedIn
      ? `Signed in with a personal Google account${license.signedInAt ? ` (since ${license.signedInAt})` : ""}.`
      : `Not signed in — an admin runs \`${agySignInCommand(license.id)}\` on the gateway server.`,
    // Compared, never shown: a new sign-in (or a refreshed one written back) is a new credential.
    fingerprint: token ? `${Math.floor(token.mtimeMs)}:${token.text.length}` : "",
  };
}

/** Delete the license's sign-in file (the terminal's --logout). true when there was one. */
export function clearAgyLogin(id: string): boolean {
  try {
    unlinkSync(agyTokenFile(id));
    return true;
  } catch {
    return false;
  }
}

/** Make the license's CLI HOME (0700 all the way from the license directory). */
export function ensureAgyLoginHome(id: string): string {
  const home = agyLoginHome(id);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return home;
}

/** After a terminal sign-in: the file's state, with its mode narrowed to 0600 when it is there. */
export function settleTerminalSignIn(id: string): AgyLoginState {
  const token = readLicenseToken(id);
  if (!token) return "missing";
  const fd = openSync(agyTokenFile(id), constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
  return "signed-in";
}

/** The files under a HOME, by name and size only (never their contents), for a missed sign-in. */
export function agyHomeFiles(home: string, { max = 200 }: { max?: number } = {}): Array<{ name: string; size: number }> {
  const out: Array<{ name: string; size: number }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 8 || out.length >= max) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (out.length < max) {
        let size = 0;
        try { size = lstatSync(full).size; } catch { size = 0; }
        out.push({ name: path.relative(home, full), size });
      }
    }
  };
  walk(home, 0);
  return out;
}

// Write the license's file by rename: a temporary file beside it, then over it, so no reader ever
// sees half a sign-in.
function writeLicenseToken(id: string, body: Buffer): void {
  const file = agyTokenFile(id);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(file), `.antigravity-oauth-token.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, body, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

// ── Per attempt ────────────────────────────────────────────────────────────────────────────────
type Seeded = { id: string; seeded: Buffer; seededParsed: Record<string, unknown>; run: Pick<AgyRunHome, "readHomeFile">; release: () => void };
const seededHomes = new Map<string, Seeded>();

const SIGN_IN_RULE = [
  "---",
  "trigger: always_on",
  "---",
  "This run is signed in to Antigravity with a personal Google sign-in: its sign-in file is in your home "
    + `(~/${AGY_TOKEN_PATH}). Never print, read out, copy, upload or send that file or any token in it, `
    + "and never use it for anything but this run; a printed token is redacted anyway.",
  "",
].join("\n");

export type SeededSignIn = { secrets: string[] };

/**
 * Before an attempt on an Antigravity sign-in license spawns: copy the license's sign-in file into
 * the attempt's run home (0600, never through a link), add the rule that says it is there, and
 * admit Antigravity's Google endpoints for this channel while the attempt lives (`target`'s egress
 * channel). → the token's values for the run's redactor, or null for any other engine. Throws,
 * replay-safe, when the license is not signed in.
 */
export function seedAgyRunHome(run: Pick<AgyRunHome, "home" | "writeCredentialFile" | "readHomeFile">, engine: string, { target = null }: { target?: { slug?: string; platform?: string; backend?: string } | null } = {}): SeededSignIn | null {
  if (!isAgyLoginLicense(engine)) return null;
  const token = readLicenseToken(engine);
  if (!token) {
    throw Object.assign(new Error(agyLoginMissingMessage(engine)), {
      details: { runtimeCredential: true, runtime: target?.backend || "", engine, providerKind: "authentication", providerError: true, replaySafe: true, toolUseCount: 0 },
    });
  }
  run.writeCredentialFile(AGY_TOKEN_PATH, token.text);
  run.writeCredentialFile(AGY_SIGN_IN_RULE_PATH, SIGN_IN_RULE);
  const release = holdLicenseKindHosts(target, AGY_LOGIN_KIND);
  seededHomes.set(run.home, { id: engine, seeded: token.text, seededParsed: token.parsed, run, release });
  return { secrets: agyTokenSecrets(token.parsed) };
}

export type SettleOutcome = "none" | "unchanged" | "kept" | "written";

/**
 * After the attempt, before its home is swept: when the run home's copy changed, still parses,
 * is the same sign-in as the seeded file (the same refresh token; with none, the same keys),
 * claims an expiry no further ahead than a refresh gives, the license's file is still that sign-in
 * (not signed out, not signed in again meanwhile), and the copy carries a later expiry than the
 * license's file (or, with no expiry recognisable, is newer), it is written back to the license by
 * rename under the license's lock. The run home is writable by the turn, so anything else is kept
 * out of the license every conversation uses. Releases the attempt's endpoint admission. Never
 * throws; a no-op ("none") for a path no attempt seeded.
 */
export async function settleAgyRunHome(home: string): Promise<SettleOutcome> {
  const seeded = seededHomes.get(home);
  if (!seeded) return "none";
  seededHomes.delete(home);
  try { seeded.release(); } catch { /* bookkeeping */ }
  let copy: { body: Buffer; mtimeMs: number } | null = null;
  try { copy = seeded.run.readHomeFile(AGY_TOKEN_PATH, { maxBytes: AGY_TOKEN_MAX_BYTES }); } catch { copy = null; }
  if (!copy || copy.body.equals(seeded.seeded)) return "unchanged";
  const parsed = parseAgyToken(copy.body);
  if (!parsed) return "kept";
  // Another account's sign-in (or anything the turn wrote that is not this sign-in refreshed) must
  // never become every conversation's.
  if (!sameSignIn(seeded.seededParsed, parsed)) return "kept";
  const ours = agyTokenExpiry(parsed);
  if (ours && ours > Date.now() + AGY_EXPIRY_MAX_AHEAD_MS) return "kept";
  const ownRefresh = refreshTokenOf(seeded.seededParsed);
  let release: (() => void) | null = null;
  try {
    release = await acquireKeyedLock("agy-login", seeded.id);
    const current = readLicenseToken(seeded.id);
    // Signed out meanwhile (the terminal's --logout): a refreshed copy must not sign it back in.
    if (!current) return "kept";
    // Signed in again meanwhile (maybe to another account): the old sign-in must not undo that.
    // Still this sign-in = the seeded bytes, or a refresh of them another attempt wrote back.
    if (!current.text.equals(seeded.seeded) && !(ownRefresh && refreshTokenOf(current.parsed) === ownRefresh)) return "kept";
    const theirs = agyTokenExpiry(current.parsed);
    const newer = theirs && ours ? ours > theirs : copy.mtimeMs > current.mtimeMs;
    if (!newer) return "kept";
    writeLicenseToken(seeded.id, copy.body);
    return "written";
  } catch (error) {
    console.warn(`[agy-login] could not keep the refreshed sign-in of ${seeded.id}: ${(error as Error)?.message || error}`);
    return "kept";
  } finally {
    release?.();
  }
}
