// Users → one person's editor (the drawer beside the table): profile and role, dashboard access,
// linked chat accounts, skill and connector grants, the personal Composio token and its
// connections, personal MCP servers, email accounts and variables. A port of openUserDrawer in the
// legacy public/app.js onto the kit's shared views.
//
// The drawer is built afresh each time it opens, from the directory the page last read, as the
// legacy one was cloned from its template. The secret-bearing sections (variables, MCP servers,
// email accounts) save on their own, immediately; Save sends the profile, role, reminders, reply
// mentions, the Composio token only when one was typed, its label and the grants.
import type { Api } from "../../kit/api.ts";
import { h } from "../../kit/dom.ts";
import { markClean, markDirty } from "../../kit/release.ts";
import { mountComposioInventory } from "../../views/composio-inventory.ts";
import { mountCustomMcpEditor } from "../../views/custom-mcp-editor.ts";
import { mountDashboardAccess } from "../../views/dashboard-access.ts";
import { mountEmailAccountEditor } from "../../views/email-account-editor.ts";
import { mountSecretEditor } from "../../views/secret-editor.ts";
import { tokenField } from "../../views/token-field.ts";
import { mountUserPicker } from "../../views/user-picker.ts";
import type { DialogOptions } from "../../views/confirm-dialog.ts";
import { type AdminUsersHost, approvalOutcomeNote, type Directory, linkCandidates, type UsersCopy } from "./model.ts";

export interface DrawerContext {
  api: Api;
  host: AdminUsersHost;
  copy: UsersCopy;
  confirm: (options: DialogOptions) => Promise<boolean>;
  // The full directory (names and link candidates).
  users: () => Directory;
  // Close the drawer.
  close: () => void;
  // Read the directory again and reopen this person's drawer; resolves to the new drawer.
  reload: () => Promise<HTMLElement | null>;
}

const userPath = (id: string) => `/api/users/${encodeURIComponent(id)}`;

