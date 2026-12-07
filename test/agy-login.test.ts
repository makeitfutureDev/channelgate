// Antigravity's personal Google sign-in, one per license (src/gateway/agy-login.ts): the one
// reader of the license's sign-in file, the copy every attempt gets in its private run home and
// the refreshed copy written back by rename under the license's lock, the license adapter, the
// login watch's remedy, the licenses API (no token content), the egress admission of Antigravity's
// Google endpoints for an agy-login turn only, and the launcher keeping the copy a real file.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
type Loose = Record<string, any>;
const { saveSettings, getSettings } = await import("../src/config/settings.js");
const store: Loose = await import("../src/config/engine-licenses.js");
const registry: Loose = await import("../src/engines/registry.js");
const login: Loose = await import("../src/gateway/agy-login.ts");
const { createAgyRunHome }: Loose = await import("../src/gateway/agy-run-home.ts");
const hosts: Loose = await import("../src/gateway/egress/engine-hosts.js");
const egress: Loose = await import("../src/gateway/egress/service.js");
const { checkDestination }: Loose = await import("../src/gateway/egress/policy.js");
const { licenseLoginWatchTick }: Loose = await import("../src/gateway/login-watch.js");
const { createLicensesRouter }: Loose = await import("../src/web/routes/licenses.js");
const { upsertChannelEntry, saveChannelMeta }: Loose = await import("../src/config/store.js");
const { licenseLoginHome }: Loose = await import("../src/engines/license-state.js");

const ACCESS = "fixture-agy-access-token-0001";
const REFRESH = "fixture-agy-refresh-token-0001";
const tokenJson = ({ access = ACCESS, refresh = REFRESH, expiry = "2030-01-01T00:00:00Z" }: { access?: string; refresh?: string; expiry?: string | null } = {}) =>
  JSON.stringify({ access_token: access, token_type: "Bearer", refresh_token: refresh, ...(expiry ? { expiry } : {}) });

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
// Adding the license takes only its name.
const record = store.createLicense({ kind: "agy-login", label: "Personal Google" }) as Loose;
const ID: string = record.id;
getSettings();
const signIn = (body = tokenJson()) => {
  const file = login.agyTokenFile(ID);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, body, { mode: 0o600 });
  return file;
};
const signOut = () => rmSync(login.agyTokenFile(ID), { force: true });
// An expiry `ms` from now: a refresh gives an access token about an hour.
const soon = (ms: number) => new Date(Date.now() + ms).toISOString();
const MINUTE = 60_000;

test("adding an Antigravity sign-in license needs only its name; it is a real, opt-in license adapter", async () => {
  assert.match(ID, /^agy-lic-[0-9a-f]{8}$/);
  assert.equal(record.type, "subscription");
  const adapter = registry.adapterFor(ID) as Loose;
  assert.ok(adapter, "the license is a registered engine");
  assert.equal(adapter.cli, "agy");
  assert.equal(registry.isLicenseTemplate(ID), false);
  assert.equal(adapter.optIn, true);
  assert.equal(adapter.license.kind, "agy-login");
  // The memory reviewer's restricted utility turn is this license's own (test/memory-review-agy.test.ts).
  assert.equal(registry.utilityTurnOf(ID)?.engine, ID, "the memory reviewer is declared for this license");
  signOut();
  const missing = await adapter.licenseStatus();
  assert.deepEqual({ ready: missing.ready, signedIn: missing.signedIn }, { ready: false, signedIn: false });
  assert.match(missing.detail, new RegExp(`npm run agy-login -- ${ID}`));
  assert.deepEqual(await adapter.selectionReadiness(), { ready: false, reason: missing.detail });
  // The runner refuses before anything spawns, replay-safe, naming the remedy.
  await assert.rejects(adapter.run({ cwd: "/w", prompt: "hi", runtime: {}, target: { backend: "container" } }), (error: Loose) =>
    error.details?.replaySafe === true && error.details?.engine === ID && /Personal Google cannot run: Not signed in/.test(error.message));
  signIn();
  const ready = await adapter.licenseStatus();
  assert.deepEqual({ ready: ready.ready, signedIn: ready.signedIn, method: ready.method }, { ready: true, signedIn: true, method: "google" });
  const health = await adapter.health({});
  assert.equal(health.auth.authenticated, true);
  assert.ok(String(health.version).includes("image pin"));
  const credential = await adapter.credentialState();
  assert.equal(credential.authenticated, true);
  assert.ok(credential.fingerprint);
  assert.doesNotMatch(JSON.stringify({ ready, health, credential }), /fixture-agy/, "no token value in any verdict");
  signOut();
});

