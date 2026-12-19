// Model ids the gateway no longer offers, each with the current model that replaces it.
//
// A retired model is not an unknown one: a thread pin, a conversation default, the gateway default,
// a model shortcut, a skill's preferred model and the memory reviewer's setting are plain strings
// stored before the model was retired, and a restored backup can bring any of them back. Every
// reader of such a value asks `currentModel` and runs, shows and offers the replacement instead,
// so a conversation on an old model moves to its successor on its next message without anyone
// re-picking it, and no picker offers the old id again (registry.js normalizeModels).
//
// Retiring a model is a deliberate product decision recorded here, not a recovery step: it is not
// "another model answering a pinned thread" (run-attempts/failover.ts mayRunOnModel), because the
// pin itself now reads as the successor everywhere — the pickers, list_settings and the run.
//
// Kept apart from the table: a PROVIDER license (an API key, Bedrock, Vertex, Azure, custom
// server). Its model ids are whatever its administrator entered, and the gateway never rewrites
// them. Sign-in licenses and the built-in harness ids follow the table.
//
// Dependency-free apart from the license id facts, so the store and the thread map can import it
// without pulling in the adapter graph. The usage rate tables keep the retired ids: past usage is
// still priced by the model that ran (config/settings.js DEFAULT_CODEX_RATES / DEFAULT_CLAUDE_RATES).
import { licenseKindOfId } from "./license-state.js";

type Replacements = Readonly<Record<string, string>>;

// Retired 2026-12-19. Codex: same price or dearer than the successor (OpenAI's own catalog labels
// them "Previous generation" or "Legacy"). Claude: superseded by the current generation of the same
// family at the same or a lower price.
const CODEX: Replacements = Object.freeze({
  "gpt-6.2-astra": "gpt-6.3-astra",
  "gpt-6-astra": "gpt-6.3-astra",
  "gpt-6.1-sol": "gpt-6.2-sol",
  "gpt-6-sol": "gpt-6.2-sol",
  "gpt-5.6-sol": "gpt-6.2-sol",
  "gpt-5.6": "gpt-6.2-sol",
  "gpt-5.6-terra": "gpt-6.2-sol",
  "gpt-5.5": "gpt-6.2-sol",
  "gpt-5.6-luna": "gpt-6-luna",
});

const CLAUDE: Replacements = Object.freeze({
  "claude-fable-5-1": "claude-fable-5-2",
  "claude-fable-5": "claude-fable-5-2",
  "claude-opus-5": "claude-opus-5-5",
  "claude-opus-4-8": "claude-opus-5-5",
  "claude-opus-4-7": "claude-opus-5-5",
  "claude-opus-4-6": "claude-opus-5-5",
  "claude-opus-4-5": "claude-opus-5-5",
  "claude-opus-4-1": "claude-opus-5-5",
  "claude-sonnet-5": "claude-sonnet-5-5",
  "claude-sonnet-4-6": "claude-sonnet-5-5",
  "claude-sonnet-4-5": "claude-sonnet-5-5",
  "claude-haiku-4-5": "claude-haiku-5-5",
  "claude-haiku-4-5-20251001": "claude-haiku-5-5",
  "claude-haiku-3-5": "claude-haiku-5-5",
});

// Per harness (license-state.js HARNESSES ids). The ids never collide across harnesses, so a value
// whose engine is unknown is still read correctly; a known engine of another harness keeps it.
export const RETIRED_MODELS: Readonly<Record<string, Replacements>> = Object.freeze({ codex: CODEX, claude: CLAUDE, agy: Object.freeze({}) });

function harnessOfModel(value: string): string {
  return Object.keys(RETIRED_MODELS).find((harness) => Object.hasOwn(RETIRED_MODELS[harness], value)) || "";
}

// The built-in harness ids and their variants (`codex-eu`, `claude`) carry no license kind; a
// license id names its harness and whether it is a provider license.
function engineHarness(engine: string): string {
  const kind = licenseKindOfId(engine) as { harness?: string } | null;
  if (kind?.harness) return kind.harness;
  return Object.keys(RETIRED_MODELS).find((harness) => engine === harness || engine.startsWith(`${harness}-`)) || "";
}

function isProviderEngine(engine: string): boolean {
  return Boolean((licenseKindOfId(engine) as { provider?: string } | null)?.provider);
}

// The model to run, show and offer for a stored value: its successor when the value is a retired
// id of the engine's harness (or of any harness, when no engine is known), else the value as given.
// Never rewrites a provider license's own ids, and never touches an alias ("opus", "codex") or an
// unknown id — those are the harness's to resolve.
export function currentModel(model: unknown, engine: unknown = ""): string {
  const raw = typeof model === "string" ? model : model == null ? "" : String(model);
  const value = raw.trim().toLowerCase();
  if (!value) return raw;
  const harness = harnessOfModel(value);
  if (!harness) return raw;
  const id = typeof engine === "string" ? engine.trim() : "";
  if (id) {
    if (isProviderEngine(id)) return raw;
    const own = engineHarness(id);
    if (own && own !== harness) return raw;
  }
  return RETIRED_MODELS[harness][value];
}

// Whether a value is a retired id the table replaces (for the engine, when one is given).
export function isRetiredModel(model: unknown, engine: unknown = ""): boolean {
  const raw = typeof model === "string" ? model.trim() : "";
  return Boolean(raw) && currentModel(raw, engine) !== raw;
}
