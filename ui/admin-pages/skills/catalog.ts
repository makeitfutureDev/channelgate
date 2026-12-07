// Skills → Catalog: the toolbar (search and filters), the catalog table with each skill's
// governance switches, the new-skill form, and a selected skill's detail (files, revisions, grant,
// section, visibility, organization grant, publication, removal). The detail also opens under a
// source's skill list (./sources.ts).
import type { CatalogSkill } from "../../contracts/admin-skills.ts";
import { type Child, h } from "../../kit/dom.ts";
import { pluginBadge, pluginSummary } from "../../views/plugin-summary.ts";
import { channelLabel, draftOf, fmtWhen, ownerKindLabel, ownerLabel, pill, searchBox, selectField, type State, textField } from "./model.ts";

export const NEW_SKILL_MD = `---
name: my-skill
description: >-
  What this skill does and WHEN to use it — this text is always in context.
category: General
version: 1.0.0
---

# My skill

Step-by-step instructions.
`;

const OWNERS = ["", "bundled", "local", "folder", "git"];

// The toolbar's filters: [element id, state field].
export const CATALOG_FILTERS = Object.freeze({
  "skills-owner": "owner",
  "skills-source": "source",
  "skills-category": "category",
  "skills-missing-manifest": "missingSkillMd",
  "skills-enabled": "enabled",
  "skills-discoverable": "discoverable",
  "skills-mandatory": "mandatory",
  "skills-assigned": "assigned",
} as const);
export type CatalogFilterId = keyof typeof CATALOG_FILTERS;

const option = (value: string, label: string, current: string) => h("option", { attrs: { value, selected: value === current } }, label);
const binaryOptions = (current: string, every: string, yes: string, no: string) => [option("all", every, current), option("1", yes, current), option("0", no, current)];
const filter = (id: CatalogFilterId, aria: string | undefined, children: Child, title?: string) => h("select", { attrs: { id, title }, aria: aria ? { label: aria } : undefined, dataset: { action: "filter" } }, children);

function catalogRow(state: State, s: CatalogSkill): HTMLElement {
  if (s.diagnosticOnly) {
    return h("tr", { dataset: { key: `issue:${s.slug}`, slug: s.slug } },
      h("td", null, h("code", null, s.slug), pill("Missing SKILL.md")),
      h("td", { class: "desc" }, s.description ?? ""), h("td", null, "—"), h("td", null, "Host folder"), h("td", null, "—"),
      h("td", { class: "muted", attrs: { colspan: 3 } }, "Unavailable — fix the folder or remove its grant in Users."),
      h("td", { class: "num" }, "0"));
  }
  const mandatoryLocked = !s.mandatory && !state.overview?.features?.mandatoryOrgSkills;
  return h("tr", { class: ["clickable", s.slug === state.selected && "selected"], dataset: { key: `skill:${s.slug}`, action: "select", slug: s.slug } },
    h("td", null, h("code", null, s.slug), pluginBadge(s),
      s.model ? pill(s.model, "Preferred model") : null,
      s.visibility === "personal" ? pill("personal") : null,
      s.excluded ? pill("excluded") : s.deleted ? pill("removed") : null,
      s.channelScope ? pill(channelLabel(state, s.channelScope), "Kept in this channel's section of the skills repository") : null,
      s.pinnedRevisionId ? pill(s.pinReason === "publication" ? "publication recovery" : "pinned") : null,
      s.stagedCount ? pill(`${s.stagedCount} staged`) : null,
      s.currentRevisionId == null && !s.deleted ? pill("not active") : null),
    h("td", { class: "desc" }, s.description ?? ""),
    h("td", null, s.category || "—"),
    h("td", null, h("span", { class: "muted" }, ownerLabel(s))),
    h("td", null, s.version || "—"),
    h("td", null, h("label", { attrs: { title: "Available in the catalog" } },
      h("input", { attrs: { type: "checkbox", checked: Boolean(s.enabled) }, dataset: { action: "skill-enabled", slug: s.slug } }), " Enabled")),
    h("td", null, h("label", { attrs: { title: "Approved members and agents may find and grant it" } },
      h("input", { attrs: { type: "checkbox", checked: Boolean(s.discoverable), disabled: Boolean(s.mandatory) }, dataset: { action: "skill-discoverable", slug: s.slug } }), " Discoverable")),
    h("td", null, h("label", { attrs: { title: "Loaded in every conversation" } },
      h("input", { attrs: { type: "checkbox", checked: Boolean(s.mandatory), disabled: mandatoryLocked, title: mandatoryLocked ? "Mandatory organization skills require Enterprise" : undefined }, dataset: { action: "skill-mandatory", slug: s.slug } }), " Mandatory · Enterprise")),
    h("td", { class: "num" }, String(s.usage30d?.total || 0)));
}

