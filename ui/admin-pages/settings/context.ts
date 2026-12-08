// What the Settings page's sections share: the admin shell's host (what only the shell's own modules
// can do), the page context each section is built with, and the section shape the page assembles.
// The page itself is ui/admin-pages/settings.ts.
import type { Api } from "../../kit/api.ts";

// An /api/settings answer, read field by field the way the legacy form read it.
export type Settings = Record<string, any>;
// A form patch: the fields a section reads, in the PUT /api/settings shape.
export type Form = Record<string, unknown>;

export interface DialogOptions {
  title?: string;
  body?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  alternativeLabel?: string;
  danger?: boolean;
  alternativeDanger?: boolean;
  confirmOnly?: boolean;
}

// One activation-reaction field of a chat system, declared by the admin shell: the release names
// no chat system, so which systems take reactions, and their copy, come from the shell.
export interface ReactionField {
  // The /api/settings field (an array of emoji names).
  setting: string;
  id: string;
  label: string;
  placeholder?: string;
  // Help text; a { code } part is shown as code.
  hint?: readonly (string | { code: string })[];
}

// The chat-system wording of the Messages and Access sections, from the admin shell. Without it the
// page uses neutral wording and shows no reaction fields.
export interface SettingsChatCopy {
  reactions?: readonly ReactionField[];
  // The reactions that show a thread's state on its first message, where a chat system has them:
  // one box per state of the `threadStatusReactions` setting.
  statusReactions?: {
    title: string;
    description: string;
    fields: readonly { state: string; id: string; label: string; placeholder: string }[];
  };
  repliesTitle?: string;
  replyCost?: string;
  approvalAuto?: string;
  testersDescription?: string;
  testersLabel?: string;
  trustedApps?: string;
  // Where a voice note's transcript comes from while local transcription is not installed.
  voiceNoteFallback?: string;
  // Extra search keywords of the chat connection status destination.
  connectionKeywords?: string;
  // Live, non-setting parts of the settings answer (a connection snapshot) a refused save ignores.
  liveKeys?: readonly string[];
  // The chat connection cards, one per chat system, in order (./connections.ts).
  connections?: readonly ConnectionCard[];
  // The Composio SDK mode's help line while the license allows it.
  composioSdkHelp?: string;
  // An example of toolkit slugs for the Composio app allow-list.
  composioAppsPlaceholder?: string;
  // Which turns always fail over automatically, under the failover mode.
  failoverAutomatic?: string;
}

// Help text with code, strong and emphasised parts. A `live` part is text computed from each
// settings answer (an endpoint, a command), shown as code when `code` is set.
export type RichText =
  | string
  | { code: string }
  | { strong: string }
  | { em: string }
  | { live(settings: Settings): string; id: string; code?: boolean }
  | readonly RichText[];

// One control of a chat connection card. `read` is where the stored value sits in the settings
// answer and `write` the PUT field it is sent as; both are dot paths (a nested object), and `read`
// defaults to `write`.
export interface ConnectionField {
  // secret: a write-only password field with a reveal; key: a write-only text area (sent when
  // typed, never shown); lines: one value per line (a list); the rest are plain controls.
  type: "secret" | "key" | "text" | "textarea" | "lines" | "select" | "check" | "number";
  id: string;
  label: RichText;
  write: string;
  read?: string;
  placeholder?: string;
  rows?: number;
  maxlength?: number;
  min?: number;
  max?: number;
  step?: number;
  autocomplete?: string;
  options?: readonly { value: string; label: string }[];
  // Painted (and, for a number, read) when the stored value is empty.
  fallback?: string | number;
  // Send the trimmed text.
  trim?: boolean;
  // A secret's stored state: its has/last-four fields in the answer and the settings field the
  // reveal fetches (no reveal without it). Left out, each comes from the schema's declaration of
  // the `write` key (its listing paths, and its name when it is revealable), so a chat system's
  // credentials are declared once, in the gateway settings table. `stateText` replaces the
  // "set · ••••1234" wording.
  has?: string;
  last4?: string;
  reveal?: string;
  stateText?(settings: Settings): string;
  // The state shows inside the label line instead of under the field.
  stateInLabel?: boolean;
  // A "clear" button that, armed, sends `write: true` (left out: the schema's clear flag of the
  // `write` key; the button hides while there is none).
  clear?: { id: string; write?: string };
}

