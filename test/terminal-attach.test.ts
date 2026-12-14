// The operator terminal attach (QA RESUME-UNSAVED-01): the command `/resume` and Settings →
// Diagnostics offer for a terminal on the gateway machine has the DAEMON bring the channel's
// container up and hold it — a container lease, the editor lease the egress proxy admits the relay
// on, the relayed logins — for exactly as long as the helper's command runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const service = await import("../src/gateway/terminal-attach.ts");
const client = await import("../src/gateway/terminal-attach-client.ts");
const protocol = await import("../src/gateway/terminal-attach-protocol.ts");
const { channelEngineRefusal } = await import("../src/gateway/channel-engines.js");

const silent = { log: () => {}, warn: () => {} };
// A short directory: a unix socket path is limited to ~100 bytes.
const SOCKET_DIR = mkdtempSync(path.join(os.tmpdir(), "cg-ta-"));
let socketCount = 0;
const nextSocket = () => path.join(SOCKET_DIR, `s${++socketCount}`, "attach.sock");

type Call = { step: string; detail?: unknown };
function harness({ meta = {}, container = "cg-acme", codexRefusal = "" }: { meta?: Record<string, unknown>; container?: string | null; codexRefusal?: string } = {}) {
  const calls: Call[] = [];
  const holds: Array<Record<string, unknown>> = [];
  const events: Array<{ name: string; fields: Record<string, unknown> }> = [];
  const deps = {
    findChannel: async (selector: string) => selector === "acme" || selector === "C0ACME"
      ? { ok: true as const, entry: { slug: "acme", channelId: "C0ACME", name: "acme" } }
      : { ok: false as const, error: `no channel is called "${selector}"` },
    resolveMeta: async () => ({ ...meta }),
    resolveTarget: (slug: string, runMeta: Record<string, unknown>, options: { isAdminAuthor: boolean }) => {
      calls.push({ step: "resolve", detail: { slug, clean: runMeta.cleanMode === true, admin: options.isAdminAuthor } });
      return {
        slug, meta: runMeta, settings: {}, runtimeScope: options.isAdminAuthor ? "admin" : "project",
        cwd: runMeta.cleanMode ? "/work/acme-clean" : "/work/acme", workDir: "/work/acme",
        container: container ? { name: options.isAdminAuthor ? container : `cgp2-${container}` } : null,
        runtime: {
          acquireLease: (_t: unknown, lease: { kind: string }) => {
            calls.push({ step: "lease", detail: lease.kind });
            return { id: `${lease.kind}:1`, release: () => calls.push({ step: "lease-release" }) };
          },
          ensureUp: async (_t: unknown, { announce }: { announce: (line: string) => void }) => {
            calls.push({ step: "ensureUp" });
            announce("Starting this channel's container…");
          },
        },
      };
    },
    cliBin: async () => "podman",
    hold: async (target: { meta: Record<string, unknown>; container: { name: string } }, options: Record<string, unknown>) => {
      calls.push({ step: "hold", detail: { channelId: target.meta.channelId, container: target.container.name } });
      holds.push(options);
      const notes = await (options.prepareExtra as () => Promise<string[]>)();
      return {
        notes,
        release: async () => {
          calls.push({ step: "hold-release", detail: (options.clearTokenOnRelease as () => boolean)() });
        },
      };
    },
    placeCodex: async (_t: unknown, _cli: string, license: string) => {
      calls.push({ step: "codex", detail: license });
      return license ? [] : ["no Codex license is usable in this conversation — codex here is not signed in"];
    },
    codexLicenseFor: (_meta: unknown, engine: string) => codexRefusal ? { license: "", refusal: codexRefusal } : { license: engine.startsWith("codex") ? engine : "codex", refusal: "" },
    claudeRequiredFor: (_meta: unknown, engine: string) => engine === "claude",
    event: (name: string, fields: Record<string, unknown>) => { events.push({ name, fields }); },
    retireWarm: async (slug: string) => { calls.push({ step: "retire-warm", detail: slug }); return 1; },
  };
  return { calls, holds, events, deps };
}

