// Settings → Agent defaults, ported from the admin shell (public/index.html markup and the
// public/app.js agent fields of its paint/read code, the model shortcut rows and the organization
// instructions gate): the default harness and its license choice, the per-harness default model and
// effort, failover and sessions, parallel agent runs, agent instructions and memory, and the model
// shortcuts.
//
// The license picker beside the default harness, the model and effort lists and the license names
// are the admin shell's (SettingsEnginesHost): its conversation editor uses the same ones, so one
// implementation answers both until that editor moves too.
import { h } from "../../kit/dom.ts";
import type { Form, Settings, SettingsContext, SettingsSection } from "./context.ts";
import { byId, settingsSection } from "./fields.ts";

const SHORTCUT_NAME = /^[a-z][a-z0-9_-]{0,23}$/;

export function agentSection(ctx: SettingsContext): SettingsSection {
  const engines = ctx.host.engines;
  const field = (span: Parameters<typeof h>[2], control: HTMLElement, ...rest: Parameters<typeof h>[2][]) => h("label", { class: "field" }, h("span", null, span), control, ...rest);
  const select = (id: string) => h("select", { attrs: { id } });
  const element = settingsSection("agent", "Agents", "Agent defaults",
    h("article", { class: "setcard" },
      h("h4", null, "Engine & runtime"),
      h("p", { class: "desc" }, "Conversations inherit these defaults. Manage sign-ins and API providers under ",
        h("a", { class: "lic-jump", attrs: { href: "#set-engine-licenses" } }, "Engine licenses"), "."),
      field("Default harness", h("select", { attrs: { id: "set-engine" } },
        h("option", { attrs: { value: "claude" } }, "Claude Code"),
        h("option", { attrs: { value: "codex" } }, "Codex"))),
      h("div", { class: "setfield-grid" },
        field("Default Claude model", select("set-default-claude-model")),
        field("Default Claude effort", select("set-default-claude-effort")),
        field("Default Codex model", select("set-default-codex-model")),
        field("Default Codex effort", select("set-default-codex-effort")))),
    h("article", { class: "setcard", dataset: { setkey: "session keepalive fallback context window" } },
      h("h4", null, "Failover & sessions"),
      h("label", { class: "toggle" }, h("input", { attrs: { type: "checkbox", id: "set-engine-fallback" } }), " Switch to the other harness if the first is unavailable before work starts"),
      h("label", { class: "field", attrs: { hidden: true }, dataset: { requiresSetting: "set-engine-fallback" } },
        h("span", null, "How a failover happens"),
        h("select", { attrs: { id: "set-engine-fallback-mode" } },
          h("option", { attrs: { value: "auto" } }, "Switch automatically and answer"),
          h("option", { attrs: { value: "ask" } }, "Ask in the thread first (buttons: switch / try again)")),
        h("em", { class: "state" }, ctx.host.chat?.failoverAutomatic ?? "Background, scheduled and API runs always switch automatically.")),
      h("div", { class: "setfield-grid" },
        field(["Warm-session keep-alive (e.g. ", h("code", null, "10m"), ", ", h("code", null, "0"), " to disable)"],
          h("input", { attrs: { id: "set-keepalive", type: "text", placeholder: "10m" } })),
        field("Model context window (tokens) — used for the “ctx %” in replies",
          h("input", { attrs: { id: "set-ctxwindow", type: "number", min: 1000, step: 1000, placeholder: "200000" } })))),
    h("article", { class: "setcard", dataset: { setkey: "concurrency queue slots" } },
      h("h4", null, "Parallel agent runs"),
      h("p", { class: "desc" }, "This limit is separate from the running-container limit. Changes apply when saved. Extra requests wait for a free slot, and active runs finish when you lower the limit."),
      h("div", { class: "setfield-grid" },
        field("Maximum parallel agent runs", h("input", { attrs: { id: "set-max-concurrent-runs", type: "number", min: 1, max: 500, step: 1, required: true } })),
        field("Slots reserved for interactive requests", h("input", { attrs: { id: "set-reserved-interactive-runs", type: "number", min: 0, max: 499, step: 1, required: true } }),
          h("em", { class: "state" }, "Live chat messages and foreground API requests can use any free slot. Reserved slots count toward the total. Schedules and background agents share the remaining slots.")))),
    h("article", { class: "setcard", dataset: { setkey: "system prompt memory CLAUDE.md AGENTS.md" } },
      h("h4", null, "Agent instructions"),
      h("label", { class: "toggle" }, h("input", { attrs: { type: "checkbox", id: "set-agentsfile" } }), " Write shared Claude and Codex instructions in each channel folder"),
      h("label", { class: "field" },
        h("span", null, "Organization instructions · Enterprise (applied to all channels)"),
        h("textarea", { attrs: { id: "set-agents-instructions", readonly: true, rows: 4, placeholder: "e.g. You are Acme's assistant. Be concise and cite sources…" } }),
        h("small", { attrs: { id: "organization-instructions-entitlement" } }),
        h("button", { class: "ghost", attrs: { type: "button", id: "clear-organization-instructions" } }, "Clear organization instructions")),
      h("label", { class: "toggle" }, h("input", { attrs: { type: "checkbox", id: "set-agentmemory" } }), " Enable folder-scoped conversation memory"),
      h("div", { class: "setfield-grid" },
        field("Turns between memory reviews (0 = off)", h("input", { attrs: { id: "set-memory-review-every", type: "number", min: 0, step: 1, placeholder: "5" } })),
        field("Memory review model (Claude)", h("input", { attrs: { id: "set-memory-review-model", type: "text", placeholder: "haiku" } })),
        field("Memory review model (Codex)", h("input", { attrs: { id: "set-memory-review-codex-model", type: "text" } }))),
      h("label", { class: "toggle" }, h("input", { attrs: { type: "checkbox", id: "set-memory-review-notify" } }), " Post a message when a review saves new memories")),
    h("article", { class: "setcard" },
      h("h4", null, "Model shortcuts"),
      h("p", { class: "desc" }, "Use ", h("code", null, "@agent :astra"), " to pin a model to a thread. Add an effort such as ", h("code", null, ":high"), " to override its default."),
      h("div", { attrs: { id: "model-shortcuts-editor" } }),
      h("button", { class: "clear-tok", attrs: { type: "button", id: "add-model-shortcut", disabled: true } }, "Add shortcut")));

  const $ = <T extends Element = HTMLInputElement>(id: string) => byId<T>(element, id);
  const harness = $<HTMLSelectElement>("set-engine");
  const defaults = [["claude", "Claude"], ["codex", "Codex"]].map(([engine, name]) => ({
    engine,
    effortField: `default${name}Effort`,
    modelField: `default${name}Model`,
    model: $<HTMLSelectElement>(`set-default-${engine}-model`),
    effort: $<HTMLSelectElement>(`set-default-${engine}-effort`),
  }));
  const runs = { max: $("set-max-concurrent-runs"), reserved: $("set-reserved-interactive-runs") };
  const instructions = $<HTMLTextAreaElement>("set-agents-instructions");
  let picker: ReturnType<NonNullable<typeof engines>["defaultPicker"]> = null;

  // ── Model shortcuts: a name, the license it pins and that license's model. ─────────────────
  const shortcuts = $<HTMLElement>("model-shortcuts-editor");
  const addShortcut = $<HTMLButtonElement>("add-model-shortcut");
  function shortcutRow(name = "", target: Settings = {}) {
    const nameInput = h("input", { class: "shortcut-name", attrs: { type: "text", maxlength: 24, placeholder: "astra" }, aria: { label: "Shortcut name" } });
    const engineSelect = h("select", { class: "shortcut-engine", aria: { label: "Harness" } },
      (engines?.choices() ?? []).map(choice => h("option", { attrs: { value: choice.id } }, choice.label)));
    const modelSelect = h("select", { class: "shortcut-model", aria: { label: "Model" } });
    const remove = h("button", { class: "clear-tok shortcut-remove", attrs: { type: "button" } }, "Remove");
    if (target.engine && ![...engineSelect.options].some(option => option.value === target.engine)) {
      engineSelect.append(h("option", { attrs: { value: target.engine } }, `${engines?.label(target.engine) ?? target.engine} (disabled)`));
    }
    engineSelect.value = target.engine || engineSelect.options[0]?.value || "claude";
    const fillModels = (value = "") => {
      const options = [...(engines?.shortcutModels(engineSelect.value) ?? [])];
      if (value && !options.some(option => option.value === value)) options.push({ value, label: value });
      modelSelect.replaceChildren(...options.map(option => h("option", { attrs: { value: option.value } }, option.label)));
      modelSelect.value = value && options.some(option => option.value === value) ? value : (options[0]?.value || "");
    };
    nameInput.value = name;
    fillModels(target.model);
    engineSelect.addEventListener("change", () => fillModels());
    const row = h("div", { class: "model-shortcut-row" }, nameInput, engineSelect, modelSelect, remove);
    remove.addEventListener("click", () => { row.remove(); ctx.markDirty(); });
    shortcuts.append(row);
  }
  addShortcut.addEventListener("click", () => { shortcutRow(); ctx.markDirty(); });
  function readShortcuts() {
    const read: Record<string, { engine: string; model: string }> = {};
    for (const row of shortcuts.querySelectorAll(".model-shortcut-row")) {
      const name = row.querySelector<HTMLInputElement>(".shortcut-name")!.value.trim().toLowerCase();
      if (!SHORTCUT_NAME.test(name)) throw new Error(`Invalid model shortcut name: ${name || "(blank)"}`);
      if (Object.hasOwn(read, name)) throw new Error(`Duplicate model shortcut: ${name}`);
      read[name] = { engine: row.querySelector<HTMLSelectElement>(".shortcut-engine")!.value, model: row.querySelector<HTMLSelectElement>(".shortcut-model")!.value };
    }
    return read;
  }

  $<HTMLButtonElement>("clear-organization-instructions").addEventListener("click", () => {
    instructions.value = "";
    instructions.dispatchEvent(new Event("input", { bubbles: true }));
  });

  return {
    sec: "agent",
    element,
    paint(s) {
      $("set-keepalive").value = s.sessionKeepalive || "";
      $("set-ctxwindow").value = s.contextWindow || "";
      // The gateway default: harness → license → "if it fails, also use" (settings engine + enginePool).
      picker = engines?.defaultPicker(harness) ?? null;
      if (picker) picker.set(s.engine || "", s.enginePool || "");
      else if (s.engine) harness.value = s.engine;
      for (const row of defaults) {
        engines?.models(row.model, row.engine, s[row.modelField] || "", "CLI default");
        engines?.efforts(row.model, row.effort, row.engine, s[row.effortField]);
      }
      shortcuts.replaceChildren();
      for (const [name, target] of Object.entries((s.modelShortcuts || {}) as Record<string, Settings>)) shortcutRow(name, target);
      addShortcut.disabled = false;
      $("set-engine-fallback").checked = s.engineFallback !== false;
      $<HTMLSelectElement>("set-engine-fallback-mode").value = s.engineFallbackMode || "auto";
      runs.max.value = String(s.maxConcurrentRuns ?? 8);
      runs.reserved.value = String(s.reservedInteractiveRuns ?? 2);
      $("set-agentsfile").checked = s.agentsFile !== false;
      instructions.value = s.agentsInstructions || "";
      $("set-agentmemory").checked = s.agentMemory !== false;
      $("set-memory-review-every").value = String(s.memoryReviewEvery ?? 5);
      $("set-memory-review-model").value = s.memoryReviewModel || "";
      $("set-memory-review-codex-model").value = s.memoryReviewCodexModel || "";
      $("set-memory-review-notify").checked = s.memoryReviewNotify !== false;
    },
    read() {
      for (const [input, name] of [[runs.max, "Maximum parallel agent runs"], [runs.reserved, "Reserved interactive slots"]] as const) {
        if (!input.checkValidity()) throw new Error(`${name} must be a whole number between ${input.min} and ${input.max}.`);
      }
      const form: Form = {
        sessionKeepalive: $("set-keepalive").value,
        contextWindow: Number($("set-ctxwindow").value) || undefined,
        ...(picker ? { engine: picker.value, enginePool: picker.pool } : { engine: harness.value }),
        modelShortcuts: readShortcuts(),
        engineEnabled: { ...(engines?.enabled() ?? {}) },
        engineFallback: $("set-engine-fallback").checked,
        engineFallbackMode: $<HTMLSelectElement>("set-engine-fallback-mode").value,
        maxConcurrentRuns: Number(runs.max.value),
        reservedInteractiveRuns: Number(runs.reserved.value),
        agentsFile: $("set-agentsfile").checked,
        agentsInstructions: instructions.value,
        agentMemory: $("set-agentmemory").checked,
        memoryReviewEvery: Number($("set-memory-review-every").value),
        memoryReviewModel: $("set-memory-review-model").value,
        memoryReviewCodexModel: $("set-memory-review-codex-model").value,
        memoryReviewNotify: $("set-memory-review-notify").checked,
      };
      for (const row of defaults) {
        form[row.modelField] = row.model.value;
        form[row.effortField] = row.effort.value;
      }
      return form;
    },
    licensed(l) {
      instructions.readOnly = l.features?.organizationInstructions !== true;
      $<HTMLElement>("organization-instructions-entitlement").textContent = instructions.readOnly
        ? "Enterprise is required to add or edit organization instructions. Saved instructions remain active; you can clear them explicitly. Channel instructions and core safety rules remain available."
        : "Organization defaults follow the existing channel and Lean-mode rules. Saved instructions remain active if the license is downgraded.";
    },
  };
}
