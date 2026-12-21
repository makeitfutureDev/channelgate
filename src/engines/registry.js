import { supportsPersistentEffort } from "./persistent-effort.ts";
import { BUILTIN_ENGINE_ADAPTERS, licenseAdaptersFor } from "./adapters.js";
import { createAdapterRegistry } from "./contract.js";
import { currentModel, isRetiredModel } from "./retired-models.ts";
import { NON_TEXT_RE, QWEN_MODEL_RE } from "./qwen.js";
import {
  DEFAULT_LICENSE_NAME, HARNESSES, HARNESS_IDS, LICENSE_POOL_ANY, builtinLicenseName, harnessLabel, harnessOfLicenseId, isHarnessId, isRemovedLicenseId,
  licenseChannelOf, licenseKindOfId, normalizeLicenseRecords, readLicensePool, removedLicenseIds, setLicenseRecords,
} from "./license-state.js";

export const engineRegistry = createAdapterRegistry(BUILTIN_ENGINE_ADAPTERS);
export const ENGINE_IDS = engineRegistry.ids;

export const isEngineId = (value) => Boolean(engineRegistry.get(value));
export const adapterFor = (engine) => engineRegistry.get(engine);
export function requireAdapter(engine) { return engineRegistry.require(engine); }
export function adapterOr(engine, fallbackId = "claude") { return adapterFor(engine) || requireAdapter(fallbackId); }
export function engineSupports(engine, capability) { return Boolean(adapterFor(engine)?.supports?.[capability]); }
// The harness reads files through its shell (contract.js `readsFilesWithShell`): an unknown
// engine reads as false, the wording every harness got before the fact existed.
export function readsFilesWithShell(engine) { return adapterFor(engine)?.readsFilesWithShell === true; }
export function mintsOwnSessionId(engine) { return Boolean(adapterFor(engine)?.mintsOwnSessionId); }
// A resumed session of this license keeps the instruction text it started with (contract.js
// `resumeKeepsInstructions`): a changed instruction file must be told to it in the prompt.
export function resumeKeepsInstructions(engine) { return adapterFor(engine)?.resumeKeepsInstructions === true; }
// How this license is handed the run's MCP servers (contract.js MCP_TRANSPORTS): "file" (a 0600
// config file the CLI is pointed at), "argv" (overrides built from the runtime bag) or
// "home-file" (a config file inside a private per-run HOME, gateway/agy-run-home.ts).
export function mcpTransportOf(engine) { return requireAdapter(engine).mcpTransport; }
// The restricted utility turn THIS license declared (contract.js `utilityTurn`), or null. A
// declaration that names another adapter was inherited by spreading a base adapter and is not
// this license's: it approves nothing, so a license that never declared one never runs one.
export function utilityTurnOf(engine) {
  const adapter = adapterFor(engine);
  const turn = adapter?.utilityTurn;
  return turn && turn.engine === adapter.id ? turn : null;
}
// What an engine id is called on its own. A shipped license an administrator renamed answers to
// that name; a harness's own sign-in stays the harness here (its name is a LICENSE name, below). A
// harness declared before it can run (no adapter yet) is called by its harness label.
export function engineLabel(engine) {
  const adapter = adapterFor(engine);
  if (!adapter) return isHarnessId(engine) ? harnessLabel(engine) : String(engine || "");
  return (adapter.id !== adapter.cli && engineRegistry.isBuiltin(adapter.id) && builtinLicenseName(adapter.id)) || adapter.label;
}