async function start(h: ReturnType<typeof harness>) {
  const socketPath = nextSocket();
  await service.startTerminalAttachService({ socketPath, log: silent, deps: h.deps as never, refreshMs: 60_000 });
  return socketPath;
}

const until = async (check: () => boolean, ms = 2_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

test.afterEach(async () => { await service.stopTerminalAttachService(); });

test("the request is checked field by field before anything is resolved", () => {
  const read = protocol.readTerminalAttachRequest;
  assert.equal(read({ v: 1, channel: "acme" }).ok, true);
  assert.deepEqual((read({ v: 1, channel: " acme ", lane: "project", clean: true, engine: "codex-lic-0a1b2c3d", purpose: "editor", extra: 1 }) as { request: unknown }).request,
    { v: 1, channel: "acme", lane: "project", clean: true, engine: "codex-lic-0a1b2c3d", purpose: "editor" });
  assert.match((read({ v: 2, channel: "acme" }) as { error: string }).error, /version/);
  assert.match((read({ v: 1, channel: "" }) as { error: string }).error, /name the conversation/);
  assert.match((read({ v: 1, channel: "acme", lane: "host" }) as { error: string }).error, /--lane/);
  assert.match((read({ v: 1, channel: "acme", engine: "claude; rm -rf /" }) as { error: string }).error, /license id/);
  assert.equal(read([]).ok, false);
});

test("the attach socket is the daemon user's own: under config/, mode 0600 in a 0700 folder", async () => {
  assert.equal(path.basename(path.dirname(path.dirname(protocol.terminalAttachSocketPath()))), "config");
  const h = harness();
  const socketPath = await start(h);
  assert.equal(statSync(socketPath).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(socketPath)).mode & 0o777, 0o700);
});

test("a terminal attach: lease before ensureUp, the logins held after it, released when the helper closes", async () => {
  const h = harness();
  const socketPath = await start(h);
  const progress: string[] = [];
  const connection = await client.openTerminalAttach({ channel: "acme", lane: "admin", clean: false, engine: "claude", purpose: "terminal" }, { socketPath, onProgress: (line) => progress.push(line) });
  const { attached } = connection;
  assert.deepEqual(
    { channel: attached.channel, slug: attached.slug, container: attached.container, cwd: attached.cwd, cli: attached.cli, lane: attached.lane },
    { channel: "C0ACME", slug: "acme", container: "cg-acme", cwd: "/work/acme", cli: "podman", lane: "admin" },
  );
  assert.deepEqual(progress, ["Starting this channel's container…"]);
  assert.deepEqual(h.calls.map((call) => call.step), ["resolve", "lease", "ensureUp", "hold", "codex"]);
  assert.deepEqual(h.calls[0].detail, { slug: "acme", clean: false, admin: true });
  assert.deepEqual(h.calls[3].detail, { channelId: "C0ACME", container: "cg-acme" }, "the hold is bound to the conversation's id");
  assert.equal(h.calls[4].detail, "codex", "Codex is placed beside the Claude relay");
  assert.equal(h.holds[0].claudeRequired, true, "a Claude session fails closed without the relay");
  assert.equal(h.holds[0].refreshMs, 60_000);
  assert.equal(service.terminalAttachStatus().attaches.length, 1);
  assert.equal(h.events[0].name, "terminal_attach_start");
  assert.ok(!JSON.stringify(attached).match(/token|cgph_/i), "the helper is told the container, never a credential");
  await connection.close();
  await until(() => h.calls.some((call) => call.step === "lease-release"));
  const tail = h.calls.slice(5, 7).map((call) => call.step);
  assert.deepEqual(tail, ["hold-release", "lease-release"], "the logins go first, then the lease");
  assert.equal(h.calls[5].detail, true, "the last attach in the container removes the token file");
  assert.equal(service.terminalAttachStatus().attaches.length, 0);
  await until(() => h.events.length === 2);
  assert.equal(h.events[1].name, "terminal_attach_end");
  // Whatever ran in the terminal may have continued one of this conversation's sessions: its warm
  // processes go once the attach has ended, so each thread's next message reads its session again.
  assert.deepEqual(h.calls.filter((call) => call.step === "retire-warm").map((call) => call.detail), ["acme"]);
  assert.ok(h.calls.findIndex((call) => call.step === "retire-warm") > h.calls.findIndex((call) => call.step === "lease-release"));
  assert.equal(h.events[1].fields.warmRetired, 1);
});

