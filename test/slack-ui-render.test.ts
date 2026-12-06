// The Slack renderer of the neutral card model (src/slack/ui-render.ts): a UiCard (or UiForm) as
// Block Kit, a dialog for a button that opens one, a notice, Slack's limits, and a click or a
// dialog submission decoded against the card that was rendered. The two helpers moved out of
// src/slack/approvals.js are proved to be the very functions the approval cards still call, and
// the fenced preview byte for byte the rule it was.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { uiActionButton, uiCard, uiChoiceField, uiForm, uiLinkButton, uiNotice, uiTextField, UiSubmissionError } = await import("../src/platforms/ui-intent.ts");
const { renderUiBlocks, renderUiDialog, renderUiNoticeBlocks, decodeSlackUiAction, fencedPreview, requesterLabel, SLACK_UI_ACTION_PREFIX } = await import("../src/slack/ui-render.ts");
const approvals = await import("../src/slack/approvals.js");
const { API_PRINCIPAL, agentPrincipal } = await import("../src/config/api-principal.js");

// ── fencedPreview before the move (verbatim), the oracle ───────────────────────────────────────
function legacyFencedPreview(raw: unknown) {
  if (!raw) return "";
  const text = String(raw);
  const safe = text.slice(0, 2800).replaceAll("```", "`​`​`");
  const hidden = text.length - 2800;
  return `\n\`\`\`${safe}\`\`\`${hidden > 0 ? `\n⚠️ _+${hidden} more characters NOT shown above._` : ""}`;
}

test("approvals.js re-exports the one copy of fencedPreview and requesterLabel, unchanged", () => {
  assert.equal(approvals.fencedPreview, fencedPreview);
  assert.equal(approvals.requesterLabel, requesterLabel);
  for (const raw of ["", null, "ls -la", "a```b````c", "x".repeat(2800), "y".repeat(2801), "💡".repeat(1500), "```".repeat(1000)]) {
    assert.equal(fencedPreview(raw), legacyFencedPreview(raw), JSON.stringify(String(raw).slice(0, 20)));
  }
  assert.equal(requesterLabel(API_PRINCIPAL), "An HTTP API run");
  assert.equal(requesterLabel(agentPrincipal("ops-team")), "The agent from #ops-team");
  assert.equal(requesterLabel("U123ABC"), "<@U123ABC>");
});

const general = () => uiCard({
  ref: "req-1", title: "Approve the deploy", text: "Approve the deploy? Yes or no.",
  body: [{ kind: "text", md: "**Bold** and <!channel>" }, { kind: "person", userId: "U0ABC", prefix: "Asked by <!here> " }],
  actions: [uiActionButton({ action: "approval.once", label: "Approve once", style: "primary" }),
    uiActionButton({ action: "approval.deny", label: "Deny", style: "danger" }),
    uiLinkButton({ label: "Open the dashboard", url: "https://gateway.example/activity" })],
});

test("a card is a header, its blocks through mrkdwn, and one actions block", () => {
  const { text, blocks } = renderUiBlocks(general()) as any;
  assert.equal(text, "Approve the deploy? Yes or no.");
  assert.deepEqual(blocks[0], { type: "header", text: { type: "plain_text", text: "Approve the deploy", emoji: true } });
  assert.deepEqual(blocks[1], { type: "section", text: { type: "mrkdwn", text: "*Bold* and &lt;!channel&gt;" } }, "feature Markdown, Slack's control characters escaped");
  assert.deepEqual(blocks[2], { type: "section", text: { type: "mrkdwn", text: "Asked by &lt;!here&gt; <@U0ABC>" } });
  assert.equal(blocks[3].type, "actions");
  assert.equal(blocks.length, 4);
});

