import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { changedSettingKeys, diffSettingsPayload, reconcileChannelMeta, settingValuesEqual } from "../public/admin-state.js";
import { settingsPageSource, settingsReleased } from "./settings-release.js";

test("channel save reconciliation adopts authoritative tool and skill selections", () => {
  const current = {
    allowedMcps: [{ name: "old-claude" }],
    allowedCodexMcps: [],
    skills: ["old-skill"],
    hasComposioToken: false,
    composioTokenLast4: "",
  };
  const saved = {
    allowedMcps: [],
    allowedCodexMcps: [{
      id: "boost_space",
      name: "Boost.space",
      kind: "tool-group",
      serverName: "codex_apps",
      toolPrefix: "boost_space",
    }],
    skills: ["boost-workflow"],
    composioToken: "shared-token-1234",
  };

  const reconciled = reconcileChannelMeta(current, saved);

  assert.deepEqual(reconciled.allowedMcps, []);
  assert.deepEqual(reconciled.allowedCodexMcps, saved.allowedCodexMcps);
  assert.deepEqual(reconciled.skills, ["boost-workflow"]);
  assert.equal(reconciled.hasComposioToken, true);
  assert.equal(reconciled.composioTokenLast4, "1234");
});

test("channel save reconciliation clears derived token state from the authoritative response", () => {
  const reconciled = reconcileChannelMeta(
    {
      composioToken: "old-token",
      hasComposioToken: true,
      composioTokenLast4: "oken",
    },
    { composioToken: "" },
  );

  assert.equal(reconciled.hasComposioToken, false);
  assert.equal(reconciled.composioTokenLast4, "");
});

test("channel save reconciliation derives Make toolbox key state", () => {
  const saved = {
    makeToolboxUrl: "https://eu2.make.com/mcp/server/abc",
    makeToolboxKey: "make-secret-1234",
  };
  const reconciled = reconcileChannelMeta({}, saved);

  assert.equal(reconciled.makeToolboxUrl, saved.makeToolboxUrl);
  assert.equal(reconciled.hasMakeToolboxKey, true);
  assert.equal(reconciled.makeToolboxKeyLast4, "1234");

  const cleared = reconcileChannelMeta(reconciled, {
    makeToolboxUrl: "",
    makeToolboxKey: "",
  });
  assert.equal(cleared.hasMakeToolboxKey, false);
  assert.equal(cleared.makeToolboxKeyLast4, "");
});

