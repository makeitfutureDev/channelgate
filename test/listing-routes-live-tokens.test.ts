// "Secrets never ride a listing response", with a secret that is really there. The older tests of
// this rule plant a RETIRED field or use a conversation that holds no token, so their "the value
// is not in the body" holds for a route that masks nothing. Here every record carries a LIVE
// token, written through the routes themselves, and no read or save answer contains it:
//   GET /users, PUT /users/:id          a person's Composio token
//   GET /channels, GET /dms             a conversation's Composio token and Make toolbox key
//   PUT /channels/:id/meta, PUT /dms/:id
// Which channel fields are secrets comes from the field table (`listing: "masked"`), so a field
// flagged there later is held to the same answers without an edit here.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { createAdminRouter } = await load("../src/web/routes/admin.js");
const { defaultChannelMeta, getChannelMeta, getUser, saveChannelMeta, setUser, upsertChannelEntry } = await load("../src/config/store.js");
const { CHANNEL_SETTINGS_FIELDS } = await import("../src/config/channel-settings.ts");

const app = express();
app.use(express.json());
app.use(createAdminRouter({ slack: { snapshot: () => ({ status: "disconnected", connected: false }) } }));
const server: any = await new Promise((resolve) => { const instance = app.listen(0, "127.0.0.1", () => resolve(instance)); });
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: text, json: JSON.parse(text) };
}

const MASKED = CHANNEL_SETTINGS_FIELDS.filter((field) => field.listing === "masked").map((field) => field.name);
// One distinct live value per secret field; the last four characters are what a listing may show.
const secretFor = (field: string, where: string) => `live_${where}_${field}_value_${field.slice(0, 2)}9Z`;
const hasKey = (field: string) => `has${field[0].toUpperCase()}${field.slice(1)}`;

test("the field table names the conversation secrets this file checks", () => {
  assert.ok(MASKED.includes("composioToken") && MASKED.includes("makeToolboxKey"), `masked fields: ${MASKED.join(", ")}`);
});

test("a person's live Composio token is in neither the save answer nor the users listing", async () => {
  const TOKEN = "live_personal_composio_token_7Q2x";
  await setUser("U_LIVE_TOKEN", { name: "Live Token", approved: true });
  const saved = await call("PUT", "/users/U_LIVE_TOKEN", { composioToken: TOKEN, composioTokenLabel: "Their account" });
  assert.equal(saved.status, 200);
  assert.equal((await getUser("U_LIVE_TOKEN")).composioToken, TOKEN, "the value really is stored");
  assert.equal(saved.body.includes(TOKEN), false, "the save answer does not echo the token");
  assert.equal(saved.json.user.hasComposioToken, true);

  const listed = await call("GET", "/users");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.includes(TOKEN), false, "the value appears nowhere in the listing");
  const user = listed.json.users.U_LIVE_TOKEN;
  assert.deepEqual([user.hasComposioToken, user.composioTokenLast4, user.composioTokenLabel], [true, "7Q2x", "Their account"]);
  assert.equal(Object.hasOwn(user, "composioToken"), false);
});

for (const [kind, id, isDM, listPath, listKey] of [["channel", "C_LIVE_TOKEN", false, "/channels", "channels"], ["direct message", "D_LIVE_TOKEN", true, "/dms", "dms"]] as const) {
  test(`a ${kind}'s live tokens are in no listing: has* and last4 only`, async () => {
    const entry = await upsertChannelEntry(id, { name: `live-token-${listKey}`, type: isDM ? "im" : "channel", isDM });
    const secrets = Object.fromEntries(MASKED.map((field) => [field, secretFor(field, listKey)]));
    await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId: id, name: entry.name, type: entry.type, isDM }), makeToolboxUrl: "https://eu1.make.com/mcp/server/11111111-2222-4333-8444-555555555555", ...secrets });
    const stored = await getChannelMeta(entry.slug);
    for (const field of MASKED) assert.equal(stored[field], secrets[field], `${field} really is stored`);

    const listed = await call("GET", listPath);
    assert.equal(listed.status, 200);
    const row = listed.json[listKey].find((candidate: any) => candidate.slug === entry.slug);
    assert.ok(row, "the conversation is in the listing");
    for (const field of MASKED) {
      assert.equal(listed.body.includes(secrets[field]), false, `${field}: the value appears nowhere in ${listPath}`);
      assert.equal(row.meta[field], undefined, field);
      assert.equal(row.meta[hasKey(field)], true, hasKey(field));
      assert.equal(row.meta[`${field}Last4`], secrets[field].slice(-4), `${field}Last4`);
    }
  });
}

test("saving a channel with a token set answers has* and last4 only, also when the save changes something else", async () => {
  const entry = await upsertChannelEntry("C_LIVE_PUT", { name: "live-token-put", type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, defaultChannelMeta({ channelId: "C_LIVE_PUT", name: entry.name, type: "channel", isDM: false }));
  const COMPOSIO = "live_channel_composio_token_4Kp8", MAKE = "live_channel_make_key_Zr51";

  const set = await call("PUT", "/channels/C_LIVE_PUT/meta", { composioToken: COMPOSIO, makeToolboxUrl: "https://eu1.make.com/mcp/server/11111111-2222-4333-8444-555555555555", makeToolboxKey: MAKE });
  assert.equal(set.status, 200, set.body);
  const stored = await getChannelMeta(entry.slug);
  assert.deepEqual([stored.composioToken, stored.makeToolboxKey], [COMPOSIO, MAKE], "both values really are stored");
  for (const answer of [set, await call("PUT", "/channels/C_LIVE_PUT/meta", { autoMode: true })]) {
    assert.equal(answer.status, 200, answer.body);
    assert.equal(answer.body.includes(COMPOSIO), false, "the Composio token is not echoed");
    assert.equal(answer.body.includes(MAKE), false, "the Make toolbox key is not echoed");
    assert.equal(answer.json.meta.composioToken, undefined);
    assert.equal(answer.json.meta.makeToolboxKey, undefined);
    assert.deepEqual([answer.json.meta.hasComposioToken, answer.json.meta.composioTokenLast4], [true, "4Kp8"]);
    assert.deepEqual([answer.json.meta.hasMakeToolboxKey, answer.json.meta.makeToolboxKeyLast4], [true, "Zr51"]);
  }
  assert.equal((await getChannelMeta(entry.slug)).composioToken, COMPOSIO, "an unrelated save preserved the token it did not echo");
});

test("saving a direct message with a token set echoes nothing", async () => {
  const entry = await upsertChannelEntry("D_LIVE_PUT", { name: "live-token-dm-put", type: "im", isDM: true });
  await saveChannelMeta(entry.slug, defaultChannelMeta({ channelId: "D_LIVE_PUT", name: entry.name, type: "im", isDM: true }));
  const TOKEN = "live_dm_composio_token_Hh37";
  const saved = await call("PUT", "/dms/D_LIVE_PUT", { composioToken: TOKEN });
  assert.equal(saved.status, 200, saved.body);
  assert.equal((await getChannelMeta(entry.slug)).composioToken, TOKEN);
  assert.equal(saved.body.includes(TOKEN), false);
  assert.equal((await call("GET", "/dms")).body.includes(TOKEN), false);
});
