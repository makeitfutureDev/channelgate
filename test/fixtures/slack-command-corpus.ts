// The typed thread commands Slack's message pipeline answered before they moved into the command
// registry, as scenarios the text-identity test replays in a direct message. The expected posts
// (slack-command-text-identity.json) were recorded from that implementation. Texts that run a
// turn (`/compact` on Claude Code, `/loop 5m <task>`) are left out: nothing is posted for them here.
export type SlackCommandScenario = { id: string; user: string; admin?: boolean; engine?: string; texts: string[] };

// The first text provisions the conversation; the engine, when a scenario names one, is set after it.
const TEXTS = [
  "/context", "/help", "/HELP me", "/harnesses", "/harnesses all", "/harnesses nope", "/Harnesses  harness:claude",
  "/model", "/model sonnet", "/MODEL claude default", "/effort high", "/engine codex", "/files", "/pending",
];

export const SLACK_COMMAND_CORPUS: SlackCommandScenario[] = [
  { id: "slack-member", user: "U_IDENTITY_MEMBER", texts: TEXTS },
  { id: "slack-admin", user: "U_IDENTITY_ADMIN", admin: true, texts: TEXTS },
  { id: "slack-codex", user: "U_IDENTITY_CODEX", engine: "codex", texts: ["/context", "/compact", "/Compact", "/compact keep the plan", "/help"] },
];
