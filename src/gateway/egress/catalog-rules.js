// Which environment secrets the egress proxy protects, and where each may be swapped.
//
// Why: a placeholder is only useful where the proxy knows to swap it. For the credentials the
// image's CLIs use, the gateway KNOWS the destinations (a GitHub token goes to api.github.com in
// an Authorization header), so those rules ship here; anything else is protected only when its
// owner declares "used on hosts" on the stored entry (config/channel-env.js validates it). A name
// with no rule is decided by its KIND (secretExposure below): a web-API-looking secret is HIDDEN —
// the container gets a placeholder, and the first time it is sent to a new server an admin approves
// that server once (an "approval" rule whose hosts are the entry's approvedHosts) — while one that
// is used outside HTTP (a mail or database password, a connection string, a signing key) stays
// READABLE: injected raw and flagged unprotected, or withheld under egressSecretsStrict.
//
// A rule is { hosts, headers, format } in the core's grant vocabulary (rules.js): hosts are exact
// names or one-level `*.suffix` wildcards, headers are lowercase names, format is one position or a
// list (bearer = `<scheme> <token>`, raw = the whole value, basic-password / basic-user = one half
// of `Basic base64(user:password)`).
//
// PURE: no database or network I/O, so the config layer can derive "protected: yes/no" for a
// listing without importing the proxy or the database.
import { isIP } from "node:net";
import { classifyAddress } from "../../web/ip-policy.js";
import { normalizeHost } from "./rules.js";
import { CLI_INTEGRATIONS } from "../../config/cli-catalog.js";
import { PERPLEXITY_HOST, PERPLEXITY_RELAY_SECRET_NAME, PERPLEXITY_SESSION_COOKIE } from "../perplexity-research-contract.js";
import { BEDROCK_ENGINE_ID, resolveBedrockProvider } from "../../engines/bedrock.js";
import { LICENSE_KINDS, licenseHosts, licenseOfRelaySecret, licenseRecord } from "../../engines/license-state.js";

export const SWAP_FORMATS = Object.freeze(["bearer", "raw", "basic-password", "basic-user"]);
export const DEFAULT_RULE_HEADERS = Object.freeze(["authorization"]);
export const DEFAULT_RULE_FORMAT = Object.freeze(["bearer", "raw"]);
export const MAX_RULE_HOSTS = 16;
export const MAX_RULE_HEADERS = 8;

