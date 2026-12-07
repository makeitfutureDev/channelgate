// The environment of an `agy -p` turn. Everything the CLI starts — its MCP servers, its hooks and
// every shell command — inherits this environment whole, so it is built as carefully as the CLI's
// own, in a fixed order where each later group wins:
//
//   1. the daemon's PASSTHROUGH allowlist (child-env.js)
//   2. the channel's own secrets, re-filtered (channel-env.js safeSpawnEnv)
//   3. the identity redirectors STRIPPED from 1 and 2 (AGY_IDENTITY_STRIP): a Gemini or Google key,
//      a base URL or a Cloud project from a channel must never decide which account or which server
//      a turn uses, and a browser opener or a desktop bus must never start a sign-in
//   4. the gateway's own locations: the persistent dotfiles (tools that rewrite a top-level dotfile
//      by rename then write the channel's HOME volume, not the per-run HOME the launcher sets),
//      BROWSER=/bin/false, the browser namespace
//   5. the license identity (gateway-owned; a placeholder in a proxy container)
//   6. AGY_CLI_DISABLE_AUTO_UPDATE=true (the image's binary is pinned and root-owned)
//   7. the egress proxy and CA environment, last (runtimes/container/egress-env.js)
//
// TLS: the CLI trusts only SSL_CERT_FILE / SSL_CERT_DIR, and SSL_CERT_FILE REPLACES the system roots.
// The egress env points SSL_CERT_FILE at the daemon's trust bundle (run/egress-ca.pem, the system
// roots plus the deployment CA, written by gateway/egress/service.js), so both public servers and
// the proxy's TLS termination verify. A test pins that path.
import { buildChildEnv } from "./child-env.js";
import { safeSpawnEnv } from "../config/channel-env.js";
import { browserSpawnEnv } from "../gateway/browser-env.js";
import { applyEgressEnv } from "../runtimes/container/egress-env.js";
import { applyEngineKeyRelay } from "../runtimes/container/engine-key-env.ts";
import { containerPaths, dropHostLocationEnv, isIsolatedTarget } from "./runtime-target.js";

type Env = Record<string, string>;

/** Whole families no channel and no inherited value may carry into an Antigravity turn. */
export const AGY_IDENTITY_STRIP_PREFIXES: readonly string[] = Object.freeze(["AGY_", "ANTIGRAVITY_"]);

/** Exact names stripped from the inherited and channel environment (step 3). */
export const AGY_IDENTITY_STRIP: readonly string[] = Object.freeze([
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GEMINI_BASE_URL", "GOOGLE_VERTEX_BASE_URL", "GOOGLE_GENAI_USE_ENTERPRISE",
  "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES", "BROWSER", "DBUS_SESSION_BUS_ADDRESS",
]);

/** Is this name one of the stripped identity redirectors? */
export function isAgyIdentityName(name: string): boolean {
  return AGY_IDENTITY_STRIP.includes(name) || AGY_IDENTITY_STRIP_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export type AgyEnvInput = {
  /** The channel's own secrets (resolved values; re-filtered here). */
  extraEnv?: Record<string, unknown> | null;
  browserNamespace?: string;
  /** Where the turn runs (src/runtimes/); an isolated target gets the image's layout. */
  target?: unknown;
  /** The license's identity variables (gateway-owned; e.g. `GEMINI_API_KEY` as a placeholder). */
  identityEnv?: Record<string, unknown> | null;
};

export function buildAgyEnv({ extraEnv = {}, browserNamespace = "", target = null, identityEnv = null }: AgyEnvInput = {}, source: NodeJS.ProcessEnv = process.env): Env {
  const isolated = isIsolatedTarget(target);
  // 1 + 2: the allowlist, then the channel's secrets over it.
  let env = buildChildEnv(safeSpawnEnv(extraEnv || {}), source) as unknown as Env;
  if (isolated) env = dropHostLocationEnv(env) as unknown as Env;
  // 3: nothing inherited or stored by the channel names the account or the server.
  for (const name of Object.keys(env)) if (isAgyIdentityName(name)) delete env[name];
  // 4: the gateway's own locations. An isolated runtime has the image's layout, not the host's.
  const image = isolated ? containerPaths(target) : null;
  const home = image ? image.home : String(env.HOME || source.HOME || "");
  if (image) Object.assign(env, { HOME: String(image.home), TMPDIR: String(image.tmpDir), PATH: String(image.path) });
  if (home) {
    env.GIT_CONFIG_GLOBAL = `${home}/.gitconfig`;
    env.NPM_CONFIG_USERCONFIG = `${home}/.npmrc`;
  }
  env.BROWSER = "/bin/false";
  Object.assign(env, browserSpawnEnv(browserNamespace, { target: target as null }));
  // 5: the license identity, gateway-owned: it beats anything a channel could have set.
  for (const [name, value] of Object.entries(identityEnv || {})) {
    if (value === undefined || value === null || value === "") continue;
    env[name] = String(value);
  }
  // The daemon's own Anthropic key rides the passthrough list into every engine's environment;
  // where the proxy is the container's only way out it becomes the channel's relay placeholder, as
  // it does for the other two harnesses (engine-key-env.ts).
  env = applyEngineKeyRelay(env, target);
  // 6: the pinned binary never updates itself.
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  // 7: the proxy and the CA bundle, last.
  return applyEgressEnv(env, target);
}
