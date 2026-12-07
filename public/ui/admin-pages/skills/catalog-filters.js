// Generated from ui/admin-pages/skills/catalog-filters.ts by npm run build:ui.
// Every skill assigned directly: organization-wide, a conversation's own, its repository section,
// or through the template it follows.
function directAssignmentSlugs(overview = {}, profiles = []) {
    const assigned = new Set();
    const add = (slugs) => {
        for (const slug of slugs || [])
            assigned.add(String(slug).toLowerCase());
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
const matchesBoolean = (value, filter) => filter == null || filter === "all" || filter === "" || Boolean(value) === (filter === "1");
export function filterSkillCatalog(skills = [], filters = {}, { overview = {}, profiles = [] } = {}) {
    const assigned = directAssignmentSlugs(overview, profiles);
    return skills.map(skill => ({
        ...skill,
        assigned: skill.diagnosticOnly ? Boolean(skill.assigned) : assigned.has(String(skill.slug).toLowerCase()),
    })).filter(skill => (matchesBoolean(skill.missingSkillMd, filters.missingSkillMd)
        && matchesBoolean(skill.enabled, filters.enabled)
        && matchesBoolean(skill.discoverable, filters.discoverable)
        && matchesBoolean(skill.mandatory, filters.mandatory)
        && matchesBoolean(skill.assigned, filters.assigned)
        && (!filters.source || String(skill.sourceId) === String(filters.source))
        && (!filters.category || skill.category === filters.category)));
}
