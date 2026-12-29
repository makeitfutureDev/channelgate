// The browser side of a voice call: an overlay on the personal Activity dashboard that captures
// the microphone, streams 16 kHz PCM to the daemon, plays the 24 kHz PCM the daemon relays back
// and shows the conversation the call is in, the live transcript and the tasks dispatched.
//
// Transport is deliberately plain HTTP: an SSE stream down (`…/events`) and small octet-stream
// POSTs up (`…/audio`, ~120 ms of audio each). Both ride the same reverse proxies and cookies the
// dashboard already uses, so a deployment needs no WebSocket upgrade support.
//
// A ChatGPT (GPT-Live) call is different: the microphone and the voice travel over WebRTC straight
// between this browser and OpenAI. The page sends its WebRTC offer to `…/offer` (the gateway
// creates the call with its ChatGPT sign-in and returns OpenAI's answer), keeps the same SSE
// stream for the transcript and tasks, and reports `…/alive` because no audio passes the gateway.
export const CALL_WORKLET_PATH = "/activity/call-worklet.js";
const INPUT_RATE = 16000, OUTPUT_RATE = 24000;

// Served as a classic module at CALL_WORKLET_PATH. It batches ~120 ms of mono audio, resamples to
// 16 kHz when the AudioContext could not be opened at that rate, and posts Int16 PCM to the page.
export const CALL_WORKLET_SOURCE = `class CgCaptureProcessor extends AudioWorkletProcessor {
  constructor() { super(); this.chunks = []; this.length = 0; this.target = Math.max(1, Math.round(sampleRate * 0.12)); this.muted = false;
    this.port.onmessage = (event) => { if (event.data && typeof event.data.muted === "boolean") this.muted = event.data.muted; }; }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel || this.muted) return true;
    this.chunks.push(Float32Array.from(channel)); this.length += channel.length;
    if (this.length >= this.target) this.flush();
    return true;
  }
  flush() {
    const joined = new Float32Array(this.length); let offset = 0;
    for (const chunk of this.chunks) { joined.set(chunk, offset); offset += chunk.length; }
    this.chunks = []; this.length = 0;
    const ratio = sampleRate / ${INPUT_RATE};
    const outLength = ratio === 1 ? joined.length : Math.floor(joined.length / ratio);
    const pcm = new Int16Array(outLength);
    for (let i = 0; i < outLength; i++) {
      const position = i * ratio, index = Math.floor(position), next = Math.min(index + 1, joined.length - 1), frac = position - index;
      const sample = joined[index] * (1 - frac) + joined[next] * frac;
      pcm[i] = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
    }
    this.port.postMessage(pcm.buffer, [pcm.buffer]);
  }
}
registerProcessor("cg-capture", CgCaptureProcessor);
`;

export function callOverlayConfig({ base, csrf, agent = "" }) {
  return { callBase: base, callCsrf: csrf, callAgent: String(agent || "").trim() || "ChannelGate", workletPath: CALL_WORKLET_PATH, inputRate: INPUT_RATE, outputRate: OUTPUT_RATE };
}