test("Admin save handlers repaint from their successful PUT responses", () => {
  const client = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  // The channel editor is the legacy one in app.js, or the admin page of the checkout's dashboard
  // release once the shell no longer carries its template (ui/admin-pages/channels/channel-editor.ts,
  // reconciling with the release's port of reconcileChannelMeta).
  if (!html.includes('<template id="channel-card">')) {
    const editor = readFileSync(new URL("../ui/admin-pages/channels/channel-editor.ts", import.meta.url), "utf8");
    const channelSave = editor.slice(editor.indexOf("bar.save.addEventListener"), editor.indexOf("// Discard: paint the editor again"));
    assert.match(editor, /import \{[\s\S]*?reconcileChannelMeta,[\s\S]*?\} from "\.\/detail-model\.ts"/);
    assert.match(channelSave, /const result = await api\.put</);
    assert.match(channelSave, /ch\.meta = reconcileChannelMeta\(ch\.meta, result\.meta\)/);
  } else {
    const channelSave = client.slice(
      client.indexOf('savebar.querySelector(".save-channel")'),
      client.indexOf("// Discard: re-render the detail"),
    );
    assert.match(client, /import \{[\s\S]*?reconcileChannelMeta,[\s\S]*?\} from "\.\/admin-state\.js"/);
    assert.match(channelSave, /const result = await api\(/);
    assert.match(channelSave, /ch\.meta = reconcileChannelMeta\(ch\.meta, result\.meta\)/);
  }
  // Variables uses its own masked endpoint. The Settings form still paints from one fetch. The
  // Variables view is the legacy one in app.js, or the admin page of the checkout's dashboard
  // release once that release provides it (ui/admin-pages/variables.ts on ui/views/secret-editor.ts).
  const release = JSON.parse(readFileSync(new URL("../public/ui/release.json", import.meta.url), "utf8"));
  const releaseVariables = release.admin?.pages?.some((page) => page.view === "variables");
  if (releaseVariables) {
    const page = readFileSync(new URL("../ui/admin-pages/variables.ts", import.meta.url), "utf8");
    const editor = readFileSync(new URL("../ui/views/secret-editor.ts", import.meta.url), "utf8");
    assert.match(page, /"\/api\/org-secrets"/);
    assert.match(editor, /readSecretVars\(result\)/);
    assert.doesNotMatch(client, /loadOrgSecrets/);
  } else {
    assert.match(client, /if \(name === "variables"\) loadOrgSecrets\(\)/);
    assert.match(client, /api\("\/api\/org-secrets"\)/);
  }
  // The Settings page is the admin shell's, or the release's once it serves it.
  if (settingsReleased()) {
    const page = settingsPageSource();
    const load = page.slice(page.indexOf("async function load()"), page.indexOf("// The first read starts at mount"));
    assert.match(load, /api\.get<Settings>\("\/api\/settings"\)/);
    assert.match(load, /api\.get<unknown>\("\/api\/users"\)\.catch/);
    assert.match(load, /paint\(settings, users\);\s*await Promise\.all\(\[license\.load\(\), adminAccess\.load\(\)/);
    assert.doesNotMatch(load, /org-secrets/);
    const save = page.slice(page.indexOf('save.addEventListener("click"'), page.indexOf("reload: () =>"));
    assert.match(save, /const result = await api\.put<Settings>\("\/api\/settings"/);
    assert.match(save, /paint\(result, null\)/);
    assert.doesNotMatch(save, /await load\(\)|reload\(\)/);
    assert.match(client, /async function loadSettings\(\) \{[\s\S]*?page\.reload\(\)/);
    assert.doesNotMatch(client, /function paintSettings\(s\)/);
    return;
  }
  const settingsSave = client.slice(
    client.indexOf('document.getElementById("save-settings")'),
    client.indexOf('document.getElementById("reconnect-slack")'),
  );
  assert.match(client, /function paintSettings\(s\)/);
  const settingsEnd = client.indexOf(releaseVariables ? "async function loadLicense()" : "async function loadOrgSecrets()");
  const loadSettings = client.slice(client.indexOf("async function loadSettings()"), settingsEnd);
  assert.match(loadSettings, /api\("\/api\/settings"\)/);
  assert.match(loadSettings, /api\("\/api\/users"\)\.catch/);
  assert.match(loadSettings, /paintSettings\(settings\);\s*await Promise\.all\(\[loadLicense\(\), mountAdminAccess\(/);
  assert.match(client, /async function loadLicense\(\)/);
  // The org-secrets card paints from ITS endpoint and from the full masked list every mutation
  // answers with — never from a locally patched copy.
  assert.doesNotMatch(loadSettings, /loadOrgSecrets\(\)/);
  assert.match(settingsSave, /paintSettings\(r\)/);
  assert.doesNotMatch(settingsSave, /await loadSettings\(\)/);
});

// ── Global settings: the save carries the CHANGE, not the page ────────────────────────────────
test("a settings diff carries only what moved since the page was painted", () => {
  const baseline = {
    scheduleMaxPerChannel: 20,
    sessionKeepalive: "10m",
    channelTemplate: { engine: "claude", effort: "high" },
    codexModelRates: { "gpt-5.6": { input: 5, output: 30 } },
    mentionReactions: "robot_face",
  };
  const form = {
    scheduleMaxPerChannel: 44,
    sessionKeepalive: "10m",
    channelTemplate: { engine: "claude", effort: "high" },
    codexModelRates: { "gpt-5.6": { input: 5, output: 30 } },
    mentionReactions: "robot_face",
  };

  // Exactly one key moved, so exactly one key is sent — the untouched channelTemplate cannot
  // revert another writer's change to it.
  assert.deepEqual(diffSettingsPayload(baseline, form), { scheduleMaxPerChannel: 44 });
});

test("a settings diff keeps deep edits, one-shot actions, and nothing undefined", () => {
  const baseline = { channelTemplate: { engine: "claude", effort: "high" }, contextWindow: 200000 };
  const form = {
    channelTemplate: { engine: "claude", effort: "low" }, // a nested value changed
    contextWindow: undefined, // a blanked number: JSON would drop it anyway
    adminPassword: "hunter2", // absent from the baseline = a pending action, always sent
    clearApiKey: true,
  };

  assert.deepEqual(diffSettingsPayload(baseline, form), {
    channelTemplate: { engine: "claude", effort: "low" },
    adminPassword: "hunter2",
    clearApiKey: true,
  });
  assert.deepEqual(diffSettingsPayload({}, {}), {});
});

test("settings equality is structural for the objects and arrays the form builds", () => {
  assert.equal(settingValuesEqual(["a", "b"], ["a", "b"]), true);
  assert.equal(settingValuesEqual(["a", "b"], ["b", "a"]), false);
  assert.equal(settingValuesEqual({ user: { mode: "read" } }, { user: { mode: "read" } }), true);
  assert.equal(settingValuesEqual(undefined, undefined), true);
  assert.equal(settingValuesEqual(undefined, ""), false);
  assert.equal(settingValuesEqual(0, false), false);
});

test("a refused save can name what changed under it, ignoring the live parts of the payload", () => {
  const before = { scheduleMaxPerChannel: 20, channelTemplate: { effort: "high" }, slack: { connected: false }, settingsVersion: "4" };
  const after = { scheduleMaxPerChannel: 20, channelTemplate: { effort: "low" }, slack: { connected: true }, settingsVersion: "5" };

  assert.deepEqual(changedSettingKeys(before, after, ["slack", "settingsVersion"]), ["channelTemplate"]);
  assert.deepEqual(changedSettingKeys(before, before, []), []);
});
