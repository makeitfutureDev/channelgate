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
}

// What the admin shell (public/app.js) gives the page. Every member is optional: without the shell
// the page still paints, reads and saves its own sections.
export interface AdminSettingsHost {
  // The sections the shell still renders itself, by their data-sec, placed into the page's body in
  // the page's category order (they keep their own markup and handlers).
  legacySections?(): Readonly<Record<string, HTMLElement>>;
  // Paint the shell's own sections and state from a settings answer (and the user directory answer,
  // or null when it could not be read).
  paint?(settings: Settings, users: unknown): void;
  // The shell's sections in the PUT shape; throws a message for an invalid field.
  read?(): Form;
  // Adjust the patch about to be sent (fields that travel together).
  adjustPatch?(patch: Form, form: Form): void;
  // Extra request fields of a save and how its success reads.
  saveOptions?(form: Form): { body?: Form; savedText?(result: Settings): string };
  // After a successful save, and after every load.
  saved?(): Promise<void> | void;
  loaded?(): Promise<void> | void;
  // The license answer was painted: the shell gates its own controls on its features.
  licensePainted?(license: Settings): void;
  // The shell's feature cards (engine licenses) follow their switches.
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
}

export interface SettingsSection {
  sec: string;
  element: HTMLElement;
  paint?(settings: Settings): void;
  read?(): Form;
  // The page is shown again (not on its first load).
  shown?(): void;
  unmount?(): void;
}