// ── Harness and license (license-state.js) ────────────────────────────────────────────────────
// Every engine id is a LICENSE of one harness (license-state.js HARNESSES); the harness is the CLI
// that runs it.
// A license-shaped id of a license deleted since still answers, so a stored reference can be
// explained ("a removed Codex license") instead of read as an unknown engine.
export function harnessOf(engine) {
  const cli = adapterFor(engine)?.cli;
  return isHarnessId(cli) ? cli : harnessOfLicenseId(String(engine || ""));
}
export const sameHarness = (a, b) => Boolean(harnessOf(a)) && harnessOf(a) === harnessOf(b);
// A harness's own id registered as a TEMPLATE (contract.js `licenseOnly`): it never runs, and is
// never enabled, pooled or the gateway default; only an administrator-added license of its harness
// runs. A license spread from the template inherits the flag and is not a template (`license`).
export const isLicenseTemplate = (engine) => {
  const adapter = adapterFor(engine);
  return Boolean(adapter) && adapter.licenseOnly === true && !adapter.license;
};
// The sentence a template is refused with, wherever it would be selected, run or made default.
export function licenseTemplateRefusal(engine) {
  const label = harnessLabel(harnessOf(engine)) || engineLabel(engine);
  return `${label} runs through an added license. An organization admin adds one on the gateway's Licenses page, then picks ${label} again.`;
}
// A harness id that is registered at all — the template included — so a stored approved-harness
// entry naming it stays well-formed while its last license is gone (channel-engines.js).
export const isRegisteredHarness = (id) => isHarnessId(id) && isEngineId(id);
// The harnesses a person may choose, approve or be told to switch to: those whose own id is a
// registered engine. A harness declared before this build can run it (license-state.js) is
// offered nowhere until then, and a license-only harness only once a license of it exists.
export const isOfferedHarness = (id) => isRegisteredHarness(id)
  && (!isLicenseTemplate(id) || licensesOfHarness(id).some((license) => license !== id && !isRemovedLicense(license)));
