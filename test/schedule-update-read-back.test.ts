// `schedules` action `update` answers with a read-back of the STORED task (id, title, when, the
// stored prompt), read from the saved row, so the agent's reply is a read-back without a second
// `list` call.
import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { register, storedReadBack } = await load("../src/mcp/tools/schedules.js");
const { addSchedule, listForChannel } = await load("../src/config/schedules.js");

type Handler = (args: Record<string, unknown>) => Promise<string>;
function tools() {
  const registry = new Map<string, { spec: { inputSchema: z.ZodRawShape; description?: string }; handler: Handler }>();
  register({ registerTool: (name: string, spec: never, handler: Handler) => registry.set(name, { spec, handler }) },
    { channelId: "C_READBACK", slug: "readback", createdBy: "U_OWNER", requireAdmin: async () => false, text: (value: string) => value });
  const { spec, handler } = registry.get("schedules")!;
  return { call: (args: Record<string, unknown>) => handler(z.object(spec.inputSchema).parse(args) as Record<string, unknown>), description: spec.description || "" };
}
const fixture = () => addSchedule({ channelId: "C_READBACK", slug: "readback", createdBy: "U_OWNER", cron: "0 9 * * *", prompt: "Summarise the inbox.", description: "Inbox digest", notify: "none" });

test("a prompt edit answers with the stored id, title, schedule and the full stored prompt", async () => {
  const { call } = tools();
  const s = fixture();
  const revised = "Summarise the inbox. Also list unread invoices.";
  const answer = await call({ action: "update", id: s.id, expected_prompt: s.prompt, prompt: revised });
  assert.match(answer, /^Updated /);
  assert.match(answer, /Stored now \(read back from the saved task; report these values as stored\):/);
  assert.match(answer, new RegExp(`- id: ${s.id} \\[on\\]`));
  assert.match(answer, /- title: "Inbox digest"/);
  assert.match(answer, /- when: cron `0 9 \* \* \*` · next run /);
  const stored = listForChannel("C_READBACK").find((row: { id: string }) => row.id === s.id);
  assert.ok(answer.includes(`- prompt: ${JSON.stringify(stored.prompt)}`), "the prompt shown is the stored one");
  assert.match(answer, /Every field this call did not set is as it was\.$/);
});

test("an option-only update counts the unchanged prompt instead of repeating it", async () => {
  const { call } = tools();
  const s = fixture();
  const answer = await call({ action: "update", id: s.id, execution_visibility: "silent" });
  assert.match(answer, /- prompt: unchanged \(20 characters\)/);
  assert.ok(!answer.includes("Summarise the inbox."));
});

test("a long stored prompt is cut at 1500 characters with the rest counted", () => {
  const prompt = "x".repeat(1600);
  const text = storedReadBack({ id: "s1", enabled: false, cron: "0 9 * * *", prompt, description: "" }, { promptChanged: true });
  assert.match(text, /- id: s1 \[off\]/);
  assert.match(text, /- title: \(none\)/);
  assert.ok(text.includes(`"${"x".repeat(1500)}… (100 more characters)"`));
});

test("the update action's description says its answer is the read-back", () => {
  assert.match(tools().description, /The answer reads the saved task back \(id, title, when, the stored prompt\): report those values as stored\./);
});
