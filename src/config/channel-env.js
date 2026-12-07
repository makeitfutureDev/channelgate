// Per-channel environment secrets: the channel's OWN CLI logins.
//
// Without this, every channel shares the daemon's single host-wide login for a given CLI (see
// config/cli-catalog.js — one `~/.supabase`, linked read-only into every run). That is wrong the
// moment two channels are two different projects. A channel's secrets live in its meta and are
// injected as process environment at spawn: never a file the run can read, never shared with
// another channel, and revocable per channel.
//
// WRITE-ONLY BY DESIGN. Every surface returns { name, provider, last4, setBy, setAt } and nothing
// else. There is no reveal path — deliberately not even for admins, and deliberately NOT in
// web/secrets.js (whose whole point is that it resolves a NAMED field to a getter and so can never
// become "read any config key"; a dynamic bag behind it would erode exactly that). A value that
// cannot be read back cannot be copied out of the UI; a lost token is re-issued at the provider.
//
// PROVIDERS. The stored entry is a REFERENCE with a provider, not a bare string, so an external
// vault is a new provider rather than a rewrite. `local` (value in our own store) is the only one
// implemented; see TASKS.md for the enterprise vault item. An unknown provider THROWS at resolve
// time — a run that silently proceeds without a credential looks like a deploy that quietly did
// nothing, which is the failure mode this rule exists to prevent.
import { createHash } from "node:crypto";
import { PASSTHROUGH_ENV_NAMES } from "../engines/child-env.js";
import { EGRESS_ENV_NAMES } from "../runtimes/container/egress-env.js";
import { setterId } from "./setter-identity.ts";
import { EXPOSURES, MAX_APPROVED_HOSTS, approvedHostsOf, exposureReasonText, secretExposure, assertValidSwapRuleFields, isValidRuleHost, normalizeRuleHost, normalizeSwapRuleFields, rulesFor } from "../gateway/egress/catalog-rules.js";

export const MAX_CHANNEL_ENV_VARS = 32;
export const MAX_CHANNEL_ENV_VALUE_BYTES = 16_384;
// Below this length a 4-char tail gives away a third of the secret, so short values show as "set"
// with no tail at all.
export const MIN_MASKABLE_LENGTH = 12;
export const CHANNEL_ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

// Injecting an arbitrary NAME is code execution, not configuration: LD_PRELOAD and
// DYLD_INSERT_LIBRARIES load attacker code into every child, NODE_OPTIONS=--require and BASH_ENV
// do the same one level up, PATH re-points every binary the agent runs, and ANTHROPIC_BASE_URL
// re-points the model itself. The reserved set is therefore part of the security boundary, not
// ergonomics — and it is enforced BOTH here (on write) and at the merge site (on spawn), because
// buildChildEnv's `extra` deliberately wins over everything inherited.
// AGENT_BROWSER_ is here for both halves of the same reason: _EXECUTABLE_PATH, _ARGS and
// _INIT_SCRIPTS choose what runs inside the browser MCP child (which the engine CLI spawns
// OUTSIDE the folder sandbox), and _NAMESPACE picks WHICH channel's browser daemon this run
// attaches to. See gateway/browser-env.js.
// AGY_ and ANTIGRAVITY_ are the Antigravity CLI's own switches (AGY_ADC_AUTH picks its sign-in,
// the others its configuration and server), the twins of CLAUDE_ and CODEX_. GEMINI_ and GOOGLE_
// are deliberately NOT reserved: a channel's own code may need GEMINI_API_KEY; the Antigravity
// runner strips those names at its own spawn boundary instead.
const RESERVED_PREFIXES = ["LD_", "DYLD_", "BASH_FUNC_", "XDG_", "CG_", "CLAUDE_", "CODEX_", "AGY_", "ANTIGRAVITY_", "ANTHROPIC_", "OPENAI_", "SLACK_", "AGENT_BROWSER_"];
// The reason a refusal gives when the generic one ("the gateway sets it, or it can change what the
// agent executes") would not tell the person why.
const RESERVED_PREFIX_REASONS = Object.freeze({
  AGY_: "the Antigravity CLI reads AGY_ and ANTIGRAVITY_ variables to choose its sign-in and configuration",
  ANTIGRAVITY_: "the Antigravity CLI reads AGY_ and ANTIGRAVITY_ variables to choose its sign-in and configuration",
});
const RESERVED_EXACT = new Set([
  // Anything the daemon itself sets or passes through. One source of truth: child-env.js.
  ...PASSTHROUGH_ENV_NAMES,
  // The egress proxy and CA variables a container is given (runtimes/container/egress-env.js).
  // A channel secret named HTTPS_PROXY or SSL_CERT_FILE would route a run around the proxy or
  // make it trust another CA. SSL_CERT_DIR is the directory twin of SSL_CERT_FILE.
  ...EGRESS_ENV_NAMES, "SSL_CERT_DIR",
  // Interpreter and linker hooks that turn a variable into code.
  "NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE",
  "PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP",
  "RUBYOPT", "RUBYLIB", "PERL5OPT", "PERL5LIB",
  "BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "IFS", "PS4", "CDPATH", "PROMPT_COMMAND",
  // Things git and friends will happily execute for you.
  "GIT_SSH", "GIT_SSH_COMMAND", "GIT_EXTERNAL_DIFF", "GIT_PAGER", "GIT_EDITOR",
  "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_COUNT",
  "PAGER", "EDITOR", "VISUAL",
  // Gateway-owned in a proxy-mode Claude spawn (engines/claude.js CLAUDE_PROXY_TELEMETRY_ENV).
  "DISABLE_TELEMETRY",
]);