const DNS_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const HEADER_NAME = /^[a-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
// Headers a rule may never name: the proxy's own routing and hop-by-hop fields.
const FORBIDDEN_HEADERS = new Set(["host", "connection", "proxy-authorization", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "keep-alive", "content-length"]);

// The relayed Claude login (scope `relay`): the placeholder in CLAUDE_CODE_OAUTH_TOKEN is swapped
// only in the Authorization header on the Anthropic API.
export const RELAY_SECRET_NAME = "CLAUDE_CODE_OAUTH_TOKEN";
export const CLAUDE_EXTRA_RELAY_SECRET_NAME = "CLAUDE_EXTRA_OAUTH_TOKEN";
export const RELAY_RULE = Object.freeze({ hosts: Object.freeze(["api.anthropic.com"]), headers: Object.freeze(["authorization"]), format: Object.freeze(["bearer"]) });
export const CLAUDE_API_RELAY_NAMES = Object.freeze(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);
const CLAUDE_API_RELAY_RULE = Object.freeze({ hosts: Object.freeze(["api.anthropic.com"]), headers: Object.freeze(["authorization", "x-api-key"]), format: Object.freeze(["bearer", "raw"]) });
// The relayed Codex login (scope `relay`, the twin): the container's auth.json holds a JWT-SHAPED
// placeholder (placeholders.js) — the CLI parses its access token as a JWT — and the proxy replaces
// that WHOLE token with the live access token in the Authorization header on the OpenAI/ChatGPT
// endpoints Codex authenticates to. `jwt` is the only format it accepts: a bare `cgph_` there is
// never swapped. Kept in step with ENGINE_HOSTS.codex (engine-hosts.js).
export const CODEX_RELAY_SECRET_NAME = "CODEX_ACCESS_TOKEN";
export const CODEX_CHANNEL_RELAY_SECRET_NAME = "CODEX_CHANNEL_ACCESS_TOKEN";
export const CODEX_CHANNEL_API_RELAY_SECRET_NAME = "CODEX_CHANNEL_API_RELAY_KEY";
export const CODEX_EU_RELAY_SECRET_NAME = "CODEX_EU_ACCESS_TOKEN";
export const CODEX_RELAY_RULE = Object.freeze({ hosts: Object.freeze(["api.openai.com", "chatgpt.com", "auth.openai.com"]), headers: Object.freeze(["authorization"]), format: Object.freeze(["jwt"]) });
export const CODEX_API_RELAY_SECRET_NAME = "CODEX_API_RELAY_KEY";
export const CODEX_API_RELAY_RULE = Object.freeze({ hosts: Object.freeze(["api.openai.com"]), headers: Object.freeze(["authorization"]), format: Object.freeze(["bearer"]) });
const PERPLEXITY_RELAY_RULE = Object.freeze({ hosts: Object.freeze([PERPLEXITY_HOST]), headers: Object.freeze(["cookie"]), format: Object.freeze(["cookie"]), cookies: Object.freeze([PERPLEXITY_SESSION_COOKIE]) });
const RELAY_RULES = Object.freeze({ [RELAY_SECRET_NAME]: RELAY_RULE, [CODEX_RELAY_SECRET_NAME]: CODEX_RELAY_RULE, [CODEX_EU_RELAY_SECRET_NAME]: CODEX_RELAY_RULE, [CODEX_CHANNEL_RELAY_SECRET_NAME]: CODEX_RELAY_RULE, [CODEX_CHANNEL_API_RELAY_SECRET_NAME]: CODEX_API_RELAY_RULE, [CODEX_API_RELAY_SECRET_NAME]: CODEX_API_RELAY_RULE, [PERPLEXITY_RELAY_SECRET_NAME]: PERPLEXITY_RELAY_RULE, ...Object.fromEntries(CLAUDE_API_RELAY_NAMES.map((name) => [name, CLAUDE_API_RELAY_RULE])) });

// WHICH LICENSE (engine id) a relay's login or key is, so the swap gate can ask the conversation's
// approved harnesses about it (grants.js `relayApprovedIn`). An admin-added license's relay names
// carry its id (engines/license-state.js `licenseOfRelaySecret`); the gateway's own logins are the
// built-in licenses below — the sign-in and the API-key form of one license alike. "" for a relay
// that is no engine login (the Perplexity research session) — the approved list does not govern it.
// Built on first use: engines/bedrock.js is part of an import cycle through this module.
let builtinRelayLicenses = null;
const builtinRelayLicenseTable = () => (builtinRelayLicenses ??= Object.freeze({
  [RELAY_SECRET_NAME]: "claude",
  ...Object.fromEntries(CLAUDE_API_RELAY_NAMES.map((name) => [name, "claude"])),
  [CODEX_RELAY_SECRET_NAME]: "codex",
  [CODEX_API_RELAY_SECRET_NAME]: "codex",
  [CODEX_CHANNEL_RELAY_SECRET_NAME]: "codex-channel",
  [CODEX_CHANNEL_API_RELAY_SECRET_NAME]: "codex-channel",
  [CODEX_EU_RELAY_SECRET_NAME]: "codex-eu",
  [CLAUDE_EXTRA_RELAY_SECRET_NAME]: BEDROCK_ENGINE_ID,
  AWS_BEARER_TOKEN_BEDROCK: BEDROCK_ENGINE_ID,
}));
export function relayLicenseOf(secretName) {
  const name = String(secretName || "");
  const license = licenseOfRelaySecret(name);
  if (license) return license.id;
  const table = builtinRelayLicenseTable();
  return Object.hasOwn(table, name) ? table[name] : "";
}

// The swap rule of a relay grant, by its secret name, or null for a name no relay uses.
export function relayRuleFor(secretName) {
  if (secretName === "AWS_BEARER_TOKEN_BEDROCK") {
    const provider = resolveBedrockProvider();
    return { hosts: provider.configured ? [new URL(provider.endpoint).hostname] : [], headers: ["authorization"], format: ["bearer"] };
  }
  if (secretName === CLAUDE_EXTRA_RELAY_SECRET_NAME) return RELAY_RULE;
  // An admin-added license (engines/license-state.js): the relay name carries the license id, so
  // each license's placeholder swaps for ITS credential on ITS hosts only. A license that no
  // longer exists has no rule, which is what revokes the placeholders minted for it.
  const license = licenseOfRelaySecret(secretName);
  if (license) {
    const record = licenseRecord(license.id);
    if (!record) return null;
    if (license.kind === "codex-login") return CODEX_RELAY_RULE;
    if (license.kind === "claude-login") return RELAY_RULE;
    // A provider license: its credential on the hosts its own endpoint resolves to, in the
    // headers its kind sends a key in (`api-key` is Azure's and not a default swap header).
    return { hosts: licenseHosts(record), headers: [...LICENSE_KINDS[record.kind].relayHeaders], format: ["bearer", "raw"] };
  }
  return Object.hasOwn(RELAY_RULES, secretName) ? RELAY_RULES[secretName] : null;
}

// `shape` (optional): the token shape the consuming CLI insists on (placeholders.js), so the
// container's placeholder for this name is minted and handed out in that shape.
function freezeRule(id, { names, hosts, headers, format, shape }) {
  return Object.freeze({
    id,
    names: Object.freeze([...names]),
    hosts: Object.freeze([...hosts]),
    headers: Object.freeze([...headers]),
    format: Object.freeze(Array.isArray(format) ? [...format] : [format]),
    ...(shape ? { shape: String(shape) } : {}),
  });
}

// Built-in rules, first match wins. GitHub first: a PAT is used by `gh` (Authorization: token/Bearer)
// and by git over HTTPS (Basic with the token as the password half). The names are credential
// names only — GH_REPO, GH_HOST and GITHUB_REPOSITORY are configuration, and a placeholder there
// would be sent where nothing swaps it.
const GITHUB_RULE = freezeRule("github", {
  names: ["GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", /^GITHUB_PAT/, /^(GITHUB|GH)_[A-Z0-9_]*(TOKEN|PAT)$/],
  hosts: ["api.github.com", "github.com", "uploads.github.com", "*.githubusercontent.com"],
  headers: ["authorization"],
  format: ["bearer", "raw", "basic-password"],
});
const COMPOSIO_RULE = freezeRule("composio", {
  names: ["COMPOSIO_API_KEY"],
  hosts: ["backend.composio.dev", "*.composio.dev"],
  headers: ["x-api-key"],
  format: ["raw"],
});

export const SECRET_NAME_RULES = Object.freeze([
  GITHUB_RULE,
  ...Object.entries(CLI_INTEGRATIONS).filter(([, entry]) => entry.swap).map(([id, entry]) => freezeRule(id, entry.swap)),
  COMPOSIO_RULE,
]);

function nameMatches(pattern, name) {
  return pattern instanceof RegExp ? pattern.test(name) : pattern === name;
}

export function catalogRuleFor(name) {
  const key = String(name || "");
  return SECRET_NAME_RULES.find((rule) => rule.names.some((pattern) => nameMatches(pattern, key))) || null;
}

// ── Validation of an entry's own rule fields (written through channel-env.js) ────────────────

export function normalizeRuleHost(value) {
  return String(value ?? "").trim().toLowerCase().replace(/\.$/, "");
}

// A DNS name or a one-level `*.suffix` wildcard over one. IP literals are refused: the proxy's
// SSRF policy would refuse most of them anyway, and a secret "for 1.2.3.4" is not a declaration a
// human can audit.
export function isValidRuleHost(value) {
  const host = normalizeRuleHost(value);
  if (!host || host.length > 253) return false;
  const name = host.startsWith("*.") ? host.slice(2) : host;
  const labels = name.split(".");
  if (labels.length < 2) return false;
  if (!labels.every((label) => DNS_LABEL.test(label))) return false;
  return !/^\d+$/.test(labels[labels.length - 1]);
}

export function isValidRuleHeader(value) {
  const header = String(value ?? "").trim().toLowerCase();
  // `*` and `~…` are legal header-name characters but not declarations: a wildcard would silently
  // widen a rule, and `~credential` is the approval rule's own marker (never a stored header).
  return HEADER_NAME.test(header) && !FORBIDDEN_HEADERS.has(header) && !header.includes("*") && !header.startsWith("~");
}

const listOf = (value) => (Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\s,]+/) : []).map((v) => String(v ?? "").trim()).filter(Boolean);

