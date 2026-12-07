// The `build` argument list scripts/build-image.mjs hands the container CLI. Kept in its own module
// with no side effects, so tests can import it without running a build: build-image.mjs itself
// runs main() on import, unconditionally, whatever path (symlinked or not) it was started through.
import path from "node:path";

// The base image (`node:24-bookworm-slim`) is pulled again when the registry has a newer one, so a
// rebuild picks up Node and Debian security releases instead of reusing the copy pulled at first
// install. Podman's `newer` falls back to the local copy when the registry cannot be reached
// ("Pull errors are suppressed if a local image was found", podman-build(1)); Docker has no such
// policy, so its `--pull` needs the registry. A refreshed base alone never makes the daemon ask for
// a rebuild (needsImageBuild compares spec version and digests): after a Node security release,
// run `npm run build:image -- --no-cache`.
export function pullPolicyArgs(bin) {
  return path.basename(String(bin)) === "docker" ? ["--pull"] : ["--pull=newer"];
}

// The pinned Antigravity CLI (`binaries.agy` in containers/versions.json) as build args: the version
// plus, per Debian architecture, the release tarball and ChannelGate's own sha512 of it. The
// Containerfile picks the pair for its TARGETARCH and fails the build on a hash mismatch.
export function agyBuildArgs(versions) {
  const agy = versions.binaries?.agy || {};
  const platform = (arch) => agy.platforms?.[arch] || {};
  return [
    "--build-arg", `AGY_VERSION=${agy.version || ""}`,
    "--build-arg", `AGY_AMD64_URL=${platform("amd64").url || ""}`,
    "--build-arg", `AGY_AMD64_SHA512=${platform("amd64").sha512 || ""}`,
    "--build-arg", `AGY_ARM64_URL=${platform("arm64").url || ""}`,
    "--build-arg", `AGY_ARM64_SHA512=${platform("arm64").sha512 || ""}`,
  ];
}

// Why the agy pin cannot be built, or "" when it can: an exact version and, for both architectures,
// an https storage.googleapis.com tarball and a 128-hex sha512. build-image.mjs refuses early with
// this reason rather than leaving it to a failed checksum deep in the build.
export function agyPinProblem(versions) {
  const agy = versions.binaries?.agy;
  if (!agy) return "containers/versions.json has no binaries.agy pin";
  if (!/^\d+\.\d+\.\d+$/.test(String(agy.version || ""))) return `binaries.agy.version must be an exact x.y.z version, got "${agy.version}"`;
  for (const arch of ["amd64", "arm64"]) {
    const entry = agy.platforms?.[arch] || {};
    if (!/^https:\/\/storage\.googleapis\.com\//.test(String(entry.url || ""))) return `binaries.agy.platforms.${arch}.url must be an https://storage.googleapis.com/ release tarball`;
    if (!/^[0-9a-f]{128}$/.test(String(entry.sha512 || ""))) return `binaries.agy.platforms.${arch}.sha512 must be the tarball's 128-hex sha512`;
  }
  return "";
}

// The `build` argument list, without the context directory.
export function imageBuildArgs({ bin, containerfile, tag, specVersion, uid, gid, versions, desired, noCache = false }) {
  const npmPins = versions.npm || {};
  const args = [
    "build",
    ...pullPolicyArgs(bin),
    "-f", containerfile,
    "-t", `${tag}:${specVersion}`,
    "-t", `${tag}:latest`,
    "--build-arg", `UID=${uid}`,
    "--build-arg", `GID=${gid}`,
    "--build-arg", `CLAUDE_VERSION=${npmPins["@anthropic-ai/claude-code"]}`,
    "--build-arg", `CODEX_VERSION=${npmPins["@openai/codex"]}`,
    "--build-arg", `MCP_REMOTE_VERSION=${npmPins["mcp-remote"]}`,
    "--build-arg", `MAKE_CLI_VERSION=${npmPins["@makehq/cli"]}`,
    "--build-arg", `VERCEL_VERSION=${npmPins.vercel}`,
    "--build-arg", `SUPABASE_VERSION=${npmPins.supabase}`,
    "--build-arg", `PLAYWRIGHT_VERSION=${npmPins.playwright}`,
    "--build-arg", `AGENT_BROWSER_VERSION=${npmPins["agent-browser"]}`,
    // commit:serverSha256:cliSha256 per shared VS Code server; the Containerfile verifies each download.
    "--build-arg", `VSCODE_SERVERS=${(versions.vscodeServers || []).map((v) => `${v.commit}:${v.serverSha256}:${v.cliSha256}`).join(" ")}`,
    "--build-arg", `OPENCV_VERSION=${versions.python?.["opencv-python-headless"]}`,
    "--build-arg", `FASTER_WHISPER_VERSION=${versions.python?.["faster-whisper"]}`,
    "--build-arg", `PERPLEXITY_VERSION=${versions.python?.["perplexity-web-mcp-cli"]}`,
    "--build-arg", `WHISPER_MODEL=${versions.whisperModel}`,
    ...agyBuildArgs(versions),
    "--build-arg", `IMAGE_SPEC_VERSION=${specVersion}`,
    "--build-arg", `IMAGE_BUILD_DIGEST=${desired.digest}`,
    "--build-arg", `IMAGE_BUNDLE_DIGEST=${desired.bundleDigest}`,
    "--build-arg", `IMAGE_TOOLCHAIN=${JSON.stringify(npmPins)}`,
  ];
  if (noCache) args.push("--no-cache");
  return args;
}
