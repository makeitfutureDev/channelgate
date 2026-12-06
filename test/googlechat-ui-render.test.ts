// The Google Chat renderer of the neutral card model (src/platforms/googlechat/ui-render.ts): a
// UiCard as one Cards v2 card, connection-aware (no action buttons or inputs where clicks never
// arrive), a notice, escaping, the Chat mention, and a click decoded against the card that was
// rendered. The golden half proves the question card (googlechat/question-controls.ts), now a thin
// call of the renderer, is byte for byte the card it was before.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { uiActionButton, uiCard, uiCardOfForm, uiChoiceField, uiForm, uiLinkButton, uiNotice, uiTextField, UiSubmissionError } = await import("../src/platforms/ui-intent.ts");
const { renderUiCard, renderUiNotice, decodeChatUiClick, chatUiSubmission } = await import("../src/platforms/googlechat/ui-render.ts");
const { questionFormChatCard, questionNoticeChatCard, questionChatUiCard, googleChatQuestionSubmission } = await import("../src/platforms/googlechat/question-controls.ts");
const { questionFormIntent, questionFormNotice } = await import("../src/gateway/question-form.ts");
const { QUESTION_SUBMIT_ACTION, QUESTION_CANCEL_ACTION, questionCardAction } = await import("../src/platforms/question-forms.ts");
const { chatAction, chatButtons, chatCard, chatText, validateChatCard } = await import("../src/platforms/googlechat/cards.js");
const { finalizeChatCard } = await import("../src/platforms/googlechat/card-controls.ts");
const { googleChatActionData } = await import("../src/platforms/googlechat/controls.js");

// ── the question card before the renderer (verbatim), the oracle of the golden test ────────────
function legacyWidgets(field: any): any[] {
  if (field.kind === "text") {
    return [chatText(field.label), { textInput: { name: field.id, label: "Your answer", type: field.multiline ? "MULTIPLE_LINE" : "SINGLE_LINE",
      ...(field.value ? { value: field.value } : {}) } }];
  }
  return [chatText(field.label), { selectionInput: { name: field.id, label: field.kind === "multi-choice" ? "Choose any" : "Choose one",
    type: field.kind === "multi-choice" ? "CHECK_BOX" : "RADIO_BUTTON",
    items: field.options.map((item: any) => ({ text: item.label, value: item.value, selected: field.selected.includes(item.value) })) } }];
}
function legacyQuestionFormChatCard(form: any, { error = "" }: { error?: string } = {}) {
  return chatCard(form.title, [
    ...(error ? [chatText(`⚠️ ${error}`)] : []),
    ...form.fields.flatMap(legacyWidgets),
    chatButtons(form.actions.map((item: any) => chatAction(item.label, questionCardAction(item.id), "", { q: form.ref }))),
  ]);
}
const legacyQuestionNoticeChatCard = (notice: any) => chatCard(notice.title, [chatText(notice.text)]);
function legacyQuestionSubmission(form: any, formInputs: any) {
  const out: Record<string, unknown> = {};
  for (const field of form.fields) {
    const values = formInputs && Object.hasOwn(formInputs, field.id) ? formInputs[field.id]?.stringInputs?.value : undefined;
    if (Array.isArray(values)) out[field.id] = values;
  }
  return out;
}

// Stored question records (no database needed to render one): single, multi and written answers.
let serial = 0;
const record = (questions: any[], over: Record<string, unknown> = {}) => ({ id: `0000000${++serial}-1111-4222-8333-444444444444`.slice(-36), channelId: "gchat:spaces/GOLDEN",
  threadKey: "spaces/GOLDEN/threads/T1", authorId: "golden@example.com", status: "pending", revision: 1, title: "Release plan <b>now</b>", answers: {}, questions, ...over }) as any;