// Strict (write side): → the canonical { hosts?, headers?, format? } or throws a sentence for a
// human. `undefined` fields stay undefined (the caller keeps what was stored); an empty list or ""
// CLEARS the field.
export function assertValidSwapRuleFields({ hosts, headers, format } = {}) {
  const out = {};
  if (hosts !== undefined && hosts !== null) {
    const list = [...new Set(listOf(hosts).map(normalizeRuleHost))];
    if (list.length > MAX_RULE_HOSTS) throw new Error(`At most ${MAX_RULE_HOSTS} hosts per secret.`);
    const bad = list.find((host) => !isValidRuleHost(host));
    if (bad) throw new Error(`"${bad}" is not a host name — use a DNS name like api.example.com or a wildcard like *.example.com.`);
    out.hosts = list;
  }
  if (headers !== undefined && headers !== null) {
    const list = [...new Set(listOf(headers).map((h) => h.toLowerCase()))];
    if (list.length > MAX_RULE_HEADERS) throw new Error(`At most ${MAX_RULE_HEADERS} headers per secret.`);
    const bad = list.find((header) => !isValidRuleHeader(header));
    if (bad) throw new Error(`"${bad}" is not a header the proxy may swap a secret into.`);
    out.headers = list;
  }
  if (format !== undefined && format !== null) {
    const list = [...new Set(listOf(format).map((f) => f.toLowerCase()))];
    const bad = list.find((f) => !SWAP_FORMATS.includes(f));
    if (bad) throw new Error(`"${bad}" is not a secret format — use one of ${SWAP_FORMATS.join(", ")}.`);
    out.format = list;
  }
  return out;
}

