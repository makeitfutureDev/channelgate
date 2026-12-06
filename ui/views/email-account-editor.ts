// One email account editor (a mailbox's IMAP and SMTP settings, entered once on one form): the
// release's port of the shell's public/admin-email-accounts.js, shared by every scope that keeps
// email accounts (a person's own here; a conversation's is the same editor on another endpoint).
//
// Passwords are write-only like an environment secret: the list shows the address and both
// servers, there is no reveal call, and the password boxes are cleared the moment the account is
// stored. Saving an existing name with the password boxes empty keeps the stored passwords (a host
// or port change). Every save logs in to both servers first; an account that fails either login is
// not stored.
//
// `endpoint(name)` builds the per-account path; PUT (test and save) and DELETE hang off it and
// answer with the scope's full masked list, which the editor paints from.
import type { Api } from "../kit/api.ts";
import { type Child, h } from "../kit/dom.ts";
import { confirmDialog } from "./confirm-dialog.ts";

const FIELDS = ["name", "address", "displayName", "imapHost", "imapPort", "imapUser", "imapPassword", "smtpHost", "smtpPort", "smtpUser", "smtpPassword"] as const;
type Field = typeof FIELDS[number];

interface Server { host: string; port: number | string; user: string; security: string }

// One stored account as a listing names it: never a password.
export interface EmailAccount {
  name: string;
  address: string;
  displayName: string;
  imap: Server;
  smtp: Server;
  sendEnabled: boolean;
  setBy: string;
  verifiedAt?: string | number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value : "");
const server = (value: unknown): Server => {
  const record = isRecord(value) ? value : {};
  return { host: text(record.host), port: typeof record.port === "number" || typeof record.port === "string" ? record.port : "", user: text(record.user), security: text(record.security) };
};

// A list of accounts (a listing's `emailAccounts`, or a mutation answer's `accounts`).
export function readEmailAccounts(value: unknown): EmailAccount[] {
  return (Array.isArray(value) ? value : []).filter(isRecord).filter(entry => typeof entry.name === "string" && entry.name).map(entry => ({
    name: entry.name as string,
    address: text(entry.address),
    displayName: text(entry.displayName),
    imap: server(entry.imap),
    smtp: server(entry.smtp),
    sendEnabled: entry.sendEnabled !== false,
    setBy: text(entry.setBy),
    ...(typeof entry.verifiedAt === "string" || typeof entry.verifiedAt === "number" ? { verifiedAt: entry.verifiedAt } : {}),
  }));
}

export interface EmailAccountEditorOptions {
  api: Api;
  endpoint: (name: string) => string;
  accounts?: readonly EmailAccount[];
  emptyText?: string;
  removeBody?: string;
  // A person's name for an id ("" when unknown).
  userName?: (id: string) => string;
  // Told the count line after every change ("1 connected", "none").
  onCount?: (text: string) => void;
}

export interface MountedEmailAccountEditor {
  setAccounts(next: readonly EmailAccount[]): void;
}

function setter(setBy: string, userName: (id: string) => string): string {
  const who = String(setBy || "");
  const id = /^<@([A-Z0-9]+)>$/.exec(who)?.[1] || (/^[UW][A-Z0-9]+$/.test(who) ? who : "");
  return who ? `Set by ${id ? (userName(id) || id) : who}` : "";
}

