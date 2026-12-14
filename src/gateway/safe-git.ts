// Host-side git, through one door.
//
// The daemon runs on the host as the operator's OS user, and some of the repositories it runs git
// in are WRITABLE BY A CONVERSATION'S AGENT from inside its container: a channel's work folder is
// bind-mounted read-write, so the agent owns that repository's `.git/config`, `.git/hooks/`,
// `.git/info/attributes` and every `.gitattributes`. git executes programs those files name
// (hooks, `core.fsmonitor`, clean/smudge/process filters, textconv and external diff drivers, the
// pager, editor, askpass, credential helpers, `core.sshCommand`, upload-pack on a local remote, a
// lazy fetch of a partial clone, ...). One host-side `git` honouring any of them is code execution
// as the daemon's OS user OUTSIDE the container: the escape the product exists to prevent.
//
// Every host-side git invocation goes through this module (a static check holds that, see
// scripts/static-guard-rails.mjs). It makes repository configuration inert in two layers:
//
//  1. Overrides that win over every configuration file and cannot be raced, because git reads
//     them from its own argv and environment: `-c` pairs for every executing key with a fixed name
//     (hooks, fsmonitor, pager, editor, askpass, credential helper, ssh command, external diff,
//     signature programs, auto gc, submodule recursion), every transport refused for an untrusted
//     repository (`GIT_ALLOW_PROTOCOL` empty overrides any `protocol.*.allow` in the file, and
//     `GIT_NO_LAZY_FETCH`), system and global configuration not read, and the daemon's own GIT_*
//     environment dropped so nothing inherited chooses another repository or program.
//
//  2. The executing keys whose NAMES the repository chooses (`filter.<driver>.*`,
//     `diff.<driver>.textconv|command`, `merge.<driver>.driver`) cannot be overridden by name, and
//     `$GIT_COMMON_DIR/info/attributes` applies even under `--attr-source`. So the daemon never runs
//     a content-converting command against an untrusted repository's configuration: diffs pass
//     `--no-ext-diff --no-textconv`, and anything that reads or writes WORKING-TREE CONTENT (a
//     checkout, a diff against the working tree) runs against a daemon-owned scratch git directory
//     (`withScratchGitDir`) that borrows only the repository's object store through `alternates`.
//     Its configuration, hooks and info/attributes are the daemon's (empty), so an in-tree
//     `.gitattributes` names drivers that do not exist there.
//
// `resolveUntrustedRepository` refuses a `.git` that is a symbolic link, a gitfile or `commondir`
// pointing outside the conversation's folder, and a repository borrowing objects through
// `alternates`, so the daemon never operates on another conversation's or the operator's
// repository on an agent's say-so. Those checks are containment, not the execution guard: the
// execution guard is (1) and (2), which hold whatever the agent writes in between.
//
// Built-ins only: scripts/update-runner.mjs loads this file directly with Node's type stripping.
import { execFile, execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * `untrusted`: a repository a conversation's agent can write. No system or global configuration,
 * no transport at all, every overridable executing key off.
 * `checkout`: the daemon's OWN checkout (the updater, the dashboard release, the guide). The
 * operator's system and global configuration stay (credentials and ssh settings for `git fetch`),
 * the repository-local executing keys are overridden the same way.
 */
export type HostGitProfile = "untrusted" | "checkout";

/** Configuration every host-side git invocation carries; command-line `-c` beats every file. */
export const HOST_GIT_CONFIG: readonly string[] = Object.freeze([
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.untrackedCache=false",
  "core.pager=cat",
  "core.editor=:",
  "sequence.editor=:",
  "core.askPass=",
  "core.attributesFile=/dev/null",
  "diff.external=",
  "log.showSignature=false",
  "merge.verifySignatures=false",
  "commit.gpgSign=false",
  "tag.gpgSign=false",
  "push.gpgSign=false",
  "gc.auto=0",
  "maintenance.auto=false",
  "submodule.recurse=false",
  "fetch.recurseSubmodules=false",
  "protocol.ext.allow=never",
  "safe.bareRepository=explicit",
]);

/** Added for an untrusted repository: no remote may be reached, no credential or ssh program runs. */
export const UNTRUSTED_GIT_CONFIG: readonly string[] = Object.freeze([
  "credential.helper=",
  "core.sshCommand=false",
  "core.gitProxy=false",
  "protocol.allow=never",
  "protocol.file.allow=never",
  "protocol.git.allow=never",
  "protocol.ssh.allow=never",
  "protocol.http.allow=never",
  "protocol.https.allow=never",
]);

/** The fixed flags in front of every host-side git command for a profile. */
export function hostGitPrefix(profile: HostGitProfile = "untrusted"): string[] {
  const pairs = profile === "untrusted" ? [...HOST_GIT_CONFIG, ...UNTRUSTED_GIT_CONFIG] : [...HOST_GIT_CONFIG];
  return ["--no-pager", ...pairs.flatMap((pair) => ["-c", pair])];
}

/** The environment of a host-side git: the daemon's, minus every GIT_* variable, plus the fixed ones. */
export function hostGitEnv(profile: HostGitProfile = "untrusted", extra: Record<string, string> = {}, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (name.startsWith("GIT_") || name === "SSH_ASKPASS" || name === "PAGER") continue;
    env[name] = value;
  }
  Object.assign(env, {
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GIT_PAGER: "cat",
    PAGER: "cat",
    GIT_EDITOR: ":",
    GIT_SEQUENCE_EDITOR: ":",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
  });
  if (profile === "untrusted") {
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_ALLOW_PROTOCOL: "" });
  }
  // Only the GIT_* names this module sets on purpose (an index file, a scratch directory's
  // locations) may be passed back in.
  for (const [name, value] of Object.entries(extra)) {
    if (!/^GIT_(INDEX_FILE|DIR|WORK_TREE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/.test(name)) {
      throw new Error(`hostGit: environment ${name} is not one the gateway sets`);
    }
    env[name] = value;
  }
  return env;
}

