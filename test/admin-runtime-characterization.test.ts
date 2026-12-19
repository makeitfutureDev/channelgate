// What the admin dashboard's conversation editor stores for the four runtime keys of its save
// (`engine`, `licensePool`, `model`, `effort`), recorded before those keys moved behind the
// settings layer (src/web/admin-runtime-door.ts) and unchanged by the move. One rule changed
// afterwards, deliberately (owner decision 11): an effort is checked against the chosen model,
// so the effort cases below were recorded again and nothing else moved. In 0.7.3 an explicit
// null on `engine`, `model` or `effort` became a clear (as "" and `licensePool: null` already
// were) and a model, effort or license that is not text a refusal: those cases were replaced.
//
// Every case is one PUT against a fresh conversation, on both save routes: a channel
// (PUT /channels/:channelId/meta) and a direct message (PUT /dms/:channelId). RECORDED holds, per
// case and route, the HTTP status, what the body answered, the four stored fields afterwards and
// the audit rows. The two routes differ where the record says so: the direct-message route checks
// the license pool and the model BEFORE the approved-harness lock (a request wrong in both ways
// names a different one), answers `{ ok: true }` without the record, and re-provisions the folder
// itself, so a folder that cannot be written is a 500 there and a 503 "saved" on a channel.
//
// To record again after a deliberate change: RECORD_ADMIN_RUNTIME=1 prints the table.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

ensureTestEnv();
// The settings doors refresh a model list before offering it: keep this machine's own CLIs out of it.
await import("./fixtures/shipped-model-lists.ts");
const { createChannelsRouter } = await import("../src/web/routes/channels.js");
const { upsertChannelEntry, saveChannelMeta, getChannelMeta, defaultChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { readEvents } = await import("../src/util/logger.js");
const { createLicense } = await import("../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");
const { workspaceFolder } = await import("../src/config/paths.js");

type Json = Record<string, unknown>;
type Fixture = { id: string; slug: string; url: string };
type Case = { name: string; stored?: Json; body: Json; noRecord?: boolean; before?: (fixture: Fixture) => void; codexOff?: boolean };

saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });
testLicenseEnv({ tier: "enterprise" });
// A second Codex sign-in (signed in, so it can be selected), one that never signed in, and a
// custom server whose only model is its own.
const license = (input: Json): { id: string } => (createLicense as unknown as (input: Json) => { id: string })(input);
const work = license({ kind: "codex-login", label: "Work ChatGPT", type: "business" });
const idle = license({ kind: "codex-login", label: "Idle seat", type: "subscription" });
const server = license({ kind: "claude-api", label: "Team server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: "test-admin-runtime-key-0001", authScheme: "bearer", models: ["team-large"] });
const jwt = `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "business", chatgpt_account_id: "adm-rt" } })).toString("base64url")}.fixture`;
const home = (licenseLoginHome as (id: string) => string)(work.id);
mkdirSync(home, { recursive: true, mode: 0o700 });
writeFileSync(path.join(home, "auth.json"), JSON.stringify({ tokens: { access_token: jwt, refresh_token: "fixture-refresh", account_id: "adm-rt" } }), { mode: 0o600 });

const app = express();
app.use(express.json());
app.use(createChannelsRouter());
app.use((error: { statusCode?: number; status?: number; message: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.statusCode || error.status || 500).json({ error: error.message }); });
const listener = await new Promise<import("node:http").Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
after(() => { listener.closeAllConnections(); listener.close(); });
const base = `http://127.0.0.1:${(listener.address() as import("node:net").AddressInfo).port}`;

// Ids and the scratch folder differ per run: they are recorded by name.
const named = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null)
  .replaceAll(work.id, "<work>").replaceAll(idle.id, "<idle>").replaceAll(server.id, "<server>")
  .replaceAll(String(process.env.CG_WORKSPACE_DIR), "<workspace>").replaceAll(String(process.env.CHANNELGATE_DIR), "<root>").replace(/[cd]_adm_rt_\d+/g, "<slug>"));
const real = (value: Json): Json => JSON.parse(JSON.stringify(value).replaceAll("<work>", work.id).replaceAll("<idle>", idle.id).replaceAll("<server>", server.id));
const four = (record: Json | null | undefined) => (record ? { engine: record.engine, licensePool: record.licensePool, model: record.model, effort: record.effort } : null);
// A conversation folder that is a file: nothing can be provisioned into it.
const folderIsAFile = ({ slug }: Fixture) => {
  const dir = (workspaceFolder as (slug: string) => string)(slug);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.dirname(dir), { recursive: true });
  writeFileSync(dir, "not a folder");
};

