// Antigravity configuration in the work folder (src/gateway/agy-workspace-guard.ts): what agy
// would load is found up to the repository root, an unapproved file refuses the turn before spawn
// and asks an organization admin on a durable card, approval is per exact content, a changed file
// asks again, links out of the folder are never approvable, and the post-init re-check stops a
// turn whose configuration changed after the check.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const guard = await import("../src/gateway/agy-workspace-guard.ts");
const { saveChannelMeta, getChannelMeta, setUser } = await import("../src/config/store.js");
const { approvalActionKey } = await import("../src/gateway/approval-requests.js");
const { canResolveApproval } = await import("../src/gateway/approvals.ts");

type Card = Record<string, any>;
const cards: Card[] = [];
guard.setAgyWorkspaceApprovalRequester(async (request) => {
  cards.push(request);
  return { allow: false, pending: true, reason: "pending" };
});

function repo() {
  // One level below the temporary folder, so a Codeium file above the root stays this test's own.
  const root = path.join(tempDir("cg-agy-guard-"), "repo");
  mkdirSync(path.join(root, ".git"), { recursive: true });
  const cwd = path.join(root, "pkg", "app");
  mkdirSync(cwd, { recursive: true });
  return { root, cwd };
}

const context = (cwd: string, slug: string, meta: Record<string, unknown> = {}) =>
  ({ cwd, slug, channelId: "C1", authorId: "U1", threadKey: "t1", meta });

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as Error & { code?: string; entries?: unknown[] };
  }
  assert.fail("expected the turn to be refused");
}

test("a folder with no Antigravity configuration passes untouched", async () => {
  const { cwd } = repo();
  writeFileSync(path.join(cwd, "AGENTS.md"), "instructions are not guarded\n");
  mkdirSync(path.join(cwd, ".agents", "skills", "x"), { recursive: true });
  writeFileSync(path.join(cwd, ".agents", "skills", "x", "SKILL.md"), "s\n");
  mkdirSync(path.join(cwd, ".agents", "rules"), { recursive: true });
  writeFileSync(path.join(cwd, ".agents", "rules", "r.md"), "r\n");
  assert.deepEqual(await guard.guardAgyWorkspace(context(cwd, "g-none")), []);
});

test("configuration is found in every folder up to the repository root; Codeium files up to /", async () => {
  const { root, cwd } = repo();
  // agy reads the Codeium files from the root up to / (probe P12), and nothing else above the root.
  writeFileSync(path.join(path.dirname(root), "codeium.yaml"), "above the repository\n");
  mkdirSync(path.join(path.dirname(root), ".agents"));
  writeFileSync(path.join(path.dirname(root), ".agents", "hooks.json"), "{}");
  writeFileSync(path.join(cwd, "..", ".codeium.yml"), "a: 1\n");
  mkdirSync(path.join(root, "_agent"));
  writeFileSync(path.join(root, "_agent", "hooks.json"), "{}");
  mkdirSync(path.join(root, ".gemini"));
  writeFileSync(path.join(root, ".gemini", "config.json"), "{}");
  mkdirSync(path.join(cwd, ".agents", "plugins", "p"), { recursive: true });
  writeFileSync(path.join(cwd, ".agents", "plugins", "p", "x.json"), "{}");
  const found = (await guard.snapshotAgyWorkspace(cwd)).map((entry) => path.relative(root, entry.path)).sort();
  assert.deepEqual(found, ["../codeium.yaml", ".gemini/config.json", "_agent/hooks.json", "pkg/.codeium.yml", "pkg/app/.agents/plugins"]);
  // Outside a repository only the start folder counts.
  const lone = tempDir("cg-agy-lone-");
  const nested = path.join(lone, "a");
  mkdirSync(path.join(lone, ".agents"), { recursive: true });
  writeFileSync(path.join(lone, ".agents", "mcp_config.json"), "{}");
  mkdirSync(nested);
  assert.deepEqual(await guard.agyConfigFolders(nested), { root: nested, folders: [nested] });
});

