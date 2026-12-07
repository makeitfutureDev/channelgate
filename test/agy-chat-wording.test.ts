// The chat and agent-facing sentences that name harnesses read them from the manifest: the
// harnesses this gateway offers (a license-only harness such as Antigravity only once a usable license of
// it exists) by their declared labels, and a capability sentence from the harness adapter's own
// `supports` fact — never a harness name written into the text. Covered: the runtime.harness
// setting's description, the list_settings and change_setting tool descriptions, the GPT-Live
// voice's settings rule, Slack's /compact help line and the /context answer on Teams and Google
// Chat.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Row = Record<string, any>;
const registry = await import("../src/engines/registry.js");
const { getEngine, saveSettings } = await import("../src/config/settings.js");
const { SETTINGS } = await import("../src/gateway/settings/registry.ts");
const { RUNTIME_HARNESS, harnessListText, harnessesSupporting, offeredHarnesses } = await import("../src/gateway/settings/runtime.ts");
const { register } = await import("../src/mcp/tools/settings.ts");
const { chatgptSettingsConfirmRule } = await import("../src/gateway/voice/calls.js");
const { COMMANDS } = await import("../src/gateway/commands.ts");
const { sessionCommandReplyText } = await import("../src/platforms/command-replies.ts");

// A settings read first: the license list it applies is the one this file's adapter sits beside.
getEngine();
const LICENSE = "agy-api-0c0ffee1";
const agy = registry.adapterFor("agy") as Row;
const dynamicBefore = registry.ENGINE_IDS.filter((id: string) => !registry.engineRegistry.isBuiltin(id)).map((id: string) => registry.adapterFor(id));
const withLicense = () => registry.engineRegistry.setDynamic([...dynamicBefore, {
  ...agy, id: LICENSE, label: "Wording Gemini key",
  license: Object.freeze({ kind: "agy-api", kindLabel: "Gemini API key or model gateway", type: "api", typeLabel: "API", channelId: "" }),
}]);
const withoutLicense = () => registry.engineRegistry.setDynamic(dynamicBefore);
// Antigravity is opt-in: its license is usable only once an administrator switched it on.
const switchLicense = (on: boolean) => saveSettings({ engineEnabled: { claude: true, codex: true, [LICENSE]: on } });
switchLicense(false);
test.after(withoutLicense);

function texts() {
  const tools = new Map<string, Row>();
  register({ registerTool: (name: string, definition: Row) => { tools.set(name, definition); } } as never,
    { toolset: "full", text: (text: string) => ({ content: [{ type: "text", text }] }) } as never);
  const compact = COMMANDS.help("slack-pipeline").find((entry: Row) => entry.name === "compact") as Row;
  return {
    setting: String(SETTINGS.get(RUNTIME_HARNESS)!.description),
    list: String(tools.get("list_settings")!.description),
    change: String(tools.get("change_setting")!.description),
    voice: String(chatgptSettingsConfirmRule()),
    compact: String(compact.line),
    context: String(sessionCommandReplyText({ kind: "context", figure: { input: 1000, window: 200000, percent: 1, model: "" } } as never)),
  };
}

test("without an Antigravity license every text names exactly Claude Code and Codex, as before", () => {
  withoutLicense();
  assert.deepEqual(offeredHarnesses(), ["claude", "codex"]);
  const t = texts();
  assert.equal(t.setting, "The coding agent that answers: Claude Code or Codex.");
  assert.match(t.list, /^Show what THIS thread runs on: harness \(the coding agent: Claude Code or Codex\), license \(only when/);
  assert.match(t.change, /For THIS thread: `runtime\.harness` \(claude, codex\), `runtime\.license` \(a license name/);
  assert.match(t.voice, /\(the harness, meaning Claude Code or Codex, the license, the model or the effort\)/);
  assert.equal(t.compact, "• `/compact` — compact this thread's history on harnesses that support it (Claude Code; Codex → use `/clear`)");
  assert.match(t.context, /Use \/compact on Claude Code to shrink it, or \/clear to start fresh\.$/);
  for (const text of Object.values(t)) assert.doesNotMatch(text, /Antigravity|\bagy\b/, "a harness nobody can run is named nowhere");
});

test("a registered Antigravity license that is switched off names Antigravity nowhere, as the harness setting refuses it", () => {
  withLicense();
  try {
    switchLicense(false);
    assert.deepEqual(registry.offeredHarnessIds(), ["claude", "codex", "agy"], "the registry counts the license as present");
    assert.deepEqual(offeredHarnesses(), ["claude", "codex"]);
    const t = texts();
    assert.equal(t.setting, "The coding agent that answers: Claude Code or Codex.");
    assert.match(t.change, /`runtime\.harness` \(claude, codex\), `runtime\.license`/);
    for (const text of Object.values(t)) assert.doesNotMatch(text, /Antigravity|\bagy\b/, "a harness nobody can pick is named nowhere");
  } finally {
    withoutLicense();
  }
});

test("with a switched-on license Antigravity is named beside them, and its /compact sentence comes from its supports fact", () => {
  withLicense();
  try {
    switchLicense(true);
    assert.deepEqual(offeredHarnesses(), ["claude", "codex", "agy"]);
    const t = texts();
    assert.equal(t.setting, "The coding agent that answers: Claude Code, Codex or Antigravity.");
    assert.match(t.list, /harness \(the coding agent: Claude Code, Codex or Antigravity\), license/);
    assert.match(t.change, /`runtime\.harness` \(claude, codex, agy\), `runtime\.license`/);
    assert.match(t.voice, /\(the harness, meaning Claude Code, Codex or Antigravity, the license, the model or the effort\)/);
    // Antigravity declares no compaction (supports.compact false): it joins the harnesses told to use /clear.
    assert.equal(agy.supports.compact, false);
    assert.deepEqual(harnessesSupporting("compact", false), ["codex", "agy"]);
    assert.equal(t.compact, "• `/compact` — compact this thread's history on harnesses that support it (Claude Code; Codex or Antigravity → use `/clear`)");
    assert.match(t.context, /Use \/compact on Claude Code to shrink it/);
    assert.doesNotMatch(t.context, /Antigravity/, "the /context hint names only the harnesses that compact");
  } finally {
    switchLicense(false);
    withoutLicense();
  }
});

test("the phrase joins two labels with `or` and three with commas", () => {
  assert.equal(harnessListText([]), "");
  assert.equal(harnessListText(["claude"]), "Claude Code");
  assert.equal(harnessListText(["claude", "codex"]), "Claude Code or Codex");
  assert.equal(harnessListText(["claude", "codex", "agy"], "and"), "Claude Code, Codex and Antigravity");
});

test("none of these sources writes a harness list into its sentence any more", () => {
  for (const file of ["src/gateway/settings/runtime.ts", "src/mcp/tools/settings.ts", "src/gateway/voice/calls.js", "src/gateway/commands.ts", "src/platforms/command-replies.ts"]) {
    // The code, not its comments (a comment may show what the phrase reads like).
    const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8").split("\n").filter((line) => !/^\s*(?:\/\/|\/?\*)/.test(line)).join("\n");
    assert.doesNotMatch(source, /Claude Code or Codex|\(claude, codex\)|including Qwen|Use \/compact on Claude Code/, file);
  }
});
