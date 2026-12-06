// The guard rails (scripts/static-guard-rails.mjs, run by `npm run check:static`): comparisons
// with a chat system's or a harness's name outside its layer, SQL statements in the chat folders
// and front doors, a chat system's card markup outside the chat folders and the card renderers,
// JavaScript files under src/ and the files that prepare SQL outside a store module are recorded
// once and may only shrink. The harness check is zero-tolerance: nothing is recorded, every site
// fails, and it also covers the dashboard sources (ui/ and the hand-written public/ files).
// Fixtures are source TEXT in a scratch tree; nothing here is executed.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";

const rule = await import("../scripts/static-guard-rails.mjs");
const { BASELINE_FILE, COUNT_CHECKS, FILE_LIST_CHECKS, STORAGE_MODULES, HARNESS_EXEMPT_FILES, ADMIN_BUILD_MARKER, isSqlHome, literalComparisons, prepareCalls, nativeCardLiterals, findGuardRailSites, emptyScan, addFile,
  readBaseline, formatBaseline, recordsOf, compareWithBaseline, prunedRecords, totalsOf, summaryLines, scanTree, runGuardRails, PLATFORM_IDS, HARNESS_IDS } = rule;
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const lines = (sites: { line: number }[]) => sites.map((site) => site.line);
/** One repository file as the scan reads it: type annotations erased. */
const source = (file: string) => {
  const raw = readFileSync(path.join(repoRoot, file), "utf8");
  return file.endsWith(".ts") ? stripTypeScriptTypes(raw, { mode: "strip" }) : raw;
};
const counts = (file: string, source: string) => Object.fromEntries(Object.entries(findGuardRailSites(file, source)).map(([key, sites]) => [key, (sites as unknown[]).length]));

