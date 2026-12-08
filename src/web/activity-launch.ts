// What an Activity session is bound to, and the one in-app destination a sign-in link may carry.
//
// A dashboard session belongs to ONE account of ONE chat system. The binding is stored where the
// workspace id always was (a session's and a grant's `teamId`, a passkey account's `team_id`): the
// workspace id itself for the default chat system, whose rows predate the other systems and stay
// valid unchanged, and "@<chat system>" for every other one. A binding that names no chat system
// this build ships resolves to none, so its session is refused.
//
// The destination is the voice-call overlay bound to a conversation (and optionally one of its
// threads), or one automation's tab on the Automations page (the ⏰ Automation button an
// automation's post carries, gateway/dashboard-launch.ts). Every id is validated through the chat
// system it belongs to (src/platforms/ids.js and its conversation surface), never by a pattern of
// one system's ids, and the path is rebuilt from the parsed ids before it is accepted, so a link
// can never redirect anywhere else.
import { parseConversationId } from "../platforms/ids.js";
import { DEFAULT_PLATFORM, isPlatformId } from "../platforms/registry.js";
import { conversationSurface, hasConversationSurface } from "../platforms/conversation-surface.ts";

const MAX_ID_CHARS = 400;
const BINDING_PREFIX = "@";

/** The binding of an account on `platform`; "" when the default system's workspace is unknown. */
export function accountBinding(platform: string, workspaceId: unknown = ""): string {
  if (!(isPlatformId as (id: string) => boolean)(platform)) return "";
  return platform === DEFAULT_PLATFORM ? String(workspaceId || "") : `${BINDING_PREFIX}${platform}`;
}

/** The chat system a stored binding names, or "" when it names none. */
export function bindingPlatform(binding: unknown): string {
  const value = typeof binding === "string" ? binding : "";
  if (!value) return "";
  if (!value.startsWith(BINDING_PREFIX)) return DEFAULT_PLATFORM;
  const platform = value.slice(BINDING_PREFIX.length);
  return (isPlatformId as (id: string) => boolean)(platform) && platform !== DEFAULT_PLATFORM ? platform : "";
}

export type CallTarget = { channelId: string; threadTs: string };

/**
 * A call's conversation and thread as a browser may name them, or null when malformed. A call may
 * start unbound (both empty); a thread needs its conversation. The conversation must belong to a
 * chat system that has a conversation surface, and a thread must be one that system's surface
 * recognizes for that conversation.
 */
export function callTarget(channel: unknown, thread: unknown = ""): CallTarget | null {
  const channelId = typeof channel === "string" ? channel : "", threadTs = typeof thread === "string" ? thread : "";
  if (!channelId) return threadTs ? null : { channelId: "", threadTs: "" };
  if (channelId.length > MAX_ID_CHARS || threadTs.length > MAX_ID_CHARS || /[\u0000- \u007f]/.test(channelId + threadTs)) return null;
  const parsed = (parseConversationId as (id: string) => { platform: string; id: string })(channelId);
  if (!parsed.id || !hasConversationSurface(parsed.platform)) return null;
  // An id without a chat system's prefix is the default system's, whose ids have one fixed shape.
  if (parsed.id === channelId && !/^[A-Z0-9_]{1,32}$/.test(channelId)) return null;
  if (threadTs) {
    let known: { channelId: string; threadKey: string } | null = null;
    try { known = conversationSurface(parsed.platform).parseId(`${channelId}:${threadTs}`); } catch { known = null; }
    if (!known || known.channelId !== channelId || known.threadKey !== threadTs) return null;
  }
  return { channelId, threadTs };
}

/** `?call=<conversation>[&thread=<thread>]` for a valid bound target, else "". */
export function activityCallPath(channelId: unknown, threadTs: unknown = ""): string {
  const target = callTarget(channelId, threadTs);
  if (!target?.channelId) return "";
  return `?call=${encodeURIComponent(target.channelId)}${target.threadTs ? `&thread=${encodeURIComponent(target.threadTs)}` : ""}`;
}

// The Automations page's own hash (ui/views/automation-board.ts): `#automation=<conversation>/<id>`
// with the tab to open. A schedule id is the store's short id (config/schedules.js).
export const AUTOMATION_TABS = Object.freeze(["overview", "runs", "settings"] as const);
export type AutomationTab = typeof AUTOMATION_TABS[number];
const AUTOMATION_PREFIX = "/automations#automation=";
const SCHEDULE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** `/automations#automation=<conversation>%2F<id>&tab=<tab>` for an automation of a valid conversation, else "". */
export function activityAutomationPath(channelId: unknown, scheduleId: unknown, tab: unknown = "settings"): string {
  const id = typeof scheduleId === "string" ? scheduleId : "";
  if (!SCHEDULE_ID.test(id) || !(AUTOMATION_TABS as readonly string[]).includes(String(tab))) return "";
  const target = callTarget(channelId);
  if (!target?.channelId) return "";
  return `${AUTOMATION_PREFIX}${encodeURIComponent(`${target.channelId}/${id}`)}&tab=${tab}`;
}

// An automation destination is valid when activityAutomationPath() rebuilds it byte for byte from its parts.
function validAutomationNext(next: string): boolean {
  const match = /^\/automations#automation=([^&#]+)&tab=([a-z]+)$/.exec(next);
  if (!match) return false;
  let key = "";
  try { key = decodeURIComponent(match[1]); } catch { return false; }
  const slash = key.lastIndexOf("/");
  if (slash <= 0) return false;
  return activityAutomationPath(key.slice(0, slash), key.slice(slash + 1), match[2]) === next;
}

// The person's own application connections (Settings → Connections): one fixed page, no parameter.
export const ACTIVITY_CONNECTIONS_PATH = "/settings/connections";

/** True only for the connections page, or a destination activityCallPath() or activityAutomationPath() itself would produce right now. */
export function validActivityNext(next: unknown): boolean {
  if (typeof next !== "string" || next.length > 4 * MAX_ID_CHARS) return false;
  if (next === ACTIVITY_CONNECTIONS_PATH) return true;
  if (next.startsWith(AUTOMATION_PREFIX)) return validAutomationNext(next);
  if (!next.startsWith("?call=")) return false;
  let params: URLSearchParams;
  try { params = new URLSearchParams(next.slice(1)); } catch { return false; }
  if ([...params.keys()].some((key) => key !== "call" && key !== "thread") || params.getAll("call").length !== 1 || params.getAll("thread").length > 1) return false;
  return activityCallPath(params.get("call"), params.get("thread") || "") === next;
}
