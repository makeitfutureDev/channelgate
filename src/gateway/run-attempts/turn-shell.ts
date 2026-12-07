// The shell of a turn: what it sets up before its first attempt and takes down after its last.
//
// The orchestrator (gateway/run.js `runMessageImpl`) keeps the ORDER of a turn's steps; this file
// holds what surrounds them:
//   openTurn   the state the attempts share, the redacted answer stream, the event scoping, the
//              gateway's notes, the MCP payload of the turn's own license and the 0600 files it is
//              written to, the facts every attempt hands its harness, the failover plan
//   failTurn   what a turn that threw records
//   closeTurn  the final sweep, on every exit: answer, error or stop
// Nothing is acquired or minted while the turn opens: the run slot, the lease, the liveness mark
// and the capability are taken by the orchestrator at their own place in the turn, and released
// here.
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isAdmin } from "../../config/store.js";
import { runTmpDir } from "../../config/paths.js";
import { mcpTransportOf } from "../../engines/registry.js";
import { releaseRemoteMcps } from "../../mcp/remote-mcp-registry.js";
import { logEvent } from "../../util/logger.js";
import { plainFailureText } from "../../util/process-outcome.js";
import { createSecretRedactor, redactSecretFields, redactSecretValues } from "../../util/redact.js";
import { seedAgyRunHome, settleAgyRunHome } from "../agy-login.ts";
import { createAgyRunHome, releaseAgyRunHome } from "../agy-run-home.ts";
import { forgetAgyGuard, guardAgyWorkspace, rememberAgyGuard } from "../agy-workspace-guard.ts";
import { approvalPostureFor } from "../approval-posture.ts";
import { writeComposioExecGrant } from "../composio-exec-grant.js";
import { noticeUnavailableConnections } from "../connection-notice.ts";
import { noteDirectPermissionRequest } from "../direct-permission-requests.ts";
import { mcpConfigUrls, noteChannelMcpHosts } from "../egress/service.js";
import { projectChannelRules } from "../folders.js";
import { buildEngineMcpRuntime } from "../run-engine-mcp.js";
import { requireProductLicenseAdmission, settleProductLicenseAdmission } from "../run-stages/product-license.ts";
import type { RunContext, RunTarget, Untyped } from "../run-stages/types.ts";
import { authorizedSudoSchedule } from "../schedule-sudo.js";
import { saveSession } from "../sessions.js";
import { removeSharedPath, writeSharedFile } from "../shared-files.ts";
import { createSkillUsageRecorder } from "../skills/usage.js";
import type { TurnEvent } from "../turn-request.ts";
import { resolveTurnFailover } from "./candidates.ts";
import { buildHealedPrompt } from "./classify.ts";
import { baseResultFacts, recordFailedTurn } from "./post-run.ts";
import { createScopedRunEventHandler } from "./turn-events.ts";
import type { AttemptLoopState, ShellTurn, TurnIo, TurnShellRequest } from "./types.ts";

// The directory this turn's per-run, ENGINE-FACING files go in (the --mcp-config file today; the
// grant artifacts resolve the same way in run-grant-artifacts.js). Every channel turn gets its
// channel's artifact dir, which the backend bind-mounts at the identical absolute path — nothing under gatewayRoot() may be handed
// to a containerized engine, because that tree is never mounted.
export function runArtifactRoot(target: RunTarget | null = null): string {
  return target?.artifactDir || runTmpDir();
}

type Redactor = { push(text: string): string; flush(): string };

/** The caller's `onDelta` behind the secret redactor, and the two things done to its holdback. */
function answerStream(onDelta: TurnShellRequest["onDelta"], outputSecrets: string[]) {
  // Resolve integration credentials before constructing the streaming holdback. No engine has
  // started yet, so all values passed to either primary or fallback are covered from its first byte.
  let deltaRedactor: Redactor | undefined;
  // A secret an attempt adds later (an Antigravity license's sign-in, copied into its run home just
  // before it spawns) rebuilds the holdback, after releasing what the old one held.
  let known = outputSecrets.length;
  const scopedOnDelta = !onDelta ? onDelta : (text: string) => {
    if (deltaRedactor && outputSecrets.length !== known) {
      const held = deltaRedactor.flush();
      deltaRedactor = undefined;
      if (held) onDelta(held);
    }
    if (!deltaRedactor) known = outputSecrets.length;
    deltaRedactor ||= (createSecretRedactor as Untyped)(outputSecrets) as Redactor;
    const safe = deltaRedactor.push(text);
    if (safe) onDelta(safe);
  };
  return {
    onDelta: scopedOnDelta,
    // The answer streamed so far is superseded: its held secret prefix must not survive into the
    // next answer's first delta or the terminal flush.
    reset: () => { deltaRedactor = undefined; },
    flush: () => deltaRedactor?.flush() || "",
  };
}

