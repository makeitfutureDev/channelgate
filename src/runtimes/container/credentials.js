// How a containerized engine gets a login.
//
// CLAUDE is never copied and never mounted. Which login the gateway uses at all is decided in ONE
// place — src/gateway/claude-login.js, whose primary source is the OPERATOR's own ~/.claude login —
// and a container receives only a RELAY of that login's current ACCESS token
// (src/gateway/claude-token-relay.js), injected as CLAUDE_CODE_OAUTH_TOKEN at exec. A copy would be
// worse than useless: Claude Code writes `.credentials.json` by RENAME and rotates the refresh
// token on every refresh, so a second copy that refreshes logs the first one out — that happened
// live on 2026-09-02, and the same mechanism silently expired the gateway's own engine-home copy.
// What we also never do is mount the daemon's Claude config dir: its `projects/`, `sessions/`,
// `tasks/` and `session-env/` are symlinks into the operator's real ~/.claude, and mounting it
// would put every transcript on the box inside a channel container.
//
// CODEX, behind the egress proxy (the default), is RELAYED like Claude (container-secrets P4,
// src/gateway/codex-token-relay.js): no mount at all. Before each Codex run the runner writes an
// ACCESS-ONLY auth.json into the channel's own HOME volume — a JWT-shaped placeholder and EMPTY
// refresh token for ChatGPT, or an API-key placeholder — and the proxy swaps only on the relevant
// OpenAI hosts. The daemon renews a ChatGPT login in its own CODEX_HOME. Mode "relay".
//
// The shared FILE bind mount of the real auth.json (mode "shared-file") survives only where a
// relay cannot work: the LEGACY bridge egress mode (no proxy to swap a placeholder). Codex writes that file
// IN PLACE through the engine-home symlink, so a copy would fork the refresh chain; the file mount
// is the one deliberate exception to "mount directories, never single files" (plan §6). Sessions
// and history still land in the per-channel HOME volume, which is what isolates channels; only the
// sign-in is exposed through a mount — the documented remaining exposure of bridge mode. `cg-init`
// must create /home/agent/.codex and must never rename over a mounted path (a rename across a bind
// mount fails with EBUSY / EXDEV, and would break the chain for every channel at once) — which is
// also why the relay's writer only ever RENAMES into place and refuses a mounted destination.
import { accessSync, constants, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexEngineHome } from "../../config/paths.js";
import { daemonTimeZone } from "../../util/timezone.js";
// The login resolver lives in src/gateway/ because it is a GATEWAY-wide fact (host runs use the
// very same login), not a container one; src/runtimes/ already reaches into src/gateway/ for the
// folder contract, and this direction never reverses.
import { gatewayClaudeCredentialsFile, hasClaudeApiKey, resolveClaudeLogin } from "../../gateway/claude-login.js";
import { CONTAINER_CLAUDE_CONFIG_DIR, CONTAINER_CODEX_AUTH_FILE, CONTAINER_CODEX_HOME, CONTAINER_HOME } from "./image-paths.js";
import { egressEnv } from "./egress-env.js";
import { egressActive, egressErrorFor } from "./egress-hook.js";
import { engineKeyRelayApplies, isCanonicalAnthropicEndpoint } from "./engine-key-env.ts";
import { codexLoginCandidatesFor } from "../../gateway/channel-codex-auth.js";
import { codexEuLoginHome, codexEuLoginHint } from "../../gateway/channel-codex-paths.js";
import { licenseLoginCommand, licenseLoginHome, licenseRecord } from "../../engines/license-state.js";
import { signInKindOf } from "../../engines/registry.js";

export const AGENT_HOME = CONTAINER_HOME;
export const CLAUDE_CONTAINER_CONFIG_DIR = CONTAINER_CLAUDE_CONFIG_DIR;
export const CODEX_CONTAINER_HOME = CONTAINER_CODEX_HOME;
export const CODEX_CONTAINER_AUTH_FILE = CONTAINER_CODEX_AUTH_FILE;
export const CLAUDE_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";

