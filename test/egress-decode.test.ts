// Decoding a compressed response body for the scrubber (src/gateway/egress/decode.ts).
//
// What must hold: each known coding is decoded from REAL compressed bytes, in any chunking; the
// body is never corrupted — a header that lies, a stream that fails before its first output, an
// empty body and a probe that runs out all hand back the upstream's bytes exactly; a failure after
// decoded output is an error on the stream, never a silently shortened body; memory stays bounded
// (the source is paused once the probe is full).
import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { PassThrough, Readable } from "node:stream";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const { decodableCoding, openDecodedBody, PROBE_BYTES } = await import("../src/gateway/egress/decode.ts");
type Coding = "gzip" | "deflate" | "br" | "zstd";

const hasZstd = typeof (zlib as { zstdCompressSync?: unknown }).zstdCompressSync === "function";
const TEXT = Buffer.from(`{"echo":"Bearer real-${crypto.randomBytes(12).toString("hex")}","pad":"${"lorem ipsum ".repeat(4000)}"}`);

const encoders: Record<string, (body: Buffer) => Buffer> = {
  gzip: (body) => zlib.gzipSync(body),
  deflate: (body) => zlib.deflateSync(body),
  "deflate-raw": (body) => zlib.deflateRawSync(body),
  br: (body) => zlib.brotliCompressSync(body),
  ...(hasZstd ? { zstd: (body: Buffer) => (zlib as unknown as { zstdCompressSync(b: Buffer): Buffer }).zstdCompressSync(body) } : {}),
};
const codingOf = (name: string): Coding => (name === "deflate-raw" ? "deflate" : name) as Coding;

// A body source that delivers `bytes` in pieces of `size`, one per turn of the event loop.
function sourceOf(bytes: Buffer, size = bytes.length || 1): Readable {
  const pieces: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += size) pieces.push(bytes.subarray(at, at + size));
  return Readable.from(pieces, { objectMode: false });
}

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

test("decodableCoding reads one known coding, treats identity as none, and leaves the rest alone", () => {
  assert.equal(decodableCoding(undefined), "identity");
  assert.equal(decodableCoding(""), "identity");
  assert.equal(decodableCoding("identity"), "identity");
  assert.equal(decodableCoding("gzip"), "gzip");
  assert.equal(decodableCoding(" GZIP "), "gzip");
  assert.equal(decodableCoding("x-gzip"), "gzip");
  assert.equal(decodableCoding("deflate"), "deflate");
  assert.equal(decodableCoding("br"), "br");
  assert.equal(decodableCoding("identity, br"), "br");
  assert.equal(decodableCoding(["gzip"]), "gzip");
  assert.equal(decodableCoding("zstd"), hasZstd ? "zstd" : null);
  // Stacked, unknown, and names that only exist on Object.prototype.
  for (const header of ["gzip, br", ["gzip", "br"], "compress", "dcb", "constructor", "__proto__", "gzip;q=1"]) {
    assert.equal(decodableCoding(header), null, JSON.stringify(header));
  }
});

for (const name of Object.keys(encoders)) {
  test(`${name}: a real compressed body is decoded, whole and in small pieces`, async () => {
    const compressed = encoders[name](TEXT);
    assert.ok(compressed.length < TEXT.length / 4, "the fixture really is compressed");
    for (const size of [compressed.length, 1, 7, 1024]) {
      const body = await openDecodedBody(sourceOf(compressed, size), codingOf(name));
      assert.equal(body.decoded, true, `pieces of ${size}`);
      assert.ok((await collect(body.stream)).equals(TEXT), `pieces of ${size}`);
    }
  });
}

