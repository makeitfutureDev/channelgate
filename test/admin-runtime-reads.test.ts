// The admin dashboard's reads of what ONE conversation runs on, through the settings layer's
// admin door (src/web/admin-runtime-door.ts): GET /api/channels/:channelId/settings and
// …/settings/options, and the browser module that fills the editor's model and effort controls
// from them (ui/admin/admin-ui-conversation-runtime.ts, served as the generated public file).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

ensureTestEnv();
// The settings doors refresh a model list before offering it: keep this machine's own CLIs out of it.
await import("./fixtures/shipped-model-lists.ts");
delete process.env.ADMIN_PASSWORD;
const { saveSettings } = await import("../src/config/settings.js");
const { hashPassword } = await import("../src/web/security.js");
const { createWebApp } = await import("../src/web/app.js");
const { upsertChannelEntry, saveChannelMeta, getChannelMeta, defaultChannelMeta } = await import("../src/config/store.js");
const { modelsForEngine, effortsForModel } = await import("../src/engines/registry.js");
const { readEvents } = await import("../src/util/logger.js");
const { qualifyConversationId } = await import("../src/platforms/ids.js");
// The generated file, as the browser loads it.
const { followConversationRuntime, conversationRuntimeChoices } = await import("../public/admin-ui-conversation-runtime.js");

type Json = Record<string, any>;
const PASSWORD = "disposable-admin-runtime-reads";
const RUN_API_KEY = "disposable-run-api-key-0001";
saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true }, publicUrl: "", adminPassword: await (hashPassword as (password: string) => Promise<string>)(PASSWORD), apiKey: RUN_API_KEY });
testLicenseEnv({ tier: "enterprise" });

const models = (engine: string): string[] => (modelsForEngine as (engine: string) => { value: string }[])(engine).map((model) => model.value);
const efforts = (engine: string, model: string): string[] => [...(effortsForModel as (engine: string, model?: string) => readonly string[])(engine, model)];

async function conversation(id: string, stored: Json = {}, isDM = false): Promise<{ id: string; slug: string }> {
  const entry = await (upsertChannelEntry as (id: string, entry: Json) => Promise<{ slug: string; name: string }>)(id, { name: id.toLowerCase(), type: isDM ? "im" : "channel", isDM });
  await saveChannelMeta(entry.slug, { ...(defaultChannelMeta as unknown as (input: Json) => Json)({ channelId: id, name: entry.name, isDM }), template: "custom", ...stored });
  return { id, slug: entry.slug };
}

async function served(t: { after(fn: () => unknown): void }) {
  const app = (createWebApp as () => { listen(port: number, host: string, ready: () => void): Server })();
  const server = await new Promise<Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = async (route: string, headers: Record<string, string> = {}, init: RequestInit = {}) => {
    const response = await fetch(base + route, { ...init, headers: { "Content-Type": "application/json", "X-CG-Request": "1", ...headers } });
    return { status: response.status, body: await response.json().catch(() => ({})) as Json };
  };
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json", "X-CG-Request": "1" }, body: JSON.stringify({ username: "admin", password: PASSWORD }) });
  assert.equal(login.status, 200);
  const cookie = String(login.headers.get("set-cookie")).split(";")[0];
  return { request, cookie };
}
const optionsUrl = (id: string, key: string, draft: Json) => `/api/channels/${id}/settings/options?scope=channel&key=${key}&draft=${encodeURIComponent(JSON.stringify(draft))}`;

