// A hidden secret's "may it be sent to this server?" card must never be attributed to a turn that
// may not have made the request (defect 2026-12-02). The egress socket identifies only the CHANNEL,
// and channel/organization placeholders are shared by every process in the container, so the proxy
// cannot tell which live work asked. Rule: exactly one live turn and no other live work (its own
// background jobs aside) → the card goes in its thread under its owner (as before); several turns,
// or one beside another thread's job, a memory review or an SSH session → no card, and the 403
// says why and how to approve; none (a background job or an SSH session alone) → no card, and the
// 403 says there is no conversation to ask in.
//
// End to end through the real egress service: a real per-channel socket, real TLS, a fake upstream
// reached through the TEST-ONLY loopback allowance (as in egress-service.test.js).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import path from "node:path";
import { mkdtempSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { ensureTestEnv, tempDir, trackTempDir } from "./helpers.js";

ensureTestEnv();

// The modules are JavaScript; their inferred parameter types are partial (as egress-supabase-shape.test.ts).
type Loose = Record<string, any>;
const service = (await import("../src/gateway/egress/service.js")) as Loose;
const grants = (await import("../src/gateway/egress/grants.js")) as Loose;
const liveness = (await import("../src/gateway/egress/liveness.js")) as Loose;
const approvals = (await import("../src/gateway/secret-host-approvals.js")) as Loose;
const { createCaCertificate, issueLeafCertificate } = (await import("../src/gateway/egress/x509.js")) as Loose;
const { upsertChannelEntry, patchChannelMeta, defaultChannelMeta, getChannelMeta } = (await import("../src/config/store.js")) as Loose;
const { patchChannelEnv } = (await import("../src/config/channel-env.js")) as Loose;
const { resolveRuntime } = (await import("../src/runtimes/resolve.js")) as Loose;

const SETTINGS = { cli: "auto", image: "channelgate/runtime:latest", idleMinutes: 10, maxRunning: 8, pidsLimit: 1024, memory: "", cpus: "", hasClaudeOauthToken: true, egressMode: "proxy", egressSecretsStrict: false };
const CHANNEL = "C_SHCONC";
const HOST = "upstream.test";
const SECRET = "PAY_API_TOKEN";
const CONTACT = { ownerId: "U_CONTACT", threadKey: "1796000000.000200" };
const APPS = { ownerId: "U_APPS", threadKey: "1796000000.000100" };
const STANDARD_TEXT = `The variable ${SECRET} has not been approved for ${HOST} yet, so nothing was sent. An admin approves it with the card posted in this conversation's active thread (or with change_credential (type secret, allow_host)); retry once it is approved.`;
const ADVICE = `An admin can approve ${HOST} for this variable with change_credential (type secret, allow_host); retry the request once it is approved.`;
const PENDING = `The variable ${SECRET} has not been approved for ${HOST} yet, so nothing was sent.`;
const CONCURRENT_TEXT = `${PENDING} Several conversations are active in this channel, so no approval card was posted (the gateway cannot tell which one made this request). ${ADVICE}`;
const OTHER_WORK_TEXT = `${PENDING} Other work is running in this channel besides one conversation (a background job, a memory review, an SSH session or an editor window), so no approval card was posted (the gateway cannot tell which one made this request). ${ADVICE}`;
const NO_TURN_TEXT = `${PENDING} No conversation is active in this channel to post an approval card in, so none was posted. ${ADVICE}`;

type Card = { threadKey: string; authorId: string; durableAction: { threadKey: string; authorId: string; secretName: string; host: string } };
type Reply = { connect: number; status?: number; body: string };

const pki = createCaCertificate({ commonName: "fake public root", days: 30 });
const leaf = issueLeafCertificate({ caCertPem: pki.certPem, caKeyPem: pki.keyPem, hostname: HOST });
let upstreamHits = 0;
const upstream = https.createServer({ key: leaf.keyPem, cert: leaf.certPem }, (_req, res) => {
  upstreamHits += 1;
  res.writeHead(200, { "content-type": "application/json" });
  res.end("{}");
});
const upstreamPort: number = await new Promise((resolve) => upstream.listen(0, "127.0.0.1", () => resolve((upstream.address() as net.AddressInfo).port)));

const bundlePath = path.join(tempDir("cg-shconc-run-"), "egress-ca.pem");
const status = await service.startEgressService({
  log: { log() {}, warn() {} },
  caDir: path.join(tempDir("cg-shconc-ca-"), "egress-ca"),
  socketRoot: trackTempDir(mkdtempSync("/tmp/cgsh-")),
  bundlePath,
  mountpoint: path.join(tempDir("cg-shconc-mp-"), "egress"),
  systemBundle: path.join(tempDir("cg-shconc-sys-"), "none.crt"),
  lookup: async (hostname: string) => {
    if (hostname === HOST) return [{ address: "127.0.0.1", family: 4 }];
    throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  },
  upstreamCa: [pki.certPem],
  allowLoopbackHosts: [HOST],
});

// A conversation variable that is HIDDEN with no approved server: the approval rule.
const entry = await upsertChannelEntry(CHANNEL, { name: CHANNEL, type: "channel", isDM: false, platform: "slack" });
await patchChannelMeta(entry.slug, (existing: Record<string, unknown> | null) => ({
  ...(existing || defaultChannelMeta({ channelId: CHANNEL, name: CHANNEL, type: "channel", isDM: false })),
  allowNetwork: true,
  env: patchChannelEnv({}, { set: { name: SECRET, value: "real-pay-value-concurrent-0001", exposure: "hidden" } }),
}));
const target = await resolveRuntime(entry.slug, { platform: "slack", channelId: CHANNEL, allowNetwork: true }, { settings: SETTINGS });
const bound = await service.ensureChannelEgress(target);
const runEnv = await grants.resolveEgressRunEnv({ meta: await getChannelMeta(entry.slug), channelId: CHANNEL, target });
const PLACEHOLDER: string = runEnv.env[SECRET];

const cards: Card[] = [];
function armRequester() {
  approvals.__resetSecretHostApprovals();
  cards.length = 0;
  approvals.setSecretHostApprovalRequester(async (req: Card) => { cards.push(req); return { allow: false, pending: true }; });
}

// CONNECT through the channel's socket, then one HTTPS request carrying the placeholder.
async function requestWithSecret(): Promise<Reply> {
  const socket = net.connect(bound.socketPath);
  const head: { status: number; rest: Buffer } = await new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    socket.on("error", reject);
    socket.on("connect", () => socket.write(`CONNECT ${HOST}:${upstreamPort} HTTP/1.1\r\nHost: ${HOST}:${upstreamPort}\r\n\r\n`));
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.off("data", onData);
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(buf.toString("latin1"))?.[1]), rest: buf.subarray(end + 4) });
    };
    socket.on("data", onData);
  });
  if (head.status !== 200) return { connect: head.status, body: head.rest.toString() };
  const secure = tls.connect({ socket, servername: HOST, ca: readFileSync(bundlePath, "utf8"), ALPNProtocols: ["http/1.1"] });
  await new Promise((resolve, reject) => { secure.once("secureConnect", resolve); secure.once("error", reject); });
  return new Promise((resolve, reject) => {
    const req = http.request({ createConnection: () => secure, host: HOST, port: upstreamPort, path: "/v1/charge", headers: { authorization: `Bearer ${PLACEHOLDER}` } }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => { secure.destroy(); resolve({ connect: 200, status: res.statusCode, body }); });
    });
    req.on("error", reject);
    req.end();
  });
}

