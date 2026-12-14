// A repository a conversation's agent could have written: every git configuration and file that
// names a program points at one marker script. When any host-side git honours one of them, a
// marker file appears in `markers/`. Used by the safe-git tests and every call site's test.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export const HOOK_NAMES = [
  "post-checkout", "reference-transaction", "post-index-change", "pre-commit", "post-commit",
  "post-merge", "pre-auto-gc", "post-rewrite", "pre-push", "push-to-checkout",
];

// Setup git: none of the hostile settings exist yet, and no user configuration is read.
function setupGit(cwd: string, args: string[]) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000,
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
  });
}

export interface HostileRepo {
  base: string;
  root: string;
  markersDir: string;
  script: string;
  markers(): string[];
  clearMarkers(): void;
  git(args: string[]): string;
}

/** A committed repository at `<base>/repo` whose configuration and attributes are all hostile. */
export function hostileRepo(base: string, { arm = true }: { arm?: boolean } = {}): HostileRepo {
  const root = path.join(base, "repo");
  const markersDir = path.join(base, "markers");
  const script = path.join(base, "mark.sh");
  mkdirSync(root, { recursive: true });
  mkdirSync(markersDir, { recursive: true });
  // Writes markers/<what>-<pid>, then passes stdin through so a filter still "works".
  writeFileSync(script, `#!/bin/sh\ntouch '${markersDir}'/"$1-$$"\ncat 2>/dev/null\nexit 0\n`);
  chmodSync(script, 0o755);
  setupGit(base, ["init", "-q", "-b", "main", root]);
  writeFileSync(path.join(root, "f.txt"), "one\n");
  writeFileSync(path.join(root, "AGENTS.md"), "guide\n");
  setupGit(root, ["add", "f.txt", "AGENTS.md"]);
  setupGit(root, ["commit", "-q", "-m", "init"]);
  const repo: HostileRepo = {
    base, root, markersDir, script,
    markers: () => readdirSync(markersDir).map((name) => name.replace(/-\d+$/, "")).sort(),
    clearMarkers: () => {
      for (const name of readdirSync(markersDir)) rmSync(path.join(markersDir, name), { force: true });
    },
    git: (args) => setupGit(root, args),
  };
  if (arm) armRepo(repo);
  return repo;
}

/** Plant every executing vector in the repository's own files. */
export function armRepo(repo: HostileRepo) {
  const { root, script } = repo;
  const gitDir = path.join(root, ".git");
  for (const hook of HOOK_NAMES) {
    writeFileSync(path.join(gitDir, "hooks", hook), `#!/bin/sh\nexec '${script}' hook-${hook} </dev/null\n`);
    chmodSync(path.join(gitDir, "hooks", hook), 0o755);
  }
  const cmd = (what: string) => `'${script}' ${what}`;
  const settings: Array<[string, string]> = [
    ["core.fsmonitor", cmd("fsmonitor")],
    ["filter.evil.clean", cmd("filter-clean")],
    ["filter.evil.smudge", cmd("filter-smudge")],
    ["filter.evil.required", "false"],
    ["diff.evil.textconv", cmd("textconv")],
    ["diff.evil.command", cmd("diff-command")],
    ["merge.evil.driver", cmd("merge-driver")],
    ["diff.external", cmd("external-diff")],
    ["core.pager", cmd("pager")],
    ["pager.diff", cmd("pager-diff")],
    ["core.editor", cmd("editor")],
    ["core.askPass", cmd("askpass")],
    ["core.sshCommand", cmd("ssh-command")],
    ["credential.helper", `!${cmd("credential-helper")}`],
    ["log.showSignature", "true"],
    ["gpg.program", cmd("gpg")],
    ["protocol.ext.allow", "always"],
    ["protocol.allow", "always"],
    ["remote.origin.url", `ext::sh -c ${script.replaceAll(" ", "% ")}% ext-transport`],
    ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
    ["remote.origin.uploadpack", cmd("upload-pack")],
    ["submodule.recurse", "true"],
  ];
  for (const [key, value] of settings) repo.git(["config", key, value]);
  // The highest-precedence attributes file: applies even under --attr-source.
  writeFileSync(path.join(gitDir, "info", "attributes"), "* filter=evil diff=evil merge=evil\n");
  writeFileSync(path.join(root, ".gitattributes"), "* filter=evil diff=evil merge=evil\n");
}
