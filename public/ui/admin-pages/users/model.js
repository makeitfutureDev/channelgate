// Generated from ui/admin-pages/users/model.ts by npm run build:ui.
import { readCustomMcps } from "../../views/custom-mcp-editor.js";
import { readEmailAccounts } from "../../views/email-account-editor.js";
import { readSecretVars } from "../../views/secret-editor.js";
export const DEFAULT_COPY = {
    addUserPlaceholder: "User ID",
    previewButton: "Preview existing users",
    autoApprovalNote: "Members are checked on their next message when their chat system supplies an email; a missing email or a failed lookup needs manual approval.",
    linkedAccountsNote: "Select this person's approved accounts on other chat systems.",
};
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value) => (typeof value === "string" ? value : "");
const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);
// Keys of a listed user that are not grants.
const NOT_GRANTS = new Set(["name", "activityPlatform", "activityIdentities", "isAdmin", "approved", "nudges", "replyMentions",
    "hasComposioToken", "composioTokenLast4", "composioTokenLabel", "secrets", "customMcps", "emailAccounts"]);
export function readUser(value) {
    const record = isRecord(value) ? value : {};
    const grants = Object.fromEntries(Object.entries(record).filter(([key]) => !NOT_GRANTS.has(key)));
    return {
        name: text(record.name),
        activityPlatform: text(record.activityPlatform),
        activityIdentities: strings(record.activityIdentities),
        isAdmin: record.isAdmin === true,
        approved: record.approved === true,
        nudges: record.nudges === true,
        replyMentions: record.replyMentions === true,
        hasComposioToken: record.hasComposioToken === true,
        composioTokenLast4: text(record.composioTokenLast4),
        composioTokenLabel: text(record.composioTokenLabel),
        secrets: readSecretVars({ vars: record.secrets }),
        customMcps: readCustomMcps(record.customMcps),
        emailAccounts: readEmailAccounts(record.emailAccounts),
        skills: strings(record.skills),
        grants,
    };
}
// The `users` of a listing, by id.
export function readDirectory(value) {
    if (!isRecord(value) || !isRecord(value.users))
        throw new TypeError("The user listing is not an object");
    return Object.fromEntries(Object.entries(value.users).map(([id, user]) => [id, readUser(user)]));
}
// The ids of a listing, by name (the id when there is none), case-insensitively.
export function sortedIds(users) {
    return Object.keys(users).sort((a, b) => (users[a].name || a).localeCompare(users[b].name || b, undefined, { sensitivity: "base" }));
}
// How many of a person's skill grants load, and how many do not because they are another
// person's personal skill (skipped at run time; removed when the person is next saved).
export function skillCounts(saved, personal, ownerId) {
    const clean = [...new Set(saved.map(name => name.trim()).filter(Boolean))];
    const owners = new Map(personal.filter(skill => typeof skill?.slug === "string").map(skill => [skill.slug.toLowerCase(), String(skill.createdBy || "")]));
    const isForeign = (name) => owners.has(name.toLowerCase()) && owners.get(name.toLowerCase()) !== ownerId;
    const foreign = new Set(clean.filter(isForeign));
    return { loaded: saved.filter(name => !foreign.has(name.trim())).length, foreign: foreign.size };
}
// The accounts that may be linked to a person as their other chat accounts: approved accounts of
// another chat system that are not linked elsewhere and link nothing themselves, plus those
// already linked to this person.
export function linkCandidates(users, id) {
    const linked = new Set(users[id]?.activityIdentities ?? []);
    return Object.entries(users).filter(([uid, user]) => {
        if (uid === id)
            return false;
        if (linked.has(uid))
            return true;
        const assigned = Object.entries(users).some(([owner, record]) => owner !== id && record.activityIdentities.includes(uid));
        return (user.approved || user.isAdmin) && Boolean(user.activityPlatform) && !assigned && !user.activityIdentities.length;
    }).map(([uid]) => uid);
}
// What saving a person's approval did to conversations' named members, in one sentence ("" when
// nothing). `result` is the user PUT's answer.
export function approvalOutcomeNote(result) {
    const answer = isRecord(result) ? result : {};
    const rowsOf = (value) => (Array.isArray(value) ? value.filter(isRecord) : []);
    const names = (rows) => rows.map(row => row.name || row.channelId).join(", ");
    const count = (rows) => `${rows.length} conversation${rows.length === 1 ? "" : "s"}`;
    const parts = [];
    const removed = rowsOf(answer.removedNamedMembers), named = rowsOf(answer.namedIn), failed = rowsOf(answer.namedMemberRemovalErrors);
    if (removed.length)
        parts.push(`No longer a user, so removed from the named members of ${count(removed)}: ${names(removed)}.`);
    // A failure with no conversation is the lookup itself: nothing is known about any list.
    const unwritten = failed.filter(row => row.channelId), unread = failed.filter(row => !row.channelId);
    if (unwritten.length)
        parts.push(`Could not remove them from the named members of ${count(unwritten)} (${unwritten.map(row => row.channelId).join(", ")}); remove them in that conversation's Access settings.`);
    if (unread.length)
        parts.push(`${unread[0].error} Their approval was saved; check the named members of restricted conversations in their Access settings.`);
    if (named.length)
        parts.push(`${named.length === 1 ? "1 restricted conversation already named them and admits" : `${named.length} restricted conversations already named them and admit`} them from now on: ${names(named)}.`);
    return parts.join(" ");
}
