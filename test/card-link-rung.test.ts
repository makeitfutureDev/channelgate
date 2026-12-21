// The card link rung (src/platforms/ui-plan.ts): a card whose clicks never arrive on its connection
// (Google Chat over Pub/Sub) is decided through signed, single-use browser links sent privately to
// the one person who may decide it.
//
// What this file pins, and why each one is load-bearing:
//   • planFor reads capabilities only, and only the link-allowing actions take the link rung (a
//     secret input never does)
//   • the `card` token is signed over its record, action, platform and expiry, and its ledger row
//     must be exactly the one minted for it
//   • links reach the person PRIVATELY (their direct message), never the shared space
//   • GET shows the card as its record holds it now and changes NOTHING
//   • POST spends the link once, then the card action router decides as the link's person in the
//     record's own conversation — a form's answers are read against the stored form, the answers
//     become that person's next turn, the shared notice is replaced and every sibling link dies
//   • a submission that is not taken yet spends that link and hands back a fresh one
//   • a link minted for someone the record does not name is refused, and a stranger's bad token is
//     rate-limited like the approval links
//   • the links reach a person known by e-mail through their users/NNN resource name (the only
//     address Chat opens a direct message by), and no link outlives its record
//   • a card link's body is parsed only after its token verifies
//   • the harness-switch ask over Pub/Sub honours "ask" through links, and with links turned off, or
//     a sender no direct message reaches, the turn is never told to ask (failover stays automatic);
//     with links off the connection offers no question forms either
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { randomUUID } from "node:crypto";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { saveSettings } = await load("../src/config/settings.js");
const { setUser, getChannelEntry } = await load("../src/config/store.js");
const { getQuestion } = await load("../src/gateway/questions.js");
const { getApprovalLinkToken } = await load("../src/gateway/approval-link-tokens.js");
const { readEvents } = await load("../src/util/logger.js");
const { createApprovalLinkRouter } = await load("../src/web/routes/approve.js");
const { mintApprovalLinkToken, verifyApprovalLinkToken, buildCardLinks } = await load("../src/web/approval-links.js");
const { CARD_LINK_ACTIONS, cardAllowsLinks, planFor, cardLinkRoute, addCardLinkRoute, cardLinksAvailable, sendCardLinks } = await load("../src/platforms/ui-plan.ts");
const { uiActionButton, uiCard, uiLinkButton, uiTextField } = await load("../src/platforms/ui-intent.ts");
const { QUESTION_SUBMIT_ACTION, QUESTION_CANCEL_ACTION } = await load("../src/platforms/question-forms.ts");
const { HARNESS_SWITCH_ACTION, HARNESS_RETRY_ACTION, harnessSwitchChoices } = await load("../src/platforms/harness-switch-choice.ts");
const { QUEUE_LINK_ACTIONS, queueRef } = await load("../src/platforms/queue-choice.ts");
const { createGoogleChatQueueControls } = await load("../src/platforms/googlechat/queue-controls.js");
const { createGoogleChatHarnessSwitchControls, HARNESS_LINK_SENT_TEXT } = await load("../src/platforms/googlechat/harness-switch-controls.ts");
const { startGoogleChat } = await load("../src/platforms/googlechat/transport.js");
const { createGoogleChatControls } = await load("../src/platforms/googlechat/controls.js");
const { googleChatAdapter } = await load("../src/platforms/googlechat.js");
const { googleChatConnectionCapabilities } = await load("../src/config/chat-config/googlechat-connection.ts");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
const { createIngest } = await load("../src/platforms/ingest.js");
const { createLoginLimiter } = await load("../src/web/security.js");
const { platformSupports } = await load("../src/platforms/registry.js");

const log = { error() {}, warn() {}, info() {}, log() {} };
const PUBSUB = googleChatConnectionCapabilities(googleChatAdapter.capabilities, { connection: "pubsub", subscription: "projects/p/subscriptions/s" });
const HTTP = googleChatConnectionCapabilities(googleChatAdapter.capabilities, { connection: "http", endpointUrl: "https://cl.example/api/googlechat/events" });

