// TOOLS-CHAT-WORDING-02 Claude (live QA 2026-12-14): "ask me to approve a plan before you rename
// the file notes.txt" was answered with an `ask_questions` form whose options were Approve and
// Reject, called an approval card. Claude picks a deferred tool by its name and first words, and
// the question tool said "use request_approval" only at its end. Both descriptions now lead with
// the distinction, and a form that is only a sign-off is refused in words, on every chat system
// (the shared store every adapter creates its form through), so the agent corrects itself.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const store = await load("../src/gateway/questions.js");
const { register } = await load("../src/mcp/tools/questions.js");

type Option = { label: string; value: string };
const single = (options: Option[], extra: Record<string, unknown> = {}) => ({
  title: "Rename notes.txt", questions: [{ id: "decision", prompt: "Rename notes.txt to plan.txt?", type: "single", options, ...extra }],
});
const opt = (label: string, value = label.toLowerCase()) => ({ label, value });

test("a single question whose only options are a sign-off is refused with the request_approval remedy", () => {
  for (const options of [
    [opt("Approve"), opt("Reject")],
    [opt("✅ Approve", "approve"), opt("❌ Reject", "reject")],
    [opt("Approve"), opt("Deny"), opt("Cancel")],
    [opt("Go ahead", "go_ahead"), opt("Cancel")],
    [opt("Yes", "approve"), opt("No", "reject")],
    [opt("Allow"), opt("Don't", "dont")],
  ]) {
    assert.throws(() => store.normalizeQuestions(single(options)),
      (error: Error) => error.message === store.APPROVAL_NOT_A_QUESTION, JSON.stringify(options));
  }
  assert.match(store.APPROVAL_NOT_A_QUESTION, /^This is an approval, not a question: call request_approval with the plan or action in `details`/);
});

test("ordinary questions, plain yes/no ones included, are still posted", () => {
  for (const value of [
    single([opt("Yes"), opt("No")]),
    single([opt("Yes"), opt("Cancel")]),
    single([opt("Yes"), opt("No"), opt("Maybe")]),
    single([opt("Approve"), opt("Approve with changes", "changes"), opt("Reject")]),
    single([opt("Approve"), opt("Reject")], { type: "multi" }),
    single([opt("Dark mode", "dark"), opt("Light mode", "light")]),
    single([opt("Approve")]),
    { title: "Two", questions: [
      { id: "go", prompt: "Proceed?", type: "single", options: [opt("Approve"), opt("Reject")] },
      { id: "name", prompt: "New name?", type: "text" },
    ] },
  ]) {
    assert.doesNotThrow(() => store.normalizeQuestions(value), JSON.stringify(value));
  }
});

test("the refusal reaches the agent as an error result and no form is saved", async () => {
  let handler: ((args: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>) | undefined;
  const ctx = {
    origin: "slack_foreground", principalTrusted: true, threadKey: "777.000", channelId: "C_APPROVAL_FORM", slug: "approval-form",
    createdBy: "U_REQUESTER", text: (s: string) => ({ content: [{ type: "text", text: s }] }),
  };
  register({ registerTool(_name: string, _def: unknown, fn: typeof handler) { handler = fn; } }, ctx, {
    post: async (context: Record<string, unknown>, args: unknown) => store.createQuestion(context, args),
  });
  assert.ok(handler, "ask_questions is registered");
  const refused = await handler(single([opt("Approve"), opt("Reject")]));
  assert.equal(refused.isError, true);
  assert.equal(refused.content[0].text, `Could not post questions: ${store.APPROVAL_NOT_A_QUESTION}`);
  assert.deepEqual(store.listPendingQuestions({ channelId: ctx.channelId }), []);
  const asked = await handler(single([opt("Yes"), opt("No")]));
  assert.notEqual(asked.isError, true);
  assert.equal(store.listPendingQuestions({ channelId: ctx.channelId }).length, 1);
});

// The listing golden (test/gateway-tool-listing-base.test.ts holds it equal to tools/list) has
// every chat system's description of both tools.
test("each description leads with the distinction", async () => {
  const base = JSON.parse(await readFile(new URL("./fixtures/gateway-tool-listing-base.json", import.meta.url), "utf8"));
  const tools = Object.entries(base.tools as Record<string, { name: string; description: string }>);
  const questions = tools.filter(([, tool]) => tool.name === "ask_questions");
  const approval = tools.filter(([, tool]) => tool.name === "request_approval");
  assert.ok(questions.length >= 1 && approval.length >= 1, "both tools are listed");
  for (const [key, tool] of questions) {
    assert.ok(tool.description.startsWith("Not for approvals: a yes/no sign-off on your plan or an action (\"approve\", \"confirm before you …\") is request_approval, never a question with Approve/Reject options. Asks the requesting user clarification questions (choices and free-text answers you need to continue)"), key);
  }
  for (const [key, tool] of approval) {
    assert.ok(tool.description.startsWith("Approve, sign off, confirm before you act: ask the user to approve a plan or proposed action before continuing (\"ask me to approve …\", \"confirm before you …\")."), key);
  }
});

test("the manual says it once on each page", async () => {
  const page = (rel: string) => readFile(new URL(`../src/gateway/gateway-usage/${rel}`, import.meta.url), "utf8").then((t) => t.replace(/\s+/g, " "));
  // QST-APPROVAL-NOT-FORM-01 Codex (live 2026-12-14): asked for the approval in plain text without
  // opening references/approvals.md, so the main page's own row has to say it.
  assert.match(await page("SKILL.md"), /\| Get a person's sign-off before you act: they ask for it \("ask me to approve …", "get my OK before …", "confirm with me before you …"\) or you need a yes\/no on a plan \/ action \| `references\/approvals\.md` \| `gateway` → `request_approval` \(the approval card\), then wait for its decision — never a plain-text question, never an `ask_questions` card with Approve\/Reject options \|/);
  assert.match(await page("references/questions.md"), /A sign-off on your own plan or action \("ask me to approve …", "confirm before you …"\) is `request_approval` \(`references\/approvals\.md`\), never a question with Approve\/Reject options\./);
  assert.match(await page("references/approvals.md"), /An `ask_questions` card with Approve\/Reject options is a question form, not an approval: never use one for a sign-off\./);
});