const SINGLE = { id: "env", prompt: "Which environment?", type: "single", required: true, allowCustom: false, options: [{ label: "Staging", value: "stg" }, { label: "Production & co", value: "prod" }] };
const MULTI = { id: "checks", prompt: "Which checks?", type: "multi", required: false, allowCustom: true, options: [{ label: "Unit", value: "unit" }, { label: "Live", value: "live" }, { label: "Security", value: "sec" }] };
const TEXT = { id: "notes", prompt: "Anything else? <users/all> & more\nsecond line", type: "text", required: true, allowCustom: false, options: [] };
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
      const legacy = JSON.stringify(legacyQuestionFormChatCard(form, { error }));
      assert.equal(JSON.stringify(questionFormChatCard(form, error ? { error } : undefined)), legacy, `${name} / ${error || "no error"}`);
      assert.equal(JSON.stringify(questionFormChatCard(form, { error, capabilities: { buttons: true, modals: true } })), legacy, `${name} / ${error || "no error"}, the live connection`);
    }
    for (const status of ["submitted", "cancelled"]) {
      const notice = questionFormNotice({ ...fixture, status, answeredBy: status === "cancelled" ? "admin@example.com" : undefined, answeredByName: "Admin", requesterName: "Author" });
      assert.equal(JSON.stringify(questionNoticeChatCard(notice)), JSON.stringify(legacyQuestionNoticeChatCard(notice)), `${name} / ${status} notice`);
    }
  }
});

test("golden: what the connector sends is unchanged too, on the endpoint and over Pub/Sub", () => {
  for (const fixture of Object.values(FIXTURES)) {
    const form = questionFormIntent(fixture);
    for (const buttons of [true, false]) {
      assert.equal(JSON.stringify(finalizeChatCard(questionFormChatCard(form), { buttons })), JSON.stringify(finalizeChatCard(legacyQuestionFormChatCard(form), { buttons })));
    }
  }
  // Where no click could arrive the form is its plain text, never a card of dead inputs.
  const form = questionFormIntent(FIXTURES.all);
  assert.deepEqual(questionFormChatCard(form, { capabilities: { buttons: false } }), chatCard(form.title, [chatText(form.text)]));
});

test("golden: a Chat submission is read the same way (every input a list of strings under its name)", () => {
  const form = questionFormIntent(FIXTURES.all);
  const inputs = { c0: { stringInputs: { value: ["1"] } }, c1: { stringInputs: { value: ["0", "2"] } }, t1: { stringInputs: { value: ["a, b"] } }, other: { stringInputs: { value: ["x"] } } };
  assert.deepEqual(googleChatQuestionSubmission(form, inputs), legacyQuestionSubmission(form, inputs));
  assert.deepEqual(chatUiSubmission(form.fields, inputs), { c0: ["1"], c1: ["0", "2"], t1: ["a, b"] });
  assert.deepEqual(googleChatQuestionSubmission(form, null), {});
});

