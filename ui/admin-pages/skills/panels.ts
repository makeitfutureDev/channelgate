// Skills → the summary line and the Review, Sync settings, MCP, Templates and Usage panels.
import type { CatalogSkill } from "../../contracts/admin-skills.ts";
import { type Child, h } from "../../kit/dom.ts";
import { pluginBadge, pluginSummary } from "../../views/plugin-summary.ts";
import { skillAssignmentPicker } from "../../views/skill-assignment-picker.ts";
import { draftOf, fmtWhen, ownerLabel, pill, searchBox, secretField, selectField, type State, textField } from "./model.ts";

const button = (action: string, label: string, { ghost = false, data = {}, disabled = false, title }: { ghost?: boolean; data?: Record<string, string | number>; disabled?: boolean; title?: string } = {}) =>
  h("button", { class: ghost ? "ghost" : undefined, attrs: { type: "button", disabled, title }, dataset: { action, ...data } }, label);

export function renderSummary(state: State): Child {
  const st = state.overview?.stats || {};
  const stat = (n: unknown, label: string, warn = false) => h("span", { class: ["stat", warn && "warn"] }, h("strong", null, String(n ?? 0)), label);
  return [
    stat(st.skills, "skills"),
    stat(st.sources, "sources", Number(st.sourceErrors) > 0),
    stat(st.templates, "templates"),
    stat(st.staged, "staged for review", Number(st.staged) > 0),
    stat(st.pendingProposals, "pending proposals", Number(st.pendingProposals) > 0),
    stat(st.usage30d, "uses in 30 days"),
    st.tombstoned ? stat(st.tombstoned, "removed") : null,
    st.excluded ? stat(st.excluded, "excluded") : null,
    stat((state.overview?.orgSkills || []).length, "organization-wide"),
  ];
}

// ---------------------------------------------------------------------------------------------
// Review: staged source revisions and members' proposals.

export function renderReview(state: State): Child {
  const staged = state.overview?.staged || [];
  const proposals = state.overview?.proposals || [];
  const fileView = state.fileView;
  return [
    h("h3", null, "Staged source revisions"),
    h("p", { class: "skills-note" }, "Skills and plugins delivered by a source. Approving a plugin approves its whole package, including executable components. Review the files and engine requirements before approval. The revision becomes active for every conversation that grants it; rejecting keeps the current one."),
    h("table", { class: "skills-table" },
      h("thead", null, h("tr", null, h("th", null, "Skill or plugin"), h("th", null, "Revision"), h("th", null, "From"), h("th", null, "Received"), h("th", null, ""))),
      h("tbody", null, staged.length ? staged.map(r => h("tr", { dataset: { key: `rev:${r.id}` } },
        h("td", null, h("code", null, r.slug), pluginBadge(r), " ", h("span", { class: "muted" }, r.skillName || ""), pluginSummary(r)),
        h("td", null, `#${r.revisionNo}${r.version ? ` v${r.version}` : ""} · ${r.fileCount} file(s)`),
        h("td", { class: "muted" }, `${ownerLabel(r)} · ${String(r.sourceRef ?? "").slice(0, 12)}`),
        h("td", { class: "muted" }, fmtWhen(r.createdAt)),
        h("td", null, h("span", { class: "skills-inline" },
          button("view-rev", "files", { ghost: true, data: { id: r.id } }),
          button("approve-rev", "Approve", { data: { id: r.id } }),
          button("reject-rev", "Reject", { ghost: true, data: { id: r.id } })))))
        : h("tr", { dataset: { key: "empty" } }, h("td", { class: "muted", attrs: { colspan: 5 } }, "Nothing staged.")))),
    fileView?.kind === "revision" ? h("div", { class: "card skills-detail" },
      h("h3", null, `Revision #${fileView.revisionNo} files`),
      fileView.files.map(f => [h("p", null, h("strong", null, f.path), " ", h("span", { class: "skills-muted" }, `${f.size} B`)), f.content != null ? h("pre", null, f.content) : null])) : null,
    h("h3", { class: "skills-review-proposals" }, "Proposals"),
    h("p", { class: "skills-note" }, "Changes members proposed from chat. Approving a change publishes a revision (pinned as a gateway override when the skill comes from a source); approving a promotion grants the skill organization-wide."),
    h("table", { class: "skills-table" },
      h("thead", null, h("tr", null, h("th", null, "Proposal"), h("th", null, "Note / files"), h("th", null, "By"), h("th", null, ""))),
      h("tbody", null, proposals.length ? proposals.map(p => h("tr", { dataset: { key: `proposal:${p.id}` } },
        h("td", null, `#${p.id} `, h("code", null, p.slug), pill(p.kind), p.target ? [" → ", h("code", null, p.target)] : null),
        h("td", null, p.note || "", h("br"), h("span", { class: "muted" }, p.files.length ? p.files.map(f => f.path).join(", ") : "no files")),
        h("td", { class: "muted" }, `${p.proposedBy || "?"}${p.channelSlug ? ` in ${p.channelSlug}` : ""}`, h("br"), fmtWhen(p.createdAt)),
        h("td", null, h("span", { class: "skills-inline" },
          p.files.length ? button("view-proposal", "files", { ghost: true, data: { id: p.id } }) : null,
          button("approve-proposal", "Approve", { data: { id: p.id } }),
          button("reject-proposal", "Reject", { ghost: true, data: { id: p.id } })))))
        : h("tr", { dataset: { key: "empty" } }, h("td", { class: "muted", attrs: { colspan: 4 } }, "No pending proposals.")))),
    fileView?.kind === "proposal" ? h("div", { class: "card skills-detail" },
      h("h3", null, `Proposal #${fileView.id} files`),
      fileView.files.map(f => [h("p", null, h("strong", null, f.path)), h("pre", null, f.encoding === "base64" ? "(binary)" : f.content ?? "")])) : null,
  ];
}

