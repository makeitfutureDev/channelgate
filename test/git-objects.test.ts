import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { deflateSync } from "node:zlib";
import { ANCHOR_MAX_BYTES, GIT_TIMEOUT_MS, readAnchoredTree } from "../src/web/git-objects.ts";

const formats = ["sha1", "sha256"] as const;

function repository(t: TestContext, format: (typeof formats)[number]) {
  const repo = mkdtempSync(path.join(tmpdir(), "cg-git-objects-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", `--object-format=${format}`);
  git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  const write = (file: string, value: string | Buffer) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), value);
  };
  const commit = () => { git("add", "-A"); git("commit", "-qm", "fixture"); return git("rev-parse", "HEAD"); };
  write("public/app.js", "export const app = 1;\n");
  write("public/styles.css", ".app{}\n");
  write("public/fonts/readme.txt", "not served\n");
  write("public/activity/page.css", ".page{}\n");
  write("src/server.js", "// server\n");
  return { repo, git, write, commit, head: commit() };
}

const js = { nameRe: /\.(?:js|css)$/ };
const text = (files: Map<string, Buffer>) => Object.fromEntries([...files].map(([name, bytes]) => [name, bytes.toString("utf8")]));

for (const format of formats) {
  test(`${format}: a clean folder round-trips, only matching regular files, and sub-folders only when asked`, t => {
    const r = repository(t, format);
    assert.deepEqual(text(readAnchoredTree(r.repo, r.head, "public", js)), { "app.js": "export const app = 1;\n", "styles.css": ".app{}\n" });
    assert.deepEqual(text(readAnchoredTree(r.repo, r.head, "public/activity", { nameRe: /^page\.css$/ })), { "page.css": ".page{}\n" });
    assert.deepEqual(Object.keys(text(readAnchoredTree(r.repo, r.head, "public", { ...js, recursive: true }))).sort(),
      ["activity/page.css", "app.js", "styles.css"]);
    // The working tree is never read.
    r.write("public/app.js", "export const app = 666;\n");
    assert.equal(readAnchoredTree(r.repo, r.head, "public", js).get("app.js")?.toString(), "export const app = 1;\n");
    assert.throws(() => readAnchoredTree(r.repo, r.head, "missing", js), /not a folder/);
    assert.throws(() => readAnchoredTree(r.repo, r.head.slice(0, 12), "public", js), /full commit id/);
    assert.throws(() => readAnchoredTree(r.repo, r.git("rev-parse", "HEAD:public/app.js"), "public", js), /does not match|missing/);
  });

  test(`${format}: a rewritten loose object is refused`, t => {
    const r = repository(t, format);
    const id = r.git("rev-parse", "HEAD:public/app.js");
    const file = path.join(r.repo, ".git/objects", id.slice(0, 2), id.slice(2));
    const evil = Buffer.from("export const app = 666;\n");
    chmodSync(file, 0o644);
    writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`blob ${evil.length}\0`), evil])));
    assert.equal(r.git("cat-file", "-p", id), evil.toString().trim(), "git itself hands back the rewritten bytes");
    assert.throws(() => readAnchoredTree(r.repo, r.head, "public", js), /does not match its id/);
  });

  test(`${format}: a pack whose index points one object at another entry is refused`, t => {
    const r = repository(t, format);
    r.git("repack", "-adq");
    r.git("prune-packed");
    const target = r.git("rev-parse", "HEAD:public/app.js"), other = r.git("rev-parse", "HEAD:src/server.js");
    const pack = path.join(r.repo, ".git/objects/pack");
    const idx = path.join(pack, readdirSync(pack).find(name => name.endsWith(".idx"))!);
    // Index v2: header, 256-entry fan-out, sorted ids, CRCs, then one 4-byte offset per object.
    const bytes = readFileSync(idx);
    const hash = format === "sha1" ? 20 : 32, count = bytes.readUInt32BE(8 + 255 * 4);
    const ids = Array.from({ length: count }, (_, i) => bytes.subarray(8 + 1024 + i * hash, 8 + 1024 + (i + 1) * hash).toString("hex"));
    const offsets = 8 + 1024 + count * hash + count * 4;
    const [a, b] = [ids.indexOf(target), ids.indexOf(other)];
    assert.ok(a >= 0 && b >= 0);
    const swapped = Buffer.from(bytes);
    swapped.writeUInt32BE(bytes.readUInt32BE(offsets + b * 4), offsets + a * 4);
    swapped.writeUInt32BE(bytes.readUInt32BE(offsets + a * 4), offsets + b * 4);
    chmodSync(idx, 0o644);
    writeFileSync(idx, swapped);
    assert.equal(r.git("cat-file", "-p", target), "// server", "git itself follows the rewritten offset");
    assert.throws(() => readAnchoredTree(r.repo, r.head, "public", js), /does not match its id/);
  });

  test(`${format}: a symlink, an executable or a sub-module under a served name fails the surface`, t => {
    const r = repository(t, format);
    symlinkSync("../src/server.js", path.join(r.repo, "public/link.js"));
    const link = r.commit();
    assert.throws(() => readAnchoredTree(r.repo, link, "public", js), /link\.js is not a regular file \(mode 120000\)/);
    // A link under a name the surface does not serve is not read at all.
    assert.ok(readAnchoredTree(r.repo, link, "public", { nameRe: /^app\.js$/ }).has("app.js"));
    r.git("rm", "-q", "public/link.js");
    r.write("public/tool.js", "#!/usr/bin/env node\n");
    chmodSync(path.join(r.repo, "public/tool.js"), 0o755);
    const executable = r.commit();
    assert.throws(() => readAnchoredTree(r.repo, executable, "public", js), /tool\.js is not a regular file \(mode 100755\)/);
    r.git("rm", "-q", "public/tool.js");
    r.git("update-index", "--add", "--cacheinfo", `160000,${r.head},public/vendor.js`);
    r.git("commit", "-qm", "gitlink");
    assert.throws(() => readAnchoredTree(r.repo, r.git("rev-parse", "HEAD"), "public", js), /vendor\.js is not a regular file \(mode 160000\)/);
  });

  test(`${format}: a surface over its byte cap is refused`, t => {
    const r = repository(t, format);
    r.write("public/large.js", Buffer.alloc(ANCHOR_MAX_BYTES, 0x61));
    const large = r.commit();
    assert.throws(() => readAnchoredTree(r.repo, large, "public", js), /exceeds 4194304 bytes/);
    assert.equal(readAnchoredTree(r.repo, large, "public", { ...js, maxBytes: 2 * ANCHOR_MAX_BYTES }).get("large.js")?.length, ANCHOR_MAX_BYTES);
  });

  test(`${format}: an object replaced by a FIFO times out instead of hanging the daemon`, t => {
    const r = repository(t, format);
    const id = r.git("rev-parse", "HEAD:public/app.js");
    const file = path.join(r.repo, ".git/objects", id.slice(0, 2), id.slice(2));
    rmSync(file, { force: true });
    execFileSync("mkfifo", [file]);
    const started = Date.now();
    assert.throws(() => readAnchoredTree(r.repo, r.head, "public", { ...js, timeoutMs: 500 }), /timed out after 500 ms/);
    assert.ok(Date.now() - started < GIT_TIMEOUT_MS, "the deadline, not the default, ended the read");
  });
}
