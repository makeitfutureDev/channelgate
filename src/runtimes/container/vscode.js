import { spawn } from "node:child_process";
import { removeSharedPath, writeSharedFile } from "../../gateway/shared-files.ts";
import path from "node:path";
import { createEditorLease } from "./editor-lease.js";
import { resolveContainerClaudeToken } from "../../gateway/claude-token-relay.js";
import { containerClaudeCredential } from "../../gateway/egress/grants.js";
import { channelEngineRefusal, isChannelEngineApproved } from "../../gateway/channel-engines.js";
import { CONTAINER_CLAUDE_CONFIG_DIR } from "./image-paths.js";
import { DROP_CAPS_PREFIX } from "./exec.js";

export const VSCODE_AUTH_DIR = "vscode";
export const CLAUDE_NESTED_LOGIN_FILE = `${CONTAINER_CLAUDE_CONFIG_DIR}/channelgate-login.env`;

// Claude Code's global state lives in $CLAUDE_CONFIG_DIR/.claude.json — the image sets
// CLAUDE_CONFIG_DIR, so ~/.claude.json is never read. Engine turns run headless (`claude -p`), which
// skips first-run onboarding, so a channel's file never records it; the first INTERACTIVE `claude` a
// developer starts over SSH or in VS Code then opens the theme picker and a login-method screen and
// looks signed out, although the relayed token works (a `-p` in the same shell answers). Record
// onboarding as done, and a theme only when none was chosen. Merge, never replace: this file is the
// channel's own Claude state. Unreadable JSON is left exactly as it is. Folder trust is deliberately
// NOT pre-accepted — that is the developer's decision, asked once per folder.
export const CLAUDE_ONBOARDING_FILE = `${CONTAINER_CLAUDE_CONFIG_DIR}/.claude.json`;
export const CLAUDE_ONBOARDING_SEED = `
const fs = require("node:fs");
const path = require("node:path");
const file = process.argv[1];
let config = {};
try { config = JSON.parse(fs.readFileSync(file, "utf8")); }
catch (error) { if (error.code !== "ENOENT") process.exit(0); }
if (!config || typeof config !== "object" || Array.isArray(config)) process.exit(0);
if (config.hasCompletedOnboarding === true && config.theme) process.exit(0);
config.hasCompletedOnboarding = true;
if (!config.theme) config.theme = "dark";
fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
const temporary = file + ".cg-" + process.pid;
fs.writeFileSync(temporary, JSON.stringify(config, null, 2), { mode: 0o600 });
fs.renameSync(temporary, file);
`;

export function vscodeAttachedContainerUri(container, workDir) {
  const authority = Buffer.from(String(container), "utf8").toString("hex");
  const pathname = String(workDir || "/home/agent").startsWith("/") ? String(workDir || "/home/agent") : `/${workDir}`;
  return `vscode-remote://attached-container+${authority}${encodeURI(pathname)}`;
}

function run(bin, args, { input = "", env = process.env, stdio = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, stdio: stdio || (input ? ["pipe", "inherit", "inherit"] : "inherit") });
    child.on("error", reject);
    child.on("close", (code, signal) => code === 0 ? resolve() : reject(new Error(`${bin} ${args[0] || ""} ${signal ? `was killed by ${signal}` : `exited ${code}`}`)));
    if (input) child.stdin.end(input);
  });
}