// The channel meta's `egressRawHosts` (admin API or approved worker request): a host alone gets
// the legacy SSH/Postgres ports, while an exact `host:port` entry gets only that TCP port.
// The proxy's policy re-filters tolerantly on read.
// Raw tunnels carry SSH/PostgreSQL/Azure SQL bytes, not credential substitutions. Public IP literals
// are valid here without widening the DNS-only secret-host rule above.
export function isValidRawHost(value) {
  const host = normalizeHost(value);
  return isIP(host) ? !host.includes("%") && classifyAddress(host) === "" : isValidRuleHost(host);
}

export function parseRawDestination(value) {
  const raw = String(value ?? "").trim();
  const scoped = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(raw);
  const host = normalizeHost(scoped ? scoped[1] : raw);
  const port = scoped ? Number(scoped[2]) : null;
  if (!isValidRawHost(host) || (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535 || host.includes("*")))) return null;
  return { host, port, value: port === null ? host : `${isIP(host) === 6 ? `[${host}]` : host}:${port}` };
}

export const MAX_RAW_HOSTS = 16;
export function assertValidEgressRawHosts(value) {
  const inputs = listOf(value);
  const parsed = inputs.map(parseRawDestination);
  const badIndex = parsed.findIndex((entry) => entry === null);
  if (badIndex !== -1) throw new Error(`"${inputs[badIndex]}" is not a raw destination — use a public host or an exact public host:port entry (TCP port 1–65535).`);
  const list = [...new Set(parsed.map((entry) => entry.value))];
  if (list.length > MAX_RAW_HOSTS) throw new Error(`At most ${MAX_RAW_HOSTS} raw hosts per channel.`);
  return list;
}

