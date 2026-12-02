// Resolves paths. The hidden runtime root (~/.channelgate/) holds config, per-channel metadata,
// sessions, and logs. Channel WORKING folders ("discussions") live under the visible workspace
// root (~/ChannelGate/<platform>/) — see workspaceRoot() / workspaceFolder().
//
// Both roots were renamed with the product (formerly ~/.claude-gateway and ~/Slack Agent) and the
// per-channel folders gained a platform component. scripts/migrate-channelgate.mjs moves an
// existing install; the legacy env names below keep a machine that still exports them working.
import os from "node:os";
import path from "node:path";
import { realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { platformFolderName } from "../platforms/registry.js";

// The pre-rename env names, honoured for one major so an operator's exported shell profile, a
// stale systemd unit, or an old plist does not silently point the daemon at a brand-new empty
// root. Warned about ONCE per process — this is read on nearly every path lookup.
const LEGACY_ENV = Object.freeze({ CHANNELGATE_DIR: "CLAUDE_GATEWAY_DIR", CHANNELGATE_DB: "CLAUDE_GATEWAY_DB" });
const warnedLegacyEnv = new Set();
export function readRootEnv(name, env = process.env) {
  const current = env[name];
  if (current) return current;
  const legacyName = LEGACY_ENV[name];
  const legacy = legacyName ? env[legacyName] : "";
  if (!legacy) return "";
  if (!warnedLegacyEnv.has(legacyName)) {
    warnedLegacyEnv.add(legacyName);
    console.warn(`[paths] ${legacyName} is deprecated — rename it to ${name}. Honoured for now; support is removed in the next major.`);
  }
  return legacy;
}
// Test seam: the once-per-process warning would otherwise fire in whichever test ran first.
export function resetLegacyEnvWarnings() {
  warnedLegacyEnv.clear();
}

export function gatewayRoot() {
  const dir = readRootEnv("CHANNELGATE_DIR");
  return dir ? path.resolve(dir) : path.join(os.homedir(), ".channelgate");
}

export function configDir() {
  return path.join(gatewayRoot(), "config");
}
// Single SQLite database file for all operational data (users, channels, meta, sessions,
// schedules, acks, followups, background jobs, usage ledger, event logs). Config that stays
// as JSON (settings.json, mcp-catalog.json, per-channel .claude/settings.json) is NOT here.
export function dbFile() {
  const file = readRootEnv("CHANNELGATE_DB");
  return file ? path.resolve(file) : path.join(gatewayRoot(), "gateway.db");
}
export function channelsDir() {
  return path.join(gatewayRoot(), "channels");
}
export function logsDir() {
  return path.join(gatewayRoot(), "logs");
}
// Short-lived per-run files that carry credentials (the Claude --mcp-config payload embeds the
// author's Composio tokens). Deliberately under the gateway root rather than the
// OS tmpdir: every channel's sandbox read-denies this root, while the shared tmpdir is readable
// by any same-user process — including another channel's agent, which auto-approves Read.
export function runTmpDir() {
  return path.join(gatewayRoot(), "run-tmp");
}
// The synthetic HOME every `claude` subprocess runs under. It lives INSIDE the gateway root,
// which the channel sandbox read-denies wholesale — so anything the run needs to reach through
// this HOME (the git/gh credential symlinks planted by run-grant-artifacts) must be re-allowed
// by path, not just at its real target. One helper so the planter and the sandbox builder can
// never drift onto different directories.
export function claudeEngineHome() {
  return path.join(engineStateDir(), "claude", "home");
}
// The parent of every gateway-owned engine home and license sign-in directory (claudeEngineHome,
// codexEngineHome, license-state.js licenseLoginHome): login files live under it, so an operator-
// home container mask hides it whole (src/runtimes/container/operator-home-masks.ts).
export function engineStateDir() {
  return path.join(gatewayRoot(), "engine-state");
}
// The stable CODEX_HOME every `codex` subprocess runs with — auth + rollout state only, kept
// OUTSIDE the per-run grant root because Codex persists the rollout pathname in its thread index
// (see run-grant-artifacts.stableCodexState). Same one-helper rule as claudeEngineHome(): the
// link planter, the auth probe, and the health check must never drift onto different directories.
export function codexEngineHome() {
  return path.join(engineStateDir(), "codex", "home", ".codex");
}
export function updateStateFile() {
  return path.join(gatewayRoot(), "update-state.json");
}
export function updateLockFile() {
  return path.join(gatewayRoot(), "update.lock");
}
export function updateMarkerFile() {
  return path.join(gatewayRoot(), "update-pending.json");
}
export function updateBackupsDir() {
  return path.join(gatewayRoot(), "update-backups");
}
// The configuration-backup encryption key scripts/backup-config.sh generates once (the same
// `${CHANNELGATE_DIR:-~/.channelgate}/.backup-key` the shell scripts resolve).
export function backupKeyFile() {
  return path.join(gatewayRoot(), ".backup-key");
}

export const WHISPER_CPP_VERSION = "v1.9.1";
export const WHISPER_MODEL_NAME = "ggml-large-v3-turbo.bin";
export function whisperToolsDir() {
  return path.join(gatewayRoot(), "tools", "whisper", WHISPER_CPP_VERSION);
}
export function whisperCliPath() {
  return process.env.WHISPER_CLI_PATH
    ? path.resolve(process.env.WHISPER_CLI_PATH)
    : path.join(whisperToolsDir(), "bin", "whisper-cli");
}
// The small multilingual model the voice-call unmute listener uses (gateway/voice/unmute-listener.ts):
// fast enough to check a two-second utterance in well under a second on a CPU.
export const WHISPER_LISTENER_MODEL_NAME = "ggml-tiny.bin";
export function whisperListenerModelPath() {
  return process.env.WHISPER_LISTENER_MODEL_PATH
    ? path.resolve(process.env.WHISPER_LISTENER_MODEL_PATH)
    : path.join(gatewayRoot(), "models", "whisper", WHISPER_LISTENER_MODEL_NAME);
}
// Silero voice-activity model whisper.cpp runs first, so a hum, a click or a cough is never
// "transcribed" into the phrase the listener is primed with.
export const WHISPER_VAD_MODEL_NAME = "ggml-silero-v5.1.2.bin";
export function whisperVadModelPath() {
  return process.env.WHISPER_VAD_MODEL_PATH
    ? path.resolve(process.env.WHISPER_VAD_MODEL_PATH)
    : path.join(gatewayRoot(), "models", "whisper", WHISPER_VAD_MODEL_NAME);
}
export function whisperModelPath() {
  return process.env.WHISPER_MODEL_PATH
    ? path.resolve(process.env.WHISPER_MODEL_PATH)
    : path.join(gatewayRoot(), "models", "whisper", WHISPER_MODEL_NAME);
}

// Visible workspace root where each channel's working folder ("discussion") lives — separate
// from the hidden runtime root (which keeps config, per-channel metadata, sessions, logs).
// Default: ~/ChannelGate. Override with CG_WORKSPACE_DIR.
export function workspaceRoot() {
  return process.env.CG_WORKSPACE_DIR
    ? path.resolve(process.env.CG_WORKSPACE_DIR)
    : path.join(os.homedir(), "ChannelGate");
}
// Every per-channel folder is namespaced by the channel's chat surface, so one workspace can hold
// a Slack #ops and a Teams "Ops" without either shadowing the other, and an operator browsing
// ~/ChannelGate can see which surface a folder belongs to. The component comes from the platform
// registry's `folderName` fact — never from a switch here — and an unknown/missing platform
// resolves to Slack (every row written before multi-platform support is a Slack row).
export function platformFolder(platform) {
  return platformFolderName(platform);
}
export function workspaceFolder(slug, platform) {
  return path.join(workspaceRoot(), platformFolder(platform), slug);
}
// Clean-mode runs get a bare workspace under the runtime root, namespaced the same way.
export function cleanWorkspaceFolder(slug, platform) {
  return path.join(gatewayRoot(), "clean-workspaces", platformFolder(platform), slug);
}

// ── Container runtime (v0.8) ──────────────────────────────────────────────────────────────────
// Per-channel RUNTIME ARTIFACTS a containerized run must read at the SAME absolute path on both
// sides (the per-run --settings copy, the 0600 --mcp-config file, plugin dirs, Codex output and
// secret bundles). They live under the VISIBLE workspace root — beside the channel folders, never
// under the gateway root, which no container may mount — in a hidden sibling tree so the project
// folder itself stays clean. Dir 0700, files 0600. Host-backend runs keep using runTmpDir() and the
// metadata folder exactly as before.
export function runtimeArtifactsRoot() {
  return path.join(workspaceRoot(), ".runtime");
}
export function channelArtifactDir(slug, platform) {
  return path.join(runtimeArtifactsRoot(), platformFolder(platform), slug);
}
// The daemon-hosted MCP socket: bind-mounted read-only into every container at /run/channelgate so
// the gateway control MCP needs neither a DB mount nor a network path (P2, plan §11 addendum).
export function runtimeSocketDir() {
  return path.join(gatewayRoot(), "run");
}
export function runtimeSocketFile() {
  return path.join(runtimeSocketDir(), "mcp.sock");
}
// SSH access to channel containers (docs/SSH-ACCESS.md). Deliberately OUTSIDE the gateway root:
// the root is 0700 and the forced command of the host's dedicated SSH login account — a different,
// unprivileged OS user — has to reach the attach socket and sshd has to read the exported
// authorized_keys. The root installer (scripts/install-ssh-access.sh) creates it group-owned by that
// account; the daemon only ever writes into it when it exists.
export const DEFAULT_SSH_ACCESS_DIR = "/var/lib/channelgate-ssh";
export function sshAccessDir() {
  const dir = process.env.CHANNELGATE_SSH_DIR;
  return dir ? path.resolve(dir) : DEFAULT_SSH_ACCESS_DIR;
}
// Stable identity of THIS install: two gateways can share one host under different users (and one
// container daemon), so container/volume names carry it. sha256 of the runtime root's real path —
// no new persisted state, and unlike the per-boot instanceId (randomUUID) it survives restarts.
export function installId() {
  const root = gatewayRoot();
  let real = root;
  try {
    real = realpathSync(root);
  } catch {
    /* root not created yet — the resolved path is still stable */
  }
  return createHash("sha256").update(real).digest("hex").slice(0, 8);
}

export function usersFile() {
  return path.join(configDir(), "users.json");
}
export function channelsIndexFile() {
  return path.join(configDir(), "channels.json");
}
export function mcpCatalogFile() {
  return path.join(configDir(), "mcp-catalog.json");
}
export function settingsFile() {
  return path.join(configDir(), "settings.json");
}

// A single conversation's gated folder + its files. Same platform namespacing as the visible
// workspace: <runtime root>/channels/<platform>/<slug>.
export function channelFolder(slug, platform) {
  return path.join(channelsDir(), platformFolder(platform), slug);
}
// Per-channel runtime scratch under that folder — today the container exec env files, which carry
// a run's environment and so its secrets. It lives in the metadata folder because that is the one
// per-channel place a container never mounts.
export const CHANNEL_RUNTIME_DIR = "runtime";
// Everything in a channel's metadata folder that is the DAEMON's, not the agent's work: the
// workspace migration (scripts/migrate-workspace.mjs) must leave these where they are. A new
// daemon-owned entry is added here in the same change that starts writing it.
export const CHANNEL_FOLDER_DAEMON_ENTRIES = Object.freeze([
  "meta.json", "sessions.json", ".claude", CHANNEL_RUNTIME_DIR,
  // Pre-SQLite per-thread overrides, kept as inert backups after their one-time import.
  "thread-engines.json", "thread-models.json", "thread-efforts.json", "thread-clean.json",
]);
export function channelMetaFile(slug, platform) {
  return path.join(channelFolder(slug, platform), "meta.json");
}
export function channelSessionsFile(slug, platform) {
  return path.join(channelFolder(slug, platform), "sessions.json");
}
export function channelSettingsFile(slug, platform) {
  return path.join(channelFolder(slug, platform), ".claude", "settings.json");
}
// Admin-run variant of the lockdown file: identical settings except it allows the
// --dangerously-skip-permissions bypass. Written only while the channel is in admin mode and
// passed via --settings solely for admin-author runs (see folders.js/run.js) — the shared
// settings.json above never carries the bypass allowance.
export function channelAdminSettingsFile(slug, platform) {
  return path.join(channelFolder(slug, platform), ".claude", "settings-admin.json");
}
export function channelSkillsDir(slug, platform) {
  return path.join(channelFolder(slug, platform), ".claude", "skills");
}

// Turn a Slack channel name / id into a filesystem-safe, human-readable folder slug.
// Channels keep a readable name (e.g. "#team-ops" → "team-ops"); DMs/unknown
// names fall back to the id so the folder is always stable and collision-free.
// The result MUST be a single safe path component — it's joined under channelsDir()/
// workspaceRoot() — so path separators are squashed and leading/trailing dots are stripped
// (which also rejects "." / ".." outright: a crafted DM display name must never resolve
// outside the channels root). Anything left empty falls back to the sanitized id.
export function slugify(name, fallbackId) {
  const clean = (s) =>
    String(s ?? "")
      .trim()
      .toLowerCase()
      .replace(/^[#@]/, "")
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "");
  const base = clean(name);
  if (base) return base;
  return `id-${clean(fallbackId) || "unknown"}`;
}
