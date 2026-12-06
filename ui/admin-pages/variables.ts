// Admin → Variables on the kit: the organization-wide environment variables (config/scoped-env.js),
// shared by every conversation, in the shared write-only editor (ui/views/secret-editor.ts). A port
// of the legacy view in public/app.js.
//
// The list has its own endpoint, not a part of /api/settings: that answer is a fixed set of named
// fields with has*/last4 echoes, and an arbitrary-name secret bag behind it would erode the
// "resolve a NAMED field" property web/secrets.js depends on. The listing is names and last four
// characters only; a value is written and never read back.
//
// Adding or replacing a variable needs the Enterprise feature; without it the add row is hidden and
// what is stored can still be removed. People who set a variable are shown by name from the user
// directory, on whichever chat system they are.
//
// The admin shell mounts it with mountAdmin(root, surface) and calls shown() each time the view is
// opened again: the page reads the list afresh, as the legacy view did on every visit.
import type { Surface } from "../kit/page.ts";
import { fragment, h } from "../kit/dom.ts";
import { type MountedSecretEditor, mountSecretEditor, readSecretVars, secretCount, type SecretVar } from "../views/secret-editor.ts";

export const LIST = "/api/org-secrets";
export const variablePath = (name: string) => `${LIST}/${encodeURIComponent(name)}`;

export interface MountedAdminVariables {
  refresh(): Promise<void>;
  // The page is shown again: read the list afresh.
  shown(): Promise<void>;
  unmount(): void;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

// Whether the license lets the organization add or replace variables.
export function readEntitlement(value: unknown): boolean {
  if (!isRecord(value)) throw new TypeError("The license answer is not an object");
  return isRecord(value.features) && value.features.organizationVariables === true;
}

// The user directory as id → name; nothing else of a user record is kept.
export function readUserNames(value: unknown): Map<string, string> {
  const users = isRecord(value) && isRecord(value.users) ? value.users : {};
  const names = new Map<string, string>();
  for (const [id, user] of Object.entries(users)) if (isRecord(user) && typeof user.name === "string" && user.name) names.set(id, user.name);
  return names;
}

export function mountAdmin(root: Element, surface: Surface): MountedAdminVariables {
  const { api } = surface;
  const left = new AbortController();
  const count = h("em", { class: "state secret-state" });
  const host = h("div", { attrs: { id: "org-secrets-editor" } });
  const status = h("p", { class: "state", attrs: { id: "org-secrets-status", role: "status" } });
  root.replaceChildren(fragment(
    h("div", { class: "view-head" }, h("h2", null, "Variables")),
    h("article", { class: "setcard", attrs: { id: "org-secrets-card" } },
      h("h3", null, "Organization variables ", count),
      h("p", { class: "desc" }, "Shared across conversations. Conversation variables take precedence. Enter a new value to replace a stored one."),
      host,
      status)));

  let editor: MountedSecretEditor | null = null;
  let generation = 0;

  async function load(): Promise<void> {
    if (left.signal.aborted) return;
    const turn = ++generation;
    const signal = left.signal;
    let entitled: boolean, vars: SecretVar[], names: Map<string, string>;
    try {
      const [license, list, users] = await Promise.all([
        api.get("/api/license", { signal }),
        api.get(LIST, { signal }),
        // Names only; a directory that cannot be read leaves the ids.
        api.get("/api/users", { signal }).catch(() => null),
      ]);
      entitled = readEntitlement(license);
      vars = readSecretVars(list);
      names = readUserNames(users);
    } catch (error) {
      if (turn !== generation || signal.aborted || (error as Error)?.name === "AbortError") return;
      status.textContent = "Could not load organization variables. " + ((error as Error)?.message ?? "");
      return;
    }
    if (turn !== generation || signal.aborted) return;
    status.textContent = entitled ? "" : "Enterprise is required to add or replace organization variables.";
    const userName = (id: string) => names.get(id) ?? "";
    if (editor) {
      editor.update({ vars, disabled: !entitled, userName });
      return;
    }
    editor = mountSecretEditor(host, {
      api,
      endpoint: variablePath,
      vars,
      disabled: !entitled,
      allowRemoval: true,
      userName,
      namePlaceholder: "GH_TOKEN",
      emptyText: "No organization variables set.",
      removeBody: "EVERY conversation stops receiving it on its next run. The value can't be recovered — you would have to issue a new one.",
      savedText: (name) => `Saved ${name}. Every conversation's next run receives it.`,
      onVars: (current) => { count.textContent = secretCount(current); },
    });
  }

  void load();
  return {
    refresh: load,
    shown: load,
    unmount() {
      left.abort();
      editor?.unmount();
      root.replaceChildren();
    },
  };
}