const app = express();
app.use("/approve", createApprovalLinkRouter({ slack: null }));
const server = await new Promise<any>((resolve) => { const instance = app.listen(0, "127.0.0.1", () => resolve(instance)); });
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());
saveSettings({ publicUrl: base, approvalLinks: "auto" });

async function until(predicate: () => unknown, what: string) {
  for (let count = 0; count < 1500; count++) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`never reached: ${what}`);
}
const linksIn = (text: string) => [...String(text || "").matchAll(/• \*(.+?)\* — (\S+)/g)].map((m) => ({ label: m[1], url: m[2] }));
const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);
const get = (url: string) => fetch(url, { redirect: "manual" });
const post = (url: string, fields: [string, string][] = []) => fetch(url, { method: "POST", redirect: "manual",
  headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
const formAction = (html: string) => /<form method="post" action="([^"]+)"/.exec(html)?.[1] || "";
// The real Google Chat connector's rule (googlechat/connector.js openDm): a direct message opens only
// by a users/NNN resource name; an e-mail, the gateway's usual id for a person, opens nothing.
const realOpenDm = async (user: string) => (/^users\/[A-Za-z0-9_-]+$/.test(String(user)) ? `spaces/DM${String(user).slice(6)}` : "");

// ── the plan ──────────────────────────────────────────────────────────────────────────────────
test("planFor reads capabilities only: clicks inline (or a dialog), links where none arrive and the card allows them, else text", () => {
  const ask = (action: string, extra: Record<string, unknown> = {}) => uiCard({ ref: "r-1", title: "T", text: "words", actions: [uiActionButton({ action, label: "Go", ...extra })] });
  const questions = ask(QUESTION_SUBMIT_ACTION, { submitsInputs: true });
  assert.equal(planFor(HTTP, questions), "inline");
  assert.equal(planFor({ ...HTTP, modals: true }, ask(QUESTION_SUBMIT_ACTION, { opens: "dialog" })), "dialog");
  assert.equal(planFor({ buttons: true, modals: false }, ask(QUESTION_SUBMIT_ACTION, { opens: "dialog" })), "inline");
  assert.equal(planFor(PUBSUB, questions), "link");
  assert.equal(planFor({ ...PUBSUB, cardLinks: false }, questions), "text", "no link rung on this connection");
  assert.equal(planFor(PUBSUB, ask("approval.respond")), "text", "an action that allows no link");
  assert.equal(planFor(PUBSUB, uiCard({ title: "T", text: "words", actions: [uiLinkButton({ label: "Open", url: "https://x.example" })] })), "inline", "nothing to decide");
  assert.equal(planFor({ richCards: "none" }, uiCard({ title: "T", text: "words" })), "text");
  assert.equal(planFor(null, questions), "text");
  // A card with no record, and a (future) secret input, never travel as links.
  assert.equal(cardAllowsLinks(uiCard({ title: "T", text: "words", actions: [uiActionButton({ action: QUESTION_SUBMIT_ACTION, label: "Go" })] })), false);
  const secret = { ...uiCard({ ref: "r-1", title: "T", text: "w", fields: [uiTextField({ id: "t1", label: "Key" })], actions: [uiActionButton({ action: QUESTION_SUBMIT_ACTION, label: "Go" })] }) };
  secret.fields = [{ ...secret.fields[0], secret: true }];
  assert.equal(cardAllowsLinks(secret), false);
  assert.equal(planFor(PUBSUB, secret), "text");
  // The link-allowing actions are their owners' own names.
  assert.deepEqual([...CARD_LINK_ACTIONS].sort(), [QUESTION_SUBMIT_ACTION, QUESTION_CANCEL_ACTION, HARNESS_SWITCH_ACTION, HARNESS_RETRY_ACTION, ...QUEUE_LINK_ACTIONS].sort());
  assert.throws(() => addCardLinkRoute({}, { actions: ["approval.respond"], open: () => null, transport: () => ({}) }), /allows no links/);
  assert.equal(cardLinkRoute(null, QUESTION_SUBMIT_ACTION), null);
  assert.equal(cardLinksAvailable(HTTP), false);
  assert.equal(cardLinksAvailable(PUBSUB), true);
});

