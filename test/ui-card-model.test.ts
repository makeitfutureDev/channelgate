// The card half of the UI intent (src/platforms/ui-intent.ts) and its text rung
// (src/platforms/ui-text.ts): every rule the builders enforce, the form-to-card adapter, and the
// whole card written as words. Pure modules: nothing here opens the database.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { UI_CARD_LIMITS, UI_FORM_LIMITS, readUiSubmission, uiActionButton, uiCard, uiCardOfForm, uiChoiceField, uiForm, uiLinkButton, uiNotice,
  uiPreviewCut, uiTextField, type UiButton, type UiNotice } from "../src/platforms/ui-intent.ts";
import { renderUiText, uiOptionListText } from "../src/platforms/ui-text.ts";
import { optionListText } from "../src/platforms/googlechat/card-controls.ts";

ensureTestEnv();

const mention = (userId: string) => `<@${userId}>`;
const button = (action: string, label = action) => uiActionButton({ action, label });

test("a card needs a title and its plain-text fallback", () => {
  assert.throws(() => uiCard({ title: "", text: "fallback" }), TypeError);
  assert.throws(() => uiCard({ title: "Title", text: "   " }), TypeError);
  assert.deepEqual(uiCard({ title: " Title ", text: " Body " }), { title: "Title", text: "Body", body: [], actions: [] });
});

test("a card's ref must be a durable record id when it is given", () => {
  for (const ref of ["", "has space", "-leading", "a".repeat(129), "semi;colon"]) {
    assert.throws(() => uiCard({ ref, title: "T", text: "x" }), TypeError, ref);
  }
  assert.equal(uiCard({ ref: "q:123.abc_d-e", title: "T", text: "x" }).ref, "q:123.abc_d-e");
  assert.equal("ref" in uiCard({ title: "T", text: "x" }), false);
});

test("a card holds at most UI_FORM_LIMITS.actions * 2 buttons", () => {
  assert.equal(UI_CARD_LIMITS.buttons, UI_FORM_LIMITS.actions * 2);
  const buttons = (count: number): UiButton[] => Array.from({ length: count }, (_, index) => button(`go.${index}`));
  assert.equal(uiCard({ title: "T", text: "x", actions: buttons(UI_CARD_LIMITS.buttons) }).actions.length, UI_CARD_LIMITS.buttons);
  assert.throws(() => uiCard({ title: "T", text: "x", actions: buttons(UI_CARD_LIMITS.buttons + 1) }), TypeError);
});

test("a card refuses the same action with the same label twice, and the same link twice", () => {
  assert.throws(() => uiCard({ title: "T", text: "x", actions: [button("approve", "Approve"), button("approve", "Approve")] }), TypeError);
  const link = uiLinkButton({ label: "Open", url: "https://example.com/a" });
  assert.throws(() => uiCard({ title: "T", text: "x", actions: [link, link] }), TypeError);
  // The same action under another label, or another action under the same label, is two buttons.
  assert.equal(uiCard({ title: "T", text: "x", actions: [button("approve", "Once"), button("approve", "Always"), button("deny", "Once")] }).actions.length, 3);
});

test("a link must be an absolute http(s) address", () => {
  for (const url of ["/relative", "example.com", "javascript:alert(1)", "ftp://example.com/", "data:text/plain,x", "", "mailto:a@b.c"]) {
    assert.throws(() => uiLinkButton({ label: "Open", url }), TypeError, url);
    assert.throws(() => uiCard({ title: "T", text: "x", actions: [{ kind: "link", label: "Open", url }] }), TypeError, url);
  }
  assert.deepEqual(uiLinkButton({ label: " Open ", url: "https://example.com/a b" }), { kind: "link", label: "Open", url: "https://example.com/a%20b" });
  assert.equal(uiLinkButton({ label: "Plain", url: "http://example.com" }).url, "http://example.com/");
  assert.throws(() => uiLinkButton({ label: " ", url: "https://example.com" }), TypeError);
});

