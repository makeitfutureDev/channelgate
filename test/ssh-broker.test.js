// The SSH attach broker (src/gateway/ssh-broker.js): a developer's connection arrives at the
// daemon's socket through the host wrapper, is authorized key → user → channel → grant, holds a
// container LEASE for its whole life (the idle reaper must never stop a box someone is inside),
// prepares the in-container sshd files and the Claude relay, and pipes bytes through
// `<cli> exec -i <container> cg-sshd`. Also exercises scripts/cg-ssh-attach.mjs for real.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { ensureTestEnv, testLicenseEnv, trackTempDir } from "./helpers.js";

ensureTestEnv();
// Unix socket paths are short-lived and short (the 108-byte limit), so the attach dir is a
// sibling of the OS tmpdir rather than the deeper scratch root.
const SSH_DIR = mkdtempSync(path.join(os.tmpdir(), "cgssh-"));
trackTempDir(SSH_DIR);
process.env.CHANNELGATE_SSH_DIR = SSH_DIR;
const ARTIFACTS = path.join(SSH_DIR, "art");

const broker = await import("../src/gateway/ssh-broker.js");
const access = await import("../src/gateway/ssh-access.js");
const { createContainerReaper } = await import("../src/runtimes/container/reaper.js");
const { defaultChannelMeta, saveChannelMeta, upsertChannelEntry, setUser, getChannelMeta } = await import("../src/config/store.js");
const { readEvents } = await import("../src/util/logger.js");

const ED25519 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJGL94yuutmsHOUH3doi4E7xZXvtMROqyt4ckprx0On+ test@example";
const ECDSA = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBB7xGqVLgj/wDYYZaRR/XjlTDkK//RHq86D7nTfr7jfTv3EWwkmYiOBTi1t7BPKtJGRr75Ua0G3CRby2IJ3oh8c= laptop";
const DEV = "U_BROKER_DEV";
const STRANGER = "U_BROKER_STRANGER";
const CHANNEL_ID = "C_BROKER";
const silent = { log() {}, warn() {} };

await setUser(DEV, { name: "Apps", approved: true });
await setUser(STRANGER, { name: "Stranger", approved: true });
await setUser("U_BROKER_UNAPPROVED", { name: "Out", approved: false });
const entry = await upsertChannelEntry(CHANNEL_ID, { name: "Broker Channel", type: "channel", isDM: false });
await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId: CHANNEL_ID, name: "Broker Channel", type: "channel", isDM: false }), allowBash: true, sshUsers: [DEV] });
await access.addSshKey(DEV, ED25519);
await access.addSshKey(STRANGER, ECDSA);
writeFileSync(path.join(SSH_DIR, "endpoint.json"), JSON.stringify({ host: "gw.example.com", port: 22, user: "channelgate-ssh", attachCommand: "/usr/bin/node /usr/local/lib/channelgate/cg-ssh-attach.mjs" }));

// A container runtime made of the REAL reaper (so "not stopped while a session is open" is proved
// against the actual idle logic) and a fake ensureUp/exec.
let clock = 0;
const stopped = [];
const reaper = createContainerReaper({ now: () => clock, stopContainer: async (name) => { stopped.push(name); } });
const ensured = [];
const runtime = {
  acquireLease: (target, lease) => reaper.acquireLease(target, lease),
  async ensureUp(target, opts) {
    ensured.push({ name: target.container.name, leaseId: opts?.lease?.id || "" });
    reaper.markRunning(target.container.name, target);
    return { created: false, started: false };
  },
};
function resolveTarget(slug, meta, { uidStrategy = "keep-id" } = {}) {
  const artifactDir = path.join(ARTIFACTS, slug);
  mkdirSync(artifactDir, { recursive: true });
  return { slug, platform: "slack", meta, runtime, artifactDir, workDir: `/work/${slug}`, settings: { idleMinutes: 10 }, container: { name: `cg-${slug}`, uid: 1000, gid: 1000, uidStrategy } };
}
const children = [];
function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.stdin.pipe(child.stdout); // sshd stand-in: echo
  child.kill = (signal = "SIGTERM") => {
    if (child.exitCode != null || child.signalCode != null) return false;
    child.signalCode = signal;
    child.stdout.end();
    child.emit("exit", null, signal);
    return true;
  };
  children.push(child);
  return child;
}
// What the broker prepares for a session (gateway/ssh-session.js), and when it lets it go.
const prepared = [];
const released = [];
const deps = {
  resolveTarget,
  spawnExec: (target, cliBin) => { const child = fakeChild(); child.spawnedWith = { target, cliBin }; return child; },
  cliBin: async () => "/usr/bin/podman",
  containerEnv: async () => ["PATH=/home/agent/.local/bin:/usr/bin:/bin", "CLAUDE_CONFIG_DIR=/home/agent/.claude", "HOME=/home/agent", "HOSTNAME=abc123", "container=podman"],
  prepareSession: async ({ target, user, meta, cliBin }) => {
    prepared.push({ slug: target.slug, user: user.id, cliBin, clean: Boolean(meta?.cleanMode) });
    return { claude: { relayed: true, source: "operator", reason: "", account: true }, toolset: "ssh", mcpServers: ["gateway", "composio-user"], secrets: ["GITHUB_PAT"], rejectedMcps: [], problems: [] };
  },
  releaseSession: async ({ target, user, lastForUser, lastInChannel }) => { released.push({ slug: target.slug, user: user.id, lastForUser, lastInChannel }); },
};
const authorizeOptions = { settings: { fullAccessHome: false }, resolveMeta: async (e) => e.meta || (await getChannelMeta(e.slug)) };

