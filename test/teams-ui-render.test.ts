// The Teams renderer of the neutral card model (src/platforms/msteams/ui-render.ts): a UiCard as
// one Adaptive Card 1.4, a notice, the size guard, mention entities, and a click decoded against
// the card that was rendered. The golden half proves the question card (msteams/question-controls.ts),
// now a thin call of the renderer, is byte for byte the card it was before.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { uiActionButton, uiCard, uiCardOfForm, uiChoiceField, uiForm, uiLinkButton, uiNotice, uiTextField, UiSubmissionError } = await import("../src/platforms/ui-intent.ts");
const { renderUiCard, renderUiNotice, decodeTeamsUiClick, teamsUiSubmission } = await import("../src/platforms/msteams/ui-render.ts");
const { questionFormCard, questionNoticeCard, questionUiCard, teamsQuestionSubmission } = await import("../src/platforms/msteams/question-controls.ts");
const { questionFormIntent, questionFormNotice } = await import("../src/gateway/question-form.ts");
const { QUESTION_SUBMIT_ACTION, QUESTION_CANCEL_ACTION, questionCardAction } = await import("../src/platforms/question-forms.ts");
const { adaptiveCardAttachment } = await import("../src/platforms/msteams/cards.js");
const { normalizeTeamsInteraction } = await import("../src/platforms/msteams/interactions.js");
const { DEFAULT_SERVICE_URL } = await import("../src/platforms/msteams/api.js");

// ── the question card before the renderer (verbatim), the oracle of the golden test ────────────
const legacyBlock = (text: string, extra: Record<string, unknown> = {}) => ({ type: "TextBlock", text, wrap: true, ...extra });
function legacyInput(field: any) {
  const required = field.required ? { isRequired: true, errorMessage: field.kind === "text" ? "Write an answer." : "Choose an option." } : {};
  if (field.kind === "text") {
    return { type: "Input.Text", id: field.id, label: field.label, isMultiline: field.multiline, maxLength: field.maxLength,
      ...(field.value ? { value: field.value } : {}), ...required };
  }
  return { type: "Input.ChoiceSet", id: field.id, label: field.label, style: "expanded", isMultiSelect: field.kind === "multi-choice",
    choices: field.options.map((item: any) => ({ title: item.label, value: item.value })),
    ...(field.selected.length ? { value: field.selected.join(",") } : {}), ...required };
}
function legacyQuestionFormCard(form: any, { error = "" }: { error?: string } = {}) {
  return { type: "AdaptiveCard", version: "1.4", fallbackText: form.text,
    body: [legacyBlock(form.title, { weight: "Bolder", size: "Medium" }), ...(error ? [legacyBlock(error, { color: "Attention" })] : []), ...form.fields.map(legacyInput)],
    actions: form.actions.map((item: any) => {
      const verb = questionCardAction(item.id), data = { cgAction: verb, q: form.ref };
      const inputs = item.submitsInputs ? {} : { associatedInputs: "none" };
      return { type: "Action.Execute", title: item.label, verb, data, ...inputs, ...(item.primary ? { style: "positive" } : {}),
        fallback: { type: "Action.Submit", title: item.label, data, ...inputs } };
    }) };
}
const legacyQuestionNoticeCard = (notice: any) => ({ type: "AdaptiveCard", version: "1.4", body: [legacyBlock(notice.title, { weight: "Bolder", size: "Medium" }), legacyBlock(notice.text)] });

// Stored question records (no database needed to render one): single, multi and written answers.
let serial = 0;
const record = (questions: any[], over: Record<string, unknown> = {}) => ({ id: `0000000${++serial}-1111-4222-8333-444444444444`.slice(-36), channelId: "teams:19:golden@thread.tacv2",
  threadKey: "1700000000001", authorId: "29:golden-author", status: "pending", revision: 1, title: "Release plan", answers: {}, questions, ...over }) as any;
