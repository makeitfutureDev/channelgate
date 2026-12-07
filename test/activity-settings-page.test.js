import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { activityPage } from "../src/web/activity-page.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

// Runs the exact script the Settings view serves against a minimal DOM.
class Element {
  constructor(tag = "div") {
    this.tag = tag; this.children = []; this.listeners = {}; this.dataset = {}; this.attrs = {};
    this.value = ""; this.checked = false; this.disabled = false; this.hidden = false; this.parent = null; this.text = ""; this.className = "";
  }
  set textContent(value) { this.text = String(value); this.children = []; }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(""); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  removeAttribute(key) { delete this.attrs[key]; }
  append(...items) { for (const item of items) { item.parent?.children.splice(item.parent.children.indexOf(item), 1); item.parent = this; this.children.push(item); } }
  replaceChildren(...items) { for (const child of this.children) child.parent = null; this.children = []; this.text = ""; this.append(...items); }
  addEventListener(type, listener) { this.listeners[type] = listener; }
  all() { return this.children.flatMap((c) => [c, ...c.all()]); }
  querySelectorAll(selector) { const tags = selector.split(",").map((s) => s.trim()); return this.all().filter((c) => tags.includes(c.tag)); }
  attached(root) { let node = this; while (node && node !== root) node = node.parent; return node === root; }
}
const flush = () => new Promise((resolve) => setImmediate(resolve));
const reply = (data, status = 200) => ({ status, ok: status >= 200 && status < 300, json: async () => data });
const find = (root, tag, text) => root.all().find((c) => c.tag === tag && c.textContent === text);

function snapshot(overrides = {}) {
  return {
    account: { id: "U_ME", name: "<img src=x onerror=alert(1)>", role: "member" },
    general: { nudges: false, replyMentions: false },
    connections: { composioMode: "personal", composio: { configured: true, last4: "0001", label: "Work" }, email: [] },
    mcps: { limit: 5, servers: [] }, variables: [{ name: "API_TOKEN", exposure: "hidden", hosts: [], last4: "3456", provider: "local", setAt: 0 }],
    skills: { options: [{ key: "writer", label: "writer", description: "Writes" }], selected: [], foreign: [] },
    ssh: { max: 5, keys: [] }, ...overrides,
  };
}
function browser(fetchImpl, { hash = "", emailPage = false } = {}) {
  const elements = { "theme-toggle": new Element("button"), "settings-panel": new Element(), "settings-nav": new Element("nav"), "settings-status": new Element() };
  const document = { documentElement: new Element("html"), getElementById: (id) => elements[id], createElement: (tag) => new Element(tag) };
  const requests = [];
  const page = activityPage({ sessionId: "session", csrf: "fixture-csrf", view: "settings", emailPage, emailAccounts: true });
  const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(page.html)?.[1];
  assert.ok(script);
  vm.runInNewContext(script, {
    document, location: { hash }, Intl, Date, URL, setTimeout, clearTimeout, confirm: () => true, history: { replaceState() {} },
    fetch: (url, options = {}) => { requests.push({ url, options }); return fetchImpl(url, options); },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  });
  return { elements, requests, page, panel: elements["settings-panel"], nav: elements["settings-nav"], status: elements["settings-status"] };
}

test("settings view serves one nonce script, no Activity stream and no innerHTML rendering", () => {
  const page = activityPage({ sessionId: "s", csrf: "c", view: "settings" });
  assert.equal((page.html.match(/<script nonce=/g) || []).length, 1);
  assert.doesNotMatch(page.html, /new EventSource|id="threads"/);
  const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(page.html)[1];
  assert.doesNotMatch(script.slice(script.indexOf("function settingsBrowser")), /innerHTML/);
  for (const view of ["activity", "subscriptions", "settings"]) {
    const html = activityPage({ sessionId: "s", csrf: "c", view }).html;
    assert.match(html, /href="\/activity\/s\/settings"/);
    assert.doesNotMatch(html, /href="\/activity\/s\/passkeys"/);
  }
});

