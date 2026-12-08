// Email accounts (listed only when the gateway has them on): mailboxes only the person's runs
// read and send from (Settings → Email accounts), or the ones every run in one conversation uses
// (Channels → Connections; the same section with that conversation's list and words). Saving logs in to IMAP and SMTP first; passwords are never
// shown again (their fields are write-only).
import type { EmailAccount } from "../../contracts/settings.ts";
import { h } from "../../kit/dom.ts";
import { button, card, drafted, empty, field, form, input, row, type Section, text, value } from "./parts.ts";

const FIELDS = ["address", "displayName", "imapHost", "imapPort", "imapUser", "imapPassword", "smtpHost", "smtpPort", "smtpUser", "smtpPassword"] as const;

export interface EmailWords { title: string; copy: string; readOnly?: string }
const YOURS: EmailWords = { title: "Email accounts", copy: "Mailboxes only your runs read and send from. Saving logs in to IMAP and SMTP first; passwords are never shown again." };

export const emailSection = (words: EmailWords): Section => ({
  view({ data, state, locked }) {
    const accounts = Array.isArray(data.connections?.email) ? data.connections.email : [];
    if (words.readOnly) {
      return [card(words.title, words.copy,
        accounts.map(account => row(`${account.name} · ${account.address}`, `IMAP ${text(account.imap?.host)}:${text(account.imap?.port)} · SMTP ${text(account.smtp?.host)}:${text(account.smtp?.port)}`, [], `email:${account.name}`)),
        accounts.length ? null : empty("No email accounts."),
        h("p", { class: "settings-copy" }, words.readOnly))];
    }
    const list = card(words.title, words.copy,
      accounts.map(account => row(`${account.name} · ${account.address}`,
        `IMAP ${text(account.imap?.host)}:${text(account.imap?.port)} · SMTP ${text(account.smtp?.host)}:${text(account.smtp?.port)}${account.sendEnabled ? "" : " · sending off"}`,
        [button("Edit", "email-edit", { data: { name: account.name }, disabled: locked }),
          button("Remove", "email-remove", { kind: "danger", data: { name: account.name }, disabled: locked })], `email:${account.name}`)),
      accounts.length ? null : empty("No email accounts."));
    const current: EmailAccount | null = state.editing?.kind === "email" ? accounts.find(account => account.name === state.editing!.name) ?? null : null;
    const id = current ? "email-edit" : "email-add";
    const at = (name: string, fallback: string) => drafted(state, id, name, fallback);
    const editor = h("details", { class: "settings-email-editor", attrs: { open: current !== null || state.draft?.form === id } },
      h("summary", null, current ? `Edit ${current.name}` : "Add an email account"),
      form(id, current?.name ?? "", [
        current ? null : field("Name", input("name", { value: at("name", ""), max: 40, placeholder: "work", disabled: locked }), "Lowercase letters, digits and dashes."),
        field("Address", input("address", { type: "email", value: at("address", text(current?.address)), max: 254, disabled: locked })),
        field("Display name", input("displayName", { value: at("displayName", text(current?.displayName)), max: 120, disabled: locked })),
        field("IMAP host", input("imapHost", { value: at("imapHost", text(current?.imap?.host)), max: 253, disabled: locked })),
        field("IMAP port", input("imapPort", { value: at("imapPort", current ? text(current.imap?.port) : "993"), max: 5, disabled: locked })),
        field("IMAP user", input("imapUser", { value: at("imapUser", text(current?.imap?.user)), max: 254, disabled: locked })),
        field("IMAP password", input("imapPassword", { type: "password", max: 1024, placeholder: current ? "Leave blank to keep" : "", disabled: locked })),
        field("SMTP host", input("smtpHost", { value: at("smtpHost", text(current?.smtp?.host)), max: 253, disabled: locked })),
        field("SMTP port", input("smtpPort", { value: at("smtpPort", current ? text(current.smtp?.port) : "587"), max: 5, disabled: locked })),
        field("SMTP user", input("smtpUser", { value: at("smtpUser", text(current?.smtp?.user)), max: 254, disabled: locked }), "Blank uses the IMAP user."),
        field("SMTP password", input("smtpPassword", { type: "password", max: 1024, placeholder: current ? "Leave blank to keep" : "Blank uses the IMAP password", disabled: locked })),
      ], current ? "Save changes" : "Connect", "email-save", { locked, state, cancel: current ? "cancel-edit" : undefined }));
    // The editor sits inside the list's card, as on the server-rendered page.
    list.append(editor);
    return [list];
  },
  actions: {
    "email-edit": (page, action) => page.set({ editing: { kind: "email", name: action.data.name ?? "" }, formError: null, draft: null }),
    "email-remove": (page, action) => {
      const name = action.data.name ?? "";
      if (!page.confirm(`Remove email account ${name}?`)) return undefined;
      return page.send({ action: "email.remove", name });
    },
    "email-save": (page, action) => {
      const editing = page.state().editing;
      const fields = Object.fromEntries(FIELDS.map(name => [name, value(action, name)]));
      return page.send({ action: "email.save", ...(editing?.kind === "email" ? { name: editing.name } : { name: value(action, "name") }), ...fields }, action);
    },
  },
});

export const email: Section = emailSection(YOURS);
