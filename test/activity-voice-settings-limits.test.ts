// Activity → Settings → Voice calls (ui/activity/settings/voice.ts) without a browser: the text
// fields carry no browser length limit. A `maxlength` cuts a longer paste without a word, and the
// cut text was then saved over the stored value (a 61-character language saved as its first 60).
// The server refuses an over-limit value in words and keeps what is stored
// (test/user-settings.test.js); the form must send what was typed so that refusal is reached, say
// each limit in the hint, and show the refusal with the typed text kept.
import assert from "node:assert/strict";
import test from "node:test";

class FakeNode {
  children: FakeNode[] = [];
  attrs: Record<string, string> = {};
  readonly tag: string;
  readonly text: string;
  constructor(tag: string, text = "") { this.tag = tag; this.text = text; }
  setAttribute(name: string, value: string) { this.attrs[name] = String(value); }
  getAttribute(name: string) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; }
  hasAttribute(name: string) { return Object.hasOwn(this.attrs, name); }
  appendChild(child: FakeNode) { this.children.push(child); return child; }
  append(...children: FakeNode[]) { for (const child of children) this.children.push(child); }
  get textContent(): string { return this.text + this.children.map((child) => child.textContent).join(""); }
  all(): FakeNode[] { return this.children.flatMap((child) => [child, ...child.all()]); }
}
(globalThis as unknown as { document: unknown }).document = {
  createElement: (tag: string) => new FakeNode(tag),
  createTextNode: (text: string) => new FakeNode("#text", text),
  createDocumentFragment: () => new FakeNode("#fragment"),
};

const { voice } = await import("../ui/activity/settings/voice.ts");

const stored = { language: "Romanian", style: "brief", patience: "normal", instructions: "Call me Tibi.", provider: "", taskSpeed: "normal",
  styles: ["brief", "conversational", "thinking-partner"], patience_options: ["quick", "normal", "patient"], limits: { language: 60, instructions: 2000, phrases: 400 },
  muteWords: "", unmuteWords: "" };

function render(state: Record<string, unknown> = {}) {
  const view = { data: { voice: stored }, state: { formError: null, draft: null, ...state }, boot: { features: { voiceCalls: true } }, platforms: {}, locked: false };
  const root = new FakeNode("root");
  root.append(...(voice.view(view as never) as unknown as FakeNode[]));
  const field = (name: string) => root.all().find((node) => (node.tag === "input" || node.tag === "textarea") && node.attrs.name === name);
  return { root, field };
}

test("no voice text field cuts a long paste: no maxlength, and each hint says the limit", () => {
  const { root, field } = render();
  for (const name of ["language", "instructions", "muteWords", "unmuteWords"]) {
    const control = field(name);
    assert.ok(control, name);
    assert.equal(control.hasAttribute("maxlength"), false, `${name} has no browser length limit`);
  }
  const hints = root.all().filter((node) => node.attrs.class === "settings-hint").map((node) => node.textContent);
  assert.ok(hints.some((hint) => hint.endsWith("Up to 60 characters.")), "the language hint says its limit");
  assert.ok(hints.some((hint) => hint.endsWith("Up to 2,000 characters.")), "the instructions hint says its limit");
  assert.equal(hints.filter((hint) => hint.endsWith("Up to 400 characters.")).length, 2, "both phrase hints say their limit");
});

test("Save sends an over-limit language and instructions as typed, so the server refuses them", async () => {
  const sent: Record<string, unknown>[] = [];
  const page = { state: () => ({ settings: { voice: stored } }), send: async (change: Record<string, unknown>) => { sent.push(change); return false; } };
  const language = "L".repeat(61), instructions = "I".repeat(2001);
  await voice.actions!["voice-save"](page as never, { values: { language, instructions, style: "brief", patience: "normal", provider: "", taskSpeed: "normal" } } as never);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].language, language, "all 61 characters reach the server");
  assert.equal(sent[0].instructions, instructions, "all 2,001 characters reach the server");
});

test("a refusal is shown beside the form with the whole typed text kept", () => {
  const typed = "L".repeat(61);
  const { root, field } = render({ formError: { form: "voice", message: "Keep the language under 60 characters." }, draft: { form: "voice", values: { language: typed } } });
  assert.equal(field("language")!.attrs.value, typed, "the typed text is shown again, uncut");
  assert.ok(root.all().some((node) => node.attrs.role === "alert" && node.textContent === "Keep the language under 60 characters."));
});
