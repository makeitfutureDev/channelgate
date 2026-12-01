import { spawn } from "node:child_process";
import { processFailureMessage } from "../util/process-outcome.js";

export const RUN_ORIGINS = Object.freeze(["slack_foreground", "googlechat_foreground", "msteams_foreground", "msteams_meeting_transcript", "api_foreground", "voice_call", "dm_request", "ssh_session", "schedule", "background_agent", "agent_message", "continuation", "recovery", "diagnosis", "memory_review"]);
export const PRINCIPAL_KINDS = Object.freeze(["user", "daemon"]);

// Which principal kind each origin implies for a TRUSTED author. Explicit per-origin — the old
// `origin.endsWith("foreground")` convention would silently classify any future `*_foreground`
// origin as a live user. Audit labeling only; escalation never reads this.
export const PRINCIPAL_KIND_BY_ORIGIN = Object.freeze({
  slack_foreground: "user",
  // A Google Chat / Teams turn is authored by a human the platform authenticated for us, exactly
  // like a Slack one. It is a separate origin rather than a shared "chat_foreground" so the audit
  // trail says which surface a run came from, and so escalation stays a per-surface decision
  // instead of one a new platform inherits by naming itself.
  googlechat_foreground: "user",
  msteams_foreground: "user",
  api_foreground: "user",
  // A task the caller dispatched by voice (gateway/voice/calls.js): the person was authenticated
  // by their Activity session and authorized like a poster in the bound thread. It is a live user
  // turn for progress and queueing, but deliberately NOT escalatable (run.js ESCALATABLE_ORIGINS):
  // an admin's spoken request runs as Worker and answers tool prompts through the thread's cards.
  voice_call: "user",
  // A request the person sent from their own direct message into one of their threads
  // (gateway/dm-conversations.ts): the same standing as a spoken one, and not escalatable either.
  dm_request: "user",
  // An interactive SSH / VS Code Remote-SSH session inside a channel container. The developer was
  // authenticated by their registered key and authorized like a poster (gateway/ssh-broker.js);
  // the gateway prepares the session the way it prepares a turn, so its tool calls are theirs.
  ssh_session: "user",
  schedule: "daemon",
  background_agent: "daemon",
  // A message another channel's agent sent here (gateway/agent-mail.js), delivered by the daemon
  // and answered as that agent's own fixed principal — no person, no rank.
  agent_message: "daemon",
  // A Teams meeting transcript summary (platforms/msteams/meeting-transcripts.ts): attributed to the
  // meeting organizer, but started by Graph delivering a transcript nobody typed, so it always runs
  // as an untrusted principal — no admin tier, no personal scope, never escalatable.
  msteams_meeting_transcript: "daemon",
  continuation: "daemon",
  recovery: "daemon",
  memory_review: "daemon",
  diagnosis: "daemon",
});

export function validateRunContext(context) {
  if (!context || typeof context !== "object") throw new TypeError("RunContext is required");
  if (!context.principal || !PRINCIPAL_KINDS.includes(context.principal.kind)) {
    throw new TypeError("RunContext.principal must be a user or daemon principal");
  }
  if (!context.principal.id || typeof context.principal.id !== "string") {
    throw new TypeError("RunContext.principal.id is required");
  }
  if (!RUN_ORIGINS.includes(context.origin)) throw new TypeError(`Unsupported run origin: ${context.origin || "(missing)"}`);
  if (!context.cwd || !context.session || !context.policy) throw new TypeError("RunContext requires cwd, session, and policy");
  // Optional, but never half-supplied: `target` is the RuntimeTarget (src/runtimes/) the runner
  // spawns, probes and signals through. A target without a backend object would silently fall back
  // to the host — a container channel running unconfined on the daemon's filesystem is exactly the
  // failure this contract exists to make impossible.
  if (context.target !== undefined && context.target !== null && typeof context.target.runtime?.spawn !== "function") {
    throw new TypeError("RunContext.target must carry a runtime backend (target.runtime.spawn)");
  }
  return Object.freeze({ ...context, principal: Object.freeze({ ...context.principal }) });
}

const REQUIRED_METHODS = ["compileConfinement", "run", "interrupt", "discoverMcps", "health"];
const REQUIRED_MANIFEST = ["id", "label", "cli", "defaultModelKey", "defaultEffortKey", "mcpMetaKey", "instructionFile", "skillsDir", "mcpTransport", "contextWindow"];