export const offeredHarnessIds = () => HARNESS_IDS.filter(isOfferedHarness);
// Whether the harness of `engine` can run on the daemon's own host (a `/sudo` thread). A harness
// that declares no answer could always do so.
export const runsOnHost = (engine) => adapterFor(engine)?.supports?.hostRuntime !== false;
// The sentence a host turn of such a harness is refused with, naming the harnesses that do run there.
export function hostRuntimeRefusal(engine) {
  const others = offeredHarnessIds().filter((id) => id !== harnessOf(engine) && runsOnHost(id)).map((id) => engineLabel(id));
  const use = others.length ? ` Use ${others.length > 1 ? `${others.slice(0, -1).join(", ")} or ${others.at(-1)}` : others[0]} here.` : "";
  return `${harnessLabel(harnessOf(engine)) || engineLabel(engine)} runs only in the channel container; this /sudo thread runs on the host.${use}`;
}
// The harness has no cross-harness failover edge (FALLBACK_GRAPH below), so a failure of it is never
// answered by another harness automatically, whether the thread pinned it or a default chose it.
// Read off the harness, not the license: a shipped license outside the graph (a provider endpoint)
// still belongs to a harness that has one.
export const harnessOutsideFailover = (engine) => Boolean(harnessOf(engine)) && fallbackTargets(harnessOf(engine)).length === 0;
// Why `engine` cannot be the gateway default for a reason of its HARNESS, or "": a template runs
// through an added license, and a Beta harness is chosen per conversation, never for everyone.
export function gatewayDefaultHarnessRefusal(engine) {
  if (isLicenseTemplate(engine)) return licenseTemplateRefusal(engine);
  const harness = harnessOf(engine);
  if (HARNESSES.find((entry) => entry.id === harness)?.beta === true) {
    return `${harnessLabel(harness)} is in Beta, so it cannot be the gateway default. Pick it for a conversation or a thread instead.`;
  }
  return "";
}
// A model value an older picker posted for this engine's harness (license-state.js
// `legacyPickerModels`): still a valid click on a button or dropdown already sitting in a chat.
export function isLegacyPickerModel(engine, value) {
  const harness = harnessOf(engine);
  return Boolean(HARNESSES.find((entry) => entry.id === harness)?.legacyPickerModels.includes(value));
}
// The licenses of a harness, built-ins first, in registry order.
export function licensesOfHarness(harness) {
  return ENGINE_IDS.filter((id) => harnessOf(id) === harness);
}
// A stored license pool, read beside the license it belongs to: "any", or the listed licenses that
// still exist and still share that license's harness. Without a license there is no pool. Readers
// and the store use this; a submitted pool is validated strictly (gateway/license-pool.js).
export function coherentLicensePool(pool, engine) {
  const harness = harnessOf(engine);
  const selection = readLicensePool(pool);
  if (!harness || !selection) return "";
  if (selection === LICENSE_POOL_ANY) return LICENSE_POOL_ANY;
  // A license-shaped id still names its harness after the license is deleted, so existence is
  // asked separately — a stored pool echoed back by a settings page must not fail the strict
  // validation for a license nobody can pick any more.
  const rest = selection.filter((id) => id !== engine && isEngineId(id) && harnessOf(id) === harness);
  return rest.length ? rest : "";
}
// What a picker calls this license once the harness is already chosen: the harness's own id is the
// sign-in the gateway always had — "Default sign-in", or the name an administrator gave it.
export function licenseLabel(engine) {
  const adapter = adapterFor(engine);
  if (!adapter) return String(engine || "");
  if (adapter.id === adapter.cli) return builtinLicenseName(adapter.id) || DEFAULT_LICENSE_NAME;
  return (engineRegistry.isBuiltin(adapter.id) && builtinLicenseName(adapter.id)) || adapter.label;
}
// What an engine id reads as on its own where the harness is NOT already shown (a usage card, an
// audit row): the harness for its unnamed own sign-in, "<Harness> · <name>" once that is named or
// for a license an administrator added, and a shipped license's own (possibly renamed) label.
export function engineDisplayName(engine) {
  const adapter = adapterFor(engine);
  if (!adapter) return String(engine || "");
  if (adapter.id === adapter.cli) return builtinLicenseName(adapter.id) ? `${harnessLabel(adapter.cli)} · ${builtinLicenseName(adapter.id)}` : adapter.label;
  if (engineRegistry.isBuiltin(adapter.id)) return engineLabel(adapter.id);
  const harness = harnessOf(adapter.id);
  return harness ? `${harnessLabel(harness)} · ${adapter.label}` : adapter.label;
}
// A harness's own sign-in: the one license of it that can be renamed and never removed.
export const isDefaultLicense = (engine) => isHarnessId(String(engine || "")) && isEngineId(engine);
// A license the gateway ships with that an administrator may remove: every built-in one except a
// harness's own sign-in.
export const isRemovableBuiltinLicense = (engine) => engineRegistry.isBuiltin(String(engine || "")) && !isDefaultLicense(engine);
// Removed by an administrator (license-state.js). The id stays registered — stored sessions, usage
// rows and policies still name it — but it is off everywhere and listed nowhere.
export const isRemovedLicense = (engine) => isRemovableBuiltinLicense(engine) && isRemovedLicenseId(engine);
export const removedBuiltinLicenses = () => removedLicenseIds().filter(isRemovableBuiltinLicense);
// A license the whole gateway can run on: not one a conversation signed in for itself (the shipped
// channel account) and not one an administrator limited to a single conversation
// (license-state.js). Only these can be the gateway default, sit in its pool, or count as
// "something left to run" when another license is switched off or removed.
export const isGatewayWideLicense = (engine) => {
  const adapter = adapterFor(engine);
  return Boolean(adapter) && !adapter.channelScoped && !licenseChannelOf(adapter.id);
};
// The licenses a surface may LIST: everything registered that has not been removed, and is not a
// license-only template (a harness id that names no credential of its own).
export const listedEngineIds = () => ENGINE_IDS.filter((id) => !isRemovedLicense(id) && !isLicenseTemplate(id));
// The provider-failure kinds this engine's runner reports as "the provider did not answer" — the
// only kinds the orchestrator replays in place (src/gateway/run.js withTransientRetry). An engine
// that declares none is simply never retried that way.
export function engineTransientKinds(engine) { return adapterFor(engine)?.transientKinds || []; }
// The SETTINGS key holding this engine's configured $/1M token rate, for harnesses that report no
// real dollar cost and can therefore only be estimated. An engine that declares none is recorded
// with tokens and NO cost: inventing one from another provider's rate table would put a number in
// the ledger that no invoice will ever match.
export function engineCostRateKey(engine) { return adapterFor(engine)?.costRateKey || ""; }
// The command a human types to pick this session up by hand. The engine owns the command itself;
// the RUNTIME owns how you reach the engine — a container run has to be entered first, so the
// backend wraps the base command (the operator attach helper, `npm run attach -- … -- <baseCommand>`,
// which needs the session's license to place its login). Called without
// a target it stays exactly the two-argument host form every existing caller uses.
export function resumeCommandFor(engine, sessionId, { target = null } = {}) {
  const baseCommand = requireAdapter(engine).resumeCommand(sessionId, { target });
  if (typeof target?.runtime?.resumeCommand !== "function") return baseCommand;
  return target.runtime.resumeCommand(target, { baseCommand, engine });
}
// ── Session state (the `sessionState` fact — see adapters.js) ─────────────────────────────────
// Where a harness keeps a THREAD's own transcript, so the gateway can carry it when a channel
// changes runtime backend. An engine that declares nothing here simply never carries: the existing
// heal (fresh session + the chat transcript replayed) is the safety net, and it still applies.
export function engineSessionState(engine) {
  return adapterFor(engine)?.sessionState || null;
}