/** The caller's `onEvent` behind the event scoping, the skill-usage recorder and the redactor. */
function eventStream(ctx: RunContext, request: TurnShellRequest, state: AttemptLoopState, resetAnswerStream: () => void) {
  const { entry, engine, sessionId, nativeCompact, outputSecrets, clean, untrustedPrincipal, origin } = ctx;
  const { channelId, authorId, threadKey, onEvent, progressReport } = request;
  // Native `/loop` pacing (see engines/loop-wakeup.js). The harness's wakeup/cron timers cannot
  // outlive this process, so the daemon reads the model's LAST pacing decision off the stream and
  // hands it to the caller on the result; whoever owns a thread to post into decides whether to
  // arm it. Deliberately not forwarded to `onEvent`: it is control data for the daemon, not a row
  // for the Slack toolbox. Last call wins — a turn that schedules and then stops must end stopped.
  // Kept in `state.loopWakeup`.
  // Skill usage telemetry (skills/usage.js): every tool_use on the stream passes through the
  // recorder, which writes one row per skill fired in this run — exact for Claude's Skill tool,
  // inferred for a read of a SKILL.md. Best-effort by construction; it never throws into the run.
  const skillUsage = createSkillUsageRecorder({
    channelSlug: entry.slug,
    conversationId: channelId,
    userId: untrustedPrincipal ? "" : authorId,
    engine,
    sessionId,
    runId: randomUUID(),
    origin,
  });
  const scopedOnEvent = createScopedRunEventHandler((event: TurnEvent) => {
    // Native background joins discard pre-launch narration. Its held secret prefix must not
    // survive to the accepted final delta or the terminal holdback flush.
    if (event?.kind === "answer_reset") resetAnswerStream();
    if (nativeCompact && event?.kind === "compaction" && event.trigger === "manual") state.nativeCompacted = true;
    if (event?.kind === "loop_wakeup") {
      state.loopWakeup = redactSecretFields(event, outputSecrets);
      return undefined;
    }
    // The model called the permission tool itself, naming a tool: recorded under the SAME channel
    // and thread its capability carries, so the approval that call raises can be approved once
    // and is never remembered (gateway/direct-permission-requests.ts). Daemon control data.
    if (event?.kind === "permission_prompt_direct") {
      noteDirectPermissionRequest({ slug: entry.slug, threadKey, toolName: event.toolName as string });
      return undefined;
    }
    try {
      skillUsage.onEvent(event);
    } catch {
      /* telemetry must never affect the turn */
    }
    return onEvent?.(redactSecretFields(event, outputSecrets));
  }, { progressReport, clean });
  // The gateway's own statement about THIS turn, addressed to the reader rather than to the card:
  // a surface that streams its answer writes the message from the live stream, so a note the
  // orchestrator only prepends to the finished `content` is delivered to nobody. Emitted before
  // the engine that will answer is spawned (the note describes a decision already taken), so it
  // lands at the head of the answer; a surface with no stream ignores the event and renders the
  // same sentence from `content`.
  const announceAnswerNote = (text: string, { replace = false }: { replace?: boolean } = {}) => {
    try {
      onEvent?.({ kind: "answer_note", scope: "gateway", text: redactSecretValues(text, outputSecrets), ...(replace ? { replace: true } : {}) });
    } catch {
      /* a status callback must never block a run */
    }
  };
  return { scopedOnEvent, announceAnswerNote };
}