async function waitFor(predicate: () => boolean, what: string) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(10);
  }
}

test("the setup is a hidden conversation variable behind the approval rule", () => {
  assert.equal(status.running, true, status.error);
  assert.match(PLACEHOLDER, /^cgph_c/);
});

test("liveness: a turn is the approval target only when it is the only live work in the channel", () => {
  const C = "C_SHCONC_UNIT";
  const target = (turn: unknown, reason: string) => ({ turn, reason });
  assert.deepEqual(liveness.approvalTurnIn(C), target(null, "no-turn"), "nothing live");
  const job = liveness.markLive({ channelId: C, ownerId: "U_JOB", kind: "job", id: "j1", threadKey: "1796000000.000900" });
  assert.deepEqual(liveness.approvalTurnIn(C), target(null, "no-turn"), "a background job alone is not a turn");
  const apps = liveness.markLive({ channelId: C, ownerId: APPS.ownerId, kind: "turn", id: APPS.threadKey });
  assert.deepEqual(liveness.approvalTurnIn(C), target(null, "other-work"), "one turn beside another thread's job: either could have asked");
  job();
  assert.deepEqual(liveness.approvalTurnIn(C), target(APPS, ""), "one turn alone is the target, as before");
  const again = liveness.markLive({ channelId: C, ownerId: APPS.ownerId, kind: "turn", id: APPS.threadKey });
  assert.deepEqual(liveness.approvalTurnIn(C), target(APPS, ""), "the same thread and owner twice is still one turn");
  const ownJob = liveness.markLive({ channelId: C, ownerId: APPS.ownerId, kind: "job", id: "j-own", threadKey: APPS.threadKey });
  assert.deepEqual(liveness.approvalTurnIn(C), target(APPS, ""), "the turn's own background job (same thread and person) is its own work");
  const strangerJob = liveness.markLive({ channelId: C, ownerId: CONTACT.ownerId, kind: "job", id: "j-other", threadKey: APPS.threadKey });
  assert.deepEqual(liveness.approvalTurnIn(C), target(null, "other-work"), "another person's job, even in the same thread");
  strangerJob();
  const review = liveness.markLive({ channelId: C, kind: "review", id: "review-1" });
  assert.deepEqual(liveness.approvalTurnIn(C), target(null, "other-work"), "a memory review");
  review();
  const threadless = liveness.markLive({ channelId: C, kind: "turn" });
  assert.deepEqual(liveness.approvalTurnIn(C), target(null, "other-work"), "a turn with no thread");
  threadless();
  liveness.__setSshSessionSource(() => [{ channelId: C, userId: APPS.ownerId }]);
  try {
    assert.deepEqual(liveness.approvalTurnIn(C), target(null, "other-work"), "any SSH session, even the turn owner's");
  } finally {
    liveness.__setSshSessionSource(null);
  }
  assert.deepEqual(liveness.approvalTurnIn(C), target(APPS, ""));
  const contact = liveness.markLive({ channelId: C, ownerId: CONTACT.ownerId, kind: "turn", id: CONTACT.threadKey });
  assert.deepEqual(liveness.approvalTurnIn(C), target(null, "concurrent-turns"), "a second turn makes the requester unknown");
  assert.deepEqual(liveness.liveTurnsIn(C).map((t: { threadKey: string }) => t.threadKey).sort(), [APPS.threadKey, CONTACT.threadKey], "one entry per thread and owner");
  apps();
  again();
  ownJob();
  assert.deepEqual(liveness.approvalTurnIn(C), target(CONTACT, ""));
  contact();
  // A turn running with another thread's settings: a job carrying that settings thread is its own.
  const settings = "1796000000.000050";
  const linked = liveness.markLive({ channelId: C, ownerId: APPS.ownerId, kind: "turn", id: APPS.threadKey, threadKey: settings });
  const linkedJob = liveness.markLive({ channelId: C, ownerId: APPS.ownerId, kind: "job", id: "j-linked", threadKey: settings });
  assert.deepEqual(liveness.approvalTurnIn(C), target(APPS, ""));
  linkedJob();
  linked();
  assert.deepEqual(liveness.approvalTurnIn("C_SHCONC_ELSEWHERE"), target(null, "no-turn"));
});

