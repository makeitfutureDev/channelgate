// Characterization of what src/gateway/ssh-access.js stores and returns: the key registry
// (`ssh_keys`), the session records (`ssh_sessions`) and the host authorized_keys file built from
// the registry, pinned byte for byte, so the statements can move behind a store module unchanged.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const SSH_DIR = tempDir("cg-ssh-store-");
process.env.CHANNELGATE_SSH_DIR = SSH_DIR;
const { getDb } = await import("../src/db/index.js");
// The registry module is plain JavaScript: its inferred parameter types are narrower than what it accepts.
const access: Record<string, any> = await import("../src/gateway/ssh-access.js");

type Row = Record<string, unknown>;
type Key = { id: string; userId: string; fingerprint: string; type: string; base64: string; label: string; createdAt: number; lastUsedAt: number | null };
const ATTACH = "/usr/bin/node /usr/local/lib/channelgate/cg-ssh-attach.mjs";

// A well-formed ed25519 public key whose 32 key bytes are all `seed`: no key pair behind it.
function publicKey(seed: number, comment = "") {
  const name = Buffer.from("ssh-ed25519");
  const length = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const blob = Buffer.concat([length(name.length), name, length(32), Buffer.alloc(32, seed)]);
  const base64 = blob.toString("base64");
  return { line: `ssh-ed25519 ${base64}${comment ? ` ${comment}` : ""}`, base64, canonical: `ssh-ed25519 ${base64}`,
    fingerprint: `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}` };
}
const keyRows = () => (getDb().prepare("SELECT * FROM ssh_keys ORDER BY user_id, created_ms").all() as Row[]).map((row) => ({ ...row }));
const sessionRows = () => (getDb().prepare("SELECT * FROM ssh_sessions ORDER BY started_ms, id").all() as Row[]).map((row) => ({ ...row }));
const plain = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
beforeEach(() => { getDb().exec("DELETE FROM ssh_keys; DELETE FROM ssh_sessions;"); });

test("addSshKey stores one typed row and returns the key in the registry shape", async () => {
  const pub = publicKey(1, "laptop@example");
  const added = await access.addSshKey("U_ONE", `  ${pub.line}\r\n`, { now: () => 1_700_000_000_123 });
  const key = added.key as Key;
  assert.match(key.id, /^[0-9a-f-]{36}$/);
  assert.equal(added.created, true);
  assert.deepEqual(plain(key), { id: key.id, userId: "U_ONE", fingerprint: pub.fingerprint, type: "ssh-ed25519", base64: pub.base64,
    label: "laptop@example", createdAt: 1_700_000_000_123, lastUsedAt: null });
  assert.deepEqual(plain(added.parsed), { type: "ssh-ed25519", base64: pub.base64, comment: "laptop@example", fingerprint: pub.fingerprint,
    bits: 256, family: "ED25519", line: pub.canonical });
  assert.deepEqual(keyRows(), [{ id: key.id, user_id: "U_ONE", fingerprint: pub.fingerprint, key_type: "ssh-ed25519", public_key: pub.canonical,
    label: "laptop@example", created_ms: 1_700_000_000_123, last_used_ms: null }]);

  // The same key again is the same registration, whatever label or clock comes with it.
  const again = await access.addSshKey("U_ONE", pub.line, { label: "renamed", now: () => 1_800_000_000_000 });
  assert.equal(again.created, false);
  assert.deepEqual(plain(again.key), plain(key));
  assert.equal(keyRows().length, 1);

  await assert.rejects(access.addSshKey("U_TWO", pub.line), /already registered to another account/);
  await assert.rejects(access.addSshKey("", pub.line), /No user identity/);
  assert.equal(keyRows().length, 1);

  // An explicit label wins over the key's comment, loses its non-printable characters and is cut at 80.
  const labelled = await access.addSshKey("U_TWO", publicKey(2, "ignored").line, { label: `café ${"x".repeat(100)}`, now: () => 5 });
  assert.equal((labelled.key as Key).label, `caf ${"x".repeat(76)}`);
  assert.equal(keyRows().find((row) => row.user_id === "U_TWO")?.label, `caf ${"x".repeat(76)}`);
});

