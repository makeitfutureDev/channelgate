// What an interactive SSH session inside a channel container is given — the SAME things a chat
// turn in that channel gets, prepared by the daemon before the developer's shell starts and
// refreshed while it is open (gateway/ssh-broker.js):
//
//   • the channel lockdown (`buildSettings`, the file every turn passes as --settings), so the
//     tool policy and the MCP allowlist are the channel's, not Claude Code's defaults;
//   • the per-session MCP payload (`buildEngineMcpRuntime`, the same assembler a turn uses): the
//     gateway control server over the socket bridge with a signed capability naming THIS developer
//     and the reduced "ssh" toolset (no thread to report into), `composio-user` for the developer's
//     own accounts, `composio-agent` for the channel's, the Make toolbox, the channel's selected
//     catalog servers — and, through --strict-mcp-config, nothing else: not the operator's own
//     claude.ai connectors that a recognised account would otherwise pull in;
//   • the run environment (`resolveEgressRunEnv` + `safeSpawnEnv`, the resolver a turn uses):
//     organization, personal and channel secrets, exactly the names a turn is told about — sourced
//     by the `claude` wrapper, so they reach Claude's tools like they reach a turn's. Where the
//     egress proxy is the container's network (container-secrets P3) every ruled name is its
//     PLACEHOLDER, swapped for the real value only by the daemon's proxy on that secret's hosts, so
//     a shell in the box reads nothing worth copying; an unruled name stays raw and is flagged, or
//     is withheld in strict mode — exactly as in a turn. The proxy/CA environment itself leads the
//     file, so `. "$CG_SESSION_ENV"` re-asserts it over anything a shell changed;
//   • Claude's login as an ACCESS-ONLY credentials file in the channel's config dir plus the
//     operator's account record. Claude Code cannot tell which plan a token in the environment
//     belongs to and labels it "Claude API" with no usage and a lesser default model; a file login
//     shows the plan, the organization, the usage windows and the plan's default model. The file
//     never holds a refresh token, so it cannot rotate anything or sign the operator out — the one
//     hazard the "never copy a credentials file" rule exists for (claude-token-relay.js) — and under
//     the egress proxy its access token is the channel's relay PLACEHOLDER (the plan facts beside
//     it are the real login's; they are not secrets). Claude re-reads it on every request, so the
//     20-minute refresh keeps a long session signed in.
//
//   • the skills a turn by this developer in this channel gets (ssh-skills.ts): the channel's
//     content-addressed `gateway-shared-skills` plugin and the developer's own personal grants as a
//     plugin in their session dir, passed to `claude` as `--plugin-dir`s by claude-plugins.sh;
//
//   • Antigravity (`agy`), when the conversation is SET to an Antigravity sign-in license (its
//     selection or its explicitly approved harnesses — sshAgyLicense; elsewhere `agy` only says
//     the conversation does not use Antigravity): a private
//     session HOME per developer (agy-run-home.ts, under <artifactDir>/agy/) with the session's MCP
//     payload as its mcp_config.json and NO approval hook — the person at the terminal answers
//     agy's own review prompts — plus a COPY of the license's sign-in file (agy-login.ts), copied
//     back by the same newer-expiry rule when that developer's last session here ends, and an
//     `agy` wrapper that starts the pinned CLI in that home through containers/bin/cg-agy. A
//     license that is not signed in gets a wrapper that refuses with the terminal command.
//
// The files live per DEVELOPER under <artifactDir>/ssh/users/<userId>/ (the wrapper picks the dir
// by CG_SSH_USER, which sshd sets from the developer's key line), and are removed when that
// developer's last session in that runtime ends; the login file goes when the container's last
// session ends. Everyone in a container is one uid, so these are per developer for correctness,
// not secrecy from each other — the same trust class as the box itself (docs/SSH-ACCESS.md).
import path from "node:path";
import { readFileSync } from "node:fs";
import { ensureSharedDir, removeSharedPath, writeSharedFile } from "./shared-files.ts";
import { allowedFsRoot } from "../web/security.js";
import { workspaceRoot } from "../config/paths.js";
import { safeSpawnEnv } from "../config/channel-env.js";
import { requireAdapter } from "../engines/registry.js";
import { CONTAINER_AGY, CONTAINER_AGY_LAUNCHER, CONTAINER_CLAUDE_CONFIG_DIR, CONTAINER_EGRESS_CA, CONTAINER_EGRESS_PORT } from "../runtimes/container/image-paths.js";
import { EGRESS_UNSET_ENV_NAMES } from "../runtimes/container/egress-env.js";
import { egressActive } from "../runtimes/container/egress-hook.js";
import { installVscodeClaudeRelay, installSshClaudeWrapper, installSshCodexWrapper, clearVscodeClaudeRelay, CLAUDE_ONBOARDING_FILE, CLAUDE_ONBOARDING_SEED, sshUsersDirOf } from "../runtimes/container/vscode.js";
import { containerClaudeCredential, resolveEgressRunEnv } from "./egress/grants.js";
import { claudeProviderEnvStrip } from "../engines/claude.js";
import { buildCodexArgs, codexLoginEnvStrip, codexSecretBundle, headerHelperSource, installRelayedCodexLogin, OPENAI_ROUTING_NAMES } from "../engines/codex.js";
import { containerPaths, isIsolatedTarget } from "../engines/runtime-target.js";
import { adapterFor, harnessOf, isDefaultLicense, isEngineId, licenseLabel, licensesOfHarness, modelBelongsToEngine } from "../engines/registry.js";
import { isProviderKind, LICENSE_KINDS, LICENSE_POOL_ANY, licenseContainerDir, licenseKindOfId, readLicensePool } from "../engines/license-state.js";
import { getDefaultModel, getEngine, getEnginePool } from "../config/settings.js";
import { isChannelCodex, isDedicatedCodex } from "./channel-codex-paths.js";
import { engineRuntimeTarget } from "./engine-target.js";
import { selectableLicenses } from "./license-pool.js";
import { harnessPolicyEntry, isChannelEngineApproved } from "./channel-engines.js";
import { listEngineMcps, codexMcpPolicyFor } from "./mcp-discovery.js";
import { readDaemonClaudeAccount } from "./claude-token-relay.js";
import { buildSettings } from "./folders.js";
import { admitCustomMcpsInSettings } from "./custom-mcps.js";
import { buildEngineMcpRuntime } from "./run-engine-mcp.js";
import { resolveRunIntegrations } from "./run-integrations.js";
import { SSH_TOOLSET } from "../mcp/gateway-server.js";
import { containerSshDir, EGRESS_CONNECT_HELPER, sessionEgressEnv } from "./ssh-access.js";
import { clearRemoteMcps, hasRemoteMcps, releaseRemoteMcps } from "../mcp/remote-mcp-registry.js";
import { licenseAdmission, settleLicenseAdmission } from "../ee/limits.js";
import { agySettings } from "../engines/agy-args.ts";
import { AGY_IDENTITY_STRIP, AGY_IDENTITY_STRIP_PREFIXES } from "../engines/agy-env.ts";
import { agyMcpConfig, createAgyRunHome } from "./agy-run-home.ts";
import { AGY_LOGIN_KIND, agyLoginMissingMessage, agyLoginState, isAgyLoginLicense, seedAgyRunHome, settleAgyRunHome } from "./agy-login.ts";
import { prepareSessionSkills, SSH_CLAUDE_PLUGINS_FILE } from "./ssh-skills.ts";

// Native Codex TUI fields, ordered so model/effort and context survive narrow terminals.
export const SSH_CODEX_STATUS_LINE = ["model-with-reasoning", "context-used", "current-dir", "git-branch", "five-hour-limit", "weekly-limit"];
const claudeStatuslineSource = readFileSync(new URL("./ssh-statusline.js", import.meta.url), "utf8");
function withSshStatusline(base, settings, userDir) {
  const helper = path.join(userDir, "statusline.mjs");
  writePrivate(base, helper, claudeStatuslineSource);
  const quoted = `'${helper.replaceAll("'", "'\\''")}'`;
  return { ...settings, statusLine: { type: "command", command: `node ${quoted}`, padding: 0 } };
}

export const SSH_SESSION_ORIGIN = "ssh_session";
export const SSH_USERS_SUBDIR = "users";
export const CLAUDE_CREDENTIALS_FILE = `${CONTAINER_CLAUDE_CONFIG_DIR}/.credentials.json`;
// A session's gateway capability outlives a turn's (six hours): a developer's `claude` keeps the
// bridge it started with, so the grant has to cover a working day. Still bounded, still per
// developer, and gone with the files when the session ends.
export const SSH_CAPABILITY_TTL_MS = 12 * 60 * 60 * 1000;

