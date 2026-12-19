// The Microsoft Teams Model card's Apply writes the session's audit rows, and writes none while
// the session is working. The card saves by replaying `/model` and `/effort` through the command
// registry, so Apply is two changes to one session: one `thread_setting_changed` row for the
// harness and model, one for the effort, each naming the person who pressed Apply, the session
// and what moved. An Apply that changes nothing, and an Apply refused because a turn is running
// in that session, write no row (and the busy one stores nothing).
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Row = Record<string, any>;
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { createTeamsControls } = await load("../src/platforms/msteams/controls.js");
const { createConversationControls } = await load("../src/platforms/conversation-controls.js");
const { makeInbound } = await load("../src/platforms/inbound.js");
const { saveSettings } = await load("../src/config/settings.js");
const { getThreadEngine, getThreadModel, getThreadEffort } = await load("../src/gateway/thread-engine.js");

saveSettings({ engine: "claude", defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-luna", engineEnabled: { claude: true, codex: true, qwen: false } });
const SESSION = "group:root";
const PERSON = "29:model-card-auditor";

let sequence = 0;
function card() {
  const slug = `teams-model-audit-${++sequence}`;
  const sent: Row[] = [];
  const message = { ...makeInbound({ platform: "msteams", kind: "group", conversationId: `19:${slug}`, messageId: "root", userId: PERSON, text: "/model", mentionsBot: true }) };
  const meta = { engine: "claude", model: "sonnet" };
  const connector = { platform: "msteams", api: { sendActivity: async () => assert.fail("the picker sends no file consent") },
    postCard: async (payload: Row) => { sent.push(payload); return { messageId: `card-${sent.length}` }; }, updateCard: async (payload: Row) => { sent.push(payload); } };
  const native = createTeamsControls({ connector, authorize: async () => ({ meta, userIsAdmin: false }) });
  const controls = createConversationControls();
  const args = { message, sessionKey: SESSION, entry: { slug }, meta, authorIsAdmin: false, reply: async () => {}, controls };
  const submit = async (verb: string, data: Row) => {
    const shown = sent.at(-1)!.card;
    const action = [...shown.actions, ...shown.body.filter((item: Row) => item.type === "ActionSet").flatMap((item: Row) => item.actions)].find((item: Row) => item.verb === verb);
    assert.ok(action, `the card offers ${verb}`);
    return native.onInvoke({ type: "invoke", name: "adaptiveCard/action", serviceUrl: "https://smba.trafficmanager.net/teams/", from: { id: PERSON },
      conversation: { id: message.rawConversationId }, value: { action: { type: "Action.Execute", verb, data: { ...action.data, ...data } } } });
  };
  // Open the card, choose the harness and press Load models, then Apply.
  const apply = async (engine: string, data: Row) => {
    assert.equal(await native.onCommand(args), true);
    await submit("model.load", { engine });
    await submit("model.save", { engine, ...data });
    return JSON.stringify(sent.at(-1)!.card);
  };
  const rows = () => (getDb().prepare("SELECT author, data FROM events WHERE event = 'thread_setting_changed' AND slug = ? ORDER BY id").all(slug) as Row[])
    .map((row) => ({ author: row.author, ...JSON.parse(row.data || "{}") }));
  const pins = async () => [await getThreadEngine(slug, SESSION), await getThreadModel(slug, SESSION), await getThreadEffort(slug, SESSION)];
  return { slug, args, controls, apply, rows, pins };
}
const keys = (row: Row) => row.changed.map((change: Row) => change.key).sort();

test("Apply with a harness, a model and an effort writes one row for the harness and model and one for the effort", async () => {
  const f = card();
  await f.apply("codex", { model: "gpt-6.1-terra", effort: "high" });
  assert.deepEqual(await f.pins(), ["codex", "gpt-6.1-terra", "high"]);
  const rows = f.rows();
  assert.equal(rows.length, 2, JSON.stringify(rows));
  for (const row of rows) assert.deepEqual([row.author, row.thread, row.door], [PERSON, SESSION, "command"]);
  assert.ok(keys(rows[0]).includes("runtime.model"), JSON.stringify(rows[0].changed));
  assert.equal(rows[0].changed.find((change: Row) => change.key === "runtime.model").to, "gpt-6.1-terra");
  assert.deepEqual(rows[1].changed.map((change: Row) => [change.key, change.to]), [["runtime.effort", "high"]]);
  // Every setting that moved is in exactly one row.
  const all = rows.flatMap(keys);
  assert.equal(new Set(all).size, all.length);

  // The same Apply again moves nothing: no further row.
  await f.apply("codex", { model: "gpt-6.1-terra", effort: "high" });
  assert.equal(f.rows().length, 2);

  // Only the effort moves: one more row, for the effort alone.
  await f.apply("codex", { model: "gpt-6.1-terra", effort: "low" });
  const after = f.rows();
  assert.equal(after.length, 3);
  assert.deepEqual(after[2].changed.map((change: Row) => [change.key, change.from, change.to]), [["runtime.effort", "high", "low"]]);
});

test("Apply while a turn is running in that session is stored and audited, and says when it applies", async () => {
  // Owner decision of 2026-12-05: a runtime change while the session works is accepted on every
  // door; the running request finishes on what it started with.
  const f = card();
  let start = () => {}, finish = () => {};
  const started = new Promise<void>((resolve) => { start = resolve; });
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const running = f.controls.execute({ message: f.args.message, sessionKey: SESSION, queued: async () => {}, work: async () => { start(); await done; } });
  await started;
  try {
    const answer = await f.apply("codex", { model: "gpt-6.1-terra", effort: "high" });
    assert.doesNotMatch(answer, /Wait for this session/);
    assert.deepEqual(await f.pins(), ["codex", "gpt-6.1-terra", "high"]);
    assert.equal(f.rows().length, 2);
  } finally { finish(); await running; }
});
