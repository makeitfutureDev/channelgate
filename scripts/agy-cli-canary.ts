#!/usr/bin/env node
// Provider-free compatibility probe for Google's Antigravity CLI (`agy`), run by the nightly
// workflow against the version containers/versions.json pins (`--target pinned`, the default) and
// against the newest release (`--target latest`, a non-blocking drift probe). Node built-ins only
// (plus the system `tar`), no credentials, no spend, and never a browser:
//
//   1. Fetch the auto-updater's /releases list and this architecture's manifest, download the
//      release tarball and verify its sha512 — ChannelGate's own recorded hash for the pin, the
//      manifest's for the latest — then extract the `antigravity` member into a scratch directory.
//   2. `agy --version` must print exactly that version.
//   3. `agy --settings '{"modelProvider":"gemini"}' models` with a fake GEMINI_API_KEY lists the
//      static API-key model catalog (no network); it is diffed with AGY_MODEL_SLUGS from
//      src/engines/agy-models.ts once that module exists.
//   4. One fake-model turn: GOOGLE_GEMINI_BASE_URL points at a local stub that answers with a
//      scripted SSE text reply. The stream must be init → step_update… → result SUCCESS carrying
//      that text, and init.tools is diffed with AGY_KNOWN_TOOLS from
//      src/gateway/agy-tool-policy.ts once that module exists: the policy denies a tool it does
//      not know, so a NEW tool name in a release fails the canary before it fails a turn.
//
// Every agy process gets an environment built from scratch: HOME is a scratch directory (never
// the runner's), no XDG_* or DBUS_* variable is passed, BROWSER=/bin/false, an `xdg-open` stub
// that only records its call sits first on PATH, the self-updater is off, and HTTP(S)_PROXY
// points at a local proxy that refuses every destination (telemetry included) and names it, so
// the stub on 127.0.0.1 is the only thing a run can reach.
//
// Usage: node scripts/agy-cli-canary.ts [--target pinned|latest] [--binary <path>] [--keep]
//   --binary  probe an already extracted binary instead of downloading one (no network at all)
//   --keep    leave the scratch directory in place and print its path
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Server, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export const UPDATER_BASE = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app";
export const RELEASES_URL = `${UPDATER_BASE}/releases`;
const ARTIFACT_BASE = "https://storage.googleapis.com/antigravity-public/antigravity-cli";
// The settings the API-key route needs ("Only setting GEMINI_API_KEY on its own has no effect").
export const API_KEY_SETTINGS = JSON.stringify({ modelProvider: "gemini" });
export const CANARY_REPLY = "CHANNELGATE AGY CANARY OK";
const FAKE_KEY = "cg-canary-fake-gemini-key";
const TURN_TIMEOUT_MS = 120_000;

// The two optional modules later Antigravity slices add, and the list each must export.
export const MODEL_CATALOG = { file: "src/engines/agy-models.ts", name: "AGY_MODEL_SLUGS" } as const;
export const TOOL_POLICY = { file: "src/gateway/agy-tool-policy.ts", name: "AGY_KNOWN_TOOLS" } as const;

export type Arch = "amd64" | "arm64";
export type Target = "pinned" | "latest";
export interface Release { version: string; execution_id: string }
export interface Manifest { version: string; url: string; sha512: string }
export interface PlatformPin { url: string; sha512: string }
export interface AgyPin { version: string; executionId: string; platforms: Partial<Record<Arch, PlatformPin>> }
export interface Artifact { version: string; url: string; sha512: string; hashSource: string }

// Release paths per Debian architecture (the names the image build and the manifests use).
const ARTIFACT_PATHS: Record<Arch, { dir: string; file: string }> = {
  amd64: { dir: "linux-x64", file: "cli_linux_x64.tar.gz" },
  arm64: { dir: "linux-arm", file: "cli_linux_arm64.tar.gz" },
};
const NODE_ARCH: Record<string, Arch> = { x64: "amd64", arm64: "arm64" };

export function hostArch(nodeArch: string = process.arch): Arch {
  const arch = NODE_ARCH[nodeArch];
  if (!arch) throw new Error(`Antigravity publishes no Linux build for ${nodeArch}`);
  return arch;
}

