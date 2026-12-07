// Skills → Sources: the source cards, one source's skills with their governance switches and its
// settings (sync mode, enabled, access token, pinned revision, removal), and the Add source dialog.
import type { CatalogSkill, SkillSource } from "../../contracts/admin-skills.ts";
import { type Child, h } from "../../kit/dom.ts";
import { pluginBadge } from "../../views/plugin-summary.ts";
import { renderDetail } from "./catalog.ts";
import { draftOf, fmtWhen, searchBox, secretField, selectField, type State, textField } from "./model.ts";

export const sourceName = (source: SkillSource) => source.label || source.url || `Source #${source.id}`;

function renderSourceSettings(state: State, source: SkillSource): HTMLElement {
  const tokenLabel = source.kind === "git" ? "GitHub token" : "Peer access token";
  return h("details", { class: "skills-source-settings", dataset: { key: `settings:${source.id}` } },
    h("summary", null, "Source settings"),
    h("form", { class: "skills-form" },
      h("label", { class: "field" }, h("span", null, "Sync mode"),
        h("select", { dataset: { action: "source-mode", id: source.id } },
          h("option", { attrs: { value: "review", selected: source.mode === "review" } }, "Review changes before activation"),
          h("option", { attrs: { value: "auto", selected: source.mode === "auto" } }, "Activate changes automatically"))),
      h("label", { class: "skills-inline" },
        h("input", { attrs: { type: "checkbox", checked: Boolean(source.enabled) }, dataset: { action: "source-enabled", id: source.id } }), " Source sync enabled"),
      source.kind !== "folder" ? [
        h("label", { class: "field" }, h("span", null, tokenLabel),
          secretField(`source-secret-${source.id}`, source.hasSecret ? "Token saved — leave blank to keep" : "Optional access token")),
        h("div", { class: "skills-inline" },
          h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "save-source-secret", id: source.id } }, "Save token"),
          source.hasSecret ? h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "clear-source-secret", id: source.id } }, "Clear token") : null),
      ] : null,
      source.kind === "git" ? [
        h("label", { class: "field" }, h("span", null, "Pin revision (optional)"),
          textField(state, `source-pin-${source.id}`, source.pinnedRef || "", { placeholder: "Commit SHA; blank follows current" })),
        h("div", { class: "skills-inline" }, h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "source-pin", id: source.id } }, "Save pin")),
      ] : null),
    h("div", { class: "skills-actions" }, h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "remove-source", id: source.id } }, "Remove source")));
}

const TOGGLE_TITLES = {
  enabled: "Allow this skill to be used",
  discoverable: "Members and agents across the organization can find and grant this skill",
  mandatory: "Enterprise: load in every conversation. Saved policies remain active after downgrade; removal is allowed.",
} as const;

function toggle(state: State, skill: CatalogSkill, key: "enabled" | "discoverable" | "mandatory", label: string): HTMLElement {
  const on = Boolean(skill[key]);
  const disabled = (key === "discoverable" && Boolean(skill.mandatory)) || (key === "mandatory" && !skill.mandatory && !state.overview?.features?.mandatoryOrgSkills);
  return h("label", { class: "skills-governance-toggle", attrs: { title: TOGGLE_TITLES[key] } },
    h("input", { attrs: { type: "checkbox", role: "switch", checked: on, disabled }, aria: { label: `${label}: ${skill.slug}` }, dataset: { action: `skill-${key}`, slug: skill.slug } }),
    h("span", { aria: { hidden: true } }, on ? "On" : "Off"));
}

function renderSourceSkills(state: State, source: SkillSource): Child {
  const all = state.sourceSkills;
  const q = state.sourceQuery.trim().toLowerCase();
  const skills = all.filter(skill => !q || `${skill.slug} ${skill.name} ${skill.description}`.toLowerCase().includes(q));
  return [
    h("button", { class: "ghost", attrs: { type: "button" }, dataset: { key: "back", action: "back-to-sources" } }, "← All sources"),
    h("div", { class: "skills-source-heading", dataset: { key: "heading" } },
      h("div", null, h("span", { class: "pill" }, source.kind), h("h3", null, sourceName(source)), h("p", { class: "skills-source-url" }, source.url)),
      h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "sync-source", id: source.id } }, "Sync now")),
    h("div", { class: "skills-source-stats", dataset: { key: "stats" } },
      h("span", null, h("strong", null, String(all.length)), " skills"),
      h("span", null, h("strong", null, String(all.filter(s => s.enabled).length)), " enabled"),
      h("span", null, h("strong", null, String(all.filter(s => s.discoverable).length)), " discoverable"),
      h("span", null, h("strong", null, String(all.filter(s => s.mandatory).length)), " mandatory")),
    source.lastSyncError ? h("p", { class: "skills-error", dataset: { key: "sync-error" } }, source.lastSyncError) : null,
    renderSourceSettings(state, source),
    h("div", { class: "skills-toolbar", dataset: { key: "toolbar" } },
      searchBox(state, "source-skills-q", { label: "Search this source’s skills", placeholder: "Search this source’s skills…" }),
      h("span", { class: "skills-note" }, `${skills.length} of ${all.length} skills`)),
    h("p", { class: "skills-note", dataset: { key: "note" } }, "Discoverable applies across the organization. Mandatory loads a skill in every conversation and also enables discovery. Disabled skills stay listed here so you can enable them again."),
    h("div", { class: "skills-source-table-wrap", dataset: { key: "table" } }, h("table", { class: "skills-table skills-source-table" },
      h("thead", null, h("tr", null, h("th", null, "Skill or plugin"), h("th", null, "Enabled"), h("th", null, "Discoverable · org-wide"), h("th", null, "Mandatory"))),
      h("tbody", null, skills.length
        ? skills.map(skill => h("tr", { dataset: { key: skill.slug } },
          h("td", null,
            h("button", { class: "skills-skill-link", attrs: { type: "button" }, dataset: { action: "select", slug: skill.slug } }, skill.name || skill.slug),
            pluginBadge(skill), h("code", null, skill.slug),
            h("p", { class: "skills-source-description" }, skill.description ?? ""),
            skill.deleted ? h("span", { class: "pill" }, "disabled") : null,
            skill.currentRevisionId == null && !skill.deleted ? h("span", { class: "pill" }, "awaiting approval") : null),
          h("td", null, toggle(state, skill, "enabled", "Enabled")),
          h("td", null, toggle(state, skill, "discoverable", "Discoverable organization-wide")),
          h("td", null, toggle(state, skill, "mandatory", "Mandatory"))))
        : h("tr", { dataset: { key: "empty" } }, h("td", { class: "muted", attrs: { colspan: 4 } }, all.length ? "No skills match your search." : "No catalog skills from this source yet. Sync the source to import them."))))),
    state.detail && all.some(skill => skill.slug === state.selected) ? h("div", { dataset: { key: `detail:${state.selected}` } }, renderDetail(state)) : null,
  ];
}