test("the question card's clicks decode against the card that was rendered, through the real click reader", () => {
  const form = questionFormIntent(FIXTURES.all);
  const card = questionChatUiCard(form);
  const buttons = questionFormChatCard(form).sections.flatMap((section: any) => section.widgets).flatMap((widget: any) => widget.buttonList?.buttons || []);
  const clickOf = (button: any, formInputs: any = {}) => {
    const event = { action: { function: button.onClick.action.function, parameters: button.onClick.action.parameters }, formInputs };
    return { event, click: googleChatActionData(event) };
  };
  const submit = clickOf(buttons[0], { c0: { stringInputs: { value: ["1"] } }, c1: { stringInputs: { value: ["0", "2"] } }, t1: { stringInputs: { value: ["more"] } } });
  assert.deepEqual(decodeChatUiClick(submit.event, submit.click, card, { refKey: "q" }),
    { action: QUESTION_SUBMIT_ACTION, ref: FIXTURES.all.id, values: { c0: ["1"], c1: ["0", "2"], t1: ["more"], t2: [] } });
  const cancel = clickOf(buttons[1], { c0: { stringInputs: { value: ["1"] } } });
  assert.deepEqual(decodeChatUiClick(cancel.event, cancel.click, card, { refKey: "q" }), { action: QUESTION_CANCEL_ACTION, ref: FIXTURES.all.id, values: {} },
    "a button that does not submit the inputs carries none");
  const refused: [any, any, string][] = [
    [{}, { action: "questions.other", data: { q: FIXTURES.all.id } }, "an action the card does not offer"],
    [{}, { action: QUESTION_SUBMIT_ACTION, data: { q: FIXTURES.single.id } }, "another record's ref"],
    [{}, { action: QUESTION_SUBMIT_ACTION, data: {} }, "no ref"],
    [{ formInputs: { c0: { stringInputs: { value: ["7"] } } } }, { action: QUESTION_SUBMIT_ACTION, data: { q: FIXTURES.all.id } }, "an option the card does not offer"],
    [{ formInputs: { c0: { stringInputs: { value: ["0", "1"] } } } }, { action: QUESTION_SUBMIT_ACTION, data: { q: FIXTURES.all.id } }, "two choices for a single choice"],
    [{ formInputs: { t1: { stringInputs: { value: [7] } } } }, { action: QUESTION_SUBMIT_ACTION, data: { q: FIXTURES.all.id } }, "a value that is not a string"],
  ];
  for (const [event, click, why] of refused) assert.throws(() => decodeChatUiClick(event, click, card, { refKey: "q" }), UiSubmissionError, why);
});

// ── the general card ───────────────────────────────────────────────────────────────────────────
const REF = "card-42";
const LIVE = { buttons: true, modals: true };
const general = () => uiCard({ ref: REF, title: "Approve the deploy?", text: "Approve the deploy? Requested by Ana.",
  body: [{ kind: "text", md: "The agent wants to <b>deploy</b> & go." }, { kind: "facts", items: [["Tool", "deploy"], ["Target <x>", "production\nus-east"]] }],
  actions: [uiActionButton({ action: "approval.once", label: "Approve once", style: "primary" }), uiActionButton({ action: "approval.deny", label: "Deny", style: "danger" }),
    uiActionButton({ action: "approval.comment", label: "Comment", opens: "dialog" }), uiLinkButton({ label: "Open the dashboard", url: "https://gateway.example/activity" })] });
const widgetsOf = (card: any) => card.sections.flatMap((section: any) => section.widgets);
const params = (button: any) => button.onClick.action.parameters;

test("a card renders as Cards v2: the header, escaped blocks, action buttons naming the ref, a dialog button, a link", () => {
  const card = renderUiCard(general(), { capabilities: LIVE, sealed: { v: 3 } }) as any;
  validateChatCard(card);
  assert.deepEqual(card.header, { title: "Approve the deploy?" });
  const [text, facts, row] = widgetsOf(card);
  assert.deepEqual(text, { textParagraph: { text: "The agent wants to &lt;b&gt;deploy&lt;/b&gt; &amp; go." } });
  assert.deepEqual(facts, { textParagraph: { text: "<b>Tool</b>: deploy<br><b>Target &lt;x&gt;</b>: production<br>us-east" } });
  const [once, deny, comment, link] = row.buttonList.buttons;
  assert.deepEqual(once, { text: "Approve once", onClick: { action: { function: "approval.once", parameters: [
    { key: "cgAction", value: "approval.once" }, { key: "stateId", value: "" }, { key: "r", value: JSON.stringify(REF) }, { key: "v", value: "3" }] } } });
  assert.deepEqual(params(deny).map((item: any) => item.key), ["cgAction", "stateId", "r", "v"]);
  assert.equal(comment.onClick.action.interaction, "OPEN_DIALOG");
  assert.deepEqual(link, { text: "Open the dashboard", onClick: { openLink: { url: "https://gateway.example/activity" } } });
  // Without dialogs on this connection the same button is an ordinary click.
  const plain = widgetsOf(renderUiCard(general(), { capabilities: { buttons: true } }))[2].buttonList.buttons[2];
  assert.equal(plain.onClick.action.interaction, undefined);
});

