// The VPN path for a conversation of every chat system: a Microsoft Teams channel id
// ("teams:19:…@thread.tacv2"), a Google Chat space ("gchat:spaces/…") and a Slack group name with a
// dot are read and switched through the control and the admin route, while an id that could change
// how argv, a unit file or a path reads it never reaches the helper. The unit file and the helper's
// installed closure are pure renderings checked here; nothing touches systemd or Podman.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { createChannelVpnControl } = await import("../src/gateway/channel-vpn-control.js");
const { createChannelsRouter } = await import("../src/web/routes/channels.js");
const { authMiddleware, noPasswordLockdown, handleLogin } = await import("../src/web/auth.js");
const { saveSettings } = await import("../src/config/settings.js");
const { defaultChannelMeta, saveChannelMeta, upsertChannelEntry } = await import("../src/config/store.js");

const TEAMS = "teams:19:a1B2c3-D4_e5@thread.tacv2";
const GCHAT = "gchat:spaces/AAAA-bb_9Cc";
const SLACK_GROUP = "mpdm-ana--bob-1.archive";
const SECRETS = ["VPN_USERNAME", "VPN_PASSWORD", "MYSQL_USERNAME", "MYSQL_PASSWORD"];
// Every secret the service names is present; the control reads only their names.
const inventoryOfSecrets = (() => SECRETS.map((name) => ({ name }))) as never;

// Each one could change how an argv parser, a systemd unit line or a path reads it.
const HOSTILE = [
  "teams:19:a%n@thread.tacv2", "teams:19:a%%i", "C1 x", "C1\tx", "C1\"x", "C1'x", "C1\\x", "C1\nx", "C1\rx", "C1\0x",
  "-C1", "--channel", "--gateway-source", "C1$HOME", "C1;x", "C1`x", "C1/x", "../C1", ".", "..", "", `gchat:spaces/${"a".repeat(388)}`,
];

function fixture(registered: string[]) {
  const calls: Array<[string, string]> = [];
  const lookups: string[] = [];
  const state: Record<string, string> = {};
  const control = createChannelVpnControl({
    entryFor: async (id: string) => { lookups.push(id); return registered.includes(id) ? { slug: `slug-${registered.indexOf(id)}` } : null; },
    metaFor: async () => ({ allowNetwork: true, vpnService: { version: 1 } }),
    inventory: inventoryOfSecrets,
    audit: async () => {},
    execute: async (action: string, id: string) => {
      calls.push([action, id]);
      if (action === "enable") state[id] = "starting";
      if (action === "disable") state[id] = "off";
      return { code: 0, stdout: JSON.stringify({ control: { available: true, installed: true, enabled: (state[id] || "off") !== "off", state: state[id] || "off" } }) };
    },
  });
  return { control, calls, lookups };
}
const allowed = { actor: "U_MANAGER", source: "test", authorize: async () => true };

test("a Teams channel, a Google Chat space and a dotted Slack group read and switch their VPN through the control", async () => {
  const f = fixture([TEAMS, GCHAT, SLACK_GROUP]);
  for (const id of [TEAMS, GCHAT, SLACK_GROUP]) {
    assert.equal((await f.control.getStatus(id)).state, "off", id);
    assert.equal((await f.control.setEnabled(id, true, allowed)).state, "starting", id);
    assert.equal((await f.control.setEnabled(id, false, allowed)).state, "off", id);
  }
  // The exact stored id is what the helper is handed, and nothing else.
  assert.deepEqual(f.calls.filter(([action]) => action !== "status"), [
    ["enable", TEAMS], ["disable", TEAMS], ["enable", GCHAT], ["disable", GCHAT], ["enable", SLACK_GROUP], ["disable", SLACK_GROUP],
  ]);
});

test("an unknown id of a good shape is 404 and never reaches the helper", async () => {
  const f = fixture([TEAMS]);
  await assert.rejects(f.control.getStatus("teams:19:other@thread.tacv2"), { statusCode: 404 });
  await assert.rejects(f.control.setEnabled("gchat:spaces/OTHER", true, allowed), { statusCode: 404 });
  assert.deepEqual(f.calls, []);
});

test("a hostile id is 400 before any lookup, lock or helper call, even when a record would match it", async () => {
  const f = fixture(HOSTILE);
  for (const id of [...HOSTILE, undefined, null, 42, ["C1"]]) {
    await assert.rejects(f.control.getStatus(id as string), { statusCode: 400 }, JSON.stringify(id));
    await assert.rejects(f.control.setEnabled(id as string, false, allowed), { statusCode: 400 }, JSON.stringify(id));
  }
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.calls, []);
});