test("an action is a closed dotted word with a label, a known style and a known dialog", () => {
  for (const action of ["", "Approve", "1go", "has space", "a".repeat(81), "go/now", "go:now"]) assert.throws(() => button(action, "Go"), TypeError, action);
  assert.equal(button("a".repeat(80), "Go").action.length, 80);
  assert.deepEqual(uiActionButton({ action: "approval.once", label: "Approve" }), { kind: "action", action: "approval.once", label: "Approve", submitsInputs: false });
  assert.deepEqual(uiActionButton({ action: "settings_open-1", label: "Settings", style: "danger", submitsInputs: true, opens: "dialog" }),
    { kind: "action", action: "settings_open-1", label: "Settings", style: "danger", submitsInputs: true, opens: "dialog" });
  assert.throws(() => uiActionButton({ action: "go", label: "" }), TypeError);
  assert.throws(() => uiActionButton({ action: "go", label: "Go", style: "secondary" as never }), TypeError);
  assert.throws(() => uiActionButton({ action: "go", label: "Go", opens: "modal" as never }), TypeError);
  assert.throws(() => uiActionButton({ action: "go", label: "Go", submitsInputs: "yes" as never }), TypeError);
  assert.throws(() => uiCard({ title: "T", text: "x", actions: [{ kind: "menu", label: "x" } as never] }), TypeError);
});

test("a card's parts are rebuilt, so nothing but the declared shape reaches a renderer", () => {
  const smuggled = { kind: "action", action: "go", label: "Go", submitsInputs: false, sessionId: "s1", userId: "U1", harness: "x" } as UiButton;
  const card = uiCard({ ref: "r1", title: "T", text: "x", body: [{ kind: "text", md: "hi", userId: "U1" } as never], actions: [smuggled] });
  assert.deepEqual(card.actions, [{ kind: "action", action: "go", label: "Go", submitsInputs: false }]);
  assert.deepEqual(card.body, [{ kind: "text", md: "hi" }]);
});

test("every block kind is checked", () => {
  const card = (body: unknown[]) => uiCard({ title: "T", text: "x", body: body as never });
  assert.throws(() => card([{ kind: "text", md: " " }]), TypeError);
  assert.throws(() => card([{ kind: "html", md: "x" }]), TypeError);
  assert.throws(() => card([{ kind: "preview", text: 5, max: 10 }]), TypeError);
  for (const max of [0, -1, 1.5, UI_CARD_LIMITS.preview + 1, Number.NaN]) assert.throws(() => card([{ kind: "preview", text: "x", max }]), TypeError, String(max));
  assert.throws(() => card([{ kind: "person", userId: " " }]), TypeError);
  assert.throws(() => card([{ kind: "person", userId: "U".repeat(UI_CARD_LIMITS.person + 1) }]), TypeError);
  assert.throws(() => card([{ kind: "facts", items: [] }]), TypeError);
  assert.throws(() => card([{ kind: "facts", items: [["", "v"]] }]), TypeError);
  assert.throws(() => card(Array.from({ length: UI_CARD_LIMITS.blocks + 1 }, () => ({ kind: "text", md: "x" }))), TypeError);
  assert.deepEqual(card([{ kind: "person", userId: "U1", prefix: "Asked by ", suffix: "." }, { kind: "facts", items: [["Tool", "Bash"]] }]).body,
    [{ kind: "person", userId: "U1", prefix: "Asked by ", suffix: "." }, { kind: "facts", items: [["Tool", "Bash"]] }]);
});

test("a card with inputs needs its record, and its inputs follow the form rules", () => {
  const fields = [uiChoiceField({ id: "c0", label: "Pick", options: [{ value: "0", label: "A" }] })];
  assert.throws(() => uiCard({ title: "T", text: "x", fields }), TypeError);
  assert.throws(() => uiCard({ ref: "r", title: "T", text: "x", fields: [...fields, ...fields] }), TypeError);
  assert.throws(() => uiCard({ ref: "r", title: "T", text: "x", fields: [uiChoiceField({ id: "c0", label: "Pick", options: [{ value: "a,b", label: "A" }] })] }), TypeError);
  assert.deepEqual(uiCard({ ref: "r", title: "T", text: "x", fields }).fields, fields);
  assert.throws(() => uiCard({ ref: "r", title: "T", text: "x", fields: [{ ...fields[0], kind: "rating" } as never] }), TypeError);
  assert.equal("fields" in uiCard({ ref: "r", title: "T", text: "x", fields: [] }), false);
});

