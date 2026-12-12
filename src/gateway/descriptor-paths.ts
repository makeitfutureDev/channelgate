// A directory the gateway opened and pinned is reached through `/proc/self/fd/<n>` (safe-fs.js,
// skills/workspace-backup.js, shared-files.ts, channel-memory.js…): that spelling is how a later
// call stays inside the opened folder, and it is internal. An error a plain fs call raises on such a
// path names it ("ENOTDIR: not a directory, open '/proc/self/fd/124/.claude'"), and a caller that
// logs the message, replies with it or returns it in an API body would show it. Every module that
// does fs calls on a pinned path re-spells what it throws here, at its exported boundary, with the
// caller's own path: a descriptor it can name (`pairs`) becomes that folder plus the rest of the
// path; any other descriptor path, the whole of it, becomes `fallback` (the folder the exported
// function was asked about), so the text never invents a sub-path it cannot vouch for.
// Dependency-free: safe-fs.js keeps `hideDescriptor` for its own helpers, which know both halves.

const FD_PATH = /\/proc\/self\/fd\/(\d+)((?:\/[^\s'",]*)?)/g;

/** A pinned directory as its owner holds it: a FileHandle, `{ fd }`, `{ path }` or the fd number. */
export type Pinned = number | string | { fd?: number; path?: string } | null | undefined;

function fdOf(pinned: Pinned): number | null {
  if (typeof pinned === "number") return pinned >= 0 ? pinned : null;
  const text = typeof pinned === "string" ? pinned : pinned?.path ?? (typeof pinned?.fd === "number" ? `/proc/self/fd/${pinned.fd}` : "");
  const match = /^\/proc\/self\/fd\/(\d+)$/.exec(String(text));
  return match ? Number(match[1]) : null;
}

/** Does this text name a descriptor path? */
export function namesDescriptor(text: unknown): boolean {
  FD_PATH.lastIndex = 0;
  const found = typeof text === "string" && FD_PATH.test(text);
  FD_PATH.lastIndex = 0;
  return found;
}

/**
 * Rewrite an error's message, `path`, `dest` and stack (and its cause chain's) so no descriptor path
 * is left: a pinned folder named in `pairs` ([pinned, its logical path]) keeps the rest of the
 * path; any other descriptor path is replaced whole by `fallback`. Returns the same error object.
 */
export function respellDescriptors<E>(error: E, fallback: string, pairs: ReadonlyArray<readonly [Pinned, string]> = []): E {
  const known = new Map<number, string>();
  for (const [pinned, logical] of pairs) {
    const fd = fdOf(pinned);
    if (fd !== null && logical) known.set(fd, String(logical).replace(/\/+$/, "") || "/");
  }
  const rewrite = (text: string) => text.replace(FD_PATH, (_whole, fd: string, rest: string) => {
    const base = known.get(Number(fd));
    if (base === undefined) return fallback;
    return rest ? `${base === "/" ? "" : base}${rest}` : base;
  });
  let current: unknown = error;
  for (let depth = 0; current && typeof current === "object" && depth < 8; depth++) {
    const record = current as Record<string, unknown>;
    for (const key of ["message", "path", "dest", "stack"]) {
      const value = record[key];
      if (typeof value === "string" && namesDescriptor(value)) {
        try { record[key] = rewrite(value); } catch { /* a read-only property: leave it */ }
      }
    }
    current = record.cause;
  }
  return error;
}

/** Run `fn`; whatever it throws leaves with its descriptor paths re-spelled (respellDescriptors). */
export async function respelled<T>(fallback: string, fn: () => Promise<T> | T, pairs: ReadonlyArray<readonly [Pinned, string]> = []): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw respellDescriptors(error, fallback, pairs);
  }
}

/** The synchronous twin of `respelled`. */
export function respelledSync<T>(fallback: string, fn: () => T, pairs: ReadonlyArray<readonly [Pinned, string]> = []): T {
  try {
    return fn();
  } catch (error) {
    throw respellDescriptors(error, fallback, pairs);
  }
}