// The engine's state dir for a given RuntimeTarget. A container target names it on
// `target.container` (put there by the image's own facts); everything else is the host's. Same
// shape as run-grant-artifacts.js's resolution, and the reason the engine declares a KEY rather
// than importing a container path.
export function engineStateDir(engine, target = null) {
  const state = engineSessionState(engine);
  if (!state) return "";
  // A license's directory is computed per license (no fixed key on the image's path table can
  // name one); every other engine names a key the container backend filled in.
  const inContainer = target?.container
    ? (typeof state.containerDir === "function" ? state.containerDir(target.container) : target.container[state.containerDirKey])
    : "";
  return inContainer ? String(inContainer) : state.hostDir({ channelId: target?.meta?.channelId || "" });
}

/**
 * The files this session occupies, RELATIVE to that state dir: `[{ rel, kind }]`, where `rel` may
 * contain `*` inside a segment (Codex's rollout filename carries a timestamp nobody can recompute).
 * An engine with no `sessionState`, or a call with no session id, yields nothing.
 */
export function engineSessionFiles(engine, { cwd = "", sessionId = "" } = {}) {
  const state = engineSessionState(engine);
  if (!state || !sessionId) return [];
  const files = state.files({ cwd: String(cwd || ""), sessionId: String(sessionId) }) || [];
  return files
    .filter((entry) => entry && entry.rel)
    .map((entry) => Object.freeze({ rel: String(entry.rel), kind: entry.kind === "dir" ? "dir" : "file" }));
}

/**
 * The session this transcript CONTINUES, read from its first line — a paginated Codex fork names
 * its source rollout there — or `""` for a root session, an engine that declares no such fact, a
 * legacy transcript or anything unparseable. Never throws: a carry must not fail on a header.
 */
export function engineSessionParent(engine, firstLine) {
  const state = engineSessionState(engine);
  if (!state || typeof state.parentSession !== "function") return "";
  try {
    return String(state.parentSession(String(firstLine || "")) || "").trim();
  } catch {
    return "";
  }
}

// The model a stored value means today: its successor when the gateway retired it
// (./retired-models.ts), else the value itself. Every reader of a stored model asks this.
export function currentModelFor(model, engine = "") { return currentModel(model, engine); }
export function modelBelongsToEngine(model, engine) {
  const value = String(model || "").trim().toLowerCase();
  return !value || Boolean(requireAdapter(engine).modelBelongs(value));
}
// Why a license cannot run a model somebody asked for BY NAME — "" when it can. Surfaces that have
// a caller to tell (the run API) refuse with this instead of dropping the model and answering with
// a different one: it names the license and, where the license's list is the whole catalog (an
// admin-listed custom server), what it does serve.
export function unservedModelReason(model, engine) {
  const value = String(model || "").trim();
  if (!value || modelBelongsToEngine(value, engine)) return "";
  const adapter = requireAdapter(engine);
  const listed = adapter.modelListClosed === true ? (adapter.models || []).map((entry) => String(entry?.value || "")).filter(Boolean) : [];
  const serves = listed.length
    ? ` It serves: ${listed.slice(0, 12).join(", ")}${listed.length > 12 ? `, and ${listed.length - 12} more` : ""}.`
    : adapter.modelListClosed === true ? " No model is listed on that license yet." : ` Send a ${harnessLabel(harnessOf(engine)) || adapter.label} model.`;
  return `Model "${value}" cannot run on ${refusalLicenseName(engine)}.${serves}`;
}
// A harness's own unnamed sign-in reads as the harness ("Claude Code"), like its models do.
function refusalLicenseName(engine) {
  const adapter = requireAdapter(engine);
  const shown = engineDisplayName(engine);
  return adapter.id === adapter.cli && shown === adapter.label ? harnessLabel(adapter.cli) || shown : shown;
}
// Why an effort somebody asked for BY NAME cannot run with `model` on `engine` — "" when it can.
// The same rule the settings layer judges a new effort by (effortBelongsToModel: the efforts the
// model that will run offers, the harness's list for a model without its own; "" is the CLI's
// default model). A surface with a caller to tell (the run API) refuses with this instead of
// running on a different effort; it names the effort and what is offered. `model` null: the model
// is not known yet (a thread that may hold its own pin), so the license's whole list is asked.
export function unofferedEffortReason(effort, engine, model = "") {
  const value = String(effort || "").trim();
  const named = String(model || "").trim();
  if (!value || effortBelongsToModel(value, engine, named)) return "";
  const offered = effortsForModel(engine, named);
  const where = model === null ? refusalLicenseName(engine) : named ? `model "${named}" on ${refusalLicenseName(engine)}` : `${refusalLicenseName(engine)}'s default model`;
  return offered.length
    ? `Effort "${value}" is not offered by ${where}. It offers: ${offered.join(", ")}.`
    : `Effort "${value}" is not offered by ${where}: it has no effort levels.`;
}
// A model id an admin LISTED on a license. A custom server speaks its own vocabulary ("glm-4.6",
// "llama3.1:70b", "accounts/acme/models/large"), which the family-shape gate of the built-in
// harnesses (isValidModel in ./model-shape.ts) knows nothing about. The license's own list —
// shape-checked when it was saved (normalizeLicenseModels) — is what admits such a name: with
// `engine`, that license's list; without, any registered license's.
export function isLicenseListedModel(model, engine = "") {
  const value = String(model || "").trim().toLowerCase();
  if (!value) return false;
  return (engine ? [engine] : ENGINE_IDS).some((id) => {
    const adapter = adapterFor(id);
    return Boolean(adapter?.license) && (adapter.models || []).some((entry) => String(entry?.value || "").toLowerCase() === value);
  });
}
export function effortBelongsToEngine(effort, engine) {
  const value = String(effort || "").trim().toLowerCase();
  return !value || requireAdapter(engine).efforts.includes(value);
}