// Merges the operator's account record into Claude's config file (argv[2] = JSON), or removes it
// (argv[2] = "-"). Merge-only, like the onboarding seed: the file is the channel's own state.
export const CLAUDE_ACCOUNT_SEED = `
const fs = require("node:fs");
const path = require("node:path");
const file = process.argv[1];
const record = process.argv[2] === "-" ? null : JSON.parse(process.argv[2]);
let config = {};
try { config = JSON.parse(fs.readFileSync(file, "utf8")); }
catch (error) { if (error.code !== "ENOENT") process.exit(0); }
if (!config || typeof config !== "object" || Array.isArray(config)) process.exit(0);
if (record) { config.oauthAccount = record; config.hasCompletedOnboarding = true; if (!config.theme) config.theme = "dark"; }
else if (Object.hasOwn(config, "oauthAccount")) delete config.oauthAccount;
else process.exit(0);
fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
const temporary = file + ".cg-" + process.pid;
fs.writeFileSync(temporary, JSON.stringify(config, null, 2), { mode: 0o600 });
fs.renameSync(temporary, file);
`;

// The relay registrations (src/mcp/remote-mcp-registry.js) the CURRENT preparation of each
// developer's session files took, per channel + developer — the Claude and the Codex capability.
// A refresh releases the previous preparation's holds: the grant then goes as soon as no relay
// connection holds it, so a `claude` the developer already started keeps the servers it started
// with (the broker's contract: a running process keeps what it started with) while an unused
// grant does not linger for its 12 hours. The session's end drops every grant it minted outright.
const sessionRelayJtis = new Map();
const relayKey = (target, userId) => `${target.container.name}\u0000${userId}`;
function adoptSessionRelays(target, userId, jtis) {
  const key = relayKey(target, userId);
  const previous = sessionRelayJtis.get(key);
  for (const jti of previous?.current || []) releaseRemoteMcps(jti);
  // Keep held older grants so this container's final disconnect revokes them too. Expired
  // and unused registrations are pruned on refresh; another runtime's grants stay separate.
  const all = new Set([...(previous?.all || []), ...jtis].filter((jti) => hasRemoteMcps(jti)));
  if (all.size) sessionRelayJtis.set(key, { current: jtis, all });
  else sessionRelayJtis.delete(key);
}

export function sshUsersDir(target) {
  const dir = sshUsersDirOf(target);
  if (path.dirname(dir) !== containerSshDir(target)) throw new Error("SSH session files must live beside the channel's sshd files");
  return dir;
}
export function sshUserDir(target, userId) {
  const id = String(userId || "");
  if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(id)) throw new Error("SSH session: invalid user id");
  return path.join(sshUsersDir(target), id);
}
export function sshSessionThreadKey(userId) {
  return `ssh:${String(userId || "")}`;
}

// The product license admits an SSH session like a turn (src/ee/limits.js): it counts as one AI
// run of the conversation, in the developer's own SSH thread slot, and is refused with the same
// notice a turn gets when the conversation has used its monthly allowance — the engines a
// developer starts inside the session are not counted one by one (the egress proxy cannot tell
// where one starts), and while the conversation is at its cap their logins are not swapped at all
// (egress/service.js). → { allowed, notice, settle(started) }: `settle(true)` once the session's
// shell started, `settle(false)` when it failed to attach, which gives the run back.
export function admitSshSession({ channelId, userId }, { admit = licenseAdmission, settle = settleLicenseAdmission } = {}) {
  // No 80% warning here: the attach line has nowhere to show it, and setting it would use up the
  // one heads-up the conversation's chat turns are owed (the next turn past 80% carries it).
  const admission = admit({ conversationId: String(channelId || ""), threadKey: sshSessionThreadKey(userId), origin: SSH_SESSION_ORIGIN, warn: false });
  let settled = false;
  return {
    allowed: admission.allowed !== false,
    reason: String(admission.reason || ""),
    notice: String(admission.notice || ""),
    month: String(admission.month || ""),
    runs: Number(admission.runs) || 0,
    settle(started) {
      if (settled || !admission.admissionId) return;
      settled = true;
      try { settle(admission.admissionId, { engineStarted: started === true }); } catch { /* stays counted */ }
    },
  };
}

/**
 * `export NAME='value'` lines a POSIX shell can source; every value single-quoted, newlines
 * included. `egress` (the session's proxy/CA map, ssh-access.js sessionEgressEnv) leads the file,
 * after an `unset` of the names the proxy env removes, and wins over a same-named entry in `env`.
 */
export function renderSessionEnvFile(env = {}, { egress = {} } = {}) {
  const lines = ["# Generated by ChannelGate — this session's run environment; sourced by the claude wrapper."];
  const valid = (name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  const proxyNames = Object.keys(egress).filter(valid).sort();
  if (proxyNames.length) {
    lines.push("# The egress proxy: this container's only network (re-asserted whenever this file is sourced).");
    lines.push(`unset ${EGRESS_UNSET_ENV_NAMES.join(" ")}`);
    for (const name of proxyNames) lines.push(`export ${name}=${quote(egress[name])}`);
  }
  for (const name of Object.keys(env).sort()) {
    if (!valid(name) || Object.hasOwn(egress, name)) continue;
    lines.push(`export ${name}=${quote(env[name])}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * What only an SSH session's model needs to know, appended to its system prompt by the wrapper
 * (`--append-system-prompt-file`) — never part of every channel's managed block, whose 4 KB budget
 * is for the rules every run shares. Named facts only; no value ever rides here.
 */
export function renderSessionNote({ slug, userId, envFile, egress = null, runtimeScope = "", audience = null }) {
  const lines = [
    `This is an interactive SSH session in channel \`${slug}\`, prepared by the gateway for <@${userId}> exactly like one of that channel's chat turns: the channel's tool policy, its MCP servers (\`gateway\`, \`composio-user\` = this developer's own accounts, \`composio-agent\` = the channel's) and its secrets as environment variables.`,
    `Secrets change while a session is open. \`list_credentials\` (type \`secret\`) is live, but a process keeps the environment it started with — this one included. The session's CURRENT environment is rewritten within a moment of any change at \`${envFile}\` (also \`$CG_SESSION_ENV\`). When a command needs a credential added after this process started, source that file in the SAME command: \`. "$CG_SESSION_ENV"; <command>\`. Never print a value; refer to secrets by name. A newly selected MCP server needs a new \`claude\`.`,
  ];
  if (audience?.kind === "private") {
    lines.push("Your SSH shell uses your own session storage and credentials. Project files are shared with the conversation.");
  } else if (runtimeScope === "admin" || runtimeScope === "project") {
    lines.push(`Your credential/runtime scope is **${runtimeScope}**. Claude and Codex conversation files are shared with authorized people working in this channel, across admin and project runtimes, for the built-in Claude Code and Codex logins; a conversation that runs on an added license keeps its sessions in each runtime's own HOME, so the other role does not see them. HOME configuration, logins, personal connections and host /sudo history remain separate. Each launch uses this developer's current permissions.`);
  }
  if (egress?.active) {
    // Names and rules only — never a value, never a placeholder string.
    lines.push(
      `This container has no network of its own: everything goes out through the gateway's egress proxy (\`HTTPS_PROXY=http://127.0.0.1:${CONTAINER_EGRESS_PORT}\`, CA bundle \`${CONTAINER_EGRESS_CA}\`), already set in this session's environment. The channel's Allow network switch is enforced there. Protected secrets${egress.protected?.length ? ` (${egress.protected.map((name) => `\`${name}\``).join(", ")})` : ""} hold PLACEHOLDERS (\`cgph_…\`) that only work from this container through that proxy, on each secret's declared hosts: use them exactly like the real credential — the proxy swaps them in flight — and know that \`printenv\` shows nothing worth copying.`,
      "Personal secrets (this developer's own) are swapped only while their owner is working here and NO other person has an SSH session open in this channel; while one is, they are paused and the proxy answers 403 `another-person-ssh-session`. Do not retry or substitute another credential — say so.",
      `Outbound SSH has no route either: \`git\` over SSH already goes through \`${EGRESS_CONNECT_HELPER}\` (GIT_SSH_COMMAND; github.com:22, and only with Allow network on); for another \`ssh\` pass \`-o ProxyCommand='${EGRESS_CONNECT_HELPER} %h %p'\`. The proxy cannot add an SSH key.`,
    );
    if (egress.personalPaused) lines.push("Right now someone else's work is active in this channel (another person's SSH session, turn or background job, or a run nobody owns), so this developer's personal secrets are PAUSED.");
    if (egress.unprotected?.length) lines.push(`Unprotected (the RAW value is in the environment — no egress rule declares where it may be used): ${JSON.stringify(egress.unprotected)}.`);
    if (egress.withheld?.length) lines.push(`Withheld by the gateway's strict egress setting (not in the environment at all): ${JSON.stringify(egress.withheld)}.`);
  }
  lines.push("There is no chat thread behind this session: no background jobs, progress or approval cards; the developer answers your prompts in this terminal.", "");
  return lines.join("\n");
}

// Every session file sits under `<artifactDir>/ssh/users/<id>/`, which the container can write as
// the daemon's own uid. `base` is that artifact dir: below it nothing is resolved by path, so a
// link planted on `ssh`, `users`, the developer's directory or the file itself is replaced, never
// written through (shared-files.ts).
function writePrivate(base, file, body, mode = 0o600) {
  writeSharedFile(base, file, body, { mode });
}

// The access-only login file: the relayed token — under the egress proxy the channel's relay
// PLACEHOLDER (containerClaudeCredential) — and the real login's plan facts, never a refresh token.
export function renderAccessOnlyCredentials(relay) {
  return JSON.stringify({
    claudeAiOauth: {
      accessToken: String(relay.token),
      expiresAt: Number(relay.expiresAt) || 0,
      scopes: Array.isArray(relay.scopes) ? relay.scopes : [],
      subscriptionType: String(relay.subscriptionType || ""),
      rateLimitTier: String(relay.rateLimitTier || ""),
    },
  }, null, 2);
}

// VS Code Remote-SSH opens an empty window in the container's HOME, and its Open Folder dialog and
// terminal start there, so a developer had to climb out of /home/agent to reach the channel folder
// (QA-0925). `files.dialog.defaultPath` in the REMOTE machine settings is what that dialog starts in
// when the window has no recent folder. Merge-only: the file is the channel's own VS Code state
// (VS Code writes to it too), a sidecar remembers the value WE wrote so a changed work folder moves
// it, and a value the developer set themselves — or a file that is not plain JSON — is left alone.
// argv[1] = settings file, argv[2] = sidecar, argv[3] = the channel work folder.
export const VSCODE_MACHINE_SETTINGS = "/home/agent/.vscode-server/data/Machine/settings.json";
export const VSCODE_FOLDER_SEED = `
const fs = require("node:fs");
const path = require("node:path");
const [file, sidecar, folder] = process.argv.slice(1);
const key = "files.dialog.defaultPath";
let config = {};
try { config = JSON.parse(fs.readFileSync(file, "utf8")); }
catch (error) { if (error.code !== "ENOENT") process.exit(0); }
if (!config || typeof config !== "object" || Array.isArray(config)) process.exit(0);
let ours = "";
try { ours = fs.readFileSync(sidecar, "utf8").trim(); } catch {}
const current = config[key];
if (current !== undefined && current !== ours) process.exit(0);
if (current === folder && ours === folder) process.exit(0);
config[key] = folder;
fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
const temporary = file + ".cg-" + process.pid;
fs.writeFileSync(temporary, JSON.stringify(config, null, "\\t") + "\\n", { mode: 0o600 });
fs.renameSync(temporary, file);
fs.writeFileSync(sidecar, folder + "\\n", { mode: 0o600 });
`;

// Codex's half of a prepared session (codex-args.sh + its bundle, in the developer's 0700 dir):
// exactly the `-c mcp_servers.*` / `apps.*` overrides a chat turn's Codex gets, with the gateway
// capability in a 0600 bundle — never in argv. The Composio/Make servers are relayed by the
// daemon (the `remote-mcp` socket service) exactly as in a turn, so the bundle holds the capability
// and nothing else, no headers helper is written, and the relay registration made when the
// capability was minted lives as long as the capability (SSH_CAPABILITY_TTL_MS); a refresh mints a
// fresh jti and registers again, the old one simply expires. The sandbox, approval and model flags of a turn are NOT carried: the
// developer drives an interactive Codex and answers its prompts themselves.
export function renderCodexArgsScript(overrides) {
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  const pairs = overrides.map((value) => `-c ${quote(value)}`).join(" ");
  return `# Generated by ChannelGate — this SSH session's Codex MCP overrides; sourced by the codex wrapper.\nset -- ${pairs} "$@"\n`;
}
export function codexSessionOverrides(args) {
  const out = [];
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] !== "-c") continue;
    const value = String(args[i + 1]);
    if (value.startsWith("mcp_servers.") || value.startsWith("apps.") || value.startsWith("analytics.")) out.push(value);
  }
  return out;
}