test("a button's action_id is cgui:<action>:<index> and its value names the ref and the sealed fields only", () => {
  const { blocks } = renderUiBlocks(general(), { sealed: { s: "sig", n: 2, b: false } }) as any;
  const [once, deny, link] = blocks.at(-1).elements;
  assert.deepEqual(once, { type: "button", action_id: "cgui:approval.once:0", text: { type: "plain_text", text: "Approve once", emoji: true },
    value: JSON.stringify({ r: "req-1", s: "sig", n: 2, b: false }), style: "primary" });
  assert.equal(deny.action_id, "cgui:approval.deny:1");
  assert.equal(deny.style, "danger");
  assert.deepEqual(link, { type: "button", action_id: "cgui::2", text: { type: "plain_text", text: "Open the dashboard", emoji: true }, url: "https://gateway.example/activity" });
  assert.ok(once.action_id.startsWith(SLACK_UI_ACTION_PREFIX) && link.action_id.startsWith(SLACK_UI_ACTION_PREFIX), "one prefix acks every click, links included");
  const bare = renderUiBlocks(uiCard({ title: "T", text: "t", actions: [uiActionButton({ action: "x.go", label: "Go" })] })) as any;
  assert.equal(bare.blocks.at(-1).elements[0].value, "{}", "a card without a ref names none");
});

test("sealed fields are scalars under a plain name, and the value stays within Slack's 2000 characters", () => {
  assert.throws(() => renderUiBlocks(general(), { sealed: { r: "other" } }), TypeError, "the ref is the card's own");
  assert.throws(() => renderUiBlocks(general(), { sealed: { constructor: "x" } as any }), TypeError);
  assert.throws(() => renderUiBlocks(general(), { sealed: { "bad-key": "x" } }), TypeError);
  assert.throws(() => renderUiBlocks(general(), { sealed: { o: { nested: true } } as any }), TypeError);
  const room = 2000 - JSON.stringify({ r: "req-1", v: "" }).length;
  assert.doesNotThrow(() => renderUiBlocks(general(), { sealed: { v: "y".repeat(room) } }));
  assert.throws(() => renderUiBlocks(general(), { sealed: { v: "y".repeat(room + 1) } }), /2000 characters/);
});

test("button and option labels are clipped to 75 characters, never inside a character", () => {
  // 80 characters in 90 UTF-16 units: within the model's own label limits, wider than Slack's.
  const long = "a".repeat(70) + "💡".repeat(10);
  const card = uiCard({ ref: "r1", title: "T", text: "t", fields: [uiChoiceField({ id: "pick", label: "Pick", options: [{ value: "a", label: long }] })],
    actions: [uiActionButton({ action: "x.go", label: long, submitsInputs: true })] });
  const { blocks } = renderUiBlocks(card) as any;
  const label = blocks.at(-1).elements[0].text.text;
  assert.equal(Array.from(label).length, 75);
  assert.equal(label, `${"a".repeat(70)}${"💡".repeat(4)}…`);
  assert.equal(Array.from(blocks[1].element.options[0].text.text as string).length, 75);
});

test("a preview is fenced by the approval rule, escaped, and says how many characters it hid", () => {
  const preview = (text: string, max: number) => (renderUiBlocks(uiCard({ title: "T", text: "t", body: [{ kind: "preview", text, max }] })) as any).blocks[1].text.text;
  assert.equal(preview("rm -rf build", 100), "```rm -rf build```");
  assert.equal(preview("echo <!channel> && a```b", 100), "```echo &lt;!channel&gt; &amp;&amp; a`​`​`b```", "no live broadcast, no early fence close");
  assert.equal(preview("💡".repeat(10) + "abc", 4), "```💡💡💡💡```\n⚠️ _+9 more characters NOT shown above._", "counted in characters");
  // Slack shows at most 3000 characters in a section; the approval rule's 2800 applies, and an
  // escaped preview is cut further until it fits, every hidden character counted.
  const wide = preview("<".repeat(4000), 4000);
  assert.ok(wide.length <= 3000);
  const shown = (wide.match(/&lt;/g) || []).length;
  assert.match(wide, new RegExp(`\\+${4000 - shown} more characters NOT shown above`));
  assert.equal(preview("z".repeat(3000), 4000), legacyFencedPreview("z".repeat(3000)).slice(1));
});