// Tolerant (read side): the same checks, dropping whatever is malformed instead of throwing.
export function normalizeSwapRuleFields(entry = {}) {
  const out = {};
  const hosts = Array.isArray(entry?.hosts) ? entry.hosts.map(normalizeRuleHost).filter(isValidRuleHost).slice(0, MAX_RULE_HOSTS) : [];
  if (hosts.length) out.hosts = [...new Set(hosts)];
  const headers = Array.isArray(entry?.headers) ? entry.headers.map((h) => String(h ?? "").trim().toLowerCase()).filter(isValidRuleHeader).slice(0, MAX_RULE_HEADERS) : [];
  if (headers.length) out.headers = [...new Set(headers)];
  const formats = (Array.isArray(entry?.format) ? entry.format : entry?.format ? [entry.format] : [])
    .map((f) => String(f ?? "").trim().toLowerCase()).filter((f) => SWAP_FORMATS.includes(f));
  if (formats.length) out.format = [...new Set(formats)];
  return out;
}

// ── Hidden or readable: the kind of a secret with no known destination ──────────────────────

// Secrets used OUTSIDE an HTTP request the proxy can see: a placeholder there would reach the
// program that needs the real value (an SMTP login, a database driver, a request signer) and fail.
// When unsure the rule errs HIDDEN — a wrongly hidden secret fails visibly and one switch makes it
// readable; a wrongly readable one is a raw credential in the container. Matched on name words
// (split on `_`), so MAKE_API_PASSWORD is readable and PASSAGE_TOKEN is not.
export const READABLE_NAME_WORDS = Object.freeze(["PASSWORD", "PASSWD", "PASS", "PWD", "SMTP", "IMAP", "POP3", "SIGNING", "HMAC", "ENCRYPTION", "SSH", "PGP", "GPG"]);
// Database words mark a readable secret only when the name does not END as a web credential:
// REDIS_URL-style connection secrets are readable, UPSTASH_REDIS_REST_TOKEN or TURSO_DB_AUTH_TOKEN
// (HTTP APIs) are hidden.
export const DATABASE_NAME_WORDS = Object.freeze(["DB", "DATABASE", "DSN", "POSTGRES", "POSTGRESQL", "PG", "MYSQL", "MARIADB", "MONGO", "MONGODB", "REDIS", "AMQP", "RABBITMQ"]);
const WEB_CREDENTIAL_LAST_WORDS = new Set(["TOKEN", "KEY", "APIKEY", "PAT", "BEARER"]);
// Name ENDINGS of secrets that sign or encrypt locally (a session/JWT secret, an S3/R2 SigV4 key, an
// Azure storage key, a webhook signature secret). STRIPE_SECRET_KEY, API_SECRET and *_CLIENT_SECRET
// deliberately stay hidden: they travel in HTTP auth headers.
export const READABLE_NAME_ENDINGS = Object.freeze([
  ["WEBHOOK", "SECRET"], ["SIGNING", "SECRET"], ["AUTH", "SECRET"], ["APP", "SECRET"], ["JWT", "SECRET"], ["SESSION", "SECRET"], ["COOKIE", "SECRET"],
  ["SECRET", "ACCESS", "KEY"], ["STORAGE", "KEY"], ["ENCRYPTION", "KEY"],
]);
// Configuration that rides along in a secret store but is not a credential (a repo, an org or
// project id, a region): tools put it in URL paths and command lines where no swap happens, so a
// placeholder would only break them. Matched on the LAST word, so VERCEL_ORG_ID is readable and
// ORG_TOKEN is not.
export const IDENTIFIER_LAST_WORDS = Object.freeze([
  "ID", "IDS", "SID", "REPO", "REPOSITORY", "ORG", "ORGANIZATION", "TEAM", "PROJECT", "REGION", "ZONE", "HOST", "HOSTNAME", "PORT",
  "USER", "USERNAME", "EMAIL", "NAME", "ENV", "ENVIRONMENT", "URL", "URI", "DOMAIN", "BRANCH", "OWNER", "SLUG", "VERSION", "PATH", "BUCKET",
]);
// Whole names: single-word database passwords and well-known local signing/config secrets.
export const READABLE_NAMES = Object.freeze(["PGPASSWORD", "MYSQL_PWD", "NEXTAUTH_SECRET", "AWS_SESSION_TOKEN", "KUBECONFIG", "GOOGLE_APPLICATION_CREDENTIALS"]);
// A value that is a URL — a connection string (postgres://, redis://, smtp://…) or a web address
// with the credential inside it (a Slack webhook URL) — or a file path is readable, whatever its
// name: a program needs the real address or file to work at all.
const URL_VALUE_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const PATH_VALUE_RE = /^(~\/|\/)[^\s]*$/;

