// Controls the Settings sections share, ported from the admin shell (public/admin-view.js
// attachReveal/tokenValue, the "clear" token toggles and the chip editor of public/app.js).
//
// A write-only field shows a mask of its stored value (its last four characters) and sends nothing
// unless the admin typed a new value; the eye button fetches the stored value once through the
// shell's re-check and keeps it only in the field's value property, never in an attribute.
//
// A declared field (declaredField) is a control drawn, painted and read from a settings key's
// declaration (context.ts SettingDescriptor) instead of by hand.
import { type Child, h, svg } from "../../kit/dom.ts";
import type { Form, RichText, SettingDescriptor, SettingListing, Settings, SettingsContext, SettingWrite } from "./context.ts";

export function tokenState(has: unknown, last4: unknown = ""): string {
  return has ? (last4 ? `set · ••••${last4}` : "set") : "not set";
}

function maskToken(token: string): string {
  const value = String(token || "");
  if (!value) return "";
  if (value.length <= 6) return "•".repeat(value.length);
  const dots = Math.min(12, Math.max(4, value.length - 7));
  return value.slice(0, 3) + "•".repeat(dots) + value.slice(-4);
}
const maskFromLast4 = (last4: string) => `${"•".repeat(8)}${last4 || ""}`;

const eye = (off: boolean) => svg("svg", { attrs: { viewBox: "0 0 16 16", width: 16, height: 16, fill: "none", stroke: "currentColor", "stroke-width": 1.5 }, aria: { hidden: true } },
  off
    ? svg("path", { attrs: { d: "M6.4 3.7A6.7 6.7 0 0 1 8 3.5c4.5 0 7 4.5 7 4.5a12.4 12.4 0 0 1-2 2.5M3.4 4.8A12.4 12.4 0 0 0 1 8s2.5 4.5 7 4.5a6.7 6.7 0 0 0 2.5-.5M2 2l12 12" } })
    : [svg("path", { attrs: { d: "M1 8s2.5-4.5 7-4.5S15 8 15 8s-2.5 4.5-7 4.5S1 8 1 8Z" } }), svg("circle", { attrs: { cx: 8, cy: 8, r: 2 } })]);

export interface SecretSpec { has: boolean; last4: string; fetch: (() => Promise<string>) | null }
export interface SecretField {
  // Show a newly painted stored state (forgets anything typed or revealed).
  set(spec: SecretSpec): void;
  // The value the admin typed, or "" (nothing to send).
  value(): string;
}

// Turn a password input into a write-only secret field with a reveal button.
export function secretField(input: HTMLInputElement, ctx: Pick<SettingsContext, "info">): SecretField {
  let spec: SecretSpec = { has: false, last4: "", fetch: null };
  let full = "", dirty = false, revealed = false;
  const button = h("button", { class: "reveal-btn", attrs: { type: "button", tabindex: -1 } });
  const wrap = h("span", { class: "reveal-wrap" });
  input.replaceWith(wrap);
  wrap.append(input, button);

  function paint() {
    if (dirty) input.type = revealed ? "text" : "password";
    else if (spec.has) {
      input.type = "text";
      input.value = revealed && full ? full : full ? maskToken(full) : maskFromLast4(spec.last4);
    } else {
      input.type = revealed ? "text" : "password";
      input.value = "";
    }
    button.replaceChildren(eye(revealed));
    button.title = revealed ? "Hide" : "Reveal";
    button.setAttribute("aria-label", button.title);
  }
  button.addEventListener("click", async () => {
    if (!revealed && spec.has && !full && spec.fetch) {
      button.disabled = true;
      try { full = await spec.fetch(); }
      catch (error) {
        const message = (error as Error)?.message;
        if (message) await ctx.info({ title: "Couldn't reveal", body: message, confirmOnly: true, confirmLabel: "OK" });
        button.disabled = false;
        return;
      }
      button.disabled = false;
      if (!full) return;
    }
    revealed = !revealed;
    paint();
  });
  input.addEventListener("focus", () => { if (!dirty && full && !revealed) input.select(); });
  input.addEventListener("input", () => {
    if (!dirty) { dirty = true; input.dataset.dirty = "1"; }
    input.type = revealed ? "text" : "password";
  });
  input.addEventListener("blur", () => {
    if (dirty && !input.value.trim()) { dirty = false; input.dataset.dirty = ""; paint(); }
  });
  paint();
  return {
    set(next) {
      spec = { has: Boolean(next.has), last4: next.last4 || "", fetch: next.fetch };
      full = ""; dirty = false; revealed = false;
      input.dataset.dirty = "";
      paint();
    },
    value: () => (dirty && input.value.trim() ? input.value.trim() : ""),
  };
}

