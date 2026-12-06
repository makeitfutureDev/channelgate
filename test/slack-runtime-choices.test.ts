// Slack's runtime choices are the settings layer's answer. The Settings page's runtime rows and
// every step of the /model wizard list exactly what settingOptions lists for runtime.harness,
// runtime.license, runtime.model and runtime.effort, for the same conversation, person, door and
// draft (src/gateway/settings/service.ts). Nothing on the Slack side decides a list of its own.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
// The fake harness CLIs answer the model refresh (no provider is asked), as the wizard tests do.
process.env.PATH = `${fileURLToPath(new URL("./fixtures", import.meta.url))}${path.delimiter}${process.env.PATH || ""}`;

const { saveSettings } = await import("../src/config/settings.js");
const { createLicense } = await import("../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");
const { effortsForModel, modelsForEngine, refreshEngineModels } = await import("../src/engines/registry.js");
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { effectiveMeta } = await import("../src/gateway/effective-meta.js");
const { settingOptions } = await import("../src/gateway/settings/service.ts");
const { RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL } = await import("../src/gateway/settings/runtime.ts");
const { slackRuntimeDoor } = await import("../src/slack/runtime-door.ts");
const { runtimeScopes } = await import("../src/slack/app.js");
const {
  handleModelWizard, MODEL_WIZARD_SCOPE_CHANNEL_ACTION, MODEL_WIZARD_SCOPE_THREAD_ACTION, MODEL_WIZARD_LICENSE_ACTION_PATTERN,
  MODEL_WIZARD_BACK_MODEL_ACTION, MODEL_PICKER_ACTION, MODEL_PICKER_ACTION_PATTERN, EFFORT_PICKER_ACTION, EFFORT_PICKER_ACTION_PATTERN,
} = await import("../src/slack/model-wizard.js");

type Json = Record<string, any>;
type Option = { value: string; label: string };

const ADMIN = "U_RTC_ADMIN";
const THREAD = "1907000000.000100";
const DEFAULT = "__default__";
const admitted = async (): Promise<void> => {};