export function validateEngineAdapter(adapter) {
  if (!adapter || typeof adapter !== "object") throw new TypeError("EngineAdapter must be an object");
  for (const field of REQUIRED_MANIFEST) if (!adapter[field]) throw new TypeError(`EngineAdapter missing ${field}`);
  for (const method of REQUIRED_METHODS) if (typeof adapter[method] !== "function") throw new TypeError(`EngineAdapter ${adapter.id || "?"} missing ${method}()`);
  if (!adapter.supports || !Array.isArray(adapter.efforts) || typeof adapter.modelBelongs !== "function") {
    throw new TypeError(`EngineAdapter ${adapter.id || "?"} has an incomplete capability manifest`);
  }
  if (adapter.discoverModels !== undefined && typeof adapter.discoverModels !== "function") {
    throw new TypeError(`EngineAdapter ${adapter.id || "?"} declares an invalid discoverModels hook`);
  }
  if (adapter.resolveOptionalMcpConfig !== undefined && typeof adapter.resolveOptionalMcpConfig !== "function") {
    throw new TypeError(`EngineAdapter ${adapter.id || "?"} declares an invalid resolveOptionalMcpConfig hook`);
  }
  if (adapter.selectionReadiness !== undefined && typeof adapter.selectionReadiness !== "function") {
    throw new TypeError(`EngineAdapter ${adapter.id || "?"} declares an invalid selectionReadiness hook`);
  }
  // OPTIONAL, but never half-declared: `sessionState` says where this harness keeps a session's
  // own transcript, so the gateway can carry it between runtime backends (src/gateway/session-carry.js).
  // An adapter that omits it simply never carries; one that declares a broken shape must not load,
  // or the carry would silently no-op and the loss it exists to prevent would come back unseen.
  if (adapter.sessionState !== undefined) {
    const state = adapter.sessionState;
    if (!state || typeof state.hostDir !== "function" || typeof state.files !== "function" || typeof state.containerDirKey !== "string" || !state.containerDirKey) {
      throw new TypeError(`EngineAdapter ${adapter.id || "?"} declares an incomplete sessionState fact`);
    }
    if (state.channelHistory !== undefined && typeof state.channelHistory !== "boolean") {
      throw new TypeError(`EngineAdapter ${adapter.id || "?"} declares a malformed channelHistory fact`);
    }
    // OPTIONAL: `parentSession(firstLine)` names the session a transcript CONTINUES (a paginated
    // Codex fork), so a carry brings that source along. Declared → a function; a malformed
    // declaration must not load, or a carried fork would resume into "missing source rollout".
    if (state.parentSession !== undefined && typeof state.parentSession !== "function") {
      throw new TypeError(`EngineAdapter ${adapter.id || "?"} declares a malformed parentSession fact`);
    }
  }
  // OPTIONAL: the provider-failure kinds the orchestrator may replay in place. Declared → an array
  // of kind names; a malformed declaration must not load, or the retry would silently never fire.
  if (adapter.transientKinds !== undefined && (!Array.isArray(adapter.transientKinds) || adapter.transientKinds.some((k) => typeof k !== "string" || !k))) {
    throw new TypeError(`EngineAdapter ${adapter.id || "?"} declares a malformed transientKinds fact`);
  }
  // OPTIONAL: `ownCredential` names what this license stores for ITSELF — settings keys, or a
  // sign-in directory on the gateway host — so removing a shipped license (config/engine-licenses.js)
  // deletes its credential without a per-engine branch. Declared → a kind plus at least one of the
  // two; a malformed declaration must not load, or a removed license would quietly keep its key.
  if (adapter.ownCredential !== undefined) {
    const own = adapter.ownCredential;
    const keys = own?.settingsKeys;
    const keysOk = keys === undefined || (Array.isArray(keys) && keys.length > 0 && keys.every((key) => typeof key === "string" && key));
    const dirOk = own?.directory === undefined || typeof own.directory === "function";
    if (!own || !["api-key", "sign-in"].includes(own.kind) || !keysOk || !dirOk || (keys === undefined && own.directory === undefined)) {
      throw new TypeError(`EngineAdapter ${adapter.id || "?"} declares a malformed ownCredential fact`);
    }
  }
  const probe = adapter.compileConfinement({ allowNetwork: false, dangerouslySkip: false, writable: false });
  if (!probe || probe.supported !== true || probe.network?.mode !== "off") {
    throw new TypeError(`EngineAdapter ${adapter.id} confinement compiler must fail closed to network-off`);
  }
  return Object.freeze(adapter);
}