const DEFAULT_MODEL_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const cleanText = (value, max) => String(value ?? "").trim().slice(0, max);

function normalizeModels(models, adapter) {
  const seen = new Set();
  return Object.freeze((Array.isArray(models) ? models : []).flatMap((raw) => {
    const value = cleanText(raw?.value, 128);
    if (!value || seen.has(value) || !adapter.modelBelongs(value.toLowerCase())) return [];
    // A model the gateway retired (./retired-models.ts) is never offered again, even while the
    // signed-in account still lists it; a provider license's own list is kept as entered.
    if (isRetiredModel(value, adapter.id)) return [];
    seen.add(value);
    const efforts = [...new Set((Array.isArray(raw?.efforts) ? raw.efforts : [])
      .map((effort) => cleanText(effort, 32).toLowerCase())
      .filter((effort) => adapter.efforts.includes(effort)))];
    return [Object.freeze({
      label: cleanText(raw?.label || value, 80),
      value,
      description: cleanText(raw?.description, 240),
      ...(efforts.length ? { efforts: Object.freeze(efforts) } : {}),
      ...(efforts.includes(cleanText(raw?.defaultEffort, 32).toLowerCase())
        ? { defaultEffort: cleanText(raw.defaultEffort, 32).toLowerCase() }
        : {}),
    })];
  }));
}

export function createEngineModelCatalog(registry, {
  ttlMs = DEFAULT_MODEL_CACHE_TTL_MS,
  now = () => Date.now(),
  log = (message) => console.warn(message),
} = {}) {
  const states = new Map();
  const inFlight = new Map();

  const stateFor = (engine) => {
    const adapter = registry.require(engine);
    if (!states.has(engine)) {
      states.set(engine, {
        models: normalizeModels(adapter.models, adapter),
        source: adapter.modelCatalogSource === "aliases" ? "aliases" : "fallback",
        refreshedAt: "",
        attemptedAt: null,
        error: "",
      });
    }
    return states.get(engine);
  };

  const snapshot = (engine) => {
    const state = stateFor(engine);
    return Object.freeze({
      models: state.models,
      source: state.source,
      refreshedAt: state.refreshedAt,
      error: state.error,
    });
  };

  const refreshOne = async (engine, { force = false } = {}) => {
    const adapter = registry.require(engine);
    const state = stateFor(engine);
    if (typeof adapter.discoverModels !== "function") return snapshot(engine);
    const at = now();
    if (inFlight.has(engine)) return inFlight.get(engine);
    if (!force && state.attemptedAt !== null && at - state.attemptedAt < ttlMs) return snapshot(engine);
    state.attemptedAt = at;
    const pending = Promise.resolve()
      .then(() => adapter.discoverModels())
      .then((models) => {
        const normalized = normalizeModels(models, adapter);
        if (!normalized.length) throw new Error("model discovery returned no usable models");
        state.models = normalized;
        state.source = "live";
        state.refreshedAt = new Date(now()).toISOString();
        state.error = "";
        return snapshot(engine);
      })
      .catch((error) => {
        if (state.source === "live" || state.source === "cached") state.source = "cached";
        state.error = cleanText(error?.message || error, 300);
        log(`[models] ${engine} discovery failed; using ${state.source} catalog: ${state.error}`);
        return snapshot(engine);
      })
      .finally(() => inFlight.delete(engine));
    inFlight.set(engine, pending);
    return pending;
  };

  return Object.freeze({
    snapshot,
    // Drop what is cached for an engine whose adapter was replaced or removed: the next read
    // rebuilds it from the adapter the registry holds now.
    forget(engine) { states.delete(engine); inFlight.delete(engine); },
    refresh(engine = "", options = {}) {
      if (engine) return refreshOne(engine, options);
      return Promise.all(registry.ids.map((id) => refreshOne(id, options)));
    },
    manifests() {
      return registry.manifests().map((manifest) => {
        const current = snapshot(manifest.id);
        return {
          ...manifest,
          models: structuredClone(current.models),
          modelCatalog: { source: current.source, refreshedAt: current.refreshedAt },
        };
      });
    },
    effortsFor(engine, model = "") {
      const current = snapshot(engine);
      const selected = current.models.find((entry) => entry.value === String(model || "").trim());
      const values = [...(selected?.efforts?.length ? selected.efforts : registry.require(engine).efforts)];
      if (supportsPersistentEffort(registry.require(engine).cli, model) && !values.includes("persistent")) values.push("persistent");
      return Object.freeze(values);
    },
  });
}

