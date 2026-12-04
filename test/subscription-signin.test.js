import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { claudeAuthorizeUrl, claudeSignInEnv, claudeSignInStatus, startClaudeSignIn, submitClaudeSignInCode, cancelClaudeSignIn, __resetClaudeSignIns } = await import("../src/gateway/claude-signin.ts");
const { publicSignIn, renewSubscriptionLogin, subscriptionSignIn } = await import("../src/gateway/subscription-signin.ts");
const { createSubscriptionsRouter } = await import("../src/web/routes/subscriptions.js");
const { tempDir } = await import("./helpers.js");

const AUTHORIZE = "https://claude.com/cai/oauth/authorize?code=true&client_id=fixture&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=s";
function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.written = "";
  child.stdin.on("data", (chunk) => { child.written += chunk; });
  child.kill = () => { child.emit("close", null); return true; };
  return child;
}
async function phase(target, expected) {
  const deadline = Date.now() + 2000;
  let status;
  do {
    status = claudeSignInStatus(target);
    if (status.phase === expected) return status;
    await new Promise((resolve) => setTimeout(resolve, 5));
  } while (Date.now() < deadline);
  assert.equal(status.phase, expected);
  return status;
}
let serial = 0;
const target = (overrides = {}) => ({ key: `claude:fixture-${serial++}`, configDir: tempDir("cg-claude-signin-"), home: tempDir("cg-claude-home-"), verify: () => false, ...overrides });

test("only Claude's own authorize page is ever handed to a browser", () => {
  assert.equal(claudeAuthorizeUrl(`Opening browser…\nIf the browser didn't open, visit: \x1b[1m${AUTHORIZE}\x1b[0m\nPaste code here if prompted > `), AUTHORIZE);
  assert.equal(claudeAuthorizeUrl("visit https://evil.example/oauth/authorize?x=1"), "");
  assert.equal(claudeAuthorizeUrl("visit https://claude.com/somewhere-else"), "");
  assert.equal(claudeAuthorizeUrl("visit http://claude.com/cai/oauth/authorize"), "");
});

test("the sign-in CLI gets the login's own directory and no provider route, key or display", () => {
  const env = claudeSignInEnv({ configDir: "/x/claude", home: "/x" }, { PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-ant-secret", CLAUDE_CODE_OAUTH_TOKEN: "tok", CLAUDE_CODE_USE_BEDROCK: "1", DISPLAY: ":0", WAYLAND_DISPLAY: "w" });
  assert.equal(env.CLAUDE_CONFIG_DIR, "/x/claude");
  assert.equal(env.HOME, "/x");
  assert.equal(env.BROWSER, "true");
  for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "DISPLAY", "WAYLAND_DISPLAY"]) assert.equal(env[name], undefined, name);
});

test("a pasted code finishes the Claude sign-in once the login is usable", async (t) => {
  t.after(__resetClaudeSignIns);
  let signedIn = false, announced = 0, command;
  const child = fakeChild();
  const login = target({ verify: () => signedIn });
  const started = await startClaudeSignIn(login, { spawnImpl: (...args) => { command = args; return child; }, onAuthenticated: () => { announced++; } });
  assert.equal(started.phase, "pending");
  assert.deepEqual(command.slice(0, 2), ["claude", ["auth", "login", "--claudeai"]]);
  assert.equal(command[2].env.CLAUDE_CONFIG_DIR, login.configDir);
  assert.equal(claudeSignInStatus(login).awaitingCode, false, "no code before the URL is known");
  assert.throws(() => submitClaudeSignInCode(login, "abcdefgh12345#state"), { statusCode: 409 });
  child.stdout.write(`If the browser didn't open, visit: ${AUTHORIZE}\nPaste code here if prompted > `);
  const waiting = claudeSignInStatus(login);
  assert.equal(waiting.url, AUTHORIZE);
  assert.equal(waiting.awaitingCode, true);
  assert.throws(() => submitClaudeSignInCode(login, "bad code; rm -rf /"), { statusCode: 400 });
  assert.throws(() => submitClaudeSignInCode(login, "short"), { statusCode: 400 });
  const verifying = submitClaudeSignInCode(login, "  abcdefgh12345#state  ");
  assert.equal(verifying.phase, "verifying");
  assert.equal(child.written, "abcdefgh12345#state\n");
  assert.throws(() => submitClaudeSignInCode(login, "abcdefgh12345#state"), { statusCode: 409 }, "one code per attempt");
  signedIn = true;
  child.emit("close", 0);
  const done = await phase(login, "complete");
  assert.equal(done.authenticated, true);
  assert.equal(done.url, "");
  assert.equal(announced, 1);
});