function readLine(socket) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const onData = (chunk) => {
      const nl = chunk.indexOf(0x0a);
      if (nl === -1) { chunks.push(chunk); return; }
      socket.removeListener("data", onData);
      chunks.push(chunk.subarray(0, nl));
      resolve({ line: JSON.parse(Buffer.concat(chunks).toString("utf8")), rest: chunk.subarray(nl + 1) });
    };
    socket.on("data", onData);
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("closed before a status line")));
  });
}
async function attach(header) {
  const socket = net.connect(path.join(SSH_DIR, broker.SSH_ATTACH_SOCKET));
  await once(socket, "connect");
  socket.write(`${JSON.stringify(header)}\n`);
  const status = await readLine(socket);
  return { socket, ...status };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

test.after(async () => { await broker.stopSshBroker(); });

test("the broker does not bind before the host is set up, and never throws", async () => {
  const other = mkdtempSync(path.join(os.tmpdir(), "cgssh-off-"));
  trackTempDir(other);
  const state = await broker.startSshBroker({ dir: other, log: silent, retryMs: 0, deps, authorizeOptions });
  assert.equal(state.server, null);
  assert.equal(broker.sshBrokerStatus().listening, false);
  await broker.stopSshBroker();
});

test("a granted developer's connection is authorized, leased, prepared, relayed and piped; the lease outlives the idle window and ends with the connection", async () => {
  const state = await broker.startSshBroker({ dir: SSH_DIR, log: silent, retryMs: 0, deps, authorizeOptions });
  assert.ok(state.server, "the socket binds once endpoint.json exists");
  assert.ok(existsSync(path.join(SSH_DIR, "authorized_keys")), "keys are exported at bind time");
  const { socket, line, rest } = await attach({ v: 1, key: ED25519, channel: entry.slug, client: "203.0.113.5" });
  assert.equal(line.ok, true, JSON.stringify(line));
  assert.equal(line.channel, entry.slug);
  assert.equal(line.container, `cg-${entry.slug}`);
  assert.deepEqual(line.claude, { relayed: true, source: "operator", reason: "", account: true });
  assert.deepEqual({ mcp: line.mcp, secrets: line.secrets, toolset: line.toolset }, { mcp: ["gateway", "composio-user"], secrets: ["GITHUB_PAT"], toolset: "ssh" }, "the status line says what the session got");
  assert.equal(rest.length, 0, "nothing rides behind the status line before the client speaks");
  // Prepared: files for every granted key, relay installed, exec spawned with our lease excluded from "others inside".
  const sshDir = path.join(ARTIFACTS, entry.slug, "ssh");
  assert.ok(readFileSync(path.join(sshDir, "authorized_keys"), "utf8").includes(ED25519.split(" ")[1]));
  assert.ok(!readFileSync(path.join(sshDir, "authorized_keys"), "utf8").includes(ECDSA.split(" ")[1]), "an ungranted user's key is not in the box");
  assert.match(readFileSync(path.join(sshDir, "sshd_config"), "utf8"), /AllowUsers agent/);
  // The session gets the container's environment, not sshd's clean one — ONE SetEnv line (sshd
  // ignores every later one), the channel folder as CG_WORKDIR, nothing sshd owns per session.
  const setEnv = readFileSync(path.join(sshDir, "sshd_config"), "utf8").split("\n").filter((l) => l.startsWith("SetEnv"));
  assert.deepEqual(setEnv, [`SetEnv "CG_WORKDIR=/work/${entry.slug}" "CLAUDE_CONFIG_DIR=/home/agent/.claude" "PATH=/home/agent/.local/bin:/usr/bin:/bin"`]);
  assert.deepEqual(prepared, [{ slug: entry.slug, user: DEV, cliBin: "/usr/bin/podman", clean: false }], "prepared once, for THIS developer, before sshd is spawned");
  assert.equal(ensured.at(-1).name, `cg-${entry.slug}`);
  assert.match(ensured.at(-1).leaseId, /^ssh:/, "ensureUp is told about the session's own lease so a rebuild is never deferred by it");
  const child = children.at(-1);
  assert.deepEqual(child.spawnedWith.cliBin, "/usr/bin/podman");
  // Bytes flow both ways through the fake sshd.
  socket.write("ping over ssh\n");
  const [echo] = await once(socket, "data");
  assert.equal(String(echo), "ping over ssh\n");
  // THE requirement: an open SSH session keeps the container alive past the idle window.
  assert.equal(reaper.leaseCount(`cg-${entry.slug}`), 1);
  clock = 11 * 60_000;
  assert.deepEqual(await reaper.tick(), [], "a leased container is never idle-stopped");
  assert.deepEqual(stopped, []);
  const live = access.listSshSessions({ slug: entry.slug });
  assert.equal(live.length, 1);
  assert.equal(live[0].userId, DEV);
  assert.equal(live[0].client, "203.0.113.5");
  assert.equal(broker.liveSshSessions({ slug: entry.slug }).length, 1);
  assert.ok(readEvents({ limit: 20 }).some((e) => e.event === "ssh_session_start" && e.slug === entry.slug && e.author === DEV));
  assert.ok((await access.listSshKeys(DEV))[0].lastUsedAt > 0, "the key's last use is recorded");
  // Hang up: the exec is killed, the lease released, the row closed, and the reaper may now stop the box.
  socket.end();
  await settle();
  assert.equal(child.signalCode, "SIGTERM");
  assert.equal(reaper.leaseCount(`cg-${entry.slug}`), 0);
  assert.equal(access.listSshSessions({ slug: entry.slug }).length, 0);
  assert.equal(access.listSshSessions({ slug: entry.slug, live: false })[0].endReason, "client disconnected");
  assert.equal(broker.liveSshSessions().length, 0);
  assert.deepEqual(released.at(-1), { slug: entry.slug, user: DEV, lastForUser: true, lastInChannel: true }, "the only session's end releases the developer's files AND the channel's login file");
  clock += 11 * 60_000;
  assert.deepEqual(await reaper.tick(), [`cg-${entry.slug}`]);
  assert.ok(readEvents({ limit: 20 }).some((e) => e.event === "ssh_session_end" && e.slug === entry.slug));
});

test("two sessions of one developer share their files; the first hang-up keeps them, the last releases the login; the session is re-prepared on the refresh tick", async () => {
  await broker.stopSshBroker();
  const state = await broker.startSshBroker({ dir: SSH_DIR, log: silent, retryMs: 0, relayRefreshMs: 40, deps, authorizeOptions });
  assert.ok(state.server);
  prepared.length = 0;
  released.length = 0;
  const a = await attach({ v: 1, key: ED25519, channel: entry.slug, client: "laptop" });
  const b = await attach({ v: 1, key: ED25519, channel: entry.slug, client: "vscode" });
  assert.equal(a.line.ok && b.line.ok, true);
  assert.equal(prepared.filter((p) => p.user === DEV).length >= 2, true, "each attach prepares (idempotent) before its sshd starts");
  await new Promise((resolve) => setTimeout(resolve, 130));
  assert.ok(prepared.length >= 4, `the refresh tick re-prepares while sessions are open (got ${prepared.length})`);
  a.socket.end();
  await settle();
  assert.deepEqual(released.at(-1), { slug: entry.slug, user: DEV, lastForUser: false, lastInChannel: false }, "the developer's other session still needs the files");
  b.socket.end();
  await settle();
  assert.deepEqual(released.at(-1), { slug: entry.slug, user: DEV, lastForUser: true, lastInChannel: true });
  assert.equal(reaper.leaseCount(`cg-${entry.slug}`), 0);
  await broker.stopSshBroker();
  await broker.startSshBroker({ dir: SSH_DIR, log: silent, retryMs: 0, deps, authorizeOptions });
});

// Container-secrets P3: the egress proxy's swap gate (src/gateway/egress/liveness.js) reads the
// BROKER's live sessions — no second registry. While this developer is attached, the channel is
// live work, the developer is live, and every OTHER person's personal placeholder is paused; the
// hang-up ends all three. The session is visible to liveness before it is prepared, so the
// preparation's own resolve already sees it.
test("liveness reads the broker: an attached developer is live work, pauses other people's personal secrets, and the hang-up ends it", async () => {
  const liveness = await import("../src/gateway/egress/liveness.js");
  liveness.__resetLiveness();
  const seenDuringPrepare = [];
  const state = await broker.startSshBroker({ dir: SSH_DIR, log: silent, retryMs: 0, deps, authorizeOptions });
  const prepareSession = state.deps.prepareSession;
  state.deps.prepareSession = async (session) => {
    seenDuringPrepare.push(liveness.isOwnerLive(CHANNEL_ID, DEV));
    return prepareSession(session);
  };
  try {
    assert.equal(liveness.isChannelLive(CHANNEL_ID), false);
    const { socket, line } = await attach({ v: 1, key: ED25519, channel: entry.slug, client: "liveness" });
    assert.equal(line.ok, true, JSON.stringify(line));
    assert.deepEqual(seenDuringPrepare, [true], "the session counts as live before its files are prepared");
    assert.equal(liveness.isChannelLive(CHANNEL_ID), true, "an SSH session is live work in the channel");
    assert.equal(liveness.isOwnerLive(CHANNEL_ID, DEV), true);
    assert.equal(liveness.otherSshOpen(CHANNEL_ID, STRANGER), true, "someone else's personal placeholder is paused");
    assert.equal(liveness.otherSshOpen(CHANNEL_ID, DEV), false, "the developer's own is not");
    assert.equal(liveness.otherSshOpen("C_SOMEWHERE_ELSE", STRANGER), false, "only in THIS channel");
    socket.end();
    await settle();
    assert.equal(liveness.isChannelLive(CHANNEL_ID), false);
    assert.equal(liveness.otherSshOpen(CHANNEL_ID, STRANGER), false);
  } finally {
    state.deps.prepareSession = prepareSession;
  }
});

test("a configuration write that concerns a live session re-prepares it at once; an unrelated one does not", async () => {
  const { emitConfigChange } = await import("../src/config/change-events.js");
  const { socket, line } = await attach({ v: 1, key: ED25519, channel: entry.slug, client: "laptop" });
  assert.equal(line.ok, true);
  const wait = () => new Promise((resolve) => setTimeout(resolve, broker.CONFIG_REFRESH_DEBOUNCE_MS + 120));
  const base = prepared.length;
  emitConfigChange("channel-meta", { slug: "some-other-channel" });
  emitConfigChange("user", { userId: "U_SOMEONE_ELSE" });
  await wait();
  assert.equal(prepared.length, base, "another channel's or another developer's change is not this session's");
  emitConfigChange("channel-meta", { slug: entry.slug });
  emitConfigChange("channel-meta", { slug: entry.slug });
  emitConfigChange("channel-meta", { slug: entry.slug });
  await wait();
  assert.equal(prepared.length, base + 1, "a burst of saves to THIS channel is one refresh");
  emitConfigChange("org-env", {});
  await wait();
  assert.equal(prepared.length, base + 2, "the organization's secrets concern every session");
  emitConfigChange("user", { userId: DEV });
  await wait();
  assert.equal(prepared.length, base + 3, "the developer's own record concerns their session");
  socket.end();
  await settle();
  emitConfigChange("channel-meta", { slug: entry.slug });
  await wait();
  assert.equal(prepared.length, base + 3, "an ended session is never re-prepared");
});

test("an open session receives current channel secrets and user authority after actual writes", async () => {
  const state = await broker.startSshBroker({ dir: SSH_DIR, log: silent, retryMs: 0, deps, authorizeOptions });
  const prepareSession = state.deps.prepareSession;
  const original = await getChannelMeta(entry.slug);
  const observed = [];
  state.deps.prepareSession = async (session) => {
    observed.push({ value: session.meta.env?.QA_REFRESH?.value, admin: session.user.admin });
    return prepareSession(session);
  };
  const waitFor = async (predicate) => {
    const deadline = Date.now() + 2000;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, "session did not observe the current configuration");
      await settle();
    }
  };
  let socket;
  try {
    ({ socket } = await attach({ v: 1, key: ED25519, channel: entry.slug, client: "secret-refresh" }));
    assert.equal(observed.at(-1).value, undefined);
    for (const value of ["added", "rotated", undefined]) {
      const before = observed.length;
      await saveChannelMeta(entry.slug, { ...original, env: value ? { QA_REFRESH: { provider: "local", value, exposure: "readable" } } : {} });
      await waitFor(() => observed.length > before);
      assert.equal(observed.at(-1).value, value, "add, rotation and removal reach the same attached session");
      assert.equal(broker.liveSshSessions({ slug: entry.slug }).length, 1);
    }
    const before = observed.length;
    await setUser(DEV, { name: "Apps", approved: true, isAdmin: true });
    await waitFor(() => observed.length > before);
    assert.equal(observed.at(-1).admin, true, "the refreshed user rank is current too");
    await saveChannelMeta(entry.slug, { ...original, sshUsers: [] });
    await waitFor(() => broker.liveSshSessions({ slug: entry.slug }).length === 0);
    assert.equal(children.at(-1).signalCode, "SIGTERM", "revoked access closes the existing session");
  } finally {
    socket?.destroy();
    await settle();
    state.deps.prepareSession = prepareSession;
    await saveChannelMeta(entry.slug, original);
    await setUser(DEV, { name: "Apps", approved: true, isAdmin: false });
  }
});

