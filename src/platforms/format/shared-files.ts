// The files a replayed chat message carries, named the same way on every chat system: a thread's
// earlier messages replayed into a fresh session (Slack's thread context, the Teams and Google
// Chat hydration, a delegated request's excerpt) and a conversation read on a person's behalf.
//
// A message that has text AND files ("here is the budget" + budget.xlsx) used to reach the agent
// as the sentence alone, inside a block that tells it it has the thread's context, so it answered
// that no file was shared instead of looking. Every message with files now names them, whether or
// not it has text.
//
// Only a file's NAME (or title) is ever read here: never a URL, a download link, an id or a token
// the chat system hands out beside it. Names are untrusted text: one line, brackets removed (the
// note is bracketed), each cut to SHARED_FILE_NAME_MAX characters, at most SHARED_FILE_NAMES_MAX
// named and the rest counted. The caller neutralizes the whole replayed line's sentinels
// (./sentinels.ts) as it does for the text beside it.

export const SHARED_FILE_NAMES_MAX = 5;
export const SHARED_FILE_NAME_MAX = 120;

/**
 * What a replay block says about files: their contents are not in it, and how to get one. The
 * names are the tools of src/mcp/tools/conversation-history.js.
 */
export const SHARED_FILES_HINT =
  "A message's files are named as [file: name]; their contents are NOT in this block — before saying anything " +
  "about a file, call conversation_history to see its id and conversation_download_file to fetch it.";

const oneLine = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();

/** One file's display name: a string, or an object's `name` / `title` (never a URL field). */
export function sharedFileName(file: unknown): string {
  const raw = typeof file === "string" ? file
    : file && typeof file === "object" ? (file as { name?: unknown; title?: unknown }).name || (file as { title?: unknown }).title : "";
  const name = oneLine(raw).replace(/[[\]]/g, "");
  return name.length > SHARED_FILE_NAME_MAX ? `${name.slice(0, SHARED_FILE_NAME_MAX)}…` : name;
}

/** "[file: a.xlsx] [file: b.pdf] [and 2 more files]", or "" for no files. */
export function sharedFilesNote(files: unknown): string {
  const list = Array.isArray(files) ? files.filter((file) => file !== null && file !== undefined) : [];
  if (!list.length) return "";
  const shown = list.slice(0, SHARED_FILE_NAMES_MAX).map((file) => `[file: ${sharedFileName(file) || "unnamed"}]`);
  const rest = list.length - shown.length;
  if (rest > 0) shown.push(`[and ${rest} more file${rest === 1 ? "" : "s"}]`);
  return shown.join(" ");
}

/** The file names of a message, for a reader that hands names on (each name bounded as above). */
export function sharedFileNames(files: unknown): string[] {
  const list = Array.isArray(files) ? files.filter((file) => file !== null && file !== undefined) : [];
  return list.slice(0, 100).map((file) => sharedFileName(file) || "unnamed");
}