test("ONE live turn: 403 as before, and the card is in that turn's thread under its owner", async () => {
  armRequester();
  const release = liveness.markLive({ channelId: CHANNEL, ownerId: APPS.ownerId, kind: "turn", id: APPS.threadKey });
  try {
    const before = upstreamHits;
    const res = await requestWithSecret();
    assert.equal(res.status, 403);
    assert.deepEqual(JSON.parse(res.body), { error: "secret-refused", detail: STANDARD_TEXT });
    assert.equal(upstreamHits, before, "nothing reached the unapproved server");
    await waitFor(() => cards.length === 1, "the approval card");
    const [card] = cards;
    assert.deepEqual({ threadKey: card.threadKey, authorId: card.authorId }, { threadKey: APPS.threadKey, authorId: APPS.ownerId });
    assert.deepEqual(
      { threadKey: card.durableAction.threadKey, authorId: card.durableAction.authorId, secretName: card.durableAction.secretName, host: card.durableAction.host },
      { threadKey: APPS.threadKey, authorId: APPS.ownerId, secretName: SECRET, host: HOST },
      "the continuation after Allow runs in the requesting thread under its person",
    );
  } finally {
    release();
  }
  // Its own background job (same thread and person) beside it: still that turn's card.
  armRequester();
  const turn = liveness.markLive({ channelId: CHANNEL, ownerId: APPS.ownerId, kind: "turn", id: APPS.threadKey });
  const ownJob = liveness.markLive({ channelId: CHANNEL, ownerId: APPS.ownerId, kind: "job", id: "job-own", threadKey: APPS.threadKey });
  try {
    const res = await requestWithSecret();
    assert.deepEqual(JSON.parse(res.body), { error: "secret-refused", detail: STANDARD_TEXT });
    await waitFor(() => cards.length === 1, "the card beside the turn's own job");
    assert.deepEqual({ threadKey: cards[0].threadKey, authorId: cards[0].authorId }, { threadKey: APPS.threadKey, authorId: APPS.ownerId });
  } finally {
    ownJob();
    turn();
  }
});