// The registry holds two layers. The BUILT-IN adapters are fixed at boot and never change. The
// DYNAMIC layer is the licenses an administrator added (src/engines/license-adapters.js): it is
// replaced as a whole by `setDynamic`, live, when the stored list changes. `ids` is ONE array for
// the life of the process, updated in place, because modules hold it by reference (`ENGINE_IDS`,
// `ENGINES`) and a consumer that captured a frozen copy would never learn of a new license.
// Readers must therefore never cache a derived Set of it — ask `get(id)` instead.
export function createAdapterRegistry(adapters) {
  const builtin = new Map();
  for (const raw of adapters || []) {
    const adapter = validateEngineAdapter(raw);
    if (builtin.has(adapter.id)) throw new TypeError(`Duplicate EngineAdapter id: ${adapter.id}`);
    builtin.set(adapter.id, adapter);
  }
  let dynamic = new Map();
  const ids = [...builtin.keys()];
  const lookup = (id) => { const key = String(id || ""); return builtin.get(key) || dynamic.get(key) || null; };
  const all = () => [...builtin.values(), ...dynamic.values()];
  return Object.freeze({
    ids,
    builtinIds: Object.freeze([...builtin.keys()]),
    get: lookup,
    require(id) {
      const adapter = lookup(id);
      if (!adapter) throw new Error(`Unknown or unavailable engine: ${id || "(missing)"}`);
      return adapter;
    },
    isBuiltin: (id) => builtin.has(String(id || "")),
    // Replace the dynamic layer. All-or-nothing: every adapter is validated first, and an id that
    // collides with a built-in (or repeats) refuses the whole set, so a bad record can never
    // shadow a shipped harness or leave the registry half-applied.
    setDynamic(list) {
      const next = new Map();
      for (const raw of list || []) {
        const adapter = validateEngineAdapter(raw);
        if (builtin.has(adapter.id) || next.has(adapter.id)) throw new TypeError(`Duplicate EngineAdapter id: ${adapter.id}`);
        next.set(adapter.id, adapter);
      }
      const removed = [...dynamic.keys()].filter((id) => !next.has(id));
      dynamic = next;
      ids.length = 0;
      ids.push(...builtin.keys(), ...dynamic.keys());
      return removed;
    },
    // `sessionState` is stripped like the other behaviour-bearing fields: it holds functions, and
    // structuredClone throws on those. The UI has no use for where a transcript lives on disk —
    // nor for where a license keeps its credential (`ownCredential`).
    // Any other method an adapter carries is behaviour too, and is dropped rather than thrown on:
    // one license with a method this list did not know took the whole settings page down.
    manifests: () => all().map(({ run, interrupt, discoverMcps, discoverModels, resolveOptionalMcpConfig, modelCatalogSource, health, credentialState, selectionReadiness, updateSmoke, compileConfinement, modelBelongs, resumeCommand, sessionState, licenseStatus, ownCredential, claudeRunAccess, terminalAccess, terminalRouting, ...manifest }) => structuredClone(withoutMethods(manifest))),
  });
}

// 10s, not 3s: the engine CLIs are ~250MB binaries whose cold start on a loaded machine blows a
// 3s window — and a timed-out probe logs "CLI not available", which reads as an outage exactly
// when someone is debugging one.
// A Slack message that IS a single flag-shaped token (e.g. `--file=/etc/passwd`) must never be
// parsed by an engine CLI as an option: the prompt rides argv in every runner, and harness-level
// flags like --file are read OUTSIDE the model-tool permission gate. A leading space defuses
// option detection in clap/cobra/commander alike without shell involvement (argv elements are
// never re-tokenized) and is invisible to the model.
export function argvSafePrompt(prompt) {
  const text = String(prompt ?? "").trim();
  return text.startsWith("-") ? ` ${text}` : text;
}

// `cliProbes` (a Map the caller owns) makes one check ask each CLI once: every license of a harness
// runs the same binary, so a health check over N licenses used to start N `--version` processes
// at once. The map lives for ONE check — nothing here caches a version across checks, because an
// update replaces the binary under a running daemon.
export function commandHealth(cli, options = {}) {
  const shared = options?.cliProbes instanceof Map ? options.cliProbes : null;
  if (!shared) return probeCommand(cli, options);
  if (!shared.has(cli)) shared.set(cli, probeCommand(cli, options));
  return shared.get(cli);
}

// The serializable part of an adapter: its facts, without any method.
function withoutMethods(manifest) {
  return Object.fromEntries(Object.entries(manifest).filter(([, value]) => typeof value !== "function"));
}

function probeCommand(cli, { spawnImpl = spawn, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const child = spawnImpl(cli, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
    const finish = (ready, error = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ready, cli, version: output.trim(), error });
    };
    const timer = setTimeout(() => { child.kill?.("SIGKILL"); finish(false, "version check timed out"); }, timeoutMs);
    timer.unref?.();
    child.stdout?.on?.("data", (chunk) => { output += chunk; });
    child.stderr?.on?.("data", (chunk) => { output += chunk; });
    child.on?.("error", (error) => finish(false, processFailureMessage(cli, { spawnError: error, diagnostic: output })));
    child.on?.("close", (code, signal) => finish(
      code === 0 && !signal,
      code === 0 && !signal ? "" : processFailureMessage(cli, { code, signal, diagnostic: output }),
    ));
  });
}
