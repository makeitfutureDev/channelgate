// What an admin's operator-home container must NOT see of the daemon's own credential stores.
//
// The gateway-wide switch `containerFullAccessHome` bind-mounts the daemon user's WHOLE home,
// read-write, into a current organization admin's run in an Admin channel (lifecycle.js
// operatorHomeMounts). That home also holds the gateway's own secrets: settings.json with every
// platform token and service-account key, the egress CA's private key, the DR and backup keys,
// the gateway's engine homes and license sign-ins, and the operator's Claude and Codex logins.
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
// namespace saw the new file's content. A directory mask has the same exposure if the directory is
// replaced. `maskBreaches` is the check that closes it: ensureUp looks through the running
// container's own root (`/proc/<pid>/root`) before every exec and rebuilds a container whose mask
// fell off; a stop/start re-applies every mask from the create-time spec.
import { realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { backupKeyFile, configDir, engineStateDir, runTmpDir, updateBackupsDir } from "../../config/paths.js";
import { operatorClaudeConfigDir } from "../../gateway/claude-login.js";
import { codexAuthCandidates } from "../../engines/codex-auth.js";

export const MASK_FILE_SOURCE = "/dev/null";

export type MaskMount = {
  kind: "mask";
  type: "tmpfs" | "bind-file";
  source: string;
  target: string;
  mode: "rw" | "ro";
  reason: string;
};

export type MaskCandidate = { path: string; dir: boolean; reason: string };

type Env = Record<string, string | undefined>;

// Everything the daemon keeps that holds a live credential, as host paths (unfiltered).
export function credentialMaskCandidates({ env = process.env as Env, home = os.homedir(), cwd = process.cwd() }: { env?: Env; home?: string; cwd?: string } = {}): MaskCandidate[] {
  const out: MaskCandidate[] = [
    { path: configDir(), dir: true, reason: "the gateway configuration (settings.json, the egress CA key, DR keys, service-account keys, the daemon IPC secret)" },
    { path: engineStateDir(), dir: true, reason: "the gateway's own engine homes and license sign-ins" },
    { path: updateBackupsDir(), dir: true, reason: "update snapshots (copies of the configuration and .env)" },
    { path: runTmpDir(), dir: true, reason: "per-run credential files of direct-host runs" },
    { path: backupKeyFile(), dir: false, reason: "the configuration-backup encryption key" },
    { path: path.join(operatorClaudeConfigDir(), ".credentials.json"), dir: false, reason: "the operator's Claude login" },
  ];
  // The operator's Codex login: codexAuthCandidates' host entry ($CODEX_HOME or ~/.codex). The
  // gateway's own engine-home candidate is under engine-state and already covered.
  for (const file of codexAuthCandidates({ env })) out.push({ path: file, dir: false, reason: "the operator's Codex login" });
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
type FsImpl = { realpath: (p: string) => string; stat: (p: string) => StatLike };
const realFs: FsImpl = { realpath: (p) => realpathSync(p), stat: (p) => statSync(p) };

/**
 * The masks for one operator-home mount at `home` (its identical container path). A candidate is
 * kept when it exists with the expected kind and its REAL path is strictly inside the real home;
 * the target is that real path re-expressed under `home`, so a symlinked home or store still lands
 * the mask where the container sees the bytes. Deduplicated; a file inside a masked directory is
 * dropped (the directory already hides it).
 */
export function operatorHomeCredentialMasks(home: string, { candidates = credentialMaskCandidates({ home }), fs = realFs }: { candidates?: MaskCandidate[]; fs?: FsImpl } = {}): MaskMount[] {
  let realHome: string;
  try { realHome = fs.realpath(home); } catch { return []; }
  const kept: MaskMount[] = [];
  for (const candidate of candidates) {
    if (!candidate?.path || !path.isAbsolute(candidate.path)) continue;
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
    const target = path.join(home, path.relative(realHome, real));
    kept.push(candidate.dir
      ? { kind: "mask", type: "tmpfs", source: "", target, mode: "rw", reason: candidate.reason }
      : { kind: "mask", type: "bind-file", source: MASK_FILE_SOURCE, target, mode: "ro", reason: candidate.reason });
  }
  const dirs = kept.filter((m) => m.type === "tmpfs").map((m) => m.target);
  const seen = new Set<string>();
  return kept.filter((mask) => {
    if (seen.has(mask.target)) return false;
    seen.add(mask.target);
    return !dirs.some((dir) => dir !== mask.target && (mask.target.startsWith(`${dir}${path.sep}`)));
  });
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
