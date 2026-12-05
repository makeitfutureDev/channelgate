// Decoding a compressed response body so the scrubber can read it (src/gateway/egress/scrub.js).
//
// Why: the scrubber matches a secret's bytes. A swapped request already asks the upstream for an
// uncompressed body (`accept-encoding: identity`, proxy.js), but an upstream may compress anyway,
// and until this module such a body went back to the container unread — an echoed credential in
// a gzip'd error page was never replaced by its placeholder.
//
// What it does: for ONE known coding (gzip, deflate, br, zstd) it feeds the body to Node's own
// streaming decoder and hands back the decoded stream, which the proxy then scrubs and sends on
// without `content-encoding`. Memory stays bounded for a body of any size: nothing is buffered
// beyond the probe below.
//
// The rule that shapes it: a response is never corrupted. The proxy must decide the response
// HEADERS (decoded, or exactly as the upstream sent them) before it writes any of the body, so
// the first raw bytes — at most PROBE_BYTES — are held until the decoder has produced output.
//   - output arrived           → the body is decoded from here on; the held bytes are dropped;
//   - the decoder failed first → the header lied or the stream is not what it says: the held
//                                bytes and everything after them go out byte for byte, with the
//                                upstream's own headers (unscrubbed, as before this module);
//   - nothing to decode        → (an empty body) the same pass-through;
//   - PROBE_BYTES without output → the same pass-through: no real encoder does that.
// A failure AFTER decoded output has gone out cannot be undone and is never papered over: the
// stream is destroyed, the proxy drops the response, and the client sees a broken transfer —
// which is what its own decoder would have reported for that body.
//
// Not handled, on purpose: stacked codings (`gzip, br`) and codings this build cannot decode pass
// through unscrubbed. Scrubbing guards against a server that ECHOES a credential by accident; a
// server that wants to keep the value already has it.
import { PassThrough } from "node:stream";
import type { Readable, Transform } from "node:stream";
import zlib from "node:zlib";

export type BodyCoding = "gzip" | "deflate" | "br" | "zstd";

// How many raw bytes are held while waiting for the decoder's first output.
export const PROBE_BYTES = 1024 * 1024;

const hasZstd = typeof (zlib as { createZstdDecompress?: unknown }).createZstdDecompress === "function";
const NAMES: Readonly<Record<string, BodyCoding>> = Object.freeze({
  gzip: "gzip", "x-gzip": "gzip", deflate: "deflate", br: "br", ...(hasZstd ? { zstd: "zstd" as const } : {}),
});

/**
 * What a `content-encoding` header asks of the reader: "identity" (nothing to decode), one coding
 * this module decodes, or null (stacked or unknown — leave the body alone).
 */
export function decodableCoding(header: unknown): BodyCoding | "identity" | null {
  const text = Array.isArray(header) ? header.join(",") : header === undefined || header === null ? "" : String(header);
  const codings = text.split(",").map((part) => part.trim().toLowerCase()).filter((part) => part && part !== "identity");
  if (!codings.length) return "identity";
  if (codings.length > 1) return null;
  return Object.hasOwn(NAMES, codings[0]) ? NAMES[codings[0]] : null;
}

// HTTP's "deflate" is the zlib format (RFC 1950), but some servers send a bare deflate stream.
// A zlib header is two bytes: compression method 8 in the low nibble, and a check value that makes
// the pair a multiple of 31.
function looksLikeZlib(head: Buffer): boolean {
  return (head[0] & 0x0f) === 8 && ((head[0] << 8) | head[1]) % 31 === 0;
}

function decoderFor(coding: BodyCoding, head: Buffer): Transform {
  if (coding === "gzip") return zlib.createGunzip();
  if (coding === "br") return zlib.createBrotliDecompress();
  if (coding === "zstd") return (zlib as unknown as { createZstdDecompress(): Transform }).createZstdDecompress();
  return looksLikeZlib(head) ? zlib.createInflate() : zlib.createInflateRaw();
}