export interface HostGitOptions {
  cwd: string;
  profile?: HostGitProfile;
  timeoutMs?: number;
  maxBuffer?: number;
  input?: string | Buffer;
  /** GIT_INDEX_FILE and friends, for the scratch-directory operations. */
  env?: Record<string, string>;
  /** Explicit repository and working tree, so git discovers nothing on its own. */
  gitDir?: string;
  workTree?: string;
  killSignal?: NodeJS.Signals;
}

function argv(args: readonly string[], options: HostGitOptions): string[] {
  const location = [
    ...(options.gitDir ? [`--git-dir=${options.gitDir}`] : []),
    ...(options.workTree ? [`--work-tree=${options.workTree}`] : []),
  ];
  return [...hostGitPrefix(options.profile), ...location, ...args];
}

function spawnOptions(options: HostGitOptions) {
  return {
    cwd: options.cwd,
    env: hostGitEnv(options.profile, options.env),
    timeout: options.timeoutMs ?? 30_000,
    maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
    killSignal: options.killSignal ?? ("SIGKILL" as NodeJS.Signals),
    windowsHide: true,
  };
}

/** Run git, resolve with stdout as bytes. Rejects like execFile (error.stderr, error.code). */
export function hostGitBuffer(args: readonly string[], options: HostGitOptions): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile("git", argv(args, options), { ...spawnOptions(options), encoding: "buffer" }, (error, stdout, stderr) => {
      if (error) {
        Object.assign(error, { stdout, stderr: Buffer.isBuffer(stderr) ? stderr.toString("utf8") : stderr });
        reject(error);
      } else resolve(stdout as Buffer);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input ?? "");
  });
}

/** Run git, resolve with stdout as text. */
export async function hostGit(args: readonly string[], options: HostGitOptions): Promise<string> {
  return (await hostGitBuffer(args, options)).toString("utf8");
}

/** The synchronous form, for the few callers that read git at module load or on a request path. */
export function hostGitSync(args: readonly string[], options: HostGitOptions & { encoding: "utf8" }): string;
export function hostGitSync(args: readonly string[], options: HostGitOptions & { encoding?: "buffer" }): Buffer;
export function hostGitSync(args: readonly string[], options: HostGitOptions & { encoding?: "utf8" | "buffer" }): string | Buffer {
  const out = execFileSync("git", argv(args, options), {
    ...spawnOptions(options),
    input: options.input,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return options.encoding === "utf8" ? out.toString("utf8") : out;
}

// ── Untrusted repositories: where they are, and only inside the conversation's folder ──────────

export interface UntrustedRepository {
  /** The real path of the folder the repository must stay inside. */
  root: string;
  /** The real path of the working tree (`dir`). */
  workTree: string;
  /** The real git directory (`.git`, or a linked worktree's `.git/worktrees/<name>`). */
  gitDir: string;
  /** The real common directory (equal to gitDir outside a linked worktree). */
  commonDir: string;
  /** The real object store. */
  objectsDir: string;
}

export class UnsafeRepositoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeRepositoryError";
  }
}