test("General renders hostile names as text and saves the reminder preference with CSRF", async () => {
  let data = snapshot();
  const { panel, requests, status } = browser(async (url, options) => {
    if (options.method === "POST") { data = snapshot({ general: { nudges: true, replyMentions: false } }); return reply({ notice: "Quiet-thread reminders are on.", settings: data }); }
    return reply(data);
  });
  await flush();
  assert.equal(requests[0].url, "/activity/session/api/settings");
  assert.ok(find(panel, "div", "<img src=x onerror=alert(1)>"), "the name is a text node");
  find(panel, "button", "Turn on").listeners.click();
  await flush();
  const post = requests.at(-1);
  assert.equal(post.options.headers["X-CG-CSRF"], "fixture-csrf");
  assert.deepEqual(JSON.parse(post.options.body), { action: "nudges", enabled: true });
  assert.equal(status.textContent, "Quiet-thread reminders are on.");
  assert.ok(find(panel, "button", "Turn off"));
});

test("General offers the pending-decision summaries switch with the configured times and saves it", async () => {
  let data = snapshot({ general: { nudges: true, replyMentions: true, voiceAutoStart: true, followupDigests: true,
    followupDigestSchedule: { available: true, hours: [8, 14], timeZone: "Europe/Bucharest" } } });
  const { panel, requests, status } = browser(async (url, options) => {
    if (options.method === "POST") {
      data = snapshot({ general: { ...data.general, followupDigests: false } });
      return reply({ notice: "Pending-decision summaries are off.", settings: data });
    }
    return reply(data);
  });
  await flush();
  assert.ok(panel.all().some((n) => n.text === "Pending-decision summaries"), "the card is rendered");
  assert.ok(find(panel, "p", "A direct message listing every thread where the agent is waiting on your decision, sent at 08:00 and 14:00 (Europe/Bucharest). Only sent when something is waiting. /pending still shows the list on demand."));
  const offButtons = panel.all().filter((n) => n.tag === "button" && n.textContent === "Turn off");
  assert.equal(offButtons.length, 4, "reminders, summaries, mentions and voice clips are all on");
  offButtons[1].listeners.click();
  await flush();
  assert.deepEqual(JSON.parse(requests.at(-1).options.body), { action: "followupDigests", enabled: false });
  assert.equal(status.textContent, "Pending-decision summaries are off.");
});

test("the voice-clip card names no single chat system and shows where it works", async () => {
  const reach = "Works on Slack in any thread; on Google Chat and Microsoft Teams in channel and space threads, once an administrator has turned on delivery of messages that do not mention the app.";
  const { panel } = browser(async () => reply(snapshot({ general: { nudges: false, replyMentions: false, voiceAutoStart: false, followupDigests: false,
    followupDigestSchedule: { available: true, hours: [], timeZone: "" }, voiceAutoStartReach: reach } })));
  await flush();
  assert.ok(find(panel, "p", "When you reply with a voice clip in a thread where the agent answered last, it starts without an @mention or reaction. Never on top-level messages or in direct messages, never when the clip mentions someone, and never when another agent spoke after it."));
  assert.ok(find(panel, "p", reach));
  assert.ok(!panel.all().some((n) => /Slack thread/.test(String(n.textContent || n.text || ""))), "no Slack-only promise");
});

test("a refused save keeps the form and the non-secret fields, empties the write-only value, and shows the reason beside it", async () => {
  const { panel, nav, requests } = browser(async (url, options) => options.method === "POST"
    ? reply({ error: "\"PATH\" is reserved.", field: "name" }, 400) : reply(snapshot()), { hash: "#variables" });
  await flush();
  assert.equal(nav.all().find((c) => c.attrs["aria-current"] === "page").textContent, "Variables");
  const form = panel.all().find((c) => c.tag === "form");
  const [name] = form.querySelectorAll("input"), [value] = form.querySelectorAll("textarea");
  name.value = "PATH"; value.value = "/tmp";
  form.listeners.submit({ preventDefault() {} });
  await flush();
  assert.deepEqual(JSON.parse(requests.at(-1).options.body), { action: "variable.save", name: "PATH", value: "/tmp", readable: false });
  assert.ok(form.attached(panel), "the same form stays on the page");
  assert.equal(name.value, "PATH");
  assert.equal(value.value, "", "the write-only value is typed again, as in Slack");
  assert.equal(name.disabled, false, "the page unlocks after a refusal");
  assert.equal(form.all().find((c) => c.className === "settings-error").textContent, "\"PATH\" is reserved.");
});

