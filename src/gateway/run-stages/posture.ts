// Stages 20 and 21 of a turn: how much the run may do (escalation, the admin unattended tier, the
// home guard, the harness's compiled confinement), and the `run_config` record of all of it.
import { workIntent } from "../chat-work.ts";
import { unservedModelReason, requireAdapter } from "../../engines/registry.js";
import { DEFAULT_SILENCE_WINDOWS } from "../../engines/watchdog.js";
import { networkEnforcedFor } from "../../engines/network-policy.js";
import { assertUserSkillOverlaySupported } from "../run-grant-artifacts.js";
import { logEvent } from "../../util/logger.js";
import { parseTimeoutMs } from "../run-attempts/classify.ts";
import { mayEscalate, adminUnattendedTier, homeGuardRequired } from "./escalation.ts";
import type { AfterIntegrations, AfterPosture, Meta, PostureFacts, RunTarget } from "./types.ts";

export async function resolvePosture(ctx: AfterIntegrations): Promise<PostureFacts> {
  const { origin, channelId, overrides, engine, target, authorIsAdmin, rankUntrusted, sudoSchedule, clean, userSkills, settingsFile, adminSettingsFile, sideQuestion } = ctx;
  let meta: Meta = ctx.meta;
  // A side question only reads: whatever the conversation's mode, it gets no write tier, no
  // auto-approval and no bypass (its origin never escalates, ./escalation.ts).
  if (sideQuestion || workIntent(ctx.chatInput)?.review) meta = { ...meta, adminMode: false, allowBash: false, autoMode: false };
  // `authorIsAdmin` is this author id's own store record, read for this spawn (the integrations
  // stage). The origin and the conversation's chat system decide whether the run may escalate at
  // all (./escalation.ts originMayEscalate).
  const dangerouslySkip = mayEscalate({ meta, isAdminAuthor: authorIsAdmin, untrustedPrincipal: rankUntrusted, origin, sudoSchedule, channelId });
  // Admin outranks auto: a non-escalated run whose STORED author is an admin in an adminMode
  // channel runs at the AUTO tier (writable work folder, auto-approved permission prompts)
  // instead of the read floor. This covers every daemon origin — background agents, their
  // continuations, schedules, recovery — which used to complete read-only in admin channels and
  // silently do nothing. Ordinary unattended work remains capped at auto; an explicitly approved
  // sudo task is the separately validated exception and already has dangerouslySkip above.
  const adminUnattended = adminUnattendedTier({ meta, isAdminAuthor: authorIsAdmin, untrustedPrincipal: rankUntrusted, dangerouslySkip });
  if (adminUnattended) meta = { ...meta, autoMode: true };
  // The bypass allowance rides per-spawn: only an escalated run gets the settings variant that
  // honors --dangerously-skip-permissions; the shared channel settings file always hard-disables
  // it, so a non-admin run (even in an adminMode channel) can never be escalated by the file.
  //
  // Home guard (CTR-30): while this channel's container mounts the operator home, the mount is
  // read-write for EVERY process in it, so a run that is not an admin author's — a member's turn,
  // their background agents — is held to reading: Claude gets home-guard settings
  // (shell and file writes denied, not asked — see folders.js buildSettings), Codex its read-only
  // sandbox with no auto-approved escalation.
  const homeGuarded = homeGuardRequired({ target, dangerouslySkip, adminUnattended });
  const sharedRunSettingsFile = dangerouslySkip && adminSettingsFile ? adminSettingsFile : settingsFile;

  // The compatibility gate above DROPS a model of the other harness, which is right for a stored
  // value nobody is waiting on. A run API caller named this model for this one run: answering it
  // with a different model would look like success, so the job fails with the reason instead. The
  // API refuses the same thing at admission whenever the license is already known there; this is
  // the reused conversation, whose license is only known now.
  if (origin === "api_foreground") {
    const unserved = unservedModelReason(overrides?.model, engine);
    if (unserved) throw new Error(`${unserved} Name the license that serves it in \`harness\`, or omit \`model\`.`);
  }
  const timeoutMs = parseTimeoutMs(process.env.COMMAND_TIMEOUT);
  // How long a turn may stay SILENT in total before we treat it as wedged. COMMAND_TIMEOUT is now
  // only how often a quiet turn REPORTS itself (see engines/watchdog.js); this is the give-up
  // point. Defaults to 3 quiet windows.
  const maxSilenceMs = process.env.CG_MAX_SILENCE ? parseTimeoutMs(process.env.CG_MAX_SILENCE) : timeoutMs * DEFAULT_SILENCE_WINDOWS;
  // Non-bypass runs route permission prompts to our MCP tool, which surfaces Slack approval
  // buttons (Claude only; Codex has its own approval model). With dangerouslySkip there are no
  // prompts to route. Clean mode has no gateway MCP server, so the tool can't exist — non-allowlisted
  // tools are simply denied headless (only the lockdown's allow-list + admin bypass apply).
  const permissionPromptTool = dangerouslySkip || clean ? "" : "mcp__gateway__permission_prompt";
  // Compile intent into the selected engine's real confinement. Both Claude and Codex receive the
  // exact same normalized admin allowlist; each adapter must either enforce it inside the
  // container or fail closed before spawning.
  const adapter: Record<string, any> = requireAdapter(engine);
  assertUserSkillOverlaySupported(adapter, userSkills);
  const codexWritable = !homeGuarded && Boolean(meta.allowBash || meta.autoMode);
  const confinement = adapter.compileConfinement({ allowNetwork: Boolean(meta.allowNetwork), writable: codexWritable });
  const networkPolicy = confinement.network;
  if (!confinement.supported) {
    throw new Error(`${confinement.reason}. Turn network off or switch this thread to an engine that supports this policy.`);
  }
  const codexNetwork = networkPolicy.mode !== "off";
  const codexAutoApprove = !homeGuarded && Boolean(meta.autoMode);
  return { dangerouslySkip, adminUnattended, meta, homeGuarded, sharedRunSettingsFile, timeoutMs, maxSilenceMs, permissionPromptTool, adapter, codexWritable, confinement, networkPolicy, codexNetwork, codexAutoApprove };
}

