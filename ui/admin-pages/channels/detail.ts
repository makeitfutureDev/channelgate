// The open conversation's pane beside the Conversations list (#channel-detail): the empty state, or
// a channel's, a direct message's or a template's editor. A port of openDetail and the static pane
// of the legacy admin shell. The pane tracks whether its editor holds unsaved edits; the shell's
// selection asks (dirty()) before it opens another conversation.
import type { Api } from "../../kit/api.ts";
import { h } from "../../kit/dom.ts";
import { renderChannelEditor } from "./channel-editor.ts";
import type { SkillTemplate } from "./detail-model.ts";
import { renderDmEditor } from "./dm-editor.ts";
import { confirmWith, type ConversationEditorsHost, DEFAULT_EDITOR_COPY, dirtyState, type EditorContext, fillSkillTemplateSelect } from "./editor.ts";
import type { ChannelRow, DmRow, DmTemplates } from "./model.ts";
import { renderTemplateEditor } from "./template-editor.ts";

export interface ConversationDetail {
  readonly element: HTMLElement;
  // Paint the editor of `key` ("ch:<id>", "dm:<id>", "tpl:<id>"), or the empty state.
  show(key: string | null): void;
  dirty(): boolean;
  // Skills → Templates answered a new list: repaint the template pickers without firing a change.
  templatesLoaded(templates: readonly SkillTemplate[]): void;
}

export interface DetailOptions {
  api: Api;
  host: ConversationEditorsHost;
  channels: () => ChannelRow[];
  dms: () => DmRow[];
  dmTemplates: () => DmTemplates;
  open: (key: string) => void;
  channelName: (row: ChannelRow) => string;
  rowsChanged: EditorContext["rowsChanged"];
}

const emptyState = () => h("p", { class: "empty-detail" },
  "Select a conversation on the left to edit its settings.", h("br"),
  h("span", { class: "hint" }, "New channels appear once the bot has seen a message in them, and start ", h("strong", null, "fail-closed"), ". DMs appear after the person messages the bot."));

export function conversationDetail(options: DetailOptions): ConversationDetail {
  const { api, host } = options;
  const element = h("div", { class: "detail-pane", attrs: { id: "channel-detail" } }, emptyState());
  let templates: readonly SkillTemplate[] | null = null;
  let shown: string | null = null;
  const context: EditorContext = {
    api, host,
    copy: { ...DEFAULT_EDITOR_COPY, ...host.copy, manageHelp: { ...DEFAULT_EDITOR_COPY.manageHelp, ...host.copy?.manageHelp } },
    confirm: confirmWith(host),
    open: options.open,
    isDm: channelId => options.dms().some(dm => dm.channelId === channelId),
    channelRow: channelId => options.channels().find(row => row.channelId === channelId),
    channelName: row => options.channelName(row as ChannelRow),
    skillTemplates: () => templates ?? host.skillTemplates?.() ?? [],
    setSkillTemplates: next => { templates = next; },
    rowsChanged: options.rowsChanged,
    dirty: dirtyState(element),
  };

  function show(key: string | null): void {
    shown = key;
    context.dirty.clean();
    const rerender = () => { if (shown === key) show(key); };
    if (key?.startsWith("tpl:")) {
      const card = renderTemplateEditor(context, key.slice(4), rerender);
      if (card) { element.replaceChildren(card); return; }
    } else if (key?.startsWith("ch:")) {
      const channel = options.channels().find(row => row.channelId === key.slice(3));
      if (channel) {
        const editor = renderChannelEditor(context, channel, rerender);
        element.replaceChildren(editor.card);
        editor.attached();
        return;
      }
    } else if (key?.startsWith("dm:")) {
      const dm = options.dms().find(row => row.channelId === key.slice(3));
      if (dm) { element.replaceChildren(renderDmEditor(context, dm, options.dmTemplates, rerender)); return; }
    }
    // A key that names nothing leaves the pane as it is unless nothing is open.
    if (!key) element.replaceChildren(emptyState());
  }

  return {
    element,
    show,
    dirty: () => context.dirty.value,
    templatesLoaded(next) {
      templates = next;
      for (const select of element.querySelectorAll<HTMLSelectElement>(".cfg-skill-template, .ch-skill-template:not(:disabled)")) {
        fillSkillTemplateSelect(select, next, select.value, select.closest(".field")?.querySelector(".cfg-skill-template-state, .ch-skill-template-state") ?? null);
      }
    },
  };
}
