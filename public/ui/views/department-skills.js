// Generated from ui/views/department-skills.ts by npm run build:ui.
export const DEPARTMENT_SKILL_LEVELS = ["off", "available", "active"];
/** Each level in words, as the editors show them. */
export const LEVEL_LABEL = { off: "Off", available: "Available", active: "Always active" };
/** What a level means for the department's people, in one line. */
export const LEVEL_HELP = {
    off: "Not given by the department.",
    available: "Each person of the department can switch it on for themselves.",
    active: "On in every run the department's people start, in any conversation; they cannot switch it off.",
};
const lower = (key) => key.toLowerCase();
export function isLevel(value) {
    return value === "off" || value === "available" || value === "active";
}
/** The levels a department's two lists give (a name in both is active). */
export function levelsFrom(active, available) {
    const out = {};
    for (const name of available)
        out[lower(name)] = "available";
    for (const name of active)
        out[lower(name)] = "active";
    return out;
}
/**
 * The two lists to save, from the levels: each skill by the key `keyOf` gives it (its stored
 * spelling), in the order of `keys`.
 */
export function listsFrom(levels, keys) {
    const active = [];
    const available = [];
    const seen = new Set();
    for (const key of keys) {
        const at = lower(key);
        if (seen.has(at))
            continue;
        seen.add(at);
        if (levels[at] === "active")
            active.push(key);
        else if (levels[at] === "available")
            available.push(key);
    }
    return { active, available };
}
/** The level of one skill. */
export const levelOf = (levels, key) => levels[lower(key)] ?? "off";
/** How many skills changed level, by the level they move to. */
export function levelChanges(levels, original) {
    const out = { off: 0, available: 0, active: 0 };
    for (const key of new Set([...Object.keys(levels), ...Object.keys(original)])) {
        const now = levels[key] ?? "off";
        if (now !== (original[key] ?? "off"))
            out[now]++;
    }
    return out;
}
/** Whether any skill changed level. */
export const levelsDirty = (levels, original) => Object.values(levelChanges(levels, original)).some(Boolean);
/** "2 always active · 1 available · 3 off" for what a save would change; "" when nothing would. */
export function changeSummary(levels, original) {
    const changes = levelChanges(levels, original);
    return [
        changes.active ? `${changes.active} to make always active` : "",
        changes.available ? `${changes.available} to make available` : "",
        changes.off ? `${changes.off} to switch off` : "",
    ].filter(Boolean).join(" · ");
}
/** Does this skill match every search term (in its name, key or description)? */
export function skillMatches(skill, search) {
    const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const haystack = `${skill.name} ${skill.key} ${skill.description}`.toLowerCase();
    return terms.every(term => haystack.includes(term));
}