// How this turn's container reached the network, for `run_config`: "proxy" (the egress proxy is its
// only network), "proxy+raw" (the proxy plus an admin-granted raw bridge), "bridge" (the legacy
// egress mode), "unavailable" (proxy mode with the service down — the turn fails closed) or "host".
function egressLabel(target: RunTarget, isolated: boolean): string {
  if (!isolated) return "host";
  const plan = target?.container?.egress;
  if (plan?.active) return plan.rawNetwork ? "proxy+raw" : "proxy";
  return plan?.mode === "bridge" ? "bridge" : "unavailable";
}

export async function recordRunConfig(ctx: AfterPosture): Promise<Record<string, never>> {
  const {
    channelId, authorId, threadKey, origin, entry, engine, model, target, isolatedRuntime, sessionCarried, sessionEngine, isNew,
    clean, meta, sudoThread, sudoSchedule, homeGuarded, networkPolicy, egressRunEnv, dangerouslySkip, adminUnattended,
    codexWritable, codexNetwork, codexAutoApprove, composio, progressReportEnabled, makeToolboxUrl, makeToolboxKey, customMcps,
  } = ctx;
  await logEvent("run_config", {
    channel: channelId,
    author: authorId,
    slug: entry.slug,
    threadKey,
    origin,
    engine,
    model,
    // WHERE it ran, and why that backend was chosen — the first question of any container
    // incident, and the only record of it once the turn is over.
    runtime: target.backend,
    runtimeReason: target.reason,
    // Only present when this turn's resume was preceded by a carry-over — the record that a
    // backend change did NOT cost the thread its engine history.
    ...(sessionCarried ? { sessionCarried } : {}),
    sessionEngine,
    isNewSession: isNew,
    clean,
    adminMode: Boolean(meta.adminMode),
    sudoThread,
    sudoSchedule,
    autoMode: Boolean(meta.autoMode),
    allowBash: Boolean(meta.allowBash),
    allowNetwork: Boolean(meta.allowNetwork),
    // Present only when this run was held read-only because the container mounts the operator home.
    ...(homeGuarded ? { homeGuard: true } : {}),
    networkPolicy: networkPolicy.mode,
    // Whether that mode was a real boundary for THIS turn: true when the egress proxy is the
    // container's only network; false for the legacy bridge mode, a raw-socket channel or a sudo
    // host turn — where the compiled mode is only what the engines are TOLD. Recorded next to the
    // mode so an operator reading `run_config` after an incident cannot mistake one for the other.
    networkEnforced: networkEnforcedFor(target),
    egress: egressLabel(target, isolatedRuntime),
    ...(egressRunEnv.unprotected.length ? { egressUnprotected: egressRunEnv.unprotected } : {}),
    ...(egressRunEnv.withheld.length ? { egressWithheld: egressRunEnv.withheld } : {}),
    dangerouslySkip,
    adminUnattended,
    codexWritable,
    codexNetwork,
    codexAutoApprove,
    composioMode: composio.mode,
    progressReport: progressReportEnabled,
    allowedMcpCount: clean ? 0 : (Array.isArray(meta.allowedMcps) ? meta.allowedMcps.length : 0),
    composioUser: composio.user.source,
    composio: composio.shared.source,
    makeToolbox: Boolean(makeToolboxUrl && makeToolboxKey),
    customMcps: Object.keys(customMcps),
  });
  return {};
}