// SLACK-CMCP-03-ORD2 on the browser surface (the custom MCP form every chat system's people use):
// an invalid name is refused under the form, the typed name, URL and authentication stay, the
// consumer key box is empty and nothing reached the list.
test("a refused custom MCP save keeps name, URL and authentication but empties the key", async () => {
  const { panel, requests } = browser(async (url, options) => options.method === "POST"
    ? reply({ error: "Name must be 1-32 characters: lowercase letters, digits and dashes, starting and ending with a letter or digit", field: "name" }, 400)
    : reply(snapshot()), { hash: "#mcps" });
  await flush();
  const form = panel.all().find((c) => c.tag === "form");
  const control = (name) => form.all().find((c) => ["input", "select"].includes(c.tag) && c.name === name);
  control("name").value = "qa157f Invalid!";
  control("url").value = "https://mcp.example.com/composio";
  control("authType").value = "composio";
  control("token").value = "synthetic-consumer-key-0000";
  form.listeners.submit({ preventDefault() {} });
  await flush();
  assert.deepEqual(JSON.parse(requests.at(-1).options.body), { action: "mcp.save", name: "qa157f Invalid!", url: "https://mcp.example.com/composio", token: "synthetic-consumer-key-0000", authType: "composio" });
  assert.ok(form.attached(panel), "the same form stays on the page");
  assert.equal(control("name").value, "qa157f Invalid!");
  assert.equal(control("url").value, "https://mcp.example.com/composio");
  assert.equal(control("authType").value, "composio");
  assert.equal(control("token").value, "", "the consumer key box is empty after the refusal");
  assert.match(form.all().find((c) => c.className === "settings-error").textContent, /^Name must be/);
});

test("secret inputs are never prefilled, and access loss clears the page", async () => {
  let ended = false;
  const { panel, nav, status } = browser(async (url, options) => ended ? reply({}, 401) : reply(snapshot()), { hash: "#connections" });
  await flush();
  assert.equal(nav.all().find((c) => c.attrs["aria-current"] === "page").textContent, "Connections");
  const passwords = panel.all().filter((c) => c.tag === "input" && c.type === "password");
  assert.ok(passwords.length >= 1);
  assert.ok(passwords.every((c) => c.value === ""));
  assert.match(panel.textContent, /Connected · ••••0001/);
  ended = true;
  find(panel, "button", "Remove").listeners.click();
  await flush();
  assert.equal(panel.children.length, 0);
  assert.match(status.textContent, /session has ended/);
});

test("Voice calls section shows the ChatGPT voice-minute meter when ChatGPT voice is on", async () => {
  const data = snapshot({ voice: { language: "", style: "brief", patience: "normal", instructions: "", provider: "chatgpt", taskSpeed: "normal", styles: ["brief", "conversational", "thinking-partner"], patience_options: ["quick", "normal", "patient"], task_speeds: ["normal", "quick"], providers: { gemini: true, chatgpt: true, defaultProvider: "gemini" }, minutes: { usedMs: 720000, text: "12 min used in the last 5 hours (3 min by you) · about 18 min left of 30 min" }, limits: { language: 60, instructions: 2000 } } });
  const { panel } = browser(async () => reply(data), { hash: "#voice" });
  await flush();
  assert.ok(find(panel, "p", "ChatGPT voice on this gateway's plan: 12 min used in the last 5 hours (3 min by you) · about 18 min left of 30 min. Minutes used in the ChatGPT apps on the same plan are not counted here."));
  assert.deepEqual(panel.querySelectorAll("select")[2].children.map((o) => o.value), ["", "gemini", "chatgpt"]);
});