export const EXPOSURES = Object.freeze(["hidden", "readable"]);

// → { exposure: "hidden" | "readable", reason } for a secret the catalog and its entry give no
// destination. `readable` chosen explicitly always wins. `hidden` chosen explicitly wins too —
// UNLESS the name or value shows the secret is used outside HTTPS (a mail or database password, a
// connection string, a signing key, configuration): a placeholder could never work there, so it
// stays readable (reason "kind", owner ask 2026-09-27). Declaring the domains it is used on is how
// to hide such a secret anyway — an entry's own hosts win before this is ever asked (rulesFor).
export function secretExposure(secretName, entry = null, value = undefined) {
  const own = String(entry?.exposure || "");
  if (own === "readable") return { exposure: "readable", reason: "set" };
  const auto = autoExposure(secretName, entry, value);
  if (own === "hidden") return auto.exposure === "readable" ? { exposure: "readable", reason: "kind", kind: auto.reason } : { exposure: "hidden", reason: "set" };
  return auto;
}

// The plain-language why for a listing row, from secretExposure's reason (and kind).
export function exposureReasonText({ reason, kind } = {}) {
  const why = { name: "looks like a password, mail, database or signing secret", identifier: "looks like configuration (an id, repo, region, user…)", value: "its value is a URL or a file path" };
  if (reason === "kind") return `kept readable although hidden was chosen: it ${why[kind] || "is used outside HTTPS"} — add the domains it is used on to hide it`;
  if (reason === "set") return "chosen";
  if (why[reason]) return `auto: it ${why[reason]}`;
  return "auto";
}

function autoExposure(secretName, entry = null, value = undefined) {
  const name = String(secretName || "").toUpperCase();
  if (READABLE_NAMES.includes(name)) return { exposure: "readable", reason: "name" };
  const words = name.split("_").filter(Boolean);
  const last = words[words.length - 1] || "";
  if (words.some((word) => READABLE_NAME_WORDS.includes(word))) return { exposure: "readable", reason: "name" };
  if (!WEB_CREDENTIAL_LAST_WORDS.has(last) && words.some((word) => DATABASE_NAME_WORDS.includes(word))) return { exposure: "readable", reason: "name" };
  if (READABLE_NAME_ENDINGS.some((ending) => ending.length <= words.length && ending.every((word, i) => words[words.length - ending.length + i] === word))) return { exposure: "readable", reason: "name" };
  if (IDENTIFIER_LAST_WORDS.includes(last)) return { exposure: "readable", reason: "identifier" };
  const text = (typeof value === "string" ? value : typeof entry?.value === "string" ? entry.value : "").trim();
  if (URL_VALUE_RE.test(text) || PATH_VALUE_RE.test(text)) return { exposure: "readable", reason: "value" };
  return { exposure: "hidden", reason: "default" };
}

