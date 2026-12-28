// Both helpers run as inline Node programs in disposable, networkless containers.
// The shared migration runs under the channel history lock. The lane helper runs
// after the previous container is gone and sees only its replacement's HOME volume.
export async function migrateSharedArchive(root: string) {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { randomUUID } = await import("node:crypto");
  const sessions = path.join(root, "codex-sessions");
  const old = path.join(root, "codex-archived-sessions");
  const archive = path.join(sessions, ".cg-archive");
  const intent = path.join(root, ".archive-move-v2");
  const complete = path.join(root, ".archive-ready-v2");

  async function lookup(file: string) {
    return fs.lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
  }
  async function syncDir(dir: string) {
    const handle = await fs.open(dir, "r");
    try { await handle.sync(); } finally { await handle.close(); }
  }

  if (!(await lookup(sessions))?.isDirectory()) throw new Error("Unsafe active history directory");
  const source = await lookup(old);
  const dest = await lookup(archive);
  if (source && dest) throw new Error("Shared archive migration conflict");
  const tree = source ?? dest;
  if (!tree?.isDirectory()) throw new Error("Missing or unsafe shared archive directory");

  // If interrupted between the rename and completion, accept only the directory
  // whose identity was recorded before the rename. Never merge competing trees.
  const identity = `${tree.dev}:${tree.ino}`;
  if (!(await lookup(intent))) {
    if (!source) throw new Error("Missing original shared archive");
    const temp = `${intent}.${randomUUID()}`;
    try {
      await fs.writeFile(temp, identity, { flag: "wx", mode: 0o600, flush: true });
      await fs.link(temp, intent);
      await syncDir(root);
    } finally { await fs.rm(temp, { force: true }); }
  }
  const journal = await lookup(intent);
  if (!journal?.isFile() || journal.size > 128n || await fs.readFile(intent, "utf8") !== identity) {
    throw new Error("Unexpected shared archive identity");
  }
  if (source) await fs.rename(old, archive);
  const moved = await lookup(archive);
  if (!moved?.isDirectory() || moved.ino !== tree.ino || moved.dev !== tree.dev) throw new Error("Shared archive changed during migration");
  await syncDir(sessions);
  await syncDir(root);
  await fs.mkdir(complete, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(complete)).isDirectory()) throw new Error("Unsafe archive migration marker");
  await syncDir(root);
}

export async function prepareLaneArchive(home: string) {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const codex = path.join(home, ".codex");
  const archive = path.join(codex, "archived_sessions");
  const target = "sessions/.cg-archive";
  await fs.mkdir(codex, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(codex)).isDirectory()) throw new Error("Unsafe lane Codex directory");
  // The OCI runtime will place the sessions bind here after this helper exits.
  // Never let a volume-supplied link choose a different mount destination.
  const sessions = path.join(codex, "sessions");
  await fs.mkdir(sessions, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(sessions)).isDirectory()) throw new Error("Unsafe lane sessions directory");
  const old = await fs.lstat(archive).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (old?.isSymbolicLink() && await fs.readlink(archive) === target) return;
  async function syncDir(dir: string) {
    const handle = await fs.open(dir, "r");
    try { await handle.sync(); } finally { await handle.close(); }
  }
  if (old) {
    if (!old.isDirectory()) throw new Error("Unsafe lane archive entry");
    // Previously shadowed by the archive bind. Keep even an unimportable admin
    // archive private, without walking it or overwriting another backup. The old
    // mountpoint directory may belong to another id in the lane's user namespace,
    // so it can only be renamed inside its own parent: moving a directory under a
    // new parent needs write access to the directory itself.
    const { randomUUID } = await import("node:crypto");
    await fs.rename(archive, path.join(codex, `.cg-legacy-archive-${randomUUID()}`));
    await syncDir(codex);
  }
  await fs.symlink(target, archive);
  await syncDir(codex);
}
