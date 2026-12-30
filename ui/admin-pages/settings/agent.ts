// Settings → Agent defaults, ported from the admin shell (public/index.html markup and the
// public/app.js agent fields of its paint/read code, the model shortcut rows and the organization
// instructions gate): the default harness and its license choice, the per-harness default model and
// effort, failover and sessions, parallel agent runs, agent instructions and memory, and the model
// shortcuts. Every per-harness row is drawn from the harness list the engine manifests carry
// (SettingsEnginesHost.harnesses), never from harness names written here; a Beta harness is
// marked, and one that cannot be the gateway default says why beside the picker.
//
// The license picker beside the default harness, the model and effort lists and the license names
// are the admin shell's (SettingsEnginesHost): its conversation editor uses the same ones, so one
// implementation answers both until that editor moves too.
//
// The plain switches, numbers and texts are declared fields (./fields.ts declaredField), painted
// and read from their keys' declarations, the schema's once the page has read it. The harness,
// license, model and effort choices, failover, the organization instructions (gated by the
// license) and the model shortcuts stay written out.
import { h } from "../../kit/dom.ts";
import type { Form, Settings, SettingsContext, SettingsHarness, SettingsSection } from "./context.ts";
import { byId, declaredField, declaredGroup, setting, settingsSection } from "./fields.ts";

const SHORTCUT_NAME = /^[a-z][a-z0-9_-]{0,23}$/;