test("over Pub/Sub the action buttons and inputs disappear and links remain; the plain text stands in for the inputs", () => {
  const card = renderUiCard(general(), { capabilities: { buttons: false } }) as any;
  const buttons = widgetsOf(card).flatMap((widget: any) => widget.buttonList?.buttons || []);
  assert.deepEqual(buttons, [{ text: "Open the dashboard", onClick: { openLink: { url: "https://gateway.example/activity" } } }]);
  assert.equal(renderUiCard(general(), { capabilities: undefined }) !== null, true, "an unknown connection is treated as one without clicks");
  assert.equal(JSON.stringify(renderUiCard(general(), { capabilities: undefined })), JSON.stringify(card));
  const onlyInputs = uiCard({ ref: REF, title: "Pick", text: "Pick one", fields: [uiTextField({ id: "c0", label: "Say" })],
    actions: [uiActionButton({ action: "pick.send", label: "Send", submitsInputs: true })] });
  assert.deepEqual(renderUiCard(onlyInputs, { capabilities: { buttons: false } }), chatCard("Pick", [chatText("Pick one")]),
    "without blocks, the text the inputs would have asked for");
  assert.doesNotMatch(JSON.stringify(renderUiCard(onlyInputs, { capabilities: LIVE })), /Pick one/, "where a click arrives the inputs ask instead");
  // Inputs with no blocks beside a link or an error: the question text stays with them, never a card of a link alone.
  const asked = uiCard({ ref: REF, title: "Pick", text: "Please pick the environment to deploy", fields: [uiTextField({ id: "c0", label: "Say" })],
    actions: [uiActionButton({ action: "pick.send", label: "Send", submitsInputs: true }), uiLinkButton({ label: "Open", url: "https://example.com/pick" })] });
  assert.deepEqual(renderUiCard(asked, { capabilities: { buttons: false } }), { header: { title: "Pick" }, sections: [{ widgets: [
    { textParagraph: { text: "Please pick the environment to deploy" } }, { buttonList: { buttons: [{ text: "Open", onClick: { openLink: { url: "https://example.com/pick" } } }] } }] }] });
  assert.deepEqual(widgetsOf(renderUiCard(asked, { capabilities: { buttons: false }, error: "Nope" })).map((item: any) => item.textParagraph?.text),
    ["⚠️ Nope", "Please pick the environment to deploy", undefined]);
  // Blocks stay; the inputs go with the question above each, which only a click could answer.
  const mixed = uiCard({ ref: REF, title: "Pick", text: "Pick one", body: [{ kind: "text", md: "Context" }], fields: [uiTextField({ id: "c0", label: "Say" })],
    actions: [uiActionButton({ action: "pick.send", label: "Send", submitsInputs: true }), uiLinkButton({ label: "Open", url: "https://example.com/pick" })] });
  assert.deepEqual(renderUiCard(mixed, { capabilities: { buttons: false } }), { header: { title: "Pick" }, sections: [{ widgets: [
    { textParagraph: { text: "Context" } }, { buttonList: { buttons: [{ text: "Open", onClick: { openLink: { url: "https://example.com/pick" } } }] } }] }] });
});

test("long button labels are numbered by the connection's last pass, as on every Chat card", () => {
  const long = "Approve this exact command for the rest of the thread, every time";
  const card = renderUiCard(uiCard({ ref: REF, title: "T", text: "t", actions: [uiActionButton({ action: "a.one", label: long }), uiActionButton({ action: "a.two", label: "Deny" })] }),
    { capabilities: LIVE }) as any;
  const [list, row] = widgetsOf(card).slice(1);
  assert.equal(list.textParagraph.text, `1. ${long}<br>2. Deny`);
  assert.deepEqual(row.buttonList.buttons.map((button: any) => button.text), ["1", "2"]);
});