test("ONE live turn beside other work (another thread's job, a memory review, an SSH session): no card, and the 403 says why", async () => {
  const others: Array<[string, () => () => void]> = [
    ["another thread's background job", () => liveness.markLive({ channelId: CHANNEL, ownerId: CONTACT.ownerId, kind: "job", id: "job-other", threadKey: CONTACT.threadKey })],
    ["another person's job in the same thread", () => liveness.markLive({ channelId: CHANNEL, ownerId: CONTACT.ownerId, kind: "job", id: "job-same", threadKey: APPS.threadKey })],
    ["a memory review", () => liveness.markLive({ channelId: CHANNEL, kind: "review", id: "review-1" })],
    ["another person's SSH session", () => { liveness.__setSshSessionSource(() => [{ channelId: CHANNEL, userId: CONTACT.ownerId }]); return () => liveness.__setSshSessionSource(null); }],
  ];
  for (const [what, start] of others) {
    armRequester();
    const turn = liveness.markLive({ channelId: CHANNEL, ownerId: APPS.ownerId, kind: "turn", id: APPS.threadKey });
    const stop = start();
    try {
      const before = upstreamHits;
      const res = await requestWithSecret();
      assert.equal(res.status, 403, what);
      assert.deepEqual(JSON.parse(res.body), { error: "secret-refused", detail: OTHER_WORK_TEXT }, what);
      assert.equal(upstreamHits, before, "nothing reached the unapproved server");
      await delay(150);
      assert.equal(cards.length, 0, `no card in the one turn's thread beside ${what}`);
    } finally {
      stop();
      turn();
    }
  }
});

test("TWO live turns in the channel: no card, and the 403 says several conversations are active and how to approve", async () => {
  armRequester();
  const apps = liveness.markLive({ channelId: CHANNEL, ownerId: APPS.ownerId, kind: "turn", id: APPS.threadKey });
  const contact = liveness.markLive({ channelId: CHANNEL, ownerId: CONTACT.ownerId, kind: "turn", id: CONTACT.threadKey });
  try {
    const before = upstreamHits;
    const res = await requestWithSecret();
    assert.equal(res.status, 403);
    assert.deepEqual(JSON.parse(res.body), { error: "secret-refused", detail: CONCURRENT_TEXT });
    assert.equal(upstreamHits, before, "nothing reached the unapproved server");
    await delay(200);
    assert.equal(cards.length, 0, "no card in either thread — the newest turn (Contact) did not necessarily ask");
    // Called directly, the approval module refuses too (it is the authority, not only the 403 text).
    assert.deepEqual(await approvals.requestSecretHostApprovals(
      [{ secretName: SECRET, reason: "approval-required", denied: true, scope: "channel", owner: null, host: HOST }],
      { channelId: CHANNEL, slug: entry.slug, hostname: HOST },
    ), []);
    assert.equal(cards.length, 0);
  } finally {
    contact();
    apps();
  }
  // Once only one turn is left, the next refusal asks in that turn's thread again.
  const only = liveness.markLive({ channelId: CHANNEL, ownerId: CONTACT.ownerId, kind: "turn", id: CONTACT.threadKey });
  try {
    const res = await requestWithSecret();
    assert.deepEqual(JSON.parse(res.body), { error: "secret-refused", detail: STANDARD_TEXT });
    await waitFor(() => cards.length === 1, "the card once one turn is left");
    assert.deepEqual({ threadKey: cards[0].threadKey, authorId: cards[0].authorId }, { threadKey: CONTACT.threadKey, authorId: CONTACT.ownerId });
  } finally {
    only();
  }
});

