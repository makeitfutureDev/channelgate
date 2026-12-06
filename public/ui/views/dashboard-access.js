// Generated from ui/views/dashboard-access.ts by npm run build:ui.
import { h } from "../kit/dom.js";
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
function readAccess(value) {
    const record = isRecord(value) ? value : {};
    return {
        isAdmin: record.isAdmin === true,
        linked: record.linked === true,
        canInvite: record.canInvite === true,
        passkeyCount: typeof record.passkeyCount === "number" ? record.passkeyCount : 0,
        passkeys: (Array.isArray(record.passkeys) ? record.passkeys : []).filter(isRecord),
    };
}
const dateLabel = (value) => {
    if (!value)
        return "Never";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "Unknown" : date.toLocaleString();
};
export function mountDashboardAccess(container, userId, options) {
    const { api } = options;
    const errorMessage = options.errorMessage ?? ((error) => error?.message || String(error));
    const path = `/api/auth/users/${encodeURIComponent(userId)}`;
    const status = h("p", { class: "desc", dataset: { dashboard: "status" } }, "Loading passkey status…");
    const keys = h("ul", { class: "admin-access-list", dataset: { dashboard: "keys" }, aria: { label: "User's passkeys" } });
    const invite = h("button", { attrs: { type: "button", hidden: true }, dataset: { dashboard: "invite" } }, "Invite to dashboard");
    const revoke = h("button", { class: "ghost", attrs: { type: "button", hidden: true }, dataset: { dashboard: "revoke" } }, "Sign out dashboard sessions");
    const inviteUrl = h("input", { attrs: { type: "text", readonly: true, autocomplete: "off" }, dataset: { dashboard: "invite-url" } });
    const copy = h("button", { class: "ghost", attrs: { type: "button" }, dataset: { dashboard: "copy" } }, "Copy setup link");
    const dismiss = h("button", { class: "ghost", attrs: { type: "button" }, dataset: { dashboard: "dismiss" } }, "Dismiss link");
    const invitePanel = h("div", { class: "admin-access-invite", attrs: { hidden: true }, dataset: { dashboard: "invite-panel" } }, h("p", { class: "desc" }, "Share this single-use setup link privately with this user. It expires in 15 minutes and is only kept on this page."), h("label", { class: "field" }, h("span", null, "Private setup link"), inviteUrl), copy, dismiss);
    const note = h("p", { class: "admin-access-message", attrs: { role: "status" }, aria: { live: "polite" }, dataset: { dashboard: "message" } });
    container.replaceChildren(h("h4", null, "Dashboard access"), status, keys, h("div", { class: "admin-access-actions" }, invite, revoke), invitePanel, note);
    let busy = false;
    const message = (text, error = false) => {
        note.textContent = text;
        note.classList.toggle("error", error);
    };
    const buttons = () => [...container.querySelectorAll("button")];
    const fresh = async () => { if (options.freshAuth)
        await options.freshAuth(); };
    async function refresh() {
        const [state, actor] = await Promise.all([
            api.get(path).then(readAccess),
            api.get("/api/auth/me"),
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
        keys.replaceChildren(...state.passkeys.map(key => h("li", null, h("div", null, h("strong", null, key.name || "Passkey"), h("small", null, `Added ${dateLabel(key.createdAt)} · Last used ${dateLabel(key.lastUsedAt)}`)))));
        if (state.isAdmin && !actor?.account?.userId)
            status.textContent += " Link your own admin identity under Settings → Admin access before inviting users.";
    }
    async function run(action) {
        if (busy)
            return;
        busy = true;
        message("");
        for (const button of buttons())
            button.disabled = true;
        try {
            await action();
        }
        catch (error) {
            message(errorMessage(error), true);
        }
        finally {
            busy = false;
            for (const button of buttons())
                button.disabled = button.dataset.unavailable === "true";
        }
    }
    invite.addEventListener("click", () => void run(async () => {
        inviteUrl.value = "";
        invitePanel.hidden = true;
        await fresh();
        const { setupUrl } = await api.post(`${path}/invite`, {});
        inviteUrl.value = setupUrl;
        invitePanel.hidden = false;
        message("Setup link created. Share it privately with this user.");
    }));
    revoke.addEventListener("click", () => void run(async () => {
        if (!await options.confirm({ title: "Sign out dashboard sessions?", body: "This user will need a passkey to sign in again. Registered passkeys are kept.", confirmLabel: "Sign out", danger: true }))
            return;
        await fresh();
        await api.post(`${path}/revoke-sessions`, {});
        message("Dashboard sessions signed out.");
    }));
    copy.addEventListener("click", () => void run(async () => {
        try {
            await navigator.clipboard.writeText(inviteUrl.value);
            message("Setup link copied. Share it privately with this user.");
        }
        catch {
            inviteUrl.focus();
            inviteUrl.select();
            message("Select and copy the setup link above.");
        }
    }));
    dismiss.addEventListener("click", () => { inviteUrl.value = ""; invitePanel.hidden = true; });
    return refresh().catch(error => { message(errorMessage(error), true); });
}