test("a card's inputs are rebuilt from their declared keys, never the caller's own objects", () => {
  const choice = { ...uiChoiceField({ id: "c0", label: "Pick", options: [{ value: "0", label: "A" }], selected: ["0"] }), sessionId: "S" };
  const text = { ...uiTextField({ id: "t0", label: "Notes", maxLength: 20 }), harness: "H" };
  (choice.options[0] as unknown as Record<string, unknown>).identity = "I";
  const made = uiCard({ ref: "r", title: "T", text: "x", fields: [choice, text] });
  assert.deepEqual(made.fields, [
    { kind: "single-choice", id: "c0", label: "Pick", required: false, options: [{ value: "0", label: "A" }], selected: ["0"] },
    { kind: "text", id: "t0", label: "Notes", required: false, multiline: false, value: "", maxLength: 20 },
  ]);
  assert.notEqual(made.fields![0], choice);
  // Changing the caller's inputs afterwards does not change the card.
  choice.options.push({ value: "1", label: "B" });
  choice.selected.push("1");
  assert.deepEqual((made.fields![0] as { options: unknown[]; selected: string[] }).options, [{ value: "0", label: "A" }]);
  assert.deepEqual((made.fields![0] as { selected: string[] }).selected, ["0"]);
});

test("uiNotice is a card with nothing to click, and still a UiNotice", () => {
  const notice = uiNotice("Questions", "Answers submitted");
  const asNotice: UiNotice = notice;
  assert.deepEqual(notice, { title: "Questions", text: "Answers submitted", body: [], actions: [] });
  assert.equal(asNotice.text, "Answers submitted");
  assert.throws(() => uiNotice("", "x"), TypeError);
});

const sampleForm = () => uiForm({ ref: "q-1", title: "Deploy", text: "Deploy\n1. Where? (Staging / Production)", fields: [
  uiChoiceField({ id: "c0", label: "1. Where?", required: true, options: [{ value: "0", label: "Staging" }, { value: "1", label: "Production" }] }),
  uiTextField({ id: "t0", label: "Notes", maxLength: 20 }),
], actions: [
  { id: "submit", label: "Submit answers", primary: true, submitsInputs: true },
  { id: "cancel", label: "Cancel", primary: false, submitsInputs: false },
] });

test("a form is a card through uiCardOfForm, and its submissions read the same", () => {
  const form = sampleForm();
  const card = uiCardOfForm(form);
  assert.deepEqual(card, { ref: "q-1", title: "Deploy", text: form.text, body: [], fields: form.fields, actions: [
    { kind: "action", action: "submit", label: "Submit answers", style: "primary", submitsInputs: true },
    { kind: "action", action: "cancel", label: "Cancel", submitsInputs: false },
  ] });
  const raw = { c0: "1", t0: "soon", extra: "dropped" };
  assert.deepEqual(readUiSubmission({ ...form, fields: card.fields! }, raw), readUiSubmission(form, raw));
  assert.deepEqual(readUiSubmission(form, raw), { c0: ["1"], t0: ["soon"] });
});

test("the form half keeps its rules and messages", () => {
  const base = { ref: "q-1", title: "T", text: "x", fields: sampleForm().fields, actions: sampleForm().actions };
  assert.throws(() => uiForm({ ...base, ref: "" }), { name: "TypeError", message: "A form needs the id of its durable record." });
  assert.throws(() => uiForm({ ...base, title: "" }), { message: "A form needs a title and its plain-text fallback." });
  assert.throws(() => uiForm({ ...base, fields: [] }), { message: "A form needs between one and forty inputs." });
  assert.throws(() => uiForm({ ...base, fields: [base.fields[0], base.fields[0]] }), { message: "Form input ids must be unique short names (c0)." });
  assert.throws(() => uiForm({ ...base, actions: [] }), { message: "A form needs between one and four distinct actions." });
  // Field checks still come before action checks.
  assert.throws(() => uiForm({ ...base, fields: [base.fields[0], base.fields[0]], actions: [] }), { message: "Form input ids must be unique short names (c0)." });
  assert.equal(Object.isFrozen(UI_FORM_LIMITS), true);
  assert.deepEqual({ ...UI_FORM_LIMITS }, { fields: 40, options: 25, actions: 4, label: 400, optionLabel: 100, title: 120, text: 4000 });
});

