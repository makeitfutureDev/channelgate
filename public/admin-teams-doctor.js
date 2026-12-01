// Settings → Microsoft Teams → Teams doctor. Runs the admin-only checks (GET /api/teams/doctor),
// reconciles Graph subscriptions on request, and lets the admin approve a recorded installer —
// an explicit click that calls the ordinary Users API; nothing here approves anyone on its own.
// Every value from the server is rendered as text (textContent), never as markup.
import { api } from "./admin-api.js";
import { confirmDialog } from "./admin-view.js";

const TONE = { ok: "ok", warn: "warn", fail: "bad", skip: "" };
const LABEL = { ok: "OK", warn: "Check", fail: "Fix", skip: "Off" };

function el(tag, { className = "", text = "" } = {}, children = []) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  for (const child of children) if (child) node.append(child);
  return node;
}

export function renderDoctorReport(report, { onApprove = null } = {}) {
  const root = el("div", { className: "teams-doctor-report" });
  const failed = (report.checks || []).filter(check => check.status === "fail").length;
  const warned = (report.checks || []).filter(check => check.status === "warn").length;
  root.append(el("div", { className: `status-banner ${failed ? "bad" : warned ? "" : "ok"}`,
    text: failed ? `● ${failed} check(s) need fixing${warned ? `, ${warned} to review` : ""}.` : warned ? `○ All required checks pass; ${warned} to review.` : "● All checks pass." }));
  const list = el("ul", { className: "teams-doctor-checks" });
  for (const check of report.checks || []) {
    const item = el("li", { className: "teams-doctor-check" }, [
      el("span", { className: `lic-status ${TONE[check.status] || ""}`, text: LABEL[check.status] || check.status }),
      el("strong", { text: ` ${check.title}` }),
      el("div", { className: "desc", text: check.detail || "" }),
      check.remedy ? el("div", { className: "desc teams-doctor-remedy", text: `Remedy: ${check.remedy}` }) : null,
    ]);
    list.append(item);
  }
  root.append(list);
  const pending = (report.installers || []).filter(person => !person.approved);
  if ((report.installers || []).length) {
    root.append(el("h5", { text: "People who installed the app" }));
    root.append(el("p", { className: "desc", text: "Installing the app grants nothing. Approve an installer here only if they should use ChannelGate; this is the same approval as Users." }));
    const people = el("ul", { className: "teams-doctor-installers" });
    for (const person of report.installers) {
      const row = el("li", {}, [el("span", { text: `${person.name} · ${person.scope || "unknown"} scope · ${new Date(person.at).toLocaleString()} · ` }),
        el("span", { className: person.approved ? "on-badge" : "off-badge", text: person.admin ? "admin" : person.approved ? "approved" : "not approved" })]);
      if (!person.approved && onApprove) {
        const button = el("button", { className: "clear-tok", text: "Approve" });
        button.type = "button";
        button.addEventListener("click", () => onApprove(person, button));
        row.append(" ", button);
      }
      people.append(row);
    }
    root.append(people);
    if (!pending.length) root.append(el("p", { className: "desc", text: "Every recorded installer is already approved." }));
  }
  root.append(el("p", { className: "desc", text: `Checked ${new Date(report.at).toLocaleString()}.` }));
  return root;
}

export function mountTeamsDoctor({ request = api, confirm = (person) => confirmDialog({
  title: `Approve ${person.name}?`,
  body: "They will be able to use ChannelGate wherever approved users may, as if you approved them in Users. Installing the app did not approve them.",
  confirmLabel: "Approve",
}) } = {}) {
  const runButton = document.getElementById("teams-doctor-run");
  const reconcileButton = document.getElementById("teams-doctor-reconcile");
  const output = document.getElementById("teams-doctor-result");
  if (!runButton || !output) return;
  const show = node => { output.hidden = false; output.replaceChildren(node); };
  const failure = error => el("div", { className: "status-banner bad", text: `● ${error?.message || error}` });
  async function approve(person, button) {
    if (!await confirm(person)) return;
    button.disabled = true;
    try {
      await request(`/api/users/${encodeURIComponent(person.userId)}`, { method: "PUT", body: JSON.stringify({ approved: true }) });
      await run();
    } catch (error) { button.disabled = false; output.prepend(failure(error)); }
  }
  async function run() {
    runButton.disabled = true;
    show(el("div", { className: "status-banner", text: "○ Running the Teams doctor…" }));
    try { show(renderDoctorReport(await request("/api/teams/doctor"), { onApprove: approve })); }
    catch (error) { show(failure(error)); }
    finally { runButton.disabled = false; }
  }
  runButton.addEventListener("click", event => { event.preventDefault(); void run(); });
  reconcileButton?.addEventListener("click", async event => {
    event.preventDefault();
    reconcileButton.disabled = true;
    show(el("div", { className: "status-banner", text: "○ Reconciling Graph subscriptions…" }));
    try {
      const { result } = await request("/api/teams/doctor/reconcile", { method: "POST", body: "{}" });
      const summary = result?.ok === false && result.error ? result.error
        : `${result?.missing?.length || 0} missing (${result?.recreated || 0} recreated), ${result?.orphaned?.length || 0} orphaned (${result?.deleted || 0} deleted).`;
      show(el("div", { className: `status-banner ${result?.ok === false ? "bad" : "ok"}`, text: `● Reconciled: ${summary}` }));
    } catch (error) { show(failure(error)); }
    finally { reconcileButton.disabled = false; }
  });
}
