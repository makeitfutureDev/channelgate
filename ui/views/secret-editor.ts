// One write-only environment-secret editor on the kit: the release's port of the shell's shared
// editor (public/admin-secrets.js). Each scope (the organization's variables here; a conversation's
// own and one person's are the same editor on another endpoint) differs only in the endpoint and
// the copy. What makes it SAFE is the same everywhere:
//   - the listing is names, the last four characters and who set it; there is no reveal call;
//   - the value box is a password field, cleared the moment the value is stored;
//   - the name is folded to UPPER_SNAKE as it is typed, because the store folds it on write.
//
// `endpoint(name)` builds the per-variable path; PUT (set or replace), PATCH (secret or readable)
// and DELETE hang off it, and every mutation answers with the scope's full masked list, which the
// editor paints from instead of patching its own copy.
import type { Api } from "../kit/api.ts";
import { type ActionEvent, delegate } from "../kit/actions.ts";
import { type Child, h } from "../kit/dom.ts";
import { patch } from "../kit/patch.ts";
import { markClean } from "../kit/release.ts";
import { createStore } from "../kit/store.ts";
import { confirmDialog } from "./confirm-dialog.ts";

// One stored variable as a listing names it: never its value.
export interface SecretVar {
  name: string;
  last4: string;
  // false: its provider-backed value cannot be resolved (named by `provider`).
  resolvable?: boolean;
  provider?: string;
  // A secret (the egress proxy swaps a stand-in) rather than readable, and why it is readable.
  protected?: boolean;
  exposureReason?: string;
  // The servers it may be sent to, and whether a new server asks an admin first.
  hosts: string[];
  approval?: boolean;
  setBy: string;
  setAt?: string | number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value : "");

// The `vars` of a listing or mutation answer, keeping only the fields the editor shows.
export function readSecretVars(value: unknown): SecretVar[] {
  if (!isRecord(value)) throw new TypeError("The variables answer is not an object");
  const vars = Array.isArray(value.vars) ? value.vars : [];
  return vars.filter(isRecord).filter(entry => typeof entry.name === "string" && entry.name).map(entry => ({
    name: entry.name as string,
    last4: text(entry.last4),
    ...(typeof entry.resolvable === "boolean" ? { resolvable: entry.resolvable } : {}),
    ...(typeof entry.provider === "string" ? { provider: entry.provider } : {}),
    ...(typeof entry.protected === "boolean" ? { protected: entry.protected } : {}),
    ...(typeof entry.exposureReason === "string" ? { exposureReason: entry.exposureReason } : {}),
    hosts: Array.isArray(entry.hosts) ? entry.hosts.filter((host): host is string => typeof host === "string") : [],
    ...(typeof entry.approval === "boolean" ? { approval: entry.approval } : {}),
    setBy: text(entry.setBy),
    ...(typeof entry.setAt === "string" || typeof entry.setAt === "number" ? { setAt: entry.setAt } : {}),
  }));
}

// "3 set", or "none".
export const secretCount = (vars: readonly SecretVar[]) => (vars.length ? `${vars.length} set` : "none");

// Who set a variable: the stored actor is a bare id (any chat system's) or a plain label; an older
// row may hold a ready-made mention (`<@id>`). A known person is shown by name, the id as its title.
const WRAPPED_MENTION = /^<@([^<>|\s]+)(?:\|[^<>]*)?>$/;
export function setterLabel(setBy: string, userName: (id: string) => string): { text: string; title: string } {
  const who = setBy.trim();
  const id = WRAPPED_MENTION.exec(who)?.[1] ?? who;
  const name = id ? userName(id) : "";
  return { text: name || id || "—", title: name ? id : "" };
}

function day(value: string | number | undefined): string {
  if (value === undefined || value === "") return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toISOString().slice(0, 10);
}

export interface SecretEditorOptions {
  api: Api;
  endpoint: (name: string) => string;
  vars?: readonly SecretVar[];
  emptyText?: string;
  removeBody?: string;
  savedText?: (name: string) => string;
  namePlaceholder?: string;
  // Adding, replacing and switching are off (a scope not entitled); the add row is hidden.
  disabled?: boolean;
  // Remove stays available while disabled.
  allowRemoval?: boolean;
  // A person's name for an id ("" when unknown).
  userName?: (id: string) => string;
  // Told the list after every change (the page's count).
  onVars?: (vars: readonly SecretVar[]) => void;
}

export interface MountedSecretEditor {
  update(next: { vars?: readonly SecretVar[]; disabled?: boolean; userName?: (id: string) => string }): void;
  unmount(): void;
}

interface State {
  vars: readonly SecretVar[];
  disabled: boolean;
  hint: string;
  // The Secret box of the add row.
  secret: boolean;
}

const SECRET_TITLE = "Programs see a stand-in; the real value is only sent to servers an admin approves. Email and database passwords stay usable automatically. Untick for plain configuration (an id, a region, a URL).";
const HOSTS_TITLE = "Restricts the secret to only these domains: the egress proxy swaps the real value in there and nowhere else, with no approval needed. Leave empty and each new server asks an admin once. Avoid multi-tenant suffixes such as *.vercel.app or *.github.io: they cover other customers' sites too.";

