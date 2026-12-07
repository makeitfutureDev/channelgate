// Generated from ui/kit/platform-copy.ts by npm run build:ui.
import { joinList } from "./format.js";
// Whether a chat system declares the fact: a boolean fact is true, a valued one is set and not "none".
export function declares(platform, fact) {
    const value = platform[fact];
    if (typeof value === "boolean")
        return value;
    return typeof value === "string" && value !== "" && value !== "none";
}
const labelOf = (platform) => (typeof platform?.label === "string" ? platform.label.trim() : "");
// The chat systems that declare the fact, in the server's order.
export function platformsWith(platforms, fact) {
    return platforms.filter(platform => declares(platform, fact) && labelOf(platform) !== "");
}
// "Slack", "Slack and Google Chat", or "" when no chat system of the person declares the fact.
export function labelsWith(platforms, fact) {
    return joinList(platformsWith(platforms, fact).map(labelOf));
}
// Every chat system of the person, by label.
export function allLabels(platforms) {
    return joinList(platforms.map(labelOf));
}
// The declared label of one chat system, or the neutral "chat" when the person has no such account.
export function labelFor(platforms, id) {
    return labelOf(platforms.find(platform => platform.id === id) ?? {}) || "chat";
}
// The same helpers bound to one person's facts (`platformCopy(boot.platforms).labelsWith(…)`).
export function platformCopy(platforms) {
    const facts = Array.isArray(platforms) ? [...platforms] : [];
    return {
        labelsWith: (fact) => labelsWith(facts, fact),
        any: (fact) => platformsWith(facts, fact).length > 0,
        all: (fact) => facts.length > 0 && facts.every(platform => declares(platform, fact)),
        allLabels: () => allLabels(facts),
        labelFor: (id) => labelFor(facts, id),
    };
}