// The `claude` an interactive session runs — ahead of the pinned CLI on the image PATH. Two
// shapes, decided at exec time by the session's own environment:
//  • an SSH session (CG_SSH_USER set by sshd from the developer's key line, and that developer's
//    prepared files present under `usersDir`): the developer's channel secrets are sourced, and
//    Claude starts exactly like a chat turn — the channel lockdown, the per-session MCP payload
//    and nothing else, plus the skill plugins a turn by that developer gets (claude-plugins.sh,
//    gateway/ssh-skills.ts) (gateway/ssh-session.js). In a channel set to an added Claude license the
//    developer's claude-login.sh is sourced after the secrets: that license's directory and its
//    placeholder, or the reason it could not be placed. Otherwise the login is the access-only credentials file the
//    gateway wrote, so no token rides the environment and Claude shows the account itself.
//  • an editor attach or any other shell: the relayed login from the token file — the channel's
//    relay PLACEHOLDER when the egress proxy is the container's network (container-secrets P3),
//    so the file under the mounted artifact dir is worthless outside this container.
// Same file for both, so the two installers can never fight over it.
export function sshUsersDirOf(target) {
  return path.join(target.artifactDir, "ssh", "users");
}
export function renderClaudeWrapper({ tokenFile = "", usersDir = "", loginEnvFile = CLAUDE_NESTED_LOGIN_FILE, claudeBin = "/usr/local/bin/claude" }) {
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  const binary = claudeBin === "/usr/local/bin/claude" ? claudeBin : quote(claudeBin);
  const sshBranch = usersDir ? [
    `d=${quote(usersDir)}/"\${CG_SSH_USER:-}"`,
    'if [ -n "${CG_SSH_USER:-}" ] && [ -r "$d/env" ] && [ -r "$d/mcp.json" ] && [ -r "$d/settings.json" ]; then',
    '  set -a; . "$d/env"; set +a',
    // After the secrets, so another license never inherits a key or an endpoint from them.
    '  if [ -r "$d/claude-login.sh" ]; then . "$d/claude-login.sh"; fi',
    // The session's skill plugins (gateway/ssh-skills.ts): `set -- --plugin-dir '…' … "$@"`.
    '  if [ -r "$d/claude-plugins.sh" ]; then . "$d/claude-plugins.sh"; fi',
    '  note=""; [ -r "$d/session.md" ] && note="$d/session.md"',
    `  exec ${binary} --setting-sources "" --settings "$d/settings.json" --mcp-config "$d/mcp.json" --strict-mcp-config \${note:+--append-system-prompt-file "$note"} "$@"`,
    "fi",
    // A session whose tools were not prepared is still on the channel's license — or signed out
    // with the reason — never on the gateway's own login below.
    'if [ -n "${CG_SSH_USER:-}" ] && [ -r "$d/claude-login.sh" ]; then',
    '  . "$d/claude-login.sh"',
    `  exec ${binary} "$@"`,
    "fi",
  ] : [];
  return [
    "#!/bin/sh",
    "# Generated by ChannelGate — the claude an interactive session in this channel runs (docs/SSH-ACCESS.md).",
    `: "\${CLAUDE_CONFIG_DIR:=${CONTAINER_CLAUDE_CONFIG_DIR}}"`,
    "export CLAUDE_CONFIG_DIR",
    'if [ "${CG_CLAUDE_MAIN:-}" = "1" ]; then',
    "  unset CG_CLAUDE_MAIN",
    `  exec ${binary} "$@"`,
    "fi",
    ...sshBranch,
    // A Qwen tool inherits its parent's provider endpoint and credential. A bare `claude`
    // delegates to Anthropic; only the main provider runner bypasses this launcher.
    `if [ -r ${quote(loginEnvFile)} ]; then`,
    "  unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN CLAUDECODE",
    "  unset CLAUDE_CODE_USE_BEDROCK AWS_BEARER_TOKEN_BEDROCK AWS_REGION AWS_DEFAULT_REGION ANTHROPIC_BEDROCK_BASE_URL ANTHROPIC_BEDROCK_REGION_PREFIX",
    // …and the other two cloud routes a Claude license can set (engines/license-adapters.js
    // claudeProviderEnv). Left behind, the routing flag survives while its token above is gone:
    // the nested CLI would call the parent's cloud with no credential instead of Anthropic.
    "  unset CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_SKIP_VERTEX_AUTH ANTHROPIC_VERTEX_PROJECT_ID ANTHROPIC_VERTEX_BASE_URL CLOUD_ML_REGION",
    "  unset CLAUDE_CODE_USE_FOUNDRY CLAUDE_CODE_SKIP_FOUNDRY_AUTH ANTHROPIC_FOUNDRY_BASE_URL ANTHROPIC_FOUNDRY_RESOURCE ANTHROPIC_FOUNDRY_API_KEY ANTHROPIC_FOUNDRY_AUTH_TOKEN",
    "  unset ANTHROPIC_MODEL ANTHROPIC_DEFAULT_MODEL ANTHROPIC_DEFAULT_OPUS_MODEL ANTHROPIC_DEFAULT_SONNET_MODEL ANTHROPIC_DEFAULT_HAIKU_MODEL ANTHROPIC_SMALL_FAST_MODEL ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION",
    `  CLAUDE_CONFIG_DIR=${quote(CONTAINER_CLAUDE_CONFIG_DIR)}; export CLAUDE_CONFIG_DIR`,
    `  set -a; . ${quote(loginEnvFile)}; set +a`,
    "fi",
    `if [ ! -r ${quote(loginEnvFile)} ] && [ -z "\${CLAUDE_CODE_OAUTH_TOKEN:-}" ] && [ -z "\${ANTHROPIC_API_KEY:-}" ] && [ -z "\${ANTHROPIC_AUTH_TOKEN:-}" ] && [ -r ${quote(tokenFile)} ]; then`,
    `  CLAUDE_CODE_OAUTH_TOKEN="$(cat ${quote(tokenFile)})"`,
    "  export CLAUDE_CODE_OAUTH_TOKEN",
    "fi",
    `exec ${binary} "$@"`,
    "",
  ].join("\n");
}

