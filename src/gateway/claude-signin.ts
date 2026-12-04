// Browser sign-in for a Claude Code subscription login, driven through the CLI's own
// `claude auth login`. The CLI prints an authorize URL and reads the code the sign-in page
// shows on stdin; it then writes the login into the config directory it was started with.
// This module never reads or writes a credentials file and never returns CLI output: a
// browser sees only the validated authorize URL, a phase and a fixed error sentence.
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";
import { buildChildEnv } from "../engines/child-env.js";
import { gatewayRoot } from "../config/paths.js";

const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
// Where Claude Code's own authorize page lives. Anything else in the output is ignored.
const AUTHORIZE_HOSTS = new Set(["claude.com", "claude.ai", "console.anthropic.com", "platform.claude.com"]);
// The code the callback page shows (`<code>#<state>`). Bounded and shell-inert.
const CODE_RE = /^[A-Za-z0-9._~#-]{8,4096}$/;

export type ClaudeSignInTarget = {
  key: string;          // one sign-in at a time per login
  configDir: string;    // the CLAUDE_CONFIG_DIR the CLI writes the login into
  home: string;         // HOME for the CLI
  verify: () => boolean; // does that directory now hold a usable subscription login?
};
type Phase = "idle" | "pending" | "verifying" | "complete" | "failed";
type Job = { phase: Phase; url: string; error: string; child: ChildProcess | null; submitted: boolean };
export type ClaudeSignInStatus = {
  flow: "claude-code"; phase: Phase; url: string; awaitingCode: boolean; error: string; authenticated: boolean;
};
type Spawn = (command: string, args: string[], options: Record<string, unknown>) => ChildProcess;

const jobs = new Map<string, Job>();
const httpError = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });

export function claudeAuthorizeUrl(output: string): string {
  const plain = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  for (const candidate of plain.match(/https:\/\/[^\s<>"']+/g) || []) {
    try {
      const url = new URL(candidate);
      if (url.protocol === "https:" && AUTHORIZE_HOSTS.has(url.hostname) && /\/oauth\/authorize$/.test(url.pathname)) return url.href;
    } catch { /* keep looking */ }
  }
  return "";
}

function verified(target: ClaudeSignInTarget): boolean {
  try { return target.verify() === true; } catch { return false; }
}

export function claudeSignInStatus(target: ClaudeSignInTarget): ClaudeSignInStatus {
  const job = jobs.get(target.key);
  const phase = job?.phase || "idle";
  return {
    flow: "claude-code", phase,
    url: phase === "pending" ? job?.url || "" : "",
    awaitingCode: phase === "pending" && Boolean(job?.url) && !job?.submitted,
    error: phase === "failed" ? job?.error || "" : "",
    authenticated: verified(target),
  };
}

// The CLI must neither inherit a provider route nor open a browser on the gateway host.
export function claudeSignInEnv(target: Pick<ClaudeSignInTarget, "configDir" | "home">, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env = buildChildEnv({ HOME: target.home, CLAUDE_CONFIG_DIR: target.configDir, BROWSER: "true" }, source) as unknown as Record<string, string>;
  for (const name of Object.keys(env)) {
    if (/^(?:ANTHROPIC_|AWS_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH_TOKEN$|DISPLAY$|WAYLAND_DISPLAY$)/.test(name)) delete env[name];
  }
  return env;
}

export async function startClaudeSignIn(target: ClaudeSignInTarget, { spawnImpl = nodeSpawn as unknown as Spawn, onAuthenticated = async () => {} }: { spawnImpl?: Spawn; onAuthenticated?: () => unknown } = {}): Promise<ClaudeSignInStatus> {
  const current = jobs.get(target.key);
  if (current?.phase === "pending" || current?.phase === "verifying") throw httpError("A sign-in is already in progress.", 409);
  const job: Job = { phase: "pending", url: "", error: "", child: null, submitted: false };
  jobs.set(target.key, job);
  const cwd = path.join(gatewayRoot(), "tmp", "claude-signin");
  try {
    await mkdir(target.configDir, { recursive: true, mode: 0o700 });
    await chmod(target.configDir, 0o700);
    await mkdir(cwd, { recursive: true, mode: 0o700 });
  } catch {
    if (jobs.get(target.key) === job) jobs.delete(target.key);
    throw httpError("Could not prepare the Claude login directory.", 500);
  }
  if (jobs.get(target.key) !== job) return claudeSignInStatus(target);
  const fail = (error: string) => { job.phase = "failed"; job.error = error; job.url = ""; job.child = null; };
  let child: ChildProcess;
  try {
    child = spawnImpl("claude", ["auth", "login", "--claudeai"], { cwd, env: claudeSignInEnv(target), stdio: ["pipe", "pipe", "pipe"] });
  } catch {
    fail("Claude Code could not start on the gateway host.");
    return claudeSignInStatus(target);
  }
  job.child = child;
  let output = "";
  const collect = (chunk: Buffer | string) => {
    if (job.url) return;
    output = `${output}${chunk}`.slice(-16_384);
    job.url = claudeAuthorizeUrl(output);
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  child.stdin?.on("error", () => { /* the CLI exited first; its close event reports the outcome */ });
  const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } }, SIGN_IN_TIMEOUT_MS);
  timer.unref?.();
  child.once("error", () => { clearTimeout(timer); if (job.phase === "pending" || job.phase === "verifying") fail("Claude Code could not start on the gateway host."); });
  child.once("close", async (code) => {
    clearTimeout(timer);
    job.child = null;
    if (job.phase !== "pending" && job.phase !== "verifying") return;
    if (code !== 0) {
      fail(job.submitted
        ? "That code was not accepted. It may be incomplete, expired or from an earlier attempt. Start the sign-in again."
        : "Claude sign-in did not complete. Start it again.");
      return;
    }
    if (!verified(target)) { fail("Claude Code did not save a usable subscription login."); return; }
    job.phase = "complete";
    job.url = "";
    try { await onAuthenticated(); } catch { /* the login itself succeeded */ }
  });
  return claudeSignInStatus(target);
}

export function submitClaudeSignInCode(target: ClaudeSignInTarget, code: unknown): ClaudeSignInStatus {
  const value = typeof code === "string" ? code.trim() : "";
  if (!CODE_RE.test(value)) throw httpError("Paste the whole code from the Claude sign-in page.", 400);
  const job = jobs.get(target.key);
  if (!job || job.phase !== "pending" || !job.url || job.submitted || !job.child?.stdin) throw httpError("No sign-in is waiting for a code. Start the sign-in again.", 409);
  job.submitted = true;
  job.phase = "verifying";
  job.child.stdin.write(`${value}\n`);
  return claudeSignInStatus(target);
}

export function cancelClaudeSignIn(key: string): boolean {
  const job = jobs.get(key);
  if (!job || (job.phase !== "pending" && job.phase !== "verifying")) { if (job) jobs.delete(key); return false; }
  jobs.delete(key);
  job.phase = "idle";
  try { job.child?.kill("SIGTERM"); } catch { /* already gone */ }
  return true;
}

export function __resetClaudeSignIns(): void {
  for (const key of [...jobs.keys()]) cancelClaudeSignIn(key);
  jobs.clear();
}
