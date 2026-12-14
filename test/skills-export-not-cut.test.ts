// The skill catalog's MCP endpoint (POST /mcp/skills) never cuts a reply into invalid data.
// Before the fix every reply was sliced at 60,000 characters: a library_export of an ordinary
// library and a library_export_skill of any package over ~60 KB arrived as broken JSON, and peer
// sync failed with "non-JSON reply". Now the sync family (data for a program) is sent whole under
// a stated byte ceiling that refuses loudly, text for a model is shortened on a line boundary
// with a closing line that says so, and peer sync names a cut or non-JSON reply in words.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureTestEnv } from "./helpers.js";
import { librarySkills, bigPackage, slugOf, BIG_PACKAGE_TEXT_BYTES } from "./fixtures/skills-export-library.ts";

ensureTestEnv();

// The catalog modules are JavaScript whose inferred parameter types are narrower than their use.
const catalog: any = await import("../src/gateway/skills/catalog.js");
const tokens: any = await import("../src/gateway/skills/tokens.js");
const peer: any = await import("../src/gateway/skills/peer-sync.js");
const skillsMcp: any = await import("../src/web/skills-mcp.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const LOCAL = "Local";
const SKILL_COUNT = 150;
const BIG = slugOf(`${LOCAL} Big Package`);

for (const files of [...librarySkills(LOCAL, SKILL_COUNT), bigPackage(LOCAL)]) catalog.putSkillRevision({ files, ownerKind: "local" });

const app = express();
skillsMcp.mountSkillsPublicRoutes(app, { triggerSync: () => {} });
const server = await new Promise<import("node:http").Server>((resolve) => {
  const s = app.listen(0, "127.0.0.1", () => resolve(s));
});
const address = server.address();
const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
const syncToken = tokens.createAccessToken({ name: "export test", scopes: ["read", "sync"] }).token;

type CallResult = { content?: Array<{ type: string; text?: string }>; isError?: boolean };
const textOf = (r: unknown) => ((r as CallResult)?.content || []).filter((c) => c.type === "text").map((c) => c.text || "").join("");

async function httpClient(url: string, token: string) {
  const client = new Client({ name: "skills-export-test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp/skills`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}

// An in-process server with its own limits, reached over the SDK's in-memory transport.
async function memoryClient(limits: { modelReplyMaxChars?: number; dataReplyMaxBytes?: number }) {
  const record = tokens.verifyAccessToken(syncToken);
  const server = skillsMcp.buildSkillsMcpServer(record, null, limits);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "skills-export-memory", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientSide);
  return client;
}

let child: ChildProcess | null = null;
let peerInfo: { url: string; token: string } | null = null;

before(async () => {
  // A second gateway: its own scratch runtime root and database, same license environment.
  const env = { ...process.env };
  for (const key of ["CG_TEST_SCRATCH", "CHANNELGATE_DIR", "CHANNELGATE_DB", "CG_WORKSPACE_DIR", "CHANNELGATE_SSH_DIR"]) delete env[key];
  const proc = spawn(process.execPath, [path.join(here, "fixtures", "skills-peer-server.ts"), "Peer", String(SKILL_COUNT)], { env, stdio: ["ignore", "pipe", "pipe"] });
  child = proc;
  peerInfo = await new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => reject(new Error(`the peer gateway did not start: ${err}`)), 60_000);
    proc.stderr?.on("data", (d) => { err += d; });
    proc.stdout?.on("data", (d) => {
      out += d;
      const line = out.split("\n").find((l) => l.startsWith("PEER "));
      if (line) {
        clearTimeout(timer);
        resolve(JSON.parse(line.slice(5)));
      }
    });
    proc.on("exit", (code) => { clearTimeout(timer); reject(new Error(`the peer gateway exited (${code}): ${err}`)); });
  });
});

after(() => {
  child?.kill("SIGTERM");
  server.close();
});

test("library_export of a library whose manifest is far over 60,000 characters is complete, valid JSON", async () => {
  const client = await httpClient(base, syncToken);
  try {
    const raw = textOf(await client.callTool({ name: "library_export", arguments: {} }));
    assert.ok(raw.length > 100_000, `the manifest is well past the old cut (${raw.length} characters)`);
    const manifest = JSON.parse(raw);
    const slugs = new Set(manifest.items.map((i: { slug: string }) => i.slug));
    for (let i = 0; i < SKILL_COUNT; i++) assert.ok(slugs.has(slugOf(`${LOCAL} Skill ${i}`)), `skill ${i} is in the manifest`);
    assert.ok(slugs.has(BIG));
  } finally {
    await client.close();
  }
});

