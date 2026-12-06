// What every control of the Skills page does: one handler per `data-action`, each a port of the
// legacy act()/change handlers in public/admin-skills.js. Every request goes through the admin
// surface's API client (X-CG-Request, the tab's release), and every write is followed by a reload
// of what the page shows, as before.
import type { SkillDetail, SkillFile } from "../../contracts/admin-skills.ts";
import type { ActionEvent } from "../../kit/actions.ts";
import { markDirty } from "../../kit/release.ts";
import { pickerChange } from "../../views/skill-assignment-picker.ts";
import { CATALOG_FILTERS, type CatalogFilterId, NEW_SKILL_MD } from "./catalog.ts";
import { channelLabel, draftOf, isSearchId, isTab, type Page, SEARCH_BOXES, type State, withoutDrafts } from "./model.ts";
import { TOKEN_SCOPES } from "./panels.ts";

type Handler = (page: Page, action: ActionEvent) => unknown;

const enc = encodeURIComponent;
const skillPath = (page: Page, suffix = "") => `/api/skills/catalog/${enc(page.state().selected)}${suffix}`;

// A password field's value, read from the field itself (it is never part of the page's state).
const secretInput = (page: Page, id: string) => Array.from(page.root.querySelectorAll<HTMLInputElement>('input[type="password"]')).find(field => field.id === id);
function secret(page: Page, id: string): string {
  return secretInput(page, id)?.value.trim() ?? "";
}
function clearSecret(page: Page, id: string): void {
  const field = secretInput(page, id);
  if (field) field.value = "";
}

export async function loadDetail(page: Page, slug: string): Promise<void> {
  const detail = await page.api.get<SkillDetail>(`/api/skills/catalog/${enc(slug)}`);
  page.set(state => ({ detail, selected: detail.skill.slug, fileView: null, drafts: withoutDrafts(state, "grant-channel", "scope-channel") }));
}

// Commit a search box: what it holds becomes the search, and a catalog search asks the server again.
export async function commitSearch(page: Page, id: string): Promise<void> {
  if (!isSearchId(id)) return;
  const box = SEARCH_BOXES[id];
  const input = page.root.querySelector<HTMLInputElement>(`#${id}`);
  page.set(state => ({ [box.draft]: input ? input.value : state[box.draft], [box.committed]: input ? input.value : state[box.draft] } as Partial<State>));
  if (box.reload) {
    try { await page.reload(); } catch (error) { page.set({ message: "", error: (error as Error).message }); }
  }
}

const reloadAfter = async (page: Page, run: () => Promise<unknown>, ok?: string) => {
  const out = await page.withStatus(run, ok);
  await page.reload();
  return out;
};

const message = (page: Page, text: string, isError = false) => page.set({ message: isError ? "" : text, error: isError ? text : "" });

