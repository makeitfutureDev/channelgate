// A department's skills as both editors hold them (Admin → Departments' drawer and Activity →
// Settings → Skills for a department's manager): each skill is Off, Available (its people can
// switch it on for themselves) or Always active (on in every run its people start). Pure: no page,
// no request. The server decides what may be chosen and stores the two lists
// (src/gateway/departments.ts setDepartmentSkills); a skill in both lists is active.
import type { DepartmentSkillLevel } from "../contracts/departments.ts";

export type { DepartmentSkillLevel };

export const DEPARTMENT_SKILL_LEVELS: readonly DepartmentSkillLevel[] = ["off", "available", "active"];

/** Each level in words, as the editors show them. */
export const LEVEL_LABEL: Readonly<Record<DepartmentSkillLevel, string>> = { off: "Off", available: "Available", active: "Always active" };

/** What a level means for the department's people, in one line. */
export const LEVEL_HELP: Readonly<Record<DepartmentSkillLevel, string>> = {
  off: "Not given by the department.",
  available: "Each person of the department can switch it on for themselves.",
  active: "On in every run the department's people start, in any conversation; they cannot switch it off.",
};

/** Skill key (lower case) → level. A key missing is Off. */
export type DepartmentLevels = Readonly<Record<string, DepartmentSkillLevel>>;

const lower = (key: string) => key.toLowerCase();

export function isLevel(value: unknown): value is DepartmentSkillLevel {
  return value === "off" || value === "available" || value === "active";
}

/** The levels a department's two lists give (a name in both is active). */
export function levelsFrom(active: readonly string[], available: readonly string[]): Record<string, DepartmentSkillLevel> {
  const out: Record<string, DepartmentSkillLevel> = {};
  for (const name of available) out[lower(name)] = "available";
  for (const name of active) out[lower(name)] = "active";
  return out;
}

/**
 * The two lists to save, from the levels: each skill by the key `keyOf` gives it (its stored
 * spelling), in the order of `keys`.
 */
export function listsFrom(levels: DepartmentLevels, keys: readonly string[]): { active: string[]; available: string[] } {
  const active: string[] = [];
  const available: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    const at = lower(key);
    if (seen.has(at)) continue;
    seen.add(at);
    if (levels[at] === "active") active.push(key);
    else if (levels[at] === "available") available.push(key);
  }
  return { active, available };
}

/** The level of one skill. */
export const levelOf = (levels: DepartmentLevels, key: string): DepartmentSkillLevel => levels[lower(key)] ?? "off";

/** How many skills changed level, by the level they move to. */
export function levelChanges(levels: DepartmentLevels, original: DepartmentLevels): Record<DepartmentSkillLevel, number> {
  const out: Record<DepartmentSkillLevel, number> = { off: 0, available: 0, active: 0 };
  for (const key of new Set([...Object.keys(levels), ...Object.keys(original)])) {
    const now = levels[key] ?? "off";
    if (now !== (original[key] ?? "off")) out[now]++;
  }
  return out;
}

/** Whether any skill changed level. */
export const levelsDirty = (levels: DepartmentLevels, original: DepartmentLevels): boolean =>
  Object.values(levelChanges(levels, original)).some(Boolean);

/** "2 always active · 1 available · 3 off" for what a save would change; "" when nothing would. */
export function changeSummary(levels: DepartmentLevels, original: DepartmentLevels): string {
  const changes = levelChanges(levels, original);
  return [
    changes.active ? `${changes.active} to make always active` : "",
    changes.available ? `${changes.available} to make available` : "",
    changes.off ? `${changes.off} to switch off` : "",
  ].filter(Boolean).join(" · ");
}

/** Does this skill match every search term (in its name, key or description)? */
export function skillMatches(skill: { key: string; name: string; description: string }, search: string): boolean {
  const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const haystack = `${skill.name} ${skill.key} ${skill.description}`.toLowerCase();
  return terms.every(term => haystack.includes(term));
}