// The "clear" buttons arm a pending delete that applies on Save. Toggling is visual until the save
// reads the armed state; a repaint disarms every one.
export function disarmClear(button: Element) {
  button.classList.remove("armed");
  button.textContent = "clear";
  (button as HTMLElement).title = "Remove this saved token when you save";
}
export function clearToggle(button: HTMLButtonElement, markDirty: () => void) {
  // The button sits inside the field's <label>: preventDefault stops the click focusing the input.
  button.addEventListener("click", event => {
    event.preventDefault();
    const armed = button.classList.toggle("armed");
    button.textContent = armed ? "clear ✓" : "clear";
    button.title = armed ? "This saved token will be removed when you save" : "Remove this saved token when you save";
    markDirty();
  });
}
export const isArmed = (button: Element) => button.classList.contains("armed");

// A chip editor backed by a hidden input holding the comma-separated list the save reads. Enter or
// a comma adds a chip, × or Backspace in the empty input removes one.
export function chipEditor(container: HTMLElement, hidden: HTMLInputElement, markDirty: () => void) {
  const input = container.querySelector<HTMLInputElement>(".chip-input")!;
  const values = () => [...container.querySelectorAll<HTMLElement>(".c")].map(chip => chip.dataset.val ?? "");
  const serialize = () => { hidden.value = values().join(", "); };
  const chip = (value: string) => h("span", { class: "c", dataset: { val: value } },
    value, " ", h("button", { class: "chip-x", attrs: { type: "button" }, aria: { label: `Remove ${value}` } }, "×"));
  function add(text: string) {
    const existing = new Set(values());
    let added = false;
    for (const value of String(text).split(",").map(part => part.trim()).filter(Boolean)) {
      if (existing.has(value)) continue;
      existing.add(value);
      container.insertBefore(chip(value), input);
      added = true;
    }
    if (added) { serialize(); markDirty(); }
  }
  input.addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === ",") { event.preventDefault(); add(input.value); input.value = ""; }
    else if (event.key === "Backspace" && !input.value) {
      const chips = container.querySelectorAll(".c");
      if (chips.length) { chips[chips.length - 1].remove(); serialize(); markDirty(); }
    }
  });
  input.addEventListener("blur", () => { if (input.value.trim()) { add(input.value); input.value = ""; } });
  container.addEventListener("click", event => {
    const remove = (event.target as Element).closest(".chip-x");
    if (remove) { remove.closest(".c")?.remove(); serialize(); markDirty(); }
    else if (event.target === container) input.focus();
  });
  return {
    // Render the chips from the hidden input (after a paint).
    render() {
      for (const old of [...container.querySelectorAll(".c")]) old.remove();
      const raw = hidden.value || "";
      for (const value of raw.split(",").map(part => part.trim()).filter(Boolean)) container.insertBefore(chip(value), input);
    },
  };
}

// The element with this id inside `root` (a section's own controls).
export function byId<T extends Element = HTMLInputElement>(root: ParentNode, id: string): T {
  const found = root.querySelector<T>(`#${id}`);
  if (!found) throw new Error(`Settings control #${id} is missing`);
  return found;
}

// Fill a <select> with one option per value (its own label), and select `current`.
export function fillOptions(select: HTMLSelectElement, values: readonly { value: string; label: string }[], current: string) {
  select.replaceChildren(...values.map(({ value, label }) => h("option", { attrs: { value } }, label)));
  select.value = current;
}

// A category of the page: its heading and cards.
export const settingsSection = (sec: string, group: string, title: string, ...cards: Child[]) =>
  h("section", { class: "setsec", attrs: { id: `set-${sec}` }, dataset: { sec, group }, aria: { labelledby: `set-${sec}-h` } },
    h("header", { class: "setsec-head" }, h("h3", { attrs: { id: `set-${sec}-h` } }, title)),
    ...cards);

