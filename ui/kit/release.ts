// What an open tab does when the server serves another release (the server half is
// src/web/ui-headers.ts):
//
// - A newer revision of the same security epoch, or another page API version, learned from a
//   `release` stream event or from the X-CG-UI / X-CG-API / X-CG-UI-Epoch headers of an answer:
//   a non-blocking Reload notice. The tab keeps working and never reloads by itself.
// - A raised epoch (the revision this tab runs was revoked), learned from a `reload-required`
//   stream event, a 409 `ui_reload_required` answer or a release whose epoch is above this tab's:
//   an idle tab reloads at once; a tab that holds something the person would lose (an open
//   dialog, a form with unsaved input outside a closed dialog) shows a blocking banner instead and
//   reloads as soon as it is idle. The server refuses its requests either way, so a request still running is no reason
//   to wait.
import { h } from "./dom.ts";

export interface ReleaseFacts { ui: string; api: number; epoch: number }

const NOTICE_ID = "cg-reload-notice";
const BANNER_ID = "cg-reload-banner";
const NOTICE_TEXT = "A new version of this dashboard is available. Reload when convenient.";
const BANNER_TEXT = "This version of the dashboard is no longer allowed. Reload the page to continue.";

let own: ReleaseFacts | null = null;
let revoked = false;
const dirty = new Set<Element>();

const reload = () => { location.reload(); };

// The release this tab runs, from its boot block. Called once by the surface.
export function startRelease(facts: ReleaseFacts): void {
  own = { ui: facts.ui, api: facts.api, epoch: facts.epoch };
}

export function ownRelease(): ReleaseFacts | null {
  return own ? { ...own } : null;
}

export function markDirty(form: Element): void { dirty.add(form); }
export function markClean(form: Element): void { dirty.delete(form); recheck(); }

// A form inside a dialog that is closed again was cancelled: what it held is not kept.
const inClosedDialog = (form: Element) => {
  const dialog = form.closest("dialog");
  return dialog !== null && !dialog.hasAttribute("open");
};

// Nothing the person would lose by a reload: no open dialog and no form with unsaved input.
export function isIdle(): boolean {
  for (const form of [...dirty]) if (!form.isConnected || inClosedDialog(form)) dirty.delete(form);
  if (dirty.size) return false;
  return !Array.from(document.querySelectorAll("dialog[open]")).some(dialog => !dialog.hasAttribute("data-cg-kit"));
}

// Where a message goes: inside the topmost open modal dialog when there is one (the rest of the
// page is inert behind it), otherwise at the top of the body.
function host(): Element {
  const open = Array.from(document.querySelectorAll("dialog[open]")).filter(dialog => !dialog.hasAttribute("data-cg-kit"));
  return open.at(-1) ?? document.body;
}

function message(id: string, className: string, role: string, text: string, dismissible: boolean): void {
  const existing = document.getElementById(id);
  if (existing) {
    if (existing.parentElement !== host()) host().prepend(existing);
    return;
  }
  const reloadButton = h("button", { class: "cg-release-reload", attrs: { type: "button" } }, "Reload");
  reloadButton.addEventListener("click", () => reload());
  const children: Node[] = [h("span", { class: "cg-release-text" }, text), reloadButton];
  if (dismissible) {
    const close = h("button", { class: "cg-release-dismiss", attrs: { type: "button" }, aria: { label: "Dismiss" } }, "×");
    children.push(close);
    close.addEventListener("click", () => document.getElementById(id)?.remove());
  }
  const node = h("div", { class: ["cg-release", className], attrs: { id, role }, dataset: { cgKit: true } }, children);
  host().prepend(node);
}

// The non-blocking notice: a newer version exists, or a part of the page could not load.
export function showReloadNotice(text: string = NOTICE_TEXT): void {
  if (revoked) return;
  message(NOTICE_ID, "cg-release-notice", "status", text, true);
}

// The revision this tab runs is no longer allowed: reload now when idle, otherwise block.
export function reloadRequired(): void {
  revoked = true;
  document.getElementById(NOTICE_ID)?.remove();
  if (isIdle()) { reload(); return; }
  message(BANNER_ID, "cg-release-banner", "alert", BANNER_TEXT, false);
}

// Reload a revoked tab as soon as nothing would be lost; until then keep the banner where the
// person can see it (it moves out of a dialog that closed).
function recheck(): void {
  if (!revoked) return;
  if (isIdle()) { reload(); return; }
  message(BANNER_ID, "cg-release-banner", "alert", BANNER_TEXT, false);
}
if (typeof document !== "undefined") {
  // A dialog's `close` and a form's `reset` do not bubble; listen in the capture phase. A reset
  // form holds nothing unsaved any more.
  document.addEventListener("close", () => queueMicrotask(recheck), true);
  document.addEventListener("reset", event => {
    dirty.delete(event.target as Element);
    queueMicrotask(recheck);
  }, true);
}

// What the server says it serves now. Only facts that differ from this tab's matter.
export function observeRelease(facts: Partial<ReleaseFacts>): void {
  if (!own) return;
  if (typeof facts.epoch === "number" && facts.epoch > own.epoch) { reloadRequired(); return; }
  const otherUi = typeof facts.ui === "string" && facts.ui !== "" && facts.ui !== own.ui;
  // A tab that names no page API version (0, the admin shell) does not compare it.
  const otherApi = own.api !== 0 && typeof facts.api === "number" && facts.api !== own.api;
  if (otherUi || otherApi) showReloadNotice();
}

// The release facts of an answer's headers, when it carries them.
export function releaseFromHeaders(headers: Headers): Partial<ReleaseFacts> | null {
  const ui = headers.get("X-CG-UI"), api = headers.get("X-CG-API"), epoch = headers.get("X-CG-UI-Epoch");
  if (ui === null && api === null && epoch === null) return null;
  const number = (value: string | null) => (value !== null && /^\d+$/.test(value) ? Number(value) : undefined);
  return { ...(ui !== null ? { ui } : {}), ...(number(api) !== undefined ? { api: number(api) } : {}), ...(number(epoch) !== undefined ? { epoch: number(epoch) } : {}) };
}

// A stream's `release` and `reload-required` events.
export function onReleaseEvent(data: string): void {
  try {
    const facts = JSON.parse(data);
    if (facts && typeof facts === "object") observeRelease(facts);
  } catch { /* not a release event */ }
}
