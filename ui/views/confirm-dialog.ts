// The admin dashboard's confirm and info dialog for release pages: the shell's own dialog
// (public/admin-view.js openDialog, its .modal-card.confirm-card look from public/styles.css) as a
// native modal <dialog> built with the kit. Escape, Cancel and a click on the backdrop answer no;
// the confirm button answers yes. Focus returns to where it was.
//
// The dialog lives at the end of <body>, outside any page root, so a page's re-render never
// detaches it; while it is open it holds a reload of the tab back (ui/kit/release.ts).
import { h } from "../kit/dom.ts";

export interface DialogOptions {
  title?: string;
  body?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  // The confirm button in the danger colour.
  danger?: boolean;
  // Only the confirm button (an info dialog).
  confirmOnly?: boolean;
}

let dialogs = 0;

export function openDialog(options: DialogOptions = {}): Promise<boolean> {
  return new Promise(resolve => {
    const id = `cg-dialog-title-${++dialogs}`;
    let answer = false;
    const ok = h("button", { class: ["cg-dialog-ok", options.danger && "danger-btn"], attrs: { type: "button" } },
      options.confirmLabel || (options.confirmOnly ? "OK" : "Confirm"));
    const cancel = options.confirmOnly ? null : h("button", { class: "ghost cg-dialog-cancel", attrs: { type: "button" } }, options.cancelLabel || "Cancel");
    const dialog = h("dialog", { class: "modal-card confirm-card cg-dialog", aria: { labelledby: id } },
      h("h3", { attrs: { id } }, options.title || "Are you sure?"),
      options.body ? h("p", null, options.body) : null,
      h("div", { class: "modal-foot" }, cancel, ok));
    const previous = document.activeElement as HTMLElement | null;
    ok.addEventListener("click", () => { answer = true; dialog.close(); });
    cancel?.addEventListener("click", () => dialog.close());
    // A click on the backdrop (outside the card) is a cancel.
    dialog.addEventListener("click", event => {
      if (event.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      const inside = event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
      if (!inside) dialog.close();
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      previous?.focus?.();
      resolve(answer);
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
    ok.focus();
  });
}

export const confirmDialog = (options: DialogOptions = {}) => openDialog(options);
export const infoDialog = (options: DialogOptions = {}) => openDialog({ ...options, confirmOnly: true }).then(() => undefined);