/** The connections the harnesses of this turn dropped or cannot open, and the turn's own mint. */
function ownMcp(ctx: RunContext, request: TurnShellRequest, state: AttemptLoopState) {
  const { entry, origin, meta, mcpRuntimeInput, grantArtifacts, engine, target, adapter, isolatedRuntime } = ctx;
  const { channelId, authorId, threadKey } = request;
  // Minted LAZILY — after the run slot is admitted, never here. The gateway capability is a signed
  // grant with a six-hour TTL, and the queue ahead of this turn is unbounded: a turn parked behind
  // a long-running background job used to spawn on a claim that had already aged out, so its first
  // gateway MCP call failed as "expired" on a run that had not started yet. Minting at admission
  // starts the clock when the engine actually spawns — the same reason the token FILE below is
  // written post-admission. The fallback engine mints its own, at its own call time.

  // The relay registrations this turn's capabilities took (primary and fallback; containers only):
  // the turn holds each until it settles, and releases it in `closeTurn` below. A cold engine's
  // bridges have hung up by then, so the grant goes with the run; a warm Claude process keeps it
  // alive through its own open relay connections for exactly as long as the process lives, and a
  // turn that only reused a warm process drops its unused grant here (src/mcp/remote-mcp-registry.js).
  const relayJtis: string[] = [];
  // A selected optional MCP the engine cannot admit safely (missing from the host config, needs a
  // host credential, stale transport) is DROPPED from the payload by the engine's resolver instead
  // of failing the run — an optional connector is never worth the turn, and refusing to relay the
  // credential is the property that actually matters. The drop is announced, not silent: it is
  // logged as an event for the admin and prefixed to the answer the author is already getting.
  const reportRejectedMcps = async (rejected: unknown, forEngine: string) => {
    if (!Array.isArray(rejected) || !rejected.length) return "";
    await logEvent("run_mcp_dropped", {
      channel: channelId,
      slug: entry.slug,
      author: authorId,
      threadKey,
      origin,
      engine: forEngine,
      // Names and category reasons only — the resolvers never emit a path, a config value or a
      // definition, and this payload is readable in the admin observability view.
      dropped: rejected.map(({ name, reason }) => ({ name: String(name || ""), reason: String(reason || "") })),
    });
    const list = rejected.map(({ name, reason }) => `\`${String(name || "")}\` — ${String(reason || "unavailable")}`).join("; ");
    return `⚠️ _Skipped ${rejected.length === 1 ? "MCP connection" : "MCP connections"}: ${list}. The rest of this turn ran normally; an admin can fix the selection in the channel's Cloud MCP settings._\n\n`;
  };
  // The conversation keeps ONE list of selected catalog connections; the harness about to run
  // reports which of them it cannot open (`unavailableConnections`, run-engine-mcp.js). The thread
  // is told once, and again only when a failover or a harness switch changes that set
  // (connection-notice.ts). The report is RECORDED per attempt (`state.pendingConnectionNotice`)
  // and told once the turn has answered, for the harness that answered it: a primary that keeps
  // failing after each cooldown and is taken over by the other harness must not flip the thread's
  // told set back and forth (two notices per retried turn). Not awaited: a slow chat API never
  // holds the turn.
  const noticeConnections = (unavailable: unknown, forEngine: string) => { state.pendingConnectionNotice = { unavailable, engine: forEngine }; };
  // Minted with the run's RESOLVED Auto/Admin posture (`meta` after the per-run override, the
  // author tier and the admin unattended tier), signed into the capability: the daemon's approval
  // path narrows the stored channel by it, so a run API `mode: "read"` on an Auto channel gets a
  // card for Write instead of an automatic yes (src/gateway/approval-posture.ts).
  // Returns the note on the connections the resolver dropped, "" when none was.
  const mintOwnMcp = async () => {
    let rejectedMcps = [];
    let unavailableConnections = [];
    let relayJti = "";
    const own = state.ownMcp;
    ({ mcpConfigJson: own.configJson, mcpConfigFingerprint: own.configFingerprint, gatewayCapability: own.gatewayCapability, relayJti = "", pluginServers: own.pluginServers = [], managedServers: own.managedServers = [], rejectedMcps = [], unavailableConnections = [] } = await (buildEngineMcpRuntime as Untyped)({ ...mcpRuntimeInput, approvalPosture: approvalPostureFor(meta), pluginRuntime: grantArtifacts.pluginRuntime, engine, target, allowedMcps: meta[adapter.mcpMetaKey] || [], connectionList: meta.allowedMcps || [] }));
    if (relayJti) relayJtis.push(relayJti);
    const mcpDropNote = await reportRejectedMcps(rejectedMcps, engine);
    noticeConnections(unavailableConnections, engine);
    // A remote MCP the container dials itself (a selected catalog server with no credential) stays
    // reachable through the egress proxy even with the network switch off.
    if (isolatedRuntime) noteChannelMcpHosts(target, mcpConfigUrls(own.configJson));
    return mcpDropNote;
  };
  return { relayJtis, reportRejectedMcps, noticeConnections, mintOwnMcp };
}

