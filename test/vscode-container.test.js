import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const scratch = mkdtempSync(path.join(os.tmpdir(), "cg-vscode-test-"));
process.env.CHANNELGATE_DIR = path.join(scratch, "gateway");
const { createEditorLease, activeEditorLeases } = await import("../src/runtimes/container/editor-lease.js");
const { createContainerReaper } = await import("../src/runtimes/container/reaper.js");
const {
  vscodeAttachedContainerUri, installVscodeClaudeRelay, holdEditorAttach, CLAUDE_ONBOARDING_SEED, CLAUDE_ONBOARDING_FILE,
} = await import("../src/runtimes/container/vscode.js");
const { channelEngineRefusal } = await import("../src/gateway/channel-engines.js");

test.after(() => rmSync(scratch, { recursive: true, force: true }));

function target(slug = "dev channel") {
  const artifactDir = path.join(scratch, slug.replaceAll(" ", "-"));
  mkdirSync(artifactDir, { recursive: true });
  return {
    slug, artifactDir, workDir: `/work/${slug}`,
    settings: { idleMinutes: 1 }, container: { name: `cg-${slug.replaceAll(" ", "-")}` },
  };
}

test("VS Code URI hex-encodes the exact container name and opens the mounted workdir", () => {
  const uri = vscodeAttachedContainerUri("cg-test-one", "/work/project one");
  assert.equal(uri, `vscode-remote://attached-container+${Buffer.from("cg-test-one").toString("hex")}/work/project%20one`);
});

test("signed editor lease keeps the reaper from stopping a container and releases cleanly", async () => {
  const t = target("lease");
  const stopped = [];
  let now = 0;
  const reaper = createContainerReaper({ now: () => now, stopContainer: async (name) => stopped.push(name) });
  reaper.markRunning(t.container.name, t);
  const lease = createEditorLease(t);
  now = 120_000;
  assert.equal(activeEditorLeases(t).length, 1);
  assert.equal(reaper.leaseCount(t.container.name), 1);
  assert.deepEqual(await reaper.tick(), []);
  lease.release();
  assert.deepEqual(await reaper.tick(), [t.container.name]);
});

test("Claude editor wrapper uses the refreshed relay only when a run did not inject one", async () => {
  const t = target("auth");
  const calls = [];
  const result = await installVscodeClaudeRelay(t, "podman", {
    resolveToken: async () => ({ token: "test-oauth-value", source: "operator", expiresAt: 123 }),
    runCommand: async (bin, args, options) => calls.push({ bin, args, options }),
  });
  assert.equal(result.source, "operator");
  assert.equal(readFileSync(result.tokenFile, "utf8"), "test-oauth-value");
  assert.equal(calls[0].bin, "podman");
  assert.match(calls[0].options.input, /\[ -z "\$\{CLAUDE_CODE_OAUTH_TOKEN:-\}" \]/);
  assert.match(calls[0].options.input, /exec \/usr\/local\/bin\/claude "\$@"/);
});

// Security review 2026-12-05: `<artifactDir>/vscode/claude-token` was written by path, so a link
// planted there overwrote whatever host file it named with the relayed token.
test("the editor relay never writes through a link planted on its token file or its folder", async () => {
  const outside = path.join(scratch, "operator-files");
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(outside, "bashrc"), "export OPERATOR=1\n");
  const deps = { resolveToken: async () => ({ token: "test-oauth-value", source: "operator", expiresAt: 123 }), runCommand: async () => {} };

  const linkedFile = target("link-on-file");
  mkdirSync(path.join(linkedFile.artifactDir, "vscode"), { recursive: true });
  symlinkSync(path.join(outside, "bashrc"), path.join(linkedFile.artifactDir, "vscode", "claude-token"));
  const first = await installVscodeClaudeRelay(linkedFile, "podman", deps);
  assert.equal(readFileSync(path.join(outside, "bashrc"), "utf8"), "export OPERATOR=1\n", "the link's target keeps its content");
  assert.equal(lstatSync(first.tokenFile).isFile(), true);
  assert.equal(readFileSync(first.tokenFile, "utf8"), "test-oauth-value");

  const linkedDir = target("link-on-folder");
  symlinkSync(outside, path.join(linkedDir.artifactDir, "vscode"));
  const second = await installVscodeClaudeRelay(linkedDir, "podman", deps);
  assert.deepEqual(readdirSync(outside), ["bashrc"], "nothing is created in the directory the link named");
  assert.equal(lstatSync(path.dirname(second.tokenFile)).isDirectory(), true);
});