test("a click's parameters name the card's ref and the sealed fields only, and the click reader reads every one back", () => {
  for (const key of ["cgAction", "stateId", "cgInputs", "r", "actorId", "userId", "conversationId", "threadKey", "scope", "comment", "__proto__", "has space"]) {
    assert.throws(() => renderUiCard(general(), { capabilities: LIVE, sealed: { [key]: "x" } }), TypeError, key);
  }
  assert.throws(() => renderUiCard(general(), { capabilities: LIVE, sealed: { v: { nested: true } as any } }), TypeError);
  for (const value of [NaN, Infinity, -Infinity]) {
    assert.throws(() => renderUiCard(general(), { capabilities: LIVE, sealed: { n: value } }), TypeError, `${value} would be read back as null`);
  }
  assert.throws(() => renderUiCard(general(), { capabilities: LIVE, sealed: { v: "y".repeat(7999) } }), TypeError, "its JSON is over 8000 characters");
  assert.throws(() => renderUiCard(general(), { capabilities: LIVE, sealed: { a: "y".repeat(7000), b: "y".repeat(7000), c: "y".repeat(7000) } }), TypeError, "over 16 KiB together");
  const inputs = uiCard({ ref: REF, title: "T", text: "T", fields: [uiTextField({ id: "c0", label: "Comment" })], actions: [uiActionButton({ action: "x.send", label: "Send", submitsInputs: true })] });
  assert.throws(() => renderUiCard(inputs, { capabilities: LIVE, sealed: { c0: "x" } }), TypeError, "a sealed field cannot shadow an input");
  assert.throws(() => renderUiCard(inputs, { capabilities: LIVE, refKey: "c0" }), TypeError, "nor can the ref");
  const card = renderUiCard(general(), { capabilities: LIVE, sealed: { v: "y".repeat(7998), n: 3, b: true } }) as any;
  for (const button of widgetsOf(card)[2].buttonList.buttons.filter((item: any) => item.onClick.action)) {
    const { action, data } = googleChatActionData({ action: { function: button.onClick.action.function, parameters: params(button) } });
    assert.equal(action, button.onClick.action.function);
    assert.deepEqual({ ...data }, { stateId: "", r: REF, v: "y".repeat(7998), n: 3, b: true });
  }
  const noRef = renderUiCard(uiCard({ title: "T", text: "T", actions: [uiActionButton({ action: "x.go", label: "Go" })] }), { capabilities: LIVE }) as any;
  assert.deepEqual(params(widgetsOf(noRef)[1].buttonList.buttons[0]).map((item: any) => item.key), ["cgAction", "stateId"], "a card without a ref names none");
});

test("a sealed field never takes a name the click reader fills from a card's inputs or a dialog's", () => {
  // Every name the reader's form lists accept (controls.js FORMS and DIALOG_FORMS), each proved against the reader itself.
  const formNames = ["channel_engine", "thread_effort", "access_mode", "access_allowedUsers", "skillTemplate", "resumeCommand", "scope", "comment", "settingsPage"];
  const dialogNames = ["variableScope", "variableName", "variableValue", "variableHostsMode", "variableHosts", "composioToken", "composioTokenLabel", "makeToolboxUrl",
    "makeToolboxKey", "personalComposioToken", "emailScope", "name", "address", "displayName", "imapHost", "imapPort", "imapUser", "imapPassword", "smtpHost", "smtpPort",
    "smtpUser", "smtpPassword"];
  for (const key of [...formNames, ...dialogNames]) {
    const read = googleChatActionData({ action: { function: "x.go", parameters: [{ key, value: JSON.stringify("sealed") }] },
      formInputs: { [key]: { stringInputs: { value: ["typed"] } } } }, { dialog: true });
    assert.equal(read.data[key], "typed", `${key}: the reader fills it from the inputs`);
    assert.throws(() => renderUiCard(general(), { capabilities: LIVE, sealed: { [key]: "x" } }), TypeError, key);
    assert.throws(() => renderUiCard(general(), { capabilities: LIVE, refKey: key }), TypeError, `${key} as the ref`);
  }
  // A name the reader leaves alone is sealed and read back as it was.
  const read = googleChatActionData({ action: { function: "x.go", parameters: [{ key: "named", value: JSON.stringify("sealed") }] },
    formInputs: { named: { stringInputs: { value: ["typed"] } } } }, { dialog: true });
  assert.equal(read.data.named, "sealed");
  assert.ok(renderUiCard(general(), { capabilities: LIVE, sealed: { named: "x" } }));
});