// The `codex` an SSH session runs — Codex's twin of the claude wrapper (QA-0925: over SSH Codex had
// no gateway MCP, no Composio and none of the developer's secrets). In an SSH session whose files
// the gateway prepared, it sources the developer's secrets, adds the session's MCP servers as the
// same `-c mcp_servers.*` overrides a chat turn uses (codex-args.sh — credentials stay in the 0600
// bundle their helpers read, never argv), and — when started from HOME, `/` or a parent of the
// channel folder, where there is no project context — starts in the channel folder so its AGENTS.md
// applies; anywhere else it stays put, so relative paths and `codex resume` keep their meaning.
// Which sign-in it is rides a file of its own (codex-login.sh — gateway/ssh-session.js): the
// selected license's directory as CODEX_HOME unless the command named one, its file credential
// store, and none of the OpenAI names a turn strips. Anything else falls straight through to the pinned CLI.
export const CONTAINER_CODEX_BIN = "/usr/local/bin/codex";
export function renderCodexWrapper({ usersDir, codexBin = CONTAINER_CODEX_BIN }) {
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  return [
    "#!/bin/sh",
    "# Generated by ChannelGate — the codex an SSH session in this channel runs (docs/SSH-ACCESS.md).",
    `d=${quote(usersDir)}/"\${CG_SSH_USER:-}"`,
    'if [ -n "${CG_SSH_USER:-}" ] && [ -r "$d/env" ] && [ -r "$d/codex-args.sh" ]; then',
    '  set -a; . "$d/env"; set +a',
    '  . "$d/codex-args.sh"',
    '  if [ -n "${CG_WORKDIR:-}" ] && [ -d "$CG_WORKDIR" ]; then',
    '    here=""; [ "$PWD" = "${HOME:-}" ] && here=1',
    '    case "$CG_WORKDIR/" in "${PWD%/}"/*) [ "$PWD" = "$CG_WORKDIR" ] || here=1 ;; esac',
    '    if [ -n "$here" ]; then cd "$CG_WORKDIR" && printf \'codex: starting in the channel folder %s\\n\' "$CG_WORKDIR" >&2; fi',
    "  fi",
    "fi",
    // After the secrets, so a sign-in never inherits an OpenAI key from them — and on its own: a
    // session whose tools were not prepared is still on the channel's license, not on whatever an
    // earlier one left in ~/.codex.
    'if [ -n "${CG_SSH_USER:-}" ] && [ -r "$d/codex-login.sh" ]; then . "$d/codex-login.sh"; fi',
    ...codexCapabilityDrop(quote(codexBin)),
    `exec ${quote(codexBin)} "$@"`,
    "",
  ].join("\n");
}