test("the conversation's settings reads answer only a signed-in admin session", async (t) => {
  const { request, cookie } = await served(t);
  const channel = await conversation("C_ADM_READS", { engine: "codex", model: "gpt-6-sol", effort: "high" });
  const routes = [`/api/channels/${channel.id}/settings?scope=channel&group=runtime`, optionsUrl(channel.id, "runtime.model", { "runtime.license": ["claude"] })];
  for (const route of routes) {
    assert.equal((await request(route)).status, 401, "no session");
    assert.equal((await request(route, { Cookie: "cg_session=not-a-session" })).status, 401, "a cookie that is no session");
    // The run API's key is an admin credential for /api/runs only.
    assert.equal((await request(route, { Authorization: `Bearer ${RUN_API_KEY}` })).status, 401, "the run API key");
    assert.equal((await request(route, { "X-API-Key": RUN_API_KEY })).status, 401, "the run API key as a header");
    assert.equal((await request(route, { Cookie: cookie })).status, 200, "the signed-in admin");
  }

  const shown = await request(routes[0], { Cookie: cookie });
  const views = Object.fromEntries((shown.body.settings as Json[]).map((view) => [view.key, view]));
  assert.deepEqual(Object.keys(views).sort(), ["runtime.effort", "runtime.harness", "runtime.license", "runtime.model"]);
  assert.deepEqual([views["runtime.harness"].value, views["runtime.license"].value, views["runtime.model"].value, views["runtime.effort"].value], ["codex", ["codex"], "gpt-6-sol", "high"]);
  assert.ok((shown.body.settings as Json[]).every((view) => view.scope === "channel" && view.editable === true));
  // The admin dashboard changes what a conversation runs on, never one session.
  assert.deepEqual((await request(`/api/channels/${channel.id}/settings?scope=thread`, { Cookie: cookie })).body, { settings: [] });
  // A person's own settings are the user editor's, never listed for a conversation.
  assert.equal((await request(`/api/channels/${channel.id}/settings?scope=person`, { Cookie: cookie })).status, 400);
  assert.equal(((await request(`/api/channels/${channel.id}/settings`, { Cookie: cookie })).body.settings as Json[]).some((view) => view.scope === "person"), false);

  assert.equal((await request("/api/channels/C_NOBODY_HAS/settings?scope=channel", { Cookie: cookie })).status, 404);
  // A direct message is a conversation too.
  const dm = await conversation("D_ADM_READS", {}, true);
  assert.equal((await request(`/api/channels/${dm.id}/settings?scope=channel&group=runtime`, { Cookie: cookie })).body.settings.length, 4);
});

// A Microsoft Teams and a Google Chat conversation's id carries ":" "/" and "@". The page sends it
// as one encoded path segment and the mount reads it back whole.
test("the reads answer for a Microsoft Teams and a Google Chat conversation's id as for a Slack one", async (t) => {
  const { request, cookie } = await served(t);
  const qualify = qualifyConversationId as (platform: string, raw: string) => string;
  const ids = [qualify("msteams", "19:adm_reads-01@thread.v2"), qualify("googlechat", "spaces/ADMREADS01")];
  assert.ok(ids.every((id) => /[:/]/.test(id)), "the fixture: ids that are not one plain path segment");
  for (const id of ids) {
    const channel = await conversation(id, { engine: "codex", model: "gpt-6-luna", effort: "low" });
    const at = encodeURIComponent(channel.id);
    assert.equal((await request(`/api/channels/${at}/settings?scope=channel&group=runtime`)).status, 401, `${id}: no session`);
    const shown = await request(`/api/channels/${at}/settings?scope=channel&group=runtime`, { Cookie: cookie });
    assert.equal(shown.status, 200, id);
    const views = Object.fromEntries((shown.body.settings as Json[]).map((view) => [view.key, view.value]));
    assert.deepEqual(views, { "runtime.harness": "codex", "runtime.license": ["codex"], "runtime.model": "gpt-6-luna", "runtime.effort": "low" }, id);
    const options = await request(optionsUrl(at, "runtime.model", { "runtime.license": ["claude"] }), { Cookie: cookie });
    assert.equal(options.status, 200, id);
    assert.deepEqual((options.body.options as Json[]).map((option) => option.value), models("claude"), id);

    // The browser module builds the same addresses from the plain id.
    const { follow, state, painted, asked } = await editor(t, channel.id, { engine: "codex", model: "gpt-6-luna" });
    await follow.reload();
    assert.deepEqual(painted, { models: [models("codex")], efforts: [efforts("codex", "gpt-6-luna")] }, id);
    assert.ok(asked.length && asked.every((url) => url.startsWith(`/api/channels/${channel.id}/settings`)), id);
    state.engine = "claude"; state.model = "";
    await follow.reload();
    assert.deepEqual(painted.models.at(-1), models("claude"), id);

    // The save the editor makes reaches the same conversation.
    const saved = await request(`/api/channels/${at}/meta`, { Cookie: cookie }, { method: "PUT", body: JSON.stringify({ engine: "codex", model: "gpt-6-sol", effort: "high" }) });
    assert.equal(saved.status, 200, id);
    const stored = (await getChannelMeta(channel.slug)) as Json;
    assert.deepEqual([stored.engine, stored.model, stored.effort], ["codex", "gpt-6-sol", "high"], id);
  }
  // An id of either chat system that names no conversation here.
  for (const id of [qualify("msteams", "19:nobody-has@thread.v2"), qualify("googlechat", "spaces/NOBODYHAS")]) {
    assert.equal((await request(`/api/channels/${encodeURIComponent(id)}/settings?scope=channel`, { Cookie: cookie })).status, 404, id);
    assert.equal((await request(optionsUrl(encodeURIComponent(id), "runtime.model", {}), { Cookie: cookie })).status, 404, id);
  }
});