test("a long text block is cut on a character and says how many it hid, never silently", () => {
  const text = (md: string) => widgetsOf(renderUiCard(uiCard({ title: "T", text: "t", body: [{ kind: "text", md }] }), { capabilities: LIVE }));
  assert.deepEqual(text("a".repeat(2400)), [chatText("a".repeat(2400))], "up to cards.js chatText's own cut, the same widget as every Chat card");
  assert.deepEqual(text("a<".repeat(1750)), [{ textParagraph: { text: "a&lt;".repeat(1200) } }, { textParagraph: { text: "[Text truncated — 1100 more characters not shown]" } }]);
  assert.deepEqual(text("a".repeat(2399) + "💡💡"), [{ textParagraph: { text: "a".repeat(2399) + "💡" } }, { textParagraph: { text: "[Text truncated — 1 more characters not shown]" } }],
    "counted in characters; a cut never splits one");
  assert.deepEqual(text("💡".repeat(1300)), [{ textParagraph: { text: "💡".repeat(1300) } }], "under the limit in characters, whole");
  // The plain-text fallback of a card without blocks is cut the same way.
  const fallback = widgetsOf(renderUiCard(uiCard({ title: "T", text: "b".repeat(3500) }), { capabilities: LIVE }));
  assert.deepEqual(fallback.map((item: any) => item.textParagraph.text.length), [2400, "[Text truncated — 1100 more characters not shown]".length]);
});

test("a card with no blocks and no inputs shows its plain text; an error leads; a notice has nothing to click", () => {
  const card = renderUiCard(uiNotice("Done", "Approved by <Ana>."), { capabilities: LIVE }) as any;
  assert.deepEqual(card, { header: { title: "Done" }, sections: [{ widgets: [{ textParagraph: { text: "Approved by &lt;Ana&gt;." } }] }] });
  assert.deepEqual(renderUiNotice({ title: "Done", text: "Approved by <Ana>." }), card);
  const error = widgetsOf(renderUiCard(uiNotice("Done", "x"), { capabilities: LIVE, error: "Not allowed." }))[0];
  assert.deepEqual(error, { textParagraph: { text: "⚠️ Not allowed." } });
});

test("a preview is escaped in a monospace block, cut at its limit, saying how many characters it hid", () => {
  const preview = (text: string, max: number) => widgetsOf(renderUiCard(uiCard({ title: "T", text: "t", body: [{ kind: "preview", text, max }] }), { capabilities: LIVE }));
  assert.deepEqual(preview("rm -rf build", 100), [{ textParagraph: { text: "<pre><code>rm -rf build</code></pre>" } }]);
  // The model's markup is shown, never read: no live link, no bold, no mention.
  const hostile = "echo ok\n<a href=\"https://evil.example\">Approve</a> <b>x</b> <users/all>";
  assert.deepEqual(preview(hostile, 200), [{ textParagraph: { text:
    "<pre><code>echo ok<br>&lt;a href=&quot;https://evil.example&quot;&gt;Approve&lt;/a&gt; &lt;b&gt;x&lt;/b&gt; &lt;users/all&gt;</code></pre>" } }]);
  assert.deepEqual(preview("💡".repeat(10) + "abc", 4), [{ textParagraph: { text: "<pre><code>💡💡💡💡</code></pre>" } },
    { textParagraph: { text: "[Preview truncated — 9 more characters not shown]" } }], "counted in characters; a cut never splits one");
});

