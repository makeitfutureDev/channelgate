// Generated from ui/activity/feed/pins.ts by npm run build:ui.
import { h } from "../../kit/dom.js";
import { conversationName, ownLink, rowKey } from "./rows.js";
// A row's Pin toggle (shown with the row's other controls by ./completion.ts). Action: `row-pin`.
export function pinToggle(row, { disabled }) {
    const title = row.title || "Untitled conversation", pinned = Boolean(row.pinned);
    return h("button", {
        class: "toggle", attrs: { type: "button", disabled, title: pinned ? "Unpin conversation" : "Pin conversation" },
        aria: { label: `${pinned ? "Unpin" : "Pin"}: ${title}`, pressed: pinned },
        dataset: { key: "pin", action: "row-pin", row: rowKey(row), operation: "pin", state: pinned ? "unpin" : "pin" },
    }, pinned ? "Unpin" : "Pin");
}
// A conversation's Pin toggle. Action: `channel-pin` (data-channel, data-pinned: what it is now).
function channelPinToggle(channelId, name, pinned, disabled) {
    return h("button", {
        class: "toggle channel-pin", attrs: { type: "button", disabled, title: pinned ? "Unpin channel" : "Pin channel and its visible conversations" },
        aria: { label: `${pinned ? "Unpin channel" : "Pin channel"}: ${name || "Conversation"}`, pressed: pinned },
        dataset: { action: "channel-pin", channel: channelId, pinned: String(pinned), state: pinned ? "unpin" : "pin" },
    }, pinned ? "Unpin channel" : "Pin channel");
}
export function pinsPart(changes) {
    let feed = null;
    const pendingChannels = new Set();
    const ended = () => !feed || Boolean(feed.state().ended);
    async function pinChannel(channelId, pinned) {
        if (!feed || ended() || !channelId || pendingChannels.has(channelId))
            return;
        const current = feed;
        pendingChannels.add(channelId);
        current.update({ actionMessage: "" });
        try {
            await current.call(() => current.api.post("/api/channel-pin", { channelId, pinned }));
            current.invalidate(); // A snapshot requested before this write must not undo it.
            await current.refresh();
        }
        catch {
            if (!current.state().ended)
                current.update({ actionMessage: "That channel pin couldn’t be saved. Please try again." });
        }
        finally {
            pendingChannels.delete(channelId);
            current.update({});
        }
    }
    // The pin beside a row's conversation name.
    function channel(row) {
        if (!feed)
            return null;
        return channelPinToggle(row.channelId, row.channelName, Boolean(row.channelPinned), ended() || pendingChannels.has(row.channelId));
    }
    // The pinned conversations, above the pinned threads. A conversation whose threads already show
    // as a card in the Pinned section has no card of its own here; an empty one, or one under Group
    // by Status, keeps this compact card.
    function pinned() {
        if (!feed)
            return null;
        const state = feed.state(), arranged = feed.arranged();
        if (state.ended || state.filter === "hidden" || state.filter === "done")
            return null;
        const query = state.query.trim().toLocaleLowerCase();
        const channels = state.pinnedChannels
            .filter(entry => !query || entry.channelName.toLocaleLowerCase().includes(query) || arranged.pinned.some(({ row }) => row.channelId === entry.channelId))
            .sort((a, b) => a.channelName.localeCompare(b.channelName) || a.channelId.localeCompare(b.channelId));
        if (!channels.length)
            return null;
        const prefix = feed.api.url("/open-channel/");
        const cards = channels.map((entry) => {
            const open = state.rows.filter(row => row.channelId === entry.channelId && !row.hidden && !(row.status === "done" && row.dismissed)).length;
            const asCard = arranged.grouping === "channel" && open > 0 && arranged.pinned.some(({ row }) => row.channelId === entry.channelId);
            // Whether its chat system also has an app comes with its rows.
            const app = state.rows.some(row => row.channelId === entry.channelId && row.canOpenInBrowser);
            return h("div", { class: "pinned-channel", attrs: { hidden: asCard }, dataset: { key: entry.channelId, channelId: entry.channelId } }, conversationName(entry, ownLink(entry.channelHref, [prefix]), app), h("span", { class: "pinned-channel-count" }, open ? `${open} visible` : "No visible conversations"), channelPinToggle(entry.channelId, entry.channelName, true, pendingChannels.has(entry.channelId)));
        });
        return h("div", { class: "pinned-channels", attrs: { id: "pinned-channels", hidden: cards.every(card => card.hidden) } }, cards);
    }
    return {
        slots: { channel, pinned },
        actions: {
            "row-pin": (current, action) => { void changes.change(current, action.data.row ?? "", "pin"); },
            "channel-pin": (_current, action) => { void pinChannel(action.data.channel ?? "", action.data.pinned !== "true"); },
        },
        attach(current) {
            feed = current;
            return () => { feed = null; };
        },
    };
}