test("a person is a Slack mention, the API and agent principals are named, anything else is someone", () => {
  const person = (userId: string) => (renderUiBlocks(uiCard({ title: "T", text: "t", body: [{ kind: "person", userId, suffix: " asked" }] })) as any).blocks[1].text.text;
  assert.equal(person("W012AB"), "<@W012AB> asked");
  assert.equal(person(API_PRINCIPAL), "An HTTP API run asked");
  assert.equal(person(agentPrincipal("ops")), "The agent from #ops asked");
  assert.equal(person("U1> <!channel"), "someone asked", "never raw markup");
  assert.equal(person("29:teams-user"), "someone asked");
});

test("facts are section fields, ten to a section, escaped", () => {
  const items = Array.from({ length: 12 }, (_, at) => [`Key ${at}`, at === 0 ? "<@U1>" : `v${at}`] as [string, string]);
  const { blocks } = renderUiBlocks(uiCard({ title: "T", text: "t", body: [{ kind: "facts", items }] })) as any;
  assert.equal(blocks[1].fields.length, 10);
  assert.equal(blocks[2].fields.length, 2);
  assert.deepEqual(blocks[1].fields[0], { type: "mrkdwn", text: "*Key 0*\n&lt;@U1&gt;" });
  // Escaping multiplies "&" and "<" fivefold; the cut lands between escaped characters, never inside one.
  const wide = (renderUiBlocks(uiCard({ title: "T", text: "t", body: [{ kind: "facts", items: [["<".repeat(400), "&".repeat(4000)]] }] })) as any).blocks[1].fields[0].text;
  assert.ok(wide.length <= 2000);
  const [label, value] = wide.split("\n");
  assert.match(label, /^\*(&lt;)+…\*$/);
  assert.match(value, /^(&amp;)+…$/, "no half entity before the ellipsis");
});

test("a card with no blocks and no inputs shows its plain text; an error line is plain text; a notice has nothing to click", () => {
  const { blocks } = renderUiBlocks(uiNotice("Done", "Approved by <@U1> & co.")) as any;
  assert.deepEqual(blocks[1], { type: "section", text: { type: "plain_text", text: "Approved by <@U1> & co.", emoji: true } });
  const errored = renderUiBlocks(general(), { error: "Not allowed." }) as any;
  assert.deepEqual(errored.blocks[1], { type: "section", text: { type: "plain_text", text: "⚠️ Not allowed.", emoji: true } });
  const notice = renderUiNoticeBlocks({ title: "Answered", text: "Thanks <!channel>" }) as any;
  assert.equal(notice.text, "Thanks &lt;!channel&gt;");
  assert.deepEqual(notice.blocks.map((item: any) => item.type), ["header", "section"]);
  assert.equal(notice.blocks[1].text.type, "plain_text");
  const long = renderUiNoticeBlocks({ title: "T", text: `${"a".repeat(2990)}\n${"b".repeat(1000)}` }) as any;
  assert.deepEqual(long.blocks.slice(1).map((item: any) => item.text.text.length), [2990, 1000], "split at the line break, under the section limit");
  // A notice is no model-made card: its text has no length limit of its own, so Slack's is enforced here too.
  assert.throws(() => renderUiNoticeBlocks({ title: "T", text: "a".repeat(200000) }), /at most 50 blocks/);
  assert.equal(renderUiNoticeBlocks({ title: "T", text: "a".repeat(49 * 3000) }).blocks.length, 50);
});

const formCard = () => uiCard({
  ref: "q-7", title: "Two questions", text: "Pick a colour and say why.",
  fields: [uiChoiceField({ id: "colour", label: "Colour", required: true, options: [{ value: "red", label: "Red" }, { value: "blue", label: "Blue" }], selected: ["blue"] }),
    uiChoiceField({ id: "sizes", label: "Sizes", multi: true, options: Array.from({ length: 12 }, (_, at) => ({ value: `s${at}`, label: `Size ${at}` })), selected: ["s1", "s3"] }),
    uiTextField({ id: "why", label: "Why", multiline: true, maxLength: 8000, value: "because" })],
  actions: [uiActionButton({ action: "questions.submit", label: "Submit", style: "primary", submitsInputs: true }),
    uiActionButton({ action: "questions.cancel", label: "Cancel" })],
});