// ADMIN-RUNTIME-05 (QA qa073): the refusal names the HARNESS. A conversation on a license an
// administrator added used to be told "the selected <that license's own name> model".
test("an effort refusal names the harness, not the name an administrator gave the license", async (t) => {
  const { request, cookie } = await served(t);
  const { createLicense, deleteLicense } = await import("../src/config/engine-licenses.js");
  const license = (createLicense as unknown as (input: Json) => { id: string })({ kind: "claude-login", label: "Team seat north" });
  t.after(async () => { await (deleteLicense as unknown as (id: string) => Promise<unknown>)(license.id); });
  const model = models(license.id)[0];
  const refusedEffort = ["none", "ultra", "max", "minimal"].find((level) => !efforts(license.id, model).includes(level));
  assert.ok(refusedEffort, "the fixture: an effort this model does not take");
  const channel = await conversation("C_ADM_READS_LICENSE_LABEL", { engine: license.id });
  const refused = await request(`/api/channels/${channel.id}/meta`, { Cookie: cookie }, { method: "PUT", body: JSON.stringify({ model, effort: refusedEffort }) });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, `effort "${refusedEffort}" is not supported by the selected Claude model`);
  assert.doesNotMatch(refused.body.error, /Team seat/);
  assert.equal(((await getChannelMeta(channel.slug)) as Json).effort || "", "");
});

