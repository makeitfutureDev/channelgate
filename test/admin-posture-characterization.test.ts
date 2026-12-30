// What the admin dashboard's conversation editor stores for a conversation's posture (mode, Auto,
// Clean, network, skill model swap, the legacy capability presets) and its approved-harness lock,
// recorded on both save routes: a channel (PUT /channels/:channelId/meta) and a direct message
// (PUT /dms/:channelId). RECORDED holds, per case and route, the HTTP status, what the body
// answered, the posture fields stored afterwards and the audit rows.
//
// Every case is one PUT against a fresh conversation. The "page:" cases send what the editor's
// form sent when this was recorded (public/app.js: the mode as `profile` beside every flag); the
// others are what an API caller may send.
//
// Recorded before these keys moved behind the settings layer (src/web/admin-posture-door.ts) and
// recorded again after the move. The channel editor's own saves ("page:" on the channel route)
// and every approved-harness case answer, store and audit exactly as before. What changed, on
// purpose, is that both routes now write the mode through the one mode function every other door
// uses (src/gateway/settings/posture.ts):
//   - flags sent without a mode name ask for the mode they make, so the stored flags are a
//     coherent set and `profile` names that mode (`adminMode: true` alone also turns shell access
//     on; Auto on in Read-only selects Worker), and the audit row names those keys too;
//   - the direct-message route takes the mode by name (`profile`) and the legacy presets as the
//     channel route does, which it ignored before, and stores the label like a channel.
//
// To record again after a deliberate change: RECORD_ADMIN_POSTURE=1 prints the table.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

ensureTestEnv();
const { createChannelsRouter } = await import("../src/web/routes/channels.js");
const { upsertChannelEntry, saveChannelMeta, getChannelMeta, defaultChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { readEvents } = await import("../src/util/logger.js");

type Json = Record<string, unknown>;
type Case = { name: string; stored?: Json; body: Json };

saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });
testLicenseEnv({ tier: "enterprise" });

const app = express();
app.use(express.json());
app.use(createChannelsRouter());
app.use((error: { statusCode?: number; status?: number; message: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.statusCode || error.status || 500).json({ error: error.message }); });
const listener = await new Promise<import("node:http").Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
after(() => { listener.closeAllConnections(); listener.close(); });
const base = `http://127.0.0.1:${(listener.address() as import("node:net").AddressInfo).port}`;

const POSTURE = ["profile", "adminMode", "allowBash", "autoMode", "cleanMode", "allowNetwork", "skillRuntimeSwap", "template", "approvedEngines"] as const;
const posture = (record: Json | null | undefined) => (record ? Object.fromEntries(POSTURE.map((key) => [key, record[key] ?? null])) : null);
const named = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null).replace(/[cd]_adm_po_\d+/g, "<slug>"));

/** The editor's form for a mode, as the page sends it (the hidden flags follow the picked mode). */
const page = (mode: "read" | "worker" | "admin", options: { autoMode?: boolean; cleanMode?: boolean; allowNetwork?: boolean; skillRuntimeSwap?: boolean } = {}): Json => ({
  profile: mode, adminMode: mode === "admin", allowBash: mode !== "read",
  autoMode: options.autoMode ?? false, cleanMode: options.cleanMode ?? false, allowNetwork: options.allowNetwork ?? false, skillRuntimeSwap: options.skillRuntimeSwap ?? false,
});