test("an unconfigured Teams channel answers without the helper", async () => {
  const control = createChannelVpnControl({
    entryFor: async () => ({ slug: "teams-unconfigured" }), metaFor: async () => ({ allowNetwork: false }),
    inventory: () => [], audit: async () => {}, execute: async () => { throw new Error("helper must not run"); },
  });
  assert.equal((await control.getStatus(TEAMS)).state, "unconfigured");
});

// ── The admin route, over the real store and the real control (its helper replaced) ──────────────
saveSettings({ adminPassword: "vpn-ids-test-password" });
for (const [id, platform] of [[TEAMS, "msteams"], [GCHAT, "googlechat"]] as const) {
  const entry = await upsertChannelEntry(id, { name: platform, type: "channel", isDM: false, platform });
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId: id, name: platform, type: "channel", isDM: false, platform }), allowNetwork: true, vpnService: { version: 1 } });
}
const routeCalls: Array<[string, string]> = [];
const routeState: Record<string, string> = {};
const routeControl = createChannelVpnControl({
  inventory: inventoryOfSecrets,
  audit: async () => {},
  execute: async (action: string, id: string) => {
    routeCalls.push([action, id]);
    if (action === "enable") routeState[id] = "starting";
    if (action === "disable") routeState[id] = "off";
    return { code: 0, stdout: JSON.stringify({ control: { available: true, installed: true, enabled: (routeState[id] || "off") !== "off", state: routeState[id] || "off" } }) };
  },
});
const app = express();
app.use(express.json());
app.post("/api/login", handleLogin);
app.use(noPasswordLockdown, authMiddleware);
app.use("/api", createChannelsRouter({ getVpnStatus: routeControl.getStatus, setVpnEnabled: routeControl.setEnabled }));
const server = await new Promise<import("node:http").Server>((resolve) => { const instance = app.listen(0, "127.0.0.1", () => resolve(instance)); });
const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
after(() => { server.closeAllConnections(); server.close(); });