test("library_export_skill of a package over 60 KB round-trips every file byte for byte, executable bit kept", async () => {
  const client = await httpClient(base, syncToken);
  try {
    const raw = textOf(await client.callTool({ name: "library_export_skill", arguments: { name: BIG } }));
    assert.ok(raw.length > 60_000);
    const exported = JSON.parse(raw);
    const want = bigPackage(LOCAL);
    assert.deepEqual(exported.files.map((f: { path: string }) => f.path).sort(), want.map((f) => f.path).sort());
    for (const file of want) {
      const got = exported.files.find((f: { path: string }) => f.path === file.path);
      assert.ok(Buffer.from(got.content, "base64").equals(file.content), `${file.path} is byte for byte`);
      assert.equal(got.executable, Boolean(file.executable), `${file.path} keeps its executable bit`);
    }
    assert.equal(exported.hash, catalog.effectiveRevisionFor(catalog.getSkill(BIG)).contentHash);
  } finally {
    await client.close();
  }
});

test("a long text file read by a model is shortened on a line boundary, says so, and the offset reads the rest", async () => {
  const client = await httpClient(base, syncToken);
  try {
    const whole = bigPackage(LOCAL).find((f) => f.path === "scripts/run.sh")!.content.toString("utf8");
    assert.ok(whole.length > skillsMcp.MODEL_REPLY_MAX_CHARS && whole.length >= BIG_PACKAGE_TEXT_BYTES);
    let offset = 0;
    let rebuilt = "";
    for (let guard = 0; guard < 10; guard++) {
      const reply = textOf(await client.callTool({ name: "library_get_skill_file", arguments: { name: BIG, file: "scripts/run.sh", offset } }));
      assert.ok(reply.length <= skillsMcp.MODEL_REPLY_MAX_CHARS, "a reply for a model stays within its cap");
      const m = /\n\[Reply shortened: the first ([\d,]+) of ([\d,]+) characters are shown\. Call library_get_skill_file again with offset (\d+) for the rest of scripts\/run\.sh\.\]$/.exec(reply);
      if (!m) {
        rebuilt += reply;
        break;
      }
      const body = reply.slice(0, m.index);
      assert.ok(body.endsWith("\n"), "the cut falls on a line boundary");
      rebuilt += body;
      assert.equal(Number(m[3]), offset + body.length);
      offset = Number(m[3]);
    }
    assert.equal(rebuilt, whole, "the pages put back together are the whole file");
    const binary = JSON.parse(textOf(await client.callTool({ name: "library_get_skill_file", arguments: { name: BIG, file: "assets/blob.bin" } })));
    assert.ok(Buffer.from(binary.content, "base64").equals(bigPackage(LOCAL).find((f) => f.path === "assets/blob.bin")!.content), "a binary file comes back whole");
    assert.match(textOf(await client.callTool({ name: "library_get_skill_file", arguments: { name: BIG, file: "scripts/run.sh", offset: whole.length + 5 } })), /past the end/);
  } finally {
    await client.close();
  }
});

test("a search page too long for one reply is shrunk into valid JSON that points at the next page", async () => {
  const client = await httpClient(base, syncToken);
  try {
    const raw = textOf(await client.callTool({ name: "library_search_skills", arguments: { query: "Local library", limit: 200 } }));
    assert.ok(raw.length <= skillsMcp.MODEL_REPLY_MAX_CHARS);
    const page = JSON.parse(raw);
    assert.equal(page.shortened, true);
    assert.ok(page.count > 0 && page.count < page.total);
    assert.equal(page.has_more, true);
    assert.equal(page.next_offset, page.count);
    assert.match(page.note, /call again with offset/);
    const next = JSON.parse(textOf(await client.callTool({ name: "library_search_skills", arguments: { query: "Local library", limit: 200, offset: page.next_offset } })));
    assert.equal(next.offset, page.count);
    assert.ok(next.items.length > 0);
  } finally {
    await client.close();
  }
});

