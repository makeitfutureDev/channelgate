import { THREAD_FORK_ACTION, executeThreadForkApproval } from "./gateway/thread-fork-approvals.js";
import { runThreadForkBatch } from "./slack/thread-fork-batch.js";
import { runApprovedThreadForks } from "./platforms/thread-fork-dispatch.js";
// Entry point. Boots the gateway: load env, ensure the runtime root, start the admin web
// server, and (if Slack tokens are present) start the Socket Mode gateway. Built up across
// slices — Slice 1 wires the root + web server; Slack is wired in Slice 4.

// Require the supported Node floor (src/config/node-floor.ts). The authoritative gate in
// src/start.js runs before the import graph; this second gate also rejects direct server.js
// invocations on older Node versions whose builtins happen to load successfully.
import { startRefusal } from "./config/node-floor.ts";
const nodeRefusal = startRefusal(process.versions.node);
if (nodeRefusal) {
  console.error(nodeRefusal);
  process.exit(1);
}

import { ensureRoot, listChannels } from "./config/store.js";
import { forbiddenWorkDirReason } from "./gateway/workdir-boundary.js";
import { createWebApp } from "./web/app.js";
import { getEngineHealth } from "./engines/engine-health.js";
import { refreshEngineModels } from "./engines/registry.js";
import { applySettingsToEnv, resolveSlackConfig, hasSlackConfig, getAdminPassword, getSettings, saveSettings, getContainerRuntime, pinEgressSecretsStrictDefault, raiseLegacyPidsLimitDefault, getPublicUrl, getTrustProxy } from "./config/settings.js";
import { getBindHost, hashPassword } from "./web/security.js";
import { bootPostureWarnings } from "./web/boot-posture.js";
import { createSlackManager } from "./slack/manager.js";
import { createBotMembershipRecovery } from "./slack/bot-membership.js";
import { createSlackMembershipHold, installSlackMembershipHold } from "./slack/membership-hold.ts";
import { abortRunsInChannel, processMessageEvent } from "./slack/message-pipeline.js";
import { syncRestoredWorkspaces } from "./gateway/skills/workspace-sync.js";
import { createPlatformTransports, connectConfiguredPlatforms } from "./platforms/boot.js";
import { startScheduler } from "./gateway/scheduler.js";
import { searchAgentDirectory } from "./gateway/agent-directory.js";
import { AgentMail, AgentMailError, setActiveAgentMail } from "./gateway/agent-mail.js";
import { createDmConversations } from "./gateway/dm-conversations.ts";
import { startAgentDirectoryRefresh } from "./gateway/agent-directory-refresh.js";
import { handleCodeChannelIpc } from "./slack/code-channel-kickoff.js";
import { requestSkillSwap } from "./gateway/skill-runtime.js";
import { CREDENTIAL_NOTICE_IPC, postCredentialNotice } from "./gateway/credential-tools.ts";
import { APP_CONNECTIONS_IPC, handleAppConnections } from "./gateway/app-connection-tools.ts";
import { BackgroundJobs, setActiveBackgroundJobs } from "./gateway/background.js";
import { replaceApprovalCard, requestApproval, setDurableApprovalExecutor } from "./gateway/approvals.ts";
import { executeInstructionApproval, INSTRUCTION_ACTION } from "./gateway/instruction-approvals.js";
import { executeChannelAccessApproval, CHANNEL_ACCESS_ACTION, setChannelAccessApprovalRequester } from "./gateway/channel-access-approvals.js";
import { executeUserApproval, USER_APPROVAL_ACTION, setUserApprovalCardReplacer, setUserApprovalRequester } from "./gateway/user-approval-requests.ts";
import { executeSecretHostApproval, SECRET_HOST_ACTION, setSecretHostApprovalRequester } from "./gateway/secret-host-approvals.js";
import { createSecretHostContinuation } from "./gateway/secret-host-continuation.js";
import { CONTROL_PLANE_ACTION, executeControlPlaneApproval, setControlPlaneInvoker } from "./gateway/control-plane-approvals.js";
import { createDirectDaemonIpc, createGatewayMcpServer, ctxFromClaims } from "./mcp/gateway-server.js";
import { startMcpSocketServer, stopMcpSocketServer, mcpSocketStatus } from "./mcp/socket-server.js";
import { startSshBroker, stopSshBroker } from "./gateway/ssh-broker.js";
import { startTerminalAttachService, stopTerminalAttachService } from "./gateway/terminal-attach.ts";
import { startSettingsSocketService, stopSettingsSocketService } from "./gateway/settings-socket.ts";
import { bindRunningChannelEgress, egressStatus, startEgressService, stopEgressService } from "./gateway/egress/service.js";
import { pruneTerminalApprovalRequests, recoverInterruptedApprovalExecutions } from "./gateway/approval-requests.js";
import { pruneApprovalLinkTokens } from "./gateway/approval-link-tokens.js";
import { startTurnAnswerRecovery } from "./gateway/turn-answer-recovery.ts";
import { reconcileTurnReceipts } from "./gateway/thread-turn-owner.ts";
import { takeStaleRuns } from "./gateway/active-runs.js";
import { createRunRecovery } from "./slack/run-recovery.ts";
import { createDelegatedRecovery, takeStaleDelegatedRuns } from "./gateway/delegated-recovery.ts";
import { recoverApiRuns } from "./gateway/api-runs.js";
import { startThreadMarkerSync } from "./slack/thread-done-marker.js";
import { startNudgeSweep } from "./gateway/nudges.js";
import { startClaudeLoginWatch } from "./gateway/login-watch.js";
import { startFollowupDigest } from "./gateway/followups.js";
import { startPlatformFollowupDigest } from "./gateway/platform-followups.ts";
import { startExternalUsageScan } from "./gateway/external-usage.js";
import { startDriveSync, handleDriveSyncIpc } from "./gateway/drivesync.js";
import { configDir } from "./config/paths.js";
import { hardenRuntimeFiles, ensureAdminPasswordOnFirstBoot, isOperatorConfigured, assertRuntimeHardening } from "./config/harden.js";
import { ensureAgentSshIdentity } from "./config/agent-ssh.js";
import { acquireSingletonLock } from "./util/singleton.js";
import { getDb } from "./db/index.js";
import { retiredToolCardsAfterUpgrade } from "./db/retired-tool-cards-migration.ts";
import { noteRuntimeServicesReleased, requestShutdown, restartExitCode } from "./gateway/shutdown.js";
import { RestartCoordinator } from "./gateway/restart.js";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { installConsoleRedaction } from "./util/redact.js";
import { autoRepairCodexUsageHistory } from "./gateway/usage-repair.js";
import { autoRefreshCodexPricing } from "./gateway/usage-pricing.js";
import { postNotice } from "./platforms/notify.js";
import { startLicenseVerification } from "./ee/license.js";
import { startUsageReporting } from "./ee/limits.js";
import { startSystemHealth } from "./gateway/system-health.js";
import { WHISPER_REPAIR_HINT, whisperStatus } from "./gateway/whisper-status.ts";
import { createBootTimer } from "./gateway/boot-timing.ts";