const CASES: Case[] = [
  // The editor's own saves.
  { name: "page: Worker", body: page("worker") },
  { name: "page: Admin with Auto, Clean, network and skill swap", body: page("admin", { autoMode: true, cleanMode: true, allowNetwork: true, skillRuntimeSwap: true }) },
  { name: "page: Read-only from Worker with Auto turns Auto off", stored: { allowBash: true, autoMode: true, profile: "worker" }, body: { ...page("read"), autoMode: true } },
  { name: "page: Read-only with Auto turned on selects Worker", body: { ...page("read"), autoMode: true } },
  { name: "page: Worker from Admin", stored: { adminMode: true, allowBash: true, profile: "admin" }, body: page("worker", { autoMode: true }) },
  { name: "page: the same form saved again", stored: { allowBash: true, profile: "worker", allowNetwork: true }, body: page("worker", { allowNetwork: true }) },
  { name: "page: a mode asked by name settles a record in Worker by Auto alone", stored: { autoMode: true, profile: "auto" }, body: page("worker", { autoMode: true }) },
  { name: "page: network off", stored: { allowBash: true, profile: "worker", allowNetwork: true }, body: page("worker") },
  // Legacy capability presets.
  { name: "preset auto", body: { profile: "auto" } },
  { name: "preset full", stored: { autoMode: true, cleanMode: true }, body: { profile: "full" } },
  { name: "preset lean", stored: { allowBash: true, autoMode: true, profile: "worker" }, body: { profile: "lean" } },
  { name: "preset auto beside flags it overrides", body: { profile: "auto", autoMode: false, cleanMode: true } },
  { name: "custom keeps the flags as sent", body: { profile: "custom", adminMode: true } },
  { name: "custom with shell access and no Auto", stored: { autoMode: true, allowBash: false }, body: { profile: "custom", allowBash: true, autoMode: false } },
  { name: "an unknown profile is ignored", body: { profile: "bogus", allowNetwork: true } },
  // Flags alone, as an API caller may send them.
  { name: "network on", body: { allowNetwork: true } },
  { name: "admin mode on", body: { adminMode: true } },
  { name: "admin mode off", stored: { adminMode: true, allowBash: true, profile: "admin" }, body: { adminMode: false } },
  { name: "shell access off in Worker", stored: { allowBash: true, profile: "worker" }, body: { allowBash: false } },
  { name: "Auto on", body: { autoMode: true } },
  { name: "Clean on", body: { cleanMode: true } },
  { name: "skill swap on", body: { skillRuntimeSwap: true } },
  { name: "flags that are not booleans are ignored", stored: { allowBash: true, profile: "worker" }, body: { adminMode: "yes", allowNetwork: 1, autoMode: null } },
  { name: "nothing about posture", stored: { allowBash: true, profile: "worker" }, body: { memory: false } },
  // A direct message and its template.
  { name: "custom DM form from a template", stored: { template: "user" }, body: { template: "custom", adminMode: false, allowBash: true, autoMode: false, cleanMode: false, allowNetwork: false } },
  { name: "a template chosen again", stored: { template: "custom", allowBash: true, allowNetwork: true }, body: { template: "user" } },
  { name: "flags beside a template", stored: { template: "user" }, body: { template: "user", allowNetwork: true } },
  // The approved-harness lock.
  { name: "lock: approve the harness in use", body: { approvedEngines: ["claude", "claude"] } },
  { name: "lock: back to every harness", stored: { approvedEngines: ["claude"] }, body: { approvedEngines: null } },
  { name: "lock: the same list again", stored: { approvedEngines: ["claude"] }, body: { approvedEngines: ["claude"] } },
  { name: "lock: a list that leaves out the harness in use", body: { approvedEngines: ["codex"] } },
  { name: "lock: a list and a license it approves", body: { approvedEngines: ["codex"], engine: "codex" } },
  { name: "lock: a text value", body: { approvedEngines: "claude" } },
  { name: "lock: an empty list", body: { approvedEngines: [] } },
  { name: "lock: an unknown entry", body: { approvedEngines: ["unknown"] } },
  { name: "lock: a whole harness", body: { approvedEngines: ["harness:claude"] } },
  { name: "lock and mode in one save", body: { ...page("admin"), approvedEngines: ["claude"] } },
];

let serial = 0;
async function record(item: Case, dm: boolean): Promise<unknown> {
  const id = `${dm ? "D" : "C"}_ADM_PO_${++serial}`;
  const entry = await (upsertChannelEntry as (id: string, entry: Json) => Promise<{ slug: string; name: string }>)(id, { name: id.toLowerCase(), type: dm ? "im" : "channel", isDM: dm });
  await saveChannelMeta(entry.slug, { ...(defaultChannelMeta as unknown as (input: Json) => Json)({ channelId: id, name: entry.name, isDM: dm }), engine: "claude", template: "custom", ...(item.stored || {}) });
  const url = dm ? `/dms/${id}` : `/channels/${id}/meta`;
  const response = await fetch(base + url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(item.body) });
  const body = await response.json() as Json;
  const events = (readEvents as (query: Json) => Json[])({ limit: 200 }).filter((event) => event.channel === id)
    .map((event) => ({ event: event.event, actor: event.actor, source: event.source, keys: event.keys, changes: event.changes }));
  return named({
    status: response.status,
    body: { ...(body.ok === undefined ? {} : { ok: body.ok }), ...(body.error === undefined ? {} : { error: body.error }), ...(body.meta ? { meta: posture(body.meta as Json) } : {}) },
    stored: posture(await getChannelMeta(entry.slug) as Json | null),
    events,
  });
}