// ── the token ─────────────────────────────────────────────────────────────────────────────────
test("a card token is signed over its record, action, platform and expiry; the old kinds are unchanged", () => {
  const minted = mintApprovalLinkToken({ id: "A:1.b", kind: "card", action: "questions.submit", scope: "googlechat" });
  const verified = verifyApprovalLinkToken(minted.token);
  assert.equal(verified.ok, true);
  assert.deepEqual([verified.claims.kind, verified.claims.id, verified.claims.action, verified.claims.scope], ["card", "A:1.b", "questions.submit", "googlechat"]);
  const parts = minted.token.split(".");
  assert.equal(parts[2], "c");
  // Another action, another platform or a re-encoded record: the signature no longer holds.
  for (const [index, value] of [[3, Buffer.from("harness.switch").toString("base64url")], [4, "slack"], [1, Buffer.from("other").toString("base64url")]] as [number, string][]) {
    const edited = [...parts]; edited[index] = value;
    assert.equal(verifyApprovalLinkToken(edited.join(".")).reason, "bad-signature");
  }
  assert.throws(() => mintApprovalLinkToken({ id: "r", kind: "card", action: "Not An Action", scope: "googlechat" }), /card link action/);
  assert.throws(() => mintApprovalLinkToken({ id: "r", kind: "card", action: "questions.submit", scope: "google.chat" }), /platform/);
  assert.throws(() => mintApprovalLinkToken({ id: "r", kind: "nope", action: "approve" }), /unknown approval link kind/);
  const approval = verifyApprovalLinkToken(mintApprovalLinkToken({ id: "abc-123", action: "approve", scope: "once" }).token);
  assert.deepEqual([approval.ok, approval.claims.kind, approval.claims.id], [true, "approval", "abc-123"]);
  // No base, no record, no person: no link.
  assert.deepEqual(buildCardLinks({ baseUrl: "", platform: "googlechat", ref: "r", requester: "u", choices: [{ action: "questions.submit", label: "x" }] }), []);
  assert.deepEqual(buildCardLinks({ baseUrl: base, platform: "googlechat", ref: "r", requester: "", choices: [{ action: "questions.submit", label: "x" }] }), []);
});

// ── ask_questions over Pub/Sub, through the real transport and the page ───────────────────────
const BOT = { name: "users/clbot", type: "BOT" };
const ana = { email: "ana@cl.example", name: "users/9101" }, bob = { email: "bob@cl.example", name: "users/9102" };
await setUser(ana.email, { name: "Ana", approved: true, googleChatUserName: ana.name });
await setUser(bob.email, { name: "Bob", approved: true, googleChatUserName: bob.name });
const QUESTIONS = { title: "Release plan", questions: [
  { id: "env", prompt: "Which environment?", type: "single", allowCustom: false, options: [{ label: "Staging", value: "stg" }, { label: "Production", value: "prod" }] },
  { id: "checks", prompt: "Which checks?", type: "multi", required: false, options: [{ label: "Unit", value: "unit" }, { label: "Live", value: "live" }] },
  { id: "notes", prompt: "Anything else?", type: "text" },
] };

