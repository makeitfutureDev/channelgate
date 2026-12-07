// containers/versions.json: the image's standalone binary pins and the spec version the daemon
// expects. The npm/Python pins and the build arguments are covered in container-image.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IMAGE_SPEC_VERSION, CONTAINER_AGY, CONTAINER_AGY_DIR, CONTAINER_BIN_DIR, CONTAINER_PATH, CONTAINER_LOCAL_BIN } from "../src/runtimes/container/image-paths.js";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const versions = JSON.parse(readFileSync(path.join(repoRoot, "containers", "versions.json"), "utf8"));

test("imageSpecVersion equals the IMAGE_SPEC_VERSION the daemon expects", () => {
  assert.equal(versions.imageSpecVersion, IMAGE_SPEC_VERSION);
});

test("binaries.agy pins one version with an https storage.googleapis.com tarball and a sha512 per platform", () => {
  const agy = versions.binaries?.agy;
  assert.ok(agy, "containers/versions.json pins the Antigravity CLI");
  assert.match(agy.version, /^\d+\.\d+\.\d+$/);
  assert.match(agy.executionId, /^\d+$/);
  assert.deepEqual(Object.keys(agy.platforms).sort(), ["amd64", "arm64"]);
  for (const [arch, entry] of Object.entries(agy.platforms)) {
    const url = new URL(entry.url);
    assert.equal(url.protocol, "https:", `${arch}: https only`);
    assert.equal(url.hostname, "storage.googleapis.com", `${arch}: Google's release bucket`);
    assert.ok(url.pathname.includes(`/${agy.version}-${agy.executionId}/`), `${arch}: the url is the pinned release`);
    assert.match(entry.sha512, /^[0-9a-f]{128}$/, `${arch}: ChannelGate's own sha512 of the tarball`);
  }
  assert.notEqual(agy.platforms.amd64.sha512, agy.platforms.arm64.sha512);
  assert.match(versions.binariesComment, /OWN hash/);
});

test("agy is exec'd by an absolute root-owned path the channel cannot shadow", () => {
  assert.equal(CONTAINER_AGY, `${CONTAINER_BIN_DIR}/agy`);
  assert.equal(CONTAINER_AGY_DIR, "/opt/channelgate/agy");
  // ~/.local/bin (the per-channel volume) comes BEFORE the image's bin dir on PATH: a bare `agy`
  // could be the channel's own, which is why every runner uses CONTAINER_AGY.
  const entries = CONTAINER_PATH.split(":");
  assert.ok(entries.indexOf(CONTAINER_LOCAL_BIN) < entries.indexOf(CONTAINER_BIN_DIR));
});

test("docs/COMPATIBILITY.md names the Antigravity CLI version containers/versions.json pins", () => {
  const doc = readFileSync(path.join(repoRoot, "docs", "COMPATIBILITY.md"), "utf8");
  const row = doc.split("\n").find((line) => line.startsWith("| Antigravity CLI |")) || "";
  assert.equal(row.match(/Pinned nightly target `([^`]+)`/)?.[1], versions.binaries.agy.version);
});