test("inputs are input blocks inline in the message, with Slack's element for each", () => {
  const { blocks } = renderUiBlocks(formCard()) as any;
  const inputs = blocks.filter((item: any) => item.type === "input");
  assert.deepEqual(inputs.map((item: any) => [item.block_id, item.element.type, item.element.action_id, item.optional]), [
    ["cgui:in:colour", "radio_buttons", "colour", false], ["cgui:in:sizes", "multi_static_select", "sizes", true], ["cgui:in:why", "plain_text_input", "why", true]]);
  assert.deepEqual(inputs[0].element.initial_option, { text: { type: "plain_text", text: "Blue", emoji: true }, value: "blue" });
  assert.deepEqual(inputs[1].element.initial_options.map((item: any) => item.value), ["s1", "s3"]);
  assert.equal(inputs[2].element.max_length, 3000, "Slack's text input limit");
  assert.equal(inputs[2].element.initial_value, "because");
  const capped = renderUiBlocks(uiCard({ ref: "q-9", title: "T", text: "t", fields: [uiTextField({ id: "c", label: "C", maxLength: 10, value: "💡".repeat(50) })],
    actions: [uiActionButton({ action: "x.go", label: "Go", submitsInputs: true })] })) as any;
  assert.equal(capped.blocks[1].element.max_length, 10);
  assert.equal(capped.blocks[1].element.initial_value, "💡".repeat(10), "a prefilled answer within the input's own limit, cut between characters");
  const form = uiForm({ ref: "q-8", title: "Q", text: "Q?", fields: [uiTextField({ id: "a", label: "A" })], actions: [{ id: "submit", label: "Send", primary: true, submitsInputs: true }] });
  assert.equal((renderUiBlocks(form) as any).blocks.at(-1).elements[0].action_id, "cgui:submit:0", "a form renders as its card");
});

test("a button that opens a dialog keeps the inputs out of the message and in the modal view", () => {
  const card = uiCard({ ref: "a-1", title: "A permission request with a long title", text: "Comment on it.",
    body: [{ kind: "text", md: "Say what should change." }],
    fields: [uiTextField({ id: "comment", label: "Comment", required: true, multiline: true })],
    actions: [uiActionButton({ action: "approval.deny", label: "Deny" }), uiActionButton({ action: "approval.comment", label: "Comment", opens: "dialog", submitsInputs: true })] });
  const { blocks } = renderUiBlocks(card, { sealed: { s: "x" } }) as any;
  assert.equal(blocks.some((item: any) => item.type === "input"), false);
  assert.equal(renderUiBlocks(card, { inputs: "inline" }).blocks.some((item: any) => item.type === "input"), true, "the plan can put them inline");
  const view = renderUiDialog(card, { action: "approval.comment", sealed: { s: "x" } }) as any;
  assert.equal(view.type, "modal");
  assert.equal(view.callback_id, "cgui:approval.comment:1");
  assert.equal(view.private_metadata, blocks.at(-1).elements[1].value, "the dialog carries what its button carried");
  assert.equal(Array.from(view.title.text as string).length, 24);
  assert.deepEqual(view.blocks.map((item: any) => item.type), ["header", "section", "input"], "the full title, the body, the inputs");
  assert.equal(view.submit.text, "Comment");
  assert.throws(() => renderUiDialog(card, { action: "approval.deny" }), TypeError, "a button that opens no dialog");
});

