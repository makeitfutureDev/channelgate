// A stop that only aborts the run's signal (the HTTP run API, the shared chat-command /stop, a
// loop stop, a steer) must end an in-flight WARM Claude turn and the tool processes under it —
// not only Slack's stop, which also called abortPooled (QA CAP-API-CONTROLS-01-ORD, Claude leg).
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { tempDir } from "./helpers.js";
import { runStoppableTurn } from "../src/engines/warm-turn-stop.ts";

// The pool is plain JavaScript; load it untyped, as the other TypeScript tests load JS modules.
const load = (name: string) => import(name);
const { createSessionPool } = await load("../src/engines/session-pool.js");

const dir = tempDir("cg-warm-stop-");
const binary = path.join(dir, "claude");
// A warm CLI whose "loop" turn starts a long-running tool process (a counting Bash loop stand-in
// that records its pid and ticks a heartbeat file) and never answers on its own.
writeFileSync(binary, `#!${process.execPath}
const fs=require('node:fs'),readline=require('node:readline'),cp=require('node:child_process');
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
readline.createInterface({input:process.stdin}).on('line',line=>{
 const text=JSON.parse(line).message.content;
 if(text==='loop'){
  const beat=process.env.QA_BEAT;
  const tool=cp.spawn(process.execPath,['-e','const fs=require("node:fs");fs.writeFileSync(process.argv[1]+".pid",String(process.pid));setInterval(()=>fs.appendFileSync(process.argv[1],"."),40)',beat],{stdio:'ignore'});
  send({type:'stream_event',event:{type:'content_block_start',index:0,content_block:{type:'tool_use',name:'Bash'}}});
  send({type:'stream_event',event:{type:'content_block_stop',index:0}});
  return;
 }
 send({type:'result',result:text,session_id:'warm-stop',subtype:'success'});
});
`);
chmodSync(binary, 0o755);

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitFor(check: () => boolean, ms = 5000) {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out");
    await delay(20);
  }
}

test("aborting the signal of an in-flight warm turn stops it and its tool processes", async () => {
  const beat = path.join(dir, "beat");
  const pool = createSessionPool();
  const input = { key: "api::thread", cwd: dir, args: ["--session-id", "warm-stop"], idleMs: 10_000,
    env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH, QA_BEAT: beat } };
  const controller = new AbortController();
  try {
    const turn = pool.runPooled({ ...input, text: "loop", signal: controller.signal });
    const outcome = turn.then(() => "answered", (error: unknown) => error);
    await waitFor(() => existsSync(beat + ".pid") && existsSync(beat) && statSync(beat).size > 2);
    const toolPid = Number(readFileSync(beat + ".pid", "utf8"));
    assert.equal(alive(toolPid), true);

    // What stopApiRun does: abort the run's controller, nothing else.
    controller.abort();
    const settled = await Promise.race([outcome, delay(3000).then(() => "still running")]);
    assert.notEqual(settled, "still running", "an aborted warm turn must settle");
    assert.ok(settled instanceof Error);
    assert.equal(settled.name, "AbortError");
    assert.equal((settled as Error & { details?: { explicitStop?: boolean } }).details?.explicitStop, true);

    await waitFor(() => !alive(toolPid));
    const size = statSync(beat).size;
    await delay(200);
    assert.equal(statSync(beat).size, size, "the tool process stopped ticking");
    assert.equal(pool.poolStats().warm, 0, "the stopped session is evicted");

    // The thread is usable again: the next turn relaunches a warm session and answers.
    const next = await pool.runPooled({ ...input, args: ["-r", "warm-stop"], text: "after stop" });
    assert.equal(next.content, "after stop");
  } finally { pool.shutdownPool(); }
});

test("a turn whose signal is never aborted is unaffected", async () => {
  const pool = createSessionPool();
  const controller = new AbortController();
  try {
    const result = await pool.runPooled({ key: "plain", cwd: dir, args: ["--session-id", "warm-stop"], idleMs: 10_000,
      env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH }, text: "hello", signal: controller.signal });
    assert.equal(result.content, "hello");
    controller.abort(); // after the answer: must not kill the warm session it no longer owns
    await delay(50);
    assert.equal(pool.poolStats().warm, 1);
  } finally { pool.shutdownPool(); }
});

test("runStoppableTurn: terminates on abort, passes ordinary failures through, refuses a pre-aborted signal", async () => {
  let terminated = 0;
  let fail: (error: Error) => void = () => {};
  const session = { terminate: () => { terminated += 1; fail(new Error("claude session ended")); } };
  const controller = new AbortController();
  const pending = runStoppableTurn(session, controller.signal, () => new Promise((_, reject) => { fail = reject; }));
  controller.abort();
  await assert.rejects(pending, (error: Error & { details?: { explicitStop?: boolean } }) =>
    error.name === "AbortError" && error.details?.explicitStop === true);
  assert.equal(terminated, 1);

  await assert.rejects(runStoppableTurn(session, new AbortController().signal, () => Promise.reject(new Error("provider down"))), /provider down/);
  await assert.rejects(runStoppableTurn(session, controller.signal, () => Promise.resolve("never")), { name: "AbortError" });
  assert.equal(await runStoppableTurn(session, null, () => Promise.resolve("ok")), "ok");
  assert.equal(terminated, 1);
});
