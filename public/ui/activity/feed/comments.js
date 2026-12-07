// Generated from ui/activity/feed/comments.ts by npm run build:ui.
import { h } from "../../kit/dom.js";
import { rowKey } from "./rows.js";
// What the server keeps of a comment: one line, spaces collapsed.
export const commentText = (value) => String(value).replace(/\s+/g, " ").trim();
const isCommentField = (node) => node instanceof HTMLElement && node.localName === "input" && node.classList.contains("comment-input");
export function commentsPart(options) {
    let feed = null;
    // Row key → the text being saved / the newest edit waiting for it / the text that failed to save.
    const saving = new Map(), queued = new Map(), failed = new Map();
    const ended = () => !feed || Boolean(feed.state().ended);
    // The row's comment field when it has the focus.
    function focused(key) {
        const active = document.activeElement;
        return isCommentField(active) && active.dataset.row === key && feed?.root.contains(active) ? active : null;
    }
    function comment(row) {
        if (!feed)
            return null;
        const key = rowKey(row), title = row.title || "Untitled conversation";
        // What the person is typing wins over everything; then what is waiting, saving or failed.
        const value = focused(key)?.value ?? queued.get(key) ?? saving.get(key) ?? failed.get(key) ?? row.comment;
        return h("input", {
            class: "comment-input",
            attrs: { type: "text", placeholder: "Add a comment", maxlength: options.max, autocomplete: "off", value, title: row.comment || "Add a private comment", disabled: ended() },
            aria: { label: `Comment on: ${title}` },
            dataset: { action: "comment-save", event: "change", row: key, state: saving.has(key) ? "saving" : failed.has(key) ? "error" : null },
        });
    }
    async function save(key, value) {
        if (!feed || ended())
            return;
        const current = feed;
        const row = current.state().rows.find(item => rowKey(item) === key);
        if (!row)
            return;
        const text = commentText(value);
        if (saving.has(key)) {
            if (text === saving.get(key))
                queued.delete(key);
            else
                queued.set(key, text);
            return;
        }
        const hadError = failed.delete(key);
        if (text === row.comment) {
            if (hadError)
                current.update({ actionMessage: "" });
            return;
        }
        saving.set(key, text);
        current.update({ actionMessage: "" });
        try {
            const answer = await current.call(() => current.api.post("/api/comment", { channelId: row.channelId, threadTs: row.threadTs, comment: text }));
            if (current.state().ended)
                return;
            const saved = typeof answer?.comment === "string" ? answer.comment : text;
            current.invalidate(); // A snapshot requested before this save must not bring back the old comment.
            current.update(state => ({ rows: state.rows.map(item => (rowKey(item) === key ? { ...item, comment: saved } : item)) }));
        }
        catch {
            if (!current.state().ended) {
                failed.set(key, queued.get(key) ?? focused(key)?.value ?? text);
                current.update({ actionMessage: "That comment couldn’t be saved. Edit it to try again." });
            }
        }
        finally {
            saving.delete(key);
            const next = queued.get(key);
            queued.delete(key);
            current.update({});
            if (next !== undefined && !current.state().ended)
                void save(key, next);
        }
    }
    return {
        slots: { comment },
        // Not awaited: the field stays editable while its comment saves.
        actions: { "comment-save": (_current, action) => { void save(action.data.row ?? "", action.value); } },
        attach(current) {
            feed = current;
            // Enter saves (by leaving the field); Escape puts back the saved comment.
            const keydown = (event) => {
                const field = event.target;
                if (!isCommentField(field))
                    return;
                const key = event.key;
                if (key === "Enter") {
                    event.preventDefault();
                    field.blur();
                }
                else if (key === "Escape") {
                    const row = current.state().rows.find(item => rowKey(item) === field.dataset.row);
                    field.value = row?.comment ?? "";
                    if (field.dataset.row)
                        failed.delete(field.dataset.row);
                    field.blur();
                    current.update({});
                }
            };
            current.root.addEventListener("keydown", keydown);
            return () => { current.root.removeEventListener("keydown", keydown); feed = null; };
        },
    };
}