const CASES: Case[] = [
  { name: "all four keys", body: { engine: "codex", licensePool: "", model: "gpt-6.1-terra", effort: "high" } },
  { name: "values are trimmed", body: { engine: "codex", model: " gpt-6.1-terra ", effort: " high " } },
  { name: "a conversation with no record yet", noRecord: true, body: { engine: "codex", model: "gpt-6.1-terra" } },
  // An explicit null clears like "", and any other value that is not text is refused (both were
  // ignored with a 200 before 0.7.3; test/admin-runtime-null.test.ts).
  { name: "a model that is not text is refused", stored: { engine: "codex", model: "gpt-6.1-terra" }, body: { model: 5 } },
  { name: "an effort of null clears it", stored: { engine: "codex", model: "gpt-6.1-terra", effort: "high" }, body: { effort: null } },
  // A model beside the license it was picked for.
  { name: "a stored model the new license cannot serve is dropped (model not sent)", stored: { engine: "claude", model: "claude-opus-5-5", effort: "xhigh" }, body: { engine: "codex" } },
  { name: "a stored model the new license cannot serve is dropped (sent unchanged)", stored: { engine: "claude", model: "claude-opus-5-5" }, body: { engine: "codex", model: "claude-opus-5-5" } },
  { name: "a new model the new license cannot serve is refused", stored: { engine: "claude", model: "claude-opus-5-5" }, body: { engine: "codex", model: "claude-sonnet-5-5" } },
  { name: "a new model the stored license cannot serve is refused", stored: { engine: "claude" }, body: { model: "gpt-6.1-terra" } },
  { name: "a stored model its license cannot serve stays on an unrelated save", stored: { engine: "claude", model: "gpt-6.1-terra" }, body: { effort: "high" } },
  { name: "a stored model its license cannot serve stays when sent back unchanged", stored: { engine: "claude", model: "gpt-6.1-terra" }, body: { engine: "claude", model: "gpt-6.1-terra", effort: "low" } },
  { name: "a model only another license lists is refused on a license that does not serve it", body: { engine: "claude", model: "team-large" } },
  { name: "a model only another license lists is refused on the gateway default", body: { model: "team-large" } },
  { name: "a model a license lists is accepted on that license", body: { engine: "<server>", model: "team-large" } },
  { name: "a model of no known shape", body: { engine: "claude", model: "not a model" } },
  { name: "the word default is not a model", body: { engine: "codex", model: "default" } },
  // Effort: one of the fixed list, and one the chosen model takes (owner decision 11; before it
  // the first two were stored, and ignored when the conversation ran).
  { name: "an effort the chosen model does not support", body: { engine: "codex", model: "gpt-6.2-sol", effort: "none" } },
  { name: "an effort the harness does not list, with no model chosen", body: { engine: "claude", effort: "ultra" } },
  { name: "an effort the chosen model takes", body: { engine: "codex", model: "gpt-6-luna", effort: "none" } },
  { name: "an effort of the harness's list, with no model chosen", body: { engine: "codex", effort: "none" } },
  { name: "a new model beside a stored effort it does not support", stored: { engine: "codex", model: "gpt-6-luna", effort: "none" }, body: { model: "gpt-6.2-sol" } },
  { name: "a new model with the effort cleared", stored: { engine: "codex", model: "gpt-6-luna", effort: "none" }, body: { model: "gpt-6.2-sol", effort: "" } },
  { name: "a stored effort its model does not support stays when sent back unchanged", stored: { engine: "codex", model: "gpt-6.2-sol", effort: "none" }, body: { engine: "codex", model: "gpt-6.2-sol", effort: "none", licensePool: "" } },
  { name: "a stored effort its model does not support stays on an unrelated save", stored: { engine: "codex", model: "gpt-6.2-sol", effort: "none" }, body: { licensePool: ["<work>"] } },
  { name: "an effort outside the fixed list", body: { engine: "claude", effort: "extreme" } },
  { name: "an effort in another case", body: { engine: "claude", effort: "High" } },
  // The license and the licenses to move to.
  { name: "a license with licenses to move to", body: { engine: "<work>", licensePool: ["codex", "<work>"] } },
  { name: "any license beside a license that is not the harness's own", body: { engine: "<work>", licensePool: "any" } },
  { name: "licenses to move to that are not usable here are stored", body: { engine: "codex", licensePool: ["<idle>"] } },
  { name: "licenses to move to alone keep the stored license", stored: { engine: "codex" }, body: { licensePool: ["<work>"] } },
  { name: "a new license without a pool drops the old pool", stored: { engine: "codex", licensePool: ["<work>"] }, body: { engine: "claude" } },
  { name: "the same license without a pool keeps the pool", stored: { engine: "codex", licensePool: ["<work>"] }, body: { engine: "codex", model: "gpt-6.1-terra" } },
  { name: "an empty pool clears it", stored: { engine: "codex", licensePool: ["<work>"] }, body: { licensePool: null } },
  { name: "no license: the conversation follows the level above", stored: { engine: "codex", licensePool: "any", model: "gpt-6.1-terra", effort: "high" }, body: { engine: "" } },
  { name: "a pool of another harness", body: { engine: "claude", licensePool: ["codex"] } },
  { name: "a pool naming no license", body: { engine: "codex", licensePool: ["nope"] } },
  { name: "a pool that is a license id as text", body: { engine: "codex", licensePool: "codex" } },
  { name: "a pool that lists the word any", body: { engine: "codex", licensePool: ["any"] } },
  { name: "a pool that is a number", body: { engine: "codex", licensePool: 5 } },
  { name: "a pool without a license", body: { engine: "", licensePool: ["codex"] } },
  { name: "a license that never signed in", body: { engine: "<idle>" } },
  { name: "a license nobody has", body: { engine: "nope" } },
  { name: "a license that is not text", body: { engine: 5 } },
  { name: "a license of null clears it, as an empty one does", stored: { engine: "codex", licensePool: "any", model: "gpt-6.1-terra", effort: "high" }, body: { engine: null } },
  // The approved-harness lock, checked against the record this save writes.
  { name: "a license the lock leaves out", stored: { approvedEngines: ["claude"] }, body: { engine: "codex" } },
  { name: "the lock and the license changed in one save", stored: { approvedEngines: ["claude"], engine: "claude" }, body: { approvedEngines: ["codex"], engine: "codex" } },
  { name: "locked out and a model it cannot serve", stored: { approvedEngines: ["claude"], engine: "claude" }, body: { engine: "codex", model: "claude-sonnet-5-5" } },
  { name: "locked out and a pool naming no license", stored: { approvedEngines: ["claude"], engine: "claude" }, body: { engine: "codex", licensePool: ["nope"] } },
  { name: "following a default the new lock leaves out, with a pool", stored: { engine: "codex" }, body: { approvedEngines: ["codex"], engine: "", licensePool: ["codex"] } },
  { name: "a new lock that leaves the default out, with a pool and no license sent", body: { approvedEngines: ["codex"], licensePool: ["nope"] } },
  // The folder work after the write.
  { name: "the conversation's folder cannot be written", body: { engine: "codex", model: "gpt-6.1-terra" }, before: folderIsAFile },
  // A license switched off in Settings.
  { name: "a license that is switched off", codexOff: true, body: { engine: "codex" } },
  { name: "a stored license that is switched off, sent back with a new model", codexOff: true, stored: { engine: "codex", model: "gpt-6.1-terra" }, body: { engine: "codex", model: "gpt-6-luna", effort: "low" } },
  { name: "a stored license that is switched off, model alone", codexOff: true, stored: { engine: "codex", model: "gpt-6.1-terra" }, body: { model: "gpt-6-luna" } },
];

