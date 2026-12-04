// The stub a gateway-owned channel folder's OWN CLAUDE.md section starts with, and the one case the
// gateway may rewrite that section: while it is still exactly a gateway seed. The seed names the
// channel, so after a chat-side rename an untouched seed would keep telling both engines the old
// name (QA CH-09). Anything a person or an agent changed — even one character — is theirs and is
// returned unchanged.

const SEED_SUFFIX = " — channel instructions";

// Seed content for a channel whose own section is empty — explains the contract to whoever
// opens the file (and to the agent).
export function channelSeed(name: string): string {
  return `# ${name || "Channel"}${SEED_SUFFIX}

(Standing rules and context for this channel go below. They persist across all sessions and are
never overwritten by the gateway — edit them in the admin UI, by hand, or ask the agent to add a
rule.)`;
}

// `own` is the trimmed channel section. If it is byte-equal to channelSeed(<some name>), return
// the seed for `currentName`; otherwise return `own` untouched.
export function refreshUntouchedSeed(own: string, currentName: string): string {
  const firstLine = own.split("\n", 1)[0] ?? "";
  if (!firstLine.startsWith("# ") || !firstLine.endsWith(SEED_SUFFIX)) return own;
  const seededName = firstLine.slice(2, -SEED_SUFFIX.length);
  if (own !== channelSeed(seededName)) return own;
  return channelSeed(currentName);
}
