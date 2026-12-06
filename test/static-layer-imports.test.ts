// The layering rule (scripts/static-layer-imports.mjs, run by `npm run check:static`): nothing
// outside a chat system's own folder imports it, except the wiring files. Zero-tolerance: the
// crossings recorded when the rule was adopted are all gone, and so is the list that recorded
// them. Fixtures are source TEXT; nothing here is executed.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";

const rule = await import("../scripts/static-layer-imports.mjs");
const { CHAT_SYSTEMS, WIRING, chatSystemOf, homeOf, findLayerCrossings, crossingErrors, scanTree } = rule;
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const targets = (file: string, source: string) => findLayerCrossings(file, source).map((found: { target: string }) => found.target);

test("the core importing a chat system is a crossing, named with its line; the chat-surface layer and packages are not", () => {
  const source = [
    'import express from "express";',
    'import { postNotice } from "../platforms/notify.js";',
    'import { deliver } from "../slack/deliver.js";',
    'import { cards } from "../platforms/googlechat/cards.js";',
    'import { adapter } from "../platforms/msteams.js";',
  ].join("\n");
  const found = findLayerCrossings("src/gateway/feature.js", source);
  assert.deepEqual(found, [
    { file: "src/gateway/feature.js", target: "src/slack/deliver.js", line: 3, from: "core", into: "slack" },
    { file: "src/gateway/feature.js", target: "src/platforms/googlechat/cards.js", line: 4, from: "core", into: "googlechat" },
  ], "the adapter file src/platforms/msteams.js is the chat-surface layer, not the Teams folder");
  assert.deepEqual(targets("src/engines/runner.js", 'import { blocks } from "../slack/reply-blocks.js";'), ["src/slack/reply-blocks.js"]);
  assert.deepEqual(targets("src/mcp/tools/thing.ts", 'import { x } from "../../slack/thread-keys.js";'), ["src/slack/thread-keys.js"]);
  assert.deepEqual(targets("test/thing.test.js", 'import { x } from "../src/slack/thread-keys.js";'), [], "only src/ is checked");
});

test("a chat system imports itself freely, from its folder and its adapter file; another chat system is a crossing", () => {
  assert.equal(chatSystemOf("src/slack/app.js"), "slack");
  assert.equal(chatSystemOf("src/platforms/slack.js"), "");
  assert.equal(homeOf("src/platforms/slack.js"), "slack");
  assert.equal(homeOf("src/platforms/notify.js"), "");
  assert.deepEqual(targets("src/slack/app.js", 'import { a } from "./deliver.js";\nimport { b } from "../platforms/notify.js";'), []);
  assert.deepEqual(targets("src/platforms/slack.js", 'import { a } from "../slack/format.js";'), []);
  assert.deepEqual(targets("src/platforms/msteams/controls.js", 'import { a } from "./cards.js";'), []);
  const found = findLayerCrossings("src/platforms/googlechat.js", 'import { a } from "./googlechat/api.js";\nimport { b } from "../slack/directory.js";');
  assert.deepEqual(found.map((item: { target: string; from: string; into: string }) => [item.target, item.from, item.into]), [["src/slack/directory.js", "googlechat", "slack"]]);
  assert.deepEqual(targets("src/platforms/msteams/webhook.js", 'import { a } from "../googlechat/pubsub.js";'), ["src/platforms/googlechat/pubsub.js"]);
});