export const CALL_OVERLAY_CSS = `
#call-overlay{position:fixed;top:0;right:0;bottom:0;z-index:20;box-sizing:border-box;width:var(--call-w);display:flex;flex-direction:column;background:var(--panel);border-left:1px solid var(--line);box-shadow:-18px 0 40px -28px rgba(0,0,0,.55);transition:transform .18s ease}
#call-overlay[hidden]{display:none}
:root{--call-w:min(400px,100vw)}
html.call-open body{padding-right:var(--call-w)}
@media(max-width:820px){html.call-open body{padding-right:0}#call-overlay{width:100vw;border-left:0}}
.call-head{display:flex;align-items:center;gap:10px;padding:14px 16px 10px;border-bottom:1px solid var(--line-soft)}
.call-head h2{flex:1;min-width:0;margin:0;font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.call-hide{display:grid;place-items:center;width:30px;height:30px;padding:0;border:1px solid var(--line-2);border-radius:8px;background:transparent;color:var(--muted);font:inherit;font-size:18px;line-height:1;cursor:pointer}.call-hide:hover{color:var(--ink);border-color:var(--muted)}
.call-body{display:flex;flex-direction:column;flex:1;min-height:0;padding:12px 16px 14px;gap:10px}
.call-binding{color:var(--muted);font-size:13px;margin:0;overflow-wrap:anywhere}.call-binding strong{color:var(--ink)}
.call-controls{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.call-controls button{font:inherit;font-size:13px;padding:7px 13px;border:1px solid var(--line-2);border-radius:8px;background:var(--panel-2);color:var(--ink);cursor:pointer}.call-controls button:disabled{opacity:.5;cursor:default}
.call-controls button[aria-pressed=true]{color:#c9a227;border-color:#c9a22766}
.call-controls .primary{background:var(--orange);color:var(--brand-ink);border-color:var(--orange)}.call-controls .danger{background:#b3261e;color:#fff;border-color:#b3261e}.call-controls .timer{font:12px var(--mono);font-variant-numeric:tabular-nums;color:var(--muted);margin-left:auto}
.call-status{min-height:1.4em;font-size:13px;color:var(--muted);margin:0}.call-status[data-tone=live]{color:var(--s-done,#2e9d57)}.call-status[data-tone=error]{color:#d9534f}.call-status[data-tone=warn]{color:#c9a227}
.call-transcript-label{margin:4px 0 0;font:500 10.5px var(--mono);letter-spacing:.1em;text-transform:uppercase;color:var(--muted)}
.call-transcript{flex:1;min-height:120px;overflow:auto;padding:4px 2px;font-size:14px;line-height:1.5}
.call-transcript:empty::before{content:"The conversation will appear here as you talk.";color:var(--faint);font-size:13px}
.call-transcript .line{display:block;width:fit-content;margin:0 0 10px;padding:8px 10px;border-radius:10px;background:var(--panel-2);max-width:92%;gap:0}.call-transcript .caller{margin-left:auto;background:color-mix(in srgb,var(--orange) 14%,var(--panel))}
.call-transcript .who{display:block;font:600 11px var(--font);margin:0 0 2px}.call-transcript .caller .who{color:var(--orange)}.call-transcript .agent .who{color:var(--ink-2)}
.call-tasks{max-height:30%;overflow:auto}.call-tasks h3{font:500 10.5px var(--mono);letter-spacing:.1em;text-transform:uppercase;margin:0 0 6px;color:var(--muted)}.call-tasks ul{list-style:none;padding:0;margin:0}.call-tasks li{padding:7px 9px;border:1px solid var(--line);border-radius:8px;margin:0 0 6px;font-size:13px}
.call-pill{display:inline-block;font-size:10.5px;text-transform:uppercase;letter-spacing:.04em;padding:2px 7px;border-radius:999px;margin-right:8px;background:var(--line)}.call-pill.done{background:#2e9d5733}.call-pill.failed{background:#d9534f33}.call-pill.running{background:#c9a22733}
.call-summary{margin-top:6px;color:var(--muted);white-space:pre-wrap}.call-foot{margin:0;font-size:12px;color:var(--faint)}
#call-agent{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 12px;border:1px solid var(--line-2);border-radius:8px;background:var(--panel);color:var(--ink);font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}#call-agent:hover{border-color:var(--muted);background:var(--panel-2)}
#call-agent[aria-pressed=true]{background:var(--panel-2);border-color:var(--muted)}
#call-agent[data-live]{color:#fff;background:#2e9d57;border-color:#2e9d57;font-variant-numeric:tabular-nums}
#call-agent[data-live]:hover{background:#278a4c;border-color:#278a4c}
#call-agent[data-live][aria-pressed=true]{box-shadow:inset 0 0 0 2px rgba(255,255,255,.35)}
#call-agent[data-live=warn]{background:#a8861c;border-color:#a8861c}#call-agent[data-live=error]{background:#b3261e;border-color:#b3261e}
#call-agent .call-live-dot{width:8px;height:8px;border-radius:50%;background:#fff;animation:call-pulse 1.6s infinite}
@keyframes call-pulse{0%{box-shadow:0 0 0 0 rgba(255,255,255,.7)}100%{box-shadow:0 0 0 7px transparent}}
@media(prefers-reduced-motion:reduce){#call-agent .call-live-dot{animation:none}#call-overlay{transition:none}}
`;