export const CLAUDE_MISSING_MESSAGE =
  "This channel runs in a container, but the gateway has no Claude login to relay. Sign in with "
  + "`claude` on the gateway host (its ~/.claude login is what the gateway uses), or paste a "
  + "`claude setup-token` value in Settings → Container runtime, or set ANTHROPIC_API_KEY for the "
  + "daemon (a Linux service install's service.env). "
  + "(The login file itself is never copied into a container: a copy that refreshes rotates the "
  + "refresh token and logs the gateway out — that happened live on 2026-09-02.)";
export const CLAUDE_API_KEY_NOTE =
  "authenticating Claude with the gateway's own API key (ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN in the daemon's environment)";
export const CLAUDE_API_KEY_RELAY_NOTE =
  `${CLAUDE_API_KEY_NOTE}: the container holds a placeholder the egress proxy swaps on api.anthropic.com, never the key`;

// The third way a containerized Claude can authenticate: the daemon's OWN API key. A Linux service
// install has no login at all — docs/OPERATIONS.md tells the operator to fill ANTHROPIC_API_KEY
// into service.env — and that name already crosses into every engine child through the reviewed
// passthrough list in src/engines/child-env.js. Where the egress proxy is the container's only way
// out it receives the channel's relay PLACEHOLDER under that name, not the key
// (engine-key-env.ts); the legacy bridge mode, a raw-network channel and a key for a custom
// ANTHROPIC_BASE_URL still hand it the key itself. Precedence: a setup-token,
// then a relay of a real login, then the key; the key is what stops "no login" from meaning "no
// Claude in containers" on an install that never had one. Re-exported from the login resolver so
// the precedence lives in exactly one file.
export { hasClaudeApiKey };
export const CODEX_MISSING_MESSAGE =
  "Codex is not signed in — run `codex login` on the gateway host. Container channels use the gateway's Codex sign-in (relayed through the egress proxy; the login file itself is never mounted there).";
function codexMissingMessage(target) {
  const home = codexLoginCandidatesFor(target?.meta)?.[0];
  return home ? `Codex is not signed in for this channel — run \`codex login\` with CODEX_HOME=${path.dirname(home)} on the gateway host.` : CODEX_MISSING_MESSAGE;
}
export const CLAUDE_RELAY_NOTE =
  "relaying the host user's own Claude access token (refreshed on the host before each run; the login file is never copied)";
export const CODEX_RELAY_NOTE =
  "relaying the host's Codex sign-in: the container holds an access-only auth.json whose token is a placeholder the egress proxy swaps (no refresh token; the real file is never mounted)";
export const CODEX_SHARED_NOTE =
  "Codex sessions are per channel, but its sign-in file is shared with the gateway and every other container channel";
export const AGY_LICENSE_MISSING_MESSAGE =
  "This Antigravity Google sign-in is not signed in or has expired: sign in again under Admin → Licenses.";

// The state of an Antigravity personal sign-in license, in the login watch's words: "" (signed
// in), "expiring" (signed in, close to expiry), "missing", or "unsupported" (this build cannot
// sign one in or relay it). Nothing reads that sign-in yet, so every such license is
// "unsupported" and the gate below refuses it before spawn; the relay slice replaces this stub
// with the reader of the license's own sign-in. Antigravity is not in intendedCredentialModes /
// settleCredentialModes: those are create-time mounts of the gateway's own logins, and a license
// resolves at spawn.
export function agyLicenseLoginState(_engineId) {
  return "unsupported";
}
const AGY_LOGIN_USABLE = new Set(["", "expiring"]);

function readable(file) {
  if (!file) return "";
  try {
    accessSync(file, constants.R_OK);
    return realpathSync(file);
  } catch {
    return "";
  }
}

// The gateway's OWN Claude credentials file: the one inside the synthetic HOME every host `claude`
// subprocess runs under. It is only ONE of the candidate logins (see src/gateway/claude-login.js) —
// the operator's real ~/.claude comes first — so nothing may treat it as "the" login.
export function claudeCredentialsFile() {
  return gatewayClaudeCredentialsFile();
}

