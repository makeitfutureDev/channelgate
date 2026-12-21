// Pure inbound-message normalization and command recognition. Keeping these rules independent of
// Bolt and run lifecycle makes the gateway's first security boundary directly testable.
import { SLACK_PIPELINE_COMMAND_NAMES } from "../gateway/command-names.ts";
import { isOwnSlackPost } from "../gateway/slack-own-posts.ts";

export const SLACK_MENTION_RE = /<@([A-Z0-9]+)(?:\|[^>]+)?>/g;
const STOP_WORDS = new Set(["stop", "cancel", "abort", "halt", "stop it", "please stop", "stop please", "nevermind", "never mind"]);
const PENDING_WORDS = new Set(["pending"]);
// The typed commands Slack's pipeline executes itself (src/slack/message-pipeline.js); `engine` and
// `files` are retired names kept so their text answers with a pointer instead of reaching the
// model as a prompt. The commands of the registry (gateway/commands.ts) are never typed out here:
// they come from the one list the registry is checked against when it loads.
const SLACK_OWN_COMMANDS = ["fork", "engine", "sudo", "pending", "files"];
const SLASH_COMMANDS = new Set([...SLACK_PIPELINE_COMMAND_NAMES, ...SLACK_OWN_COMMANDS]);

function normalizedControlText(text, punctuation = /[!.…]+$/) {
  return (text || "").trim().toLowerCase().replace(punctuation, "").replace(/\s+/g, " ");
}

export function isStopCommand(text) {
  const value = normalizedControlText(text);
  return STOP_WORDS.has(value) || /^(?:please )?(?:stop|cancel|abort|halt) (?:the |this |my )?(?:[a-z0-9_-]+ )?loop(?: now| please)?$/.test(value);
}

export function isPendingCommand(text) {
  return PENDING_WORDS.has(normalizedControlText(text, /[!.…?]+$/));
}

export function parseSlashCommand(text) {
  const value = (text || "").trim();
  if (!value.startsWith("/")) return null;
  const parts = value.slice(1).split(/\s+/);
  const cmd = parts[0].toLowerCase();
  if (!SLASH_COMMANDS.has(cmd)) return null;
  return { cmd, arg: parts.slice(1).join(" ").trim() };
}

// What follows a command's name exactly as typed, trimmed: runs of spaces and line breaks are
// kept (the registry's own rule, gateway/commands.ts parseCommandText). The registry's commands
// read this, as they do on every other chat system — a folder whose name holds two spaces, a list
// of one entry per line. `arg` above stays the collapsed text Slack's own commands always read.
export function typedCommandArg(text) {
  const match = /^\/\S+(?:\s+([\s\S]*))?$/.exec((text || "").trim());
  return match ? (match[1] || "").trim() : "";
}

// Unlike generic controls, sudo carries a free-form prompt whose whitespace is significant.
// Reserve off/status for controls; `on` may optionally precede the prompt.
export function parseSudoCommand(text) {
  const match = /^\/sudo(?:\s+([\s\S]*))?$/i.exec((text || "").trim());
  if (!match) return null;
  const rest = (match[1] || "").trim();
  const control = /^(on|off|status)(?:\s+([\s\S]*))?$/i.exec(rest);
  if (!control) return { action: "on", task: rest };
  const action = control[1].toLowerCase();
  const task = (control[2] || "").trim();
  return { action, task, ...(action !== "on" && task ? { invalid: true } : {}) };
}

export function parseNextCommand(text) {
  const match = /^\/next\b[\s:,.;–—-]*([\s\S]*)$/i.exec((text || "").trim());
  return match ? { task: match[1].trim() } : null;
}

export function mentionsBot(text, botUserId) {
  if (!text) return false;
  for (const match of text.matchAll(SLACK_MENTION_RE)) if (match[1] === botUserId) return true;
  return false;
}

export function stripMentions(text, botUserId) {
  return (text ?? "").replace(SLACK_MENTION_RE, (full, id) => (id === botUserId ? "" : full)).trim();
}

// Slack's own system account. It writes notices into the bot's Slackbot conversation ("You have
// been removed from #…") under either id; it is never a person, the conversation is read-only for
// the bot, and a refusal posted there fails.
const SLACK_SYSTEM_AUTHORS = new Set(["USLACKBOT", "USLACK"]);

export function isIgnorable(event, botUserId, trustedApps = []) {
  // Our own posts never start a turn — including a request posted under a person's name, which
  // Slack delivers with our bot id and no `user` (and which a trusted-apps entry must not admit).
  if (isOwnSlackPost(event, botUserId)) return true;
  if (SLACK_SYSTEM_AUTHORS.has(event.user)) return true;
  const trusted =
    (event.bot_id && trustedApps.includes(event.bot_id)) ||
    (event.app_id && trustedApps.includes(event.app_id));
  if (event.bot_id && !trusted) return true;
  return ![undefined, "file_share", "thread_broadcast", "bot_message"].includes(event.subtype);
}
