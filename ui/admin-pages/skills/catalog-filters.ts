// The catalog filters the page enforces on the rows it is given. A port of
// public/skills-catalog-filters.js. The API applies these filters too, but the page deliberately
// enforces them on the returned rows: a dashboard release can run beside a server that has not
// been restarted yet, and the controls must not become cosmetic in that window.
import type { CatalogSkill, Overview, Profile } from "../../contracts/admin-skills.ts";

export interface CatalogFilters {
  enabled?: string;
  missingSkillMd?: string;
  discoverable?: string;
  mandatory?: string;
  assigned?: string;
  source?: string;
  category?: string;
}

// Every skill assigned directly: organization-wide, a conversation's own, its repository section,
// or through the template it follows.
function directAssignmentSlugs(overview: Partial<Pick<Overview, "orgSkills" | "templates">> = {}, profiles: readonly Profile[] = []): Set<string> {
  const assigned = new Set<string>();
  const add = (slugs: readonly unknown[] | undefined) => {
    for (const slug of slugs || []) assigned.add(String(slug).toLowerCase());
  };
  add(overview.orgSkills);
  const templates = new Map((overview.templates || []).map(template => [String(template.slug).toLowerCase(), template]));
  for (const profile of profiles || []) {
    add(profile.own);
    add(profile.section);
    const template = templates.get(String(profile.skillTemplate || "").toLowerCase());
    add(template?.resolved);
  }
  return assigned;
}

const matchesBoolean = (value: unknown, filter: string | undefined) => filter == null || filter === "all" || filter === "" || Boolean(value) === (filter === "1");

export function filterSkillCatalog(skills: readonly CatalogSkill[] = [], filters: CatalogFilters = {}, { overview = {}, profiles = [] }: { overview?: Partial<Overview>; profiles?: readonly Profile[] } = {}): CatalogSkill[] {
  const assigned = directAssignmentSlugs(overview, profiles);
  return skills.map(skill => ({
    ...skill,
    assigned: skill.diagnosticOnly ? Boolean(skill.assigned) : assigned.has(String(skill.slug).toLowerCase()),
  })).filter(skill => (
    matchesBoolean(skill.missingSkillMd, filters.missingSkillMd)
    && matchesBoolean(skill.enabled, filters.enabled)
    && matchesBoolean(skill.discoverable, filters.discoverable)
    && matchesBoolean(skill.mandatory, filters.mandatory)
    && matchesBoolean(skill.assigned, filters.assigned)
    && (!filters.source || String(skill.sourceId) === String(filters.source))
    && (!filters.category || skill.category === filters.category)
  ));
}