// A feature card's head: its title and the switch that shows its fields.
export const featureHead = (title: Child, id: string, label: string) => h("header", { class: "feature-head" },
  h("h4", null, title),
  h("label", { class: "feature-switch" },
    h("input", { attrs: { type: "checkbox", id }, aria: { label } }),
    h("span", { class: "setcard-state" })));

// Help text as nodes: strings are text, code/strong/em parts their element, a live part an element
// the caller fills from each settings answer (found by its id).
export function rich(text: RichText): Child {
  if (typeof text === "string") return text;
  if (Array.isArray(text)) return (text as readonly RichText[]).map(rich);
  const part = text as Exclude<RichText, string | readonly RichText[]>;
  if ("live" in part) return h(part.code ? "code" : "span", { attrs: { id: part.id } });
  if ("code" in part) return h("code", null, part.code);
  if ("strong" in part) return h("strong", null, part.strong);
  return h("em", null, part.em);
}

// Every live part of a help text, to repaint them from a settings answer.
export function liveParts(text: RichText): { live(settings: Settings): string; id: string }[] {
  if (typeof text === "string") return [];
  if (Array.isArray(text)) return (text as readonly RichText[]).flatMap(liveParts);
  return "live" in (text as object) ? [text as { live(settings: Settings): string; id: string }] : [];
}

