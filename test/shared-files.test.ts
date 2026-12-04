// Daemon-side file access under a container-writable directory (src/gateway/shared-files.ts).
// Every case plants what a container can plant — a link on a directory name, a link on a file
// name, a directory on a file name — and asserts the link's TARGET is never read or written.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tempDir } from "./helpers.js";
import {
  copyIntoShared, copyTreeIntoShared, ensureSharedDir, listSharedFiles, makeSharedTempDir, openSharedDir, openSharedFile, readSharedFile,
  removeSharedPath, renameShared, sharedRelative, writeSharedFile,
} from "../src/gateway/shared-files.ts";

function fixture() {
  const root = tempDir("cg-test-shared-files-");
  const base = path.join(root, "artifact");
  const outside = path.join(root, "operator-home");
  mkdirSync(base);
  mkdirSync(outside);
  writeFileSync(path.join(outside, "id_ed25519"), "PRIVATE KEY\n", { mode: 0o600 });
  return { base, outside };
}

test("a write creates real directories and a private file", () => {
  const { base } = fixture();
  writeSharedFile(base, path.join(base, "ssh", "users", "U1", "env"), "export A='1'\n");
  assert.equal(readFileSync(path.join(base, "ssh/users/U1/env"), "utf8"), "export A='1'\n");
  assert.equal(statSync(path.join(base, "ssh/users/U1/env")).mode & 0o777, 0o600);
  assert.equal(statSync(path.join(base, "ssh")).mode & 0o777, 0o700);
  writeSharedFile(base, "ssh/helper.cjs", "x", { mode: 0o700 });
  assert.equal(statSync(path.join(base, "ssh/helper.cjs")).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(path.join(base, "ssh")).sort(), ["helper.cjs", "users"], "no temporary file is left behind");
});

test("a directory swapped for a link is replaced, and nothing is written through it", () => {
  const { base, outside } = fixture();
  symlinkSync(outside, path.join(base, "ssh"));
  writeSharedFile(base, "ssh/authorized_keys", "ssh-ed25519 AAAA attacker\n");
  assert.deepEqual(readdirSync(outside), ["id_ed25519"], "the link's target received no file");
  assert.equal(lstatSync(path.join(base, "ssh")).isDirectory(), true, "the planted link was replaced by a real directory");
  assert.equal(readFileSync(path.join(base, "ssh/authorized_keys"), "utf8"), "ssh-ed25519 AAAA attacker\n");
});

test("a link deeper in the path is refused the same way", () => {
  const { base, outside } = fixture();
  mkdirSync(path.join(base, "ssh"));
  symlinkSync(outside, path.join(base, "ssh", "users"));
  writeSharedFile(base, "ssh/users/U1/codex-args.sh", "set --\n");
  assert.deepEqual(readdirSync(outside), ["id_ed25519"]);
  ensureSharedDir(base, "ssh/users/U2");
  assert.equal(existsSync(path.join(outside, "U2")), false);
  assert.equal(lstatSync(path.join(base, "ssh/users/U2")).isDirectory(), true);
});

test("the mode of a directory behind a planted link is never changed", () => {
  const { base, outside } = fixture();
  chmodSync(outside, 0o755);
  symlinkSync(outside, path.join(base, "ssh"));
  ensureSharedDir(base, "ssh");
  assert.equal(statSync(outside).mode & 0o777, 0o755);
  assert.equal(statSync(path.join(base, "ssh")).mode & 0o777, 0o700);
});

test("a link planted on the file name is replaced as a node; its target keeps its content", () => {
  const { base, outside } = fixture();
  mkdirSync(path.join(base, "vscode"));
  symlinkSync(path.join(outside, "id_ed25519"), path.join(base, "vscode", "claude-token"));
  writeSharedFile(base, "vscode/claude-token", "placeholder");
  assert.equal(readFileSync(path.join(outside, "id_ed25519"), "utf8"), "PRIVATE KEY\n");
  assert.equal(lstatSync(path.join(base, "vscode/claude-token")).isFile(), true);
  assert.equal(readFileSync(path.join(base, "vscode/claude-token"), "utf8"), "placeholder");
});