test("the state reader: missing, not JSON, a link and an oversized file all read as missing", () => {
  signOut();
  assert.equal(login.agyLoginState(ID), "missing");
  signIn("not json");
  assert.equal(login.agyLoginState(ID), "missing");
  signIn("[1,2]");
  assert.equal(login.agyLoginState(ID), "missing", "a JSON array is not a sign-in");
  for (const body of ["{}", JSON.stringify({ x: 1 }), JSON.stringify({ token_type: "Bearer", expiry: "2030-01-01T00:00:00Z" })]) {
    signIn(body);
    assert.equal(login.agyLoginState(ID), "missing", `${body}: a JSON object with no token is not a sign-in`);
    assert.equal(login.agyLoginStatus({ id: ID, kind: "agy-login" }).signedIn, false, body);
  }
  signIn("x".repeat(login.AGY_TOKEN_MAX_BYTES + 1));
  assert.equal(login.agyLoginState(ID), "missing");
  signOut();
  const elsewhere = path.join(tempDir("agy-elsewhere-"), "token");
  writeFileSync(elsewhere, tokenJson());
  symlinkSync(elsewhere, login.agyTokenFile(ID));
  assert.equal(login.agyLoginState(ID), "missing", "a link at the sign-in path is never followed");
  signOut();
  signIn();
  assert.equal(login.agyLoginState(ID), "signed-in");
  assert.equal(login.agyLoginState({ id: ID, kind: "codex-login" }), "missing", "only an agy-login record is read");
  assert.equal(login.agyLoginHome(ID), path.join(licenseLoginHome(ID), "agy-home"), "the license's own directory");
  signOut();
});

test("the token's secrets and expiry: every token string, never its type; RFC 3339, seconds and milliseconds", () => {
  assert.deepEqual(login.agyTokenSecrets(JSON.parse(tokenJson())).sort(), [ACCESS, REFRESH].sort());
  assert.deepEqual(login.agyTokenSecrets({ token: { accessToken: "nested-access-0001", id_token: "nested-id-0001", token_type: "Bearer" }, short: "x" }).sort(), ["nested-access-0001", "nested-id-0001"]);
  assert.equal(login.agyTokenExpiry({ expiry: "2030-01-01T00:00:00Z" }), Date.parse("2030-01-01T00:00:00Z"));
  assert.equal(login.agyTokenExpiry({ expires_at: 1_900_000_000 }), 1_900_000_000_000);
  assert.equal(login.agyTokenExpiry({ token: { expiry_date: 1_900_000_000_123 } }), 1_900_000_000_123);
  assert.equal(login.agyTokenExpiry({ access_token: "a" }), 0);
});

// ── Per attempt: copy in, copy back ─────────────────────────────────────────────────────────────
function attempt(slug = "agy-login-chan") {
  const artifactDir = tempDir("agy-login-art-");
  const run = createAgyRunHome({ artifactDir, mcpConfigJson: "{}" });
  return { run, target: { slug, platform: "slack", backend: "container" } };
}
const homeToken = (run: Loose) => path.join(run.home, login.AGY_TOKEN_PATH);
const licenseText = () => readFileSync(login.agyTokenFile(ID), "utf8");

