// The subscription meters in the Activity header: one compact meter per subscription account,
// grouped by harness, from the shared Subscriptions view's own pure parts (../../views/
// subscriptions.ts: readSubscriptionList, subscriptionSummary, REFRESH_MS; its signature is
// fixed and this module only consumes it). Every value is text or an attribute, never markup.
//
//   const meters = mountQuickMeters({ api, list: "/api/subscriptions" });
//   header.insertBefore(meters.list, menu); header.insertBefore(meters.notice, menu);
//   meters.end(); meters.unmount();
//
// - The strip shows each subscription by name while the whole header fits on one row; when it does
//   not (the strip would push the navigation to a second row, or wraps itself) it switches to
//   compact, one ring per subscription under its harness. Measured after each change and resize,
//   not a fixed breakpoint, because the room depends on the names.
// - One tooltip for the strip: hover or keyboard focus shows a meter's details, a tap shows them on
//   touch screens; positioned below the meter and kept inside the window (through CSS custom
//   properties: no inline style is written).
// - It refreshes every 10 minutes while the tab is visible, at once when it is shown again, and says
//   when usage could not be read; end() stops it for good and empties it.
import type { SubscriptionList } from "../../contracts/subscriptions.ts";
import type { Api } from "../../kit/api.ts";
import { h } from "../../kit/dom.ts";
import { patch } from "../../kit/patch.ts";
import { isSubscription, readSubscriptionList, REFRESH_MS, subscriptionSummary } from "../../views/subscriptions.ts";

export interface QuickMetersOptions {
  api: Api;
  // The API path of the subscription list.
  list: string;
}

export interface QuickMeters {
  // The strip and its status line; the caller places both in the header.
  readonly list: HTMLElement;
  readonly notice: HTMLElement;
  refresh(): Promise<void>;
  // Stop for good: the session ended.
  end(): void;
  unmount(): void;
}

const UNAVAILABLE = "Subscription usage is temporarily unavailable.";
const STALE = "Couldn’t refresh. Showing previous usage; limits may have changed.";
const NONE = "No subscription accounts connected.";

