// The editor a conversation template and a custom direct message share: mode, Auto and Clean,
// network, Cloud MCP, skill template and skills, harness, model and effort. A port of
// buildConfigEditor in the legacy public/app.js. A custom direct message also stores a license pool.
import { h } from "../../kit/dom.ts";
import { accessGrantSkillOptions, accessGrantSkillSelection, isProfile, type McpEntry, MODE_PREVIEW_FLAGS, type Profile } from "./detail-model.ts";
import { capCard, checkboxList, checkedValues, type EditorContext, fillSkillTemplateSelect, type LicensePicker, mcpBox, type RuntimeControls, toggleRow, wireChecksTools } from "./editor.ts";
import { type ConversationMeta, profileOf } from "./model.ts";

export interface ConfigEditor {
  readonly el: HTMLElement;
  getValues(): Record<string, unknown>;
}

const effortOptions = () => [["", "default"], ["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "xhigh"]]
  .map(([value, label]) => h("option", { attrs: { value } }, label));

export function buildConfigEditor(context: EditorContext, cfg: ConversationMeta = {}, { storesPool = false, channelId = "" } = {}): ConfigEditor {
  const { api, host } = context;
  const auto = h("input", { class: "cfg-auto", attrs: { type: "checkbox" } });
  const clean = h("input", { class: "cfg-clean", attrs: { type: "checkbox" } });
  const profile = h("select", { class: "cfg-profile", attrs: { hidden: true }, aria: { hidden: true } },
    h("option", { attrs: { value: "read" } }, "Read-only"), h("option", { attrs: { value: "worker" } }, "Worker"), h("option", { attrs: { value: "admin" } }, "Admin"));
  const admin = h("input", { class: "cfg-admin", attrs: { type: "checkbox", hidden: true } });
  const bash = h("input", { class: "cfg-bash", attrs: { type: "checkbox", hidden: true } });
  const network = h("input", { class: "cfg-network", attrs: { type: "checkbox" } });
  const caps = [
    capCard("read", "Read-only", "Reads files. Changes need approval."),
    capCard("worker", "Worker", "Runs commands and edits files in this channel’s folder only."),
    capCard("admin", "Admin", "Admins can use all tools. Other members use Worker.", true),
  ];
  const mcpsCount = h("span", { class: "checks-count cfg-mcps-count" });
  const mcpsFilter = h("input", { class: "checks-filter cfg-mcps-filter", attrs: { type: "search", placeholder: "Filter servers…", autocomplete: "off" } });
  const mcpsBox = h("div", { class: "cfg-mcps checks" });
  const templateSelect = h("select", { class: "cfg-skill-template" }, h("option", { attrs: { value: "" } }, "none"));
  const templateState = h("em", { class: "state cfg-skill-template-state" });
  const skillsCount = h("span", { class: "checks-count cfg-skills-count" });
  const skillsFilter = h("input", { class: "checks-filter cfg-skills-filter", attrs: { type: "search", placeholder: "Filter skills…", autocomplete: "off" } });
  const skillsBox = h("div", { class: "cfg-skills checks", dataset: { kind: "s" } });
  const harness = h("select", { class: "cfg-engine" }, h("option", { attrs: { value: "" } }, "Default (global setting)"));
  const modelSelect = h("select", { class: "cfg-model" });
  const effortLabel = h("span", { class: "cfg-effort-label" }, "Effort");
  const effortSelect = h("select", { class: "cfg-effort" }, effortOptions());

  const el = h("div", { class: "cfg-editor" },
    h("div", { class: "mode-layout" },
      h("div", null, h("p", { class: "fldlab" }, "Mode"), h("div", { class: "cap-cards cfg-capcards" }, caps)),
      h("div", { class: "mode-options" }, h("p", { class: "fldlab" }, "Special modes"),
        toggleRow(auto, "Auto", "Approve tool requests automatically. Enables Worker in Read-only mode."),
        toggleRow(clean, "Clean", "Bare model without skills or connectors. In Admin mode, applies to non-admins."))),
    profile, admin, bash,
    toggleRow(network, "Network egress", "Allow outbound network requests.", "cfg-network-wrap"),
    h("p", { class: "fldlab cfg-section" }, "Tools"),
    h("div", { class: "grid grid-2" },
      h("div", { class: "col tools-col" },
        h("div", { class: "checks-head" }, h("h4", null, "MCP servers"), mcpsCount), mcpsFilter, mcpsBox),
      h("div", { class: "col tools-col" },
        h("label", { class: "field" }, h("span", null, "Skill template ", h("em", { class: "state" }, "· follows updates from Skills")), templateSelect, templateState),
        h("div", { class: "checks-head" }, h("h4", null, "Additional skills"), skillsCount), skillsFilter, skillsBox)),
    h("p", { class: "fldlab cfg-section" }, "Runtime"),
    h("div", { class: "grid grid-2" },
      h("label", { class: "field" }, h("span", null, "Harness"), harness),
      h("label", { class: "field" }, h("span", null, "Model"), modelSelect),
      h("label", { class: "field" }, effortLabel, effortSelect)));

  const mcps = mcpBox(api, mcpsBox, mcpsCount, { connections: (cfg.allowedMcps as McpEntry[] | undefined) ?? [] });
  const catalog = host.skillCatalog?.() ?? { skills: [], personal: [] };
  const skillOptions = accessGrantSkillOptions(catalog.skills, (cfg.skills as unknown[] | undefined) ?? [], { personal: catalog.personal });
  checkboxList(skillsBox, skillOptions, accessGrantSkillSelection(skillOptions, (cfg.skills as unknown[] | undefined) ?? []));
  wireChecksTools(mcpsBox, mcpsFilter, mcpsCount);
  wireChecksTools(skillsBox, skillsFilter, skillsCount);
  fillSkillTemplateSelect(templateSelect, context.skillTemplates(), String(cfg.skillTemplate || ""), templateState);

  // Harness → license (→ "if it fails, also use" where a pool is stored). Its value is the engine
  // id, "" the gateway default.
  let runtime: RuntimeControls | null = null;
  const engine: LicensePicker = host.licensePicker?.({
    harnessSelect: harness,
    engine: String(cfg.engine || ""),
    pool: storesPool ? String(cfg.licensePool || "") : "",
    allowPool: storesPool,
    channelIds: [channelId],
    onChange: () => {
      runtime?.engineChanged();
      void mcps.show();
    },
  }) ?? { value: String(cfg.engine || ""), pool: storesPool ? String(cfg.licensePool || "") : "", repaint() {} };
  void mcps.show();
  // A conversation's editor reads its choices from the settings layer; a template keeps the lists.
  runtime = host.runtimeControls?.({ channelId, engine, modelSelect, effortSelect, effortLabel, model: String(cfg.model || ""), effort: String(cfg.effort || "") }) ?? null;
  modelSelect.addEventListener("change", () => runtime?.modelChanged());

  // Mode cards → the hidden flag checkboxes (the same mapping and copy as a channel's Access tab).
  admin.checked = Boolean(cfg.adminMode);
  bash.checked = Boolean(cfg.allowBash);
  auto.checked = Boolean(cfg.autoMode);
  clean.checked = Boolean(cfg.cleanMode);
  network.checked = Boolean(cfg.allowNetwork);
  const applyProfile = (value: Profile) => {
    profile.value = value;
    for (const card of caps) card.classList.toggle("sel", card.dataset.cap === value);
    const flags = MODE_PREVIEW_FLAGS[value];
    admin.checked = flags.adminMode;
    bash.checked = flags.allowBash;
    if (value === "read") auto.checked = false;
  };
  applyProfile(profileOf(cfg));
  for (const card of caps) {
    card.addEventListener("click", () => {
      if (!isProfile(card.dataset.cap ?? "")) return;
      applyProfile(card.dataset.cap as Profile);
      // A card flips the hidden checkboxes without a change event: tell the host's dirty tracking.
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  auto.addEventListener("change", () => { if (auto.checked && profile.value === "read") applyProfile("worker"); });

  return {
    el,
    getValues: () => ({
      skills: checkedValues(skillsBox),
      skillTemplate: templateSelect.value,
      allowedMcps: mcps.selected("connections"),
      engine: engine.value,
      ...(storesPool ? { licensePool: engine.pool } : {}),
      model: modelSelect.value,
      effort: effortSelect.value,
      adminMode: admin.checked,
      allowBash: bash.checked,
      allowNetwork: network.checked,
      autoMode: auto.checked,
      cleanMode: clean.checked,
    }),
  };
}
