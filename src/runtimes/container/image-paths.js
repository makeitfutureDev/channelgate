// The IMAGE's own facts, in one place. containers/Containerfile bakes these paths in, the backend
// puts them on every RuntimeTarget, and the engine runners read them from the target rather than
// hard-coding a second copy — so the image stays the single source of truth and a path can only
// ever be changed here plus in the Containerfile that mirrors it.

// The image spec version this checkout expects. `containers/versions.json` carries the same value
// (it is what `npm run build:image` tags and bakes into the `cg.image.version` label), and a test
// pins the two together. The daemon COMPARES it at boot: an image built from an older spec still
// runs, but the operator is told to rebuild rather than left wondering why a channel is missing
// this build's toolchain.
export const IMAGE_SPEC_VERSION = "1.7.0";

export const CONTAINER_HOME = "/home/agent";
// One deployment-owned outbound identity; the channel's remaining ~/.ssh stays private.
export const CONTAINER_AGENT_SSH_DIR = `${CONTAINER_HOME}/.ssh/channelgate`;
// Where a channel's OWN installs land, in precedence order, ahead of the image's root-owned
// toolchain: npm -g (NPM_CONFIG_PREFIX), then pip --user / pipx / uv / curl installers
// (~/.local/bin), then anything the agent drops in ~/bin, then the language-runtime bin dirs
// (cargo/bun/deno/go) that only exist once the agent installs that runtime. Every one of them is
// inside the per-channel HOME volume, which is exactly why an installed CLI stays installed.
export const CONTAINER_PATH = "/home/agent/.npm-global/bin:/home/agent/.local/bin:/home/agent/bin:/opt/channelgate/bin:/usr/local/bin:/usr/bin:/bin:/home/agent/.cargo/bin:/home/agent/.bun/bin:/home/agent/.deno/bin:/home/agent/go/bin";
export const CONTAINER_LOCAL_BIN = "/home/agent/.local/bin";
export const CONTAINER_USER_BIN = "/home/agent/bin";
export const CONTAINER_TMPDIR = "/tmp";
export const CONTAINER_CLAUDE_CONFIG_DIR = "/home/agent/.claude";
export const CONTAINER_CODEX_HOME = "/home/agent/.codex";
export const CONTAINER_CODEX_AUTH_FILE = "/home/agent/.codex/auth.json";
export const CONTAINER_NPM_PREFIX = "/home/agent/.npm-global";
export const CONTAINER_BUNDLE_ROOT = "/opt/channelgate";
// Browser automation lives under /opt, root-owned and shared by every channel, rather than in the
// per-channel HOME volume — one copy instead of ~400 MB each, and a channel cannot swap the
// browser it is driven by. CONTAINER_CHROMIUM is a STABLE symlink the build points at whatever
// executable the pinned Playwright resolved: the chromium revision changes with the Playwright
// version, so nothing outside the Containerfile may name a revision.
export const CONTAINER_BROWSERS_DIR = "/opt/channelgate/browsers";
export const CONTAINER_CHROMIUM = "/opt/channelgate/browsers/bin/chromium";
export const CONTAINER_BIN_DIR = "/opt/channelgate/bin";
// The image's own Node (the base image installs it here, root-owned). A hook the engine starts
// through a shell names it ABSOLUTELY: CONTAINER_PATH puts the channel's writable bin dirs first,
// so a bare `node` could be a program the channel put there itself.
export const CONTAINER_NODE = "/usr/local/bin/node";
// Google's Antigravity CLI (spec 1.7.0): the pinned binary lives root-owned under
// CONTAINER_AGY_DIR/<version>/, and CONTAINER_AGY links to it. Always exec this ABSOLUTE path:
// CONTAINER_PATH puts ~/.local/bin (the per-channel volume, where agy's own installer writes) ahead
// of /opt/channelgate/bin, so a bare `agy` could be a binary the channel put there itself.
export const CONTAINER_AGY_DIR = "/opt/channelgate/agy";
export const CONTAINER_AGY = "/opt/channelgate/bin/agy";
// The launcher every Antigravity run goes through (containers/bin/cg-agy): `cg-agy <run-home> --
// <agy argv>` starts CONTAINER_AGY with HOME set to the run's PRIVATE home (gateway/agy-run-home.ts)
// that links the channel HOME's entries back in, except the CLI's own configuration.
export const CONTAINER_AGY_LAUNCHER = "/opt/channelgate/bin/cg-agy";
// VS Code servers shared by every channel (spec 1.5.0): <dir>/<commit>/{server,cli/code}, root-owned,
// linked into ~/.vscode-server by cg-init so the per-channel volume holds links, not ~650 MB copies.
export const CONTAINER_VSCODE_SERVER_DIR = "/opt/channelgate/vscode-server";
export const CONTAINER_SOCKET_DIR = "/run/channelgate";
export const CONTAINER_SOCKET_FILE = "/run/channelgate/mcp.sock";
// The channel's OWN egress socket directory (read-only bind of the daemon's per-channel dir; the
// path is the channel identity) and the CA trust bundle every TLS client in the container is
// pointed at. Both sit inside the read-only control-socket mount: the daemon keeps an empty
// `egress/` mountpoint and the bundle itself in its run dir, so neither nested mount needs a
// directory created on a read-only filesystem.
export const CONTAINER_EGRESS_DIR = "/run/channelgate/egress";
export const CONTAINER_EGRESS_SOCKET = "/run/channelgate/egress/egress.sock";
export const CONTAINER_EGRESS_CA = "/run/channelgate/egress-ca.pem";
// The in-container forwarder (src/mcp/egress-forwarder.js, staged verbatim by build-image.mjs):
// cg-init starts it when CG_EGRESS=proxy, listening on 127.0.0.1:3128.
export const CONTAINER_EGRESS_FORWARDER = "/opt/channelgate/bin/cg-egress.mjs";
export const CONTAINER_EGRESS_PORT = 3128;
// The SSH ProxyCommand helper (src/mcp/egress-connect.js, staged as bin/cg-egress-connect.mjs behind
// the containers/bin/cg-egress-connect shim): outbound SSH from a session under `--network none`.
// Same unreleased spec 1.6.0 as the forwarder — no separate bump.
export const CONTAINER_EGRESS_CONNECT = "/opt/channelgate/bin/cg-egress-connect";

