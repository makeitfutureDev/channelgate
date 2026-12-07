// Runtime-gate entry point. This module deliberately has NO static imports: ESM hoists and
// evaluates a static import graph BEFORE any statement runs, so a version check inside
// src/server.js can never fire first — on an old runtime, node:sqlite (require of a missing
// builtin) explodes with a stack trace instead of a friendly message. Checking here and only
// then dynamically importing the real server guarantees the gate runs before any src module
// (and any builtin that may not exist everywhere) is touched.
//
// engines.node is advisory (npm only warns) and `git pull` + restart never re-runs install.sh's
// check, so this is the only gate a live deploy actually hits. The floor is a full version, not a
// major: 24.22.3 is a High-rated security release. It is compared inline with nothing but
// language builtins because nothing may be imported yet; src/config/node-floor.ts declares the
// same floor (NODE_FLOOR) for every other gate, and test/node-floor.test.ts keeps the two equal.
const NODE_FLOOR = "24.22.3";
const nodeParts = (version) => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(version ?? "").trim());
  return match ? match.slice(1, 4).map(Number) : null;
};
const nodeFound = nodeParts(process.versions.node);
const nodeNeeded = nodeParts(NODE_FLOOR);
let nodeBelowFloor = !nodeFound;
for (let index = 0; nodeFound && index < 3; index += 1) {
  if (nodeFound[index] !== nodeNeeded[index]) {
    nodeBelowFloor = nodeFound[index] < nodeNeeded[index];
    break;
  }
}
if (nodeBelowFloor) {
  console.error(`ChannelGate requires Node >= ${NODE_FLOOR}; running on ${process.versions.node}. Upgrade Node and restart.`);
  process.exit(1);
}

// Linux only (systemd + rootless Podman). The check lives in a dependency-free module so it stays
// unit-testable without booting the server; importing it touches nothing but that one file.
const { platformRefusal } = await import("./platform-gate.js");
const refusal = platformRefusal(process.platform);
if (refusal) {
  console.error(refusal);
  process.exit(1);
}

await import("./server.js");
