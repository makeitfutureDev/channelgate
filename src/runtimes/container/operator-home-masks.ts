// What an admin's operator-home container must NOT see of the daemon's own credential stores.
//
// The gateway-wide switch `containerFullAccessHome` bind-mounts the daemon user's WHOLE home,
// read-write, into a current organization admin's run in an Admin channel (lifecycle.js
// operatorHomeMounts). That home also holds the gateway's own secrets: settings.json with every
// platform token and service-account key, the egress CA's private key, the DR and backup keys,
// the gateway's engine homes and license sign-ins, the operator's Claude and Codex logins, and any
// Antigravity or gcloud sign-in the operator made on the host.
// An admin run legitimately reads gateway state through the control MCP tools (settings, guide
// overrides, the MCP catalog, licenses), so none of those files is needed inside the container —
// and one QA worker reading a line range of settings.json was enough to print a service-account
// private key into a transcript. So, inside the home mount only, they are masked:
//
//   a DIRECTORY  → an empty tmpfs on top of it (the same mechanism as the container-engine
//                  storage mask), durable while the directory itself exists;
//   a FILE       → `/dev/null` bind-mounted read-only on top of it. Both podman and docker accept
//                  a character-device bind source; the file reads as empty and refuses writes.
//
// Every path is resolved from the live configuration (CHANNELGATE_DIR, CLAUDE_CONFIG_DIR,
// CODEX_HOME, the daemon's working directory), followed through symlinks, and masked ONLY when it
// exists and lies strictly inside the mounted home: a path elsewhere is not in the container at
// all, and a mask over a missing path would make the container runtime CREATE that path on the host.
//
// A file mask is not durable on its own. The kernel detaches a mount from a dentry that another
// mount namespace renames over (Linux ≥ 3.18), and Claude Code rewrites `.credentials.json` BY
// RENAME on every token refresh — proven on this host's kernel: after the rename the running
// namespace saw the new file's content. A check before each exec cannot close that: the refresh
// can happen in the middle of a turn, and the file is readable from then until the next exec
// (QA, 2026-12-02: a freshly recreated admin container showed the operator's login file as a
// regular file during a turn). So a login file that a host process replaces by rename is NOT
// masked on its own inode. Its DIRECTORY is masked instead — an empty tmpfs over the login
// directory, whose own dentry no refresh touches — and every other entry of that directory is
// bound back on top of the tmpfs ("passthrough"), so session histories, settings and plugins stay
// visible and writable. A rename on the host now swaps a dentry that the container no longer
// looks at: the login file simply does not exist inside the container, before or after a refresh.
// A passthrough bind holds the entry's inode, so an entry the host later replaces by rename shows
// its old content, and an entry created after the container is not visible at all, until the
// container is next RECREATED for another reason (stale, never a leak). The passthrough list is
// deliberately NOT part of either fingerprint (lifecycle.js fingerprintMounts), so a new entry
// alone never triggers that recreate, and a stop/start keeps the create-time list — so before
// starting a stopped container, lifecycle.js ensureUp recreates it when one of those create-time
// bind sources no longer exists on the host (a start would fail on it).
// The login file's name prefix (its `.tmp`/`.lock` siblings, which can hold the same bytes), the
// login file's resolved target when it is a link to a sibling, and anything that would alias a
// masked path is never bound back.
//
// A login directory that does not exist when the container is created could not be masked, and a
// later first `claude login`/`codex login` on the host would then appear inside the running
// container. `ensureOperatorLoginDirs` closes that: while the home grant is on, the gateway
// creates a missing login directory (empty, 0700 — what both CLIs create themselves) when it lies
// inside the home, so it always exists to be masked. It never creates anything outside the home
// or through a link that leaves it.
//
// Files whose directory cannot be masked (the daemon's `.env` in its checkout, `service.env` in
// the home itself, the backup key next to `gateway.db`) keep the `/dev/null` bind, and
// `maskBreaches` remains the backstop for every mask: ensureUp looks through the running
// container's own root (`/proc/<pid>/root`) before every exec and rebuilds a container whose mask
// fell off (a directory mask whose directory was replaced included); a stop/start re-applies
// every mask from the create-time spec.
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { backupKeyFile, configDir, engineStateDir, runTmpDir, updateBackupsDir } from "../../config/paths.js";
import { operatorClaudeConfigDir } from "../../gateway/claude-login.js";
import { codexAuthCandidates } from "../../engines/codex-auth.js";

