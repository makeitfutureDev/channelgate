// A stored write-only token as an editable field with a Reveal button: the release's port of the
// shell's attachReveal/tokenValue (public/admin-view.js). A stored token shows as a mask built
// from its last four characters; Reveal asks `reveal` (the shell's re-checked reveal call) for the
// value, only when pressed. Typing replaces the stored token; a field left untouched or emptied
// sends nothing, so a save never rewrites a token nobody changed.
import { h, svg } from "../kit/dom.ts";
import { infoDialog } from "./confirm-dialog.ts";

export interface TokenFieldOptions {
  className: string;
  placeholder: string;
  // Whether a token is stored, and its last four characters.
  has: boolean;
  last4?: string;
  // The stored value, after the shell's re-check ("" when declined). Without it Reveal only shows
  // what is being typed.
  reveal?: () => Promise<string>;
}

export interface TokenField {
  readonly element: HTMLElement;
  readonly input: HTMLInputElement;
  // The newly typed token, or "" when the field was not changed.
  value(): string;
  // The stored token once Reveal fetched it and the field was not changed since, else "".
  revealed(): string;
}

const eye = (off: boolean) => svg("svg", { attrs: { viewBox: "0 0 16 16", width: 16, height: 16, fill: "none", stroke: "currentColor", "stroke-width": 1.5 }, aria: { hidden: true } },
  off
    ? svg("path", { attrs: { d: "M6.4 3.7A6.7 6.7 0 0 1 8 3.5c4.5 0 7 4.5 7 4.5a12.4 12.4 0 0 1-2 2.5M3.4 4.8A12.4 12.4 0 0 0 1 8s2.5 4.5 7 4.5a6.7 6.7 0 0 0 2.5-.5M2 2l12 12" } })
    : [svg("path", { attrs: { d: "M1 8s2.5-4.5 7-4.5S15 8 15 8s-2.5 4.5-7 4.5S1 8 1 8Z" } }), svg("circle", { attrs: { cx: 8, cy: 8, r: 2 } })]);

// A revealed value, masked except for its first three and last four characters.
function maskToken(token: string): string {
  if (!token) return "";
  if (token.length <= 6) return "•".repeat(token.length);
  const dots = Math.min(12, Math.max(4, token.length - 7));
  return token.slice(0, 3) + "•".repeat(dots) + token.slice(-4);
}

export function tokenField(options: TokenFieldOptions): TokenField {
  const input = h("input", { class: options.className, attrs: { type: "password", placeholder: options.placeholder } });
  const button = h("button", { class: "reveal-btn", attrs: { type: "button", tabindex: -1 } });
  const element = h("span", { class: "reveal-wrap" }, input, button);
  const control = { has: options.has, last4: options.last4 ?? "", full: "", dirty: false, revealed: false };

  function paint(): void {
    if (control.dirty) input.type = control.revealed ? "text" : "password";
    else if (control.has) {
      input.type = "text";
      input.value = control.revealed && control.full ? control.full : control.full ? maskToken(control.full) : `${"•".repeat(8)}${control.last4}`;
    } else {
      input.type = control.revealed ? "text" : "password";
      input.value = "";
    }
    const label = control.revealed ? "Hide" : "Reveal";
    button.replaceChildren(eye(control.revealed));
    button.title = label;
    button.setAttribute("aria-label", label);
  }

  button.addEventListener("click", async () => {
    if (!control.revealed && control.has && !control.full && options.reveal) {
      button.disabled = true;
      try { control.full = await options.reveal(); }
      catch (error) {
        const message = (error as Error)?.message;
        if (message) await infoDialog({ title: "Couldn't reveal", body: message, confirmLabel: "OK" });
        button.disabled = false;
        return;
      }
      button.disabled = false;
      if (!control.full) return;
    }
    control.revealed = !control.revealed;
    paint();
  });
  input.addEventListener("focus", () => { if (!control.dirty && control.full && !control.revealed) input.select(); });
  input.addEventListener("input", () => {
    if (!control.dirty) { control.dirty = true; input.dataset.dirty = "1"; }
    input.type = control.revealed ? "text" : "password";
  });
  input.addEventListener("blur", () => {
    if (control.dirty && !input.value.trim()) { control.dirty = false; input.dataset.dirty = ""; paint(); }
  });
  paint();
  return {
    element, input,
    value: () => (control.dirty && input.value.trim() ? input.value.trim() : ""),
    revealed: () => (control.dirty ? "" : control.full),
  };
}
