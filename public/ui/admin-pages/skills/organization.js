// Generated from ui/admin-pages/skills/organization.ts by npm run build:ui.
import { h } from "../../kit/dom.js";
import { markClean, markDirty } from "../../kit/release.js";
// Two values of the settings document, compared as the Settings page compares them: objects and
// arrays come from the same reader on both sides, so a serialized compare is structural.
export function settingValuesEqual(a, b) {
    if (a === b)
        return true;
    if (a === undefined || b === undefined)
        return false;
    if (typeof a === "object" || typeof b === "object") {
        try {
            return JSON.stringify(a) === JSON.stringify(b);
        }
        catch {
            return false;
        }
    }
    return false;
}
export function mountOrganizationGrants({ api, host, versionMoved, onSaved }) {
    const editorHost = h("div", { attrs: { id: "org-grants-editor" } });
    const save = h("button", { class: "primary", attrs: { type: "button", id: "org-grants-save", disabled: true } }, "Save grants");
    const discard = h("button", { class: "ghost", attrs: { type: "button", id: "org-grants-discard", hidden: true } }, "Discard changes");
    const status = h("span", { class: "state", attrs: { id: "org-grants-status", role: "status" } });
    const tier = h("select", { attrs: { id: "org-grant-tier" } }, h("option", { attrs: { value: "organization", selected: true } }, "Organization — applies everywhere"), h("option", { attrs: { value: "channel" } }, "Channel"), h("option", { attrs: { value: "user" } }, "Individual user"));
    const element = h("article", { class: "setcard", attrs: { id: "skills-organization" } }, h("h3", null, "Organization grants"), h("p", { class: "desc" }, "Selected skills and connectors apply to every conversation."), h("label", { class: "field skills-grant-tier" }, h("span", null, "Grant tier"), tier), editorHost, h("div", { class: "actions" }, save, discard, status));
    let editor = null;
    let initial;
    let stored;
    let busy = false;
    const dirty = () => !!editor && !settingValuesEqual(editor.getValues(), initial);
    // Unsaved grants keep the tab from reloading under them, like a form with unsaved input (the
    // card is not a form, so the kit does not see its changes by itself).
    function controls() {
        if (dirty())
            markDirty(element);
        else
            markClean(element);
        editorHost.inert = busy;
        save.disabled = busy || !dirty();
        discard.hidden = !dirty();
        discard.disabled = busy;
    }
    function paint(settings) {
        stored = settings.accessGrants || {};
        editor = host.buildEditor(settings.accessGrants || {});
        editorHost.replaceChildren(editor.el);
        initial = editor.getValues();
    }
    async function load({ discardDraft = false } = {}) {
        if (busy || (!discardDraft && dirty()))
            return;
        busy = true;
        controls();
        status.textContent = "Loading grants…";
        try {
            const [settings] = await Promise.all([api.get("/api/settings"), host.loadSkillOptions()]);
            paint(settings);
            status.textContent = "";
        }
        catch (error) {
            status.textContent = error.message;
        }
        finally {
            busy = false;
            controls();
        }
    }
    // This selector moves between grant scopes; it never changes a grant by itself.
    tier.addEventListener("change", event => {
        event.stopPropagation();
        const next = tier.value;
        tier.value = "organization";
        host.openTier(next);
    });
    editorHost.addEventListener("change", () => {
        status.textContent = dirty() ? "Unsaved changes" : "";
        controls();
    });
    discard.addEventListener("click", () => void load({ discardDraft: true }));
    save.addEventListener("click", async () => {
        if (busy || !dirty() || !editor)
            return;
        busy = true;
        controls();
        status.textContent = "Saving…";
        try {
            const latest = await api.get("/api/settings");
            if (!settingValuesEqual(latest.accessGrants || {}, stored)) {
                status.textContent = "Grants changed elsewhere. Discard changes to load the latest grants.";
                return;
            }
            const saved = await api.put("/api/settings", { accessGrants: editor.getValues(), settingsVersion: latest.settingsVersion, connectSlack: false });
            versionMoved?.(String(latest.settingsVersion ?? ""), String(saved.settingsVersion ?? ""));
            paint(saved);
            onSaved?.(saved.accessGrants?.skills || []);
            status.textContent = "Grants saved";
        }
        catch (error) {
            status.textContent = error.status === 409 ? "Settings changed during save. Try saving again." : error.message;
        }
        finally {
            busy = false;
            controls();
        }
    });
    return { element, load };
}
