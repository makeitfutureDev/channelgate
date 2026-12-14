// Where a conversation's agent works: its work folder, the additional host folders mounted beside
// it, and the Google Drive folder synced with it. Declared once here and written by the one
// workspace writer below, the same on every door (typed /workdir, /folders and /drive in every
// chat, the settings pages, the agent's `change_setting`); never by voice.
//
// The work folder and the additional folders decide what a conversation's container mounts, so
// every value goes through the containment checks every door already shared — the allowlisted
// roots (web/security.js resolveWithinRoots), the daemon's own trees and other conversations'
// folders (../workdir-boundary.js forbiddenWorkDirReason), the additional folders' own rules
// (../extra-folders.js validateExtraFolder) — called here, never copied. Nothing here mounts
// anything: the container is recreated at its next spawn by its create-time fingerprint, and the
// runtime resolver checks every stored entry again at every spawn and fails it closed.
//
// A path is resolved on disk only for an organization admin (`parseReadsHost`): anybody else is
// refused for authority before the value is read, and never learns whether a path exists.
import path from "node:path";
import { statSync } from "node:fs";
import type { ChannelSettings } from "../../config/channel-settings.ts";
import { enterpriseFeatureEnabled } from "../../ee/feature-entitlements.js";
import { platformFolderName } from "../../platforms/registry.js";
import { allowedFsRoots, resolveWithinRoots } from "../../web/security.js";
import { driveSyncBlockedBy, driveSyncStatusLine, type DriveSyncStatus } from "../drive-status.ts";
import { driveSyncStatus, parseDriveFolderId } from "../drivesync.js";
import { MAX_EXTRA_FOLDERS, normalizeExtraFolders, validateExtraFolder } from "../extra-folders.js";
import { effectiveWorkDir } from "../folders.js";
import { forbiddenWorkDirReason } from "../workdir-boundary.js";
import { BY_VOICE } from "./posture.ts";
import { invalid } from "./refusal.ts";
import type { OutcomeDiff, PlannedChange, SettingWriter, WriterInput, WriterPlan } from "./service.ts";
import type { AuthorityRule, DoorEntry, ReadContext, SettingDefinition, SettingDoor } from "./types.ts";

type Meta = ChannelSettings;
type Folder = { path: string; mode: "rw" | "ro" };

export const WORKSPACE_WORK_DIR = "workspace.workDir";
export const WORKSPACE_EXTRA_FOLDERS = "workspace.extraFolders";
export const WORKSPACE_DRIVE_FOLDER = "workspace.driveFolder";

const workDirOf = effectiveWorkDir as (slug: string, meta: Meta) => string;
const driveSyncStatusOf = driveSyncStatus as (slug: string) => DriveSyncStatus;
const normalized = normalizeExtraFolders as (value: unknown) => Folder[];
const validate = validateExtraFolder as (candidate: string, options: { slug: string; workDir: string; others: Folder[] }) => { path?: string; error?: string };
const forbiddenReason = forbiddenWorkDirReason as (candidate: string, options: { slug: string; allowSharedFolder?: boolean }) => string;
const resolveWithin = resolveWithinRoots as (candidate: string, roots: string[]) => string | null;
const MAX = MAX_EXTRA_FOLDERS as number;

// ── Who may change them, and through which door ──────────────────────────────────────────────
// An organization admin, on every door, as the agent's tools and the admin dashboard always asked;
// everybody in the conversation may read them (the agent's get_* tools were everyone's).
const adminOnly = (): AuthorityRule => "admin";
const anyParticipant = (): AuthorityRule => "participant";
const DOORS: Record<SettingDoor, DoorEntry> = Object.freeze({ command: "open", menu: "open", activity: "open", admin: "open", voice: { excluded: BY_VOICE }, tool: "open" });
const FOLDER_CARD_WHY = "Mounting another host folder into this conversation's container through the agent needs an organization admin's approval card.";

// ── The additional folders as text ────────────────────────────────────────────────────────────
// The value is one entry per line, `rw <path>` or `ro <path>`, in stored order ("" = none).
const foldersText = (list: readonly Folder[]): string => list.map((entry) => `${entry.mode} ${entry.path}`).join("\n");
const storedFolders = (meta: Meta | null | undefined): Folder[] => normalized(meta?.extraFolders);
/** One entry as typed: `rw <path>`, `ro <path>`, or a bare path (read-write). */
function folderEntry(text: string): Folder {
  const match = /^(rw|ro)\s+([\s\S]+)$/i.exec(text);
  return match ? { path: match[2].trim(), mode: match[1].toLowerCase() === "ro" ? "ro" : "rw" } : { path: text, mode: "rw" };
}
/** A list as text: lines, or `;` separated; empty entries are skipped. */
const folderLines = (text: string): Folder[] => text.split(/\r?\n|;/).map((entry) => entry.trim()).filter(Boolean).map(folderEntry);

