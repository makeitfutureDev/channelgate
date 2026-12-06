// The Overview's Pending approvals card. An approval card normally waits for someone to click it
// in the chat client, which leaves a run stuck whenever nobody watches the thread; this card
// decides the same request from here. The API behind it goes through the identical handler as the
// button (src/web/routes/approvals.js), so the scope (once / this thread / forever), the audit
// event, the card update and the requester binding are the same on every chat system.
import type { ApprovalsAnswer } from "../../contracts/dashboard.ts";
import { type Child, h } from "../../kit/dom.ts";
import { approvalSummary, count, SCOPE_LABEL, waited } from "./model.ts";

// `deciding`: the rows whose decision is in flight; their buttons stay disabled, so a double click
// cannot send a second decision.
export function approvalsCard(answer: ApprovalsAnswer | undefined, deciding: ReadonlySet<string>, now: number): Child {
  const approvals = answer?.approvals ?? [], choices = answer?.threadChoices ?? [];
  const total = approvals.length + choices.length;
  if (!total) return null;
  const button = (id: string, label: string, ghost: boolean, dataset: Record<string, string>) =>
    h("button", { class: ghost ? "ghost" : undefined, attrs: { type: "button", disabled: deciding.has(id) }, dataset }, label);
  const approvalRows = approvals.map(approval => {
    const scopes = approval.scopes ?? [];
    return h("div", { class: "active-item", dataset: { key: `a:${approval.id}`, approvalRow: approval.id } },
      h("span", { class: "active-main" },
        h("span", { class: "conv" }, h("strong", null, approval.tool || approval.kind || ""), ` · ${approval.channelName || approval.channelId || ""} · ${approval.requesterName || approval.requesterId || ""}`),
        h("span", { class: "active-runtime" }, approvalSummary(approval))),
      h("span", { class: "since" }, waited(approval.createdAt, now)),
      scopes.length > 1
        ? h("select", { class: "audit-filter", aria: { label: "Approval scope" }, dataset: { approvalScope: approval.id } },
          scopes.map(scope => h("option", { attrs: { value: scope } }, SCOPE_LABEL[scope] || scope)))
        : null,
      button(approval.id, "Approve", false, { action: "decide", decision: "approve", id: approval.id }),
      button(approval.id, "Deny", true, { action: "decide", decision: "deny", id: approval.id }));
  });
  const choiceRows = choices.map(choice => h("div", { class: "active-item", dataset: { key: `c:${choice.id}`, approvalRow: choice.id } },
    h("span", { class: "active-main" },
      h("span", { class: "conv" }, h("strong", null, "Busy thread"), ` · ${choice.channelName || choice.channelId || ""} · ${choice.requesterName || choice.requesterId || ""}`),
      h("span", { class: "active-runtime" }, "a new message is waiting on Steer / Queue / Cancel")),
    h("span", { class: "since" }, waited(choice.createdAt, now)),
    button(choice.id, "Steer", false, { action: "choose", choice: "steer", id: choice.id }),
    button(choice.id, "Queue", true, { action: "choose", choice: "queue", id: choice.id }),
    button(choice.id, "Cancel", true, { action: "choose", choice: "cancel", id: choice.id })));
  return h("div", { class: "chart-card" },
    h("div", { class: "chart-title" }, h("h3", null, "Pending approvals"), h("span", { class: "chart-peak" }, `${count(total)} waiting`)),
    h("div", { class: "ov-approval-rows" }, approvalRows, choiceRows),
    h("p", { class: "hint ov-note" }, "Deciding here is the same decision as clicking the card in the conversation — it is recorded as the ",
      h("strong", null, "admin UI"), "."));
}

// The dialog a refused decision opens: what the server said, then OK.
export function decisionErrorDialog(message: string | null): HTMLElement {
  return h("dialog", { class: "modal-card ov-dialog", attrs: { id: "ov-approval-error" }, aria: { labelledby: "ov-approval-error-title" } },
    h("h3", { attrs: { id: "ov-approval-error-title" } }, "Couldn't resolve that approval"),
    h("p", { class: "ov-dialog-body" }, message ?? ""),
    h("div", { class: "modal-foot" }, h("button", { attrs: { type: "button" }, dataset: { action: "close-error" } }, "OK")));
}