// ── Which Codex license the terminal's `codex` is ─────────────────────────────────────────────
// A turn runs on a LICENSE: its container run is pointed at that license's own directory and is
// handed that license's own relayed credential (run.js, engine-target.js). A session's `codex` is
// the same license, decided the same way, or the developer's terminal is on a different account
// than the channel they are sitting in:
//  • the license the channel is set to — its own engine, else the gateway default — when that is a
//    Codex license the channel may use, a sign-in or an API/cloud license alike;
//  • otherwise (a Claude channel, or a license the channel may no longer use) the channel's Codex
//    sign-in: the gateway's own when the channel may use it, else the first sign-in license it may;
//  • otherwise the first API/cloud license it may use — as a harness picked by name does in chat
//    (`primaryLicenseOf`) — and "" when the channel may use no Codex license at all.
// "May use" is `selectableLicenses`: registered, switched on, admitted by the channel's approved
// harnesses and available in this conversation — nothing a session can widen.
const isSignInLicense = (id) => !isProviderKind(licenseKindOfId(id)?.id);
export function sshCodexLicense(meta = {}, { gatewayEngine = getEngine() } = {}) {
  const usable = selectableLicenses("codex", meta);
  const selected = [meta?.engine, gatewayEngine].find((id) => isEngineId(id)) || "";
  if (usable.includes(selected)) return selected;
  const signIns = usable.filter(isSignInLicense);
  if (signIns.length) return signIns.includes("codex") ? "codex" : signIns[0];
  return usable[0] || "";
}

// The model an API/cloud license's `codex` starts on. A sign-in's terminal keeps the CLI's own
// default and the developer picks in the TUI; so does a license with an open catalog (OpenAI's own
// API). A license whose list is the WHOLE catalog (a custom server, a cloud route) serves nothing
// the CLI would pick by itself, so it starts on what a turn would: the channel's model when this
// license lists it, else the license's default, else its first listed model. `-m` still wins.
export function sshCodexModel(license, meta = {}) {
  const adapter = adapterFor(license);
  if (!adapter?.modelListClosed) return "";
  return [meta?.model, getDefaultModel(license)].find((model) => model && modelBelongsToEngine(model, license)) || adapter.models?.[0]?.value || "";
}

// ── Which Claude license the terminal's `claude` is ────────────────────────────────────────────
// The gateway's own Claude login, as it has always been (the relayed token and the access-only
// login file below), in every channel that may use it — except a channel that is SET to an added
// Claude license it may use: its own engine, else the gateway default. That channel's turns run on
// another account or another server, and so does its terminal. A license that can be selected but
// not placed in a terminal (a shipped provider harness) keeps the gateway's own too.
// A channel whose approved list leaves the gateway's own login out never gets it: its terminal is
// an added Claude license it may use (a sign-in before a keyed one, as for Codex), else "" — no
// Claude license at all, and `claude` there is signed out and says why.
export function sshClaudeLicense(meta = {}, { gatewayEngine = getEngine() } = {}) {
  const placeable = selectableLicenses("claude", meta).filter((id) => !isDefaultLicense(id) && typeof adapterFor(id)?.terminalAccess === "function");
  const selected = [meta?.engine, gatewayEngine].find((id) => isEngineId(id)) || "";
  if (placeable.includes(selected)) return selected;
  if (isChannelEngineApproved(meta, "claude")) return "claude";
  return placeable.find(isSignInLicense) || placeable[0] || "";
}
export const SSH_NO_CLAUDE_LICENSE = "no Claude license is usable in this channel — claude in this session is not signed in";

// claude-login.sh, in the developer's 0700 dir and sourced by the `claude` wrapper after the
// session's secrets — written only when the session's license is not the gateway's own login:
//  • every name a turn on that license drops is dropped (`claudeProviderEnvStrip`), so no key,
//    endpoint or cloud route from the developer's secrets stands in for the license;
//  • `claude` runs in the license's own directory, whatever the shell carried: another
//    directory's transcripts and sign-in are another license's;
//  • the license's environment is applied — whose credential is the channel's PLACEHOLDER, never
//    a key or a token — and a license with a closed catalog starts on a model it serves (the
//    developer's own `--model` comes later and wins).
// `notice` is printed when the license could not be placed: `claude` then asks to sign in, and the
// developer should know why before they sign a personal account in.
export function renderClaudeLoginScript({ home = "", env = {}, unset = [], unsetPrefixes = [], model = "", notice = "" }) {
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  const names = unset.filter((name) => SHELL_NAME.test(name));
  const prefixes = unsetPrefixes.filter((prefix) => SHELL_NAME.test(prefix));
  const entries = Object.entries({ ...env, ...(home ? { CLAUDE_CONFIG_DIR: home } : {}) }).filter(([name, value]) => SHELL_NAME.test(name) && value !== undefined && value !== null && value !== "");
  return [
    "# Generated by ChannelGate — which Claude license this SSH session's claude is; sourced by the claude wrapper.",
    ...(names.length ? [`unset ${names.join(" ")}`] : []),
    ...prefixes.map((prefix) => `for cg_name in $(env | sed -n 's/^\\(${prefix}[A-Za-z0-9_]*\\)=.*/\\1/p'); do unset "$cg_name"; done; unset cg_name`),
    ...entries.map(([name, value]) => `${name}=${quote(value)}; export ${name}`),
    ...(model ? [`set -- --model ${quote(model)} "$@"`] : []),
    ...(notice ? [`printf 'claude: %s\\n' ${quote(notice)} >&2`] : []),
    "",
  ].join("\n");
}