if (process.env.RECORD_ADMIN_POSTURE) {
  const table: Record<string, unknown> = {};
  for (const item of CASES) table[item.name] = { channel: await record(item, false), dm: await record(item, true) };
  const line = (value: unknown) => JSON.stringify(value);
  console.log(`RECORDED-BEGIN\n{\n${Object.entries(table).map(([name, at]) => `  ${line(name)}: {\n    channel: ${line((at as { channel: unknown }).channel)},\n    dm: ${line((at as { dm: unknown }).dm)},\n  },`).join("\n")}\n}\nRECORDED-END`);
}

for (const item of CASES) {
  test(`admin posture save: ${item.name}`, { skip: Boolean(process.env.RECORD_ADMIN_POSTURE) }, async () => {
    const expected = (RECORDED as Record<string, { channel: unknown; dm: unknown }>)[item.name];
    assert.ok(expected, "the case has a recorded answer");
    assert.deepEqual(await record(item, false), expected.channel, "PUT /channels/:channelId/meta");
    assert.deepEqual(await record(item, true), expected.dm, "PUT /dms/:channelId");
  });
}

test("every recorded answer belongs to a case", { skip: Boolean(process.env.RECORD_ADMIN_POSTURE) }, () => {
  assert.deepEqual(Object.keys(RECORDED).sort(), CASES.map((item) => item.name).sort());
});