test("refresh refuses revoked user authority or a changed mounted work folder", async () => {
  const state = await broker.startSshBroker({ dir: SSH_DIR, log: silent, retryMs: 0, deps, authorizeOptions });
  const original = await getChannelMeta(entry.slug);
  const resolve = state.deps.resolveTarget;
  state.deps.resolveTarget = (slug, meta) => ({ ...resolve(slug, meta), workDir: meta.workDir || `/work/${slug}` });
  try {
    for (const change of ["user", "workDir"]) {
      const { socket, line } = await attach({ v: 1, key: ED25519, channel: entry.slug, client: change });
      assert.equal(line.ok, true);
      const child = children.at(-1), before = prepared.length;
      if (change === "user") await setUser(DEV, { name: "Apps", approved: false, isAdmin: false });
      else await saveChannelMeta(entry.slug, { ...original, workDir: "/work/another-project" });
      const deadline = Date.now() + 2000;
      while (broker.liveSshSessions({ slug: entry.slug }).length) {
        assert.ok(Date.now() < deadline, "the old session remained authorized");
        await settle();
      }
      await settle();
      assert.equal(child.signalCode, "SIGTERM");
      assert.equal(prepared.length, before, "no refreshed credentials are staged into the old runtime");
      assert.equal(reaper.leaseCount(`cg-${entry.slug}`), 0);
      socket.destroy();
      await setUser(DEV, { name: "Apps", approved: true, isAdmin: false });
      await saveChannelMeta(entry.slug, original);
    }
  } finally {
    state.deps.resolveTarget = resolve;
    await setUser(DEV, { name: "Apps", approved: true, isAdmin: false });
    await saveChannelMeta(entry.slug, original);
  }
});