export function mountEmailAccountEditor(root: Element, options: EmailAccountEditorOptions): MountedEmailAccountEditor {
  const { api, endpoint } = options;
  const emptyText = options.emptyText ?? "No email accounts.";
  const removeBody = options.removeBody ?? "Runs stop being able to read or send with this account. The passwords can't be recovered.";
  const userName = options.userName ?? (() => "");
  let current: EmailAccount[] = [...(options.accounts ?? [])];

  const field = (name: Field, attrs: Record<string, string | number>) => h("input", { class: `emac-${name}`, attrs: { autocomplete: "off", ...attrs } });
  const input: Record<Field, HTMLInputElement> = {
    name: field("name", { type: "text", spellcheck: "false", placeholder: "name — e.g. work", maxlength: 32 }),
    address: field("address", { type: "email", spellcheck: "false", placeholder: "address — name@example.com" }),
    displayName: field("displayName", { type: "text", placeholder: "display name (optional)", maxlength: 120 }),
    imapHost: field("imapHost", { type: "text", spellcheck: "false", placeholder: "imap.example.com" }),
    imapPort: field("imapPort", { type: "text", inputmode: "numeric", placeholder: "993 (TLS) · 143 (STARTTLS)", maxlength: 5 }),
    imapUser: field("imapUser", { type: "text", spellcheck: "false", placeholder: "IMAP user" }),
    imapPassword: field("imapPassword", { type: "password", autocomplete: "new-password", placeholder: "IMAP password or app password" }),
    smtpHost: field("smtpHost", { type: "text", spellcheck: "false", placeholder: "smtp.example.com" }),
    smtpPort: field("smtpPort", { type: "text", inputmode: "numeric", placeholder: "587 (STARTTLS) · 465 (TLS)", maxlength: 5 }),
    smtpUser: field("smtpUser", { type: "text", spellcheck: "false", placeholder: "SMTP user — blank = same as IMAP" }),
    smtpPassword: field("smtpPassword", { type: "password", autocomplete: "new-password", placeholder: "SMTP password — blank = same as IMAP" }),
  };
  const sendToggle = h("input", { class: "emac-send", attrs: { type: "checkbox", checked: true } });
  const saveButton = h("button", { class: "ghost emac-save", attrs: { type: "button" } }, "Test & save account");
  const resetButton = h("button", { class: "ghost emac-reset", attrs: { type: "button" } }, "Clear form");
  const list = h("div", { class: "emac-list" });
  const hint = h("em", { class: "state emac-hint" });
  root.replaceChildren(
    list,
    h("div", { class: "emac-add" },
      h("div", { class: "secret-add emac-row" }, input.name, input.address, input.displayName),
      h("div", { class: "secret-add emac-row" }, h("span", { class: "emac-label" }, "IMAP"), input.imapHost, input.imapPort, input.imapUser, input.imapPassword),
      h("div", { class: "secret-add emac-row" }, h("span", { class: "emac-label" }, "SMTP"), input.smtpHost, input.smtpPort, input.smtpUser, input.smtpPassword),
      h("div", { class: "secret-add emac-row emac-actions" },
        h("label", { class: "emac-send-label" }, sendToggle, " allow sending"), saveButton, resetButton)),
    hint);

  const passwordPlaceholders = (existing: boolean) => {
    input.imapPassword.placeholder = existing ? "leave blank to keep the current password" : "IMAP password or app password";
    input.smtpPassword.placeholder = existing ? "leave blank to keep (blank = same as IMAP on a new account)" : "SMTP password — blank = same as IMAP";
  };
  const clearForm = () => {
    for (const name of FIELDS) input[name].value = "";
    sendToggle.checked = true;
    passwordPlaceholders(false);
  };

  function edit(entry: EmailAccount): void {
    input.name.value = entry.name;
    input.address.value = entry.address;
    input.displayName.value = entry.displayName || "";
    input.imapHost.value = entry.imap.host;
    input.imapPort.value = String(entry.imap.port);
    input.imapUser.value = entry.imap.user;
    input.smtpHost.value = entry.smtp.host;
    input.smtpPort.value = String(entry.smtp.port);
    input.smtpUser.value = entry.smtp.user;
    input.imapPassword.value = "";
    input.smtpPassword.value = "";
    sendToggle.checked = entry.sendEnabled !== false;
    passwordPlaceholders(true);
    hint.textContent = `Editing ${entry.name}. Leave the password boxes blank to keep the stored passwords.`;
    input.imapHost.focus();
  }

  async function remove(entry: EmailAccount, button: HTMLButtonElement): Promise<void> {
    const ok = await confirmDialog({ title: `Remove email account ${entry.name}?`, body: removeBody, confirmLabel: "Remove", danger: true });
    if (!ok) return;
    button.disabled = true;
    try {
      const result = await api.del<{ accounts?: unknown }>(endpoint(entry.name));
      current = readEmailAccounts(result?.accounts);
      hint.textContent = `Removed ${entry.name}.`;
      render();
    } catch (error) {
      button.disabled = false;
      hint.textContent = (error as Error)?.message || "Couldn't remove that account.";
    }
  }

  function row(entry: EmailAccount): HTMLElement {
    const security = (value: Server) => `${value.security === "tls" ? "TLS" : "STARTTLS"} · user ${value.user}`;
    const editButton = h("button", { class: "ghost emac-edit", attrs: { type: "button", title: "Change the servers or replace a password" } }, "Edit");
    editButton.addEventListener("click", () => edit(entry));
    const removeButton = h("button", { class: "ghost emac-remove", attrs: { type: "button" } }, "Remove");
    removeButton.addEventListener("click", () => void remove(entry, removeButton));
    const cell = (content: Child, props: { class?: string; title?: string } = {}) => h("td", { class: props.class ?? "", attrs: { title: props.title || null } }, content);
    return h("tr", null,
      cell(h("code", null, entry.name)),
      cell(entry.displayName ? `${entry.displayName} <${entry.address}>` : entry.address, { class: "emac-address-cell", title: entry.address }),
      cell(`${entry.imap.host}:${entry.imap.port}`, { class: "state", title: security(entry.imap) }),
      cell(`${entry.smtp.host}:${entry.smtp.port}`, { class: "state", title: security(entry.smtp) }),
      cell(entry.sendEnabled === false ? "off" : "on", { class: "state" }),
      cell(entry.verifiedAt ? new Date(entry.verifiedAt).toISOString().slice(0, 10) : "—", { class: "state", title: setter(entry.setBy, userName) }),
      h("td", { class: "vars-actions" }, editButton, removeButton));
  }

  function render(): void {
    options.onCount?.(current.length ? `${current.length} connected` : "none");
    list.replaceChildren(current.length === 0
      ? h("em", { class: "state" }, emptyText)
      : h("div", { class: "utable vars-table-wrap" }, h("table", { class: "vars-table" },
        h("thead", null, h("tr", null, ["Account", "Address", "IMAP", "SMTP", "Send", "Verified", ""].map(label => h("th", null, label)))),
        h("tbody", null, current.map(row)))));
  }
  render();
  passwordPlaceholders(false);

  // Account names are lowercase-with-dashes everywhere they are shown; fold as typed.
  input.name.addEventListener("input", () => {
    const folded = input.name.value.toLowerCase();
    if (folded !== input.name.value) input.name.value = folded;
    passwordPlaceholders(current.some(entry => entry.name === folded.trim()));
  });
  // Typing the address fills the user name most providers expect, until it is edited by hand.
  input.address.addEventListener("input", () => {
    if (!input.imapUser.dataset.touched) input.imapUser.value = input.address.value.trim();
  });
  input.imapUser.addEventListener("input", () => { input.imapUser.dataset.touched = "1"; });
  resetButton.addEventListener("click", () => { clearForm(); hint.textContent = ""; });

  saveButton.addEventListener("click", async () => {
    const name = input.name.value.trim().toLowerCase();
    const existing = current.some(entry => entry.name === name);
    const body: Record<string, string | boolean> = {};
    for (const key of FIELDS) {
      if (key === "name") continue;
      const value = input[key].value;
      if (key.endsWith("Password")) { if (value) body[key] = value; } else body[key] = value.trim();
    }
    body.sendEnabled = sendToggle.checked;
    if (!name || !body.address || !body.imapHost || !body.imapUser || !body.smtpHost || (!existing && !body.imapPassword)) {
      hint.textContent = existing
        ? "Name, address, IMAP server, IMAP user and SMTP server are required."
        : "Name, address, IMAP server, IMAP user, IMAP password and SMTP server are required.";
      return;
    }
    saveButton.disabled = true;
    hint.textContent = "logging in to IMAP and SMTP, then saving…";
    try {
      const result = await api.put<{ accounts?: unknown }>(endpoint(name), body);
      current = readEmailAccounts(result?.accounts);
      clearForm();
      hint.textContent = `Connected ${name}: IMAP and SMTP logins verified. The agent can use it from the next message.`;
      render();
    } catch (error) {
      input.imapPassword.value = "";
      input.smtpPassword.value = "";
      hint.textContent = (error as Error)?.message || "Couldn't save that account.";
    } finally {
      saveButton.disabled = false;
    }
  });

  return { setAccounts(next) { current = [...next]; render(); } };
}
