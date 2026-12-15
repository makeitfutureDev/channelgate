// The caller selects an audience after authenticating the author, before any engine opens its
// HOME. RuntimeScope still describes the filesystem grant. Two people with that grant can have
// different private audiences, and an admin using the project audience gets the project mounts.
import { createHash } from "node:crypto";
import path from "node:path";
import { realpathSync } from "node:fs";
import { gatewayRoot } from "../../config/paths.js";

export type SessionAudience = { kind: "project" } | { kind: "private"; ownerId: string };

export function checkedAudience(value: unknown): SessionAudience | undefined {
  if (value === undefined) return undefined;
  if (value && typeof value === "object" && "kind" in value) {
    if (value.kind === "project") return { kind: "project" };
    if (value.kind === "private" && "ownerId" in value && typeof value.ownerId === "string" && value.ownerId.trim()) {
      return { kind: "private", ownerId: value.ownerId };
    }
  }
  throw new Error("A private session requires a verified owner.");
}

export function audienceContainerName(install: string, platform: string, slug: string, scope: string, audience: SessionAudience): string {
  const identity = [install, platform, slug, scope, audience.kind, audience.kind === "private" ? audience.ownerId : ""];
  const digest = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 40);
  return `cga3-${install}-${digest}`;
}

// engine-state is already excluded from work/extra folders and masked in the operator HOME mount.
// Only this container's leaf is bound back. The two levels below the root also retain the
// platform/channel layout expected by the startup sweep of short-lived credential artifacts.
export function audienceArtifactRoot(): string {
  return path.join(gatewayRoot(), "engine-state", "audience-runs");
}

export function audienceArtifactDir(containerName: string): string {
  if (!/^cga3-[0-9a-f]{8}-[0-9a-f]{40}$/.test(containerName)) throw new Error("Invalid audience container name.");
  return path.join(audienceArtifactRoot(), "containers", containerName);
}

type CliStores = { volumeRoot?: string; graphRoot?: string };
function contains(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative));
}

// A custom Podman graph root or volume path may live outside the usual operator HOME subtree.
// Resolve the backing directories, including symlinks, before accepting any ordinary bind mount.
export function protectedStorageRoots(caps: CliStores): string[] {
  const roots = new Set([caps.volumeRoot, caps.graphRoot].filter((value): value is string => !!value && path.isAbsolute(value))
    .map(value => { try { return realpathSync(value); } catch { return path.resolve(value); } }));
  return [...roots].filter(value => ![...roots].some(parent => parent !== value && contains(parent, value)));
}
export function checkWorkspaceStorage(roots: string[], folders: readonly string[]): void {
  for (const folder of folders.filter(Boolean)) {
    if (roots.some(root => contains(root, folder) || contains(folder, root))) throw new Error("The requested project folder overlaps the container engine’s private storage.");
  }
}
export function storageMasksInHome(home: string, roots: string[], defaults: string[]): string[] {
  const inside = roots.filter(root => contains(home, root));
  const all = [...new Set([...defaults, ...inside])];
  return all.filter(value => !all.some(parent => parent !== value && contains(parent, value)));
}
