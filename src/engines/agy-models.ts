// Antigravity's model catalog, and how a picked model becomes the slug the CLI is given.
//
// The CLI names every model with its effort baked in (`gemini-4-neon-high`): there is no separate
// effort flag. The gateway's pickers ask the two questions every harness asks — which model, then
// how hard it thinks — so the catalog is split here: the model picker lists FAMILIES
// (`gemini-4-neon`), the effort picker lists the suffixes that family has (`high`, `xhigh`, …), and
// the runner joins them back into the full slug (`agyModelSlug`). A full slug picked anywhere (a
// stored thread model, the run API) passes through as it is.
//
// The list is static: it is the pinned CLI's own (`agy models` of the version in
// containers/versions.json), and model discovery never starts a process for it. A license whose
// administrator listed its own models (`record.models`) uses that list instead (`agyModelsFor`).

/** The CLI version this catalog was read from (containers/versions.json binaries.agy.version). */
export const AGY_CATALOG_VERSION = "1.5.25";

/** The effort suffixes a slug can end in, from least to most. */
export const AGY_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh"] as const);
export type AgyEffort = (typeof AGY_EFFORTS)[number];

const each = (family: string, efforts: readonly AgyEffort[]): string[] => efforts.map((effort) => `${family}-${effort}`);

/** Every model slug of the pinned CLI, in its own order. */
export const AGY_MODEL_SLUGS: readonly string[] = Object.freeze([
  ...each("gemini-4-neon", ["high", "xhigh", "medium", "low"]),
  ...each("gemini-4-carbon", ["high", "medium", "low"]),
  ...each("gemini-4-hydrogen", ["high", "xhigh", "medium", "low"]),
  ...each("gemini-4-argon", ["high", "medium", "low"]),
  ...each("gemini-3.8-flash", ["high", "medium", "low"]),
  ...each("gemini-3.7-flash", ["high", "medium", "low"]),
  ...each("gemini-3.6-flash", ["high", "medium", "low"]),
  ...each("gemini-3.1-pro", ["high", "low"]),
]);

/** The model a turn runs on when nothing picked one (settings DEFAULT_ASSUMED_MODELS). */
export const AGY_DEFAULT_MODEL = "gemini-3.1-pro-low";

const SUFFIX_RE = new RegExp(`^(.+)-(${AGY_EFFORTS.join("|")})$`);
const isEffort = (value: string): value is AgyEffort => (AGY_EFFORTS as readonly string[]).includes(value);

/** A slug split into its family and effort suffix; a value with no suffix is a family on its own. */
export function splitAgyModel(model: string): { family: string; effort: AgyEffort | "" } {
  const value = String(model || "").trim();
  const match = SUFFIX_RE.exec(value);
  return match && isEffort(match[2]) ? { family: match[1], effort: match[2] } : { family: value, effort: "" };
}

export interface AgyModelFamily {
  label: string;
  value: string;
  description: string;
  efforts: AgyEffort[];
  defaultEffort: AgyEffort;
}

// "gemini-4-neon" → "Gemini 4 Neon", "gemini-3.1-pro" → "Gemini 3.1 Pro".
const familyLabel = (family: string): string => family.split("-").map((part) => (/^[a-z]/.test(part) ? part[0].toUpperCase() + part.slice(1) : part)).join(" ");

// Medium when the family has it (the harness's fallback effort, registry HARNESS_FALLBACK_EFFORT),
// else its lightest.
const defaultEffortOf = (efforts: readonly AgyEffort[]): AgyEffort => (efforts.includes("medium") ? "medium" : [...efforts].sort((a, b) => AGY_EFFORTS.indexOf(a) - AGY_EFFORTS.indexOf(b))[0] || "medium");

/** The families of a slug list, each with its efforts in the gateway's order, families in list order. */
export function agyModelFamilies(slugs: readonly string[] = AGY_MODEL_SLUGS): AgyModelFamily[] {
  const order: string[] = [];
  const efforts = new Map<string, Set<AgyEffort>>();
  for (const slug of slugs) {
    const { family, effort } = splitAgyModel(slug);
    if (!family) continue;
    if (!efforts.has(family)) { efforts.set(family, new Set()); order.push(family); }
    if (effort) efforts.get(family)?.add(effort);
  }
  return order.map((family) => {
    const own = AGY_EFFORTS.filter((effort) => efforts.get(family)?.has(effort));
    return {
      label: familyLabel(family),
      value: family,
      description: own.length ? `${familyLabel(family)} (${own.join(", ")}).` : `${familyLabel(family)}.`,
      efforts: own,
      defaultEffort: defaultEffortOf(own),
    };
  });
}

/** The slugs a license runs: the ones its administrator listed, else the pinned CLI's. */
export function agyModelSlugsFor(listed: ReadonlyArray<{ value?: unknown } | string> | null | undefined): readonly string[] {
  const own = (Array.isArray(listed) ? listed : []).map((entry) => String(typeof entry === "string" ? entry : entry?.value ?? "").trim()).filter(Boolean);
  return own.length ? Object.freeze([...new Set(own)]) : AGY_MODEL_SLUGS;
}

/** The picker list (families) of a license's models. */
export function agyModelsFor(listed?: ReadonlyArray<{ value?: unknown } | string> | null): AgyModelFamily[] {
  return agyModelFamilies(agyModelSlugsFor(listed));
}

/**
 * The slug the CLI is given for a picked model and effort. A slug the list holds passes through; a
 * family gets the picked effort when it has it, else its default; anything else (an unknown model a
 * person typed) passes as it is, and the CLI's own refusal names it.
 */
export function agyModelSlug(model: string, effort = "", slugs: readonly string[] = AGY_MODEL_SLUGS): string {
  const value = String(model || "").trim();
  if (!value || slugs.includes(value)) return value;
  const family = agyModelFamilies(slugs).find((entry) => entry.value === value);
  if (!family) return value;
  const wanted = String(effort || "").trim().toLowerCase();
  const chosen = isEffort(wanted) && family.efforts.includes(wanted) ? wanted : family.defaultEffort;
  return family.efforts.length ? `${family.value}-${chosen}` : family.value;
}

/** The slugs a picker list (families with their efforts) stands for: the inverse of agyModelFamilies. */
export function agySlugsOf(families: ReadonlyArray<{ value?: unknown; efforts?: readonly unknown[] }> | null | undefined): readonly string[] {
  const list: ReadonlyArray<{ value?: unknown; efforts?: readonly unknown[] }> = Array.isArray(families) ? families : [];
  const slugs = list.flatMap((family): string[] => {
    const value = String(family?.value ?? "").trim();
    if (!value) return [];
    const efforts: AgyEffort[] = (Array.isArray(family?.efforts) ? family.efforts : []).map(String).filter(isEffort);
    return efforts.length ? efforts.map((effort: AgyEffort) => `${value}-${effort}`) : [value];
  });
  return slugs.length ? slugs : AGY_MODEL_SLUGS;
}
