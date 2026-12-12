// Generated from ui/admin-pages/departments/model.ts by npm run build:ui.
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value) => (typeof value === "string" ? value : "");
const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);
const time = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
function readPerson(value) {
    if (!isRecord(value) || !text(value.id))
        return null;
    // An answer without the standing flag is read as standing: the page then flags nobody wrongly.
    return { id: text(value.id), name: text(value.name) || text(value.id), standing: value.standing !== false };
}
const people = (value) => (Array.isArray(value) ? value.map(readPerson).filter((person) => person !== null) : []);
export function readDepartment(value) {
    if (!isRecord(value) || !text(value.id))
        return null;
    return {
        id: text(value.id),
        name: text(value.name) || text(value.id),
        managers: people(value.managers),
        members: people(value.members),
        activeSkills: strings(value.activeSkills),
        availableSkills: strings(value.availableSkills),
        createdMs: time(value.createdMs),
        updatedMs: time(value.updatedMs),
    };
}
// The `departments` of a listing, in the server's order (by name).
export function readDepartments(value) {
    if (!isRecord(value) || !Array.isArray(value.departments))
        throw new TypeError("The department listing is not a list");
    return value.departments.map(readDepartment).filter((department) => department !== null);
}
// The `skillOptions` of a listing: the catalog skills a department can be given ([] when absent).
export function readSkillOptions(value) {
    const list = isRecord(value) && Array.isArray(value.skillOptions) ? value.skillOptions : [];
    return list.filter(isRecord).filter((option) => text(option.key))
        .map((option) => ({ key: text(option.key), name: text(option.name) || text(option.key), description: text(option.description) }));
}
// The rows of a department's skills editor: every option, and every skill the department already
// has that is no longer an option (it can only be switched off), the chosen ones first.
export function skillEditorRows(department, options) {
    const rows = new Map(options.map((option) => [option.key.toLowerCase(), { ...option, unavailable: false }]));
    for (const name of [...department.activeSkills, ...department.availableSkills]) {
        if (!rows.has(name.toLowerCase()))
            rows.set(name.toLowerCase(), { key: name, name, description: "", unavailable: true });
    }
    const chosen = new Set([...department.activeSkills, ...department.availableSkills].map((name) => name.toLowerCase()));
    return [...rows.values()].sort((a, b) => Number(chosen.has(b.key.toLowerCase())) - Number(chosen.has(a.key.toLowerCase()))
        || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}
// The department of a create, rename or people answer.
export function readChange(value) {
    const department = isRecord(value) ? readDepartment(value.department) : null;
    if (!department)
        throw new TypeError("The answer names no department");
    return department;
}
// GET /api/users as the pickers need it: each person's name, chat system and whether they may be added.
export function readPeopleDirectory(value) {
    if (!isRecord(value) || !isRecord(value.users))
        throw new TypeError("The user listing is not an object");
    const directory = {};
    for (const [id, user] of Object.entries(value.users)) {
        if (!isRecord(user))
            continue;
        directory[id] = { name: text(user.name), platform: text(user.activityPlatform), eligible: user.approved === true || user.isAdmin === true };
    }
    return directory;
}
// A person's name for a picker: their name, and the chat system of an account that is not on the
// main one, so two accounts of the same person can be told apart.
export function pickerName(id, person, accountLabel = () => "") {
    const name = person?.name || id;
    const label = person?.platform ? accountLabel(person.platform) : "";
    return label ? `${name} · ${label}` : name;
}
// The directory a people picker is given: every person, by picker name. Which of them are offered
// is `eligibleId`; someone already chosen is always shown (and may stay).
export function pickerUsers(directory, department, accountLabel) {
    const users = {};
    for (const [id, person] of Object.entries(directory))
        users[id] = { name: pickerName(id, person, accountLabel) };
    // People of the department the directory no longer lists keep the name the department gave them.
    for (const person of [...(department?.managers ?? []), ...(department?.members ?? [])])
        users[person.id] ??= { name: person.name };
    return users;
}
export const eligibleId = (directory) => (id) => directory[id]?.eligible === true;
// The two lists a save sends: a person chosen in both is a manager (the server's rule, applied
// here too so the page shows what will be stored).
export function peopleChange(managers, members) {
    const chosen = new Set(managers);
    return { managers: [...chosen], members: [...new Set(members)].filter((id) => !chosen.has(id)) };
}
// Whether two id lists hold the same people (order aside).
export function samePeople(a, b) {
    const left = new Set(a);
    const right = new Set(b);
    return left.size === right.size && [...left].every((id) => right.has(id));
}
// The departments whose name, or one of whose people's name or id, contains the query (case aside).
export function filterDepartments(departments, query) {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle)
        return [...departments];
    const has = (value) => value.toLocaleLowerCase().includes(needle);
    return departments.filter((department) => has(department.name)
        || [...department.managers, ...department.members].some((person) => has(person.name) || has(person.id)));
}
export const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
// Up to `limit` names, then how many more: the table's managers cell.
export function namesPreview(list, limit = 3) {
    if (!list.length)
        return "—";
    const shown = list.slice(0, limit).map((person) => person.name).join(", ");
    return list.length > limit ? `${shown} +${list.length - limit}` : shown;
}
// People of the department who have no standing right now (not approved): the page flags them.
export function withoutStanding(department) {
    return [...department.managers, ...department.members].filter((person) => !person.standing);
}
// The confirmation before a delete: it names the department and what goes with it.
export function deleteDialog(department) {
    const who = department.managers.length || department.members.length
        ? `Its ${plural(department.managers.length, "manager")} and ${plural(department.members.length, "member")} lose their place in it`
        : "It has no people";
    const skills = department.activeSkills.length + department.availableSkills.length;
    const what = skills ? `, and its ${plural(skills, "skill choice")} are dropped` : "";
    return {
        title: `Delete “${department.name}”?`,
        body: `${who}${what}. Whatever the department gives its people and its managers ends at once. The people stay users of the gateway. This can't be undone.`,
        confirmLabel: "Delete department",
        danger: true,
    };
}