/** A scratch tree: `files` written under a new temp folder, with the baseline that records it exactly. */
function fixtureTree(files: Record<string, string>) {
  const root = mkdtempSync(path.join(os.tmpdir(), "cg-guard-rails-"));
  const write = (file: string, source: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), source);
  };
  for (const [file, source] of Object.entries(files)) write(file, source);
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  writeFileSync(path.join(root, BASELINE_FILE), formatBaseline(recordsOf(scanTree(root))));
  return {
    root,
    write,
    remove: (file: string) => rmSync(path.join(root, file)),
    baseline: () => JSON.parse(readFileSync(path.join(root, BASELINE_FILE), "utf8")),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("a comparison is ===, !==, ==, != or a case label with the name as a plain string; comments, lists, keys and longer strings are not", () => {
  const source = [
    'if (platform === "slack") a();',
    'if ("msteams" !== platform) b();',
    "if (platform == `googlechat`) c();",
    'switch (platform) { case "slack": break; case "other": break; default: break; }',
    '// if (platform === "slack") commented();',
    'const note = "platform === \\"slack\\"";',
    'const known = ["slack", "msteams"].includes(platform);',
    'const table = { slack: 1, "msteams": 2 };',
    'if (platform === "slack-enterprise") d();',
    "if (platform === `slack${suffix}`) e();",
    'post("slack");',
    'if (platform < "slack") f();',
  ].join("\n");
  assert.deepEqual(literalComparisons(source, PLATFORM_IDS), [
    { line: 1, name: "slack" }, { line: 2, name: "msteams" }, { line: 3, name: "googlechat" }, { line: 4, name: "slack" },
  ]);
  assert.deepEqual(literalComparisons(source, HARNESS_IDS), []);
  const harness = 'if (adapter.cli === "codex" || adapter.modelFamily !== "claude") x();\nswitch (engine) { case "qwen": break; }\nif (a === "claude" && "claude" === b) y();';
  assert.deepEqual(literalComparisons(harness, HARNESS_IDS).map((site: { line: number; name: string }) => `${site.line}:${site.name}`),
    ["1:codex", "1:claude", "2:qwen", "3:claude", "3:claude"]);
  const typed = 'type Id = "slack" | "msteams";\nexport function f(id: Id, engine: "claude" | "codex"): boolean { return (id as string) === "slack"; }';
  assert.deepEqual(lines(literalComparisons(stripTypeScriptTypes(typed, { mode: "strip" }), PLATFORM_IDS)), [2], "an erased type is not a comparison");
  assert.deepEqual(literalComparisons(stripTypeScriptTypes(typed, { mode: "strip" }), HARNESS_IDS), []);
});

test("a .prepare( call is any call of a member named prepare; the word in a comment or a string is not", () => {
  const source = [
    'const row = db.prepare("SELECT 1").get();',
    "const stmt = getDb()?.prepare(`SELECT 2`);",
    'const late = db["prepare"]("SELECT 3");',
    '// db.prepare("SELECT 4")',
    'const text = "db.prepare(sql)";',
    "prepare(sql);",
    "const ref = db.prepare;",
  ].join("\n");
  assert.deepEqual(lines(prepareCalls(source)), [1, 2, 3]);
});

test("a native card literal is a Block Kit action_id or block type, an Adaptive card or action type, or a Cards v2 button, selector or click key", () => {
  const source = [
    'const a = { type: "section", text: { type: "mrkdwn", text: "x" } };',
    'const b = { type: "actions", elements: [{ type: "button", action_id: "go", value: "1" }] };',
    'const c = { type: "AdaptiveCard", actions: [{ type: "Action.Execute", fallback: { type: "Action.Submit" } }] };',
    'const d = { buttonList: { buttons: [{ text: "x", onClick: { action: { function: "f" } } }] } };',
    'const e = { "selectionInput": { name: "pick" } };',
    '// type: "section", action_id: "commented out"',
    'const f = { type: "button", class: "ab-btn", label: "Action.Execute is a word here", note: "AdaptiveCards" };',
    'const g = ["section"].includes(kind) && { kind: "section", id: "action_id" };',
  ].join("\n");
  assert.deepEqual(nativeCardLiterals(source).map((site: { line: number; kind: string }) => [site.line, site.kind]), [
    [1, "Block Kit"], [1, "Block Kit"], [2, "Block Kit"], [2, "Block Kit"],
    [3, "Adaptive Card"], [3, "Adaptive Card"], [3, "Adaptive Card"],
    [4, "Cards v2"], [4, "Cards v2"], [5, "Cards v2"],
  ]);
  assert.deepEqual(counts("src/gateway/feature.ts", source), { nativeCardLiterals: 10 });
  for (const file of ["src/slack/footer.js", "src/platforms/msteams/cards.js", "src/platforms/googlechat/cards.js", "src/slack/ui-render.ts",
    "src/platforms/msteams/ui-render.ts", "src/platforms/googlechat/ui-render.ts"]) {
    assert.deepEqual(counts(file, source), {}, `${file} writes its own chat system's cards`);
  }
  assert.deepEqual(counts("src/platforms/notify.js", source), { nativeCardLiterals: 10 }, "the chat-surface layer outside the chat folders is checked");
});

test("each check covers its own files: chat folders and descriptors for chat-system names, src/engines for harness names, leaves and front doors for SQL", () => {
  const source = 'if (p === "slack" || e === "codex") db.prepare("SELECT 1");';
  assert.deepEqual(counts("src/gateway/feature.js", source), { platformLiterals: 1, harnessLiterals: 1 }, "the core may hold SQL in a store module; not counted here");
  assert.deepEqual(counts("src/web/routes/thing.ts", source), { platformLiterals: 1, harnessLiterals: 1, sqlPrepare: 1 });
  assert.deepEqual(counts("src/mcp/tools/thing.js", source), { platformLiterals: 1, harnessLiterals: 1, sqlPrepare: 1 });
  assert.deepEqual(counts("src/engines/codex.js", source), { platformLiterals: 1 });
  for (const file of ["src/slack/app.js", "src/platforms/msteams/transport.js", "src/platforms/googlechat/api.ts"]) {
    assert.deepEqual(counts(file, source), { harnessLiterals: 1, sqlPrepare: 1 }, `${file} may name its own chat system`);
  }
  for (const name of ["slack", "msteams", "googlechat", "adapters", "registry", "contract", "ids"]) {
    assert.deepEqual(counts(`src/platforms/${name}.js`, source), { harnessLiterals: 1 }, `the descriptor file ${name}.js`);
    assert.deepEqual(counts(`src/platforms/${name}.ts`, source), { harnessLiterals: 1 }, "a descriptor keeps its exemption as TypeScript");
  }
  assert.deepEqual(counts("src/platforms/notify.js", source), { platformLiterals: 1, harnessLiterals: 1 }, "the rest of the chat-surface layer is checked");
  assert.deepEqual(counts("src/platforms/format/slack.js", source), { platformLiterals: 1, harnessLiterals: 1 }, "only the top-level descriptor files are exempt");
  assert.deepEqual(counts("test/thing.test.js", source), {}, "only src/ and the dashboard sources are checked");
  assert.deepEqual(counts("src/db/migrations.js", source), { platformLiterals: 1 }, "the append-only migrations may rewrite stored engine ids");
  assert.deepEqual(counts("src/db/other.js", source), { platformLiterals: 1, harnessLiterals: 1 }, "only the named migrations file is exempt");
  for (const file of ["ui/admin/thing.ts", "ui/kit/thing.ts", "public/app.js", "public/activity/call-history.ts"]) {
    assert.deepEqual(counts(file, source), { harnessLiterals: 1 }, `${file}: only the harness check covers the dashboard sources`);
  }
  assert.deepEqual(counts("public/ui/kit/thing.js", source), {}, "public/ui/ is npm run build:ui's output");
  assert.deepEqual(counts("public/admin-thing.js", `${ADMIN_BUILD_MARKER}admin-thing.ts by npm run build:admin.\n${source}`), {},
    "a build:admin copy is skipped: its ui/admin/ source is scanned");
  assert.deepEqual(counts("public/activity/thing.js", `${ADMIN_BUILD_MARKER}thing.ts by npm run build:admin.\n${source}`), { harnessLiterals: 1 },
    "build:admin writes only into public/ itself");
  const scan = emptyScan();
  addFile(scan, "test/thing.test.js", source);
  addFile(scan, "scripts/tool.mjs", source);
  addFile(scan, "public/app.js", source);
  assert.deepEqual(recordsOf(scan).javascriptFiles.size, 0, "a JavaScript file outside src/ is not recorded");
  assert.deepEqual([...scan.harnessLiterals.keys()], ["public/app.js"]);
  assert.equal(scan.platformLiterals.size + scan.sqlCoreFiles.size, 0, "the other checks keep their src/ scope");
});

test("a recorded count passes; more sites in a file, or an unrecorded file, fails with the file and lines; fewer fails until pruned", () => {
  const scan = emptyScan();
  addFile(scan, "src/gateway/old.js", 'if (p === "slack") a();\nif (p === "msteams") b();');
  addFile(scan, "src/gateway/grew.js", 'if (e === "claude") a();\n\nif (e !== "codex") b();');
  addFile(scan, "src/gateway/fresh.ts", 'export const x = p === "googlechat";');
  addFile(scan, "src/web/shrunk.js", 'db.prepare("SELECT 1");');
  addFile(scan, "src/slack/new-sql.js", '\ndb.prepare("SELECT 1");');
  const baseline = readBaseline(JSON.stringify({
    platformLiterals: { "src/gateway/old.js": 2, "src/gateway/gone.js": 3 },
    sqlPrepare: { "src/web/shrunk.js": 4 },
    nativeCardLiterals: {},
    javascriptFiles: ["src/gateway/old.js", "src/gateway/grew.js", "src/web/shrunk.js", "src/gateway/converted.js"],
    sqlCoreFiles: ["src/web/shrunk.js", "src/gateway/moved-out.js"],
  }));
  const errors = compareWithBaseline(scan, baseline);
  assert.equal(errors.length, 9, errors.join("\n"));
  assert.match(errors[0], /^src\/gateway\/fresh\.ts:1: compares a value with "googlechat" 1 time \(lines 1\); none recorded\. Declare the difference as a capability/);
  assert.match(errors[1], /guard-rail-baseline\.json: platformLiterals: src\/gateway\/gone\.js now holds 0, 3 recorded\. Remove the record \(node scripts\/static-guard-rails\.mjs --prune\)/);
  assert.match(errors[2], /^src\/gateway\/grew\.js:1: compares a value with "claude", "codex" 2 times \(lines 1, 3\); none allowed \(zero-tolerance\)\. Put the difference on the engine adapter's manifest/);
  assert.match(errors[3], /guard-rail-baseline\.json: sqlPrepare: src\/web\/shrunk\.js now holds 1, 4 recorded\. Lower the record/);
  assert.match(errors[4], /^src\/slack\/new-sql\.js:2: prepares a SQL statement 1 time \(lines 2\); none recorded\. A chat system and a front door reach data through a store module/);
  assert.match(errors[5], /^src\/slack\/new-sql\.js: a new JavaScript file under src\/\. New source is TypeScript/);
  assert.match(errors[6], /guard-rail-baseline\.json: javascriptFiles: src\/gateway\/converted\.js is gone or converted\. Remove the record/);
  assert.match(errors[7], /^src\/slack\/new-sql\.js:2: prepares a SQL statement outside a store module 1 time \(lines 2\); the file is not recorded\. Put the statement in a store module next to it/);
  assert.match(errors[8], /guard-rail-baseline\.json: sqlCoreFiles: src\/gateway\/moved-out\.js prepares no SQL any more, or is gone\. Remove the record \(node scripts\/static-guard-rails\.mjs --prune\)/);
  assert.deepEqual(compareWithBaseline(scan, recordsOf(scan)).length, 1, "the exact records pass, except a zero-tolerance check's");
});

test("pruning only lowers: counts drop to what exists, gone files leave, and nothing unrecorded or grown is added", () => {
  const scan = emptyScan();
  addFile(scan, "src/gateway/b.js", 'if (p === "slack") a();');
  addFile(scan, "src/gateway/grew.js", 'if (p === "slack" || p === "msteams") a();');
  addFile(scan, "src/gateway/unrecorded.js", 'if (p === "slack") a();');
  const baseline = readBaseline(JSON.stringify({
    platformLiterals: { "src/gateway/b.js": 3, "src/gateway/grew.js": 1, "src/gateway/a.js": 2 },
    harnessLiterals: {},
    sqlPrepare: { "src/web/zero.js": 1 },
    nativeCardLiterals: {},
    javascriptFiles: ["src/gateway/grew.js", "src/gateway/b.js", "src/gateway/a.js"],
    sqlCoreFiles: ["src/gateway/a.js", "src/gateway/b.js"],
  }));
  const kept = prunedRecords(scan, baseline);
  const text = formatBaseline(kept);
  assert.deepEqual(JSON.parse(text), {
    platformLiterals: { "src/gateway/b.js": 1, "src/gateway/grew.js": 1 },
    sqlPrepare: {},
    nativeCardLiterals: {},
    javascriptFiles: ["src/gateway/b.js", "src/gateway/grew.js"],
    sqlCoreFiles: [],
  });
  assert.equal(formatBaseline(prunedRecords(scan, readBaseline(text))), text, "pruning twice changes nothing");
  assert.equal(compareWithBaseline(scan, readBaseline(text)).length, 3, "the growth and the unrecorded file still fail after a prune");
  assert.deepEqual(totalsOf(kept).platformLiterals, { total: 2, files: 2 });
  const empty = '"platformLiterals":{},"harnessLiterals":{},"sqlPrepare":{},"nativeCardLiterals":{},"javascriptFiles":[],"sqlCoreFiles":[]';
  for (const bad of ["[]", "{}", `{${empty.replace('"sqlPrepare":{},', "")}}`, `{${empty.replace('"harnessLiterals":{}', '"harnessLiterals":[]')}}`,
    `{${empty.replace('"platformLiterals":{}', '"platformLiterals":{"src/a.js":0}')}}`, `{${empty.replace('"platformLiterals":{}', '"platformLiterals":{"src/a.js":"2"}')}}`,
    `{${empty.replace('"javascriptFiles":[]', '"javascriptFiles":{}')}}`, `{${empty.replace('"javascriptFiles":[]', '"javascriptFiles":[1]')}}`,
    `{${empty.replace(',"sqlCoreFiles":[]', "")}}`, `{${empty.replace('"sqlCoreFiles":[]', '"sqlCoreFiles":{"src/a.js":1}')}}`, `{${empty.replace('"sqlCoreFiles":[]', '"sqlCoreFiles":[null]')}}`]) {
    assert.throws(() => readBaseline(bad), /expected/, bad);
  }
  assert.doesNotThrow(() => readBaseline(`{${empty}}`));
  assert.doesNotThrow(() => readBaseline(`{${empty.replace('"harnessLiterals":{},', "")}}`), "a zero-tolerance check has no entry");
  assert.throws(() => readBaseline(`{${empty.replace('"harnessLiterals":{}', '"harnessLiterals":{"src/gateway/a.js":1}')}}`),
    /^Error: harnessLiterals is zero-tolerance: put the difference on the engine manifest instead of recording it$/);
});

test("a fixture tree: each check passes as recorded, fails on a new violation, and fails on a removed one until --prune", () => {
  const tree = fixtureTree({
    "src/gateway/feature.js": 'export const a = (p) => p === "slack";\n',
    "src/web/routes/list.js": 'export const rows = (db) => [db.prepare("SELECT 1").all(), db.prepare("SELECT 2").all()];\n',
    "src/slack/app.js": 'export const own = (p) => p === "slack";\n',
    "src/engines/codex.js": 'export const own = (e) => e === "codex";\n',
    "src/gateway/typed.ts": "export const n: number = 1;\n",
  });
  try {
    assert.deepEqual(tree.baseline(), {
      platformLiterals: { "src/gateway/feature.js": 1 },
      sqlPrepare: { "src/web/routes/list.js": 2 },
      nativeCardLiterals: {},
      javascriptFiles: ["src/engines/codex.js", "src/gateway/feature.js", "src/slack/app.js", "src/web/routes/list.js"],
      sqlCoreFiles: ["src/web/routes/list.js"],
    });
    const passed = runGuardRails(tree.root);
    assert.equal(passed.code, 0);
    assert.deepEqual(passed.out, [
      "Chat-system literal check passed: 1 recorded comparisons with a chat system's id outside the chat folders in 1 file, none new.",
      "Harness literal check passed: none (zero-tolerance); no comparisons with a harness name outside src/engines/ (src/, ui/ and the hand-written public/ files).",
      "SQL placement check passed: 2 recorded `.prepare(` calls in the chat folders, src/web/ and src/mcp/ in 1 file, none new.",
      "Native card check passed: 0 recorded chat-system card literals outside the chat folders and the card renderers in 0 files, none new.",
      "JavaScript file check passed: 4 recorded JavaScript files under src/, none new.",
      "Core SQL file check passed: 1 recorded files under src/ that prepare SQL outside a store module, none new.",
    ]);
    assert.deepEqual(passed.out, summaryLines(scanTree(tree.root)));

    // One new violation per check. Each fails alone, with the file it is in.
    const original = readFileSync(path.join(tree.root, "src/gateway/feature.js"), "utf8");
    const cases: [string, string, RegExp][] = [
      ["src/gateway/feature.js", `${original}export const b = (p) => p !== "msteams";\n`, /^src\/gateway\/feature\.js:1: compares a value with "slack", "msteams" 2 times \(lines 1, 2\); 1 recorded/],
      ["src/gateway/feature.js", `${original}export const b = (a) => a.cli === "claude";\n`, /^src\/gateway\/feature\.js:2: compares a value with "claude" 1 time \(lines 2\); none allowed \(zero-tolerance\)/],
      ["src/gateway/typed.ts", 'export const n: number = 1;\nexport const q = (db: { prepare(sql: string): unknown }, p: string) => p === "googlechat";\n', /^src\/gateway\/typed\.ts:2: compares a value with "googlechat" 1 time \(lines 2\); none recorded/],
    ];
    for (const [file, source, expected] of cases) {
      const before = readFileSync(path.join(tree.root, file), "utf8");
      tree.write(file, source);
      const failed = runGuardRails(tree.root);
      assert.equal(failed.code, 1, file);
      assert.equal(failed.err.length, 1, failed.err.join("\n"));
      assert.match(failed.err[0], expected);
      tree.write(file, before);
    }
    tree.write("src/mcp/tools/new-tool.ts", 'export const get = (db: { prepare(sql: string): unknown }) => db.prepare("SELECT 1");\n');
    let failed = runGuardRails(tree.root);
    assert.equal(failed.code, 1);
    assert.equal(failed.err.length, 2, failed.err.join("\n"));
    assert.match(failed.err[0], /^src\/mcp\/tools\/new-tool\.ts:1: prepares a SQL statement 1 time \(lines 1\); none recorded/);
    assert.match(failed.err[1], /^src\/mcp\/tools\/new-tool\.ts:1: prepares a SQL statement outside a store module 1 time \(lines 1\); the file is not recorded/);
    tree.remove("src/mcp/tools/new-tool.ts");
    tree.write("src/gateway/new-module.js", "export const n = 1;\n");
    failed = runGuardRails(tree.root);
    assert.deepEqual([failed.code, failed.err.length], [1, 1], failed.err.join("\n"));
    assert.match(failed.err[0], /^src\/gateway\/new-module\.js: a new JavaScript file under src\//);
    assert.equal(runGuardRails(tree.root, { prune: true }).code, 0);
    assert.equal(runGuardRails(tree.root).code, 1, "pruning never records a new violation");
    tree.remove("src/gateway/new-module.js");
    assert.equal(runGuardRails(tree.root).code, 0);

    // One removed violation per check. Each fails until the record is lowered.
    tree.write("src/gateway/feature.js", "export const a = () => true;\n");
    tree.write("src/web/routes/list.js", 'export const rows = (db) => [db.prepare("SELECT 1").all()];\n');
    tree.remove("src/slack/app.js");
    tree.write("src/slack/app.ts", 'export const own = (p: string) => p === "slack";\n');
    failed = runGuardRails(tree.root);
    assert.equal(failed.code, 1);
    assert.deepEqual(failed.err, [
      `${BASELINE_FILE}: platformLiterals: src/gateway/feature.js now holds 0, 1 recorded. Remove the record (node scripts/static-guard-rails.mjs --prune).`,
      `${BASELINE_FILE}: sqlPrepare: src/web/routes/list.js now holds 1, 2 recorded. Lower the record (node scripts/static-guard-rails.mjs --prune).`,
      `${BASELINE_FILE}: javascriptFiles: src/slack/app.js is gone or converted. Remove the record (node scripts/static-guard-rails.mjs --prune).`,
    ]);
    const pruned = runGuardRails(tree.root, { prune: true });
    assert.deepEqual(pruned, { code: 0, err: [], out: [
      "platformLiterals: pruned 1; 0 remain.", "harnessLiterals: zero-tolerance; nothing recorded.", "sqlPrepare: pruned 1; 1 remain.", "nativeCardLiterals: pruned 0; 0 remain.",
      "javascriptFiles: pruned 1; 3 remain.",
      "sqlCoreFiles: pruned 0; 1 remain.",
    ] });
    assert.deepEqual(tree.baseline(), {
      platformLiterals: {},
      sqlPrepare: { "src/web/routes/list.js": 1 },
      nativeCardLiterals: {},
      javascriptFiles: ["src/engines/codex.js", "src/gateway/feature.js", "src/web/routes/list.js"],
      sqlCoreFiles: ["src/web/routes/list.js"],
    });
    assert.equal(runGuardRails(tree.root).code, 0);
  } finally {
    tree.cleanup();
  }
});

test("a fixture tree: the harness check is zero-tolerance in src/, ui/ and public/, a hand-added record is refused, and the exempt and generated files are not scanned", () => {
  const probe = "export const p = (e) => e === 'codex';\n";
  const tree = fixtureTree({
    "src/gateway/feature.js": "export const n = 1;\n",
    "src/db/migrations.js": "export const rename = (engine) => (engine === 'codex' ? 'codex-channel' : engine);\n",
    "src/engines/codex.js": "export const own = (e) => e === 'codex';\n",
    "ui/admin/admin-thing.ts": "export const n: number = 1;\n",
    "ui/kit/widget.ts": "export const n: number = 1;\n",
    "public/app.js": "export const n = 1;\n",
    // The generated copies: build:ui's whole folder and a build:admin output. Their sources in ui/ are what is scanned.
    "public/ui/kit/widget.js": `// Generated from ui/kit/widget.ts by npm run build:ui.\n${probe}`,
    "public/admin-thing.js": `${ADMIN_BUILD_MARKER}admin-thing.ts by npm run build:admin.\n${probe}`,
  });
  try {
    assert.ok(!Object.hasOwn(tree.baseline(), "harnessLiterals"), "nothing is recorded for a zero-tolerance check");
    assert.equal(runGuardRails(tree.root).code, 0, "the migrations, src/engines/ and the generated copies are not counted");
    const baselineText = readFileSync(path.join(tree.root, BASELINE_FILE), "utf8");
    for (const [file, original] of [["src/gateway/feature.js", "export const n = 1;\n"], ["ui/kit/widget.ts", "export const n: number = 1;\n"],
      ["public/app.js", "export const n = 1;\n"]]) {
      tree.write(file, `${original}${probe}`);
      const failed = runGuardRails(tree.root);
      assert.deepEqual([failed.code, failed.err.length], [1, 1], failed.err.join("\n"));
      assert.match(failed.err[0], new RegExp(`^${file.replace(/[./]/g, "\\$&")}:2: compares a value with "codex" 1 time \\(lines 2\\); none allowed \\(zero-tolerance\\)\\. Put the difference on the engine adapter's manifest`));
      // A hand-added record does not admit it, and --prune neither launders nor rewrites it.
      const recorded = JSON.parse(baselineText);
      recorded.harnessLiterals = { [file]: 1 };
      writeFileSync(path.join(tree.root, BASELINE_FILE), `${JSON.stringify(recorded, null, 2)}\n`);
      const refused = runGuardRails(tree.root);
      assert.deepEqual(refused, { code: 1, out: [],
        err: [`${BASELINE_FILE}: harnessLiterals is zero-tolerance: put the difference on the engine manifest instead of recording it`] });
      const notPruned = runGuardRails(tree.root, { prune: true });
      assert.equal(notPruned.code, 1);
      assert.deepEqual(JSON.parse(readFileSync(path.join(tree.root, BASELINE_FILE), "utf8")).harnessLiterals, { [file]: 1 }, "a refused baseline is left as it is");
      writeFileSync(path.join(tree.root, BASELINE_FILE), baselineText);
      assert.equal(runGuardRails(tree.root, { prune: true }).code, 0);
      assert.ok(!Object.hasOwn(tree.baseline(), "harnessLiterals"), "pruning writes no record for a zero-tolerance check");
      assert.equal(runGuardRails(tree.root).code, 1, "and the site still fails after it");
      tree.write(file, original);
    }
    assert.equal(runGuardRails(tree.root).code, 0);

    // A dashboard file that does not parse fails the check by name; it is never skipped.
    tree.write("public/broken.js", "export const = ;\n");
    const broken = runGuardRails(tree.root);
    assert.equal(broken.code, 1);
    assert.match(broken.err[0], /^public\/broken\.js: does not parse as a module: /);
  } finally {
    tree.cleanup();
  }
});

test("a file is on the SQL file list when it prepares a statement and is not a store by name, the database layer or a listed storage module", () => {
  const sql = 'export const one = (db) => db.prepare("SELECT 1").get();\n\nexport const two = (db) => db.prepare("SELECT 2").get();';
  const scan = emptyScan();
  const files = ["src/gateway/feature.js", "src/gateway/typed-feature.ts", "src/platforms/inbox.js", "src/util/thing.js", "src/config/thing.js", "src/ee/limits.js",
    "src/gateway/feature-store.ts", "src/gateway/feature-store.js", "src/gateway/sub/deep-store.ts", "src/db/index.js", "src/db/sub/fts.ts",
    "src/gateway/store.ts", "src/gateway/restore.js", "src/gateway/feature-store.test.ts", "src/database/thing.js", ...Object.keys(STORAGE_MODULES),
    "test/thing.test.js", "scripts/tool.mjs"];
  for (const file of files) addFile(scan, file, sql);
  addFile(scan, "src/gateway/no-sql.js", 'export const text = "db.prepare(sql)"; // db.prepare("SELECT 1")');
  addFile(scan, "src/gateway/type-only.ts", stripTypeScriptTypes("export type Db = { prepare(sql: string): unknown };\nexport const n: number = 1;", { mode: "strip" }));
  assert.deepEqual([...recordsOf(scan).sqlCoreFiles].sort(), [
    "src/config/thing.js", "src/database/thing.js", "src/ee/limits.js", "src/gateway/feature-store.test.ts", "src/gateway/feature.js", "src/gateway/restore.js",
    "src/gateway/store.ts", "src/gateway/typed-feature.ts", "src/platforms/inbox.js", "src/util/thing.js",
  ], "a store is `<name>-store.ts` or `.js`; a file merely called store, or with the word elsewhere in its name, is not");
  assert.deepEqual(lines(scan.sqlCoreFiles.get("src/gateway/feature.js") ?? []), [1, 3], "the sites carry their lines for the report");
  for (const file of ["src/gateway/feature-store.ts", "src/db/index.js", ...Object.keys(STORAGE_MODULES)]) assert.equal(isSqlHome(file), true, file);
  for (const file of ["src/gateway/feature.js", "src/dbx/index.js", "src/config/store.ts", "src/gateway/config/store.js"]) assert.equal(isSqlHome(file), false, file);
  // The file list records files, not statements: a recorded file may hold any number.
  assert.deepEqual(compareWithBaseline(scan, recordsOf(scan)), []);
  const errors = compareWithBaseline(scan, { ...recordsOf(scan), sqlCoreFiles: new Set(["src/gateway/feature.js", "src/gateway/emptied.js"]) })
    .filter((line: string) => !line.includes("JavaScript"));
  assert.equal(errors.length, 10, errors.join("\n"));
  assert.equal(errors[0], "src/config/thing.js:1: prepares a SQL statement outside a store module 2 times (lines 1, 3); the file is not recorded. "
    + 'Put the statement in a store module next to it (`<module>-store.ts`) and call that (see "Six more counts only shrink" in AGENTS.md).');
  assert.equal(errors[9], `${BASELINE_FILE}: sqlCoreFiles: src/gateway/emptied.js prepares no SQL any more, or is gone. Remove the record (node scripts/static-guard-rails.mjs --prune).`);
});

test("a fixture tree: SQL in a new core file fails, a recorded file may change its statements, and a file whose SQL moved into a store fails until --prune", () => {
  const tree = fixtureTree({
    "src/gateway/runs.js": 'import { getDb } from "../db/index.js";\nexport const run = (id) => getDb().prepare("SELECT data FROM runs WHERE id = ?").get(id);\n',
    "src/gateway/jobs.js": 'import { getDb } from "../db/index.js";\nexport const job = (id) => getDb().prepare("SELECT data FROM jobs WHERE id = ?").get(id);\n',
    "src/gateway/thread-store.ts": 'import { getDb } from "../db/index.js";\nexport const thread = (id: string) => getDb().prepare("SELECT data FROM threads WHERE id = ?").get(id);\n',
    "src/db/index.js": 'export const getDb = () => ({ prepare: (sql) => ({ get: () => sql }) });\nexport const meta = (db) => db.prepare("SELECT 1").get();\n',
    "src/config/store.js": 'export const users = (db) => db.prepare("SELECT data FROM users").all();\n',
  });
  try {
    assert.deepEqual(tree.baseline().sqlCoreFiles, ["src/gateway/jobs.js", "src/gateway/runs.js"], "stores, src/db/ and the listed storage modules are never recorded");
    assert.equal(runGuardRails(tree.root).code, 0);

    // A new core file with SQL fails, as JavaScript and as TypeScript; a new store passes.
    tree.write("src/gateway/turns.ts", 'export const turn = (db: any, id: string) => {\n  return db.prepare("SELECT 1").get(id);\n};\n');
    let failed = runGuardRails(tree.root);
    assert.deepEqual([failed.code, failed.err.length], [1, 1], failed.err.join("\n"));
    assert.match(failed.err[0], /^src\/gateway\/turns\.ts:2: prepares a SQL statement outside a store module 1 time \(lines 2\); the file is not recorded\./);
    assert.deepEqual(runGuardRails(tree.root, { prune: true }).out.at(-1), "sqlCoreFiles: pruned 0; 2 remain.");
    assert.equal(runGuardRails(tree.root).code, 1, "pruning never records a new file");
    tree.remove("src/gateway/turns.ts");
    tree.write("src/gateway/turns-store.ts", 'export const turn = (db: any, id: string) => db.prepare("SELECT 1").get(id);\n');
    assert.equal(runGuardRails(tree.root).code, 0, "the same statement in a store module is where it belongs");

    // A recorded file is recorded as a file: more or fewer statements in it change nothing.
    const runs = readFileSync(path.join(tree.root, "src/gateway/runs.js"), "utf8");
    tree.write("src/gateway/runs.js", `${runs}export const all = () => getDb().prepare("SELECT data FROM runs").all();\n`);
    assert.equal(runGuardRails(tree.root).code, 0);

    // Its last statement moved into a store: the record is stale until pruned, and then it is gone for good.
    tree.write("src/gateway/runs.js", 'import { runData } from "./runs-store.ts";\nexport const run = (id) => runData(id);\n');
    tree.write("src/gateway/runs-store.ts", 'import { getDb } from "../db/index.js";\nexport const runData = (id: string) => getDb().prepare("SELECT data FROM runs WHERE id = ?").get(id);\n');
    failed = runGuardRails(tree.root);
    assert.deepEqual(failed.err, [`${BASELINE_FILE}: sqlCoreFiles: src/gateway/runs.js prepares no SQL any more, or is gone. Remove the record (node scripts/static-guard-rails.mjs --prune).`]);
    assert.equal(failed.code, 1);
    assert.deepEqual(runGuardRails(tree.root, { prune: true }).out.at(-1), "sqlCoreFiles: pruned 1; 1 remain.");
    assert.deepEqual(tree.baseline().sqlCoreFiles, ["src/gateway/jobs.js"]);
    assert.equal(runGuardRails(tree.root).code, 0);
    tree.write("src/gateway/runs.js", runs);
    failed = runGuardRails(tree.root);
    assert.deepEqual([failed.code, failed.err.length], [1, 1], "SQL coming back into a pruned file is a new violation");
    assert.match(failed.err[0], /^src\/gateway\/runs\.js:2: prepares a SQL statement outside a store module/);

    // A recorded file that is deleted is stale the same way.
    tree.write("src/gateway/runs.js", 'export const run = () => null;\n');
    tree.remove("src/gateway/jobs.js");
    failed = runGuardRails(tree.root);
    assert.deepEqual(failed.err.filter((line: string) => line.includes("sqlCoreFiles")),
      [`${BASELINE_FILE}: sqlCoreFiles: src/gateway/jobs.js prepares no SQL any more, or is gone. Remove the record (node scripts/static-guard-rails.mjs --prune).`]);
  } finally {
    tree.cleanup();
  }
});

test("this repository: the recorded baseline is exactly today's tree, in canonical form, and every check has sites to shrink", () => {
  const baselineText = readFileSync(path.join(repoRoot, BASELINE_FILE), "utf8");
  const baseline = readBaseline(baselineText);
  const scan = scanTree(repoRoot);
  assert.deepEqual(compareWithBaseline(scan, baseline), []);
  assert.equal(formatBaseline(recordsOf(scan)), baselineText, "the file is in the canonical sorted form");
  const totals = totalsOf(baseline);
  // Each count can only go down: lower these numbers when you remove sites, never raise them.
  const adopted: Record<string, number> = { platformLiterals: 55, sqlPrepare: 75, nativeCardLiterals: 15, javascriptFiles: 552, sqlCoreFiles: 52 };
  for (const [key, limit] of Object.entries(adopted)) {
    assert.ok(totals[key].total <= limit, `${key}: ${totals[key].total} recorded; the adoption count was ${limit}`);
  }
  assert.equal(COUNT_CHECKS.length, 4);
  assert.deepEqual(FILE_LIST_CHECKS.map((check: { key: string }) => check.key), ["javascriptFiles", "sqlCoreFiles"]);
  assert.equal(summaryLines(scan).length, 6, "one summary line per check");
  assert.equal(baseline.nativeCardLiterals.size, 0, "the core builds no chat system's card: every card is the neutral model");
  assert.deepEqual([...scan.harnessLiterals.keys()], [], "no harness name is compared outside src/engines/, in src/, ui/ or public/");
  assert.ok(!Object.hasOwn(JSON.parse(baselineText), "harnessLiterals"), "a zero-tolerance check has no entry in the baseline file");
  assert.deepEqual((COUNT_CHECKS as readonly { key: string; zeroTolerance?: boolean }[]).filter((check) => check.zeroTolerance).map((check) => check.key), ["harnessLiterals"]);
  assert.deepEqual(Object.keys(HARNESS_EXEMPT_FILES), ["src/db/migrations.js"], "the one file that may rewrite stored engine ids");
  assert.ok(!baseline.sqlPrepare.has("src/mcp/gateway-server.js") && ![...baseline.sqlPrepare.keys()].some((file) => String(file).startsWith("src/mcp/")),
    "the control MCP reaches data through store modules already");
});

test("this repository: the SQL file list holds no store, and each listed storage module exists, holds SQL and says why it is one", () => {
  const baseline = readBaseline(readFileSync(path.join(repoRoot, BASELINE_FILE), "utf8"));
  for (const file of baseline.sqlCoreFiles as Set<string>) {
    assert.equal(isSqlHome(file), false, `${file} is a store and must not be recorded`);
    assert.ok(prepareCalls(source(file)).length > 0, `${file} is recorded and prepares no SQL`);
  }
  for (const [file, reason] of Object.entries(STORAGE_MODULES as Record<string, string>)) {
    assert.ok(prepareCalls(source(file)).length > 0, `${file} is listed as a storage module and prepares no SQL: remove it from STORAGE_MODULES`);
    assert.ok(reason.length >= 40, `${file}: the reason it is a storage module is one full line`);
    assert.ok(!/-store\.(?:ts|js)$/.test(file) && !file.startsWith("src/db/"), `${file} is exempt by its name or folder already`);
  }
  // The modules whose statements moved behind a store (0.7.3) stay off the list.
  for (const file of ["src/gateway/active-runs.js", "src/gateway/followups.js", "src/gateway/api-runs.js", "src/platforms/durable-inbox.js"]) {
    assert.ok(!baseline.sqlCoreFiles.has(file), `${file} prepares SQL again`);
    assert.deepEqual(prepareCalls(source(file)), [], file);
  }
});