test("a person may hold five keys and no more", async () => {
  for (let i = 0; i < access.MAX_KEYS_PER_USER; i++) await access.addSshKey("U_ONE", publicKey(10 + i).line, { now: () => 100 + i });
  await assert.rejects(access.addSshKey("U_ONE", publicKey(99).line), /already have 5 registered keys/);
  assert.equal(keyRows().length, 5);
  assert.equal((await access.addSshKey("U_TWO", publicKey(99).line)).created, true);
});

test("listSshKeys, listAllSshKeys and keysForUsers return registry-shaped keys in their stored order", async () => {
  const b2 = (await access.addSshKey("U_B", publicKey(21, "b-second").line, { now: () => 300 })).key as Key;
  const a1 = (await access.addSshKey("U_A", publicKey(22, "a-first").line, { now: () => 200 })).key as Key;
  const b1 = (await access.addSshKey("U_B", publicKey(23, "b-first").line, { now: () => 100 })).key as Key;
  const c1 = (await access.addSshKey("U_C", publicKey(24).line, { now: () => 50 })).key as Key;
  assert.deepEqual(plain(await access.listSshKeys("U_B")), plain([b1, b2]));
  assert.deepEqual(await access.listSshKeys("U_NOBODY"), []);
  assert.deepEqual(plain(access.listAllSshKeys()), plain([a1, b1, b2, c1]));
  assert.deepEqual(plain(await access.keysForUsers(["U_C", "", "U_A", "U_C", null, "U_NOBODY"])), plain([a1, c1]));
  assert.deepEqual(await access.keysForUsers([]), []);
  assert.deepEqual(await access.keysForUsers(), []);
  assert.deepEqual(c1.label, "");
});

test("findSshKeyByFingerprint and findSshKeyById return the key or null", async () => {
  const pub = publicKey(31, "found");
  const key = (await access.addSshKey("U_ONE", pub.line, { now: () => 77 })).key as Key;
  assert.deepEqual(plain(await access.findSshKeyByFingerprint(pub.fingerprint)), plain(key));
  assert.deepEqual(plain(await access.findSshKeyById(key.id)), plain(key));
  assert.equal(await access.findSshKeyByFingerprint("SHA256:nothing"), null);
  assert.equal(await access.findSshKeyByFingerprint(undefined), null);
  assert.equal(await access.findSshKeyById(""), null);
  assert.equal(await access.findSshKeyById(null), null);
});

test("removeSshKey deletes the caller's own key by id or fingerprint and returns what it removed", async () => {
  const first = publicKey(41, "first"), second = publicKey(42, "second");
  const one = (await access.addSshKey("U_ONE", first.line, { now: () => 1 })).key as Key;
  const two = (await access.addSshKey("U_ONE", second.line, { now: () => 2 })).key as Key;
  assert.equal(await access.removeSshKey("U_TWO", one.id), null);
  assert.equal(await access.removeSshKey("U_ONE", "  "), null);
  assert.equal(await access.removeSshKey("", one.id), null);
  assert.equal(await access.removeSshKey("U_ONE", "no-such-key"), null);
  assert.equal(keyRows().length, 2);
  assert.deepEqual(plain(await access.removeSshKey("U_ONE", ` ${one.id} `)), plain(one));
  assert.deepEqual(keyRows().map((row) => row.id), [two.id]);
  assert.deepEqual(plain(await access.removeSshKey("U_ONE", second.fingerprint)), plain(two));
  assert.deepEqual(keyRows(), []);
});

test("touchSshKey stamps the last use of one key", async () => {
  const one = (await access.addSshKey("U_ONE", publicKey(51).line, { now: () => 1 })).key as Key;
  const two = (await access.addSshKey("U_ONE", publicKey(52).line, { now: () => 2 })).key as Key;
  assert.equal(access.touchSshKey(one.id, { now: () => 9_000 }), undefined);
  access.touchSshKey("no-such-key", { now: () => 9_500 });
  access.touchSshKey(undefined, { now: () => 9_600 });
  assert.deepEqual(keyRows().map((row) => [row.id, row.last_used_ms]), [[one.id, 9_000], [two.id, null]]);
  assert.equal(((await access.findSshKeyById(one.id)) as Key).lastUsedAt, 9_000);
});

