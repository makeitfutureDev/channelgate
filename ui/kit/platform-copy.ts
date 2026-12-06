// Copy that depends on the person's chat systems, from the facts the server declared for them
// (`boot.platforms`, each chat system's capability descriptor). A page never names a chat system
// itself and never derives a name from an id: a phrase such as "works on Slack and Google Chat"
// joins the declared labels of the chat systems whose fact holds, and says nothing when none does.
import type { ActivityPlatformFacts } from "../contracts/boot.ts";
import { joinList } from "./format.ts";

// The facts a phrase can depend on.
export type PlatformFact = Exclude<keyof ActivityPlatformFacts, "id" | "label">;

// Whether a chat system declares the fact: a boolean fact is true, a valued one is set and not "none".
export function declares(platform: ActivityPlatformFacts, fact: PlatformFact): boolean {
  const value: unknown = platform[fact];
  if (typeof value === "boolean") return value;
  return typeof value === "string" && value !== "" && value !== "none";
}

const labelOf = (platform: ActivityPlatformFacts) => (typeof platform?.label === "string" ? platform.label.trim() : "");

// The chat systems that declare the fact, in the server's order.
export function platformsWith(platforms: readonly ActivityPlatformFacts[], fact: PlatformFact): ActivityPlatformFacts[] {
  return platforms.filter(platform => declares(platform, fact) && labelOf(platform) !== "");
}

// "Slack", "Slack and Google Chat", or "" when no chat system of the person declares the fact.
export function labelsWith(platforms: readonly ActivityPlatformFacts[], fact: PlatformFact): string {
  return joinList(platformsWith(platforms, fact).map(labelOf));
}

// Every chat system of the person, by label.
export function allLabels(platforms: readonly ActivityPlatformFacts[]): string {
  return joinList(platforms.map(labelOf));
}

// The declared label of one chat system, or the neutral "chat" when the person has no such account.
export function labelFor(platforms: readonly ActivityPlatformFacts[], id: string): string {
  return labelOf(platforms.find(platform => platform.id === id) ?? ({} as ActivityPlatformFacts)) || "chat";
}

// The same helpers bound to one person's facts (`platformCopy(boot.platforms).labelsWith(…)`).
export function platformCopy(platforms: readonly ActivityPlatformFacts[]) {
  const facts = Array.isArray(platforms) ? [...platforms] : [];
  return {
    labelsWith: (fact: PlatformFact) => labelsWith(facts, fact),
    any: (fact: PlatformFact) => platformsWith(facts, fact).length > 0,
    all: (fact: PlatformFact) => facts.length > 0 && facts.every(platform => declares(platform, fact)),
    allLabels: () => allLabels(facts),
    labelFor: (id: string) => labelFor(facts, id),
  };
}