async function login(): Promise<string> {
  const response = await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "vpn-ids-test-password" }) });
  assert.equal(response.status, 200);
  return String(response.headers.get("set-cookie")).split(";")[0];
}
const vpn = (cookie: string, id: string, body?: unknown) => fetch(`${base}/api/channels/${encodeURIComponent(id)}/vpn`, {
  method: body === undefined ? "GET" : "PUT",
  headers: { cookie, "content-type": "application/json", "x-cg-request": "1" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

test("the admin route reads and switches a Teams channel's and a Google Chat space's VPN", async () => {
  const cookie = await login();
  for (const id of [TEAMS, GCHAT]) {
    const read = await vpn(cookie, id);
    assert.equal(read.status, 200, id);
    assert.equal((await read.json()).state, "off");
    const on = await vpn(cookie, id, { enabled: true });
    assert.equal(on.status, 200, id);
    assert.equal((await on.json()).state, "starting");
    assert.equal((await vpn(cookie, id, { enabled: false })).status, 200, id);
  }
  assert.deepEqual(routeCalls.filter(([action]) => action !== "status"), [["enable", TEAMS], ["disable", TEAMS], ["enable", GCHAT], ["disable", GCHAT]]);
});

test("the admin route keeps 400 for a malformed id and 404 for an unknown one", async () => {
  const cookie = await login();
  routeCalls.length = 0;
  assert.equal((await vpn(cookie, "teams:19:a%n@thread.tacv2")).status, 400);
  assert.equal((await vpn(cookie, "C1 x")).status, 400);
  assert.equal((await vpn(cookie, "teams:19:unknown@thread.tacv2")).status, 404);
  assert.equal((await vpn(cookie, "teams:19:unknown@thread.tacv2", { enabled: true })).status, 404);
  assert.deepEqual(routeCalls, []);
});

// ── What the helper writes and carries ─────────────────────────────────────────────────────────
const { isVpnConversationId, systemdWord, vpnUnitFile, VPN_HELPER_CLOSURE } = await import("../src/gateway/vpn-service.js");

// systemd's own reading of one ExecStart line: double-quoted words, "\" escapes, "%%" → "%",
// "$$" → "$"; a lone "%" or "$" would be a specifier or a substitution, which the test refuses.
function systemdArgv(line: string): string[] {
  const words: string[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === " ") { i++; continue; }
    assert.equal(line[i], "\"", "every word is quoted");
    let word = "";
    for (i++; line[i] !== "\""; i++) {
      assert.ok(i < line.length, "closed quote");
      if (line[i] === "\\") word += line[++i];
      else if (line[i] === "%" || line[i] === "$") { assert.equal(line[i + 1], line[i], `unescaped ${line[i]}`); word += line[i++]; }
      else word += line[i];
    }
    i++;
    words.push(word);
  }
  return words;
}
const unitArgs = { execPath: "/usr/bin/node", operator: "/home/op/.channelgate/services/vpn/abc/operator/def/scripts/channel-vpn.mjs", source: "/home/op/Code/channelgate", dir: "/home/op/.channelgate/services/vpn/abc", root: "/home/op/.channelgate" };

test("the unit file carries a Teams or Google Chat conversation as one exact quoted argument", () => {
  for (const id of [TEAMS, GCHAT, SLACK_GROUP]) {
    const unit = vpnUnitFile({ ...unitArgs, channelId: id });
    const exec = /^ExecStart=(.*)$/m.exec(unit)?.[1] ?? "";
    assert.deepEqual(systemdArgv(exec), [unitArgs.execPath, unitArgs.operator, "supervise", "--channel", id, "--gateway-source", unitArgs.source]);
  }
});

test("no hostile id is ever written into a unit file", () => {
  for (const id of HOSTILE) assert.throws(() => vpnUnitFile({ ...unitArgs, channelId: id }), /Invalid service argument/, JSON.stringify(id));
});

test("systemd words double % and $ and refuse line breaks and NUL", () => {
  assert.deepEqual(systemdArgv(systemdWord("a%b$c\"d\\e")), ["a%b$c\"d\\e"]);
  assert.equal(systemdWord("$HOME"), "\"$$HOME\"");
  for (const value of ["a\nb", "a\rb", "a\0b"]) assert.throws(() => systemdWord(value), /Invalid service argument/);
});

test("a unit installed before 0.7.3 renders byte for byte the same, so it is not restarted for this change", () => {
  // The rendering installUnit wrote before (scripts/channel-vpn.mjs), for the ids it accepted.
  const oldWord = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
  const oldUnit = ({ execPath, operator, channelId, source, dir, root }: typeof unitArgs & { channelId: string }) => {
    const command = (name: string) => [execPath, operator, name, "--channel", channelId, "--gateway-source", source].map(oldWord).join(" ");
    return `[Unit]\nDescription=ChannelGate isolated VPN and database extractor\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nUMask=0077\nWorkingDirectory=${dir.replace(/%/g, "%%")}\nEnvironment=${oldWord(`CHANNELGATE_DIR=${root}`)}\nExecStart=${command("supervise")}\nKillMode=mixed\nTimeoutStopSec=180\nRestart=no\n\n[Install]\nWantedBy=default.target\n`;
  };
  for (const id of ["C0123ABC", "G01_X-Y", "teams:19:abc", "X:Upper", "D:1"]) {
    assert.equal(isVpnConversationId(id), true, id);
    assert.equal(vpnUnitFile({ ...unitArgs, channelId: id }), oldUnit({ ...unitArgs, channelId: id }), id);
  }
});

test("conversation ids of every chat system pass the shape; hostile ones do not", () => {
  for (const id of [TEAMS, GCHAT, SLACK_GROUP, "C0123", "teams:a:1Xy-Z_9", `gchat:spaces/${"a".repeat(387)}`]) assert.equal(isVpnConversationId(id), true, id);
  for (const id of [...HOSTILE, undefined, null, 1]) assert.equal(isVpnConversationId(id), false, JSON.stringify(id));
});

test("the helper's installed bundle holds every module its static imports reach", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const seen = new Set<string>();
  const walk = async (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = await readFile(path.join(root, file), "utf8");
    for (const [, spec] of text.matchAll(/^\s*import\s[^"']*?from\s+["'](\.{1,2}\/[^"']+)["']/gm)) {
      await walk(path.relative(root, path.resolve(root, path.dirname(file), spec)));
    }
  };
  await walk("scripts/channel-vpn.mjs");
  assert.deepEqual([...seen].sort(), [...VPN_HELPER_CLOSURE].sort());
});