async function pubsubChat(t: any) {
  const space = `spaces/CL${randomUUID().replace(/-/g, "").slice(0, 12)}`, thread = `${space}/threads/work`, channelId = `gchat:${space}`;
  const SPACE = { name: space, displayName: "Card links", spaceType: "SPACE" };
  const posted: any[] = [], cards: any[] = [], updated: any[] = [], seen: any[] = [], dms: any[] = [];
  const connector: any = { platform: "googlechat", botUserId: BOT.name, capabilities: PUBSUB,
    api: { listMembers: async () => [{ id: ana.name, email: ana.email }, { id: bob.name, email: bob.email }], getSpace: async () => SPACE },
    async post(payload: any) {
      (String(payload.conversationId).startsWith("spaces/DM") ? dms : posted).push(payload);
      return { conversationId: space, messageId: `${space}/messages/post-${posted.length + dms.length}`, threadKey: payload.threadKey || "" };
    },
    async postCard(payload: any) { cards.push(payload); return { conversationId: space, messageId: `${space}/messages/card-${cards.length}`, threadKey: payload.threadKey || "" }; },
    async updateCard(payload: any) { updated.push(payload); },
    async edit() {}, async remove() {},
    async directory() { return { map: new Map(), maxWords: 1 }; },
    openDm: realOpenDm,
  };
  registerTransport("googlechat", { snapshot: () => ({ connected: true }), getConnector: () => connector });
  const controls = createGoogleChatControls({ connector, authorize: async () => assert.fail("no workspace access"), log });
  const ingest = createIngest({ connector, log, queueMemoryReview: () => {}, onCommand: controls.onCommand, controls: controls.conversation, queueNotice: controls.queueNotice,
    harnessSwitch: controls.harnessSwitch, run: async (args: any) => { seen.push(args); return { content: `answer to ${args.text}`, engine: "claude" }; } });
  const transport = await startGoogleChat({ subscription: `projects/cg-test/subscriptions/cl-${randomUUID().slice(0, 8)}`, capabilities: PUBSUB,
    onMessage: (message: any, context: any) => ingest(message, context), onCard: controls.onCard, log,
    deps: { auth: { token: async () => "t" }, api: {}, connector, puller: { start() {}, async stop() {} } } });
  t.after(async () => { unregisterTransport("googlechat"); await transport.stop(); });
  await transport.onEvent({ chat: { messagePayload: { space: SPACE, message: { name: `${space}/messages/${randomUUID().slice(0, 8)}`, text: "@Bot plan the release", argumentText: " plan the release",
    sender: { name: ana.name, email: ana.email, displayName: ana.email, type: "HUMAN" }, thread: { name: thread }, annotations: [{ type: "USER_MENTION", userMention: { user: BOT } }] } } } });
  await until(() => seen.length === 1, "the opening turn");
  const entry = await getChannelEntry(channelId);
  return { connector, controls, posted, cards, updated, seen, dms, space, thread, channelId, context: { channelId, threadKey: seen[0].threadKey, authorId: ana.email, slug: entry.slug } };
}

