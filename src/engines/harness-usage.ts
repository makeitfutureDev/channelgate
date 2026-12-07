// What usage accounting reads of a harness, so the ledger (src/gateway/usage.js), the outside-usage
// scan (src/gateway/external-usage.js) and the run labels (src/gateway/model-info.js) ask a fact
// instead of comparing a harness name. The facts themselves are declared once per harness in
// license-state.js HARNESSES; this module only answers questions about an ENGINE id with them.
//
// Two ways to find an engine's harness, chosen per question on purpose:
//   • adapterFor(engine)?.cli — the CLI that actually ran. A license deleted since has no adapter,
//     so its rows keep the shape and cost semantics they have always had (the Claude-shaped
//     default below), and a ledger figure never moves because an administrator removed a license.
//   • harnessOf(engine) — also reads a deleted license id's prefix. Only the run label uses it.
import { HARNESSES } from "./license-state.js";
import { adapterFor, engineSupports, harnessOf } from "./registry.js";
import { normalizeCodexTokenUsage } from "./codex-usage.js";

type HarnessFacts = {
  id: string;
  label: string;
  historyDir: string;
  tokenShape: string;
  cumulativeSessionCost: boolean;
  defaultModel: string;
  modelAliases: readonly string[];
};
type Usage = Record<string, number | undefined | null>;
export type TokenFigures = { inTok: number; outTok: number; cachedTok: number; cacheWriteTok: number };

const harnessFacts = (harness: unknown): HarnessFacts | null =>
  (HARNESSES as readonly HarnessFacts[]).find((entry) => entry.id === harness) || null;
const ranBy = (engine: unknown): HarnessFacts | null => harnessFacts(adapterFor(engine)?.cli);

/** The subdirectory of a harness's state directory holding its transcripts; "" for no harness. */
export const historyDirOf = (harness: unknown): string => harnessFacts(harness)?.historyDir || "";

/**
 * A Google-shaped report (Antigravity's `usage`): fresh input, cache reads, output and thinking
 * tokens, each apart, and no cost — nothing here or in the ledger prices it (no rate is declared
 * for the harness, and the Codex pricer is never asked). The input side is fresh input plus cache
 * reads, with the reads also counted as cached. The ledger has no thinking column, so thinking
 * tokens are folded into the output side, where the provider bills them.
 */
export function googleTokenFigures(usage: Usage = {}): TokenFigures {
  const u = usage || {};
  const n = (value: unknown): number => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0);
  return {
    inTok: n(u.input_tokens) + n(u.cache_read_tokens),
    outTok: n(u.output_tokens) + n(u.thinking_tokens),
    cachedTok: n(u.cache_read_tokens),
    cacheWriteTok: 0,
  };
}

/**
 * A run's token counts in the ledger's one shape, read the way the CLI that ran reports them. An
 * OpenAI-shaped report counts cached input inside `input_tokens`; every other report (Anthropic's,
 * and an engine outside the two harnesses) reports fresh input, cache reads and cache writes apart,
 * so the input side is their sum.
 */
export function engineTokenFigures(engine: unknown, usage: Usage = {}): TokenFigures {
  const u = usage || {};
  const shape = ranBy(engine)?.tokenShape;
  if (shape === "google") return googleTokenFigures(u);
  if (shape === "openai") {
    const counted = normalizeCodexTokenUsage(u);
    return {
      inTok: counted.input_tokens,
      outTok: counted.output_tokens,
      cachedTok: counted.cached_input_tokens,
      cacheWriteTok: counted.cache_write_input_tokens,
    };
  }
  return {
    inTok: (u.input_tokens ?? u.prompt_tokens ?? 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
    outTok: u.output_tokens ?? u.completion_tokens ?? 0,
    cachedTok: u.cache_read_input_tokens || 0,
    cacheWriteTok: u.cache_creation_input_tokens || 0,
  };
}

/**
 * Does this engine's reported dollar cost carry the SESSION's running total (so a turn's own cost
 * is the difference against the session's last recorded figure)? Only for a CLI that reports that
 * way, and only on a license whose reported cost is its bill (`realCost`).
 */
export const reportsCumulativeSessionCost = (engine: unknown): boolean =>
  ranBy(engine)?.cumulativeSessionCost === true && engineSupports(engine, "realCost");

/** Is this model value a CLI's own placeholder rather than a model id (Codex's `codex`)? */
export const isCliModelAlias = (model: unknown): boolean =>
  (HARNESSES as readonly HarnessFacts[]).some((entry) => entry.modelAliases.includes(String(model)));

/** With no model configured, does this engine run the first model of its catalog? */
export const runsCatalogFirstModel = (engine: unknown): boolean => harnessFacts(harnessOf(engine))?.defaultModel === "catalog-first";
