// Moving ENGINE STATE across the container boundary — the container half of the carry contract
// (`copyIn` / `copyOut` in ../contract.js).
//
// The daemon cannot read or write the channel's HOME volume directly: the volume's directory chain
// is owned by the sub-uid root, and `podman unshare` is not an option (Docker has no equivalent).
// What IS shared is `target.artifactDir` — bind-mounted rw at the IDENTICAL absolute path, written
// by the daemon and read by the agent — so every carry goes through a staging directory under it:
//
//   copyIn   daemon stages the files → ONE `sh -c` inside copies them into place → staging removed
//   copyOut  ONE `sh -c` inside stages the files → daemon moves them into place → staging removed
//
// The staging tree always MIRRORS THE DESTINATION absolute path (`<staging>/home/agent/.claude/…`
// going in, `<staging>/home/management/.channelgate/…` coming out). That single convention is what
// lets the receiving side apply a carry by walking, with no second copy of the path arithmetic and
// no knowledge of which entry a staged file came from — which matters because the container side
// expands wildcards the daemon cannot (a Codex rollout's timestamped filename).
import { copyFileSync, existsSync, mkdirSync, realpathSync, statSync, utimesSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { carrySegments, expandCarryEntry, hasWildcard, splitCarryPath } from "../copy.js";
import { copyIntoShared, copyTreeIntoShared, ensureSharedDir, listSharedFiles, openSharedFile, removeSharedPath, writeSharedFile } from "../../gateway/shared-files.ts";
import { respelledSync } from "../../gateway/descriptor-paths.ts";

// A carry copies transcripts, not a repository: generous, but never unbounded.
export const CARRY_TIMEOUT_MS = 120_000;

export function shellQuote(value) {
  const text = String(value ?? "");
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

// Quote a path that must still GLOB: every literal run is quoted, the `*` characters stay bare.
// Adjacent quoted and bare parts concatenate into one shell word, so a directory containing a
// space is still a single argument while the wildcard is still expanded by the shell.
export function shellQuoteGlob(pattern) {
  return String(pattern ?? "")
    .split("*")
    .map((part) => (part === "" ? "" : shellQuote(part)))
    .join("*");
}

// Where a single carry stages its files. Under the artifact dir because that is the ONE directory
// both sides can write; a fresh id per carry so two concurrent threads never collide.
export function carryStagingDir(target, id) {
  return path.join(String(target?.artifactDir || ""), "carry", id);
}

function newCarryId() {
  return `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

// The staged mirror of an absolute destination path: `<staging>` + the destination path itself.
function stagedPath(stagingDir, destination) {
  return path.join(stagingDir, String(destination).replace(/^[/\\]+/, ""));
}

// The staging dir is inside the artifact dir, which the container can write as the daemon's own
// uid — it can plant a link on any name there while a carry is in flight. So the daemon's half of
// a carry never resolves a staged name by path (gateway/shared-files.ts): what it stages is
// written into directories it opened as real directories, and what it drains is opened as a
// regular file first, so a link planted in the staged tree is neither written through nor copied
// out as the host file it points at.
//
// Stage one already-expanded host-side pair. Same contract as copy.js copyCarryPair: a single file
// arrives as content, a directory is mirrored with the links inside it kept as links, and the
// result is the number of files staged.
function stageCarryPair(base, { from, to, kind }) {
  if (!existsSync(from)) return 0;
  if (kind !== "dir") {
    copyIntoShared(base, to, from);
    return 1;
  }
  // The source is the daemon's own engine state: its name may be the operator's link, so it is
  // resolved here; below it, nothing is reached through a link.
  return statSync(from).isDirectory() ? copyTreeIntoShared(base, to, realpathSync(from)) : 0;
}

/**
 * The `sh -c` script that applies an already-staged copyIn INSIDE the container. Every path is
 * literal and quoted — the script is auditable, and a test asserts on it verbatim.
 */
export function buildCopyInScript(pairs = []) {
  const lines = ["set -e"];
  for (const { staged, to, kind, ifMissing = false } of pairs) {
    if (kind === "dir") {
      // `cp -a src/. dst/` MERGES: same-named files are replaced, anything else in dst is left
      // alone, and dst is never nested inside itself the way `cp -a src dst` would do when dst
      // already exists.
      lines.push(`mkdir -p ${shellQuote(to)}`);
      lines.push(`cp -a ${shellQuote(`${staged}/.`)} ${shellQuote(`${to}/`)}`);
    } else if (ifMissing) {
      // A lineage source (copy.js `ifMissing`): the container's own copy, when it has one, may be
      // live and is never replaced.
      lines.push(`mkdir -p ${shellQuote(path.posix.dirname(to))}`);
      lines.push(`if [ ! -e ${shellQuote(to)} ]; then cp -a ${shellQuote(staged)} ${shellQuote(to)}; fi`);
    } else {
      lines.push(`mkdir -p ${shellQuote(path.posix.dirname(to))}`);
      lines.push(`cp -a ${shellQuote(staged)} ${shellQuote(to)}`);
    }
  }
  lines.push("exit 0");
  return lines.join("\n");
}

/**
 * The `sh -c` script that STAGES a copyOut inside the container. Wildcards are expanded here,
 * by the shell, because only this side can see the files; each match is staged at its DESTINATION
 * path so the daemon can drain the tree without knowing what matched.
 */
export function buildCopyOutScript(entries = [], stagingDir) {
  const lines = ["set -e"];
  for (const entry of entries) {
    const rel = String(entry.rel || "");
    const depth = carrySegments(rel).length;
    if (!hasWildcard(rel)) {
      const staged = stagedPath(stagingDir, entry.to);
      const test = entry.kind === "dir" ? "-d" : "-e";
      lines.push(`if [ ${test} ${shellQuote(entry.from)} ]; then`);
      if (entry.kind === "dir") {
        lines.push(`  mkdir -p ${shellQuote(staged)}`);
        lines.push(`  cp -a ${shellQuote(`${entry.from}/.`)} ${shellQuote(`${staged}/`)}`);
      } else {
        lines.push(`  mkdir -p ${shellQuote(path.posix.dirname(staged))}`);
        lines.push(`  cp -a ${shellQuote(entry.from)} ${shellQuote(staged)}`);
      }
      lines.push("fi");
      continue;
    }
    // A pattern: the container-side root is stripped off each match and the tail re-applied under
    // the staged mirror of the destination root, so the rollout keeps its YYYY/MM/DD directory.
    const [fromRoot] = splitCarryPath(entry.from, depth, "/");
    const [toRoot] = splitCarryPath(entry.to, depth, "/");
    const stagedRoot = stagedPath(stagingDir, toRoot);
    lines.push(`for f in ${shellQuoteGlob(entry.from)}; do`);
    lines.push('  if [ -e "$f" ]; then');
    lines.push(`    d=${shellQuote(stagedRoot)}/\${f#${shellQuote(`${fromRoot}/`)}}`);
    lines.push('    mkdir -p "${d%/*}"');
    lines.push('    cp -a "$f" "$d"');
    lines.push("  fi");
    lines.push("done");
  }
  lines.push("exit 0");
  return lines.join("\n");
}

// The destination roots a carry is allowed to write on the daemon's filesystem: the roots the
// CALLER declared, and nothing else. Everything a copyOut writes is named by a file the container
// staged, and a container is not trusted to choose a path on the host — a staged
// `etc/cron.d/…` would otherwise be a write outside the engine's state dir.
function destinationRoots(entries = []) {
  const roots = new Set();
  for (const entry of entries || []) {
    const depth = carrySegments(entry?.rel || "").length;
    const [root] = splitCarryPath(String(entry?.to || ""), depth, "/");
    if (root) roots.add(path.resolve(root));
  }
  return [...roots];
}

function withinRoots(candidate, roots) {
  return roots.some((root) => candidate === root || candidate.startsWith(`${root}${path.sep}`));
}

export function createContainerCarry({ exec, lifecycle, log = () => {} } = {}) {
  // A carry may run against a container the idle reaper has stopped — that is rather the point:
  // the history lives in a volume that outlives the container. Bringing it up is the backend's own
  // job (the caller holds a lease around the whole carry so the reaper cannot stop it again
  // mid-copy). Forward that lease so a mount rebuild never waits on its own caller.
  async function runScript(target, script, { lease = null, signal = null, announce = null } = {}) {
    signal?.throwIfAborted();
    // A busy old container must not strand history transfer indefinitely. Timeout is a
    // recoverable carry failure; an explicit Stop remains cancellation of the whole turn.
    const timeout = AbortSignal.timeout(CARRY_TIMEOUT_MS);
    try {
      await lifecycle.ensureUp(target, { lease, announce, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch (error) {
      signal?.throwIfAborted();
      // Lifecycle labels all cancelled waits AbortError; preserve a timeout as a carry failure.
      if (timeout.aborted) throw timeout.reason;
      throw error;
    }
    signal?.throwIfAborted();
    const result = await exec.runExec(target, [target.container.name, "/bin/sh", "-c", script], {
      timeoutMs: CARRY_TIMEOUT_MS,
      // The generic exec retry prepares without the carry lease. A vanished container is
      // instead a recoverable carry failure. CLI exec itself is bounded, not abortable.
      retry: false,
    });
    signal?.throwIfAborted();
    return result;
  }

  function cleanup(target, dir) {
    try {
      removeSharedPath(target.artifactDir, dir);
    } catch (error) {
      log(`[container] could not remove the carry staging dir ${dir}: ${error?.message || error}`);
    }
  }

  async function copyIn(target, entries = [], opts = {}) {
    if (!target?.artifactDir) throw new Error("this target has no artifact dir — a carry has nowhere to stage");
    const stagingDir = carryStagingDir(target, newCarryId());
    try {
      // Wildcards on the HOST side are expanded here; the container script only ever sees concrete
      // paths on the way in.
      const pairs = [];
      let copied = 0;
      for (const entry of entries || []) {
        for (const pair of expandCarryEntry(entry)) {
          const staged = stagedPath(stagingDir, pair.to);
          const wrote = stageCarryPair(target.artifactDir, { from: pair.from, to: staged, kind: pair.kind });
          if (!wrote) continue;
          copied += wrote;
          pairs.push({ staged, to: pair.to, kind: pair.kind, ifMissing: pair.ifMissing === true });
        }
      }
      if (!pairs.length) return { copied: 0 };
      const result = await runScript(target, buildCopyInScript(pairs), opts);
      if (result.code !== 0) {
        throw new Error(`copying session state into ${target.container.name} failed: ${String(result.stderr || "").trim() || `exit ${result.code}`}`);
      }
      return { copied };
    } finally {
      cleanup(target, stagingDir);
    }
  }

  async function copyOut(target, entries = [], opts = {}) {
    if (!target?.artifactDir) throw new Error("this target has no artifact dir — a carry has nowhere to stage");
    const stagingDir = carryStagingDir(target, newCarryId());
    try {
      ensureSharedDir(target.artifactDir, stagingDir);
      const result = await runScript(target, buildCopyOutScript(entries, stagingDir), opts);
      if (result.code !== 0) {
        throw new Error(`copying session state out of ${target.container.name} failed: ${String(result.stderr || "").trim() || `exit ${result.code}`}`);
      }
      // The staged tree mirrors destination paths, so draining it needs no entry bookkeeping: every
      // staged file goes to the absolute path it mirrors — as long as that path is inside a root
      // the caller actually asked for.
      const roots = destinationRoots(entries);
      let copied = 0;
      // Regular files only, each opened before it is copied: a link the container staged (or
      // swapped in after the listing) is skipped, never dereferenced into the engine's state dir.
      for (const rel of listSharedFiles(target.artifactDir, stagingDir)) {
        const to = path.resolve("/", rel);
        if (!withinRoots(to, roots)) {
          log(`[container] refusing a carried file outside the requested state dirs: ${to}`);
          continue;
        }
        const staged = openSharedFile(target.artifactDir, path.join(stagingDir, rel));
        if (!staged) continue;
        try {
          // What copy.js copyCarryPair does for a file — overwrite, keep the times — from the
          // opened descriptor instead of the staged name.
          mkdirSync(path.dirname(to), { recursive: true });
          respelledSync(path.resolve(target.artifactDir, stagingDir, rel), () => copyFileSync(staged.path, to));
          utimesSync(to, staged.atime, staged.mtime);
          copied += 1;
        } finally {
          staged.close();
        }
      }
      return { copied };
    } finally {
      cleanup(target, stagingDir);
    }
  }

  // One engine-login file into the HOME volume (contract.js writeHomeFile). Staged 0600 under the
  // artifact dir like a carry, then copied to a temp name BESIDE the destination and RENAMED over
  // it — never `cp` onto the destination itself: if the destination were still a bind mount (a
  // container created before the relay, with the operator's real auth.json mounted there), a write
  // THROUGH it would overwrite the operator's login. The script refuses a mounted destination
  // outright, and a rename over a mountpoint fails (EBUSY) as a second guard.
  async function writeHomeFile(target, { file, body, mode = 0o600 } = {}) {
    if (mode !== 0o600 && mode !== 0o700) throw new Error("a runtime HOME file must be private (0600 or 0700)");
    const home = String(target?.container?.home || "/home/agent");
    const to = path.posix.normalize(String(file || ""));
    if (!to.startsWith(`${home}/`) || to.includes("/../")) throw new Error(`refusing to write ${to || "(no path)"} outside the runtime HOME`);
    if (!target?.artifactDir) throw new Error("this target has no artifact dir — a home file has nowhere to stage");
    const stagingDir = carryStagingDir(target, newCarryId());
    try {
      const staged = path.join(stagingDir, "file");
      writeSharedFile(target.artifactDir, staged, String(body ?? ""), { mode: 0o600 });
      const temporary = `${to}.${newCarryId()}.cg-tmp`;
      const script = [
        "set -e",
        "umask 077",
        `if grep -q ${shellQuote(` ${to} `)} /proc/self/mountinfo 2>/dev/null; then echo "refusing: ${to} is a mount" >&2; exit 3; fi`,
        `mkdir -p ${shellQuote(path.posix.dirname(to))}`,
        `cp ${shellQuote(staged)} ${shellQuote(temporary)}`,
        `chmod ${mode.toString(8)} ${shellQuote(temporary)}`,
        `mv -f ${shellQuote(temporary)} ${shellQuote(to)}`,
      ].join("\n");
      const result = await runScript(target, script);
      if (result.code !== 0) {
        throw new Error(`writing ${to} into ${target.container.name} failed: ${String(result.stderr || "").trim() || `exit ${result.code}`}`);
      }
    } finally {
      cleanup(target, stagingDir);
    }
  }

  return { copyIn, copyOut, carryStagingDir, writeHomeFile };
}
