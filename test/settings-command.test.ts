// `npm run settings` (scripts/settings.ts): the operator's command, the secret references it
// resolves (src/gateway/gateway-setup-secrets.ts) and the socket it reaches a running gateway
// through (src/gateway/settings-socket.ts).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTestEnv, tempDir } from "./helpers.js";

const scratch = String(ensureTestEnv());
const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const { readSecretLines, resolveSetupSecrets, secretReferenceOf, SECRET_FILE_LIMIT } = await import("../src/gateway/gateway-setup-secrets.ts");
const {
  SETTINGS_SOCKET_REQUEST_LIMIT, SETTINGS_SOCKET_VERSION, askSettingsSocket, readSettingsSocketRequest, settingsSocketPath,
} = await import("../src/gateway/settings-socket-protocol.ts");
const { SETTINGS_SOCKET_ACTOR, serveSettingsRequest, startSettingsSocketService, stopSettingsSocketService } = await import("../src/gateway/settings-socket.ts");
const { EXIT_OK, EXIT_PARTIAL, EXIT_REFUSED, EXIT_USAGE, USAGE, reachGateway, readAssignments, runSettingsCommand, runningGatewayPid } = await import("../scripts/settings.ts");
const { getSettings } = await import("../src/config/settings.js");
const { readEvents } = await import("../src/util/logger.js");

type Row = Record<string, unknown>;
type Reply = { ok: boolean; [field: string]: unknown };
type Deps = Parameters<typeof runSettingsCommand>[1];
type SocketReply = Awaited<ReturnType<Awaited<ReturnType<Deps["gateway"]>>["ask"]>>;
const stored = (): Row => (getSettings as () => Row)();
const SECRET = "xoxb-fixture-command-CCCC";

// ── Secret references ───────────────────────────────────────────────────────────────────────────
test("a reference is an object with exactly one of the two keys; anything else is a value", () => {
  assert.deepEqual(secretReferenceOf({ fromEnv: "A" }), { kind: "env", name: "A" });
  assert.deepEqual(secretReferenceOf({ fromFile: "/x" }), { kind: "file", file: "/x" });
  for (const value of ["text", 4, null, [], {}, { fromEnv: 1 }, { fromEnv: "A", fromFile: "/x" }, { fromEnv: "A", other: 1 }, { allowedMcps: [] }]) {
    assert.equal(secretReferenceOf(value), null, JSON.stringify(value));
  }
});