test("exportHostAuthorizedKeys writes the registry as restricted lines, byte for byte", async () => {
  assert.deepEqual(access.exportHostAuthorizedKeys({ dir: path.join(SSH_DIR, "missing") }),
    { written: false, path: "", count: 0, reason: `${path.join(SSH_DIR, "missing")} does not exist — run \`sudo bash scripts/install-ssh-access.sh\` on the gateway host` });
  writeFileSync(path.join(SSH_DIR, "endpoint.json"), JSON.stringify({ host: "gw.example.com", port: 22, user: "channelgate-ssh", attachCommand: ATTACH }));
  const b = publicKey(61, "b"), a2 = publicKey(62, "a later"), a1 = publicKey(63, "a earlier");
  const keyB = (await access.addSshKey("U_B", b.line, { now: () => 10 })).key as Key;
  const keyA2 = (await access.addSshKey("U_A", a2.line, { now: () => 30 })).key as Key;
  const keyA1 = (await access.addSshKey("U_A", a1.line, { now: () => 20 })).key as Key;
  const file = path.join(SSH_DIR, "authorized_keys");
  assert.deepEqual(access.exportHostAuthorizedKeys(), { written: true, path: file, count: 3, reason: "" });
  const expected = [
    "# Managed by ChannelGate — regenerated from the gateway database whenever a key changes. Edits are overwritten.",
    "# Every key is restricted to the gateway's attach command; there is no shell behind this account.",
    `restrict,command="${ATTACH} ${keyA1.id}" ssh-ed25519 ${a1.base64} cg:${keyA1.id}`,
    `restrict,command="${ATTACH} ${keyA2.id}" ssh-ed25519 ${a2.base64} cg:${keyA2.id}`,
    `restrict,command="${ATTACH} ${keyB.id}" ssh-ed25519 ${b.base64} cg:${keyB.id}`,
    "",
  ].join("\n");
  assert.equal(readFileSync(file, "utf8"), expected);
  assert.ok(Buffer.from(expected).equals(readFileSync(file)));
  assert.equal(statSync(file).mode & 0o777, 0o640);

  // The file follows the registry: a removed key is gone from the next export, an empty registry
  // leaves the two header lines.
  await access.removeSshKey("U_A", keyA2.id);
  assert.deepEqual(access.exportHostAuthorizedKeys({ dir: SSH_DIR }), { written: true, path: file, count: 2, reason: "" });
  assert.equal(readFileSync(file, "utf8"), expected.split("\n").filter((line) => !line.includes(keyA2.id)).join("\n"));
  getDb().exec("DELETE FROM ssh_keys");
  assert.deepEqual(access.exportHostAuthorizedKeys(), { written: true, path: file, count: 0, reason: "" });
  assert.equal(readFileSync(file, "utf8"), `${expected.split("\n").slice(0, 2).join("\n")}\n`);
});

test("openSshSession stores a typed row; closeSshSession ends it once", () => {
  const id = access.openSshSession({ id: "session-1", userId: "U_ONE", slug: "room", channelId: "C_ROOM", fingerprint: "SHA256:abc",
    client: `198.51.100.7 ${"c".repeat(200)}`, container: "cg-room", now: () => 1_000 });
  assert.equal(id, "session-1");
  assert.deepEqual(sessionRows(), [{ id: "session-1", user_id: "U_ONE", slug: "room", channel_id: "C_ROOM", fingerprint: "SHA256:abc",
    client: `198.51.100.7 ${"c".repeat(200)}`.slice(0, 120), container: "cg-room", started_ms: 1_000, ended_ms: null, end_reason: "" }]);

  const generated = access.openSshSession({ now: () => 2_000 });
  assert.match(generated, /^[0-9a-f-]{36}$/);
  assert.deepEqual(sessionRows()[1], { id: generated, user_id: "", slug: "", channel_id: "", fingerprint: "", client: "", container: "",
    started_ms: 2_000, ended_ms: null, end_reason: "" });

  assert.equal(access.closeSshSession("session-1", { reason: "r".repeat(300), now: () => 3_000 }), undefined);
  assert.deepEqual([sessionRows()[0].ended_ms, sessionRows()[0].end_reason], [3_000, "r".repeat(200)]);
  // Already ended: the first end time and reason stay.
  access.closeSshSession("session-1", { reason: "again", now: () => 4_000 });
  assert.deepEqual([sessionRows()[0].ended_ms, sessionRows()[0].end_reason], [3_000, "r".repeat(200)]);
  access.closeSshSession(undefined, { now: () => 4_000 });
  access.closeSshSession(generated, { now: () => 5_000 });
  assert.deepEqual([sessionRows()[1].ended_ms, sessionRows()[1].end_reason], [5_000, ""]);
});