// ---------------------------------------------------------------------------------------------
// Sync settings: imports, the catalog settings, publishing to Git and the GitHub webhook.

export function renderSyncSettings(state: State): Child {
  const settings = state.overview?.settings || {};
  const publish = settings.publish;
  const field = (text: string, control: Child) => h("label", { class: "field" }, h("span", null, text), control);
  return [
    h("div", { class: "skills-section-head" },
      h("div", null, h("h3", null, "Synchronization"), h("p", { class: "skills-note" }, "Run imports and configure how external sources stay current.")),
      h("div", { class: "skills-inline" }, button("sync-all", "Sync all Git sources"), button("refresh-host", "Re-import host folders", { ghost: true }))),
    h("form", { class: "card skills-detail", attrs: { id: "skills-catalog-settings" } },
      h("h3", null, "Catalog settings"),
      h("div", { class: "skills-form" },
        field("Sync interval (minutes, 0 = off)", textField(state, "skills-interval", String(Number(settings.syncIntervalMinutes ?? 60)), { type: "number", min: 0 })),
        field("Context soft cap (tokens of always-on skill descriptions per conversation)", textField(state, "skills-warn", String(Number(settings.contextWarnTokens ?? 6000)), { type: "number", min: 1 }))),
      h("div", { class: "skills-actions" }, button("save-settings", "Save"))),
    h("form", { class: "card skills-detail", attrs: { id: "skills-publishing" } },
      h("h3", null, "Publishing to Git"),
      h("p", { class: "skills-note" }, "Skills authored or approved here are pushed to this repository (one commit per file, under the folder below). When the repository is also a source, the published skill becomes that source's skill."),
      h("div", { class: "skills-form" },
        field("Repository (owner/repo or URL; empty = off)", textField(state, "pub-repo", publish?.repo ? `${publish.owner}/${publish.repo}` : "", { placeholder: "makeitfutureDev/makeitfuture-private-skills" })),
        field(`GitHub token — ${settings.hasPublishGithubToken ? "set" : "not set"}`, secretField("pub-token", settings.hasPublishGithubToken ? "•••••••• (leave empty to keep)" : "github_pat_…")),
        field("Folder in the repository", textField(state, "pub-subpath", publish?.subpath || "skills")),
        field("Mode", selectField(state, "pub-mode", publish?.mode === "off" ? "off" : "commit", [["commit", "commit on create / update / approve"], ["off", "off"]]))),
      h("div", { class: "skills-actions" },
        button("save-publish", "Save publishing"),
        settings.hasPublishGithubToken ? button("clear-publish-token", "Clear token", { ghost: true }) : null,
        settings.publishSourceId ? h("span", { class: "skills-muted" }, `Also source #${settings.publishSourceId} — published skills are adopted by it.`) : null)),
    h("form", { class: "card skills-detail", attrs: { id: "skills-webhook" } },
      h("h3", null, "GitHub webhook"),
      h("p", { class: "skills-note" }, "Add a webhook on each source repository (push events, JSON, secret below) pointing at ",
        settings.webhookUrl ? h("code", null, settings.webhookUrl) : [h("em", null, "<public URL>/api/skills/webhook/github"), " (set the public URL in Settings)"],
        " and pushes sync within seconds instead of on the interval."),
      h("div", { class: "skills-form" },
        field(`Webhook secret — ${settings.hasWebhookSecret ? "set" : "not set"}`, secretField("hook-secret", settings.hasWebhookSecret ? "•••••••• (leave empty to keep)" : "a long random string"))),
      h("div", { class: "skills-actions" },
        button("save-webhook", "Save secret"),
        settings.hasWebhookSecret ? button("clear-webhook", "Clear", { ghost: true }) : null)),
  ];
}