test("references are filled in from the environment and from files; a missing one names the variable, never a value", () => {
  const files: Record<string, string> = { "/secrets/app": "xapp-from-file\n", "/base/rel/key": "sk-relative", "/secrets/empty": "\n" };
  const sources = { env: { BOT: SECRET, EMPTY: "" }, readFile: (file: string) => { if (!(file in files)) throw Object.assign(new Error("nope"), { code: "ENOENT" }); return files[file]; }, baseDir: "/base" };
  const resolved = resolveSetupSecrets({
    settings: { slackBotToken: { fromEnv: "BOT" }, slackAppToken: { fromFile: "/secrets/app" }, geminiApiKey: "AIza-literal", maxConcurrentRuns: 4, accessGrants: { allowedMcps: [] } },
    engineLicenses: [{ kind: "claude-api", label: "Main", apiKey: { fromFile: "rel/key" } }, { kind: "codex-api", label: "Other", apiKey: "sk-literal" }],
    admins: ["U0AAAA"],
  }, sources);
  assert.equal(resolved.ok, true);
  if (!resolved.ok) return;
  const document = resolved.document as { settings: Row; engineLicenses: Row[]; admins: string[] };
  assert.equal(document.settings.slackBotToken, SECRET);
  assert.equal(document.settings.slackAppToken, "xapp-from-file", "a file's trailing newline is not part of the secret");
  assert.deepEqual(document.settings.accessGrants, { allowedMcps: [] }, "an ordinary object value passes through");
  assert.equal(document.engineLicenses[0].apiKey, "sk-relative", "a relative file is read beside the document");
  assert.deepEqual(document.admins, ["U0AAAA"]);
  // What the document itself holds is named, so the command can say the file holds credentials.
  assert.deepEqual(resolved.literals, ["settings.geminiApiKey", 'engineLicenses "Other" apiKey']);
  assert.deepEqual(resolved.resolved, [
    "settings.slackBotToken from the environment variable BOT", "settings.slackAppToken from the file /secrets/app",
    'engineLicenses "Main" apiKey from the file /base/rel/key',
  ]);
  for (const line of [...resolved.literals, ...resolved.resolved]) assert.ok(!line.includes(SECRET) && !line.includes("sk-"), "where, never what");

  for (const [settings, words] of [
    [{ slackBotToken: { fromEnv: "MISSING" } }, /settings\.slackBotToken: the environment variable MISSING is not set\. .*--secrets-stdin/],
    [{ slackBotToken: { fromEnv: "EMPTY" } }, /the environment variable EMPTY is not set/],
    [{ slackBotToken: { fromEnv: "not a name" } }, /"fromEnv" names an environment variable/],
    [{ slackBotToken: { fromFile: "/secrets/none" } }, /the file \/secrets\/none could not be read \(ENOENT\)/],
    [{ slackBotToken: { fromFile: "/secrets/empty" } }, /is empty/],
  ] as [Row, RegExp][]) {
    const refused = resolveSetupSecrets({ settings }, sources);
    assert.equal(refused.ok, false);
    assert.match((refused as { error: string }).error, words);
  }
  // A reference fills in a secret only: on a plain setting it would copy a variable or a file
  // into a value that is listed and printed. Nothing is read for it.
  const reads: string[] = [];
  const watching = { ...sources, readFile: (file: string) => { reads.push(file); return sources.readFile(file); } };
  for (const [document, words] of [
    [{ settings: { agentsInstructions: { fromFile: "/secrets/app" } } }, /^settings\.agentsInstructions: "fromEnv" and "fromFile" fill in a secret only, and `agentsInstructions` is not one\. Write its value in the document\.$/],
    [{ settings: { logoColor: { fromEnv: "BOT" } } }, /^settings\.logoColor: "fromEnv" and "fromFile" fill in a secret only/],
    [{ engineLicenses: [{ kind: "claude-api", label: "Main", baseUrl: { fromEnv: "BOT" } }] }, /^engineLicenses "Main" baseUrl: "fromEnv" and "fromFile" fill in a license's apiKey or serviceAccount only\./],
  ] as [Row, RegExp][]) {
    const refused = resolveSetupSecrets(document, watching);
    assert.equal(refused.ok, false, JSON.stringify(document));
    assert.match((refused as { error: string }).error, words);
    assert.ok(!(refused as { error: string }).error.includes(SECRET));
  }
  assert.deepEqual(reads, [], "no file is read for a refused reference");
  // A key the table does not know is left as written, for the reader to refuse by name.
  const stranger = resolveSetupSecrets({ settings: { noSuchKey: { fromEnv: "BOT" } } }, sources);
  assert.deepEqual(stranger.ok && (stranger.document as { settings: Row }).settings, { noSuchKey: { fromEnv: "BOT" } });
  const big = resolveSetupSecrets({ settings: { slackBotToken: { fromFile: "/big" } } }, { ...sources, readFile: () => "x".repeat(SECRET_FILE_LIMIT + 1) });
  assert.match((big as { error: string }).error, /larger than 256 KiB/);
  // A document that is not an object is passed on for the reader to refuse.
  assert.deepEqual(resolveSetupSecrets("text", sources), { ok: true, document: "text", literals: [], resolved: [] });
});

test("piped secrets are NAME=value lines; a line that is not one is refused by its number, never echoed", () => {
  const read = readSecretLines(`# a comment\n\nBOT=${SECRET}\nexport APP="quoted value"\nRAW=a=b=c\n`);
  assert.deepEqual(read, { ok: true, env: { BOT: SECRET, APP: "quoted value", RAW: "a=b=c" } });
  const bad = readSecretLines(`BOT=ok\n${SECRET}\n`);
  assert.deepEqual(bad, { ok: false, error: "Line 2 of the piped secrets is not NAME=value." });
});

test("set's key=value words: JSON where it parses, references for secrets, and never a secret on the command line", () => {
  assert.deepEqual(readAssignments(["maxConcurrentRuns=4", "showMessageCost=false", "agentsInstructions=Be brief", 'trustedBotApps=["A1","A2"]', "slackBotToken=env:BOT", "geminiApiKey=file:/run/key"]), {
    ok: true,
    settings: { maxConcurrentRuns: 4, showMessageCost: false, agentsInstructions: "Be brief", trustedBotApps: ["A1", "A2"], slackBotToken: { fromEnv: "BOT" }, geminiApiKey: { fromFile: "/run/key" } },
  });
  const literal = readAssignments([`slackBotToken=${SECRET}`]);
  assert.equal(literal.ok, false);
  assert.match((literal as { error: string }).error, /slackBotToken is a secret: a value on the command line is visible to other processes\. Use slackBotToken=env:NAME or slackBotToken=file:PATH\./);
  assert.ok(!(literal as { error: string }).error.includes(SECRET));
  assert.equal(readAssignments(["novalue"]).ok, false);
});

// ── The command, against a link that records what it is asked ───────────────────────────────────
function harness({ reply = { ok: true } as Reply, running = true, files = {} as Record<string, string>, stdin = "", env = {} as Record<string, string>, unreachable = "" } = {}) {
  const asked: { op: string; keys: string[]; setup: unknown }[] = [];
  const out: string[] = [], err: string[] = [];
  const written: Record<string, string> = {};
  let stdinReads = 0;
  const deps: Deps = {
    env, cwd: "/work", rootLine: "",
    print: (line: string) => { out.push(line); },
    printError: (line: string) => { err.push(line); },
    readFile: (file: string) => { if (!(file in files)) throw Object.assign(new Error("nope"), { code: "ENOENT" }); return files[file]; },
    writeFile: (file: string, text: string) => { written[file] = text; },
    readStdin: async () => { stdinReads += 1; return stdin; },
    gateway: async () => {
      if (unreachable) throw new Error(unreachable);
      return { running, ask: async (request) => { asked.push(request); return reply as SocketReply; } };
    },
  };
  return { deps, asked, out, err, written, stdinReads: () => stdinReads };
}
const PLAN = { ok: true, settings: [{ key: "maxConcurrentRuns", secret: false, change: "changed", from: "8", to: "4", applies: "live" }, { key: "slackBotToken", secret: true, change: "set", applies: "reconnect" }], admins: [], users: [], engineLicenses: [], restartNeeded: [], running: true };

test("no command prints the usage; an unknown one says so", async () => {
  const none = harness();
  assert.equal(await runSettingsCommand([], none.deps), EXIT_USAGE);
  assert.deepEqual(none.out, [USAGE]);
  const help = harness();
  assert.equal(await runSettingsCommand(["--help"], help.deps), EXIT_OK);
  const unknown = harness();
  assert.equal(await runSettingsCommand(["frobnicate"], unknown.deps), EXIT_USAGE);
  assert.match(unknown.err[0], /Unknown command frobnicate/);
  const option = harness();
  assert.equal(await runSettingsCommand(["get", "--loud"], option.deps), EXIT_USAGE);
  assert.equal(option.asked.length, 0);
});

test("plan resolves the document's references and sends the gateway values, and prints only what the gateway answers", async () => {
  const run = harness({ reply: PLAN, files: { "/work/setup.json": JSON.stringify({ settings: { maxConcurrentRuns: 4, slackBotToken: { fromEnv: "BOT" } } }) }, stdin: `BOT=${SECRET}\n` });
  assert.equal(await runSettingsCommand(["plan", "setup.json", "--secrets-stdin"], run.deps), EXIT_OK);
  assert.deepEqual(run.asked, [{ op: "plan", keys: [], setup: { settings: { maxConcurrentRuns: 4, slackBotToken: SECRET } } }]);
  assert.deepEqual(run.out, [
    "Settings: 2 would change.", "  maxConcurrentRuns: 8 → 4 (applies at once)", "  slackBotToken: would be set (secret; applies when the chat connection reconnects)",
  ]);
  assert.ok(![...run.out, ...run.err].join("\n").includes(SECRET));
  // With no gateway running, the plan says what applying will mean.
  const offline = harness({ reply: { ...PLAN, running: false }, files: { "/work/setup.json": "{}" } });
  await runSettingsCommand(["plan", "setup.json"], offline.deps);
  assert.equal(offline.out.at(-1), "The gateway is not running: applying stores this for its next start.");
});

test("a document that cannot be loaded is refused before the gateway is asked, without echoing its text", async () => {
  for (const [argv, files, stdin, words] of [
    [["apply"], {}, "", /apply needs a setup document/],
    [["apply", "missing.json"], {}, "", /missing\.json could not be read \(ENOENT\)/],
    [["apply", "bad.json"], { "/work/bad.json": `{"settings":{"slackBotToken":"${SECRET}"` }, "", /^bad\.json is not valid JSON\.$/],
    [["apply", "-"], {}, `{"settings":{"slackBotToken":"${SECRET}"`, /^The piped document is not valid JSON\.$/],
    [["apply", "-", "--secrets-stdin"], {}, "{}", /either the document \(-\) or the secrets/],
    [["apply", "ref.json"], { "/work/ref.json": JSON.stringify({ settings: { slackBotToken: { fromEnv: "NOPE" } } }) }, "", /the environment variable NOPE is not set/],
  ] as [string[], Record<string, string>, string, RegExp][]) {
    const run = harness({ files, stdin });
    assert.equal(await runSettingsCommand(argv, run.deps), EXIT_REFUSED, argv.join(" "));
    assert.equal(run.asked.length, 0, argv.join(" "));
    assert.match(run.err.join("\n"), words);
    assert.ok(!run.err.join("\n").includes(SECRET));
  }
});

test("apply prints the result, warns about a secret written into the file, and --json prints one JSON line", async () => {
  const applied = { ok: true, settings: PLAN.settings, changed: ["maxConcurrentRuns", "slackBotToken"], restartNeeded: [], admins: [{ id: "U0AAAA", name: "Ada", change: "new-admin" }], users: [], engineLicenses: [], notes: [], running: true, missing: ["No admin dashboard password is set (adminPassword)."] };
  const files = { "/work/setup.json": JSON.stringify({ settings: { maxConcurrentRuns: 4, slackBotToken: SECRET }, admins: [{ id: "U0AAAA", name: "Ada" }] }) };
  const run = harness({ reply: applied, files });
  assert.equal(await runSettingsCommand(["apply", "setup.json"], run.deps), EXIT_OK);
  assert.deepEqual(run.out, [
    "Settings: 2 changed.", "  maxConcurrentRuns: 8 → 4 (applies at once)", "  slackBotToken: set (secret; applies when the chat connection reconnects)",
    "Organization admins:", "  U0AAAA (Ada): is now an organization admin",
    "Still missing before people can use this gateway:", "  No admin dashboard password is set (adminPassword).",
  ]);
  assert.deepEqual(run.err, ['Note: the document itself holds a secret (settings.slackBotToken). Keep the file private, or use { "fromEnv": "NAME" } references.']);
  const json = harness({ reply: applied, files });
  assert.equal(await runSettingsCommand(["apply", "setup.json", "--json"], json.deps), EXIT_OK);
  assert.equal(json.out.length, 1);
  assert.deepEqual(JSON.parse(json.out[0]), { ...applied, literalSecrets: ["settings.slackBotToken"] });
  assert.deepEqual(json.err, [], "--json keeps everything in the one line");
});

test("a refusal exits 1, a document applied in part exits 3 and says what was applied", async () => {
  const files = { "/work/setup.json": "{}" };
  const refused = harness({ reply: { ok: false, error: "There is no setting named `nope`." }, files });
  assert.equal(await runSettingsCommand(["apply", "setup.json"], refused.deps), EXIT_REFUSED);
  assert.deepEqual(refused.err, ["There is no setting named `nope`."]);
  const partial = harness({ reply: { ok: false, error: "That license kind needs an API key.", applied: { settings: PLAN.settings, changed: ["maxConcurrentRuns"], admins: [], users: [] } }, files });
  assert.equal(await runSettingsCommand(["apply", "setup.json"], partial.deps), EXIT_PARTIAL);
  assert.deepEqual(partial.err.slice(0, 3), ["That license kind needs an API key.", "Applied before that:", "  Settings: 2 changed."]);
  const unreachable = harness({ unreachable: "A gateway is running on /root (pid 7) but does not offer this command", files });
  assert.equal(await runSettingsCommand(["apply", "setup.json"], unreachable.deps), EXIT_REFUSED);
  assert.match(unreachable.err[0], /does not offer this command/);
  const asJson = harness({ unreachable: "no gateway", files });
  await runSettingsCommand(["apply", "setup.json", "--json"], asJson.deps);
  assert.deepEqual(JSON.parse(asJson.out[0]), { ok: false, error: "no gateway" });
});

test("set applies single values as a document; unset removes secrets and only secrets", async () => {
  const set = harness({ reply: { ...PLAN, changed: ["maxConcurrentRuns"], notes: [] }, env: { BOT: SECRET } });
  assert.equal(await runSettingsCommand(["set", "maxConcurrentRuns=4", "slackBotToken=env:BOT"], set.deps), EXIT_OK);
  assert.deepEqual(set.asked, [{ op: "apply", keys: [], setup: { settings: { maxConcurrentRuns: 4, slackBotToken: SECRET } } }]);
  assert.deepEqual(set.err, [], "a reference is not a secret written into a file");
  const literal = harness();
  assert.equal(await runSettingsCommand(["set", `slackBotToken=${SECRET}`], literal.deps), EXIT_REFUSED);
  assert.equal(literal.asked.length, 0);
  const bare = harness();
  assert.equal(await runSettingsCommand(["set"], bare.deps), EXIT_USAGE);
  const unset = harness({ reply: { ...PLAN, changed: [], notes: [] } });
  assert.equal(await runSettingsCommand(["unset", "slackBotToken", "geminiApiKey"], unset.deps), EXIT_OK);
  assert.deepEqual(unset.asked, [{ op: "apply", keys: [], setup: { settings: { slackBotToken: null, geminiApiKey: null } } }]);
  const plain = harness();
  assert.equal(await runSettingsCommand(["unset", "maxConcurrentRuns"], plain.deps), EXIT_REFUSED);
  assert.match(plain.err[0], /maxConcurrentRuns is not a secret: give it a value with set maxConcurrentRuns=…/);
  assert.equal(plain.asked.length, 0);
});

test("status, schema, get and export read without changing anything", async () => {
  const status = harness({ reply: { ok: true, running: false, missing: ["No organization admin yet"] }, running: false });
  assert.equal(await runSettingsCommand(["status"], status.deps), EXIT_OK);
  assert.deepEqual(status.out, ["The gateway is not running.", "Still missing before people can use this gateway:", "  No organization admin yet"]);
  const ready = harness({ reply: { ok: true, running: true, missing: [] } });
  await runSettingsCommand(["status"], ready.deps);
  assert.match(ready.out[1], /^Nothing is missing/);
  const schema = harness({ reply: { ok: true, settings: [
    { key: "slackBotToken", type: "string", section: "connection", applies: "reconnect", secret: true, expects: "text", agent: "secret" },
    { key: "maxConcurrentRuns", type: "integer", section: "agent", applies: "live", secret: false, expects: "a whole number from 1 to 500", agent: "" },
  ] } });
  await runSettingsCommand(["schema"], schema.deps);
  assert.deepEqual(schema.out, ["[agent]", "  maxConcurrentRuns: a whole number from 1 to 500; applies at once", "[connection]", "  slackBotToken (secret): text; applies when the chat connection reconnects"]);
  const get = harness({ reply: { ok: true, settings: [{ key: "maxConcurrentRuns", secret: false, value: 4, stored: true }, { key: "slackBotToken", secret: true, configured: true, stored: true }] } });
  await runSettingsCommand(["get", "maxConcurrentRuns", "slackBotToken"], get.deps);
  assert.deepEqual(get.asked, [{ op: "get", keys: ["maxConcurrentRuns", "slackBotToken"], setup: undefined }]);
  assert.deepEqual(get.out, ["maxConcurrentRuns: 4", "slackBotToken: (secret, set)"]);
  const setup = { settings: { maxConcurrentRuns: 4, slackBotToken: { fromEnv: "SLACK_BOT_TOKEN" } }, admins: [], users: [], engineLicenses: [] };
  const exported = harness({ reply: { ok: true, setup } });
  await runSettingsCommand(["export"], exported.deps);
  assert.deepEqual(JSON.parse(exported.out.join("\n")), setup);
  const toFile = harness({ reply: { ok: true, setup } });
  assert.equal(await runSettingsCommand(["export", "-o", "out/setup.json"], toFile.deps), EXIT_OK);
  assert.deepEqual(JSON.parse(toFile.written["/work/out/setup.json"]), setup);
  assert.deepEqual(toFile.out, [], "a written export prints nothing to standard output");
  const refused = harness({ reply: { ok: false, error: "There is no setting named `x`." } });
  assert.equal(await runSettingsCommand(["get", "x"], refused.deps), EXIT_REFUSED);
});

// ── The socket ──────────────────────────────────────────────────────────────────────────────────
test("a request line is checked field by field", () => {
  assert.deepEqual(readSettingsSocketRequest({ v: SETTINGS_SOCKET_VERSION, op: "get", keys: ["a", 4, ""], setup: { x: 1 } }), { ok: true, request: { v: 1, op: "get", keys: ["a"], setup: { x: 1 } } });
  assert.match((readSettingsSocketRequest({ v: 99, op: "get" }) as { error: string }).error, /speaks settings version 99, the gateway speaks 1/);
  assert.match((readSettingsSocketRequest({ v: 1, op: "delete-everything" }) as { error: string }).error, /unknown settings operation/);
  assert.equal(readSettingsSocketRequest("apply").ok, false);
  assert.equal(readSettingsSocketRequest(null).ok, false);
});

const socketDir = tempDir("cg-settings-sock-");
const socketPath = path.join(socketDir, "settings", "control.sock");
after(() => stopSettingsSocketService());

test("the running gateway's socket: owner-only, one request and one reply, applied as the operator", async () => {
  assert.ok(settingsSocketPath().startsWith(path.join(scratch, "config")), "it lives under the runtime root's config directory");
  const reconnects: unknown[] = [];
  const slack = { snapshot: () => ({ status: "connected", connected: true }), connect: async (config: unknown) => { reconnects.push(config); return { status: "connected", connected: true }; } };
  const started = await startSettingsSocketService({ socketPath, log: {}, slack });
  assert.deepEqual(started, { listening: true, path: socketPath });
  assert.equal(statSync(socketPath).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(socketPath)).mode & 0o777, 0o700);
  const ask = (request: { op: string; keys?: string[]; setup?: unknown }) => askSettingsSocket({ keys: [], setup: undefined, ...request } as never, { socketPath });

  const status = await ask({ op: "status" });
  assert.equal(status.ok && status.running, true);
  const schema = await ask({ op: "schema" });
  assert.ok(schema.ok && (schema.settings as Row[]).some((row) => row.key === "maxConcurrentRuns"));
  const plan = await ask({ op: "plan", setup: { settings: { maxConcurrentRuns: 11, slackSigningSecret: SECRET } } });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.notEqual(stored().maxConcurrentRuns, 11, "a plan stores nothing");
  assert.ok(!JSON.stringify(plan).includes(SECRET));

  const applied = await ask({ op: "apply", setup: { settings: { maxConcurrentRuns: 11, slackSigningSecret: SECRET } } });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(stored().maxConcurrentRuns, 11);
  assert.equal(stored().slackSigningSecret, SECRET);
  assert.ok(!JSON.stringify(applied).includes(SECRET), "the reply never carries the secret");
  assert.equal(applied.running, true);
  const row = (readEvents as (o: { limit: number }) => Row[])({ limit: 50 }).find((event) => event.event === "gateway_setup_applied") as Row;
  assert.deepEqual({ actor: row.actor, source: row.source, running: row.running }, { actor: SETTINGS_SOCKET_ACTOR, source: "terminal", running: true });
  const get = await ask({ op: "get", keys: ["slackSigningSecret", "maxConcurrentRuns"] });
  assert.deepEqual((get.settings as Row[]).map((entry) => [entry.key, entry.secret ? entry.configured : entry.value]).sort(), [["maxConcurrentRuns", 11], ["slackSigningSecret", true]]);

  const refused = await ask({ op: "apply", setup: { settings: { nope: 1 } } });
  assert.deepEqual({ ok: refused.ok, key: refused.key }, { ok: false, key: "nope" });
  const shape = await ask({ op: "plan", setup: ["not", "a", "document"] });
  assert.equal(shape.ok, false);

  // A second start in the same process keeps the one socket.
  assert.deepEqual(await startSettingsSocketService({ socketPath, log: {} }), { listening: true, path: socketPath });
});

