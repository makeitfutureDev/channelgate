// The voice-call panel of the versioned dashboard release (ui/activity/call-overlay.ts and its
// AudioWorklet ui/activity/call-worklet.ts), in a real Chromium under the release page's exact
// policy, against a fake call manager behind the real call routes and a fake microphone (an
// oscillator's MediaStream, so the real worklet captures real audio):
//   - start (the microphone accepted), mute, a voice mute lifted by the button, switch and hang up;
//     the microphone declined; the stream's events render; leaving the page sends the keepalive
//     notice with the CSRF token in its header;
//   - the worklet loads from /ui/<rev>/ and captures, with no policy violation;
//   - a call target of each chat system (`?call=`) is accepted for its owner;
//   - the panel's words name no chat system.
// The page is a test harness in the release (the Activity page composes the panel in a later
// slice): the chrome, the panel and its Call button in the header.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { getChannelEntry, upsertChannelEntry } = await import("../src/config/store.js");
const { recordPlatformThreadRequest } = await import("../src/gateway/platform-threads.js");
const { activityApp, cspCollector, launchBrowser, OWNERS, overlaySource } = await import("./ui-browser-fixture.ts");

type Owner = "slack" | "teams" | "gchat";
const OWNER_IDS: Record<Owner, string> = { slack: OWNERS.slack, teams: OWNERS.teams, gchat: OWNERS.gchat };
const TEAMS_CHANNEL = "teams:19:call@thread.tacv2", TEAMS_THREAD = "1700000000000";
const SPACE = "gchat:spaces/CALL", SPACE_THREAD = "spaces/CALL/threads/T1";
const TARGETS: Record<Owner, { channelId: string; threadTs: string }> = {
  slack: { channelId: "C_CALL", threadTs: "1700000000.000100" },
  teams: { channelId: TEAMS_CHANNEL, threadTs: TEAMS_THREAD },
  gchat: { channelId: SPACE, threadTs: SPACE_THREAD },
};
const FOOTER = "Everything said is logged into the conversation the call is in. Say which conversation to open, or ask what you are working on.";
const CHAT_NAMES = /slack|teams|google\s*chat|googlechat/i;

beforeEach(() => {
  for (const table of ["users", "activity_sessions"]) getDb().exec(`DELETE FROM ${table}`);
});

// The Teams and Google Chat threads the targets name, known to the gateway's thread index (a call
// target's thread is checked against it).
async function knownThreads() {
  for (const [channelId, name, threadKey, messageId, userId] of [
    [TEAMS_CHANNEL, "finance", TEAMS_THREAD, TEAMS_THREAD, OWNERS.teams],
    [SPACE, "launch", SPACE_THREAD, "spaces/CALL/messages/M1", OWNERS.gchat],
  ]) {
    await upsertChannelEntry(channelId, { name, type: "channel" });
    const entry = await getChannelEntry(channelId);
    assert.ok(recordPlatformThreadRequest({ channelId, slug: entry.slug, threadKey, messageId, userId, title: "Release plan", opened: true, threaded: true }));
  }
}

// The harness page: the Activity chrome, the call panel and its button, a launch target opened from
// boot.voice.callTarget, and the panel's handle for the test.
const HARNESS = `import { activitySurface } from "../../kit/page.js";
import { mountChrome } from "../chrome.js";
import { mountCallOverlay } from "../call-overlay.js";
const surface = activitySurface();
const chrome = mountChrome(document.getElementById("cg-app"), surface);
const call = mountCallOverlay(document.body, surface);
chrome.header.insertBefore(call.button, chrome.header.querySelector("#nav-toggle"));
globalThis.__call = call;
const launch = surface.boot.voice && surface.boot.voice.callTarget;
if (launch && launch.channelId) void call.open(launch);
document.documentElement.dataset.ready = "1";
`;
const PAGE = { view: "activity", label: "Activity", order: 10, paths: [""], requires: ["voiceCalls"], entry: "activity/pages/call-harness.js",
  styles: ["kit/kit.css", "activity/call-overlay.css", "activity/chrome.css"] };
const source = () => overlaySource({ files: { "activity/pages/call-harness.js": HARNESS }, activity: [PAGE] });