test("a refused attach retires no warm process: nothing ran in the container", async () => {
  const h = harness({ codexRefusal: "Codex is not usable in this conversation right now." });
  const socketPath = await start(h);
  await assert.rejects(client.openTerminalAttach({ channel: "acme", lane: "admin", clean: false, engine: "codex", purpose: "terminal" }, { socketPath }), /not usable/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(h.calls.some((call) => call.step === "retire-warm"), false);
});

test("the default warm-process retirement takes only the attached conversation's pool keys", async () => {
  const { createSessionPool } = await import("../src/engines/session-pool.js");
  const terminated: string[] = [];
  const pool = createSessionPool({
    createSession: ((options: { cwd: string }) => {
      const session = {
        alive: true, state: "idle", cwd: options.cwd, onDead: null as null | (() => void),
        start() {}, terminate() { session.alive = false; terminated.push(options.cwd); },
        send: async () => ({ content: "ok" }),
      };
      return session;
    }) as never,
  });
  for (const key of ["acme::1.1", "acme::2.2", "acme-two::1.1"]) {
    await pool.runPooled({ key, cwd: key, args: [], text: "hi" } as never);
  }
  const retired = await pool.retirePooledMatching((key: string) => key.startsWith("acme::"));
  assert.deepEqual(retired.sort(), ["acme::1.1", "acme::2.2"]);
  assert.deepEqual(terminated.sort(), ["acme::1.1", "acme::2.2"], "another conversation whose slug shares the prefix keeps its process");
  assert.deepEqual(pool.poolStats().keys, ["acme-two::1.1"]);
});

test("a helper that dies without closing still releases everything", async () => {
  const h = harness();
  const socketPath = await start(h);
  const net = await import("node:net");
  let raw: import("node:net").Socket | null = null;
  const connection = await client.openTerminalAttach({ channel: "acme", lane: "project", clean: true, engine: "", purpose: "terminal" }, {
    socketPath, connect: (file) => (raw = net.connect(file)),
  });
  assert.equal(connection.attached.container, "cgp2-cg-acme", "the project lane is its own container");
  assert.equal(connection.attached.cwd, "/work/acme-clean", "--clean starts in the clean workspace");
  assert.deepEqual(h.calls[0].detail, { slug: "acme", clean: true, admin: false });
  assert.equal(h.holds[0].claudeRequired, false);
  raw!.destroy();
  await until(() => h.calls.some((call) => call.step === "lease-release"));
  await until(() => h.calls.some((call) => call.step === "retire-warm"));
  assert.deepEqual(h.calls.slice(-3).map((call) => call.step), ["hold-release", "lease-release", "retire-warm"]);
});

test("two attaches in one container: only the last one removes the token file", async () => {
  const h = harness();
  const socketPath = await start(h);
  const first = await client.openTerminalAttach({ channel: "acme", lane: "admin", clean: false, engine: "", purpose: "terminal" }, { socketPath });
  const second = await client.openTerminalAttach({ channel: "C0ACME", lane: "admin", clean: false, engine: "", purpose: "editor" }, { socketPath });
  await first.close();
  await until(() => h.calls.filter((call) => call.step === "hold-release").length === 1);
  assert.equal(h.calls.find((call) => call.step === "hold-release")!.detail, false);
  await second.close();
  await until(() => h.calls.filter((call) => call.step === "hold-release").length === 2);
  assert.equal(h.calls.filter((call) => call.step === "hold-release")[1].detail, true);
});

test("refusals come before any lease: an engine the conversation does not approve, an unknown one, a host runtime, an unknown channel", async () => {
  const meta = { approvedEngines: ["harness:codex"] };
  const h = harness({ meta });
  const socketPath = await start(h);
  const open = (request: Partial<{ channel: string; engine: string }>) => client.openTerminalAttach({ channel: "acme", lane: "admin", clean: false, engine: "", purpose: "terminal", ...request }, { socketPath });
  await assert.rejects(open({ engine: "claude" }), (error: Error) => error.message === channelEngineRefusal(meta, "claude"));
  await assert.rejects(open({ engine: "nosuch-engine" }), /not a license this gateway has/);
  await assert.rejects(open({ channel: "nowhere" }), /no channel is called "nowhere"/);
  assert.ok(!h.calls.some((call) => call.step === "lease"), "nothing was leased for a refusal");

  const hostOnly = harness({ container: null });
  await service.stopTerminalAttachService();
  const hostSocket = await start(hostOnly);
  await assert.rejects(client.openTerminalAttach({ channel: "acme", lane: "admin", clean: false, engine: "", purpose: "terminal" }, { socketPath: hostSocket }), /does not run in a container/);

  const codexOff = harness({ codexRefusal: "Codex is not approved for this conversation." });
  await service.stopTerminalAttachService();
  const codexSocket = await start(codexOff);
  await assert.rejects(client.openTerminalAttach({ channel: "acme", lane: "admin", clean: false, engine: "codex", purpose: "terminal" }, { socketPath: codexSocket }), /Codex is not approved/);
  assert.ok(!codexOff.calls.some((call) => call.step === "lease"));
});

test("a gateway that is not running (or predates the helper) is named, not a stack trace", async () => {
  await assert.rejects(
    client.openTerminalAttach({ channel: "acme", lane: "admin", clean: false, engine: "", purpose: "terminal" }, { socketPath: path.join(SOCKET_DIR, "missing.sock") }),
    /not answering on .*missing\.sock: it is not running, or it runs an older version/,
  );
});

test("which license the container's codex is placed for, and whether Claude is required", () => {
  assert.equal(service.claudeRequiredFor({}, "claude"), true);
  assert.equal(service.claudeRequiredFor({}, "codex"), false);
  assert.equal(service.claudeRequiredFor({}, ""), false);
  assert.equal(service.claudeRequiredFor({ approvedEngines: ["harness:codex"] }, "claude"), false);
  assert.deepEqual(service.codexLicenseFor({}, "codex"), { license: "codex", refusal: "" });
  const refused = service.codexLicenseFor({ approvedEngines: ["claude"] }, "codex");
  assert.equal(refused.license, "");
  assert.match(refused.refusal, /not approved for this conversation/);
  assert.equal(service.codexLicenseFor({ approvedEngines: ["claude"] }, "claude").refusal, "", "a Claude session is not refused over Codex");
});

// ── The helper ──────────────────────────────────────────────────────────────────────────────────
test("the helper's arguments: conversation, lane, clean workspace, license, then the command", () => {
  assert.deepEqual(client.parseAttachArgs(["C0ACME", "--lane", "project", "--clean", "--engine", "codex", "--", "codex", "resume", "abc"]),
    { ok: true, args: { channel: "C0ACME", lane: "project", clean: true, engine: "codex", command: ["codex", "resume", "abc"] } });
  assert.deepEqual(client.parseAttachArgs(["acme", "channel"]), { ok: true, args: { channel: "acme channel", lane: "admin", clean: false, engine: "", command: [] } });
  assert.equal(client.parseAttachArgs([]).ok, false);
  assert.equal(client.parseAttachArgs(["acme", "--lane", "host"]).ok, false);
  assert.equal(client.parseAttachArgs(["acme", "--force"]).ok, false);
  // Everything after `--` belongs to the command, options included.
  assert.deepEqual((client.parseAttachArgs(["acme", "--", "claude", "--lane", "x"]) as { args: { command: string[] } }).args.command, ["claude", "--lane", "x"]);
});

const ATTACHED = { channel: "C0ACME", slug: "acme", container: "cg-acme", cwd: "/work/acme", workDir: "/work/acme", cli: "podman", lane: "admin" as const, notes: ["codex note"] };

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & { kill: (signal: string) => boolean; killed: string[] };
  child.killed = [];
  child.kill = (signal) => { child.killed.push(signal); return true; };
  return child;
}
function fakeSignals() {
  const bus = new EventEmitter();
  return { on: (name: string, handler: () => void) => bus.on(name, handler), off: (name: string, handler: () => void) => bus.off(name, handler), emit: (name: string) => bus.emit(name), count: (name: string) => bus.listenerCount(name) };
}