test("closeOrphanSshSessions ends every open session and reports how many", () => {
  access.openSshSession({ id: "open-1", userId: "U", slug: "a", channelId: "C_A", fingerprint: "f", now: () => 1 });
  access.openSshSession({ id: "open-2", userId: "U", slug: "b", channelId: "C_B", fingerprint: "f", now: () => 2 });
  access.openSshSession({ id: "closed", userId: "U", slug: "a", channelId: "C_A", fingerprint: "f", now: () => 3 });
  access.closeSshSession("closed", { reason: "client left", now: () => 4 });
  assert.equal(access.closeOrphanSshSessions(undefined, { now: () => 10 }), 2);
  assert.deepEqual(sessionRows().map((row) => [row.id, row.ended_ms, row.end_reason]),
    [["open-1", 10, "daemon restart"], ["open-2", 10, "daemon restart"], ["closed", 4, "client left"]]);
  assert.equal(access.closeOrphanSshSessions("shutdown", { now: () => 20 }), 0);
});

test("listSshSessions filters by channel and liveness, newest first, within its row limits", () => {
  for (let i = 0; i < 4; i++) access.openSshSession({ id: `s-${i}`, userId: `U_${i}`, slug: i % 2 ? "odd" : "even", channelId: `C_${i}`, fingerprint: `f-${i}`, client: "c", container: "box", now: () => 100 + i });
  access.closeSshSession("s-3", { reason: "left", now: () => 500 });
  assert.deepEqual(plain(access.listSshSessions()), [
    { id: "s-2", userId: "U_2", slug: "even", channelId: "C_2", fingerprint: "f-2", client: "c", container: "box", startedAt: 102, endedAt: null, endReason: "" },
    { id: "s-1", userId: "U_1", slug: "odd", channelId: "C_1", fingerprint: "f-1", client: "c", container: "box", startedAt: 101, endedAt: null, endReason: "" },
    { id: "s-0", userId: "U_0", slug: "even", channelId: "C_0", fingerprint: "f-0", client: "c", container: "box", startedAt: 100, endedAt: null, endReason: "" },
  ]);
  assert.deepEqual(plain(access.listSshSessions({ live: false })[0]),
    { id: "s-3", userId: "U_3", slug: "odd", channelId: "C_3", fingerprint: "f-3", client: "c", container: "box", startedAt: 103, endedAt: 500, endReason: "left" });
  assert.deepEqual(access.listSshSessions({ live: false }).map((row: { id: string }) => row.id), ["s-3", "s-2", "s-1", "s-0"]);
  assert.deepEqual(access.listSshSessions({ slug: "odd" }).map((row: { id: string }) => row.id), ["s-1"]);
  assert.deepEqual(access.listSshSessions({ slug: "odd", live: false }).map((row: { id: string }) => row.id), ["s-3", "s-1"]);
  assert.deepEqual(access.listSshSessions({ slug: "none" }), []);
  assert.deepEqual(access.listSshSessions({ limit: 2 }).map((row: { id: string }) => row.id), ["s-2", "s-1"]);
  // A limit that is not a positive number falls back to 50; one below 1 is raised to 1.
  assert.equal(access.listSshSessions({ limit: 0 }).length, 3);
  assert.equal(access.listSshSessions({ limit: -5 }).length, 1);
});