// The file the relay will actually read for this run, or "" when there is no usable login at all.
// It asks the resolver rather than stat-ing the engine home, so a container settles to "relay"
// whenever the OPERATOR is signed in — which, since we stopped planting a credentials link, is the
// normal case and the engine home is usually empty.
export function resolveClaudeCredentialSource(env = process.env) {
  const login = resolveClaudeLogin({ env });
  return login.kind === "operator" || login.kind === "gateway" ? readable(login.file) : "";
}

// Where the Codex CLI would look, in the order the gateway resolves it (mirrors
// src/engines/codex-auth.js `codexAuthCandidates`; duplicated rather than imported because
// src/runtimes/ must not depend on src/engines/ — see the import-graph rule in CLAUDE.md).
export function codexAuthCandidates(env = process.env) {
  const hostHome = String(env?.CODEX_HOME || path.join(os.homedir(), ".codex")).trim();
  const files = [];
  for (const dir of [codexEngineHome(), hostHome]) {
    if (!dir) continue;
    const file = path.join(dir, "auth.json");
    if (!files.includes(file)) files.push(file);
  }
  return files;
}

export function resolveCodexAuthFile(env = process.env) {
  for (const candidate of codexAuthCandidates(env)) {
    const real = readable(candidate);
    if (real) return real;
  }
  return "";
}

// Can the relay carry this login? Only a ChatGPT sign-in (a JWT access token) — an API-key login
// keeps the shared file. Mirrors src/gateway/codex-token-relay.js resolveCodexLogin (kept local for
// the same import-direction reason as codexAuthCandidates above). Unreadable → false.
export function codexLoginRelayable(file) {
  if (!file) return false;
  try {
    const access = JSON.parse(readFileSync(file, "utf8"))?.tokens?.access_token;
    return typeof access === "string" && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(access.trim());
  } catch {
    return false;
  }
}

// PURE — what prepareTarget() can know from the target alone. The Codex side is an INTENT that
// ensureUp() settles against the filesystem (settleCredentialModes below); Claude's "token" is
// decided by configuration alone, which is why it is exact here.
// `egressActive`: the proxy is this target's egress (egress-hook.js) — the only way a relayed
// placeholder can authenticate, so it decides Codex's intent.
export function intendedCredentialModes(settings = {}, { egressActive = false } = {}) {
  return {
    // "relay" is the intent when no setup-token is configured: the daemon relays its own current
    // ACCESS token at spawn (src/gateway/claude-token-relay.js). Settled to "missing" below when
    // there is no readable gateway login at all.
    claude: settings?.hasClaudeOauthToken ? "token" : "relay",
    // Behind the proxy: the access-only relay file (no mount). Otherwise the shared-file mount.
    codex: egressActive ? "relay" : "shared-file",
  };
}

// I/O — called by ensureUp before the container is created, so the fingerprint and the mount list
// reflect what is actually available. `codexAuthFile` is the file to MOUNT — "" in relay mode, so
// the real login never becomes a mount; `codexLoginFile` is the resolved login either way.
export function settleCredentialModes(settings = {}, env = process.env, { egressActive = false, meta = null } = {}) {
  const claudeSource = settings?.hasClaudeOauthToken ? "" : resolveClaudeCredentialSource(env);
  // Create-time facts describe only the gateway login; scoped accounts are relayed at spawn.
  const codexLoginFile = resolveCodexAuthFile(env);
  // Both ChatGPT and API-key files are relayed through the proxy. Neither credential file needs
  // to be mounted into an agent container while the proxy is active.
  const relay = Boolean(egressActive && codexLoginFile);
  return {
    modes: {
      claude: settings?.hasClaudeOauthToken ? "token" : claudeSource ? "relay" : hasClaudeApiKey(env) ? "api-key" : "missing",
      codex: !codexLoginFile ? "missing" : relay ? "relay" : "shared-file",
    },
    claudeSource,
    codexAuthFile: relay ? "" : codexLoginFile,
    codexLoginFile,
  };
}