export function artifactUrl(version: string, executionId: string, arch: Arch): string {
  const { dir, file } = ARTIFACT_PATHS[arch];
  return `${ARTIFACT_BASE}/${version}-${executionId}/${dir}/${file}`;
}

export function manifestUrl(arch: Arch): string {
  return `${UPDATER_BASE}/manifests/linux_${arch}.json`;
}

export function readAgyPin(versions: unknown): AgyPin {
  const agy = (versions as { binaries?: { agy?: AgyPin } } | null)?.binaries?.agy;
  if (!agy || typeof agy.version !== "string" || typeof agy.executionId !== "string") {
    throw new Error("containers/versions.json has no binaries.agy pin");
  }
  return agy;
}

export function parseReleases(value: unknown): Release[] {
  if (!Array.isArray(value)) throw new Error("the /releases answer is not a list");
  return value.filter((entry): entry is Release => typeof entry?.version === "string" && typeof entry?.execution_id === "string");
}

// Which tarball to probe and which hash it must have, plus every way the upstream listing has
// drifted from what the pin (or the pin-moving procedure) relies on.
export function resolveArtifact({ target, pin, releases, manifest, arch }: {
  target: Target; pin: AgyPin; releases: Release[]; manifest: Manifest; arch: Arch;
}): { artifact: Artifact | null; problems: string[] } {
  const problems: string[] = [];
  const listed = (version: string) => releases.find((release) => release.version === version);
  if (target === "pinned") {
    const entry = pin.platforms[arch];
    if (!entry) return { artifact: null, problems: [`binaries.agy pins no ${arch} build`] };
    const release = listed(pin.version);
    if (!release) problems.push(`the pinned ${pin.version} is no longer in the /releases list`);
    else if (release.execution_id !== pin.executionId) problems.push(`/releases names execution ${release.execution_id} for ${pin.version}, the pin records ${pin.executionId}`);
    const expected = artifactUrl(pin.version, pin.executionId, arch);
    if (entry.url !== expected) problems.push(`the pinned ${arch} url is not the release layout's ${expected}`);
    if (manifest.version === pin.version && manifest.sha512 !== entry.sha512) {
      problems.push(`Google's manifest gives another sha512 for the pinned ${pin.version}: the release was republished`);
    }
    return { artifact: { version: pin.version, url: entry.url, sha512: entry.sha512, hashSource: "containers/versions.json" }, problems };
  }
  const release = listed(manifest.version);
  if (!release) problems.push(`the manifest's ${manifest.version} is not in the /releases list`);
  else if (manifest.url !== artifactUrl(manifest.version, release.execution_id, arch)) {
    problems.push(`the manifest's url ${manifest.url} no longer follows the <version>-<execution_id> layout the pin relies on`);
  }
  if (!/^[0-9a-f]{128}$/.test(manifest.sha512)) problems.push("the manifest carries no sha512");
  return { artifact: { version: manifest.version, url: manifest.url, sha512: manifest.sha512, hashSource: "the manifest" }, problems };
}

// `agy models` prints "<slug>\t<label>" per model (after a "Fetching available models..." line).
export function parseModels(stdout: string): string[] {
  return stdout.split("\n").map((line) => /^([a-z0-9][a-z0-9.-]*)\t/.exec(line)?.[1]).filter((slug): slug is string => Boolean(slug));
}

export function diffLists(listed: readonly string[], known: readonly string[]): { added: string[]; removed: string[] } {
  const knownSet = new Set(known);
  const listedSet = new Set(listed);
  return {
    added: [...listedSet].filter((name) => !knownSet.has(name)).sort(),
    removed: [...knownSet].filter((name) => !listedSet.has(name)).sort(),
  };
}

// init.tools against the policy's known names: an UNKNOWN tool is a failure (the policy would deny
// it); a known name the release no longer lists is only reported.
export function diffTools(tools: readonly string[], known: readonly string[]): { unknown: string[]; gone: string[] } {
  const { added, removed } = diffLists(tools, known);
  return { unknown: added, gone: removed };
}

const STREAM_EVENTS = new Set(["init", "step_update", "result"]);

type StreamEvent = { event?: unknown; conversation_id?: unknown; init?: { tools?: unknown }; step_update?: { conversation_id?: unknown }; result?: { conversation_id?: unknown; status?: unknown; response?: unknown; error?: unknown } };

