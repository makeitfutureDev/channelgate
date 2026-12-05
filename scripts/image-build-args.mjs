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
    "--build-arg", `IMAGE_SPEC_VERSION=${specVersion}`,
    "--build-arg", `IMAGE_BUILD_DIGEST=${desired.digest}`,
    "--build-arg", `IMAGE_BUNDLE_DIGEST=${desired.bundleDigest}`,
    "--build-arg", `IMAGE_TOOLCHAIN=${JSON.stringify(npmPins)}`,
  ];
  if (noCache) args.push("--no-cache");
  return args;
}