// The limit owner decision 11 left on this door is closed by decision 15: the save judges an
// effort against the model that WILL RUN. With none chosen (the editor's "gateway default
// (Settings)") that is the model the conversation then follows — its template's, else the
// license's default — not the harness's whole list, so an effort the running model does not take
// is refused instead of being stored and ignored. The layer's effort choices answer for a draft
// that clears the model the same way. STILL OPEN, in the editor itself: with no model chosen it
// offers the harness's whole list without asking (the last assertions record it).
test("with no model chosen, an effort the model that will run does not take is refused", async (t) => {
  const { request, cookie } = await served(t);
  saveSettings({ defaultCodexModel: "gpt-6.2-astra" });
  t.after(() => saveSettings({ defaultCodexModel: "" }));
  assert.ok(!efforts("codex", "gpt-6.2-astra").includes("none"), "the fixture: the default model takes no `none`");
  const channel = await conversation("C_ADM_READS_BLANK_MODEL");
  const refused = await request(`/api/channels/${channel.id}/meta`, { Cookie: cookie }, { method: "PUT", body: JSON.stringify({ engine: "codex", model: "", effort: "none" }) });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /effort "none" is not supported by the selected Codex model/);
  assert.equal(((await getChannelMeta(channel.slug)) as Json).effort || "", "");
  // One that model takes is saved.
  const saved = await request(`/api/channels/${channel.id}/meta`, { Cookie: cookie }, { method: "PUT", body: JSON.stringify({ engine: "codex", model: "", effort: "high" }) });
  assert.equal(saved.status, 200);
  const shown = await request(`/api/channels/${channel.id}/settings?scope=channel&group=runtime`, { Cookie: cookie });
  const views = Object.fromEntries((shown.body.settings as Json[]).map((view) => [view.key, view]));
  assert.equal(views["runtime.model"].effective, "gpt-6.2-astra");
  assert.deepEqual([views["runtime.effort"].value, views["runtime.effort"].effective], ["high", "high"]);
  // The same effort beside that model, chosen, is refused as before.
  const paired = await request(`/api/channels/${channel.id}/meta`, { Cookie: cookie }, { method: "PUT", body: JSON.stringify({ engine: "codex", model: "gpt-6.2-astra", effort: "none" }) });
  assert.equal(paired.status, 400);
  // The layer's choices for a draft that clears the model are the ones of the model that will run.
  const cleared = await request(`/api/channels/${channel.id}/settings/options?key=runtime.effort&scope=channel&draft=${encodeURIComponent(JSON.stringify({ "runtime.model": "" }))}`, { Cookie: cookie });
  assert.deepEqual((cleared.body.options as Json[]).map((option) => option.value), efforts("codex", "gpt-6.2-astra"));
  // Still open: the editor offers the harness's whole list for "no model of its own" without asking.
  const { follow, painted, asked } = await editor(t, channel.id, { engine: "codex", model: "" });
  await follow.reload();
  assert.deepEqual(painted.efforts, []);
  assert.equal(asked.filter((url) => url.includes("key=runtime.effort")).length, 0);
});

test("the door is read-only: the service's change route is not mounted", async (t) => {
  const { request, cookie } = await served(t);
  const channel = await conversation("C_ADM_READS_POST", { engine: "claude" });
  const posted = await request(`/api/channels/${channel.id}/settings`, { Cookie: cookie }, { method: "POST", body: JSON.stringify({ scope: "channel", changes: [{ key: "runtime.harness", value: "codex" }] }) });
  assert.equal(posted.status, 404);
  assert.equal(((await getChannelMeta(channel.slug)) as Json).engine, "claude");
  assert.deepEqual((readEvents as (query: Json) => Json[])({ limit: 50 }).filter((event) => event.channel === channel.id), []);
});

test("a setting's choices follow the license of the draft, not the stored one", async (t) => {
  const { request, cookie } = await served(t);
  const channel = await conversation("C_ADM_READS_OPTIONS", { engine: "claude" });
  const values = async (key: string, draft: Json): Promise<string[]> => ((await request(optionsUrl(channel.id, key, draft), { Cookie: cookie })).body.options as Json[]).map((option) => option.value);
  assert.deepEqual(await values("runtime.model", { "runtime.license": ["claude"] }), models("claude"));
  assert.deepEqual(await values("runtime.model", { "runtime.license": ["codex"] }), models("codex"));
  assert.notDeepEqual(models("claude"), models("codex"));
  // An effort belongs to a model: one that declares its own list answers with it.
  assert.deepEqual(await values("runtime.effort", { "runtime.license": ["codex"], "runtime.model": "gpt-6.2-astra" }), efforts("codex", "gpt-6.2-astra"));
  assert.ok(!efforts("codex", "gpt-6.2-astra").includes("none") && efforts("codex", "gpt-6-luna").includes("none"), "the fixture: two models with different efforts");
  assert.deepEqual(await values("runtime.effort", { "runtime.license": ["codex"], "runtime.model": "gpt-6-luna" }), efforts("codex", "gpt-6-luna"));
});

// ── The browser module, against the real routes ─────────────────────────────────────────────
async function editor(t: { after(fn: () => unknown): void }, channelId: string, start: { engine: string; model: string }) {
  const { request, cookie } = await served(t);
  const asked: string[] = [];
  const state = { ...start };
  const painted: { models: string[][]; efforts: string[][] } = { models: [], efforts: [] };
  const api = async (url: string) => {
    asked.push(decodeURIComponent(url));
    const answer = await request(url, { Cookie: cookie });
    if (answer.status !== 200) throw Object.assign(new Error(String(answer.status)), { status: answer.status });
    return answer.body;
  };
  const follow = followConversationRuntime({
    api, channelId, engine: () => state.engine, model: () => state.model,
    paintModels: (listed: { value: string; label: string }[]) => { painted.models.push(listed.map((option) => option.value)); },
    paintEfforts: (listed: string[]) => { painted.efforts.push(listed); },
  });
  return { follow, state, painted, asked, api };
}