// A call manager that records what the routes ask of it and lets the test push stream events.
function fakeCalls() {
  let next = 0;
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const bindings = new Map<string, unknown>();
  const log = { starts: [] as any[], audio: 0, ends: [] as string[], suspended: [] as string[], switches: [] as any[], unmutes: [] as string[] };
  const bound = (target: { channelId: string; threadTs: string }, name: string) => target.channelId
    ? { channelId: target.channelId, channelName: name, threadTs: target.threadTs, title: target.threadTs ? "Release plan" : "", topLevel: !target.threadTs } : null;
  const manager = {
    async start(request: any) {
      log.starts.push(request);
      const id = `call-${++next}`;
      bindings.set(id, bound(request, "Planning room"));
      return { id, provider: "gemini", bound: bindings.get(id) };
    },
    subscribe(callId: string, _ownerId: string, listener: (event: unknown) => void) {
      if (!callId.startsWith("call-")) throw Object.assign(new Error("no such call"), { status: 404 });
      const set = listeners.get(callId) ?? new Set();
      listeners.set(callId, set);
      set.add(listener);
      listener({ type: "state", status: "connecting", bound: bindings.get(callId) ?? null, muted: false, listening: false,
        transcript: [{ who: "agent", text: "Hello, what are we working on?", ms: 1 }], tasks: [] });
      return () => set.delete(listener);
    },
    audio() { log.audio++; return true; },
    async end(callId: string) { log.ends.push(callId); return true; },
    suspend(callId: string) { log.suspended.push(callId); return true; },
    unmute(callId: string) { log.unmutes.push(callId); return { muted: false }; },
    heartbeat() { return true; },
    async switchConversation(callId: string, _ownerId: string, target: any) {
      log.switches.push(target);
      bindings.set(callId, bound(target, "Release room"));
      return { id: callId, bound: bindings.get(callId), switched: true };
    },
    async offer() { return { sdp: "" }; },
  };
  const emit = (callId: string, event: unknown) => { for (const listener of listeners.get(callId) ?? []) listener(event); };
  return { manager, log, emit };
}

// A microphone that the test accepts or declines, and a record of every AudioWorklet module load.
async function fakeMicrophone(page: any) {
  await page.addInitScript(() => {
    const scope = globalThis as any;
    scope.__mic = { mode: "accept", asked: 0 };
    scope.__worklets = [];
    if (!scope.navigator.mediaDevices) Object.defineProperty(scope.navigator, "mediaDevices", { value: {}, configurable: true });
    scope.navigator.mediaDevices.getUserMedia = async () => {
      scope.__mic.asked++;
      if (scope.__mic.mode === "decline") throw new DOMException("Permission denied", "NotAllowedError");
      const context = new scope.AudioContext();
      const tone = context.createOscillator();
      const out = context.createMediaStreamDestination();
      tone.connect(out);
      tone.start();
      return out.stream;
    };
    const addModule = scope.AudioWorklet.prototype.addModule;
    scope.AudioWorklet.prototype.addModule = function (url: string, options: unknown) {
      const loading = addModule.call(this, url, options);
      loading.then(() => scope.__worklets.push({ url, ok: true }), (error: unknown) => scope.__worklets.push({ url, ok: false, error: String(error) }));
      return loading;
    };
  });
}

async function signedIn(browser: any, f: Awaited<ReturnType<typeof activityApp>>, owner: Owner) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const requests: { path: string; method: string; headers: Record<string, string> }[] = [];
  // The context's, so a request sent while the page is left is seen too.
  context.on("request", (request: any) => requests.push({ path: new URL(request.url()).pathname + new URL(request.url()).search, method: request.method(), headers: request.headers() }));
  const csp = await cspCollector(page);
  await fakeMicrophone(page);
  await page.goto(await f.link(owner));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  await page.waitForFunction(() => globalThis.document.documentElement.dataset.ready === "1");
  return { context, page, errors, csp, requests, home: page.url() };
}

const bootOf = (page: any) => page.evaluate(() => JSON.parse(globalThis.document.getElementById("cg-boot")!.textContent!));
const until = async (check: () => boolean, what: string) => {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
};

