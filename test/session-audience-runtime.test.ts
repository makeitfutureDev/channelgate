import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";
import type { SessionAudience } from "../src/runtimes/container/audience.ts";

ensureTestEnv();
const { resolveRuntime } = await import("../src/runtimes/resolve.js");
const { carrySession } = await import("../src/gateway/session-carry.js");
const { audienceArtifactRoot } = await import("../src/runtimes/container/audience.ts");
const { forbiddenWorkDirReason } = await import("../src/gateway/workdir-boundary.js");
const { checkedAudience, audienceArtifactDir } = await import("../src/runtimes/container/audience.ts");
const settings = { fullAccessHome: true };
const meta = { platform: "slack", adminMode: true };
const resolve = (audience: SessionAudience | undefined, isAdminAuthor: boolean) =>
  resolveRuntime("audience-test", meta, { audience, isAdminAuthor, settings });

test("shared project work uses one fresh project container with either author and private work uses owner-specific storage", () => {
  const project = resolve({ kind: "project" }, false);
  assert.deepEqual(project.container.mounts, resolve({ kind: "project" }, true).container.mounts);
  const a = resolve({ kind: "private", ownerId: "person/A" }, true);
  const b = resolve({ kind: "private", ownerId: "person/B" }, true);
  const demoted = resolve({ kind: "private", ownerId: "person/A" }, false);
  const member = resolve({ kind: "private", ownerId: "person/B" }, false);
  const targets = [project, a, b, demoted, member];
  assert.equal(new Set([...targets, resolve(undefined, false), resolve(undefined, true)].map(t => t.container.name)).size, 7);
  for (const t of targets) {
    assert.equal(t.workDir, project.workDir);
    assert.equal(t.container.sharedHistory, false);
    assert.equal(t.container.mounts.some((m: {kind: string}) => m.kind.startsWith("history-")), false);
    assert.equal(t.artifactDir, audienceArtifactDir(t.container.name));
    assert.ok(t.artifactDir.startsWith(audienceArtifactRoot() + path.sep));
    mkdirSync(t.artifactDir, { recursive: true, mode: 0o700 });
    assert.ok(forbiddenWorkDirReason(t.artifactDir));
  }
  for (const kind of ["home", "tmp", "var-tmp", "artifacts"]) {
    const sources = targets.map(t => t.container.mounts.find((m: {kind: string}) => m.kind === kind).source);
    assert.equal(new Set(sources).size, targets.length, kind);
  }
  assert.equal(project.runtimeScope, "project");
  assert.equal(project.container.mounts.some((m: {kind: string}) => m.kind === "operator-home"), false);
  assert.equal(a.container.mounts.some((m: {kind: string}) => m.kind === "operator-home"), true);
  assert.equal(demoted.container.mounts.some((m: {kind: string}) => m.kind === "operator-home"), false);
});

test("stored audience fields cannot select a private target and invalid trusted options fail closed", () => {
  const forged = resolveRuntime("audience-test", { ...meta, audience: { kind: "private", ownerId: "person/A" } }, { settings });
  assert.equal(forged.container.name, resolve(undefined, false).container.name);
  assert.throws(() => checkedAudience({ kind: "private", ownerId: "" }));
  assert.throws(() => checkedAudience({ kind: "unknown" }));
  assert.throws(() => audienceArtifactDir("../other"));
  assert.throws(() => resolveRuntime("audience-test", meta, { settings, backend: "host", audience: { kind: "project" } }));
});

test("audience transcripts never cross the sudo boundary through native carry", async () => {
  const privateTarget = resolve({ kind: "private", ownerId: "person/A" }, true);
  const fail = () => { throw Error("No container or host source should be opened"); };
  const shared = { cwd: privateTarget.cwd, sessionId: "a", resolveFor: fail, engine: "claude" };
  assert.equal(await carrySession({ ...shared, storedRuntime: "", target: privateTarget }), null);
  const stamp = JSON.stringify({ backend: "container", container: privateTarget.container.name });
  assert.equal(await carrySession({ ...shared, storedRuntime: stamp, target: { backend: "host" } }), null);
});

test("an editor lease in one private container wakes the channel relay and keeps only that container running", async () => {
  const { activeEditorLeases, audienceEditorAttached, createEditorLease } = await import("../src/runtimes/container/editor-lease.js");
  const owner = resolve({ kind: "private", ownerId: "one" }, false);
  const peer = resolve({ kind: "private", ownerId: "two" }, false);
  const lease = createEditorLease(owner);
  try {
    assert.equal(activeEditorLeases(peer).length, 0);
    assert.equal(activeEditorLeases(owner).length, 1);
    assert.equal(audienceEditorAttached(owner.slug), true);
  } finally { lease.release(); }
  assert.equal(audienceEditorAttached(owner.slug), false);
});

test("extra project mounts cannot overlap a relocated container store and the full HOME masks it", async () => {
  const { checkWorkspaceStorage, protectedStorageRoots, storageMasksInHome } = await import("../src/runtimes/container/audience.ts");
  const roots = protectedStorageRoots({ graphRoot: "/host/home/storage", volumeRoot: "/host/home/storage/volumes" });
  assert.deepEqual(roots, ["/host/home/storage"]);
  for (const dir of ["/host", "/host/home/storage", "/host/home/storage/volumes"]) assert.throws(() => checkWorkspaceStorage(roots, [dir]));
  assert.doesNotThrow(() => checkWorkspaceStorage(roots, ["/host/home/storage-project"]));
  assert.deepEqual(storageMasksInHome("/host/home", roots, ["/host/home/.local/share/containers"]), ["/host/home/.local/share/containers", "/host/home/storage"]);
});