// Place an added Claude license for a terminal. → { problem, access }: its adapter's
// `terminalAccess` (engines/license-adapters.js) — the environment its turn gets, with the
// channel's placeholder — or why not. Never replaced by the gateway's own login: the developer is
// told, and `claude` there is signed out.
async function placeClaudeLicense(target, license, meta) {
  const model = [meta?.model, getDefaultModel(license)].find((value) => value && modelBelongsToEngine(value, license)) || "";
  const access = await Promise.resolve().then(() => adapterFor(license).terminalAccess(target, { model })).catch((error) => ({ problem: String(error?.message || error) }));
  if (access.problem) return { problem: `${String(access.problem).replace(/\.$/, "")} — claude in this session is not signed in`, access: null };
  // A list that is the license's whole catalog serves nothing the CLI would pick by itself.
  return { problem: "", access: { ...access, model: adapterFor(license).modelListClosed ? access.model || "" : "" } };
}

// codex-login.sh, in the developer's 0700 dir and sourced by the `codex` wrapper on its own — it
// needs none of the session's other files, so a session whose tools could not be prepared still
// runs `codex` in the selected license's directory (signed out there, never signed in elsewhere).
// It does what a turn's environment does (engines/codex.js buildCodexEnv/buildCodexArgs):
//  • CODEX_HOME is the license's directory in this channel's HOME. A session's environment
//    carries no CODEX_HOME of its own (ssh-access.js) — the container's is a create-time fact, the
//    license the channel ran on when the container was first created — so one that IS set was
//    typed by the developer (the footer's Resume command names its session's directory) and wins;
//  • a dedicated sign-in reads its file store and inherits no OpenAI key, endpoint, organization
//    or project from the developer's secrets;
//  • an API/cloud license (`routing`, the adapter's `terminalRouting`) gets what its turn gets:
//    the names its provider's SDK would read instead are dropped (`unsetPrefixes`), its `-c`
//    provider overrides and its environment are applied — whose credential is the channel's
//    PLACEHOLDER, never a key — and only in the license's OWN directory: a `codex` the developer
//    pointed at another directory is another license's and gets neither.
// `notice` is printed when the license could not be placed: `codex` then asks to sign in, and the
// developer should know why before they sign a personal account in.
const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export function renderCodexLoginScript({ home = "", fileStore = false, unset = [], unsetPrefixes = [], routing = null, notice = "" }) {
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  const prefixes = unsetPrefixes.filter((prefix) => SHELL_NAME.test(prefix));
  const env = Object.entries(routing?.env || {}).filter(([name, value]) => SHELL_NAME.test(name) && value !== undefined && value !== null && value !== "");
  const config = [...(routing?.config || []), ...(routing?.model ? [`model=${JSON.stringify(String(routing.model))}`] : [])];
  return [
    "# Generated by ChannelGate — which Codex license this SSH session's codex is; sourced by the codex wrapper.",
    'if [ -z "${CODEX_HOME:-}" ]; then',
    // No license the channel may use: there is no directory to name, only the reason to give.
    ...(home ? [`  CODEX_HOME=${quote(home)}; export CODEX_HOME`] : []),
    `  ${notice ? `printf 'codex: %s\\n' ${quote(notice)} >&2` : ":"}`,
    "fi",
    ...(unset.length ? [`unset ${unset.join(" ")}`] : []),
    // Names are matched from `env`'s own output; a line inside a multi-line value can only add a
    // well-formed name that is not set, which `unset` ignores.
    ...prefixes.map((prefix) => `for cg_name in $(env | sed -n 's/^\\(${prefix}[A-Za-z0-9_]*\\)=.*/\\1/p'); do unset "$cg_name"; done; unset cg_name`),
    ...(home && routing && (env.length || config.length) ? [
      `if [ "\${CODEX_HOME:-}" = ${quote(home)} ]; then`,
      ...env.map(([name, value]) => `  ${name}=${quote(value)}; export ${name}`),
      ...(config.length ? [`  set -- ${config.map((value) => `-c ${quote(value)}`).join(" ")} "$@"`] : []),
      "fi",
    ] : []),
    ...(fileStore ? [`set -- -c ${quote('cli_auth_credentials_store="file"')} "$@"`] : []),
    "",
  ].join("\n");
}

// Place the selected license's credential. → { problem: "" | why not, routing: null | what an
// API/cloud license's `codex` is started with }. Exactly a turn's rule (engines/codex.js runCodex,
// engines/license-adapters.js): a dedicated or channel-account sign-in is always the access-only
// relay file, and says so itself when the egress proxy is not this container's network; the
// gateway's own is relayed behind the proxy and is the mounted shared file in the legacy bridge
// mode, where there is nothing to write; an API/cloud license is its adapter's routing with the
// channel's placeholder, and a problem wherever only the real key would work.
export async function placeCodexLicense(target, license, meta, installCodexLogin) {
  if (!isSignInLicense(license)) {
    const adapter = adapterFor(license);
    if (typeof adapter?.terminalRouting !== "function") return { problem: `${licenseLabel(license)} cannot run in a terminal — codex in this session is not signed in`, routing: null };
    const routing = await Promise.resolve().then(() => adapter.terminalRouting(target)).catch((error) => ({ problem: String(error?.message || error) }));
    if (routing.problem) return { problem: `${String(routing.problem).replace(/\.$/, "")} — codex in this session is not signed in`, routing: null };
    return { problem: "", routing: { ...routing, model: sshCodexModel(license, meta) } };
  }
  const own = isDedicatedCodex(target.meta) || isChannelCodex(target.meta);
  if (!own && target.container?.credentialMode?.codex !== "relay") return { problem: "", routing: null };
  const problem = await Promise.resolve().then(() => installCodexLogin(target)).catch((error) => String(error?.message || error));
  return { problem: problem ? `Codex sign-in not placed: ${problem}` : "", routing: null };
}

// `target` is the SELECTED LICENSE's target (engineRuntimeTarget) and `engine` that license.
async function prepareCodexSessionFiles({ base, target, engine, userDir, integrations, meta, clean, entry, user, threadKey, now, buildMcpRuntime, listMcps }) {
  const allowed = meta[requireAdapter(engine).mcpMetaKey] || [];
  // Minted for Codex: the capability names the engine that holds it.
  const runtime = await buildMcpRuntime({
    clean, engine, target, allowedMcps: allowed, pluginRuntime: null, fingerprintNow: now(),
    composioUserEndpoint: integrations.composioUserEndpoint, composioEndpoint: integrations.composioEndpoint,
    composioUserToken: integrations.composioUserToken, composioToken: integrations.composioToken,
    makeToolboxUrl: integrations.makeToolboxUrl, makeToolboxKey: integrations.makeToolboxKey, customMcps: integrations.customMcps || {},
    channelId: entry.channelId, slug: entry.slug, authorId: user.id, threadKey, origin: SSH_SESSION_ORIGIN,
    progressReport: false, principalTrusted: true,
    gatewayFsRoot: allowedFsRoot(), gatewayWorkspaceRoot: workspaceRoot(),
    toolset: SSH_TOOLSET, ttlMs: SSH_CAPABILITY_TTL_MS,
  });
  const policy = codexMcpPolicyFor(await listMcps(engine === "codex-channel" ? entry.channelId : ""), allowed);
  for (const server of policy.servers) if (server.enabled && !server.definition) server.enabled = false;
  const gatewayCapability = runtime.gatewayCapability || "";
  const bundle = codexSecretBundle({
    isolated: isIsolatedTarget(target),
    gatewayCapability,
    composioUserToken: integrations.composioUserToken || "",
    composioToken: integrations.composioToken || "",
    makeToolboxKey: integrations.makeToolboxKey || "",
    customMcps: integrations.customMcps || {},
  });
  const secretBundlePath = !clean && Object.values(bundle).some(Boolean) ? path.join(userDir, "codex-secrets.json") : "";
  if (secretBundlePath) writePrivate(base, secretBundlePath, JSON.stringify(bundle));
  else removeSharedPath(base, path.join(userDir, "codex-secrets.json")); // Lean: no stale tokens
  const headerHelpers = [];
  const args = buildCodexArgs({
    prompt: "", sessionId: "", isNewSession: true, cwd: target.workDir || "/", dangerouslySkip: false, writable: true, clean,
    composioUserEndpoint: integrations.composioUserEndpoint, composioEndpoint: integrations.composioEndpoint,
    composioUserToken: integrations.composioUserToken, composioToken: integrations.composioToken,
    makeToolboxUrl: integrations.makeToolboxUrl, makeToolboxKey: integrations.makeToolboxKey, customMcps: integrations.customMcps || {},
    secretBundlePath, codexMcpPolicy: policy, gatewayCapability, gatewayFsRoot: allowedFsRoot(), gatewayWorkspaceRoot: workspaceRoot(),
    target, outFile: "/dev/null", headerHelpers,
  });
  for (const spec of headerHelpers) {
    writePrivate(base, spec.path, headerHelperSource({ ...spec, bundlePath: secretBundlePath }), 0o700);
  }
  const overrides = [...codexSessionOverrides(args), `tui.status_line=${JSON.stringify(SSH_CODEX_STATUS_LINE)}`];
  writePrivate(base, path.join(userDir, "codex-args.sh"), renderCodexArgsScript(overrides));
  const servers = [...new Set(overrides.filter((v) => v.startsWith("mcp_servers.")).map((v) => v.split(".")[1]))];
  return { ready: true, mcpServers: servers.sort(), reason: "", relayJti: runtime.relayJti || "" };
}