export interface ConnectionAction {
  id: string;
  label: string;
  // The button's look: ghost (row), dz-btn (danger), clear-tok (small).
  look: "ghost" | "dz-btn" | "clear-tok";
  // A POST without a body.
  path: string;
  // The banner while the request runs; a failure then shows in the banner. Without it a failure
  // shows on the Save bar.
  pending?: "connecting" | "disconnecting";
  // The connection state in the answer.
  connection(answer: Settings): Settings | null | undefined;
  // A line for the Save bar once it answered.
  saved?(connection: Settings): string;
  // After the request (the health the dashboard shows).
  then?(): unknown;
}

// The connection doctor of a card: an admin-only check of the saved setup, with an optional repair
// and the people who installed the app (each approvable through the Users API on a click).
export interface ConnectionDoctor {
  title: string;
  description: string;
  run: { id: string; label: string; path: string; running: string };
  reconcile?: { id: string; label: string; path: string; running: string };
  resultId: string;
}

export type ConnectionBlock =
  | { desc: RichText }
  | { steps: readonly RichText[] }
  | { field: ConnectionField }
  | { grid: readonly ConnectionField[] }
  // Shown only while the check box of this id is ticked.
  | { requires: string; fields: readonly ConnectionField[] }
  // A block of the shell's own markup (a long setup guide).
  | { node(): Node | null }
  | { actions: readonly ConnectionAction[]; layout: "row-actions" | "tok-foot" }
  | { doctor: ConnectionDoctor };

export interface ConnectionCard {
  // The card's search keywords (data-setkey).
  keywords: string;
  title: string;
  hint: string;
  status: {
    id: string;
    // What the banner says before the first answer.
    initial: string;
    connection(settings: Settings): Settings | null | undefined;
    connected(connection: Settings): string;
    idle: string;
  };
  blocks: readonly ConnectionBlock[];
}

// One key the settings form writes, as GET /api/settings/schema declares it
// (src/web/gateway-settings-schema.ts): what it is, never a value. A section declares the same
// facts for each control it draws through ./fields.ts declaredField, so the page still paints and
// saves against a daemon older than the schema route; the schema's declaration, once read,
// replaces them (its range, its secret's listing paths and clear flag, its restart note).
export type SettingApplies = "live" | "next-turn" | "reconnect" | "container" | "restart";
export type SettingListing = { path: string } | { has: string; last4?: string } | "omitted";
export interface SettingWrite {
  kind: "boolean" | "integer" | "number" | "choice" | "string" | "list" | "secret" | "custom";
  min?: number;
  above?: number;
  max?: number;
  // A number the save rounds down (a number-kind key whose stored value is whole).
  integer?: boolean;
  values?: readonly string[];
  maxLength?: number;
  // A secret's clear flag (`clear<Name>: true` removes the stored value).
  clear?: string;
}
export interface SettingDescriptor {
  name: string;
  applies?: SettingApplies;
  secret?: "revealable" | "write-only" | "hash";
  listing: SettingListing;
  write: SettingWrite;
}

// The engine controls only the admin shell has while its other pages share them (the license
// manager, the license picker and the model lists of public/admin-licenses.js and public/app.js).
export interface SettingsEnginesHost {
  // Mount the license manager in this element (once) and paint it from the shell's engine state.
  licenses(root: HTMLElement): void;
  // The gateway default's license picker on this harness select (mounted once), or null without
  // engine manifests.
  defaultPicker(select: HTMLSelectElement): { value: string; pool: unknown; set(engine: string, pool: unknown): void } | null;
  // Fill a model select with an engine's models; a saved model the engine owns stays listed.
  models(select: HTMLSelectElement, engine: string, value: string, blankLabel: string): void;
  // Keep an effort select on the efforts of the model select's model (blank reads "CLI default").
  efforts(model: HTMLSelectElement, effort: HTMLSelectElement, engine: string, value: string): void;
  // The usable licenses a single-engine choice offers (a model shortcut), and a license's name.
  choices(): readonly { id: string; label: string }[];
  label(id: string): string;
  // The models a shortcut may name for an engine.
  shortcutModels(engine: string): readonly { value: string; label: string }[];
  // The license switches as the page shows them (saved with Save).
  enabled(): Readonly<Record<string, boolean>>;
  // The harnesses the engine manifests name, in their order (absent from an older shell).
  harnesses?(): readonly SettingsHarness[];
}