// The pre-spawn gate the runners call. Returns null when the engine can run, an Error naming the
// exact remedy when it cannot — never a silent failover to an engine that would also fail.
//
// It does not trust the mode alone. prepareTarget() is pure, so before ensureUp() has settled the
// target the modes are an INTENT ("copy" / "shared-file") that the filesystem may not support; a
// caller that gates earlier than expected must still get the right answer, so the two
// file-dependent modes are re-checked here. One stat, on a path that is about to be used anyway.
export function credentialError(target, engineId, env = process.env) {
  // The egress proxy is the only network a proxy-mode container has. With it down, every engine
  // would hang on its first connect — so the run ends here, before spawn, naming the remedy.
  const egress = egressErrorFor(target);
  if (egress) return new Error(egress);
  const modes = target?.container?.credentialMode || {};
  const signIn = signInKindOf(engineId);
  if (signIn === "claude-relay") {
    // A setup-token, or a RELAY of the daemon's own access token — never a copy of the login file:
    // Claude Code rotates the refresh token on every refresh, so a second copy that refreshes
    // invalidates the first (a container copy logged the daemon out on 2026-09-02). An access
    // token cannot rotate anything, so relaying it keeps the daemon's chain the only chain.
    if (modes.claude === "token") return null;
    if (modes.claude === "relay" && resolveClaudeCredentialSource(env)) return null;
    // An API key is checked from the live environment, not the settled mode: it is what the
    // container's Claude will authenticate with at spawn (as the key itself, or as its relay
    // placeholder where the proxy is the only way out), and a key that appeared after the target
    // was settled must count just like a login that appeared would.
    if (hasClaudeApiKey(env)) return null;
    return new Error(CLAUDE_MISSING_MESSAGE);
  }
  if (signIn === "codex-channel") {
    if (!egressActive(target)) return new Error("Codex (channel account) requires the container egress proxy. Enable proxy egress or use an authorized /sudo host thread.");
    const file = codexLoginCandidatesFor({ ...target?.meta, engine: engineId })?.[0];
    return file && readable(file) ? null : new Error("Connect this channel’s Codex account in channel Settings before selecting Codex (channel account).");
  }
  if (signIn === "codex-eu") {
    if (!egressActive(target)) return new Error("Codex EU requires the container egress proxy to relay its isolated ChatGPT login. Enable proxy egress or use an authorized /sudo host thread.");
    const file = readable(path.join(codexEuLoginHome(), "auth.json"));
    return file ? null : new Error(`Codex EU is not signed in — run \`${codexEuLoginHint()}\` on the gateway host.`);
  }
  // An admin-added Codex license: an isolated ChatGPT sign-in, relayed like Codex EU's.
  if (signIn === "codex-license") {
    const record = licenseRecord(engineId);
    if (!record) return new Error("This Codex license no longer exists. Choose another license for this conversation.");
    if (!egressActive(target)) return new Error(`${record.label} requires the container egress proxy to relay its isolated ChatGPT login. Enable proxy egress or use an authorized /sudo host thread.`);
    return readable(path.join(licenseLoginHome(engineId), "auth.json")) ? null : new Error(`${record.label} is not signed in — run \`${licenseLoginCommand(record)}\` on the gateway host.`);
  }
  // An admin-added Antigravity personal Google sign-in: fails closed unless its sign-in is usable.
  if (signIn === "agy-license") {
    if (!licenseRecord(engineId)) return new Error("This Antigravity license no longer exists. Choose another license for this conversation.");
    return AGY_LOGIN_USABLE.has(agyLicenseLoginState(engineId)) ? null : new Error(AGY_LICENSE_MISSING_MESSAGE);
  }
  if (signIn === "codex-shared") {
    const candidates = codexLoginCandidatesFor(target?.meta);
    const liveFile = candidates ? readable(candidates[0]) : resolveCodexAuthFile(env);
    if (modes.codex === "missing") return new Error(codexMissingMessage(target));
    // The relay needs a sign-in to stand for, read now (the runner resolves the live token
    // right after this gate). A login that vanished since the container
    // was settled refuses here with the remedy instead of spawning a Codex that cannot sign in.
    if (modes.codex === "relay") return liveFile ? null : new Error(codexMissingMessage(target));
    const file = target?.container?.codexAuthFile || liveFile;
    return file ? null : new Error(codexMissingMessage(target));
  }
  // A sign-in kind this gate does not know is refused in words, never waved through.
  if (signIn) return new Error(`The ${engineId} engine uses a ${signIn} sign-in this gateway cannot check in a container. Choose another engine for this conversation.`);
  return null;
}