test("refusals name the remedy and leave no lease, no session and no exec behind", async () => {
  const before = children.length;
  const cases = [
    [{ v: 1, key: "ssh-ed25519 AAAA", channel: entry.slug }, /not a valid public key/],
    [{ v: 1, key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", channel: entry.slug }, /not registered/],
    [{ v: 1, key: ECDSA, channel: entry.slug }, /no SSH grant/],
    [{ v: 1, key: ED25519, channel: "no-such-channel" }, /no channel is called/],
    [{ v: 1, key: ED25519, channel: "" }, /name the channel/],
    [{ v: 1, keyId: "00000000-0000-0000-0000-000000000000", channel: entry.slug }, /not registered/],
  ];
  for (const [header, expected] of cases) {
    const { socket, line } = await attach(header);
    assert.equal(line.ok, false, JSON.stringify(header));
    assert.match(line.error, expected, JSON.stringify(header));
    socket.destroy();
  }
  const raw = net.connect(path.join(SSH_DIR, broker.SSH_ATTACH_SOCKET));
  await once(raw, "connect");
  raw.write("this is not json\n");
  assert.match((await readLine(raw)).line.error, /malformed/);
  raw.destroy();
  await settle();
  assert.equal(children.length, before, "no exec was spawned for a refused connection");
  assert.equal(reaper.leaseCount(`cg-${entry.slug}`), 0);
  assert.equal(access.listSshSessions({}).length, 0);
  assert.ok(readEvents({ limit: 40 }).some((e) => e.event === "ssh_attach_refused"));
});

test("authorization refuses an unapproved account, a channel that does not admit the user, and the operator-home grant", async () => {
  await access.addSshKey("U_BROKER_UNAPPROVED", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  const unapproved = await broker.authorizeSshAttach({ key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", channel: entry.slug }, authorizeOptions);
  assert.match(unapproved.error, /not allowed in/);
  const guestMeta = async e => ({ ...e.meta, access: "none", allowedUsers: ["U_BROKER_UNAPPROVED"], sshUsers: ["U_BROKER_UNAPPROVED"] });
  const listed = await broker.authorizeSshAttach({ key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", channel: entry.slug }, { ...authorizeOptions, resolveMeta: guestMeta });
  assert.match(listed.error, /not allowed in/, "a place on the channel's list admits nobody who is not an approved user");
  // Approved as a user, the locked channel that names them admits them.
  await setUser("U_BROKER_UNAPPROVED", { approved: true });
  const guest = await broker.authorizeSshAttach({ key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", channel: entry.slug }, { ...authorizeOptions, resolveMeta: guestMeta });
  assert.equal(guest.ok, true, "a named member of a locked channel");
  const guestWithoutGrant = await broker.authorizeSshAttach({ keyId: guest.key.id, channel: entry.slug }, { ...authorizeOptions, resolveMeta: async e => ({ ...(await guestMeta(e)), sshUsers: [] }) });
  assert.match(guestWithoutGrant.error, /no SSH grant/);
  const removedGuest = await broker.authorizeSshAttach({ keyId: guest.key.id, channel: entry.slug }, { ...authorizeOptions, resolveMeta: async e => ({ ...(await guestMeta(e)), allowedUsers: [] }) });
  assert.match(removedGuest.error, /not allowed in/);
  await setUser("U_BROKER_UNAPPROVED", { approved: false });
  const closed = await broker.authorizeSshAttach({ key: ED25519, channel: entry.slug }, { ...authorizeOptions, resolveMeta: async (e) => ({ ...e.meta, access: "admins" }) });
  assert.match(closed.error, /not allowed in/);
  const blocked = await broker.authorizeSshAttach({ key: ED25519, channel: entry.slug }, { settings: { fullAccessHome: true }, resolveMeta: async (e) => ({ ...e.meta, adminMode: true }) });
  assert.match(blocked.error, /containerFullAccessHome/);
  const fine = await broker.authorizeSshAttach({ key: ED25519, channel: CHANNEL_ID }, { settings: { fullAccessHome: true }, resolveMeta: async (e) => ({ ...e.meta, adminMode: false }) });
  assert.equal(fine.ok, true, "the conversation id works as a selector too, and Admin off means no home mount");
  assert.equal(fine.user.id, DEV);
  const byName = await broker.authorizeSshAttach({ key: ED25519, channel: "#broker channel" }, authorizeOptions);
  assert.equal(byName.ok, true);
  await access.removeSshKey("U_BROKER_UNAPPROVED", (await access.listSshKeys("U_BROKER_UNAPPROVED"))[0].fingerprint);
});

test("exec args follow the container's uid rule and name cg-sshd with the ssh dir", () => {
  const keepId = broker.sshExecArgs(resolveTarget("x", {}));
  assert.deepEqual(keepId, ["exec", "-i", "-e", `CG_SSH_DIR=${path.join(ARTIFACTS, "x", "ssh")}`, "cg-x", "cg-sshd"]);
  const pinned = broker.sshExecArgs(resolveTarget("y", {}, { uidStrategy: "user" }));
  assert.deepEqual(pinned.slice(0, 4), ["exec", "-i", "--user", "1000:1000"]);
});

test("the host wrapper (scripts/cg-ssh-attach.mjs) speaks the protocol end to end and reports a refusal on stderr", async () => {
  const authFile = path.join(SSH_DIR, "auth-info");
  writeFileSync(authFile, `publickey ${ED25519.split(" ").slice(0, 2).join(" ")}\n`);
  const script = new URL("../scripts/cg-ssh-attach.mjs", import.meta.url).pathname;
  const env = { ...process.env, CHANNELGATE_SSH_DIR: SSH_DIR, SSH_USER_AUTH: authFile, SSH_ORIGINAL_COMMAND: entry.slug, SSH_CONNECTION: "203.0.113.9 51234 10.0.0.1 22" };
  const child = spawn(process.execPath, [script], { env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  await new Promise((resolve) => setTimeout(resolve, 300)); // the wrapper must consume the status line first
  child.stdin.write("through the wrapper\n");
  await new Promise((resolve) => { const check = () => (out.includes("through the wrapper") ? resolve() : setTimeout(check, 10)); check(); });
  assert.equal(out, "through the wrapper\n", "stdout carries ONLY the raw stream — the status line never leaks into the SSH transport");
  assert.equal(access.listSshSessions({ slug: entry.slug })[0]?.client, "203.0.113.9");
  child.stdin.end();
  const [code] = await once(child, "exit");
  assert.equal(code, 0);
  await settle();
  assert.equal(access.listSshSessions({ slug: entry.slug }).length, 0);

  const refused = spawn(process.execPath, [script], { env: { ...env, SSH_ORIGINAL_COMMAND: "no-such-channel" }, stdio: ["pipe", "pipe", "pipe"] });
  let err = "";
  refused.stderr.on("data", (chunk) => { err += chunk; });
  const [refusedCode] = await once(refused, "exit");
  assert.equal(refusedCode, 1);
  assert.match(err, /no channel is called/);

  const noChannel = spawn(process.execPath, [script], { env: { ...env, SSH_ORIGINAL_COMMAND: "" }, stdio: ["pipe", "pipe", "pipe"] });
  let usage = "";
  noChannel.stderr.on("data", (chunk) => { usage += chunk; });
  const [usageCode] = await once(noChannel, "exit");
  assert.equal(usageCode, 2);
  assert.match(usage, /name the channel/);
});

test("stopping the broker ends live sessions (lease released, row closed) and unlinks the socket", async () => {
  const { line } = await attach({ v: 1, key: ED25519, channel: entry.slug });
  assert.equal(line.ok, true);
  assert.equal(reaper.leaseCount(`cg-${entry.slug}`), 1);
  await broker.stopSshBroker();
  assert.equal(reaper.leaseCount(`cg-${entry.slug}`), 0);
  assert.equal(access.listSshSessions({ slug: entry.slug, live: false })[0].endReason, "daemon shutdown");
  assert.equal(existsSync(path.join(SSH_DIR, broker.SSH_ATTACH_SOCKET)), false);
  assert.equal(broker.sshBrokerStatus().listening, false);
  // A restart closes whatever the previous daemon left open in the table.
  access.openSshSession({ userId: DEV, slug: entry.slug, channelId: CHANNEL_ID, fingerprint: "SHA256:x" });
  await broker.startSshBroker({ dir: SSH_DIR, log: silent, retryMs: 0, deps, authorizeOptions });
  assert.equal(access.listSshSessions({ slug: entry.slug }).length, 0);
  assert.equal(access.listSshSessions({ slug: entry.slug, live: false })[0].endReason, "daemon restart");
});

// ── The attach directory is one per HOST, not one per runtime root ─────────────────────────────
// A second gateway under another CHANNELGATE_DIR — a test daemon started from a worktree, a second
// install — reaches the same socket path. The broker used to delete whatever was there before
// binding, and delete the path again on stop even when it had never bound it. Either one silently
// took SSH access away from the daemon that owned it: its listener survived on an unlinked inode,
// so every attach got ENOENT while `ss -xl` still showed it listening. These drive a genuinely
// SEPARATE process holding the socket, which is the real situation (and the only one possible —
// the broker is a per-process singleton).
const OWNER_SCRIPT = `
const net = require("node:net");
// Like any real server it survives a peer that hangs up first — which is exactly what a probe does.
const server = net.createServer((s) => { s.on("error", () => {}); s.end("owner\\n"); });
server.listen(process.argv[1], () => process.stdout.write("ready\\n"));
`;
async function foreignOwner(socketPath) {
  const child = spawn(process.execPath, ["-e", OWNER_SCRIPT, socketPath], { stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("exit", (code) => reject(new Error(`owner exited early (${code})`)));
  });
  return child;
}
function configuredDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  trackTempDir(dir);
  writeFileSync(path.join(dir, "endpoint.json"), JSON.stringify({ host: "gw.example.com", port: 22, user: "channelgate-ssh", attachCommand: "/usr/bin/node /x.mjs" }));
  return dir;
}
function reachesOwner(socketPath) {
  return new Promise((resolve) => {
    const c = net.connect(socketPath);
    let data = "";
    c.on("data", (d) => { data += d; });
    c.on("end", () => resolve(data.trim() === "owner"));
    c.on("error", () => resolve(false));
  });
}
async function waitFor(predicate, ms = 3_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await predicate()) return true; await new Promise((r) => setTimeout(r, 25)); }
  return false;
}

test("the probe tells a live listener, a stale file and a missing path apart", async () => {
  const dir = configuredDir("cgssh-probe-");
  const sock = path.join(dir, broker.SSH_ATTACH_SOCKET);
  assert.equal(await broker.probeUnixSocket(sock), "absent");
  const owner = await foreignOwner(sock);
  assert.equal(await broker.probeUnixSocket(sock), "live");
  owner.kill("SIGKILL");                                  // dies without closing: the file stays
  await once(owner, "exit");
  assert.equal(existsSync(sock), true, "precondition — a killed owner leaves its socket file behind");
  assert.equal(await broker.probeUnixSocket(sock), "stale");
});

test("a broker never takes a socket another process is serving — and stopping it leaves that socket alone", async () => {
  await broker.stopSshBroker();
  const dir = configuredDir("cgssh-owned-");
  const sock = path.join(dir, broker.SSH_ATTACH_SOCKET);
  const owner = await foreignOwner(sock);
  const warnings = [];
  try {
    const state = await broker.startSshBroker({ dir, log: { log() {}, warn: (m) => warnings.push(m) }, retryMs: 0, deps, authorizeOptions });
    assert.equal(state.server, null, "it did not bind over the live socket");
    assert.equal(broker.sshBrokerStatus().listening, false);
    assert.equal(existsSync(path.join(dir, "authorized_keys")), false, "nor did it overwrite the owner's exported keys");
    assert.match(warnings.join("\n"), /already served by another process/);
    assert.equal(await reachesOwner(sock), true, "developers still reach the owner");

    // The incident path: a daemon that never bound the socket shuts down.
    await broker.stopSshBroker();
    assert.equal(existsSync(sock), true, "stop did not unlink a path it never bound");
    assert.equal(await reachesOwner(sock), true, "the owner is still reachable after the other daemon stopped");
  } finally {
    owner.kill("SIGKILL");
    await broker.stopSshBroker();
  }
});

test("when the owner goes away, a waiting broker takes over within its retry", async () => {
  await broker.stopSshBroker();
  const dir = configuredDir("cgssh-takeover-");
  const sock = path.join(dir, broker.SSH_ATTACH_SOCKET);
  const owner = await foreignOwner(sock);
  try {
    await broker.startSshBroker({ dir, log: silent, retryMs: 50, deps, authorizeOptions });
    assert.equal(broker.sshBrokerStatus().listening, false, "waits while the owner is alive");
    owner.kill("SIGKILL");                                // leaves a stale file, like a crashed daemon
    await once(owner, "exit");
    assert.equal(await waitFor(() => broker.sshBrokerStatus().listening), true, "binds once the path is stale");
    assert.equal(await broker.probeUnixSocket(sock), "live");
    assert.equal(existsSync(path.join(dir, "authorized_keys")), true, "and exports its keys now that it owns the directory");
  } finally {
    owner.kill("SIGKILL");
    await broker.stopSshBroker();
  }
});

test("probing a live broker neither refuses, logs nor disturbs it", async () => {
  await broker.stopSshBroker();
  const dir = configuredDir("cgssh-quiet-");
  const sock = path.join(dir, broker.SSH_ATTACH_SOCKET);
  const lines = [];
  const log = { log: (m) => lines.push(m), warn: (m) => lines.push(m) };
  try {
    await broker.startSshBroker({ dir, log, retryMs: 0, headerTimeoutMs: 60, deps, authorizeOptions });
    assert.equal(broker.sshBrokerStatus().listening, true);
    const refusedBefore = readEvents({ type: "ssh_attach_refused" }).length;
    const logged = lines.length;
    for (let i = 0; i < 3; i++) assert.equal(await broker.probeUnixSocket(sock), "live");
    await new Promise((r) => setTimeout(r, 200));        // past the header deadline
    assert.equal(readEvents({ type: "ssh_attach_refused" }).length, refusedBefore, "no refusal was recorded");
    assert.equal(lines.length, logged, "nothing was logged");
    assert.equal(broker.sshBrokerStatus().listening, true, "the broker is still up");
  } finally {
    await broker.stopSshBroker();
  }
});

// Exercise the real role-sensitive resolver: a fake resolver that ignores isAdminAuthor
// cannot detect SSH silently opening a different HOME from a chat turn.
const { resolveRuntime } = await import("../src/runtimes/resolve.js");
const roleRuntimeSettings = { fullAccessHome: false, idleMinutes: 10 };
function resolveRoleTarget(slug, meta, options = {}) {
  const target = resolveRuntime(slug, meta, { ...options, settings: roleRuntimeSettings });
  return { ...target, runtime }; // Keep the real names, mounts, HOME and artifact paths; fake only I/O.
}
async function startRoleBroker(observed, releases) {
  await broker.stopSshBroker();
  return broker.startSshBroker({
    dir: SSH_DIR, log: silent, retryMs: 0, relayRefreshMs: 60_000, authorizeOptions,
    deps: {
      ...deps, resolveTarget: resolveRoleTarget,
      prepareSession: async (session) => {
        observed.push({ target: session.target, user: session.user.id });
        return { claude: { relayed: true }, mcpServers: [], secrets: [], problems: [] };
      },
      releaseSession: async (session) => releases.push({ container: session.target.container.name, user: session.user.id, lastForUser: session.lastForUser, lastInChannel: session.lastInChannel }),
    },
  });
}
async function waitForRoleDisconnect() {
  const deadline = Date.now() + 2000;
  while (broker.liveSshSessions({ slug: entry.slug }).length) {
    assert.ok(Date.now() < deadline, "role change did not disconnect the old container");
    await settle();
  }
  await settle();
}

test("real resolver gives SSH the developer’s own private chat container for both author roles", async () => {
  const observed = [], releases = [];
  await startRoleBroker(observed, releases);
  try {
    const targets = [];
    for (const isAdmin of [false, true]) {
      await setUser(DEV, { name: "Apps", approved: true, isAdmin });
      const connection = await attach({ v: 1, key: ED25519, channel: entry.slug });
      assert.equal(connection.line.ok, true, JSON.stringify(connection.line));
      const expected = resolveRuntime(entry.slug, await getChannelMeta(entry.slug), { settings: roleRuntimeSettings, isAdminAuthor: isAdmin, audience: { kind: "private", ownerId: DEV } });
      const actual = observed.at(-1).target;
      assert.equal(connection.line.container, expected.container.name);
      assert.equal(actual.container.homeVolume, expected.container.homeVolume);
      assert.equal(actual.artifactDir, expected.artifactDir);
      assert.deepEqual(actual.container.mounts, expected.container.mounts);
      targets.push(actual);
      connection.socket.end();
      await waitForRoleDisconnect();
    }
    assert.notEqual(targets[0].container.homeVolume, targets[1].container.homeVolume);
    assert.notEqual(targets[0].artifactDir, targets[1].artifactDir);
    assert.equal(targets[0].workDir, targets[1].workDir);
  } finally {
    await broker.stopSshBroker();
    await setUser(DEV, { name: "Apps", approved: true, isAdmin: false });
  }
});

test("real resolver disconnects promotion and demotion before refreshing credentials in the old scope", async () => {
  const observed = [], releases = [];
  await startRoleBroker(observed, releases);
  try {
    for (const isAdmin of [false, true]) {
      await setUser(DEV, { name: "Apps", approved: true, isAdmin });
      const connection = await attach({ v: 1, key: ED25519, channel: entry.slug });
      assert.equal(connection.line.ok, true, JSON.stringify(connection.line));
      const child = children.at(-1);
      const before = observed.length;
      await setUser(DEV, { name: "Apps", approved: true, isAdmin: !isAdmin });
      await waitForRoleDisconnect();
      assert.equal(observed.length, before, "the old scope receives no credentials after a rank change");
      assert.equal(child.signalCode, "SIGTERM");
      assert.equal(reaper.leaseCount(connection.line.container), 0);
      assert.equal(releases.at(-1).container, connection.line.container);
      assert.equal(releases.at(-1).lastInChannel, true);
      connection.socket.destroy();
    }
  } finally {
    await broker.stopSshBroker();
    await setUser(DEV, { name: "Apps", approved: true, isAdmin: false });
  }
});

test("concurrent admin and project SSH sessions clean up login files independently per container", async () => {
  const observed = [], releases = [];
  const original = await getChannelMeta(entry.slug);
  await setUser(DEV, { name: "Apps", approved: true, isAdmin: true });
  await saveChannelMeta(entry.slug, { ...original, sshUsers: [DEV, STRANGER] });
  await startRoleBroker(observed, releases);
  try {
    const admin = await attach({ v: 1, key: ED25519, channel: entry.slug });
    const member = await attach({ v: 1, key: ECDSA, channel: entry.slug });
    assert.equal(admin.line.ok, true, JSON.stringify(admin.line));
    assert.equal(member.line.ok, true, JSON.stringify(member.line));
    assert.notEqual(admin.line.container, member.line.container);
    admin.socket.end();
    await settle();
    assert.deepEqual(releases.at(-1), { container: admin.line.container, user: DEV, lastForUser: true, lastInChannel: true });
    assert.equal(reaper.leaseCount(member.line.container), 1, "the other scope remains attached");
    member.socket.end();
    await waitForRoleDisconnect();
    assert.deepEqual(releases.at(-1), { container: member.line.container, user: STRANGER, lastForUser: true, lastInChannel: true });
  } finally {
    await broker.stopSshBroker();
    await setUser(DEV, { name: "Apps", approved: true, isAdmin: false });
    await saveChannelMeta(entry.slug, original);
  }
});

test("resolved operator-home grants are refused before startup and credential refresh even if authorization saw older settings", async () => {
  const observed = [], releases = [];
  const original = await getChannelMeta(entry.slug);
  await setUser(DEV, { name: "Apps", approved: true, isAdmin: true });
  await saveChannelMeta(entry.slug, { ...original, adminMode: true });
  const state = await startRoleBroker(observed, releases);
  let fullAccessHome = true;
  state.deps.resolveTarget = (slug, meta, options = {}) => ({
    ...resolveRuntime(slug, meta, { ...options, settings: { ...roleRuntimeSettings, fullAccessHome } }), runtime,
  });
  try {
    const beforeEnsure = ensured.length, beforeSpawn = children.length;
    const refused = await attach({ v: 1, key: ED25519, channel: entry.slug });
    assert.equal(refused.line.ok, false, JSON.stringify(refused.line));
    assert.match(refused.line.error, /home/i);
    assert.equal(ensured.length, beforeEnsure, "a forbidden resolved target is never started");
    assert.equal(children.length, beforeSpawn);
    assert.equal(observed.length, 0);
    refused.socket.destroy();

    fullAccessHome = false;
    const allowed = await attach({ v: 1, key: ED25519, channel: entry.slug });
    assert.equal(allowed.line.ok, true, JSON.stringify(allowed.line));
    const beforePrepare = observed.length;
    fullAccessHome = true;
    const { emitConfigChange } = await import("../src/config/change-events.js");
    emitConfigChange("channel-meta", { slug: entry.slug });
    await waitForRoleDisconnect();
    assert.equal(observed.length, beforePrepare, "a newly granted operator home ends SSH before credential preparation");
    assert.equal(children.at(-1).signalCode, "SIGTERM");
    allowed.socket.destroy();
  } finally {
    await broker.stopSshBroker();
    await setUser(DEV, { name: "Apps", approved: true, isAdmin: false });
    await saveChannelMeta(entry.slug, original);
  }
});

test("one user's overlapping reconnect across a role change releases files in each container independently", async () => {
  const observed = [], releases = [];
  await setUser(DEV, { name: "Apps", approved: true, isAdmin: false });
  const state = await startRoleBroker(observed, releases);
  try {
    const member = await attach({ v: 1, key: ED25519, channel: entry.slug });
    assert.equal(member.line.ok, true, JSON.stringify(member.line));
    const oldSession = state.sessions.get(member.line.session);
    // Hold this session's refresh to model an overlap deterministically without depending on
    // how quickly key materialization finishes relative to the config debounce timer.
    oldSession.refresh = null;
    await setUser(DEV, { name: "Apps", approved: true, isAdmin: true });
    const admin = await attach({ v: 1, key: ED25519, channel: entry.slug });
    assert.equal(admin.line.ok, true, JSON.stringify(admin.line));
    assert.notEqual(admin.line.container, member.line.container);
    // Finish explicitly before the debounced config refresh: both shells can briefly coexist
    // while a newly promoted user reconnects, but their session files belong to separate HOMEs.
    assert.ok(state.sessions.has(oldSession.id), "the old scope still has an overlapping shell");
    await oldSession.finish("reconnected after role change");
    assert.deepEqual(releases.at(-1), { container: member.line.container, user: DEV, lastForUser: true, lastInChannel: true });
    assert.equal(reaper.leaseCount(admin.line.container), 1);
    member.socket.destroy();
    admin.socket.end();
    await waitForRoleDisconnect();
    assert.deepEqual(releases.at(-1), { container: admin.line.container, user: DEV, lastForUser: true, lastInChannel: true });
  } finally {
    await broker.stopSshBroker();
    await setUser(DEV, { name: "Apps", approved: true, isAdmin: false });
  }
});

test("source SSH revocation disconnects an attached linked follower without the periodic refresh", async () => {
  await broker.stopSshBroker();
  await broker.startSshBroker({ dir: SSH_DIR, log: silent, retryMs: 0, deps, authorizeOptions, relayRefreshMs: 20 * 60_000 });
  const root = mkdtempSync(path.join(os.tmpdir(), "cgssh-linked-"));
  trackTempDir(root);
  const previousRoot = process.env.CG_FS_ROOT;
  process.env.CG_FS_ROOT = root;
  const workDir = path.join(root, "project");
  mkdirSync(workDir);
  const source = await upsertChannelEntry("C_SSH_LINK_SOURCE", { name: "ssh-link-source", type: "channel", isDM: false });
  const follower = await upsertChannelEntry("C_SSH_LINK_FOLLOWER", { name: "ssh-link-follower", type: "channel", isDM: false });
  const { patchChannelMeta } = await import("../src/config/store.js");
  let socket;
  try {
    await saveChannelMeta(source.slug, { ...defaultChannelMeta({ channelId: "C_SSH_LINK_SOURCE", name: "ssh-link-source", type: "channel", isDM: false }), workDir, allowBash: true, sshUsers: [DEV] });
    await saveChannelMeta(follower.slug, { ...defaultChannelMeta({ channelId: "C_SSH_LINK_FOLLOWER", name: "ssh-link-follower", type: "channel", isDM: false }), workDir });
    const result = await attach({ v: 1, key: ED25519, channel: follower.slug, client: "linked-revocation" });
    socket = result.socket;
    assert.equal(result.line.ok, true);
    const child = children.at(-1);
    assert.equal(broker.liveSshSessions({ slug: follower.slug }).length, 1);
    await patchChannelMeta(source.slug, { sshUsers: [] });
    const deadline = Date.now() + 2000;
    while (broker.liveSshSessions({ slug: follower.slug }).length) {
      assert.ok(Date.now() < deadline, "source revocation did not close follower SSH promptly");
      await settle();
    }
    assert.equal(child.signalCode, "SIGTERM");
  } finally {
    socket?.destroy();
    await broker.stopSshBroker();
    await patchChannelMeta(follower.slug, { workDir: "" });
    await patchChannelMeta(source.slug, { workDir: "" });
    if (previousRoot === undefined) delete process.env.CG_FS_ROOT;
    else process.env.CG_FS_ROOT = previousRoot;
  }
});

test("an SSH session counts as one AI run of its conversation and is refused with the cap notice once the allowance is used", async () => {
  const { licenseAdmission, resetLicenseUsage, conversationUsage } = await import("../src/ee/limits.js");
  const runs = () => conversationUsage({ limit: 500 }).find((r) => r.conversationId === CHANNEL_ID)?.runs ?? 0;
  resetLicenseUsage();
  testLicenseEnv({ tier: "free", limits: { conversations: null, messagesPerConversationPerMonth: 2 } });
  await broker.stopSshBroker();
  await broker.startSshBroker({ dir: SSH_DIR, log: silent, retryMs: 0, deps, authorizeOptions });
  try {
    const first = await attach({ v: 1, key: ED25519, channel: entry.slug, client: "metered" });
    assert.equal(first.line.ok, true, JSON.stringify(first.line));
    assert.equal(runs(), 1, "the attached session is one run");
    first.socket.end();
    await settle();
    assert.equal(runs(), 1, "and stays counted after the hang-up");

    assert.equal(licenseAdmission({ conversationId: CHANNEL_ID, threadKey: "turn" }).allowed, true);
    const before = children.length;
    const refused = await attach({ v: 1, key: ED25519, channel: entry.slug, client: "metered" });
    assert.equal(refused.line.ok, false);
    assert.match(refused.line.error, /used all 2 AI messages/);
    refused.socket.destroy();
    await settle();
    assert.equal(children.length, before, "no exec for a refused session");
    assert.equal(reaper.leaseCount(`cg-${entry.slug}`), 0, "and no lease");
    assert.equal(runs(), 2);
    assert.ok(readEvents({ limit: 20 }).some((e) => e.event === "license_run_refused" && e.origin === "ssh_session" && e.reason === "monthly_cap"));
  } finally {
    await broker.stopSshBroker();
    resetLicenseUsage();
    testLicenseEnv();
  }
});
