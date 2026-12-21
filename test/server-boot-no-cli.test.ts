// CTO-01: a host with no usable container CLI cannot run a single turn, so the daemon's boot stops
// at the container step (src/server.js bootContainerRuntimeOrDie) with exit code 1 and the remedy,
// before the web server, the MCP socket or any chat system starts. The real entry (src/start.js) is
// run in a child whose environment is built from nothing: a scratch HOME and runtime root, the
// scratch folder as its working directory (no .env), and a PATH holding only `node` — no podman,
// no docker, no engine CLI and no chat token.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers.js";

const START = fileURLToPath(new URL("../src/start.js", import.meta.url));

test("with no podman or docker the daemon exits 1 with the remedy, before the web server or any chat system starts", () => {
  const scratch = tempDir("cg-boot-no-cli-");
  const home = path.join(scratch, "home");
  const bin = path.join(scratch, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  symlinkSync(process.execPath, path.join(bin, "node"));
  const root = path.join(home, ".channelgate");
  const child = spawnSync(path.join(bin, "node"), [START], {
    cwd: scratch,
    env: { HOME: home, PATH: bin, CHANNELGATE_DIR: root, CG_WORKSPACE_DIR: path.join(home, "ChannelGate"), PORT: "0" },
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(child.error, undefined, "the child ran to its own exit");
  const stderr = String(child.stderr), stdout = String(child.stdout);
  assert.equal(child.status, 1, `exit code 1 (stderr: ${stderr.slice(-800)})`);
  const fatal = stderr.trim().split("\n").at(-1);
  assert.equal(fatal, "[gateway] FATAL: no usable container CLI — no usable container CLI — podman: not installed; docker: not installed; install rootless Podman (docs/OPERATIONS.md → Container runtime) and restart the gateway",
    "the last word is the FATAL line with the remedy");
  assert.match(stdout, new RegExp(`\\[gateway\\] runtime root: ${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), "the scratch runtime root was the one used");
  assert.ok(existsSync(path.join(root, "gateway.db")), "it got as far as the database");
  const all = `${stdout}\n${stderr}`;
  assert.doesNotMatch(all, /\[gateway\] admin \+ health on http/, "the web server never listened");
  assert.doesNotMatch(all, /^\[(?:slack|teams|msteams|googlechat|google-chat)\]/im, "no chat system said a word");
  assert.ok(!existsSync(path.join(root, "run", "mcp.sock")), "the control socket was never bound");
});