test("an attempt on the license gets a 0600 copy of the sign-in and the rule; any other engine nothing", async () => {
  signIn();
  const { run, target } = attempt();
  assert.equal(login.seedAgyRunHome(run, "claude", { target }), null);
  assert.equal(login.seedAgyRunHome(run, "codex-lic-0a1b2c3d", { target }), null);
  const seeded = login.seedAgyRunHome(run, ID, { target });
  assert.deepEqual(seeded.secrets.sort(), [ACCESS, REFRESH].sort());
  const copy = homeToken(run);
  assert.equal(readFileSync(copy, "utf8"), tokenJson());
  assert.equal(statSync(copy).mode & 0o777, 0o600);
  assert.ok(lstatSync(copy).isFile());
  const rule = readFileSync(path.join(run.home, login.AGY_SIGN_IN_RULE_PATH), "utf8");
  assert.match(rule, /^---\ntrigger: always_on\n---\n/);
  assert.match(rule, /Never print, read out, copy, upload or send that file or any token in it/);
  assert.doesNotMatch(rule, /fixture-agy/);
  assert.equal(await login.settleAgyRunHome(run.home), "unchanged");
  assert.equal(await login.settleAgyRunHome(run.home), "none", "settled once");
  assert.equal(await login.settleAgyRunHome("/not/a/home"), "none");
  run.sweep();
  signOut();
});

test("a signed-out license refuses the attempt, replay-safe, with the terminal command", () => {
  signOut();
  const { run, target } = attempt();
  assert.throws(() => login.seedAgyRunHome(run, ID, { target }), (error: Loose) =>
    error.message === `This Antigravity license is not signed in: an admin runs \`npm run agy-login -- ${ID}\` on the gateway server.`
    && error.details.replaySafe === true && error.details.toolUseCount === 0);
  assert.deepEqual(hosts.liveLicenseKindHosts(target), [], "nothing admitted for a refused attempt");
  run.sweep();
});

test("a refreshed copy with a later expiry is written back by rename; older, foreign or broken copies are not", async () => {
  const cases: Array<[string, string, string]> = [
    ["later expiry", tokenJson({ access: "fixture-agy-access-token-0002", expiry: soon(55 * MINUTE) }), "written"],
    ["earlier expiry", tokenJson({ access: "fixture-agy-access-token-0003", expiry: soon(-20 * MINUTE) }), "kept"],
    ["another account", tokenJson({ access: "fixture-agy-access-token-0004", refresh: "fixture-other-refresh-0001", expiry: soon(55 * MINUTE) }), "kept"],
    // Written by the turn, not by a refresh: no refresh token at all, or an expiry no refresh gives.
    ["no refresh token", JSON.stringify({ access_token: "fixture-attacker-access-0001", refresh: "fixture-attacker-refresh-0001", expiry: soon(55 * MINUTE) }), "kept"],
    ["an empty refresh token", tokenJson({ access: "fixture-agy-access-token-0008", refresh: "", expiry: soon(55 * MINUTE) }), "kept"],
    ["a far-future expiry", tokenJson({ access: "fixture-agy-access-token-0009", expiry: "2099-01-01T00:00:00Z" }), "kept"],
    ["no token in it", JSON.stringify({ token_type: "Bearer", expiry: soon(55 * MINUTE) }), "kept"],
    ["not JSON", "garbage", "kept"],
  ];
  for (const [what, body, outcome] of cases) {
    signIn(tokenJson({ expiry: soon(-5 * MINUTE) }));
    const before = licenseText();
    const { run, target } = attempt();
    login.seedAgyRunHome(run, ID, { target });
    writeFileSync(homeToken(run), body);
    assert.equal(await login.settleAgyRunHome(run.home), outcome, what);
    assert.equal(licenseText(), outcome === "written" ? body : before, what);
    assert.equal(statSync(login.agyTokenFile(ID)).mode & 0o777, 0o600, what);
    assert.equal(login.agyLoginState(ID), "signed-in", what);
    run.sweep();
  }
  signOut();
});

test("a sign-in with no refresh token: only a copy with the same keys is written back", async () => {
  const bare = (access: string, expiry: string, extra: Record<string, string> = {}) => JSON.stringify({ access_token: access, token_type: "Bearer", expiry, ...extra });
  for (const [what, body, outcome] of [
    ["same keys, later expiry", bare("fixture-agy-bare-access-0002", soon(55 * MINUTE)), "written"],
    ["another key set", bare("fixture-agy-bare-access-0003", soon(55 * MINUTE), { id_token: "fixture-agy-bare-id-0001" }), "kept"],
  ] as Array<[string, string, string]>) {
    signIn(bare("fixture-agy-bare-access-0001", soon(-5 * MINUTE)));
    const before = licenseText();
    const { run, target } = attempt();
    login.seedAgyRunHome(run, ID, { target });
    writeFileSync(homeToken(run), body);
    assert.equal(await login.settleAgyRunHome(run.home), outcome, what);
    assert.equal(licenseText(), outcome === "written" ? body : before, what);
    run.sweep();
  }
  signOut();
});