/** The token-bearing files this turn writes under its artifact dir, every one swept at the end. */
function mcpFiles(ctx: RunContext, request: TurnShellRequest, notes: { reportRejectedMcps: TurnIo["reportRejectedMcps"]; announceAnswerNote: (note: string) => void }) {
  const { target, cwd, entry, origin, engine, untrustedPrincipal, composioUserEndpoint, composioEndpoint, meta, clean, grantArtifacts, isolatedRuntime } = ctx;
  const { channelId, authorId, threadKey } = request;
  // Tokens must never ride on argv — `ps` can read a process's args for its whole life (minutes,
  // for a warm session). The per-run MCP config (which embeds the author's tokens) is written to a
  // 0600 file and --mcp-config gets the PATH; the CLI reads it once at spawn, so deleting the
  // file when the run settles (`closeTurn` below) never affects a live process, warm or cold.
  //
  // It lives under the channel's own artifact dir — the one path both the daemon and THAT
  // channel's container can open — never the OS tmpdir or the gateway root: the daemon's tmpdir
  // and the gateway root are not mounted into any container, and a path shared between channels
  // would let one channel read a concurrent run's tokens. Codex gets its MCP config via -c
  // overrides and never uses this file. Written LAZILY — after the run slot is acquired and
  // the cooldown reroute is decided — so a token file never sits on disk during a semaphore queue
  // wait or for a turn that ends up on Codex. runArtifactRoot(target) resolves the dir for every
  // target (the daemon-internal local runtime gets the gateway run-tmp dir).
  //
  // Materialized per EXECUTING engine, not once for the primary: a cross-engine failover runs a
  // different harness, with a different MCP transport and its own resolved payload, so it needs its
  // OWN file. Deriving one path from the primary engine meant a Codex→Claude failover (Codex is
  // argv-transport, so the path was "") spawned Claude with no --mcp-config at all — no gateway
  // control server, no Composio, no catalog MCPs. Every file this turn writes is tracked here so
  // the sweep in `closeTurn` removes them all.
  //
  // A home-file harness (Antigravity) reads its MCP servers only from a config file inside its
  // HOME, so it gets a whole private home per attempt instead (gateway/agy-run-home.ts) — written
  // only after the work folder passed the Antigravity configuration check
  // (gateway/agy-workspace-guard.ts: configuration nobody approved refuses the turn before
  // spawn) — and the path materialized is the home, which attempt-context.ts hands the runner.
  // A server agy cannot open (an SSE-only one) is dropped from the home's config and announced like
  // any other dropped connection. On an Antigravity personal sign-in license the home also gets a
  // copy of the license's sign-in file (gateway/agy-login.ts), whose values join the run's
  // redactor; a copy the CLI refreshed is written back to the license before the home is swept.
  const mcpConfigFiles: string[] = [];
  const materializeMcpConfig = async (forEngine: string, json: string) => {
    const transport = mcpTransportOf(forEngine);
    if (transport === "home-file") return materializeRunHome(forEngine, json);
    if (transport !== "file") return "";
    const root = runArtifactRoot(target);
    const file = path.join(root, `cg-mcp-${randomUUID()}.json`);
    // The container can write its artifact dir: an exclusive no-follow create (shared-files.ts).
    writeSharedFile(root, file, json, { mode: 0o600 });
    mcpConfigFiles.push(file);
    return file;
  };
  const materializeRunHome = async (forEngine: string, json: string) => {
    const snapshot = await guardAgyWorkspace({ cwd, slug: entry.slug, channelId, authorId, threadKey, meta: meta as Record<string, unknown> });
    const helperCommand = (target as { runtime?: { helperCommand?: (t: unknown, name: string) => { command: string; args?: string[] } } } | null)?.runtime?.helperCommand;
    const run = createAgyRunHome({
      artifactDir: runArtifactRoot(target),
      mcpConfigJson: json,
      clean: Boolean(clean),
      personalSkillsDir: typeof grantArtifacts?.personalSkillsDir === "string" ? grantArtifacts.personalSkillsDir : "",
      rules: await projectChannelRules(cwd),
      secretBridge: isolatedRuntime && helperCommand ? helperCommand(target, "secret-env-bridge") : null,
    });
    // The whole home is swept with the config files (removeSharedPath removes a tree).
    mcpConfigFiles.push(run.home);
    rememberAgyGuard(run.home, cwd, snapshot);
    const signIn = seedAgyRunHome(run, forEngine, { target: target as { slug?: string; platform?: string; backend?: string } | null });
    for (const secret of signIn?.secrets || []) if (!ctx.outputSecrets.includes(secret)) ctx.outputSecrets.push(secret);
    const dropNote = await notes.reportRejectedMcps(run.rejected, forEngine);
    if (dropNote) notes.announceAnswerNote(dropNote);
    return run.home;
  };
  // SDK-mode Composio: one grant file per turn for container scripts (src/mcp/composio-exec.js),
  // written at the first engine attempt (post-admission, like the MCP config) and swept with it.
  type ComposioScript = { prefix: string; file: string };
  let composioScript: ComposioScript | null = null;
  const composioScriptPrefix = async () => {
    if (!composioScript) {
      composioScript = (await (writeComposioExecGrant as Untyped)({
        target, artifactRoot: runArtifactRoot(target), cwd,
        channelId, slug: entry.slug, authorId, threadKey, origin, engine,
        principalTrusted: !untrustedPrincipal, composioUserEndpoint, composioEndpoint,
      }).catch((error: Error) => {
        console.warn(`[gateway] Composio script grant unavailable: ${error.message}`);
        return null;
      }) || { prefix: "", file: "" }) as ComposioScript;
      if (composioScript.file) mcpConfigFiles.push(composioScript.file);
    }
    return composioScript.prefix;
  };
  return { mcpConfigFiles, materializeMcpConfig, composioScriptPrefix };
}

