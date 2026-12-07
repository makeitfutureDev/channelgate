// Generated from ui/admin-pages/channels/template-editor.ts by npm run build:ui.
// One conversation template's editor (the new channel template and the two DM templates): a port
// of renderConversationTemplate in the legacy public/app.js. It reads GET /api/settings and the
// skill templates, edits the template with the shared config editor and saves only what changed
// (PUT /api/settings with the version it was painted from). Loading or saving a template never
// repaints Settings; a save tells the shell the settings version moved.
import { h } from "../../kit/dom.js";
import { buildConfigEditor } from "./config-editor.js";
import { CONVERSATION_TEMPLATES, readSkillTemplates, saveConversationTemplate, templateConfig } from "./detail-model.js";
import { errorText, savebar, SELF_SAVING_CONTROLS, trackEdits } from "./editor.js";
import { readDmTemplates } from "./model.js";
export function renderTemplateEditor(context, id, rerender) {
    const template = CONVERSATION_TEMPLATES.find(item => item.id === id);
    if (!template)
        return null;
    const { api } = context;
    const status = h("p", { class: "template-loading", attrs: { role: "status" } }, "Loading…");
    const card = h("div", { class: "card detail-card conversation-template" }, h("header", { class: "dhead" }, h("h2", null, template.title)), h("p", { class: "hint" }, template.description), status);
    context.dirty.clean();
    void (async () => {
        try {
            const [settings, catalog] = await Promise.all([api.get("/api/settings"), api.get("/api/skills/templates")]);
            if (!card.isConnected)
                return;
            context.setSkillTemplates(readSkillTemplates(catalog));
            let version = settings.settingsVersion;
            let stored = templateConfig(settings, id);
            const editor = buildConfigEditor(context, stored);
            let baseline = editor.getValues();
            const bar = savebar(context, "save-changes");
            status.replaceWith(editor.el, bar.element);
            let revision = 0;
            trackEdits(card, `.detail-savebar, .checks-filter, ${SELF_SAVING_CONTROLS}`, () => { revision++; bar.dirty(); });
            bar.save.addEventListener("click", async () => {
                const submitted = revision;
                bar.save.disabled = bar.discard.disabled = true;
                try {
                    const values = editor.getValues();
                    const result = await saveConversationTemplate({ api, id, stored, version, baseline, values });
                    context.host.settingsVersionMoved?.(result.previousVersion, result.settings.settingsVersion);
                    version = result.settings.settingsVersion;
                    stored = templateConfig(result.settings, id);
                    baseline = values;
                    const dmTemplates = result.settings.dmTemplates ? readDmTemplates(result.settings) : undefined;
                    if (dmTemplates)
                        context.host.templatesChanged?.(dmTemplates);
                    await context.rowsChanged(dmTemplates ? { dmTemplates } : {});
                    if (!card.isConnected || submitted !== revision)
                        return;
                    bar.saved("Saved", 1500);
                }
                catch (error) {
                    bar.failed(error);
                }
                finally {
                    bar.save.disabled = bar.discard.disabled = false;
                }
            });
            bar.discard.addEventListener("click", rerender);
        }
        catch (error) {
            if (!card.isConnected)
                return;
            status.textContent = `Couldn’t load this template. ${errorText(error)}`;
            const retry = h("button", { class: "ghost", attrs: { type: "button" } }, "Retry");
            retry.addEventListener("click", rerender);
            card.append(retry);
        }
    })();
    return card;
}