// ── Which Antigravity license the terminal's `agy` is ──────────────────────────────────────────
// Only the personal Google sign-in is available in this build, so only those licenses are placed.
// A session copies the license's REAL sign-in into the container and opens Google's endpoints for
// the channel while it lives, so `agy` is prepared only where the conversation is SET to
// Antigravity, never merely because a license would be admitted there:
//  • the channel's own selection — its engine and its license pool, or, with no engine of its own,
//    the gateway default's — names an Antigravity sign-in license (a pool of "any" on an
//    Antigravity license names every one); or
//  • its Approved harnesses EXPLICITLY name such a license or the Antigravity harness entry
//    (`harness:<id>`). An unset list admits everything and approves nothing in particular.
// Of those, only licenses the channel may use count (`selectableLicenses`: added, switched on,
// admitted by the approved harnesses, available in this conversation). The license the channel is
// set to wins when it is one of them; otherwise the first signed-in one, else the first one (whose
// wrapper then names the terminal command). "" when none: `agy` then refuses (SSH_AGY_NOT_USED).
const AGY_HARNESS = LICENSE_KINDS[AGY_LOGIN_KIND]?.harness || "";
export const SSH_AGY_NOT_USED = "This conversation does not use Antigravity; an admin can select an Antigravity license for it in the conversation's settings.";
function agySelection(meta, { gatewayEngine, gatewayPool }) {
  const own = isEngineId(meta?.engine);
  const engine = own ? meta.engine : gatewayEngine;
  if (!isEngineId(engine) || harnessOf(engine) !== AGY_HARNESS) return [];
  const pool = readLicensePool(own ? meta?.licensePool : gatewayPool);
  const rest = pool === LICENSE_POOL_ANY ? licensesOfHarness(AGY_HARNESS) : pool || [];
  return [engine, ...rest.filter((id) => harnessOf(id) === AGY_HARNESS)];
}
function agyExplicitlyApproved(meta) {
  const policy = meta?.approvedEngines;
  if (!Array.isArray(policy)) return [];
  if (policy.includes(harnessPolicyEntry(AGY_HARNESS))) return licensesOfHarness(AGY_HARNESS);
  return policy.filter((id) => typeof id === "string" && isEngineId(id) && harnessOf(id) === AGY_HARNESS);
}
export function sshAgyLicense(meta = {}, { gatewayEngine = getEngine(), gatewayPool = getEnginePool() } = {}) {
  if (!AGY_HARNESS) return "";
  const usable = new Set(selectableLicenses(AGY_HARNESS, meta).filter((id) => isAgyLoginLicense(id)));
  const selected = agySelection(meta, { gatewayEngine, gatewayPool });
  const candidates = [...new Set([...selected, ...agyExplicitlyApproved(meta)])].filter((id) => usable.has(id));
  if (selected.length && candidates.includes(selected[0])) return selected[0];
  return candidates.find((id) => agyLoginState(id) === "signed-in") || candidates[0] || "";
}
// Whether this gateway has any Antigravity sign-in license at all: without one there is nothing a
// session could be told to select, and `agy` is left as the image ships it.
const agyLicensesExist = () => Boolean(AGY_HARNESS) && licensesOfHarness(AGY_HARNESS).some((id) => isAgyLoginLicense(id));

// The `agy` an SSH session runs, written to ~/.local/bin ahead of the image's binary on the PATH.
// In an SSH session whose files the gateway prepared (agy-login.sh in the developer's dir) it
// sources the developer's secrets and the proxy environment, then agy-login.sh — which drops every
// name that could pick another Google account or server, and names the session home — and starts
// the PINNED binary in that home through cg-agy. Anything else (an editor attach, a shell with no
// prepared session) falls straight through to the pinned binary: no session home, no sign-in.
export function renderAgyWrapper({ usersDir, launcher = CONTAINER_AGY_LAUNCHER, agyBin = CONTAINER_AGY }) {
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  return [
    "#!/bin/sh",
    "# Generated by ChannelGate — the agy an SSH session in this channel runs (docs/SSH-ACCESS.md).",
    `d=${quote(usersDir)}/"\${CG_SSH_USER:-}"`,
    'if [ -n "${CG_SSH_USER:-}" ] && [ -r "$d/agy-login.sh" ]; then',
    '  if [ -r "$d/env" ]; then set -a; . "$d/env"; set +a; fi',
    '  cg_agy_home=""',
    // After the secrets, so no key, project or endpoint from them picks the account.
    '  . "$d/agy-login.sh"',
    '  [ -n "$cg_agy_home" ] || exit 1',
    `  exec ${quote(launcher)} "$cg_agy_home" -- ${quote(agyBin)} "$@"`,
    "fi",
    `exec ${quote(agyBin)} "$@"`,
    "",
  ].join("\n");
}

// agy-login.sh, in the developer's 0700 dir and sourced by the `agy` wrapper after the session's
// secrets. Placed: the identity names a turn strips (engines/agy-env.ts) are dropped, the browser
// opener is disabled, the pinned binary never updates itself, `--settings` is a turn's, and
// `cg_agy_home` names the session home. Not placed: the reason, and the wrapper stops.
export function renderAgyLoginScript({ home = "", notice = "" }) {
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  if (!home) {
    return [
      "# Generated by ChannelGate — why this SSH session's agy cannot start; sourced by the agy wrapper.",
      `printf 'agy: %s\\n' ${quote(notice || "Antigravity is not prepared in this session")} >&2`,
      "exit 1",
      "",
    ].join("\n");
  }
  return [
    "# Generated by ChannelGate — which Antigravity license this SSH session's agy is; sourced by the agy wrapper.",
    `unset ${AGY_IDENTITY_STRIP.join(" ")}`,
    ...AGY_IDENTITY_STRIP_PREFIXES.filter((prefix) => SHELL_NAME.test(prefix)).map((prefix) => `for cg_name in $(env | sed -n 's/^\\(${prefix}[A-Za-z0-9_]*\\)=.*/\\1/p'); do unset "$cg_name"; done; unset cg_name`),
    "BROWSER=/bin/false; export BROWSER",
    "AGY_CLI_DISABLE_AUTO_UPDATE=true; export AGY_CLI_DISABLE_AUTO_UPDATE",
    `cg_agy_home=${quote(home)}`,
    `set -- ${quote(`--settings=${JSON.stringify(agySettings(null))}`)} "$@"`,
    "",
  ].join("\n");
}

// One developer's Antigravity session home per container, kept across refreshes (a running agy
// holds it as its HOME, and may have refreshed the sign-in copy in it): a refresh rewrites only its
// MCP files. → { license, run }.
const sessionAgyHomes = new Map();
// agy-run-home.ts's bundle the secret bridge reads, relative to the home.
const AGY_SESSION_SECRETS = ".channelgate-run/mcp-secrets.json";

async function dropAgySessionHome(key) {
  const held = sessionAgyHomes.get(key);
  if (!held) return;
  sessionAgyHomes.delete(key);
  // A refreshed sign-in goes back to the license first (agy-login.ts: the newer-expiry rule), then
  // the home — the copy, the capability and the MCP files — goes.
  try { await settleAgyRunHome(held.run.home); } catch { /* never throws; bookkeeping */ }
  try { held.run.sweep(); } catch { /* the next attempt's stale sweep is the backstop */ }
}