test("re-exports and literal dynamic imports count; computed paths and type-only imports do not; a target is reported once", () => {
  const source = [
    'export { deliver } from "../slack/deliver.js";',
    'export * from "../slack/format.js";',
    'const late = await import("../slack/progress.js");',
    "const tpl = await import(`../slack/footer.js`);",
    'const again = await import("../slack/progress.js");',
    'const computed = await import(`../${"slack"}/util.js`);',
    "const other = await import(somewhere);",
  ].join("\n");
  assert.deepEqual(targets("src/gateway/feature.js", source), ["src/slack/deliver.js", "src/slack/format.js", "src/slack/progress.js", "src/slack/footer.js"]);
  const typed = 'import type { SlackClient } from "../slack/types.ts";\nimport { type Row, list } from "../slack/home-threads.js";\nexport const x: Row | SlackClient | null = list();';
  assert.deepEqual(targets("src/gateway/feature.ts", stripTypeScriptTypes(typed, { mode: "strip" })), ["src/slack/home-threads.js"],
    "an erased type import is not a runtime dependency; a value import beside a type is");
});

test("the wiring files may import every chat system, and each one exists with a reason", () => {
  for (const [file, why] of Object.entries(WIRING)) {
    assert.ok(existsSync(path.join(repoRoot, file)), `${file} exists`);
    assert.ok(String(why).length > 10, `${file} says why`);
    assert.deepEqual(targets(file, 'import { a } from "./slack/manager.js";\nimport { b } from "./platforms/msteams/transport.js";\nimport { c } from "../slack/x.js";'), []);
  }
  assert.ok(Object.keys(WIRING).length <= 3, "the wiring list stays short: a new entry is a design decision");
  for (const system of Object.values(CHAT_SYSTEMS) as { dir: string; adapter: string }[]) {
    assert.ok(existsSync(path.join(repoRoot, system.dir)) && existsSync(path.join(repoRoot, system.adapter)), `${system.dir} and ${system.adapter} exist`);
  }
});

test("every crossing fails with the file and line; there is no record that admits one", () => {
  const crossings = [
    ...findLayerCrossings("src/gateway/new.js", '\n\nimport { a } from "../slack/deliver.js";'),
    ...findLayerCrossings("src/platforms/msteams/new.js", 'import { a } from "../../slack/approvals.js";'),
  ];
  const errors = crossingErrors(crossings);
  assert.equal(errors.length, 2, errors.join("\n"));
  assert.match(errors[0], /^src\/gateway\/new\.js:3: imports src\/slack\/deliver\.js\. The core must not import the slack chat system directly: put the feature in the core/);
  assert.match(errors[1], /^src\/platforms\/msteams\/new\.js:1: imports src\/slack\/approvals\.js\. Another chat system \(msteams\) must not import the slack chat system directly/);
  assert.deepEqual(crossingErrors([]), []);
  for (const name of ["readBaseline", "formatBaseline", "compareWithBaseline", "keptEntries", "BASELINE_FILE"]) {
    assert.ok(!Object.hasOwn(rule, name), `${name}: the rule has no baseline to read, write or prune`);
  }
});

test("this repository: no crossing, empty and stays empty, and the shared modules carry none", () => {
  const crossings = scanTree(repoRoot);
  assert.deepEqual(crossingErrors(crossings), [], "no import of a chat system from outside it");
  assert.deepEqual(crossings, []);
  assert.ok(!existsSync(path.join(repoRoot, "scripts/layer-import-baseline.json")),
    "the adoption list (104 crossings) is gone: nothing records a crossing, so none can be admitted by a hand edit");
  const script = readFileSync(path.join(repoRoot, "scripts/static-layer-imports.mjs"), "utf8");
  assert.ok(!/readFileSync\([^)]*baseline|--prune/.test(script.split("\n").filter((line) => !line.startsWith("//")).join("\n")), "the check reads no baseline and has no prune mode");
  for (const file of ["src/gateway/conversations.ts", "src/gateway/delegated-turn.ts", "src/gateway/dm-conversations.ts", "src/gateway/message-flow.ts",
    "src/gateway/chat-feature.ts", "src/gateway/turn-replies.ts", "src/gateway/run.ts", "src/mcp/tools/my-conversations.ts", "src/platforms/ingest.js",
    "src/platforms/notify.js", "src/platforms/connector.js"]) {
    assert.ok(existsSync(path.join(repoRoot, file)), `${file} exists`);
  }
});