let serial = 0;
async function record(item: Case, dm: boolean, cookie = ""): Promise<unknown> {
  saveSettings({ engineEnabled: { claude: true, codex: !item.codexOff, [work.id]: true, [idle.id]: true, [server.id]: true } });
  const id = `${dm ? "D" : "C"}_ADM_RT_${++serial}`;
  const entry = await (upsertChannelEntry as (id: string, entry: Json) => Promise<{ slug: string; name: string }>)(id, { name: id.toLowerCase(), type: dm ? "im" : "channel", isDM: dm });
  if (!item.noRecord) await saveChannelMeta(entry.slug, { ...(defaultChannelMeta as unknown as (input: Json) => Json)({ channelId: id, name: entry.name, isDM: dm }), template: "custom", ...real(item.stored || {}) });
  const fixture = { id, slug: entry.slug, url: dm ? `/dms/${id}` : `/channels/${id}/meta` };
  item.before?.(fixture);
  const response = await fetch(base + fixture.url, { method: "PUT", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(real(item.body)) });
  const body = await response.json() as Json;
  const events = (readEvents as (query: Json) => Json[])({ limit: 200 }).filter((event) => event.channel === id)
    .map((event) => ({ event: event.event, actor: event.actor, source: event.source, keys: event.keys, changes: event.changes }));
  return named({
    status: response.status,
    body: { ...(body.ok === undefined ? {} : { ok: body.ok }), ...(body.error === undefined ? {} : { error: body.error }), ...(body.code === undefined ? {} : { code: body.code }),
      ...(body.saved === undefined ? {} : { saved: body.saved }), ...(body.meta ? { meta: four(body.meta as Json) } : {}) },
    stored: four(await getChannelMeta(entry.slug) as Json | null),
    events,
  });
}

if (process.env.RECORD_ADMIN_RUNTIME) {
  const table: Record<string, unknown> = {};
  for (const item of CASES) table[item.name] = { channel: await record(item, false), dm: await record(item, true) };
  const line = (value: unknown) => JSON.stringify(value);
  console.log(`RECORDED-BEGIN\n{\n${Object.entries(table).map(([name, at]) => `  ${line(name)}: {\n    channel: ${line((at as { channel: unknown }).channel)},\n    dm: ${line((at as { dm: unknown }).dm)},\n  },`).join("\n")}\n}\nRECORDED-END`);
}

