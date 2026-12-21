import { spawn } from "node:child_process";
import { processFailureMessage } from "../util/process-outcome.js";
import { RUN_ORIGINS, PRINCIPAL_KIND_BY_ORIGIN } from "../gateway/origins.ts";

// The run origins and the principal kind each implies for a TRUSTED author are views of the one
// origin table (gateway/origins.ts), which declares every per-origin fact explicitly — the old
// `origin.endsWith("foreground")` convention would silently classify any future `*_foreground`
// origin as a live user. The principal kind is audit labeling only; escalation never reads it.
export { RUN_ORIGINS, PRINCIPAL_KIND_BY_ORIGIN };
export const PRINCIPAL_KINDS = Object.freeze(["user", "daemon"]);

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
const REQUIRED_BOOLEAN_FACTS = ["nativeFileRead"];
export const MCP_SELECTION_SHAPES = Object.freeze(["pattern", "inventory"]);
// How a harness is handed the run's MCP servers (`mcpTransport`):
//   file       a 0600 config file the CLI is pointed at (Claude Code's --mcp-config)
//   argv       command-line overrides built from the runtime bag (Codex's -c mcp_servers.*)
//   home-file  a config file inside a PRIVATE per-run HOME, the only place the CLI reads one
//              from (Antigravity: gateway/agy-run-home.ts writes the home, containers/bin/cg-agy
//              starts the CLI in it)
export const MCP_TRANSPORTS = Object.freeze(["file", "argv", "home-file"]);

