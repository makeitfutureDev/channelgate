// Generated from ui/admin-pages/channels/detail.ts by npm run build:ui.
import { h } from "../../kit/dom.js";
import { renderChannelEditor } from "./channel-editor.js";
import { renderDmEditor } from "./dm-editor.js";
import { confirmWith, DEFAULT_EDITOR_COPY, dirtyState, fillSkillTemplateSelect } from "./editor.js";
import { renderTemplateEditor } from "./template-editor.js";
const emptyState = () => h("p", { class: "empty-detail" }, "Select a conversation on the left to edit its settings.", h("br"), h("span", { class: "hint" }, "New channels appear once the bot has seen a message in them, and start ", h("strong", null, "fail-closed"), ". DMs appear after the person messages the bot."));
export function conversationDetail(options) {
    const { api, host } = options;
    const element = h("div", { class: "detail-pane", attrs: { id: "channel-detail" } }, emptyState());
    let templates = null;
    let shown = null;
    const context = {
        api, host,
        copy: { ...DEFAULT_EDITOR_COPY, ...host.copy, manageHelp: { ...DEFAULT_EDITOR_COPY.manageHelp, ...host.copy?.manageHelp } },
        confirm: confirmWith(host),
        open: options.open,
        isDm: channelId => options.dms().some(dm => dm.channelId === channelId),
        channelRow: channelId => options.channels().find(row => row.channelId === channelId),
        channelName: row => options.channelName(row),
        skillTemplates: () => templates ?? host.skillTemplates?.() ?? [],
        setSkillTemplates: next => { templates = next; },
        rowsChanged: options.rowsChanged,
        dirty: dirtyState(element),
    };
    function show(key) {
        shown = key;
        context.dirty.clean();
        const rerender = () => { if (shown === key)
            show(key); };
        if (key?.startsWith("tpl:")) {
            const card = renderTemplateEditor(context, key.slice(4), rerender);
            if (card) {
                element.replaceChildren(card);
                return;
            }
        }
        else if (key?.startsWith("ch:")) {
            const channel = options.channels().find(row => row.channelId === key.slice(3));
            if (channel) {
                const editor = renderChannelEditor(context, channel, rerender);
                element.replaceChildren(editor.card);
                editor.attached();
                return;
            }
        }
        else if (key?.startsWith("dm:")) {
            const dm = options.dms().find(row => row.channelId === key.slice(3));
            if (dm) {
                element.replaceChildren(renderDmEditor(context, dm, options.dmTemplates, rerender));
                return;
            }
        }
        // A key that names nothing leaves the pane as it is unless nothing is open.
        if (!key)
            element.replaceChildren(emptyState());
    }
    return {
        element,
        show,
        dirty: () => context.dirty.value,
        templatesLoaded(next) {
            templates = next;
            for (const select of element.querySelectorAll(".cfg-skill-template, .ch-skill-template:not(:disabled)")) {
                fillSkillTemplateSelect(select, next, select.value, select.closest(".field")?.querySelector(".cfg-skill-template-state, .ch-skill-template-state") ?? null);
            }
        },
    };
}