test("the call panel in the release: start, mute, a voice mute, switch, the stream's events and hang up; a declined microphone; the worklet captures under the release policy", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  await knownThreads();
  const calls = fakeCalls();
  const f = await activityApp(t, { source: source(), options: { calls: calls.manager } });
  const rev = f.store.current()!.revision;
  const browser = await launchBrowser(t);
  const { context, page, errors, csp, requests, home } = await signedIn(browser, f, "slack");
  const sessionPath = new URL(home).pathname;
  const boot = await bootOf(page);
  assert.deepEqual(boot.voice, { worklet: "activity/call-worklet.js", sampleRates: { input: 16000, output: 24000 }, callTarget: null });

  // Idle: the header's Call button, the panel hidden; the button shows the panel ready to start.
  const button = page.locator("header.top #call-agent");
  assert.equal((await button.textContent()).trim(), "📞 Call");
  assert.equal(await page.locator("#call-overlay").isHidden(), true);
  await button.click();
  await page.locator("#call-overlay").waitFor();
  assert.equal(await button.getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator('[data-call="status"]').textContent(), "Ready. Start the call when you are.");
  assert.equal(await page.locator("#call-title").textContent(), "📞 Call ChannelGate");
  const footer = (await page.locator(".call-foot:not([data-call])").textContent()).trim();
  assert.equal(footer, FOOTER);
  assert.doesNotMatch(await page.locator("#call-overlay").innerText(), CHAT_NAMES, "the panel names no chat system");
  // Escape hides the panel; the button brings it back.
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#call-overlay").isHidden(), true);
  await button.click();

  // Declined microphone: no call is started, the panel says why and can start again.
  await page.evaluate(() => { (globalThis as any).__mic.mode = "decline"; });
  await page.locator('[data-call="start"]').click();
  await page.waitForFunction(() => globalThis.document.querySelector('[data-call="status"]')!.getAttribute("data-tone") === "error");
  assert.equal(await page.locator('[data-call="status"]').textContent(), "Permission denied");
  assert.equal(calls.log.starts.length, 0, "a declined microphone starts no call");
  assert.equal(await page.locator('[data-call="start"]').isEnabled(), true);
  assert.equal(await page.locator('[data-call="hangup"]').isHidden(), true);

  // Accepted: the call starts, unbound, with the CSRF token and the release the tab runs.
  await page.evaluate(() => { (globalThis as any).__mic.mode = "accept"; });
  await page.locator('[data-call="start"]').click();
  await page.locator('[data-call="hangup"]').waitFor();
  await until(() => calls.log.starts.length === 1, "the call start");
  assert.equal(calls.log.starts[0].ownerId, OWNERS.slack);
  assert.equal(calls.log.starts[0].channelId, "");
  const start = requests.find(request => request.path === `${sessionPath}/call/start`)!;
  assert.equal(start.method, "POST");
  assert.equal(start.headers["x-cg-csrf"], boot.csrf);
  assert.equal(start.headers["x-cg-ui-client"], rev);
  // The stream's snapshot renders the transcript; the worklet of this release loads and captures.
  await page.locator(".call-transcript .line.agent").waitFor();
  assert.equal(await page.locator(".call-transcript .line.agent .text").textContent(), "Hello, what are we working on?");
  await page.waitForFunction(() => (globalThis as any).__worklets.length > 0);
  const worklets = await page.evaluate(() => (globalThis as any).__worklets);
  assert.deepEqual(worklets.map((w: any) => ({ path: new URL(w.url).pathname, ok: w.ok })), [{ path: `/ui/${rev}/activity/call-worklet.js`, ok: true }], JSON.stringify(worklets));
  await until(() => calls.log.audio > 0, "captured audio at the gateway");
  const audio = requests.find(request => request.path.endsWith("/audio"))!;
  assert.equal(audio.headers["content-type"], "application/octet-stream");
  assert.equal(audio.headers["x-cg-csrf"], boot.csrf);
  assert.equal(audio.headers["x-cg-ui-client"], rev);
  const id = "call-1";
  assert.ok(requests.some(request => request.path === `${sessionPath}/call/${id}/events?ui=${rev}`), "the event stream names the release");

  // The stream's events render: ready, transcript (a line, then its update), a task, a binding,
  // an error, a suspension and its end.
  calls.emit(id, { type: "ready" });
  await page.waitForFunction(() => globalThis.document.querySelector('[data-call="status"]')!.textContent === "Connected — start talking");
  assert.equal(await button.getAttribute("data-live"), "");
  assert.match(await button.textContent(), /In call \d\d:\d\d/);
  calls.emit(id, { type: "transcript", who: "caller", text: "Open the release", ms: 5 });
  calls.emit(id, { type: "transcript", who: "caller", text: "Open the release thread", ms: 5 });
  await page.waitForFunction(() => globalThis.document.querySelector(".call-transcript .line.caller .text")?.textContent === "Open the release thread");
  assert.equal(await page.locator(".call-transcript .line.caller").count(), 1, "an update of the same line replaces it");
  assert.equal(await page.locator(".call-transcript .line.caller .who").textContent(), "You");
  calls.emit(id, { type: "task", id: 7, status: "running", request: "Summarize the plan", channelName: "#release", activity: "reading the thread" });
  await page.locator('[data-call="tasks"] li[data-task="7"]').waitFor();
  assert.equal(await page.locator('[data-call="tasks-section"]').isVisible(), true);
  assert.equal(await page.locator('[data-task="7"]').textContent(), "running#release: Summarize the planAgent is reading the thread");
  calls.emit(id, { type: "task", id: 7, status: "done", request: "Summarize the plan", channelName: "#release", summary: "Three steps remain." });
  await page.locator('[data-task="7"] .call-pill.done').waitFor();
  assert.equal(await page.locator('[data-call="tasks"] li').count(), 1);
  calls.emit(id, { type: "bound", channelId: "C_CALL", channelName: "#planning", threadTs: "", title: "", topLevel: true });
  await page.waitForFunction(() => globalThis.document.querySelector('[data-call="binding"]')!.textContent === "In #planning · your first request opens a new thread here");
  calls.emit(id, { type: "error", message: "quota reached" });
  await page.waitForFunction(() => globalThis.document.querySelector('[data-call="status"]')!.textContent === "Voice service: quota reached");
  assert.equal(await button.getAttribute("data-live"), "error");
  calls.emit(id, { type: "suspended" });
  await page.waitForFunction(() => /background/.test(globalThis.document.querySelector('[data-call="status"]')!.textContent!));
  calls.emit(id, { type: "resumed" });
  await page.waitForFunction(() => globalThis.document.querySelector('[data-call="status"]')!.textContent === "Connected — start talking");

  // Mute (the button): the panel and the header say so.
  await page.locator('[data-call="mute"]').click();
  assert.equal(await page.locator('[data-call="mute"]').textContent(), "Unmute");
  assert.equal(await page.locator('[data-call="mute"]').getAttribute("aria-pressed"), "true");
  assert.match(await button.textContent(), /🔇 In call/);
  await page.locator('[data-call="mute"]').click();
  assert.equal(await page.locator('[data-call="mute"]').textContent(), "Mute");
  // A voice mute: the gateway listens for "unmute"; the button lifts it at the gateway.
  calls.emit(id, { type: "mute", muted: true, listening: true, by: "voice" });
  await page.waitForFunction(() => /say “unmute”/.test(globalThis.document.querySelector('[data-call="status"]')!.textContent!));
  assert.equal(await page.locator('[data-call="mute"]').textContent(), "Unmute");
  await page.locator('[data-call="mute"]').click();
  await until(() => calls.log.unmutes.includes(id), "the unmute at the gateway");
  assert.equal(await page.locator('[data-call="mute"]').textContent(), "Mute");

  // Switch: opening another conversation during the call moves the call there.
  await page.evaluate((target: any) => (globalThis as any).__call.open(target), { channelId: TEAMS_CHANNEL, threadTs: TEAMS_THREAD });
  await until(() => calls.log.switches.length === 1, "the switch");
  assert.deepEqual(calls.log.switches[0], { channelId: TEAMS_CHANNEL, threadTs: TEAMS_THREAD });
  await page.waitForFunction(() => globalThis.document.querySelector('[data-call="binding"]')!.textContent === "In Release room · Release plan");
  // Hiding the panel keeps the call; the header button shows it again.
  await page.locator('[data-call="close"]').click();
  assert.equal(await page.locator("#call-overlay").isHidden(), true);
  assert.equal(await page.evaluate(() => (globalThis as any).__call.active()), true);
  assert.match(await button.getAttribute("aria-label"), /show the transcript$/);
  await button.click();

  // Hang up: the gateway ends the call; the panel says where the transcript is, in words for every
  // chat system.
  await page.locator('[data-call="hangup"]').click();
  await until(() => calls.log.ends.includes(id), "the hang-up");
  await page.locator('[data-call="start"]').waitFor();
  assert.equal(await page.locator('[data-call="status"]').textContent(), "Call ended. The transcript is in the conversation the call is in.");
  assert.equal((await button.textContent()).trim(), "📞 Call");
  assert.equal(await page.evaluate(() => (globalThis as any).__call.active()), false);

  // A call the gateway ends: the stream's `ended` event.
  await page.locator('[data-call="start"]').click();
  await until(() => calls.log.starts.length === 2, "the second call");
  await page.locator('[data-call="hangup"]').waitFor();
  await page.locator(".call-transcript .line.agent").waitFor();
  calls.emit("call-2", { type: "ended", reason: "the voice service closed" });
  await page.waitForFunction(() => globalThis.document.querySelector('[data-call="status"]')!.textContent!.startsWith("Call ended (the voice service closed)."));
  assert.doesNotMatch(await page.locator("#call-overlay").innerText(), CHAT_NAMES, "the panel names no chat system");

  // Leaving the page during a call: the keepalive notice suspends it, the token only in its header.
  await page.locator('[data-call="start"]').click();
  await until(() => calls.log.starts.length === 3, "the third call");
  await page.locator('[data-call="hangup"]').waitFor();
  assert.deepEqual(await csp.violations(), [], "no violation");
  assert.deepEqual(csp.console, [], "no policy message");
  assert.deepEqual(errors, []);
  await page.evaluate(() => { const scope = globalThis as any; scope.dispatchEvent(new scope.PageTransitionEvent("pagehide")); });
  await until(() => calls.log.suspended.includes("call-3"), "the page-hide notice");
  const notice = requests.find(request => request.path === `${sessionPath}/call/call-3/end?grace=1`)!;
  assert.equal(notice.method, "POST");
  assert.equal(notice.headers["x-cg-csrf"], boot.csrf);
  assert.ok(!notice.path.includes(boot.csrf), "the token is never in the URL");
  // And when the page really goes: the keepalive request outlives it.
  calls.log.suspended.length = 0;
  await page.goto("about:blank");
  await until(() => calls.log.suspended.includes("call-3"), "the page-hide notice of a page that is gone");
  assert.equal(calls.log.ends.includes("call-3"), false, "suspended, not ended");
  await context.close();
});