test("Google Chat over Pub/Sub: ask_questions sends the form privately as links; the page decides as the requester, once", async (t) => {
  const h = await pubsubChat(t);
  const before = h.posted.length;
  const record = await h.connector.askQuestions(h.context, QUESTIONS);
  assert.equal(h.cards.length, 0, "no card: its Submit could never arrive");
  // The links went to the requester alone, by direct message; the thread only says they were sent.
  assert.equal(h.dms.length, 1);
  // Ana is known by e-mail; her direct message is opened by the resource name the transport recorded.
  assert.equal(h.dms[0].conversationId, "spaces/DM9101");
  const links = linksIn(h.dms[0].text);
  assert.deepEqual(links.map((link) => link.label), ["Answer the questions", "Cancel the questions"]);
  assert.ok(links.every((link) => link.url.startsWith(`${base}/approve/`)));
  assert.equal(h.posted.length, before + 1);
  const notice = h.posted.at(-1);
  assert.equal(notice.threadKey, h.thread);
  assert.match(notice.text, /Release plan\*\nQuestions are waiting for an answer\. A private link to answer them was sent to Ana by direct message\./);
  assert.ok(!h.posted.some((item) => /\/approve\//.test(item.text)), "never a link in the shared space");
  assert.equal(record.messageTs, `${h.space}/messages/post-${h.posted.length + h.dms.length}`);
  const [answer, cancel] = links.map((link) => link.url);

  // GET shows the form and changes nothing, however often it is opened.
  for (let i = 0; i < 2; i++) {
    const page = await get(answer);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("cache-control"), "no-store, max-age=0");
    const html = await page.text();
    assert.match(html, /<h1>Release plan<\/h1>/);
    assert.match(html, /<input type="radio" name="c0" value="0" required> Staging/);
    assert.match(html, /<input type="checkbox" name="c1" value="1"> Live/);
    assert.match(html, /<textarea name="t2"/);
    assert.match(html, /<dt>For<\/dt><dd>Ana<\/dd>/);
    assert.equal(formAction(html), tokenOf(answer));
  }
  assert.equal(getQuestion(record.id).status, "pending");
  assert.equal(getApprovalLinkToken(verifyApprovalLinkToken(tokenOf(answer)).claims.nonce).usedAt, 0);
  const cancelPage = await (await get(cancel)).text();
  assert.doesNotMatch(cancelPage, /<input|<textarea/, "Cancel submits no inputs");
  assert.match(cancelPage, /Which environment\?/);

  // A body past the bound is refused once the link verifies, and leaves the link unused.
  assert.equal((await post(answer, [["t2", "x".repeat(300 * 1024)]])).status, 413);
  assert.equal(getApprovalLinkToken(verifyApprovalLinkToken(tokenOf(answer)).claims.nonce).usedAt, 0);
  // A submission that leaves a required question open: that link is spent, a fresh one comes back with the reason.
  const first = await post(answer, [["c0", "1"]]);
  assert.equal(first.status, 422);
  const again = await first.text();
  assert.match(again, /still open: 3/);
  assert.match(again, /<input type="radio" name="c0" value="1" checked required> Production/, "the saved draft is filled in");
  const fresh = formAction(again);
  assert.ok(fresh && fresh !== tokenOf(answer));
  assert.equal((await post(answer, [["c0", "1"], ["t2", "go"]])).status, 410, "the spent link works exactly once");
  // A choice the form does not offer is refused against the stored form.
  const offered = await post(`${base}/approve/${fresh}`, [["c0", "7"], ["t2", "go"]]);
  assert.equal(offered.status, 422);
  const last = formAction(await offered.text());

  // The real answers: the form closes, the answers run as Ana's next turn, the notice is replaced.
  const done = await post(`${base}/approve/${last}`, [["c0", "1"], ["c1", "0"], ["c1", "1"], ["t2", "ship it"], ["ignored", "x"]]);
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Answers submitted/);
  assert.equal(getQuestion(record.id).status, "submitted");
  assert.deepEqual(getQuestion(record.id).answers.checks.values, ["unit", "live"]);
  await until(() => h.seen.length === 2, "the continuation turn");
  assert.equal(h.seen[1].authorId, ana.email);
  assert.equal(h.seen[1].threadKey, h.thread);
  assert.match(h.seen[1].text, /Which environment\?\nAnswer: Production/);
  assert.equal(h.updated.at(-1).messageId, record.messageTs);
  assert.match(JSON.stringify(h.updated.at(-1).card), /Answers submitted/);
  // Every sibling link died with the decision.
  assert.equal((await get(cancel)).status, 410);
  const event = readEvents({ limit: 60 }).find((row: any) => row.event === "card_resolved_by_link" && row.approvalId === record.id && row.final === true);
  assert.equal(event?.author, ana.email);
  assert.equal(event?.platform, "googlechat");
});

test("a card link is honoured only for the person its record names, and the Cancel link cancels", async (t) => {
  const h = await pubsubChat(t);
  const record = await h.connector.askQuestions(h.context, QUESTIONS);
  // A link minted for someone the record does not name (never sent by the gateway) is refused.
  const [stranger] = buildCardLinks({ baseUrl: base, platform: "googlechat", ref: record.id, requester: bob.email,
    choices: [{ action: QUESTION_CANCEL_ACTION, label: "Cancel" }] });
  assert.equal((await get(stranger.url)).status, 403);
  assert.equal((await post(stranger.url)).status, 403);
  assert.equal(getApprovalLinkToken(verifyApprovalLinkToken(stranger.token).claims.nonce).usedAt, 0, "a refusal never spends a link");
  assert.equal(getQuestion(record.id).status, "pending");
  // A link for another platform's connection (none is live) is not served, and not spent.
  const [elsewhere] = buildCardLinks({ baseUrl: base, platform: "msteams", ref: record.id, requester: ana.email, choices: [{ action: QUESTION_CANCEL_ACTION, label: "Cancel" }] });
  assert.equal((await get(elsewhere.url)).status, 503);
  const cancel = linksIn(h.dms[0].text)[1].url;
  const response = await post(cancel);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Questions cancelled/);
  assert.equal(getQuestion(record.id).status, "cancelled");
  assert.equal((await get(linksIn(h.dms[0].text)[0].url)).status, 410);
});