test("an API-key-only Claude identity is not disclosed to an interactive editor", async () => {
  await assert.rejects(
    installVscodeClaudeRelay(target("api-key"), "podman", {
      resolveToken: async () => ({ token: "", source: "api-key", expiresAt: 0 }),
      runCommand: async () => assert.fail("no container write should occur"),
    }),
    /deliberately not exported/,
  );
});

test("an attach holds the editor lease and the relay until it is released, then removes the token", async () => {
  const t = target("launch");
  const held = await holdEditorAttach(t, {
    cliBin: "podman",
    refreshMs: 60_000,
    resolveToken: async () => ({ token: "test-token", source: "settings", expiresAt: 0 }),
    runCommand: async () => {},
  });
  assert.equal(held.auth.source, "settings");
  assert.equal(activeEditorLeases(t).length, 1, "the lease is held while the window or terminal is open");
  assert.equal(readFileSync(path.join(t.artifactDir, "vscode", "claude-token"), "utf8"), "test-token");
  await held.release();
  await held.release(); // idempotent
  assert.equal(activeEditorLeases(t).length, 0);
  assert.throws(() => readFileSync(path.join(t.artifactDir, "vscode", "claude-token")), /ENOENT/);
});

test("an attach refreshes the relay and its extra step, stops on release, and keeps a token another attach still uses", async () => {
  const t = target("refresh");
  let tokens = 0;
  let extras = 0;
  const held = await holdEditorAttach(t, {
    cliBin: "podman",
    refreshMs: 5,
    resolveToken: async () => ({ token: `token-${++tokens}`, source: "settings", expiresAt: 0 }),
    runCommand: async () => {},
    prepareExtra: async () => { extras += 1; return extras === 1 ? ["codex note"] : []; },
    clearTokenOnRelease: () => false,
  });
  assert.deepEqual(held.notes, ["codex note"]);
  await new Promise((resolve) => setTimeout(resolve, 40));
  await held.release();
  const after = { tokens, extras };
  assert.ok(after.tokens > 1 && after.extras > 1, "both were refreshed while held");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual({ tokens, extras }, after, "nothing refreshes after the release");
  assert.equal(activeEditorLeases(t).length, 0);
  assert.match(readFileSync(path.join(t.artifactDir, "vscode", "claude-token"), "utf8"), /^token-/, "another attach in the container still uses it");
});

test("an attach whose Claude login cannot be relayed fails closed when the session needs it, and is a note otherwise", async () => {
  const t = target("no-login");
  const noLogin = async () => ({ token: "", source: "none", error: "no Claude login is available" });
  await assert.rejects(holdEditorAttach(t, { cliBin: "podman", resolveToken: noLogin, runCommand: async () => {} }), /no Claude login/);
  assert.equal(activeEditorLeases(t).length, 0, "a failed attach releases its lease");
  const held = await holdEditorAttach(t, { cliBin: "podman", resolveToken: noLogin, runCommand: async () => {}, claudeRequired: false });
  assert.equal(held.auth, null);
  assert.match(held.notes[0], /Claude is not signed in here: no Claude login/);
  await held.release();
});

