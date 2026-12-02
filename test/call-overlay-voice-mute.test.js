// The call panel's side of mute by voice (src/web/call-overlay.js), run against a small fake DOM,
// microphone, audio and WebRTC stack.
import { test } from "node:test";
import assert from "node:assert/strict";
import { callOverlayBrowser, callOverlayConfig } from "../src/web/call-overlay.js";

class FakeElement {
  constructor(name = "div") { this.tagName = name; this.children = []; this.dataset = {}; this.attributes = {}; this.hidden = false; this.disabled = false; this.textContent = ""; this.listeners = {}; this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false }; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name]; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  click() { for (const fn of this.listeners.click || []) fn({}); }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; this.textContent = items.map((item) => typeof item === "string" ? item : item.textContent || "").join(""); }
  querySelector() { return null; }
  contains() { return false; }
  focus() {}
  remove() {}
  get lastElementChild() { return this.children.at(-1) || null; }
}

function harness() {
  const parts = {};
  const root = new FakeElement("aside");
  root.querySelector = (selector) => { const name = /data-call="([^"]+)"/.exec(selector)?.[1]; return (parts[name] ||= new FakeElement()); };
  const topButton = new FakeElement("button");
  const document = {
    getElementById: (id) => id === "call-overlay" ? root : id === "call-agent" ? topButton : null,
    createElement: (name) => new FakeElement(name), documentElement: new FakeElement("html"), addEventListener() {}, visibilityState: "visible", activeElement: null,
  };
  const requests = [], sources = [], worklets = [], contexts = [];
  const track = { enabled: true, stop() {} };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  let provider = "gemini";
  const fetch = async (url, init = {}) => {
    requests.push({ url, body: init.body });
    const json = /\/call\/start$/.test(url) ? { id: "c1", provider, bound: null } : /\/offer$/.test(url) ? { sdp: "answer" } : { ok: true };
    return { ok: true, status: 200, json: async () => json };
  };
  class EventSource { constructor(url) { this.url = url; this.readyState = 1; sources.push(this); } close() { this.readyState = 2; } }
  class AudioContext {
    constructor(options = {}) { this.sampleRate = options.sampleRate || 48000; this.currentTime = 0; this.destination = {}; this.closed = false; this.audioWorklet = { addModule: async () => {} }; contexts.push(this); }
    async resume() {} close() { this.closed = true; }
    createMediaStreamSource() { return { connect() {} }; }
    createOscillator() { return { frequency: { setValueAtTime() {} }, connect() {}, start() {}, stop() {} }; }
    createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
  }
  class AudioWorkletNode { constructor() { this.port = { posted: [], postMessage(message) { this.posted.push(message); } }; this.disconnected = false; worklets.push(this); } disconnect() { this.disconnected = true; } }
  class RTCPeerConnection { addTrack() {} createDataChannel() {} async createOffer() { return { sdp: "offer" }; } async setLocalDescription(d) { this.localDescription = d; } async setRemoteDescription() {} close() {} }
  const navigator = { mediaDevices: { getUserMedia: async () => stream } };
  const env = { document, fetch, EventSource, navigator, AudioContext, AudioWorkletNode, atob: (s) => Buffer.from(s, "base64").toString("binary"), RTCPeerConnection, addEventListener() {} };
  const overlay = callOverlayBrowser(callOverlayConfig({ base: "/activity/s1", csrf: "tok" }), env);
  const emit = (event) => sources.at(-1).onmessage({ data: JSON.stringify(event) });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  return { overlay, parts, requests, worklets, contexts, track, emit, settle, topButton, useProvider: (id) => { provider = id; } };
}

test("a Gemini call shows a voice mute, keeps sending audio to the gateway, and the button lifts it at the gateway", async () => {
  const h = harness();
  h.overlay.open(null);
  h.parts.start.click(); await h.settle();
  assert.equal(h.worklets.length, 1);
  h.emit({ type: "ready" });
  h.emit({ type: "mute", muted: true, listening: true, by: "voice" }); await h.settle();
  assert.equal(h.parts.mute.textContent, "Unmute"); assert.equal(h.parts.mute.getAttribute("aria-pressed"), "true");
  assert.match(h.parts.status.textContent, /say “unmute”/);
  assert.equal(h.track.enabled, true, "the microphone keeps feeding the gateway's listener");
  h.worklets[0].port.onmessage({ data: new ArrayBuffer(8) }); await h.settle();
  assert.ok(h.requests.some((r) => /\/call\/c1\/audio$/.test(r.url)), "audio still goes to the gateway");
  h.emit({ type: "resumed" });
  assert.match(h.parts.status.textContent, /Muted/, "a reconnect does not claim the call is live and listening");
  h.parts.mute.click(); await h.settle();
  assert.ok(h.requests.some((r) => /\/call\/c1\/unmute$/.test(r.url)));
  assert.equal(h.parts.mute.textContent, "Mute"); assert.match(h.parts.status.textContent, /Connected/);
  // Without the gateway's listener the panel says only the button unmutes.
  h.emit({ type: "mute", muted: true, listening: false, by: "voice" }); await h.settle();
  assert.match(h.parts.status.textContent, /tap Unmute/);
  h.emit({ type: "mute", muted: false, listening: false, by: "voice" }); await h.settle();
  assert.equal(h.parts.mute.textContent, "Mute");
  h.emit({ type: "ended", reason: "test" });
});

test("a ChatGPT call moves the microphone from OpenAI to the gateway's listener while muted by voice, and back", async () => {
  const h = harness();
  h.useProvider("chatgpt");
  h.overlay.open(null);
  h.parts.start.click(); await h.settle();
  assert.equal(h.worklets.length, 0, "a ChatGPT call sends no audio through the gateway");
  h.emit({ type: "mute", muted: true, listening: true, by: "voice" }); await h.settle();
  assert.equal(h.track.enabled, false, "OpenAI hears nothing");
  assert.equal(h.worklets.length, 1, "the gateway's listener gets the microphone");
  h.worklets[0].port.onmessage({ data: new ArrayBuffer(8) }); await h.settle();
  assert.ok(h.requests.some((r) => /\/call\/c1\/audio$/.test(r.url)));
  h.emit({ type: "mute", muted: false, listening: false, by: "voice" }); await h.settle();
  assert.equal(h.track.enabled, true, "OpenAI hears the caller again");
  assert.equal(h.worklets[0].disconnected, true, "and the gateway path is closed");
  // The button's own mute stays a full mute: nothing goes anywhere and no gateway call is made.
  const before = h.requests.length;
  h.parts.mute.click(); await h.settle();
  assert.equal(h.track.enabled, false); assert.equal(h.parts.mute.textContent, "Unmute");
  assert.equal(h.requests.length, before);
  h.emit({ type: "ended", reason: "test" });
});