// A `--output-format stream-json` transcript the runner can rely on: init first (with a
// conversation id and its tool list), at least one step_update, result last with SUCCESS, one
// conversation throughout, and no event kind the runner does not know.
export function checkStream(text: string, { expectReply = "" }: { expectReply?: string } = {}): { problems: string[]; tools: string[]; conversationId: string } {
  const problems: string[] = [];
  const events: StreamEvent[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as StreamEvent);
    } catch {
      problems.push(`line ${index + 1} is not JSON: ${line.slice(0, 120)}`);
    }
  }
  if (!events.length) return { problems: [...problems, "the stream is empty"], tools: [], conversationId: "" };
  const first = events[0];
  const conversationId = typeof first.conversation_id === "string" ? first.conversation_id : "";
  if (first.event !== "init") problems.push(`the first event is ${JSON.stringify(first.event)}, not init`);
  if (!conversationId) problems.push("init carries no conversation_id");
  const rawTools = first.init?.tools;
  const tools = Array.isArray(rawTools) ? rawTools.filter((name): name is string => typeof name === "string") : [];
  if (!Array.isArray(rawTools) || !tools.length) problems.push("init carries no tools list");
  for (const event of events) {
    if (!STREAM_EVENTS.has(String(event.event))) problems.push(`unknown stream event ${JSON.stringify(event.event)}`);
  }
  if (!events.some((event) => event.event === "step_update")) problems.push("no step_update event");
  const last = events.at(-1) as StreamEvent;
  if (last.event !== "result") {
    problems.push("the stream does not end with a result event");
  } else {
    if (last.result?.status !== "SUCCESS") problems.push(`result status ${JSON.stringify(last.result?.status)}${last.result?.error ? `: ${String(last.result.error)}` : ""}`);
    if (expectReply && !String(last.result?.response ?? "").includes(expectReply)) problems.push(`result.response does not carry the scripted reply "${expectReply}"`);
  }
  const ids = new Set(events.map((event) => event.step_update?.conversation_id ?? event.result?.conversation_id ?? event.conversation_id).filter((id) => typeof id === "string" && id));
  if (ids.size > 1) problems.push(`the stream names ${ids.size} conversations`);
  return { problems, tools, conversationId };
}

// The environment every agy process gets: built from nothing, so neither the runner's HOME nor any
// XDG_*/DBUS_* variable can reach it.
export function sandboxEnv({ home, stubBin, tmp, proxyUrl, extra = {} }: {
  home: string; stubBin: string; tmp: string; proxyUrl: string; extra?: Record<string, string>;
}): Record<string, string> {
  return {
    HOME: home,
    PATH: `${stubBin}:/usr/bin:/bin`,
    LANG: "C.UTF-8",
    TERM: "dumb",
    TMPDIR: tmp,
    BROWSER: "/bin/false",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl, HTTP_PROXY: proxyUrl, http_proxy: proxyUrl,
    NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
    ...extra,
  };
}

// The SSE body of one streamGenerateContent answer carrying `text`.
export function scriptedSse(text: string): string {
  const chunk = {
    candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 },
    modelVersion: "channelgate-canary",
  };
  return `data: ${JSON.stringify(chunk)}\r\n\r\n`;
}

// ---------------------------------------------------------------------------------------------
// The live run (not exercised by unit tests: it needs the network and the real binary).

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { headers: { "user-agent": "channelgate-agy-canary" } });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

async function download(url: string, file: string): Promise<void> {
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`${url} answered ${response.status}`);
  await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), createWriteStream(file));
}

async function sha512File(file: string): Promise<string> {
  const hash = createHash("sha512");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

async function optionalList(spec: { file: string; name: string }): Promise<string[] | null> {
  const file = path.join(repoRoot, spec.file);
  if (!existsSync(file)) return null;
  const mod = await import(pathToFileURL(file).href) as Record<string, unknown>;
  const value = mod[spec.name];
  if (!Array.isArray(value) && !(value instanceof Set)) throw new Error(`${spec.file} exists but exports no ${spec.name} list for this canary`);
  return [...value].map(String);
}

interface RunResult { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

// Async on purpose: the model stub answers on this process's event loop while agy runs.
function runAgy(bin: string, args: string[], { env, cwd, timeoutMs = 60_000 }: { env: Record<string, string>; cwd: string; timeoutMs?: number }): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const sweep = () => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ } };
    const timer = setTimeout(sweep, timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: 127, signal: null, stdout, stderr: `${stderr}${error.message}` }); });
    child.on("close", (code, signal) => { clearTimeout(timer); sweep(); resolve({ code, signal, stdout, stderr }); });
  });
}