test("the helper runs the command in the container with the terminal's stdio, forwards its exit code, then releases", async () => {
  const order: string[] = [];
  const spawned: Array<{ bin: string; args: string[] }> = [];
  const lines: string[] = [];
  const child = fakeChild();
  const signals = fakeSignals();
  const run = client.runTerminalAttach({ channel: "acme", lane: "admin", clean: false, engine: "claude", command: ["claude", "--resume", "abc"] }, {
    open: async (request) => { order.push(`open:${request.channel}:${request.engine}:${request.purpose}`); return { attached: ATTACHED, close: async () => { order.push("close"); } }; },
    spawn: (bin, args) => { order.push("spawn"); spawned.push({ bin, args }); setImmediate(() => child.emit("exit", 7, null)); return child as never; },
    signals, tty: true, term: "xterm-256color", stderr: (line) => lines.push(line),
  });
  assert.equal(await run, 7);
  assert.deepEqual(order, ["open:acme:claude:terminal", "spawn", "close"]);
  assert.deepEqual(spawned[0], { bin: "podman", args: ["exec", "-i", "-t", "--env", "TERM=xterm-256color", "-w", "/work/acme", "cg-acme", "claude", "--resume", "abc"] });
  assert.deepEqual(lines, ["note: codex note"]);
  assert.equal(signals.count("SIGTERM"), 0, "its signal handlers are removed");
});