/** A submitted value as text (a list of entries is accepted as the lines it stands for). */
function rawText(raw: unknown): string {
  if (raw == null) return "";
  if (Array.isArray(raw)) return raw.map((entry) => (typeof entry === "string" ? entry : `${(entry as Folder | null)?.mode === "ro" ? "ro" : "rw"} ${String((entry as Folder | null)?.path ?? "")}`)).join("\n");
  if (typeof raw !== "string") throw invalid("Name the folders as text: add <path> [ro|rw], remove <path>, none, or the whole list.");
  return raw;
}

type FolderOp = { kind: "add"; path: string; mode: Folder["mode"] } | { kind: "remove"; path: string } | { kind: "list"; text: string };
/**
 * What a submitted value asks for: `add <path> [ro|rw]` (a LAST word ro or rw is the mode, the
 * rest the path), `remove <path>`, or the whole list.
 */
function folderOp(text: string): FolderOp {
  const add = /^add\s+([\s\S]+)$/i.exec(text);
  if (add) {
    const moded = /^([\s\S]*\S)\s+(ro|rw)$/i.exec(add[1].trim());
    return moded ? { kind: "add", path: moded[1].trim(), mode: moded[2].toLowerCase() === "ro" ? "ro" : "rw" } : { kind: "add", path: add[1].trim(), mode: "rw" };
  }
  const remove = /^remove\s+([\s\S]+)$/i.exec(text);
  if (remove) return { kind: "remove", path: remove[1].trim() };
  return { kind: "list", text };
}

/**
 * The entries `toText` adds to `fromText`, or turns from read-only to read-write: what an approval
 * card through the agent names. An entry removed or narrowed to read-only widens nothing.
 */
export function extraFoldersWidening(fromText: string, toText: string): Folder[] {
  const before = new Map(folderLines(String(fromText ?? "")).map((entry) => [entry.path, entry.mode]));
  return folderLines(String(toText ?? "")).filter((entry) => !before.has(entry.path) || (before.get(entry.path) === "ro" && entry.mode === "rw"));
}
/**
 * The entries a submitted value would add to the conversation's stored additional folders, or turn
 * from read-only to read-write, read WITHOUT the host: `add <path> [ro|rw]`, `remove <path>`,
 * `none` or the whole list, with paths only made absolute in form (path.resolve), never resolved
 * on disk. The agent's control-plane gate (src/mcp/gateway-server.js) posts its approval card from
 * this before the change is tried; the change itself is parsed and checked again when it is
 * applied, so a value this reads loosely is refused there in words. A value with a relative path
 * widens nothing here: the layer refuses it without a card.
 */
export function extraFoldersRequestWidens(meta: Meta | null | undefined, raw: unknown): Folder[] {
  const stored = foldersText(storedFolders(meta));
  let text: string;
  try { text = rawText(raw).trim(); } catch { return []; }
  if (!text || /^none$/i.test(text)) return [];
  const op = folderOp(text);
  if (op.kind === "remove") return [];
  const wanted = op.kind === "add" ? [{ path: op.path, mode: op.mode }] : folderLines(op.text);
  if (!wanted.every((entry) => path.isAbsolute(entry.path))) return [];
  const asked = wanted.map((entry) => ({ path: path.resolve(entry.path), mode: entry.mode }));
  return extraFoldersWidening(stored, foldersText(op.kind === "add" ? [...storedFolders(meta), ...asked] : asked));
}

const toolFolders: DoorEntry = ({ from, to }) =>
  (extraFoldersWidening(typeof from === "string" ? from : "", typeof to === "string" ? to : "").length ? { card: "admin", needs: "admin", why: FOLDER_CARD_WHY } : "open");

const TOO_MANY = `This channel already mounts ${MAX} additional folders, the maximum. Remove one first.`;

// ── Parsing ───────────────────────────────────────────────────────────────────────────────────
const slugOf = (ctx: ReadContext): string => String(ctx.target.slug || "");
/**
 * The work folder an additional folder must not overlap: the one a turn uses, Lean aside — the
 * one THIS change ends up with when it moves the work folder too (the admin dashboard's rule). A
 * work folder that is not accepted is refused at its own step; the stored one is checked meanwhile.
 */