// One warn line per channel whose stored custom work folder the boundary refuses.
async function auditStoredWorkDirs() {
  for (const channel of await listChannels()) {
    const stored = String(channel.meta?.workDir || "").trim();
    if (!stored) continue;
    const reason = forbiddenWorkDirReason(stored, { slug: channel.slug });
    if (reason) console.warn(`[workdir] ${channel.slug}: stored work folder ${stored} is ${reason} — runs are refused until an admin changes it (change_setting workspace.workDir / Settings → Working folder, or /workdir none)`);
  }
}

installConsoleRedaction();

// Load .env without a dependency (Node ≥ 20.6). Missing file is fine.
try {
  process.loadEnvFile();
} catch {
  /* no .env — rely on the ambient environment */
}

// Per-process secret for the /internal/approval IPC (the gateway MCP server presents it).
// Permission approvals can wait for a human, so raise the MCP tool timeout (Claude treats a hung
// permission tool as deny) above the approval window.
process.env.CG_APPROVAL_SECRET ||= randomUUID();
process.env.MCP_TOOL_TIMEOUT ||= "300000";

const slack = createSlackManager();
// Google Chat + Teams. Created at module scope alongside Slack so the managers exist (and are
// registered as the platforms' live-connector source) before anything can ask for a connector.
const transports = createPlatformTransports({ slack });

// A long-running gateway must survive a bad integration (e.g. an invalid Slack token producing
// an async error). Log and keep running rather than exiting on these.
process.on("unhandledRejection", (reason) => {
  console.error("[gateway] unhandledRejection:", reason?.message || reason);
});
process.on("uncaughtException", (err) => {
  console.error("[gateway] uncaughtException:", err?.message || err);
});