export function isReservedEnvName(name) {
  const key = String(name || "");
  if (RESERVED_EXACT.has(key)) return true;
  return RESERVED_PREFIXES.some((prefix) => key.startsWith(prefix));
}

// Environment variables are UPPER_SNAKE by universal convention, and every surface that shows one
// (the admin card, the Slack modal, the listing) renders it that way — so a typed `supabase_token`
// is the same variable as `SUPABASE_TOKEN`, not a different one and not an error. Case is folded
// HERE, before validation, so the stored key is canonical no matter which surface wrote it: the
// store therefore keeps its uppercase-only invariant (normalizeChannelEnv / safeSpawnEnv still
// drop anything else) while the human gets what they meant. Nothing else is forgiven — a dash, a
// space or a leading digit is still a refusal, and the reserved check below runs on the CANONICAL
// name so `path` cannot smuggle PATH past it.
export function normalizeEnvName(name) {
  return String(name || "").trim().toUpperCase();
}

// Throws with a message written for a human in a Slack modal, not a stack trace.
export function assertValidEnvName(name) {
  const typed = String(name || "").trim();
  const key = normalizeEnvName(typed);
  if (!key) throw new Error("Give the variable a name.");
  if (!CHANNEL_ENV_NAME_RE.test(key)) {
    // Echo what was TYPED: telling someone that "MY-TOKEN" is invalid when they wrote "my-token"
    // reads like the tool broke it.
    throw new Error(`"${typed}" is not a valid name — use A–Z, 0–9 and underscores, starting with a letter (e.g. SUPABASE_ACCESS_TOKEN).`);
  }
  if (isReservedEnvName(key)) {
    const prefix = Object.keys(RESERVED_PREFIX_REASONS).find((candidate) => key.startsWith(candidate));
    const reason = prefix ? RESERVED_PREFIX_REASONS[prefix] : "the gateway sets it, or it can change what the agent executes";
    throw new Error(`"${key}" is reserved — ${reason}. Pick a different name.`);
  }
  return key;
}

export function assertValidEnvValue(value) {
  const text = typeof value === "string" ? value : "";
  if (!text) throw new Error("Give the variable a value.");
  if (Buffer.byteLength(text, "utf8") > MAX_CHANNEL_ENV_VALUE_BYTES) {
    throw new Error(`That value is too large (limit ${MAX_CHANNEL_ENV_VALUE_BYTES} bytes).`);
  }
  // A newline in an env value survives into the child and, far more often than not, means someone
  // pasted a whole `.env` line or a PEM by accident. Refuse rather than store something the CLI
  // will reject in a way nobody can debug from a masked listing.
  if (/[\r\n\0]/.test(text)) throw new Error("That value contains a line break — paste the token only.");
  return text;
}

const PROVIDERS = {
  local: {
    label: "Stored by ChannelGate",
    // What gets persisted for this provider.
    store: ({ value }) => ({ value: assertValidEnvValue(value) }),
    resolve: (entry) => String(entry?.value || ""),
  },
};

const VPN_SERVICE_SECRET_DEFAULTS = Object.freeze({
  vpnUsername: "VPN_USERNAME",
  vpnPassword: "VPN_PASSWORD",
  mysqlUsername: "MYSQL_USERNAME",
  mysqlPassword: "MYSQL_PASSWORD",
});