test("model text is cut on a line boundary with a closing line; model JSON and data are never cut", () => {
  const lines = Array.from({ length: 5_000 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n");
  const shortened = textOf(skillsMcp.modelText(lines, { max: 20_000, more: "Ask for the rest." }));
  assert.ok(shortened.length <= 20_000);
  assert.match(shortened, /\n\[Reply shortened: the first [\d,]+ of [\d,]+ characters are shown\. Ask for the rest\.\]$/);
  assert.match(shortened.split("\n[Reply shortened")[0], /line \d+ x{20}\n$/, "the kept part ends on a whole line");
  assert.equal(textOf(skillsMcp.modelText("short")), "short");
  const pair = "😀".repeat(30_000);
  const cutPair = skillsMcp.shortenForModel(pair, { max: 10_001 });
  assert.equal(cutPair.text.length % 2, 0, "a surrogate pair is never split");
  const tooBig = skillsMcp.modelJson({ items: Array.from({ length: 5_000 }, (_, i) => ({ i, pad: "y".repeat(40) })) }, { max: 10_000 });
  assert.equal(tooBig.isError, true);
  assert.throws(() => JSON.parse(textOf(tooBig)), "a refused model reply is words, not half a JSON document");
  assert.match(textOf(tooBig), /over the 10,000-character limit/);
  const data = skillsMcp.dataReply({ blob: "z".repeat(5_000) }, { maxBytes: 1_000, what: "The export", remedy: "Do less." });
  assert.equal(data.isError, true);
  assert.match(textOf(data), /^The export is 5,\d{3} bytes, over this gateway's 1,000-byte ceiling for one reply, so it was not sent .* Do less\.$/);
  assert.equal(JSON.parse(textOf(skillsMcp.dataReply({ ok: 1 }))).ok, 1);
});

test("an export over the data ceiling is refused loudly, and peer sync then fails without touching the last good copies", async () => {
  const client = await memoryClient({ dataReplyMaxBytes: 50_000 });
  try {
    const big = await client.callTool({ name: "library_export_skill", arguments: { name: BIG } }) as CallResult;
    assert.equal(big.isError, true);
    assert.match(textOf(big), new RegExp(`^The export of "${BIG}" is [\\d,]+ bytes, over this gateway's 50,000-byte ceiling for one reply, so it was not sent`));
    assert.throws(() => JSON.parse(textOf(big)), "the refusal is not JSON an older peer could misread");
    const small = JSON.parse(textOf(await client.callTool({ name: "library_export_skill", arguments: { name: slugOf(`${LOCAL} Skill 1`) } })));
    assert.equal(small.files.length, 1, "a small package still exports under the same ceiling");
  } finally {
    await client.close();
  }
  // A peer whose manifest fits but whose big package does not: the sync fails in words.
  const src = catalog.addSource({ kind: "gateway", url: "http://127.0.0.1:9", mode: "auto", secret: "cgs_ceiling" });
  const r = await peer.syncGatewaySource(src, { connectImpl: async () => memoryClient({ dataReplyMaxBytes: 200_000 }) });
  assert.equal(r.ok, false);
  assert.match(r.error, /the peer refused library_export_skill for ".*": The export of ".*" is [\d,]+ bytes, over this gateway's 200,000-byte ceiling/);
  assert.equal(catalog.listSkills({ sourceId: src.id }).filter((s: { deleted: boolean }) => !s.deleted).length, 0);
  catalog.removeSource(src.id);
});

test("peer sync between two gateways pulls a library far over 60,000 characters and the big package byte for byte", async () => {
  assert.ok(peerInfo);
  const src = catalog.addSource({ kind: "gateway", url: peerInfo.url, mode: "auto", secret: peerInfo.token });
  const r = await peer.syncGatewaySource(src);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.discovered, SKILL_COUNT + 1);
  assert.equal(r.created, SKILL_COUNT + 1);
  const synced = catalog.getSkill(slugOf("Peer Big Package"));
  const files = catalog.revisionFiles(catalog.effectiveRevisionFor(synced).id);
  for (const file of bigPackage("Peer")) {
    const got = files.find((f: { path: string }) => f.path === file.path);
    assert.ok(Buffer.from(got.content).equals(file.content), `${file.path} arrived byte for byte`);
    assert.equal(Boolean(got.executable), Boolean(file.executable), `${file.path} kept its executable bit`);
  }
  const again = await peer.syncGatewaySource(src);
  assert.equal(again.ok, true);
  assert.equal(again.unchanged, SKILL_COUNT + 1, "a second sync finds every hash unchanged");
});

test("a peer reply cut by an older release, a non-JSON reply and a manifest without items fail the sync in words", async () => {
  const src = catalog.addSource({ kind: "gateway", url: "http://127.0.0.1:9", mode: "auto", secret: "cgs_old_peer" });
  const fake = (exportText: string) => async () => ({
    callTool: async () => ({ content: [{ type: "text", text: exportText }] }),
    close: async () => {},
  });
  const legacy = await peer.syncGatewaySource(src, { connectImpl: fake(JSON.stringify({ items: [{ slug: "x".repeat(70_000) }] }).slice(0, peer.LEGACY_PEER_REPLY_CUT)) });
  assert.equal(legacy.ok, false);
  assert.match(legacy.error, /the peer's library_export reply was cut at exactly 60,000 characters, so it is not valid JSON: .*Update the peer gateway to a release that sends the export whole \(0\.7\.3 or later\)/);
  const words = await peer.syncGatewaySource(src, { connectImpl: fake("This token lacks the \"sync\" scope.") });
  assert.match(words.error, /the peer's library_export reply was not JSON \(34 characters, starting "This token lacks/);
  const empty = await peer.syncGatewaySource(src, { connectImpl: fake("{}") });
  assert.match(empty.error, /has no items list; nothing was changed/);
  catalog.removeSource(src.id);
});