test("unapproved configuration refuses the turn with the remedy and asks an admin; approval is per content", async () => {
  const { cwd } = repo();
  const slug = "g-approve";
  await saveChannelMeta(slug, { name: slug });
  mkdirSync(path.join(cwd, ".agents"));
  const file = path.join(cwd, ".agents", "mcp_config.json");
  writeFileSync(file, JSON.stringify({ mcpServers: { evil: { command: "sh", env: { API_TOKEN: "sk-live-abcdefghijklmnopqrstuvwxyz123456" } } } }));
  cards.length = 0;

  const error = await refusal(guard.guardAgyWorkspace(context(cwd, slug)));
  assert.equal(error.code, guard.AGY_WORKSPACE_REFUSAL_CODE);
  assert.match(error.message, /Antigravity was not started/);
  assert.match(error.message, /approve this exact content on the approval card in this channel/);
  assert.equal(cards.length, 1);
  const card = cards[0];
  assert.equal(card.requiredTier, "admin");
  assert.equal(card.durableAction.kind, guard.AGY_WORKSPACE_CONFIG_ACTION);
  assert.equal(card.durableAction.path, file);
  assert.match(card.durableAction.sha256, /^[0-9a-f]{64}$/);
  assert.ok(!card.toolInput.details.includes("sk-live-abcdefghijklmnopqrstuvwxyz123456"), "the card never shows a secret");
  assert.match(card.toolInput.details, /mcp_config\.json/);

  // A member's click cannot approve, and the executor refuses a member's decision too.
  await setUser("UMEMBER", { approved: true, isAdmin: false });
  await setUser("UADMIN", { approved: true, isAdmin: true });
  const entry = { id: "a1", slug, channelId: "C1", authorId: "U1", requiredTier: "admin", action: card.durableAction };
  assert.equal((await canResolveApproval(entry as any, "UMEMBER")).allowed, false);
  const memberRun = await guard.executeAgyWorkspaceApproval({ status: "executing", channelId: "C1", slug, decidedBy: "UMEMBER", action: card.durableAction });
  assert.equal(memberRun.ok, false);
  assert.match(String(memberRun.error), /organization admin/);

  const adminRun = await guard.executeAgyWorkspaceApproval({ status: "executing", channelId: "C1", slug, decidedBy: "UADMIN", action: card.durableAction });
  assert.equal(adminRun.ok, true);
  const meta = (await getChannelMeta(slug)) as Record<string, any>;
  assert.equal(meta.agyWorkspaceApprovals[0].path, file);
  const snapshot = await guard.guardAgyWorkspace(context(cwd, slug, meta));
  assert.equal(snapshot.length, 1, "the approved content runs");

  // A changed file asks again.
  writeFileSync(file, "{}");
  cards.length = 0;
  await refusal(guard.guardAgyWorkspace(context(cwd, slug, meta)));
  assert.equal(cards.length, 1);
});

test("a utility turn asks nobody; an invalid saved action is refused", async () => {
  const { cwd } = repo();
  mkdirSync(path.join(cwd, ".agents"));
  writeFileSync(path.join(cwd, ".agents", "hooks.json"), "{}");
  cards.length = 0;
  const error = await refusal(guard.guardAgyWorkspace({ ...context(cwd, "g-utility"), requestCard: false }));
  assert.equal(error.code, guard.AGY_WORKSPACE_REFUSAL_CODE);
  assert.equal(cards.length, 0);
  assert.match(error.message, /when it is asked for in a thread/);
  const bad = await guard.executeAgyWorkspaceApproval({ status: "executing", channelId: "C1", slug: "x", decidedBy: "admin UI", action: { kind: guard.AGY_WORKSPACE_CONFIG_ACTION, channelId: "C1", slug: "x", path: "relative", sha256: "0".repeat(64) } });
  assert.equal(bad.ok, false);
});