function workDirForCheck(ctx: ReadContext): string {
  const meta = { ...(ctx.meta || {}), cleanMode: false };
  if (ctx.submitted?.has(WORKSPACE_WORK_DIR)) {
    try { return workDirOf(slugOf(ctx), { ...meta, workDir: parseWorkDir(ctx.submitted.get(WORKSPACE_WORK_DIR), ctx) }); } catch { /* refused at its own step */ }
  }
  return workDirOf(slugOf(ctx), meta);
}

/** A work folder as submitted: "" (or none/off) for the default folder, else the real path of an allowed directory. */
export function parseWorkDir(raw: unknown, ctx: ReadContext): string {
  const text = rawText(raw);
  const trimmed = text.trim();
  if (!trimmed || /^(none|off)$/i.test(trimmed)) return "";
  if (!path.isAbsolute(trimmed)) throw invalid("Provide an ABSOLUTE path, e.g. /srv/projects/app.");
  // The same containment as the admin dashboard's field: realpath-resolved (symlinks followed)
  // inside an allowlisted root. The trimmed value first, then the value as typed, for a folder
  // whose own name ends in a space.
  const roots = (allowedFsRoots as () => string[])();
  const real = resolveWithin(trimmed, roots) || resolveWithin(text, roots);
  if (!real) throw invalid(`That path doesn't exist or is outside the allowed root${roots.length > 1 ? "s" : ""} (${roots.join(", ")}).`);
  let isDir = false;
  try { isDir = statSync(real).isDirectory(); } catch { isDir = false; }
  if (!isDir) throw invalid(`That path is not a directory:\n${real}`);
  // Never the daemon's own trees or a parent exposing several conversations; an exact shared
  // folder is an admin's explicit choice.
  const forbidden = forbiddenReason(real, { slug: slugOf(ctx), allowSharedFolder: true });
  if (forbidden) throw invalid(`Refused: ${real} is ${forbidden}. Choose a project directory instead.`);
  return real;
}

/** The additional folders as submitted, as the list they make (text, one entry per line). */
export function parseExtraFolders(raw: unknown, ctx: ReadContext): string {
  const text = rawText(raw).trim();
  if (!text || /^none$/i.test(text)) return "";
  const slug = slugOf(ctx);
  const stored = storedFolders(ctx.meta);
  const op = folderOp(text);
  if (op.kind === "add") {
    if (stored.length >= MAX) throw invalid(TOO_MANY);
    const checked = validate(op.path, { slug, workDir: workDirForCheck(ctx), others: stored });
    if (checked.error || !checked.path) throw invalid(checked.error || "That folder was not accepted.");
    return foldersText([...stored, { path: checked.path, mode: op.mode }]);
  }
  if (op.kind === "remove") {
    const wanted = path.resolve(op.path);
    if (!stored.some((entry) => entry.path === wanted)) throw invalid(`${wanted} is not one of this channel's additional folders.`);
    return foldersText(stored.filter((entry) => entry.path !== wanted));
  }
  const wanted = folderLines(op.text);
  if (wanted.length > MAX) throw invalid(`A channel mounts at most ${MAX} additional folders; that list names ${wanted.length}.`);
  // A list that is what is stored is not checked again (the admin dashboard's rule): an entry
  // stored before a root was narrowed stays removable without first failing the whole list.
  if (foldersText(normalized(wanted)) === foldersText(stored) && wanted.every((entry) => path.isAbsolute(entry.path))) return foldersText(stored);
  const accepted: Folder[] = [];
  const workDir = workDirForCheck(ctx);
  for (const entry of wanted) {
    const checked = validate(entry.path, { slug, workDir, others: accepted });
    if (checked.error || !checked.path) throw invalid(checked.error || "That folder was not accepted.");
    accepted.push({ path: checked.path, mode: entry.mode });
  }
  return foldersText(accepted);
}

/**
 * A Drive folder as submitted: "" (or off/none) unlinks; else a link a folder id can be read from,
 * as typed — without the `<…>` (and `|label`) Slack wraps around a pasted link.
 */
export function parseDriveFolder(raw: unknown): string {
  const typed = rawText(raw).trim();
  const trimmed = (/^<([^<>|\s]+)(?:\|[^<>]*)?>$/.exec(typed)?.[1] ?? typed).trim();
  if (!trimmed || /^(off|none)$/i.test(trimmed)) return "";
  if (!(parseDriveFolderId as (link: string) => string | null)(trimmed)) {
    throw invalid("That doesn't look like a Google Drive folder link. Paste the folder URL (…/folders/<id>), an ?id=<id> link, or the bare folder id.");
  }
  return trimmed;
}