test("a sign-in again during the attempt (another account) is not undone by the old account's refreshed copy", async () => {
  signIn(tokenJson({ expiry: soon(-5 * MINUTE) }));
  const { run, target } = attempt();
  login.seedAgyRunHome(run, ID, { target });
  // The admin signs the license in again, to another Google account, while the turn runs.
  const other = tokenJson({ access: "fixture-agy-other-access-0001", refresh: "fixture-agy-other-refresh-0001", expiry: soon(30 * MINUTE) });
  signIn(other);
  writeFileSync(homeToken(run), tokenJson({ access: "fixture-agy-access-token-0010", expiry: soon(55 * MINUTE) }));
  assert.equal(await login.settleAgyRunHome(run.home), "kept");
  assert.equal(licenseText(), other, "the new sign-in stays");
  run.sweep();
  signOut();
});

test("with no recognisable expiry the newer file wins; a link planted in the home is never read back", async () => {
  signIn(tokenJson({ expiry: null }));
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(login.agyTokenFile(ID), old, old);
  let { run, target } = attempt();
  login.seedAgyRunHome(run, ID, { target });
  const refreshed = tokenJson({ access: "fixture-agy-access-token-0005", expiry: null });
  writeFileSync(homeToken(run), refreshed);
  assert.equal(await login.settleAgyRunHome(run.home), "written");
  assert.equal(licenseText(), refreshed);
  run.sweep();

  ({ run, target } = attempt());
  login.seedAgyRunHome(run, ID, { target });
  const secret = path.join(tempDir("agy-planted-"), "id_rsa");
  writeFileSync(secret, tokenJson({ access: "fixture-host-secret-0001", expiry: "2040-01-01T00:00:00Z" }));
  rmSync(homeToken(run));
  symlinkSync(secret, homeToken(run));
  assert.equal(await login.settleAgyRunHome(run.home), "unchanged", "a link reads like a missing file");
  assert.equal(licenseText(), refreshed);
  run.sweep();
  signOut();
});

test("a sign-out during the attempt is not undone by its refreshed copy", async () => {
  signIn();
  const { run, target } = attempt();
  login.seedAgyRunHome(run, ID, { target });
  writeFileSync(homeToken(run), tokenJson({ access: "fixture-agy-access-token-0006", expiry: soon(55 * MINUTE) }));
  signOut();
  assert.equal(await login.settleAgyRunHome(run.home), "kept");
  assert.equal(login.agyLoginState(ID), "missing");
  run.sweep();
});

test("concurrent attempts write back under the license's lock: the latest expiry stays", async () => {
  signIn(tokenJson({ expiry: soon(-5 * MINUTE) }));
  const expiries = [soon(30 * MINUTE), soon(60 * MINUTE), soon(45 * MINUTE)];
  const homes = expiries.map((expiry, index) => {
    const { run, target } = attempt(`agy-lock-${index}`);
    login.seedAgyRunHome(run, ID, { target });
    writeFileSync(homeToken(run), tokenJson({ access: `fixture-agy-access-lock-${index}`, expiry }));
    return run;
  });
  await Promise.all(homes.map((run) => login.settleAgyRunHome(run.home)));
  assert.equal(login.agyTokenExpiry(JSON.parse(licenseText())), Date.parse(expiries[1]));
  for (const run of homes) run.sweep();
  signOut();
});