// The container's added capabilities reach the agent user as AMBIENT caps, and the bubblewrap
// sandbox Codex starts for every shell command refuses to run while they are held ("Unexpected
// capabilities but not setuid"), so a plain `codex exec "run true"` over SSH could run nothing. A
// turn already execs such a Codex through DROP_CAPS_PREFIX (engines/codex.js
// codexSpawnDropsCapabilities); the terminal's codex follows the same rule: drop the ambient and
// inheritable caps unless the developer explicitly asked for NO sandbox — the bypass flag (and its
// `--yolo` alias), `danger-full-access` through `-s`/`--sandbox` or a `-c sandbox_mode=` override,
// or, with neither given and no profile in play, a top-level `sandbox_mode = "danger-full-access"`
// in the session's config.toml. A run without a sandbox keeps them: the writable toolchain under
// /opt/channelgate relies on them. Anything unrecognised drops them (dropping only ever narrows).
// The scan reads the FINAL argv, after codex-args.sh and codex-login.sh prepended their `-c` pairs,
// whose values never name a sandbox. Without setpriv on PATH the CLI starts exactly as before.
function codexCapabilityDrop(binary) {
  const [setpriv] = DROP_CAPS_PREFIX;
  return [
    'cg_keep=""; cg_mode=""; cg_profile=""; cg_prev=""',
    'for cg_a in "$@"; do',
    '  case "$cg_prev" in',
    '    -s|--sandbox) cg_mode="$cg_a" ;;',
    '    -c|--config) case "$cg_a" in sandbox_mode=*|"sandbox_mode "*) cg_mode="${cg_a#*=}" ;; esac ;;',
    '    -p|--profile) cg_profile=1 ;;',
    "  esac",
    '  [ -n "$cg_prev" ] && { cg_prev=""; continue; }',
    '  case "$cg_a" in',
    "    --) break ;;",
    "    --dangerously-bypass-approvals-and-sandbox|--yolo) cg_keep=1 ;;",
    // An option whose VALUE comes next: that value is never read as a flag.
    '    -s|--sandbox|-c|--config|-p|--profile|-m|--model|-i|--image|-C|--cd|--add-dir|-o|--output-last-message|--output-schema|--color|--enable|--disable|--remote|--remote-auth-token-env|--local-provider|--thread-source|--cyber-access-program) cg_prev="$cg_a" ;;',
    '    --sandbox=*|-s=*) cg_mode="${cg_a#*=}" ;;',
    '    -s*) cg_mode="${cg_a#-s}" ;;',
    '    --config=sandbox_mode=*|-c=sandbox_mode=*|-csandbox_mode=*) cg_mode="${cg_a#*sandbox_mode=}" ;;',
    "    --profile=*|-p?*) cg_profile=1 ;;",
    "  esac",
    "done",
    'if [ -z "$cg_keep" ]; then',
    '  case "$cg_mode" in',
    "    *danger-full-access*) cg_keep=1 ;;",
    '    "") cg_cfg="${CODEX_HOME:-${HOME:-}/.codex}/config.toml"',
    '        if [ -z "$cg_profile" ] && [ -r "$cg_cfg" ] && awk \'/^[[:space:]]*\\[/ { exit } /^[[:space:]]*profile[[:space:]]*=/ { p = 1 } /^[[:space:]]*sandbox_mode[[:space:]]*=[[:space:]]*.danger-full-access/ { f = 1 } END { exit !(f && !p) }\' "$cg_cfg" 2>/dev/null; then cg_keep=1; fi ;;',
    "  esac",
    "fi",
    `if [ -z "$cg_keep" ] && command -v ${setpriv} >/dev/null 2>&1; then exec ${DROP_CAPS_PREFIX.join(" ")} ${binary} "$@"; fi`,
  ];
}
// `with-secrets <command…>` runs one command with the developer's channel secrets (the same file
// the wrappers source); bare, it says how to load them into the current shell.
export function renderWithSecrets({ usersDir }) {
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  return [
    "#!/bin/sh",
    "# Generated by ChannelGate — run a command with this SSH session's channel secrets.",
    `f=${quote(usersDir)}/"\${CG_SSH_USER:-}"/env`,
    'if [ -z "${CG_SSH_USER:-}" ] || [ ! -r "$f" ]; then echo "with-secrets: no prepared SSH session secrets here" >&2; exit 1; fi',
    'if [ "$#" -eq 0 ]; then printf \'Load them into this shell with:  set -a; . %s; set +a\\n\' "$f"; exit 0; fi',
    'set -a; . "$f"; set +a',
    'exec "$@"',
    "",
  ].join("\n");
}
export async function installSshCodexWrapper(target, cliBin, { runCommand = run, usersDir = sshUsersDirOf(target) } = {}) {
  for (const [name, body] of [["codex", renderCodexWrapper({ usersDir })], ["with-secrets", renderWithSecrets({ usersDir })]]) {
    await runCommand(cliBin, ["exec", "-i", target.container.name, "sh", "-c", `umask 077; mkdir -p /home/agent/.local/bin; cat > /home/agent/.local/bin/${name}; chmod 700 /home/agent/.local/bin/${name}`], { input: body });
  }
}