test("a card whose inputs are only in a dialog still shows its text, and no message button can submit them", () => {
  const field = uiTextField({ id: "answer", label: "Answer", required: true });
  const card = uiCard({ ref: "x-1", title: "Reply", text: "Say what to do next.", fields: [field],
    actions: [uiActionButton({ action: "x.skip", label: "Skip" }), uiActionButton({ action: "x.more", label: "Answer", opens: "dialog", submitsInputs: true })] });
  const { blocks } = renderUiBlocks(card) as any;
  assert.deepEqual(blocks.map((item: any) => item.type), ["header", "section", "actions"]);
  assert.deepEqual(blocks[1].text, { type: "plain_text", text: "Say what to do next.", emoji: true });
  assert.deepEqual((renderUiBlocks(card, { inputs: "inline" }) as any).blocks.map((item: any) => item.type), ["header", "input", "actions"], "inline inputs explain themselves");
  const stranded = uiCard({ ref: "x-2", title: "Reply", text: "t", fields: [field],
    actions: [uiActionButton({ action: "x.send", label: "Send", submitsInputs: true }), uiActionButton({ action: "x.more", label: "More", opens: "dialog" })] });
  assert.throws(() => renderUiBlocks(stranded), /only its dialog shows/, "Send would submit an empty form");
  assert.doesNotThrow(() => renderUiBlocks(stranded, { inputs: "inline" }));
});

test("Slack's 50-block limit of a message is enforced: overflow throws", () => {
  const body = Array.from({ length: 25 }, (_, at) => ({ kind: "text" as const, md: `${at}${"w".repeat(2000)}\n${"x".repeat(1990)}` }));
  assert.throws(() => renderUiBlocks(uiCard({ title: "T", text: "t", body })), /at most 50 blocks/);
  assert.equal(renderUiBlocks(uiCard({ title: "T", text: "t", body: body.slice(0, 24) })).blocks.length, 49);
});

// A Bolt body as Slack would send it for a click on the rendered element, the inputs filled in.
function clickBody(element: any, values: Record<string, any> = {}) {
  return { type: "block_actions", user: { id: "U9" }, actions: [{ type: "button", action_id: element.action_id, block_id: "b", value: element.value }], state: { values } };
}
const filled = {
  "cgui:in:colour": { colour: { type: "radio_buttons", selected_option: { value: "red" } } },
  "cgui:in:sizes": { sizes: { type: "multi_static_select", selected_options: [{ value: "s0" }, { value: "s2" }] } },
  "cgui:in:why": { why: { type: "plain_text_input", value: "it is warm" } },
  "other-block": { other: { type: "plain_text_input", value: "ignored" } },
};

test("a click decodes to its action, ref, sealed fields and inputs, checked against the card", () => {
  const card = formCard();
  const [submit, cancel] = (renderUiBlocks(card, { sealed: { s: "sig" } }) as any).blocks.at(-1).elements;
  const raw = decodeSlackUiAction(clickBody(submit, filled));
  assert.deepEqual(raw, { action: "questions.submit", index: 0, ref: "q-7", data: { s: "sig" }, source: "message",
    values: { colour: "red", sizes: ["s0", "s2"], why: "it is warm" } }, "only this renderer's input blocks");
  assert.deepEqual(decodeSlackUiAction(clickBody(submit, filled), card)?.values, { colour: ["red"], sizes: ["s0", "s2"], why: ["it is warm"] });
  assert.deepEqual(decodeSlackUiAction(clickBody(cancel, filled), card)?.values, {}, "an action that submits no inputs carries none");
  const offCard = { ...filled, "cgui:in:colour": { colour: { type: "radio_buttons", selected_option: { value: "green" } } } };
  assert.throws(() => decodeSlackUiAction(clickBody(submit, offCard), card), UiSubmissionError, "a choice the card does not offer");
  const other = uiCard({ ...card, ref: "q-8" });
  assert.throws(() => decodeSlackUiAction(clickBody(submit, filled), other), /another request/);
  assert.throws(() => decodeSlackUiAction(clickBody({ ...submit, action_id: "cgui:questions.skip:0" }), card), /does not offer/);
});

