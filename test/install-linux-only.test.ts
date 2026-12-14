// The installer on a host that is not Linux: one plain line and exit 2, before anything else is
// printed or done (the banner, option parsing, any check that could fail first).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function runInstaller(args: string[], kernel: string) {
  const bin = mkdtempSync(path.join(os.tmpdir(), "cg-install-uname-"));
  try {
    writeFileSync(path.join(bin, "uname"), `#!/bin/sh\necho ${kernel}\n`);
    chmodSync(path.join(bin, "uname"), 0o755);
    const home = mkdtempSync(path.join(os.tmpdir(), "cg-install-home-"));
    try {
      const result = spawnSync("bash", [path.join(repoRoot, "scripts", "install.sh"), ...args], {
        encoding: "utf8", timeout: 20_000,
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, CG_BUILD_IMAGE: "no" },
      });
      return { ...result, homeEntries: readdirSync(home) };
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

for (const args of [[], ["--no-service", "--skip-image"], ["--not-an-option"]]) {
  test(`install.sh on a host that is not Linux prints one plain line and stops (${args.join(" ") || "no options"})`, () => {
    const result = runInstaller(args, "Darwin");
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "ChannelGate runs on Linux only (systemd + rootless Podman); this host is Darwin.\n");
    assert.deepEqual(result.homeEntries, [], "nothing was written");
  });
}

test("the installer's line is the daemon's own refusal sentence", async () => {
  const { platformRefusal } = await import("../src/platform-gate.js");
  // `uname -s` names the system its own way ("FreeBSD"); the daemon's sentence takes the name as given.
  const system: string = "FreeBSD";
  assert.equal(runInstaller([], system).stderr.trim(), platformRefusal(system as NodeJS.Platform));
});
