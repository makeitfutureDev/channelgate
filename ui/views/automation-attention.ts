// The red badge on the "Automations" menu item: how many automations need attention, the board's
// own count for this viewer (GET <base>/attention: /api/automations/attention on Activity,
// /api/automation-board/attention in the admin console; cached a minute on the server). It is
// asked once when mounted, then every minute while the page is visible and whenever the page
// becomes visible again. The board, when open, reports its own fresh count through the window's
// `cg-automation-attention` event (ui/views/automation-board.ts), so the badge follows an
// acknowledgement at once. Hidden at zero, "99+" above 99. A failed read leaves it as it was: the
// badge is a hint, the board shows the truth.
import type { Api } from "../kit/api.ts";

export const AUTOMATION_ATTENTION_EVENT = "cg-automation-attention";
const REFRESH_MS = 60_000;

export interface MountedAttention {
  // The count shown now.
  readonly count: number;
  show(value: unknown): void;
  refresh(): Promise<void>;
  stop(): void;
}

/** Show `value` on `badge`: the count, hidden at zero, "99+" above 99, with a spoken label. */
export function paintAttention(badge: HTMLElement, value: unknown): number {
  const count = Math.max(0, Math.floor(Number(value) || 0));
  badge.hidden = count === 0;
  // Empty at zero: a hidden "0" would still be part of the menu item's text.
  badge.textContent = count === 0 ? "" : count > 99 ? "99+" : String(count);
  const label = count === 1 ? "1 automation needs attention" : `${count} automations need attention`;
  badge.setAttribute("aria-label", label);
  badge.title = label;
  return count;
}

export function mountAutomationAttention(badge: HTMLElement, { api, path }: { api: Api; path: string }): MountedAttention {
  let count = paintAttention(badge, 0), stopped = false;
  const show = (value: unknown) => { if (!stopped) count = paintAttention(badge, value); };
  const refresh = async () => {
    if (stopped || document.visibilityState === "hidden") return;
    try {
      const answer = await api.get<{ attention?: unknown }>(path);
      show(answer?.attention);
    } catch { /* the badge is a hint; the board itself shows the truth */ }
  };
  const onEvent = (event: Event) => show((event as CustomEvent).detail);
  const onVisible = () => { if (document.visibilityState !== "hidden") void refresh(); };
  globalThis.addEventListener(AUTOMATION_ATTENTION_EVENT, onEvent);
  document.addEventListener("visibilitychange", onVisible);
  const timer = setInterval(() => void refresh(), REFRESH_MS);
  void refresh();
  return {
    get count() { return count; },
    show,
    refresh,
    stop() {
      stopped = true;
      clearInterval(timer);
      globalThis.removeEventListener(AUTOMATION_ATTENTION_EVENT, onEvent);
      document.removeEventListener("visibilitychange", onVisible);
    },
  };
}

/** Tell the menu's badge the board's own fresh count (the board calls it after every load). */
export function reportAutomationAttention(count: unknown) {
  try { globalThis.dispatchEvent(new CustomEvent(AUTOMATION_ATTENTION_EVENT, { detail: Math.max(0, Math.floor(Number(count) || 0)) })); }
  catch { /* no window to tell */ }
}
