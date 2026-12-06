// One person's dashboard access, as an administrator manages it from their Users row: the
// release's port of mountUserDashboardAccess in the shell's public/admin-access.js. It shows the
// person's registered passkeys, invites an admin who has none with a single-use setup link (kept
// only on this page), and signs out their dashboard sessions.
//
// The /api/auth/* routes are used as they are. The re-check before inviting or signing out is the
// shell's own (`freshAuth`: a fresh sign-in, a passkey, or the password-and-chat-code check), and
// so is the wording of a passkey failure (`errorMessage`).
import type { Api } from "../kit/api.ts";
import { h } from "../kit/dom.ts";

export interface DashboardAccessOptions {
  api: Api;
  confirm: (options: { title: string; body: string; confirmLabel: string; danger: boolean }) => Promise<boolean>;
  // The shell's re-check of the signed-in administrator before a sensitive action.
  freshAuth?: () => Promise<unknown>;
  // A failure in words (the shell's passkey wording).
  errorMessage?: (error: unknown) => string;
}

interface AccessState {
  isAdmin: boolean;
  linked: boolean;
  canInvite: boolean;
  passkeyCount: number;
  passkeys: { name?: string; createdAt?: string | number; lastUsedAt?: string | number }[];
}

interface Actor { bootstrap?: boolean; account?: { userId?: string | null } }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function readAccess(value: unknown): AccessState {
  const record = isRecord(value) ? value : {};
  return {
    isAdmin: record.isAdmin === true,
    linked: record.linked === true,
    canInvite: record.canInvite === true,
    passkeyCount: typeof record.passkeyCount === "number" ? record.passkeyCount : 0,
    passkeys: (Array.isArray(record.passkeys) ? record.passkeys : []).filter(isRecord) as AccessState["passkeys"],
  };
}

const dateLabel = (value: unknown) => {
  if (!value) return "Never";
  const date = new Date(value as string | number);
  return Number.isNaN(date.getTime()) ? "Unknown" : date.toLocaleString();
};

export function mountDashboardAccess(container: Element, userId: string, options: DashboardAccessOptions): Promise<void> {
  const { api } = options;
  const errorMessage = options.errorMessage ?? ((error: unknown) => (error as Error)?.message || String(error));
  const path = `/api/auth/users/${encodeURIComponent(userId)}`;
  const status = h("p", { class: "desc", dataset: { dashboard: "status" } }, "Loading passkey status…");
  const keys = h("ul", { class: "admin-access-list", dataset: { dashboard: "keys" }, aria: { label: "User's passkeys" } });
  const invite = h("button", { attrs: { type: "button", hidden: true }, dataset: { dashboard: "invite" } }, "Invite to dashboard");
  const revoke = h("button", { class: "ghost", attrs: { type: "button", hidden: true }, dataset: { dashboard: "revoke" } }, "Sign out dashboard sessions");
  const inviteUrl = h("input", { attrs: { type: "text", readonly: true, autocomplete: "off" }, dataset: { dashboard: "invite-url" } });
  const copy = h("button", { class: "ghost", attrs: { type: "button" }, dataset: { dashboard: "copy" } }, "Copy setup link");
  const dismiss = h("button", { class: "ghost", attrs: { type: "button" }, dataset: { dashboard: "dismiss" } }, "Dismiss link");
  const invitePanel = h("div", { class: "admin-access-invite", attrs: { hidden: true }, dataset: { dashboard: "invite-panel" } },
    h("p", { class: "desc" }, "Share this single-use setup link privately with this user. It expires in 15 minutes and is only kept on this page."),
    h("label", { class: "field" }, h("span", null, "Private setup link"), inviteUrl),
    copy, dismiss);
  const note = h("p", { class: "admin-access-message", attrs: { role: "status" }, aria: { live: "polite" }, dataset: { dashboard: "message" } });
  container.replaceChildren(
    h("h4", null, "Dashboard access"),
    status, keys,
    h("div", { class: "admin-access-actions" }, invite, revoke),
    invitePanel, note);

  let busy = false;
  const message = (text: string, error = false) => {
    note.textContent = text;
    note.classList.toggle("error", error);
  };
  const buttons = () => [...container.querySelectorAll<HTMLButtonElement>("button")];
  const fresh = async () => { if (options.freshAuth) await options.freshAuth(); };

  async function refresh(): Promise<void> {
    const [state, actor] = await Promise.all([
      api.get(path).then(readAccess),
      api.get<Actor>("/api/auth/me"),
    ]);
    status.textContent = !state.isAdmin
      ? "Only gateway admin users can sign in to the dashboard. Save the Admin role above before inviting this user."
      : state.passkeyCount ? `${state.passkeyCount} registered passkey${state.passkeyCount === 1 ? "" : "s"}. Dashboard access follows this user's Admin role.`
        : "This admin has not registered a passkey yet. Send a private setup link to invite them to the dashboard.";
    const canInvite = state.canInvite && Boolean(actor?.account?.userId) && !actor?.bootstrap;
    invite.hidden = !state.isAdmin || state.passkeyCount > 0;
    invite.disabled = !canInvite;
    invite.dataset.unavailable = String(!canInvite);
    invite.textContent = state.linked ? "Create new setup link" : "Invite to dashboard";
    revoke.hidden = !state.isAdmin || !state.linked;
    keys.replaceChildren(...state.passkeys.map(key => h("li", null,
      h("div", null, h("strong", null, key.name || "Passkey"), h("small", null, `Added ${dateLabel(key.createdAt)} · Last used ${dateLabel(key.lastUsedAt)}`)))));
    if (state.isAdmin && !actor?.account?.userId) status.textContent += " Link your own admin identity under Settings → Admin access before inviting users.";
  }

  async function run(action: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    message("");
    for (const button of buttons()) button.disabled = true;
    try { await action(); }
    catch (error) { message(errorMessage(error), true); }
    finally {
      busy = false;
      for (const button of buttons()) button.disabled = button.dataset.unavailable === "true";
    }
  }

  invite.addEventListener("click", () => void run(async () => {
    inviteUrl.value = "";
    invitePanel.hidden = true;
    await fresh();
    const { setupUrl } = await api.post<{ setupUrl: string }>(`${path}/invite`, {});
    inviteUrl.value = setupUrl;
    invitePanel.hidden = false;
    message("Setup link created. Share it privately with this user.");
  }));
  revoke.addEventListener("click", () => void run(async () => {
    if (!await options.confirm({ title: "Sign out dashboard sessions?", body: "This user will need a passkey to sign in again. Registered passkeys are kept.", confirmLabel: "Sign out", danger: true })) return;
    await fresh();
    await api.post(`${path}/revoke-sessions`, {});
    message("Dashboard sessions signed out.");
  }));
  copy.addEventListener("click", () => void run(async () => {
    try { await navigator.clipboard.writeText(inviteUrl.value); message("Setup link copied. Share it privately with this user."); }
    catch { inviteUrl.focus(); inviteUrl.select(); message("Select and copy the setup link above."); }
  }));
  dismiss.addEventListener("click", () => { inviteUrl.value = ""; invitePanel.hidden = true; });

  return refresh().catch(error => { message(errorMessage(error), true); });
}
