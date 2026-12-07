// The pinned Antigravity CLI in the channel image: the build arguments that carry the pin into the
// Containerfile, and the pure checks of the nightly canary (scripts/agy-cli-canary.ts) — stream
// shape, tools diff, release resolution. No network and no binary: the canary's live half runs
// nightly, and locally with `node scripts/agy-cli-canary.ts`.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { agyBuildArgs, agyPinProblem, imageBuildArgs } from "../scripts/image-build-args.mjs";
import {
  API_KEY_SETTINGS,
  artifactUrl,
  checkStream,
  diffLists,
  diffTools,
  hostArch,
  manifestUrl,
  parseModels,
  parseReleases,
  readAgyPin,
  resolveArtifact,
  sandboxEnv,
  scriptedSse,
  type AgyPin,
} from "../scripts/agy-cli-canary.ts";

const root = path.resolve(import.meta.dirname, "..");
const versions = JSON.parse(readFileSync(path.join(root, "containers", "versions.json"), "utf8"));
const goodStream = readFileSync(path.join(root, "test", "fixtures", "agy-stream-1.5.25.jsonl"), "utf8");
const pin: AgyPin = readAgyPin(versions);

test("the build-args script carries the agy pin into the Containerfile", () => {
  const args = imageBuildArgs({
    bin: "podman", containerfile: "/ctx/Containerfile", tag: "channelgate/runtime", specVersion: versions.imageSpecVersion,
    uid: 1000, gid: 1000, versions, desired: { digest: "d", bundleDigest: "b" },
  });
  const value = (name: string) => args.find((arg: string) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
  assert.equal(value("AGY_VERSION"), pin.version);
  assert.equal(value("AGY_AMD64_URL"), pin.platforms.amd64?.url);
  assert.equal(value("AGY_AMD64_SHA512"), pin.platforms.amd64?.sha512);
  assert.equal(value("AGY_ARM64_URL"), pin.platforms.arm64?.url);
  assert.equal(value("AGY_ARM64_SHA512"), pin.platforms.arm64?.sha512);
  for (const name of ["AGY_VERSION", "AGY_AMD64_URL", "AGY_AMD64_SHA512", "AGY_ARM64_URL", "AGY_ARM64_SHA512"]) {
    assert.equal(args[args.indexOf(`${name}=${value(name)}`) - 1], "--build-arg", `${name} is passed as a build arg`);
  }
  assert.deepEqual(agyBuildArgs({}).filter((arg: string) => arg !== "--build-arg"), ["AGY_VERSION=", "AGY_AMD64_URL=", "AGY_AMD64_SHA512=", "AGY_ARM64_URL=", "AGY_ARM64_SHA512="]);
});

test("build-image refuses a missing or malformed agy pin before it starts a build", () => {
  assert.equal(agyPinProblem(versions), "");
  assert.match(agyPinProblem({}), /no binaries\.agy pin/);
  const broken = structuredClone(versions);
  broken.binaries.agy.platforms.arm64.sha512 = "abc";
  assert.match(agyPinProblem(broken), /arm64\.sha512/);
  broken.binaries.agy.platforms.arm64.sha512 = pin.platforms.arm64?.sha512;
  broken.binaries.agy.platforms.amd64.url = "http://example.com/agy.tgz";
  assert.match(agyPinProblem(broken), /amd64\.url/);
  assert.match(agyPinProblem({ binaries: { agy: { ...pin, version: "latest" } } }), /exact x\.y\.z/);
});

test("the Containerfile verifies the pinned tarball and installs agy root-owned with its updater off", () => {
  const containerfile = readFileSync(path.join(root, "containers", "Containerfile"), "utf8");
  for (const arg of ["TARGETARCH", "AGY_VERSION", "AGY_AMD64_URL", "AGY_AMD64_SHA512", "AGY_ARM64_URL", "AGY_ARM64_SHA512"]) {
    assert.match(containerfile, new RegExp(`^ARG ${arg}$`, "m"));
  }
  assert.match(containerfile, /sha512sum -c -/);
  assert.match(containerfile, /tar xzf \/tmp\/agy\.tgz -C "\$dir" --no-same-owner antigravity/);
  assert.match(containerfile, /ln -sfn "\$dir\/antigravity" \/opt\/channelgate\/bin\/agy/);
  assert.match(containerfile, /^ENV AGY_CLI_DISABLE_AUTO_UPDATE=true$/m);
  assert.match(containerfile, /^LABEL cg\.agy\.version="\$\{AGY_VERSION\}"$/m);
  assert.doesNotMatch(containerfile, /antigravity\.google\/cli\/install\.sh/, "the official installer writes into the channel's HOME volume");
  // Installed before the image switches to the agent user, so the agent owns none of it.
  assert.ok(containerfile.indexOf("ENV AGY_CLI_DISABLE_AUTO_UPDATE=true") < containerfile.indexOf("USER agent"));
});

test("the canary's stream checker accepts a recorded good stream", () => {
  const checked = checkStream(goodStream, { expectReply: "BASELINE OK" });
  assert.deepEqual(checked.problems, []);
  assert.ok(checked.conversationId);
  assert.ok(checked.tools.includes("run_command"));
});

test("the canary's stream checker rejects a stream without a result event", () => {
  const lines = goodStream.trim().split("\n");
  const truncated = lines.filter((line) => !line.includes('"event":"result"')).join("\n");
  assert.ok(checkStream(truncated).problems.includes("the stream does not end with a result event"));

  const failed = goodStream.replace('"status":"SUCCESS"', '"status":"ERROR","error":"authentication required"');
  assert.match(checkStream(failed).problems.join("\n"), /result status "ERROR": authentication required/);
  assert.match(checkStream(goodStream, { expectReply: "something else" }).problems.join("\n"), /scripted reply/);
  assert.match(checkStream(`${lines[0]}\n{"event":"tool_result"}\n${lines.slice(1).join("\n")}`).problems.join("\n"), /unknown stream event "tool_result"/);
  assert.match(checkStream(lines.slice(1).join("\n")).problems.join("\n"), /not init/);
  assert.deepEqual(checkStream("").problems, ["the stream is empty"]);
});

test("the canary's tools diff flags a tool the policy does not know", () => {
  const { tools } = checkStream(goodStream);
  assert.deepEqual(diffTools(tools, tools), { unknown: [], gone: [] });
  const withoutOne = tools.filter((name) => name !== "swarm_v2" && name !== "run_command");
  assert.deepEqual(diffTools([...tools, "swarm_v2"], withoutOne).unknown, ["run_command", "swarm_v2"]);
  assert.deepEqual(diffTools(withoutOne, tools).gone, ["run_command"]);
  assert.deepEqual(diffLists(["a", "b"], ["b", "c"]), { added: ["a"], removed: ["c"] });
});

test("the canary parses the API-key model list and builds its sandbox from nothing", () => {
  assert.deepEqual(parseModels("Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-3.1-pro-low\tGemini 3.1 Pro (Low)\n"), ["gemini-4-neon-high", "gemini-3.1-pro-low"]);
  assert.equal(JSON.parse(API_KEY_SETTINGS).modelProvider, "gemini");
  const env = sandboxEnv({ home: "/scratch/home", stubBin: "/scratch/stub-bin", tmp: "/scratch/tmp", proxyUrl: "http://127.0.0.1:9", extra: { GEMINI_API_KEY: "fake" } });
  assert.equal(env.HOME, "/scratch/home");
  assert.equal(env.BROWSER, "/bin/false");
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.ok(env.PATH.startsWith("/scratch/stub-bin:"), "the xdg-open stub is found first");
  assert.equal(Object.keys(env).some((name) => /^(XDG_|DBUS_)/.test(name)), false);
  assert.match(scriptedSse("hi"), /^data: \{.*"text":"hi".*\}\r\n\r\n$/);
});

test("the canary resolves the pinned and the latest artifact and names upstream drift", () => {
  assert.equal(hostArch("x64"), "amd64");
  assert.equal(hostArch("arm64"), "arm64");
  assert.throws(() => hostArch("ia32"), /no Linux build/);
  assert.equal(artifactUrl(pin.version, pin.executionId, "amd64"), pin.platforms.amd64?.url);
  assert.equal(artifactUrl(pin.version, pin.executionId, "arm64"), pin.platforms.arm64?.url);
  assert.match(manifestUrl("arm64"), /\/manifests\/linux_arm64\.json$/);
  const releases = parseReleases([{ version: "9.9.9", execution_id: "111" }, { version: pin.version, execution_id: pin.executionId }, { junk: true }]);
  assert.equal(releases.length, 2);
  const amd64 = pin.platforms.amd64 as { url: string; sha512: string };
  const manifestFor = (version: string, executionId: string, sha512 = "f".repeat(128)) => ({ version, url: artifactUrl(version, executionId, "amd64"), sha512 });

  const pinned = resolveArtifact({ target: "pinned", pin, releases, manifest: manifestFor("9.9.9", "111"), arch: "amd64" });
  assert.deepEqual(pinned.problems, []);
  assert.equal(pinned.artifact?.sha512, amd64.sha512, "the pinned run checks ChannelGate's own hash");
  const latest = resolveArtifact({ target: "latest", pin, releases, manifest: manifestFor("9.9.9", "111"), arch: "amd64" });
  assert.deepEqual(latest.problems, []);
  assert.equal(latest.artifact?.version, "9.9.9");

  const republished = resolveArtifact({ target: "pinned", pin, releases, manifest: manifestFor(pin.version, pin.executionId), arch: "amd64" });
  assert.match(republished.problems.join("\n"), /republished/);
  const delisted = resolveArtifact({ target: "pinned", pin, releases: releases.slice(0, 1), manifest: manifestFor("9.9.9", "111"), arch: "amd64" });
  assert.match(delisted.problems.join("\n"), /no longer in the \/releases list/);
  const moved = resolveArtifact({ target: "latest", pin, releases, manifest: { ...manifestFor("9.9.9", "111"), url: "https://storage.googleapis.com/elsewhere/agy.tgz" }, arch: "amd64" });
  assert.match(moved.problems.join("\n"), /layout/);
});
