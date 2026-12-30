// The ONE list of control commands: typed commands the gateway answers at once, so a transport
// routes them past a session's work queue instead of leaving them waiting behind the very turn
// they ask about or stop. Every pattern a transport or a session lookup tests a message against
// is derived from this list; none is typed out by hand anywhere else. Kept dependency-free so a
// transport can route a control without loading the core.
//
// `args` is what may follow the name for the text to count as that control:
//   "any"      anything (`/model sonnet`), or nothing;
//   "none"     nothing (`/home sweet home` is a sentence, not the command);
//   a list     nothing, or exactly one of these words (`/loop stop`; `/loop 5m <task>` is a
//              request for the harness's own loop and runs as an ordinary turn).
// `session` marks a control that acts on ONE session's work: where every top-level message opens
// a new thread, such a control follows the message it quotes to the session it is about.
export type ControlCommandSpec = { readonly name: string; readonly args: "any" | "none" | readonly string[]; readonly session?: true };

export const CONTROL_COMMANDS: readonly ControlCommandSpec[] = Object.freeze([
  { name: "help", args: "any" },
  { name: "status", args: "any", session: true },
  { name: "clear", args: "any", session: true },
  { name: "stop", args: "any", session: true },
  { name: "cancel", args: "any", session: true },
  { name: "model", args: "any" },
  { name: "license", args: "any" },
  { name: "effort", args: "any" },
  { name: "harnesses", args: "any" },
  // `/resume` prints this session's terminal command, or adopts a local session into it.
  { name: "resume", args: "any", session: true },
  { name: "menu", args: "any", session: true },
  // `/delete` removes this session's messages (admins); what follows the name is ignored.
  { name: "delete", args: "any", session: true },
  // The settings definitions' own commands (gateway/settings/setting-commands.ts).
  { name: "mode", args: "any" },
  { name: "auto", args: "any" },
  { name: "clean-mode", args: "any" },
  { name: "lean", args: "any" },
  { name: "network", args: "any" },
  { name: "workdir", args: "any" },
  { name: "folders", args: "any" },
  { name: "drive", args: "any" },
  { name: "agent-description", args: "any" },
  { name: "agent-examples", args: "any" },
  { name: "agent-hidden", args: "any" },
  { name: "vpn", args: "any" },
  { name: "settings", args: "any" },
  { name: "files", args: "any" },
  { name: "secrets", args: "any" },
  { name: "sendfile", args: "any" },
  { name: "jobs", args: "any" },
  { name: "tasks", args: "any", session: true },
  { name: "context", args: "any", session: true },
  { name: "loop", args: ["status", "stop"], session: true },
  // `/btw <question>` answers a side question from a fork of this session while its work runs
  // (gateway/side-question.ts): it must never wait behind that work.
  { name: "btw", args: "any", session: true },
  { name: "goal", args: ["status", "stop", "clear"], session: true },
  { name: "persistent", args: ["on", "off", "status"], session: true },
  { name: "doctor", args: ["skills", "context"], session: true },
  { name: "memory", args: "none", session: true },
  { name: "usage", args: "none", session: true },
  { name: "mcp", args: "none", session: true },
  { name: "skills", args: "none", session: true },
  { name: "rewind", args: "any", session: true },
  { name: "home", args: "none" },
  { name: "pending", args: "none" },
  { name: "dashboard", args: "none" },
  { name: "call", args: "none" },
  // The typed twin of an automation post's ⏰ Automation button: bare in that post's thread, or
  // with the automation's id the post lists (gateway/chat-home.ts).
  { name: "automation", args: "any" },
  { name: "my", args: "any" },
]);

export const CONTROL_COMMAND_NAMES: readonly string[] = Object.freeze(CONTROL_COMMANDS.map((command) => command.name));

// Every name the command registry (commands.ts) answers on Slack's message pipeline. Slack tells
// a typed command from a prompt by its name before the core is loaded
// (src/slack/message-normalize.js), so the names are listed here, dependency-free; the registry
// refuses to load when this list and its own declarations differ, so a command it serves on
// Slack can never again be missing from Slack's names and reach the model as a prompt.
export const SLACK_PIPELINE_COMMAND_NAMES: readonly string[] = Object.freeze(["help", "tasks", "context", "compact", "loop", "btw", "goal", "persistent", "doctor", "memory", "usage", "mcp", "skills", "rewind", "plan", "learn", "clear", "model", "license", "effort", "harnesses", "resume", "menu", "delete", "mode", "auto", "clean-mode", "lean", "network",
  "workdir", "folders", "drive", "agent-description", "agent-examples", "agent-hidden", "vpn"]);

function alternative({ name, args }: ControlCommandSpec): string {
  if (args === "any") return `${name}(?:\\s|$)`;
  if (args === "none") return `${name}\\s*$`;
  return `${name}(?:\\s+(?:${args.join("|")}))?\\s*$`;
}

/** The pattern that recognizes any of `specs` at the start of a message's text, in any letter case. */
export function commandPattern(specs: readonly ControlCommandSpec[]): RegExp {
  return new RegExp(`^\\/(?:${specs.map(alternative).join("|")})`, "i");
}

/** The pattern for some of the control commands, picked by name from the one list. */
export function controlCommandPattern(names: readonly string[]): RegExp {
  return commandPattern(names.map((name) => {
    const spec = CONTROL_COMMANDS.find((command) => command.name === name);
    if (!spec) throw new Error(`Unknown control command: ${name}`);
    return spec;
  }));
}

/** Any control command. */
export const CONTROL_COMMAND = commandPattern(CONTROL_COMMANDS);
/** The controls that act on one session's work. */
export const SESSION_SCOPED_CONTROL_COMMAND = commandPattern(CONTROL_COMMANDS.filter((command) => command.session));