export function validateEngineAdapter(adapter) {
  if (!adapter || typeof adapter !== "object") throw new TypeError("EngineAdapter must be an object");
  for (const field of REQUIRED_MANIFEST) if (!adapter[field]) throw new TypeError(`EngineAdapter missing ${field}`);
  // A transport no caller knows would spawn the harness with no MCP servers at all.
  if (!MCP_TRANSPORTS.includes(adapter.mcpTransport)) throw new TypeError(`EngineAdapter ${adapter.id || "?"} declares an unknown mcpTransport "${adapter.mcpTransport}"`);
  for (const method of REQUIRED_METHODS) if (typeof adapter[method] !== "function") throw new TypeError(`EngineAdapter ${adapter.id || "?"} missing ${method}()`);
  if (!adapter.supports || !Array.isArray(adapter.efforts) || typeof adapter.modelBelongs !== "function") {
    throw new TypeError(`EngineAdapter ${adapter.id || "?"} has an incomplete capability manifest`);
  }
  // REQUIRED facts that are booleans, where `false` is a real answer (REQUIRED_MANIFEST above reads
  // a missing and a false value alike). `nativeFileRead`: the harness lists, reads and searches the
  // folders it was given with tools of its own in every mode, Read-only included — Claude Code's
  // Read/Glob/Grep, Codex's read commands in its read-only sandbox. The gateway offers its confined
  // workspace_* read tools only to a harness that declares false (src/mcp/gateway-server.js).
  // Required, so a new harness answers the question instead of inheriting a guess.
  for (const fact of REQUIRED_BOOLEAN_FACTS) {
    if (typeof adapter[fact] !== "boolean") throw new TypeError(`EngineAdapter ${adapter.id || "?"} must declare ${fact} as true or false`);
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
  // OPTIONAL: `capacityContinuation` says a "selected model is at capacity" refusal AFTER tools ran
  // may continue in a NEW turn of the same session, because the CLI saved those tool results there
  // (gateway/run.js). Declared → a boolean; a license built by spreading a base adapter inherits
  // it, so a license whose session is not that harness's own must set it false.
  if (adapter.capacityContinuation !== undefined && typeof adapter.capacityContinuation !== "boolean") {
    throw new TypeError(`EngineAdapter ${adapter.id || "?"} declares a malformed capacityContinuation fact`);
  }
  // OPTIONAL: `resumeKeepsInstructions` true says a RESUMED session of this harness keeps the
  // instruction text it was started with: the CLI replays the session's first system prompt and
  // ignores the instruction file handed to the resume. The gateway then tells such a session, in
  // its next prompt, when that file has changed since (gateway/session-instructions.ts). False or
  // absent: the harness reads the file again on every turn. Declared → a boolean; a license built
  // by spreading a base adapter inherits it, which is right while it runs that base's CLI.
  if (adapter.resumeKeepsInstructions !== undefined && typeof adapter.resumeKeepsInstructions !== "boolean") {
    throw new TypeError(`EngineAdapter ${adapter.id || "?"} declares a malformed resumeKeepsInstructions fact`);
  }
  // OPTIONAL: `mcpSelection` names the shape a selected catalog connection is stored in for this
  // license (gateway/mcp-discovery.js persistedSelectionForEngine): "pattern" ({name, match,
  // namespace}, the default) or "inventory" ({id, name, kind, serverName, toolPrefix?}, a runtime
  // inventory's entry). A license built by spreading a base adapter inherits it, so one whose
  // inventory is not that harness's own must set it back.
  if (adapter.mcpSelection !== undefined && !MCP_SELECTION_SHAPES.includes(adapter.mcpSelection)) {
    throw new TypeError(`EngineAdapter ${adapter.id || "?"} declares a malformed mcpSelection fact`);
  }
  // OPTIONAL: `licenseOnly` says this built-in is a TEMPLATE: the harness's id stays registered (so
  // a directive, a run-API harness and an approved-harness entry can name it), but it never runs
  // itself — only an administrator-added license of its harness does (registry isLicenseTemplate).
  // A license built by spreading it inherits the flag; the registry reads it only on an adapter
  // that is not a license. Declared → a boolean; a malformed one must not load, or the template
  // would be offered and spawned like an ordinary harness.
  if (adapter.licenseOnly !== undefined && typeof adapter.licenseOnly !== "boolean") {
    throw new TypeError(`EngineAdapter ${adapter.id || "?"} declares a malformed licenseOnly fact`);
  }
  // OPTIONAL: `readsFilesWithShell` true says the harness's own file tools ARE its shell: it lists,
  // reads and searches with read-only commands (Codex in its read-only sandbox, where they run
  // without approval), so the per-attempt posture facts tell it to read that way instead of
  // steering it to separate file tools it does not have (gateway/runtime-access.js). Omitted reads
  // as false: separate file tools, and a shell command in Read-only asks for approval.
  if (adapter.readsFilesWithShell !== undefined && typeof adapter.readsFilesWithShell !== "boolean") {
    throw new TypeError(`EngineAdapter ${adapter.id || "?"} declares a malformed readsFilesWithShell fact`);
  }
  // OPTIONAL: `supports.hostRuntime` false says the harness cannot run on the daemon's own host (a
  // `/sudo` thread); omitted reads as true, which is what every harness before it could do.
  if (adapter.supports?.hostRuntime !== undefined && typeof adapter.supports.hostRuntime !== "boolean") {
    throw new TypeError(`EngineAdapter ${adapter.id || "?"} declares a malformed hostRuntime fact`);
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
  // OPTIONAL: `utilityTurn` says this LICENSE can run a RESTRICTED UTILITY TURN — a short, fresh,
  // read-only run the gateway starts for itself, with the gateway control server narrowed to one
  // toolset and nothing else (today: the memory reviewer, engines/utility-turn.ts). It names the
  // adapter that declares it (`engine`), the gateway setting holding the turn's ONE fixed model
  // (`modelKey`) and the small model that setting defaults to (`model`), and carries the two
  // operations: `access` (sign this license in on a target) and `run`. A declaration naming
  // another adapter is NOT this adapter's — a license built by spreading a base adapter inherits
  // the base's object, and the registry reader (utilityTurnOf) ignores it — so a license runs a
  // utility turn only when it declared one itself. A malformed declaration must not load.
  if (adapter.utilityTurn !== undefined) {
    const turn = adapter.utilityTurn;
    const text = (value) => typeof value === "string" && Boolean(value);
    if (!turn || !text(turn.engine) || !text(turn.modelKey) || !text(turn.model) || typeof turn.access !== "function" || typeof turn.run !== "function") {
      throw new TypeError(`EngineAdapter ${adapter.id || "?"} declares a malformed utilityTurn fact`);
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
    // `utilityTurn` is an object that holds functions, so it is named here like `sessionState`.
    manifests: () => all().map(({ run, interrupt, discoverMcps, discoverModels, resolveOptionalMcpConfig, modelCatalogSource, health, credentialState, selectionReadiness, updateSmoke, compileConfinement, modelBelongs, resumeCommand, sessionState, licenseStatus, ownCredential, claudeRunAccess, terminalAccess, terminalRouting, utilityTurn, ...manifest }) => structuredClone(withoutMethods(manifest))),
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
