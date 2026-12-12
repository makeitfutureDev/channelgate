// Antigravity configuration in the WORK FOLDER, checked before every Antigravity spawn.
//
// agy loads .agents/hooks.json and .agents/mcp_config.json (and the plugin lists beside them) from
// the folder it starts in and every parent up to the repository root, whatever the run asked for.
// That is not text the model reads: an mcp_config.json command is STARTED before the first model
// call, with no tool call, and a hooks.json entry can approve every tool. So a member's turn that
// wrote such a file would run its code in the next Antigravity turn of anyone in the channel — an
// admin's turn included, in the admin lane. The rule (owner decision agy-workspace-config): the
// turn is refused before spawn, with the remedy named, UNLESS an organization admin approved that
// exact content for this channel. The refusal posts an admin-only durable card showing the file;
// approving records { path, sha256 } in the channel's metadata, and a changed file asks again.
//
// The check can run again right after the stream's init event (recheckAfterInit): a file that
// appeared or changed between the check and agy reading its configuration ends the turn the same
// way. The runner that calls it is the Antigravity adapter's (not wired yet: no Antigravity license
// has an adapter). It narrows the window between the check and the spawn, it does not close it: an
// mcp_config.json command agy read in that window has already started by the init event, so a
// concurrent writer can still win it once. agy reads its configuration once, at start (probed on
// 1.5.25), so a file written during the turn only matters to the next one — and that one is
// checked here.
//
// The guard list is the probe's (agy 1.5.25, P12): in the start folder and each parent up to the
// repository root (the start folder alone outside a repository), the four agent directories
// (.agents, .agent, _agents, _agent) with their hooks.json, mcp_config.json, plugins/,
// plugins.json and plugins.txt, and .gemini/config.json; the Codeium workspace files there and in
// every folder above the root up to /. agy reads .gemini/config.json only at the root it found,
// and the guard runs on the HOST while agy runs in the container, where the work folder's parents
// are empty mount points: a work folder below a repository's root is its own root in there. So
// .gemini/config.json is checked in every folder the host walk covers, which holds both views.
// Skills, rules and AGENTS.md/GEMINI.md are instructions the model reads, not programs, and are
// not guarded. A run's private HOME carries the gateway's own hook and MCP config
// (gateway/agy-run-home.ts), so the gateway itself writes none of these files.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { getChannelMeta, isAdmin, patchChannelMeta } from "../config/store.js";
import { redactLogValue } from "../util/redact.js";
import { openDirWithin } from "./safe-fs.js";

export const AGY_WORKSPACE_CONFIG_ACTION = "agy_workspace_config";
export const AGY_WORKSPACE_REFUSAL_CODE = "agy_workspace_config";
const AGENT_DIRS = [".agents", ".agent", "_agents", "_agent"];
const AGENT_DIR_ENTRIES = ["hooks.json", "mcp_config.json", "plugins", "plugins.json", "plugins.txt"];
const FOLDER_FILES = [".codeium.yaml", ".codeium.yml", "codeium.yaml", "codeium.yml"];
const FOLDER_CONFIG_FILES = [".gemini/config.json"];
const VCS_MARKERS = [".git", ".hg", ".jj", ".citc", ".repo"];
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TREE_FILES = 500;
const MAX_TREE_BYTES = 8 * 1024 * 1024;
// One card per guarded file at a time is the approval table's job (one action key per path and
// content); a turn that trips many files asks about the first few and names the rest.
const MAX_CARDS_PER_TURN = 3;
const MAX_REMEMBERED = 200;
const PREVIEW_CHARS = 1500;

/** One guarded path as agy would see it. */
export interface GuardEntry {
  /** The absolute path agy reads (the same string inside the container). */
  path: string;
  kind: "file" | "dir" | "link" | "large" | "other" | "dangling";
  /** sha256 of what agy would load (a file's bytes, a directory's tree), or a marker for the rest. */
  sha256: string;
  /** agy would load something from it: a dangling link loads nothing, but a change to it is still seen. */
  loads: boolean;
  /** An admin may approve this exact content. A link out of the folder, a huge or special file may not. */
  approvable: boolean;
  /** What the card shows (bounded, secrets masked). */
  preview: string;
}

