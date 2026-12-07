// The red badge on the "Automations" menu item of the server-rendered Activity pages (serialized
// into activity-page.js): how many automations need attention. The release pages and the admin
// console show the same badge through ui/views/automation-attention.ts. It asks `url` once on load and
// then every minute while the page is visible; the board, when open, reports its own fresh count
// through the `cg-automation-attention` event so the badge follows an acknowledgement at once.
export function automationAttentionBrowser(config: { attentionUrl?: string; attentionHeaders?: Record<string, string> }, browser: Window) {
  const doc = browser.document;
  if (typeof doc?.querySelector !== "function" || typeof browser.fetch !== "function") return;
  const badge = doc.querySelector<HTMLElement>("[data-automation-attention]");
  const url = config.attentionUrl;
  if (!badge || !url) return;
  const show = (value: unknown) => {
    const count = Math.max(0, Math.floor(Number(value) || 0));
    badge.hidden = count === 0;
    // Empty at zero: a hidden "0" would still be part of the menu item's text.
    badge.textContent = count === 0 ? "" : count > 99 ? "99+" : String(count);
    const label = count === 1 ? "1 automation needs attention" : count + " automations need attention";
    badge.setAttribute("aria-label", label);
    badge.title = label;
  };
  const refresh = async () => {
    if (doc.visibilityState === "hidden") return;
    try {
      const res = await browser.fetch(url, { cache: "no-store", credentials: "same-origin", headers: config.attentionHeaders || {} });
      if (res.ok) show((await res.json()).attention);
    } catch { /* the badge is a hint; the board itself shows the truth */ }
  };
  browser.addEventListener("cg-automation-attention", (event: Event) => show((event as CustomEvent).detail));
  doc.addEventListener("visibilitychange", () => { if (doc.visibilityState !== "hidden") void refresh(); });
  browser.setInterval(refresh, 60_000);
  void refresh();
}