test("a directory planted on the file name is replaced", () => {
  const { base } = fixture();
  mkdirSync(path.join(base, "ssh", "sshd_config", "junk"), { recursive: true });
  writeSharedFile(base, "ssh/sshd_config", "PidFile none\n");
  assert.equal(readFileSync(path.join(base, "ssh/sshd_config"), "utf8"), "PidFile none\n");
});

test("a read returns a regular file and treats every kind of link as absent", () => {
  const { base, outside } = fixture();
  mkdirSync(path.join(base, "tmp", "run-1"), { recursive: true });
  writeFileSync(path.join(base, "tmp/run-1/answer.txt"), "the answer");
  assert.equal(readSharedFile(base, "tmp/run-1/answer.txt")?.toString("utf8"), "the answer");
  assert.equal(readSharedFile(base, path.join(base, "tmp/run-1/answer.txt"))?.toString("utf8"), "the answer", "an absolute path inside the base works too");
  assert.equal(readSharedFile(base, "tmp/run-1/missing.txt"), null);
  assert.equal(readSharedFile(base, "tmp/run-1"), null, "a directory is not a file");

  // The final name is a link to a host file.
  rmSync(path.join(base, "tmp/run-1/answer.txt"));
  symlinkSync(path.join(outside, "id_ed25519"), path.join(base, "tmp/run-1/answer.txt"));
  assert.equal(readSharedFile(base, "tmp/run-1/answer.txt"), null);

  // The run directory is a link to a host directory that holds a file of the asked name.
  rmSync(path.join(base, "tmp/run-1"), { recursive: true });
  symlinkSync(outside, path.join(base, "tmp/run-1"));
  assert.equal(readSharedFile(base, "tmp/run-1/id_ed25519"), null);

  // And so is a directory further up.
  rmSync(path.join(base, "tmp"), { recursive: true });
  mkdirSync(path.join(outside, "run-1"));
  writeFileSync(path.join(outside, "run-1", "answer.txt"), "host content");
  symlinkSync(outside, path.join(base, "tmp"));
  assert.equal(readSharedFile(base, "tmp/run-1/answer.txt"), null);
});

test("a read is bounded, from either end", () => {
  const { base } = fixture();
  writeFileSync(path.join(base, "job.log"), `${"a".repeat(5000)}${"z".repeat(100)}`);
  assert.equal(readSharedFile(base, "job.log", { maxBytes: 10 })?.toString("utf8"), "aaaaaaaaaa");
  assert.equal(readSharedFile(base, "job.log", { maxBytes: 100, from: "end" })?.toString("utf8"), "z".repeat(100));
  assert.equal(readSharedFile(base, "job.log")?.length, 5100);
});

test("a pinned directory keeps naming the directory after its name is swapped", () => {
  const { base, outside } = fixture();
  const { dir, name } = makeSharedTempDir(base, "tmp", "run-");
  try {
    assert.match(name, /^run-.{6}$/);
    assert.equal(statSync(path.join(base, "tmp", name)).mode & 0o777, 0o700);
    writeFileSync(path.join(base, "tmp", name, "answer.txt"), "real answer");
    // The container moves the directory away and plants a link to the host on its name.
    renameSync(path.join(base, "tmp", name), path.join(base, "tmp", "moved"));
    symlinkSync(outside, path.join(base, "tmp", name));
    writeFileSync(path.join(outside, "answer.txt"), "host secret");
    assert.equal(readFileSync(`${dir.path}/answer.txt`, "utf8"), "real answer", "the descriptor still names the original directory");
    assert.equal(readSharedFile(base, path.join("tmp", name, "answer.txt")), null, "and a by-name read refuses the link");
  } finally {
    dir.close();
    dir.close(); // idempotent
  }
});