// ---------------------------------------------------------------------------------------------
// MCP: the catalog's MCP endpoint and its access tokens. A new token's value is shown once.

export const TOKEN_SCOPES = ["read", "propose", "manage", "sync"] as const;

export function renderMcp(state: State): Child {
  const settings = state.overview?.settings || {};
  const mcpUrl = settings.mcpUrl || "";
  const tokens = state.overview?.tokens || [];
  return [
    h("div", { class: "skills-section-head" },
      h("div", null, h("h3", null, "MCP access"), h("p", { class: "skills-note" }, "Connect external assistants or another ChannelGate to this catalog."))),
    h("div", { class: "card skills-detail" },
      h("h3", null, "MCP endpoint & access tokens"),
      h("p", { class: "skills-note" }, "Any MCP client — Claude Code on a laptop, Codex, another gateway — can use this catalog at ",
        mcpUrl ? h("code", null, mcpUrl) : h("em", null, "<public URL>/mcp/skills"),
        " with a bearer token. ", h("strong", null, "Catalog"),
        " tokens are minted here for other systems and peer gateways: the library (organization and channel skills), never a personal skill. Scopes: ",
        h("strong", null, "read"), " (search/read), ", h("strong", null, "propose"), " (suggest changes), ", h("strong", null, "manage"),
        " (create/update library skills), ", h("strong", null, "sync"), " (export, for a peer gateway). ", h("strong", null, "User"),
        " tokens are minted by each person from chat (", h("code", null, "add_credential"), " with type ", h("code", null, "skill_token"),
        ") and act as that person — their organization, channel and personal skills, resolved live; they are listed here and an admin may revoke them. Values are shown once."),
      h("form", { class: "skills-inline", attrs: { id: "skills-token-form" } },
        textField(state, "tok-name", "", { placeholder: "token name (e.g. Tiberiu's laptop)" }),
        TOKEN_SCOPES.map(scope => {
          const id = `tok-scope-${scope}`;
          return h("label", null, h("input", { class: "tok-scope", attrs: { id, type: "checkbox", value: scope, checked: draftOf(state, id, scope === "read" ? "true" : "false") === "true" }, dataset: { action: "draft" } }), ` ${scope}`);
        }),
        button("create-token", "Create token")),
      state.newToken ? [
        h("p", { class: "skills-ok" }, "Token ", h("strong", null, state.newToken.record.name), " — copy it now, it will not be shown again:"),
        h("pre", { attrs: { id: "skills-new-token" } }, state.newToken.token),
        h("pre", null, `claude mcp add --transport http channelgate-skills ${mcpUrl || "<public-url>/mcp/skills"} --header "Authorization: Bearer ${state.newToken.token}"`),
      ] : null,
      h("table", { class: "skills-table" },
        h("thead", null, h("tr", null, ["Token", "Kind", "Scopes", "Created", "Last used", ""].map(label => h("th", null, label)))),
        h("tbody", null, tokens.length ? tokens.map(t => h("tr", { dataset: { key: `token:${t.id}` } },
          h("td", null, `${t.name} `, h("span", { class: "muted" }, `${t.prefix}…`), t.revoked ? pill("revoked") : null),
          h("td", null, t.kind === "user" ? ["user · ", h("span", { class: "muted" }, t.ownerId || "")] : "catalog"),
          h("td", null, (t.scopes || []).join(", ")),
          h("td", { class: "muted" }, fmtWhen(t.createdAt)),
          h("td", { class: "muted" }, fmtWhen(t.lastUsedAt)),
          h("td", null, t.revoked ? button("delete-token", "delete", { ghost: true, data: { id: t.id } }) : button("revoke-token", "revoke", { ghost: true, data: { id: t.id } }))))
          : h("tr", { dataset: { key: "empty" } }, h("td", { class: "muted", attrs: { colspan: 6 } }, "No tokens yet."))))),
  ];
}

