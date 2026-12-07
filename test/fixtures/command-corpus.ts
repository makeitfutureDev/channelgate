// The typed commands the shared ingest (Microsoft Teams, Google Chat) answers, as scenarios the
// text-identity test replays: who types what, in which session state. The expected answers
// (command-text-identity.json) were recorded from the implementation the command registry
// replaced, so a reply that changes by one byte fails. The rows of the two "busy" scenarios were
// recorded again when a change stopped being refused while the session works.
export type CommandScenario = {
  id: string;
  meta: Record<string, unknown>;
  texts: string[];
  admin?: boolean;
  user?: string;
  /** Requests accepted for the session that have not entered its lane. */
  pending?: { count: number; authors: string[] };
  /** A loop armed in the session by 29:creator. */
  loop?: boolean;
};

const EVERYTHING = [
  "/help", "/HELP", "/help me please", "/help\nsecond line",
  "/model", "/model claude", "/model sonnet", "/Model  Sonnet", "/model default", "/model codex", "/model claude sonnet", "/model claude default",
  "/model no-such-model", "/model one two three", "/model claude one two",
  "/license", "/license any", "/license default", "/license no-such-license", "/License ANY",
  "/effort", "/effort high", "/Effort HIGH", "/effort default", "/effort no-such-effort",
  "/harnesses", "/harnesses all", "/harnesses harness:claude", "/harnesses nope",
  "/compact", "/Compact", "/compact  ", "/compact keep the plan",
  "/tasks", "/TASKS now", "/loop", "/loop status", "/LOOP Stop", "/loop stop", "/loop stop", "/loop 5m check the deploy", "/loop stop now",
  "/helps", "/models", "/tasksx", "/looping", "help", "please /help",
];

export const COMMAND_CORPUS: CommandScenario[] = [
  { id: "claude-member", meta: { engine: "claude" }, texts: EVERYTHING },
  { id: "claude-admin", meta: { engine: "claude" }, admin: true, texts: EVERYTHING },
  { id: "codex-member", meta: { engine: "codex" }, texts: EVERYTHING },
  { id: "default-member", meta: {}, texts: EVERYTHING },
  { id: "pinned-model", meta: { engine: "claude", model: "sonnet", effort: "high" }, texts: EVERYTHING },
  { id: "busy", meta: { engine: "claude" }, pending: { count: 2, authors: ["29:creator", "29:other"] }, texts: EVERYTHING },
  { id: "busy-own", meta: { engine: "claude" }, pending: { count: 1, authors: ["29:creator"] }, texts: ["/tasks", "/effort high", "/model sonnet", "/license any", "/model", "/effort", "/license"] },
  { id: "looping", meta: { engine: "claude" }, loop: true, texts: ["/tasks", "/loop", "/loop status", "/loop stop", "/loop", "/tasks"] },
  { id: "looping-other", meta: { engine: "claude" }, loop: true, user: "29:other", texts: ["/tasks", "/loop", "/loop stop", "/loop stop"] },
];

/**
 * The next tick is a clock reading and the model catalogue changes with every model release:
 * everything else in a reply is compared byte for byte.
 */
export function normalizeReply(text: string): string {
  return String(text).replace(/next tick [^·]+ ·/g, "next tick <when> ·").replace(/Models: .*?\.( Licenses: \/license\.)?$/, (_all, licenses = "") => `Models: <models>.${licenses}`);
}
