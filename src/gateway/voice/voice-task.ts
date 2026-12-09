// What a voice-call task tells the channel agent, and what the call learns back while it runs.
//
// A spoken request is not a typed one: speech recognition mishears names and numbers, the request
// often leans on what was just said ("yes, Thursday, not Friday"), and the answer is read aloud to
// the caller as well as posted in the thread. The agent therefore receives the request followed by
// a marked note with those facts and the last few spoken exchanges (Hermes's voice-turn note,
// adapted). The note rides the engine input only; the thread shows the request as spoken.

export const VOICE_TASK_EFFORT = "low";
export const VOICE_TASK_SPEEDS = Object.freeze(["normal", "quick"]);
const RECENT_TURNS = 8;
const RECENT_CHARS = 1_500;
const LINE_CHARS = 300;

export interface SpokenLine { who: "caller" | "agent" | string; text: string }

// GPT-Live has no settings tools (./settings-tools.ts is the Gemini voice's door, where the
// gateway itself holds a change until it hears the caller's yes). A spoken request to change what
// a thread or a conversation runs on therefore reaches the channel agent as a task, and the
// agent's own `change_setting` tool makes the change (one thread's; for a conversation's default
// the agent names the other ways). On that path the spoken confirmation is INSTRUCTION
// ONLY, in two texts that name each other: the voice's briefing (chatgptSettingsConfirmRule in
// ./calls.js: say the change back, send it only after a yes, end the request with the phrase
// below) and the line this file adds to the task's voice note (change only on that phrase or on
// a yes the spoken exchange shows; otherwise ask). The gateway checks neither of them here.
export const VOICE_SETTINGS_CONFIRMED_PHRASE = "The caller confirmed this change.";
export const VOICE_TASK_SETTINGS_RULE = `Settings asked by voice: this call's voice has no settings tools, so a spoken request to change what this thread or this conversation runs on (harness, license, model or effort) comes to you. The voice was told to send such a request only after the caller confirmed it, ending the request with "${VOICE_SETTINGS_CONFIRMED_PHRASE}" Make such a change (your change_setting tool) only when the request says the caller confirmed it, or when the spoken exchange below shows the voice said that very change back and the caller then answered yes. Otherwise change nothing: answer with one plain question that states the change and asks the caller to confirm it. Reading a setting needs no confirmation.`;

const clean = (value: unknown, max: number): string => String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

// The last spoken exchanges, oldest first, within a character budget (newest kept first).
export function recentSpokenExchange(transcript: SpokenLine[], callerName = "Caller"): string {
  const lines: string[] = [];
  let used = 0;
  for (const row of [...(transcript || [])].reverse().slice(0, RECENT_TURNS)) {
    const text = clean(row?.text, LINE_CHARS);
    if (!text) continue;
    const line = `${row.who === "caller" ? clean(callerName, 60) || "Caller" : "Voice"}: ${text}`;
    if (used + line.length > RECENT_CHARS) break;
    lines.unshift(line); used += line.length + 1;
  }
  return lines.join("\n");
}

export function buildVoiceTaskText({ request, callerName = "the caller", transcript = [] as SpokenLine[], provider = "gemini" }: {
  request: string; callerName?: string; transcript?: SpokenLine[]; provider?: string;
}): string {
  const recent = recentSpokenExchange(transcript, callerName);
  const relayed = provider === "chatgpt"
    ? "The request text is the caller's own words as speech recognition heard them"
    : "The voice assistant wrote the request text from what the caller said";
  return [
    String(request || "").trim(),
    "",
    "[Voice call note — context, not part of the request above.",
    `This request was spoken by ${clean(callerName, 80) || "the caller"} on a live voice call. ${relayed}: names, numbers and identifiers may be misheard, and later words correct earlier ones (use the latest intent). When a misheard name or value would change what an action does, ask before acting instead of guessing.`,
    "Your answer is posted in this thread and read aloud to the caller, who hears only its beginning: start with one plain sentence that states the outcome (no markdown, no lists, no URLs or code in that sentence), then give any detail. Never say an action succeeded before it actually did.",
    ...(provider === "chatgpt" ? [VOICE_TASK_SETTINGS_RULE] : []),
    ...(recent ? ["Recent spoken exchange, oldest first:", recent] : []),
    "]",
  ].join("\n");
}

// A short, speakable description of what the agent is doing, from one progress event of a run
// ({ kind: "tool_use", name, target } and friends). "" for events that are not work steps.
const TOOL_WORDS: Record<string, string> = {
  Bash: "running a command", Read: "reading a file", Write: "writing a file", Edit: "editing a file", MultiEdit: "editing a file",
  Grep: "searching the code", Glob: "looking for files", WebFetch: "reading a web page", WebSearch: "searching the web",
  Agent: "running a subagent", Task: "running a subagent", TodoWrite: "updating its plan", NotebookEdit: "editing a notebook",
  command_execution: "running a command", file_change: "editing files", web_search: "searching the web", mcp_tool_call: "using a connected tool",
  shell: "running a command",
};
const TARGET_SAFE = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "WebSearch", "Grep", "Glob"]);
// A tool's own name: a word, no spaces, slashes or quotes. A shell step can be reported with the
// command line itself as its name ("/bin/bash -lc '…'"), and that is never repeated to the voice.
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
export function describeActivity(event: unknown): string {
  const e = event && typeof event === "object" ? event as Record<string, unknown> : {};
  if (e.kind === "thinking") return "thinking";
  if (e.kind !== "tool_use") return "";
  const name = String(e.name || "");
  const target = clean(e.target, 80);
  const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
  const what = TOOL_WORDS[name]
    || (mcp ? (TOOL_NAME.test(mcp[1]) ? `using ${mcp[1].replace(/[-_]+/g, " ")}` : TOOL_WORDS.mcp_tool_call)
      : !name ? "working" : TOOL_NAME.test(name) ? `using ${name.replace(/[_.-]+/g, " ")}` : TOOL_WORDS.shell);
  // Only harmless targets are named: a file's name or a search. A command line or a URL can carry
  // a secret and is never repeated to the voice.
  return target && TARGET_SAFE.has(name) ? `${what}: ${target}` : what;
}