function inside(root: string, candidate: string) {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

async function kindOf(p: string): Promise<"dir" | "file" | "link" | "other" | "none"> {
  try {
    const info = await lstat(p);
    return info.isSymbolicLink() ? "link" : info.isDirectory() ? "dir" : info.isFile() ? "file" : "other";
  } catch {
    return "none";
  }
}

async function pointer(file: string, prefix: string): Promise<string> {
  const text = (await readFile(file, { encoding: "utf8", flag: "r" })).slice(0, 4096);
  const line = text.split("\n")[0].trim();
  const value = prefix ? (line.startsWith(prefix) ? line.slice(prefix.length).trim() : "") : line;
  if (!value) throw new UnsafeRepositoryError("The repository's git directory pointer is malformed.");
  return value;
}

async function realInside(root: string, candidate: string, what: string, shown: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    throw new UnsafeRepositoryError(`The repository in this conversation's folder (${shown}) has no ${what}.`);
  }
  if (!inside(root, real)) {
    throw new UnsafeRepositoryError(
      `The repository in this conversation's folder (${shown}) keeps its ${what} outside the folder, so the gateway does not run git on it.`,
    );
  }
  return real;
}

/**
 * Locate the repository at `dir` and prove every part git will touch lies inside `root`. Throws
 * UnsafeRepositoryError (a plain sentence naming the conversation's own folder) otherwise.
 */
export async function resolveUntrustedRepository(dir: string, root: string = dir): Promise<UntrustedRepository> {
  const realRoot = await realpath(root);
  const shown = path.resolve(dir);
  const workTree = await realInside(realRoot, dir, "working tree", shown);
  const dotGit = path.join(workTree, ".git");
  const kind = await kindOf(dotGit);
  let gitDir: string;
  if (kind === "dir") gitDir = await realInside(realRoot, dotGit, "git directory", shown);
  else if (kind === "file") {
    const target = await pointer(dotGit, "gitdir:");
    gitDir = await realInside(realRoot, path.resolve(workTree, target), "git directory", shown);
  } else if (kind === "link") {
    throw new UnsafeRepositoryError(`The repository in this conversation's folder (${shown}) has a .git that is a symbolic link, so the gateway does not run git on it.`);
  } else {
    throw new UnsafeRepositoryError(`${shown} is not the top of a git repository.`);
  }
  let commonDir = gitDir;
  const commonKind = await kindOf(path.join(gitDir, "commondir"));
  if (commonKind === "file") {
    commonDir = await realInside(realRoot, path.resolve(gitDir, await pointer(path.join(gitDir, "commondir"), "")), "common git directory", shown);
  } else if (commonKind !== "none") {
    throw new UnsafeRepositoryError(`The repository in this conversation's folder (${shown}) has an unexpected commondir entry.`);
  }
  const objectsDir = await realInside(realRoot, path.join(commonDir, "objects"), "object store", shown);
  for (const name of ["alternates", "http-alternates"]) {
    if ((await kindOf(path.join(objectsDir, "info", name))) !== "none") {
      throw new UnsafeRepositoryError(
        `The repository in this conversation's folder (${shown}) borrows objects from another repository (objects/info/${name}), so the gateway does not run git on it.`,
      );
    }
  }
  return { root: realRoot, workTree, gitDir, commonDir, objectsDir };
}

/** git with the repository named explicitly (no discovery) and every untrusted override. */
export function untrustedGit(repo: UntrustedRepository, args: readonly string[], options: Partial<HostGitOptions> = {}): Promise<string> {
  return hostGit(args, { ...options, cwd: repo.workTree, profile: "untrusted", gitDir: repo.gitDir, workTree: repo.workTree });
}

// ── A daemon-owned git directory over an untrusted object store ─────────────────────────────────

