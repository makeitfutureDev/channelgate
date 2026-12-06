// The Node.js floor (src/config/node-floor.ts): the version compare every start gate and the
// updater rely on, and every other place that states the floor saying the same version. A wrong
// compare stops every gateway at boot, so the table below is the guard.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { NODE_FLOOR, floorFromEnginesRange, nodeAtLeast, parseNodeVersion, startRefusal } from "../src/config/node-floor.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

test("the floor is Node 24.22.3", () => {
  assert.equal(NODE_FLOOR, "24.22.3");
});

test("versions parse numerically, with or without a leading v and with a pre-release suffix", () => {
  assert.deepEqual(parseNodeVersion("v24.22.3"), { major: 24, minor: 22, patch: 3 });
  assert.deepEqual(parseNodeVersion("24.22.3"), { major: 24, minor: 22, patch: 3 });
  assert.deepEqual(parseNodeVersion("25.0.0-pre"), { major: 25, minor: 0, patch: 0 });
  assert.deepEqual(parseNodeVersion(" 24.100.0\n"), { major: 24, minor: 100, patch: 0 });
  for (const garbage of ["", "24", "24.22", "node", "v", "24.x.3", "x24.22.3", "24.22.3.1", null, undefined, 24]) {
    assert.equal(parseNodeVersion(garbage), null, String(garbage));
  }
});

test("the compare refuses below the floor and accepts the floor and every newer version", () => {
  for (const below of ["20.19.0", "22.23.3", "23.11.0", "24.0.0", "24.21.99", "24.22.0", "24.22.2", "v24.22.2"]) {
    assert.equal(nodeAtLeast(below, NODE_FLOOR), false, below);
    assert.equal(startRefusal(below), `ChannelGate requires Node >= 24.22.3; running on ${below}. Upgrade Node and restart.`);
  }
  for (const atOrAbove of ["24.22.3", "v24.22.3", "24.22.10", "24.23.0", "24.100.0", "25.0.0-pre", "25.0.0", "26.0.0"]) {
    assert.equal(nodeAtLeast(atOrAbove, NODE_FLOOR), true, atOrAbove);
    assert.equal(startRefusal(atOrAbove), "");
  }
  // An unparsable version is never at least the floor, so every gate fails closed on it.
  assert.equal(nodeAtLeast("garbage", NODE_FLOOR), false);
  assert.equal(nodeAtLeast("26.0.0", "garbage"), false);
  assert.match(startRefusal("garbage"), /^ChannelGate requires Node >= 24\.22\.3; running on garbage\./);
  // The compare is numeric per part, never a string compare.
  assert.equal(nodeAtLeast("24.9.0", "24.22.3"), false);
  assert.equal(nodeAtLeast("100.0.0", "99.0.0"), true);
});

test("only the simple >= ranges package.json uses give a floor", () => {
  assert.equal(floorFromEnginesRange(">=24.22.3"), "24.22.3");
  assert.equal(floorFromEnginesRange(">= 24.22.3"), "24.22.3");
  assert.equal(floorFromEnginesRange(">=24.22"), "24.22.0");
  assert.equal(floorFromEnginesRange(">=24"), "24.0.0");
  assert.equal(floorFromEnginesRange(">=99.0.0"), "99.0.0");
  for (const other of ["^24.22.3", "24.22.3", ">24", ">=24 <26", "24.x", "*", "", "latest", ">=24.22.3 || >=26", null, undefined, 24]) {
    assert.equal(floorFromEnginesRange(other), null, String(other));
  }
});

test("every place that states the Node floor names the same version", () => {
  const floor = NODE_FLOOR.replaceAll(".", "\\.");
  // The pre-import gate repeats the literal (it may import nothing); server.js uses the module.
  assert.match(read("src/start.js"), new RegExp(`const NODE_FLOOR = "${floor}";`));
  assert.match(read("src/server.js"), /import \{ startRefusal \} from "\.\/config\/node-floor\.ts";/);
  assert.equal(JSON.parse(read("package.json")).engines.node, `>=${NODE_FLOOR}`);
  assert.equal(JSON.parse(read("package-lock.json")).packages[""].engines.node, `>=${NODE_FLOOR}`);
  const install = read("scripts/install.sh");
  assert.match(install, new RegExp(`const floor = "${floor}"`));
  assert.match(install, new RegExp(`Node\\.js >= ${floor} is required`));
  assert.match(install, new RegExp(`Node\\.js >= ${floor} required \\(found`));
  assert.match(read(".github/workflows/ci.yml"), new RegExp(`node: \\["${floor}", "24"\\]`));
  assert.ok(read("README.md").includes(`/badge/node-%E2%89%A5%20${NODE_FLOOR}-`), "README badge");
  assert.match(read("README.md"), new RegExp(`Node\\.js ≥ ${floor}`));
  assert.match(read("INSTALL.md"), new RegExp(`Node\\.js ≥ ${floor}`));
  assert.match(read("docs/COMPATIBILITY.md"), new RegExp(`\\| Node\\.js \\| ${floor} minimum`));
});
