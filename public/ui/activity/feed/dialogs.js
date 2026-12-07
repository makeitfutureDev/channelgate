// Generated from ui/activity/feed/dialogs.ts by npm run build:ui.
import { h } from "../../kit/dom.js";
import { joinList, plural } from "../../kit/format.js";
// What completing a thread leaves on the person's chat systems: "<A> threads get ✅ on their main
// messages; <B> completion is saved in Activity.", either half alone, or "" without chat systems.
export function completionMarkCopy(platforms) {
    const facts = Array.isArray(platforms) ? platforms : [];
    // Only a reaction mark puts ✅ on a message; any other (or no) mark keeps completion in Activity.
    const labels = (reaction) => joinList(facts.filter(platform => (platform?.completionMark === "reaction") === reaction).map(platform => String(platform?.label ?? "").trim()));
    const marked = labels(true), saved = labels(false);
    const parts = [marked && `${marked} threads get ✅ on their main messages`, saved && `${saved} completion is saved in Activity`].filter(Boolean);
    return parts.length ? `${parts.join("; ")}.` : "";
}
// Actions: `all-done-cancel`, `all-done-confirm`.
export function allDoneDialog({ platforms, completing, error, disabled }) {
    const description = ["This marks tracked agent threads you started done and removes them from your Active view across all channels, including threads outside the current filter, search, or page.",
        "Hidden threads and conversations started by someone else stay unchanged.", completionMarkCopy(platforms), "Running work continues."].filter(Boolean).join(" ");
    return h("dialog", { class: "order-dialog bulk-dialog", attrs: { id: "all-done-dialog" }, aria: { labelledby: "all-done-title", describedby: "all-done-description", busy: completing } }, h("h2", { attrs: { id: "all-done-title" } }, "Mark all threads you started done?"), h("p", { attrs: { id: "all-done-description" } }, description), h("p", { class: "order-error", attrs: { id: "all-done-error", role: "alert" } }, error), h("div", { class: "order-footer" }, h("button", { attrs: { id: "all-done-cancel", type: "button", disabled: completing }, dataset: { action: "all-done-cancel" } }, "Cancel"), h("button", { class: "order-save", attrs: { id: "all-done-confirm", type: "button", disabled }, dataset: { action: "all-done-confirm" } }, completing ? "Marking all done…" : "Mark All Done")));
}
const threads = (count) => plural(count, "thread");
// Actions: `channel-done-cancel`, `channel-done-confirm`.
export function channelDoneDialog({ target, closing, error, disabled }) {
    const name = target?.channelName ?? "", count = target?.count ?? null, counted = count !== null;
    const title = !target ? "" : !counted ? `Close all threads in ${name}?` : count ? `Close ${threads(count)} in ${name}?` : `Nothing to close in ${name}`;
    const description = !target ? "" : !counted ? "Counting the open threads you started in this conversation…"
        : count ? `This will close ${threads(count)} you started in ${name}: each is marked done and leaves your Active view, including threads outside the current filter, search, or page. Pinned and hidden threads and conversations started by someone else stay unchanged. Running work continues.`
            : `You have no open, unpinned threads you started in ${name}.`;
    return h("dialog", { class: "order-dialog bulk-dialog", attrs: { id: "channel-done-dialog" },
        aria: { labelledby: "channel-done-title", describedby: "channel-done-description", busy: closing || (Boolean(target) && !counted) } }, h("h2", { attrs: { id: "channel-done-title" } }, title), h("p", { attrs: { id: "channel-done-description" } }, description), h("p", { class: "order-error", attrs: { id: "channel-done-error", role: "alert" } }, error), h("div", { class: "order-footer" }, h("button", { attrs: { id: "channel-done-cancel", type: "button", disabled: closing }, dataset: { action: "channel-done-cancel" } }, "Cancel"), h("button", { class: "order-save", attrs: { id: "channel-done-confirm", type: "button", hidden: counted && !count, disabled: disabled || !counted || !count },
        dataset: { action: "channel-done-confirm" } }, closing ? "Closing…" : counted && count ? `Close ${threads(count)}` : "Close all")));
}
