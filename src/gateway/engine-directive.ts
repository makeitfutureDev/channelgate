import { adapterFor, ENGINE_IDS, harnessOf } from "../engines/registry.js";
import { HARNESS_IDS, isLicenseShapedId } from "../engines/license-state.js";
import { isEngineEnabled } from "../config/settings.js";
import { harnessSelection, selectableLicenses } from "./license-pool.js";
import { changeSessionPin, resolvedChanges } from "./runtime-pick.ts";
import { getThreadEngine, getThreadLicensePool } from "./thread-engine.js";

// Longest first: a license such as codex-eu must win over the codex harness word.
export function engineIdAlternation(ids: string[] = ENGINE_IDS, { spoken = (_id: string): boolean => false } = {}) {
  return [...ids].sort((a, b) => b.length - a.length).map(id => spoken(id) ? id.replaceAll("-", "(?:-|[ \\t]+)") : id).join("|");
}
export const engineIdOfWord = (word: string) => String(word || "").toLowerCase().replace(/\s+/g, "-");
const spokenEngineId = (id: string) => id.includes("-") && !isLicenseShapedId(id) && isEngineEnabled(id)
  && String(adapterFor(id)?.label || "").trim().toLowerCase().replace(/\s+/g, "-") === id;

// The harness or license word of a directive, captured as group 1. It ends at a word boundary
// that is not a hyphen followed by a letter or digit: "claude-sonnet-5-5" or "codex-lic-1234abcd"
// is a model or license id the person named, never the harness word "claude" or "codex"
// ("claude - do x" and "claude: do x" still are). Every reader of a directive builds it here.
export function engineDirectiveWord(words: string) {
  return `(${words})\\b(?!-[a-z0-9])`;
}
/** The anchored form: the message STARTS with the word; group 2 is the task after it. */
export function anchoredEngineDirective(words: string) {
  return new RegExp(`^${engineDirectiveWord(words)}[\\s:,.;–—-]*([\\s\\S]*)$`, "i");
}

// Directives describe the user's text, independently of direct or recovered attachments.
export function parseEngineDirective(text: string) {
  const trimmed = text.trim();
  const words = engineIdAlternation(ENGINE_IDS, { spoken: spokenEngineId });
  const anchored = anchoredEngineDirective(words).exec(trimmed);
  const phrase = anchored ? null : new RegExp(`\\b(?:switch(?:ing)?\\s+to|use|using|try(?:\\s+again)?(?:\\s+with)?|retry(?:\\s+with)?|run\\s+(?:it|this|that)?\\s*(?:with|on|in))\\s+${engineDirectiveWord(words)}`, "i").exec(trimmed);
  if (!anchored && (!phrase || phrase.index > 12)) return null;
  const match = anchored || phrase!;
  const task = anchored ? anchored[2].trim() : trimmed.replace(match[0], " ").replace(/\s+/g, " ").trim()
    || "Please try that again — continue with the most recent request in this thread.";
  return { word: engineIdOfWord(match[1]), task };
}

// The directive is a door of the settings layer (src/gateway/settings/): the pin applies from the
// session's next turn, the model and effort the session held stay while they still fit (the
// layer's rule), and the check that the license can run is the surface's own (`validate`), made
// before the selection is handed over as resolved.

type Options = {
  text: string;
  slug: string;
  threadKey: string;
  meta: Record<string, unknown>;
  /** The person who typed the message, admitted by the intake that is handling it. */
  actor: string;
  /** The conversation the message was typed in. */
  channelId: string;
  // Surfaces keep their own refusal delivery and interactive retry choice.
  validate: (engine: string) => Promise<boolean>;
  skipSelection?: boolean;
};
/** Throws the layer's refusal, in its own words, when the pin cannot be stored. */
export async function applyEngineDirective({ text, slug, threadKey, meta, actor, channelId, validate, skipSelection = false }: Options) {
  const directive = parseEngineDirective(text);
  if (!directive) return null;
  const { word, task } = directive;
  const pinned = HARNESS_IDS.some(id => id === word) ? await getThreadEngine(slug, threadKey) : "";
  const keepsPin = Boolean(pinned) && harnessOf(pinned) === word && selectableLicenses(word, meta).includes(pinned);
  const inherited = HARNESS_IDS.some(id => id === word) ? harnessSelection(word, meta, { noLicenseStep: true }) : null;
  const picked = keepsPin ? { engine: pinned, licensePool: await getThreadLicensePool(slug, threadKey) }
    : inherited?.engine ? inherited : { engine: word, licensePool: "" };
  let switched = false;
  if (!skipSelection) {
    if (!await validate(picked.engine)) return { refused: true as const };
    switched = (await getThreadEngine(slug, threadKey)) !== picked.engine;
    // `picked` is what is stored, so the pin is the selection this call answers with; the layer
    // keeps the model and effort that still fit, stores the pin and writes its audit row.
    await changeSessionPin({ channelId, slug, threadKey, meta, actor }, resolvedChanges({ selection: picked }), { door: "command", source: "directive" });
  }
  return { refused: false as const, ...picked, text: task, switched };
}