// ── Reading ───────────────────────────────────────────────────────────────────────────────────
/** What a work folder's value does not say: the default folder it stands for, or why runs are refused. */
function workDirDetail(value: string, ctx: ReadContext): string {
  const slug = slugOf(ctx);
  if (!value) return `Default gateway folder (~/ChannelGate/${(platformFolderName as (id: unknown) => string)(ctx.meta?.platform)}/${slug})`;
  const reason = forbiddenReason(value, { slug, allowSharedFolder: true });
  if (!reason) return "";
  // Another conversation is not named to whoever reads this conversation's settings.
  const said = /another conversation/.test(reason) ? reason.replace(/\s*\([^()]*\)$/, "") : reason;
  return `Stored work folder ${value} is ${said} — runs are refused until an admin changes it.`;
}

const DRIVE_ENTERPRISE = "Google Drive synchronization requires an active Enterprise license.";
const driveEntitled = (): boolean => (enterpriseFeatureEnabled as (key: string) => boolean)("driveSync");

const base = { group: "workspace", scopes: ["channel"], writer: "workspace", authority: adminOnly, readable: anyParticipant } as const;

const workDir: SettingDefinition<string> = {
  ...base,
  key: WORKSPACE_WORK_DIR,
  label: "Work folder",
  description: "The folder this conversation's agent works in, mounted read-write into its container: an absolute path to an existing directory inside the allowed root, never one of the gateway's own trees. `none` goes back to the default gateway folder. Applies from the next message.",
  kind: "text",
  parseReadsHost: true,
  doors: DOORS,
  read: async (ctx) => {
    const value = String(ctx.meta?.workDir || "").trim();
    const detail = workDirDetail(value, ctx);
    return { value, effective: workDirOf(slugOf(ctx), ctx.meta || {}), inheritedFrom: value ? null : "gateway", ...(detail ? { detail } : {}) };
  },
  parse: parseWorkDir,
  command: { name: "workdir", usage: "/workdir [path|none]" },
};

const extraFolders: SettingDefinition<string> = {
  ...base,
  key: WORKSPACE_EXTRA_FOLDERS,
  label: "Additional folders",
  description: "Host folders mounted into this conversation's container beside its work folder, at the same paths, one per line as `rw <path>` or `ro <path>`. "
    + "Change them with `add <path> [ro|rw]` (read-write unless the last word is ro), `remove <path>`, `none`, or the whole list (lines, or `;` separated; a bare path is read-write). "
    + `Each must be an existing directory inside the allowed root, outside the gateway's own trees, and overlap neither the work folder nor another entry; at most ${MAX}. `
    + "Another conversation's folder is allowed: this conversation's members then see its files, instructions and memory. Applies from the next message, which recreates the container.",
  kind: "text",
  multiline: true,
  parseReadsHost: true,
  doors: { ...DOORS, tool: toolFolders },
  read: async (ctx) => {
    const value = foldersText(storedFolders(ctx.meta));
    return { value, effective: value, inheritedFrom: null };
  },
  parse: parseExtraFolders,
  command: { name: "folders", usage: "/folders [add <path> [ro|rw]|remove <path>|none]" },
};

const driveFolder: SettingDefinition<string> = {
  ...base,
  key: WORKSPACE_DRIVE_FOLDER,
  label: "Google Drive folder",
  description: "The Google Drive folder two-way-synced with this conversation's whole work folder (agent instructions, memory, secrets and anything in .driveignore stay local): "
    + "a folder link (…/folders/<id>), an ?id=<id> link or a bare folder id; `off` unlinks it. Linking needs an Enterprise license, Drive sync switched on with a service-account key in Settings, "
    + "and the folder shared with that account. Takes effect on the next sync.",
  kind: "text",
  doors: DOORS,
  read: async (ctx) => {
    const value = String(ctx.meta?.syncDriveFolder || "").trim();
    // The daemon's last pass of this conversation (its own memory; nothing elsewhere): a folder the
    // last pass could not open is never promised a sync. A shared setup syncs under its owner's slug.
    const slug = String((ctx.meta?.workspaceLink as { slug?: string } | undefined)?.slug || ctx.target.slug || "");
    const blocked = value && slug ? driveSyncBlockedBy(driveSyncStatusOf(slug)) : "";
    return { value, effective: value, inheritedFrom: null, detail: driveSyncStatusLine({ linked: Boolean(value), blocked }) };
  },
  // Linking a folder needs the Enterprise entitlement, whoever asks (the dashboard's and the
  // tool's own gate say the same); unlinking never does. Asked of the setting as a whole (`from`
  // and `to` both the stored value): withheld when nothing is linked, since linking is all left.
  withheld: (_ctx, { from, to }) => {
    if (driveEntitled()) return null;
    if (from === to) return from ? null : DRIVE_ENTERPRISE;
    return to && to !== from ? DRIVE_ENTERPRISE : null;
  },
  parse: (raw) => parseDriveFolder(raw),
  command: { name: "drive", usage: "/drive [link|off]" },
};