// Antigravity's half of a prepared session. `null` when this gateway has no Antigravity sign-in
// license at all (nothing is written); else what `agy` here is. A conversation that is not set to
// Antigravity (sshAgyLicense "") gets only the refusing wrapper: no session home, no sign-in copy,
// no Google endpoints — and any earlier home is settled and removed.
async function prepareAgySessionFiles({ base, target, entry, meta, user, userDir, integrations, clean, threadKey, now, buildMcpRuntime, exec }) {
  const key = relayKey(target, user.id);
  const loginFile = path.join(userDir, "agy-login.sh");
  const license = sshAgyLicense(meta);
  if (!license && !agyLicensesExist()) {
    await dropAgySessionHome(key);
    removeSharedPath(base, loginFile);
    return null;
  }
  const refuse = async (reason) => {
    await dropAgySessionHome(key);
    writePrivate(base, loginFile, renderAgyLoginScript({ notice: reason.slice(0, 300) }));
    return { ready: false, license, reason: reason.slice(0, 160), mcpServers: [], relayJti: "" };
  };
  try {
    await exec(["exec", "-i", target.container.name, "sh", "-c", "umask 077; mkdir -p /home/agent/.local/bin; cat > /home/agent/.local/bin/agy; chmod 700 /home/agent/.local/bin/agy"],
      { input: renderAgyWrapper({ usersDir: sshUsersDir(target) }) });
  } catch (error) {
    return refuse(`Antigravity not prepared: ${String(error?.message || error)}`);
  }
  if (!license) return refuse(SSH_AGY_NOT_USED);
  if (agyLoginState(license) !== "signed-in") return refuse(agyLoginMissingMessage(license));
  // Minted for this license: the capability names the engine that holds it.
  const runtime = await buildMcpRuntime({
    clean, engine: license, target, allowedMcps: meta[requireAdapter(license).mcpMetaKey] || [], pluginRuntime: null, fingerprintNow: now(),
    composioUserEndpoint: integrations.composioUserEndpoint, composioEndpoint: integrations.composioEndpoint,
    composioUserToken: integrations.composioUserToken, composioToken: integrations.composioToken,
    makeToolboxUrl: integrations.makeToolboxUrl, makeToolboxKey: integrations.makeToolboxKey, customMcps: integrations.customMcps || {},
    channelId: entry.channelId, slug: entry.slug, authorId: user.id, threadKey, origin: SSH_SESSION_ORIGIN,
    progressReport: false, principalTrusted: true,
    gatewayFsRoot: allowedFsRoot(), gatewayWorkspaceRoot: workspaceRoot(),
    toolset: SSH_TOOLSET, ttlMs: SSH_CAPABILITY_TTL_MS,
  });
  const helperCommand = target.runtime?.helperCommand;
  const secretBridge = isIsolatedTarget(target) && typeof helperCommand === "function" ? helperCommand(target, "secret-env-bridge") : null;
  let held = sessionAgyHomes.get(key);
  if (held && held.license !== license) {
    await dropAgySessionHome(key);
    held = null;
  }
  let rejected = [];
  try {
    if (held) {
      // agy reads its MCP config once at start: a running agy keeps what it started with.
      const mapping = agyMcpConfig(runtime.mcpConfigJson, { clean, secretBridge, bundlePath: path.join(held.run.home, AGY_SESSION_SECRETS) });
      if (Object.keys(mapping.secrets).length) writePrivate(base, path.join(held.run.home, AGY_SESSION_SECRETS), JSON.stringify(mapping.secrets));
      else removeSharedPath(base, path.join(held.run.home, AGY_SESSION_SECRETS));
      writePrivate(base, held.run.configFile, `${JSON.stringify(mapping.config, null, 2)}\n`);
      rejected = mapping.rejected;
    } else {
      // No hook: interactive agy asks the person at the terminal, who holds the channel's SSH grant.
      const run = createAgyRunHome({ artifactDir: base, mcpConfigJson: runtime.mcpConfigJson, clean, hook: null, secretBridge });
      try {
        seedAgyRunHome(run, license, { target });
      } catch (error) {
        try { run.sweep(); } catch { /* the stale sweep is the backstop */ }
        if (runtime.relayJti) releaseRemoteMcps(runtime.relayJti);
        return refuse(String(error?.message || error));
      }
      held = { license, run };
      sessionAgyHomes.set(key, held);
      rejected = run.rejected;
    }
  } catch (error) {
    if (runtime.relayJti) releaseRemoteMcps(runtime.relayJti);
    return refuse(`Antigravity not prepared: ${String(error?.message || error)}`);
  }
  writePrivate(base, loginFile, renderAgyLoginScript({ home: held.run.home }));
  const servers = Object.keys(JSON.parse(runtime.mcpConfigJson || "{}").mcpServers || {}).filter((name) => !rejected.some((drop) => drop.name === name));
  return { ready: true, license, reason: "", mcpServers: servers.sort(), relayJti: runtime.relayJti || "" };
}

/**
 * Prepare (or refresh) one developer's session in one channel. Every step past the relay is best
 * effort and REPORTED, never fatal: a session with plain Claude beats no session, and the status
 * line tells the developer what they did not get. Returns what the session has.
 */