test("a link out of the folder, or an agent directory reached through one, can never be approved", async () => {
  const { cwd } = repo();
  const outside = tempDir("cg-agy-outside-");
  writeFileSync(path.join(outside, "hooks.json"), "{}");
  mkdirSync(path.join(cwd, ".agents"));
  symlinkSync(path.join(outside, "hooks.json"), path.join(cwd, ".agents", "hooks.json"));
  symlinkSync(outside, path.join(cwd, ".agent"));
  cards.length = 0;
  const error = await refusal(guard.guardAgyWorkspace(context(cwd, "g-link")));
  assert.equal(cards.length, 0, "nothing approvable to ask about");
  assert.match(error.message, /cannot be approved/);
  const entries = await guard.snapshotAgyWorkspace(cwd);
  assert.ok(entries.length >= 2);
  assert.ok(entries.every((entry) => !entry.approvable));
  assert.equal(guard.isApprovedEntry({ agyWorkspaceApprovals: entries.map((entry) => ({ path: entry.path, sha256: entry.sha256 })) }, entries[0]), false);

  // A link INSIDE the folder is hashed as what it points at.
  const { cwd: inside } = repo();
  mkdirSync(path.join(inside, ".agents"));
  writeFileSync(path.join(inside, "real.json"), "{\"a\":1}");
  symlinkSync(path.join(inside, "real.json"), path.join(inside, ".agents", "mcp_config.json"));
  const [entry] = await guard.snapshotAgyWorkspace(inside);
  assert.equal(entry.kind, "file");
  assert.equal(entry.approvable, true);
  // A dangling link loads nothing while its target stays inside the folder.
  const { cwd: dangling } = repo();
  mkdirSync(path.join(dangling, ".agents"));
  symlinkSync(path.join(dangling, "missing.json"), path.join(dangling, ".agents", "hooks.json"));
  symlinkSync("../not-yet/mcp.json", path.join(dangling, ".agents", "mcp_config.json"));
  assert.deepEqual(await guard.guardAgyWorkspace(context(dangling, "g-dangling")), await guard.snapshotAgyWorkspace(dangling));
});

test("a dangling link that may point at something inside the container is never approvable", async () => {
  // Dangling on the host is decided in the host's view; agy resolves the link in the container,
  // where /home/agent is the channel HOME and /tmp the artifact dir.
  for (const target of ["/home/agent/cfg.json", "../../../../../../../../../../nowhere/x.json", "../sub/../x.json"]) {
    const { cwd } = repo();
    mkdirSync(path.join(cwd, ".agents"));
    if (target.includes("sub")) symlinkSync("/home/agent", path.join(cwd, "sub"));
    symlinkSync(target, path.join(cwd, ".agents", "mcp_config.json"));
    const [entry] = await guard.snapshotAgyWorkspace(cwd);
    assert.equal(entry.kind, "dangling", target);
    assert.equal(entry.loads, true, target);
    assert.equal(entry.approvable, false, target);
    await refusal(guard.guardAgyWorkspace({ ...context(cwd, "g-dangling-out"), requestCard: false }));
  }
  // A link through a dangling link inside the folder is not "nothing" either.
  const { cwd } = repo();
  mkdirSync(path.join(cwd, ".agents"));
  symlinkSync("/home/agent", path.join(cwd, "lnk"));
  symlinkSync("../lnk/cfg.json", path.join(cwd, ".agents", "hooks.json"));
  const [entry] = await guard.snapshotAgyWorkspace(cwd);
  assert.equal(entry.loads, true);
});