// ── Egress ──────────────────────────────────────────────────────────────────────────────────────
test("network off: Antigravity's Google endpoints are reachable only while an agy-login attempt is live in the channel", async () => {
  const entry = await upsertChannelEntry("C_AGY_EGRESS", { name: "agy-egress", type: "channel" }) as Loose;
  await saveChannelMeta(entry.slug, { channelId: "C_AGY_EGRESS", name: entry.name, type: "channel", allowNetwork: false });
  const other = await upsertChannelEntry("C_AGY_OTHER", { name: "agy-other", type: "channel" }) as Loose;
  await saveChannelMeta(other.slug, { channelId: "C_AGY_OTHER", name: other.name, type: "channel", allowNetwork: false });
  const ctx = { slug: entry.slug, platform: "slack", channelId: "C_AGY_EGRESS" };
  const lookup = async () => [{ address: "142.250.180.10", family: 4 }];
  const decide = async (hostname: string, channel = ctx) => {
    const policy = await egress.egressPolicyFor(channel);
    assert.equal(policy.mode, "off");
    return checkDestination({ hostname, port: 443, mode: policy.mode, engineHosts: policy.engineHosts, lookup });
  };
  const GOOGLE = hosts.licenseKindHosts("agy-login");
  assert.deepEqual(GOOGLE, ["cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com", "aicode.googleapis.com", "businessaicode.googleapis.com", "oauth2.googleapis.com"]);
  assert.ok(GOOGLE.every((host: string) => !host.includes("*")), "never a wildcard");
  for (const host of [...GOOGLE, "www.googleapis.com"]) assert.ok(!hosts.engineHostsFor().includes(host), `${host} is no harness's standing engine host`);
  // A Claude or Codex turn (no Antigravity attempt live): refused.
  for (const host of GOOGLE) {
    const verdict = await decide(host);
    assert.equal(verdict.ok, false, host);
    assert.equal(verdict.category, "network-off");
  }
  assert.equal((await decide("api.anthropic.com")).ok, true, "the harnesses' own endpoints stay");
  signIn();
  const { run } = attempt();
  login.seedAgyRunHome(run, ID, { target: { ...ctx, backend: "container" } });
  for (const host of GOOGLE) assert.equal((await decide(host)).ok, true, host);
  assert.equal((await decide("www.googleapis.com")).ok, false, "the user-info host (and Drive's) stays closed");
  assert.equal((await decide("storage.googleapis.com")).ok, false);
  assert.equal((await decide(GOOGLE[0], { slug: other.slug, platform: "slack", channelId: "C_AGY_OTHER" })).ok, false, "another channel's turn is not admitted");
  await login.settleAgyRunHome(run.home);
  for (const host of GOOGLE) assert.equal((await decide(host)).ok, false, `${host} closes when the attempt settles`);
  run.sweep();
  signOut();
  // The hold itself: idempotent release, nothing for an unknown kind or a target with no slug.
  const release = hosts.holdLicenseKindHosts(ctx, "agy-login");
  release();
  release();
  assert.deepEqual(hosts.liveLicenseKindHosts(ctx), []);
  hosts.holdLicenseKindHosts(ctx, "codex-login")();
  hosts.holdLicenseKindHosts({}, "agy-login")();
  assert.deepEqual(hosts.liveLicenseKindHosts(ctx), []);
});

// ── Login watch ─────────────────────────────────────────────────────────────────────────────────
test("the login watch reports a signed-out Antigravity license once, with the terminal command", async () => {
  signOut();
  const old = { ...store.getLicenseRecord(ID), createdAt: "2026-01-01T00:00:00.000Z" };
  let marks = "";
  const sent: Loose[] = [];
  const tick = () => licenseLoginWatchTick({
    log: null, admins: async () => ["U_ADMIN"], notify: async (message: Loose) => { sent.push(message); },
    licenseRecords: () => [old], licenseEnabled: () => true,
    readLicenseMarks: () => marks, writeLicenseMarks: (value: string) => { marks = value; },
  });
  const first = await tick();
  assert.deepEqual(first.problems, [{ id: ID, alertClass: "missing" }]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, new RegExp(`Personal Google.*not signed in\\. On the gateway host, as the service user: \`npm run agy-login -- ${ID}\``));
  await tick();
  assert.equal(sent.length, 1, "told once per problem");
  signIn();
  const healthy = await tick();
  assert.deepEqual(healthy.problems, []);
  assert.equal(marks, "", "a recovered license is forgotten");
  signOut();
});