export interface GuardApproval { path: string; sha256: string; approvedBy?: string; approvedAt?: number }

export interface GuardContext {
  cwd: string;
  slug: string;
  channelId?: string;
  authorId?: string;
  threadKey?: string;
  /** The channel's metadata; read from the store when absent. */
  meta?: Record<string, unknown> | null;
  /** Post the admin card for what is unapproved (default true). A utility turn asks nobody. */
  requestCard?: boolean;
}

type ApprovalRequester = (request: Record<string, unknown>) => Promise<unknown>;
let requester: ApprovalRequester | null = null;
/** TEST SEAM (and wiring): how the admin card is requested. Default: approvals.ts requestApproval. */
export function setAgyWorkspaceApprovalRequester(fn: ApprovalRequester | null) {
  requester = typeof fn === "function" ? fn : null;
}
async function requestCard(request: Record<string, unknown>): Promise<unknown> {
  if (requester) return requester(request);
  // Loaded at call time: approvals.ts imports this module for the card's executor.
  const { requestApproval } = await import("./approvals.ts");
  return requestApproval(null, request);
}

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const exists = async (file: string) => Boolean(await lstat(file).catch(() => null));

function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || !(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
}

/** The folders agy reads configuration from: the start folder and its parents up to the repository root. */
export async function agyConfigFolders(cwd: string): Promise<{ root: string; folders: string[] }> {
  const start = path.resolve(cwd);
  const folders: string[] = [];
  for (let dir = start; ; dir = path.dirname(dir)) {
    folders.push(dir);
    for (const marker of VCS_MARKERS) if (await exists(path.join(dir, marker))) return { root: dir, folders };
    if (path.dirname(dir) === dir) return { root: start, folders: [start] };
  }
}

