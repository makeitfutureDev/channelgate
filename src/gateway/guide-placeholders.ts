// The placeholders a page of the chat operating manual (the `gateway-usage` skill) may hold, which
// src/gateway/guide.js fills in for each conversation's chat system when it writes the folder copy.
// A conversation's folder only ever holds the FILLED-IN text, so an admin's new page built from
// that copy loses them: the saved page then names one chat system on every chat system. Saving such
// a page is never refused or rewritten (the manual's rule for admin-saved pages); the admin is told
// on the approval card and in the answer which placeholder the shipped page has and the new text
// does not.

/** Every placeholder guide.js substitutes, in the order a warning names them. */
export const GUIDE_PLACEHOLDERS = ["{{PLATFORM}}", "{{PLATFORM_ID}}", "{{CONTAINER_ACCESS}}", "{{RENAMED_TOOLS}}"] as const;

/** The placeholders `text` holds. */
export function guidePlaceholdersIn(text: string): string[] {
  const body = String(text ?? "");
  return GUIDE_PLACEHOLDERS.filter((token) => body.includes(token));
}

/** The placeholders the shipped page holds that `content` does not. No shipped page: none. */
export function lostGuidePlaceholders(shipped: string | null | undefined, content: string): string[] {
  if (typeof shipped !== "string") return [];
  const kept = new Set(guidePlaceholdersIn(content));
  return guidePlaceholdersIn(shipped).filter((token) => !kept.has(token));
}

const list = (tokens: readonly string[]) => {
  const quoted = tokens.map((token) => `\`${token}\``);
  return quoted.length < 2 ? quoted.join("") : `${quoted.slice(0, -1).join(", ")} and ${quoted[quoted.length - 1]}`;
};

/** The warning for a save that lost placeholders ("" when none was lost). */
export function lostPlaceholderWarning(lost: readonly string[], file: string): string {
  if (!lost.length) return "";
  const one = lost.length === 1;
  return `⚠️ The new text of \`${file}\` has lost ${list(lost)}, which the shipped page uses: the gateway fills ${one ? "it" : "them"} in ` +
    `for each chat system, so without ${one ? "it" : "them"} the saved page reads the same on every chat system. ` +
    `The page text from gateway_guide action \`get\` file:"${file}" keeps ${one ? "it" : "them"}.`;
}
