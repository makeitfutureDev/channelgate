// The file explorer reads a file the engine's container can still rename, so "which file" is
// re-proved on the descriptor the daemon opened, not on the path it resolved a moment earlier.
// test/web-hardening.test.js held this by matching source text (O_NOFOLLOW, /proc/self/fd,
// isWithin). Here the race is really lost, at the worst moment — after the path was resolved and
// just before the daemon opens it — in both ways an agent in the container can lose it for us:
//   - the file itself is replaced by a symlink to a file outside the folder;
//   - a parent directory is replaced by a symlink to a directory outside the folder that holds a
//     file of the same name (O_NOFOLLOW alone does not see this one);
// and preview, edit and share must each refuse, and never return or upload the outside bytes.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const { readFilePreview, readEditableFile, resolveVisiblePath } = await import("../src/gateway/channel-files.ts");
const { uploadLocalFile } = await import("../src/slack/upload.js") as unknown as { uploadLocalFile: (options: Record<string, unknown>) => Promise<unknown> };

const SECRET = "OUTSIDE-SECRET-never-leaves-the-host";
const INSIDE = "inside the channel folder";

// A channel folder with docs/report.txt, and an outside directory with a file of the same name.
function scene() {
  const base = fs.realpathSync(tempDir("cg-swap-race-"));
  const root = path.join(base, "channel"), outside = path.join(base, "outside");
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "report.txt"), INSIDE);
  fs.writeFileSync(path.join(outside, "report.txt"), SECRET);
  const swaps: Record<string, () => void> = {
    "the file is replaced by a symlink to an outside file": () => {
      fs.rmSync(path.join(root, "docs", "report.txt"));
      fs.symlinkSync(path.join(outside, "report.txt"), path.join(root, "docs", "report.txt"));
    },
    "its parent directory is replaced by a symlink to an outside directory": () => {
      fs.renameSync(path.join(root, "docs"), path.join(root, "docs-moved"));
      fs.symlinkSync(outside, path.join(root, "docs"));
    },
  };
  return { root, swaps };
}
const SWAPS = Object.keys(scene().swaps);

// Lose the race at the exact moment: run `swap` once, right before the daemon's next open().
function swapBeforeNextOpen(t: { after: (fn: () => void) => void }, swap: () => void) {
  const realOpen = fs.promises.open;
  let armed = true;
  (fs.promises as any).open = async (...args: any[]) => { if (armed) { armed = false; swap(); } return (realOpen as any).apply(fs.promises, args); };
  syncBuiltinESMExports();
  const restore = () => { (fs.promises as any).open = realOpen; syncBuiltinESMExports(); };
  t.after(restore);
  return { swapped: () => !armed, restore };
}

test("unswapped, preview and edit read the file: the refusals below are about the swap", async () => {
  const { root } = scene();
  assert.equal((await readFilePreview(root, "docs/report.txt")).text, INSIDE);
  assert.equal((await readEditableFile(root, "docs/report.txt")).text, INSIDE);
});

for (const how of SWAPS) {
  for (const [door, read] of [["preview", readFilePreview], ["edit", readEditableFile]] as const) {
    test(`${door}: when ${how} between resolving and opening, the read is refused and the outside bytes are never returned`, async (t) => {
      const { root, swaps } = scene();
      const race = swapBeforeNextOpen(t, swaps[how]);
      let returned: unknown, error: any;
      try { returned = await read(root, "docs/report.txt"); } catch (caught) { error = caught; }
      race.restore();
      assert.equal(race.swapped(), true, "the swap happened inside the read, before its open");
      assert.ok(error, `refused — got ${JSON.stringify(returned)?.slice(0, 200)}`);
      // The parent swap opens a regular file: only the descriptor's real path gives it away. A
      // symlink as the last component is either not followed at all or caught the same way.
      const movedOutside = error.message === "That file moved outside this channel's working folder.";
      if (how.startsWith("its parent")) assert.equal(movedOutside, true, error.message);
      else assert.ok(error.code === "ELOOP" || movedOutside, error.message);
      assert.equal(JSON.stringify(returned ?? "").includes(SECRET), false);
      assert.equal(String(error.message).includes(SECRET), false);
    });
  }

  test(`share: when ${how} after the explorer resolved the file, nothing is uploaded`, async (t) => {
    const { root, swaps } = scene();
    // What the share and send-to-me buttons do: resolve, then upload with the resolved root.
    const file = await resolveVisiblePath(root, "docs/report.txt", { kind: "file" });
    const realFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (input: any) => { requests.push(String(input?.url || input)); throw new Error("no upload may be attempted"); }) as typeof fetch;
    t.after(() => { globalThis.fetch = realFetch; });
    swaps[how]();
    await assert.rejects(uploadLocalFile({ filePath: file.path, rootPath: file.rootReal, filename: "report.txt", channelId: "C_SWAP", threadTs: "1.1" }),
      (error: any) => /The file moved outside the channel working folder before it could be shared\./.test(error.message) || (!how.startsWith("its parent") && error.code === "ELOOP"));
    assert.deepEqual(requests, [], "Slack was never called");
  });
}
