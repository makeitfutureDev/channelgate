import { adapterFor, ENGINE_IDS, harnessOf } from "../engines/registry.js";
import { HARNESS_IDS, isLicenseShapedId } from "../engines/license-state.js";
import { isEngineEnabled } from "../config/settings.js";
import { harnessSelection, selectableLicenses } from "./license-pool.js";
import { changeSessionPin } from "./runtime-pick.ts";
import { RUNTIME_HARNESS } from "./settings/runtime.ts";
import type { DoorPreserve } from "./settings/types.ts";
import { getThreadEngine, getThreadLicensePool } from "./thread-engine.js";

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

// The directive as a door of the settings layer (src/gateway/settings/). What it did before the
// layer where another door did something else: the pin applies from the session's next turn, an
// effort stays while the harness knows it, and the engine check is the surface's own (`validate`).
const KEPT: DoorPreserve = { whenBusy: "next-turn", effortKeep: "engine", engineCheck: "door" };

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
    // The word is handed over as typed: the layer reads a harness word the way `picked` was read
    // above (the session's own usable pin, else what the conversation runs that harness on), keeps
    // the model and effort that still fit, stores the pin and writes its audit row.
    await changeSessionPin({ channelId, slug, threadKey, meta, actor }, [{ key: RUNTIME_HARNESS, value: word }], { door: "command", source: "directive", preserve: KEPT });
  }
  return { refused: false as const, ...picked, text: task, switched };
}