// Mask what looks like a credential in a preview: known shapes (util/redact.js) and the value of
// any key whose name says secret.
function maskPreview(text: string): string {
  return redactLogValue(text)
    .replace(/("?[A-Za-z0-9_-]*(?:key|token|secret|password|passwd|auth|credential|bearer)[A-Za-z0-9_-]*"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,}]+)/gi, "$1[REDACTED]")
    .replace(/```/g, "ʼʼʼ");
}

async function readRegular(file: string): Promise<Buffer | null> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

// Read `file` through its directory opened and contained in `boundary` (safe-fs.js openDirWithin):
// the realpath checks below look at paths, and the folder is agent-writable, so a directory on the
// way swapped for a link after a check must not put another folder's bytes on an admin card.
// A directory that is absent, leaves `boundary`, or cannot be opened is null (nothing to read).
async function openContained(boundary: string, relative: string): Promise<{ path: string; close(): Promise<void> } | null> {
  try {
    return await openDirWithin(boundary, relative);
  } catch {
    return null;
  }
}

async function readContained(boundary: string, file: string): Promise<Buffer | null> {
  const dir = await openContained(boundary, path.relative(boundary, path.dirname(file)));
  if (!dir) return null;
  try {
    return await readRegular(`${dir.path}/${path.basename(file)}`);
  } finally {
    await dir.close();
  }
}

// A directory's content as one digest: every name and every file's bytes. A link anywhere inside
// makes the tree unapprovable (`link` names it): its target is content the digest would not cover,
// so the approved tree could change under it with no new card. A directory is walked only while it
// really is inside the folder (a link swapped in is refused).
async function treeDigest(dir: string, boundary: string): Promise<{ sha256: string; listing: string[]; link?: string } | null> {
  const hash = createHash("sha256");
  const listing: string[] = [];
  let files = 0;
  let total = 0;
  let link = "";
  // `current` lies beneath `boundary` (both as the candidate was named, or both resolved); each
  // directory is opened and contained on its descriptor, then listed and read only through it.
  const walk = async (current: string, relative: string): Promise<boolean> => {
    const pinned = await openContained(boundary, path.relative(boundary, current));
    if (!pinned) return false;
    try {
      const entries = (await readdir(pinned.path, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
      for (const entry of entries) {
        const rel = relative ? `${relative}/${entry.name}` : entry.name;
        const full = `${pinned.path}/${entry.name}`;
        if (++files > MAX_TREE_FILES) return false;
        listing.push(rel);
        if (entry.isSymbolicLink()) {
          link = `${rel} -> ${await readlink(full).catch(() => "?")}`;
          return false;
        } else if (entry.isDirectory()) {
          hash.update(`d:${rel}\0`);
          if (!(await walk(path.join(current, entry.name), rel))) return false;
        } else if (entry.isFile()) {
          const body = await readRegular(full);
          if (!body) return false;
          total += body.length;
          if (total > MAX_TREE_BYTES) return false;
          hash.update(`f:${rel}\0${sha256(body)}\0`);
        } else hash.update(`o:${rel}\0`);
      }
      return true;
    } finally {
      await pinned.close();
    }
  };
  if (await walk(dir, "")) return { sha256: hash.digest("hex"), listing };
  return link ? { sha256: `tree-link:${sha256(link)}`, listing, link } : null;
}

// May a link that points at nothing on the HOST stay unasked? Only when its target cannot be
// anything else inside the container either: it resolves inside the folder, through components
// that are real directories here. An absolute target, or one that climbs out of the folder, names
// a place the container may well fill (its HOME volume, /tmp backed by the artifact dir), and a
// `..` after a name would be resolved through whatever that name is in there.
async function danglingStaysEmpty(realParent: string, target: string, realRoot: string): Promise<boolean> {
  const parts = target.split("/").filter((part) => part && part !== ".");
  const firstName = parts.findIndex((part) => part !== "..");
  if (firstName !== -1 && parts.slice(firstName).includes("..")) return false;
  const lexical = path.resolve(realParent, target);
  if (!within(realRoot, lexical)) return false;
  // The deepest part of the target that exists here must be a real place inside the folder.
  for (let probe = lexical; within(realRoot, probe); probe = path.dirname(probe)) {
    if (!(await exists(probe))) continue;
    const real = await realpath(probe).catch(() => null);
    return Boolean(real) && within(realRoot, real as string);
  }
  return false;
}

// What agy would load from `file` (lstat, never through a link the folder does not contain).
async function inspect(file: string, root: string): Promise<GuardEntry | null> {
  const info = await lstat(file).catch(() => null);
  if (!info) return null;
  const realRoot = await realpath(root).catch(() => root);
  // A directory on the way (an agent directory, .gemini) that is a link out of the folder: agy
  // would read through it, the gateway does not.
  const realParent = await realpath(path.dirname(file)).catch(() => null);
  if (!realParent) return null;
  if (!within(realRoot, realParent)) return { path: file, kind: "link", sha256: `link:${sha256(realParent)}`, loads: true, approvable: false, preview: `reached through a link to ${realParent}, outside the folder` };
  // `node` is read below through `nodeBoundary`: the lexical boundary for the candidate's own
  // path, the real root for a link's resolved target.
  let node = file;
  let nodeBoundary = root;
  let nodeInfo = info;
  if (info.isSymbolicLink()) {
    const target = await readlink(file).catch(() => "");
    const real = await realpath(file).catch(() => null);
    if (!real) {
      // A change to it is still seen (the marker carries the target), and it loads nothing only
      // while it stays nothing in the container's view too.
      const empty = await danglingStaysEmpty(realParent, target, realRoot);
      return { path: file, kind: "dangling", sha256: `dangling:${sha256(target)}`, loads: !empty, approvable: false, preview: empty ? `a link to ${target} that points at nothing` : `a link to ${target}, which points at nothing here but may point at something inside the container` };
    }
    if (!within(realRoot, real)) return { path: file, kind: "link", sha256: `link:${sha256(target)}`, loads: true, approvable: false, preview: `a link to ${target}, outside the folder` };
    node = real;
    nodeBoundary = realRoot;
    const resolved = await lstat(real).catch(() => null);
    if (!resolved) return null;
    nodeInfo = resolved;
  }
  if (nodeInfo.isFile()) {
    if (nodeInfo.size > MAX_FILE_BYTES) return { path: file, kind: "large", sha256: `large:${nodeInfo.size}:${nodeInfo.mtimeMs}`, loads: true, approvable: false, preview: `a ${nodeInfo.size}-byte file` };
    const body = await readContained(nodeBoundary, node);
    if (!body) return { path: file, kind: "other", sha256: `unreadable:${nodeInfo.mtimeMs}`, loads: true, approvable: false, preview: "a file the gateway could not read" };
    const text = body.toString("utf8");
    return { path: file, kind: "file", sha256: sha256(body), loads: true, approvable: true, preview: maskPreview(text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}\n… (${text.length - PREVIEW_CHARS} more characters)` : text) };
  }
  if (nodeInfo.isDirectory()) {
    const tree = await treeDigest(node, nodeBoundary).catch(() => null);
    if (!tree) return { path: file, kind: "large", sha256: `tree:${nodeInfo.mtimeMs}`, loads: true, approvable: false, preview: "a directory too large to review" };
    if (tree.link) return { path: file, kind: "link", sha256: tree.sha256, loads: true, approvable: false, preview: `a directory holding a link (${maskPreview(tree.link)}); links inside it cannot be approved` };
    return { path: file, kind: "dir", sha256: tree.sha256, loads: tree.listing.length > 0, approvable: true, preview: maskPreview(tree.listing.slice(0, 60).join("\n") || "(empty)") };
  }
  return { path: file, kind: "other", sha256: `other:${nodeInfo.mode}`, loads: true, approvable: false, preview: "not a regular file" };
}