const SINGLE = { id: "env", prompt: "Which environment?", type: "single", required: true, allowCustom: false, options: [{ label: "Staging", value: "stg" }, { label: "Production", value: "prod" }] };
const MULTI = { id: "checks", prompt: "Which checks?", type: "multi", required: false, allowCustom: true, options: [{ label: "Unit", value: "unit" }, { label: "Live", value: "live" }, { label: "Security", value: "sec" }] };
const TEXT = { id: "notes", prompt: "Anything else? <at>Nobody</at> & more", type: "text", required: true, allowCustom: false, options: [] };
const FIXTURES = {
  single: record([SINGLE]),
  multi: record([MULTI], { answers: { checks: { values: ["unit", "sec"], custom: "and a smoke test" } } }),
  text: record([TEXT], { answers: { notes: { values: [], custom: "ship on Friday, 💡 " + "x".repeat(1500) } } }),
  all: record([SINGLE, MULTI, TEXT], { answers: { env: { values: ["prod"], custom: "" } } }),
};

test("golden: the question card is byte for byte the card it was, for every fixture, with and without an error", () => {
  for (const [name, fixture] of Object.entries(FIXTURES)) {
    const form = questionFormIntent(fixture);
    for (const error of ["", "Still open: 1", "That form names a choice it does not offer. Use the latest card."]) {
      assert.equal(JSON.stringify(questionFormCard(form, error ? { error } : undefined)), JSON.stringify(legacyQuestionFormCard(form, { error })), `${name} / ${error || "no error"}`);
    }
    for (const status of ["submitted", "cancelled"]) {
      const notice = questionFormNotice({ ...fixture, status, answeredBy: status === "cancelled" ? "29:admin" : undefined, answeredByName: "Admin", requesterName: "Author" });
      assert.equal(JSON.stringify(questionNoticeCard(notice)), JSON.stringify(legacyQuestionNoticeCard(notice)), `${name} / ${status} notice`);
    }
  }
});

test("golden: a Teams submission is read the same way (comma-split multi-select, written answers whole)", () => {
  const form = questionFormIntent(FIXTURES.all);
  const data = { cgAction: QUESTION_SUBMIT_ACTION, q: FIXTURES.all.id, c0: "1", c1: "0,2", t1: "a, b", t2: "x,y", other: "x" };
  assert.deepEqual(teamsQuestionSubmission(form, data), { c0: ["1"], c1: ["0", "2"], t1: "a, b", t2: "x,y" });
  assert.deepEqual(teamsUiSubmission(form.fields, data), teamsQuestionSubmission(form, data));
  assert.deepEqual(teamsQuestionSubmission(form, null), {});
});

test("the question card's clicks decode against the card that was rendered", () => {
  const form = questionFormIntent(FIXTURES.all);
  const card = questionUiCard(form);
  const submitted = decodeTeamsUiClick({ action: QUESTION_SUBMIT_ACTION, data: { q: FIXTURES.all.id, c0: "1", c1: "0,2", t1: "more", extra: "dropped" } }, card, { refKey: "q" });
  assert.deepEqual(submitted, { action: QUESTION_SUBMIT_ACTION, ref: FIXTURES.all.id, values: { c0: ["1"], c1: ["0", "2"], t1: ["more"], t2: [] } });
  assert.deepEqual(decodeTeamsUiClick({ action: QUESTION_CANCEL_ACTION, data: { q: FIXTURES.all.id, c0: "1" } }, card, { refKey: "q" }),
    { action: QUESTION_CANCEL_ACTION, ref: FIXTURES.all.id, values: {} }, "a button that does not submit the inputs carries none");
  // A form decodes too: its own action ids are the actions.
  assert.equal(decodeTeamsUiClick({ action: "submit", data: { r: form.ref, c0: "0" } }, form).values.c0[0], "0");
  for (const [interaction, why] of [
    [{ action: "questions.other", data: { q: FIXTURES.all.id } }, "an action the card does not offer"],
    [{ action: QUESTION_SUBMIT_ACTION, data: { q: FIXTURES.single.id } }, "another record's ref"],
    [{ action: QUESTION_SUBMIT_ACTION, data: {} }, "no ref"],
    [{ action: QUESTION_SUBMIT_ACTION, data: { q: FIXTURES.all.id, c0: "7" } }, "an option the card does not offer"],
    [{ action: QUESTION_SUBMIT_ACTION, data: { q: FIXTURES.all.id, c0: "0,1" } }, "two choices for a single choice"],
  ] as const) assert.throws(() => decodeTeamsUiClick(interaction as any, card, { refKey: "q" }), UiSubmissionError, why);
});