test("a preview cut says how much it hid and never splits a character", () => {
  assert.deepEqual(uiPreviewCut({ kind: "preview", text: "short", max: 10 }), { shown: "short", hidden: 0 });
  assert.deepEqual(uiPreviewCut({ kind: "preview", text: "abcdefghij", max: 4 }), { shown: "abcd", hidden: 6 });
  // Counted in characters, not UTF-16 units: an emoji is one character shown or hidden, never half.
  assert.deepEqual(uiPreviewCut({ kind: "preview", text: "ab😀cd", max: 3 }), { shown: "ab😀", hidden: 2 });
  assert.deepEqual(uiPreviewCut({ kind: "preview", text: "ab😀cd", max: 2 }), { shown: "ab", hidden: 3 });
  assert.deepEqual(uiPreviewCut({ kind: "preview", text: "😀😀😀", max: 3 }), { shown: "😀😀😀", hidden: 0 });
  assert.match(renderUiText(uiCard({ title: "T", text: "x", body: [{ kind: "preview", text: "ab😀cd", max: 2 }] }), { mention }),
    /\+3 more characters not shown above\.$/);
});

test("a preview breaks every run of three or more backticks, whatever its length", () => {
  const fencedBody = (text: string) => {
    const out = renderUiText(uiCard({ title: "T", text: "x", body: [{ kind: "preview", text, max: 200 }] }), { mention });
    const match = /^T\n\n```\n([\s\S]*)\n```$/.exec(out);
    assert.ok(match, out);
    return match[1];
  };
  for (const run of [3, 4, 5, 6, 8, 11]) {
    const ticks = "`".repeat(run);
    for (const text of [`a ${ticks}b`, `${ticks}b\nrest`, `line\n${ticks}\nafter`, `${ticks}`]) {
      const body = fencedBody(text);
      assert.equal(body.includes("```"), false, JSON.stringify(text));
      // Only zero-width spaces were added: the backticks themselves are all still there.
      assert.equal(body.replaceAll("\u200b", ""), text, JSON.stringify(text));
    }
  }
  assert.equal(fencedBody("one ` two `` kept"), "one ` two `` kept");
});

test("the text rung writes the whole card as words", () => {
  const card = uiCard({ ref: "a-1", title: "Permission needed", text: "Bash wants to run", body: [
    { kind: "person", userId: "U123", prefix: "Asked by ", suffix: " before continuing." },
    { kind: "text", md: "*Bash* wants to run a command." },
    { kind: "preview", text: "rm -rf ./build ```injected``` tail", max: 20 },
    { kind: "facts", items: [["Tool", "Bash"], ["Scope", "This thread"]] },
  ], actions: [
    uiActionButton({ action: "approval.once", label: "Approve once", style: "primary" }),
    uiActionButton({ action: "approval.deny", label: "Deny", style: "danger" }),
    uiLinkButton({ label: "Decide in the browser", url: "https://gateway.example/approve/tok" }),
  ] });
  const text = renderUiText(card, { mention });
  assert.equal(text, [
    "Permission needed",
    "Asked by <@U123> before continuing.",
    "*Bash* wants to run a command.",
    "```\nrm -rf ./build `\u200b`\u200b`in\n```\n+14 more characters not shown above.",
    "Tool: Bash\nScope: This thread",
    "Decide in the browser: https://gateway.example/approve/tok",
    "Choices: Approve once · Deny",
  ].join("\n\n"));
  // The person is only ever the mention, never the raw id beside it.
  assert.equal(renderUiText(card, { mention: () => "" }).includes("U123"), false);
  assert.match(renderUiText(card, { mention: () => "" }), /Asked by someone before continuing\./);
});

test("the text rung of a notice is its text, and of a form its inputs with their options", () => {
  assert.equal(renderUiText(uiNotice("Questions", "Answers submitted"), { mention }), "Questions\n\nAnswers submitted");
  assert.equal(renderUiText(uiCardOfForm(sampleForm()), { mention }),
    "Deploy\n\n1. Where?: Staging · Production\n\nNotes (written answer)\n\nChoices: Submit answers · Cancel");
});

test("long options and long button labels become numbered lines, as on Google Chat", () => {
  const long = "Deploy the current branch to production and notify the release channel";
  const card = uiCard({ title: "T", text: "x", actions: [button("a", long), button("b", "Cancel")] });
  assert.equal(renderUiText(card, { mention }), `T\n\nx\n\nChoices:\n1. ${long}\n2. Cancel`);
  for (const labels of [["A", "B"], [long, "B"], ["界".repeat(24), "x"], ["界".repeat(25)], ["😀".repeat(25)], ["e\u0301".repeat(48)], []]) {
    assert.equal(uiOptionListText(labels), optionListText(labels), JSON.stringify(labels));
  }
});
