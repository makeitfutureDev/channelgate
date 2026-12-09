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
// The harness stands in for the dashboard's home: the release's own Activity page, when the
// checkout's release has one, is left out.
const OVERLAY = { files: { "activity/pages/call-harness.js": HARNESS }, activity: [PAGE], omit: ["activity"] };
const source = () => overlaySource(OVERLAY);

// A call manager that records what the routes ask of it and lets the test push stream events.
function fakeCalls({ provider = "gemini" }: { provider?: string } = {}) {
  let next = 0;
  const control = { provider, offerSdp: "v=0 answer" };
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const bindings = new Map<string, unknown>();
  const log = { starts: [] as any[], audio: 0, ends: [] as string[], suspended: [] as string[], switches: [] as any[], unmutes: [] as string[], offers: [] as { callId: string; sdp: string }[], alive: [] as string[] };
  const bound = (target: { channelId: string; threadTs: string }, name: string) => target.channelId
    ? { channelId: target.channelId, channelName: name, threadTs: target.threadTs, title: target.threadTs ? "Release plan" : "", topLevel: !target.threadTs } : null;
  const manager = {
    async start(request: any) {
      log.starts.push(request);
      const id = `call-${++next}`;
      bindings.set(id, bound(request, "Planning room"));
      return { id, provider: control.provider, bound: bindings.get(id) };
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
    heartbeat(callId: string) { log.alive.push(callId); return true; },
    async switchConversation(callId: string, _ownerId: string, target: any) {
      log.switches.push(target);
      bindings.set(callId, bound(target, "Release room"));
      return { id: callId, bound: bindings.get(callId), switched: true };
    },
    async offer(callId: string, _ownerId: string, sdp: string) { log.offers.push({ callId, sdp }); return { sdp: control.offerSdp }; },
  };
  const emit = (callId: string, event: unknown) => { for (const listener of listeners.get(callId) ?? []) listener(event); };
  return { manager, log, emit, control };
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

// A ChatGPT call's WebRTC side: a peer connection that answers at once and plays the microphone's
// own stream back as the "voice", and a 20-second /alive interval shortened for the test.
async function fakeWebRtc(page: any) {
  await page.addInitScript(() => {
    const scope = globalThis as any;
    scope.__peers = [];
    const setInterval = scope.setInterval;
    scope.setInterval = (fn: () => void, ms: number, ...rest: unknown[]) => setInterval(fn, ms === 20000 ? 150 : ms, ...rest);
    scope.RTCPeerConnection = class {
      connectionState = "new"; localDescription: any = null; remoteDescription: any = null; tracks: any[] = []; stream: any = null; closed = false;
      ontrack: any = null; onconnectionstatechange: any = null;
      constructor() { scope.__peers.push(this); }
      addTrack(track: any, stream: any) { this.tracks.push(track); this.stream = stream; }
      createDataChannel() { return {}; }
      async createOffer() { return { type: "offer", sdp: "v=0 offer" }; }
      async setLocalDescription(description: any) { this.localDescription = description; }
      async setRemoteDescription(description: any) {
        this.remoteDescription = description;
        setTimeout(() => {
          this.ontrack?.({ streams: [this.stream] });
          this.connectionState = "connected";
          this.onconnectionstatechange?.();
        }, 0);
      }
      close() { this.closed = true; }
    };
  });
}

async function signedIn(browser: any, f: Awaited<ReturnType<typeof activityApp>>, owner: Owner, init?: (page: any) => Promise<void>) {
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
  if (init) await init(page);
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
  // The browser reports a request to the test a little after the server has answered it.
  await until(() => requests.some(request => request.path.endsWith("/audio")), "the audio request seen by the browser");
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
    // Before Start the panel says where the call will go, never that it has no conversation.
    assert.equal(await page.locator('[data-call="binding"]').textContent(), "Will open in the thread you opened this call from.", `${owner}: the target before Start`);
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

test("a ChatGPT call: the offer and the keep-alive carry the session's token and release, the voice plays in the panel, Mute stops the track; an empty answer ends the call", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  const calls = fakeCalls({ provider: "chatgpt" });
  const f = await activityApp(t, { source: source(), options: { calls: calls.manager } });
  const rev = f.store.current()!.revision;
  const browser = await launchBrowser(t);
  const { context, page, errors, csp, requests, home } = await signedIn(browser, f, "slack", fakeWebRtc);
  const sessionPath = new URL(home).pathname;
  const boot = await bootOf(page);
  await page.locator("header.top #call-agent").click();
  await page.locator('[data-call="start"]').click();
  await page.locator('[data-call="hangup"]').waitFor();
  await until(() => calls.log.starts.length === 1, "the call start");
  assert.equal(calls.log.starts[0].webrtc, true, "the browser says it can do WebRTC");
  // The offer goes through the gateway with both headers; OpenAI's answer is applied.
  await until(() => calls.log.offers.length === 1, "the offer");
  assert.deepEqual(calls.log.offers[0], { callId: "call-1", sdp: "v=0 offer" });
  await until(() => requests.some(request => request.path === `${sessionPath}/call/call-1/offer`), "the offer seen by the browser");
  const offer = requests.find(request => request.path === `${sessionPath}/call/call-1/offer`)!;
  assert.equal(offer.headers["x-cg-csrf"], boot.csrf);
  assert.equal(offer.headers["x-cg-ui-client"], rev);
  // The answer is applied when the offer's response reaches the page, a little after the gateway saw it.
  await page.waitForFunction(() => Boolean((globalThis as any).__peers[0]?.remoteDescription));
  assert.deepEqual(await page.evaluate(() => (globalThis as any).__peers[0].remoteDescription), { type: "answer", sdp: "v=0 answer" });
  // The voice plays through a hidden inline audio element of the panel, never the gateway's relay.
  await page.waitForFunction(() => Boolean((globalThis.document.querySelector('#call-overlay [data-call="remote-audio"]') as HTMLAudioElement | null)?.srcObject));
  assert.deepEqual(await page.evaluate(() => {
    const audio = globalThis.document.querySelector('#call-overlay [data-call="remote-audio"]') as HTMLAudioElement;
    return { playsinline: audio.hasAttribute("playsinline"), hidden: audio.hidden, autoplay: audio.autoplay };
  }), { playsinline: true, hidden: true, autoplay: true });
  await page.waitForFunction(() => globalThis.document.querySelector('[data-call="status"]')!.textContent === "Connected — start talking");
  // No audio passes the gateway; the page says it is still there, with both headers.
  await until(() => calls.log.alive.includes("call-1"), "the keep-alive");
  await until(() => requests.some(request => request.path === `${sessionPath}/call/call-1/alive`), "the keep-alive seen by the browser");
  const alive = requests.find(request => request.path === `${sessionPath}/call/call-1/alive`)!;
  assert.equal(alive.method, "POST");
  assert.equal(alive.headers["x-cg-csrf"], boot.csrf);
  assert.equal(alive.headers["x-cg-ui-client"], rev);
  assert.equal(calls.log.audio, 0, "no audio through the gateway");
  // Mute disables the microphone's track on the peer connection; Unmute enables it again.
  await page.locator('[data-call="mute"]').click();
  assert.deepEqual(await page.evaluate(() => (globalThis as any).__peers[0].tracks.map((track: MediaStreamTrack) => track.enabled)), [false]);
  await page.locator('[data-call="mute"]').click();
  assert.deepEqual(await page.evaluate(() => (globalThis as any).__peers[0].tracks.map((track: MediaStreamTrack) => track.enabled)), [true]);
  // Hang up closes the peer connection and removes the audio element.
  await page.locator('[data-call="hangup"]').click();
  await until(() => calls.log.ends.includes("call-1"), "the hang-up");
  await page.locator('[data-call="start"]').waitFor();
  assert.equal(await page.evaluate(() => (globalThis as any).__peers[0].closed), true);
  assert.equal(await page.locator('[data-call="remote-audio"]').count(), 0);

  // An offer the gateway answers with no SDP: the panel says so and the call is ended at the gateway.
  calls.control.offerSdp = "";
  await page.locator('[data-call="start"]').click();
  await until(() => calls.log.offers.length === 2, "the second offer");
  await page.waitForFunction(() => globalThis.document.querySelector('[data-call="status"]')!.getAttribute("data-tone") === "error");
  assert.equal(await page.locator('[data-call="status"]').textContent(), "ChatGPT voice could not connect.");
  await until(() => calls.log.ends.includes("call-2"), "the failed call's end");
  assert.equal(await page.locator('[data-call="start"]').isVisible(), true);
  assert.equal(await page.locator('[data-call="remote-audio"]').count(), 0);
  assert.equal(await page.evaluate(() => (globalThis as any).__call.active()), false);
  assert.deepEqual(await csp.violations(), [], "no violation");
  assert.deepEqual(errors, []);
  await context.close();
});

test("a raised security epoch during a call: Hang up still reaches the gateway, and refused audio ends the call there before the tab reloads", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const calls = fakeCalls();
  const releases = source();
  const f = await activityApp(t, { source: releases, options: { calls: calls.manager } });
  const first = f.store.current()!;
  const browser = await launchBrowser(t);
  const { context, page, errors, requests, home } = await signedIn(browser, f, "slack");
  const sessionPath = new URL(home).pathname;
  const boot = await bootOf(page);
  // Something the person would lose keeps the tab from reloading by itself (a non-modal dialog).
  const holdDialog = () => page.evaluate(() => { const dialog = globalThis.document.createElement("dialog"); dialog.id = "held"; globalThis.document.body.append(dialog); dialog.show(); });
  const clickIn = (selector: string) => page.evaluate((s: string) => (globalThis.document.querySelector(s) as HTMLElement).click(), selector);

  // A muted call (no audio in flight) when the release is revoked: Hang up still ends it.
  await page.locator("header.top #call-agent").click();
  await page.locator('[data-call="start"]').click();
  await page.locator('[data-call="hangup"]').waitFor();
  await until(() => calls.log.audio > 0, "captured audio");
  await page.locator('[data-call="mute"]').click();
  await new Promise(resolve => setTimeout(resolve, 400)); // a chunk sent before Mute is answered
  await holdDialog();
  releases.set({ ...OVERLAY, epoch: first.epoch + 1 });
  await page.locator("#cg-reload-banner").waitFor();
  assert.equal(page.url(), home, "the tab with a dialog open did not reload");
  await clickIn('[data-call="hangup"]');
  await until(() => calls.log.ends.includes("call-1"), "the hang-up of a revoked tab");
  const end = requests.find(request => request.path === `${sessionPath}/call/call-1/end`)!;
  assert.equal(end.method, "POST");
  assert.equal(end.headers["x-cg-csrf"], boot.csrf);
  assert.equal(end.headers["x-cg-ui-client"], undefined, "ending a call names no release");
  await page.waitForFunction(() => globalThis.document.querySelector('[data-call="status"]')!.textContent === "Call ended. The transcript is in the conversation the call is in.");

  // Closing the dialog lets the revoked tab reload into the current release.
  await page.evaluate(() => (globalThis.document.getElementById("held") as HTMLDialogElement).close());
  await page.waitForFunction((old: string) => {
    const node = globalThis.document.getElementById("cg-boot");
    return globalThis.document.documentElement.dataset.ready === "1" && Boolean(node) && JSON.parse(node!.textContent!).ui !== old;
  }, first.revision);
  const second = f.store.current()!;
  assert.equal((await bootOf(page)).ui, second.revision);

  // A call whose audio is refused because the release was revoked again: it ends at the gateway,
  // not only in the tab, and the tab says the call ended.
  await page.locator("header.top #call-agent").click();
  await page.locator('[data-call="start"]').click();
  await page.locator('[data-call="hangup"]').waitFor();
  await until(() => calls.log.starts.length === 2, "the second call");
  await until(() => calls.log.audio > 0 && requests.some(request => request.path === `${sessionPath}/call/call-2/audio`), "the second call's audio");
  await holdDialog();
  releases.set({ ...OVERLAY, epoch: second.epoch + 1 });
  await until(() => calls.log.ends.includes("call-2"), "the end of a call whose audio was refused");
  const refusedEnd = requests.find(request => request.path === `${sessionPath}/call/call-2/end`)!;
  assert.equal(refusedEnd.headers["x-cg-ui-client"], undefined);
  await page.locator('[data-call="start"]').waitFor();
  assert.equal(await page.locator('[data-call="status"]').textContent(), "The call ended.");
  await page.locator("#cg-reload-banner").waitFor();
  assert.equal(calls.log.suspended.length, 0, "ended, not left suspended");
  assert.deepEqual(errors, []);
  await context.close();
});