/** What every attempt of the turn reads from the turn: its harness facts, its session and authority checks. */
function turnFacts(ctx: RunContext, request: TurnShellRequest, state: AttemptLoopState, streams: { onDelta: TurnIo["onDelta"]; onEvent: (event: TurnEvent) => unknown }) {
  const {
    entry, sessionGen, runtimeStampFor, sudoSchedule, sudoQuestion, origin, untrustedPrincipal, cwd, meta, clean, turnText,
    dangerouslySkip, runSettingsFile, permissionPromptTool, timeoutMs, maxSilenceMs, channelEnv, channelEnvFp, browserNamespace,
    codexWritable, codexAutoApprove, composioUserEndpoint, composioEndpoint, composioUserToken, composioToken,
    makeToolboxUrl, makeToolboxKey, customMcps, gatewayFsRoot, gatewayWorkspaceRoot, progressReportEnabled,
    grantArtifacts, grantFingerprint, outputSecrets,
  } = ctx;
  const { channelId, authorId, sudoScheduleId, signal, attachments, onForkSessionResolved, getFallbackContext } = request;
  const { onDelta: scopedOnDelta, onEvent: scopedOnEvent } = streams;
  // Every granted definition is explicit in the per-run payload. Keep ambient MCPs disabled
  // even when the channel selects optional servers; Clean supplies an empty payload.
  const strictMcp = true;
  // Engine-neutral early identity notification: self-minting runners may know their native
  // session before completing a turn. saveSession writes synchronously before its promise
  // returns and retains the same /clear-generation guard as the successful-result path.
  const sessionResolved = (key: string, owner: string) => (id: string) => {
    void (saveSession as Untyped)(entry.slug, key, id, owner, sessionGen, runtimeStampFor(owner))
      .then(() => { if (state.forkSourceSessionId) onForkSessionResolved?.(id); })
      .catch((error: Error) => console.warn(`[gateway] could not persist announced session: ${error.message}`));
  };
  // A task can wait for a run slot or retry on another engine after its initial admission.
  // Revocation during that wait must win before a cached host target starts a new process.
  const assertScheduledSudoAuthority = async () => {
    if (sudoSchedule && !(await (authorizedSudoSchedule as Untyped)({ id: sudoScheduleId, channelId, authorId, origin, untrustedPrincipal }))) {
      throw new Error("Sudo task authorization was revoked before the engine could start.");
    }
    if (sudoQuestion && !(await isAdmin(authorId))) throw new Error("Sudo task authorization was revoked before the engine could start.");
  };
  // What every attempt of this turn hands its harness, whichever harness or license executes it
  // (gateway/attempt-context.ts). Read at each attempt; the attempt adds what is its own.
  const attemptTurnFacts = () => ({
    origin, authorId, untrustedPrincipal, cwd, meta, clean,
    strictMcp, dangerouslySkip, settingsFile: runSettingsFile, permissionPromptTool,
    timeoutMs, maxSilenceMs, signal, onDelta: scopedOnDelta, onEvent: scopedOnEvent,
    channelEnv, channelEnvFingerprint: channelEnvFp, browserNamespace,
    writable: codexWritable, autoApprove: codexAutoApprove,
    composioUserEndpoint, composioEndpoint, composioUserToken, composioToken,
    makeToolboxUrl, makeToolboxKey, customMcps, gatewayFsRoot, gatewayWorkspaceRoot, progressReport: progressReportEnabled,
    grantArtifacts, grantFingerprint, attachments,
  });
  // Decode the provider document before exact-value redaction. Bound the safe sentence only at
  // the output boundary so a character limit cannot split a JSON field or a protected value.
  const providerFailureSummary = (message: unknown) => redactSecretValues(plainFailureText(message, Number.MAX_SAFE_INTEGER), outputSecrets);
  // A session heal (resume failed / resumed empty → fresh session) re-runs the SAME message, but
  // the fresh session has none of the thread's context: at the Slack layer the thread transcript
  // is only injected the very FIRST time the bot enters a thread, so a healed retry of "check
  // again" would run context-blind. Mirror the Codex-fallback pattern: prepend the lazily-fetched
  // thread transcript (when the caller provided a fetcher) plus a session-was-lost note, so the
  // healed session continues the conversation instead of starting amnesiac.
  const healedPrompt = async () => {
    if (!getFallbackContext) return null;
    const ctx = await getFallbackContext().catch(() => "");
    return buildHealedPrompt(ctx, turnText);
  };
  return { sessionResolved, assertScheduledSudoAuthority, attemptTurnFacts, providerFailureSummary, healedPrompt };
}