for (const item of CASES) {
  test(`admin save: ${item.name}`, { skip: Boolean(process.env.RECORD_ADMIN_RUNTIME) }, async () => {
    const expected = (RECORDED as Record<string, { channel: unknown; dm: unknown }>)[item.name];
    assert.ok(expected, "the case has a recorded answer");
    assert.deepEqual(await record(item, false), expected.channel, "PUT /channels/:channelId/meta");
    assert.deepEqual(await record(item, true), expected.dm, "PUT /dms/:channelId");
  });
}

// The cases above come without a session cookie (the router is mounted bare), so their rows carry
// the console's own name. A signed-in admin session names its account on the same row.
test("a save by a signed-in admin names that admin account on its audit row, on both routes", { skip: Boolean(process.env.RECORD_ADMIN_RUNTIME) }, async () => {
  const { setUser } = await import("../src/config/store.js");
  const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
  const { createAdminSession } = await import("../src/web/auth.js");
  await (setUser as (id: string, patch: Json) => Promise<unknown>)("U_ADM_RT_SIGNED", { name: "Fixture administrator", isAdmin: true });
  const account = (ensureUserAdminAccount as (id: string) => { id: string })("U_ADM_RT_SIGNED");
  let cookie = "";
  (createAdminSession as (req: unknown, res: unknown, account: unknown) => void)({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, account);
  assert.match(cookie, /^cg_session=/);
  const item: Case = { name: "signed in", body: { engine: "codex", model: "gpt-6.1-terra", effort: "high" } };
  for (const dm of [false, true]) {
    const saved = await record(item, dm, cookie) as { status: number; events: Json[] };
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.events.map((event) => [event.event, event.actor, event.source]), [["channel_meta_changed", `admin:${account.id}`, "admin-ui"]], dm ? "PUT /dms/:channelId" : "PUT /channels/:channelId/meta");
    // Without the cookie: the console's own name, as recorded.
    assert.deepEqual((await record(item, dm) as { events: Json[] }).events.map((event) => [event.actor, event.source]), [["admin-ui", "admin-ui"]]);
  }
});

test("every recorded answer belongs to a case", { skip: Boolean(process.env.RECORD_ADMIN_RUNTIME) }, () => {
  assert.deepEqual(Object.keys(RECORDED).sort(), CASES.map((item) => item.name).sort());
});