// The token file lives in the ARTIFACT dir, which the container mounts: every process in the box can
// read it. So it holds exactly what a turn's CLAUDE_CODE_OAUTH_TOKEN holds — the channel's relay
// placeholder (`containerClaudeCredential`) when the egress proxy is this container's network, the
// relayed access token only in the legacy bridge mode — and the returned `relay` is that same
// container-side form (the plan facts — expiry, scopes, subscription, tier — stay the real login's,
// they are not secrets). It is removed when the editor launcher exits and when a channel's last SSH
// session ends (gateway/ssh-session.js releaseSshSession).
export async function installVscodeClaudeRelay(target, cliBin, {
  resolveToken = resolveContainerClaudeToken,
  runCommand = run,
  usersDir = sshUsersDirOf(target),
  channelId = "",
} = {}) {
  const real = await resolveToken();
  if (!real.token) {
    if (real.source === "api-key") {
      throw new Error("Claude uses the daemon's API key, which is deliberately not exported to an interactive editor terminal. Sign in to Claude on the host or configure a claude setup-token for VS Code attach.");
    }
    throw new Error(real.error || "Claude has no login available for the editor container");
  }
  const relay = containerClaudeCredential({ target, relay: real, channelId: channelId || target?.meta?.channelId || "" });
  const tokenFile = path.join(target.artifactDir, VSCODE_AUTH_DIR, "claude-token");
  // The container can write this directory: a link planted on `vscode` or on the file is replaced,
  // never written through (gateway/shared-files.ts).
  // static-check: allow-secret-artifact-write — the CONTAINER form of the relay: the channel's
  // placeholder behind the egress proxy; a real access token only in the legacy bridge mode, where every turn's env holds it too.
  writeSharedFile(target.artifactDir, tokenFile, relay.token, { mode: 0o600 });
  const wrapper = renderClaudeWrapper({ tokenFile, usersDir });
  await runCommand(cliBin, ["exec", "-i", target.container.name, "sh", "-c", "umask 077; mkdir -p /home/agent/.local/bin; cat > /home/agent/.local/bin/claude; chmod 700 /home/agent/.local/bin/claude"], { input: wrapper });
  // Best effort: without it the editor still works, it just greets the developer with onboarding.
  try { await runCommand(cliBin, ["exec", target.container.name, "node", "-e", CLAUDE_ONBOARDING_SEED, CLAUDE_ONBOARDING_FILE]); }
  catch { /* never block an attach on Claude's first-run flag */ }
  return { source: relay.source, expiresAt: relay.expiresAt, tokenFile, relay };
}

// The wrapper alone, for an SSH session whose `claude` is NOT the gateway's own login (a channel
// set to an added Claude license — gateway/ssh-session.js sshClaudeLicense): no token is resolved
// and none is written; the session's claude-login.sh carries that license's placeholder instead.
export async function installSshClaudeWrapper(target, cliBin, { runCommand = run, usersDir = sshUsersDirOf(target) } = {}) {
  const wrapper = renderClaudeWrapper({ tokenFile: path.join(target.artifactDir, VSCODE_AUTH_DIR, "claude-token"), usersDir });
  await runCommand(cliBin, ["exec", "-i", target.container.name, "sh", "-c", "umask 077; mkdir -p /home/agent/.local/bin; cat > /home/agent/.local/bin/claude; chmod 700 /home/agent/.local/bin/claude"], { input: wrapper });
}