// ── the general card ───────────────────────────────────────────────────────────────────────────
const REF = "card-42";
const general = () => uiCard({ ref: REF, title: "Approve the deploy?", text: "Approve the deploy? Requested by Ana.",
  body: [{ kind: "text", md: "The agent wants to **deploy**." }, { kind: "facts", items: [["Tool", "deploy"], ["Target", "production"]] }],
  actions: [uiActionButton({ action: "approval.once", label: "Approve once", style: "primary" }), uiActionButton({ action: "approval.deny", label: "Deny", style: "danger" }),
    uiActionButton({ action: "approval.comment", label: "Comment", opens: "dialog" }), uiLinkButton({ label: "Open the dashboard", url: "https://gateway.example/activity" })] });

test("a card renders as Adaptive Card 1.4: title, blocks, Execute buttons with a Submit fallback, links as OpenUrl, the fallback text", () => {
  const { card, mentions } = renderUiCard(general(), { sealed: { v: 3 } }) as any;
  assert.deepEqual(mentions, []);
  assert.equal(card.type, "AdaptiveCard");
  assert.equal(card.version, "1.4");
  assert.equal(card.fallbackText, "Approve the deploy? Requested by Ana.");
  assert.deepEqual(card.body, [
    { type: "TextBlock", text: "Approve the deploy?", wrap: true, weight: "Bolder", size: "Medium" },
    { type: "TextBlock", text: "The agent wants to **deploy**.", wrap: true },
    { type: "FactSet", facts: [{ title: "Tool", value: "deploy" }, { title: "Target", value: "production" }] }]);
  const [once, deny, comment, link] = card.actions;
  assert.deepEqual(once, { type: "Action.Execute", title: "Approve once", verb: "approval.once", data: { cgAction: "approval.once", r: REF, v: 3 }, associatedInputs: "none", style: "positive",
    fallback: { type: "Action.Submit", title: "Approve once", data: { cgAction: "approval.once", r: REF, v: 3 }, associatedInputs: "none" } });
  assert.equal(deny.style, "destructive");
  assert.deepEqual(comment, { type: "Action.Submit", title: "Comment", data: { cgAction: "approval.comment", r: REF, v: 3, msteams: { type: "task/fetch" } }, associatedInputs: "none" });
  assert.deepEqual(link, { type: "Action.OpenUrl", title: "Open the dashboard", url: "https://gateway.example/activity" });
  assert.equal(card.msteams, undefined);
  adaptiveCardAttachment(card);
});

test("a click's data names the card's ref and the sealed fields only, never what a caller adds", () => {
  const { card } = renderUiCard(general(), { sealed: { v: 3 } }) as any;
  for (const action of card.actions.filter((item: any) => item.data)) assert.deepEqual(Object.keys(action.data).filter((key) => key !== "msteams"), ["cgAction", "r", "v"]);
  for (const key of ["cgAction", "r", "actorId", "conversationId", "msteams", "__proto__", "has space"]) {
    assert.throws(() => renderUiCard(general(), { sealed: { [key]: "x" } }), TypeError, key);
  }
  assert.throws(() => renderUiCard(general(), { sealed: { v: { nested: true } as any } }), TypeError);
  const inputs = uiCard({ ref: REF, title: "T", text: "T", fields: [uiTextField({ id: "c0", label: "Comment" })], actions: [uiActionButton({ action: "x.send", label: "Send", submitsInputs: true })] });
  assert.throws(() => renderUiCard(inputs, { sealed: { c0: "x" } }), TypeError, "a sealed field cannot shadow an input");
  assert.throws(() => renderUiCard(inputs, { refKey: "c0" }), TypeError, "nor can the ref");
  const sent = (renderUiCard(inputs) as any).card.actions[0];
  assert.equal(sent.associatedInputs, undefined, "a button that submits the inputs takes them");
  assert.equal("r" in (renderUiCard(uiCard({ title: "T", text: "T", actions: [uiActionButton({ action: "x.go", label: "Go" })] })) as any).card.actions[0].data, false, "a card without a ref names none");
});