const jwt = (): string => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "business", chatgpt_account_id: "lic-test" } })).toString("base64url")}.fixture`;
function signIn(id: string): void {
  mkdirSync(licenseLoginHome(id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(id), "auth.json"), JSON.stringify({ tokens: { access_token: jwt(), refresh_token: "fixture-refresh", account_id: "lic-test" } }), { mode: 0o600 });
}
const reset = (): void => saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true });

async function channel(id: string, name: string, meta: Json = {}): Promise<{ slug: string; meta: Json }> {
  await setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
  const entry = await upsertChannelEntry(id, { name, type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { channelId: id, name: entry.name, type: "channel", isDM: false, template: "custom", engine: "claude", model: "", effort: "", allowNetwork: false, ...meta });
  return { slug: entry.slug, meta: (await getChannelMeta(entry.slug)) as Json };
}

// The settings layer's own list, asked the way each Slack surface asks it.
const onLicense = (engine: string, model?: string): Json => ({ [RUNTIME_HARNESS]: engine.startsWith("codex") ? "codex" : "claude", [RUNTIME_LICENSE]: [engine], ...(model === undefined ? {} : { [RUNTIME_MODEL]: model }) });
async function core(key: string, scope: "channel" | "thread", at: { channelId: string; slug: string; meta: Json }, draft: Json = {}, door = "settings" as "settings" | "wizard"): Promise<string[]> {
  const target = scope === "thread" ? { channelId: at.channelId, slug: at.slug, sessionKey: THREAD, meta: effectiveMeta(at.meta) } : { channelId: at.channelId, slug: at.slug, meta: at.meta };
  const listed = await settingOptions(key, scope, target, slackRuntimeDoor(door, { actor: ADMIN, admission: admitted }), draft);
  return (listed as Option[]).map((entry) => entry.value);
}

// The Settings page's runtime rows, as the page builds them for the viewer.
const snapshot = (meta: Json): Json => ({ runtime: { configuredEngineId: meta.engine || "", effectiveEngineId: meta.engine || "claude", configuredModel: meta.model || "", configuredEffort: meta.effort || "" } });
const modal = (at: { slug: string; meta: Json }, threadTs = THREAD): Promise<Json> => runtimeScopes(at.slug, at.meta, snapshot(at.meta), threadTs, ADMIN);
const values = (list: Option[] | undefined): string[] => (list || []).map((entry) => entry.value);

// The /model wizard, driven through its real handler against a fake Slack client.
function wizardClient(): Json {
  const updates: Json[] = [], ephemerals: Json[] = [];
  return { updates, ephemerals, chat: {
    update: async (args: Json) => { updates.push(args); return { ok: true }; },
    postEphemeral: async (args: Json) => { ephemerals.push(args); return { ok: true }; },
    postMessage: async () => ({ ok: true }),
  } };
}
const state = (scope: "c" | "t", value?: string): string => JSON.stringify({ s: scope, t: THREAD, ...(value === undefined ? {} : { v: value }) });
async function click(client: Json, channelId: string, action: Json): Promise<void> {
  await handleModelWizard({
    ack: async () => {}, client, respond: async () => {}, action,
    body: { user: { id: ADMIN }, channel: { id: channelId }, container: { channel_id: channelId, message_ts: "1907000000.000200" } },
  } as never);
}
const buttons = (client: Json, pattern: RegExp): Json[] => (client.updates.at(-1).blocks as Json[]).flatMap((block) => block.elements || []).filter((el: Json) => pattern.test(el.action_id));
const choiceValues = (client: Json, pattern: RegExp): string[] => buttons(client, pattern).map((el) => JSON.parse(el.value).v).filter((value: string) => value !== DEFAULT);
const HARNESS_BUTTON = /^cg_mw_engine_(?!reset$)/;
const harnessButtons = (client: Json): string[] => buttons(client, HARNESS_BUTTON).map((el) => el.action_id.slice("cg_mw_engine_".length));

test("an approved-harness lock: the page and the wizard offer only the harnesses the layer lists", async () => {
  reset();
  const at = { channelId: "C_RTC_LOCK", ...(await channel("C_RTC_LOCK", "rtc-lock", { engine: "codex", approvedEngines: ["harness:codex"] })) };
  const listed = await core(RUNTIME_HARNESS, "channel", at);
  assert.deepEqual(listed, ["codex"], "the lock leaves one harness");

  const scopes = await modal(at);
  assert.deepEqual(values(scopes.channel.options.engines), listed);
  assert.deepEqual(values(scopes.thread.options.engines), await core(RUNTIME_HARNESS, "thread", at));

  const client = wizardClient();
  await click(client, "C_RTC_LOCK", { action_id: MODEL_WIZARD_SCOPE_CHANNEL_ACTION, value: state("c") });
  assert.deepEqual(harnessButtons(client), await core(RUNTIME_HARNESS, "channel", at, {}, "wizard"));
  await click(client, "C_RTC_LOCK", { action_id: MODEL_WIZARD_SCOPE_THREAD_ACTION, value: state("t") });
  assert.deepEqual(harnessButtons(client), await core(RUNTIME_HARNESS, "thread", at, {}, "wizard"));
});

test("a harness with one usable license: no license step anywhere, and the model step lists the layer's models", async () => {
  reset();
  const at = { channelId: "C_RTC_ONE", ...(await channel("C_RTC_ONE", "rtc-one", { engine: "codex" })) };
  assert.deepEqual(await core(RUNTIME_LICENSE, "channel", at, onLicense("codex")), [], "the layer lists no license");

  const scopes = await modal(at);
  assert.equal(scopes.channel.license, null);
  assert.deepEqual(values(scopes.channel.options.models), await core(RUNTIME_MODEL, "channel", at, onLicense("codex")));

  const client = wizardClient();
  await click(client, "C_RTC_ONE", { action_id: "cg_mw_engine_codex", value: state("c") });
  assert.equal(buttons(client, MODEL_WIZARD_LICENSE_ACTION_PATTERN).length, 0, "straight on to the model");
  assert.deepEqual(choiceValues(client, MODEL_PICKER_ACTION_PATTERN), await core(RUNTIME_MODEL, "channel", at, onLicense("codex"), "wizard"));
});

test("a license limited to another conversation is not offered by the page or the wizard", async () => {
  reset();
  const work = createLicense({ kind: "codex-login", label: "Work seat", type: "business" }) as unknown as Json;
  const second = createLicense({ kind: "codex-login", label: "Second seat", type: "business" }) as unknown as Json;
  const elsewhere = createLicense({ kind: "codex-login", label: "Elsewhere seat", type: "business", channelId: "C_RTC_OTHER" }) as unknown as Json;
  for (const license of [work, second, elsewhere]) signIn(license.id);
  const at = { channelId: "C_RTC_LIMIT", ...(await channel("C_RTC_LIMIT", "rtc-limit", { engine: "codex" })) };
  const listed = await core(RUNTIME_LICENSE, "channel", at, onLicense("codex"));
  assert.deepEqual(listed, ["any", "codex", work.id, second.id]);
  assert.ok(!listed.includes(elsewhere.id));

  const scopes = await modal(at);
  assert.deepEqual(values(scopes.channel.license.options), listed);
  assert.ok(!values(scopes.channel.license.others).includes(elsewhere.id));

  const client = wizardClient();
  await click(client, "C_RTC_LIMIT", { action_id: "cg_mw_engine_codex", value: state("c") });
  assert.deepEqual(buttons(client, MODEL_WIZARD_LICENSE_ACTION_PATTERN).map((el) => JSON.parse(el.value).v), await core(RUNTIME_LICENSE, "channel", at, onLicense("codex"), "wizard"));
  assert.doesNotMatch(JSON.stringify(client.updates.at(-1).blocks), /Elsewhere seat/);
  reset();
});

test("a model change narrows the efforts the page and the wizard offer, as the layer does", async () => {
  reset();
  await refreshEngineModels("codex");
  // Two Codex models whose effort lists differ: the second offers fewer.
  const models = (modelsForEngine("codex") as Option[]).map((entry) => entry.value);
  const efforts = (model: string): string[] => [...effortsForModel("codex", model)];
  let wide = "", narrow = "";
  for (const a of models) for (const b of models) {
    if (!wide && efforts(b).length < efforts(a).length && efforts(b).every((value) => efforts(a).includes(value))) { wide = a; narrow = b; }
  }
  assert.ok(wide && narrow, "the catalog holds two models with different effort lists");

  const at = { channelId: "C_RTC_EFFORT", ...(await channel("C_RTC_EFFORT", "rtc-effort", { engine: "codex" })) };
  const client = wizardClient();
  await click(client, "C_RTC_EFFORT", { action_id: "cg_mw_engine_codex", value: state("c") });
  await click(client, "C_RTC_EFFORT", { action_id: `${MODEL_PICKER_ACTION}_1`, value: state("c", wide) });
  const wideListed = await core(RUNTIME_EFFORT, "channel", at, onLicense("codex", wide), "wizard");
  assert.deepEqual(choiceValues(client, EFFORT_PICKER_ACTION_PATTERN), wideListed);

  await click(client, "C_RTC_EFFORT", { action_id: MODEL_WIZARD_BACK_MODEL_ACTION, value: state("c") });
  assert.deepEqual(choiceValues(client, MODEL_PICKER_ACTION_PATTERN), await core(RUNTIME_MODEL, "channel", at, onLicense("codex"), "wizard"));
  await click(client, "C_RTC_EFFORT", { action_id: `${MODEL_PICKER_ACTION}_2`, value: state("c", narrow) });
  const narrowListed = await core(RUNTIME_EFFORT, "channel", at, onLicense("codex", narrow), "wizard");
  assert.deepEqual(choiceValues(client, EFFORT_PICKER_ACTION_PATTERN), narrowListed);
  assert.ok(narrowListed.length < wideListed.length, "the narrower model offers fewer efforts");

  // The page's effort rows, for the conversation's stored model and for a thread's own.
  const stored = { ...at, meta: (await getChannelMeta(at.slug)) as Json };
  assert.equal(stored.meta.model, narrow);
  const scopes = await modal(stored);
  assert.deepEqual(values(scopes.channel.options.efforts), await core(RUNTIME_EFFORT, "channel", stored, onLicense("codex", narrow)));
  assert.deepEqual(values(scopes.thread.options.efforts), await core(RUNTIME_EFFORT, "thread", stored, onLicense("codex", narrow)));
});

// The one list the layer changed: a scope with no model of its own offers the efforts of the
// model it then follows, not the harness's whole list. A thread in a Codex channel that stores a
// model taking fewer efforts picks Default model: the effort step lists that model's efforts, and
// a click on an effort only the harness's whole list holds is refused.
test("a thread that follows the conversation's model is offered that model's efforts, and nothing else is accepted", async () => {
  reset();
  await refreshEngineModels("codex");
  const whole = [...effortsForModel("codex", "")];
  const models = (modelsForEngine("codex") as Option[]).map((entry) => entry.value);
  const narrow = models.find((value) => {
    const efforts = [...effortsForModel("codex", value)];
    return efforts.length < whole.length && efforts.every((effort) => whole.includes(effort));
  });
  assert.ok(narrow, "the catalog holds a model taking fewer efforts than the harness lists");
  const missing = whole.find((effort) => !effortsForModel("codex", narrow).includes(effort))!;

  const at = { channelId: "C_RTC_FOLLOW", ...(await channel("C_RTC_FOLLOW", "rtc-follow", { engine: "codex", model: narrow })) };
  const client = wizardClient();
  await click(client, "C_RTC_FOLLOW", { action_id: "cg_mw_engine_codex", value: state("t") });
  await click(client, "C_RTC_FOLLOW", { action_id: `${MODEL_PICKER_ACTION}_0`, value: state("t", DEFAULT) });

  const listed = await core(RUNTIME_EFFORT, "thread", at, { ...onLicense("codex"), [RUNTIME_MODEL]: "" }, "wizard");
  const offered = choiceValues(client, EFFORT_PICKER_ACTION_PATTERN);
  assert.deepEqual(offered, listed);
  assert.deepEqual(offered, [...effortsForModel("codex", narrow)], "the efforts of the model the thread follows");
  assert.ok(!offered.includes(missing), `${missing} is not offered`);

  await click(client, "C_RTC_FOLLOW", { action_id: `${EFFORT_PICKER_ACTION}_9`, value: state("t", missing) });
  assert.equal(client.ephemerals.at(-1)?.text, "That effort value is not allowed.");
});