// ── Licenses API ────────────────────────────────────────────────────────────────────────────────
test("the licenses API: signedIn, signedInAt and the sign-in command — never anything from the file", async () => {
  const app = express();
  app.use(express.json());
  app.use(createLicensesRouter({ verify: async () => ({ verification: null }) }));
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as Loose).port;
  const listed = async () => {
    const res = await fetch(`http://127.0.0.1:${port}/engine-licenses`);
    const text = await res.text();
    return { text, entry: JSON.parse(text).licenses.find((entry: Loose) => entry.id === ID) };
  };
  try {
    signOut();
    let { entry } = await listed();
    assert.deepEqual({ signedIn: entry.signedIn, signedInAt: entry.signedInAt, signInCommand: entry.signInCommand }, { signedIn: false, signedInAt: "", signInCommand: `npm run agy-login -- ${ID}` });
    assert.equal(entry.status.signedIn, false);
    signIn();
    store.markLicenseSignedIn(ID, { at: "2026-12-07T10:00:00.000Z" });
    const { text, entry: after } = await listed();
    assert.deepEqual({ signedIn: after.signedIn, signedInAt: after.signedInAt }, { signedIn: true, signedInAt: "2026-12-07T10:00:00.000Z" });
    assert.equal(after.status.ready, true);
    assert.doesNotMatch(text, /fixture-agy|access_token|refresh_token/, "no token content anywhere in the listing");
    assert.equal(store.getLicenseRecord(ID).signedInVia, "terminal");
    // A rename keeps the sign-in record; a sign-out clears it.
    store.updateLicense(ID, { label: "Personal Google (renamed)" });
    assert.equal(store.getLicenseRecord(ID).signedInAt, "2026-12-07T10:00:00.000Z");
    store.updateLicense(ID, { label: "Personal Google" });
    store.clearLicenseSignIn(ID);
    assert.equal(store.getLicenseRecord(ID).signedInAt, undefined);
    assert.throws(() => store.markLicenseSignedIn("agy-lic-0badc0de"), /no longer exists/);
    const codex = store.createLicense({ kind: "codex-login", label: "Some ChatGPT", type: "business" }) as Loose;
    assert.throws(() => store.markLicenseSignedIn(codex.id), /not signed in from the server terminal/);
    await store.deleteLicense(codex.id);
  } finally {
    signOut();
    server.closeAllConnections();
    server.close();
  }
});

// ── The launcher keeps the copy a real file in the run home ─────────────────────────────────────
test("cg-agy keeps the sign-in copy as a real file in the run home, never a link to the channel HOME", () => {
  const launcher = fileURLToPath(new URL("../containers/bin/cg-agy", import.meta.url));
  const root = tempDir("agy-login-launch-");
  const channelHome = path.join(root, "home");
  mkdirSync(path.join(channelHome, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(path.join(channelHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "{\"planted\":true}");
  const runHome = path.join(root, "art", "agy", "home-x");
  mkdirSync(path.join(runHome, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(path.join(runHome, login.AGY_TOKEN_PATH), tokenJson(), { mode: 0o600 });
  const out = path.join(root, "seen.txt");
  const stub = path.join(root, "agy");
  writeFileSync(stub, `#!/bin/sh\nf="$HOME/${login.AGY_TOKEN_PATH}"\nif [ -L "$f" ]; then echo link > "$OUT"; elif [ -f "$f" ]; then echo file > "$OUT"; else echo none > "$OUT"; fi\nprintf '%s' '${tokenJson({ access: "fixture-agy-access-token-0007" })}' > "$f.tmp" && mv "$f.tmp" "$f"\n`);
  chmodSync(stub, 0o755);
  const result = spawnSync("sh", [launcher, runHome, "--", "-p="], { input: "", encoding: "utf8", env: { PATH: process.env.PATH, HOME: channelHome, CG_AGY_BIN: stub, OUT: out } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(out, "utf8").trim(), "file", "the CLI sees the copy as a real file");
  const copy = path.join(runHome, login.AGY_TOKEN_PATH);
  assert.ok(lstatSync(copy).isFile() && !lstatSync(copy).isSymbolicLink());
  assert.match(readFileSync(copy, "utf8"), /fixture-agy-access-token-0007/, "the CLI's refresh stays in the run home");
  assert.equal(readFileSync(path.join(channelHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8"), "{\"planted\":true}", "nothing is copied to the channel HOME");
});