test("Voice calls section offers the closed choices and saves the person's own preferences", async () => {
  let data = snapshot({ voice: { language: "Romanian", style: "conversational", patience: "patient", instructions: "Call me Tibi.", styles: ["brief", "conversational", "thinking-partner"], patience_options: ["quick", "normal", "patient"], limits: { language: 60, instructions: 2000 } } });
  const { panel, nav, requests, status } = browser(async (url, options) => {
    if (options.method === "POST") return reply({ notice: "Voice preferences saved. They apply to your next call.", settings: data });
    return reply(data);
  }, { hash: "#voice" });
  await flush();
  assert.equal(nav.all().find((c) => c.attrs["aria-current"] === "page").textContent, "Voice calls");
  assert.ok(find(panel, "h2", "How the agent talks to you on a call"));
  assert.ok(find(panel, "p", "Voice calls are not enabled on this gateway yet; an administrator turns them on under Settings → Calls. Your preferences are kept for when they are."), "the settings view is rendered without the gateway flag here");
  const language = panel.querySelectorAll("input").find((c) => c.attrs.name === "language" || c.name === "language");
  assert.equal(language.value, "Romanian");
  const selects = panel.querySelectorAll("select");
  assert.deepEqual(selects.map((s) => s.name), ["style", "patience", "provider", "taskSpeed", "voiceCommands"]);
  assert.deepEqual(selects[2].children.map((o) => o.value), ["", "gemini"], "only providers an admin turned on are offered");
  assert.deepEqual(selects[3].children.map((o) => o.value), ["normal", "quick"]);
  assert.ok(!panel.all().some((c) => c.tag === "p" && /ChatGPT voice on this gateway/.test(c.textContent || "")), "no meter without ChatGPT voice");
  assert.deepEqual(selects[0].children.map((o) => o.value), ["brief", "conversational", "thinking-partner"]);
  assert.equal(selects[0].children.find((o) => o.selected).value, "conversational");
  assert.equal(selects[1].children.find((o) => o.selected).value, "patient");
  const textarea = panel.querySelectorAll("textarea")[0];
  assert.equal(textarea.value, "Call me Tibi."); assert.equal(textarea.attrs.maxlength, "2000");
  language.value = "English"; selects[1].value = "quick"; textarea.value = "Keep it short.";
  const form = panel.all().find((c) => c.tag === "form");
  form.listeners.submit({ preventDefault() {} });
  await flush();
  const post = requests.at(-1);
  assert.equal(post.options.headers["X-CG-CSRF"], "fixture-csrf");
  assert.deepEqual(JSON.parse(post.options.body), { action: "voice.save", language: "English", style: "conversational", patience: "quick", instructions: "Keep it short.", provider: "", taskSpeed: "normal" });
  assert.equal(status.textContent, "Voice preferences saved. They apply to your next call.");
  // Mute by voice is its own card and form; saving it sends only the switch and the phrases.
  assert.ok(find(panel, "h2", "Mute by voice"));
  const voiceCommands = panel.querySelectorAll("select").find((c) => c.name === "voiceCommands");
  assert.equal(voiceCommands.children.find((o) => o.selected).value, "on", "on unless the person turned it off");
  const muteForm = panel.all().filter((c) => c.tag === "form")[1];
  const phraseInputs = panel.querySelectorAll("input").filter((c) => c.name === "muteWords" || c.name === "unmuteWords");
  assert.equal(phraseInputs.length, 2);
  phraseInputs[0].value = "pause listening"; phraseInputs[1].value = "I'm back"; voiceCommands.value = "off";
  muteForm.listeners.submit({ preventDefault() {} });
  await flush();
  assert.deepEqual(JSON.parse(requests.at(-1).options.body), { action: "voice.save", language: "Romanian", style: "conversational", patience: "patient", instructions: "Call me Tibi.", voiceCommands: false, muteWords: "pause listening", unmuteWords: "I'm back" });
});


test("Email accounts is a separate settings page and never mounts Composio inventory", async () => {
  const { panel, nav, requests } = browser(async () => reply(snapshot()), { emailPage: true });
  await flush();
  assert.equal(nav.all().find(c => c.attrs["aria-current"] === "page").textContent, "Email accounts");
  assert.ok(find(panel, "h2", "Email accounts"));
  assert.doesNotMatch(panel.textContent, /Composio|Search applications|Connected apps/);
  assert.equal(requests.filter(r => r.url.includes("/api/connections")).length, 0);
  find(nav, "button", "Connections").listeners.click(); await flush();
  assert.equal(find(panel, "h2", "Email accounts"), undefined);
  assert.equal(find(panel, "summary", "Add an email account"), undefined);
});

