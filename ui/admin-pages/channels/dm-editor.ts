// One direct message's editor: its template (User, Admin or Custom), its monthly budget and, for
// Custom, the shared config editor with a license pool. A port of renderDmDetail in the legacy
// public/app.js. Save sends PUT /api/dms/:id with the template, the budget and, for Custom, the
// mode by name and the editor's values, less what a linked folder setup owns.
import { h } from "../../kit/dom.ts";
import { buildConfigEditor, type ConfigEditor } from "./config-editor.ts";
import { modeByName, withoutLinkedFields } from "./detail-model.ts";
import { type EditorContext, readBudgetInput, savebar, SELF_SAVING_CONTROLS, showBudgetStatus, trackEdits } from "./editor.ts";
import { capKey, capLabel, type ConversationMeta, type DmRow, type DmTemplates, pathForConversation } from "./model.ts";

interface WorkspaceLink { name?: string; slug?: string; channelId?: string; fields?: string[] }

export function renderDmEditor(context: EditorContext, dm: DmRow, dmTemplates: () => DmTemplates, rerender: () => void): HTMLElement {
  const { api } = context;
  const meta: ConversationMeta = dm.meta || {};
  const link = (meta.workspaceLink ?? null) as WorkspaceLink | null;
  context.dirty.clean();
  const capMetaOf = (template: string) => (template === "custom" ? dm.meta || {} : dmTemplates()[template] || {});

  const capPill = h("span", { class: "pill dm-cap cap-pill" });
  const head = h("div", { class: "dhead" },
    h("h2", null, dm.userName || dm.slug || ""), capPill, h("span", { class: "pill" }, "DM"),
    h("span", { class: "stats" }, h("code", { class: "mono" }, dm.dmUserId || dm.slug || "")));
  const paintCap = (template: string) => {
    const capMeta = capMetaOf(template);
    capPill.textContent = capLabel(capMeta);
    capPill.dataset.cap = capKey(capMeta);
  };

  const templateSelect = h("select", { class: "dm-template" },
    h("option", { attrs: { value: "user" } }, "User template"), h("option", { attrs: { value: "admin" } }, "Admin template"), h("option", { attrs: { value: "custom" } }, "Custom"));
  templateSelect.value = link ? "custom" : String(dm.template || "user");
  const editTemplate = h("a", { class: "hint" });
  editTemplate.addEventListener("click", event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    context.open(`tpl:${templateSelect.value}`);
  });
  const budget = h("input", { class: "dm-budget", attrs: { type: "number", min: "0.01", step: "any", placeholder: "Unlimited" } });
  budget.value = meta.monthlySpendingLimitUSD == null ? "" : String(meta.monthlySpendingLimitUSD);
  const budgetStatus = h("em", { class: "state dm-budget-status", attrs: { role: "status" } });
  const customBox = h("div", { class: "dm-custom" });
  const bar = savebar(context, "save-changes");
  const card = h("div", { class: "card detail-card conv-detail" },
    head,
    link ? h("p", { class: "hint" }, `Shared setup linked to ${link.name}. Edit shared settings in that source conversation; harness, model and effort remain independent.`) : null,
    h("label", { class: "field" }, h("span", null, "DM template"), templateSelect),
    editTemplate,
    h("label", { class: "field" }, h("span", null, "Monthly budget (USD) · Enterprise"), budget,
      h("em", { class: "state" }, "Blank = unlimited. Resets monthly at 00:00 UTC. Active runs may exceed the limit; unpriced usage pauses new runs until pricing is repaired. External service charges are excluded."),
      budgetStatus),
    customBox,
    bar.element);
  if (link) templateSelect.disabled = true;
  showBudgetStatus(api, budgetStatus, dm.channelId);

  let editor: ConfigEditor | null = null;
  const renderCustom = () => {
    editTemplate.hidden = templateSelect.value === "custom";
    editTemplate.textContent = templateSelect.value === "admin" ? "Edit admin DM template" : "Edit user DM template";
    editTemplate.setAttribute("href", pathForConversation("template", templateSelect.value));
    customBox.replaceChildren();
    editor = null;
    if (templateSelect.value !== "custom") return;
    editor = buildConfigEditor(context, dm.meta || {}, { storesPool: true, channelId: dm.channelId });
    customBox.append(editor.el);
    if (link) {
      for (const input of editor.el.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input,select,button")) {
        if (!input.matches(".cfg-engine,.lic-select,.lic-also input,.cfg-model,.cfg-effort")) input.disabled = true;
      }
    }
  };
  renderCustom();
  paintCap(templateSelect.value);
  templateSelect.addEventListener("change", () => { renderCustom(); paintCap(templateSelect.value); });

  let revision = 0;
  trackEdits(card, `.detail-savebar, .checks-filter, ${SELF_SAVING_CONTROLS}`, () => { revision++; bar.dirty(); });
  bar.save.addEventListener("click", async () => {
    const submitted = revision;
    bar.save.disabled = bar.discard.disabled = true;
    try {
      const template = templateSelect.value;
      // A direct message's own mode goes by name, as a channel's does; the server writes its flags.
      const values = template === "custom" && editor ? modeByName(editor.getValues()) : {};
      const body = { template, monthlySpendingLimitUSD: readBudgetInput(budget), ...withoutLinkedFields(values, link?.fields) };
      await api.put(`/api/dms/${encodeURIComponent(dm.channelId)}`, body);
      showBudgetStatus(api, budgetStatus, dm.channelId);
      dm.template = template;
      dm.meta = { ...dm.meta, monthlySpendingLimitUSD: body.monthlySpendingLimitUSD };
      await context.rowsChanged();
      if (!card.isConnected || submitted !== revision) return;
      bar.saved("Saved", 1500);
    } catch (error) {
      bar.failed(error);
    } finally {
      bar.save.disabled = bar.discard.disabled = false;
    }
  });
  bar.discard.addEventListener("click", rerender);
  return card;
}