function listen(server: Server | ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

// A proxy that refuses everything and records what was asked for.
function refusingProxy(attempts: string[]): Server {
  return createNetServer((socket: Socket) => {
    socket.once("data", (chunk: Buffer) => {
      const [method = "", target = ""] = chunk.toString("latin1").split("\r\n")[0].split(" ");
      attempts.push(`${method} ${target}`);
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    socket.on("error", () => {});
  });
}

function modelStub(seen: { path: string; key: string }[]): ReturnType<typeof createServer> {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      const url = req.url || "";
      seen.push({ path: url, key: String(req.headers["x-goog-api-key"] || "") });
      if (url.includes(":streamGenerateContent")) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.end(scriptedSse(CANARY_REPLY));
      } else {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: 404, message: "not scripted by the ChannelGate canary", status: "NOT_FOUND" } }));
      }
    });
  });
}

function parseArgs(argv: string[]): { target: Target; binary: string; keep: boolean } {
  const options = { target: "pinned" as Target, binary: "", keep: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--target") {
      const value = argv[++i];
      if (value !== "pinned" && value !== "latest") throw new Error("--target takes pinned or latest");
      options.target = value;
    } else if (arg === "--binary") options.binary = path.resolve(argv[++i] || "");
    else if (arg === "--keep") options.keep = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  return options;
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const pin = readAgyPin(JSON.parse(readFileSync(path.join(repoRoot, "containers", "versions.json"), "utf8")));
  const arch = hostArch();
  const scratch = mkdtempSync(path.join(os.tmpdir(), "cg-agy-canary-"));
  const problems: string[] = [];
  const notes: string[] = [];
  const proxyAttempts: string[] = [];
  const stubSeen: { path: string; key: string }[] = [];
  const proxy = refusingProxy(proxyAttempts);
  const stub = modelStub(stubSeen);
  try {
    // 1. The binary.
    let bin = options.binary;
    let version = options.target === "pinned" ? pin.version : "";
    if (!bin) {
      const releases = parseReleases(await fetchJson(RELEASES_URL));
      const manifest = await fetchJson(manifestUrl(arch)) as Manifest;
      const resolved = resolveArtifact({ target: options.target, pin, releases, manifest, arch });
      problems.push(...resolved.problems);
      if (!resolved.artifact) throw new Error(resolved.problems.join("; "));
      version = resolved.artifact.version;
      const tgz = path.join(scratch, "agy.tar.gz");
      await download(resolved.artifact.url, tgz);
      const actual = await sha512File(tgz);
      if (actual !== resolved.artifact.sha512) throw new Error(`${resolved.artifact.url} has sha512 ${actual}, not the ${resolved.artifact.sha512} of ${resolved.artifact.hashSource}`);
      notes.push(`downloaded ${version} for ${arch} (${statSync(tgz).size} bytes), sha512 matches ${resolved.artifact.hashSource}`);
      const binDir = path.join(scratch, "bin");
      mkdirSync(binDir);
      const tar = spawnSync("tar", ["xzf", tgz, "-C", binDir, "antigravity"], { encoding: "utf8" });
      if (tar.status !== 0) throw new Error(`the tarball has no extractable antigravity member: ${tar.stderr}`);
      rmSync(tgz);
      bin = path.join(binDir, "antigravity");
      chmodSync(bin, 0o755);
    }

    // The sandbox every run shares.
    const home = path.join(scratch, "home");
    const work = path.join(scratch, "work");
    const tmp = path.join(scratch, "tmp");
    const stubBin = path.join(scratch, "stub-bin");
    const browserLog = path.join(scratch, "xdg-open.log");
    for (const dir of [home, work, tmp, stubBin]) mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(stubBin, "xdg-open"), `#!/bin/sh\necho "xdg-open $*" >> '${browserLog}'\nexit 1\n`, { mode: 0o755 });
    const proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
    const stubUrl = `http://127.0.0.1:${await listen(stub)}`;
    const env = (extra: Record<string, string> = {}) => sandboxEnv({ home, stubBin, tmp, proxyUrl, extra });

    // 2. --version.
    const printed = await runAgy(bin, ["--version"], { env: env(), cwd: work });
    const reported = printed.stdout.trim().split("\n").pop()?.trim() || "";
    if (printed.code !== 0) problems.push(`agy --version exited ${printed.code}: ${printed.stderr.trim()}`);
    else if (version && reported !== version) problems.push(`agy --version printed "${reported}", expected ${version}`);
    version ||= reported;
    notes.push(`agy --version: ${reported}`);

    // 3. The API-key model catalog.
    const models = await runAgy(bin, ["--settings", API_KEY_SETTINGS, "models"], { env: env({ GEMINI_API_KEY: FAKE_KEY }), cwd: work });
    const slugs = parseModels(models.stdout);
    if (models.code !== 0 || !slugs.length) problems.push(`agy models listed no model (exit ${models.code}): ${models.stderr.trim()}`);
    notes.push(`agy models: ${slugs.length} model(s)`);
    const catalog = await optionalList(MODEL_CATALOG);
    if (catalog === null) notes.push(`${MODEL_CATALOG.file} not present yet: model catalog not diffed`);
    else {
      const { added, removed } = diffLists(slugs, catalog);
      if (added.length) problems.push(`agy ${version} lists models ${MODEL_CATALOG.name} lacks: ${added.join(", ")}`);
      if (removed.length) problems.push(`${MODEL_CATALOG.name} names models agy ${version} no longer lists: ${removed.join(", ")}`);
    }

    // 4. One fake-model turn.
    const turn = await runAgy(bin, ["--settings", API_KEY_SETTINGS, "-p", "Reply with the canary sentence.", "--output-format", "stream-json"], {
      env: env({ GEMINI_API_KEY: FAKE_KEY, GOOGLE_GEMINI_BASE_URL: stubUrl }), cwd: work, timeoutMs: TURN_TIMEOUT_MS,
    });
    if (turn.code !== 0) problems.push(`the fake-model turn exited ${turn.code ?? turn.signal}: ${turn.stderr.trim().slice(-600)}`);
    const stream = checkStream(turn.stdout, { expectReply: CANARY_REPLY });
    problems.push(...stream.problems.map((problem) => `stream: ${problem}`));
    const modelCalls = stubSeen.filter((call) => call.path.includes(":streamGenerateContent"));
    if (!modelCalls.length) problems.push("the turn never called the stub's streamGenerateContent");
    else if (!modelCalls.every((call) => call.key === FAKE_KEY)) problems.push("a model request did not carry the API key as x-goog-api-key");
    notes.push(`fake turn: ${modelCalls.length} model request(s), ${stream.tools.length} tool(s) in init`);
    const policy = await optionalList(TOOL_POLICY);
    if (policy === null) notes.push(`${TOOL_POLICY.file} not present yet: init.tools not diffed (${stream.tools.join(", ")})`);
    else {
      const { unknown, gone } = diffTools(stream.tools, policy);
      if (unknown.length) problems.push(`agy ${version} offers tools the tool policy does not know (it would deny them): ${unknown.join(", ")}`);
      if (gone.length) notes.push(`tools the policy knows that agy ${version} no longer lists: ${gone.join(", ")}`);
    }

    // Never a browser; report what the refusing proxy saw.
    if (existsSync(browserLog)) problems.push(`agy tried to open a browser: ${readFileSync(browserLog, "utf8").trim()}`);
    if (proxyAttempts.length) notes.push(`refused outbound attempts: ${[...new Set(proxyAttempts)].join(", ")}`);
  } finally {
    proxy.close();
    stub.close();
    if (options.keep) console.log(`scratch kept at ${scratch}`);
    else rmSync(scratch, { recursive: true, force: true });
  }
  for (const note of notes) console.log(`· ${note}`);
  if (problems.length) {
    for (const problem of problems) console.error(`✗ ${problem}`);
    return 1;
  }
  console.log(`Antigravity CLI (${options.target}) command surface and stream are compatible.`);
  return 0;
}

if (import.meta.main) {
  main().then((code) => { process.exitCode = code; }, (error: unknown) => {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
