// A chat connection's doctor on the Settings page, ported from the admin shell's
// public/admin-teams-doctor.js: it runs the admin-only checks of the saved setup (GET <run path>),
// repairs the event subscriptions on request (POST <reconcile path>), and lists who installed the
// app, each approvable with an explicit click that calls the ordinary Users API (PUT
// /api/users/:id {approved:true}) after a confirmation. Nothing here approves anyone on its own.
// Every value from the server is shown as text. Which card has a doctor, and its paths and copy,
// come from the admin shell (ConnectionCard).
import type { Api } from "../../kit/api.ts";
import { h } from "../../kit/dom.ts";
import type { ConnectionDoctor, Settings, SettingsContext } from "./context.ts";

const TONE: Readonly<Record<string, string>> = { ok: "ok", warn: "warn", fail: "bad", skip: "" };
const LABEL: Readonly<Record<string, string>> = { ok: "OK", warn: "Check", fail: "Fix", skip: "Off" };

const list = (value: unknown): Settings[] => (Array.isArray(value) ? value : []);
const failure = (error: unknown) => h("div", { class: "status-banner bad" }, `● ${(error as Error)?.message || error}`);

export function doctorReport(report: Settings, onApprove: ((person: Settings, button: HTMLButtonElement) => void) | null): HTMLElement {
  const checks = list(report.checks);
  const failed = checks.filter(check => check.status === "fail").length;
  const warned = checks.filter(check => check.status === "warn").length;
  const installers = list(report.installers);
  const pending = installers.filter(person => !person.approved);
  const people = installers.map(person => {
    const approve = !person.approved && onApprove ? h("button", { class: "clear-tok", attrs: { type: "button" } }, "Approve") : null;
    approve?.addEventListener("click", () => onApprove!(person, approve));
    return h("li", null,
      h("span", null, `${person.name} · ${person.scope || "unknown"} scope · ${new Date(person.at).toLocaleString()} · `),
      h("span", { class: person.approved ? "on-badge" : "off-badge" }, person.admin ? "admin" : person.approved ? "approved" : "not approved"),
      approve ? [" ", approve] : null);
  });
  return h("div", { class: "teams-doctor-report" },
    h("div", { class: `status-banner ${failed ? "bad" : warned ? "" : "ok"}` },
      failed ? `● ${failed} check(s) need fixing${warned ? `, ${warned} to review` : ""}.` : warned ? `○ All required checks pass; ${warned} to review.` : "● All checks pass."),
    h("ul", { class: "teams-doctor-checks" }, checks.map(check => h("li", { class: "teams-doctor-check" },
      h("span", { class: `lic-status ${TONE[check.status] || ""}` }, LABEL[check.status] || check.status),
      h("strong", null, ` ${check.title}`),
      h("div", { class: "desc" }, check.detail || ""),
      check.remedy ? h("div", { class: "desc teams-doctor-remedy" }, `Remedy: ${check.remedy}`) : null))),
    installers.length ? [
      h("h4", { class: "doctor-sub" }, "People who installed the app"),
      h("p", { class: "desc" }, "Installing the app grants nothing. Approve an installer here only if they should use ChannelGate; this is the same approval as Users."),
      h("ul", { class: "teams-doctor-installers" }, people),
      pending.length ? null : h("p", { class: "desc" }, "Every recorded installer is already approved."),
    ] : null,
    h("p", { class: "desc" }, `Checked ${new Date(report.at).toLocaleString()}.`));
}

// The doctor's heading, help, buttons and result, wired to `api`.
export function doctorBlock(doctor: ConnectionDoctor, ctx: Pick<SettingsContext, "confirm"> & { api: Api }): HTMLElement[] {
  const runButton = h("button", { class: "clear-tok", attrs: { type: "button", id: doctor.run.id } }, doctor.run.label);
  const reconcileButton = doctor.reconcile ? h("button", { class: "clear-tok", attrs: { type: "button", id: doctor.reconcile.id } }, doctor.reconcile.label) : null;
  const output = h("div", { attrs: { id: doctor.resultId, hidden: true } });
  const show = (node: Node) => { output.hidden = false; output.replaceChildren(node); };

  async function approve(person: Settings, button: HTMLButtonElement) {
    const confirmed = await ctx.confirm({
      title: `Approve ${person.name}?`,
      body: "They will be able to use ChannelGate wherever approved users may, as if you approved them in Users. Installing the app did not approve them.",
      confirmLabel: "Approve",
    });
    if (!confirmed) return;
    button.disabled = true;
    try {
      await ctx.api.put(`/api/users/${encodeURIComponent(String(person.userId))}`, { approved: true });
      await run();
    } catch (error) { button.disabled = false; output.prepend(failure(error)); }
  }
  async function run() {
    runButton.disabled = true;
    show(h("div", { class: "status-banner" }, `○ ${doctor.run.running}`));
    try { show(doctorReport(await ctx.api.get<Settings>(doctor.run.path), approve)); }
    catch (error) { show(failure(error)); }
    finally { runButton.disabled = false; }
  }
  runButton.addEventListener("click", event => { event.preventDefault(); void run(); });
  const reconcile = doctor.reconcile;
  if (reconcile && reconcileButton) reconcileButton.addEventListener("click", async event => {
    event.preventDefault();
    reconcileButton.disabled = true;
    show(h("div", { class: "status-banner" }, `○ ${reconcile.running}`));
    try {
      const { result } = await ctx.api.post<Settings>(reconcile.path, {});
      const summary = result?.ok === false && result.error ? result.error
        : `${result?.missing?.length || 0} missing (${result?.recreated || 0} recreated), ${result?.orphaned?.length || 0} orphaned (${result?.deleted || 0} deleted).`;
      show(h("div", { class: `status-banner ${result?.ok === false ? "bad" : "ok"}` }, `● Reconciled: ${summary}`));
    } catch (error) { show(failure(error)); }
    finally { reconcileButton.disabled = false; }
  });

  return [
    h("h4", { class: "doctor-head" }, doctor.title),
    h("p", { class: "desc" }, doctor.description),
    h("div", { class: "tok-foot" }, runButton, reconcileButton),
    output,
  ];
}