const modelCatalog = createEngineModelCatalog(engineRegistry);

export function refreshEngineModels(engine = "", options = {}) { return modelCatalog.refresh(engine, options); }
export function modelsForEngine(engine) { return modelCatalog.snapshot(engine).models; }
export function effortsForModel(engine, model = "") { return modelCatalog.effortsFor(engine, model); }
// Whether a capacity refusal after tools ran may continue in the same session (contract.js
// `capacityContinuation`). An unknown engine never does.
export function continuesAfterCapacity(engine) { return adapterFor(engine)?.capacityContinuation === true; }
// The shape a selected catalog connection is stored in for this engine (contract.js
// `mcpSelection`): "inventory" or the default "pattern". An unknown engine throws.
export function mcpSelectionShape(engine) { return requireAdapter(engine).mcpSelection || "pattern"; }
// The models a capacity continuation may move to, in catalog order: the built-in Codex catalog
// (the one harness that continues after capacity) without its generic "codex" alias and without
// the model that was at capacity.
export function capacityAlternativeModels(current) {
  return modelsForEngine("codex")
    .map((entry) => String(entry.value || ""))
    .filter((value) => value && value !== "codex" && value !== current);
}
// True only for the built-in Codex sign-in itself, never one of its variants or licenses: the
// meaning of the original Claude→Codex fallback flag a run result still carries (`fellBackToCodex`).
export function isBuiltinCodex(engine) { return engine === "codex"; }
// True only for the gateway's own Claude sign-in, never a variant or a license.
export function isBuiltinClaude(engine) { return engine === "claude"; }
// Which gateway-managed sign-in the container credential gate checks before an engine spawns
// (src/runtimes/container/credentials.js credentialError): the relay of the gateway's own Claude
// login, the channel's own Codex account, Codex EU's isolated login, an admin-added ChatGPT
// sign-in license (a removed one included, so it is refused as one), an Antigravity personal
// sign-in license (whose sign-in file the gate checks through src/gateway/agy-login.ts), or the shared
// Codex sign-in. "" for every other engine: its credential is not one of these sign-ins (a
// provider key, a Claude license's own login), so the gate has nothing to check for it.
const BUILTIN_SIGN_IN_KINDS = Object.freeze({ claude: "claude-relay", "codex-channel": "codex-channel", "codex-eu": "codex-eu", codex: "codex-shared" });
const LICENSE_SIGN_IN_KINDS = Object.freeze({ "codex-login": "codex-license", "agy-login": "agy-license" });
export function signInKindOf(engine) {
  if (typeof engine !== "string") return "";
  if (Object.hasOwn(BUILTIN_SIGN_IN_KINDS, engine)) return BUILTIN_SIGN_IN_KINDS[engine];
  const kind = licenseKindOfId(engine)?.id;
  return kind && Object.hasOwn(LICENSE_SIGN_IN_KINDS, kind) ? LICENSE_SIGN_IN_KINDS[kind] : "";
}
// The directory that replaces a container's shared Codex home (`container.codexHome`) for this
// engine — a Codex variant's or license's own — or "" when the engine keeps the shared one.
export function engineCodexHome(engine, container) {
  const state = adapterFor(engine)?.cli === "codex" ? adapterFor(engine).sessionState : null;
  const dir = typeof state?.containerDir === "function" ? state.containerDir(container) : container[state?.containerDirKey || ""];
  return dir || "";
}
// The effort a run uses when nobody chose one: the model catalog's declared default (Codex reports
// one per model), else the harness's own fallback. Claude Code takes its default from the provider
// per account, which the gateway cannot read, so a Claude run is given this level explicitly — the
// effort a status shows is then the effort the run actually has.
const HARNESS_FALLBACK_EFFORT = Object.freeze({ claude: "high", codex: "medium", agy: "medium" });
export function fallbackEffortFor(engine, model = "") {
  const declared = modelsForEngine(engine).find((entry) => entry.value === String(model || "").trim())?.defaultEffort || "";
  const efforts = effortsForModel(engine, model);
  if (declared && efforts.includes(declared)) return declared;
  const fallback = HARNESS_FALLBACK_EFFORT[harnessOf(engine)] || "";
  return efforts.includes(fallback) ? fallback : "";
}
export function effortBelongsToModel(effort, engine, model = "") {
  const value = String(effort || "").trim().toLowerCase();
  return !value || effortsForModel(engine, model).includes(value);
}
// Which model ids the admin UI keeps as a saved model beyond the listed ones (public/app.js
// modelMatchesEngine), as `{ source, flags }` regex facts: a declared model family's own
// vocabulary (the provider harnesses' shared one, minus the models that cannot hold a
// conversation — isQwenTextModel), else the harness's for its own family and for a license's own
// family ("license:<id>"). Null: the UI's default test.
const regexFact = (re) => Object.freeze({ source: re.source, flags: "i" });
const FAMILY_MODEL_IDS = Object.freeze({ qwen: Object.freeze({ pattern: regexFact(QWEN_MODEL_RE), exclude: regexFact(NON_TEXT_RE) }) });
function modelIdFacts(manifest) {
  if (Object.hasOwn(FAMILY_MODEL_IDS, manifest.modelFamily || "")) {
    const { pattern, exclude } = FAMILY_MODEL_IDS[manifest.modelFamily];
    return { modelIdPattern: pattern, modelIdExclude: exclude };
  }
  const family = String(manifest.modelFamily || manifest.id);
  const harness = isHarnessId(family) ? family : family.startsWith("license:") ? harnessOf(manifest.id) : "";
  return { modelIdPattern: HARNESSES.find((entry) => entry.id === harness)?.modelIdPattern || null, modelIdExclude: null };
}

