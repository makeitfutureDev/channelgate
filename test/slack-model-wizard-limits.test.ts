// The Slack /model wizard with a third harness (Antigravity, once a license of it exists): every
// step it posts — scope, harness, license, model, effort, done — stays inside Block Kit's limits, so
// Slack never refuses the message (a refused `chat.update` leaves the person on the previous
// step with no word of why). The harness buttons are the settings layer's list (harnessChoices),
// so the third harness appears only beside a usable license.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
await import("./fixtures/shipped-model-lists.ts");
type Row = Record<string, any>;
const registry = await import("../src/engines/registry.js");
const { saveSettings } = await import("../src/config/settings.js");
const { harnessChoices } = await import("../src/slack/license-controls.js");
// The wizard is unchecked JavaScript: its parameters are inferred from their defaults.
const wizard: Row = await import("../src/slack/model-wizard.js");

// Block Kit limits (api.slack.com/reference/block-kit): per message and per element.
const LIMITS = { blocks: 50, actionsElements: 25, contextElements: 10, buttonText: 75, buttonValue: 2000, actionId: 255, blockId: 255, sectionText: 3000, contextText: 3000, options: 100, optionText: 75, optionValue: 150 };

function assertWithinBlockKit(blocks: Row[], label: string): void {
  assert.ok(Array.isArray(blocks) && blocks.length > 0, `${label}: no blocks`);
  assert.ok(blocks.length <= LIMITS.blocks, `${label}: ${blocks.length} blocks > ${LIMITS.blocks}`);
  const actionIds: string[] = [];
  const blockIds: string[] = [];
  for (const block of blocks) {
    if (block.block_id) { blockIds.push(block.block_id); assert.ok(block.block_id.length <= LIMITS.blockId, `${label}: block_id too long`); }
    if (block.type === "actions") {
      assert.ok(block.elements.length >= 1 && block.elements.length <= LIMITS.actionsElements, `${label}: an actions block holds ${block.elements.length} elements`);
      for (const element of block.elements) {
        assert.equal(element.type, "button", `${label}: the wizard is buttons only`);
        assert.ok(element.text.text.length >= 1 && element.text.text.length <= LIMITS.buttonText, `${label}: button text "${element.text.text}"`);
        assert.ok(String(element.value ?? "").length <= LIMITS.buttonValue, `${label}: button value too long`);
        assert.ok(element.action_id.length <= LIMITS.actionId, `${label}: action_id too long`);
        actionIds.push(element.action_id);
      }
    } else if (block.type === "section") {
      assert.ok(block.text.text.length <= LIMITS.sectionText, `${label}: section text too long`);
      const accessory = block.accessory;
      if (accessory) {
        actionIds.push(accessory.action_id);
        assert.ok(accessory.options.length >= 1 && accessory.options.length <= LIMITS.options, `${label}: ${accessory.options.length} options`);
        for (const option of accessory.options) {
          assert.ok(option.text.text.length <= LIMITS.optionText && String(option.value).length <= LIMITS.optionValue, `${label}: option ${option.value}`);
        }
        // Slack refuses an empty initial_options list.
        if (accessory.initial_options) assert.ok(accessory.initial_options.length >= 1);
      }
    } else if (block.type === "context") {
      assert.ok(block.elements.length <= LIMITS.contextElements, `${label}: context elements`);
      for (const element of block.elements) assert.ok(element.text.length <= LIMITS.contextText, `${label}: context text too long`);
    } else {
      assert.fail(`${label}: unexpected block type ${block.type}`);
    }
  }
  // Slack requires every action_id (and block_id) in one message to be unique.
  assert.equal(new Set(actionIds).size, actionIds.length, `${label}: duplicate action_id`);
  assert.equal(new Set(blockIds).size, blockIds.length, `${label}: duplicate block_id`);
}

// Many licenses of Antigravity — more than the license step can show — registered the way
// license-adapters.js registers an added record, and enabled.
const LICENSES = Array.from({ length: 120 }, (_, i) => `agy-api-${(0xa0000000 + i).toString(16)}`);
const agy = registry.adapterFor("agy") as Row;
const builtinOnly = () => registry.engineRegistry.setDynamic([]);
saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true, ...Object.fromEntries(LICENSES.map((id) => [id, true])) } });
registry.engineRegistry.setDynamic(LICENSES.map((id, i) => ({
  ...agy, id, label: `Antigravity key ${i + 1} with a long descriptive name for the license step`,
  license: Object.freeze({ kind: "agy-api", kindLabel: "Gemini API key or model gateway", type: "api", typeLabel: "API", channelId: "" }),
})));
test.after(builtinOnly);