test("an attach in a channel that does not approve Claude: the wrapper alone, no login resolved, no token file, an earlier one removed", async () => {
  const t = { ...target("launch-off"), meta: { channelId: "C_VSCODE_OFF", approvedEngines: ["harness:codex"] } };
  const tokenFile = path.join(t.artifactDir, "vscode", "claude-token");
  mkdirSync(path.dirname(tokenFile), { recursive: true });
  writeFileSync(tokenFile, "left-by-an-earlier-attach");
  const calls = [];
  const warned = [];
  const held = await holdEditorAttach(t, {
    cliBin: "podman",
    refreshMs: 5,
    resolveToken: async () => assert.fail("the gateway's login must not be resolved for this channel"),
    log: { warn: (line) => warned.push(line) },
    runCommand: async (bin, args, options = {}) => { calls.push({ bin, args, input: options.input || "" }); },
  });
  await new Promise((resolve) => setTimeout(resolve, 25)); // long enough for a refresh timer, were one set
  let tokenAtAttach = null;
  try { tokenAtAttach = readFileSync(tokenFile, "utf8"); } catch { tokenAtAttach = null; }
  await held.release();
  assert.equal(held.auth, null);
  assert.equal(tokenAtAttach, null);
  assert.deepEqual(warned, [`[vscode] ${channelEngineRefusal(t.meta, "claude")}`]);
  assert.deepEqual(held.notes, [channelEngineRefusal(t.meta, "claude")]);
  assert.match(warned[0], /Approved here: Codex \(any license\)/);
  assert.equal(calls.length, 1, "one exec: the launcher — no onboarding seed, no refresh");
  assert.match(calls[0].input, /^#!\/bin\/sh/);
  assert.match(String(calls[0].args.at(-1)), /cat > \/home\/agent\/\.local\/bin\/claude/);
  assert.equal(activeEditorLeases(t).length, 0);
  // The same channel once Claude is approved again attaches signed in.
  const back = await holdEditorAttach({ ...t, meta: { channelId: "C_VSCODE_OFF", approvedEngines: ["harness:codex", "claude"] } }, {
    cliBin: "podman", refreshMs: 60_000, runCommand: async () => {},
    resolveToken: async () => ({ token: "test-token", source: "settings", expiresAt: 0 }),
  });
  assert.equal(back.auth.source, "settings");
  await back.release();
});

// Live finding (0.5.3 acceptance): SSH and VS Code Remote-SSH into a channel worked, but the first
// interactive `claude` opened the theme picker and a login screen — "not authenticated" — although
// `claude -p` in the same shell answered. The image sets CLAUDE_CONFIG_DIR, so Claude's state is
// $CLAUDE_CONFIG_DIR/.claude.json, and headless engine turns never complete onboarding there.
const seed = (file) => execFileSync(process.execPath, ["-e", CLAUDE_ONBOARDING_SEED, file], { encoding: "utf8" });

test("the relay records Claude onboarding in the file Claude actually reads, after the wrapper", async () => {
  assert.equal(CLAUDE_ONBOARDING_FILE, "/home/agent/.claude/.claude.json", "CLAUDE_CONFIG_DIR/.claude.json, not ~/.claude.json");
  const calls = [];
  await installVscodeClaudeRelay(target("seed"), "podman", {
    resolveToken: async () => ({ token: "test-oauth-value", source: "operator", expiresAt: 1 }),
    runCommand: async (bin, args, options) => calls.push({ bin, args, options }),
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args.slice(0, 4), ["exec", "cg-seed", "node", "-e"], "run as the container's own user, like the wrapper");
  assert.equal(calls[1].args.at(-1), CLAUDE_ONBOARDING_FILE);
});

test("a failed onboarding write never blocks the attach", async () => {
  let n = 0;
  const result = await installVscodeClaudeRelay(target("seedfail"), "podman", {
    resolveToken: async () => ({ token: "test-oauth-value", source: "operator", expiresAt: 1 }),
    runCommand: async () => { if (++n === 2) throw new Error("node missing"); },
  });
  assert.equal(result.source, "operator");
});

test("the seed marks onboarding done on a fresh channel, and keeps a theme the developer chose", () => {
  const dir = mkdtempSync(path.join(scratch, "onboard-"));
  const fresh = path.join(dir, "fresh", ".claude.json");
  seed(fresh);
  assert.deepEqual(JSON.parse(readFileSync(fresh, "utf8")), { hasCompletedOnboarding: true, theme: "dark" });
  assert.equal(statSync(fresh).mode & 0o777, 0o600);
  const chosen = path.join(dir, "chosen.json");
  writeFileSync(chosen, JSON.stringify({ theme: "light-daltonized", numStartups: 4 }));
  seed(chosen);
  assert.deepEqual(JSON.parse(readFileSync(chosen, "utf8")), { theme: "light-daltonized", numStartups: 4, hasCompletedOnboarding: true });
});

test("the seed merges into the channel's Claude state and never replaces or repairs it", () => {
  const dir = mkdtempSync(path.join(scratch, "onboard-"));
  const state = path.join(dir, "state.json");
  const existing = { projects: { "/work": { hasTrustDialogAccepted: false, allowedTools: ["Bash"] } }, userID: "abc" };
  writeFileSync(state, JSON.stringify(existing));
  seed(state);
  const merged = JSON.parse(readFileSync(state, "utf8"));
  assert.deepEqual(merged.projects, existing.projects, "folder trust is NOT pre-accepted; other state untouched");
  assert.equal(merged.userID, "abc");
  assert.equal(merged.hasCompletedOnboarding, true);
  // Already done: the file is not rewritten at all.
  const before = readFileSync(state, "utf8");
  seed(state);
  assert.equal(readFileSync(state, "utf8"), before);
  // Corrupt or non-object JSON is left exactly as it is, never "fixed".
  for (const body of ["{not json", "[1,2]", "null"]) {
    const bad = path.join(dir, `bad-${Math.random()}.json`);
    writeFileSync(bad, body);
    seed(bad);
    assert.equal(readFileSync(bad, "utf8"), body, `left alone: ${body}`);
  }
});