// A value in a settings answer by dot path ("teams.meetingTranscripts.enabled").
export function readPath(settings: Settings | null | undefined, path: string): unknown {
  let value: unknown = settings;
  for (const key of path.split(".")) {
    if (value === null || typeof value !== "object") return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

// Put a value into a form by dot path, creating the nested objects on the way.
export function writePath(form: Form, path: string, value: unknown) {
  const keys = path.split(".");
  let at: Record<string, unknown> = form;
  for (const key of keys.slice(0, -1)) {
    const next = at[key];
    at = at[key] = next && typeof next === "object" ? next as Record<string, unknown> : {};
  }
  at[keys[keys.length - 1]] = value;
}

// ── Declared fields ──────────────────────────────────────────────────────────────────────────
// One control per settings key, drawn, painted and read from the key's declaration: a boolean is a
// check box, a choice a select, an integer or number a number input with the declared range, a
// string a text input, a list the chip editor and a secret the write-only secretField (its stored
// state from the declared listing paths, the reveal by name through the shell's re-check, the
// clear button for the declared clear flag). A section passes the labels and help text (page copy:
// the settings table holds no UI words) and its own declaration of the key; the schema's
// declaration, once the page read it, replaces that one at each paint. A key the schema declares as
// `applies: "restart"` shows RESTART_NOTE beside its label (a `.state` part, so the settings search
// leaves it out of the field's name).
//
// A control a section keeps writing out by hand (a security switch with its own markup, a composite
// card) can still take its stored state and its restart note from the schema: declaredValue and
// restartNote.

export const RESTART_NOTE = "Takes effect after a restart";

// Show RESTART_NOTE at the end of a caption while the declaration says the key counts only after a
// restart, and take it away otherwise. Repeated calls keep one note.
export function restartNote(caption: HTMLElement, declared: Pick<SettingDescriptor, "applies"> | null | undefined) {
  const note = [...caption.children].find(child => (child as Element).classList?.contains("restart-note")) as HTMLElement | undefined;
  if (declared?.applies === "restart") { if (!note) caption.append(h("small", { class: "state restart-note" }, RESTART_NOTE)); }
  else note?.remove();
}

// A hand-written control's stored value: at the listing path the schema declares for its key, or
// under the key's own name when the schema declares none (no schema read, or a key it lists as a
// secret's presence or not at all).
export function declaredValue(declared: SettingDescriptor | null | undefined, name: string, settings: Settings): unknown {
  const listing = declared?.name === name ? declared.listing : null;
  return readPath(settings, listing && listing !== "omitted" && "path" in listing ? listing.path : name);
}

// A section's own declaration of a key (the schema's replaces it when the page could read one).
export const setting = (name: string, write: SettingWrite, listing: SettingListing = { path: name }, secret?: SettingDescriptor["secret"]): SettingDescriptor =>
  secret ? { name, write, listing, secret } : { name, write, listing };

type ControlKind = "toggle" | "choice" | "number" | "string" | "list" | "secret";
function controlKind(write: SettingWrite | undefined): ControlKind | null {
  switch (write?.kind) {
    case "boolean": return "toggle";
    case "choice": return "choice";
    case "integer": case "number": return "number";
    case "string": return "string";
    case "list": return "list";
    case "secret": return "secret";
    default: return null;
  }
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

// The declarations of a GET /api/settings/schema answer by key. Anything that is not a declaration
// is left out (an older or partial answer), and only the facts a control reads are kept.
export function schemaIndex(answer: unknown): ReadonlyMap<string, SettingDescriptor> {
  const index = new Map<string, SettingDescriptor>();
  const fields = answer && typeof answer === "object" ? (answer as { fields?: unknown }).fields : null;
  for (const raw of Array.isArray(fields) ? fields : []) {
    if (!raw || typeof raw !== "object") continue;
    const field = raw as Record<string, any>;
    const listing = field.listing === "omitted" ? "omitted"
      : field.listing && typeof field.listing.path === "string" ? { path: field.listing.path as string }
        : field.listing && typeof field.listing.has === "string"
          ? (typeof field.listing.last4 === "string" ? { has: field.listing.has as string, last4: field.listing.last4 as string } : { has: field.listing.has as string })
          : null;
    const write = field.write;
    if (typeof field.name !== "string" || !listing || !write || typeof write !== "object" || typeof write.kind !== "string") continue;
    const clean: SettingWrite = { kind: write.kind };
    for (const key of ["min", "above", "max", "maxLength"] as const) if (finite(write[key])) clean[key] = write[key];
    if (write.integer === true) clean.integer = true;
    if (typeof write.clear === "string" && write.clear) clean.clear = write.clear;
    if (Array.isArray(write.values)) clean.values = write.values.filter((value: unknown) => typeof value === "string");
    const descriptor: SettingDescriptor = { name: field.name, listing, write: clean };
    if (["live", "next-turn", "reconnect", "container", "restart"].includes(field.applies)) descriptor.applies = field.applies;
    if (["revealable", "write-only", "hash"].includes(field.secret)) descriptor.secret = field.secret;
    index.set(field.name, descriptor);
  }
  return index;
}

// The declaration a control follows: the schema's when it declares the same kind of control (its
// listing in the shape that control reads), otherwise the section's own. Either way the control's
// kind is the one it was drawn as.
function merged(own: SettingDescriptor, declared: SettingDescriptor | null): SettingDescriptor {
  if (!declared || declared.name !== own.name) return own;
  const kind = controlKind(own.write);
  const write = controlKind(declared.write) === kind ? declared.write : own.write;
  const listing = declared.listing !== "omitted" && (kind === "secret" ? "has" in declared.listing : "path" in declared.listing) ? declared.listing : own.listing;
  const out: SettingDescriptor = { name: own.name, listing, write };
  const applies = declared.applies ?? own.applies;
  if (applies) out.applies = applies;
  const secret = kind === "secret" ? declared.secret ?? own.secret : own.secret;
  if (secret) out.secret = secret;
  return out;
}

// The plain text of a label (for the Save bar's list of what waits for a restart).
function textOf(child: Child): string {
  if (child === null || child === undefined || typeof child === "boolean") return "";
  if (typeof child === "string" || typeof child === "number") return String(child);
  if (Array.isArray(child)) return (child as readonly Child[]).map(textOf).join("");
  return (child as Node).textContent ?? "";
}

export interface DeclaredFieldOptions {
  // The control's id (kept from the hand-written markup: search, navigation and tests find it).
  id: string;
  label: Child;
  // Help under the control.
  hint?: Child;
  // How a boolean is drawn: a toggle row (default), a check row, or a feature card's switch
  // (header.feature-head with `title`, the label being the switch's accessible name).
  look?: "toggle" | "check" | "switch";
  title?: Child;
  placeholder?: string;
  maxlength?: number;
  autocomplete?: string;
  // A number's step when the declaration does not make it whole, and a value the browser requires.
  step?: number;
  required?: boolean;
  // A text control left blank sends the empty string (the stored value is cleared, the default
  // applies) instead of nothing.
  clearable?: boolean;
  // A choice's options with their labels (page copy); without them, the declared values.
  options?: readonly { value: string; label: string }[];
  // Painted when the answer holds no value. A text or choice control left blank sends it.
  fallback?: string | number | boolean;
  // A secret's state line (the em beside its label) and clear button ids, and the state line's
  // wording when it is not "set · ••••1234" / "not set".
  stateId?: string;
  clearId?: string;
  stateText?(has: boolean, last4: string, settings: Settings): string;
  // A secret's reveal and dialogs, and the edits a chip editor or clear button marks.
  ctx?: Partial<Pick<SettingsContext, "info" | "markDirty" | "reveal">>;
}

export interface DeclaredField {
  readonly name: string;
  // The label as plain text.
  readonly title: string;
  readonly element: HTMLElement;
  // Follow the schema's declaration of the key (null: the section's own).
  declare(declared: SettingDescriptor | null): void;
  paint(settings: Settings): void;
  // The PUT /api/settings field(s) the control sends; nothing when it has nothing to send.
  read(): Form;
}

export function declaredField(own: SettingDescriptor, options: DeclaredFieldOptions): DeclaredField {
  const kind = controlKind(own.write);
  if (!kind) throw new Error(`Settings key ${own.name} has no control for its kind`);
  const { id, label, hint, ctx = {} } = options;
  const markDirty = () => ctx.markDirty?.();
  const help = hint === undefined ? null : h("em", { class: "state" }, hint);
  let current = own;
  let element: HTMLElement;
  // Where the restart note goes: the label's own text.
  let caption: HTMLElement;
  let input: HTMLInputElement | null = null;
  let select: HTMLSelectElement | null = null;
  let secret: SecretField | null = null;
  let state: HTMLElement | null = null;
  let clear: HTMLButtonElement | null = null;
  let chips: { render(): void } | null = null;

  if (kind === "toggle") {
    const look = options.look ?? "toggle";
    input = h("input", { attrs: { type: "checkbox", id }, aria: look === "switch" ? { label: textOf(label) } : undefined });
    if (look === "switch") {
      caption = h("h4", null, options.title);
      element = h("header", { class: "feature-head" }, caption, h("label", { class: "feature-switch" }, input, h("span", { class: "setcard-state" })));
    } else {
      element = caption = h("label", { class: look }, input, " ", label);
    }
  } else if (kind === "choice") {
    select = h("select", { attrs: { id } });
    caption = h("span", null, label);
    element = h("label", { class: "field" }, caption, select, help);
    if (options.options) fillOptions(select, options.options, "");
  } else if (kind === "secret") {
    state = h("em", { class: "state", attrs: { id: options.stateId ?? `${id}-state` } });
    caption = h("span", null, label, " ", state);
    input = h("input", { attrs: { id, type: "password", placeholder: options.placeholder ?? "leave blank to keep current", autocomplete: options.autocomplete ?? "new-password", maxlength: options.maxlength } });
    clear = own.write.clear ? h("button", { class: "clear-tok", attrs: { type: "button", id: options.clearId ?? `clear-${id.replace(/^set-/, "")}` } }, "clear") : null;
    element = h("label", { class: "field" }, caption, input, clear ? h("div", { class: "tok-foot" }, clear) : null, help);
    secret = secretField(input, { info: ctx.info ?? (async () => false) });
    if (clear) clearToggle(clear, markDirty);
  } else if (kind === "list") {
    input = h("input", { attrs: { id, type: "hidden" } });
    const box = h("div", { class: "chips", dataset: { chipFor: id } },
      h("input", { class: "chip-input", attrs: { type: "text", placeholder: options.placeholder ?? "" }, aria: { label: textOf(label) } }));
    caption = h("span", null, label);
    element = h("div", { class: "field" }, caption, box, input, help);
    chips = chipEditor(box, input, markDirty);
  } else {
    input = h("input", { attrs: kind === "number" ? { id, type: "number", placeholder: options.placeholder, required: options.required } : { id, placeholder: options.placeholder, autocomplete: options.autocomplete } });
    caption = h("span", null, label);
    element = h("label", { class: "field" }, caption, input, help);
  }

  const attr = (name: string, value: number | string | undefined) => {
    if (value === undefined) input!.removeAttribute(name);
    else input!.setAttribute(name, String(value));
  };
  function declare(declared: SettingDescriptor | null) {
    current = merged(own, declared);
    const write = current.write;
    if (kind === "number") {
      attr("min", finite(write.min) ? write.min : undefined);
      attr("max", finite(write.max) ? write.max : undefined);
      attr("step", write.kind === "integer" || write.integer ? "1" : options.step);
    } else if (kind === "string") {
      attr("maxlength", finite(write.maxLength) ? write.maxLength : options.maxlength);
    } else if (kind === "choice" && !options.options) {
      fillOptions(select!, (write.values ?? []).map(value => ({ value, label: value })), select!.value);
    } else if (clear) {
      clear.hidden = !write.clear;
    }
    restartNote(caption, current);
  }
  declare(null);

  const stored = (settings: Settings) => readPath(settings, current.listing !== "omitted" && "path" in current.listing ? current.listing.path : own.name);
  const text = (value: unknown) => (typeof value === "string" && value ? value : options.fallback === undefined ? "" : String(options.fallback));
  // A number as the save reads it: whole when the key is, and inside the declared range.
  function number(raw: string): number | undefined {
    if (!raw.trim()) return undefined;
    let value = Number(raw);
    if (!Number.isFinite(value)) return undefined;
    const write = current.write;
    if (write.kind === "integer" || write.integer) value = Math.round(value);
    if (finite(write.min)) value = Math.max(write.min, value);
    if (finite(write.max)) value = Math.min(write.max, value);
    // A value the key must stay above is not sent (the save would refuse it).
    if (finite(write.above) && value <= write.above) return undefined;
    return value;
  }

  return {
    name: own.name,
    title: textOf(kind === "toggle" && options.look === "switch" ? options.title : label).trim(),
    element,
    declare,
    paint(settings) {
      const value = stored(settings);
      if (kind === "toggle") input!.checked = typeof value === "boolean" ? value : options.fallback === true;
      else if (kind === "choice") select!.value = text(value);
      else if (kind === "number") input!.value = finite(value) ? String(value) : options.fallback === undefined ? "" : String(options.fallback);
      else if (kind === "string") input!.value = text(value);
      else if (kind === "list") { input!.value = (Array.isArray(value) ? value : []).join(", "); chips!.render(); }
      else {
        const listing = current.listing !== "omitted" && "has" in current.listing ? current.listing : null;
        const has = Boolean(listing && readPath(settings, listing.has));
        const last4 = listing?.last4 ? String(readPath(settings, listing.last4) ?? "") : "";
        state!.textContent = options.stateText ? options.stateText(has, last4, settings) : tokenState(has, last4);
        secret!.set({ has, last4, fetch: current.secret === "revealable" ? ctx.reveal?.(own.name) ?? null : null });
        if (clear) disarmClear(clear);
      }
    },
    read() {
      const name = own.name;
      if (kind === "toggle") return { [name]: input!.checked };
      if (kind === "choice") {
        const value = select!.value || text("");
        return value ? { [name]: value } : {};
      }
      if (kind === "number") {
        const value = number(input!.value);
        return value === undefined ? {} : { [name]: value };
      }
      if (kind === "string") {
        const value = input!.value.trim() || text("");
        return value || options.clearable ? { [name]: value } : {};
      }
      if (kind === "list") return { [name]: input!.value.split(",").map(part => part.trim()).filter(Boolean) };
      const typed = secret!.value();
      const flag = current.write.clear;
      return { ...(typed ? { [name]: typed } : {}), ...(clear && flag && isArmed(clear) ? { [flag]: true } : {}) };
    },
  };
}

// The declared fields of a section: each follows the schema's declaration at every paint.
export function declaredGroup(ctx: Pick<SettingsContext, "declared">, fields: readonly DeclaredField[]) {
  return {
    fields,
    paint(settings: Settings) {
      for (const field of fields) {
        field.declare(ctx.declared(field.name));
        field.paint(settings);
      }
    },
    read(): Form {
      return Object.assign({}, ...fields.map(field => field.read()));
    },
  };
}