function operatorServiceSecretNames(meta) {
  if (meta?.vpnService?.version !== 1) return new Set();
  const refs = meta.vpnService.secrets;
  return new Set(Object.entries(VPN_SERVICE_SECRET_DEFAULTS).map(([role, fallback]) => {
    const configured = refs && typeof refs === "object" && !Array.isArray(refs) ? refs[role] : "";
    return typeof configured === "string" && CHANNEL_ENV_NAME_RE.test(configured) ? configured : fallback;
  }));
}

// Tolerant read: the meta blob is hand-editable, so anything MALFORMED is dropped rather than
// allowed to break a run. Writes go through the strict assert* helpers instead.
//
// An unrecognised PROVIDER is deliberately not malformed. Dropping it here would hide a real
// variable — written by a newer build, or by a vault-enabled deployment — from the listing AND
// let the run proceed credential-less, which is the one outcome this design refuses. It is kept,
// shown, and thrown on at resolve time.
export function normalizeChannelEnv(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  let count = 0;
  for (const [name, entry] of Object.entries(raw)) {
    if (count >= MAX_CHANNEL_ENV_VARS) break;
    if (!CHANNEL_ENV_NAME_RE.test(name) || isReservedEnvName(name)) continue;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const provider = String(entry.provider || "local");
    out[name] = {
      provider,
      ...(typeof entry.value === "string" ? { value: entry.value } : {}),
      ...(typeof entry.ref === "string" && entry.ref ? { ref: entry.ref } : {}),
      // The egress proxy's "used on hosts" declaration (optional; malformed parts dropped).
      ...normalizeSwapRuleFields(entry),
      // Servers an admin approved for a HIDDEN secret with no declared destination, and an
      // explicit hidden/readable choice (catalog-rules.js secretExposure). Both optional.
      ...(approvedHostsOf(entry).length ? { approvedHosts: approvedHostsOf(entry) } : {}),
      ...(EXPOSURES.includes(entry.exposure) ? { exposure: entry.exposure } : {}),
      // The bare actor id: a legacy Slack-form row stored `<@U…>` (setter-identity.ts).
      setBy: setterId(entry.setBy),
      setAt: Number.isFinite(entry.setAt) ? entry.setAt : 0,
    };
    count += 1;
  }
  return out;
}

function maskValue(value) {
  const text = String(value || "");
  if (!text) return "";
  return text.length >= MIN_MASKABLE_LENGTH ? text.slice(-4) : "";
}