export const ACTIONS: Readonly<Record<string, Handler>> = {
  // ── the page ────────────────────────────────────────────────────────────────────────────
  refresh: page => page.enter(),
  tab: (page, action) => { if (isTab(action.data.tab ?? "")) page.showTab(action.data.tab as State["tab"]); },
  draft: (page, action) => page.set(state => ({ drafts: { ...state.drafts, [action.element.id]: action.value } })),

  // ── search boxes ────────────────────────────────────────────────────────────────────────
  "search-draft": (page, action) => {
    const id = action.element.id;
    if (isSearchId(id)) page.set({ [SEARCH_BOXES[id].draft]: action.value } as Partial<State>);
  },
  search: (page, action) => commitSearch(page, action.data.search ?? ""),

  // ── catalog ─────────────────────────────────────────────────────────────────────────────
  // A filter applies whatever is typed in the search box too: choosing one is a deliberate ask.
  filter: async (page, action) => {
    const id = action.element.id as CatalogFilterId;
    if (!Object.hasOwn(CATALOG_FILTERS, id)) return;
    page.set(state => ({ [CATALOG_FILTERS[id]]: action.value, query: state.queryDraft } as Partial<State>));
    await page.reload().catch(error => message(page, (error as Error).message, true));
  },
  "skill-enabled": (page, action) => governance(page, action, "enabled"),
  "skill-discoverable": (page, action) => governance(page, action, "discoverable"),
  "skill-mandatory": (page, action) => governance(page, action, "mandatory"),
  select: (page, action) => page.withStatus(() => loadDetail(page, action.data.slug ?? "")),
  "close-detail": page => page.set(state => ({ selected: "", detail: null, drafts: withoutDrafts(state, "grant-channel", "scope-channel") })),
  "view-file": async (page, action) => {
    const answer = await page.withStatus(() => page.api.get<{ file: SkillFile }>(`${skillPath(page, "/file")}?path=${enc(action.data.path ?? "")}`));
    if (answer) page.set({ fileView: { kind: "file", path: answer.file.path, content: answer.file.encoding === "base64" ? `(binary, ${answer.file.size} bytes)` : answer.file.content ?? "" } });
  },
  pin: (page, action) => reloadAfter(page, () => page.api.post(skillPath(page, "/pin"), { revisionNo: Number(action.data.rev) }), `Pinned revision #${action.data.rev}.`),
  unpin: page => reloadAfter(page, () => page.api.post(skillPath(page, "/pin"), { revisionNo: null }), "Following the current revision again."),
  grant: async page => {
    const state = page.state();
    const channel = draftOf(state, "grant-channel", state.profiles?.[0]?.slug ?? "");
    const target = (state.profiles || []).find(c => c.slug === channel);
    const answer = await page.withStatus(() => page.api.post<{ added: string[]; warnings?: string[] }>(`/api/skills/profile/${enc(channel)}/grant`, { slugs: [state.selected] }));
    // The grant's own warnings (over the context soft cap, a skill still awaiting review, …)
    // belong to whoever just granted it, at the moment they caused them.
    if (answer) message(page, `${answer.added.length ? `Granted ${answer.added.join(", ")} in ${target?.name || channel} (active on its next message).` : `${state.selected} was already granted in ${target?.name || channel}.`}${(answer.warnings || []).length ? ` Warning: ${(answer.warnings || []).join("; ")}.` : ""}`);
    await page.reload();
  },
  remove: async page => {
    const slug = page.state().selected;
    if (!(await page.confirm({ title: `Remove ${slug} from the catalog?`, body: "It stays out of the catalog across syncs and imports until you restore it; its revisions are kept. Conversations that grant it report it as removed.", confirmLabel: "Remove", danger: true }))) return;
    await reloadAfter(page, () => page.api.del(skillPath(page)), `Removed ${slug}.`);
  },
  restore: page => reloadAfter(page, () => page.api.post(skillPath(page, "/restore"), {}), `Restored ${page.state().selected}.`),
  "new-skill": page => page.set({ newSkill: true }),
  "cancel-new-skill": page => page.set(state => ({ newSkill: false, drafts: withoutDrafts(state, "ns-") })),
  "save-new-skill": async page => {
    const state = page.state();
    const files = [{ path: "SKILL.md", content: draftOf(state, "ns-skill", NEW_SKILL_MD) }];
    const extraPath = draftOf(state, "ns-extra-path", "").trim();
    if (extraPath) files.push({ path: extraPath, content: draftOf(state, "ns-extra", "") });
    const answer = await page.withStatus(() => page.api.post<{ skill: { slug: string } }>("/api/skills/catalog", { slug: draftOf(state, "ns-slug", "").trim(), files, note: draftOf(state, "ns-note", "") }), "Skill created.");
    if (!answer) return;
    page.set(current => ({ newSkill: false, selected: answer.skill.slug, drafts: withoutDrafts(current, "ns-") }));
    await page.reload();
  },
  "set-scope": async page => {
    const state = page.state();
    const slug = state.selected;
    const channelId = draftOf(state, "scope-channel", state.detail?.skill.channelScope || "");
    const label = channelId ? `the ${channelLabel(state, channelId)} section` : "the shared library";
    if (!(await page.confirm({ title: `Move ${slug} to ${label}?`, body: channelId ? "Only that channel gets it automatically; other conversations keep any explicit grant. The files move in the skills repository." : "Every conversation can use it; the channel it leaves keeps it as an explicit grant. The files move in the skills repository.", confirmLabel: "Move" }))) return;
    await reloadAfter(page, () => page.api.post(skillPath(page, "/scope"), { channelId }), `Moved ${slug} to ${label}.`);
  },
  "toggle-visibility": page => {
    const next = page.state().detail?.skill?.visibility === "personal" ? "org" : "personal";
    return reloadAfter(page, () => page.api.post(skillPath(page, "/visibility"), { visibility: next }), next === "personal" ? "Now a personal skill (author only)." : "Now an organization skill.");
  },
  "org-grant": page => orgGrant(page, true),
  "org-revoke": page => orgGrant(page, false),
  "publish-now": async page => {
    const answer = await page.withStatus(() => page.api.post<{ result: { published: boolean; repo?: string; branch?: string; files?: unknown[]; adopted?: boolean; reason?: string } }>(skillPath(page, "/publish"), {}));
    if (answer) {
      const r = answer.result;
      message(page, r.published ? `Published to ${r.repo}@${r.branch} (${(r.files || []).length} file(s))${r.adopted ? "; now owned by that source" : ""}.` : `Not published: ${r.reason}`, !r.published);
    }
    await page.reload();
  },

  // ── review ──────────────────────────────────────────────────────────────────────────────
  "view-rev": async (page, action) => {
    const answer = await page.withStatus(() => page.api.get<{ revision: { revisionNo: number }; files: SkillFile[] }>(`/api/skills/revisions/${enc(action.data.id ?? "")}/files?content=1`));
    if (answer) page.set({ fileView: { kind: "revision", revisionNo: answer.revision.revisionNo, files: answer.files } });
  },
  "approve-rev": async (page, action) => {
    await page.withStatus(() => page.api.post(`/api/skills/revisions/${enc(action.data.id ?? "")}/approve`, {}), "Revision approved and active.");
    page.set({ fileView: null });
    await page.reload();
  },
  "reject-rev": async (page, action) => {
    await page.withStatus(() => page.api.post(`/api/skills/revisions/${enc(action.data.id ?? "")}/reject`, { note: "rejected in the admin UI" }), "Revision rejected.");
    page.set({ fileView: null });
    await page.reload();
  },
  "view-proposal": (page, action) => {
    const proposal = (page.state().overview?.proposals || []).find(p => String(p.id) === String(action.data.id));
    if (proposal) page.set({ fileView: { kind: "proposal", id: proposal.id, files: proposal.files } });
  },
  "approve-proposal": async (page, action) => {
    await page.withStatus(() => page.api.post(`/api/skills/proposals/${enc(action.data.id ?? "")}/approve`, {}), `Proposal #${action.data.id} approved.`);
    page.set({ fileView: null });
    await page.reload();
  },
  "reject-proposal": async (page, action) => {
    await page.withStatus(() => page.api.post(`/api/skills/proposals/${enc(action.data.id ?? "")}/reject`, { note: "rejected in the admin UI" }), `Proposal #${action.data.id} rejected.`);
    page.set({ fileView: null });
    await page.reload();
  },

  // ── sources ─────────────────────────────────────────────────────────────────────────────
  "select-source": async (page, action) => {
    page.set({ sourceSelected: String(action.data.id ?? ""), sourceQuery: "", sourceQueryDraft: "", selected: "", detail: null });
    await page.reload();
  },
  "back-to-sources": page => page.set({ sourceSelected: "", sourceSkills: [], selected: "", detail: null }),
  "sync-source": async (page, action) => {
    const answer = await page.withStatus(() => page.api.post<{ result?: SyncResult }>(`/api/skills/sources/${enc(action.data.id ?? "")}/sync`, {}));
    if (answer) {
      const r = answer.result;
      message(page, r?.ok === false ? `Sync failed: ${r.error}` : `Synced: ${r?.discovered ?? r?.presentSlugs?.length ?? 0} skill(s) found, ${r?.staged ?? 0} staged, ${r?.created ?? r?.imported?.length ?? 0} new.`, r?.ok === false);
    }
    await page.reload();
  },
  "open-source": page => page.set({ sourceModal: true }),
  // The dialog's backdrop closes it too, but not a click inside its card.
  "close-source": (page, action) => {
    if (action.element.classList.contains("skills-modal") && action.event.target !== action.element) return;
    page.set(state => ({ sourceModal: false, drafts: withoutDrafts(state, "src-") }));
  },
  "add-source": async page => {
    const state = page.state();
    const kind = draftOf(state, "src-kind", "git");
    const url = draftOf(state, kind === "git" ? "src-git-url" : "src-gateway-url", "").trim();
    const secretId = kind === "git" ? "src-git-secret" : "src-gateway-secret";
    const value = secret(page, secretId);
    const answer = await page.withStatus(() => page.api.post<{ sync?: SyncResult }>("/api/skills/sources", { kind, url, label: draftOf(state, "src-label", "").trim(), mode: draftOf(state, "src-mode", "review"), ...(value ? { secret: value } : {}) }));
    if (answer) {
      const r = answer.sync;
      message(page, r?.ok === false ? `Source added, but the first sync failed: ${r.error}` : `Source added and synced (${r?.discovered ?? r?.presentSlugs?.length ?? 0} skill(s), ${r?.staged ?? 0} staged).`, r?.ok === false);
      clearSecret(page, secretId);
      page.set(current => ({ sourceModal: false, drafts: withoutDrafts(current, "src-") }));
    }
    await page.reload();
  },
  "sync-all": async page => {
    const answer = await page.withStatus(() => page.api.post<{ results: { ok: boolean }[] }>("/api/skills/sources/sync-all", {}));
    if (answer) message(page, `${answer.results.length} source(s) synced; ${answer.results.filter(x => !x.ok).length} failed.`);
    await page.reload();
  },
  "refresh-host": async page => {
    const answer = await page.withStatus(() => page.api.post<{ result: { results: { presentSlugs: unknown[] }[]; tombstoned: number; restored: number } }>("/api/skills/sources/refresh-host", {}));
    if (answer) message(page, `Host folders re-imported: ${answer.result.results.reduce((n, x) => n + x.presentSlugs.length, 0)} skill(s), ${answer.result.tombstoned} removed, ${answer.result.restored} restored.`);
    await page.reload();
  },
  "remove-source": async (page, action) => {
    if (!(await page.confirm({ title: "Remove this source?", body: "Its skills are tombstoned (kept, restorable) and no longer granted.", confirmLabel: "Remove", danger: true }))) return;
    await reloadAfter(page, () => page.api.del(`/api/skills/sources/${enc(action.data.id ?? "")}`), "Source removed.");
  },
  "source-pin": async (page, action) => {
    const id = action.data.id ?? "";
    const source = page.state().overview?.sources.find(s => String(s.id) === id);
    const pinnedRef = draftOf(page.state(), `source-pin-${id}`, source?.pinnedRef || "").trim();
    await page.withStatus(() => page.api.put(`/api/skills/sources/${enc(id)}`, { pinnedRef }), pinnedRef ? "Source pinned." : "Source unpinned.");
    page.set(state => ({ drafts: withoutDrafts(state, `source-pin-${id}`) }));
    await page.reload();
  },
  "save-source-secret": async (page, action) => {
    const id = action.data.id ?? "";
    const value = secret(page, `source-secret-${id}`);
    if (!value) { message(page, "Enter a token first.", true); return; }
    const saved = await page.withStatus(() => page.api.put(`/api/skills/sources/${enc(id)}`, { secret: value }), "Source token saved.");
    if (saved) clearSecret(page, `source-secret-${id}`);
    await page.reload();
  },
  "clear-source-secret": (page, action) => reloadAfter(page, () => page.api.put(`/api/skills/sources/${enc(action.data.id ?? "")}`, { clearSecret: true }), "Source token cleared."),
  "source-mode": (page, action) => reloadAfter(page, () => page.api.put(`/api/skills/sources/${enc(action.data.id ?? "")}`, { mode: action.value }), "Source updated."),
  "source-enabled": (page, action) => reloadAfter(page, () => page.api.put(`/api/skills/sources/${enc(action.data.id ?? "")}`, { enabled: action.checked === true }), "Source updated."),

  // ── sync settings ───────────────────────────────────────────────────────────────────────
  "save-settings": async page => {
    const state = page.state();
    const settings = state.overview?.settings || {};
    const patch = {
      skillsSyncIntervalMinutes: Number(draftOf(state, "skills-interval", String(Number(settings.syncIntervalMinutes ?? 60)))),
      skillsContextWarnTokens: Number(draftOf(state, "skills-warn", String(Number(settings.contextWarnTokens ?? 6000)))),
    };
    const saved = await page.withStatus(() => page.api.put("/api/settings", patch), "Settings saved (the sync interval applies after the next restart).");
    if (saved) page.set(current => ({ drafts: withoutDrafts(current, "skills-interval", "skills-warn") }));
    await page.reload();
  },
  "save-publish": async page => {
    const state = page.state();
    const publish = state.overview?.settings?.publish;
    const repo = draftOf(state, "pub-repo", publish?.repo ? `${publish.owner}/${publish.repo}` : "").trim();
    const patch: Record<string, string> = {
      skillsPublishRepo: repo,
      skillsPublishBranch: "main",
      skillsPublishSubpath: draftOf(state, "pub-subpath", publish?.subpath || "skills").trim(),
      skillsPublishMode: draftOf(state, "pub-mode", publish?.mode === "off" ? "off" : "commit"),
    };
    const token = secret(page, "pub-token");
    if (token) patch.skillsPublishGithubToken = token;
    const saved = await page.withStatus(() => page.api.put("/api/settings", patch), repo ? "Publishing configured." : "Publishing turned off.");
    if (saved) {
      clearSecret(page, "pub-token");
      page.set(current => ({ drafts: withoutDrafts(current, "pub-") }));
    }
    await page.reload();
  },
  "clear-publish-token": page => reloadAfter(page, () => page.api.put("/api/settings", { clearSkillsPublishGithubToken: true }), "Publishing token cleared."),
  "save-webhook": async page => {
    const value = secret(page, "hook-secret");
    if (!value) { message(page, "Enter a secret first.", true); return; }
    const saved = await page.withStatus(() => page.api.put("/api/settings", { skillsWebhookSecret: value }), "Webhook secret saved.");
    if (saved) clearSecret(page, "hook-secret");
    await page.reload();
  },
  "clear-webhook": page => reloadAfter(page, () => page.api.put("/api/settings", { clearSkillsWebhookSecret: true }), "Webhook secret cleared."),

  // ── MCP tokens ──────────────────────────────────────────────────────────────────────────
  "create-token": async page => {
    const state = page.state();
    const scopes = TOKEN_SCOPES.filter(scope => draftOf(state, `tok-scope-${scope}`, scope === "read" ? "true" : "false") === "true");
    const answer = await page.withStatus(() => page.api.post<State["newToken"]>("/api/skills/tokens", { name: draftOf(state, "tok-name", "").trim(), scopes }), "Token created — copy it now.");
    if (answer) page.set(current => ({ newToken: answer, drafts: withoutDrafts(current, "tok-") }));
    await page.reload();
  },
  "revoke-token": async (page, action) => {
    await page.withStatus(() => page.api.post(`/api/skills/tokens/${enc(action.data.id ?? "")}/revoke`, {}), "Token revoked.");
    page.set({ newToken: null });
    await page.reload();
  },
  "delete-token": (page, action) => reloadAfter(page, () => page.api.del(`/api/skills/tokens/${enc(action.data.id ?? "")}`), "Token deleted."),

  // ── templates ───────────────────────────────────────────────────────────────────────────
  "new-template": page => page.set({ editTemplate: { isNew: true, name: "", slug: "", description: "", categories: [] }, picker: { selected: [], query: "", source: "", status: "" } }),
  "template-select": (page, action) => {
    const template = page.state().overview?.templates?.find(t => t.slug === action.value);
    page.set({
      editTemplate: template ? { isNew: false, slug: template.slug, name: template.name, description: template.description || "", builtin: template.builtin, categories: template.categories || [] } : null,
      picker: { selected: [...(template?.skills || [])], query: "", source: "", status: "" },
    });
  },
  "template-field": (page, action) => {
    const field = action.data.field;
    if (field !== "name" && field !== "slug" && field !== "description") return;
    page.set(state => (state.editTemplate ? { editTemplate: { ...state.editTemplate, [field]: action.value } } : {}));
  },
  "cancel-template": page => page.set({ editTemplate: null }),
  "save-template": async page => {
    const { editTemplate: draft, picker } = page.state();
    if (!draft) return;
    const answer = await page.withStatus(() => page.api.post("/api/skills/templates", { slug: draft.slug.trim(), name: draft.name.trim(), description: draft.description.trim(), categories: [], skills: picker.selected }), "Template saved.");
    if (!answer) return;
    page.set({ editTemplate: null });
    await page.reload();
  },
  "delete-template": async (page, action) => {
    const slug = action.data.slug ?? "";
    if (!(await page.confirm({ title: `Delete template ${slug}?`, body: "Conversations that follow it keep only their own added skills afterwards.", confirmLabel: "Delete", danger: true }))) return;
    await reloadAfter(page, () => page.api.del(`/api/skills/templates/${enc(slug)}`), "Template deleted.");
  },
  "picker-query": (page, action) => { page.set(state => ({ picker: { ...state.picker, query: action.value } })); scrollPickerTop(page); },
  "picker-source": (page, action) => { page.set(state => ({ picker: { ...state.picker, source: action.value } })); scrollPickerTop(page); },
  "picker-add": (page, action) => pick(page, "add", action.data.slug ?? ""),
  "picker-remove": (page, action) => pick(page, "remove", action.data.slug ?? ""),

  // ── usage ───────────────────────────────────────────────────────────────────────────────
  "load-usage": async page => {
    const state = page.state();
    const usageChannel = draftOf(state, "usage-channel", state.usageChannel);
    const usageDays = Number(draftOf(state, "usage-days", String(state.usageDays))) || 30;
    page.set({ usageChannel, usageDays });
    const answer = await page.withStatus(() => page.api.get<{ report: State["usage"] }>(`/api/skills/usage?channel=${enc(usageChannel)}&days=${usageDays}`));
    if (answer) page.set({ usage: answer.report });
  },
  "usage-view": (page, action) => page.set({ usageView: action.data.view === "channel" ? "channel" : "skill" }),
};

