// The Node.js version ChannelGate needs, declared once. Dependency-free on purpose: the daemon's
// second start gate (src/server.js) and the transactional updater (scripts/update-runner.mjs)
// both read it, and neither may pull a module graph in just to compare two version numbers.
//
// src/start.js cannot import this file (its gate runs before any import, and a .ts import would
// itself fail on an old Node), so it repeats the literal; test/node-floor.test.ts keeps every
// copy of the floor (start.js, package.json, the lockfile, install.sh, CI and the docs) equal to
// NODE_FLOOR.

// 24.22.3 is a High-rated security release of the Node 24 line.
export const NODE_FLOOR = "24.22.3";

export type NodeVersion = { major: number; minor: number; patch: number };

// "v24.22.3", "24.22.3" and "25.0.0-pre" parse; anything without three numeric parts is null.
// A pre-release or build suffix is ignored: the comparison is numeric on major.minor.patch.
export function parseNodeVersion(value: unknown): NodeVersion | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(value ?? "").trim());
  if (!match) return null;
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  return { major, minor, patch };
}

// True when `found` is the same as or newer than `floor`. An unparsable value on either side is
// never "at least" anything, so a gate fails closed on it.
export function nodeAtLeast(found: unknown, floor: unknown = NODE_FLOOR): boolean {
  const have = parseNodeVersion(found);
  const need = parseNodeVersion(floor);
  if (!have || !need) return false;
  if (have.major !== need.major) return have.major > need.major;
  if (have.minor !== need.minor) return have.minor > need.minor;
  return have.patch >= need.patch;
}

// The floor a package.json `engines.node` range states, as "X.Y.Z". Only the simple shapes this
// repository writes are understood (`>=X.Y.Z`, `>=X.Y`, `>=X`); any other range is null, and the
// caller decides what that means.
export function floorFromEnginesRange(range: unknown): string | null {
  if (typeof range !== "string") return null;
  const match = /^>=\s*(\d+)(?:\.(\d+)(?:\.(\d+))?)?$/.exec(range.trim());
  if (!match) return null;
  return `${Number(match[1])}.${Number(match[2] ?? 0)}.${Number(match[3] ?? 0)}`;
}

// The one line the daemon prints before exiting on a Node below the floor, or "" when it may start.
export function startRefusal(found: unknown): string {
  if (nodeAtLeast(found, NODE_FLOOR)) return "";
  return `ChannelGate requires Node >= ${NODE_FLOOR}; running on ${String(found)}. Upgrade Node and restart.`;
}