test("through the service's real hooks, the card follows liveness at refusal time, not a later change", async () => {
  const hooks = service.secretHostApprovalHooks;
  const ctx = { channelId: CHANNEL, slug: entry.slug };
  const refusals = [{ secretName: SECRET, reason: "approval-required", denied: true, scope: "channel", owner: null, host: HOST }];
  // As the proxy does: read approvalUnavailable once, hand it to onApprovalNeeded, and only then
  // let liveness move on (here: synchronously, before the hook's first await resumes).
  async function refuseThen(change: () => void) {
    const unavailable = hooks.approvalUnavailable(ctx);
    const pending = hooks.onApprovalNeeded(refusals, { ctx, hostname: HOST, unavailable });
    change();
    return { unavailable, posted: await pending };
  }

  // Two turns at refusal time, one ends at once: still no card (the 403 said none was posted).
  armRequester();
  const apps = liveness.markLive({ channelId: CHANNEL, ownerId: APPS.ownerId, kind: "turn", id: APPS.threadKey });
  let contact = liveness.markLive({ channelId: CHANNEL, ownerId: CONTACT.ownerId, kind: "turn", id: CONTACT.threadKey });
  try {
    const out = await refuseThen(() => contact());
    assert.equal(out.unavailable, "concurrent-turns");
    assert.deepEqual(out.posted, []);
    assert.equal(cards.length, 0);
  } finally {
    contact();
    apps();
  }

  // One turn at refusal time, a second starts at once: the card is the first turn's (the 403 said
  // a card was posted in this conversation's thread).
  armRequester();
  const only = liveness.markLive({ channelId: CHANNEL, ownerId: APPS.ownerId, kind: "turn", id: APPS.threadKey });
  contact = () => {};
  try {
    const out = await refuseThen(() => { contact = liveness.markLive({ channelId: CHANNEL, ownerId: CONTACT.ownerId, kind: "turn", id: CONTACT.threadKey }); });
    assert.equal(out.unavailable, "");
    assert.equal(cards.length, 1);
    assert.deepEqual({ threadKey: cards[0].threadKey, authorId: cards[0].authorId }, { threadKey: APPS.threadKey, authorId: APPS.ownerId });
  } finally {
    contact();
    only();
  }

  // Without the proxy's answer the hook decides from liveness at the call, before any await.
  armRequester();
  const first = liveness.markLive({ channelId: CHANNEL, ownerId: APPS.ownerId, kind: "turn", id: APPS.threadKey });
  const second = liveness.markLive({ channelId: CHANNEL, ownerId: CONTACT.ownerId, kind: "turn", id: CONTACT.threadKey });
  try {
    const pending = hooks.onApprovalNeeded(refusals, { ctx, hostname: HOST });
    second();
    assert.deepEqual(await pending, []);
    assert.equal(cards.length, 0);
  } finally {
    second();
    first();
  }
});

test("NO live turn (a background job alone): no card, and the 403 says there is no conversation to ask in", async () => {
  armRequester();
  const job = liveness.markLive({ channelId: CHANNEL, ownerId: APPS.ownerId, kind: "job", id: "job-1", threadKey: APPS.threadKey });
  try {
    const res = await requestWithSecret();
    assert.equal(res.status, 403);
    assert.deepEqual(JSON.parse(res.body), { error: "secret-refused", detail: NO_TURN_TEXT });
    await delay(200);
    assert.equal(cards.length, 0);
  } finally {
    job();
  }
});

test.after(async () => {
  approvals.__resetSecretHostApprovals();
  await service.stopEgressService();
  service.__resetEgressService();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});