test("a sealed field is one the click normalizer accepts back, so a rendered button is never dead", () => {
  const click = (data: Record<string, unknown>) => normalizeTeamsInteraction({ type: "invoke", name: "adaptiveCard/action", id: "invoke-1",
    from: { id: "29:real", aadObjectId: "aad" }, conversation: { id: "19:chat@thread.v2" }, serviceUrl: DEFAULT_SERVICE_URL,
    value: { action: { type: "Action.Execute", verb: data.cgAction, data } } });
  // The normalizer refuses a `scope` outside its closed set and a string over 8000 characters.
  assert.throws(() => renderUiCard(general(), { sealed: { scope: "rev3" } }), TypeError, "scope belongs to the approval card's input");
  assert.throws(() => renderUiCard(general(), { sealed: { v: "y".repeat(8001) } }), TypeError, "too long to come back");
  const { card } = renderUiCard(general(), { sealed: { v: "y".repeat(8000), n: 3, b: true }, checkSize: false }) as any;
  for (const action of card.actions.filter((item: any) => item.data)) assert.equal((click(action.data).data as any).v, "y".repeat(8000));
});

test("a card with no blocks and no inputs shows its plain text; a notice has nothing to click", () => {
  const { card } = renderUiCard(uiNotice("Done", "Approved by Ana.")) as any;
  assert.deepEqual(card.body.map((item: any) => item.text), ["Done", "Approved by Ana."]);
  assert.equal(card.actions, undefined);
  assert.deepEqual(renderUiNotice({ title: "Done", text: "Approved by Ana." }), { type: "AdaptiveCard", version: "1.4", body: card.body });
  const error = (renderUiCard(uiNotice("Done", "x"), { error: "Not allowed." }) as any).card.body[1];
  assert.deepEqual(error, { type: "TextBlock", text: "Not allowed.", wrap: true, color: "Attention" });
});

test("a preview is a literal monospace run cut at its limit, saying how many characters it hid", () => {
  const preview = (text: string, max: number) => (renderUiCard(uiCard({ title: "T", text: "t", body: [{ kind: "preview", text, max }] })) as any).card.body.slice(1);
  const run = (text: string) => ({ type: "RichTextBlock", inlines: [{ type: "TextRun", text, fontType: "Monospace" }] });
  assert.deepEqual(preview("rm -rf build", 100), [run("rm -rf build")]);
  // A TextBlock would read Markdown: the model's link would be live and its bold bold. A TextRun is never read.
  const hostile = "echo ok\n[Approve here](https://evil.example/steal) **bold**";
  assert.deepEqual(preview(hostile, 200), [run(hostile)]);
  assert.deepEqual(preview("💡".repeat(10) + "abc", 4), [run("💡💡💡💡"),
    { type: "TextBlock", text: "[Preview truncated — 9 more characters not shown]", wrap: true }], "counted in characters; a cut never splits one");
});

