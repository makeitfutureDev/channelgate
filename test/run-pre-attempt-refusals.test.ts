// Characterization of every way a turn ends BEFORE its first attempt is built.
//
// The run orchestrator (src/gateway/run.js) decides a great deal before any harness starts: the
// origin gate, the live authority re-check, the harness selection and its approval, the channel's
// spending limit, the product licence admission, the runtime, the session, the credentials and the
// confinement. Each of those can end the turn, either with a deliverable result (a refusal the
// thread is told) or with a thrown error. This test drives the REAL orchestrator into each of them
// and compares the exact result object or error (name, message, code, details), the events it
// logged and whether a runtime was resolved or a process spawned, with a recorded copy.
//
// The recording was made BEFORE the pre-attempt phase became the ordered stages of
// src/gateway/run-stages/, so a difference here is a behaviour change of that split: a refusal
// that moved in front of or behind another check shows as a different result, a different event
// list or a runtime resolved for a turn that used to be refused without one.
//
// NOT recorded here, because the real orchestrator cannot be driven into them from a test without
// replacing a module or ending the process:
//   - the forced-shutdown AbortError ("Gateway is completing a forced shutdown"): the flag is
//     process-wide and one-way (src/gateway/shutdown.js);
//   - "Compaction cannot switch this thread to a different session": the `/compact` stage already
//     refuses every thread whose session belongs to another license, so the later guard is a
//     backstop no stored state reaches;
//   - the unsupported network policy and the per-user skill overlay refusals: every shipped
//     harness declares both capabilities; their rules are pinned in test/network-policy.test.js
//     and test/run-grant-isolation.test.js;
//   - "no home-guard settings were generated" and a failed environment-secret resolve: both need
//     a collaborator (the artifact writer, the secret store) to fail.
// Their texts and positions were compared line by line when the stages were split.
//
// A deliberate change is recorded with
//   UPDATE_PRE_ATTEMPT_REFUSALS=1 node scripts/run-tests.mjs test/run-pre-attempt-refusals.test.ts
// and the diff of test/fixtures/run-pre-attempt-refusals.json is reviewed like code.
import path from "node:path";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { ensureTestEnv, clearTestLicense, testLicenseEnv, testLicensePublicKeyPem } from "./helpers.js";

