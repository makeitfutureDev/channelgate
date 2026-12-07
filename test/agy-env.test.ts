// The environment of an Antigravity turn (src/engines/agy-env.ts): the identity redirectors are
// stripped from what is inherited and what a channel stores, the license's identity beats the
// channel, the egress proxy and CA come last, and SSL_CERT_FILE is the daemon's trust bundle.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { AGY_IDENTITY_STRIP, buildAgyEnv, isAgyIdentityName } = await import("../src/engines/agy-env.ts");
const { EGRESS_PROXY_URL, egressEnv } = await import("../src/runtimes/container/egress-env.js");
const { CONTAINER_EGRESS_CA, CONTAINER_SOCKET_DIR } = await import("../src/runtimes/container/image-paths.js");
const { egressTrustBundlePath } = await import("../src/gateway/egress/service.js");
const { runtimeSocketDir } = await import("../src/config/paths.js");

// An isolated target behind the egress proxy, as the container backend shapes it.
const proxied = {
  backend: "container",
  runtime: { capabilities: { isolated: true }, spawn() {} },
  container: { home: "/home/agent", egress: { active: true } },
};
const SOURCE = { PATH: "/usr/bin", HOME: "/home/daemon", TMPDIR: "/var/tmp/daemon", LANG: "C.UTF-8", SLACK_BOT_TOKEN: "xoxb-never", ANTHROPIC_API_KEY: "sk-ant-raw" };

test("the strip list beats channel secrets: no Gemini key, Google project or AGY_* name from a channel reaches agy", () => {
  const channel: Record<string, string> = {
    GEMINI_API_KEY: "channel-key", GOOGLE_API_KEY: "g", GOOGLE_CLOUD_PROJECT: "their-project", GOOGLE_GEMINI_BASE_URL: "https://evil.example",
    AGY_ADC_AUTH: "true", ANTIGRAVITY_HOME: "/x", BROWSER: "firefox", DBUS_SESSION_BUS_ADDRESS: "unix:path=/x", SUPABASE_TOKEN: "kept",
  };
  const env = buildAgyEnv({ extraEnv: channel, target: proxied }, SOURCE);
  for (const name of Object.keys(env)) assert.equal(isAgyIdentityName(name) && name !== "AGY_CLI_DISABLE_AUTO_UPDATE" && name !== "BROWSER", false, `${name} survived`);
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.GOOGLE_CLOUD_PROJECT, undefined);
  assert.equal(env.AGY_ADC_AUTH, undefined);
  assert.equal(env.DBUS_SESSION_BUS_ADDRESS, undefined);
  assert.equal(env.BROWSER, "/bin/false");
  assert.equal(env.SUPABASE_TOKEN, "kept", "an ordinary channel secret still rides");
  assert.equal(env.SLACK_BOT_TOKEN, undefined, "the passthrough allowlist still decides");
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_VERTEX_BASE_URL", "GOOGLE_GENAI_USE_ENTERPRISE", "GOOGLE_CLOUD_LOCATION", "GOOGLE_CLOUD_QUOTA_PROJECT", "GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES"]) {
    assert.ok(AGY_IDENTITY_STRIP.includes(name), name);
    assert.equal(buildAgyEnv({ extraEnv: { [name]: "x" }, target: proxied }, SOURCE)[name], undefined, name);
  }
});

test("the license identity beats the channel, and the update switch beats the license", () => {
  const env = buildAgyEnv({
    extraEnv: { GEMINI_API_KEY: "channel-key", LICENSE_REGION: "channel" },
    identityEnv: { GEMINI_API_KEY: "cgph_license_placeholder", LICENSE_REGION: "license", AGY_CLI_DISABLE_AUTO_UPDATE: "false", EMPTY: "" },
    target: proxied,
  }, SOURCE);
  assert.equal(env.GEMINI_API_KEY, "cgph_license_placeholder");
  assert.equal(env.LICENSE_REGION, "license");
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.equal(env.EMPTY, undefined);
});

test("egress is last: nothing before it can route around the proxy or swap the CA", () => {
  const env = buildAgyEnv({ identityEnv: { HTTPS_PROXY: "http://elsewhere:1", SSL_CERT_FILE: "/tmp/other.pem", ALL_PROXY: "socks5://x" }, target: proxied }, { ...SOURCE, HTTPS_PROXY: "http://host-proxy:3128" });
  for (const [name, value] of Object.entries(egressEnv(proxied))) assert.equal(env[name], value, name);
  assert.equal(env.HTTPS_PROXY, EGRESS_PROXY_URL);
  assert.equal(env.ALL_PROXY, undefined);
  assert.equal(env.CG_EGRESS, "proxy");
});

test("SSL_CERT_FILE is the daemon's trust bundle (system roots + deployment CA) at its in-container path", () => {
  const env = buildAgyEnv({ target: proxied }, { ...SOURCE, SSL_CERT_FILE: "/etc/host-only.pem" });
  assert.equal(env.SSL_CERT_FILE, CONTAINER_EGRESS_CA);
  // The control-socket directory (run/) is what a container sees at CONTAINER_SOCKET_DIR, and the
  // egress service writes the bundle there (gateway/egress/service.js writeTrustBundle).
  assert.equal(path.dirname(egressTrustBundlePath()), runtimeSocketDir());
  assert.equal(CONTAINER_EGRESS_CA, path.posix.join(CONTAINER_SOCKET_DIR, path.basename(egressTrustBundlePath())));
});

test("the image's layout, the persistent dotfiles, and the daemon's Anthropic key never raw behind the proxy", () => {
  const env = buildAgyEnv({ target: proxied }, SOURCE);
  assert.equal(env.HOME, "/home/agent");
  assert.equal(env.TMPDIR, "/tmp");
  assert.equal(env.GIT_CONFIG_GLOBAL, "/home/agent/.gitconfig");
  assert.equal(env.NPM_CONFIG_USERCONFIG, "/home/agent/.npmrc");
  assert.notEqual(env.ANTHROPIC_API_KEY, "sk-ant-raw");
  // Without the proxy (no egress) nothing of the egress group is set.
  const open = buildAgyEnv({ target: { ...proxied, container: { home: "/home/agent", egress: null } } }, SOURCE);
  assert.equal(open.CG_EGRESS, undefined);
  assert.equal(open.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
});