// prettier-ignore
const RECORDED = {
  "page: Worker": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","allowBash"],"changes":{"profile":{"from":"read","to":"worker"},"allowBash":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","allowBash"],"changes":{"profile":{"from":null,"to":"worker"},"allowBash":{"from":false,"to":true}}}]},
  },
  "page: Admin with Auto, Clean, network and skill swap": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"admin","adminMode":true,"allowBash":true,"autoMode":true,"cleanMode":true,"allowNetwork":true,"skillRuntimeSwap":true,"template":"custom","approvedEngines":null}},"stored":{"profile":"admin","adminMode":true,"allowBash":true,"autoMode":true,"cleanMode":true,"allowNetwork":true,"skillRuntimeSwap":true,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","adminMode","autoMode","allowBash","allowNetwork","cleanMode","skillRuntimeSwap"],"changes":{"profile":{"from":"read","to":"admin"},"adminMode":{"from":false,"to":true},"autoMode":{"from":false,"to":true},"allowBash":{"from":false,"to":true},"allowNetwork":{"from":false,"to":true},"cleanMode":{"from":false,"to":true},"skillRuntimeSwap":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"admin","adminMode":true,"allowBash":true,"autoMode":true,"cleanMode":true,"allowNetwork":true,"skillRuntimeSwap":true,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","adminMode","autoMode","allowBash","allowNetwork","cleanMode","skillRuntimeSwap"],"changes":{"profile":{"from":null,"to":"admin"},"adminMode":{"from":false,"to":true},"autoMode":{"from":false,"to":true},"allowBash":{"from":false,"to":true},"allowNetwork":{"from":false,"to":true},"cleanMode":{"from":false,"to":true},"skillRuntimeSwap":{"from":false,"to":true}}}]},
  },
  "page: Read-only from Worker with Auto turns Auto off": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","autoMode","allowBash"],"changes":{"profile":{"from":"worker","to":"read"},"autoMode":{"from":true,"to":false},"allowBash":{"from":true,"to":false}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","autoMode","allowBash"],"changes":{"profile":{"from":"worker","to":"read"},"autoMode":{"from":true,"to":false},"allowBash":{"from":true,"to":false}}}]},
  },
  "page: Read-only with Auto turned on selects Worker": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","autoMode","allowBash"],"changes":{"profile":{"from":"read","to":"worker"},"autoMode":{"from":false,"to":true},"allowBash":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","autoMode","allowBash"],"changes":{"profile":{"from":null,"to":"worker"},"autoMode":{"from":false,"to":true},"allowBash":{"from":false,"to":true}}}]},
  },
  "page: Worker from Admin": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","adminMode","autoMode"],"changes":{"profile":{"from":"admin","to":"worker"},"adminMode":{"from":true,"to":false},"autoMode":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","adminMode","autoMode"],"changes":{"profile":{"from":"admin","to":"worker"},"adminMode":{"from":true,"to":false},"autoMode":{"from":false,"to":true}}}]},
  },
  "page: the same form saved again": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":true,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":true,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":true,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[]},
  },
  "page: a mode asked by name settles a record in Worker by Auto alone": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","allowBash"],"changes":{"profile":{"from":"auto","to":"worker"},"allowBash":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","allowBash"],"changes":{"profile":{"from":"auto","to":"worker"},"allowBash":{"from":false,"to":true}}}]},
  },
  "page: network off": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["allowNetwork"],"changes":{"allowNetwork":{"from":true,"to":false}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["allowNetwork"],"changes":{"allowNetwork":{"from":true,"to":false}}}]},
  },
  "preset auto": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"auto","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"auto","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","autoMode","allowBash"],"changes":{"profile":{"from":"read","to":"auto"},"autoMode":{"from":false,"to":true},"allowBash":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"auto","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","autoMode","allowBash"],"changes":{"profile":{"from":null,"to":"auto"},"autoMode":{"from":false,"to":true},"allowBash":{"from":false,"to":true}}}]},
  },
  "preset full": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"full","adminMode":true,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"full","adminMode":true,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","adminMode","autoMode","allowBash","cleanMode"],"changes":{"profile":{"from":"read","to":"full"},"adminMode":{"from":false,"to":true},"autoMode":{"from":true,"to":false},"allowBash":{"from":false,"to":true},"cleanMode":{"from":true,"to":false}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"full","adminMode":true,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","adminMode","autoMode","allowBash","cleanMode"],"changes":{"profile":{"from":null,"to":"full"},"adminMode":{"from":false,"to":true},"autoMode":{"from":true,"to":false},"allowBash":{"from":false,"to":true},"cleanMode":{"from":true,"to":false}}}]},
  },
  "preset lean": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"lean","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":true,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"lean","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":true,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","autoMode","allowBash","cleanMode"],"changes":{"profile":{"from":"worker","to":"lean"},"autoMode":{"from":true,"to":false},"allowBash":{"from":true,"to":false},"cleanMode":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"lean","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":true,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","autoMode","allowBash","cleanMode"],"changes":{"profile":{"from":"worker","to":"lean"},"autoMode":{"from":true,"to":false},"allowBash":{"from":true,"to":false},"cleanMode":{"from":false,"to":true}}}]},
  },
  "preset auto beside flags it overrides": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"auto","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"auto","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","autoMode","allowBash"],"changes":{"profile":{"from":"read","to":"auto"},"autoMode":{"from":false,"to":true},"allowBash":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"auto","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","autoMode","allowBash"],"changes":{"profile":{"from":null,"to":"auto"},"autoMode":{"from":false,"to":true},"allowBash":{"from":false,"to":true}}}]},
  },
  "custom keeps the flags as sent": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"custom","adminMode":true,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"custom","adminMode":true,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","adminMode","allowBash"],"changes":{"profile":{"from":"read","to":"custom"},"adminMode":{"from":false,"to":true},"allowBash":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"custom","adminMode":true,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","adminMode","allowBash"],"changes":{"profile":{"from":null,"to":"custom"},"adminMode":{"from":false,"to":true},"allowBash":{"from":false,"to":true}}}]},
  },
  "custom with shell access and no Auto": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"custom","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"custom","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","autoMode","allowBash"],"changes":{"profile":{"from":"read","to":"custom"},"autoMode":{"from":true,"to":false},"allowBash":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"custom","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","autoMode","allowBash"],"changes":{"profile":{"from":null,"to":"custom"},"autoMode":{"from":true,"to":false},"allowBash":{"from":false,"to":true}}}]},
  },
  "an unknown profile is ignored": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":true,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":true,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["allowNetwork"],"changes":{"allowNetwork":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":null,"adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":true,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["allowNetwork"],"changes":{"allowNetwork":{"from":false,"to":true}}}]},
  },
  "network on": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":true,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":true,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["allowNetwork"],"changes":{"allowNetwork":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":null,"adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":true,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["allowNetwork"],"changes":{"allowNetwork":{"from":false,"to":true}}}]},
  },
  "admin mode on": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"admin","adminMode":true,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"admin","adminMode":true,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","adminMode","allowBash"],"changes":{"profile":{"from":"read","to":"admin"},"adminMode":{"from":false,"to":true},"allowBash":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"admin","adminMode":true,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","adminMode","allowBash"],"changes":{"profile":{"from":null,"to":"admin"},"adminMode":{"from":false,"to":true},"allowBash":{"from":false,"to":true}}}]},
  },
  "admin mode off": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","adminMode"],"changes":{"profile":{"from":"admin","to":"worker"},"adminMode":{"from":true,"to":false}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","adminMode"],"changes":{"profile":{"from":"admin","to":"worker"},"adminMode":{"from":true,"to":false}}}]},
  },
  "shell access off in Worker": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","allowBash"],"changes":{"profile":{"from":"worker","to":"read"},"allowBash":{"from":true,"to":false}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","allowBash"],"changes":{"profile":{"from":"worker","to":"read"},"allowBash":{"from":true,"to":false}}}]},
  },
  "Auto on": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","autoMode","allowBash"],"changes":{"profile":{"from":"read","to":"worker"},"autoMode":{"from":false,"to":true},"allowBash":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":true,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","autoMode","allowBash"],"changes":{"profile":{"from":null,"to":"worker"},"autoMode":{"from":false,"to":true},"allowBash":{"from":false,"to":true}}}]},
  },
  "Clean on": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":true,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":true,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["cleanMode"],"changes":{"cleanMode":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":null,"adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":true,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["cleanMode"],"changes":{"cleanMode":{"from":false,"to":true}}}]},
  },
  "skill swap on": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":true,"template":"custom","approvedEngines":null}},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":true,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["skillRuntimeSwap"],"changes":{"skillRuntimeSwap":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":null,"adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":true,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["skillRuntimeSwap"],"changes":{"skillRuntimeSwap":{"from":false,"to":true}}}]},
  },
  "flags that are not booleans are ignored": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[]},
  },
  "nothing about posture": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[]},
  },
  "custom DM form from a template": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"user","approvedEngines":null}},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"user","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","allowBash"],"changes":{"profile":{"from":"read","to":"worker"},"allowBash":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"worker","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","allowBash","template"],"changes":{"profile":{"from":null,"to":"worker"},"allowBash":{"from":false,"to":true},"template":{"from":"user","to":"custom"}}}]},
  },
  "a template chosen again": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"read","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":true,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"read","adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":true,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":null,"adminMode":false,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":true,"skillRuntimeSwap":false,"template":"user","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["template"],"changes":{"template":{"from":"custom","to":"user"}}}]},
  },
  "flags beside a template": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":true,"skillRuntimeSwap":false,"template":"user","approvedEngines":null}},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":true,"skillRuntimeSwap":false,"template":"user","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["allowNetwork"],"changes":{"allowNetwork":{"from":false,"to":true}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":null,"adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":true,"skillRuntimeSwap":false,"template":"user","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["allowNetwork"],"changes":{"allowNetwork":{"from":false,"to":true}}}]},
  },
  "lock: approve the harness in use": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":["claude"]}},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":["claude"]},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["approvedEngines"],"changes":{"approvedEngines":{"from":[],"to":["claude"]}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":null,"adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":["claude"]},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["approvedEngines"],"changes":{"approvedEngines":{"from":[],"to":["claude"]}}}]},
  },
  "lock: back to every harness": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null}},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["approvedEngines"],"changes":{"approvedEngines":{"from":["claude"],"to":[]}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":null,"adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["approvedEngines"],"changes":{"approvedEngines":{"from":["claude"],"to":[]}}}]},
  },
  "lock: the same list again": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":["claude"]}},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":["claude"]},"events":[]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":null,"adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":["claude"]},"events":[]},
  },
  "lock: a list that leaves out the harness in use": {
    channel: {"status":403,"body":{"error":"Claude is not approved for this conversation. Approved here: Codex. Pick one of those, or ask an Enterprise administrator to change Approved harnesses in the channel settings."},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[]},
    dm: {"status":403,"body":{"error":"Claude is not approved for this conversation. Approved here: Codex. Pick one of those, or ask an Enterprise administrator to change Approved harnesses in the channel settings."},"stored":{"profile":null,"adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[]},
  },
  "lock: a list and a license it approves": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":["codex"]}},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":["codex"]},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["approvedEngines","engine"],"changes":{"approvedEngines":{"from":[],"to":["codex"]},"engine":{"from":"claude","to":"codex"}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":null,"adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":["codex"]},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["approvedEngines","engine"],"changes":{"approvedEngines":{"from":[],"to":["codex"]},"engine":{"from":"claude","to":"codex"}}}]},
  },
  "lock: a text value": {
    channel: {"status":400,"body":{"error":"Approved harnesses must be null (all) or a nonempty list of harnesses (harness:claude, harness:codex) and licenses (claude, codex, codex-channel, codex-eu, claude-bedrock, qwen, qwen-eu)."},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[]},
    dm: {"status":400,"body":{"error":"Approved harnesses must be null (all) or a nonempty list of harnesses (harness:claude, harness:codex) and licenses (claude, codex, codex-channel, codex-eu, claude-bedrock, qwen, qwen-eu)."},"stored":{"profile":null,"adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[]},
  },
  "lock: an empty list": {
    channel: {"status":400,"body":{"error":"Approved harnesses must be null (all) or a nonempty list of harnesses (harness:claude, harness:codex) and licenses (claude, codex, codex-channel, codex-eu, claude-bedrock, qwen, qwen-eu)."},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[]},
    dm: {"status":400,"body":{"error":"Approved harnesses must be null (all) or a nonempty list of harnesses (harness:claude, harness:codex) and licenses (claude, codex, codex-channel, codex-eu, claude-bedrock, qwen, qwen-eu)."},"stored":{"profile":null,"adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[]},
  },
  "lock: an unknown entry": {
    channel: {"status":400,"body":{"error":"Approved harnesses must be null (all) or a nonempty list of harnesses (harness:claude, harness:codex) and licenses (claude, codex, codex-channel, codex-eu, claude-bedrock, qwen, qwen-eu)."},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[]},
    dm: {"status":400,"body":{"error":"Approved harnesses must be null (all) or a nonempty list of harnesses (harness:claude, harness:codex) and licenses (claude, codex, codex-channel, codex-eu, claude-bedrock, qwen, qwen-eu)."},"stored":{"profile":null,"adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":null},"events":[]},
  },
  "lock: a whole harness": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":["harness:claude"]}},"stored":{"profile":"read","adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":["harness:claude"]},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["approvedEngines"],"changes":{"approvedEngines":{"from":[],"to":["harness:claude"]}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":null,"adminMode":false,"allowBash":false,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":["harness:claude"]},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["approvedEngines"],"changes":{"approvedEngines":{"from":[],"to":["harness:claude"]}}}]},
  },
  "lock and mode in one save": {
    channel: {"status":200,"body":{"ok":true,"meta":{"profile":"admin","adminMode":true,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":["claude"]}},"stored":{"profile":"admin","adminMode":true,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":["claude"]},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","adminMode","allowBash","approvedEngines"],"changes":{"profile":{"from":"read","to":"admin"},"adminMode":{"from":false,"to":true},"allowBash":{"from":false,"to":true},"approvedEngines":{"from":[],"to":["claude"]}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"profile":"admin","adminMode":true,"allowBash":true,"autoMode":false,"cleanMode":false,"allowNetwork":false,"skillRuntimeSwap":false,"template":"custom","approvedEngines":["claude"]},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["profile","adminMode","allowBash","approvedEngines"],"changes":{"profile":{"from":null,"to":"admin"},"adminMode":{"from":false,"to":true},"allowBash":{"from":false,"to":true},"approvedEngines":{"from":[],"to":["claude"]}}}]},
  },
};