export function renderCatalog(state: State): Child {
  const skills = state.catalog?.skills || [];
  return [
    h("div", { class: "skills-toolbar" },
      searchBox(state, "skills-q", { label: "Search the skill catalog", placeholder: "Search slug, name, description, tags…" }),
      filter("skills-owner", undefined, OWNERS.map(o => option(o, o ? ownerKindLabel(o) : "every owner", state.owner))),
      filter("skills-source", "Source", [option("", "Every source", state.source), (state.overview?.sources || []).map(source => option(String(source.id), source.label || source.url, state.source))]),
      filter("skills-category", "Category", [option("", "Every category", state.category), (state.catalog?.categories || []).map(c => option(c.category, c.category, state.category))]),
      filter("skills-missing-manifest", "Skill file status", binaryOptions(state.missingSkillMd, "Every skill file status", "Missing SKILL.md", "Has SKILL.md")),
      filter("skills-enabled", "Enabled status", binaryOptions(state.enabled, "enabled or disabled", "Enabled", "Disabled")),
      filter("skills-discoverable", "Discoverability", binaryOptions(state.discoverable, "discoverable or not", "Discoverable", "Not discoverable")),
      filter("skills-mandatory", "Mandatory status", binaryOptions(state.mandatory, "mandatory or not", "Mandatory", "Not mandatory")),
      filter("skills-assigned", "Assignment status", binaryOptions(state.assigned, "assigned or not", "Assigned", "Not assigned"), "Assigned directly to at least one conversation or organization-wide"),
      h("span", { class: "spacer" }),
      h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "new-skill" } }, "+ New skill")),
    state.newSkill ? renderNewSkillForm(state) : null,
    h("table", { class: "skills-table" },
      h("thead", null, h("tr", null, ["Skill or plugin", "Description", "Category", "Owner", "Version", "Enabled", "Discoverable", "Mandatory", "Usage 30d"].map(label => h("th", null, label)))),
      h("tbody", null, skills.length
        ? skills.map(s => catalogRow(state, s))
        : h("tr", { dataset: { key: "empty" } }, h("td", { class: "muted", attrs: { colspan: 9 } }, "No skills yet. Add a GitHub source under Sources, re-import the host folders, or create one here.")))),
    state.detail && state.detail.skill.slug === state.selected ? renderDetail(state) : null,
  ];
}

function renderNewSkillForm(state: State): HTMLElement {
  const label = (text: string, control: Child, wide = false) => h("label", { class: ["field", wide && "wide"] }, h("span", null, text), control);
  return h("form", { class: "card skills-detail", attrs: { id: "new-skill-form" } },
    h("h3", null, "New gateway-owned skill"),
    h("div", { class: "skills-form" },
      label("Slug (folder name; empty = from the frontmatter name)", textField(state, "ns-slug", "", { placeholder: "customer-record" })),
      label("Note", textField(state, "ns-note", "", { placeholder: "why this skill exists" })),
      label("SKILL.md", h("textarea", { attrs: { id: "ns-skill" }, dataset: { action: "draft" } }, draftOf(state, "ns-skill", NEW_SKILL_MD)), true),
      label("Extra file path (optional)", textField(state, "ns-extra-path", "", { placeholder: "references/ids.md" })),
      label("Extra file content", h("textarea", { class: "skills-extra-file", attrs: { id: "ns-extra" }, dataset: { action: "draft" } }, draftOf(state, "ns-extra", "")), true)),
    h("div", { class: "skills-actions" },
      h("button", { attrs: { type: "button" }, dataset: { action: "save-new-skill" } }, "Create skill"),
      h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "cancel-new-skill" } }, "Cancel")));
}