export function callOverlayMarkup({ agentName = "ChannelGate" } = {}) {
  const esc = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<aside id="call-overlay" aria-labelledby="call-title" hidden><div class="call-head">
<h2 id="call-title">📞 Call ${esc(agentName)}</h2><button type="button" class="call-hide" data-call="close" aria-label="Hide call panel" title="Hide the panel — the call keeps going">×</button></div>
<div class="call-body"><p class="call-binding" data-call="binding">Not in a conversation yet.</p>
<div class="call-controls"><button type="button" class="primary" data-call="start">Start call</button><button type="button" class="danger" data-call="hangup" hidden>Hang up</button><button type="button" data-call="mute" hidden aria-pressed="false">Mute</button><span class="timer" data-call="timer">00:00</span></div>
<p class="call-status" data-call="status" role="status" aria-live="polite"></p>
<p class="call-foot" data-call="minutes" hidden></p>
<h3 class="call-transcript-label">Transcript</h3>
<div class="call-transcript" data-call="transcript" aria-label="Transcript" aria-live="polite"></div>
<section class="call-tasks" data-call="tasks-section" hidden><h3>Tasks sent to the agent</h3><ul data-call="tasks"></ul></section>
<p class="call-foot">Everything said is logged into the conversation the call is in. Say which conversation to open, or ask what you are working on.</p>
</div></aside>`;
}

// Runs on the dashboard. Returns { open(target), toggle(), active() }. The call lives in a docked
// side panel (never a modal), and the header's Call button is the call indicator: green with the
// running time while connected, and a show/hide switch for the panel and its transcript. `open`
// shows the panel bound to a conversation ({ channelId, threadTs, channelName, title }) or to none
// (the voice then lists the caller's conversations). During a call, open(target) switches it and
// keeps the panel as it is; open(null) shows the panel. A call starts only when Start is pressed.
export function callOverlayBrowser(config, env) {
  const { document, fetch, EventSource, navigator, AudioContext, AudioWorkletNode, atob, RTCPeerConnection } = env;
  const { callBase: base, callCsrf: csrf, callAgent: agent, workletPath, inputRate, outputRate } = config;
  const root = document.getElementById("call-overlay");
  if (!root) return { open() {}, active: () => false };
  const q = (name) => root.querySelector('[data-call="' + name + '"]');
  const minutesLine = q("minutes"), binding = q("binding"), status = q("status"), start = q("start"), hangup = q("hangup"), mute = q("mute"), closeButton = q("close"), transcript = q("transcript"), tasks = q("tasks"), tasksSection = q("tasks-section"), timer = q("timer");
  const topButton = document.getElementById("call-agent");
  let callId = "", target = null, events = null, capture = null, player = null, workletNode = null, processor = null, stream = null, muted = false, startedAt = 0, tick = null, wakeLock = null;
  // Muted BY VOICE (gateway state): the gateway stops passing audio to the voice and listens for
  // the unmute phrase itself (`listening`). Unlike `muted` (the button), audio keeps flowing to the
  // gateway — for a ChatGPT call through the same capture a Gemini call uses, never to OpenAI.
  let listenerStream = null;
  let voiceMuted = false, listening = false;
  let playhead = 0; const playing = new Set();
  let peer = null, remoteAudio = null, alive = null, provider = "";
  const webrtc = typeof RTCPeerConnection === "function";
  let bound = null, switchQueue = Promise.resolve();
  const headers = { "X-CG-CSRF": csrf, "X-CG-Request": "1" };
  // The header button: "📞 Call" when idle; while connected a green "● In call 01:23" (🔇 when
  // muted, amber while reconnecting, red on a voice error) that shows or hides the side panel.
  function updateTop() {
    if (!topButton) return;
    const shown = !root.hidden;
    topButton.setAttribute("aria-pressed", String(shown));
    if (!callId) {
      delete topButton.dataset.live; topButton.textContent = "📞 Call";
      topButton.title = "Start a voice call with the agent"; topButton.setAttribute("aria-label", "Call the agent");
      return;
    }
    const tone = status.dataset.tone;
    topButton.dataset.live = tone === "warn" || tone === "error" ? tone : "";
    const dot = document.createElement("span"); dot.className = "call-live-dot"; dot.setAttribute("aria-hidden", "true");
    topButton.replaceChildren(dot, (muted || voiceMuted ? "🔇 " : "") + "In call " + timer.textContent);
    const label = "In a call" + (muted || voiceMuted ? " (muted)" : "") + " · " + binding.textContent + " · " + status.textContent + (shown ? " — hide the call panel" : " — show the transcript");
    topButton.title = label; topButton.setAttribute("aria-label", label);
  }
  function say(text, tone) { status.textContent = text; status.dataset.tone = tone || ""; updateTop(); }
  function setVisible(value) {
    const wasInside = root.contains?.(document.activeElement);
    root.hidden = !value;
    document.documentElement?.classList.toggle("call-open", value);
    updateTop();
    if (value) (callId ? hangup : start.disabled ? closeButton : start).focus?.();
    else if (wasInside) topButton?.focus?.();
  }
  function fmt(ms) { const s = Math.floor(ms / 1000); return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0"); }
  function showBinding(bound) {
    binding.replaceChildren();
    if (!bound || !bound.channelName) { binding.textContent = target && target.channelName ? "Will open in " + target.channelName + (target.title ? " · " + target.title : "") : "Not in a conversation yet. Ask the agent what you are working on, or name a conversation."; updateTop(); return; }
    const strong = document.createElement("strong"); strong.textContent = bound.channelName;
    binding.append("In ", strong, bound.title ? " · " + bound.title : bound.threadTs ? " · thread" : " · your first request opens a new thread here");
    updateTop();
  }
  // Keep the phone's screen on while the call is up (re-acquired when the page is shown again).
  // This is the one phone-specific behaviour kept: the audio path itself is the plain
  // AudioContext player, which proved fluid; the media-element and jitter-buffer variants of
  // 2026-11-17 were rolled back after they made speech scattered.
  async function holdWakeLock() {
    if (!callId || !navigator.wakeLock?.request || document.visibilityState === "hidden") return;
    try { wakeLock = await navigator.wakeLock.request("screen"); wakeLock.addEventListener?.("release", () => { wakeLock = null; }); } catch (e) { wakeLock = null; }
  }
  function releaseWakeLock() { const lock = wakeLock; wakeLock = null; try { void lock?.release(); } catch (e) { /* released already */ } }
  function line(who, text, ms) {
    const row = document.createElement("div"); row.className = "line " + who;
    const name = document.createElement("span"); name.className = "who"; name.textContent = who === "caller" ? "You" : agent;
    const body = document.createElement("span"); body.className = "text"; body.textContent = text;
    row.append(name, body); row.dataset.ms = String(ms || 0);
    return row;
  }
  function showTranscript(entries) { transcript.replaceChildren(...entries.map((row) => line(row.who, row.text, row.ms))); transcript.scrollTop = transcript.scrollHeight; }
  function updateLine(event) {
    const last = transcript.lastElementChild;
    if (last && last.classList.contains(event.who) && last.dataset.ms === String(event.ms)) last.querySelector(".text").textContent = event.text;
    else transcript.append(line(event.who, event.text, event.ms));
    transcript.scrollTop = transcript.scrollHeight;
  }
  function showTask(task) {
    let row = tasks.querySelector('[data-task="' + task.id + '"]');
    if (!row) { row = document.createElement("li"); row.dataset.task = String(task.id); tasks.append(row); }
    row.replaceChildren();
    const pill = document.createElement("span"); pill.className = "call-pill " + task.status; pill.textContent = task.status;
    const text = document.createElement("span"); text.className = "request"; text.textContent = (task.channelName ? task.channelName + ": " : "") + task.request;
    row.append(pill, text);
    if (task.activity) { const activity = document.createElement("div"); activity.className = "call-summary"; activity.textContent = "Agent is " + task.activity; row.append(activity); }
    if (task.summary) { const summary = document.createElement("div"); summary.className = "call-summary"; summary.textContent = task.summary; row.append(summary); }
    tasksSection.hidden = false;
  }
  function playAudio(base64) {
    if (!player) return;
    const bytes = atob(base64), samples = new Float32Array(bytes.length >> 1);
    for (let i = 0; i < samples.length; i++) { const lo = bytes.charCodeAt(2 * i), hi = bytes.charCodeAt(2 * i + 1); const v = (hi << 8) | lo; samples[i] = (v >= 0x8000 ? v - 0x10000 : v) / 32768; }
    if (!samples.length) return;
    const buffer = player.createBuffer(1, samples.length, outputRate); buffer.copyToChannel(samples, 0);
    const source = player.createBufferSource(); source.buffer = buffer; source.connect(player.destination);
    const at = Math.max(player.currentTime + 0.02, playhead);
    source.start(at); playhead = at + buffer.duration;
    playing.add(source); source.onended = () => playing.delete(source);
  }
  function stopPlayback() { for (const source of playing) { try { source.stop(); } catch (e) { /* ended */ } } playing.clear(); if (player) playhead = player.currentTime; }
  async function send(buffer) {
    if (!callId || muted) return;
    try {
      const response = await fetch(base + "/call/" + callId + "/audio", { method: "POST", credentials: "same-origin", headers: { ...headers, "Content-Type": "application/octet-stream" }, body: buffer });
      if (response.status === 401 || response.status === 403 || response.status === 404) endLocal("The call ended.");
    } catch (e) { /* a dropped chunk is fine; the next one follows in 120 ms */ }
  }
  // A short two-note cue when the microphone is muted (falling) or unmuted (rising) by voice.
  function chime(up) {
    if (!player || typeof player.createOscillator !== "function") return;
    try {
      const t = player.currentTime, osc = player.createOscillator(), gain = player.createGain();
      osc.frequency.setValueAtTime(up ? 520 : 780, t); osc.frequency.setValueAtTime(up ? 780 : 520, t + 0.09);
      gain.gain.setValueAtTime(0.0001, t); gain.gain.exponentialRampToValueAtTime(0.08, t + 0.01); gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
      osc.connect(gain); gain.connect(player.destination); osc.start(t); osc.stop(t + 0.22);
    } catch (e) { /* no cue */ }
  }
  function sayLive() {
    if (voiceMuted) say(listening ? "Muted — say “unmute” to talk again, or tap Unmute." : "Muted — tap Unmute to talk again.", "warn");
    else say("Connected — start talking", "live");
  }
  function showMute() {
    const on = muted || voiceMuted;
    mute.textContent = on ? "Unmute" : "Mute"; mute.setAttribute("aria-pressed", String(on));
    updateTop();
  }
  // The gateway muted or unmuted the call because the caller said so (or the Unmute button ended a
  // voice mute). A ChatGPT call swaps its microphone between OpenAI and the gateway's listener.
  async function applyVoiceMute(on, heard) {
    const changed = voiceMuted !== on;
    voiceMuted = on; listening = on && heard === true;
    if (changed && callId) {
      if (provider === "chatgpt") {
        for (const track of stream?.getAudioTracks?.() || []) track.enabled = !on && !muted;
        if (on && listening && !muted) { try { await openCapture(); } catch (e) { /* the button still unmutes */ } }
        if (!on) closeGatewayCapture();
      }
      chime(!on);
    }
    showMute(); sayLive();
  }
  function closeGatewayCapture() {
    if (provider !== "chatgpt") return;
    for (const track of listenerStream?.getTracks() ?? []) track.stop();
    listenerStream = null;
    try { workletNode?.disconnect(); processor?.disconnect(); } catch (e) { /* fine */ }
    try { capture?.close(); } catch (e) { /* fine */ }
    capture = workletNode = processor = null;
  }
  async function openMicrophone() {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    // The Gemini player is opened inside the Start click, before any network wait, so mobile
    // browsers count it as user-started audio. A ChatGPT call simply never uses it.
    if (!player) { player = new AudioContext({ sampleRate: outputRate }); try { await player.resume(); } catch (e) { /* resumed later */ } }
  }
  // ChatGPT: microphone up and voice down over WebRTC, negotiated through the gateway.
  async function openPeer(id) {
    peer = new RTCPeerConnection();
    remoteAudio = document.createElement("audio"); remoteAudio.autoplay = true; remoteAudio.setAttribute("playsinline", ""); remoteAudio.hidden = true;
    root.append(remoteAudio);
    peer.ontrack = (event) => { if (remoteAudio) remoteAudio.srcObject = event.streams[0] || null; };
    peer.onconnectionstatechange = () => {
      if (!peer || callId !== id) return;
      if (peer.connectionState === "failed") say("The audio connection to ChatGPT failed. Hang up and call again.", "error");
      else if (peer.connectionState === "disconnected") say("Audio connection interrupted — reconnecting…", "warn");
      else if (peer.connectionState === "connected" && status.dataset.tone !== "live") sayLive();
    };
    for (const track of stream.getAudioTracks()) peer.addTrack(track, stream);
    peer.createDataChannel("oai-events");
    await peer.setLocalDescription(await peer.createOffer());
    const response = await fetch(base + "/call/" + id + "/offer", { method: "POST", credentials: "same-origin", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ sdp: peer.localDescription.sdp }) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.sdp) throw new Error(data.error || "ChatGPT voice could not connect.");
    await peer.setRemoteDescription({ type: "answer", sdp: data.sdp });
    alive = setInterval(() => { if (callId === id) void fetch(base + "/call/" + id + "/alive", { method: "POST", credentials: "same-origin", headers: { ...headers, "Content-Type": "application/json" }, body: "{}" }).then((r) => { if (r.status === 404) endLocal("The call ended."); }).catch(() => {}); }, 20000);
  }
  // Gemini: microphone captured here and relayed through the gateway in 120 ms batches.
  async function openCapture() {
    if (!stream) await openMicrophone();
    try { capture = new AudioContext({ sampleRate: inputRate }); } catch (e) { capture = new AudioContext(); }
    const context = capture;
    // A disabled WebRTC track yields silence to every consumer. Only the local listener
    // receives this independently enabled clone of the same microphone.
    if (provider === "chatgpt") {
      listenerStream = stream.clone();
      for (const track of listenerStream.getAudioTracks()) track.enabled = true;
    }
    const source = context.createMediaStreamSource(listenerStream ?? stream);
    try {
      await context.audioWorklet.addModule(workletPath);
      if (capture !== context) return;
      workletNode = new AudioWorkletNode(context, "cg-capture", { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1 });
      workletNode.port.onmessage = (event) => { if (capture === context) void send(event.data); };
      source.connect(workletNode);
    } catch (e) {
      if (capture !== context) return;
      const ratio = capture.sampleRate / inputRate; let pending = [], pendingLength = 0; const batch = Math.round(capture.sampleRate * 0.12);
      processor = capture.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (event) => {
        if (muted || capture !== context) return;
        const input = event.inputBuffer.getChannelData(0); pending.push(Float32Array.from(input)); pendingLength += input.length;
        if (pendingLength < batch) return;
        const joined = new Float32Array(pendingLength); let offset = 0; for (const chunk of pending) { joined.set(chunk, offset); offset += chunk.length; }
        pending = []; pendingLength = 0;
        const outLength = Math.floor(joined.length / ratio), pcm = new Int16Array(outLength);
        for (let i = 0; i < outLength; i++) { const idx = Math.min(joined.length - 1, Math.floor(i * ratio)); pcm[i] = Math.max(-32768, Math.min(32767, Math.round(joined[idx] * 32767))); }
        void send(pcm.buffer);
      };
      source.connect(processor); processor.connect(capture.destination);
    }
    // Browsers may keep a context created after an await suspended; resume both explicitly.
    try { await capture.resume(); } catch (e) { /* already running */ }
    if (capture !== context) return;
    if (!player) player = new AudioContext({ sampleRate: outputRate });
    await player.resume();
  }
  function closeCapture() {
    closeGatewayCapture();
    if (alive) { clearInterval(alive); alive = null; }
    try { peer?.close(); } catch (e) { /* fine */ }
    if (remoteAudio) { remoteAudio.srcObject = null; remoteAudio.remove(); }
    peer = null; remoteAudio = null;
    try { workletNode?.disconnect(); processor?.disconnect(); } catch (e) { /* fine */ }
    for (const track of stream?.getTracks?.() || []) track.stop();
    stopPlayback();
    try { capture?.close(); player?.close(); } catch (e) { /* fine */ }
    capture = player = workletNode = processor = stream = null;
  }
  function endLocal(message) {
    if (events) { events.close(); events = null; }
    closeCapture();
    releaseWakeLock();
    if (tick) { clearInterval(tick); tick = null; }
    callId = ""; voiceMuted = false; listening = false;
    start.hidden = false; hangup.hidden = true; mute.hidden = true;
    say(message, "ended");
    setVisible(true);
  }
  function connectEvents() {
    events = new EventSource(base + "/call/" + callId + "/events");
    events.onmessage = (message) => {
      let event; try { event = JSON.parse(message.data); } catch (e) { return; }
      if (event.type === "state") { showTranscript(event.transcript || []); for (const task of event.tasks || []) showTask(task); bound = event.bound; showBinding(bound); if (event.muted) void applyVoiceMute(true, event.listening); if (event.status === "live") sayLive(); return; }
      if (event.type === "ready") { sayLive(); return; }
      if (event.type === "mute") { void applyVoiceMute(event.muted === true, event.listening); return; }
      if (event.type === "bound") { bound = event; showBinding(bound); return; }
      if (event.type === "audio") { playAudio(event.data); return; }
      if (event.type === "interrupted") { stopPlayback(); return; }
      if (event.type === "transcript") { updateLine(event); return; }
      if (event.type === "task") { showTask(event); return; }
      if (event.type === "error") { say("Voice service: " + event.message, "error"); return; }
      if (event.type === "suspended") { say("Page in the background — the call stays up for a moment; come back to continue.", "warn"); return; }
      if (event.type === "resumed") { sayLive(); return; }
      if (event.type === "ended") { endLocal("Call ended (" + (event.reason || "hung up") + "). The transcript is in the conversation the call is in."); }
    };
    events.onerror = () => { if (callId) say("Reconnecting…", "warn"); };
  }
  async function begin() {
    start.disabled = true; say("Asking for the microphone…", "");
    try {
      await openMicrophone();
      say("Calling…", "");
      const body = { ...(target && target.channelId ? { channelId: target.channelId, threadTs: target.threadTs || "" } : {}), webrtc };
      const response = await fetch(base + "/call/start", { method: "POST", credentials: "same-origin", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "The call could not start.");
      callId = data.id; startedAt = Date.now(); provider = data.provider || "gemini";
      if (minutesLine) { minutesLine.textContent = data.minutes && data.minutes.text ? "ChatGPT plan voice: " + data.minutes.text : ""; minutesLine.hidden = !minutesLine.textContent; }
      muted = false; voiceMuted = false; listening = false; mute.textContent = "Mute"; mute.setAttribute("aria-pressed", "false");
      transcript.replaceChildren(); tasks.replaceChildren(); tasksSection.hidden = true;
      bound = data.bound; showBinding(bound);
      connectEvents();
      start.hidden = true; hangup.hidden = false; mute.hidden = false;
      tick = setInterval(() => { timer.textContent = fmt(Date.now() - startedAt); updateTop(); }, 1000);
      say(provider === "chatgpt" ? "Connecting to ChatGPT voice…" : "Connecting to the voice service…", "");
      if (provider === "chatgpt") await openPeer(callId);
      else await openCapture();
      void holdWakeLock();
    } catch (error) {
      const failed = callId;
      if (failed) { try { await fetch(base + "/call/" + failed + "/end", { method: "POST", credentials: "same-origin", headers: { ...headers, "Content-Type": "application/json" }, body: "{}" }); } catch (e) { /* the server times it out */ } }
      if (events) { events.close(); events = null; }
      if (tick) { clearInterval(tick); tick = null; }
      callId = ""; start.hidden = false; hangup.hidden = true; mute.hidden = true;
      closeCapture();
      say(error && error.message ? error.message : "The call could not start.", "error");
    } finally { start.disabled = false; }
  }
  async function finish() {
    const id = callId; if (!id) return;
    hangup.disabled = true;
    try { await fetch(base + "/call/" + id + "/end", { method: "POST", credentials: "same-origin", headers: { ...headers, "Content-Type": "application/json" }, body: "{}" }); } catch (e) { /* the server times it out */ }
    hangup.disabled = false;
    endLocal("Call ended. The transcript is in the conversation the call is in.");
  }
  start.addEventListener("click", () => { void begin(); });
  hangup.addEventListener("click", () => { void finish(); });
  // Hiding the panel never ends the call; the header button brings it back.
  closeButton.addEventListener("click", () => setVisible(false));
  root.addEventListener("keydown", (event) => { if (event.key === "Escape") setVisible(false); });
  mute.addEventListener("click", () => {
    // Muted by voice: the button ends that mute (gateway first, so the voice hears again).
    if (voiceMuted) {
      const id = callId;
      if (id) void fetch(base + "/call/" + id + "/unmute", { method: "POST", credentials: "same-origin", headers: { ...headers, "Content-Type": "application/json" }, body: "{}" }).catch(() => {});
      void applyVoiceMute(false, false);
      return;
    }
    muted = !muted; mute.textContent = muted ? "Unmute" : "Mute"; mute.setAttribute("aria-pressed", String(muted));
    workletNode?.port.postMessage({ muted });
    if (peer) for (const track of stream?.getAudioTracks?.() || []) track.enabled = !muted;
    updateTop();
  });
  // Leaving the page (a closing tab, but also a phone locking or switching apps) only SUSPENDS
  // the call on the server for a grace window; audio resuming or the event stream reconnecting
  // cancels it, otherwise it ends by itself.
  // A keepalive fetch outlives the page like a beacon does, and unlike a beacon it carries the
  // CSRF token in its header: the gateway reads the token from nowhere else, never from the URL.
  env.addEventListener?.("pagehide", () => {
    if (!callId) return;
    try { void fetch(base + "/call/" + callId + "/end?grace=1", { method: "POST", credentials: "same-origin", keepalive: true, headers: { ...headers, "Content-Type": "application/json" }, body: "{}" }).catch(() => {}); } catch (e) { /* the server times the call out */ }
  });
  document.addEventListener?.("visibilitychange", () => {
    if (!callId || document.visibilityState === "hidden") return;
    void holdWakeLock();
    if (events && events.readyState === 2) connectEvents();
  });
  const supported = Boolean(navigator.mediaDevices?.getUserMedia) && typeof AudioContext === "function";
  async function switchTo(next, id) {
    if (callId !== id) return;
    if (bound && bound.channelId === next.channelId && bound.threadTs === (next.threadTs || "")) return;
    say("Switching conversation…", "warn");
    try {
      const response = await fetch(base + "/call/" + id + "/switch", { method: "POST", credentials: "same-origin", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ channelId: next.channelId, threadTs: next.threadTs || "" }) });
      const data = await response.json().catch(() => ({}));
      if (callId !== id) return;
      if (!response.ok) throw new Error(data.error || "The call could not switch conversations.");
      bound = data.bound; showBinding(bound); sayLive();
    } catch (error) { if (callId === id) { say(error.message || "The call could not switch conversations.", "error"); setVisible(true); } }
  }
  function open(next) {
    if (callId && next?.channelId) {
      const id = callId;
      switchQueue = switchQueue.then(() => switchTo(next, id));
      return switchQueue;
    }
    if (!callId) { target = next || null; showBinding(null); timer.textContent = "00:00"; transcript.replaceChildren(); tasks.replaceChildren(); tasksSection.hidden = true;
      if (!supported) { start.disabled = true; say("This browser cannot capture audio. Use a current Chrome, Edge, Safari or Firefox over HTTPS.", "error"); }
      else say("Ready. Start the call when you are.", ""); }
    setVisible(true);
  }
  function toggle() { if (root.hidden) open(null); else setVisible(false); }
  return { open, toggle, active: () => Boolean(callId) };
}