export function mountSecretEditor(root: Element, options: SecretEditorOptions): MountedSecretEditor {
  const { api, endpoint } = options;
  const emptyText = options.emptyText ?? "No variables set.";
  const removeBody = options.removeBody ?? "Runs stop receiving it. The value can't be recovered — you would have to issue a new one.";
  const savedText = options.savedText ?? ((name: string) => `Saved ${name}. It reaches the next run.`);
  let userName = options.userName ?? (() => "");
  const store = createStore<State>({ vars: options.vars ?? [], disabled: options.disabled === true, hint: "", secret: true });
  const left = new AbortController();

  const setVars = (vars: readonly SecretVar[], fields: Partial<State> = {}) => {
    store.update({ vars, ...fields });
    options.onVars?.(vars);
  };

  function row(entry: SecretVar, disabled: boolean): Child {
    const secret = entry.protected === true;
    const hosts = entry.hosts.join(", ");
    const who = setterLabel(entry.setBy, userName);
    // Egress: a SECRET reaches a container only as a stand-in the proxy swaps on its servers; a
    // READABLE one is injected raw (with the reason: a password-looking name, a URL value, a choice).
    const cell = (content: Child, props: { class?: string; title?: string } = {}) =>
      h("td", { class: props.class ?? "", attrs: { title: props.title || null } }, content);
    return h("tr", { dataset: { key: entry.name } },
      cell(h("code", null, entry.name)),
      cell(`${entry.last4 ? `••••${entry.last4}` : "•••••••"}${entry.resolvable === false ? ` ⚠️ provider "${entry.provider ?? ""}" can't be resolved` : ""}`, { class: "state" }),
      cell(secret ? "🔒 Secret" : "👁 Readable", { class: secret ? "vars-secret" : "vars-readable",
        title: secret ? "Programs see a stand-in; the real value is sent only to the servers listed." : entry.exposureReason || "Programs get the real value." }),
      cell(secret ? (hosts || (entry.approval ? "asks an admin on first use" : "—")) : "—", { class: hosts ? "" : "state",
        title: entry.approval ? "Servers an admin approved. A new server asks once, in the conversation's thread." : "" }),
      cell(who.text, { class: entry.setBy ? "" : "state", title: who.title }),
      cell(day(entry.setAt), { class: "state" }),
      h("td", { class: "vars-actions" },
        disabled ? null : h("button", { class: "ghost secret-mode", attrs: { type: "button" }, dataset: { action: "mode", name: entry.name } }, secret ? "Make readable" : "Make secret"),
        !disabled || options.allowRemoval ? h("button", { class: "ghost secret-remove", attrs: { type: "button" }, dataset: { action: "remove", name: entry.name } }, "Remove") : null));
  }

  function view(state: State): Child {
    const { vars, disabled } = state;
    return [
      h("div", { class: "secret-list" }, vars.length
        ? h("div", { class: "utable vars-table-wrap" }, h("table", { class: "vars-table" },
          h("thead", null, h("tr", null, ["Name", "Value", "Type", "Servers", "Set by", "Updated", ""].map(label => h("th", null, label)))),
          h("tbody", null, vars.map(entry => row(entry, disabled)))))
        : h("em", { class: "state" }, emptyText)),
      h("form", { class: "secret-add", attrs: { hidden: disabled, autocomplete: "off" } },
        h("input", { class: "secret-name", attrs: { type: "text", autocomplete: "off", spellcheck: "false", placeholder: options.namePlaceholder ?? "GH_TOKEN", disabled },
          aria: { label: "Variable name" }, dataset: { action: "fold-name" } }),
        h("input", { class: "secret-value", attrs: { type: "password", placeholder: "value — stored, never shown again", autocomplete: "new-password", disabled },
          aria: { label: "Variable value" } }),
        h("label", { class: "toggle", attrs: { title: SECRET_TITLE } },
          h("input", { class: "secret-is-secret", attrs: { type: "checkbox", checked: state.secret, disabled }, dataset: { action: "secret" } }), " Secret"),
        h("input", { class: "secret-hosts", attrs: { type: "text", autocomplete: "off", spellcheck: "false", placeholder: "Allowed domains (optional) — api.example.com", title: HOSTS_TITLE, disabled },
          aria: { label: "Allowed domains" } }),
        h("button", { class: "ghost secret-save", attrs: { type: "button", disabled }, dataset: { action: "save" } }, "Save variable")),
      h("em", { class: "state secret-hint", attrs: { role: "status" } }, state.hint),
    ];
  }

  const field = (selector: string) => root.querySelector<HTMLInputElement>(selector);

  // Environment variables are UPPER_SNAKE everywhere they are shown and the store folds case on
  // write, so the name is folded visibly as it is typed. The caret stays where it was: ASCII case
  // folding keeps the length.
  function foldName(action: ActionEvent): void {
    const input = action.element as HTMLInputElement;
    const upper = input.value.toUpperCase();
    if (upper === input.value) return;
    const { selectionStart, selectionEnd } = input;
    input.value = upper;
    try { input.setSelectionRange(selectionStart, selectionEnd); } catch { /* selection unsupported here */ }
  }

  async function save(): Promise<void> {
    if (store.get().disabled) return;
    const nameInput = field(".secret-name"), valueInput = field(".secret-value"), hostsInput = field(".secret-hosts");
    if (!nameInput || !valueInput) return;
    const name = nameInput.value.trim().toUpperCase();
    nameInput.value = name; // what gets sent is what the admin can see
    const value = valueInput.value;
    if (!name || !value) {
      store.update({ hint: "Both a name and a value are required." });
      return;
    }
    store.update({ hint: "saving…" });
    try {
      // Secret (hidden: the gateway still keeps an email or database login readable and learns
      // where it may be sent through admin approvals) or readable. Allowed domains restrict a
      // secret to exactly those; sent only when typed, so a rotation keeps the stored list, and
      // naming any makes the variable a secret.
      const hosts = hostsInput ? hostsInput.value.trim() : "";
      const exposure = hosts ? "hidden" : store.get().secret ? "hidden" : "readable";
      const result = await api.put(endpoint(name), { value, exposure, ...(hosts ? { hosts } : {}) }, { signal: left.signal });
      valueInput.value = "";
      nameInput.value = "";
      if (hostsInput) hostsInput.value = "";
      const form = nameInput.form;
      if (form) markClean(form);
      setVars(readSecretVars(result), { secret: true, hint: savedText(name) });
    } catch (error) {
      if ((error as Error)?.name === "AbortError") return;
      store.update({ hint: (error as Error)?.message || "Couldn't save that variable." });
    }
  }

  // Secret ↔ readable without re-entering the value (the value is never sent or read). Making one
  // readable hands programs the raw value, so it asks first; making it secret again does not, but
  // the gateway may still keep a password or connection string readable.
  async function switchMode(name: string): Promise<void> {
    const entry = store.get().vars.find(item => item.name === name);
    if (!entry || store.get().disabled) return;
    const secret = entry.protected === true;
    if (secret) {
      const ok = await confirmDialog({
        title: `Make ${name} readable?`,
        body: "Programs will receive the real value instead of a stand-in, on every server. Use this for a password, connection string or private key a program needs directly. Runs that already started keep what they have.",
        confirmLabel: "Make readable", danger: true,
      });
      if (!ok || left.signal.aborted) return;
    }
    try {
      const vars = readSecretVars(await api.patch(endpoint(name), { exposure: secret ? "readable" : "hidden" }, { signal: left.signal }));
      const after = vars.find(item => item.name === name);
      setVars(vars, { hint: secret
        ? `${name} is readable. The next run receives the real value.`
        : after?.protected
          ? `${name} is secret again. The next run receives a stand-in.`
          : `${name} stays readable (${after?.exposureReason || "it is used outside HTTPS"}).` });
    } catch (error) {
      if ((error as Error)?.name === "AbortError") return;
      store.update({ hint: (error as Error)?.message || "Couldn't change that variable." });
    }
  }

  async function remove(name: string): Promise<void> {
    const ok = await confirmDialog({ title: `Remove ${name}?`, body: removeBody, confirmLabel: "Remove", danger: true });
    if (!ok || left.signal.aborted) return;
    try {
      setVars(readSecretVars(await api.del(endpoint(name), undefined, { signal: left.signal })), { hint: `Removed ${name}.` });
    } catch (error) {
      if ((error as Error)?.name === "AbortError") return;
      store.update({ hint: (error as Error)?.message || "Couldn't remove that variable." });
    }
  }

  const render = () => { if (!left.signal.aborted) patch(root, view(store.get())); };
  const cleanups = [
    store.subscribe(render),
    delegate(root, (name, action) => {
      if (name === "fold-name") return foldName(action);
      if (name === "secret") return store.update({ secret: action.checked === true });
      if (name === "save") return save();
      if (name === "mode") return switchMode(action.data.name ?? "");
      if (name === "remove") return remove(action.data.name ?? "");
      return undefined;
    }),
  ];
  // Leaving the name field settles it: trimmed and folded.
  root.addEventListener("focusout", event => {
    const target = event.target as HTMLInputElement | null;
    if (target?.classList?.contains("secret-name")) target.value = target.value.trim().toUpperCase();
  }, { signal: left.signal });
  render();
  options.onVars?.(store.get().vars);

  return {
    update(next) {
      if (next.userName) userName = next.userName;
      const fields: Partial<State> = {};
      if (next.disabled !== undefined) fields.disabled = next.disabled;
      if (next.vars) setVars(next.vars, fields);
      else store.update(fields);
    },
    unmount() {
      left.abort();
      for (const cleanup of cleanups) cleanup();
      root.replaceChildren();
    },
  };
}