export const WORKSPACE_SETTINGS: readonly SettingDefinition[] = Object.freeze([workDir, extraFolders, driveFolder].map((definition) => Object.freeze(definition) as unknown as SettingDefinition));

// ── The writer ────────────────────────────────────────────────────────────────────────────────
const FIELDS: Record<string, "workDir" | "extraFolders" | "syncDriveFolder"> = {
  [WORKSPACE_WORK_DIR]: "workDir", [WORKSPACE_EXTRA_FOLDERS]: "extraFolders", [WORKSPACE_DRIVE_FOLDER]: "syncDriveFolder",
};
/** The three stored fields as these settings read them. */
const readsOf = (meta: Meta): Record<string, string> => ({
  workDir: String(meta.workDir || "").trim(),
  extraFolders: foldersText(storedFolders(meta)),
  syncDriveFolder: String(meta.syncDriveFolder || "").trim(),
});

/** Every workspace setting a write moved, as the settings read them before and after. */
export function workspaceOutcomes(before: Meta, after: Meta): OutcomeDiff[] {
  const was = readsOf(before), now = readsOf(after);
  return Object.entries(FIELDS).map(([key, field]) => ({ key, from: was[field], to: now[field] }));
}

/**
 * The additional folders after one change, on the record being replaced. An `add` or a `remove`
 * is applied again to what is stored NOW (the tools' atomic merge): two adds planned on the same
 * record both land, an add whose folder is there by then and a remove whose folder is gone write
 * nothing for it. A whole list replaces what is stored. Null when nothing moves.
 */
function foldersAfter(current: Meta, change: PlannedChange): Folder[] | null {
  const now = storedFolders(current);
  const planned = folderLines(String(change.value ?? "")), before = folderLines(String(change.from ?? ""));
  const op = folderOp(rawText(change.raw).trim());
  if (op.kind === "add") {
    const next = [...now];
    for (const entry of planned) if (!before.some((was) => was.path === entry.path) && !next.some((kept) => kept.path === entry.path)) next.push(entry);
    if (next.length === now.length) return null;
    if (next.length > MAX) throw invalid(TOO_MANY);
    return next;
  }
  if (op.kind === "remove") {
    const removed = before.filter((was) => !planned.some((entry) => entry.path === was.path)).map((was) => was.path);
    const next = now.filter((entry) => !removed.includes(entry.path));
    return next.length === now.length ? null : next;
  }
  return foldersText(planned) === foldersText(now) ? null : planned;
}

/** The keys to write over `current` for these changes; null when nothing would move. */
function workspacePatch(current: Meta, changes: readonly PlannedChange[]): Partial<Meta> | null {
  const patch: Partial<Meta> = {};
  for (const change of changes) {
    const key = change.definition.key;
    if (key === WORKSPACE_WORK_DIR) patch.workDir = String(change.value ?? "");
    else if (key === WORKSPACE_DRIVE_FOLDER) patch.syncDriveFolder = String(change.value ?? "");
    else if (key === WORKSPACE_EXTRA_FOLDERS) {
      const next = foldersAfter(current, change);
      if (next) patch.extraFolders = next;
    }
  }
  return workspaceOutcomes(current, { ...current, ...patch }).some(({ from, to }) => from !== to) ? patch : null;
}

export const workspaceWriter: SettingWriter = {
  async plan(input: WriterInput): Promise<WriterPlan> {
    if (input.scope !== "channel") throw invalid("A conversation's folders are settings of the conversation.");
    const meta = input.ctx.meta || {};
    const changes = input.changes;
    return {
      stored: changes.map((change) => ({ field: FIELDS[change.definition.key], setting: change.definition.key, value: change.from })),
      // Each setting is set to what was asked whatever the others hold by then; a folder added or
      // removed is applied again to the list stored at the write.
      comparesStored: false,
      storedIn: (current) => readsOf(current as Meta),
      preview: workspaceOutcomes(meta, { ...meta, ...(workspacePatch(meta, changes) || {}) }),
      // No effects: nothing is provisioned on these changes. The container is recreated at its
      // next spawn by its create-time fingerprint, and the resolver checks every entry there.
      channel: {
        patch: (current) => workspacePatch(current, changes),
        outcomes: workspaceOutcomes,
      },
    };
  },
};
