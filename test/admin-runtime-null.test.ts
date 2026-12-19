// An explicit null on a runtime key of the admin dashboard's conversation editor save
// (PUT /channels/:channelId/meta and PUT /dms/:channelId) clears the conversation's own value,
// exactly as "" does: the settings layer reads null as "no value of its own" on every other door,
// and `licensePool: null` already cleared. It used to answer 200 and keep the stored `engine`,
// `model` or `effort`. A key that is absent stays as stored; a value that is not text (nor null)
// is refused instead of being ignored with a 200.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

ensureTestEnv();
await import("./fixtures/shipped-model-lists.ts");
const { createChannelsRouter } = await import("../src/web/routes/channels.js");
const { upsertChannelEntry, saveChannelMeta, getChannelMeta, defaultChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");

type Json = Record<string, unknown>;
saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });
testLicenseEnv({ tier: "enterprise" });

const app = express();
app.use(express.json());
app.use(createChannelsRouter());
app.use((error: { statusCode?: number; status?: number; message: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.statusCode || error.status || 500).json({ error: error.message }); });
const listener = await new Promise<import("node:http").Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
after(() => { listener.closeAllConnections(); listener.close(); });
const base = `http://127.0.0.1:${(listener.address() as import("node:net").AddressInfo).port}`;

const four = (record: Json | null | undefined) => (record ? { engine: record.engine ?? "", licensePool: record.licensePool ?? "", model: record.model ?? "", effort: record.effort ?? "" } : null);
let serial = 0;
/** One save against a fresh conversation holding `stored`: the status, the record the channel route answers, and the four stored fields. */
async function save(dm: boolean, stored: Json, body: Json): Promise<{ status: number; error?: unknown; answered?: unknown; stored: unknown }> {
  const id = `${dm ? "D" : "C"}_ADM_NULL_${++serial}`;
  const entry = await (upsertChannelEntry as (id: string, entry: Json) => Promise<{ slug: string; name: string }>)(id, { name: id.toLowerCase(), type: dm ? "im" : "channel", isDM: dm });
  await saveChannelMeta(entry.slug, { ...(defaultChannelMeta as unknown as (input: Json) => Json)({ channelId: id, name: entry.name, isDM: dm }), template: "custom", ...stored });
  const response = await fetch(base + (dm ? `/dms/${id}` : `/channels/${id}/meta`), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const answer = await response.json() as Json;
  return {
    status: response.status,
    ...(answer.error === undefined ? {} : { error: answer.error }),
    ...(answer.meta ? { answered: four(answer.meta as Json) } : {}),
    stored: four(await getChannelMeta(entry.slug) as Json | null),
  };
}

const STORED = { engine: "codex", licensePool: "any", model: "gpt-6.1-terra", effort: "high" };
const ROUTES = [["PUT /channels/:channelId/meta", false], ["PUT /dms/:channelId", true]] as const;

for (const [route, dm] of ROUTES) {
  test(`${route}: effort null clears the stored effort, as "" does`, async () => {
    const cleared = { ...STORED, effort: "" };
    for (const effort of [null, ""]) {
      const result = await save(dm, STORED, { effort });
      assert.equal(result.status, 200, `effort ${JSON.stringify(effort)}`);
      assert.deepEqual(result.stored, cleared, `effort ${JSON.stringify(effort)}: stored`);
      if (!dm) assert.deepEqual(result.answered, cleared, `effort ${JSON.stringify(effort)}: the record read back`);
    }
  });

  test(`${route}: model null clears the stored model, as "" does`, async () => {
    const stored = { engine: "codex", model: "gpt-6.1-terra" };
    for (const model of [null, ""]) {
      const result = await save(dm, stored, { model });
      assert.equal(result.status, 200, `model ${JSON.stringify(model)}`);
      assert.deepEqual(result.stored, { engine: "codex", licensePool: "", model: "", effort: "" }, `model ${JSON.stringify(model)}: stored`);
      if (!dm) assert.deepEqual(result.answered, result.stored, "the record read back");
    }
  });

  test(`${route}: engine null clears the license, as "" does (the conversation follows the level above)`, async () => {
    // Clearing the license drops its pool, and the model it cannot serve; the effort stays.
    const expected = { engine: "", licensePool: "", model: "", effort: "high" };
    for (const engine of [null, ""]) {
      const result = await save(dm, STORED, { engine });
      assert.equal(result.status, 200, `engine ${JSON.stringify(engine)}`);
      assert.deepEqual(result.stored, expected, `engine ${JSON.stringify(engine)}: stored`);
      if (!dm) assert.deepEqual(result.answered, expected, "the record read back");
    }
  });

  test(`${route}: licensePool null clears the pool, as before`, async () => {
    const result = await save(dm, STORED, { licensePool: null });
    assert.equal(result.status, 200);
    assert.deepEqual(result.stored, { ...STORED, licensePool: "" });
  });

  test(`${route}: an absent key leaves the stored value; a valid one is written`, async () => {
    const untouched = await save(dm, STORED, { memory: true });
    assert.equal(untouched.status, 200);
    assert.deepEqual(untouched.stored, STORED, "no runtime key sent: nothing of the four moves");
    const written = await save(dm, { ...STORED, effort: "low" }, { effort: "high", model: "gpt-6.1-terra" });
    assert.equal(written.status, 200);
    assert.deepEqual(written.stored, STORED);
  });

  test(`${route}: a model, an effort or a license that is not text is refused, not ignored`, async () => {
    for (const body of [{ model: 5 }, { effort: 5 }, { effort: false }, { engine: false }]) {
      const result = await save(dm, STORED, body);
      assert.equal(result.status, 400, JSON.stringify(body));
      assert.match(String(result.error), /not text/, JSON.stringify(body));
      assert.deepEqual(result.stored, STORED, `${JSON.stringify(body)}: nothing written`);
    }
  });
}
