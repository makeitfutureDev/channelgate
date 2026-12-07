// Generated from ui/activity/feed/paging.ts by npm run build:ui.
import { h } from "../../kit/dom.js";
import { feedGroupOf } from "./filters.js";
export function pagingPart() {
    let feed = null;
    let loadingMore = false, loadingHistory = false, moreHistory = true;
    const render = () => feed?.update({});
    async function loadMore() {
        if (!feed || loadingMore)
            return;
        const current = feed, state = current.state();
        if (state.ended || !state.loaded)
            return;
        loadingMore = true;
        current.update({ actionMessage: "" });
        try {
            const data = await current.call(() => current.api.post("/api/threads/more", { group: feedGroupOf(state.filter) }));
            current.invalidate(); // The wider window wins over a snapshot requested before it.
            if (!current.accept(data) && !current.state().ended)
                throw new TypeError("The answer is not a feed");
        }
        catch {
            if (!current.state().ended)
                current.update({ actionMessage: "Older conversations couldn’t be loaded. Please try again." });
        }
        finally {
            loadingMore = false;
            render();
        }
    }
    async function loadHistory() {
        if (!feed || loadingHistory || !moreHistory)
            return;
        const current = feed, state = current.state();
        if (state.ended || !state.loaded)
            return;
        loadingHistory = true;
        current.update({ actionMessage: "" });
        try {
            const data = await current.call(() => current.api.post("/api/history", {}));
            if (current.state().ended)
                return;
            const history = data?.history;
            if (typeof history?.moreHistory !== "boolean")
                throw new TypeError("The answer has no history");
            moreHistory = history.moreHistory;
            current.update({ actionMessage: history.unavailable === true ? "Some older threads couldn’t be loaded. Please try again later."
                    : moreHistory ? "Older threads loaded. More history is available." : "All available tracked history has been loaded." });
            // The live feed may have moved on while the history was read: refresh rather than apply it.
            current.invalidate();
            await current.refresh();
        }
        catch {
            if (!current.state().ended)
                current.update({ actionMessage: "Older threads couldn’t be loaded. Please try again." });
        }
        finally {
            loadingHistory = false;
            render();
        }
    }
    function belowTable() {
        if (!feed)
            return null;
        const state = feed.state();
        return h("div", { class: "load-more-row" }, h("button", { class: "load-more", attrs: { id: "load-more", type: "button", hidden: !state.loaded || !state.more[feedGroupOf(state.filter)], disabled: loadingMore },
            aria: { busy: loadingMore }, dataset: { action: "load-more" } }, loadingMore ? "Loading…" : "Load more"));
    }
    function footer() {
        if (!feed)
            return null;
        const state = feed.state();
        return h("button", { class: "link-button", attrs: { id: "load-history", type: "button", disabled: Boolean(state.ended) || !state.loaded || loadingHistory || !moreHistory },
            aria: { busy: loadingHistory }, dataset: { action: "load-history" } }, loadingHistory ? "Loading older threads…" : moreHistory ? "Load older threads" : "History loaded");
    }
    return {
        slots: { belowTable, footer },
        // Not awaited: the buttons say what is loading and are disabled meanwhile.
        actions: {
            "load-more": () => { void loadMore(); },
            "load-history": () => { void loadHistory(); },
        },
        attach(current) {
            feed = current;
            return () => { feed = null; };
        },
    };
}