test("a rejected code, an unsaved login and a cancel each end the attempt honestly", async (t) => {
  t.after(__resetClaudeSignIns);
  const rejected = target();
  const first = fakeChild();
  await startClaudeSignIn(rejected, { spawnImpl: () => first });
  first.stdout.write(AUTHORIZE + "\n");
  submitClaudeSignInCode(rejected, "abcdefgh12345#state");
  first.emit("close", 1);
  assert.match((await phase(rejected, "failed")).error, /code was not accepted/);
  // A failed attempt can be started again.
  const again = fakeChild();
  assert.equal((await startClaudeSignIn(rejected, { spawnImpl: () => again })).phase, "pending");
  await assert.rejects(startClaudeSignIn(rejected, { spawnImpl: () => fakeChild() }), { statusCode: 409 });
  assert.equal(cancelClaudeSignIn(rejected.key), true);
  assert.equal(claudeSignInStatus(rejected).phase, "idle");

  const unsaved = target();
  const child = fakeChild();
  await startClaudeSignIn(unsaved, { spawnImpl: () => child });
  child.emit("close", 0);
  assert.match((await phase(unsaved, "failed")).error, /did not save a usable subscription login/);
});

test("each subscription card resolves to its own login and flow", () => {
  const claude = subscriptionSignIn("claude");
  assert.equal(claude.flow, "claude-code");
  assert.equal(claude.harness, "claude");
  assert.equal(claude.renewable, true, "the test operator login is a file login");
  assert.match(claude.command, /CLAUDE_CONFIG_DIR=.* claude auth login$/);
  const codex = subscriptionSignIn("codex");
  assert.equal(codex.flow, "codex-device");
  const eu = subscriptionSignIn("codex-eu");
  assert.equal(eu?.flow, "codex-device");
  assert.match(eu.command, /codex-eu-login/);
  assert.equal(subscriptionSignIn("codex-channel"), null, "a per-channel account has no gateway sign-in");
  assert.equal(subscriptionSignIn("no-such-engine"), null);
  assert.deepEqual(Object.keys(publicSignIn(codex)).sort(), ["command", "flow", "note", "renewable"]);
});

test("renewals of one login coalesce and a failure says to sign in again", async () => {
  let runs = 0, release;
  const gate = new Promise((resolve) => { release = resolve; });
  const login = { engine: "fixture", renewable: true, renew: async () => { runs++; await gate; return { renewed: true, message: "Renewed." }; } };
  const both = Promise.all([renewSubscriptionLogin(login), renewSubscriptionLogin(login)]);
  release();
  assert.deepEqual((await both).map((result) => result.renewed), [true, true]);
  assert.equal(runs, 1);
  const broken = await renewSubscriptionLogin({ engine: "broken", renewable: true, renew: async () => { throw new Error("secret detail"); } });
  assert.equal(broken.renewed, false);
  assert.match(broken.message, /sign in again/);
  assert.doesNotMatch(broken.message, /secret detail/);
});

test("the admin routes add sign-in facts to the reading and dispatch each action to the card's login", async (t) => {
  const calls = [];
  const events = [];
  const fixture = {
    engine: "claude-lic-0000aaaa", harness: "claude", flow: "claude-code", command: "claude auth login", note: "n", renewable: true,
    status: async () => ({ phase: "pending", url: AUTHORIZE, awaitingCode: true }),
    start: async ({ onAuthenticated }) => { calls.push("start"); await onAuthenticated(); return { phase: "pending" }; },
    submit: (code) => { calls.push(`submit:${code}`); return { phase: "verifying" }; },
    cancel: () => { calls.push("cancel"); return true; },
    renew: async () => ({ renewed: true, message: "Renewed." }),
  };
  const app = express();
  app.use(express.json());
  app.use("/api", createSubscriptionsRouter({
    readUsage: async () => ({ refreshAfterSeconds: 600, subscriptions: [{ provider: "claude-lic-0000aaaa", status: "expired" }, { provider: "codex-api-0000bbbb", status: "api-key" }] }),
    signInFor: (engine) => engine === "claude-lic-0000aaaa" ? fixture : null,
    log: async (event, fields) => { events.push([event, fields]); },
  }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/subscriptions`;
  const json = (path, method = "GET", body) => fetch(base + path, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });

  const listing = await (await json("")).json();
  assert.deepEqual(listing.subscriptions[0].signIn, { flow: "claude-code", command: "claude auth login", note: "n", renewable: true });
  assert.equal(listing.subscriptions[1].signIn, null);
  assert.deepEqual(await (await json("/claude-lic-0000aaaa/login")).json(), { flow: "claude-code", phase: "pending", url: AUTHORIZE, awaitingCode: true });
  assert.equal((await json("/claude-lic-0000aaaa/login", "POST", {})).status, 202);
  assert.equal((await json("/claude-lic-0000aaaa/login", "POST", { code: "abcdefgh#s" })).status, 200);
  assert.deepEqual(await (await json("/claude-lic-0000aaaa/login", "DELETE")).json(), { cancelled: true });
  assert.deepEqual(calls, ["start", "submit:abcdefgh#s", "cancel"]);
  assert.deepEqual(await (await json("/claude-lic-0000aaaa/renew", "POST", {})).json(), { renewed: true, message: "Renewed." });
  assert.deepEqual(events.map(([event]) => event), ["engine_license_signed_in", "engine_license_renewed"]);
  assert.equal(events[0][1].license, "claude-lic-0000aaaa");
  const missing = await json("/codex-api-0000bbbb/login", "POST", {});
  assert.equal(missing.status, 404);
  assert.match((await missing.json()).error, /cannot be signed in from here/);
});