export function mountQuickMeters(options: QuickMetersOptions): QuickMeters {
  const { api } = options;
  const list = h("div", { class: "subscription-quick-list", attrs: { id: "subscription-quick", hidden: true }, aria: { label: "Subscription usage" } });
  const notice = h("div", { attrs: { id: "subscriptions-notice", role: "status" }, aria: { live: "polite" } });
  const tip = h("div", { class: "usage-tip", attrs: { role: "tooltip", hidden: true } });
  document.body.append(tip);
  const left = new AbortController();
  let data: SubscriptionList | null = null, ended = false, pending: AbortController | null = null, generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined, frame = 0, tipFor: HTMLElement | null = null;

  // -------------------------------------------------------------------------------------------
  // The tooltip.

  function hideTip(): void { tip.hidden = true; tipFor = null; }
  function showTip(meter: HTMLElement | null): void {
    if (!meter?.dataset.tip) return;
    tipFor = meter;
    tip.textContent = meter.dataset.tip;
    tip.hidden = false;
    const box = meter.getBoundingClientRect(), own = tip.getBoundingClientRect();
    const width = globalThis.innerWidth || document.documentElement.clientWidth;
    tip.style.setProperty("--tip-left", `${Math.round(Math.max(8, Math.min(box.left + box.width / 2 - own.width / 2, width - own.width - 8)))}px`);
    tip.style.setProperty("--tip-top", `${Math.round(box.bottom + 8)}px`);
  }
  const meterOf = (event: Event) => (event.target as Element | null)?.closest?.<HTMLElement>(".subscription-quick") ?? null;
  const listeners: [EventTarget, string, (event: Event) => void][] = [
    [list, "pointerover", event => { if ((event as PointerEvent).pointerType !== "touch") { const meter = meterOf(event); if (meter && meter !== tipFor) showTip(meter); } }],
    [list, "pointerout", event => { if ((event as PointerEvent).pointerType !== "touch" && tipFor && !tipFor.contains((event as PointerEvent).relatedTarget as Node | null)) hideTip(); }],
    [list, "focusin", event => showTip(meterOf(event))],
    [list, "focusout", hideTip],
    [list, "click", event => showTip(meterOf(event))],
    [document, "click", event => { if (tipFor && !list.contains(event.target as Node | null)) hideTip(); }],
    [document, "keydown", event => { if ((event as KeyboardEvent).key === "Escape") hideTip(); }],
    [globalThis, "resize", () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; hideTip(); fit(); });
    }],
    [document, "visibilitychange", () => {
      if (document.hidden) { generation++; pending?.abort(); clearTimeout(timer); }
      else void load();
    }],
  ];
  for (const [target, type, listener] of listeners) target.addEventListener(type, listener);

  // -------------------------------------------------------------------------------------------
  // The strip.

  // Full while the header holds one row and the strip one line; compact otherwise.
  function fit(): void {
    const header = list.parentElement;
    if (list.hidden || !header) return;
    list.dataset.fit = "full";
    // The page menu is display:contents on wide screens, so its nav and theme switch are the
    // header's flex items: measure them, not the box-less wrapper.
    const items = Array.from(header.children).flatMap(node => (node.classList.contains("page-menu") ? Array.from(node.children) : [node]));
    const shown = items.filter(node => node.getClientRects().length > 0);
    const anchor = shown[0]?.getBoundingClientRect();
    if (!anchor) return;
    const middle = (anchor.top + anchor.bottom) / 2;
    const oneRow = shown.every(node => { const box = node.getBoundingClientRect(); return box.top <= middle && box.bottom >= middle; });
    const meters = list.querySelectorAll(".subscription-quick");
    const oneLine = meters.length < 2 || Math.abs(meters[0].getBoundingClientRect().top - meters[meters.length - 1].getBoundingClientRect().top) < 2;
    if (!oneRow || !oneLine) list.dataset.fit = "compact";
  }

  function paint(): void {
    if (left.signal.aborted) return;
    hideTip();
    const rows = ended ? [] : (data?.subscriptions ?? []).filter(isSubscription);
    patch(list, subscriptionSummary(rows));
    list.hidden = rows.length === 0;
    fit();
  }

  function schedule(): void {
    clearTimeout(timer);
    if (ended || left.signal.aborted || document.hidden) return;
    timer = setTimeout(() => { void load(); }, REFRESH_MS);
  }

  async function load(): Promise<void> {
    if (ended || left.signal.aborted || document.hidden) return;
    const turn = ++generation;
    clearTimeout(timer);
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    const fresh = () => turn === generation && !ended && !left.signal.aborted;
    try {
      const answer = readSubscriptionList(await api.get(options.list, { signal: AbortSignal.any([controller.signal, left.signal]) }));
      if (!fresh()) return;
      data = answer;
      notice.textContent = data.subscriptions.some(isSubscription) ? "" : NONE;
      paint();
    } catch (error) {
      if (!fresh() || (error as Error)?.name === "AbortError") return;
      notice.textContent = data ? STALE : UNAVAILABLE;
    } finally {
      if (pending === controller) pending = null;
      if (fresh()) schedule();
    }
  }

  void document.fonts?.ready?.then(() => fit());
  void load();

  return {
    list, notice,
    refresh: load,
    end() {
      if (ended) return;
      ended = true;
      generation++;
      pending?.abort();
      clearTimeout(timer);
      data = null;
      notice.textContent = "";
      paint();
    },
    unmount() {
      if (left.signal.aborted) return;
      left.abort();
      clearTimeout(timer);
      if (frame) cancelAnimationFrame(frame);
      for (const [target, type, listener] of listeners) target.removeEventListener(type, listener);
      list.remove();
      notice.remove();
      tip.remove();
    },
  };
}