test("a card link's body is read only once its token verifies: a stranger's body is never parsed", async (t) => {
  const own = express();
  own.use("/approve", createApprovalLinkRouter({ slack: null, limiter: createLoginLimiter({ freeAttempts: 50 }) }));
  own.use((error: any, _req: any, res: any, _next: any) => res.status(error?.status || 500).end());
  const listening = await new Promise<any>((resolve) => { const instance = own.listen(0, "127.0.0.1", () => resolve(instance)); });
  t.after(() => listening.close());
  const at = `http://127.0.0.1:${listening.address().port}/approve`;
  // A body past the parser's bound: parsed first, it would answer 413; refused first, the junk token is 404.
  const huge: [string, string][] = [["t2", "x".repeat(300 * 1024)]];
  assert.equal((await post(`${at}/2.x.c.x.x.x.x.x`, huge)).status, 404);
  const forged = mintApprovalLinkToken({ id: randomUUID(), kind: "card", action: QUESTION_SUBMIT_ACTION, scope: "googlechat", secret: "not-the-gateway" });
  assert.equal((await post(`${at}/${forged.token}`, huge)).status, 404);
});

test("with approval links turned off, a Pub/Sub connection offers neither card links nor question forms", async (t) => {
  registerTransport("googlechat", { snapshot: () => ({ connected: true }), getConnector: () => ({ platform: "googlechat", capabilities: PUBSUB }) });
  t.after(() => { unregisterTransport("googlechat"); saveSettings({ approvalLinks: "auto" }); });
  assert.equal(platformSupports("googlechat", "cardLinks"), true);
  assert.equal(platformSupports("googlechat", "questionForms"), true);
  saveSettings({ approvalLinks: "off" });
  // The tool is not registered and the manual page is dropped (both read questionForms).
  assert.equal(platformSupports("googlechat", "cardLinks"), false);
  assert.equal(platformSupports("googlechat", "questionForms"), false);
  assert.equal(platformSupports("googlechat", "scheduledQuestionForms"), false);
});

test("a stranger's bad card tokens count against the same per-client limiter", async (t) => {
  // Its own router and limiter, so the backoff it earns holds no other test back.
  const own = express();
  own.use("/approve", createApprovalLinkRouter({ slack: null, limiter: createLoginLimiter({ freeAttempts: 3, baseDelayMs: 60_000, maxDelayMs: 60_000 }) }));
  const listening = await new Promise<any>((resolve) => { const instance = own.listen(0, "127.0.0.1", () => resolve(instance)); });
  t.after(() => listening.close());
  const forged = mintApprovalLinkToken({ id: randomUUID(), kind: "card", action: QUESTION_SUBMIT_ACTION, scope: "googlechat", secret: "not-the-gateway" });
  const statuses = [];
  for (let i = 0; i < 5; i++) statuses.push((await get(`http://127.0.0.1:${listening.address().port}/approve/${forged.token}`)).status);
  assert.deepEqual(statuses.slice(0, 3), [404, 404, 404]);
  assert.equal(statuses.at(-1), 429);
});