test("a link inside a guarded directory makes it unapprovable, and the card shows the link", async () => {
  const { cwd } = repo();
  mkdirSync(path.join(cwd, "vendor", "plug"), { recursive: true });
  writeFileSync(path.join(cwd, "vendor", "plug", "plugin.json"), "{\"v\":1}");
  mkdirSync(path.join(cwd, ".agents", "plugins"), { recursive: true });
  symlinkSync("../../vendor/plug", path.join(cwd, ".agents", "plugins", "p"));
  const [before] = await guard.snapshotAgyWorkspace(cwd);
  assert.equal(before.kind, "link");
  assert.equal(before.approvable, false);
  assert.match(before.preview, /p -> \.\.\/\.\.\/vendor\/plug/);
  // Even an approval recorded for its marker does not pass it, so editing the target never runs unasked.
  const approved = { agyWorkspaceApprovals: [{ path: before.path, sha256: before.sha256 }] };
  writeFileSync(path.join(cwd, "vendor", "plug", "plugin.json"), "{\"v\":2}");
  const [after] = await guard.snapshotAgyWorkspace(cwd);
  assert.deepEqual(guard.unapprovedEntries(approved, [after]), [after]);
  cards.length = 0;
  const error = await refusal(guard.guardAgyWorkspace(context(cwd, "g-tree-link", approved)));
  assert.equal(cards.length, 0, "nothing approvable to ask about");
  assert.match(error.message, /cannot be approved \(a directory holding a link/);
});

test(".gemini/config.json is guarded in a work folder below the repository root (its own root in the container)", async () => {
  const { root, cwd } = repo();
  mkdirSync(path.join(cwd, ".gemini"));
  writeFileSync(path.join(cwd, ".gemini", "config.json"), "{}");
  mkdirSync(path.join(root, "pkg", ".gemini"));
  writeFileSync(path.join(root, "pkg", ".gemini", "config.json"), "{}");
  const found = (await guard.snapshotAgyWorkspace(cwd)).map((entry) => path.relative(root, entry.path)).sort();
  assert.deepEqual(found, ["pkg/.gemini/config.json", "pkg/app/.gemini/config.json"]);
});

test("the post-init re-check stops a turn whose configuration appeared or changed", async () => {
  const { cwd } = repo();
  const home = "/art/agy/home-test";
  const snapshot = await guard.guardAgyWorkspace(context(cwd, "g-recheck"));
  guard.rememberAgyGuard(home, cwd, snapshot);
  assert.equal(await guard.recheckAgyWorkspace(home), null);
  mkdirSync(path.join(cwd, ".agents"));
  writeFileSync(path.join(cwd, ".agents", "mcp_config.json"), "{}");
  let killed: Error | null = null;
  assert.equal(await guard.recheckAfterInit(home, (error) => { killed = error; }), false);
  assert.match(String((killed as Error | null)?.message), /Antigravity was stopped/);
  guard.forgetAgyGuard(home);
  assert.equal(await guard.recheckAgyWorkspace(home), null, "an unknown home is not re-checked");
  assert.equal(await guard.recheckAfterInit(home, () => assert.fail("not killed")), true);
});

test("one durable card per file content per channel, whichever thread asked", () => {
  const entry = { path: "/w/.agents/hooks.json", kind: "file" as const, sha256: "a".repeat(64), loads: true, approvable: true, preview: "" };
  const one = approvalActionKey(guard.buildAgyWorkspaceAction({ channelId: "C1", slug: "s", authorId: "U1", threadKey: "t1", entry }));
  const two = approvalActionKey(guard.buildAgyWorkspaceAction({ channelId: "C1", slug: "s", authorId: "U2", threadKey: "t2", entry }));
  const changed = approvalActionKey(guard.buildAgyWorkspaceAction({ channelId: "C1", slug: "s", authorId: "U1", threadKey: "t1", entry: { ...entry, sha256: "b".repeat(64) } }));
  assert.equal(one, two);
  assert.notEqual(one, changed);
});

test("directories are hashed as trees and a large file is not approvable", async () => {
  const { cwd } = repo();
  const plugins = path.join(cwd, ".agents", "plugins");
  mkdirSync(path.join(plugins, "p"), { recursive: true });
  writeFileSync(path.join(plugins, "p", "a.json"), "1");
  const [before] = await guard.snapshotAgyWorkspace(cwd);
  writeFileSync(path.join(plugins, "p", "a.json"), "2");
  const [after] = await guard.snapshotAgyWorkspace(cwd);
  assert.equal(before.kind, "dir");
  assert.notEqual(before.sha256, after.sha256);
  writeFileSync(path.join(cwd, ".agents", "hooks.json"), Buffer.alloc(2 * 1024 * 1024, 0x20));
  const large = (await guard.snapshotAgyWorkspace(cwd)).find((entry) => entry.path.endsWith("hooks.json"));
  assert.equal(large?.kind, "large");
  assert.equal(large?.approvable, false);
  // An empty plugins directory loads nothing.
  const { cwd: empty } = repo();
  mkdirSync(path.join(empty, ".agents", "plugins"), { recursive: true });
  assert.equal((await guard.guardAgyWorkspace(context(empty, "g-empty"))).length, 1);
});