export interface ScratchGitDir {
  gitDir: string;
  /** git against the scratch directory: its configuration, hooks and attributes are the daemon's. */
  run(args: readonly string[], options?: Partial<HostGitOptions>): Promise<string>;
}

/**
 * Run `fn` with a fresh bare git directory under `base` (a daemon-owned directory the agent cannot
 * reach) whose only link to the untrusted repository is `objects/info/alternates`. Content
 * conversions (filters, textconv, merge drivers) and hooks of the untrusted repository do not
 * exist there. Removed afterwards.
 */
export async function withScratchGitDir<T>(repo: UntrustedRepository, base: string, fn: (scratch: ScratchGitDir) => Promise<T>): Promise<T> {
  await mkdir(base, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(base, "git-scratch-"));
  try {
    const gitDir = path.join(dir, "repo.git");
    await mkdir(path.join(gitDir, "objects", "info"), { recursive: true, mode: 0o700 });
    await mkdir(path.join(gitDir, "refs"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(gitDir, "HEAD"), "ref: refs/heads/scratch\n", { mode: 0o600 });
    // The object format must match the borrowed store.
    const format = (await untrustedGit(repo, ["rev-parse", "--show-object-format"])).trim();
    const config = format === "sha256"
      ? "[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectformat = sha256\n"
      : "[core]\n\trepositoryformatversion = 0\n\tbare = true\n";
    await writeFile(path.join(gitDir, "config"), config, { mode: 0o600 });
    await writeFile(path.join(gitDir, "objects", "info", "alternates"), `${repo.objectsDir}\n`, { mode: 0o600 });
    const scratch: ScratchGitDir = {
      gitDir,
      run: (args, options = {}) => hostGit(args, { cwd: dir, ...options, profile: "untrusted", gitDir }),
    };
    return await fn(scratch);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ── Fetching the daemon's own checkout ───────────────────────────────────────────────────────────

/**
 * The flags in front of `fetch` in the daemon's own checkout. A fetch is where the remaining
 * repository-local programs live: `core.sshCommand`, `credential.helper` and a local remote's
 * `uploadpack`. Their values are taken from the operator's system and global configuration only
 * (read with `git config --system/--global`, which never opens the repository), so an Admin
 * channel that writes the checkout's `.git/config` cannot choose them. Credential helpers are
 * carried over in the operator's own order, URL-scoped ones included
 * (`credential.https://host.helper`, what `gh auth setup-git` writes): the list is cleared first,
 * which also drops every helper the repository's own file added.
 */
export function trustedFetchConfig(): string[] {
  const read = (scope: "--system" | "--global", args: string[]): string => {
    try {
      return execFileSync("git", ["config", scope, ...args], {
        cwd: "/", env: hostGitEnv("checkout"), encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return "";
    }
  };
  // `-z`: each entry is `key\nvalue\0` (an entry with no value has no newline).
  const helpers: Array<[string, string]> = [];
  for (const scope of ["--system", "--global"] as const) {
    for (const entry of read(scope, ["-z", "--get-regexp", "^credential\\.(.*\\.)?helper$"]).split("\0")) {
      if (!entry) continue;
      const at = entry.indexOf("\n");
      const key = at < 0 ? entry : entry.slice(0, at);
      // `-c key=value` splits at the first "=", so a URL holding one cannot be passed this way.
      if (key.includes("=")) continue;
      helpers.push([key, at < 0 ? "" : entry.slice(at + 1)]);
    }
  }
  const sshOf = (scope: "--system" | "--global") => read(scope, ["--get-all", "core.sshCommand"]).split("\n").filter(Boolean);
  const ssh = [...sshOf("--system"), ...sshOf("--global")].pop() || "ssh";
  return [
    "-c", `core.sshCommand=${ssh}`,
    "-c", "credential.helper=",
    ...helpers.flatMap(([key, value]) => ["-c", `${key}=${value}`]),
  ];
}

/** `git fetch` arguments for the daemon's own checkout: trusted programs only, the stock upload-pack. */
export function checkoutFetchArgs(rest: readonly string[]): string[] {
  return [...trustedFetchConfig(), "fetch", "--upload-pack=git-upload-pack", "--no-recurse-submodules", ...rest];
}