// ── the harness-switch ask over Pub/Sub ───────────────────────────────────────────────────────
test("Google Chat over Pub/Sub: the harness-switch ask goes to the sender as links, and a link re-runs the message once", async (t) => {
  const posted: any[] = [], dms: any[] = [], updated: any[] = [], reruns: any[] = [];
  const space = `spaces/HS${randomUUID().replace(/-/g, "").slice(0, 10)}`, thread = `${space}/threads/t`;
  const connector: any = { platform: "googlechat", capabilities: PUBSUB,
    rerunTurn: (run: any) => { reruns.push(run); return { accepted: true }; },
    async post(payload: any) { (String(payload.conversationId).startsWith("spaces/DM") ? dms : posted).push(payload); return { messageId: `${space}/messages/m${posted.length + dms.length}` }; },
    async postCard() { assert.fail("no card over Pub/Sub"); },
    async updateCard(payload: any) { updated.push(payload); },
    async updateUi(payload: any) { updated.push(payload); },
    openDm: realOpenDm,
  };
  registerTransport("googlechat", { snapshot: () => ({ connected: true }), getConnector: () => connector });
  t.after(() => unregisterTransport("googlechat"));
  const controls = createGoogleChatHarnessSwitchControls({ connector, log });
  // The sender as a Pub/Sub message names them: the e-mail, and the users/NNN it carries (events.js).
  const message = { conversationId: `gchat:${space}`, rawConversationId: space, threadKey: thread, userId: ana.email, raw: { senderName: ana.name } };
  assert.equal(controls.available(message), true, "the ask is honoured through links");
  // A sender no direct message can reach (no resource name known), or no message at all: the turn
  // is never told to ask, so failover stays automatic instead of dead-ending on an unsent link.
  assert.equal(controls.available({ ...message, userId: "carol@cl.example", raw: {} }), false);
  assert.equal(controls.available(), false);
  const ask = { failedEngine: "claude", otherEngine: "codex", kind: "usage_limit", transientRetries: 0, bothFailed: false, fallbackError: "", alsoFailed: [] };
  const choiceId = harnessSwitchChoices.create({ platform: "googlechat", message, sessionKey: thread, ask, replay: { payload: {} } });
  const shown = await controls.notice({ message, choiceId, ask, text: "⚠️ It failed." });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].text, `⚠️ It failed.\n\n${HARNESS_LINK_SENT_TEXT}`);
  assert.equal(dms.length, 1);
  assert.equal(dms[0].conversationId, "spaces/DM9101", "the links reach the sender by their resource name");
  const links = linksIn(dms[0].text);
  assert.equal(links.length, 2);
  // No link outlives the choice it decides (choices wait 15 minutes; links would last 30).
  const record = harnessSwitchChoices.get(choiceId);
  assert.ok(links.every((link) => verifyApprovalLinkToken(tokenOf(link.url)).claims.expiresAt <= record.expiresAt));
  assert.match(dms[0].text, /expires in about 15 minutes/);
  assert.match(links[0].label, /^Switch to /);
  const page = await (await get(links[0].url)).text();
  assert.match(page, /Nothing ran for your message/);
  assert.equal(reruns.length, 0, "opening the page ran nothing");
  const done = await post(links[0].url);
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Switching this thread to/);
  assert.equal(reruns.length, 1);
  assert.deepEqual(reruns[0].choice, { engine: "codex", switch: true });
  assert.equal(updated.at(-1).messageId, shown.messageId, "the thread's notice reads as the outcome");
  assert.match(updated.at(-1).text, /Switching this thread to/);
  assert.equal(updated.at(-1).card, null);
  assert.equal((await post(links[1].url)).status, 410, "the other move died with the decision");
  assert.equal(reruns.length, 1);

  // Links turned off: the turn is never told to ask, so failover stays automatic.
  saveSettings({ approvalLinks: "off" });
  try { assert.equal(controls.available(message), false); } finally { saveSettings({ approvalLinks: "auto" }); }
  // Over the endpoint connection the card is clickable again.
  connector.capabilities = HTTP;
  assert.equal(controls.available(), true);
});