test("a header that lies hands back the upstream's bytes exactly", async () => {
  const plain = Buffer.from(`plain text labelled as compressed ${"x".repeat(5000)}`);
  for (const coding of ["gzip", "deflate", ...(hasZstd ? ["zstd"] : [])] as Coding[]) {
    for (const size of [plain.length, 3, 512]) {
      const body = await openDecodedBody(sourceOf(plain, size), coding);
      assert.equal(body.decoded, false, `${coding}, pieces of ${size}`);
      assert.ok((await collect(body.stream)).equals(plain), `${coding}, pieces of ${size}`);
    }
  }
  // Random bytes: whatever each decoder makes of them, an undecoded body is the original bytes.
  // About 4% of random 64 KiB buffers are a complete, valid brotli stream, which would decode
  // without an error; draw again until every decoder under test refuses the bytes.
  const refusedByAll = (bytes: Buffer) => [
    () => zlib.gunzipSync(bytes), () => zlib.brotliDecompressSync(bytes),
    ...(hasZstd ? [() => (zlib as any).zstdDecompressSync(bytes)] : []),
  ].every((decode) => { try { decode(); return false; } catch { return true; } });
  let noise = crypto.randomBytes(64 * 1024);
  while (!refusedByAll(noise)) noise = crypto.randomBytes(64 * 1024);
  for (const coding of ["gzip", "br", ...(hasZstd ? ["zstd"] : [])] as Coding[]) {
    const body = await openDecodedBody(sourceOf(noise, 4096), coding);
    if (!body.decoded) assert.ok((await collect(body.stream)).equals(noise), coding);
    else await assert.rejects(collect(body.stream), `${coding}: a decode that started and failed is an error`);
  }
});

test("an empty body and an empty compressed stream pass through as they are", async () => {
  for (const coding of ["gzip", "deflate", "br"] as Coding[]) {
    const none = await openDecodedBody(sourceOf(Buffer.alloc(0)), coding);
    assert.equal(none.decoded, false, coding);
    assert.equal((await collect(none.stream)).length, 0, coding);
  }
  const emptyGzip = zlib.gzipSync(Buffer.alloc(0));
  const body = await openDecodedBody(sourceOf(emptyGzip), "gzip");
  assert.equal(body.decoded, false);
  assert.ok((await collect(body.stream)).equals(emptyGzip));
  const oneByte = await openDecodedBody(sourceOf(Buffer.from([0x78])), "deflate");
  assert.equal(oneByte.decoded, false);
  assert.deepEqual([...(await collect(oneByte.stream))], [0x78]);
});

test("a stream cut short after decoded output is an error, never a complete shorter body", async () => {
  const compressed = zlib.gzipSync(crypto.randomBytes(256 * 1024));
  const body = await openDecodedBody(sourceOf(compressed.subarray(0, compressed.length - 4096), 8192), "gzip");
  assert.equal(body.decoded, true);
  await assert.rejects(collect(body.stream));
});

test("a source that goes away mid-body ends the decoded stream as broken", async () => {
  const compressed = zlib.gzipSync(crypto.randomBytes(256 * 1024));
  const source = new PassThrough();
  const opened = openDecodedBody(source, "gzip");
  source.write(compressed.subarray(0, 64 * 1024));
  const body = await opened;
  assert.equal(body.decoded, true);
  const closed = new Promise<void>((resolve) => body.stream.once("close", () => resolve()));
  body.stream.resume();
  source.destroy();
  await closed;
  assert.equal(body.stream.readableEnded, false, "it did not end as a complete body");
});

test("the probe is bounded: no output within it passes the body through, and the source is paused meanwhile", async () => {
  // A gzip member whose header carries a file name longer than the probe: valid, and no output
  // until the name ends.
  const probeBytes = 4096;
  const member = zlib.gzipSync(TEXT);
  const name = Buffer.alloc(probeBytes * 3, 0x61);
  const withName = Buffer.concat([member.subarray(0, 3), Buffer.from([member[3] | 0x08]), member.subarray(4, 10), name, Buffer.from([0]), member.subarray(10)]);
  assert.ok(zlib.gunzipSync(withName).equals(TEXT), "the fixture is a valid gzip stream");
  const source = sourceOf(withName, 512);
  let paused = false;
  const pause = source.pause.bind(source);
  source.pause = () => { paused = true; return pause(); };
  const body = await openDecodedBody(source, "gzip", { probeBytes });
  assert.equal(body.decoded, false);
  assert.equal(paused, true, "the source waited for the verdict instead of being read without bound");
  assert.ok((await collect(body.stream)).equals(withName));
  assert.ok(PROBE_BYTES >= 64 * 1024, "the default probe is large enough for any real encoder's first output");
});

test("a large body streams through decoded without being held", async () => {
  const big = Buffer.alloc(8 * 1024 * 1024, "abcdefghij");
  const compressed = zlib.gzipSync(big);
  const body = await openDecodedBody(sourceOf(compressed, 16 * 1024), "gzip");
  assert.equal(body.decoded, true);
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  for await (const chunk of body.stream) { hash.update(chunk as Buffer); bytes += (chunk as Buffer).length; }
  assert.equal(bytes, big.length);
  assert.equal(hash.digest("hex"), crypto.createHash("sha256").update(big).digest("hex"));
});