test("Email page preserves edit/save/remove actions without exposing saved passwords", async () => {
  const account = { name: "work", address: "own@example.test", displayName: "Work", imap: { host: "imap.example.test", port: 993, user: "own" }, smtp: { host: "smtp.example.test", port: 587, user: "own" }, sendEnabled: true };
  let data = snapshot(); data.connections.email = [account];
  const { panel, requests } = browser(async (_url, options) => {
    if (options.method === "POST") {
      const body = JSON.parse(options.body);
      if (body.action === "email.remove") data.connections.email = [];
      return reply({ settings: data, notice: "Email account updated." });
    }
    return reply(data);
  }, { hash: "#email" });
  await flush(); find(panel, "button", "Edit").listeners.click();
  const editor = panel.all().find(c => c.tag === "details"); assert.equal(editor.open, true);
  const form = panel.all().find(c => c.tag === "form"), inputs = form.querySelectorAll("input");
  assert.equal(inputs.find(c => c.name === "address").value, "own@example.test");
  assert.ok(inputs.filter(c => c.type === "password").every(c => c.value === ""));
  form.listeners.submit({ preventDefault() {} }); await flush();
  const saved = JSON.parse(requests.at(-1).options.body);
  assert.equal(saved.action, "email.save"); assert.equal(saved.name, "work"); assert.equal(saved.imapHost, "imap.example.test");
  find(panel, "button", "Remove").listeners.click(); await flush();
  assert.deepEqual(JSON.parse(requests.at(-1).options.body), { action: "email.remove", name: "work" });
  assert.match(panel.textContent, /No email accounts/);
});

test("the snapshot carries the settings layer's views of the person's own settings and never a secret value", async () => {
  const { setUser } = await import("../src/config/store.js");
  const { saveSettings } = await import("../src/config/settings.js");
  const { userSettingsSnapshot } = await import("../src/gateway/user-settings.js");
  const token = "ak_snapshot_secret_token_7342";
  try {
    saveSettings({ composioMode: "personal", voiceCallsEnabled: true, geminiApiKey: "AIzaTestKey_0123456789abc", voiceChatgptEnabled: false });
    await setUser("U_SNAP", { name: "Snap", approved: true, composioToken: token, composioTokenLabel: "Work", voicePreferences: { provider: "chatgpt" } });
    const data = await userSettingsSnapshot("U_SNAP");
    const view = (key) => data.settings.find((entry) => entry.key === key);
    for (const key of ["personal.nudges", "personal.followupDigests", "personal.replyMentions", "personal.voiceAutoStart", "personal.voice.style", "personal.voice.patience", "personal.voice.provider", "personal.voice.taskSpeed", "personal.voice.commands"]) {
      assert.ok(view(key), key);
      assert.equal(typeof view(key).editable, "boolean", key);
    }
    assert.equal(view("personal.replyMentions").editable, true);
    assert.deepEqual(view("personal.replyMentions").accepts, [true, false]);
    // Only providers the gateway set up are offered; the stored one that is not stays, locked.
    assert.deepEqual(view("personal.voice.provider").options.map((option) => [option.value, Boolean(option.locked)]), [["default", false], ["gemini", false], ["chatgpt", true]]);
    assert.deepEqual(view("personal.voice.style").options.map((option) => option.value), ["brief", "conversational", "thinking-partner"]);
    // A key's view says only that one is set: no value and no last four beyond the connection's own.
    assert.deepEqual(view("personal.composioToken").value, { configured: true });
    assert.equal(Object.hasOwn(view("personal.composioToken"), "last4"), false);
    assert.equal(JSON.stringify(data).includes(token), false);
    assert.equal(JSON.stringify(data.settings).includes(token.slice(-4)), false);
    assert.equal(data.connections.composio.last4, token.slice(-4), "the connection keeps its masked last four");
    // The closed sets stay for a page opened before the views existed.
    assert.deepEqual(data.voice.styles, ["brief", "conversational", "thinking-partner"]);
    assert.deepEqual(data.voice.providers, { gemini: true, chatgpt: false, defaultProvider: "gemini" });
  } finally {
    saveSettings({ voiceCallsEnabled: false, geminiApiKey: "", voiceChatgptEnabled: false });
  }
});
