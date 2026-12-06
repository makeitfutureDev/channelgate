// Users → Auto-approval by company email domain (Enterprise): the policy form, the preview of
// existing members it would approve (in batches) and the approval of the previewed members. A
// port of loadUserAutoApproval in the legacy public/app.js. The card is built once and kept; the
// server rechecks every identity and the policy when the previewed members are approved.
import type { Api } from "../../kit/api.ts";
import { h } from "../../kit/dom.ts";
import { markClean, markDirty } from "../../kit/release.ts";
import type { UsersCopy } from "./model.ts";

interface Policy { enabled?: boolean; domains?: string[] }
interface Preview { candidates?: { id: string; name?: string; email?: string }[]; failed?: number; truncated?: boolean; nextOffset?: number | null }

export interface AutoApproval {
  readonly element: HTMLElement;
  // Read the stored policy (once; later calls do nothing).
  load(): Promise<void>;
}

export function mountAutoApproval({ api, copy, onApplied }: { api: Api; copy: UsersCopy; onApplied: () => Promise<void> }): AutoApproval {
  const enabled = h("input", { attrs: { id: "user-auto-approval-enabled", type: "checkbox" } });
  const domains = h("textarea", { attrs: { id: "user-auto-approval-domains", rows: 2, placeholder: "example.com, example.org" } });
  const previewButton = h("button", { attrs: { id: "user-auto-approval-preview", type: "button" } }, copy.previewButton);
  const form = h("form", { attrs: { id: "user-auto-approval-form" } },
    h("label", null, enabled, " Enable auto-approval"),
    h("label", { class: "field" }, h("span", null, "Company email domains"), domains),
    h("button", { attrs: { type: "submit" } }, "Save auto-approval"),
    previewButton);
  const status = h("p", { attrs: { id: "user-auto-approval-status", role: "status" } });
  const candidates = h("div", { attrs: { id: "user-auto-approval-candidates" } });
  const next = h("button", { attrs: { id: "user-auto-approval-next", type: "button", hidden: true } }, "Preview next batch");
  const apply = h("button", { attrs: { id: "user-auto-approval-apply", type: "button", hidden: true } }, "Approve previewed users");
  const element = h("details", { class: "card", attrs: { id: "user-auto-approval" } },
    h("summary", null, "Auto-approval by company email domain · Enterprise"),
    h("p", { class: "hint" }, "Approve members automatically when their platform-provided email matches an exact domain. This grants Approved access, never Admin. Manual revocations prevent automatic reapproval. Removing a domain does not revoke existing approvals."),
    form,
    h("p", { class: "hint" }, copy.autoApprovalNote),
    status, candidates, next, apply);

  let loaded = false;
  let ids: string[] = [];
  let nextOffset: number | null = 0;
  let busy = false;
  const buttons = () => [...element.querySelectorAll<HTMLButtonElement>("button")];
  function resetPreview(): void { ids = []; candidates.replaceChildren(); apply.hidden = true; next.hidden = true; }
  // An edited policy is unsaved input: it holds the tab from reloading until it is saved.
  form.addEventListener("input", () => { markDirty(form); resetPreview(); });
  async function perform(action: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    for (const button of buttons()) button.disabled = true;
    try { await action(); }
    catch (error) { status.textContent = (error as Error)?.message || String(error); }
    finally {
      busy = false;
      for (const button of buttons()) button.disabled = false;
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    void perform(async () => {
      resetPreview();
      const saved = await api.put<Policy>("/api/user-auto-approval", { enabled: enabled.checked, domains: domains.value.split(/[\s,;]+/).filter(Boolean) });
      domains.value = (saved.domains ?? []).join(", ");
      markClean(form);
      status.textContent = "Saved. Applies on the next message. Existing approvals are retained.";
    });
  });
  const preview = (offset = 0) => perform(async () => {
    resetPreview();
    const result = await api.post<Preview>("/api/user-auto-approval/preview", { offset });
    nextOffset = result.nextOffset ?? null;
    next.hidden = nextOffset === null;
    const found = result.candidates ?? [];
    ids = found.map(user => user.id);
    candidates.replaceChildren(h("ul", null, found.map(user => h("li", null, `${user.name} (${user.email})`))));
    apply.hidden = !ids.length;
    status.textContent = `${ids.length} eligible users. ${result.failed} lookups failed.${result.truncated ? " More users available; preview the next batch." : ""}`;
  });
  previewButton.addEventListener("click", () => void preview());
  next.addEventListener("click", () => void preview(nextOffset ?? 0));
  apply.addEventListener("click", () => void perform(async () => {
    const selected = ids;
    resetPreview();
    const result = await api.post<{ approved?: number; failed?: number }>("/api/user-auto-approval/apply", { userIds: selected });
    status.textContent = `${result.approved} users approved after rechecking current identities and policy. ${result.failed} lookups failed.`;
    await onApplied();
  }));

  return {
    element,
    async load() {
      if (loaded) return;
      const policy = await api.get<Policy>("/api/user-auto-approval");
      loaded = true;
      enabled.checked = policy.enabled === true;
      domains.value = (policy.domains ?? []).join(", ");
    },
  };
}