// Build the drawer's content for person `id`.
export function buildDrawer(id: string, context: DrawerContext): HTMLElement | null {
  const { api, host, copy } = context;
  const users = context.users();
  const user = users[id];
  if (!user) return null;
  const userName = (uid: string) => context.users()[uid]?.name || "";

  const name = h("input", { class: "ud-name", attrs: { type: "text", placeholder: "Display name" } });
  name.value = user.name || "";
  const toggle = (className: string, checked: boolean, label: string) => {
    const box = h("input", { class: className, attrs: { type: "checkbox" } });
    box.checked = checked;
    return { box, label: h("label", { class: "toggle inline" }, box, ` ${label}`) };
  };
  const approved = toggle("ud-approved", user.approved, "Approved");
  const admin = toggle("ud-admin", user.isAdmin, "Admin");
  const nudges = toggle("ud-nudges", user.nudges, "Quiet-thread reminders");
  const mentions = toggle("ud-reply-mentions", user.replyMentions, "Mention in replies");

  const access = h("div", { class: "ud-row ud-dashboard-access" });
  const activityHost = h("div", { class: "ud-activity-identities user-picker", attrs: { id: "ud-activity-identities" } });
  const activitySaved = h("em", { class: "state ud-activity-saved" });
  const saveActivity = h("button", { class: "ud-save-activity ghost", attrs: { type: "button" } }, "Save linked accounts");

  // Grant tier: this selector moves between grant scopes; it never changes a grant by itself.
  const tier = h("select", { class: "ud-grant-tier" },
    h("option", { attrs: { value: "organization" } }, "Organization — applies everywhere"),
    h("option", { attrs: { value: "channel" } }, "Channel"),
    h("option", { attrs: { value: "user", selected: true } }, "This user"));
  const grantsEditor = host.grantsEditor?.(user.grants, id) ?? null;
  const grants = h("div", { class: "ud-row ud-grants" },
    h("label", { class: "field" }, h("span", null, "Grant tier"), tier, h("em", { class: "state" }, "The effective run gets the live union of all three tiers.")),
    grantsEditor?.el ?? null);

  const composioMode = host.composioMode?.() ?? "personal";
  const composioLabel = h("input", { class: "ud-composio-label tok-label", attrs: { type: "text", placeholder: "owner — whose account? (label, optional)", autocomplete: "off" } });
  composioLabel.value = user.composioTokenLabel || "";
  const revealComposio = host.revealComposioToken;
  const composio = tokenField({
    className: "ud-composio", placeholder: "Composio token (x-consumer-api-key)",
    has: user.hasComposioToken, last4: user.composioTokenLast4,
    ...(revealComposio ? { reveal: () => revealComposio(id) } : {}),
  });
  const composioState = h("em", { class: "state ud-composio-state" }, composioMode === "sdk"
    ? (user.hasComposioToken ? "saved · inactive in SDK mode" : "inactive in SDK mode")
    : (user.hasComposioToken ? "" : "no token set"));
  const inventory = h("div", { class: "ud-row ud-composio-inventory" });

  const count = (className: string) => h("em", { class: `state ${className}` });
  const mcpCount = count("cmcp-state"), emailCount = count("emac-state"), secretCount = count("secret-state");
  const mcpHost = h("div", { class: "ud-custom-mcps" });
  const emailHost = h("div", { class: "ud-email-accounts" });
  const secretsHost = h("div", { class: "ud-secrets" });
  const saved = h("span", { class: "saved ud-saved" });
  const save = h("button", { class: "ud-save", attrs: { type: "button" } }, "Save");
  const close = h("button", { class: "ud-close ghost", attrs: { type: "button" }, aria: { label: "Close" } }, "×");

  const body = h("div", { class: "drawer-body" },
    h("div", { class: "drawer-head" }, h("h3", { class: "ud-name-title" }, user.name || id), close),
    h("span", { class: "mono ud-id" }, id),
    h("div", { class: "ud-row" }, h("label", { class: "fldlab" }, "Display name"), name),
    h("div", { class: "ud-toggles" }, approved.label, admin.label, nudges.label, mentions.label),
    access,
    h("div", { class: "ud-row" },
      h("label", { class: "fldlab" }, "This person's other chat accounts"),
      activityHost,
      h("p", { class: "hint" }, copy.linkedAccountsNote),
      saveActivity, " ", activitySaved),
    grants,
    h("div", { class: "ud-row" },
      h("label", { class: "fldlab" }, "Composio token"),
      composioLabel, composio.element, composioState),
    inventory,
    h("p", { class: "hint" }, "This person's personal accounts. Shared accounts are listed on each channel's Connections page. Save key changes before refreshing."),
    h("div", { class: "ud-row ud-custom-mcps-row" },
      h("label", { class: "fldlab" }, "Personal MCP servers", mcpCount),
      h("p", { class: "desc" }, "Remote MCP servers injected as ", h("code", null, "my-<name>"), " only into runs ", h("strong", null, "this person"),
        " authors, in every conversation they talk in. Bearer token or Composio consumer key; HTTPS, public addresses only. Saved and removed immediately, separately from the Save button below. Write-only: a stored token is never shown again."),
      mcpHost),
    h("div", { class: "ud-row ud-email-accounts-row" },
      h("label", { class: "fldlab" }, "Personal email accounts", emailCount),
      h("p", { class: "desc" }, "Mailboxes (IMAP + SMTP) the agent may read and send from only in runs ", h("strong", null, "this person"),
        " authors, in every conversation they talk in. Both servers are logged in to before an account is saved. Saved and removed immediately, separately from the Save button below. Write-only: a stored password is never shown again."),
      emailHost),
    h("div", { class: "ud-row ud-secrets-row" },
      h("label", { class: "fldlab" }, "Personal variables", secretCount),
      h("p", { class: "desc" }, "Environment variables injected only into runs ", h("strong", null, "this person"),
        " authors, in every conversation they talk in — never into anyone else's turn in those same conversations. A conversation's own secret of the same name still wins there. Saved and removed immediately, separately from the Save button below. Write-only: a stored value is never shown again."),
      secretsHost),
    h("div", { class: "drawer-foot" }, save, " ", saved));

  // Edits held in the drawer (not the self-saving sections) keep the tab from reloading under them.
  const profile = [name, approved.box, admin.box, nudges.box, mentions.box, composioLabel, composio.input];
  for (const field of profile) field.addEventListener("input", () => markDirty(body));
  for (const field of profile) field.addEventListener("change", () => markDirty(body));
  grants.addEventListener("change", event => { if (event.target !== tier) markDirty(body); });

  void mountDashboardAccess(access, id, {
    api, confirm: options => context.confirm({ ...options }),
    ...(host.freshAuth ? { freshAuth: host.freshAuth } : {}),
    ...(host.errorMessage ? { errorMessage: host.errorMessage } : {}),
  });

  const linkable = linkCandidates(users, id);
  const accountLabel = host.accountLabel ?? (() => "");
  const activityPicker = mountUserPicker(activityHost, {
    users: Object.fromEntries(linkable.map(uid => {
      const label = accountLabel(users[uid].activityPlatform);
      return [uid, { name: label ? `${users[uid].name || uid} · ${label}` : users[uid].name || uid }];
    })),
    selected: user.activityIdentities,
    includeUser: () => true,
    labels: {
      selected: "Linked accounts", placeholder: "Search users by name, email or account ID…",
      search: "Search chat accounts", available: "Available accounts", empty: "No accounts linked.",
    },
  });
  saveActivity.addEventListener("click", async () => {
    activitySaved.textContent = "saving…";
    try {
      await api.put(`${userPath(id)}/activity-identities`, { activityIdentities: activityPicker.getValues() });
      const reopened = await context.reload();
      const note = reopened?.querySelector(".ud-activity-saved");
      if (note) note.textContent = "✓ saved";
    } catch (error) { activitySaved.textContent = "✗ " + ((error as Error)?.message || String(error)); }
  });

  tier.addEventListener("change", event => {
    event.stopPropagation();
    const next = tier.value;
    tier.value = "user";
    if (next !== "user") host.openTier?.(next);
  });

  mountComposioInventory(inventory, `${userPath(id)}/composio-connections`, { api });

  // This person's OWN custom MCP servers, email accounts and environment secrets: each a separate,
  // immediate, write-only save that never rides along with the profile save.
  mountCustomMcpEditor(mcpHost, {
    api, servers: user.customMcps, userName,
    endpoint: (server) => `${userPath(id)}/custom-mcps/${encodeURIComponent(server)}`,
    emptyText: "No personal MCP servers.",
    removeBody: "This person's runs stop receiving this server everywhere, including any run in progress. The token can't be recovered.",
    onCount: (text) => { mcpCount.textContent = text; },
  });
  mountEmailAccountEditor(emailHost, {
    api, accounts: user.emailAccounts, userName,
    endpoint: (account) => `${userPath(id)}/email-accounts/${encodeURIComponent(account)}`,
    emptyText: "No personal email accounts.",
    removeBody: "This person's runs can no longer read or send with this account anywhere. The passwords can't be recovered.",
    onCount: (text) => { emailCount.textContent = text; },
  });
  mountSecretEditor(secretsHost, {
    api, vars: user.secrets, userName,
    endpoint: (variable) => `${userPath(id)}/env/${encodeURIComponent(variable)}`,
    namePlaceholder: "GH_TOKEN",
    emptyText: "No personal variables — this person's runs use the organization's and each conversation's own secrets.",
    removeBody: "This person's runs stop receiving it everywhere. The value can't be recovered — they would have to issue a new one.",
    savedText: (variable) => `Saved ${variable}. It reaches the next run this person authors.`,
    onVars: (vars) => { secretCount.textContent = vars.length ? `${vars.length} set` : "none"; },
  });

  close.addEventListener("click", () => { markClean(body); context.close(); });
  save.addEventListener("click", async () => {
    const token = composio.value();
    saved.textContent = "saving…";
    try {
      const result = await api.put(userPath(id), {
        name: name.value,
        isAdmin: admin.box.checked,
        approved: approved.box.checked,
        nudges: nudges.box.checked,
        replyMentions: mentions.box.checked,
        ...(token ? { composioToken: token } : {}),
        // Owner labels always round-trip (empty clears them): notes, not secrets.
        composioTokenLabel: composioLabel.value,
        ...(grantsEditor ? { accessGrants: grantsEditor.getValues() } : {}),
      });
      markClean(body);
      // Read the directory again and reopen on the same person (fresh masked token previews).
      const reopened = await context.reload();
      const note = reopened?.querySelector<HTMLElement>(".ud-saved");
      // An approval decision also changes who restricted conversations admit; say what it did
      // (and leave that on screen: it is the only place the admin is told).
      const outcome = approvalOutcomeNote(result);
      if (note) {
        note.textContent = outcome ? `✓ saved. ${outcome}` : "✓ saved";
        if (!outcome) setTimeout(() => { if (note.textContent === "✓ saved") note.textContent = ""; }, 2500);
      }
    } catch (error) {
      saved.textContent = "✗ " + ((error as Error)?.message || String(error));
    }
  });

  return body;
}
