// Generated from ui/admin-pages/skills.ts by npm run build:ui.
// Admin → Skills on the kit: the gateway skill catalog (browse, read, author, pin and roll back,
// remove), the review queue (staged source revisions and proposals), sources (GitHub or another
// ChannelGate, sync, settings), templates (edit with the skill assignment picker), organization
// grants, the catalog's MCP access tokens and usage. A port of public/admin-skills.js and its
// helpers (./skills/*, ../views/skill-assignment-picker.ts, ../views/plugin-summary.ts) onto the
// kit's h() and patch: one state object, re-rendered after every change, and one delegated
// `data-action` dispatch (./skills/actions.ts). Talks to src/web/routes/skills.js and, for the
// catalog settings, /api/settings.
//
// The admin shell (public/app.js) mounts it with mountAdmin(root, surface, host): what only the
// admin dashboard has comes from the shell's own modules, which a release module never imports —
// its confirmation dialog, its Settings draft's version (`versionMoved`), the template list its
// conversation editors read (`templatesLoaded`), and the organization grants editor
// (`organization`, ./skills/organization.ts). The shell keeps a left page mounted; each visit
// calls shown(), which opens the tab the address names and reads everything afresh, as the legacy
// view did on every visit.
//
// Secrets: every token and secret field is a password field read only when it is used; listings
// carry has* flags. An MCP access token's value is shown once, right after it was created, and
// dropped when the MCP tab or the page is left.
import { delegate } from "../kit/actions.js";
import { h } from "../kit/dom.js";
import { patch } from "../kit/patch.js";
import { markClean } from "../kit/release.js";
import { createStore } from "../kit/store.js";
import { ACTIONS, commitSearch } from "./skills/actions.js";
import { renderCatalog } from "./skills/catalog.js";
import { filterSkillCatalog } from "./skills/catalog-filters.js";
import { initialState, isSearchId, isTab, TABS } from "./skills/model.js";
import { mountOrganizationGrants } from "./skills/organization.js";
import { renderMcp, renderReview, renderSummary, renderSyncSettings, renderTemplates, renderUsage } from "./skills/panels.js";
import { renderSources } from "./skills/sources.js";
// The page's own address: its tab is the address's fragment there ("/skills#catalog").
const PAGE_PATH = "/skills";
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value.filter(isRecord) : []);
function readOverview(value) {
    if (!isRecord(value))
        throw new TypeError("The skills overview is not an object");
    return {
        stats: isRecord(value.stats) ? value.stats : {},
        features: isRecord(value.features) ? value.features : {},
        sources: list(value.sources),
        templates: list(value.templates).map(t => ({ ...t, resolved: Array.isArray(t.resolved) ? t.resolved : [] })),
        staged: list(value.staged),
        proposals: list(value.proposals).map(p => ({ ...p, files: Array.isArray(p.files) ? p.files : [] })),
        settings: isRecord(value.settings) ? value.settings : {},
        tokens: list(value.tokens),
        orgSkills: Array.isArray(value.orgSkills) ? value.orgSkills.map(String) : [],
    };
}
function readCatalog(value) {
    if (!isRecord(value))
        throw new TypeError("The skill catalog is not an object");
    return { skills: list(value.skills).filter(s => typeof s.slug === "string"), categories: list(value.categories), sources: list(value.sources) };
}
function readUsage(value) {
    const report = isRecord(value) && isRecord(value.report) ? value.report : {};
    return { ...report, used: list(report.used), channels: list(report.channels), neverUsed: list(report.neverUsed) };
}
function readDetail(value) {
    if (!isRecord(value) || !isRecord(value.skill))
        throw new TypeError("The skill detail is not an object");
    return { ...value, skill: value.skill, files: list(value.files), revisions: list(value.revisions) };
}
const tabFromAddress = (current) => {
    if (location.pathname !== PAGE_PATH)
        return current;
    const section = location.hash.slice(1);
    return isTab(section) ? section : "usage";
};
export function mountAdmin(root, surface, host = {}) {
    const api = surface.api;
    const store = createStore(initialState());
    const left = new AbortController();
    let organization = null;
    let generation = 0;
    async function reload() {
        const turn = ++generation;
        const asked = store.get();
        const filters = [
            `q=${encodeURIComponent(asked.query)}`,
            asked.owner ? `owner=${encodeURIComponent(asked.owner)}` : "",
            asked.source ? `source=${encodeURIComponent(asked.source)}` : "",
            asked.category ? `category=${encodeURIComponent(asked.category)}` : "",
            asked.enabled ? `enabled=${asked.enabled}` : "",
            `missingSkillMd=${asked.missingSkillMd}`,
            asked.discoverable ? `discoverable=${asked.discoverable}` : "",
            asked.mandatory ? `mandatory=${asked.mandatory}` : "",
            asked.assigned ? `assigned=${asked.assigned}` : "",
        ].filter(Boolean).join("&");
        const [overviewAnswer, catalogAnswer, allAnswer, profilesAnswer] = await Promise.all([
            api.get("/api/skills/overview"),
            api.get(`/api/skills/catalog?${filters}&deleted=1`),
            api.get("/api/skills/catalog"),
            api.get("/api/skills/profiles"),
        ]);
        const overview = readOverview(overviewAnswer);
        host.templatesLoaded?.(overview.templates);
        const catalog = readCatalog(catalogAnswer);
        const all = readCatalog(allAnswer);
        const profiles = list(isRecord(profilesAnswer) ? profilesAnswer.profiles : []);
        const now = store.get();
        const fields = {
            overview, profiles, loaded: true, loadError: "",
            catalog: { ...catalog, skills: filterSkillCatalog(catalog.skills, { enabled: now.enabled, missingSkillMd: now.missingSkillMd, discoverable: now.discoverable, mandatory: now.mandatory, assigned: now.assigned, source: now.source, category: now.category }, { overview, profiles }) },
            catalogAll: { ...all, skills: all.skills.filter(skill => !skill.diagnosticOnly) },
        };
        if (now.sourceSelected) {
            const answer = readCatalog(await api.get(`/api/skills/catalog?source=${encodeURIComponent(now.sourceSelected)}&deleted=1`));
            fields.sourceSkills = answer.skills.filter(skill => String(skill.sourceId) === now.sourceSelected);
        }
        if (!now.usage)
            fields.usage = readUsage(await api.get("/api/skills/usage?days=30"));
        const selected = store.get().selected;
        if (selected) {
            try {
                const detail = readDetail(await api.get(`/api/skills/catalog/${encodeURIComponent(selected)}`));
                Object.assign(fields, { detail, selected: detail.skill.slug, fileView: null });
            }
            catch {
                Object.assign(fields, { detail: null, selected: "" });
            }
        }
        if (turn !== generation || left.signal.aborted)
            return;
        store.update(fields);
    }
    function loadOrganization() {
        const grants = host.organization;
        if (!grants)
            return;
        organization ??= mountOrganizationGrants({
            api, host: grants, versionMoved: host.versionMoved,
            onSaved: skills => store.update(state => (state.overview ? { overview: { ...state.overview, orgSkills: skills } } : {})),
        });
        void organization.load();
    }
    // A visit drops a new MCP token (it is shown once); Refresh keeps it on its tab, as before.
    async function enter({ visit = false } = {}) {
        store.update(state => {
            const tab = tabFromAddress(state.tab);
            return { tab, newToken: visit || tab !== "mcp" ? null : state.newToken };
        });
        if (store.get().tab === "organization")
            loadOrganization();
        try {
            await reload();
        }
        catch (error) {
            if (!left.signal.aborted)
                store.update({ loaded: true, loadError: `Could not load the skills platform: ${error?.message || error}` });
        }
    }
    const page = {
        state: () => store.get(),
        set: fields => store.update(fields),
        api, host, root,
        reload, enter,
        async withStatus(run, ok = "") {
            try {
                const out = await run();
                const moved = isRecord(out) && isRecord(out.settingsVersion) ? out.settingsVersion : null;
                if (moved?.from)
                    host.versionMoved?.(String(moved.from), String(moved.to ?? ""));
                store.update({ message: ok, error: "" });
                return out;
            }
            catch (error) {
                store.update({ message: "", error: error?.message || String(error) });
                return null;
            }
        },
        async confirm(options) {
            if (host.confirm)
                return Boolean(await host.confirm(options));
            return globalThis.confirm(`${options.title}\n\n${options.body}`);
        },
        showTab(tab) {
            const previous = store.get().tab;
            // A new MCP token is shown once: leaving its tab drops it.
            store.update(state => ({ tab, fileView: null, message: "", error: "", newToken: tab === "mcp" ? state.newToken : null }));
            if (location.pathname === PAGE_PATH)
                history.replaceState(history.state, "", tab === "usage" ? PAGE_PATH : `${PAGE_PATH}#${tab}`);
            if (tab === "organization")
                loadOrganization();
            if (previous === "organization" && tab !== previous)
                void reload().catch(error => store.update({ message: "", error: error.message }));
        },
    };
    function body(state) {
        if (state.loadError)
            return h("p", { class: "skills-error" }, state.loadError);
        if (!state.loaded)
            return "Loading…";
        if (state.tab === "organization")
            return null;
        const status = state.error ? h("p", { class: "skills-error" }, state.error) : state.message ? h("p", { class: "skills-ok" }, state.message) : null;
        const panel = { catalog: renderCatalog, review: renderReview, sources: renderSources, sync: renderSyncSettings, mcp: renderMcp, templates: renderTemplates, usage: renderUsage }[state.tab] ?? renderCatalog;
        // Both keyed, so a status line that comes and goes never shifts the panel's fields (patch
        // matches unkeyed siblings by position).
        return [
            h("div", { class: "skills-status", dataset: { key: "status" } }, status),
            h("div", { class: "skills-panel", dataset: { key: `panel:${state.tab}` } }, panel(state)),
        ];
    }
    function view(state) {
        const pending = (state.overview?.staged?.length || 0) + (state.overview?.proposals?.length || 0);
        return [
            h("div", { class: "view-head dash-head" }, h("div", null, h("h2", null, "Skills"), h("p", { class: "hint" }, "Manage the skill catalog, organization grants and templates.")), h("div", { class: "dash-tools" }, h("button", { class: "ghost", attrs: { id: "skills-refresh", type: "button" }, dataset: { action: "refresh" } }, "Refresh"))),
            h("div", { class: "skills-summary", attrs: { id: "skills-summary" } }, state.overview ? renderSummary(state) : null),
            h("div", { class: "skills-tabs", attrs: { role: "tablist" } }, TABS.map(([tab, label]) => h("button", { class: ["skills-tab", state.tab === tab && "active"], attrs: { type: "button", role: "tab" }, aria: { selected: state.tab === tab }, dataset: { tab, action: "tab" } }, label, tab === "review" ? [" ", h("span", { class: "badge", attrs: { id: "skills-review-badge", hidden: pending === 0 } }, String(pending))] : null))),
            h("div", { attrs: { id: "skills-body", hidden: state.tab === "organization" } }, body(state)),
            // The organization grants card (built once, kept across renders as the kit's own node).
            h("div", { class: "skills-organization-slot" }),
        ];
    }
    function render() {
        if (left.signal.aborted)
            return;
        const state = store.get();
        patch(root, view(state));
        if (!organization)
            return;
        const slot = root.querySelector(".skills-organization-slot");
        if (slot && organization.element.parentElement !== slot) {
            organization.element.setAttribute("data-cg-kit", "");
            slot.append(organization.element);
        }
        organization.element.hidden = state.tab !== "organization";
    }
    const cleanups = [store.subscribe(render)];
    cleanups.push(delegate(root, (name, action) => {
        // The organization card's controls are the shell's editor's and the card's own.
        if (organization?.element.contains(action.element))
            return undefined;
        const handler = Object.hasOwn(ACTIONS, name) ? ACTIONS[name] : null;
        if (!handler) {
            console.warn(`The skills page has no action ${JSON.stringify(name)}`);
            return undefined;
        }
        const result = handler(page, action);
        if (!(result instanceof Promise))
            return result;
        // A form whose change was saved holds no unsaved input any more (a failed save keeps it).
        const form = action.element.closest("form");
        return result.then(() => { if (form && !store.get().error)
            markClean(form); }, error => store.update({ message: "", error: error?.message || String(error) }));
    }));
    // A search box commits on Enter (Escape clears it first), and when its own × empties it.
    root.addEventListener("keydown", event => {
        const target = event.target;
        const key = event.key;
        if (!target || !isSearchId(target.id) || (key !== "Enter" && key !== "Escape"))
            return;
        event.preventDefault();
        if (key === "Escape")
            target.value = "";
        void commitSearch(page, target.id);
    }, { signal: left.signal });
    root.addEventListener("search", event => {
        const target = event.target;
        if (target && isSearchId(target.id))
            void commitSearch(page, target.id);
    }, { signal: left.signal });
    render();
    void enter();
    return {
        refresh: reload,
        shown: () => enter({ visit: true }),
        unmount() {
            if (left.signal.aborted)
                return;
            left.abort();
            for (const cleanup of cleanups.splice(0))
                cleanup();
            root.replaceChildren();
        },
    };
}