export const MASK_FILE_SOURCE = "/dev/null";

export type MaskMount = {
  kind: "mask" | "mask-passthrough";
  type: "tmpfs" | "bind-file" | "bind";
  source: string;
  target: string;
  mode: "rw" | "ro";
  reason: string;
  // A directory mask that stands in for login files replaced by rename: the files it hides.
  hides?: string[];
};

// `renamed`: a host process replaces this FILE by rename (a login refresh), so it is masked by
// masking its directory and binding the directory's other entries back (see above).
export type MaskCandidate = { path: string; dir: boolean; reason: string; renamed?: boolean };

type Env = Record<string, string | undefined>;

// Everything the daemon keeps that holds a live credential, as host paths (unfiltered).
export function credentialMaskCandidates({ env = process.env as Env, home = os.homedir(), cwd = process.cwd() }: { env?: Env; home?: string; cwd?: string } = {}): MaskCandidate[] {
  const out: MaskCandidate[] = [
    { path: configDir(), dir: true, reason: "the gateway configuration (settings.json, the egress CA key, DR keys, service-account keys, the daemon IPC secret)" },
    { path: engineStateDir(), dir: true, reason: "the gateway's own engine homes and license sign-ins" },
    { path: updateBackupsDir(), dir: true, reason: "update snapshots (copies of the configuration and .env)" },
    { path: runTmpDir(), dir: true, reason: "per-run credential files of direct-host runs" },
    { path: backupKeyFile(), dir: false, reason: "the configuration-backup encryption key" },
    { path: path.join(operatorClaudeConfigDir(), ".credentials.json"), dir: false, reason: "the operator's Claude login", renamed: true },
  ];
  // The operator's Codex login: codexAuthCandidates' host entry ($CODEX_HOME or ~/.codex). The
  // gateway's own engine-home candidate is under engine-state and already covered.
  // Codex keeps MCP OAuth tokens in `$CODEX_HOME/.credentials.json` when no OS keyring is available
  // (a headless server): the same kind of secret, in the same directory, hidden the same way.
  // Skipped when it is the Claude login path already listed (CODEX_HOME = CLAUDE_CONFIG_DIR).
  for (const file of codexAuthCandidates({ env })) {
    out.push({ path: file, dir: false, reason: "the operator's Codex login", renamed: true });
    const oauth = path.join(path.dirname(file), ".credentials.json");
    if (!out.some((entry) => entry.path === oauth)) out.push({ path: oauth, dir: false, reason: "the operator's Codex MCP OAuth tokens", renamed: true });
  }
  // Antigravity's and Google Cloud's operator credential stores, should the operator have signed in
  // to either on the host: the CLI's file-stored Google sign-in (used when no OS keyring is
  // available), its per-user credential scope and plugin secrets, its global MCP configuration
  // (whose server entries may carry headers), and gcloud's Application Default Credentials and
  // account sign-ins (gcloud honours CLOUDSDK_CONFIG). Only the credential files: the CLI's
  // conversations and gcloud's configurations stay visible. The Antigravity sign-in file is a plain
  // /dev/null bind: how the CLI refreshes it is not yet observed, and its directory also holds the
  // CLI's conversation index (a SQLite file a directory mask would hide). maskBreaches rebuilds the
  // container before the next exec should a host-side rename detach that bind.
  const gcloud = env.CLOUDSDK_CONFIG && path.isAbsolute(env.CLOUDSDK_CONFIG) ? env.CLOUDSDK_CONFIG : path.join(home, ".config", "gcloud");
  out.push(
    { path: path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), dir: false, reason: "the operator's Antigravity sign-in" },
    { path: path.join(home, ".config", "antigravity"), dir: true, reason: "the operator's Antigravity credential scope and plugin secrets" },
    { path: path.join(home, ".gemini", "config", "mcp_config.json"), dir: false, reason: "the operator's Antigravity MCP configuration (server headers)" },
    { path: path.join(gcloud, "application_default_credentials.json"), dir: false, reason: "the operator's Google Application Default Credentials" },
    { path: path.join(gcloud, "legacy_credentials"), dir: true, reason: "the operator's gcloud account credentials" },
    { path: path.join(gcloud, "credentials.db"), dir: false, reason: "the operator's gcloud account credentials" },
    { path: path.join(gcloud, "access_tokens.db"), dir: false, reason: "the operator's gcloud access tokens" },
  );
  // The daemon's bootstrap environment files: `.env` in its working directory (server.js
  // process.loadEnvFile) and a system install's `service.env` (scripts/install-systemd.sh).
  out.push({ path: path.join(cwd, ".env"), dir: false, reason: "the daemon's bootstrap .env" });
  out.push({ path: path.join(home, "service.env"), dir: false, reason: "the daemon's service.env" });
  return out;
}

