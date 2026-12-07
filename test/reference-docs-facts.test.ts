// The reference documents state three facts that are easy to misstate and that operators and
// integrators rely on: how long an Activity session lives by how it was earned, which path voice
// call audio takes per provider, and how an admission refusal shows up on an HTTP run job. These
// checks tie the docs to those code facts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { ACTIVITY_SESSION_TTL_MS, ACTIVITY_PASSKEY_SESSION_TTL_MS } = await import("../src/web/activity-sessions.js");

const read = (rel: string): string => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const flat = (text: string): string => text.replace(/\s+/g, " ");

const privacy = flat(read("docs/PRIVACY-AND-DATA-FLOW.md"));
const runApi = flat(read("docs/HTTP-RUN-API.md"));

test("an admin-dashboard hand-off to Activity lasts as long as a passkey sign-in, and the privacy doc says so", () => {
  assert.equal(ACTIVITY_SESSION_TTL_MS, 12 * 60 * 60_000);
  assert.equal(ACTIVITY_PASSKEY_SESSION_TTL_MS, 30 * 24 * 60 * 60_000);
  assert.match(read("src/web/activity.js"),
    /const ttl = identity\.credentialId \|\| identity\.adminAuth \? ACTIVITY_PASSKEY_SESSION_TTL_MS : ACTIVITY_SESSION_TTL_MS;/);
  assert.match(privacy, /a passkey sign-in or a hand-off from the admin dashboard lasts 30 days, a sign-in link from the chat 12 hours/);
  assert.doesNotMatch(privacy, /admin hand-off 12 hours/);
});

test("ChatGPT call audio goes straight from the browser to OpenAI, and the privacy doc says so", () => {
  assert.match(read("src/gateway/voice/chatgpt-live.ts"), /browser ── WebRTC \(microphone up, speech down\) ─+▶ OpenAI/);
  assert.match(privacy, /Gemini calls stream audio through the gateway/);
  assert.match(privacy, /ChatGPT calls send audio directly between the browser and OpenAI over WebRTC/);
  assert.match(privacy, /Audio is never stored/);
  assert.doesNotMatch(privacy, /Audio passes between the browser, the gateway and the voice provider/);
});

test("an admission refusal completes a run job with taskStatus blocked, and the run API doc says so", () => {
  const outcome = read("src/gateway/schedule-outcome.js");
  assert.match(outcome, /const refusal = runAdmissionRefusalKind\(result\);\s*if \(refusal\) \{\s*return \{[^}]*status: "blocked"/);
  const runs = read("src/gateway/api-runs.js");
  assert.match(runs, /job\.status = "completed";/);
  assert.match(runs, /job\.taskStatus = outcome\.status;/);
  assert.match(runApi, /completes the job with `taskStatus: "blocked"` and the reason in `outcome`/);
  assert.doesNotMatch(runApi, /ends the job as `blocked`/);
});