// The container backend is loaded lazily so a load failure is reported with its cause instead of
// exploding the import graph at boot; the boot then stops, because there is no other runtime.
async function containerRuntimeModule() {
  try {
    return await import("./runtimes/container/index.js");
  } catch (e) {
    return { __loadError: e?.message || String(e) };
  }
}
const CONTAINER_REMEDY = "install rootless Podman (docs/OPERATIONS.md → Container runtime) and restart the gateway";
async function bootContainerRuntimeOrDie() {
  const mod = await containerRuntimeModule();
  if (typeof mod.bootContainerRuntime !== "function") {
    console.error(`[gateway] FATAL: the container runtime backend did not load — ${mod.__loadError || "not available in this build"}; ${CONTAINER_REMEDY}`);
    process.exit(1);
  }
  let status;
  try {
    status = await mod.bootContainerRuntime({ settings: getContainerRuntime(), log: (m) => console.log(m) });
  } catch (e) {
    console.error(`[gateway] FATAL: container runtime boot failed — ${e?.message || e}; ${CONTAINER_REMEDY}`);
    process.exit(1);
  }
  if (!status?.cli?.ok) {
    console.error(`[gateway] FATAL: no usable container CLI — ${status?.cli?.reason || "unknown"}; ${CONTAINER_REMEDY}`);
    process.exit(1);
  }
}
// What /api/health reports. Always answers, even when the backend never loaded, so the admin UI can
// say WHY container channels are not running rather than showing an empty card. `socket` is the
// gateway control socket: a container without it would run with no gateway tools at all.
async function containerRuntimeHealth() {
  const settings = getContainerRuntime();
  // `egress`: the mode, whether the proxy is up and how many channel listeners it holds — names and
  // counts only (the per-channel counters stay on the daemon).
  const egress = egressStatus();
  const base = {
    socket: mcpSocketStatus(),
    egress: { mode: settings.egressMode, running: egress.running, error: egress.error || "", channels: egress.channels.length },
  };
  const unavailable = (reason) => ({ ...base, cli: { ok: false, reason }, image: { ref: settings.image, present: false, reason: "" }, running: 0, containers: [] });
  const mod = await containerRuntimeModule();
  if (typeof mod.containerRuntimeStatus !== "function") return unavailable(mod.__loadError || "container runtime backend is not available in this build");
  try {
    return { ...base, ...(await mod.containerRuntimeStatus(settings)) };
  } catch (e) {
    return unavailable(e?.message || String(e));
  }
}
// The Claude login expiry watch (src/gateway/login-watch.js). Held at module scope so shutdown can
// stop its timers alongside the other runtime services.
let claudeLoginWatch = null;
let agentDirectoryRefresh = null;
let membershipRecovery = null;
let membershipHold = null;
let stopTurnAnswerRecovery = null;
// Boot work that had to wait for the first Slack membership verification (see boot below).
let afterMembershipVerified = () => {};
let egressRestoreWaiting = false;

async function stopRuntimeServices(reason) {
  // From here on a run that starts or fails waits for the exit (gateway/run-start-gate.ts).
  noteRuntimeServicesReleased();
  stopTurnAnswerRecovery?.();
  membershipRecovery?.stop();
  membershipHold?.stop();
  installSlackMembershipHold(null);
  agentDirectoryRefresh?.stop();
  agentDirectoryRefresh = null;
  try {
    claudeLoginWatch?.stop();
  } catch {
    /* best effort */
  }
  claudeLoginWatch = null;
  try {
    await stopMcpSocketServer();
  } catch {
    /* best effort */
  }
  try {
    await stopSshBroker();
  } catch {
    /* best effort */
  }
  try {
    await stopTerminalAttachService();
  } catch {
    /* best effort */
  }
  try {
    await stopSettingsSocketService();
  } catch {
    /* best effort */
  }
  try {
    await stopEgressService();
  } catch {
    /* best effort */
  }
  try {
    const mod = await containerRuntimeModule();
    await mod.stopContainerRuntime?.({ reason });
  } catch {
    /* best effort */
  }
}