const rawLine = (line: string | Buffer): Promise<Reply> => new Promise((resolve, reject) => {
  const socket = net.connect(socketPath);
  const chunks: Buffer[] = [];
  socket.once("connect", () => socket.write(line));
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  socket.once("error", reject);
  socket.once("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (error) { reject(error); } });
});

test("the socket refuses what is not a request, in words", async () => {
  assert.deepEqual(await rawLine("not json\n"), { ok: false, error: "malformed settings request" });
  assert.match(String((await rawLine(`${JSON.stringify({ v: 2, op: "get" })}\n`)).error), /speaks settings version 2/);
  assert.deepEqual(await rawLine(Buffer.alloc(SETTINGS_SOCKET_REQUEST_LIMIT + 16, 0x61)), { ok: false, error: "settings request too large" });
});

test("with no gateway running, the same request handler stores the change and leaves the effects to the next boot", async () => {
  const applied = await serveSettingsRequest({ v: 1, op: "apply", keys: [], setup: { settings: { maxConcurrentRuns: 12 } } }, { running: false });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.running, false);
  assert.equal(stored().maxConcurrentRuns, 12);
  const row = (readEvents as (o: { limit: number }) => Row[])({ limit: 50 }).find((event) => event.event === "gateway_setup_applied") as Row;
  assert.deepEqual({ source: row.source, running: row.running }, { source: "terminal-offline", running: false });
});