const addLicenseLabel = (label) => `Add ${/^[aeiou]/i.test(label) ? "an" : "a"} ${label} license`;

// What the admin UI draws every engine control from. A removed built-in license is not in it, so
// no picker, lock list or settings card can offer it.
export function engineUiManifest() {
  return modelCatalog.manifests().filter((manifest) => !isRemovedLicense(manifest.id)).map((manifest) => ({
    ...manifest,
    harness: harnessOf(manifest.id),
    harnessLabel: harnessLabel(harnessOf(manifest.id)),
    // A renamed shipped license reads under its name everywhere; `shippedLabel` is what it was.
    label: engineLabel(manifest.id),
    shippedLabel: manifest.label,
    licenseLabel: licenseLabel(manifest.id),
    builtin: engineRegistry.isBuiltin(manifest.id),
    // Every shipped license can be renamed (`customName` is "" until it is). The harness's own
    // sign-in is never removed; every other shipped license can be.
    defaultLicense: isDefaultLicense(manifest.id),
    customName: engineRegistry.isBuiltin(manifest.id) ? builtinLicenseName(manifest.id) : "",
    removable: isRemovableBuiltinLicense(manifest.id),
    // What removing it deletes, for the confirmation's wording: "api-key", "sign-in" or "".
    ownCredential: adapterFor(manifest.id)?.ownCredential?.kind || "",
    // True when the listed models are the license's whole catalog (a custom server's own list).
    modelListClosed: adapterFor(manifest.id)?.modelListClosed === true,
    // The one conversation an administrator limited this license to ("" = every conversation).
    limitedToChannel: licenseChannelOf(manifest.id),
    // The saved-model test (modelIdFacts above).
    ...modelIdFacts(manifest),
    // A harness's default license: the flow its own sign-in runs (license-state.js `gatewaySignIn`).
    gatewaySignIn: isDefaultLicense(manifest.id) ? HARNESSES.find((entry) => entry.id === harnessOf(manifest.id))?.gatewaySignIn || "" : "",
    // A license-only template (isLicenseTemplate): never a usable engine, listed so the admin lists
    // can offer `addLicenseLabel` instead. A license spread from it reads false here.
    licenseOnly: isLicenseTemplate(manifest.id),
    addLicenseLabel: isLicenseTemplate(manifest.id) ? addLicenseLabel(harnessLabel(harnessOf(manifest.id))) : "",
    // The harness is in Beta (license-state.js): it is never the gateway default.
    harnessBeta: HARNESSES.find((entry) => entry.id === harnessOf(manifest.id))?.beta === true,
    // Why it can never be the gateway default for a reason of its harness ("" when it can be):
    // the Settings page shows it beside the default picker, which leaves such a license out.
    gatewayDefaultRefusal: gatewayDefaultHarnessRefusal(manifest.id),
    // The settings key of the model this license's restricted utility turn (the memory review)
    // runs, when it declares one (utilityTurnOf): the Settings page draws one row per key.
    utilityModelKey: utilityTurnOf(manifest.id)?.modelKey || "",
  }));
}