interface SyncResult { ok?: boolean; error?: string; discovered?: number; presentSlugs?: unknown[]; staged?: number; created?: number; imported?: unknown[] }

async function governance(page: Page, action: ActionEvent, key: "enabled" | "discoverable" | "mandatory"): Promise<void> {
  await page.withStatus(() => page.api.post(`/api/skills/catalog/${enc(action.data.slug ?? "")}/governance`, { [key]: action.checked === true }), "Skill governance updated.");
  await page.reload().catch(error => message(page, (error as Error).message, true));
}

async function orgGrant(page: Page, grant: boolean): Promise<void> {
  const slug = page.state().selected;
  await reloadAfter(page, () => page.api.post(`/api/skills/org/${grant ? "grant" : "revoke"}`, { slugs: [slug] }), `${slug} ${grant ? "is granted" : "is no longer granted"} organization-wide.`);
}

// The picker's lists start from the top when its filters change.
function scrollPickerTop(page: Page): void {
  queueMicrotask(() => {
    for (const list of Array.from(page.root.querySelectorAll<HTMLElement>("#template-skills-picker [data-picker-active], #template-skills-picker [data-picker-available]"))) list.scrollTop = 0;
  });
}

function pick(page: Page, op: "add" | "remove", slug: string): void {
  const state = page.state();
  const catalog = state.catalogAll;
  const change = pickerChange({ skills: catalog?.skills || [], sources: catalog?.sources || [], actions: { query: "", source: "", add: "", remove: "" } }, state.picker, op, slug);
  if (!change) return;
  page.set({ picker: { ...state.picker, ...change } });
  // A pick is an unsaved change of the template's draft, like typing in its fields: the form keeps
  // the tab from reloading under it until it is saved or cancelled.
  const form = page.root.querySelector("#template-form");
  if (form) markDirty(form);
  // The clicked button moves to the other list: keep the keyboard on that skill's new button.
  queueMicrotask(() => {
    const next = Array.from(page.root.querySelectorAll<HTMLButtonElement>("#template-skills-picker [data-slug]")).find(button => button.localName === "button" && button.dataset.slug === slug);
    next?.focus({ preventScroll: true });
  });
}