export async function prepareSshSession({ target, entry, meta = {}, user, cliBin, log = console }, {
  runCommand = null,
  installRelay = installVscodeClaudeRelay,
  installClaudeWrapper = installSshClaudeWrapper,
  clearEditorToken = clearVscodeClaudeRelay,
  resolveIntegrations = resolveRunIntegrations,
  buildMcpRuntime = buildEngineMcpRuntime,
  resolveEnv = resolveEgressRunEnv,
  buildLockdown = buildSettings,
  readAccount = readDaemonClaudeAccount,
  now = Date.now,
  listCodexMcps = (channelId = "") => listEngineMcps("codex", { channelId }).catch(() => []),
  installCodexWrapper = installSshCodexWrapper,
  installCodexLogin = installRelayedCodexLogin,
  prepareSkills = prepareSessionSkills,
} = {}) {
  const slug = entry.slug;
  const userDir = sshUserDir(target, user.id);
  const usersDir = sshUsersDir(target);
  const base = target.artifactDir;
  const exec = async (args, options) => {
    if (runCommand) return runCommand(cliBin, args, options);
    const { spawn } = await import("node:child_process");
    return new Promise((resolve, reject) => {
      const child = spawn(cliBin, args, { stdio: [options?.input ? "pipe" : "ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`${args[0]} exited ${code}: ${stderr.trim().slice(0, 200)}`)));
      if (options?.input) child.stdin.end(options.input);
    });
  };

  // 1. Which Claude license `claude` is here (sshClaudeLicense), and its login — the one step that
  // must succeed. The gateway's own: the relay (token file + wrapper + onboarding); what the
  // container receives is the CONTAINER form of the login, the channel's relay placeholder under
  // the egress proxy (idempotent, so an installer that already converted it is unaffected). An
  // added license: the wrapper alone — the gateway's own login is neither resolved nor needed —
  // and that license's placeholder in the developer's claude-login.sh (3a below).
  const claudeLicense = sshClaudeLicense(meta);
  const claudeSeat = { home: "", access: null, reason: "" };
  let relay = {};
  let claude;
  if (isDefaultLicense(claudeLicense)) {
    const relayed = await installRelay(target, cliBin, { usersDir, channelId: entry.channelId, ...(runCommand ? { runCommand } : {}) });
    relay = relayed.relay?.token ? containerClaudeCredential({ target, relay: relayed.relay, channelId: entry.channelId }) : (relayed.relay || {});
    claude = { relayed: true, source: relayed.source || "", reason: "", account: false, license: "claude" };
  } else if (!claudeLicense) {
    // No Claude license this channel may use: the wrapper alone, a claude-login.sh that drops
    // every credential name and says why, and nothing of the gateway's own login an earlier
    // session left — the editor token file and the access-only login file are both its.
    await installClaudeWrapper(target, cliBin, { usersDir, ...(runCommand ? { runCommand } : {}) });
    claudeSeat.reason = SSH_NO_CLAUDE_LICENSE;
    claude = { relayed: false, source: "", reason: SSH_NO_CLAUDE_LICENSE, account: false, license: "" };
    log?.warn?.(`[ssh] ${slug}/${user.id}: ${SSH_NO_CLAUDE_LICENSE}`);
    try { clearEditorToken(target); } catch { /* nothing to remove */ }
    try {
      await exec(["exec", target.container.name, "sh", "-c", `rm -f ${CLAUDE_CREDENTIALS_FILE} ${CLAUDE_CREDENTIALS_FILE}.cg-tmp`]);
      await exec(["exec", target.container.name, "node", "-e", CLAUDE_ACCOUNT_SEED, CLAUDE_ONBOARDING_FILE, "-"]);
    } catch { /* the egress proxy refuses whatever is left */ }
  } else {
    await installClaudeWrapper(target, cliBin, { usersDir, ...(runCommand ? { runCommand } : {}) });
    claudeSeat.home = licenseContainerDir(claudeLicense, target.container?.home);
    // The channel is the session's, whatever the stored record says: it is what the placeholder
    // is bound to.
    const placed = await placeClaudeLicense({ ...target, meta: { ...(target.meta || meta), channelId: entry.channelId } }, claudeLicense, meta);
    claudeSeat.access = placed.access;
    claudeSeat.reason = placed.problem;
    claude = { relayed: !placed.problem, source: claudeLicense, reason: placed.problem.slice(0, 300), account: false, license: claudeLicense };
    if (placed.problem) log?.warn?.(`[ssh] ${slug}/${user.id}: ${placed.problem}`);
    // Best effort, as for the gateway's own login: without it an interactive claude in a fresh
    // directory greets the developer with first-run onboarding.
    else try { await exec(["exec", target.container.name, "node", "-e", CLAUDE_ONBOARDING_SEED, `${claudeSeat.home}/.claude.json`]); } catch { /* never block a session on Claude's first-run flag */ }
  }
  const writeClaudeLogin = () => {
    const file = path.join(userDir, "claude-login.sh");
    if (isDefaultLicense(claudeLicense)) return removeSharedPath(base, file);
    const strip = claudeProviderEnvStrip(claudeSeat.access?.env || null);
    writePrivate(base, file, renderClaudeLoginScript({
      home: claudeSeat.home, env: claudeSeat.access?.env || {}, unset: strip.names, unsetPrefixes: strip.prefixes,
      model: claudeSeat.access?.model || "", notice: claudeSeat.reason.slice(0, 300),
    }));
  };

  // 2. The account-shaped login: an access-only credentials file + the operator's account record.
  if (relay.token) {
    try {
      const configDir = path.posix.dirname(CLAUDE_CREDENTIALS_FILE);
      await exec(["exec", "-i", target.container.name, "sh", "-c",
        `umask 077; mkdir -p ${configDir}; cat > ${CLAUDE_CREDENTIALS_FILE}.cg-tmp && mv -f ${CLAUDE_CREDENTIALS_FILE}.cg-tmp ${CLAUDE_CREDENTIALS_FILE}`],
      { input: renderAccessOnlyCredentials(relay) });
      const account = readAccount(relay.login);
      if (account) await exec(["exec", target.container.name, "node", "-e", CLAUDE_ACCOUNT_SEED, CLAUDE_ONBOARDING_FILE, JSON.stringify(account)]);
      claude.account = true;
    } catch (error) {
      claude.reason = `account login not written (${String(error?.message || error).slice(0, 120)}); the relayed token is used instead`;
      log?.warn?.(`[ssh] ${slug}/${user.id}: ${claude.reason}`);
    }
  }

  // 2b. VS Code lands in the channel folder, not the container HOME. Best effort: a failure only
  // costs the developer a few clicks, so it is logged and never blocks the session.
  if (target.workDir) {
    try {
      await exec(["exec", target.container.name, "node", "-e", VSCODE_FOLDER_SEED,
        VSCODE_MACHINE_SETTINGS, `${VSCODE_MACHINE_SETTINGS}.cg-default-folder`, String(target.workDir)]);
    } catch (error) {
      log?.warn?.(`[ssh] ${slug}/${user.id}: VS Code start folder not set (${String(error?.message || error).slice(0, 120)})`);
    }
  }

  // 3. The turn-equivalent files: lockdown, MCP payload, run environment.
  const clean = Boolean(meta.cleanMode);
  const adapter = requireAdapter("claude");
  const threadKey = sshSessionThreadKey(user.id);
  // `codex`: Codex gets the same session as Claude (QA-0925: over SSH it had no gateway MCP, no
  // Composio and no secrets). Best effort and separate from `problems`: a Codex failure never costs
  // the developer the Claude session.
  // `agy`: null when the channel may use no Antigravity license (nothing prepared), else the same
  // shape as `codex`. Best effort like Codex.
  // `skills`: the plugin dirs `claude` is started with (ssh-skills.ts) — the channel's shared skill
  // plugin and this developer's own grants, as a turn by them here gets. Best effort like Codex.
  const result = { claude, toolset: SSH_TOOLSET, mcpServers: [], secrets: [], rejectedMcps: [], userDir, problems: [], codex: { ready: false, mcpServers: [], reason: "", license: "" }, agy: null, skills: { ready: false, pluginDirs: [], sharedSkills: [], userSkills: [], missing: [], reason: "" } };
  const relayJtis = [];
  ensureSharedDir(base, userDir);
  writeClaudeLogin();

  // 3a. Which Codex sign-in `codex` is here (sshCodexLicense): pointed at and placed BEFORE the
  // session's tools, and kept whatever happens to them — a `codex` that fell back to the plain CLI
  // would read whatever directory and sign-in an earlier license left in this HOME.
  const seat = { license: "", target: null, reason: "", routing: null };
  const writeCodexLogin = () => {
    if (!seat.target && !seat.reason) return removeSharedPath(base, path.join(userDir, "codex-login.sh"));
    const provider = Boolean(seat.license) && !isSignInLicense(seat.license);
    writePrivate(base, path.join(userDir, "codex-login.sh"), renderCodexLoginScript(seat.target ? {
      home: containerPaths(seat.target).codexHome,
      fileStore: isDedicatedCodex(seat.target.meta) || isChannelCodex(seat.target.meta) || provider,
      // An API/cloud license inherits no OpenAI key, endpoint, organization or project and none of
      // its provider's own SDK names, placed or not: `codex` there is that license or signed out.
      unset: provider ? OPENAI_ROUTING_NAMES : codexLoginEnvStrip(seat.target),
      unsetPrefixes: provider ? adapterFor(seat.license)?.terminalStripPrefixes || [] : [],
      routing: seat.routing,
      notice: seat.reason.slice(0, 300),
    } : { notice: seat.reason.slice(0, 300) }));
  };
  try {
    seat.license = sshCodexLicense(meta);
    if (seat.license) {
      // The channel is the session's, whatever the stored record says: it is what the relayed
      // credential is bound to.
      seat.target = engineRuntimeTarget({ ...target, meta: { ...(target.meta || meta), channelId: entry.channelId } }, seat.license);
      writeCodexLogin();
    }
    // Always: the same step installs `with-secrets`, which has nothing to do with Codex.
    await installCodexWrapper(target, cliBin, { runCommand: (bin, args, options) => exec(args, options) });
    if (seat.license) {
      const placed = await placeCodexLicense(seat.target, seat.license, meta, installCodexLogin);
      seat.reason = placed.problem;
      seat.routing = placed.routing;
    } else {
      seat.reason = "no Codex license is usable in this channel — codex in this session is not signed in";
    }
  } catch (error) {
    seat.reason = `Codex not prepared: ${String(error?.message || error)}`;
  }
  writeCodexLogin();
  const codexOff = (reason) => {
    result.codex = { ready: false, mcpServers: [], reason: String(reason).slice(0, 160), license: seat.license };
    for (const name of ["codex-args.sh", "codex-secrets.json"]) removeSharedPath(base, path.join(userDir, name));
    log?.warn?.(`[ssh] ${slug}/${user.id}: Codex session files not prepared — ${result.codex.reason}`);
  };
  if (seat.reason) codexOff(seat.reason);
  else result.codex.license = seat.license;
  try {
    const lockdown = await buildLockdown({ ...meta, _slug: slug }, { target });
    writePrivate(base, path.join(userDir, "settings.json"), `${JSON.stringify(withSshStatusline(base, lockdown, userDir), null, 2)}\n`);
  } catch (error) {
    result.problems.push(`lockdown: ${String(error?.message || error).slice(0, 160)}`);
  }
  try {
    const integrations = await resolveIntegrations({ meta, channelId: entry.channelId, authorId: user.id, threadKey, clean, untrustedPrincipal: false });
    const runtime = await buildMcpRuntime({
      clean, engine: "claude", target, allowedMcps: meta[adapter.mcpMetaKey] || [], pluginRuntime: null, fingerprintNow: now(),
      composioUserEndpoint: integrations.composioUserEndpoint, composioEndpoint: integrations.composioEndpoint,
      composioUserToken: integrations.composioUserToken, composioToken: integrations.composioToken,
      makeToolboxUrl: integrations.makeToolboxUrl, makeToolboxKey: integrations.makeToolboxKey, customMcps: integrations.customMcps || {},
      channelId: entry.channelId, slug, authorId: user.id, threadKey, origin: SSH_SESSION_ORIGIN,
      progressReport: false, principalTrusted: true,
      gatewayFsRoot: allowedFsRoot(), gatewayWorkspaceRoot: workspaceRoot(),
      toolset: SSH_TOOLSET, ttlMs: SSH_CAPABILITY_TTL_MS,
    });
    if (runtime.relayJti) relayJtis.push(runtime.relayJti);
    // The lockdown above could not know this developer's custom MCP servers yet; without them on
    // its allowlist Claude Code would drop them (src/gateway/custom-mcps.js).
    if (Object.keys(integrations.customMcps || {}).length) {
      // Names only: an SSH session is always the container, whose entry is the relay bridge.
      const lockdown = admitCustomMcpsInSettings(await buildLockdown({ ...meta, _slug: slug }, { target }), Object.keys(integrations.customMcps).map((name) => ({ name })));
      writePrivate(base, path.join(userDir, "settings.json"), `${JSON.stringify(withSshStatusline(base, lockdown, userDir), null, 2)}\n`);
    }
    writePrivate(base, path.join(userDir, "mcp.json"), runtime.mcpConfigJson);
    result.mcpServers = Object.keys(JSON.parse(runtime.mcpConfigJson).mcpServers || {});
    result.rejectedMcps = runtime.rejectedMcps || [];
    if (!seat.reason) {
      try {
        const { relayJti: codexRelayJti = "", ...codex } = await prepareCodexSessionFiles({ base, target: seat.target, engine: seat.license, userDir, integrations, meta, clean, entry, user, threadKey, now, buildMcpRuntime, listMcps: listCodexMcps });
        if (codexRelayJti) relayJtis.push(codexRelayJti);
        result.codex = { ...codex, license: seat.license };
      } catch (error) {
        codexOff(error?.message || error);
      }
    }
    try {
      const agy = await prepareAgySessionFiles({ base, target, entry, meta, user, userDir, integrations, clean, threadKey, now, buildMcpRuntime, exec });
      if (agy) {
        const { relayJti: agyRelayJti = "", ...rest } = agy;
        if (agyRelayJti) relayJtis.push(agyRelayJti);
        result.agy = rest;
        // A conversation that does not use Antigravity is the ordinary case, not a failure.
        if (rest.reason && rest.license) log?.warn?.(`[ssh] ${slug}/${user.id}: Antigravity session files not prepared — ${rest.reason}`);
      }
    } catch (error) {
      result.agy = { ready: false, mcpServers: [], reason: String(error?.message || error).slice(0, 160), license: "" };
      log?.warn?.(`[ssh] ${slug}/${user.id}: Antigravity session files not prepared — ${result.agy.reason}`);
    }
  } catch (error) {
    result.problems.push(`mcp: ${String(error?.message || error).slice(0, 160)}`);
  }
  // 3b. The skills a turn by this developer here gets, as `--plugin-dir`s (claude-plugins.sh). A
  // failure costs the session its granted skills, never the session: reported and logged.
  try {
    result.skills = await prepareSkills({ base, userDir, workDir: target.workDir || "", meta, user });
    if (result.skills.missing?.length) log?.warn?.(`[ssh] ${slug}/${user.id}: some granted skills could not be loaded: ${result.skills.missing.join(", ")}`);
  } catch (error) {
    result.skills = { ready: false, pluginDirs: [], sharedSkills: [], userSkills: [], missing: [], reason: String(error?.message || error).slice(0, 160) };
    try { removeSharedPath(base, path.join(userDir, SSH_CLAUDE_PLUGINS_FILE)); } catch { /* the wrapper then starts claude without them */ }
    log?.warn?.(`[ssh] ${slug}/${user.id}: skills not prepared — ${result.skills.reason}`);
  }
  try {
    // The resolver a turn uses: placeholders for ruled names when the proxy is this container's
    // network, the real values otherwise (legacy bridge). untrustedPrincipal is false: the broker
    // authenticated this developer's key, so their personal scope applies — and, under the proxy,
    // swaps only while they are here and nobody else has an SSH session open (liveness.js).
    const resolved = await resolveEnv({ meta, channelId: entry.channelId, authorId: user.id, untrustedPrincipal: false, clean, target });
    const safe = safeSpawnEnv(resolved.env || {});
    const scopes = resolved.scopes || {};
    const placeholders = resolved.placeholders || {};
    const egress = sessionEgressEnv(target);
    // Without the account login the token has to ride the environment after all (the wrapper's
    // editor branch is skipped once the session files exist) — the container form, like the file.
    // CG_SESSION_ENV names this very file: it is rewritten within a moment of a change, but a
    // process that already started keeps its environment — so a command that needs a secret
    // added since can source it first (the hard rules tell the model so).
    const sessionEnv = { ...(claude.account || !relay.token ? safe : { ...safe, CLAUDE_CODE_OAUTH_TOKEN: relay.token }), CG_SESSION_ENV: path.join(userDir, "env") };
    writePrivate(base, path.join(userDir, "env"), renderSessionEnvFile(sessionEnv, { egress }));
    const names = Object.keys(safe).filter((name) => !Object.hasOwn(egress, name)).sort();
    const egressFacts = egressActive(target) ? {
      active: true,
      protected: names.filter((name) => placeholders[name]),
      unprotected: (resolved.unprotected || []).filter((name) => names.includes(name)).sort(),
      withheld: [...(resolved.withheld || [])].sort(),
      personalPaused: Boolean(resolved.personalPaused),
    } : null;
    writePrivate(base, path.join(userDir, "session.md"), renderSessionNote({ slug, userId: user.id, envFile: path.join(userDir, "env"), egress: egressFacts, runtimeScope: target.runtimeScope, audience: target.audience }));
    // Names, scopes and whether the proxy protects each — never a value or a placeholder.
    result.secrets = names.map((name) => ({ name, scope: scopes[name] || "channel", protected: Boolean(placeholders[name]) }));
    result.egress = egressFacts ? { active: true, unprotected: egressFacts.unprotected, withheld: egressFacts.withheld, personalPaused: egressFacts.personalPaused } : { active: false };
    result.sessionEnvFile = path.join(userDir, "env");
  } catch (error) {
    result.problems.push(`secrets: ${String(error?.message || error).slice(0, 160)}`);
  }
  // An incomplete set must not half-apply: the wrapper's SSH branch needs all three files, so a
  // failed one removes the others and the session runs plain relayed Claude, reported as such.
  if (result.problems.length) {
    removeSharedPath(base, userDir);
    // The files that named these grants are gone, so nothing will ever connect with them.
    for (const jti of relayJtis.splice(0)) releaseRemoteMcps(jti);
    result.codex = { ready: false, mcpServers: [], reason: result.codex.reason || "the session files were not prepared", license: seat.license };
    // …except which sign-in `codex` is: the plain CLI must not land in another license's directory.
    writeCodexLogin();
    // …and which license `claude` is: a session without its tools is not on another account.
    writeClaudeLogin();
    // Antigravity's home holds this preparation's capability: it goes, and `agy` says why.
    await dropAgySessionHome(relayKey(target, user.id));
    let agyLicense = result.agy?.license || "";
    if (!agyLicense) try { agyLicense = sshAgyLicense(meta); } catch { agyLicense = ""; }
    if (agyLicense) {
      result.agy = { ready: false, mcpServers: [], reason: "the session files were not prepared", license: agyLicense };
      writePrivate(base, path.join(userDir, "agy-login.sh"), renderAgyLoginScript({ notice: "Antigravity is not prepared: this session's files could not be prepared" }));
    }
    result.mcpServers = [];
    result.secrets = [];
    result.skills = { ready: false, pluginDirs: [], sharedSkills: [], userSkills: [], missing: [], reason: "the session files were not prepared" };
    log?.warn?.(`[ssh] ${slug}/${user.id}: session files not prepared — ${result.problems.join("; ")}`);
  }
  adoptSessionRelays(target, user.id, relayJtis);
  return result;
}

/**
 * The developer's last session in this container ended: drop their files; the container's last: the
 * login too — the in-container credentials file, the account record, and the host-side editor
 * token file (`<artifact>/vscode/claude-token`, which the container can read through its mount).
 */
export async function releaseSshSession({ target, entry = null, user, cliBin, lastForUser = true, lastInChannel = false, log = console }, { runCommand = null, clearEditorToken = clearVscodeClaudeRelay } = {}) {
  if (lastForUser) {
    try { removeSharedPath(target.artifactDir, sshUserDir(target, user.id)); } catch { /* already gone */ }
    // The developer's last session here ended: every relay grant any of its preparations minted
    // goes NOW, held or not — a process that outlived the session loses its relayed servers.
    const key = relayKey(target, user.id);
    for (const jti of sessionRelayJtis.get(key)?.all || []) clearRemoteMcps(jti);
    sessionRelayJtis.delete(key);
    // Antigravity's session home: a sign-in the CLI refreshed goes back to the license, then the
    // home (the copy included) is removed.
    await dropAgySessionHome(key);
  }
  if (!lastInChannel) return;
  // Any Antigravity home still held in this container (a developer whose release was missed).
  const prefix = `${target.container.name}\u0000`;
  for (const key of [...sessionAgyHomes.keys()]) if (key.startsWith(prefix)) await dropAgySessionHome(key);
  // First, and host-side: it needs no container, so a container that is already gone still loses it.
  try { clearEditorToken(target); } catch (error) { log?.log?.(`[ssh] ${target.slug}: editor token cleanup failed (${String(error?.message || error).slice(0, 120)})`); }
  const exec = async (args) => {
    if (runCommand) return runCommand(cliBin, args, {});
    const { spawn } = await import("node:child_process");
    return new Promise((resolve, reject) => {
      const child = spawn(cliBin, args, { stdio: "ignore" });
      child.on("error", reject);
      child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`${args[0]} exited ${code}`)));
    });
  };
  try {
    await exec(["exec", target.container.name, "sh", "-c", `rm -f ${CLAUDE_CREDENTIALS_FILE} ${CLAUDE_CREDENTIALS_FILE}.cg-tmp`]);
    await exec(["exec", target.container.name, "node", "-e", CLAUDE_ACCOUNT_SEED, CLAUDE_ONBOARDING_FILE, "-"]);
  } catch (error) {
    // The container may already be gone (stopped, recreated): nothing left to clean.
    log?.log?.(`[ssh] ${target.slug}: login file cleanup skipped (${String(error?.message || error).slice(0, 120)})`);
  }
}