test("removal takes the node, never what a link points at", () => {
  const { base, outside } = fixture();
  mkdirSync(path.join(outside, "users", "U1"), { recursive: true });
  writeFileSync(path.join(outside, "users", "U1", "keep"), "keep");
  symlinkSync(outside, path.join(base, "ssh"));
  removeSharedPath(base, "ssh/users/U1");
  assert.equal(existsSync(path.join(outside, "users/U1/keep")), true, "a link on a parent directory is not walked");
  removeSharedPath(base, "ssh");
  assert.equal(existsSync(path.join(base, "ssh")), false, "the link itself is removed");
  assert.equal(existsSync(path.join(outside, "id_ed25519")), true);
  mkdirSync(path.join(base, "carry", "c1", "deep"), { recursive: true });
  writeFileSync(path.join(base, "carry/c1/deep/file"), "x");
  removeSharedPath(base, path.join(base, "carry", "c1"));
  assert.equal(existsSync(path.join(base, "carry/c1")), false);
  removeSharedPath(base, "carry/never-existed");
  assert.throws(() => removeSharedPath(base, ""), /base/);
});

test("a listing names regular files only and never descends through a link", () => {
  const { base, outside } = fixture();
  mkdirSync(path.join(base, "carry/c1/home/agent"), { recursive: true });
  writeFileSync(path.join(base, "carry/c1/home/agent/session.jsonl"), "{}");
  symlinkSync(path.join(outside, "id_ed25519"), path.join(base, "carry/c1/home/agent/planted.jsonl"));
  symlinkSync(outside, path.join(base, "carry/c1/home/linked-dir"));
  assert.deepEqual(listSharedFiles(base, "carry/c1"), ["home/agent/session.jsonl"]);
  assert.deepEqual(listSharedFiles(base, "carry/none"), []);
});

test("paths that leave the base are refused before anything is touched", () => {
  const { base, outside } = fixture();
  assert.throws(() => writeSharedFile(base, path.join(outside, "x"), "x"), { code: "EOUTSIDE" });
  assert.throws(() => writeSharedFile(base, "../operator-home/x", "x"), { code: "EOUTSIDE" });
  assert.throws(() => readSharedFile(base, "a/../../operator-home/id_ed25519"), { code: "EOUTSIDE" });
  assert.throws(() => openSharedDir(base, "/etc"), { code: "EOUTSIDE" });
  assert.equal(sharedRelative(base, path.join(base, "a", "b")), "a/b");
  assert.deepEqual(readdirSync(outside), ["id_ed25519"]);
});

test("an opened file names the file itself: a link is absent, and a later swap changes nothing", () => {
  const { base, outside } = fixture();
  mkdirSync(path.join(base, "carry/c1"), { recursive: true });
  writeFileSync(path.join(base, "carry/c1/session.jsonl"), "staged\n");
  symlinkSync(path.join(outside, "id_ed25519"), path.join(base, "carry/c1/planted.jsonl"));
  assert.equal(openSharedFile(base, "carry/c1/planted.jsonl"), null);
  assert.equal(openSharedFile(base, "carry/c1/missing.jsonl"), null);
  assert.equal(openSharedFile(base, "carry/c1"), null, "a directory is not a file");

  const staged = openSharedFile(base, path.join(base, "carry/c1/session.jsonl"));
  assert.ok(staged);
  try {
    assert.equal(staged.size, 7);
    // The container swaps the name for a link after the open; the copy still reads the opened file.
    rmSync(path.join(base, "carry/c1/session.jsonl"));
    symlinkSync(path.join(outside, "id_ed25519"), path.join(base, "carry/c1/session.jsonl"));
    const copy = path.join(outside, "drained.jsonl");
    copyFileSync(staged.path, copy);
    assert.equal(readFileSync(copy, "utf8"), "staged\n");
  } finally {
    staged.close();
    staged.close(); // idempotent
  }
});