/**
 * The turn, as its attempts see it, before anything is acquired. `request` is what the caller
 * handed `runMessage`, read as it was handed; every other fact is the stages' context.
 */
export function openTurn(ctx: RunContext, request: TurnShellRequest): ShellTurn {
  // The pipeline already refused a context without the product license's admission; no attempt
  // is set up without one either.
  requireProductLicenseAdmission(ctx);
  // What the attempts of this turn still change (run-attempts/types.ts): the model it settles on,
  // the session of its own license (`own`, the stages' resolved session to start with), the notes its answer leads with, its fork source, the payload minted for its own license, the
  // run slot and the lease it holds. `engineStarted` flips at the spawn: a turn that dies before
  // its engine process ever starts must not leave the session row it minted behind.
  const state: AttemptLoopState = {
    model: ctx.model, runWarning: ctx.runWarning, forkSourceSessionId: ctx.forkSourceSessionId,
    own: { sessionId: ctx.sessionId, fresh: ctx.isNew, forkFellBack: false, capacityNote: "" },
    skillSwap: { pending: null, swapped: false, note: "" },
    engineStarted: false, nativeCompacted: false, loopWakeup: null,
    ownMcp: { configFile: "", configJson: "", configFingerprint: "", gatewayCapability: "", pluginServers: [], managedServers: [] },
    releaseRunSlot: null, runtimeLease: null, runtimeBroughtUp: false, processNoticesGiven: new Set(),
    pendingConnectionNotice: null,
  };
  const answer = answerStream(request.onDelta, ctx.outputSecrets);
  const { scopedOnEvent, announceAnswerNote } = eventStream(ctx, request, state, answer.reset);
  const { relayJtis, reportRejectedMcps, noticeConnections, mintOwnMcp } = ownMcp(ctx, request, state);
  const { mcpConfigFiles, materializeMcpConfig, composioScriptPrefix } = mcpFiles(ctx, request, { reportRejectedMcps, announceAnswerNote });
  const { sessionResolved, assertScheduledSudoAuthority, attemptTurnFacts, providerFailureSummary, healedPrompt } = turnFacts(ctx, request, state, { onDelta: answer.onDelta, onEvent: scopedOnEvent });
  // Who may answer instead of this license, and what the thread pinned (run-attempts/candidates.ts,
  // the plan in run-attempts/failover.ts).
  const failover = resolveTurnFailover(ctx);
  return {
    ctx, state, failover, seams: request.seams,
    baseResult: baseResultFacts(ctx, state),
    io: {
      onDelta: answer.onDelta, resetAnswerStream: answer.reset, announceAnswerNote, providerFailureSummary, attemptTurnFacts, composioScriptPrefix,
      sessionResolved, assertScheduledSudoAuthority, materializeMcpConfig, reportRejectedMcps, noticeConnections, relayJtis,
    },
    shell: {
      request, mintOwnMcp, healedPrompt, mcpConfigFiles, flushAnswerStream: answer.flush,
      unregisterSkillSwap: null, releaseEgressLive: null,
    },
  };
}