test("a click is decoded as the very button clicked: its position must hold that action", () => {
  const card = uiCard({ ref: "g-1", title: "T", text: "t", fields: [uiTextField({ id: "note", label: "Note" })],
    actions: [uiActionButton({ action: "x.go", label: "Go plain" }), uiActionButton({ action: "x.go", label: "Go with inputs", submitsInputs: true })] });
  const [plainGo, withInputs] = (renderUiBlocks(card) as any).blocks.at(-1).elements;
  const typed = { "cgui:in:note": { note: { type: "plain_text_input", value: "keep it" } } };
  assert.deepEqual(decodeSlackUiAction(clickBody(withInputs, typed), card)?.values, { note: ["keep it"] }, "the second button submits the typed answer");
  assert.deepEqual(decodeSlackUiAction(clickBody(plainGo, typed), card)?.values, {});
  assert.equal(decodeSlackUiAction(clickBody(withInputs, typed), card)?.index, 1);
  assert.throws(() => decodeSlackUiAction(clickBody({ ...withInputs, action_id: "cgui:x.go:7" }, typed), card), /does not offer/, "a position past the card");
  const mixed = uiCard({ ref: "g-2", title: "T", text: "t", actions: [uiActionButton({ action: "x.go", label: "Go" }), uiLinkButton({ label: "Open", url: "https://gateway.example/" })] });
  const [go] = (renderUiBlocks(mixed) as any).blocks.at(-1).elements;
  assert.throws(() => decodeSlackUiAction(clickBody({ ...go, action_id: "cgui:x.go:1" }), mixed), /does not offer/, "a link's position holds no action");
});

test("a dialog submission decodes like the click of the button that opened it", () => {
  const card = uiCard({ ref: "a-1", title: "T", text: "t", fields: [uiTextField({ id: "comment", label: "Comment", required: true })],
    actions: [uiActionButton({ action: "approval.comment", label: "Comment", opens: "dialog" })] });
  const view = renderUiDialog(card, { action: "approval.comment", sealed: { n: 4 } });
  const body = { type: "view_submission", user: { id: "U9" }, view: { callback_id: view.callback_id, private_metadata: view.private_metadata,
    state: { values: { "cgui:in:comment": { comment: { type: "plain_text_input", value: "Use staging" } } } } } };
  assert.deepEqual(decodeSlackUiAction(body, card), { action: "approval.comment", index: 0, ref: "a-1", data: { n: 4 }, source: "dialog", values: { comment: ["Use staging"] } });
  // A dialog submission names a button that opens a dialog, never a message button of the same action.
  const twin = uiCard({ ref: "a-2", title: "T", text: "t", fields: [uiTextField({ id: "comment", label: "Comment" })],
    actions: [uiActionButton({ action: "approval.comment", label: "Quick" }), uiActionButton({ action: "approval.comment", label: "Comment", opens: "dialog" })] });
  const opened = renderUiDialog(twin, { action: "approval.comment" });
  assert.equal(opened.callback_id, "cgui:approval.comment:1");
  const submitted = (callbackId: string) => ({ type: "view_submission", view: { callback_id: callbackId, private_metadata: opened.private_metadata, state: { values: {} } } });
  assert.equal(decodeSlackUiAction(submitted(opened.callback_id), twin)?.index, 1);
  assert.throws(() => decodeSlackUiAction(submitted("cgui:approval.comment:0"), twin), /does not offer/);
});

test("a link click, another module's action and other payloads decode to nothing; a damaged one is refused", () => {
  const [, , link] = (renderUiBlocks(general()) as any).blocks.at(-1).elements;
  assert.equal(decodeSlackUiAction(clickBody(link)), null, "a link needs only its ack");
  assert.equal(decodeSlackUiAction(clickBody({ action_id: "cg_approve_once", value: "id" })), null);
  assert.equal(decodeSlackUiAction({ type: "shortcut" }), null);
  assert.equal(decodeSlackUiAction(null), null);
  assert.throws(() => decodeSlackUiAction(clickBody({ action_id: "cgui:Bad Action:0", value: "{}" })), UiSubmissionError);
  assert.throws(() => decodeSlackUiAction(clickBody({ action_id: "cgui:x.go:0", value: "not json" })), UiSubmissionError);
  assert.throws(() => decodeSlackUiAction(clickBody({ action_id: "cgui:x.go:0", value: JSON.stringify({ r: 5 }) })), UiSubmissionError);
  const extra = decodeSlackUiAction(clickBody({ action_id: "cgui:x.go:0", value: JSON.stringify({ r: "a", ok: 1, nested: { x: 1 }, "bad-key": 2 }) }));
  assert.deepEqual(extra?.data, { ok: 1 }, "only plain scalar fields come back");
});