// Where the engine finds each daemon-side helper INSIDE the image. The host backend answers the
// same question with this checkout's script paths; no caller composes a path itself.
//
// These are `node <script>` rather than bare executables ON PURPOSE: Codex reaches the gateway MCP
// through `secret-env-bridge`, which re-execs `process.execPath <script>`, so a shell shim would
// fail there. The human-facing /opt/channelgate/bin/cg-mcp-bridge shim still exists for a person
// who exec'd into a container by hand.
//
// Spec 1.6.0: the bridge and secret-env-bridge carry the `remote-mcp` socket service (the daemon
// relays Composio and the Make connection, so a container holds no remote MCP credential); the broker
// forwards CG_MCP_SERVICE / CG_MCP_SOCKET. An older image's broker would drop the service
// selection, which is why this is a contract bump and not only a toolchain change. The same spec
// also ships the egress forwarder (bin/cg-egress.mjs) that cg-init starts under CG_EGRESS=proxy:
// an older image has no forwarder, so its engines would find nothing on 127.0.0.1:3128.
export const CONTAINER_MCP_BRIDGE = "/opt/channelgate/bin/cg-mcp-bridge.mjs";
export const IMAGE_HELPERS = Object.freeze({
  "gateway-mcp": Object.freeze({ command: "node", args: Object.freeze([CONTAINER_MCP_BRIDGE]) }),
  "secret-env-bridge": Object.freeze({ command: "node", args: Object.freeze(["/opt/channelgate/mcp/secret-env-bridge.js"]) }),
  // Composio SDK mode is a SECOND service on the same daemon socket, not a separate process — so
  // the helper resolves to the same bridge, and src/mcp/composio-sdk-bridge.js (whose import
  // closure drags in settings.js and the database layer) never ships in the image at all.
  "composio-sdk-bridge": Object.freeze({ command: "node", args: Object.freeze([CONTAINER_MCP_BRIDGE]) }),
  "stop-subagents-hook": Object.freeze({ command: "node", args: Object.freeze(["/opt/channelgate/gateway/hooks/stop-subagents.mjs"]) }),
  // A POSIX shell launcher, not a node script: no MCP bridge ever re-execs it, the Antigravity
  // runner spawns it itself (`cg-agy <run-home> -- <agy argv>`).
  "agy-launcher": Object.freeze({ command: CONTAINER_AGY_LAUNCHER, args: Object.freeze([]) }),
  // Antigravity's PreToolUse hook (src/gateway/hooks/agy-pretool.ts, staged by its import closure):
  // agy runs it through `sh -c`, so both the runtime and the script are absolute paths. It asks the
  // daemon over the control socket and decides nothing itself. Covered by the bundle digest; no
  // spec bump (it ships with spec 1.7.0, which also brought the CLI).
  "agy-pretool-hook": Object.freeze({ command: CONTAINER_NODE, args: Object.freeze(["/opt/channelgate/gateway/hooks/agy-pretool.ts"]) }),
});

// The paths a runner reads off `target.container` when it needs to compose an in-container path.
export function containerImagePaths() {
  return {
    home: CONTAINER_HOME,
    path: CONTAINER_PATH,
    tmpDir: CONTAINER_TMPDIR,
    claudeConfigDir: CONTAINER_CLAUDE_CONFIG_DIR,
    codexHome: CONTAINER_CODEX_HOME,
    codexChannelHome: `${CONTAINER_HOME}/.codex-channel`,
    codexEuHome: `${CONTAINER_HOME}/.codex-eu`,
    claudeBedrockConfigDir: `${CONTAINER_HOME}/.claude-bedrock`,
    npmPrefix: CONTAINER_NPM_PREFIX,
    bundleRoot: CONTAINER_BUNDLE_ROOT,
    socketDir: CONTAINER_SOCKET_DIR,
  };
}