// Replace the admin-added licenses with `records` (the stored `engineLicenses` list). Called by
// src/config/settings.js whenever it reads a changed list, in every process that reads settings.
// All-or-nothing: a set the registry refuses leaves the previous licenses in place.
export function syncLicenseAdapters(records) {
  const list = normalizeLicenseRecords(records);
  const dynamicBefore = ENGINE_IDS.filter((id) => !engineRegistry.isBuiltin(id));
  engineRegistry.setDynamic(licenseAdaptersFor(list));
  setLicenseRecords(list);
  // An edited license is a NEW adapter under the same id (its model list may have changed), so
  // every dynamic id's cached catalog goes, not only the removed ones.
  for (const id of new Set([...dynamicBefore, ...list.map((record) => record.id)])) modelCatalog.forget(id);
  return list.map((record) => record.id);
}

// Directed, ordered failover graph. The orchestrator consumes IDs generically; adapters advertise
// no implicit target and an unknown node cannot inherit another engine's route.
// Both edges exist: whichever harness drives a turn, the OTHER one is its failover target — a
// terminal node would mean "primary engine at its usage limit = every turn in that channel fails
// until the quota resets". Ping-pong is impossible because the failover runs the target adapter
// directly (it never re-enters the orchestrator), so a target that also fails just rethrows the
// original error. Antigravity (a Beta harness) is no node of it, by the owner's decision: it is
// chosen explicitly and never moved to, or away from, automatically.
const FALLBACK_GRAPH = Object.freeze({ claude: Object.freeze(["codex"]), codex: Object.freeze(["claude"]) });
// A license an administrator ADDED fails over across harnesses the way its harness's own sign-in
// does. The other built-in licenses (dedicated logins, provider endpoints) stay outside the graph.
export function fallbackTargets(engine) {
  const id = String(engine || "");
  const key = FALLBACK_GRAPH[id] ? id : adapterFor(id)?.license ? harnessOf(id) : "";
  return Object.freeze([...(FALLBACK_GRAPH[key] || [])].filter(isEngineId));
}

// Optional adapter hook. Returns `{ known, authenticated, fingerprint }`; an engine that declares
// no probe answers "could not tell", which every caller must treat as "carry on unchanged".
export async function engineCredentialState(engine) {
  const adapter = adapterFor(engine);
  if (typeof adapter?.credentialState !== "function") return { known: false, authenticated: false, fingerprint: "" };
  const state = await adapter.credentialState();
  return { known: Boolean(state?.known), authenticated: Boolean(state?.authenticated), fingerprint: String(state?.fingerprint || "") };
}

// Every registered license is checked, and each CLI is started once per check however many
// licenses run on it (`cliProbes`, contract.js commandHealth): the sign-in half of a license's
// health is a file read, the `--version` half is a process.
export async function engineHealth(options = {}) {
  const shared = { ...options, cliProbes: options?.cliProbes instanceof Map ? options.cliProbes : new Map() };
  return Promise.all(ENGINE_IDS.map(async (id) => ({ id, ...(await requireAdapter(id).health(shared)) })));
}
