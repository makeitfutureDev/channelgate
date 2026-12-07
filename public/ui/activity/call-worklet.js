// Generated from ui/activity/call-worklet.ts by npm run build:ui.
const scope = globalThis;
const DEFAULT_RATE = 16000;
const BATCH_SECONDS = 0.12;
class CgCaptureProcessor extends scope.AudioWorkletProcessor {
    chunks = [];
    length = 0;
    target = Math.max(1, Math.round(scope.sampleRate * BATCH_SECONDS));
    muted = false;
    rate = DEFAULT_RATE;
    constructor(options) {
        super(options);
        const wanted = options?.processorOptions?.targetRate;
        if (typeof wanted === "number" && Number.isFinite(wanted) && wanted > 0)
            this.rate = wanted;
        this.port.onmessage = (event) => {
            if (event.data && typeof event.data.muted === "boolean")
                this.muted = event.data.muted;
        };
    }
    process(inputs) {
        const channel = inputs[0]?.[0];
        if (!channel || this.muted)
            return true;
        this.chunks.push(Float32Array.from(channel));
        this.length += channel.length;
        if (this.length >= this.target)
            this.flush();
        return true;
    }
    flush() {
        const joined = new Float32Array(this.length);
        let offset = 0;
        for (const chunk of this.chunks) {
            joined.set(chunk, offset);
            offset += chunk.length;
        }
        this.chunks = [];
        this.length = 0;
        const ratio = scope.sampleRate / this.rate;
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
scope.registerProcessor("cg-capture", CgCaptureProcessor);
export {};
