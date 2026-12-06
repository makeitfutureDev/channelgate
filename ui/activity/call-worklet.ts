// The voice call's capture processor, loaded by ./call-overlay.ts with audioWorklet.addModule from
// this release (the page's script-src is the release path, which governs worklets too). It
// batches ~120 ms of mono audio, resamples to the call's input rate (16 kHz unless the page says
// otherwise in processorOptions.targetRate) when the AudioContext could not be opened at that
// rate, and posts Int16 PCM to the page. A `{ muted }` message from the page stops the capture.
//
// It runs in the AudioWorkletGlobalScope, whose names the DOM library does not declare: they are
// read from that scope's globalThis.
import type { CaptureMessage, CaptureOptions } from "../contracts/voice.ts";

interface ProcessorOptions { processorOptions?: CaptureOptions }
interface WorkletScope {
  readonly sampleRate: number;
  readonly AudioWorkletProcessor: new (options?: ProcessorOptions) => { readonly port: MessagePort };
  registerProcessor(name: string, processor: new (options?: ProcessorOptions) => { readonly port: MessagePort }): void;
}
const scope = globalThis as unknown as WorkletScope;

const DEFAULT_RATE = 16000;
const BATCH_SECONDS = 0.12;

class CgCaptureProcessor extends scope.AudioWorkletProcessor {
  chunks: Float32Array[] = [];
  length = 0;
  target = Math.max(1, Math.round(scope.sampleRate * BATCH_SECONDS));
  muted = false;
  rate = DEFAULT_RATE;

  constructor(options?: ProcessorOptions) {
    super(options);
    const wanted = options?.processorOptions?.targetRate;
    if (typeof wanted === "number" && Number.isFinite(wanted) && wanted > 0) this.rate = wanted;
    this.port.onmessage = (event: MessageEvent<Partial<CaptureMessage> | null>) => {
      if (event.data && typeof event.data.muted === "boolean") this.muted = event.data.muted;
    };
  }

  process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (!channel || this.muted) return true;
    this.chunks.push(Float32Array.from(channel));
    this.length += channel.length;
    if (this.length >= this.target) this.flush();
    return true;
  }

  flush(): void {
    const joined = new Float32Array(this.length);
    let offset = 0;
    for (const chunk of this.chunks) { joined.set(chunk, offset); offset += chunk.length; }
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