const THREAD = "1767312000.000200";
const meta = { channelId: "C_MW_LIMITS", isDM: false, engine: "claude" };

test("the harness step offers three harnesses and stays within Block Kit limits", () => {
  assert.deepEqual(harnessChoices(meta).map((choice: Row) => choice.label), ["Claude Code", "Codex", "Antigravity"]);
  assertWithinBlockKit(wizard.modelWizardScopeBlocks({ threadTs: THREAD, meta }), "scope");
  assert.match(wizard.modelWizardText(meta), /harness \(Claude Code \/ Codex \/ Antigravity\)/);
  for (const scope of ["thread", "channel"]) {
    const blocks = wizard.modelWizardEngineBlocks({ scope, threadTs: THREAD, meta });
    assertWithinBlockKit(blocks, `harness/${scope}`);
    const harnessButtons = blocks.filter((b: Row) => b.type === "actions").flatMap((b: Row) => b.elements).map((e: Row) => e.action_id).filter((id: string) => /^cg_mw_engine_(?!reset$)/.test(id));
    assert.deepEqual(harnessButtons, ["cg_mw_engine_claude", "cg_mw_engine_codex", "cg_mw_engine_agy"]);
  }
});

test("the license step of a harness with more licenses than Slack can list stays within the limits", () => {
  for (const [engine, pool] of [[LICENSES[0], ""], [LICENSES[3], [LICENSES[3], ...LICENSES.slice(10, 90)]], [LICENSES[0], "any"]] as const) {
    const blocks = wizard.modelWizardLicenseBlocks({ scope: "thread", threadTs: THREAD, meta, engine, pool });
    assert.ok(blocks, "a harness with several usable licenses has a license step");
    assertWithinBlockKit(blocks, `license/${engine}/${Array.isArray(pool) ? "pool" : pool || "none"}`);
    assert.match(blocks[0].text.text, /^\*Which Antigravity license\?\*/);
  }
  // The harness step and the done card name a stored long pool too: clipped, never refused.
  const pooled = { ...meta, engine: LICENSES[3], licensePool: [LICENSES[3], ...LICENSES.slice(10, 90)] };
  assertWithinBlockKit(wizard.modelWizardEngineBlocks({ scope: "channel", threadTs: THREAD, meta: pooled }), "harness/long pool");
  assertWithinBlockKit(wizard.modelWizardEngineBlocks({ scope: "thread", threadTs: THREAD, meta, threadEngine: pooled.engine, threadPool: pooled.licensePool }), "harness/thread long pool");
  const current = wizard.modelWizardEngineBlocks({ scope: "channel", threadTs: THREAD, meta: pooled })[0].text.text as string;
  assert.match(current, /…`$/, "the pool in words is cut with an ellipsis");
  // The done card the last click paints, and its notification text, for that same long pool.
  for (const scope of ["channel", "thread"]) {
    const done = wizard.modelWizardDoneMessage({ scope, threadTs: THREAD, isDM: false, engine: pooled.engine, pool: pooled.licensePool, meta: pooled, model: "", effort: "high", movedThread: "license" });
    assertWithinBlockKit(done.blocks, `done/${scope} long pool`);
    assert.match(done.blocks[0].text.text, /^✅ Runtime updated for .*\nHarness: \*Antigravity[^*]*…\*/, "the card names the pool, cut with an ellipsis");
    assert.match(done.text, /Harness: Antigravity[^.]*…\. Model: default\. Effort: high\.$/);
    assert.ok(done.text.length <= LIMITS.sectionText, "the message text stays short as well");
  }
});

test("the model and effort steps of each harness stay within the limits, also with a long model list", () => {
  for (const engine of ["claude", "codex", LICENSES[0]]) {
    for (const licenseStep of [false, true]) {
      assertWithinBlockKit(wizard.modelWizardModelBlocks({ scope: "thread", threadTs: THREAD, engine, current: "", isDM: false, licenseStep }), `model/${engine}`);
    }
    assertWithinBlockKit(wizard.modelWizardEffortBlocks({ scope: "thread", threadTs: THREAD, engine, model: "", current: "", isDM: false }), `effort/${engine}`);
  }
  // A provider license can list far more models than a built-in harness: the rows split at 25.
  const listed = Array.from({ length: 400 }, (_, i) => ({ value: `gemini-model-${i}`, label: `gemini-model-${i}` }));
  const blocks = wizard.modelWizardModelBlocks({ scope: "thread", threadTs: THREAD, engine: LICENSES[0], current: "", isDM: false, models: listed });
  assertWithinBlockKit(blocks, "model/long list");
  assert.equal(blocks.filter((b: Row) => b.type === "actions").flatMap((b: Row) => b.elements).length, 401 + 1, "every model, the default and Back");
});
