import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";
import { runRelayRefreshTurn } from "../src/gateway/relay-refresh-turn.ts";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const codex = await import("../src/gateway/codex-token-relay.js");
const claude = await import("../src/gateway/claude-token-relay.js");

for (const harness of ["codex", "claude"] as const) {
  for (const outcome of ["renewed", "unchanged", "unreadable", "nonzero-exit", "spawn-error", "sync-spawn-error", "timeout"] as const) {
    test(`${harness} refresh logs one correlated start and terminal: ${outcome}, with no CLI diagnostics or credentials`, async () => {
      const entry = (token: string, expiresAt: number) => ({ token, expiresAt,
        idToken: "private-id-token", accountId: "private-account", authMode: "chatgpt", planType: "pro",
        scopes: [], subscriptionType: "max", rateLimitTier: "default" });
      let current: ReturnType<typeof entry> | null = entry("private-token-before", 123000);
      const records: { level: string; text: string }[] = [];
      const log = { ...console,
        info: (text: string) => { records.push({ level: "info", text }); },
        warn: (text: string) => { records.push({ level: "warn", text }); },
      };
      const child = new EventEmitter() as unknown as ChildProcess;
      child.stderr = new PassThrough();
      let killed = false;
      child.kill = () => { killed = true; setImmediate(() => child.emit("close", null)); return true; };
      const spawnImpl = () => {
        assert.equal(records.length, 1, "start precedes the spawn");
        if (outcome === "sync-spawn-error") throw new Error("private-spawn-error");
        if (outcome !== "timeout") setImmediate(() => {
          child.stderr?.emit("data", "private-stderr-token private-account-claim");
          if (outcome === "renewed") current = entry("private-token-after", 456000);
          if (outcome === "unreadable") current = null;
          if (outcome === "spawn-error") child.emit("error", new Error("private-child-error"));
          child.emit("close", outcome === "nonzero-exit" ? 17 : 0);
          child.emit("close", 0); // late/duplicate process events cannot create another terminal
        });
        return child;
      };
      // Keep the fake timeout's event loop alive; production children have a referenced process handle.
      const alive = setTimeout(() => {}, 1000);
      try {
        const options = { spawnImpl: spawnImpl as typeof spawn, read: () => current, log, timeoutMs: outcome === "timeout" ? 5 : 1000 };
        if (harness === "codex") await codex.refreshDaemonCodexToken({ ...options, login: { kind: "chatgpt", home: "/fixture", file: "/fixture/auth.json", reason: "" } });
        else await claude.refreshDaemonClaudeToken({ ...options, source: { kind: "operator", home: "/fixture", configDir: "/fixture", file: "/fixture/.credentials.json", accessExpiresAt: 123000, expiresAt: 123000, fingerprint: "fixture", detail: "", reason: "" } });
      } finally { clearTimeout(alive); child.stderr?.destroy(); }
      assert.equal(killed, outcome === "timeout");
      assert.equal(records.length, 2);
      const parsed = records.map(({ text }) => JSON.parse(text.slice(text.indexOf("{"))));
      assert.equal(parsed[0].phase, "start");
      assert.equal(parsed[1].phase, "terminal");
      assert.equal(parsed[0].attempt, parsed[1].attempt);
      assert.match(parsed[0].attempt, /^[a-f0-9-]{36}$/);
      assert.equal(parsed[1].outcome, outcome === "sync-spawn-error" ? "spawn-error" : outcome);
      assert.equal(parsed[0].expiresBefore, 123000);
      assert.equal(parsed[1].expiresAfter, outcome === "renewed" ? 456000 : outcome === "unreadable" ? null : 123000);
      assert.equal(records[1].level, ["renewed", "unchanged"].includes(outcome) ? "info" : "warn");
      assert.ok(records.every(({ text }) => text.startsWith(`[${harness}-relay] host refresh turn `)));
      assert.doesNotMatch(JSON.stringify(records), /private-|fixture|auth\.json|credentials/);
    });
  }
}

test("Codex concurrent unchanged resolvers log one refresh attempt, and none inside six-hour backoff", async () => {
  codex.__resetCodexRelayState();
  let now = 1000000;
  const current = { token: "private-token", expiresAt: now + 24 * 3600000, idToken: "", accountId: "", authMode: "chatgpt", planType: "" };
  const records: string[] = [];
  let children = 0;
  const refresh = () => runRelayRefreshTurn({
    harness: "codex", read: () => current, timeoutMs: 1000,
    log: { info: (text) => records.push(text), warn: (text) => records.push(text) },
    spawn: () => {
      children++;
      const child = new EventEmitter() as unknown as ChildProcess;
      setImmediate(() => child.emit("close", 0));
      return child;
    },
  });
  const options = { read: () => current, resolveLogin: () => ({ kind: "chatgpt", file: "/fixture/backoff", home: "/fixture", reason: "" }), now: () => now, refresh };
  const results = await Promise.all([1, 2, 3].map(() => codex.resolveContainerCodexToken(options)));
  assert.ok(results.every((result) => result.token === current.token));
  await codex.resolveContainerCodexToken(options);
  now += codex.CODEX_RELAY_RETRY_MS - 1;
  await codex.resolveContainerCodexToken(options);
  assert.equal(children, 1);
  assert.equal(records.length, 2);
  now++;
  await codex.resolveContainerCodexToken(options);
  assert.equal(children, 2);
  assert.equal(records.length, 4);
  assert.doesNotMatch(JSON.stringify(records), /private-token/);
  codex.__resetCodexRelayState();
});
