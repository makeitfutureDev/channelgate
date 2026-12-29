// Generated from ui/activity/call-overlay.ts by npm run build:ui.
import { ApiError } from "../kit/api.js";
import { fragment, h } from "../kit/dom.js";
import { releaseBase } from "../kit/modules.js";
import { reloadRequired } from "../kit/release.js";
export const CALL_FOOTER = "Everything said is logged into the conversation the call is in. Say which conversation to open, or ask what you are working on.";
const ENDED = "The call ended.";
const ENDED_TRANSCRIPT = "The transcript is in the conversation the call is in.";
const WORKLET_DEFAULT = "activity/call-worklet.js";
const WORKLET_PATH = /^activity(?:\/[a-z0-9][a-z0-9-]*)+\.js$/;
const errorText = (error, fallback) => {
    if (error instanceof ApiError) {
        const said = error.body?.error;
        return typeof said === "string" && said ? said : fallback;
    }
    return error instanceof Error && error.message ? error.message : fallback;
};
const fmt = (ms) => {
    const s = Math.floor(ms / 1000);
    return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
};
export function mountCallOverlay(host, surface) {
    const boot = surface.boot;
    if (!boot?.voice)
        throw new TypeError("Voice calls are not on for this session");
    const { api } = surface;
    const voice = boot.voice;
    const agent = boot.agent.trim() || "ChannelGate";
    const inputRate = voice.sampleRates.input, outputRate = voice.sampleRates.output;
    const workletUrl = releaseBase() + (WORKLET_PATH.test(voice.worklet) ? voice.worklet : WORKLET_DEFAULT);
    // The writes that do not go through the JSON client (audio, the page-hide notice) carry the same
    // headers it adds.
    const rawHeaders = (type) => ({ "X-CG-CSRF": boot.csrf, "X-CG-UI-Client": boot.ui, "Content-Type": type });
    // Ending a call only takes from what the tab can do, so the request names no release: a tab whose
    // release a raised security epoch revoked is refused everything else (409) but can still hang up,
    // and the gateway never keeps a call open for a tab that is reloading. A keepalive request
    // outlives the page; `grace` (leaving the page) only suspends the call.
    const endAtGateway = (id, grace = false) => {
        try {
            return fetch(api.url(`/call/${encodeURIComponent(id)}/end${grace ? "?grace=1" : ""}`), { method: "POST", credentials: "same-origin", cache: "no-store", keepalive: true,
                headers: { "X-CG-CSRF": boot.csrf, "Content-Type": "application/json" }, body: "{}" }).then(() => { }, () => { });
        }
        catch {
            return Promise.resolve(); /* the server times the call out */
        }
    };
    const part = (element, name) => { element.dataset.call = name; return element; };
    const closeButton = part(h("button", { class: "call-hide", attrs: { type: "button", title: "Hide the panel — the call keeps going" }, aria: { label: "Hide call panel" } }, "×"), "close");
    const binding = part(h("p", { class: "call-binding" }, "Not in a conversation yet."), "binding");
    const start = part(h("button", { class: "primary", attrs: { type: "button" } }, "Start call"), "start");
    const hangup = part(h("button", { class: "danger", attrs: { type: "button", hidden: true } }, "Hang up"), "hangup");
    const mute = part(h("button", { attrs: { type: "button", hidden: true }, aria: { pressed: false } }, "Mute"), "mute");
    const timer = part(h("span", { class: "timer" }, "00:00"), "timer");
    const status = part(h("p", { class: "call-status", attrs: { role: "status" }, aria: { live: "polite" } }), "status");
    const minutesLine = part(h("p", { class: "call-foot", attrs: { hidden: true } }), "minutes");
    const transcript = part(h("div", { class: "call-transcript", aria: { label: "Transcript", live: "polite" } }), "transcript");
    const tasks = part(h("ul"), "tasks");
    const tasksSection = part(h("section", { class: "call-tasks", attrs: { hidden: true } }, h("h3", null, "Tasks sent to the agent"), tasks), "tasks-section");
    const title = h("h2", { attrs: { id: "call-title" } });
    title.textContent = `📞 Call ${agent}`;
    const root = h("aside", { attrs: { id: "call-overlay", hidden: true }, aria: { labelledby: "call-title" } }, h("div", { class: "call-head" }, title, closeButton), h("div", { class: "call-body" }, binding, h("div", { class: "call-controls" }, start, hangup, mute, timer), status, minutesLine, h("h3", { class: "call-transcript-label" }, "Transcript"), transcript, tasksSection, h("p", { class: "call-foot" }, CALL_FOOTER)));
    const topButton = h("button", { attrs: { id: "call-agent", type: "button", title: "Start a voice call with the agent" }, aria: { label: "Call the agent", pressed: false } }, "📞", h("span", { class: "call-text" }, " Call"));
    host.append(root);
    let callId = "", target = null, events = null;
    let capture = null, player = null, workletNode = null, processor = null;
    let stream = null, muted = false, startedAt = 0, tick = null;
    let wakeLock = null;
    // Muted BY VOICE (gateway state): the gateway stops passing audio to the voice and listens for
    // the unmute phrase itself (`listening`). Unlike `muted` (the button), audio keeps flowing to the
    // gateway — for a ChatGPT call through the same capture a Gemini call uses, never to OpenAI.
    let listenerStream = null;
    let voiceMuted = false, listening = false;
    let playhead = 0;
    const playing = new Set();
    let peer = null, remoteAudio = null, alive = null, provider = "";
    const webrtc = typeof globalThis.RTCPeerConnection === "function";
    let bound = null, switchQueue = Promise.resolve();
    let unmounted = false;
    // The header button: "📞 Call" when idle; while connected a green "● In call 01:23" (🔇 when
    // muted, amber while reconnecting, red on a voice error) that shows or hides the side panel.
    function updateTop() {
        const shown = !root.hidden;
        topButton.setAttribute("aria-pressed", String(shown));
        if (!callId) {
            delete topButton.dataset.live;
            topButton.replaceChildren("📞", h("span", { class: "call-text" }, " Call"));
            topButton.title = "Start a voice call with the agent";
            topButton.setAttribute("aria-label", "Call the agent");
            return;
        }
        const tone = status.dataset.tone;
        topButton.dataset.live = tone === "warn" || tone === "error" ? tone : "";
        const quiet = muted || voiceMuted;
        topButton.replaceChildren(h("span", { class: "call-live-dot", aria: { hidden: true } }), (quiet ? "🔇 " : "") + "In call " + timer.textContent);
        const label = "In a call" + (quiet ? " (muted)" : "") + " · " + binding.textContent + " · " + status.textContent + (shown ? " — hide the call panel" : " — show the transcript");
        topButton.title = label;
        topButton.setAttribute("aria-label", label);
    }
    function say(text, tone = "") { status.textContent = text; status.dataset.tone = tone; updateTop(); }
    function setVisible(value) {
        const wasInside = root.contains(document.activeElement);
        root.hidden = !value;
        document.documentElement.classList.toggle("call-open", value);
        updateTop();
        if (value)
            (callId ? hangup : start.disabled ? closeButton : start).focus();
        else if (wasInside)
            topButton.focus();
    }
    function showBinding(current) {
        if (!current || !current.channelName) {
            // A call link names its conversation by id only (boot.voice.callTarget): the panel still
            // says the call has somewhere to go, instead of "Not in a conversation yet".
            binding.textContent = target && target.channelName
                ? "Will open in " + target.channelName + (target.title ? " · " + target.title : "")
                : target && target.channelId
                    ? "Will open in the " + (target.threadTs ? "thread" : "conversation") + " you opened this call from."
                    : "Not in a conversation yet. Ask the agent what you are working on, or name a conversation.";
            updateTop();
            return;
        }
        binding.replaceChildren("In ", h("strong", null, current.channelName), current.title ? " · " + current.title : current.threadTs ? " · thread" : " · your first request opens a new thread here");
        updateTop();
    }
    // Keep the phone's screen on while the call is up (re-acquired when the page is shown again).
    async function holdWakeLock() {
        const lock = navigator.wakeLock;
        if (!callId || !lock?.request || document.visibilityState === "hidden")
            return;
        try {
            wakeLock = await lock.request("screen");
            wakeLock.addEventListener?.("release", () => { wakeLock = null; });
        }
        catch {
            wakeLock = null;
        }
    }
    function releaseWakeLock() {
        const lock = wakeLock;
        wakeLock = null;
        try {
            void lock?.release().catch(() => { });
        }
        catch { /* released already */ }
    }
    function line(who, text, ms) {
        const row = h("div", { class: ["line", who], dataset: { ms: String(ms || 0) } }, h("span", { class: "who" }, who === "caller" ? "You" : agent), h("span", { class: "text" }, text));
        return row;
    }
    function showTranscript(entries) {
        transcript.replaceChildren(...entries.map(row => line(row.who, row.text, row.ms)));
        transcript.scrollTop = transcript.scrollHeight;
    }
    function updateLine(event) {
        const last = transcript.lastElementChild;
        const text = last?.querySelector(".text");
        if (last && text && last.classList.contains(event.who) && last.dataset.ms === String(event.ms ?? 0))
            text.textContent = event.text;
        else
            transcript.append(line(event.who, event.text, event.ms));
        transcript.scrollTop = transcript.scrollHeight;
    }
    function showTask(task) {
        const id = String(task.id);
        let row = Array.from(tasks.children).find(item => item.dataset.task === id);
        if (!row) {
            row = h("li", { dataset: { task: id } });
            tasks.append(row);
        }
        row.replaceChildren(fragment(h("span", { class: ["call-pill", task.status] }, task.status), h("span", { class: "request" }, (task.channelName ? task.channelName + ": " : "") + task.request), task.activity ? h("div", { class: "call-summary" }, "Agent is " + task.activity) : null, task.summary ? h("div", { class: "call-summary" }, task.summary) : null));
        tasksSection.hidden = false;
    }
    function playAudio(base64) {
        if (!player)
            return;
        const bytes = atob(base64), samples = new Float32Array(bytes.length >> 1);
        for (let i = 0; i < samples.length; i++) {
            const v = (bytes.charCodeAt(2 * i + 1) << 8) | bytes.charCodeAt(2 * i);
            samples[i] = (v >= 0x8000 ? v - 0x10000 : v) / 32768;
        }
        if (!samples.length)
            return;
        const buffer = player.createBuffer(1, samples.length, outputRate);
        buffer.copyToChannel(samples, 0);
        const source = player.createBufferSource();
        source.buffer = buffer;
        source.connect(player.destination);
        const at = Math.max(player.currentTime + 0.02, playhead);
        source.start(at);
        playhead = at + buffer.duration;
        playing.add(source);
        source.onended = () => playing.delete(source);
    }
    function stopPlayback() {
        for (const source of playing) {
            try {
                source.stop();
            }
            catch { /* ended */ }
        }
        playing.clear();
        if (player)
            playhead = player.currentTime;
    }
    async function send(buffer) {
        const id = callId;
        if (!id || muted)
            return;
        try {
            const response = await fetch(api.url(`/call/${encodeURIComponent(id)}/audio`), { method: "POST", credentials: "same-origin", cache: "no-store", headers: rawHeaders("application/octet-stream"), body: buffer });
            if (callId !== id)
                return;
            if (response.status === 409) {
                const answer = await response.json().catch(() => ({}));
                if (callId !== id)
                    return;
                // This tab's release was revoked: the call ends at the gateway too, before the tab reloads.
                if (answer.code === "ui_reload_required") {
                    endLocal(ENDED);
                    void endAtGateway(id);
                    reloadRequired();
                    return;
                }
            }
            if (response.status === 401 || response.status === 403 || response.status === 404 || response.status === 409)
                endLocal(ENDED);
        }
        catch { /* a dropped chunk is fine; the next one follows in 120 ms */ }
    }
    // A short two-note cue when the microphone is muted (falling) or unmuted (rising) by voice.
    function chime(up) {
        if (!player || typeof player.createOscillator !== "function")
            return;
        try {
            const t = player.currentTime, osc = player.createOscillator(), gain = player.createGain();
            osc.frequency.setValueAtTime(up ? 520 : 780, t);
            osc.frequency.setValueAtTime(up ? 780 : 520, t + 0.09);
            gain.gain.setValueAtTime(0.0001, t);
            gain.gain.exponentialRampToValueAtTime(0.08, t + 0.01);
            gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
            osc.connect(gain);
            gain.connect(player.destination);
            osc.start(t);
            osc.stop(t + 0.22);
        }
        catch { /* no cue */ }
    }
    function sayLive() {
        if (voiceMuted)
            say(listening ? "Muted — say “unmute” to talk again, or tap Unmute." : "Muted — tap Unmute to talk again.", "warn");
        else
            say("Connected — start talking", "live");
    }
    function showMute() {
        const on = muted || voiceMuted;
        mute.textContent = on ? "Unmute" : "Mute";
        mute.setAttribute("aria-pressed", String(on));
        updateTop();
    }
    // The gateway muted or unmuted the call because the caller said so (or the Unmute button ended a
    // voice mute). A ChatGPT call swaps its microphone between OpenAI and the gateway's listener.
    async function applyVoiceMute(on, heard) {
        const changed = voiceMuted !== on;
        voiceMuted = on;
        listening = on && heard === true;
        if (changed && callId) {
            if (provider === "chatgpt") {
                for (const track of stream?.getAudioTracks() ?? [])
                    track.enabled = !on && !muted;
                if (on && listening && !muted) {
                    try {
                        await openCapture();
                    }
                    catch { /* the button still unmutes */ }
                }
                if (!on)
                    closeGatewayCapture();
            }
            chime(!on);
        }
        showMute();
        sayLive();
    }
    function closeGatewayCapture() {
        if (provider !== "chatgpt")
            return;
        for (const track of listenerStream?.getTracks() ?? [])
            track.stop();
        listenerStream = null;
        try {
            workletNode?.disconnect();
            processor?.disconnect();
        }
        catch { /* fine */ }
        try {
            void capture?.close().catch(() => { });
        }
        catch { /* fine */ }
        capture = workletNode = processor = null;
    }
    async function openMicrophone() {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
        // The Gemini player is opened inside the Start click, before any network wait, so mobile
        // browsers count it as user-started audio. A ChatGPT call simply never uses it.
        if (!player) {
            player = new globalThis.AudioContext({ sampleRate: outputRate });
            try {
                await player.resume();
            }
            catch { /* resumed later */ }
        }
    }
    // ChatGPT: microphone up and voice down over WebRTC, negotiated through the gateway. The voice
    // plays through a hidden inline audio element in the panel, as the server's panel does (a phone
    // browser plays an element of the page more readily than a detached one).
    async function openPeer(id) {
        const connection = new globalThis.RTCPeerConnection();
        peer = connection;
        // (`audio` is not one of the kit's h() elements; it carries no content, only a stream.)
        const audio = part(document.createElement("audio"), "remote-audio");
        audio.autoplay = true;
        audio.hidden = true;
        audio.setAttribute("playsinline", "");
        root.append(audio);
        remoteAudio = audio;
        connection.ontrack = event => { if (remoteAudio === audio) {
            audio.srcObject = event.streams[0] ?? null;
            void audio.play().catch(() => { });
        } };
        connection.onconnectionstatechange = () => {
            if (peer !== connection || callId !== id)
                return;
            if (connection.connectionState === "failed")
                say("The audio connection to ChatGPT failed. Hang up and call again.", "error");
            else if (connection.connectionState === "disconnected")
                say("Audio connection interrupted — reconnecting…", "warn");
            else if (connection.connectionState === "connected" && status.dataset.tone !== "live")
                sayLive();
        };
        for (const track of stream?.getAudioTracks() ?? [])
            connection.addTrack(track, stream);
        connection.createDataChannel("oai-events");
        await connection.setLocalDescription(await connection.createOffer());
        let answer;
        try {
            answer = await api.post(`/call/${encodeURIComponent(id)}/offer`, { sdp: connection.localDescription?.sdp ?? "" });
        }
        catch (error) {
            throw new Error(errorText(error, "ChatGPT voice could not connect."));
        }
        if (!answer?.sdp)
            throw new Error("ChatGPT voice could not connect.");
        await connection.setRemoteDescription({ type: "answer", sdp: answer.sdp });
        alive = setInterval(() => {
            if (callId !== id)
                return;
            api.post(`/call/${encodeURIComponent(id)}/alive`, {}).catch(error => {
                if (callId !== id || !(error instanceof ApiError))
                    return;
                // A revoked release (the client reloads the tab): the call ends at the gateway too.
                if (error.code === "ui_reload_required") {
                    endLocal(ENDED);
                    void endAtGateway(id);
                }
                else if (error.status === 404)
                    endLocal(ENDED);
            });
        }, 20000);
    }
    // Gemini: microphone captured here and relayed through the gateway in 120 ms batches.
    async function openCapture() {
        if (!stream)
            await openMicrophone();
        let context;
        try {
            context = new globalThis.AudioContext({ sampleRate: inputRate });
        }
        catch {
            context = new globalThis.AudioContext();
        }
        capture = context;
        // A disabled WebRTC track yields silence to every consumer. Only the local listener
        // receives this independently enabled clone of the same microphone.
        if (provider === "chatgpt") {
            listenerStream = stream.clone();
            for (const track of listenerStream.getAudioTracks())
                track.enabled = true;
        }
        const source = context.createMediaStreamSource(listenerStream ?? stream);
        try {
            await context.audioWorklet.addModule(workletUrl);
            if (capture !== context)
                return;
            const node = new globalThis.AudioWorkletNode(context, "cg-capture", { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, processorOptions: { targetRate: inputRate } });
            workletNode = node;
            node.port.onmessage = event => { if (capture === context)
                void send(event.data); };
            if (muted)
                node.port.postMessage({ muted });
            source.connect(node);
        }
        catch {
            if (capture !== context)
                return;
            // No AudioWorklet: the older ScriptProcessor does the same batching on the main thread.
            const ratio = context.sampleRate / inputRate, batch = Math.round(context.sampleRate * 0.12);
            let pending = [], pendingLength = 0;
            const fallback = context.createScriptProcessor(2048, 1, 1);
            processor = fallback;
            fallback.onaudioprocess = event => {
                if (muted || capture !== context)
                    return;
                const input = event.inputBuffer.getChannelData(0);
                pending.push(Float32Array.from(input));
                pendingLength += input.length;
                if (pendingLength < batch)
                    return;
                const joined = new Float32Array(pendingLength);
                let offset = 0;
                for (const chunk of pending) {
                    joined.set(chunk, offset);
                    offset += chunk.length;
                }
                pending = [];
                pendingLength = 0;
                const outLength = Math.floor(joined.length / ratio), pcm = new Int16Array(outLength);
                for (let i = 0; i < outLength; i++) {
                    const index = Math.min(joined.length - 1, Math.floor(i * ratio));
                    pcm[i] = Math.max(-32768, Math.min(32767, Math.round(joined[index] * 32767)));
                }
                void send(pcm.buffer);
            };
            source.connect(fallback);
            fallback.connect(context.destination);
        }
        // Browsers may keep a context created after an await suspended; resume both explicitly.
        try {
            await context.resume();
        }
        catch { /* already running */ }
        if (capture !== context)
            return;
        if (!player)
            player = new globalThis.AudioContext({ sampleRate: outputRate });
        await player.resume();
    }
    function closeCapture() {
        closeGatewayCapture();
        if (alive) {
            clearInterval(alive);
            alive = null;
        }
        try {
            peer?.close();
        }
        catch { /* fine */ }
        if (remoteAudio) {
            remoteAudio.pause();
            remoteAudio.srcObject = null;
            remoteAudio.remove();
        }
        peer = null;
        remoteAudio = null;
        try {
            workletNode?.disconnect();
            processor?.disconnect();
        }
        catch { /* fine */ }
        for (const track of stream?.getTracks() ?? [])
            track.stop();
        stopPlayback();
        for (const context of [capture, player]) {
            try {
                void context?.close().catch(() => { });
            }
            catch { /* fine */ }
        }
        capture = player = workletNode = processor = stream = null;
    }
    function stopTimers() {
        if (events) {
            events.close();
            events = null;
        }
        if (tick) {
            clearInterval(tick);
            tick = null;
        }
    }
    function endLocal(message) {
        stopTimers();
        closeCapture();
        releaseWakeLock();
        callId = "";
        voiceMuted = false;
        listening = false;
        start.hidden = false;
        hangup.hidden = true;
        mute.hidden = true;
        if (unmounted)
            return;
        say(message, "ended");
        setVisible(true);
    }
    function onEvent(event) {
        switch (event.type) {
            case "state":
                showTranscript(event.transcript ?? []);
                for (const task of event.tasks ?? [])
                    showTask(task);
                bound = event.bound ?? null;
                showBinding(bound);
                if (event.muted)
                    void applyVoiceMute(true, event.listening);
                if (event.status === "live")
                    sayLive();
                return;
            case "ready":
                sayLive();
                return;
            case "mute":
                void applyVoiceMute(event.muted === true, event.listening);
                return;
            case "bound": {
                const { type: _type, ...next } = event;
                bound = next;
                showBinding(bound);
                return;
            }
            case "audio":
                playAudio(event.data);
                return;
            case "interrupted":
                stopPlayback();
                return;
            case "transcript":
                updateLine(event);
                return;
            case "task":
                showTask(event);
                return;
            case "error":
                say("Voice service: " + (event.message ?? ""), "error");
                return;
            case "suspended":
                say("Page in the background — the call stays up for a moment; come back to continue.", "warn");
                return;
            case "resumed":
                sayLive();
                return;
            case "ended":
                endLocal("Call ended (" + (event.reason || "hung up") + "). " + ENDED_TRANSCRIPT);
                return;
        }
    }
    function connectEvents() {
        const source = new EventSource(api.url(`/call/${encodeURIComponent(callId)}/events`) + "?ui=" + encodeURIComponent(boot.ui));
        events = source;
        source.onmessage = message => {
            let event;
            try {
                event = JSON.parse(String(message.data));
            }
            catch {
                return;
            }
            if (event && typeof event === "object" && typeof event.type === "string")
                onEvent(event);
        };
        source.onerror = () => { if (callId && events === source)
            say("Reconnecting…", "warn"); };
    }
    async function begin() {
        start.disabled = true;
        say("Asking for the microphone…");
        try {
            await openMicrophone();
            say("Calling…");
            const body = { ...(target && target.channelId ? { channelId: target.channelId, threadTs: target.threadTs || "" } : {}), webrtc };
            let data;
            try {
                data = await api.post("/call/start", body);
            }
            catch (error) {
                throw new Error(errorText(error, "The call could not start."));
            }
            if (!data?.id)
                throw new Error("The call could not start.");
            callId = data.id;
            startedAt = Date.now();
            provider = data.provider || "gemini";
            minutesLine.textContent = data.minutes?.text ? "ChatGPT plan voice: " + data.minutes.text : "";
            minutesLine.hidden = !minutesLine.textContent;
            muted = false;
            voiceMuted = false;
            listening = false;
            showMute();
            transcript.replaceChildren();
            tasks.replaceChildren();
            tasksSection.hidden = true;
            bound = data.bound ?? null;
            showBinding(bound);
            connectEvents();
            start.hidden = true;
            hangup.hidden = false;
            mute.hidden = false;
            tick = setInterval(() => { timer.textContent = fmt(Date.now() - startedAt); updateTop(); }, 1000);
            say(provider === "chatgpt" ? "Connecting to ChatGPT voice…" : "Connecting to the voice service…");
            if (provider === "chatgpt")
                await openPeer(callId);
            else
                await openCapture();
            void holdWakeLock();
        }
        catch (error) {
            const failed = callId;
            if (failed)
                await endAtGateway(failed);
            stopTimers();
            callId = "";
            start.hidden = false;
            hangup.hidden = true;
            mute.hidden = true;
            closeCapture();
            say(errorText(error, "The call could not start."), "error");
        }
        finally {
            start.disabled = false;
        }
    }
    async function finish() {
        const id = callId;
        if (!id)
            return;
        hangup.disabled = true;
        await endAtGateway(id);
        hangup.disabled = false;
        endLocal("Call ended. " + ENDED_TRANSCRIPT);
    }
    start.addEventListener("click", () => { void begin(); });
    hangup.addEventListener("click", () => { void finish(); });
    // Hiding the panel never ends the call; the header button brings it back.
    closeButton.addEventListener("click", () => setVisible(false));
    root.addEventListener("keydown", event => { if (event.key === "Escape")
        setVisible(false); });
    topButton.addEventListener("click", () => toggle());
    mute.addEventListener("click", () => {
        // Muted by voice: the button ends that mute (gateway first, so the voice hears again).
        if (voiceMuted) {
            const id = callId;
            if (id)
                api.post(`/call/${encodeURIComponent(id)}/unmute`, {}).catch(() => { });
            void applyVoiceMute(false, false);
            return;
        }
        muted = !muted;
        showMute();
        workletNode?.port.postMessage({ muted });
        if (peer)
            for (const track of stream?.getAudioTracks() ?? [])
                track.enabled = !muted;
    });
    // Leaving the page (a closing tab, but also a phone locking or switching apps) only SUSPENDS
    // the call on the server for a grace window; audio resuming or the event stream reconnecting
    // cancels it, otherwise it ends by itself. A keepalive fetch outlives the page like a beacon
    // does, and unlike a beacon it carries the CSRF token in its header: the gateway reads the token
    // from nowhere else, never from the URL.
    const pageHide = () => { if (callId)
        void endAtGateway(callId, true); };
    const visibility = () => {
        if (!callId || document.visibilityState === "hidden")
            return;
        void holdWakeLock();
        if (events && events.readyState === EventSource.CLOSED)
            connectEvents();
    };
    globalThis.addEventListener("pagehide", pageHide);
    document.addEventListener("visibilitychange", visibility);
    const supported = Boolean(navigator.mediaDevices?.getUserMedia) && typeof globalThis.AudioContext === "function";
    async function switchTo(next, id) {
        if (callId !== id)
            return;
        if (bound && bound.channelId === next.channelId && (bound.threadTs || "") === (next.threadTs || ""))
            return;
        say("Switching conversation…", "warn");
        try {
            let data;
            try {
                data = await api.post(`/call/${encodeURIComponent(id)}/switch`, { channelId: next.channelId, threadTs: next.threadTs || "" });
            }
            catch (error) {
                throw new Error(errorText(error, "The call could not switch conversations."));
            }
            if (callId !== id)
                return;
            bound = data?.bound ?? null;
            showBinding(bound);
            sayLive();
        }
        catch (error) {
            if (callId === id) {
                say(errorText(error, "The call could not switch conversations."), "error");
                setVisible(true);
            }
        }
    }
    function open(next = null) {
        if (unmounted)
            return Promise.resolve();
        if (callId && next?.channelId) {
            const id = callId;
            switchQueue = switchQueue.then(() => switchTo(next, id));
            return switchQueue;
        }
        if (!callId) {
            target = next ? { ...next } : null;
            showBinding(null);
            timer.textContent = "00:00";
            transcript.replaceChildren();
            tasks.replaceChildren();
            tasksSection.hidden = true;
            if (!supported) {
                start.disabled = true;
                say("This browser cannot capture audio. Use a current Chrome, Edge, Safari or Firefox over HTTPS.", "error");
            }
            else
                say("Ready. Start the call when you are.");
        }
        setVisible(true);
        return Promise.resolve();
    }
    function toggle() { if (root.hidden)
        void open(null);
    else
        setVisible(false); }
    return {
        panel: root,
        button: topButton,
        open,
        toggle,
        active: () => Boolean(callId),
        unmount() {
            if (unmounted)
                return;
            unmounted = true;
            const id = callId;
            if (id)
                void endAtGateway(id);
            endLocal(ENDED);
            globalThis.removeEventListener("pagehide", pageHide);
            document.removeEventListener("visibilitychange", visibility);
            document.documentElement.classList.remove("call-open");
            root.remove();
            topButton.remove();
        },
    };
}