test("the editor's model and effort choices reload for another license", async (t) => {
  const channel = await conversation("C_ADM_READS_UI", { engine: "claude" });
  const { follow, state, painted, asked } = await editor(t, channel.id, { engine: "claude", model: "" });
  await follow.reload();
  assert.deepEqual(painted.models, [models("claude")]);
  // No model of its own: the page's harness list stands, nothing is asked.
  assert.deepEqual(painted.efforts, []);
  assert.equal(asked.filter((url) => url.includes("key=runtime.effort")).length, 0);

  // The picker moves to another license: its models, then the efforts of the model chosen there.
  state.engine = "codex";
  await follow.reload();
  assert.deepEqual(painted.models, [models("claude"), models("codex")]);
  state.model = "gpt-6.2-astra";
  await follow.reloadEfforts();
  assert.deepEqual(painted.efforts, [efforts("codex", "gpt-6.2-astra")]);
  state.model = "gpt-6-luna";
  await follow.reloadEfforts();
  assert.deepEqual(painted.efforts, [efforts("codex", "gpt-6.2-astra"), efforts("codex", "gpt-6-luna")]);

  // Back again: answered from what was already read, and which settings are served is asked once.
  const before = asked.length;
  state.engine = "claude"; state.model = "";
  await follow.reload();
  assert.deepEqual(painted.models.at(-1), models("claude"));
  assert.equal(asked.length, before);
  assert.equal(asked.filter((url) => url.includes("/settings?scope=channel&group=runtime")).length, 1);
  assert.ok(asked.some((url) => url.includes('key=runtime.model&draft={"runtime.license":["codex"]}')));
});

test("an answer that arrives after the picker moved on is dropped", async (t) => {
  const channel = await conversation("C_ADM_READS_STALE", { engine: "claude" });
  const { follow, state, painted } = await editor(t, channel.id, { engine: "claude", model: "" });
  const first = follow.reload();
  state.engine = "codex";
  const second = follow.reload();
  await Promise.all([first, second]);
  assert.deepEqual(painted.models, [models("codex")]);
});

test("where the layer does not answer, the page's own lists stand", async () => {
  const painted: unknown[] = [];
  const controls = { channelId: "C_ANY", engine: () => "claude", model: () => "claude-opus-5-5", paintModels: (listed: unknown) => { painted.push(listed); }, paintEfforts: (listed: unknown) => { painted.push(listed); } };
  // An older gateway behind a newer page: the routes are not there.
  const asked: string[] = [];
  await followConversationRuntime({ ...controls, api: async (url: string) => { asked.push(url); throw Object.assign(new Error("404"), { status: 404 }); } }).reload();
  assert.deepEqual(painted, []);
  assert.equal(asked.length, 1, "only which settings are served was asked");
  // A door that serves no runtime setting here: an empty list of choices is not an answer.
  const none = conversationRuntimeChoices({ channelId: "C_ANY", api: async (url: string) => (url.includes("/options") ? { options: [] } : { settings: [] }) });
  assert.equal(await none.models("claude"), null);
  assert.equal(await none.efforts("claude", "claude-opus-5-5"), null);
  // A license that lists no model yet IS an answer.
  const empty = conversationRuntimeChoices({ channelId: "C_ANY", api: async (url: string) => (url.includes("/options") ? { options: [] } : { settings: [{ key: "runtime.model" }, { key: "runtime.effort" }] }) });
  assert.deepEqual(await empty.models("claude"), []);
});

test("the generated browser file is the one the source builds", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const built = spawnSync(process.execPath, ["scripts/build-admin.ts", "--check"], { cwd: root, encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);
});