// prettier-ignore
const RECORDED = {
  "all four keys": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":"","model":"gpt-6.1-terra","effort":"high"}},"stored":{"engine":"codex","licensePool":"","model":"gpt-6.1-terra","effort":"high"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","model","effort"],"changes":{"engine":{"from":"","to":"codex"},"model":{"from":"","to":"gpt-6.1-terra"},"effort":{"from":"","to":"high"}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":"","model":"gpt-6.1-terra","effort":"high"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","model","effort"],"changes":{"engine":{"from":"","to":"codex"},"model":{"from":"","to":"gpt-6.1-terra"},"effort":{"from":"","to":"high"}}}]},
  },
  "values are trimmed": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":"","model":"gpt-6.1-terra","effort":"high"}},"stored":{"engine":"codex","licensePool":"","model":"gpt-6.1-terra","effort":"high"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","model","effort"],"changes":{"engine":{"from":"","to":"codex"},"model":{"from":"","to":"gpt-6.1-terra"},"effort":{"from":"","to":"high"}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":"","model":"gpt-6.1-terra","effort":"high"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","model","effort"],"changes":{"engine":{"from":"","to":"codex"},"model":{"from":"","to":"gpt-6.1-terra"},"effort":{"from":"","to":"high"}}}]},
  },
  "a conversation with no record yet": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":"","model":"gpt-6.1-terra","effort":""}},"stored":{"engine":"codex","licensePool":"","model":"gpt-6.1-terra","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","model"],"changes":{"engine":{"from":"","to":"codex"},"model":{"from":"","to":"gpt-6.1-terra"}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":"","model":"gpt-6.1-terra","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","model"],"changes":{"engine":{"from":"","to":"codex"},"model":{"from":"","to":"gpt-6.1-terra"}}}]},
  },
  "a model that is not text is refused": {
    channel: {"status":400,"body":{"error":"That value is not text."},"stored":{"engine":"codex","licensePool":"","model":"gpt-6.1-terra","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"That value is not text."},"stored":{"engine":"codex","licensePool":"","model":"gpt-6.1-terra","effort":""},"events":[]},
  },
  "an effort of null clears it": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":"","model":"gpt-6.1-terra","effort":""}},"stored":{"engine":"codex","licensePool":"","model":"gpt-6.1-terra","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["effort"],"changes":{"effort":{"from":"high","to":""}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":"","model":"gpt-6.1-terra","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["effort"],"changes":{"effort":{"from":"high","to":""}}}]},
  },
  "a stored model the new license cannot serve is dropped (model not sent)": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":"","model":"","effort":"xhigh"}},"stored":{"engine":"codex","licensePool":"","model":"","effort":"xhigh"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","model"],"changes":{"engine":{"from":"claude","to":"codex"},"model":{"from":"claude-opus-5-5","to":""}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":"","model":"","effort":"xhigh"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","model"],"changes":{"engine":{"from":"claude","to":"codex"},"model":{"from":"claude-opus-5-5","to":""}}}]},
  },
  "a stored model the new license cannot serve is dropped (sent unchanged)": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":"","model":"","effort":""}},"stored":{"engine":"codex","licensePool":"","model":"","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","model"],"changes":{"engine":{"from":"claude","to":"codex"},"model":{"from":"claude-opus-5-5","to":""}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":"","model":"","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","model"],"changes":{"engine":{"from":"claude","to":"codex"},"model":{"from":"claude-opus-5-5","to":""}}}]},
  },
  "a new model the new license cannot serve is refused": {
    channel: {"status":400,"body":{"error":"model \"claude-sonnet-5-5\" is not a Codex model"},"stored":{"engine":"claude","licensePool":"","model":"claude-opus-5-5","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"model \"claude-sonnet-5-5\" is not a Codex model"},"stored":{"engine":"claude","licensePool":"","model":"claude-opus-5-5","effort":""},"events":[]},
  },
  "a new model the stored license cannot serve is refused": {
    channel: {"status":400,"body":{"error":"model \"gpt-6.1-terra\" is not a Claude model"},"stored":{"engine":"claude","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"model \"gpt-6.1-terra\" is not a Claude model"},"stored":{"engine":"claude","licensePool":"","model":"","effort":""},"events":[]},
  },
  "a stored model its license cannot serve stays on an unrelated save": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"claude","licensePool":"","model":"gpt-6.1-terra","effort":"high"}},"stored":{"engine":"claude","licensePool":"","model":"gpt-6.1-terra","effort":"high"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["effort"],"changes":{"effort":{"from":"","to":"high"}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"claude","licensePool":"","model":"gpt-6.1-terra","effort":"high"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["effort"],"changes":{"effort":{"from":"","to":"high"}}}]},
  },
  "a stored model its license cannot serve stays when sent back unchanged": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"claude","licensePool":"","model":"gpt-6.1-terra","effort":"low"}},"stored":{"engine":"claude","licensePool":"","model":"gpt-6.1-terra","effort":"low"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["effort"],"changes":{"effort":{"from":"","to":"low"}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"claude","licensePool":"","model":"gpt-6.1-terra","effort":"low"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["effort"],"changes":{"effort":{"from":"","to":"low"}}}]},
  },
  "a model only another license lists is refused on a license that does not serve it": {
    channel: {"status":400,"body":{"error":"model \"team-large\" is not a Claude model"},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"model \"team-large\" is not a Claude model"},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "a model only another license lists is refused on the gateway default": {
    channel: {"status":400,"body":{"error":"model \"team-large\" is not a Claude model"},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"model \"team-large\" is not a Claude model"},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "a model a license lists is accepted on that license": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"<server>","licensePool":"","model":"team-large","effort":""}},"stored":{"engine":"<server>","licensePool":"","model":"team-large","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","model"],"changes":{"engine":{"from":"","to":"<server>"},"model":{"from":"","to":"team-large"}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"<server>","licensePool":"","model":"team-large","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","model"],"changes":{"engine":{"from":"","to":"<server>"},"model":{"from":"","to":"team-large"}}}]},
  },
  "a model of no known shape": {
    channel: {"status":400,"body":{"error":"unrecognized model \"not a model\""},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"unrecognized model \"not a model\""},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "the word default is not a model": {
    channel: {"status":400,"body":{"error":"unrecognized model \"default\""},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"unrecognized model \"default\""},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "an effort the chosen model does not support": {
    channel: {"status":400,"body":{"error":"effort \"none\" is not supported by the selected Codex model"},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"effort \"none\" is not supported by the selected Codex model"},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "an effort the harness does not list, with no model chosen": {
    channel: {"status":400,"body":{"error":"effort \"ultra\" is not supported by the selected Claude model"},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"effort \"ultra\" is not supported by the selected Claude model"},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "an effort the chosen model takes": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":"","model":"gpt-6-luna","effort":"none"}},"stored":{"engine":"codex","licensePool":"","model":"gpt-6-luna","effort":"none"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","model","effort"],"changes":{"engine":{"from":"","to":"codex"},"model":{"from":"","to":"gpt-6-luna"},"effort":{"from":"","to":"none"}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":"","model":"gpt-6-luna","effort":"none"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","model","effort"],"changes":{"engine":{"from":"","to":"codex"},"model":{"from":"","to":"gpt-6-luna"},"effort":{"from":"","to":"none"}}}]},
  },
  "an effort of the harness's list, with no model chosen": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":"","model":"","effort":"none"}},"stored":{"engine":"codex","licensePool":"","model":"","effort":"none"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","effort"],"changes":{"engine":{"from":"","to":"codex"},"effort":{"from":"","to":"none"}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":"","model":"","effort":"none"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","effort"],"changes":{"engine":{"from":"","to":"codex"},"effort":{"from":"","to":"none"}}}]},
  },
  "a new model beside a stored effort it does not support": {
    channel: {"status":400,"body":{"error":"effort \"none\" is not supported by the selected Codex model"},"stored":{"engine":"codex","licensePool":"","model":"gpt-6-luna","effort":"none"},"events":[]},
    dm: {"status":400,"body":{"error":"effort \"none\" is not supported by the selected Codex model"},"stored":{"engine":"codex","licensePool":"","model":"gpt-6-luna","effort":"none"},"events":[]},
  },
  "a new model with the effort cleared": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":"","model":"gpt-6.2-sol","effort":""}},"stored":{"engine":"codex","licensePool":"","model":"gpt-6.2-sol","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["model","effort"],"changes":{"model":{"from":"gpt-6-luna","to":"gpt-6.2-sol"},"effort":{"from":"none","to":""}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":"","model":"gpt-6.2-sol","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["model","effort"],"changes":{"model":{"from":"gpt-6-luna","to":"gpt-6.2-sol"},"effort":{"from":"none","to":""}}}]},
  },
  "a stored effort its model does not support stays when sent back unchanged": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":"","model":"gpt-6.2-sol","effort":"none"}},"stored":{"engine":"codex","licensePool":"","model":"gpt-6.2-sol","effort":"none"},"events":[]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":"","model":"gpt-6.2-sol","effort":"none"},"events":[]},
  },
  "a stored effort its model does not support stays on an unrelated save": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":["<work>"],"model":"gpt-6.2-sol","effort":"none"}},"stored":{"engine":"codex","licensePool":["<work>"],"model":"gpt-6.2-sol","effort":"none"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["licensePool"],"changes":{"licensePool":{"from":null,"to":["<work>"]}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":["<work>"],"model":"gpt-6.2-sol","effort":"none"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["licensePool"],"changes":{"licensePool":{"from":null,"to":["<work>"]}}}]},
  },
  "an effort outside the fixed list": {
    channel: {"status":400,"body":{"error":"effort must be one of: none, low, medium, high, xhigh, max, ultra (or empty)"},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"effort must be one of: none, low, medium, high, xhigh, max, ultra (or empty)"},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "an effort in another case": {
    channel: {"status":400,"body":{"error":"effort must be one of: none, low, medium, high, xhigh, max, ultra (or empty)"},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"effort must be one of: none, low, medium, high, xhigh, max, ultra (or empty)"},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "a license with licenses to move to": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"<work>","licensePool":["codex"],"model":"","effort":""}},"stored":{"engine":"<work>","licensePool":["codex"],"model":"","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","licensePool"],"changes":{"engine":{"from":"","to":"<work>"},"licensePool":{"from":null,"to":["codex"]}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"<work>","licensePool":["codex"],"model":"","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","licensePool"],"changes":{"engine":{"from":"","to":"<work>"},"licensePool":{"from":null,"to":["codex"]}}}]},
  },
  "any license beside a license that is not the harness's own": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"<work>","licensePool":"any","model":"","effort":""}},"stored":{"engine":"<work>","licensePool":"any","model":"","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","licensePool"],"changes":{"engine":{"from":"","to":"<work>"},"licensePool":{"from":null,"to":"any"}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"<work>","licensePool":"any","model":"","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","licensePool"],"changes":{"engine":{"from":"","to":"<work>"},"licensePool":{"from":null,"to":"any"}}}]},
  },
  "licenses to move to that are not usable here are stored": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":["<idle>"],"model":"","effort":""}},"stored":{"engine":"codex","licensePool":["<idle>"],"model":"","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","licensePool"],"changes":{"engine":{"from":"","to":"codex"},"licensePool":{"from":null,"to":["<idle>"]}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":["<idle>"],"model":"","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","licensePool"],"changes":{"engine":{"from":"","to":"codex"},"licensePool":{"from":null,"to":["<idle>"]}}}]},
  },
  "licenses to move to alone keep the stored license": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":["<work>"],"model":"","effort":""}},"stored":{"engine":"codex","licensePool":["<work>"],"model":"","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["licensePool"],"changes":{"licensePool":{"from":null,"to":["<work>"]}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":["<work>"],"model":"","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["licensePool"],"changes":{"licensePool":{"from":null,"to":["<work>"]}}}]},
  },
  "a new license without a pool drops the old pool": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"claude","licensePool":"","model":"","effort":""}},"stored":{"engine":"claude","licensePool":"","model":"","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","licensePool"],"changes":{"engine":{"from":"codex","to":"claude"},"licensePool":{"from":["<work>"],"to":null}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"claude","licensePool":"","model":"","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","licensePool"],"changes":{"engine":{"from":"codex","to":"claude"},"licensePool":{"from":["<work>"],"to":null}}}]},
  },
  "the same license without a pool keeps the pool": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":["<work>"],"model":"gpt-6.1-terra","effort":""}},"stored":{"engine":"codex","licensePool":["<work>"],"model":"gpt-6.1-terra","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["model"],"changes":{"model":{"from":"","to":"gpt-6.1-terra"}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":["<work>"],"model":"gpt-6.1-terra","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["model"],"changes":{"model":{"from":"","to":"gpt-6.1-terra"}}}]},
  },
  "an empty pool clears it": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":"","model":"","effort":""}},"stored":{"engine":"codex","licensePool":"","model":"","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["licensePool"],"changes":{"licensePool":{"from":["<work>"],"to":null}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":"","model":"","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["licensePool"],"changes":{"licensePool":{"from":["<work>"],"to":null}}}]},
  },
  "no license: the conversation follows the level above": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"","licensePool":"","model":"","effort":"high"}},"stored":{"engine":"","licensePool":"","model":"","effort":"high"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","licensePool","model"],"changes":{"engine":{"from":"codex","to":""},"licensePool":{"from":"any","to":null},"model":{"from":"gpt-6.1-terra","to":""}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"","licensePool":"","model":"","effort":"high"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","licensePool","model"],"changes":{"engine":{"from":"codex","to":""},"licensePool":{"from":"any","to":null},"model":{"from":"gpt-6.1-terra","to":""}}}]},
  },
  "a pool of another harness": {
    channel: {"status":400,"body":{"error":"Every license in one selection must be a Claude Code license."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"Every license in one selection must be a Claude Code license."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "a pool naming no license": {
    channel: {"status":400,"body":{"error":"A license selection is \"any\" or a list of Codex licenses."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"A license selection is \"any\" or a list of Codex licenses."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "a pool that is a license id as text": {
    channel: {"status":400,"body":{"error":"A license selection is \"any\" or a list of Codex licenses."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"A license selection is \"any\" or a list of Codex licenses."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "a pool that lists the word any": {
    channel: {"status":400,"body":{"error":"A license selection is \"any\" or a list of Codex licenses."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"A license selection is \"any\" or a list of Codex licenses."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "a pool that is a number": {
    channel: {"status":400,"body":{"error":"A license selection is \"any\" or a list of Codex licenses."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"A license selection is \"any\" or a list of Codex licenses."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "a pool without a license": {
    channel: {"status":400,"body":{"error":"Choose a license before choosing more licenses to fall back to."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"Choose a license before choosing more licenses to fall back to."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "a license that never signed in": {
    channel: {"status":400,"body":{"error":"Idle seat is not configured: Not signed in — run `install -d -m 700 '<root>/engine-state/licenses/<idle>' && CODEX_HOME='<root>/engine-state/licenses/<idle>' codex -c cli_auth_credentials_store='\"file\"' login --device-auth` on the gateway host and choose the intended ChatGPT workspace.."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"Idle seat is not configured: Not signed in — run `install -d -m 700 '<root>/engine-state/licenses/<idle>' && CODEX_HOME='<root>/engine-state/licenses/<idle>' codex -c cli_auth_credentials_store='\"file\"' login --device-auth` on the gateway host and choose the intended ChatGPT workspace.."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "a license nobody has": {
    channel: {"status":400,"body":{"error":"Unknown or unavailable engine: nope"},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"Unknown or unavailable engine: nope"},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "a license that is not text": {
    channel: {"status":400,"body":{"error":"Unknown or unavailable engine: 5"},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"Unknown or unavailable engine: 5"},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "a license of null clears it, as an empty one does": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"","licensePool":"","model":"","effort":"high"}},"stored":{"engine":"","licensePool":"","model":"","effort":"high"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","licensePool","model"],"changes":{"engine":{"from":"codex","to":""},"licensePool":{"from":"any","to":null},"model":{"from":"gpt-6.1-terra","to":""}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"","licensePool":"","model":"","effort":"high"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["engine","licensePool","model"],"changes":{"engine":{"from":"codex","to":""},"licensePool":{"from":"any","to":null},"model":{"from":"gpt-6.1-terra","to":""}}}]},
  },
  "a license the lock leaves out": {
    channel: {"status":403,"body":{"error":"Codex is not approved for this conversation. Approved here: Claude. Pick one of those, or ask an Enterprise administrator to change Approved harnesses in the channel settings."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":403,"body":{"error":"Codex is not approved for this conversation. Approved here: Claude. Pick one of those, or ask an Enterprise administrator to change Approved harnesses in the channel settings."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "the lock and the license changed in one save": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":"","model":"","effort":""}},"stored":{"engine":"codex","licensePool":"","model":"","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["approvedEngines","engine"],"changes":{"approvedEngines":{"from":["claude"],"to":["codex"]},"engine":{"from":"claude","to":"codex"}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":"","model":"","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["approvedEngines","engine"],"changes":{"approvedEngines":{"from":["claude"],"to":["codex"]},"engine":{"from":"claude","to":"codex"}}}]},
  },
  "locked out and a model it cannot serve": {
    channel: {"status":403,"body":{"error":"Codex is not approved for this conversation. Approved here: Claude. Pick one of those, or ask an Enterprise administrator to change Approved harnesses in the channel settings."},"stored":{"engine":"claude","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"model \"claude-sonnet-5-5\" is not a Codex model"},"stored":{"engine":"claude","licensePool":"","model":"","effort":""},"events":[]},
  },
  "locked out and a pool naming no license": {
    channel: {"status":403,"body":{"error":"Codex is not approved for this conversation. Approved here: Claude. Pick one of those, or ask an Enterprise administrator to change Approved harnesses in the channel settings."},"stored":{"engine":"claude","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"A license selection is \"any\" or a list of Codex licenses."},"stored":{"engine":"claude","licensePool":"","model":"","effort":""},"events":[]},
  },
  "following a default the new lock leaves out, with a pool": {
    channel: {"status":403,"body":{"error":"Claude is not approved for this conversation. Approved here: Codex. Pick one of those, or ask an Enterprise administrator to change Approved harnesses in the channel settings."},"stored":{"engine":"codex","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"Choose a license before choosing more licenses to fall back to."},"stored":{"engine":"codex","licensePool":"","model":"","effort":""},"events":[]},
  },
  "a new lock that leaves the default out, with a pool and no license sent": {
    channel: {"status":403,"body":{"error":"Claude is not approved for this conversation. Approved here: Codex. Pick one of those, or ask an Enterprise administrator to change Approved harnesses in the channel settings."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"Choose a license before choosing more licenses to fall back to."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "the conversation's folder cannot be written": {
    channel: {"status":503,"body":{"error":"Saved, but workspace skills could not be synchronized: <slug>: EEXIST: file already exists, mkdir '<workspace>/slack/<slug>'","code":"workspace_sync_failed","saved":true},"stored":{"engine":"codex","licensePool":"","model":"gpt-6.1-terra","effort":""},"events":[]},
    dm: {"status":500,"body":{"error":"EEXIST: file already exists, mkdir '<workspace>/slack/<slug>'"},"stored":{"engine":"codex","licensePool":"","model":"gpt-6.1-terra","effort":""},"events":[]},
  },
  "a license that is switched off": {
    channel: {"status":400,"body":{"error":"Codex is disabled — enable it in Settings before selecting it."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
    dm: {"status":400,"body":{"error":"Codex is disabled — enable it in Settings before selecting it."},"stored":{"engine":"","licensePool":"","model":"","effort":""},"events":[]},
  },
  "a stored license that is switched off, sent back with a new model": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":"","model":"gpt-6-luna","effort":"low"}},"stored":{"engine":"codex","licensePool":"","model":"gpt-6-luna","effort":"low"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["model","effort"],"changes":{"model":{"from":"gpt-6.1-terra","to":"gpt-6-luna"},"effort":{"from":"","to":"low"}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":"","model":"gpt-6-luna","effort":"low"},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["model","effort"],"changes":{"model":{"from":"gpt-6.1-terra","to":"gpt-6-luna"},"effort":{"from":"","to":"low"}}}]},
  },
  "a stored license that is switched off, model alone": {
    channel: {"status":200,"body":{"ok":true,"meta":{"engine":"codex","licensePool":"","model":"gpt-6-luna","effort":""}},"stored":{"engine":"codex","licensePool":"","model":"gpt-6-luna","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["model"],"changes":{"model":{"from":"gpt-6.1-terra","to":"gpt-6-luna"}}}]},
    dm: {"status":200,"body":{"ok":true},"stored":{"engine":"codex","licensePool":"","model":"gpt-6-luna","effort":""},"events":[{"event":"channel_meta_changed","actor":"admin-ui","source":"admin-ui","keys":["model"],"changes":{"model":{"from":"gpt-6.1-terra","to":"gpt-6-luna"}}}]},
  },
};
