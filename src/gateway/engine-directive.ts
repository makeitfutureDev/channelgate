import { adapterFor, ENGINE_IDS, harnessOf, modelBelongsToEngine, effortBelongsToEngine } from "../engines/registry.js";
import { HARNESS_IDS, isLicenseShapedId } from "../engines/license-state.js";
import { isEngineEnabled } from "../config/settings.js";
import { harnessSelection, selectableLicenses } from "./license-pool.js";
import { getThreadEngine, getThreadLicensePool, getThreadModel, getThreadEffort, setThreadEngine, setThreadModel, setThreadEffort } from "./thread-engine.js";

// Longest first: a license such as codex-eu must win over the codex harness word.
export function engineIdAlternation(ids: string[] = ENGINE_IDS, { spoken = (_id: string): boolean => false } = {}) {
  return [...ids].sort((a, b) => b.length - a.length).map(id => spoken(id) ? id.replaceAll("-", "(?:-|[ \\t]+)") : id).join("|");
}
export const engineIdOfWord = (word: string) => String(word || "").toLowerCase().replace(/\s+/g, "-");
const spokenEngineId = (id: string) => id.includes("-") && !isLicenseShapedId(id) && isEngineEnabled(id)
  && String(adapterFor(id)?.label || "").trim().toLowerCase().replace(/\s+/g, "-") === id;

// Directives describe the user's text, independently of direct or recovered attachments.
export function parseEngineDirective(text: string) {
  const trimmed = text.trim();
  const words = engineIdAlternation(ENGINE_IDS, { spoken: spokenEngineId });
  const anchored = new RegExp(`^(${words})\\b[\\s:,.;–—-]*([\\s\\S]*)$`, "i").exec(trimmed);
  const phrase = anchored ? null : new RegExp(`\\b(?:switch(?:ing)?\\s+to|use|using|try(?:\\s+again)?(?:\\s+with)?|retry(?:\\s+with)?|run\\s+(?:it|this|that)?\\s*(?:with|on|in))\\s+(${words})\\b`, "i").exec(trimmed);
  if (!anchored && (!phrase || phrase.index > 12)) return null;
  const match = anchored || phrase!;
  const task = anchored ? anchored[2].trim() : trimmed.replace(match[0], " ").replace(/\s+/g, " ").trim()
    || "Please try that again — continue with the most recent request in this thread.";
  return { word: engineIdOfWord(match[1]), task };
}

type Options = {
  text: string;
  slug: string;
  threadKey: string;
  meta: Record<string, unknown>;
  // Surfaces keep their own refusal delivery and interactive retry choice.
  validate: (engine: string) => Promise<boolean>;
  skipSelection?: boolean;
};
export async function applyEngineDirective({ text, slug, threadKey, meta, validate, skipSelection = false }: Options) {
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
    await setThreadEngine(slug, threadKey, picked.engine, { licensePool: picked.licensePool });
    if (!modelBelongsToEngine(await getThreadModel(slug, threadKey), picked.engine)) await setThreadModel(slug, threadKey, "");
    if (!effortBelongsToEngine(await getThreadEffort(slug, threadKey), picked.engine)) await setThreadEffort(slug, threadKey, "");
  }
  return { refused: false as const, ...picked, text: task, switched };
}
