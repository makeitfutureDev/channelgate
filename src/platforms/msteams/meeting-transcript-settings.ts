// Admin settings for Teams meeting transcript summaries (`teamsMeetingTranscripts`).
//
// Off by default and admin-only (it is a gateway setting, written only through the admin settings
// API). It names WHICH organizers' meetings are summarized (Entra object IDs: the Graph
// subscription is per organizer), an optional meeting-subject filter, WHERE the summary turn runs
// (the meeting's own chat, or one known Teams conversation) and the instruction the agent receives
// above the transcript. Nothing here can widen who a turn runs as: the organizer must still be a
// known, authorized gateway user in the destination at the time the transcript arrives.
//
// Pure module: config/settings.js imports it, so it must not import the database or the store.

export interface MeetingTranscriptSettings {
  enabled: boolean;
  // Entra (Azure AD) object IDs of the meeting organizers whose transcripts are summarized.
  organizers: string[];
  // "" = the meeting's own chat; otherwise one qualified Teams conversation id ("teams:19:…").
  destination: string;
  // Case-insensitive substring a meeting subject must contain ("" = every meeting).
  subjectFilter: string;
  // The admin's instruction to the agent. The transcript itself is always appended by the gateway.
  prompt: string;
  // Upper bound on transcript characters handed to the agent (the rest is cut and marked).
  maxChars: number;
}

export const MAX_ORGANIZERS = 50;
export const MAX_PROMPT_CHARS = 2_000;
export const MAX_SUBJECT_FILTER_CHARS = 200;
export const MIN_TRANSCRIPT_CHARS = 2_000;
export const MAX_TRANSCRIPT_CHARS = 200_000;
export const DEFAULT_TRANSCRIPT_CHARS = 60_000;
export const DEFAULT_MEETING_PROMPT = "Summarize this meeting for the people in this conversation: the decisions made, the action items with their owners and due dates when stated, and the open questions. Keep it short and use the participants' names as they appear in the transcript.";

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A qualified Teams conversation id as the channel store keys it. No `;messageid=` suffix: the
// destination is a conversation, and the summary opens its own thread there.
const DESTINATION = /^teams:19:[A-Za-z0-9._:@-]{1,400}$/;
// Control characters other than tab/newline never belong in an instruction or a filter.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export function defaultMeetingTranscriptSettings(): MeetingTranscriptSettings {
  return { enabled: false, organizers: [], destination: "", subjectFilter: "", prompt: DEFAULT_MEETING_PROMPT, maxChars: DEFAULT_TRANSCRIPT_CHARS };
}

const fail = (message: string): never => { throw new TypeError(message); };

// Strict: what the admin API accepts. Throws a TypeError naming the offending field.
export function normalizeMeetingTranscriptSettings(value: unknown): MeetingTranscriptSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("teamsMeetingTranscripts must be an object");
  const input = value as Record<string, unknown>;
  const out = defaultMeetingTranscriptSettings();
  if (Object.hasOwn(input, "enabled")) {
    if (typeof input.enabled !== "boolean") fail("teamsMeetingTranscripts.enabled must be a boolean");
    out.enabled = input.enabled as boolean;
  }
  if (Object.hasOwn(input, "organizers")) {
    const list = input.organizers;
    if (!Array.isArray(list) || list.length > MAX_ORGANIZERS) fail(`teamsMeetingTranscripts.organizers must be a list of at most ${MAX_ORGANIZERS} Entra object IDs`);
    const ids = (list as unknown[]).map(item => typeof item === "string" ? item.trim().toLowerCase() : "");
    if (ids.some(id => !GUID.test(id))) fail("each meeting organizer must be an Entra (Azure AD) object ID such as 00000000-0000-0000-0000-000000000000");
    out.organizers = [...new Set(ids)];
  }
  if (Object.hasOwn(input, "destination")) {
    const destination = typeof input.destination === "string" ? input.destination.trim() : fail("teamsMeetingTranscripts.destination must be text");
    if (destination && !DESTINATION.test(destination as string)) fail('the summary destination must be empty (the meeting chat) or a Teams conversation id such as "teams:19:…@thread.tacv2"');
    out.destination = destination as string;
  }
  if (Object.hasOwn(input, "subjectFilter")) {
    const filter = typeof input.subjectFilter === "string" ? input.subjectFilter.trim() : fail("teamsMeetingTranscripts.subjectFilter must be text");
    if ((filter as string).length > MAX_SUBJECT_FILTER_CHARS || CONTROL.test(filter as string) || /[\r\n]/.test(filter as string)) fail(`the meeting subject filter must be one line of at most ${MAX_SUBJECT_FILTER_CHARS} characters`);
    out.subjectFilter = filter as string;
  }
  if (Object.hasOwn(input, "prompt")) {
    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : fail("teamsMeetingTranscripts.prompt must be text");
    if ((prompt as string).length > MAX_PROMPT_CHARS || CONTROL.test(prompt as string)) fail(`the summary instruction must be at most ${MAX_PROMPT_CHARS} characters of plain text`);
    out.prompt = (prompt as string) || DEFAULT_MEETING_PROMPT;
  }
  if (Object.hasOwn(input, "maxChars")) {
    const max = input.maxChars;
    if (!Number.isSafeInteger(max) || (max as number) < MIN_TRANSCRIPT_CHARS || (max as number) > MAX_TRANSCRIPT_CHARS) fail(`the transcript size cap must be a whole number from ${MIN_TRANSCRIPT_CHARS} to ${MAX_TRANSCRIPT_CHARS} characters`);
    out.maxChars = max as number;
  }
  if (out.enabled && !out.organizers.length) fail("name at least one meeting organizer before turning meeting transcript summaries on");
  return out;
}

// Lenient: what the daemon reads from a stored (possibly hand-edited) settings file. Anything
// invalid resolves to the safe default — off — rather than half a configuration.
export function readMeetingTranscriptSettings(value: unknown): MeetingTranscriptSettings {
  if (value === undefined || value === null) return defaultMeetingTranscriptSettings();
  try { return normalizeMeetingTranscriptSettings(value); }
  catch { return defaultMeetingTranscriptSettings(); }
}