export function credentialNotes(target, env = process.env) {
  const modes = target?.container?.credentialMode || {};
  const notes = [];
  if (modes.claude === "relay") notes.push(CLAUDE_RELAY_NOTE);
  if (modes.claude === "api-key") notes.push(engineKeyRelayApplies(target) && isCanonicalAnthropicEndpoint(env?.ANTHROPIC_BASE_URL) ? CLAUDE_API_KEY_RELAY_NOTE : CLAUDE_API_KEY_NOTE);
  if (modes.claude === "missing") notes.push(CLAUDE_MISSING_MESSAGE);
  if (modes.codex === "relay") notes.push(CODEX_RELAY_NOTE);
  if (modes.codex === "shared-file") notes.push(CODEX_SHARED_NOTE);
  if (modes.codex === "missing") notes.push(codexMissingMessage(target));
  return notes;
}

// Identity of the mounted auth file on the host side, so describe() can tell an operator when a
// container is holding an inode the host has since replaced (a `codex login` that rewrote rather
// than updated the file).
export function codexAuthIdentity(file) {
  if (!file) return null;
  try {
    const s = statSync(file);
    return { file, ino: String(s.ino), size: s.size, mtimeMs: Math.round(s.mtimeMs) };
  } catch {
    return null;
  }
}

// The container-fixed environment every exec inherits. HOME and the two engine state dirs point
// INTO the per-channel HOME volume in every credential mode — that is what keeps transcripts,
// history and todos from leaking between channels.
//
// TZ is the DAEMON's zone, not the image's. The image is built on Etc/UTC while the daemon matches
// cron schedules against its own local clock, so without this an agent reading `date` inside the
// container answered "09:15 UTC" for a schedule that fires 09:15 in the daemon's zone. It rides in
// both places a container gets an environment — create (`-e TZ=…`, for anything not exec'd) and
// every exec's env-file — so the engines and the daemon read the same wall clock. Empty when the
// platform has no zone data, and then simply not passed (the image's UTC stands).
export function containerEnvDefaults(target) {
  return {
    HOME: AGENT_HOME,
    CLAUDE_CONFIG_DIR: target?.container?.claudeConfigDir || CLAUDE_CONTAINER_CONFIG_DIR,
    CODEX_HOME: target?.container?.codexHome || CODEX_CONTAINER_HOME,
    TZ: daemonTimeZone(),
    CG_RUNTIME: "container",
    CG_CHANNEL: String(target?.slug || ""),
    CG_PLATFORM: String(target?.platform || ""),
    // The image pins the engines (containers/versions.json). Claude Code's interactive updater
    // installs a newer copy into the npm prefix — ~/.npm-global/bin, FIRST on the image PATH — so
    // one developer's `claude` over SSH silently replaced the pinned CLI for every turn in that
    // channel and shadowed the gateway's login wrapper (2026-09-24). Off, everywhere, for good.
    DISABLE_AUTOUPDATER: "1",
    // The egress proxy and CA environment (egress-env.js) — {} unless the proxy is this target's
    // egress. At create time it is what cg-init reads to start the forwarder (CG_EGRESS=proxy).
    ...egressEnv(target),
  };
}