test("which gateway the command reaches: the running one, the runtime root itself, or a refusal in between", async () => {
  const offline = { running: false, ask: async () => ({ ok: true as const }) };
  const noSocket = async () => { throw Object.assign(new Error("connect ENOENT"), { code: "ENOENT" }); };
  // A live socket.
  const live = await reachGateway({ socketPath, root: scratch, offline: async () => offline });
  assert.equal(live.running, true);
  assert.equal((await live.ask({ op: "status", keys: [], setup: undefined })).ok, true);
  // No socket and no gateway process: the runtime root itself.
  const root = tempDir("cg-settings-root-");
  mkdirSync(root, { recursive: true });
  assert.equal(runningGatewayPid(root), 0);
  assert.equal(await reachGateway({ socketPath: path.join(root, "none.sock"), root, offline: async () => offline, ask: noSocket as never }), offline);
  // A lock a dead process left behind is not a running gateway.
  writeFileSync(path.join(root, "gateway.lock"), JSON.stringify({ pid: 2 ** 22 + 12345, token: "x" }));
  assert.equal(runningGatewayPid(root), 0);
  // A gateway that runs but offers no socket (an older build): nothing is written behind its back.
  writeFileSync(path.join(root, "gateway.lock"), JSON.stringify({ pid: process.pid, token: "x" }));
  assert.equal(runningGatewayPid(root), process.pid);
  await assert.rejects(reachGateway({ socketPath: path.join(root, "none.sock"), root, offline: async () => { throw new Error("must not go offline"); }, ask: noSocket as never }),
    /A gateway is running on .* \(pid \d+\) but does not offer this command.*Nothing was changed\./);
  // Any other failure is said, never treated as "no gateway".
  await assert.rejects(reachGateway({ socketPath, root, offline: async () => offline, ask: (async () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); }) as never }), /The running gateway could not be reached/);
});