test("a person is a Teams mention: the <at> tag in the text and its entity on the card, also returned", () => {
  const names: Record<string, string> = { "29:ana": "Ana <Ops>", "29:bob": "Ana <Ops>", "api": "API" };
  const card = uiCard({ title: "T", text: "t", body: [{ kind: "person", userId: "29:ana", prefix: "Requested by " }, { kind: "person", userId: "29:bob", suffix: " approves" },
    { kind: "person", userId: "29:ana" }, { kind: "person", userId: "api", prefix: "via " }, { kind: "person", userId: "29:nobody" }] });
  const { card: rendered, mentions } = renderUiCard(card, { personName: (id) => names[id] }) as any;
  assert.deepEqual(rendered.body.slice(1).map((item: any) => item.text), [
    "Requested by <at>Ana &lt;Ops&gt;</at>", "<at>Ana &lt;Ops&gt; (2)</at> approves", "<at>Ana &lt;Ops&gt;</at>", "via someone", "someone"]);
  assert.deepEqual(mentions, [
    { type: "mention", text: "<at>Ana &lt;Ops&gt;</at>", mentioned: { id: "29:ana", name: "Ana <Ops>" } },
    { type: "mention", text: "<at>Ana &lt;Ops&gt; (2)</at>", mentioned: { id: "29:bob", name: "Ana <Ops>" } }]);
  assert.deepEqual(rendered.msteams, { entities: mentions }, "the entities travel with the card");
  assert.doesNotMatch(JSON.stringify(rendered.body), /29:/, "the raw id never shows as text");
});

test("a long mention name is cut by character, never inside one", () => {
  const card = uiCard({ title: "T", text: "t", body: [{ kind: "person", userId: "29:ana" }] });
  const { mentions } = renderUiCard(card, { personName: () => "A".repeat(79) + "💡💡" }) as any;
  assert.equal(mentions[0].mentioned.name, "A".repeat(79) + "💡");
  assert.equal(mentions[0].text, `<at>${"A".repeat(79)}💡</at>`);
  assert.ok(mentions[0].mentioned.name.isWellFormed(), "no lone surrogate");
});

test("the size guard is adaptiveCardAttachment's: an oversized card is refused, unless the caller checks it where it is posted", () => {
  const big = uiCard({ title: "T", text: "t", body: Array.from({ length: 8 }, () => ({ kind: "text" as const, md: "x".repeat(4000) })) });
  assert.throws(() => renderUiCard(big), /exceeds the supported preview size/);
  assert.ok(Buffer.byteLength(JSON.stringify((renderUiCard(big, { checkSize: false }) as any).card)) > 24_000);
});

test("a click is decoded against a general card: its ref, its action, and its inputs only when the button submits them", () => {
  const card = uiCard({ ref: REF, title: "Pick", text: "Pick", fields: [uiChoiceField({ id: "c0", label: "Which?", multi: true, options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] })],
    actions: [uiActionButton({ action: "pick.send", label: "Send", submitsInputs: true }), uiActionButton({ action: "pick.skip", label: "Skip" }), uiLinkButton({ label: "Help", url: "https://example.com/help" })] });
  assert.deepEqual(decodeTeamsUiClick({ action: "pick.send", data: { r: REF, c0: "a,b" } }, card), { action: "pick.send", ref: REF, values: { c0: ["a", "b"] } });
  assert.deepEqual(decodeTeamsUiClick({ action: "pick.skip", data: { r: REF } }, card), { action: "pick.skip", ref: REF, values: {} });
  assert.throws(() => decodeTeamsUiClick({ action: "pick.send", data: { r: "other" } }, card), UiSubmissionError);
  assert.throws(() => decodeTeamsUiClick({ action: "pick.send", data: { r: REF, c0: "a,c" } }, card), UiSubmissionError);
  // A form (no card buttons) decodes through uiCardOfForm, so its action ids are the actions.
  const form = uiForm({ ref: REF, title: "F", text: "F", fields: [uiTextField({ id: "t0", label: "Say" })], actions: [{ id: "submit", label: "Send", primary: true, submitsInputs: true }] });
  assert.deepEqual(decodeTeamsUiClick({ action: "submit", data: { r: REF, t0: "hi" } }, form), { action: "submit", ref: REF, values: { t0: ["hi"] } });
  assert.deepEqual(decodeTeamsUiClick({ action: "submit", data: { r: REF, t0: "hi" } }, uiCardOfForm(form)).values, { t0: ["hi"] });
});