// One harness as the Agent defaults draw it, from its own license's manifest.
export interface SettingsHarness {
  id: string;
  // "Claude Code", and the shorter name its own license ships with ("Claude").
  label: string;
  shortLabel: string;
  beta: boolean;
  // Its own id is a license-only template: it runs only through an added license.
  template: boolean;
  // The settings keys of its gateway default model and effort, and of its utility-turn (memory
  // review) model when it declares one ("" otherwise).
  defaultModelKey: string;
  defaultEffortKey: string;
  utilityModelKey: string;
  // Why none of its licenses can be the gateway default ("" when they can).
  defaultRefusal: string;
}

// What the admin shell (public/app.js) gives the page. Every member is optional: without the shell
// the page still paints, reads and saves its own sections.
export interface AdminSettingsHost {
  // Paint the shell's own state from a settings answer (and the user directory answer, or null when
  // it could not be read), before the page's sections paint.
  paint?(settings: Settings, users: unknown): void;
  // Adjust the patch about to be sent (fields that travel together).
  adjustPatch?(patch: Form, form: Form): void;
  // Extra request fields of a save and how its success reads.
  saveOptions?(form: Form): { body?: Form; savedText?(result: Settings): string };
  // After a successful save, and after every load.
  saved?(): Promise<void> | void;
  loaded?(): Promise<void> | void;
  // The license answer was painted: the shell gates its own controls on its features.
  licensePainted?(license: Settings): void;
  // The engine license cards follow the shell's license switches.
  refreshFeatureCards?(): void;
  // Controls that save through their own request and never mark the page as edited.
  selfSaving?: string;
  chat?: SettingsChatCopy;
  confirm?(options: DialogOptions): Promise<unknown>;
  info?(options: DialogOptions): Promise<unknown>;
  userPicker?(element: HTMLElement, options: { selected: readonly string[]; onChange(): void }): { getValues(): string[] } | null;
  // Mount (or refresh) the self-saving admin identity card.
  adminAccess?(element: HTMLElement): Promise<unknown>;
  // A fresh admin sign-in before a change of the public address.
  freshAdminAuth?(): Promise<unknown>;
  // The value of a write-only setting, behind the dashboard's own re-check (POST /api/secrets/reveal).
  reveal?(field: string): () => Promise<string>;
  conversationsChanged?(): Promise<unknown>;
  usersChanged?(): Promise<unknown>;
  // Open another admin page (a search result for a setting that moved there).
  openDestination?(href: string): void;
  engines?: SettingsEnginesHost;
}

export interface SettingsContext {
  readonly api: Api;
  readonly host: AdminSettingsHost;
  markDirty(): void;
  dirty(): boolean;
  confirm(options: DialogOptions): Promise<unknown>;
  info(options: DialogOptions): Promise<unknown>;
  // A reveal fetch for a write-only settings field, or null without the shell's re-check.
  reveal(field: string): (() => Promise<string>) | null;
  // The schema's declaration of a settings key, or null (no schema read, or a key it does not
  // declare): the section's own declaration then stands.
  declared(name: string): SettingDescriptor | null;
  // The license answer was painted: every section and the shell gate controls on its features.
  licensed(license: Settings): void;
}

export interface SettingsSection {
  sec: string;
  element: HTMLElement;
  paint?(settings: Settings): void;
  read?(): Form;
  // The page is shown again (not on its first load).
  shown?(): void;
  // The license answer was painted (its features gate controls).
  licensed?(license: Settings): void;
  // The controls it draws from declarations (their names and labels, for the Save bar).
  declared?: readonly { name: string; title: string }[];
  unmount?(): void;
}
