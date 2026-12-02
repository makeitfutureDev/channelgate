// Hex-shaped placeholders: a placeholder for a CLI that only accepts a fixed hexadecimal token.
//
// Why: the Supabase CLI validates SUPABASE_ACCESS_TOKEN locally against
// `^sbp_(oauth_|v0_)?[a-f0-9]{40}$` (supabase/cli v2.122.1, apps/cli-go/internal/utils/
// access_token.go and its TypeScript twin apps/cli/src/auth/access-token.ts) and refuses anything
// else with "Invalid access token format" before it sends a request. A core placeholder
// (`cgph_…`, placeholders.js) cannot live inside 40 hex digits, so the literal-prefix wrapper the
// Claude relay uses (`sk-ant-oat01-cgph_…`) does not work here.
//
// Format: `sbp_` + 40 lowercase hex digits = HEX_MARKER (7 digits) + one scope digit + 32 random
// digits (128 bits). Those 40 digits ARE the 20 bytes a core placeholder's 32 base32 characters
// encode, so the mapping is a bijection: the hex token names exactly one core, and the core is still
// what a grant row is keyed by. Only a core minted for the shape (its bytes start with the marker
// and its own scope digit) has a hex form; `hexShapeable` says which.
//
// Detection: the marker after `sbp_` is what tells a placeholder from a real Supabase token. A
// real token starts with these 32 bits by chance once in about four billion tokens; such a token is
// then treated as an unknown placeholder and never swapped, which fails safe (the request goes out
// as sent, no value is substituted).

export const HEX_MARKER = "c9f0c9f";
const SCOPE_DIGITS: Readonly<Record<string, string>> = Object.freeze({ o: "1", c: "2", p: "3", r: "4" });
const DIGIT_SCOPES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(Object.entries(SCOPE_DIGITS).map(([letter, digit]) => [digit, letter])),
);
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

// The token prefix of each hex shape. One today: the Supabase personal access token.
export const HEX_SHAPES: Readonly<Record<string, string>> = Object.freeze({ supabase: "sbp_" });

// The hex body (marker + scope digit + 32 random digits) as a regex source, without anchors.
export const HEX_BODY_SOURCE = `${HEX_MARKER}[1-4][0-9a-f]{32}`;
// The text every hex-shaped placeholder contains: a cheap pre-check before running a regex.
export const HEX_MARKER_TEXT = `${HEX_SHAPES.supabase}${HEX_MARKER}`;

const CORE_RE = /^cgph_([ocpr])([a-z2-7]{32})$/;
const HEX_BODY_RE = new RegExp(`^${HEX_BODY_SOURCE}$`);

function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

// 32 base32 characters → exactly 20 bytes (160 bits, no padding), or null.
function base32Decode20(text: string): Buffer | null {
  if (text.length !== 32) return null;
  const out = Buffer.alloc(20);
  let bits = 0;
  let value = 0;
  let i = 0;
  for (const ch of text) {
    const n = BASE32.indexOf(ch);
    if (n < 0) return null;
    value = ((value << 5) | n) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out[i++] = (value >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
  }
  return i === 20 ? out : null;
}

// The core placeholder a 40-digit hex body names, or null when it is not a placeholder body.
export function coreFromHex(hex: string): string | null {
  const text = String(hex ?? "");
  if (!HEX_BODY_RE.test(text)) return null;
  const letter = DIGIT_SCOPES[text[HEX_MARKER.length]];
  if (!letter) return null;
  return `cgph_${letter}${base32Encode(Buffer.from(text, "hex"))}`;
}

// The 40-digit hex body of a core placeholder, or null when that core was not minted for a hex
// shape (its bytes do not start with the marker and its own scope digit).
export function hexFromCore(core: string): string | null {
  const m = CORE_RE.exec(String(core ?? ""));
  if (!m) return null;
  const bytes = base32Decode20(m[2]);
  if (!bytes) return null;
  const hex = bytes.toString("hex");
  return hex.startsWith(`${HEX_MARKER}${SCOPE_DIGITS[m[1]]}`) && HEX_BODY_RE.test(hex) ? hex : null;
}

export function hexShapeable(core: string): boolean {
  return hexFromCore(core) !== null;
}

// A NEW core placeholder that has a hex form: the marker, the scope's digit, then 128 random bits.
// `letter` is the core's scope letter (o, c, p or r); `random` is 16 bytes (tests pin it).
export function mintHexCore(letter: string, random: Uint8Array): string {
  const digit = SCOPE_DIGITS[letter];
  if (!digit) throw new Error(`unknown placeholder scope letter: ${letter}`);
  if (!(random instanceof Uint8Array) || random.length !== 16) throw new Error("a hex placeholder needs 16 random bytes");
  const core = coreFromHex(`${HEX_MARKER}${digit}${Buffer.from(random).toString("hex")}`);
  if (!core) throw new Error("hex placeholder encoding failed");
  return core;
}