/** Every guarded path that exists, in a stable order. */
export async function snapshotAgyWorkspace(cwd: string): Promise<GuardEntry[]> {
  const { root, folders } = await agyConfigFolders(cwd);
  // Each candidate with the folder a link in it must stay inside: the repository root for what
  // lies within it, a folder above the root its own.
  const candidates: Array<[string, string]> = [];
  for (const folder of folders) {
    for (const dir of AGENT_DIRS) for (const name of AGENT_DIR_ENTRIES) candidates.push([path.join(folder, dir, name), root]);
    for (const name of FOLDER_CONFIG_FILES) candidates.push([path.join(folder, name), root]);
    for (const name of FOLDER_FILES) candidates.push([path.join(folder, name), root]);
  }
  // The Codeium files are read from the root up to / as well.
  for (let dir = root; path.dirname(dir) !== dir;) {
    dir = path.dirname(dir);
    for (const name of FOLDER_FILES) candidates.push([path.join(dir, name), dir]);
  }
  const out: GuardEntry[] = [];
  for (const [candidate, boundary] of candidates) {
    const entry = await inspect(candidate, boundary);
    if (entry) out.push(entry);
  }
  return out;
}

const approvalsOf = (meta: Record<string, unknown> | null | undefined): GuardApproval[] =>
  (Array.isArray(meta?.agyWorkspaceApprovals) ? meta.agyWorkspaceApprovals : []).filter((item): item is GuardApproval =>
    Boolean(item) && typeof item.path === "string" && typeof item.sha256 === "string");

/** Is this exact content approved for the channel? */
export function isApprovedEntry(meta: Record<string, unknown> | null | undefined, entry: GuardEntry): boolean {
  return entry.approvable && approvalsOf(meta).some((item) => item.path === entry.path && item.sha256 === entry.sha256);
}

/** The guarded entries an admin has not approved (what agy would load and nobody vouched for). */
export function unapprovedEntries(meta: Record<string, unknown> | null | undefined, snapshot: GuardEntry[]): GuardEntry[] {
  return snapshot.filter((entry) => entry.loads && !isApprovedEntry(meta, entry));
}