function within(root: string, candidate: string) {
  const rel = path.relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

type StatLike = { isDirectory(): boolean; isFile(): boolean; isCharacterDevice(): boolean; dev: number | bigint };
type FsImpl = { realpath: (p: string) => string; stat: (p: string) => StatLike; readdir?: (p: string) => string[] };
const realFs: FsImpl = { realpath: (p) => realpathSync(p), stat: (p) => statSync(p), readdir: (p) => readdirSync(p) };

const sameOrInside = (root: string, candidate: string) => candidate === root || within(root, candidate);
// A `-v source:target[:ro]` argument cannot carry these; such an entry is simply not bound back.
const UNBINDABLE_NAME = /[:,\n]/;
// Transient siblings of an atomic write (Rust `tempfile`, editors) can hold a login's bytes.
const TEMP_NAME = /^\.tmp|\.tmp$|\.tmp\.|\.lock$|~$/;
// SQLite databases and their sidecars are never bound back. A `-wal`/`-shm` exists only while a
// process has the database open, so binding them would make the mount list churn with every host
// Codex session; and binding a database apart from its sidecars lets the two sides use different
// WAL/SHM files, which can corrupt the operator's state. Codex in the container uses its own HOME.
const SQLITE_NAME = /\.(sqlite3?|db)(-wal|-shm|-journal)?$/i;

/**
 * The masks for one operator-home mount at `home` (its identical container path). A candidate is
 * kept when it exists with the expected kind and its REAL path is strictly inside the real home;
 * the target is that real path re-expressed under `home`, so a symlinked home or store still lands
 * the mask where the container sees the bytes. Deduplicated; a file inside a masked directory is
 * dropped (the directory already hides it). A `renamed` file whose directory is strictly inside the
 * home becomes a tmpfs over that directory plus `mask-passthrough` binds of its other entries.
 */
export function operatorHomeCredentialMasks(home: string, { candidates = credentialMaskCandidates({ home }), fs = realFs, alsoMasked = [] }: { candidates?: MaskCandidate[]; fs?: FsImpl; alsoMasked?: string[] } = {}): MaskMount[] {
  let realHome: string;
  try { realHome = fs.realpath(home); } catch { return []; }
  const toTarget = (real: string) => path.join(home, path.relative(realHome, real));
  type Kept = MaskMount & { real: string; hiddenReal?: string[] };
  const kept: Kept[] = [];
  const groups = new Map<string, Kept>(); // directory masks standing in for renamed login files
  for (const candidate of candidates) {
    if (!candidate?.path || !path.isAbsolute(candidate.path)) continue;
    if (!candidate.dir && candidate.renamed) {
      // The login DIRECTORY is masked whenever it exists inside the home, whether or not the file
      // does yet (a first `claude`/`codex login` on the host, or a logout then login, must not
      // appear mid-turn). The directory is the one the rename happens in — the LEXICAL parent —
      // so a symlinked login file that a refresh replaces with a regular file stays hidden; the
      // link's target, when it is elsewhere in the home, keeps its own /dev/null bind below.
      let parent: string | null = null;
      try {
        const realParent = fs.realpath(path.dirname(candidate.path));
        if (fs.stat(realParent).isDirectory() && within(realHome, realParent)) parent = realParent;
      } catch { /* no login directory: nothing to hide */ }
      if (parent) {
        const hidden = path.join(parent, path.basename(candidate.path));
        const group = groups.get(parent);
        if (group) {
          group.hides!.push(toTarget(hidden));
          group.hiddenReal!.push(hidden);
          group.reason = `${group.reason}; ${candidate.reason}`;
        } else {
          const mask: Kept = { kind: "mask", type: "tmpfs", source: "", target: toTarget(parent), mode: "rw", reason: candidate.reason, hides: [toTarget(hidden)], real: parent, hiddenReal: [hidden] };
          groups.set(parent, mask);
          kept.push(mask);
        }
        // The login file's RESOLVED path is hidden too. A link to a sibling in the same directory
        // (`.credentials.json -> .credentials.work.json`) is hidden by the directory mask, and must
        // be recorded so the passthrough loop never binds that sibling back; a target elsewhere
        // in the home keeps its own /dev/null bind (and is guarded through `kept`).
        let realFile: string | null = null;
        try {
          const resolved = fs.realpath(candidate.path);
          if (fs.stat(resolved).isFile() && within(realHome, resolved)) realFile = resolved;
        } catch { /* absent or dangling */ }
        const owner = groups.get(parent)!;
        if (realFile && path.dirname(realFile) === parent) {
          if (!owner.hiddenReal!.includes(realFile)) {
            owner.hiddenReal!.push(realFile);
            owner.hides!.push(toTarget(realFile));
          }
        } else if (realFile) {
          kept.push({ kind: "mask", type: "bind-file", source: MASK_FILE_SOURCE, target: toTarget(realFile), mode: "ro", reason: candidate.reason, real: realFile });
        }
        continue;
      }
    }
    let real: string;
    let stat: StatLike;
    try {
      real = fs.realpath(candidate.path);
      stat = fs.stat(real);
    } catch {
      continue; // absent: nothing to hide, and a mask must never create a host path
    }
    if (candidate.dir ? !stat.isDirectory() : !stat.isFile()) continue;
    if (!within(realHome, real)) continue;
    const parent = path.dirname(real);
    if (!candidate.dir && candidate.renamed && within(realHome, parent)) {
      const group = groups.get(parent);
      if (group) {
        group.hides!.push(toTarget(real));
        group.hiddenReal!.push(real);
        group.reason = `${group.reason}; ${candidate.reason}`;
        continue;
      }
      const mask: Kept = { kind: "mask", type: "tmpfs", source: "", target: toTarget(parent), mode: "rw", reason: candidate.reason, hides: [toTarget(real)], real: parent, hiddenReal: [real] };
      groups.set(parent, mask);
      kept.push(mask);
      continue;
    }
    kept.push(candidate.dir
      ? { kind: "mask", type: "tmpfs", source: "", target: toTarget(real), mode: "rw", reason: candidate.reason, real }
      : { kind: "mask", type: "bind-file", source: MASK_FILE_SOURCE, target: toTarget(real), mode: "ro", reason: candidate.reason, real });
  }
  const dirs = kept.filter((m) => m.type === "tmpfs");
  const seen = new Set<string>();
  const masks = kept.filter((mask) => {
    if (seen.has(mask.target)) return false;
    seen.add(mask.target);
    return !dirs.some((dir) => dir.target !== mask.target && mask.target.startsWith(`${dir.target}${path.sep}`));
  });

  // Bind every other entry of a login directory back on top of its tmpfs. Never an entry that
  // resolves into, onto or above any mask (a bind would alias the masked bytes under a path no
  // mask covers), a hidden login file or one of its siblings, or a path outside the home.
  // The alias check runs against EVERY mask before dedupe — a store inside a login directory is
  // dropped from `masks` (the login tmpfs already covers it) but must still never be bound back —
  // plus the masks the caller applies itself (the container-engine storage).
  const guarded: string[] = [...kept.map((mask) => mask.real)];
  for (const extra of alsoMasked) {
    if (!path.isAbsolute(extra)) continue;
    try { guarded.push(fs.realpath(extra)); } catch { guarded.push(path.join(realHome, path.relative(home, extra))); }
  }
  const passthrough: MaskMount[] = [];
  for (const group of masks) {
    if (!group.hiddenReal || !fs.readdir) continue;
    let names: string[];
    try { names = fs.readdir(group.real).sort(); } catch { continue; }
    for (const name of names) {
      if (UNBINDABLE_NAME.test(name) || TEMP_NAME.test(name) || SQLITE_NAME.test(name)) continue;
      if (group.hiddenReal.some((hidden) => name.startsWith(path.basename(hidden)))) continue;
      let real: string;
      let stat: StatLike;
      try {
        real = fs.realpath(path.join(group.real, name));
        stat = fs.stat(real);
      } catch {
        continue;
      }
      if (!stat.isDirectory() && !stat.isFile()) continue;
      if (!within(realHome, real) || group.hiddenReal.includes(real)) continue;
      if (path.dirname(real) !== group.real && sameOrInside(group.real, real)) continue; // a link deeper into the masked directory
      if (guarded.some((masked) => masked !== group.real && (sameOrInside(masked, real) || sameOrInside(real, masked)))) continue;
      if (sameOrInside(real, group.real)) continue;
      passthrough.push({
        kind: "mask-passthrough",
        type: stat.isDirectory() ? "bind" : "bind-file",
        source: real,
        target: path.join(group.target, name),
        mode: "rw",
        reason: `bound back over the ${group.reason} mask`,
      });
    }
  }
  return [
    ...masks.map(({ real: _real, hiddenReal: _hidden, ...mask }) => mask),
    ...passthrough,
  ];
}

/**
 * Create every missing login DIRECTORY of a `renamed` candidate (the operator's Claude config dir
 * and Codex home) so that it exists to be masked before the host's first sign-in. Only a
 * directory lexically inside `home` whose nearest existing ancestor really is inside the real home
 * is created, mode 0700; anything else — and any failure — is left alone (no mask then, as before).
 * Returns the directories it created.
 */
export function ensureOperatorLoginDirs(home: string, { candidates = credentialMaskCandidates({ home }), mkdir = (p: string) => { mkdirSync(p, { recursive: true, mode: 0o700 }); }, exists = (p: string) => existsSync(p), realpath = (p: string) => realpathSync(p) }: { candidates?: MaskCandidate[]; mkdir?: (p: string) => void; exists?: (p: string) => boolean; realpath?: (p: string) => string } = {}): string[] {
  let realHome: string;
  try { realHome = realpath(home); } catch { return []; }
  const created: string[] = [];
  for (const candidate of candidates) {
    if (candidate?.dir || !candidate?.renamed || !candidate.path || !path.isAbsolute(candidate.path)) continue;
    const dir = path.dirname(path.resolve(candidate.path));
    if (!within(path.resolve(home), dir) || exists(dir)) continue;
    let ancestor = path.dirname(dir);
    while (!exists(ancestor) && ancestor !== path.dirname(ancestor)) ancestor = path.dirname(ancestor);
    try {
      if (!sameOrInside(realHome, realpath(ancestor))) continue;
      mkdir(dir);
      created.push(dir);
    } catch { /* not creatable: left unmasked, exactly as before */ }
  }
  return created;
}

type MountLike = { kind?: string; type?: string; source?: string; target?: string };

/**
 * Which masks of a RUNNING container no longer hide anything, seen through its own root
 * (`/proc/<pid>/root`, readable by the daemon that owns a rootless container). A file mask holds
 * while the path is still the /dev/null character device; a directory mask holds while the path
 * is a different filesystem from its parent. A path that is gone shows nothing and is not a
 * breach. Returns null when the container's root cannot be read at all (unknown — the caller
 * must not mistake that for "intact" in its log, nor rebuild on it every turn).
 */
export function maskBreaches(pid: number, mounts: MountLike[] | undefined, { stat = (p: string) => statSync(p) as StatLike, procRoot = "/proc" }: { stat?: (p: string) => StatLike; procRoot?: string } = {}): string[] | null {
  const masks = (mounts || []).filter((m) => m?.kind === "mask" && typeof m.target === "string" && path.isAbsolute(m.target));
  if (!masks.length || !(pid > 1)) return [];
  const root = path.join(procRoot, String(pid), "root");
  try { stat(root); } catch { return null; }
  const breaches: string[] = [];
  for (const mask of masks) {
    const target = mask.target as string;
    let st: StatLike;
    try {
      st = stat(path.join(root, target));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      return null;
    }
    if (mask.type === "tmpfs") {
      let parent: StatLike;
      try { parent = stat(path.join(root, path.dirname(target))); } catch { return null; }
      if (st.dev === parent.dev) breaches.push(target);
    } else if (!st.isCharacterDevice()) {
      breaches.push(target);
    }
  }
  return breaches;
}
