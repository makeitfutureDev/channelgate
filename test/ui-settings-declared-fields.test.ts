// The admin Settings page's declared fields (ui/admin-pages/settings/fields.ts declaredField) in
// Node, on a small stand-in for the browser DOM: each kind of control is drawn, painted from a
// settings answer and read back as the PUT /api/settings field, following the schema's declaration
// once given (its range, a secret's listing paths and clear flag, the restart note); a secret's
// value never lands in an attribute; a control nobody touched adds no key to the Save diff. Also
// the schema reader (only declarations, only the facts a control reads) and the Save bar's restart
// line. The page itself runs in Chromium in test/admin-settings-general-browser.test.ts.
import assert from "node:assert/strict";
import test from "node:test";

// ── A stand-in DOM: elements, text, attributes, events and the few selectors the controls use. ──
class FakeNode extends EventTarget {
  parent: FakeElement | null = null;
  nodeType = 3;
  data = "";
  get textContent(): string { return this.data; }
  set textContent(value: string) { this.data = String(value); }
  get parentElement() { return this.parent; }
  remove() {
    if (!this.parent) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  replaceWith(node: FakeNode) {
    const parent = this.parent!;
    node.remove();
    parent.children.splice(parent.children.indexOf(this), 1, node);
    node.parent = parent;
    this.parent = null;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  attributes = new Map<string, string>();
  children: FakeNode[] = [];
  props: Record<string, unknown> = {};
  constructor(tag: string) { super(); this.nodeType = 1; this.tagName = tag.toUpperCase(); }
  setAttribute(name: string, value: string) { this.attributes.set(name, String(value)); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  hasAttribute(name: string) { return this.attributes.has(name); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  get id() { return this.getAttribute("id") ?? ""; }
  appendChild(node: FakeNode) { node.remove(); this.children.push(node); node.parent = this; return node; }
  append(...nodes: (FakeNode | string)[]) { for (const node of nodes) this.appendChild(typeof node === "string" ? text(node) : node); }
  insertBefore(node: FakeNode, before: FakeNode | null) {
    node.remove();
    const at = before ? this.children.indexOf(before) : -1;
    if (at < 0) this.children.push(node); else this.children.splice(at, 0, node);
    node.parent = this;
    return node;
  }
  replaceChildren(...nodes: FakeNode[]) { for (const child of [...this.children]) child.remove(); this.append(...nodes); }
  get textContent(): string { return this.children.map(child => child.textContent).join(""); }
  set textContent(value: string) { this.replaceChildren(text(value)); }
  get classList() {
    const names = () => (this.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
    const write = (list: string[]) => this.setAttribute("class", list.join(" "));
    return {
      contains: (name: string) => names().includes(name),
      add: (name: string) => { if (!names().includes(name)) write([...names(), name]); },
      remove: (name: string) => write(names().filter(n => n !== name)),
      toggle: (name: string) => { const on = !names().includes(name); if (on) write([...names(), name]); else write(names().filter(n => n !== name)); return on; },
    };
  }
  get dataset(): Record<string, string> {
    const element = this;
    const attr = (key: string) => `data-${key.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}`;
    return new Proxy({}, {
      get: (_t, key: string) => element.getAttribute(attr(key)) ?? undefined,
      set: (_t, key: string, value) => { element.setAttribute(attr(key), String(value)); return true; },
    });
  }
  // Reflected attributes, and the live properties a form control keeps apart from its markup.
  get type() { return this.getAttribute("type") ?? "text"; }
  set type(value: string) { this.setAttribute("type", value); }
  get hidden() { return this.hasAttribute("hidden"); }
  set hidden(value: boolean) { if (value) this.setAttribute("hidden", ""); else this.removeAttribute("hidden"); }
  get title() { return this.getAttribute("title") ?? ""; }
  set title(value: string) { this.setAttribute("title", value); }
  get disabled() { return this.props.disabled === true; }
  set disabled(value: boolean) { this.props.disabled = value; }
  get checked() { return this.props.checked === true; }
  set checked(value: boolean) { this.props.checked = Boolean(value); }
  get value(): string {
    if (this.tagName === "SELECT") {
      const options = this.all().filter(el => el.tagName === "OPTION");
      const index = this.props.selected === undefined ? 0 : this.props.selected as number;
      return index < 0 || !options[index] ? "" : options[index].value;
    }
    if (this.tagName === "OPTION") return this.getAttribute("value") ?? this.textContent;
    return "value" in this.props ? String(this.props.value) : this.getAttribute("value") ?? "";
  }
  set value(value: string) {
    if (this.tagName === "SELECT") this.props.selected = this.all().filter(el => el.tagName === "OPTION").findIndex(option => option.value === value);
    else this.props.value = String(value);
  }
  select() {}
  focus() {}
  all(): FakeElement[] {
    return this.children.flatMap(child => (child instanceof FakeElement ? [child, ...child.all()] : []));
  }
  matches(selector: string): boolean {
    return selector.split(",").some(part => {
      const m = /^([a-z0-9]*)((?:[#.][\w-]+)*)$/i.exec(part.trim());
      if (!m) throw new Error(`unsupported selector ${part}`);
      if (m[1] && m[1].toUpperCase() !== this.tagName) return false;
      return (m[2].match(/[#.][\w-]+/g) ?? []).every(token => (token[0] === "#" ? this.id === token.slice(1) : this.classList.contains(token.slice(1))));
    });
  }
  querySelectorAll(selector: string) { return this.all().filter(el => el.matches(selector)); }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector: string) {
    for (let el: FakeElement | null = this; el; el = el.parent) if (el.matches(selector)) return el;
    return null;
  }
}

const text = (data: string) => { const node = new FakeNode(); node.data = data; return node; };
// An event target too: the page module's release watch listens on the document when it loads.
(globalThis as Record<string, unknown>).document = Object.assign(new EventTarget(), {
  createElement: (tag: string) => new FakeElement(tag),
  createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
  createTextNode: text,
});

const { declaredField, declaredGroup, RESTART_NOTE, schemaIndex, setting } = await import("../ui/admin-pages/settings/fields.ts");
const { diffSettingsPayload } = await import("../ui/admin-pages/settings/diff.ts");
const { NON_VALUE_KEYS, restartWaitText } = await import("../ui/admin-pages/settings.ts");
type Descriptor = import("../ui/admin-pages/settings/context.ts").SettingDescriptor;

const el = (node: unknown) => node as FakeElement;
const control = (field: { element: unknown }, id: string) => el(field.element).all().find(node => node.id === id) ?? (el(field.element).id === id ? el(field.element) : null);
const type = (input: FakeElement, value: string) => { input.value = value; input.dispatchEvent(new Event("input")); };
const noteOf = (field: { element: unknown }) => el(field.element).querySelector(".restart-note");

// A control nobody touched since its paint adds nothing to the Save diff.
function untouched(field: { paint(s: Record<string, unknown>): void; read(): Record<string, unknown> }, settings: Record<string, unknown>) {
  field.paint(settings);
  const baseline = field.read();
  assert.deepEqual(diffSettingsPayload(baseline, field.read()), {}, "an unchanged control adds no diff key");
  return baseline;
}

test("a boolean is a toggle, a check row or a feature switch, painted from its listing path", () => {
  const cost = declaredField(setting("showMessageCost", { kind: "boolean" }), { id: "set-show-message-cost", label: "Show cost", fallback: true });
  assert.equal(el(cost.element).tagName, "LABEL");
  assert.equal(el(cost.element).getAttribute("class"), "toggle");
  assert.equal(el(cost.element).textContent, " Show cost");
  const box = control(cost, "set-show-message-cost")!;
  assert.equal(box.type, "checkbox");
  cost.paint({});
  assert.equal(box.checked, true, "no stored value: the fallback");
  assert.deepEqual(untouched(cost, { showMessageCost: false }), { showMessageCost: false });
  box.checked = true;
  assert.deepEqual(diffSettingsPayload({ showMessageCost: false }, cost.read()), { showMessageCost: true });

  const voice = declaredField(setting("voiceCallsEnabled", { kind: "boolean" }, { path: "voiceCalls.enabled" }),
    { id: "set-voice-calls-enabled", look: "switch", title: "Voice calls", label: "Enable Voice calls" });
  assert.equal(el(voice.element).getAttribute("class"), "feature-head");
  assert.equal(el(voice.element).querySelector("h4")!.textContent, "Voice calls");
  const toggle = control(voice, "set-voice-calls-enabled")!;
  assert.equal(toggle.getAttribute("aria-label"), "Enable Voice calls");
  assert.ok(el(voice.element).querySelector("label.feature-switch")!.querySelector(".setcard-state"));
  assert.equal(voice.title, "Voice calls");
  voice.paint({ voiceCalls: { enabled: true } });
  assert.equal(toggle.checked, true);
  assert.deepEqual(voice.read(), { voiceCallsEnabled: true });

  const check = declaredField(setting("voiceChatgptEnabled", { kind: "boolean" }), { id: "set-check", look: "check", label: "Also offer" });
  assert.equal(el(check.element).getAttribute("class"), "check");
  check.paint({});
  assert.deepEqual(check.read(), { voiceChatgptEnabled: false }, "no stored value and no fallback: off");
});

test("a choice is a select of the section's options, or of the declared values without them", () => {
  const links = declaredField(setting("approvalLinks", { kind: "choice", values: ["auto", "always", "off"] }), {
    id: "set-approval-links", label: "When", fallback: "auto",
    options: [{ value: "auto", label: "auto — x" }, { value: "always", label: "always — y" }, { value: "off", label: "off — z" }],
  });
  const select = control(links, "set-approval-links")!;
  assert.deepEqual(select.all().map(option => option.textContent), ["auto — x", "always — y", "off — z"]);
  links.paint({});
  assert.equal(select.value, "auto");
  assert.deepEqual(untouched(links, { approvalLinks: "off" }), { approvalLinks: "off" });
  select.value = "always";
  assert.deepEqual(links.read(), { approvalLinks: "always" });

  const bare = declaredField(setting("voiceDefaultProvider", { kind: "choice", values: ["gemini", "chatgpt"] }, { path: "voiceCalls.defaultProvider" }), { id: "set-provider", label: "Default" });
  const options = control(bare, "set-provider")!;
  assert.deepEqual(options.all().map(option => option.value), ["gemini", "chatgpt"]);
  bare.declare({ name: "voiceDefaultProvider", listing: { path: "voiceCalls.defaultProvider" }, write: { kind: "choice", values: ["gemini", "chatgpt", "other"] } });
  assert.deepEqual(options.all().map(option => option.value), ["gemini", "chatgpt", "other"], "the schema's values");
  bare.paint({ voiceCalls: { defaultProvider: "chatgpt" } });
  assert.deepEqual(bare.read(), { voiceDefaultProvider: "chatgpt" });
});

test("a number takes its range from the declaration and the save reads it inside it", () => {
  const max = declaredField(setting("scheduleMaxPerChannel", { kind: "number", min: 1, integer: true }), { id: "set-sched-max", label: "Max", placeholder: "20", fallback: 20 });
  const input = control(max, "set-sched-max")!;
  assert.equal(input.type, "number");
  assert.deepEqual([input.getAttribute("min"), input.getAttribute("max"), input.getAttribute("step")], ["1", null, "1"]);
  max.paint({});
  assert.equal(input.value, "20", "no stored value: the fallback");
  assert.deepEqual(untouched(max, { scheduleMaxPerChannel: 44 }), { scheduleMaxPerChannel: 44 });
  // The schema narrows the range: the control follows it.
  max.declare({ name: "scheduleMaxPerChannel", listing: { path: "scheduleMaxPerChannel" }, write: { kind: "integer", min: 2, max: 50 } });
  assert.deepEqual([input.getAttribute("min"), input.getAttribute("max"), input.getAttribute("step")], ["2", "50", "1"]);
  input.value = "99";
  assert.deepEqual(max.read(), { scheduleMaxPerChannel: 50 });
  input.value = "2.6";
  assert.deepEqual(max.read(), { scheduleMaxPerChannel: 3 });
  input.value = "0";
  assert.deepEqual(max.read(), { scheduleMaxPerChannel: 2 });
  input.value = "  ";
  assert.deepEqual(max.read(), {}, "a blank number sends nothing");
  // A number that need not be whole keeps its fraction and has no step.
  const hours = declaredField(setting("noResponseReminderHours", { kind: "number", min: 1 }), { id: "set-hours", label: "Hours" });
  assert.equal(control(hours, "set-hours")!.getAttribute("step"), null);
  control(hours, "set-hours")!.value = "1.5";
  assert.deepEqual(hours.read(), { noResponseReminderHours: 1.5 });
});

test("a string is a text input: trimmed, its fallback when blank, its length from the schema", () => {
  const bundle = declaredField(setting("apnsBundleId", { kind: "string" }, { path: "iosCalls.bundleId" }), { id: "set-bundle", label: "Bundle", maxlength: 10, fallback: "com.example.app" });
  const input = control(bundle, "set-bundle")!;
  assert.equal(input.getAttribute("type"), null, "a plain text input, as the hand-written markup was");
  assert.equal(input.getAttribute("maxlength"), "10");
  bundle.declare({ name: "apnsBundleId", listing: { path: "iosCalls.bundleId" }, write: { kind: "string", maxLength: 200 } });
  assert.equal(input.getAttribute("maxlength"), "200");
  bundle.paint({ iosCalls: {} });
  assert.equal(input.value, "com.example.app");
  assert.deepEqual(untouched(bundle, { iosCalls: { bundleId: "org.example" } }), { apnsBundleId: "org.example" });
  input.value = "  ";
  assert.deepEqual(bundle.read(), { apnsBundleId: "com.example.app" });
  const team = declaredField(setting("apnsTeamId", { kind: "string" }, { path: "iosCalls.teamId" }), { id: "set-team", label: "Team" });
  team.paint({ iosCalls: {} });
  assert.deepEqual(team.read(), {}, "a blank optional string sends nothing");
  control(team, "set-team")!.value = " ABC123 ";
  assert.deepEqual(team.read(), { apnsTeamId: "ABC123" });
});

test("a list is the chip editor: painted from the stored array, read back as one", () => {
  let edits = 0;
  const list = declaredField(setting("trustedBotApps", { kind: "list" }), { id: "set-list", label: "Apps", ctx: { markDirty: () => { edits += 1; } } });
  const hidden = control(list, "set-list")!;
  assert.equal(hidden.type, "hidden");
  assert.deepEqual(untouched(list, { trustedBotApps: ["A1", "B2"] }), { trustedBotApps: ["A1", "B2"] });
  assert.equal(hidden.value, "A1, B2");
  assert.deepEqual(el(list.element).querySelectorAll(".c").map(chip => chip.dataset.val), ["A1", "B2"]);
  const entry = el(list.element).querySelector(".chip-input")!;
  entry.value = "C3";
  const enter = new Event("keydown", { cancelable: true });
  Object.assign(enter, { key: "Enter" });
  entry.dispatchEvent(enter);
  assert.deepEqual(list.read(), { trustedBotApps: ["A1", "B2", "C3"] });
  assert.equal(edits, 1);
});

test("a secret shows only its stored state, reveals by name, sends a typed value or its clear flag, and never writes a value into an attribute", async () => {
  const SECRET = "gemini-fixture-value-never-in-markup-7q3z";
  const reveals: string[] = [];
  let edits = 0;
  const own = setting("geminiApiKey", { kind: "secret", clear: "clearGeminiApiKey" }, { has: "voiceCalls.hasApiKey", last4: "voiceCalls.apiKeyLast4" }, "revealable");
  const key = declaredField(own, {
    id: "set-gemini-api-key", label: "Gemini API key", hint: "Create the key.", maxlength: 256, stateId: "gemini-api-key-state", clearId: "clear-gemini-api-key",
    ctx: { reveal: (name: string) => { reveals.push(name); return async () => SECRET; }, markDirty: () => { edits += 1; } },
  });
  const input = control(key, "set-gemini-api-key")!;
  const state = control(key, "gemini-api-key-state")!;
  const clear = control(key, "clear-gemini-api-key")!;
  assert.equal(el(key.element).querySelector("span")!.textContent.trim(), "Gemini API key", "the label line, with the empty state beside it");
  assert.ok(input.closest(".reveal-wrap"), "the reveal control wraps the input");
  const answer = { voiceCalls: { hasApiKey: true, apiKeyLast4: "7q3z" } };
  assert.deepEqual(untouched(key, answer), {}, "a stored secret nobody typed over sends nothing");
  assert.equal(state.textContent, "set · ••••7q3z");
  assert.equal(input.value, `${"•".repeat(8)}7q3z`);
  assert.deepEqual(reveals, ["geminiApiKey"], "the reveal is asked for by the key's name");

  // The eye fetches the value into the property only.
  el(key.element).querySelector(".reveal-btn")!.dispatchEvent(new Event("click"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(input.value, SECRET);
  const attributes = [el(key.element), ...el(key.element).all()].flatMap(node => [...node.attributes.values()]);
  assert.ok(attributes.every(value => !value.includes(SECRET) && !value.includes("7q3z")), "no value nor its last four in any attribute");
  assert.deepEqual(key.read(), {}, "a reveal is not an edit");

  type(input, "  typed-new-value  ");
  assert.deepEqual(key.read(), { geminiApiKey: "typed-new-value" });
  assert.ok([...input.attributes.values()].every(value => !value.includes("typed-new-value")));

  key.paint(answer);
  clear.dispatchEvent(new Event("click", { cancelable: true }));
  assert.equal(edits, 1);
  assert.deepEqual(key.read(), { clearGeminiApiKey: true });
  key.paint(answer);
  assert.deepEqual(key.read(), {}, "a repaint disarms the clear");

  // The schema's declaration: a write-only secret has no reveal, and without a clear flag the
  // button hides and nothing is sent for it.
  reveals.length = 0;
  key.declare({ name: "geminiApiKey", secret: "write-only", listing: { has: "voiceCalls.hasApiKey" }, write: { kind: "secret" } });
  key.paint(answer);
  assert.deepEqual(reveals, []);
  assert.equal(state.textContent, "set");
  assert.equal(clear.hidden, true);
  clear.dispatchEvent(new Event("click", { cancelable: true }));
  assert.deepEqual(key.read(), {});
});

test("a key the schema says counts only after a restart shows the restart note beside its label", () => {
  const own = setting("scheduleMaxPerChannel", { kind: "number", min: 1, integer: true });
  const max = declaredField(own, { id: "set-sched-max", label: "Max" });
  const nudges = declaredField(setting("defaultNudges", { kind: "boolean" }), { id: "set-nudges", label: "Nudges" });
  assert.equal(noteOf(max), null, "a section's own declaration says nothing about a restart");
  const restart = (descriptor: Descriptor): Descriptor => ({ ...descriptor, applies: "restart" });
  max.declare(restart(own));
  assert.equal(noteOf(max)!.textContent, RESTART_NOTE);
  assert.equal(noteOf(max)!.parent, el(max.element).querySelector("span"), "inside the label line");
  max.declare(restart(own));
  assert.equal(el(max.element).querySelectorAll(".restart-note").length, 1, "once");
  nudges.declare(restart(setting("defaultNudges", { kind: "boolean" })));
  assert.equal(noteOf(nudges)!.parent, el(nudges.element));
  max.declare({ ...own, applies: "live" });
  assert.equal(noteOf(max), null);

  // A group asks the page for each key's declaration at every paint.
  const declared = new Map<string, Descriptor>([["defaultNudges", { name: "defaultNudges", applies: "restart", listing: { path: "defaultNudges" }, write: { kind: "boolean" } }]]);
  const group = declaredGroup({ declared: (name: string) => declared.get(name) ?? null }, [max, nudges]);
  group.paint({ scheduleMaxPerChannel: 9, defaultNudges: true });
  assert.ok(noteOf(nudges));
  assert.equal(noteOf(max), null);
  assert.deepEqual(group.read(), { scheduleMaxPerChannel: 9, defaultNudges: true });
  declared.clear();
  group.paint({ scheduleMaxPerChannel: 9, defaultNudges: true });
  assert.equal(noteOf(nudges), null, "without the schema the section's own declaration stands");
});

test("the schema reader keeps declarations only, and only the facts a control reads", () => {
  const index = schemaIndex({
    fields: [
      { name: "a", type: "integer", section: "automation", applies: "restart", authority: "admin", listing: { path: "a" }, write: { kind: "integer", min: 1, max: 5, default: 3, pattern: "x" }, default: 3, envFallback: "A_ENV" },
      { name: "b", applies: "nonsense", secret: "revealable", listing: { has: "hasB", last4: "bLast4" }, write: { kind: "secret", clear: "clearB" } },
      { name: "c", listing: "omitted", write: { kind: "custom" } },
      { name: "no-listing", write: { kind: "boolean" } },
      { listing: { path: "x" }, write: { kind: "boolean" } },
      { name: "no-write", listing: { path: "x" } },
      null, "text",
    ],
  });
  assert.deepEqual([...index.keys()], ["a", "b", "c"]);
  assert.deepEqual(index.get("a"), { name: "a", applies: "restart", listing: { path: "a" }, write: { kind: "integer", min: 1, max: 5 } });
  assert.deepEqual(index.get("b"), { name: "b", secret: "revealable", listing: { has: "hasB", last4: "bLast4" }, write: { kind: "secret", clear: "clearB" } });
  assert.equal(schemaIndex(null).size, 0);
  assert.equal(schemaIndex({ error: "Not found" }).size, 0);
});

test("the Save bar names what waits for a restart, by label where the page has one", () => {
  const titles = new Map([["scheduleMaxPerChannel", "Max enabled schedules per channel"]]);
  assert.equal(restartWaitText({ restartNeeded: ["scheduleMaxPerChannel", "skillsSyncIntervalMinutes"] }, titles),
    "Waiting for a restart: Max enabled schedules per channel, skillsSyncIntervalMinutes.");
  assert.equal(restartWaitText({ restartNeeded: [] }, titles), "");
  assert.equal(restartWaitText({ ok: true }, titles), "", "an older daemon's answer");
  assert.equal(restartWaitText({ restartNeeded: "x" }, titles), "");
  for (const key of ["restartNeeded", "workspaceSync", "defaultLicense"]) assert.ok((NON_VALUE_KEYS as readonly string[]).includes(key), `a refused save does not count ${key} as a setting that moved`);
});

test("a text control can clear its key, a number can be required, stepped and kept above a bound, and a secret can word its state", () => {
  const keepalive = declaredField(setting("sessionKeepalive", { kind: "string" }), { id: "set-keepalive", label: "Keep-alive", clearable: true });
  const input = control(keepalive, "set-keepalive")!;
  assert.deepEqual(untouched(keepalive, { sessionKeepalive: "10m" }), { sessionKeepalive: "10m" });
  input.value = "   ";
  assert.deepEqual(keepalive.read(), { sessionKeepalive: "" }, "blank clears the stored value");
  assert.deepEqual(untouched(keepalive, {}), { sessionKeepalive: "" }, "an empty stored value stays unchanged");

  const runs = declaredField(setting("maxConcurrentRuns", { kind: "integer", min: 1, max: 500 }), { id: "set-runs", label: "Runs", required: true, fallback: 8 });
  const box = control(runs, "set-runs")!;
  assert.equal(box.hasAttribute("required"), true);
  assert.deepEqual([box.getAttribute("min"), box.getAttribute("max"), box.getAttribute("step")], ["1", "500", "1"]);
  runs.paint({});
  assert.equal(box.value, "8");

  const window = declaredField(setting("contextWindow", { kind: "number", above: 0 }), { id: "set-ctx", label: "Window", step: 1000 });
  const ctxInput = control(window, "set-ctx")!;
  assert.equal(ctxInput.getAttribute("step"), "1000", "the section's step for a key that need not be whole");
  assert.deepEqual(untouched(window, { contextWindow: 200000 }), { contextWindow: 200000 });
  ctxInput.value = "0";
  assert.deepEqual(window.read(), {}, "a value not above the bound is not sent");
  ctxInput.value = "-5";
  assert.deepEqual(window.read(), {});
  ctxInput.value = "1000000";
  assert.deepEqual(window.read(), { contextWindow: 1000000 });

  const token = declaredField(setting("perplexitySessionToken", { kind: "secret", clear: "clearPerplexitySessionToken" }, { has: "perplexityResearch.hasSessionToken" }, "write-only"),
    { id: "set-token", label: "Token", stateId: "token-state", stateText: has => (has ? "configured" : "not configured"), ctx: { reveal: () => { throw new Error("a write-only secret is never revealed"); } } });
  assert.deepEqual(untouched(token, { perplexityResearch: { hasSessionToken: true } }), {});
  assert.equal(control(token, "token-state")!.textContent, "configured");
  token.paint({ perplexityResearch: {} });
  assert.equal(control(token, "token-state")!.textContent, "not configured");
});

test("a hand-written control takes its stored state and restart note from the declaration", async () => {
  const { declaredValue, restartNote } = await import("../ui/admin-pages/settings/fields.ts");
  const settings = { containerFullAccessHome: false, nested: { home: true } };
  assert.equal(declaredValue(null, "containerFullAccessHome", settings), false, "without the schema: the key's own name");
  const moved: Descriptor = { name: "containerFullAccessHome", applies: "container", listing: { path: "nested.home" }, write: { kind: "custom" } };
  assert.equal(declaredValue(moved, "containerFullAccessHome", settings), true, "the declared listing path");
  assert.equal(declaredValue({ ...moved, name: "other" }, "containerFullAccessHome", settings), false, "another key's declaration is not followed");
  assert.equal(declaredValue({ ...moved, listing: "omitted" }, "containerFullAccessHome", settings), false);

  const label = new FakeElement("label");
  label.append("Switch");
  restartNote(label as unknown as HTMLElement, moved);
  assert.equal(label.querySelector(".restart-note"), null, "a container key needs no restart");
  restartNote(label as unknown as HTMLElement, { applies: "restart" });
  restartNote(label as unknown as HTMLElement, { applies: "restart" });
  assert.equal(label.querySelectorAll(".restart-note").length, 1);
  assert.equal(label.querySelector(".restart-note")!.textContent, RESTART_NOTE);
  restartNote(label as unknown as HTMLElement, null);
  assert.equal(label.querySelector(".restart-note"), null);
});

test("a chat connection's token takes its stored state, reveal and clear flag from the schema by its PUT name", async () => {
  const { connectionsSection, secretFacts } = await import("../ui/admin-pages/settings/connections.ts");
  type Field = import("../ui/admin-pages/settings/context.ts").ConnectionField;
  const SECRET = "xoxp-fixture-admin-user-token-never-in-markup-3k9w";
  const declared = new Map<string, Descriptor>([
    ["slackAdminUserToken", { name: "slackAdminUserToken", secret: "revealable", listing: { has: "tokens.hasAdminUserToken", last4: "tokens.adminUserTokenLast4" }, write: { kind: "secret", clear: "clearSlackAdminUserToken" } }],
    ["slackSigningSecret", { name: "slackSigningSecret", secret: "revealable", listing: { has: "tokens.hasSigningSecret" }, write: { kind: "secret" } }],
    ["googleChatServiceAccountJson", { name: "googleChatServiceAccountJson", secret: "revealable", listing: { has: "googleChat.hasServiceAccount" }, write: { kind: "secret", clear: "clearGoogleChatServiceAccountJson" } }],
  ]);
  const admin: Field = { type: "secret", id: "set-admin-user", label: "Admin User Token", write: "slackAdminUserToken", stateInLabel: true, clear: { id: "clear-admin-user" } };
  const sign: Field = { type: "secret", id: "set-sign", label: "Signing Secret", write: "slackSigningSecret" };
  const key: Field = { type: "key", id: "set-gchat-key", label: "Key", write: "googleChatServiceAccountJson", clear: { id: "clear-gchat-key" } };
  assert.deepEqual(secretFacts(admin, declared.get("slackAdminUserToken")!),
    { has: "tokens.hasAdminUserToken", last4: "tokens.adminUserTokenLast4", reveal: "slackAdminUserToken", clear: "clearSlackAdminUserToken" });
  assert.deepEqual(secretFacts(sign, declared.get("slackSigningSecret")!), { has: "tokens.hasSigningSecret", last4: undefined, reveal: "slackSigningSecret", clear: undefined });
  assert.deepEqual(secretFacts(sign, null), { has: undefined, last4: undefined, reveal: undefined, clear: undefined }, "no schema: nothing to show");
  assert.deepEqual(secretFacts({ ...sign, has: "own.has", reveal: "ownReveal" }, declared.get("slackSigningSecret")!).has, "own.has", "the shell's own paths win");
  assert.deepEqual(secretFacts(sign, { ...declared.get("slackSigningSecret")!, secret: "write-only" }).reveal, undefined, "a write-only secret is never revealed");
  assert.equal(secretFacts(sign, declared.get("slackAdminUserToken")!).has, undefined, "another key's declaration is not followed");

  const reveals: string[] = [];
  let edits = 0;
  const ctx = {
    markDirty: () => { edits += 1; },
    info: async () => false,
    reveal: (name: string) => { reveals.push(name); return async () => SECRET; },
    declared: (name: string) => declared.get(name) ?? null,
    host: { chat: { connections: [{
      keywords: "chat", title: "Chat", hint: "hint",
      status: { id: "chat-status", initial: "…", connection: () => null, connected: () => "on", idle: "off" },
      blocks: [{ grid: [admin, sign] }, { field: key }],
    }] } },
  } as unknown as Parameters<typeof connectionsSection>[0];
  const section = connectionsSection(ctx, () => {});
  const root = el(section.element);
  const answer = { tokens: { hasAdminUserToken: true, adminUserTokenLast4: "3k9w", hasSigningSecret: true }, googleChat: { hasServiceAccount: false } };
  section.paint!(answer);
  assert.equal(root.querySelector("#state-admin-user")!.textContent, "set · ••••3k9w");
  assert.equal(root.querySelector("#state-sign")!.textContent, "set");
  assert.equal(root.querySelector("#state-gchat-key")!.textContent, "not set");
  assert.equal(root.querySelector("#set-admin-user")!.value, `${"•".repeat(8)}3k9w`);
  assert.deepEqual(reveals, ["slackAdminUserToken", "slackSigningSecret"], "each revealable secret by its PUT name");
  const baseline = section.read!();
  assert.deepEqual(baseline, {}, "nothing typed, nothing armed: nothing to send");

  // The eye fetches the value into the property only.
  root.querySelector("#set-admin-user")!.parent!.querySelector(".reveal-btn")!.dispatchEvent(new Event("click"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(root.querySelector("#set-admin-user")!.value, SECRET);
  assert.ok([root, ...root.all()].flatMap(node => [...node.attributes.values()]).every(value => !value.includes(SECRET)));

  // Clear sends the declared flag; a repaint disarms it.
  root.querySelector("#clear-admin-user")!.dispatchEvent(new Event("click", { cancelable: true }));
  root.querySelector("#clear-gchat-key")!.dispatchEvent(new Event("click", { cancelable: true }));
  assert.equal(edits, 2);
  assert.deepEqual(diffSettingsPayload(baseline, section.read!()), { clearSlackAdminUserToken: true, clearGoogleChatServiceAccountJson: true });

  // Without the schema the button hides and sends nothing.
  declared.clear();
  section.paint!(answer);
  assert.equal(root.querySelector("#clear-admin-user")!.hidden, true);
  root.querySelector("#clear-admin-user")!.dispatchEvent(new Event("click", { cancelable: true }));
  assert.deepEqual(section.read!(), {});
  assert.equal(root.querySelector("#state-admin-user")!.textContent, "not set");
});

test("Settings → Container runtime paints the stored strict-secrets choice on its switch and saves it back", async () => {
  const { systemSection } = await import("../ui/admin-pages/settings/system.ts");
  const ctx = {
    api: { get: async () => ({}), post: async () => ({}) }, host: {}, markDirty() {}, dirty: () => false,
    confirm: async () => false, info: async () => undefined, reveal: () => null, declared: () => null, licensed() {},
  } as unknown as import("../ui/admin-pages/settings/context.ts").SettingsContext;
  const section = systemSection(ctx);
  const strict = el(section.element).querySelector("#set-container-egress-strict")!;
  assert.match(el(strict.closest("label")).textContent, /Withhold automatically readable variables\./);
  for (const stored of [true, false]) {
    section.paint!({ containerEgressSecretsStrict: stored });
    assert.equal(strict.checked, stored, `stored ${stored}`);
    assert.equal(section.read!().containerEgressSecretsStrict, stored, "read back as painted");
  }
  // Not stored at all reads unchecked here: the boot pin always stores a value before this page loads.
  section.paint!({});
  assert.equal(strict.checked, false);
});
