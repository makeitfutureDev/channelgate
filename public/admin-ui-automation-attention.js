// Generated from ui/admin/admin-ui-automation-attention.ts by npm run build:admin.
// The admin console's twin of src/web/automation-attention-badge.ts: the red badge on the sidebar's
// "Automations" item, counting the automations that need attention across every conversation.
// The board, when open, reports its own fresh count through the `cg-automation-attention` event.
export function mountAutomationAttention(win = window, url = "/api/automation-board/attention") {
    const doc = win.document;
    const badge = doc.querySelector("[data-automation-attention]");
    if (!badge)
        return;
    const show = (value) => {
        const count = Math.max(0, Math.floor(Number(value) || 0));
        badge.hidden = count === 0;
        badge.textContent = count > 99 ? "99+" : String(count);
        const label = count === 1 ? "1 automation needs attention" : `${count} automations need attention`;
        badge.setAttribute("aria-label", label);
        badge.title = label;
    };
    const refresh = async () => {
        if (doc.visibilityState === "hidden")
            return;
        try {
            const res = await win.fetch(url, { cache: "no-store", credentials: "same-origin", headers: { "X-CG-Request": "1" } });
            if (res.ok)
                show((await res.json()).attention);
        }
        catch { /* the badge is a hint; the board itself shows the truth */ }
    };
    win.addEventListener("cg-automation-attention", (event) => show(event.detail));
    doc.addEventListener("visibilitychange", () => { if (doc.visibilityState !== "hidden")
        void refresh(); });
    win.setInterval(refresh, 60_000);
    void refresh();
}
