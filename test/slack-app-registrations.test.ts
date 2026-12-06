// Every Bolt listener src/slack/app.js connectAndWire registers, in order, with its matcher.
// Bolt hands an incoming action, view, command, event or shortcut to the listeners that match it
// in registration order, so moving handlers out of app.js (the bf-app-* slices) must keep this list
// exactly as it was. The snapshot in test/fixtures/slack-app-registrations.json was taken before
// the first split; a deliberate change to the wiring regenerates it with
// UPDATE_SLACK_REGISTRATIONS=1 and the diff is reviewed like code.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { connectAndWire } = await load("../src/slack/app.js");

const SNAPSHOT = new URL("./fixtures/slack-app-registrations.json", import.meta.url);
const REGISTRARS = ["action", "view", "command", "event", "shortcut", "options", "message", "use", "step", "function"] as const;

function matcherOf(value: unknown): unknown {
  if (value instanceof RegExp) return `/${value.source}/${value.flags}`;
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, matcherOf(inner)]));
  }
  if (typeof value === "function") return "<function>";
  return value === undefined ? "<none>" : String(value);
}

// A Web API client whose every method rejects: connectAndWire's best-effort startup reads
// (scope check, directory warm-up) fail quietly, and nothing reaches Slack.
function offlineClient(): any {
  const handler: ProxyHandler<any> = {
    get(_target, key) {
      if (key === "then") return undefined;
      if (key === "auth") return { test: async () => ({ ok: true, user_id: "UBOT", user: "gateway", team_id: "T0TEST", team: "Test", bot_id: "BBOT" }) };
      return new Proxy(() => Promise.reject(new Error("offline test client")), handler);
    },
    apply() {
      return Promise.reject(new Error("offline test client"));
    },
  };
  return new Proxy(() => {}, handler);
}

function fakeApp() {
  const registrations: { method: string; matcher: unknown }[] = [];
  const app: Record<string, unknown> = {
    client: offlineClient(),
    start: async () => {},
    stop: async () => {},
    error: () => {},
  };
  for (const method of REGISTRARS) {
    app[method] = (...args: unknown[]) => {
      const listeners = args.filter((arg) => typeof arg === "function");
      const matchers = args.filter((arg) => typeof arg !== "function");
      assert.ok(listeners.length >= 1, `app.${method} registered without a listener`);
      registrations.push({ method, matcher: matchers.length === 1 ? matcherOf(matchers[0]) : matchers.map(matcherOf) });
    };
  }
  return { app, registrations };
}

test("connectAndWire registers the same Bolt listeners, in the same order, as the snapshot", async () => {
  const { app, registrations } = fakeApp();
  const wired = await connectAndWire(app);
  assert.equal(wired.botUserId, "UBOT");
  const lines = registrations.map(({ method, matcher }) => `${method} ${JSON.stringify(matcher)}`);
  if (process.env.UPDATE_SLACK_REGISTRATIONS === "1") {
    writeFileSync(SNAPSHOT, `${JSON.stringify(lines, null, 2)}\n`);
  }
  const expected = JSON.parse(readFileSync(SNAPSHOT, "utf8"));
  assert.deepEqual(lines, expected);
  await (app.stop as () => Promise<void>)();
});