export function renderDetail(state: State): HTMLElement | null {
  const d = state.detail;
  if (!d) return null;
  const s = d.skill;
  const channels = state.profiles || [];
  const fileView = state.fileView?.kind === "file" ? state.fileView : null;
  const files = d.files.map(f => h("span", { class: ["skills-chip", fileView?.path === f.path && "active"] },
    h("a", { attrs: { href: "#" }, dataset: { action: "view-file", path: f.path } }, f.path), " ",
    h("span", { class: "muted" }, `${f.size} B${f.executable ? " · exec" : ""}`)));
  const revs = d.revisions.map(r => {
    const isEffective = r.id === d.effectiveRevisionId;
    const isPinned = s.pinnedRevisionId === r.id;
    return h("span", { class: ["skills-chip", isEffective && "active"] },
      `#${r.revisionNo} ${r.status}${r.version ? ` v${r.version}` : ""} `,
      h("span", { class: "muted" }, `${fmtWhen(r.createdAt)}${r.sourceRef ? ` · ${r.sourceRef.slice(0, 12)}` : ""}`),
      r.status === "active" && !isPinned ? h("button", { attrs: { type: "button", title: "Pin this revision (rollback)" }, dataset: { action: "pin", rev: r.revisionNo } }, "pin") : null,
      r.status === "staged" ? [
        h("button", { attrs: { type: "button" }, dataset: { action: "approve-rev", id: r.id } }, "approve"),
        h("button", { attrs: { type: "button" }, dataset: { action: "reject-rev", id: r.id } }, "reject"),
      ] : null);
  });
  const usage = d.usage ? `${d.usage.total} use(s) in 90 days, last ${fmtWhen(d.usage.lastTs)}` : "no use recorded in 90 days";
  const orgGranted = (state.overview?.orgSkills || []).some(x => x.toLowerCase() === s.slug.toLowerCase());
  const enterprise = Boolean(state.overview?.features?.mandatoryOrgSkills);
  const sections = channels.filter(c => c.channelId && !c.isDM);
  return h("div", { class: "card skills-detail", dataset: { detail: s.slug } },
    h("div", { class: "card-head" },
      h("h3", null, h("code", null, s.slug), " ", s.name !== s.slug ? s.name ?? "" : "", pluginBadge(s)),
      h("span", { class: "badge" }, s.owner ?? ""),
      s.excluded ? h("span", { class: "badge", attrs: { title: "Excluded by an admin; stays out across syncs until restored" } }, "excluded")
        : s.deleted ? h("span", { class: "badge", attrs: { title: "Dropped by its source; comes back if the source delivers it again" } }, "removed") : null),
    h("p", { class: "skills-note" }, s.description ?? ""),
    pluginSummary(s),
    h("p", { class: "skills-note" }, `Category: ${s.category || "—"} · Version: ${s.version || "—"} · Tags: ${(s.tags || []).join(", ") || "—"} · Requires: ${(s.requires || []).join(", ") || "—"} · Preferred model: ${s.model || "—"}${s.createdBy ? ` · Author: ${s.createdBy}` : ""}`),
    h("p", { class: "skills-note" }, usage),
    h("div", null, h("strong", null, "Files"), " (effective revision)"),
    h("div", { class: "files" }, files.length ? files : h("span", { class: "skills-muted" }, "no approved revision yet")),
    fileView ? h("pre", null, fileView.content) : null,
    h("div", null, h("strong", null, "Revisions"), s.pinnedRevisionId ? [
      ` — ${s.pinReason === "publication" ? "publication recovery (clears after successful publication)" : "pinned"} `,
      h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "unpin" } }, "follow current"),
    ] : null),
    h("div", { class: "revs" }, revs),
    h("div", { class: "skills-actions" },
      h("span", { class: "skills-inline" }, "Grant to ",
        selectField(state, "grant-channel", channels[0]?.slug ?? "", channels.map(c => [c.slug, `${c.name || c.slug}${(c.skills || []).includes(s.slug) ? " ✓" : ""}`] as const)),
        " ", h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "grant" } }, "Grant")),
      h("span", { class: "skills-inline", attrs: { title: "Library = shared with every conversation; a channel section = that customer/project only, granted there automatically" } }, "Section ",
        selectField(state, "scope-channel", s.channelScope || "", [["", "Shared library"], ...sections.map(c => [c.channelId ?? "", `#${c.name || c.slug}`] as const)]),
        " ", h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "set-scope" } }, "Move")),
      s.ownerKind === "local" ? h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "toggle-visibility" } }, s.visibility === "personal" ? "Make organization skill" : "Make personal (author only)") : null,
      orgGranted
        ? h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "org-revoke" } }, "Remove organization-wide grant")
        : h("button", { class: "ghost", attrs: { type: "button", disabled: !enterprise, title: enterprise ? undefined : "Mandatory organization skills require Enterprise" }, dataset: { action: "org-grant" } }, "Grant organization-wide · Enterprise"),
      state.overview?.settings?.publish && s.ownerKind === "local" ? h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "publish-now" } }, "Publish to Git now") : null,
      s.deleted
        ? h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "restore" } }, "Restore")
        : h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "remove" } }, "Remove from catalog"),
      h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "close-detail" } }, "Close")));
}