test("a call target of every chat system is accepted for its owner, from the page's launch link", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  await knownThreads();
  const calls = fakeCalls();
  const f = await activityApp(t, { source: source(), options: { calls: calls.manager } });
  const browser = await launchBrowser(t);
  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    const { context, page, errors, csp, home } = await signedIn(browser, f, owner);
    const target = TARGETS[owner];
    const answer = await page.goto(`${home}?call=${encodeURIComponent(target.channelId)}&thread=${encodeURIComponent(target.threadTs)}`);
    assert.equal(answer.status(), 200, owner);
    await page.waitForFunction(() => globalThis.document.documentElement.dataset.ready === "1");
    assert.deepEqual((await bootOf(page)).voice.callTarget, target, `${owner}: the launch target`);
    await page.locator("#call-overlay").waitFor();
    const before = calls.log.starts.length;
    await page.locator('[data-call="start"]').click();
    await until(() => calls.log.starts.length === before + 1, `${owner}: the call start`);
    const started = calls.log.starts.at(-1);
    assert.equal(started.ownerId, OWNER_IDS[owner]);
    assert.deepEqual({ channelId: started.channelId, threadTs: started.threadTs }, target, `${owner}: the call is in the target conversation`);
    await page.waitForFunction(() => globalThis.document.querySelector('[data-call="binding"]')!.textContent === "In Planning room · Release plan");
    await page.locator('[data-call="hangup"]').click();
    await page.locator('[data-call="start"]').waitFor();
    assert.doesNotMatch(await page.locator("#call-overlay").innerText(), CHAT_NAMES, `${owner}: no chat system named`);
    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(errors, [], owner);
    await context.close();
  }
});