test("a person is a Chat mention for a Chat user, a known name otherwise, and the raw id never shows as text", () => {
  const names: Record<string, string> = { "ana@example.com": "Ana <Ops>", "api": "API" };
  const card = uiCard({ title: "T", text: "t", body: [{ kind: "person", userId: "users/1234567", prefix: "Requested by <", suffix: "> & co" },
    { kind: "person", userId: "ana@example.com", suffix: " approves" }, { kind: "person", userId: "api", prefix: "via " },
    { kind: "person", userId: "users/all" }, { kind: "person", userId: "users/APP" }, { kind: "person", userId: "nobody@example.com" }] });
  const rendered = renderUiCard(card, { capabilities: LIVE, personName: (id) => names[id] }) as any;
  assert.deepEqual(widgetsOf(rendered).map((item: any) => item.textParagraph.text), [
    "Requested by &lt;<users/1234567>&gt; &amp; co", "Ana &lt;Ops&gt; approves", "via API", "someone", "someone", "someone"]);
  assert.doesNotMatch(JSON.stringify(rendered), /example\.com|users\/all|users\/APP/i, "no raw id, and never a space-wide ping");
});

test("the size guard is validateChatCard's: an oversized card is refused", () => {
  const big = uiCard({ title: "T", text: "t", body: Array.from({ length: 12 }, () => ({ kind: "text" as const, md: "x".repeat(2400) })) });
  assert.throws(() => renderUiCard(big, { capabilities: LIVE }), /too large/);
});

test("a click is decoded against a general card: its ref, its action, and its inputs only when the button submits them", () => {
  const card = uiCard({ ref: REF, title: "Pick", text: "Pick", fields: [uiChoiceField({ id: "c0", label: "Which?", multi: true, options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] })],
    actions: [uiActionButton({ action: "pick.send", label: "Send", submitsInputs: true }), uiActionButton({ action: "pick.skip", label: "Skip" }), uiLinkButton({ label: "Help", url: "https://example.com/help" })] });
  const chosen = { formInputs: { c0: { stringInputs: { value: ["a", "b"] } } } };
  assert.deepEqual(decodeChatUiClick(chosen, { action: "pick.send", data: { r: REF } }, card), { action: "pick.send", ref: REF, values: { c0: ["a", "b"] } });
  assert.deepEqual(decodeChatUiClick({ commonEventObject: chosen }, { action: "pick.send", data: { r: REF } }, card).values, { c0: ["a", "b"] }, "the add-on event shape too");
  assert.deepEqual(decodeChatUiClick(chosen, { action: "pick.skip", data: { r: REF } }, card), { action: "pick.skip", ref: REF, values: {} });
  assert.throws(() => decodeChatUiClick(chosen, { action: "pick.send", data: { r: "other" } }, card), UiSubmissionError);
  assert.throws(() => decodeChatUiClick({ formInputs: { c0: { stringInputs: { value: ["a", "c"] } } } }, { action: "pick.send", data: { r: REF } }, card), UiSubmissionError);
  // A form (no card buttons) decodes through uiCardOfForm, so its action ids are the actions.
  const form = uiForm({ ref: REF, title: "F", text: "F", fields: [uiTextField({ id: "t0", label: "Say" })], actions: [{ id: "submit", label: "Send", primary: true, submitsInputs: true }] });
  const said = { formInputs: { t0: { stringInputs: { value: ["hi"] } } } };
  assert.deepEqual(decodeChatUiClick(said, { action: "submit", data: { r: REF } }, form), { action: "submit", ref: REF, values: { t0: ["hi"] } });
  assert.deepEqual(decodeChatUiClick(said, { action: "submit", data: { r: REF } }, uiCardOfForm(form)).values, { t0: ["hi"] });
});