test("the daemon starts the settings socket at boot and stops it at shutdown", () => {
  const server = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
  const start = server.indexOf("startSettingsSocketService({ log: console, slack })");
  assert.ok(start > server.indexOf("startTerminalAttachService("), "started beside the terminal-attach socket, once Slack's manager exists");
  assert.ok(server.includes("await stopSettingsSocketService()"), "stopped on the way down, so an apply in flight finishes first");
  assert.match(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts.settings, /^node scripts\/settings\.ts$/);
});

// ── The real command, on a fresh runtime root with no gateway ───────────────────────────────────
function runCommand(args: string[], { root, home, stdin = "", env = {} as Record<string, string> }: { root: string; home: string; stdin?: string; env?: Record<string, string> }): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["scripts/settings.ts", ...args], {
      cwd: projectRoot,
      env: { PATH: process.env.PATH || "", NODE_ENV: "test", HOME: home, CHANNELGATE_DIR: root, CHANNELGATE_DB: path.join(root, "gateway.db"), CG_TEST_SCRATCH: root, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

test("a fresh install is configured before its first start: settings, a first admin and secrets piped in", { timeout: 180_000 }, async () => {
  const root = tempDir("cg-settings-fresh-");
  const home = tempDir("cg-settings-home-");
  mkdirSync(home, { recursive: true });
  const file = path.join(home, "setup.json");
  writeFileSync(file, JSON.stringify({
    settings: { maxConcurrentRuns: 3, slackBotToken: { fromEnv: "T_BOT" }, slackAppToken: { fromEnv: "T_APP" }, slackSigningSecret: { fromEnv: "T_SIGN" }, adminPassword: { fromEnv: "T_PW" } },
    admins: [{ id: "U0FRESHADM", name: "First Admin" }],
  }));
  const secrets = { T_BOT: "xoxb-fresh-install-bot-0000", T_APP: "xapp-fresh-install-app-0000", T_SIGN: "fresh-install-signing-0000", T_PW: "fresh-install-password-0000" };
  const stdin = Object.entries(secrets).map(([name, value]) => `${name}=${value}`).join("\n");

  const before = await runCommand(["status", "--json"], { root, home });
  assert.equal(before.code, 0, before.stderr);
  const status = JSON.parse(before.stdout);
  assert.equal(status.running, false);
  assert.equal(status.missing.length, 3);

  const applied = await runCommand(["apply", file, "--secrets-stdin", "--json"], { root, home, stdin });
  assert.equal(applied.code, 0, applied.stderr);
  // Standard output is the one JSON answer; nothing the gateway's modules log reaches it.
  const reply = JSON.parse(applied.stdout);
  assert.equal(reply.ok, true);
  assert.equal(reply.running, false);
  assert.deepEqual(reply.missing, []);
  assert.deepEqual(reply.admins, [{ id: "U0FRESHADM", name: "First Admin", change: "new-admin" }]);
  for (const value of Object.values(secrets)) assert.ok(!applied.stdout.includes(value) && !applied.stderr.includes(value), "no secret is printed");

  const settings = JSON.parse(readFileSync(path.join(root, "config", "settings.json"), "utf8"));
  assert.equal(settings.maxConcurrentRuns, 3);
  assert.equal(settings.slackBotToken, secrets.T_BOT);
  assert.notEqual(settings.adminPassword, secrets.T_PW, "the password is stored hashed");
  assert.equal(statSync(path.join(root, "config", "settings.json")).mode & 0o777, 0o600);
  assert.equal(statSync(root).mode & 0o777, 0o700);

  // An export written over a file other accounts could read is narrowed to its owner.
  const out = path.join(home, "exported.json");
  writeFileSync(out, "{}", { mode: 0o644 });
  chmodSync(out, 0o644);
  const toFile = await runCommand(["export", "-o", out], { root, home });
  assert.equal(toFile.code, 0, toFile.stderr);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  const exported = await runCommand(["export"], { root, home });
  assert.equal(exported.code, 0, exported.stderr);
  const document = JSON.parse(exported.stdout);
  assert.deepEqual(document.settings.slackBotToken, { fromEnv: "SLACK_BOT_TOKEN" });
  assert.deepEqual(document.admins, [{ id: "U0FRESHADM", name: "First Admin" }]);
  for (const value of Object.values(secrets)) assert.ok(!exported.stdout.includes(value));

  const typo = await runCommand(["set", "maxConcurentRuns=5"], { root, home });
  assert.equal(typo.code, 1);
  assert.match(typo.stderr, /There is no setting named `maxConcurentRuns`\. Did you mean `maxConcurrentRuns`\?/);
});