export function agentSection(ctx: SettingsContext): SettingsSection {
  const engines = ctx.host.engines;
  const field = (span: Parameters<typeof h>[2], control: HTMLElement, ...rest: Parameters<typeof h>[2][]) => h("label", { class: "field" }, h("span", null, span), control, ...rest);
  const select = (id: string) => h("select", { attrs: { id } });
  const keepalive = declaredField(setting("sessionKeepalive", { kind: "string" }),
    { id: "set-keepalive", label: ["Warm-session keep-alive (e.g. ", h("code", null, "10m"), ", ", h("code", null, "0"), " to disable)"], placeholder: "10m", clearable: true });
  const contextWindow = declaredField(setting("contextWindow", { kind: "number", above: 0 }),
    { id: "set-ctxwindow", label: "Model context window (tokens) — used for the “ctx %” in replies", placeholder: "200000", step: 1000 });
  const maxRuns = declaredField(setting("maxConcurrentRuns", { kind: "integer", min: 1, max: 500 }),
    { id: "set-max-concurrent-runs", label: "Maximum parallel agent runs", required: true, fallback: 8 });
  const reservedRuns = declaredField(setting("reservedInteractiveRuns", { kind: "integer", min: 0, max: 499 }), {
    id: "set-reserved-interactive-runs", label: "Slots reserved for interactive requests", required: true, fallback: 2,
    hint: "Live chat messages and foreground API requests can use any free slot. Reserved slots count toward the total. Schedules and background agents share the remaining slots.",
  });
  const agentsFile = declaredField(setting("agentsFile", { kind: "boolean" }),
    { id: "set-agentsfile", label: "Write shared instructions for every harness in each channel folder", fallback: true });
  const agentMemory = declaredField(setting("agentMemory", { kind: "boolean" }),
    { id: "set-agentmemory", label: "Enable folder-scoped conversation memory", fallback: true });
  const reviewEvery = declaredField(setting("memoryReviewEvery", { kind: "number", min: 0, integer: true }),
    { id: "set-memory-review-every", label: "Turns between memory reviews (0 = off)", placeholder: "5", fallback: 5 });
  const reviewModel = declaredField(setting("memoryReviewModel", { kind: "string" }),
    { id: "set-memory-review-model", label: "Memory review model (Claude)", placeholder: "haiku", clearable: true });
  const reviewCodexModel = declaredField(setting("memoryReviewCodexModel", { kind: "string" }),
    { id: "set-memory-review-codex-model", label: "Memory review model (Codex)", clearable: true });
  const reviewNotify = declaredField(setting("memoryReviewNotify", { kind: "boolean" }),
    { id: "set-memory-review-notify", label: "Post a message when a review saves new memories", fallback: true });
  const group = declaredGroup(ctx, [keepalive, contextWindow, maxRuns, reservedRuns, agentsFile, agentMemory, reviewEvery, reviewModel, reviewCodexModel, reviewNotify]);
  const element = settingsSection("agent", "Agents", "Agent defaults",
    h("article", { class: "setcard" },
      h("h4", null, "Engine & runtime"),
      h("p", { class: "desc" }, "Conversations inherit these defaults. Manage sign-ins and API providers under ",
        h("a", { class: "lic-jump", attrs: { href: "#set-engine-licenses" } }, "Engine licenses"), "."),
      field("Default harness", h("select", { attrs: { id: "set-engine" } }),
        h("em", { class: "state", attrs: { id: "set-engine-refusals", hidden: true } })),
      h("div", { class: "setfield-grid", attrs: { id: "set-default-models" } })),
    h("article", { class: "setcard", dataset: { setkey: "session keepalive fallback context window" } },
      h("h4", null, "Failover & sessions"),
      h("label", { class: "toggle" }, h("input", { attrs: { type: "checkbox", id: "set-engine-fallback" } }), " Switch to the other harness if the first is unavailable before work starts"),
      h("label", { class: "field", attrs: { hidden: true }, dataset: { requiresSetting: "set-engine-fallback" } },
        h("span", null, "How a failover happens"),
        h("select", { attrs: { id: "set-engine-fallback-mode" } },
          h("option", { attrs: { value: "auto" } }, "Switch automatically and answer"),
          h("option", { attrs: { value: "ask" } }, "Ask in the thread first (buttons: switch / try again)")),
        h("em", { class: "state" }, ctx.host.chat?.failoverAutomatic ?? "Background, scheduled and API runs always switch automatically.")),
      h("div", { class: "setfield-grid" }, keepalive.element, contextWindow.element)),
    h("article", { class: "setcard", dataset: { setkey: "concurrency queue slots" } },
      h("h4", null, "Parallel agent runs"),
      h("p", { class: "desc" }, "This limit is separate from the running-container limit. Changes apply when saved. Extra requests wait for a free slot, and active runs finish when you lower the limit."),
      h("div", { class: "setfield-grid" }, maxRuns.element, reservedRuns.element)),
    h("article", { class: "setcard", dataset: { setkey: "system prompt memory CLAUDE.md AGENTS.md" } },
      h("h4", null, "Agent instructions"),
      agentsFile.element,
      h("label", { class: "field" },
        h("span", null, "Organization instructions · Enterprise (applied to all channels)"),
        h("textarea", { attrs: { id: "set-agents-instructions", readonly: true, rows: 4, placeholder: "e.g. You are Acme's assistant. Be concise and cite sources…" } }),
        h("small", { attrs: { id: "organization-instructions-entitlement" } }),
        h("button", { class: "ghost", attrs: { type: "button", id: "clear-organization-instructions" } }, "Clear organization instructions")),
      agentMemory.element,
      h("div", { class: "setfield-grid", attrs: { id: "set-memory-review-models" } }, reviewEvery.element, reviewModel.element, reviewCodexModel.element),
      reviewNotify.element),
    h("article", { class: "setcard" },
      h("h4", null, "Model shortcuts"),
      h("p", { class: "desc" }, "Use ", h("code", null, "@agent :astra"), " to pin a model to a thread. Add an effort such as ", h("code", null, ":high"), " to override its default."),
      h("div", { attrs: { id: "model-shortcuts-editor" } }),
      h("button", { class: "clear-tok", attrs: { type: "button", id: "add-model-shortcut", disabled: true } }, "Add shortcut")));

  const $ = <T extends Element = HTMLInputElement>(id: string) => byId<T>(element, id);
  const harness = $<HTMLSelectElement>("set-engine");
  const refusals = $<HTMLElement>("set-engine-refusals");
  const modelGrid = $<HTMLElement>("set-default-models");
  const reviewGrid = $<HTMLElement>("set-memory-review-models");
  // One default model and effort row per harness the manifests name, keyed by its own license's
  // declared settings keys (redrawn on every paint: the harness list can change with the licenses).
  let defaults: { harness: SettingsHarness; model: HTMLSelectElement; effort: HTMLSelectElement }[] = [];
  // The memory review's model per harness that declares one: the two keys this page has always
  // declared keep their fields (named here after their harness); a key any other harness declares
  // gets a plain row of its own.
  const declaredReview = new Map([[reviewModel, "memoryReviewModel"], [reviewCodexModel, "memoryReviewCodexModel"]] as const);
  let extraReview: { key: string; input: HTMLInputElement }[] = [];
  const beta = (entry: SettingsHarness) => (entry.beta ? [" ", h("small", { class: "harness-beta" }, "Beta")] : []);
  function paintHarnesses(s: Settings) {
    const list = engines?.harnesses?.() ?? [];
    defaults = list.filter(entry => entry.defaultModelKey && entry.defaultEffortKey).map(entry => ({
      harness: entry,
      model: select(`set-default-${entry.id}-model`),
      effort: select(`set-default-${entry.id}-effort`),
    }));
    modelGrid.replaceChildren(...defaults.flatMap(row => [
      field([`Default ${row.harness.shortLabel} model`, ...beta(row.harness)], row.model),
      field([`Default ${row.harness.shortLabel} effort`, ...beta(row.harness)], row.effort),
    ]));
    for (const row of defaults) {
      engines?.models(row.model, row.harness.id, s[row.harness.defaultModelKey] || "", "CLI default");
      engines?.efforts(row.model, row.effort, row.harness.id, s[row.harness.defaultEffortKey]);
    }
    // A harness none of whose licenses may be the gateway default is left out of the picker; why
    // is said beside it, in the gateway's own words.
    const refused = list.filter(entry => entry.defaultRefusal);
    refusals.textContent = refused.map(entry => entry.defaultRefusal).join(" ");
    refusals.hidden = !refused.length;
    for (const [declared, key] of declaredReview) {
      const owner = list.find(entry => entry.utilityModelKey === key);
      const caption = declared.element.querySelector("span")?.firstChild;
      if (owner && caption) caption.textContent = `Memory review model (${owner.label})`;
    }
    for (const row of extraReview) row.input.closest("label")?.remove();
    extraReview = list.filter(entry => entry.utilityModelKey && ![...declaredReview.values()].some(key => key === entry.utilityModelKey)).map(entry => {
      const input = h("input", { attrs: { type: "text", id: `set-memory-review-${entry.id}-model` } });
      input.value = String(s[entry.utilityModelKey] ?? "");
      reviewGrid.append(field([`Memory review model (${entry.label})`, ...beta(entry)], input));
      return { key: entry.utilityModelKey, input };
    });
  }
  const runs = { max: $("set-max-concurrent-runs"), reserved: $("set-reserved-interactive-runs") };
  // The run limits are required whole numbers inside their declared range: an invalid one is
  // refused by name rather than corrected.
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
    declared: group.fields,
    paint(s) {
      group.paint(s);
      // The gateway default: harness → license → "if it fails, also use" (settings engine + enginePool).
      picker = engines?.defaultPicker(harness) ?? null;
      if (picker) picker.set(s.engine || "", s.enginePool || "");
      else if (s.engine) {
        harness.replaceChildren(h("option", { attrs: { value: s.engine } }, engines?.label(s.engine) ?? s.engine));
        harness.value = s.engine;
      }
      paintHarnesses(s);
      shortcuts.replaceChildren();
      for (const [name, target] of Object.entries((s.modelShortcuts || {}) as Record<string, Settings>)) shortcutRow(name, target);
      addShortcut.disabled = false;
      $("set-engine-fallback").checked = s.engineFallback !== false;
      $<HTMLSelectElement>("set-engine-fallback-mode").value = s.engineFallbackMode || "auto";
      instructions.value = s.agentsInstructions || "";
    },
    read() {
      for (const [input, name] of [[runs.max, "Maximum parallel agent runs"], [runs.reserved, "Reserved interactive slots"]] as const) {
        if (!input.checkValidity()) throw new Error(`${name} must be a whole number between ${input.min} and ${input.max}.`);
      }
      const form: Form = {
        ...group.read(),
        ...(picker ? { engine: picker.value, enginePool: picker.pool } : { engine: harness.value }),
        modelShortcuts: readShortcuts(),
        engineEnabled: { ...(engines?.enabled() ?? {}) },
        engineFallback: $("set-engine-fallback").checked,
        engineFallbackMode: $<HTMLSelectElement>("set-engine-fallback-mode").value,
        agentsInstructions: instructions.value,
      };
      for (const row of defaults) {
        form[row.harness.defaultModelKey] = row.model.value;
        form[row.harness.defaultEffortKey] = row.effort.value;
      }
      for (const row of extraReview) form[row.key] = row.input.value.trim();
      return form;
    },
    licensed(l) {
      instructions.readOnly = l.features?.organizationInstructions !== true;
      $<HTMLElement>("organization-instructions-entitlement").textContent = instructions.readOnly
        ? "Enterprise is required to add or edit organization instructions. Saved instructions remain active; you can clear them explicitly. Channel instructions and core safety rules remain available."
        : "Organization defaults follow the existing channel and Clean-mode rules. Saved instructions remain active if the license is downgraded.";
    },
  };
}