/** The refusal a turn ends with, the remedy named. */
export function agyWorkspaceRefusal(entries: GuardEntry[], { changed = false, cardPosted = false }: { changed?: boolean; cardPosted?: boolean } = {}): Error {
  const named = entries.map((entry) => `\`${entry.path}\``).join(", ");
  const unapprovable = entries.filter((entry) => !entry.approvable);
  const lines = [
    changed
      ? `Antigravity was stopped: Antigravity configuration in this work folder appeared or changed after the gateway checked it (${named}).`
      : `Antigravity was not started: this work folder holds Antigravity configuration an organization admin has not approved for this channel (${named}).`,
    "Antigravity starts the programs an mcp_config.json names and obeys a hooks.json at the beginning of every turn, so the gateway runs it only on content an admin approved.",
  ];
  if (entries.some((entry) => entry.approvable)) {
    lines.push(cardPosted
      ? "An organization admin can approve this exact content on the approval card in this channel (a changed file asks again); then send the message again."
      : "An organization admin can approve this exact content when it is asked for in a thread (a changed file asks again).");
  }
  for (const entry of unapprovable) lines.push(`\`${entry.path}\` cannot be approved (${entry.preview}): replace it with a regular file inside the folder, or remove it.`);
  lines.push("You can also remove the file, or run this turn on another harness.");
  // A NAMED refusal (run-attempts/failover.ts `endsTurn`, diagnosis.js `namedRefusal`): it ends the
  // turn as it is — no retry, no other license takes the same folder over, no root-cause thread.
  return Object.assign(new Error(lines.join(" ")), { code: AGY_WORKSPACE_REFUSAL_CODE, entries, details: { endsTurn: true, namedRefusal: true } });
}

/** The exact durable action an approval card carries: the channel, the path and its content's hash. */
export function buildAgyWorkspaceAction({ channelId = "", slug = "", authorId = "", threadKey = "", entry }: { channelId?: string; slug?: string; authorId?: string; threadKey?: string; entry: GuardEntry }) {
  return {
    kind: AGY_WORKSPACE_CONFIG_ACTION,
    channelId: String(channelId), slug: String(slug), authorId: String(authorId), threadKey: String(threadKey),
    path: entry.path, sha256: entry.sha256, entryKind: entry.kind,
    label: "Antigravity workspace configuration",
  };
}

/** What the card says: the file, why it matters, and its content (bounded, secrets masked). */
export function describeAgyWorkspaceEntry(entry: GuardEntry): string {
  const what = entry.kind === "dir" ? "directory (its files)" : "file";
  return [
    `Antigravity loads this ${what} at the start of every turn in this channel: an mcp_config.json command is started and a hooks.json can approve tools, before any tool call.`,
    `Approve this exact content of \`${entry.path}\` for Antigravity turns in this channel? A changed file asks again.`,
    `sha256 ${entry.sha256}`,
    "```",
    entry.preview,
    "```",
  ].join("\n");
}

/**
 * Check the work folder before an Antigravity spawn. Returns the snapshot to re-check after the
 * stream's init event; throws the refusal (after posting the admin card) when something agy would
 * load is unapproved.
 */
export async function guardAgyWorkspace(context: GuardContext): Promise<GuardEntry[]> {
  const snapshot = await snapshotAgyWorkspace(context.cwd);
  if (!snapshot.length) return snapshot;
  const meta = context.meta ?? ((await getChannelMeta(context.slug)) as Record<string, unknown> | null);
  const unapproved = unapprovedEntries(meta, snapshot);
  if (!unapproved.length) return snapshot;
  let cardPosted = false;
  if (context.requestCard !== false && context.channelId && context.threadKey) {
    for (const entry of unapproved.filter((item) => item.approvable).slice(0, MAX_CARDS_PER_TURN)) {
      try {
        const answer = await requestCard({
          channelId: context.channelId, slug: context.slug, authorId: context.authorId || "", threadKey: context.threadKey,
          toolName: "Antigravity workspace configuration",
          toolInput: { details: describeAgyWorkspaceEntry(entry) },
          approvalType: "agent",
          requiredTier: "admin",
          approveText: "Approve this content",
          denyText: "Deny",
          durableAction: buildAgyWorkspaceAction({ ...context, entry }),
        }) as { pending?: boolean } | null;
        if (answer?.pending) cardPosted = true;
      } catch (error) {
        console.warn(`[agy] could not post the workspace configuration card: ${(error as Error).message}`);
      }
    }
  }
  throw agyWorkspaceRefusal(unapproved, { cardPosted });
}