// An approval rule accepts its placeholder in any CREDENTIAL-LIKE header or query parameter (a name
// saying auth, token, key, secret, session, signature…, plus the known auth headers), in any of the
// whole-value positions: the gateway does not know how this API authenticates, only that a human
// approved sending this secret to this server. Never in an ordinary field (User-Agent, a search
// term) a server might store and echo back later, unscrubbed. `~credential` is the marker rules.js
// reads; it is only honoured on an approval grant and can never be written as a declared header.
export const CREDENTIAL_FIELD_MARKER = "~credential";
export const APPROVAL_HEADERS = Object.freeze([CREDENTIAL_FIELD_MARKER]);
export const APPROVAL_QUERY = Object.freeze([CREDENTIAL_FIELD_MARKER]);
export const APPROVAL_FORMATS = Object.freeze(["bearer", "raw", "basic-user", "basic-password"]);

// The servers an admin approved for an approval-rule secret (the entry's own approvedHosts).
export function approvedHostsOf(entry = null) {
  const list = Array.isArray(entry?.approvedHosts) ? entry.approvedHosts : [];
  return [...new Set(list.map(normalizeRuleHost).filter((host) => isValidRuleHost(host) && !host.startsWith("*.")))].slice(0, MAX_APPROVED_HOSTS);
}
export const MAX_APPROVED_HOSTS = 32;

// The swap rule for a secret NAME and its stored ENTRY, or null (readable: injected raw). The
// entry's own `hosts` wins outright (with its own headers/format, else the catalog's, else the
// defaults); with no hosts of its own the catalog rule applies, still refined by the entry's
// headers/format. With neither, a HIDDEN secret gets an approval rule (source "approval"): its
// hosts are only the servers an admin approved, and any other server asks (proxy.js). `value` is
// the resolved value when the caller has it (the value's shape can make a secret readable).
// An explicit `exposure: "readable"` on the entry returns null even for a catalog name.
export function rulesFor(secretName, entry = null, { value = undefined } = {}) {
  if (String(entry?.exposure || "") === "readable") return null;
  const own = normalizeSwapRuleFields(entry || {});
  const catalog = catalogRuleFor(secretName);
  if (own.hosts?.length) {
    // "Allowed domains" on a variable the catalog does not know: the gateway cannot know how that
    // API authenticates, so it accepts the placeholder in any credential-like header or query
    // parameter (like an approval rule) — but ONLY on these domains, and never asks about others.
    if (!catalog && !own.headers) {
      return {
        hosts: own.hosts,
        headers: [...APPROVAL_HEADERS],
        query: [...APPROVAL_QUERY],
        format: own.format || [...APPROVAL_FORMATS],
        source: "entry",
        credentialFields: true,
      };
    }
    // The token SHAPE follows the name (it is what the CLI reading this variable accepts), so an
    // entry's own hosts keep the catalog's shape.
    return {
      hosts: own.hosts,
      headers: own.headers || [...(catalog?.headers || DEFAULT_RULE_HEADERS)],
      format: own.format || [...(catalog?.format || DEFAULT_RULE_FORMAT)],
      source: "entry",
      ...(catalog?.shape ? { shape: catalog.shape } : {}),
    };
  }
  if (catalog) {
    return {
      hosts: [...catalog.hosts],
      headers: own.headers || [...catalog.headers],
      format: own.format || [...catalog.format],
      source: `catalog:${catalog.id}`,
      ...(catalog.shape ? { shape: catalog.shape } : {}),
    };
  }
  if (secretExposure(secretName, entry, value).exposure !== "hidden") return null;
  return {
    hosts: approvedHostsOf(entry),
    headers: [...APPROVAL_HEADERS],
    query: [...APPROVAL_QUERY],
    format: [...APPROVAL_FORMATS],
    source: "approval",
    approval: true,
  };
}