test("a copy into the shared directory carries content, mode and times, and never lands behind a link", () => {
  const { base, outside } = fixture();
  const source = path.join(outside, "rollout.jsonl");
  writeFileSync(source, "history\n", { mode: 0o640 });
  chmodSync(source, 0o640);
  utimesSync(source, new Date(1_700_000_000_000), new Date(1_700_000_100_000));
  const elsewhere = path.join(outside, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, path.join(base, "carry"));

  copyIntoShared(base, "carry/c1/home/rollout.jsonl", source);
  assert.deepEqual(readdirSync(elsewhere), [], "the planted link received nothing");
  const copied = path.join(base, "carry/c1/home/rollout.jsonl");
  assert.equal(readFileSync(copied, "utf8"), "history\n");
  assert.equal(statSync(copied).mode & 0o777, 0o640);
  assert.equal(statSync(copied).mtimeMs, 1_700_000_100_000);

  // A daemon-side source that is a link is followed by default, and kept as a link on request.
  symlinkSync(source, path.join(outside, "alias.jsonl"));
  copyIntoShared(base, "carry/c1/home/followed.jsonl", path.join(outside, "alias.jsonl"));
  assert.equal(lstatSync(path.join(base, "carry/c1/home/followed.jsonl")).isFile(), true);
  copyIntoShared(base, "carry/c1/home/kept.jsonl", path.join(outside, "alias.jsonl"), { keepLink: true });
  assert.equal(readlinkSync(path.join(base, "carry/c1/home/kept.jsonl")), source);
});

test("a tree is mirrored through pinned directories on both sides", () => {
  const { base, outside } = fixture();
  const skills = path.join(outside, "skills", "review");
  mkdirSync(path.join(skills, "references"), { recursive: true });
  writeFileSync(path.join(skills, "SKILL.md"), "---\nname: review\n---\n");
  writeFileSync(path.join(skills, "references", "notes.md"), "notes\n");
  symlinkSync("../../id_ed25519", path.join(skills, "references", "key-link"));
  symlinkSync(outside, path.join(skills, "linked-dir"));
  symlinkSync(path.join(outside, "elsewhere-does-not-matter"), path.join(base, "plugin"));

  assert.equal(copyTreeIntoShared(base, "plugin/skills/review", skills, { dirMode: 0o755 }), 4);
  assert.equal(lstatSync(path.join(base, "plugin")).isDirectory(), true, "the planted link on the destination was replaced");
  assert.equal(readFileSync(path.join(base, "plugin/skills/review/references/notes.md"), "utf8"), "notes\n");
  assert.equal(readlinkSync(path.join(base, "plugin/skills/review/references/key-link")), "../../id_ed25519", "a link in the source stays a link");
  assert.equal(lstatSync(path.join(base, "plugin/skills/review/linked-dir")).isSymbolicLink(), true, "and a linked directory is not descended into");
  assert.equal(statSync(path.join(base, "plugin/skills/review")).mode & 0o777, 0o755);

  // The source's own name must be a real directory: a link there is refused, not mirrored.
  symlinkSync(outside, path.join(outside, "skills", "alias"));
  assert.throws(() => copyTreeIntoShared(base, "plugin/skills/alias", path.join(outside, "skills", "alias")), /ELOOP|ENOTDIR/);
  assert.equal(existsSync(path.join(base, "plugin/skills/alias")), false);
});

test("a rename stays beneath the base and goes through real directories", () => {
  const { base, outside } = fixture();
  mkdirSync(path.join(base, "runs/grants-1/staging/skills"), { recursive: true });
  writeFileSync(path.join(base, "runs/grants-1/staging/skills/SKILL.md"), "x");
  symlinkSync(outside, path.join(base, "claude-plugins"));
  renameShared(base, path.join(base, "runs/grants-1/staging"), path.join(base, "claude-plugins/abc"));
  assert.deepEqual(readdirSync(outside), ["id_ed25519"], "the planted link received nothing");
  assert.equal(readFileSync(path.join(base, "claude-plugins/abc/skills/SKILL.md"), "utf8"), "x");
  assert.throws(() => renameShared(base, "claude-plugins/abc", "../operator-home/abc"), { code: "EOUTSIDE" });
  // An existing, non-empty destination is the caller's error to handle.
  mkdirSync(path.join(base, "runs/grants-2/staging/skills"), { recursive: true });
  writeFileSync(path.join(base, "runs/grants-2/staging/skills/SKILL.md"), "y");
  assert.throws(() => renameShared(base, "runs/grants-2/staging", "claude-plugins/abc"), /ENOTEMPTY|EEXIST/);
});