export function clearVscodeClaudeRelay(target) {
  removeSharedPath(target.artifactDir, path.join(target.artifactDir, VSCODE_AUTH_DIR, "claude-token"));
}

// What an operator's attach holds for as long as it is open — a VS Code window (`npm run vscode`)
// or a terminal (`npm run attach`), both served by the daemon (gateway/terminal-attach.ts):
//  • the signed editor lease (./editor-lease.js), which keeps the idle reaper away and is what the
//    egress proxy admits the container's relay and channel grants on while no turn is live there
//    (gateway/egress/service.js editorAttached) — never a personal grant;
//  • the gateway's own Claude login as the editor relay (token file + wrapper + onboarding seed),
//    or, where the conversation's approved harnesses leave it out, the wrapper alone with nothing
//    resolved or written;
//  • `prepareExtra` (Codex's relayed sign-in, for a terminal), run beside the relay;
// all refreshed every `refreshMs` while it is held. `release()` stops the refresh, waits for one in
// flight, removes the token file unless `clearTokenOnRelease()` says another attach still uses it,
// and releases the lease — always, whatever failed before.
export async function holdEditorAttach(target, {
  cliBin,
  runCommand = run,
  resolveToken,
  refreshMs = 20 * 60_000,
  log = console,
  logPrefix = "[vscode]",
  claudeRequired = true,
  prepareExtra = null,
  clearTokenOnRelease = () => true,
  createLease = createEditorLease,
} = {}) {
  if (!cliBin) throw new Error("container CLI is unavailable");
  const lease = createLease(target);
  let timer = null;
  let stopping = false;
  let released = false;
  let refreshing = Promise.resolve();
  const notes = [];
  const release = async () => {
    if (released) return;
    released = true;
    stopping = true;
    if (timer) clearInterval(timer);
    await refreshing;
    try { if (clearTokenOnRelease()) clearVscodeClaudeRelay(target); }
    finally { lease.release(); }
  };
  try {
    // The editor's `claude` is the gateway's own login, so a channel whose approved harnesses leave
    // it out gets the wrapper alone: nothing is resolved, nothing is written, and the egress proxy
    // would refuse the placeholder anyway (gateway/egress/grants.js gatewayClaudeApprovedIn).
    const approved = isChannelEngineApproved(target?.meta || {}, "claude");
    let auth = null;
    const installClaude = () => installVscodeClaudeRelay(target, cliBin, { resolveToken, runCommand });
    if (approved) {
      try { auth = await installClaude(); }
      catch (error) {
        if (claudeRequired) throw error;
        notes.push(`Claude is not signed in here: ${String(error?.message || error).slice(0, 300)}`);
      }
    } else {
      clearVscodeClaudeRelay(target);
      await installSshClaudeWrapper(target, cliBin, { runCommand });
      const refusal = channelEngineRefusal(target?.meta || {}, "claude");
      notes.push(refusal);
      log.warn?.(`${logPrefix} ${refusal}`);
    }
    if (prepareExtra) notes.push(...((await prepareExtra()) || []));
    if (approved || prepareExtra) {
      const refresh = () => {
        refreshing = refreshing.then(async () => {
          if (stopping) return;
          if (approved) {
            try { await installClaude(); }
            catch (error) { log.warn?.(`${logPrefix} Claude login refresh failed: ${error?.message || error}`); }
          }
          if (prepareExtra && !stopping) {
            try { await prepareExtra(); }
            catch (error) { log.warn?.(`${logPrefix} refresh failed: ${error?.message || error}`); }
          }
        });
      };
      timer = setInterval(refresh, refreshMs);
      timer.unref?.();
    }
    return { auth, notes, release };
  } catch (error) {
    await release();
    throw error;
  }
}