// ---------------------------------------------------------------------------------------------
// Templates: choose one to edit (name, description and its skills in the assignment picker).

export function renderTemplates(state: State): Child {
  const templates = state.overview?.templates || [];
  if (!state.overview?.features?.skillTemplates) {
    return h("div", { class: "skills-empty" },
      h("h3", null, "Skill templates · Enterprise"),
      h("p", null, "Channel skill templates require Enterprise. Saved templates and assignments are retained and inactive on Free. You can still grant skills directly to a conversation."),
      templates.map(template => h("p", null, `${template.name} · saved`, template.builtin ? " · built-in" : [" ", button("delete-template", "Delete", { ghost: true, data: { slug: template.slug } })])));
  }
  const e = state.editTemplate;
  const catalog = state.catalogAll;
  const field = (text: string, control: Child, wide = false) => h("label", { class: ["field", wide && "wide"] }, h("span", null, text), control);
  const templateField = (id: string, key: "name" | "slug" | "description", readonly = false) => h("input", { attrs: { id, value: e?.[key] ?? "", readonly }, dataset: { action: "template-field", field: key } });
  return [
    h("div", { class: "skills-section-head" },
      h("div", null, h("h3", null, "Templates"), h("p", { class: "skills-note" }, "Select a template to inspect or edit. Conversations follow it live and keep their own additional skills.")),
      button("new-template", "+ New template")),
    h("div", { class: "skills-toolbar" },
      h("select", { attrs: { id: "template-select" }, dataset: { action: "template-select" } },
        h("option", { attrs: { value: "", selected: !e || e.isNew } }, "Select a template…"),
        templates.map(t => h("option", { attrs: { value: t.slug, selected: !e?.isNew && e?.slug === t.slug } }, `${t.name}${t.builtin ? " · built-in" : ""} · ${t.resolved.length} skills`))),
      e && !e.isNew ? button("delete-template", "Delete", { ghost: true, data: { slug: e.slug }, disabled: Boolean(e.builtin) }) : null),
    e ? h("form", { class: "card skills-detail", attrs: { id: "template-form" }, dataset: { key: e.isNew ? "template:new" : `template:${e.slug}` } },
      h("h3", null, e.isNew ? "New template" : `Edit ${e.name}`),
      h("div", { class: "skills-form" },
        field("Name", templateField("tpl-name", "name")),
        field("Slug", templateField("tpl-slug", "slug", !e.isNew)),
        field("Description", templateField("tpl-desc", "description"), true)),
      skillAssignmentPicker({
        id: "template-skills-picker",
        skills: (catalog?.skills || []) as CatalogSkill[],
        sources: catalog?.sources || [],
        selectedLabel: "Template skills",
        activeNote: "Skills selected for this template. Save to update conversations that follow it.",
        actions: { query: "picker-query", source: "picker-source", add: "picker-add", remove: "picker-remove" },
      }, state.picker),
      h("div", { class: "skills-actions" }, button("save-template", "Save"), button("cancel-template", "Cancel", { ghost: true }))) : null,
  ];
}

// ---------------------------------------------------------------------------------------------
// Usage: by skill or by conversation, for a conversation and a range; the context warnings.