test("without a terminal the exec is not given one, and with no command it opens a login shell", () => {
  assert.deepEqual(client.attachExecArgs(ATTACHED, [], { tty: false, term: "xterm" }), ["exec", "-i", "-w", "/work/acme", "cg-acme", "bash", "-l"]);
});

test("a signal to the helper goes to the command, and the release still runs", async () => {
  const child = fakeChild();
  const signals = fakeSignals();
  let closed = 0;
  const run = client.runTerminalAttach({ channel: "acme", lane: "admin", clean: false, engine: "", command: [] }, {
    open: async () => ({ attached: ATTACHED, close: async () => { closed += 1; } }),
    spawn: () => child as never, signals, tty: false, stderr: () => {},
  });
  await until(() => signals.count("SIGHUP") === 1);
  signals.emit("SIGHUP");
  assert.deepEqual(child.killed, ["SIGHUP"]);
  child.emit("exit", null, "SIGHUP");
  assert.equal(await run, 129);
  assert.equal(closed, 1);
});

test("a refused attach runs nothing and leaves with 1; a command that cannot start still releases", async () => {
  const lines: string[] = [];
  let spawned = false;
  assert.equal(await client.runTerminalAttach({ channel: "acme", lane: "admin", clean: false, engine: "claude", command: [] }, {
    open: async () => { throw new Error("Claude Code is not approved for this conversation."); },
    spawn: () => { spawned = true; return fakeChild() as never; }, signals: fakeSignals(), stderr: (line) => lines.push(line),
  }), 1);
  assert.equal(spawned, false);
  assert.deepEqual(lines, ["Claude Code is not approved for this conversation."]);

  let closed = 0;
  const child = fakeChild();
  const code = await client.runTerminalAttach({ channel: "acme", lane: "admin", clean: false, engine: "", command: [] }, {
    open: async () => ({ attached: ATTACHED, close: async () => { closed += 1; } }),
    spawn: () => { setImmediate(() => child.emit("error", new Error("ENOENT podman"))); return child as never; },
    signals: fakeSignals(), stderr: () => {},
  });
  assert.equal(code, 1);
  assert.equal(closed, 1);
});