// The snapshot each live run home was checked against, for the post-init re-check.
const checked = new Map<string, { cwd: string; snapshot: GuardEntry[] }>();
const fingerprint = (snapshot: GuardEntry[]) => JSON.stringify(snapshot.map((entry) => [entry.path, entry.sha256]));

export function rememberAgyGuard(runHome: string, cwd: string, snapshot: GuardEntry[]): void {
  checked.set(runHome, { cwd, snapshot });
}
export function forgetAgyGuard(runHome: string): void {
  checked.delete(runHome);
}

/**
 * The re-check after the stream's init event: the refusal when a guarded file appeared or changed
 * since the spawn's check, null when nothing did (or the home was never checked).
 */
export async function recheckAgyWorkspace(runHome: string): Promise<Error | null> {
  const before = checked.get(runHome);
  if (!before) return null;
  const now = await snapshotAgyWorkspace(before.cwd);
  if (fingerprint(now) === fingerprint(before.snapshot)) return null;
  const was = new Map(before.snapshot.map((entry) => [entry.path, entry.sha256]));
  const changed = now.filter((entry) => was.get(entry.path) !== entry.sha256);
  return agyWorkspaceRefusal(changed.length ? changed : now, { changed: true });
}

/** For the runner: re-check after init and stop the run through `kill` when something changed. */
export async function recheckAfterInit(runHome: string, kill: (error: Error) => void): Promise<boolean> {
  const refusal = await recheckAgyWorkspace(runHome).catch((error: Error) => error);
  if (!refusal) return true;
  kill(refusal);
  return false;
}

/** The durable executor (approvals.ts) for an AGY_WORKSPACE_CONFIG_ACTION row: records the approval. */
export async function executeAgyWorkspaceApproval(record: Record<string, any>): Promise<{ ok: boolean; completed?: boolean; label?: string; message?: string; error?: string }> {
  const action = record?.action;
  try {
    if (record?.status !== "executing" || action?.kind !== AGY_WORKSPACE_CONFIG_ACTION || action.channelId !== record.channelId || action.slug !== record.slug
        || typeof action.path !== "string" || !path.isAbsolute(action.path) || !/^[0-9a-f]{64}$/.test(String(action.sha256 || ""))) {
      throw new Error("Invalid saved Antigravity workspace approval.");
    }
    // The human factor again, at execution time: an organization admin's decision only. The admin
    // UI and a decision link re-check their own authority on their routes.
    const decidedBy = String(record.decidedBy || "");
    if (decidedBy !== "admin UI" && decidedBy !== "link" && !(await isAdmin(decidedBy))) {
      throw new Error("Only an organization admin can approve Antigravity configuration in a work folder.");
    }
    await patchChannelMeta(action.slug, (meta: Record<string, unknown> | null) => {
      const kept = approvalsOf(meta).filter((item) => !(item.path === action.path && item.sha256 === action.sha256));
      return { agyWorkspaceApprovals: [...kept, { path: action.path, sha256: action.sha256, approvedBy: decidedBy, approvedAt: Date.now() }].slice(-MAX_REMEMBERED) };
    });
    return { ok: true, completed: true, label: "Antigravity workspace configuration", message: `Approved this exact content of ${action.path} for Antigravity turns in this channel. Send the message again; a changed file asks again.` };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}