// The lifetime and the mint read ONE clock. Read twice, a link expired later than its record by the
// milliseconds between the two readings (seen as a rare failure of the test above on a loaded
// machine). Here every clock reading is 7 ms after the one before.
test("no card link outlives its record, however far the clock moves while the links are minted", async (t) => {
  const dms: any[] = [];
  const connector: any = { platform: "googlechat", capabilities: PUBSUB, openDm: realOpenDm,
    async post(payload: any) { dms.push(payload); return { messageId: "spaces/DM1/messages/m1" }; } };
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => (clock += 7);
  t.after(() => { Date.now = realNow; });
  const recordExpiresAt = clock + 15 * 60 * 1000;
  const sent = await sendCardLinks(connector, { platform: "googlechat", conversationId: "gchat:spaces/CLK1", threadKey: "spaces/CLK1/threads/t",
    ref: `clock-${randomUUID()}`, requester: "users/9201", expiresAt: recordExpiresAt, title: "Harness choice",
    choices: [{ action: HARNESS_SWITCH_ACTION, label: "Switch" }, { action: HARNESS_RETRY_ACTION, label: "Retry" }] });
  Date.now = realNow;
  assert.equal(sent, 2);
  const links = linksIn(dms[0].text);
  assert.equal(links.length, 2);
  for (const link of links) {
    const expiresAt = verifyApprovalLinkToken(tokenOf(link.url)).claims.expiresAt;
    assert.ok(expiresAt <= recordExpiresAt, `the link expires ${expiresAt - recordExpiresAt} ms after its record`);
  }
});

test("Google Chat over Pub/Sub: a queued message keeps the plain line, and its sender gets Steer and Cancel as single-use links", async (t) => {
  const posted: any[] = [], dms: any[] = [], steered: any[] = [];
  const space = `spaces/QL${randomUUID().replace(/-/g, "").slice(0, 10)}`, thread = `${space}/threads/t`, conversationId = `gchat:${space}`;
  const eventId = `${space}/messages/waiting.1`;
  const row = { status: "queued", conversationId, sessionKey: thread, authorId: ana.email };
  const connector: any = { platform: "googlechat", capabilities: PUBSUB,
    async post(payload: any) { (String(payload.conversationId).startsWith("spaces/DM") ? dms : posted).push(payload); return { messageId: `${space}/messages/m${posted.length + dms.length}` }; },
    async postCard() { assert.fail("no card over Pub/Sub"); },
    async updateCard() {},
    openDm: realOpenDm,
    queuedEvent: ({ kind, eventId: id }: any) => (kind === "chat" && id === eventId ? row : null),
    cancelQueuedEvent: () => (row.status === "queued" ? ((row.status = "done"), true) : false),
    queuedAhead: () => (row.status === "queued" ? [] : null),
    prioritizeQueuedEvent: () => true,
  };
  registerTransport("googlechat", { snapshot: () => ({ connected: true }), getConnector: () => connector });
  t.after(() => unregisterTransport("googlechat"));
  const conversation = { steerState: () => "own", steer: (input: any) => { steered.push(input); return "steered"; } };
  const queue = createGoogleChatQueueControls({ connector, conversation, log });
  const message = { conversationId, rawConversationId: space, threadKey: thread, userId: ana.email, raw: { senderName: ana.name } };
  const shown = await queue.notice({ message, position: 1, queuedEvent: { kind: "chat", eventId }, isQueued: () => true });
  assert.equal(shown, false, "the plain 'Queued in this session' line is posted by the ingest, not a card");
  assert.equal(dms.length, 1);
  assert.equal(dms[0].conversationId, "spaces/DM9101", "the links reach the sender privately");
  const links = linksIn(dms[0].text);
  assert.deepEqual(links.map((link) => link.label), ["Steer Conversation", "Cancel Request"], "Added to queue needs no link");
  assert.equal(verifyApprovalLinkToken(tokenOf(links[0].url)).claims.id, queueRef({ kind: "chat", eventId }));
  assert.match(await (await get(links[1].url)).text(), /Your message is queued/);
  assert.equal(row.status, "queued", "opening the page decided nothing");
  const done = await post(links[1].url);
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Queued message cancelled/);
  assert.equal(row.status, "done");
  assert.equal((await post(links[1].url)).status, 410, "a link is single use");
  assert.equal((await post(links[0].url)).status, 410, "the other link died with the decision");
  assert.equal(steered.length, 0);
});