// The ONLY shape any surface may render. No value, no ref (a vault ref names a path that is itself
// worth not publishing), sorted so the list is stable between renders.
//
// Map-based, because the same store now backs three SCOPES — the organization, a channel and a
// person (config/scoped-env.js). Everything below the storage layer is scope-agnostic on purpose:
// one set of name/value rules, one masking shape, one resolver, so a new scope can never drift
// into a second validation story (the reason patchChannelEnv exists at all).
//
// `protected` / `hosts` describe the egress proxy's rule for the name (gateway/egress/
// catalog-rules.js): protected = a container receives a placeholder the proxy swaps only on those
// hosts; unprotected = the raw value is injected. Rules are not secrets.
export function listEnvVars(env) {
  return Object.entries(normalizeChannelEnv(env))
    .map(([name, entry]) => ({
      name,
      provider: entry.provider,
      // protected = the container holds a placeholder (a known destination, a declared one, or a
      // hidden secret whose servers an admin approves on first use); readable = the raw value.
      protected: Boolean(rulesFor(name, entry)),
      hosts: rulesFor(name, entry)?.hosts || [],
      exposure: rulesFor(name, entry) ? "hidden" : "readable",
      approval: Boolean(rulesFor(name, entry)?.approval),
      exposureChoice: entry.exposure || "auto",
      // Why it is hidden or readable, in words (a password-looking name, a URL value, a choice…).
      exposureReason: rulesFor(name, entry)?.approval || !rulesFor(name, entry) ? exposureReasonText(secretExposure(name, entry)) : "known or declared destination",
      // A tail only exists for a provider that stores the value here. Anything else lists as
      // "set, somewhere else" — which is also how an entry this build cannot resolve shows up,
      // rather than vanishing from the admin's view.
      last4: entry.provider === "local" ? maskValue(entry.value) : "",
      resolvable: Object.hasOwn(PROVIDERS, entry.provider),
      setBy: entry.setBy || "",
      setAt: entry.setAt || 0,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// The channel's own listing: the same shape, read off the channel's meta blob.
export function listChannelEnv(meta = {}) {
  return listEnvVars(meta.env);
}

// Pure: returns the NEW env map. Add and update are the same operation — a blind overwrite — so
// there is no read-modify-write of the value anywhere, and nothing to leak on the way through.
//
// `hosts` / `headers` / `format` are the optional egress rule ("used on hosts"). Left undefined, a
// rewrite KEEPS the stored rule — rotating a value from a surface that does not show the rule must
// not silently turn a protected secret into a raw one; an empty list or "" clears it.
export function setChannelEnvVar(env, { name, value, provider = "local", ref = "", hosts, headers, format, exposure, actor = "", now = Date.now(), scopeNoun = "This channel" } = {}) {
  const key = assertValidEnvName(name);
  if (!Object.hasOwn(PROVIDERS, provider)) throw new Error(`Unknown secret provider "${provider}".`);
  const current = normalizeChannelEnv(env);
  if (!Object.hasOwn(current, key) && Object.keys(current).length >= MAX_CHANNEL_ENV_VARS) {
    throw new Error(`${scopeNoun} already ${scopeNoun === "You" ? "have" : "has"} the maximum of ${MAX_CHANNEL_ENV_VARS} variables.`);
  }
  const rules = { ...normalizeSwapRuleFields(current[key]), ...assertValidSwapRuleFields({ hosts, headers, format }) };
  for (const field of ["hosts", "headers", "format"]) if (Array.isArray(rules[field]) && !rules[field].length) delete rules[field];
  const stored = PROVIDERS[provider].store({ value, ref });
  // A rotated value keeps the servers approved for this secret and its hidden/readable choice:
  // both describe the secret, not one value of it.
  // `exposure` left undefined keeps the stored choice (like the rule fields); "auto" or "" clears it.
  if (exposure !== undefined && exposure !== null && exposure !== "" && exposure !== "auto" && !EXPOSURES.includes(exposure)) {
    throw new Error(`Unknown visibility "${exposure}" — use auto, hidden or readable.`);
  }
  const chosen = exposure === undefined || exposure === null ? current[key]?.exposure : EXPOSURES.includes(exposure) ? exposure : "";
  const kept = {
    ...(current[key]?.approvedHosts ? { approvedHosts: current[key].approvedHosts } : {}),
    ...(chosen ? { exposure: chosen } : {}),
  };
  return { ...current, [key]: { provider, ...stored, ...rules, ...kept, setBy: setterId(actor), setAt: now } };
}

// Pure: the NEW env map with one entry's approval metadata changed and its value untouched.
// `addApprovedHost` records a server an admin approved; `exposure` is "hidden", "readable" or
// "auto" (clears the choice). `hosts` REPLACES where the secret may be sent (Settings → Variables →
// Allowed servers): a non-empty list becomes the entry's own declared destinations and makes it a
// secret again (a "readable" choice would otherwise win over any list); an empty list clears both
// the declared and the admin-approved servers, so a known name falls back to its built-in rule
// and any other hidden secret asks an admin per server. Throws on an unknown name or a malformed host.
export function patchEnvEntry(env, name, { addApprovedHost = "", exposure = undefined, hosts = undefined, scopeWhere = "this channel" } = {}) {
  const current = normalizeChannelEnv(env);
  const key = normalizeEnvName(name);
  if (!Object.hasOwn(current, key)) throw new Error(`"${key}" is not set on ${scopeWhere}.`);
  const entry = { ...current[key] };
  if (addApprovedHost) {
    const host = normalizeRuleHost(addApprovedHost);
    if (!isValidRuleHost(host) || host.startsWith("*.")) throw new Error(`"${addApprovedHost}" is not a single host name.`);
    const hosts = approvedHostsOf({ approvedHosts: [...(entry.approvedHosts || []), host] });
    if (!hosts.includes(host)) throw new Error(`${key} already has the maximum of ${MAX_APPROVED_HOSTS} approved servers.`);
    entry.approvedHosts = hosts;
  }
  if (hosts !== undefined && hosts !== null) {
    const list = assertValidSwapRuleFields({ hosts }).hosts || [];
    delete entry.approvedHosts;
    if (list.length) {
      entry.hosts = list;
      if (entry.exposure === "readable") delete entry.exposure;
    } else {
      delete entry.hosts;
    }
  }
  if (exposure !== undefined) {
    if (exposure === "auto" || exposure === "" || exposure === null) delete entry.exposure;
    else if (EXPOSURES.includes(exposure)) entry.exposure = exposure;
    else throw new Error(`Unknown exposure "${exposure}" — use hidden, readable or auto.`);
  }
  return { ...current, [key]: entry };
}

export function removeChannelEnvVar(env, name, { scopeWhere = "this channel" } = {}) {
  const current = normalizeChannelEnv(env);
  // Same case folding as the write side: stored keys are always uppercase, so a lowercase spelling
  // names the same variable here too.
  const key = normalizeEnvName(name);
  if (!Object.hasOwn(current, key)) throw new Error(`"${key}" is not set on ${scopeWhere}.`);
  const next = { ...current };
  delete next[key];
  return next;
}

// name → value, for the spawn sites. Async because a provider may have to fetch. `skip` is the
// caller's scope-specific exclusion set; `scopeLabel` only shapes the error text.
export async function resolveEnvMap(env, { skip = new Set(), scopeLabel = "Channel" } = {}) {
  const out = {};
  for (const [name, entry] of Object.entries(normalizeChannelEnv(env))) {
    if (skip.has(name)) continue;
    const provider = PROVIDERS[entry.provider];
    // Loud, not silent: a variable this build cannot resolve fails the turn with its NAME in the
    // message. Resolving it to "" would hand the run a missing credential and let it report
    // whatever the CLI does with one — usually "success" against an account it never reached.
    if (!provider) throw new Error(`${scopeLabel} variable ${name} uses secret provider "${entry.provider}", which this build cannot resolve.`);
    const value = await provider.resolve(entry);
    if (value) out[name] = value;
  }
  return out;
}

export async function resolveChannelEnv(meta = {}) {
  // VPN/database credentials belong only to the host-side operator service. The full channel meta
  // is passed by every engine/background spawn site, so configured refs are removed here before
  // values are fetched. Operator code deliberately resolves a narrow `{ env }` projection instead.
  return resolveEnvMap(meta.env, { skip: operatorServiceSecretNames(meta), scopeLabel: "Channel" });
}

// Warm Claude processes are reused across turns by a fingerprint of their launch options. A pooled
// process holds the environment it was STARTED with, so without this a rotated secret would keep
// being served by a process still holding the old one. Digest, never the values: the fingerprint is
// a map key that can end up in a debug line.
export function channelEnvFingerprint(resolved = {}) {
  const names = Object.keys(resolved).sort();
  if (names.length === 0) return "";
  const hash = createHash("sha256");
  for (const name of names) hash.update(`${name}\0${resolved[name]}\0`);
  return hash.digest("hex").slice(0, 16);
}

// The merge-site half of the name rule. buildChildEnv's `extra` wins over everything inherited, so
// a reserved name reaching a spawn would silently rewrite the child's PATH/HOME/etc. Validation on
// write is the primary gate; this one exists because a hand-edited store must not be able to
// bypass it.
export function safeSpawnEnv(resolved = {}) {
  const out = {};
  for (const [name, value] of Object.entries(resolved)) {
    if (!CHANNEL_ENV_NAME_RE.test(name) || isReservedEnvName(name)) continue;
    if (typeof value !== "string" || !value) continue;
    out[name] = value;
  }
  return out;
}

// The optional egress rule fields ("used on hosts") a write surface forwards from a request body.
// Absent fields stay absent (the stored rule is kept); validation is setChannelEnvVar's.
export function swapRuleFieldsFrom(body = {}) {
  const out = {};
  for (const field of ["hosts", "headers", "format", "exposure"]) {
    if (body && Object.hasOwn(body, field) && body[field] !== undefined) out[field] = body[field];
  }
  return out;
}

// The admin API's secret ↔ readable switch body: `{ exposure: "readable" | "hidden" | "auto" }`,
// nothing else. A value in the body is refused rather than ignored, so a caller that meant to
// rotate the value learns it must use PUT instead of silently keeping the old one.
export function parseExposureChange(body = {}) {
  if (body && Object.hasOwn(body, "value")) throw new Error("Changing the visibility does not take a value. Use PUT to replace the value.");
  const exposure = body?.exposure;
  if (!["readable", "hidden", "auto"].includes(exposure)) throw new Error('Choose the visibility: "readable", "hidden" or "auto".');
  return exposure;
}

// One mutation entry point, so the admin API and the Slack modal cannot drift into two different
// validation stories. Pure — the caller decides how to persist the returned map (atomically, via
// the function form of patchChannelMeta, so two people editing at once can't lose an entry).
export function patchChannelEnv(env, { set = null, remove = "", actor = "", now = Date.now(), scopeNoun = "This channel", scopeWhere = "this channel" } = {}) {
  if (set) return setChannelEnvVar(env, { ...set, actor, now, scopeNoun });
  if (remove) return removeChannelEnvVar(env, remove, { scopeWhere });
  throw new Error("Nothing to change.");
}
