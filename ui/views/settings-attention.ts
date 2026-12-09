// The red badges of Activity → Settings: what needs the person in their own settings and in the
// conversations they may set up (GET <session>/api/settings/attention, ui/contracts/attention.ts;
// kept a minute on the server). The top navigation's Settings item shows the total; the Settings
// page draws the same counts on its scope switch, its conversation picker and its menu.
//
// The count is asked once when the chrome mounts, then every five minutes while the page is visible
// and whenever it becomes visible again; the Settings page asks again after it read connections or
// skills itself (`refreshSettingsAttention`), so a reconnect clears the badge as soon as the page
// shows it. Every answer is handed to the window's `cg-settings-attention` event, and the last one
// is kept (`latestSettingsAttention`). Hidden at zero, "99+" above 99. A failed read leaves it as it
// was: the badge is a hint, the sections show the truth.
import type { Api } from "../kit/api.ts";
import { h } from "../kit/dom.ts";
import type { ConversationAttention, SettingsAttention } from "../contracts/attention.ts";

export type { ConversationAttention, SettingsAttention };
export const SETTINGS_ATTENTION_EVENT = "cg-settings-attention";
const REFRESH_EVENT = "cg-settings-attention-refresh";
const REFRESH_MS = 5 * 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const whole = (value: unknown) => Math.max(0, Math.floor(Number(value) || 0));

export const NO_ATTENTION: SettingsAttention = Object.freeze({ you: Object.freeze({ connections: 0, skills: 0 }), channels: Object.freeze([]) as unknown as ConversationAttention[], total: 0 });

/** The answer, keeping only well-formed counts; anything else counts nothing. */
export function readSettingsAttention(value: unknown): SettingsAttention {
  if (!isRecord(value)) return NO_ATTENTION;
  const you = isRecord(value.you) ? { connections: whole(value.you.connections), skills: whole(value.you.skills) } : { connections: 0, skills: 0 };
  const channels = (Array.isArray(value.channels) ? value.channels : []).filter(isRecord)
    .filter(item => typeof item.channelId === "string" && item.channelId)
    .map(item => ({ channelId: String(item.channelId), connections: whole(item.connections), skills: whole(item.skills) }));
  return { you, channels, total: you.connections + you.skills + channels.reduce((sum, item) => sum + item.connections + item.skills, 0) };
}

/** The spoken words for a count: "1 needs attention", "3 need attention". */
export const attentionLabel = (count: number) => (count === 1 ? "1 needs attention" : `${count} need attention`);

/** Show `value` on `badge`: the count, hidden at zero, "99+" above 99, with a spoken label. */
export function paintSettingsAttention(badge: HTMLElement, value: unknown): number {
  const count = whole(value);
  badge.hidden = count === 0;
  badge.textContent = count === 0 ? "" : count > 99 ? "99+" : String(count);
  badge.setAttribute("aria-label", attentionLabel(count));
  badge.title = attentionLabel(count);
  return count;
}

/** A red count for a menu entry, a tab or a list row; null at zero. */
export function attentionBadge(count: number): HTMLElement | null {
  const shown = whole(count);
  if (!shown) return null;
  const label = attentionLabel(shown);
  return h("span", { class: "settings-attention", attrs: { title: label, role: "img" }, aria: { label } }, shown > 99 ? "99+" : String(shown));
}

/** One conversation's counts (none: zero). */
export function conversationAttention(attention: SettingsAttention, channelId: string): ConversationAttention {
  return attention.channels.find(item => item.channelId === channelId) ?? { channelId, connections: 0, skills: 0 };
}

/** What needs attention in a scope: your own settings, or every conversation's. */
export function scopeAttention(attention: SettingsAttention, scope: "you" | "channel"): number {
  return scope === "you" ? attention.you.connections + attention.you.skills
    : attention.channels.reduce((sum, item) => sum + item.connections + item.skills, 0);
}

let latest: SettingsAttention = NO_ATTENTION;
/** The last answer the chrome read (no answer yet: nothing needs attention). */
export const latestSettingsAttention = (): SettingsAttention => latest;

/** Ask for the counts again now (the Settings page calls it after its own reads). */
export function refreshSettingsAttention() {
  try { globalThis.dispatchEvent(new CustomEvent(REFRESH_EVENT)); } catch { /* no window to tell */ }
}

export interface MountedSettingsAttention { refresh(): Promise<void>; stop(): void }

export function mountSettingsAttention(badge: HTMLElement, { api, path }: { api: Api; path: string }): MountedSettingsAttention {
  let stopped = false, asking: Promise<void> | null = null, again = false;
  paintSettingsAttention(badge, latest.total);
  const ask = async () => {
    try {
      const answer = readSettingsAttention(await api.get<unknown>(path));
      if (stopped) return;
      latest = answer;
      paintSettingsAttention(badge, answer.total);
      globalThis.dispatchEvent(new CustomEvent(SETTINGS_ATTENTION_EVENT, { detail: answer }));
    } catch { /* the badge is a hint */ }
  };
  // One read at a time; a request while one runs asks once more after it.
  const refresh = async () => {
    if (stopped || document.visibilityState === "hidden") return;
    if (asking) { again = true; return asking; }
    asking = ask().finally(() => { asking = null; if (again) { again = false; void refresh(); } });
    return asking;
  };
  const onRefresh = () => void refresh();
  const onVisible = () => { if (document.visibilityState !== "hidden") void refresh(); };
  globalThis.addEventListener(REFRESH_EVENT, onRefresh);
  document.addEventListener("visibilitychange", onVisible);
  const timer = setInterval(() => void refresh(), REFRESH_MS);
  void refresh();
  return {
    refresh,
    stop() {
      stopped = true;
      clearInterval(timer);
      globalThis.removeEventListener(REFRESH_EVENT, onRefresh);
      document.removeEventListener("visibilitychange", onVisible);
    },
  };
}