/** A turn that threw: the pin facts, the unused session row, redaction and its usage (./post-run.ts). */
export async function failTurn(turn: ShellTurn, error: unknown): Promise<void> {
  // The pin facts, the unused session row, redaction and the failed turn's usage, in that
  // order (run-attempts/post-run.ts).
  await recordFailedTurn(turn, error);
  // Nothing answered: no harness to tell the thread about.
  turn.state.pendingConnectionNotice = null;
}

/** Every exit of the turn, in this order: answer, error or stop. Each step stands on its own. */
export async function closeTurn(turn: ShellTurn): Promise<void> {
  const { ctx, state, shell, io } = turn;
  const { entry, target, grantArtifacts } = ctx;
  const { channelId, threadKey, signal, onDelta } = shell.request;
  if (state.pendingConnectionNotice && !signal?.aborted) {
    const { unavailable, engine: answeredBy } = state.pendingConnectionNotice;
    void noticeUnavailableConnections({ slug: entry.slug, conversationId: channelId, threadKey, engine: answeredBy, unavailable: unavailable as Parameters<typeof noticeUnavailableConnections>[0]["unavailable"] });
  }
  // Release whatever the streaming redactor was still holding back, exactly as the mention
  // holdback does — otherwise every answer in a channel with secrets loses its last few
  // characters from the live message.
  try {
    const tail = shell.flushAnswerStream();
    if (tail && onDelta) onDelta(tail);
  } catch { /* the answer is already delivered; a flush failure must not mask the real outcome */ }
  // The turn no longer needs the run environment up. Releasing is also the activity stamp the
  // idle reaper counts from, so it must happen on every exit — answer, error, or stop.
  try { state.runtimeLease?.release(); } catch { /* a lease that cannot be released must not mask the turn's outcome */ }
  try { shell.unregisterSkillSwap?.(); } catch { /* registry bookkeeping must not mask the turn's outcome */ }
  try { shell.releaseEgressLive?.(); } catch { /* liveness bookkeeping must not mask the turn's outcome */ }
  // The product license counts a turn whose engine process started; one that ended before that
  // (lease, warm-up, credential gate, budget, a stop) gets its run and new thread slot back.
  settleProductLicenseAdmission(ctx, { engineStarted: state.engineStarted });
  state.releaseRunSlot?.();
  // Best-effort: the config file only matters at spawn time. A leftover from a daemon crash
  // sits 0600 under the (read-denied) gateway root until the next boot sweeps it (an Antigravity
  // run home: until the channel's next Antigravity attempt sweeps it, gateway/agy-run-home.ts). A
  // turn that failed over wrote two — the primary engine's and the fallback's — so sweep every one.
  for (const file of shell.mcpConfigFiles) {
    await settleAgyRunHome(file); // an Antigravity sign-in the CLI refreshed goes back to its license; else a no-op
    forgetAgyGuard(file); // an Antigravity run home's guard snapshot; a no-op for a config file
    releaseAgyRunHome(file); // likewise: the home is no longer a live attempt's
    try { removeSharedPath(runArtifactRoot(target), file); } catch { /* the stale-file sweeps are the backstop */ }
  }
  for (const jti of io.relayJtis) releaseRemoteMcps(jti);
  await grantArtifacts.cleanup().catch(() => {});
}
