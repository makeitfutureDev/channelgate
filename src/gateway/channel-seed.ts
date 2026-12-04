// The stub a gateway-owned channel folder's OWN CLAUDE.md section starts with, and the one case the
// gateway may rewrite that section: while it is still byte-for-byte the seed the gateway itself
// wrote for the name it had stored. The seed names the channel, so after a chat-side rename an
// untouched seed would keep telling both engines the old name (QA CH-09). Anything a person or an
// agent changed — the heading alone included — is theirs and is returned unchanged.

const SEED_SUFFIX = " — channel instructions";

// Seed content for a channel whose own section is empty — explains the contract to whoever
// opens the file (and to the agent).
export function channelSeed(name: string): string {
  return `# ${name || "Channel"}${SEED_SUFFIX}

(Standing rules and context for this channel go below. They persist across all sessions and are
never overwritten by the gateway — edit them in the admin UI, by hand, or ask the agent to add a
rule.)`;
}

// `own` is the trimmed channel section; `seededName` is the name the gateway seeded it with (the
// stored name before a rename). Only when `own` is exactly channelSeed(seededName) is it replaced
// by the seed for `currentName`. A seed for any OTHER name is a person's heading edit and is kept.
export function refreshUntouchedSeed(own: string, seededName: string, currentName: string): string {
  return own === channelSeed(seededName) ? channelSeed(currentName) : own;
}