async function main() {
  // One "[boot] ready in …" line once the chat systems are connected (src/gateway/boot-timing.ts).
  const boot = createBootTimer();
  boot.mark("modules");
  // The ChannelGate rename migration runs FIRST — before ensureRoot() opens the database and long
  // before Slack connects — because it may move the runtime root that every path below resolves
  // against. It never throws: a refusal or a failure pins the process back onto the pre-rename
  // roots and the daemon serves from there (see scripts/migrate-channelgate.mjs).
  const { migrateChannelGateAtBoot } = await import("../scripts/migrate-channelgate.mjs");
  await migrateChannelGateAtBoot();
  boot.mark("migrate");

  const root = await ensureRoot();
  const lock = acquireSingletonLock(root);
  reconcileTurnReceipts();
  // A custom work folder stored before the boundary existed (the home itself, the gateway root,
  // another channel's folder, …) is refused at every spawn with the remedy; say so once here too,
  // so the operator sees the list without waiting for someone's turn to fail. Never fatal.
  await auditStoredWorkDirs().catch((e) => console.warn("[workdir] boot audit skipped:", e?.message || e));
  pruneTerminalApprovalRequests();
  pruneApprovalLinkTokens(); // spent/expired approval-link nonces
  applySettingsToEnv(); // UI-managed settings.json overrides .env
  // Messages that arrive while a channel's membership is still unverified are held here and
  // replayed once it is settled (src/slack/membership-hold.ts). Started before Slack connects so
  // messages held before a restart wait for the new connection's verification.
  membershipHold = createSlackMembershipHold({
    slack,
    replay: processMessageEvent,
  });
  installSlackMembershipHold(membershipHold);
  membershipHold.start();
  membershipRecovery = createBotMembershipRecovery({
    slack,
    onArchived: (row) => abortRunsInChannel(row.channelId, row.slug, "bot_removed"),
    // Catch up ONLY the channels this verification restored. The routine five-minute pass must
    // not rebuild every workspace; the catalog poller already converges unchanged folders cheaply.
    onVerified: async (result) => {
      membershipHold.wake();
      await syncRestoredWorkspaces(result);
      // Never awaited: a recovered turn is a whole model turn, and this pass must finish first.
      // Never thrown either: a failure here must not read as a failed verification.
      try { afterMembershipVerified(); } catch (e) { console.error("[gateway] post-verification work failed:", e?.message || e); }
    },
  });
  slack.onDisconnected(() => membershipRecovery.invalidate());
  slack.onConnected(() => membershipRecovery.reconcile());
  // Before catalog boot can touch a workspace: persist the unknown state for MCP children too.
  await membershipRecovery.invalidate();
  boot.mark("database");
  // Skills platform (src/gateway/skills): fill the local catalog from the bundled starter library
  // and the host's skill folders, and seed the built-in channel templates. Never fatal — a turn
  // runs without a catalog exactly as it did before, on host-folder copies.
  const { bootSkillsPlatform, startSkillsSync } = await import("./gateway/skills/index.js");
  await bootSkillsPlatform({ log: (m) => console.log(m) }).catch((e) => console.error("[skills] catalog boot failed (continuing):", e?.message || e));
  boot.mark("skills");
  // One warning per admin-saved page of the chat operating manual that hides newer shipped text
  // (src/gateway/guide-overrides.ts). Never awaited and never thrown: its git calls are time-boxed
  // and it must not hold up or fail the boot.
  void import("./gateway/guide.js").then(({ logGatewayGuideOverrideStatus }) => logGatewayGuideOverrideStatus()).catch(() => {});
  // Every boot: 0700 the runtime root and 0600 the credential files (settings.json, users.json,
  // gateway.db + its WAL). They predate this hardening on existing installs, so chmod rather than
  // relying on create-time modes.
  const { failed: hardenFailed } = hardenRuntimeFiles();
  assertRuntimeHardening({ failed: hardenFailed });
  // The same outbound SSH identity is used by every channel, including direct-host sudo turns.
  ensureAgentSshIdentity();
  // Host metrics belong to the daemon, never to an engine container. Sampling is asynchronous
  // and failure is reported on the admin page without holding up chat or startup.
  void Promise.resolve().then(() => startSystemHealth()).catch(() => console.error("[system-health] collector startup failed"));

  // Read ONCE, before this boot writes anything: both first-boot decisions below key on it.
  const operatorConfigured = isOperatorConfigured(getSettings());
  // Brand-new install (nothing an operator wrote in settings.json — the installer's own
  // pre-boot keys don't count) → mint an admin password rather than leaving the whole API open.
  // Printed once here because it is stored hashed and can't be read back. An existing install is
  // never touched: generating one there would lock the operator out.
  const generated = await ensureAdminPasswordOnFirstBoot({
    configured: operatorConfigured,
    hasPassword: Boolean(getAdminPassword()),
    generate: () => randomBytes(12).toString("base64url"),
    save: async (pw) => saveSettings({ adminPassword: await hashPassword(pw) }),
  });
  if (generated) {
    console.log("\n[gateway] ─── first boot ────────────────────────────────────────────");
    console.log(`[gateway] Admin password generated: ${generated}`);
    console.log("[gateway] Save it now — it is stored hashed and cannot be shown again.");
    console.log("[gateway] Change it any time in the admin UI under Settings.");
    console.log("[gateway] ────────────────────────────────────────────────────────────\n");
  }
  // The strict-secrets default (container-secrets P4), pinned AFTER the password so a crash in
  // between can never make a fresh install look configured and skip its password: a new install is
  // strict, an upgraded one keeps unruled secrets raw-and-flagged until an admin turns strict on.
  try {
    pinEgressSecretsStrictDefault({ configured: operatorConfigured });
  } catch (e) {
    console.warn(`[gateway] could not store the strict-secrets default (strict applies): ${e?.message || e}`);
  }
  // The container process limit's default rose from 1,024 to 4,096; an install that stored the old
  // default (the Settings page saves it with every other container field) is moved once.
  try {
    const raised = raiseLegacyPidsLimitDefault();
    if (raised) console.log(`[gateway] container process limit raised from the old default 1024 to ${raised} (Settings → Container runtime changes it)`);
  } catch (e) {
    console.warn(`[gateway] could not update the stored container process limit: ${e?.message || e}`);
  }
  // Once per install: a channel's own Codex account (the legacy channel sign-in) becomes an engine
  // license limited to that channel, keeping its login. Never fatal; see the module.
  try {
    const { migrateChannelCodexAccounts } = await import("./gateway/channel-codex-migration.js");
    await migrateChannelCodexAccounts();
  } catch (e) {
    console.warn(`[gateway] channel Codex accounts were not moved to licenses (they keep working as before): ${e?.message || e}`);
  }
  // Once per install: people who are no ChannelGate user leave the conversations' named-member
  // and manager lists (the retired guest grant). Never fatal; see the module.
  try {
    const { cleanGuestLists } = await import("./gateway/guest-list-cleanup.ts");
    await cleanGuestLists();
  } catch (e) {
    console.warn(`[gateway] guest-list cleanup did not run: ${e?.message || e}`);
  }
  console.log(`[gateway] runtime root: ${root}`);
  console.log(`[gateway] singleton lock: ${lock.file}`);
  boot.mark("setup");

  const engineHealth = await getEngineHealth();
  for (const [id, check] of Object.entries(engineHealth)) {
    if (check.available) console.log(`[gateway] ${id} CLI: ${check.version}`);
    else console.warn(`[gateway] WARNING: ${id} CLI not available — ${check.reason}`);
    // An installed-but-signed-out CLI passes the version probe and then fails (or stalls) on every
    // turn. Say it at boot, where an operator can act on it, instead of leaving it to be inferred
    // from turns that quietly fail over to the other harness.
    if (check.available && check.auth?.known && !check.auth.authenticated) {
      console.warn(`[gateway] WARNING: ${id} CLI is not signed in — ${check.auth.detail}`);
    }
    // WHICH login answers this harness's turns. For Claude that is normally the host user's own
    // `claude` sign-in (src/gateway/claude-login.js), and its session dies every few weeks — so the
    // source and that date are said out loud at boot, and warned about three days ahead.
    if (check.auth?.login?.summary) console.log(`[gateway] ${id} login: ${check.auth.login.summary}`);
    if (check.auth?.expiring) console.warn(`[gateway] WARNING: ${check.auth.expiring}`);
  }
  // Voice notes "on" with nothing installed silently fell through to Slack's transcript on every
  // clip. Say it at boot; Settings → Voice notes shows the same missing pieces.
  const whisper = whisperStatus();
  if (whisper.enabled && !whisper.ready) {
    console.warn(`[gateway] WARNING: local voice transcription is on but not installed (missing: ${whisper.missing.join(", ")}). ${WHISPER_REPAIR_HINT}`);
  }
  // Prime the shared picker/admin catalog from each harness before chat connects. Discovery is
  // best-effort and self-contained: an unavailable/old CLI leaves the bundled fallback intact.
  await refreshEngineModels();
  boot.mark("engines");
  // Container backend — the only runtime: probe the CLI, reconcile containers left by the previous
  // daemon, start the idle reaper. A host with no usable container CLI cannot run a single turn,
  // so the boot stops here with the remedy instead of coming up as a daemon that answers every
  // message with an error.
  await bootContainerRuntimeOrDie();
  boot.mark("containers");

  const PORT = Number(process.env.PORT ?? 4747);
  // Bind loopback by default — the admin surface can flip users to admin and point channel
  // folders anywhere, so LAN exposure must be a deliberate act: set CG_BIND_HOST (or `bindHost`
  // in settings.json) to "0.0.0.0". The bind is defence in depth only: without an admin password
  // the privileged API is refused on EVERY bind, loopback included, because that is also what a
  // reverse proxy or tunnel looks like (see noPasswordLockdown in src/web/auth.js).
  const HOST = getBindHost();
  // The gateway MCP server child needs the secret + daemon port for its /internal IPC calls. On the
  // Claude path they ride the --mcp-config env; on the Codex path config crosses via argv-visible
  // `-c` overrides where a secret must never appear — so persist both to a 0600 file the MCP server
  // falls back to (env wins there when present). Rewritten every boot (the secret is per-process);
  // unlink first because writeFileSync's `mode` only applies when it CREATES the file.
  try {
    const authFile = path.join(configDir(), "internal-auth.json");
    mkdirSync(configDir(), { recursive: true });
    rmSync(authFile, { force: true });
    writeFileSync(authFile, JSON.stringify({ port: PORT, secret: process.env.CG_APPROVAL_SECRET }) + "\n", { mode: 0o600 });
  } catch (e) {
    console.warn(`[gateway] couldn't write internal-auth.json — Codex-path background jobs/approvals may be unavailable: ${e.message}`);
  }

  // The gateway control MCP over a unix socket (src/mcp/socket-server.js). A containerized run has
  // no database, no config dir and no route to 127.0.0.1:<port>, so the daemon serves the control
  // plane itself and calls these handlers DIRECTLY — which is why CG_APPROVAL_SECRET and CG_PORT
  // never have to cross into a container. Started here, beside internal-auth.json, because the two
  // are the same decision made for the two transports. The handler bag is filled in a few lines
  // below (a container cannot connect before its first run, long after boot).
  const daemonHandlers = {};
  await startMcpSocketServer({ handlers: daemonHandlers, log: console });
  // The egress proxy (src/gateway/egress/service.js): the only network a proxy-mode channel
  // container has. It never fails the boot — a service that cannot start logs one line, and
  // container runs then fail closed naming the remedy instead of running on an open network.
  try {
    await startEgressService({ log: console });
    // Containers that kept running across the restart get their listener back now, not at their
    // channel's next turn (a recovered background job or an attached editor needs the network).
    const restored = await bindRunningChannelEgress({ log: console });
    egressRestoreWaiting = restored.deferred > 0;
  } catch (error) {
    console.warn(`[egress] proxy unavailable (${error?.message || error}) — container runs in proxy mode will fail closed until it starts.`);
  }
  // SSH access to channel containers (src/gateway/ssh-broker.js): binds its attach socket only when
  // the root installer has set the host up, and re-checks by itself otherwise — never fails the boot.
  await startSshBroker({ log: console });
  // The operator's terminal and VS Code attach (src/gateway/terminal-attach.ts: `npm run attach`,
  // `npm run vscode`, the "on the gateway machine" resume command): a socket under config/ that
  // only the daemon's own user reaches. Never fails the boot.
  await startTerminalAttachService({ log: console });
  // The operator's settings command (`npm run settings`: show, plan and apply a setup document
  // on the running gateway): a second socket under config/, reached only by the daemon's own
  // user. Never fails the boot.
  await startSettingsSocketService({ log: console, slack });
  boot.mark("control");

  // Daemon-owned background jobs: the run_in_background MCP tool hands long shell work here; on
  // completion we re-inject a turn into the originating thread so the agent continues on its own.
  // Shell jobs run inside the channel's container with no engine permission gate in front of the
  // command. Auto mode requires an independent admin click; Admin mode may start them directly
  // only for the admin author who already holds the permission bypass.
  const backgroundJobs = new BackgroundJobs({ slack, requestShellApproval: (req) => requestApproval(slack, req) });
  // The HTTP listener below opens long before recover() runs. Hold new starts until the persisted
  // job rows have been re-tracked, or the first API/approval-triggered job would rewrite bg_jobs
  // from a still-empty map and wipe every unrecovered row.
  backgroundJobs.armRecovery();
  const secretHostContinuation = createSecretHostContinuation({ slack });
  secretHostContinuation.start();
  setDurableApprovalExecutor((record) => record.action?.kind === THREAD_FORK_ACTION
    ? executeThreadForkApproval(record, { runBatch: saved => runApprovedThreadForks(saved, { runSlack: slackSaved => runThreadForkBatch(slackSaved, { slack }) }) })
    : record.action?.kind === INSTRUCTION_ACTION
    ? executeInstructionApproval(record)
    : record.action?.kind === CHANNEL_ACCESS_ACTION
    ? executeChannelAccessApproval(record)
    : record.action?.kind === USER_APPROVAL_ACTION
    ? executeUserApproval(record)
    : record.action?.kind === SECRET_HOST_ACTION
      ? executeSecretHostApproval(record, { enqueueContinuation: (saved) => secretHostContinuation.enqueue(saved) })
      : record.action?.kind === CONTROL_PLANE_ACTION
        ? executeControlPlaneApproval(record)
        : backgroundJobs.startApproved(record));
  // A saved control-plane call (an admin-tier tool whose card was clicked, possibly after a
  // restart) runs through the same gateway MCP server a turn uses — in-process, as the original
  // requester, with the handler's own authz check and the daemon's direct IPC — so the click
  // applies exactly what the card showed and nothing the engine would have had to re-decide.
  setControlPlaneInvoker(async ({ tool, args, channelId, slug, authorId, threadKey, approvedBy }) => {
    const ctx = ctxFromClaims(
      { channelId, slug, authorId, threadKey, approvedBy, origin: "approval", principalTrusted: true, toolset: "full" },
      { daemon: createDirectDaemonIpc(daemonHandlers) },
    );
    return createGatewayMcpServer(ctx).invokeApproved(tool, args);
  });
  // A hidden secret presented to a server nobody approved yet asks an admin in the live thread.
  setSecretHostApprovalRequester((request) => requestApproval(slack, request));
  setChannelAccessApprovalRequester((request) => requestApproval(slack, request));
  setUserApprovalRequester((request) => requestApproval(slack, request));
  setUserApprovalCardReplacer((record) => replaceApprovalCard(record, { client: slack?.getClient?.() || null }));
  // Cards and forever grants the previous daemon saved under a retired tool name after the update's
  // provisioning step had already migrated the database (first boot after the update only).
  const retiredCards = retiredToolCardsAfterUpgrade(getDb());
  if (retiredCards && (retiredCards.translated || retiredCards.closed || retiredCards.grantsRemoved)) {
    console.log(`[gateway] retired tool names: ${retiredCards.translated} card(s) carried over, ${retiredCards.closed} closed, ${retiredCards.grantsRemoved} forever grant(s) removed`);
  }
  const recoveredApprovals = recoverInterruptedApprovalExecutions();
  if (recoveredApprovals.consumed || recoveredApprovals.failed) {
    console.log(`[gateway] recovered durable approvals: ${recoveredApprovals.consumed} already started, ${recoveredApprovals.failed} failed closed`);
  }
  setActiveBackgroundJobs(backgroundJobs); // expose to the Slack /status command
  const restartCoordinator = new RestartCoordinator({
    restart: ({ reason, force = false }) => requestShutdown({ slack, code: restartExitCode(), reason, force }),
    notify: async ({ channelId, threadKey, text }) => {
      if (!channelId || !threadKey || !slack.snapshot?.().connected) return;
      await postNotice(slack.getClient?.(), { conversationId: channelId, threadKey, text });
    },
  });
  // Channel-to-channel agent mail: the daemon owns the gate, the target thread, the turn and the
  // reply's return trip (gateway/agent-mail.js). A refusal is an answer, not an exception.
  const agentMail = new AgentMail({ slack });
  setActiveAgentMail(agentMail); // the Slack `ask #channel …` directive
  const sendAgentMail = async (body) => {
    try {
      if (body?.action === "continue") return { ok: true, ...(await agentMail.requestContinue(body)) };
      return { ok: true, ...(await agentMail.send(body)) };
    } catch (error) {
      if (error instanceof AgentMailError) return { ok: false, code: error.code, error: error.message };
      throw error;
    }
  };
  // The agent in a person's own direct message works with that person's conversations
  // (gateway/dm-conversations.ts): the daemon owns the identity check, the Activity page's access
  // rule, the visible request and the report back into the direct message.
  const dmConversations = createDmConversations();
  const handleDmConversations = (body) => dmConversations.handle(body);
  Object.assign(daemonHandlers, {
    background: (body) => backgroundJobs.start(body),
    // The second argument carries the waiting tool call's signal (approvals.ts closes the card
    // when that call ends without a decision).
    approval: (body, options) => requestApproval(slack, body, options),
    restart: (body) => restartCoordinator.request(body),
    drivesync: (body) => handleDriveSyncIpc(body),
    "agent-directory": (body) => searchAgentDirectory(body),
    "agent-mail": sendAgentMail,
    "code-channel": (body) => handleCodeChannelIpc(body, { slack }),
    "skill-swap": (body) => requestSkillSwap(body),
    conversations: handleDmConversations,
    // The thread notice for a token a person just created for themselves (credential-tools.ts).
    [CREDENTIAL_NOTICE_IPC]: (body) => postCredentialNotice(body),
    // The author's own application connections, listed or one dead one removed (app-connection-tools.ts).
    [APP_CONNECTIONS_IPC]: (body) => handleAppConnections(body),
  });
  const app = createWebApp({ slack, transports, backgroundJobs, restartCoordinator, containerRuntimeStatus: containerRuntimeHealth, sendAgentMail, dmConversations: handleDmConversations });
  const server = app.listen(PORT, HOST);
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const shown = HOST === "0.0.0.0" || HOST === "::" ? "localhost" : HOST;
  console.log(`[gateway] admin + health on http://${shown}:${PORT} (bound to ${HOST})`);
  boot.mark("http");
  // Not a bind-shape warning any more: the lockdown refuses the privileged API on every bind
  // without a password, so this says the admin surface is simply unusable until one exists.
  if (!getAdminPassword())
    console.warn("[gateway] WARNING: no admin password — every privileged admin route is refused until ADMIN_PASSWORD (or settings adminPassword) is set.");
  // How the admin surface is configured, said once per boot: a cleartext or forgotten
  // ADMIN_PASSWORD in the environment, and a tunnel or proxy nobody declared.
  for (const warning of bootPostureWarnings({
    envPassword: process.env.ADMIN_PASSWORD,
    settingsPassword: getSettings().adminPassword,
    publicUrl: getPublicUrl(),
    bindHost: HOST,
    trustProxy: getTrustProxy(),
  }))
    console.warn(`[gateway] WARNING: ${warning}`);

  // Snapshot any interactive turns that were mid-run when the daemon last stopped, BEFORE Slack
  // reconnects — any active_runs row present now belongs to the previous instance (only one gateway
  // binds the port), so it was interrupted. Taking it up front means turns started by messages
  // arriving after reconnect get fresh rows and aren't mistaken for stale ones.
  const staleRuns = takeStaleRuns();
  const runRecovery = createRunRecovery(staleRuns, { slack });
  // Requests a person sent into a Microsoft Teams or Google Chat conversation (from a call or
  // their direct message) wait for that chat system's own connection, not for Slack.
  createDelegatedRecovery(takeStaleDelegatedRuns()).start();
  // Replaying an interactive turn can take hours. Reserve it through the recovery coordinator,
  // but let independent boot services (cron, digests, API delivery) start while the agent runs.
  const resumeInterruptedTurns = () => {
    void runRecovery.start().catch((e) => console.error("[gateway] run recover failed:", e?.message || e));
  };
  // Both wait for Slack membership: a survivor in a Slack channel is replayed when its channel is
  // verified, and the containers of Slack channels that kept running get their egress listener
  // back then (the boot pass above ran before Slack connected and could only count them).
  afterMembershipVerified = () => {
    resumeInterruptedTurns();
    if (egressRestoreWaiting) {
      egressRestoreWaiting = false;
      bindRunningChannelEgress({ log: console })
        .then((restored) => { egressRestoreWaiting = restored.deferred > 0; })
        .catch((e) => console.warn(`[egress] could not restore running container listeners: ${e?.message || e}`));
    }
  };

  // License verification (src/ee/license.js). Deliberately started here and NOT awaited: the
  // ChannelGate platform is a remote HTTP service and the daemon must come up whether or not it
  // answers. The run gate reads the CACHED state until this lands, and "never verified yet" is the
  // grace state, not a lockout. Usage reporting is counts-only and equally fire-and-forget.
  startLicenseVerification();
  startUsageReporting();

  // Connect Slack if tokens are configured (settings.json or .env). Can also be (re)connected
  // at runtime from the admin Settings page.
  if (hasSlackConfig()) {
    await slack.connect(resolveSlackConfig());
    await membershipRecovery.reconcile();
  }
  else console.log("[gateway] Slack tokens not set — set them in the admin Settings page (admin UI still available).");

  // The other surfaces, on the same terms: connect what is configured, and never let a bad
  // credential stop the daemon from coming up.
  await connectConfiguredPlatforms(transports).catch((e) => console.error("[gateway] platform connect failed:", e?.message || e));
  boot.mark("chat");
  console.log(boot.line());

  stopTurnAnswerRecovery = startTurnAnswerRecovery(slack);

  // Recover background jobs that were in-flight when the daemon last stopped: re-attach to ones
  // still running, or post an "interrupted by restart" continuation for ones that already exited.
  await backgroundJobs.recover().catch((e) => console.error("[gateway] bg recover failed:", e?.message || e));
  await agentMail.recover().then((r) => {
    if (r.interrupted || r.redelivered) console.log(`[gateway] agent mail recovery: ${r.interrupted} interrupted, ${r.redelivered} replies redelivered`);
  }).catch((e) => console.error("[gateway] agent mail recover failed:", e?.message || e));

  // Auto re-run interactive Slack turns that were interrupted mid-flight by the restart — resumes
  // the same thread/session and posts the answer. Runs after Slack is connected so it can post.
  if (staleRuns.length) console.log(`[gateway] recovering ${staleRuns.length} interrupted turn(s)…`);
  resumeInterruptedTurns();

  // Auto re-run API jobs that were queued/running when the daemon restarted. Slack-backed API jobs
  // resume in their original thread; headless jobs resume silently and finish through status/webhook.
  await recoverApiRuns({ slack }).catch((e) => console.error("[gateway] API run recover failed:", e?.message || e));

  // Cron scheduler: fires saved per-channel jobs (posts results to the channel via Slack).
  startScheduler({ slack });
  agentDirectoryRefresh = startAgentDirectoryRefresh();

  // Git skill sources: periodic sync (settings: skillsSyncIntervalMinutes; 0 = off).
  startSkillsSync({ log: (m) => console.log(m) });

  // Opt-in no-response thread nudges (per-user preference).
  startNudgeSweep({ slack });
  startThreadMarkerSync({ slack });

  // Hourly watch on the Claude login the gateway authenticates with: it hard-expires every few
  // weeks and only a new interactive `claude` sign-in moves the date, so the three-day warning has
  // to reach an admin on their own chat system instead of waiting for the next boot log.
  claudeLoginWatch = startClaudeLoginWatch();

  // Personal pending-response follow-up digests (DM each approved user at 08:00 & 14:00).
  startFollowupDigest({ slack });
  // Teams and Google Chat digests run on their own transports' readiness (platform-followups.ts).
  startPlatformFollowupDigest();

  // Scheduled two-way Google Drive ↔ channel-folder sync (dormant unless enabled + configured).
  startDriveSync(); // DMs admins (each on their own chat system) when a channel's sync is wedged

  // Hourly scan for engine usage the gateway did NOT launch — a terminal/VS Code/desktop session on
  // this host, or one inside a channel container someone SSH'd into. Read-only, deferred past boot,
  // and it never starts a container: a stopped channel is simply picked up on a later pass.
  startExternalUsageScan({ log: (m) => console.log(m) });

  // One-shot Codex usage-history maintenance. After an update introduces accounting schema v10 (which
  // marks pre-existing codex rows legacy-unverified), reconstruct per-turn + subagent usage from
  // surviving rollouts — the same idempotent path as `npm run usage:repair -- --apply`, with a DB
  // backup first. Fire-and-forget: rollout scanning can take a while and must not delay Slack.
  // Records a batch even when nothing matches, so later boots see nothing pending and skip.
  autoRepairCodexUsageHistory()
    .then((r) => {
      if (r.applied) console.log(`[gateway] usage history auto-repair done (batch ${r.batchId})`);
      return autoRefreshCodexPricing();
    })
    .then((r) => { if (r.applied) console.log(`[gateway] Codex pricing history refresh done (${r.basis})`); })
    .catch((e) => console.error("[gateway] usage maintenance failed:", e?.message || e));
}

for (const sig of ["SIGINT", "SIGTERM", "SIGUSR2"]) {
  process.on(sig, () => {
    // Release the runtime services first: unlink the control socket (and drop any container
    // connections still holding it open) and stop the container reaper's timers. Both are fast and
    // best-effort — deliberately NOT awaited, so they can never delay or block the real drain.
    void stopRuntimeServices(sig);
    requestShutdown({ slack, code: sig === "SIGUSR2" ? restartExitCode() : 0, reason: sig });
  });
}

main().catch((err) => {
  console.error("[gateway] fatal:", err);
  process.exit(1);
});
