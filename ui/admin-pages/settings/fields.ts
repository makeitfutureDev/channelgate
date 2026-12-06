// Controls the Settings sections share, ported from the admin shell (public/admin-view.js
// attachReveal/tokenValue, the "clear" token toggles and the chip editor of public/app.js).
//
// A write-only field shows a mask of its stored value (its last four characters) and sends nothing
// unless the admin typed a new value; the eye button fetches the stored value once through the
// shell's re-check and keeps it only in the field's value property, never in an attribute.
import { type Child, h, svg } from "../../kit/dom.ts";
import type { Form, RichText, Settings, SettingsContext } from "./context.ts";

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
