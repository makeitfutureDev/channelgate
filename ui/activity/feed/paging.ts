// More of the feed. The server sends a window (the newest rows of each feed group, plus every
// working, waiting and pinned thread) and the true totals: "Load more" under the table widens the
// window of the group the current filter reads (POST /api/threads/more) and shows its answer.
// "Load older threads" in the footer asks the server to look further back for threads the person
// started (POST /api/history), then refreshes; the server says whether more history is left, and
// a person whose chat systems keep no history beyond the gateway's own index gets none.
import type { FeedSnapshot } from "../../contracts/feed.ts";
import { type Child, h } from "../../kit/dom.ts";
import { feedGroupOf } from "./filters.ts";
import type { FeedController, FeedPart } from "./table.ts";

// The history part of POST /api/history's answer.
interface HistoryAnswer { history?: { scanned?: number; moreHistory?: unknown; unavailable?: unknown } }

export function pagingPart(): FeedPart {
  let feed: FeedController | null = null;
  let loadingMore = false, loadingHistory = false, moreHistory = true;
  const render = () => feed?.update({});

  async function loadMore(): Promise<void> {
    if (!feed || loadingMore) return;
    const current = feed, state = current.state();
    if (state.ended || !state.loaded) return;
    loadingMore = true;
    current.update({ actionMessage: "" });
    try {
      const data = await current.call(() => current.api.post<FeedSnapshot>("/api/threads/more", { group: feedGroupOf(state.filter) }));
      current.invalidate(); // The wider window wins over a snapshot requested before it.
      if (!current.accept(data) && !current.state().ended) throw new TypeError("The answer is not a feed");
    } catch {
      if (!current.state().ended) current.update({ actionMessage: "Older conversations couldn’t be loaded. Please try again." });
    } finally {
      loadingMore = false;
      render();
    }
  }

  async function loadHistory(): Promise<void> {
    if (!feed || loadingHistory || !moreHistory) return;
    const current = feed, state = current.state();
    if (state.ended || !state.loaded) return;
    loadingHistory = true;
    current.update({ actionMessage: "" });
    try {
      const data = await current.call(() => current.api.post<HistoryAnswer>("/api/history", {}));
      if (current.state().ended) return;
      const history = data?.history;
      if (typeof history?.moreHistory !== "boolean") throw new TypeError("The answer has no history");
      moreHistory = history.moreHistory;
      current.update({ actionMessage: history.unavailable === true ? "Some older threads couldn’t be loaded. Please try again later."
        : moreHistory ? "Older threads loaded. More history is available." : "All available tracked history has been loaded." });
      // The live feed may have moved on while the history was read: refresh rather than apply it.
      current.invalidate();
      await current.refresh();
    } catch {
      if (!current.state().ended) current.update({ actionMessage: "Older threads couldn’t be loaded. Please try again." });
    } finally {
      loadingHistory = false;
      render();
    }
  }

  function belowTable(): Child {
    if (!feed) return null;
    const state = feed.state();
    return h("div", { class: "load-more-row" },
      h("button", { class: "load-more", attrs: { id: "load-more", type: "button", hidden: !state.loaded || !state.more[feedGroupOf(state.filter)], disabled: loadingMore },
        aria: { busy: loadingMore }, dataset: { action: "load-more" } }, loadingMore ? "Loading…" : "Load more"));
  }

  function footer(): Child {
    if (!feed) return null;
    const state = feed.state();
    return h("button", { class: "link-button", attrs: { id: "load-history", type: "button", disabled: Boolean(state.ended) || !state.loaded || loadingHistory || !moreHistory },
      aria: { busy: loadingHistory }, dataset: { action: "load-history" } },
    loadingHistory ? "Loading older threads…" : moreHistory ? "Load older threads" : "History loaded");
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