export function renderUsage(state: State): Child {
  const channels = state.profiles || [];
  const r = state.usage;
  const query = state.usageQuery.trim().toLowerCase();
  const byName = new Map(channels.map(c => [c.slug, c]));
  const used = (r?.used || []).filter(u => !query || `${u.name} ${u.slug}`.toLowerCase().includes(query))
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)).slice(0, state.usageChannel ? undefined : 20);
  const channelUsage = (r?.channels || []).filter(u => { const c = byName.get(u.channelSlug); return !query || `${c?.name || ""} ${u.channelSlug}`.toLowerCase().includes(query); })
    .sort((a, b) => (byName.get(a.channelSlug)?.name || a.channelSlug).localeCompare(byName.get(b.channelSlug)?.name || b.channelSlug));
  const max = Math.max(1, ...(state.usageView === "skill" ? used : channelUsage).map(u => u.total));
  const warnings = channels.filter(c => Number(c.warnings) > 0 && (!query || `${c.name || ""} ${c.slug}`.toLowerCase().includes(query)))
    .sort((a, b) => (a.name || a.slug).localeCompare(b.name || b.slug));
  // A bar's length is a CSS custom property (./skills.css), never an inline style.
  const bar = (total: number) => h("div", { class: "skills-usage-bar" }, h("span", { vars: { "--skills-usage": `${Math.max(3, Math.round(total / max * 100))}%` } }));
  const view = state.usageView;
  return [
    h("div", { class: "skills-toolbar" },
      h("div", { class: "skills-segmented" },
        h("button", { class: view === "skill" ? "active" : undefined, attrs: { type: "button" }, dataset: { action: "usage-view", view: "skill" } }, "By skill"),
        h("button", { class: view === "channel" ? "active" : undefined, attrs: { type: "button" }, dataset: { action: "usage-view", view: "channel" } }, "By channel")),
      searchBox(state, "usage-q", { label: `Search ${view === "skill" ? "skills" : "conversations"}`, placeholder: `Search ${view === "skill" ? "skills" : "conversations"}…` }),
      selectField(state, "usage-channel", state.usageChannel, [["", "every conversation"], ...channels.map(c => [c.slug, c.name || c.slug] as const)]),
      selectField(state, "usage-days", String(state.usageDays), [7, 30, 90, 365].map(d => [String(d), `last ${d} days`] as const)),
      button("load-usage", "Load"),
      h("span", { class: "spacer" })),
    r ? [
      (r.notes || []).length ? h("p", { class: "skills-note" }, h("strong", null, "How this is counted:"), ` ${(r.notes || []).join(" ")}`) : null,
      view === "skill"
        ? h("table", { class: "skills-table" },
          h("thead", null, h("tr", null, ["Skill or plugin", "Usage", "Users", "Conversations", "Last"].map(label => h("th", null, label)))),
          h("tbody", null, used.length ? used.map(u => h("tr", { dataset: { key: `used:${u.slug}` } },
            h("td", null, h("code", null, u.slug), u.inCatalog ? null : pill("not in catalog"), bar(u.total)),
            h("td", { class: "num" }, String(u.total)), h("td", { class: "num" }, String(u.users)), h("td", { class: "num" }, String(u.channels)),
            h("td", { class: "muted" }, fmtWhen(u.lastTs))))
            : h("tr", { dataset: { key: "empty" } }, h("td", { class: "muted", attrs: { colspan: 5 } }, "No matching skill use in this range."))))
        : h("table", { class: "skills-table" },
          h("thead", null, h("tr", null, ["Conversation", "Usage", "Skills used", "Last"].map(label => h("th", null, label)))),
          h("tbody", null, channelUsage.length ? channelUsage.map(u => {
            const c = byName.get(u.channelSlug);
            return h("tr", { dataset: { key: `channel:${u.channelSlug}` } },
              h("td", null, `${c?.name || u.channelSlug} `, h("span", { class: "muted" }, u.channelSlug), bar(u.total)),
              h("td", { class: "num" }, String(u.total)), h("td", { class: "num" }, String(u.skills)), h("td", { class: "muted" }, fmtWhen(u.lastTs)));
          }) : h("tr", { dataset: { key: "empty" } }, h("td", { class: "muted", attrs: { colspan: 4 } }, "No matching conversation use in this range.")))),
      r.channelSlug ? h("p", { class: "skills-note" }, h("strong", null, "Granted but never fired"), ` (${r.neverUsed.length}): `,
        r.neverUsed.length ? r.neverUsed.map((n, index) => [index ? " " : "", h("code", null, n.slug), n.via === "dependency" ? [" ", h("span", { class: "muted" }, `required by ${(n.requiredBy || []).join(", ")}`)] : null]) : "none",
        r.contextTokens != null ? ` · always-on context ~${r.contextTokens} tokens` : "") : null,
      warnings.length ? h("details", { class: "skills-context-warnings" },
        h("summary", null, `${warnings.length} conversation${warnings.length === 1 ? "" : "s"} over the skills context soft cap`),
        h("p", null, "The warning means the always-loaded skill descriptions consume more context than the limit configured in Sync settings. It does not mean a skill failed."),
        warnings.map(c => h("div", null, h("strong", null, c.name || c.slug), ` · ~${c.contextTokens} tokens`, h("br"), h("span", null, (c.warningMessages || []).join(" · "))))) : null,
    ] : h("p", { class: "skills-note" }, "Choose a range, then load usage."),
  ];
}
