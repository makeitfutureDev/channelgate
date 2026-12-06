// The admin Settings page's daemon restart (ui/admin-pages/settings/restart.ts) without a browser:
// the watch after the request, driven tick by tick with a fake timer and clock. A new instance id
// reloads, a cancelled restart says so, a wait names the active work, a refused request names the
// reason, and the watch gives up at its deadline (the wait window plus a minute; a force restart
// has no wait window).
import assert from "node:assert/strict";
import test from "node:test";
import { restartDaemon } from "../ui/admin-pages/settings/restart.ts";

type Answer = Record<string, unknown> | Error;

function harness(choice: unknown, answers: { health: Answer[]; status?: Answer[]; started?: Answer }) {
  const said: string[] = [];
  const posts: { path: string; body: unknown }[] = [];
  let tick: (() => Promise<void> | void) | null = null;
  let interval = 0;
  let stopped = false;
  let reloads = 0;
  let clock = 1_000;
  const next = (list: Answer[] | undefined, what: string) => {
    const answer = list?.shift();
    if (answer === undefined) throw new Error(`no ${what} answer left`);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const api = {
    get: async <T>(path: string) => (path === "/api/health" ? next(answers.health, "health") : next(answers.status, "status")) as T,
    post: async <T>(path: string, body?: unknown) => {
      posts.push({ path, body });
      const started = answers.started ?? { id: "restart-1", waitMs: 300_000 };
      if (started instanceof Error) throw started;
      return started as T;
    },
  };
  const deps = {
    api: api as Parameters<typeof restartDaemon>[0]["api"],
    confirm: async () => choice,
    say: (text: string) => { said.push(text); },
    reload: () => { reloads += 1; },
    every: (fn: () => void, ms: number) => { tick = fn as () => Promise<void>; interval = ms; return "timer"; },
    stop: (timer: unknown) => { assert.equal(timer, "timer"); stopped = true; },
    now: () => clock,
  };
  return {
    deps, said, posts,
    get interval() { return interval; },
    get stopped() { return stopped; },
    get reloads() { return reloads; },
    advance(ms: number) { clock += ms; },
    async tick() { assert.ok(tick, "the watch is running"); await tick!(); },
  };
}

test("a restart that comes back under another instance id reloads the page", async () => {
  const h = harness(true, { health: [{ instanceId: "before" }, { instanceId: "before" }, { instanceId: "after" }], status: [{ phase: "restarting" }] });
  assert.equal(await restartDaemon(h.deps), false);
  assert.deepEqual(h.posts, [{ path: "/api/daemon/restart", body: { force: false } }]);
  assert.equal(h.interval, 2000);
  assert.equal(h.said.at(-1), "Checking ongoing work…");
  await h.tick();
  assert.equal(h.said.at(-1), "Restarting…");
  assert.equal(h.reloads, 0);
  await h.tick();
  assert.equal(h.said.at(-1), "✓ back online — reloading…");
  assert.equal(h.reloads, 1);
  assert.equal(h.stopped, true);
});

test("a waiting restart names the active work, and a cancelled one stops the watch", async () => {
  const h = harness(true, {
    health: [{ instanceId: "before" }, { instanceId: "before" }, { instanceId: "before" }, { instanceId: "before" }],
    status: [{ phase: "waiting", activity: { total: 1 } }, { phase: "waiting", activity: { total: 3 } }, { phase: "cancelled" }],
  });
  await restartDaemon(h.deps);
  await h.tick();
  assert.equal(h.said.at(-1), "Waiting for 1 active work signal…");
  await h.tick();
  assert.equal(h.said.at(-1), "Waiting for 3 active work signals…");
  assert.equal(h.stopped, false);
  await h.tick();
  assert.equal(h.said.at(-1), "Restart cancelled — ongoing work is still active.");
  assert.equal(h.stopped, true);
  assert.equal(h.reloads, 0);
});

test("the watch gives up at the wait window plus a minute; a force restart has no wait window", async () => {
  const waiting = harness(true, { health: [{ instanceId: "before" }, new Error("down"), new Error("down")], started: { id: "r", waitMs: 10_000 } });
  await restartDaemon(waiting.deps);
  waiting.advance(69_999);
  await waiting.tick();
  assert.equal(waiting.said.at(-1), "Restarting…", "an unreachable daemon is restarting");
  assert.equal(waiting.stopped, false);
  waiting.advance(1);
  await waiting.tick();
  assert.equal(waiting.said.at(-1), "Restart status is still unresolved — reload or check gateway activity.");
  assert.equal(waiting.stopped, true);

  const forced = harness("alternative", { health: [{ instanceId: "before" }, new Error("down")] });
  assert.equal(await restartDaemon(forced.deps), true);
  assert.deepEqual(forced.posts, [{ path: "/api/daemon/restart", body: { force: true } }]);
  assert.equal(forced.said.at(-1), "Force restart requested — active work will be interrupted…");
  forced.advance(60_000);
  await forced.tick();
  assert.equal(forced.said.at(-1), "Restart status is still unresolved — reload or check gateway activity.");
  assert.equal(forced.stopped, true);
});

test("a refused restart request names the reason and starts no watch; cancelling sends nothing", async () => {
  const refused = harness(true, { health: [{ instanceId: "before" }], started: Object.assign(new Error("Request failed (409)"), { body: { message: "An update is running." } }) });
  assert.equal(await restartDaemon(refused.deps), false);
  assert.equal(refused.said.at(-1), "✗ An update is running.");
  assert.equal(refused.interval, 0, "no watch");

  const cancelled = harness(false, { health: [] });
  assert.equal(await restartDaemon(cancelled.deps), null);
  assert.deepEqual(cancelled.posts, []);
  assert.deepEqual(cancelled.said, []);
});