const fixtureBin = path.join(fileURLToPath(new URL("..", import.meta.url)), "test", "fixtures");
const goldenFile = path.join(fixtureBin, "run-pre-attempt-refusals.json");
ensureTestEnv();
process.env.PATH = `${fixtureBin}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";

const { createFakeRuntimeBackend, fakeTarget } = await import("./runtime-fake.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { getDb } = await import("../src/db/index.js");
const { runMessage, resetEngineCooldowns, setRuntimeResolver } = await import("../src/gateway/run.js");
const { setThreadSudo, setThreadEngine } = await import("../src/gateway/thread-engine.js");
const { saveSession } = await import("../src/gateway/sessions.js");
const { createLicense } = await import("../src/config/engine-licenses.js");
const { resetLicenseUsage } = await import("../src/ee/limits.js");
const { resetLicenseAnnouncements } = await import("../src/ee/license.js");

const backend = createFakeRuntimeBackend();
let resolved = 0;
// run.js is unchecked JavaScript: its test seam's parameter is inferred from a `null` default.
const resolveThrough = setRuntimeResolver as (resolver: ((slug: string, meta: any, options: any) => unknown) | null) => void;
const inContainer = () => resolveThrough((slug, meta, options) => { resolved += 1; return fakeTarget(backend, slug, meta, options); });

// ── The shape of an ending ───────────────────────────────────────────────────────────────────
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const MONTH = /\b20\d\d-(0[1-9]|1[0-2])\b/g;
// An administrator-added license's id is minted at random.
const LICENSE = /\b(?:codex|claude)-(?:lic|api|aws|gcp|azure)-[0-9a-f]{8}\b/g;

function plain(value: any): unknown {
  const roots = [process.env.CHANNELGATE_DIR, process.env.CG_WORKSPACE_DIR, process.env.HOME, process.env.TMPDIR]
    .filter((dir): dir is string => Boolean(dir)).sort((a, b) => b.length - a.length);
  const text = (input: string) => {
    let out = input;
    for (const root of roots) out = out.split(root).join("<scratch>");
    // The operator account a missing-login remedy names is the one running the suite.
    return out.split(` as ${os.userInfo().username} `).join(" as <operator> ").replace(UUID, "<uuid>").replace(MONTH, "<month>").replace(LICENSE, "<license>");
  };
  const walk = (item: any): unknown => {
    if (typeof item === "function") return "<function>";
    if (typeof item === "string") return text(item);
    if (item === undefined) return "<undefined>";
    if (item === null || typeof item !== "object") return item;
    if (Array.isArray(item)) return item.map(walk);
    return Object.fromEntries(Object.keys(item).sort().map((key) => [key, walk(item[key])]));
  };
  return walk(value);
}

const lastEventId = () => Number((getDb().prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events").get() as { id: number }).id);
const eventsSince = (id: number) => (getDb().prepare("SELECT event FROM events WHERE id > ? ORDER BY id").all(id) as { event: string }[]).map((row) => row.event);

async function ending(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const since = lastEventId();
  const resolvedBefore = resolved;
  const spawnedBefore = backend.calls.spawn.length;
  let outcome: Record<string, unknown>;
  try {
    outcome = { result: plain(await (runMessage as (args: unknown) => Promise<unknown>)(args)) };
  } catch (error: any) {
    outcome = { thrown: plain({ name: error?.name, message: error?.message, code: error?.code, details: error?.details }) };
  }
  return { ...outcome, events: eventsSince(since), runtimeResolved: resolved - resolvedBefore, spawned: backend.calls.spawn.length - spawnedBefore };
}

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────
const ALL_ON = { claude: true, codex: true };
function licensed(settings: Record<string, unknown> = {}) {
  testLicenseEnv({ tier: "enterprise", limits: { conversations: null, messagesPerConversationPerMonth: null } });
  saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineFallback: true, engineFallbackMode: "auto", engineEnabled: ALL_ON, composioMode: "personal", ...settings });
  resetEngineCooldowns();
  inContainer();
}
const SESSION = "22222222-3333-4444-8555-666666666666";
let counter = 0;
async function dm(meta: Record<string, unknown> = {}, { admin = false } = {}) {
  counter += 1;
  const user = `U_REFUSAL_${counter}`;
  const channelId = `D_REFUSAL_${counter}`;
  await setUser(user, { name: `Refusal ${counter}`, approved: true, isAdmin: admin });
  const entry = await upsertChannelEntry(channelId, { name: `refusal-${counter}`, type: "im", isDM: true });
  await saveChannelMeta(entry.slug, { channelId, name: entry.name, type: "im", isDM: true, template: "custom", engine: "claude", cleanMode: true, allowNetwork: false, ...meta });
  return { user, channelId, entry, base: { channelId, authorId: user, text: "hello", threadKey: "8800.010", origin: "slack_foreground", preferCold: true } };
}

type Case = { name: string; run: () => Promise<Record<string, unknown>> };
const CASES: Case[] = [
  // First: an unlicensed install also caps its registered users, and every case adds one.
  { name: "the product licence refuses a second conversation", run: async () => {
    inContainer();
    resetLicenseUsage();
    resetLicenseAnnouncements();
    saveSettings({ licenseKey: "", engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: ALL_ON, composioMode: "personal" });
    process.env.CHANNELGATE_LICENSE_PUBLIC_KEY = testLicensePublicKeyPem();
    clearTestLicense();
    const first = await dm();
    const admitted = await ending(first.base);
    assert.equal((admitted.result as { licenseRefused?: boolean }).licenseRefused, undefined, "precondition: the first conversation is admitted");
    const second = await dm();
    return ending(second.base);
  } },
  { name: "no origin", run: async () => { licensed(); const f = await dm(); return ending({ ...f.base, origin: "" }); } },
  { name: "an unknown origin", run: async () => { licensed(); const f = await dm(); return ending({ ...f.base, origin: "not_an_origin" }); } },
  { name: "a settings thread that is not the run's own", run: async () => { licensed(); const f = await dm(); return ending({ ...f.base, settingsThreadKey: "9900.999" }); } },
  { name: "a channel that is not registered", run: async () => { licensed(); const f = await dm(); return ending({ ...f.base, channelId: "D_REFUSAL_NOWHERE" }); } },
  { name: "a sudo thread, author is not an admin", run: async () => {
    licensed(); const f = await dm();
    await setThreadSudo(f.entry.slug, f.base.threadKey, true);
    return ending(f.base);
  } },
  { name: "a sudo schedule that is not authorized", run: async () => { licensed(); const f = await dm({}, { admin: true }); return ending({ ...f.base, origin: "schedule", sudoScheduleId: "sched-missing" }); } },
  { name: "a sudo question, author is not an admin", run: async () => { licensed(); const f = await dm(); return ending({ ...f.base, origin: "schedule", scheduledQuestion: { sourceSudo: true } }); } },
  { name: "/compact with no session", run: async () => { licensed(); const f = await dm(); return ending({ ...f.base, text: "/compact" }); } },
  { name: "/compact on a harness without it", run: async () => { licensed(); const f = await dm({ engine: "codex" }); return ending({ ...f.base, text: "/compact now" }); } },
  { name: "a harness pinned on the thread, switched off, nothing else of it", run: async () => {
    licensed(); const f = await dm();
    await setThreadEngine(f.entry.slug, f.base.threadKey, "codex");
    saveSettings({ engineEnabled: { claude: true, codex: false } });
    return ending(f.base);
  } },
  { name: "a fork whose harness was switched off", run: async () => {
    licensed({ engineEnabled: { claude: false, codex: true } }); const f = await dm();
    return ending({ ...f.base, forkSourceSessionId: "11111111-2222-4333-8444-555555555555" });
  } },
  { name: "a harness the channel does not approve, named for this run", run: async () => {
    licensed(); const f = await dm({ approvedEngines: ["claude"] });
    return ending({ ...f.base, overrides: { engine: "codex" } });
  } },
  { name: "/compact on a session whose license was switched off", run: async () => {
    licensed(); const f = await dm();
    await saveSession(f.entry.slug, f.base.threadKey, SESSION, "claude");
    saveSettings({ engineEnabled: { claude: false, codex: true } });
    return ending({ ...f.base, text: "/compact" });
  } },
  { name: "/compact on a session of another runtime", run: async () => {
    licensed(); const f = await dm();
    await saveSession(f.entry.slug, f.base.threadKey, SESSION, "claude");
    return ending({ ...f.base, text: "/compact" });
  } },
  { name: "a channel-account license whose harness was switched off", run: async () => {
    licensed({ engineEnabled: { claude: true, codex: false } }); const f = await dm({ engine: "codex-channel", codexAuthSource: "channel" });
    return ending(f.base);
  } },
  { name: "an added license, switched off, nothing else approved here", run: async () => {
    licensed();
    const only = (createLicense as unknown as (input: unknown) => { id: string })({ kind: "codex-login", label: "Only seat", type: "business" });
    const f = await dm({ engine: only.id, approvedEngines: [only.id] });
    saveSettings({ engineEnabled: { ...ALL_ON, [only.id]: false } });
    return ending(f.base);
  } },
  { name: "a thread whose session's harness the channel no longer approves", run: async () => {
    licensed(); const f = await dm({ approvedEngines: ["claude"] });
    await saveSession(f.entry.slug, f.base.threadKey, SESSION, "codex");
    return ending(f.base);
  } },
  { name: "the channel's spending limit is reached", run: async () => {
    licensed(); const f = await dm({ monthlySpendingLimitUSD: 1 });
    getDb().prepare("INSERT INTO usage(ts, channel_id, author_id, slug, cost_usd) VALUES (?, ?, ?, ?, ?)").run(new Date().toISOString(), f.channelId, f.user, f.entry.slug, 5);
    return ending(f.base);
  } },
  { name: "stopped while the folder was being provisioned", run: async () => {
    licensed(); const f = await dm();
    const controller = new AbortController();
    controller.abort();
    return ending({ ...f.base, signal: controller.signal });
  } },
  { name: "no Claude login for a container turn", run: async () => {
    licensed({ engineFallback: false }); const f = await dm();
    const credential = path.join(process.env.CLAUDE_CONFIG_DIR as string, ".credentials.json");
    const original = readFileSync(credential);
    unlinkSync(credential);
    try { return await ending(f.base); } finally { writeFileSync(credential, original, { mode: 0o600 }); }
  } },
  { name: "no Claude login for a container turn, harness pinned on the thread", run: async () => {
    licensed({ engineFallback: false }); const f = await dm();
    await setThreadEngine(f.entry.slug, f.base.threadKey, "claude");
    const credential = path.join(process.env.CLAUDE_CONFIG_DIR as string, ".credentials.json");
    const original = readFileSync(credential);
    unlinkSync(credential);
    try { return await ending(f.base); } finally { writeFileSync(credential, original, { mode: 0o600 }); }
  } },
  { name: "a run API model this license does not serve", run: async () => { licensed(); const f = await dm(); return ending({ ...f.base, authorId: "api", origin: "api_foreground", overrides: { model: "gpt-5.6-sol" } }); } },
  { name: "the runtime cannot be resolved", run: async () => {
    licensed(); const f = await dm();
    resolveThrough(() => { resolved += 1; throw new Error("No container runtime is available on this host."); });
    try { return await ending(f.base); } finally { inContainer(); }
  } },
];

const recorded: Record<string, unknown> = {};
const update = process.env.UPDATE_PRE_ATTEMPT_REFUSALS === "1";
const golden: Record<string, unknown> = update ? {} : JSON.parse(readFileSync(goldenFile, "utf8"));

for (const scenario of CASES) {
  test(`pre-attempt ending: ${scenario.name}`, async () => {
    const seen = await scenario.run();
    recorded[scenario.name] = seen;
    assert.equal(seen.spawned, 0, "a turn that ends before its first attempt starts no process");
    if (!update) assert.deepEqual(seen, golden[scenario.name], "how a turn ends before its first attempt changed (see the header of this test)");
  });
}

test("the recorded endings are complete", () => {
  if (update) {
    writeFileSync(goldenFile, `${JSON.stringify(recorded, null, 2)}\n`);
    return;
  }
  assert.deepEqual(Object.keys(golden).sort(), CASES.map((scenario) => scenario.name).sort());
});

// The runtime resolver is a module-level seam of run.js. A turn reads it when it resolves its
// runtime, not when it starts, so one installed while an earlier stage runs is the one used.
test("a runtime resolver installed while an earlier stage runs is the one the turn resolves through", async () => {
  licensed(); const f = await dm();
  const used: string[] = [];
  resolveThrough(() => { used.push("installed at entry"); throw new Error("resolver installed at entry"); });
  const overrides = { get engine() {
    resolveThrough(() => { used.push("installed later"); throw new Error("resolver installed later"); });
    return "";
  } };
  try {
    await assert.rejects((runMessage as (args: unknown) => Promise<unknown>)({ ...f.base, overrides }), /resolver installed later/);
    assert.deepEqual(used, ["installed later"]);
  } finally { inContainer(); }
});