export interface DecodedBody {
  // true: `stream` carries the decoded body. false: `stream` carries the upstream's bytes unchanged.
  decoded: boolean;
  stream: Readable;
}

/**
 * Start reading `source` (a response body) as `coding`. Resolves once the answer is known — see
 * the header comment. Listeners are attached before this returns, so a caller may let the source
 * flow at once. The returned stream is destroyed (with the error) when decoding fails after the
 * decoded path was chosen, and when the source ends early.
 */
export function openDecodedBody(source: Readable, coding: BodyCoding, { probeBytes = PROBE_BYTES }: { probeBytes?: number } = {}): Promise<DecodedBody> {
  return new Promise((resolve) => {
    const out = new PassThrough();
    // Never an unhandled 'error': the caller adds its own listener to drop the response.
    out.on("error", () => {});
    const held: Buffer[] = [];
    let heldBytes = 0;
    let processedBytes = 0;
    let decoder: Transform | null = null;
    let sourceEnded = false;
    let state: "probing" | "decoded" | "raw" = "probing";

    const stopProbing = () => {
      source.off("data", onData);
      source.off("end", onEnd);
    };

    // The upstream's bytes, exactly: what was held, then whatever is still to come.
    const passThrough = () => {
      if (state !== "probing") return;
      state = "raw";
      stopProbing();
      decoder?.destroy();
      for (const chunk of held) out.write(chunk);
      held.length = 0;
      if (sourceEnded) out.end();
      else if (source.destroyed) out.destroy();
      else source.pipe(out);
      resolve({ decoded: false, stream: out });
    };

    const start = (head: Buffer): Transform => {
      const made = decoderFor(coding, head);
      const onFirstOutput = (chunk: Buffer) => {
        if (state !== "probing") return;
        state = "decoded";
        stopProbing();
        held.length = 0;
        made.off("data", onFirstOutput);
        out.write(chunk);
        made.pipe(out);
        if (!sourceEnded) source.pipe(made);
        resolve({ decoded: true, stream: out });
      };
      made.on("data", onFirstOutput);
      // An empty decoded body: nothing to scrub, so the original bytes are the right answer.
      made.on("end", passThrough);
      made.on("error", (error: Error) => {
        if (state === "probing") passThrough();
        else if (state === "decoded") out.destroy(error);
      });
      decoder = made;
      return made;
    };

    // The decoder reports each piece once it has read it — after any output that piece produced.
    // Counting THERE (not on arrival) keeps a fast upstream from outrunning the decoder's verdict.
    const feed = (to: Transform, piece: Buffer) => {
      to.write(piece, () => {
        processedBytes += piece.length;
        if (processedBytes > probeBytes) passThrough();
      });
    };

    function onData(chunk: Buffer) {
      held.push(chunk);
      heldBytes += chunk.length;
      if (decoder) {
        feed(decoder, chunk);
      } else if (coding !== "deflate" || heldBytes >= 2) {
        // "deflate" needs two bytes to tell its two framings apart.
        const made = start(held.length === 1 ? chunk : Buffer.concat(held));
        for (const piece of held) feed(made, piece);
      }
      // Hold no more than the probe: the source waits for the verdict, which resumes it.
      if (state === "probing" && heldBytes > probeBytes) source.pause();
    }

    function onEnd() {
      sourceEnded = true;
      // Too short to be a stream at all (no bytes, or one byte of "deflate").
      if (!decoder) passThrough();
      else decoder.end();
    }

    source.on("data", onData);
    source.on("end", onEnd);
    // The source went away before its end (the upstream reset, the proxy dropped the request):
    // free the decoder and end the output as broken, never as complete.
    source.once("close", () => {
      if (sourceEnded || source.readableEnded) return;
      if (state === "probing") passThrough();
      decoder?.destroy();
      out.destroy();
    });
  });
}