function sourceCard(source: SkillSource): HTMLElement {
  const stats = source.lastSyncStats || {};
  const status = source.lastSyncError ? "Sync failed" : !source.enabled ? "Paused" : source.lastSyncAt ? "Synced" : "Not synced yet";
  return h("button", { class: "skills-source-card", attrs: { type: "button" }, dataset: { key: String(source.id), action: "select-source", id: source.id } },
    h("span", { class: "skills-source-card-title" },
      h("span", { class: "pill" }, source.kind), h("strong", null, sourceName(source)),
      h("span", { class: ["skills-source-status", source.lastSyncError && "has-error"] }, status)),
    h("span", { class: "skills-source-url" }, source.url),
    h("span", { class: "skills-source-card-footer" },
      h("span", null, `${source.mode === "auto" ? "Automatic sync" : "Review changes"} · ${source.lastSyncAt ? fmtWhen(source.lastSyncAt) : "Never synced"}${stats.conflicts?.length ? ` · ${stats.conflicts.length} conflicts` : ""}`),
      h("span", { class: "skills-source-open" }, "Manage skills →")));
}

function addSourceDialog(state: State): HTMLElement {
  const kind = draftOf(state, "src-kind", "git");
  const field = (text: string, control: Child, sourceKind?: string) => h("label", { class: "field", attrs: { hidden: sourceKind !== undefined && sourceKind !== kind }, dataset: { sourceKind } }, h("span", null, text), control);
  return h("div", { class: "skills-modal", dataset: { key: "add-source", action: "close-source" } },
    h("form", { class: "card skills-modal-card", attrs: { role: "dialog" }, aria: { modal: true, labelledby: "add-source-title" }, dataset: { modalCard: true } },
      h("div", { class: "skills-section-head" },
        h("h3", { attrs: { id: "add-source-title" } }, "Add a source"),
        h("button", { class: "ghost", attrs: { type: "button" }, aria: { label: "Close" }, dataset: { action: "close-source" } }, "✕")),
      h("p", { class: "skills-note" }, "Repositories may contain plain skills or plugin packages with a .claude-plugin/plugin.json or .codex-plugin/plugin.json manifest. Plugins are reviewed and selected as one item in the same templates and conversation picker."),
      h("div", { class: "skills-form" },
        field("Source type", selectField(state, "src-kind", "git", [["git", "GitHub repository"], ["gateway", "Other ChannelGate"]])),
        field("Label", textField(state, "src-label", "", { placeholder: "Anthropic skills" })),
        field("GitHub repository URL", textField(state, "src-git-url", "", { placeholder: "https://github.com/owner/repo or …/tree/main/skills" }), "git"),
        field("Token (optional, for a private repository)", secretField("src-git-secret", "github_pat_…"), "git"),
        field("ChannelGate URL", textField(state, "src-gateway-url", "", { placeholder: "https://gateway.example.com" }), "gateway"),
        field("Access token (minted on the other gateway with sync scope)", secretField("src-gateway-secret", "cgs_…"), "gateway"),
        field("Mode", selectField(state, "src-mode", "review", [["review", "review — stage every change for approval"], ["auto", "auto — activate on sync"]]))),
      h("div", { class: "skills-actions" },
        h("span", { class: "spacer" }),
        h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "close-source" } }, "Cancel"),
        h("button", { attrs: { type: "button" }, dataset: { action: "add-source" } }, "Add and sync"))));
}

export function renderSources(state: State): Child {
  const sources = state.overview?.sources || [];
  const selected = sources.find(source => String(source.id) === state.sourceSelected);
  return [
    selected ? renderSourceSkills(state, selected) : [
      h("div", { class: "skills-section-head", dataset: { key: "sources-head" } },
        h("div", null, h("h3", null, "Sources"), h("p", { class: "skills-note" }, "Choose a source to browse its skills and plugins and manage how they are used.")),
        h("button", { attrs: { type: "button" }, dataset: { action: "open-source" } }, "+ Add source")),
      h("div", { class: "skills-source-grid", dataset: { key: "sources-grid" } }, sources.length ? sources.map(sourceCard) : h("p", { class: "skills-note" }, "No sources yet. Add a repository or another ChannelGate.")),
    ],
    state.sourceModal ? addSourceDialog(state) : null,
  ];
}
