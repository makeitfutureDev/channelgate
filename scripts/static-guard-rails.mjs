#!/usr/bin/env node
// Static guard rails: six measured problems that may shrink and may not grow. A check marked
// zero-tolerance (today harnessLiterals) has already reached zero and records nothing: every site
// fails, whatever the baseline file says.
//
// Why: the layering rule (scripts/static-layer-imports.mjs) stops a NEW import of a chat system
// from outside it. The same drift has other shapes that an import check cannot see, and each one
// makes a feature work on one chat system or one harness only, or ties a front door to a table:
//
//   platformLiterals  a comparison with a chat system's id ("slack", "msteams", "googlechat")
//                     outside the chat folders and the adapter descriptor files. A difference
//                     between chat systems is a declared capability, read through
//                     platformSupports()/capabilitiesFor(), never a comparison with a name.
//   harnessLiterals   a comparison with a harness or engine name ("claude", "codex", "qwen")
//                     outside src/engines/, `adapter.cli === "codex"` included, in src/ and in
//                     the dashboard sources (ui/ and the hand-written files under public/). An
//                     engine difference is a fact on the adapter's manifest. Zero-tolerance; the
//                     one exempt file is listed in HARNESS_EXEMPT_FILES with its reason.
//   sqlPrepare        a `.prepare(` call in a chat folder, src/web/ or src/mcp/. Chat leaves and
//                     front doors reach data through a store module.
//   nativeCardLiterals  a chat system's card format written outside the chat folders and the
//                     card renderers (`ui-render.*`): a Block Kit `action_id` key or block/element
//                     `type` value, an Adaptive Card's "AdaptiveCard" or "Action.*" string, a
//                     Cards v2 `buttonList`, `onClick` or `selectionInput` key. A card is defined
//                     once in the neutral model (src/platforms/ui-intent.ts) and each chat system
//                     renders it.
//   javascriptFiles   a JavaScript file under src/. New source is TypeScript.
//   sqlCoreFiles      a file under src/ that prepares SQL and is not a store: not named
//                     `*-store.ts` / `*-store.js`, not under src/db/, and not one of the
//                     long-standing storage modules listed in STORAGE_MODULES below. Logic
//                     reaches data through a store module next to it; a file leaves this list
//                     when its last statement has moved into one.
//
// What is counted, per file under src/ (and for harnessLiterals also ui/ and the hand-written
// public/ files; parsed, so comments and string contents never count):
//   - a comparison is `===`, `!==`, `==` or `!=` with one of the names as a plain string on
//     either side, or a `case "<name>":` label. A name inside a longer string, in a list
//     (`["slack"].includes(x)`), as an object key or as an argument is not a comparison;
//   - type annotations are erased before this runs, so a `"slack" | "msteams"` type is not counted;
//   - a `.prepare(` call is any call of a member named `prepare`, optional chaining included;
//   - a card literal is a property KEY (`action_id`, `buttonList`, `onClick`, `selectionInput`), a
//     `type` property whose plain-string value is a Block Kit block or element type, or a plain
//     string that is exactly "AdaptiveCard" or "Action.<Name>".
//
// Today's sites are recorded in guard-rail-baseline.json: a count per file for the first four
// (none, and no entry at all, for a zero-tolerance check), the list of files for the last two.
// Each record only shrinks: more sites in a file than recorded (or a file that is not recorded)
// fails the check, and so does a record that is higher than what the file holds now, until it
// is lowered with `node scripts/static-guard-rails.mjs --prune`. Pruning never raises a count and never adds a file. Raising one is a hand edit to the JSON
// file, visible in review, and needs a reason in the pull request. A count is per file: moving a
// comparison inside a file is free, replacing one with another is not detected. The SQL file list
// records files, not statements: a recorded file may gain or lose statements, and leaves the list
// only when it holds none.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import { parse } from "acorn";

export const BASELINE_FILE = "scripts/guard-rail-baseline.json";
const PRUNE = "node scripts/static-guard-rails.mjs --prune";

export const PLATFORM_IDS = Object.freeze(["slack", "msteams", "googlechat"]);
export const HARNESS_IDS = Object.freeze(["claude", "codex", "qwen"]);

/** The chat systems' own folders: the only place a chat system's id is compared with a name. */
export const CHAT_FOLDERS = Object.freeze(["src/slack/", "src/platforms/msteams/", "src/platforms/googlechat/"]);
/**
 * The files outside src/engines/ that may compare a value with a harness name, each with its
 * reason. Adding one is a reviewed decision; a difference between harnesses belongs on the
 * engine manifest, never here.
 */
export const HARNESS_EXEMPT_FILES = Object.freeze({
  "src/db/migrations.js": "migrations are append-only and never edited, and one rewrites stored historical engine ids "
    + "(migration 53: 'codex' -> 'codex-channel'); a future migration that must rewrite stored engine ids compares here",
});
/**
 * The dashboard sources the harness check also covers: ui/, and the hand-written files under
 * public/. Generated copies are skipped, because their sources in ui/ are scanned: all of
 * public/ui/ (`npm run build:ui`, verified file for file by `build:ui --check` and
 * check-ui-release) and the public/<name>.js files `npm run build:admin` writes from
 * ui/admin/<name>.ts, which begin with ADMIN_BUILD_MARKER (`build:admin` refuses a file that
 * carries the marker without its ui/admin/ source, so the marker cannot hide a hand-written file).
 */
export const DASHBOARD_DIRS = Object.freeze(["ui/", "public/"]);
export const UI_BUILD_DIR = "public/ui/";
export const ADMIN_BUILD_MARKER = "// Generated from ui/admin/";
/** The adapter descriptor files in src/platforms/ (by name, so a move to TypeScript keeps the exemption). */
export const PLATFORM_DESCRIPTORS = Object.freeze(["slack", "msteams", "googlechat", "adapters", "registry", "contract", "ids"]);
/** Where a `.prepare(` call is counted: the chat leaves and the two front doors. */
export const SQL_FREE_DIRS = Object.freeze([...CHAT_FOLDERS, "src/web/", "src/mcp/"]);
/** Block Kit's block and element types: a `type` property with one of these values is Slack's card format. A `button`
 * is left out (an HTML element has one too); a Block Kit button always carries an `action_id` or a `url`. */
export const BLOCK_KIT_TYPES = Object.freeze(["section", "actions", "header", "context", "divider", "input", "plain_text", "mrkdwn",
  "static_select", "multi_static_select", "radio_buttons", "checkboxes", "overflow", "plain_text_input", "rich_text", "modal", "datepicker",
  "users_select", "multi_users_select", "conversations_select", "multi_conversations_select", "channels_select", "external_select"]);
/** Property keys that only a Block Kit (`action_id`) or Cards v2 (the rest) payload has. */
export const NATIVE_CARD_KEYS = Object.freeze(["action_id", "buttonList", "onClick", "selectionInput"]);
/** A chat system's card renderer, anywhere: it writes that system's format by definition. */
const isCardRenderer = (file) => /(?:^|\/)ui-render\.(?:ts|js)$/.test(file);

/**
 * The long-standing storage modules that are not named `*-store.*`: files whose whole job is the
 * rows of their own tables. Each was read before it was listed; a module that also decides, posts,
 * formats or runs something is NOT one and belongs on the recorded list until its statements
 * move. Adding a file here is a reviewed decision with its reason on the line.
 */
export const STORAGE_MODULES = Object.freeze({
  "src/config/store.js": "the config store: users, the channel index and per-channel meta rows (the header names it the single source of truth for them)",
  "src/config/schedules.js": "the schedule store: one JSON record per schedule row, the scheduler cursor and the per-minute claim",
  "src/config/acks.js": "the pending-acknowledgment store: add, read, update and delete one record per fired reminder",
  "src/config/activity-passkeys.js": "the Activity accounts and their passkeys: row reads and writes only, admission is decided by its callers",
  "src/gateway/approval-link-tokens.js": "the single-use ledger of approval-link nonces: record, read, spend, retire and prune rows",
  "src/util/logger.js": "the `events` table: the one writer every module logs through and its two readers",
});

const inAny = (file, dirs) => dirs.some((dir) => file.startsWith(dir));
/** A dashboard source the harness check covers (by path; a build:admin copy is told by its source, see isGeneratedDashboardCopy). */
export const isDashboardSource = (file) => inAny(file, DASHBOARD_DIRS) && !file.startsWith(UI_BUILD_DIR);
/** A generated copy of a dashboard source: skipped, because the source it was built from is scanned. */
export const isGeneratedDashboardCopy = (file, source) => file.startsWith(UI_BUILD_DIR)
  || (/^public\/[^/]+\.js$/.test(file) && source.startsWith(ADMIN_BUILD_MARKER));
const isJavaScript = (file) => /\.(?:js|mjs|cjs)$/.test(file);
/** A file that may prepare SQL: a store by name, the database layer, or a listed storage module. */
export const isSqlHome = (file) => /-store\.(?:ts|js)$/.test(file) || file.startsWith("src/db/") || Object.hasOwn(STORAGE_MODULES, file);

function isPlatformDescriptor(file) {
  const match = /^src\/platforms\/([^/]+)\.(?:js|ts)$/.exec(file);
  return Boolean(match) && PLATFORM_DESCRIPTORS.includes(match[1]);
}

function visit(node, fn) {
  if (!node || typeof node.type !== "string") return;
  fn(node);
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "start" || key === "end") continue;
    const child = node[key];
    if (Array.isArray(child)) for (const item of child) visit(item, fn);
    else if (child && typeof child.type === "string") visit(child, fn);
  }
}

function plainString(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0]?.value?.cooked ?? null;
  return null;
}

const parseSource = (source) => parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true, locations: true });

/** Every comparison of a value with one of `names` in this source: `{ line, name }`, in source order. */
export function literalComparisons(source, names) {
  const out = [];
  const note = (node, candidate) => {
    const name = plainString(candidate);
    if (name !== null && names.includes(name)) out.push({ line: node.loc?.start?.line ?? 0, name });
  };
  visit(parseSource(source), (node) => {
    if (node.type === "BinaryExpression" && ["===", "!==", "==", "!="].includes(node.operator)) {
      note(node, node.left);
      note(node, node.right);
    } else if (node.type === "SwitchCase") {
      note(node, node.test);
    }
  });
  return out.sort((a, b) => a.line - b.line);
}

/** Every `.prepare(` call in this source: `{ line }`, in source order. */
export function prepareCalls(source) {
  const out = [];
  visit(parseSource(source), (node) => {
    if (node.type !== "CallExpression" || node.callee?.type !== "MemberExpression") return;
    const { property, computed } = node.callee;
    const name = computed ? plainString(property) : property?.name;
    if (name === "prepare") out.push({ line: node.loc?.start?.line ?? 0 });
  });
  return out.sort((a, b) => a.line - b.line);
}

function propertyKey(node) {
  if (!node.computed && node.key?.type === "Identifier") return node.key.name;
  return plainString(node.key);
}

/** Every native card literal in this source: `{ line, kind }`, in source order. */
export function nativeCardLiterals(source) {
  const out = [];
  visit(parseSource(source), (node) => {
    if (node.type === "Property") {
      const key = propertyKey(node);
      if (NATIVE_CARD_KEYS.includes(key)) out.push({ line: node.loc?.start?.line ?? 0, kind: key === "action_id" ? "Block Kit" : "Cards v2" });
      else if (key === "type" && BLOCK_KIT_TYPES.includes(plainString(node.value) ?? "")) out.push({ line: node.loc?.start?.line ?? 0, kind: "Block Kit" });
    } else {
      const text = plainString(node);
      if (text !== null && (text === "AdaptiveCard" || /^Action\.[A-Z][A-Za-z]*$/.test(text))) out.push({ line: node.loc?.start?.line ?? 0, kind: "Adaptive Card" });
    }
  });
  return out.sort((a, b) => a.line - b.line);
}

/**
 * The four counted checks. `applies` says which files a check covers, `find` returns its sites
 * in one (type-stripped) source, and the rest is the wording of its report lines. A check with
 * `zeroTolerance` records nothing: every site fails, the baseline file holds no entry for it (an
 * empty `{}` is read as none, a record is refused with `unrecordable`), and pruning writes none.
 */
export const COUNT_CHECKS = Object.freeze([
  Object.freeze({
    key: "platformLiterals",
    label: "Chat-system literal check",
    what: "comparisons with a chat system's id outside the chat folders",
    applies: (file) => file.startsWith("src/") && !inAny(file, CHAT_FOLDERS) && !isPlatformDescriptor(file),
    find: (source) => literalComparisons(source, PLATFORM_IDS),
    describe: (sites) => `compares a value with ${[...new Set(sites.map((site) => `"${site.name}"`))].join(", ")}`,
    remedy: "Declare the difference as a capability on the adapter in src/platforms/ and read it through platformSupports()/capabilitiesFor() "
      + "(see \"Platform capabilities\" and \"Six more counts only shrink\" in AGENTS.md).",
  }),
  Object.freeze({
    key: "harnessLiterals",
    label: "Harness literal check",
    what: "comparisons with a harness name outside src/engines/ (src/, ui/ and the hand-written public/ files)",
    zeroTolerance: true,
    unrecordable: "put the difference on the engine manifest instead of recording it",
    applies: (file) => isDashboardSource(file)
      || (file.startsWith("src/") && !file.startsWith("src/engines/") && !Object.hasOwn(HARNESS_EXEMPT_FILES, file)),
    find: (source) => literalComparisons(source, HARNESS_IDS),
    describe: (sites) => `compares a value with ${[...new Set(sites.map((site) => `"${site.name}"`))].join(", ")}`,
    remedy: "Put the difference on the engine adapter's manifest in src/engines/ and read the fact, instead of naming a harness "
      + "(see \"Six more counts only shrink\" in AGENTS.md).",
  }),
  Object.freeze({
    key: "sqlPrepare",
    label: "SQL placement check",
    what: "`.prepare(` calls in the chat folders, src/web/ and src/mcp/",
    applies: (file) => inAny(file, SQL_FREE_DIRS),
    find: (source) => prepareCalls(source),
    describe: () => "prepares a SQL statement",
    remedy: "A chat system and a front door reach data through a store module: move the statement into one and call it "
      + "(see \"Six more counts only shrink\" in AGENTS.md).",
  }),
  Object.freeze({
    key: "nativeCardLiterals",
    label: "Native card check",
    what: "chat-system card literals outside the chat folders and the card renderers",
    applies: (file) => file.startsWith("src/") && !inAny(file, CHAT_FOLDERS) && !isCardRenderer(file),
    find: (source) => nativeCardLiterals(source),
    describe: (sites) => `writes ${[...new Set(sites.map((site) => site.kind))].join(", ")} card markup`,
    remedy: "Describe the card once in the neutral model (uiCard in src/platforms/ui-intent.ts) and let each chat system render it "
      + "(postNotice's `ui`, a connector's renderUi/updateUi; see \"Six more counts only shrink\" in AGENTS.md).",
  }),
]);

/**
 * The two file-list checks. `sites` returns what puts a file on the list (an empty list of sites
 * for a check that is about the file itself), or null when the file is not on it; `added` and
 * `gone` are the report lines for an unrecorded file and for a record with no file behind it.
 */
export const FILE_LIST_CHECKS = Object.freeze([
  Object.freeze({
    key: "javascriptFiles",
    label: "JavaScript file check",
    what: "JavaScript files under src/",
    sites: (file) => (isJavaScript(file) ? [] : null),
    added: (file) => `${file}: a new JavaScript file under src/. New source is TypeScript: write it as a .ts file (see "Six more counts only shrink" in AGENTS.md).`,
    gone: (file) => `${file} is gone or converted. Remove the record (${PRUNE}).`,
  }),
  Object.freeze({
    key: "sqlCoreFiles",
    label: "Core SQL file check",
    what: "files under src/ that prepare SQL outside a store module",
    sites: (file, source) => {
      if (isSqlHome(file)) return null;
      const calls = prepareCalls(source);
      return calls.length ? calls : null;
    },
    added: (file, sites) => `${file}:${sites[0].line}: prepares a SQL statement outside a store module ${plural(sites.length, "time", "times")} `
      + `(lines ${sites.map((site) => site.line).join(", ")}); the file is not recorded. Put the statement in a store module next to it `
      + `(\`<module>-store.ts\`) and call that (see "Six more counts only shrink" in AGENTS.md).`,
    gone: (file) => `${file} prepares no SQL any more, or is gone. Remove the record (${PRUNE}).`,
  }),
]);

/** What one file contributes: `{ [check key]: sites }` for the counted checks that cover it and found something. */
export function findGuardRailSites(file, source) {
  /** @type {Record<string, any>} */
  const out = {};
  if (isGeneratedDashboardCopy(file, source)) return out;
  for (const check of COUNT_CHECKS) {
    if (!check.applies(file)) continue;
    const sites = check.find(source);
    if (sites.length) out[check.key] = sites;
  }
  return out;
}

/** An empty scan result (a Map of file → sites per check); `addFile` fills it one file at a time. */
export function emptyScan() {
  /** @type {Record<string, Map<string, any[]>>} */
  const scan = {};
  for (const check of [...COUNT_CHECKS, ...FILE_LIST_CHECKS]) scan[check.key] = new Map();
  return scan;
}

/** Record one src/ or dashboard file (its type-stripped source) in a scan. Throws when the source does not parse. */
export function addFile(scan, file, source) {
  if (!file.startsWith("src/") && !isDashboardSource(file)) return;
  for (const [key, sites] of Object.entries(findGuardRailSites(file, source))) scan[key].set(file, sites);
  if (!file.startsWith("src/")) return;
  for (const check of FILE_LIST_CHECKS) {
    const sites = check.sites(file, source);
    if (sites) scan[check.key].set(file, sites);
  }
}

/** The baseline: a Map of file → count per counted check, a Set of files per file-list check. Throws on a shape it does not understand. */
export function readBaseline(text) {
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected an object with one entry per check");
  /** @type {Record<string, any>} */
  const out = {};
  for (const { key, zeroTolerance, unrecordable } of COUNT_CHECKS) {
    const counts = parsed[key];
    if (zeroTolerance) {
      if (counts !== undefined && (!counts || typeof counts !== "object" || Array.isArray(counts))) throw new Error(`${key}: expected no entry (zero-tolerance)`);
      if (counts && Object.keys(counts).length) throw new Error(`${key} is zero-tolerance: ${unrecordable}`);
      out[key] = new Map();
      continue;
    }
    if (!counts || typeof counts !== "object" || Array.isArray(counts)) throw new Error(`${key}: expected { file: count }`);
    out[key] = new Map();
    for (const [file, count] of Object.entries(counts)) {
      if (!Number.isInteger(count) || count < 1) throw new Error(`${key}: ${file}: expected a count of 1 or more`);
      out[key].set(file, count);
    }
  }
  for (const { key } of FILE_LIST_CHECKS) {
    const files = parsed[key];
    if (!Array.isArray(files) || files.some((file) => typeof file !== "string")) throw new Error(`${key}: expected a list of file paths`);
    out[key] = new Set(files);
  }
  return out;
}

const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The baseline file's text for these records: files sorted, one line each. */
export function formatBaseline(records) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const { key, zeroTolerance } of COUNT_CHECKS) {
    if (!zeroTolerance) out[key] = Object.fromEntries([...records[key]].sort(([a], [b]) => byName(a, b)));
  }
  for (const { key } of FILE_LIST_CHECKS) out[key] = [...records[key]].sort(byName);
  return `${JSON.stringify(out, null, 2)}\n`;
}

/** The records that describe a scan exactly: what a first adoption writes. */
export function recordsOf(scan) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const { key } of COUNT_CHECKS) out[key] = new Map([...scan[key]].map(([file, sites]) => [file, sites.length]));
  for (const { key } of FILE_LIST_CHECKS) out[key] = new Set(scan[key].keys());
  return out;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/** Growth and stale records, as the lines the static check prints. */
export function compareWithBaseline(scan, baseline) {
  const errors = [];
  for (const check of COUNT_CHECKS) {
    const found = scan[check.key];
    const recorded = check.zeroTolerance ? new Map() : baseline[check.key];
    for (const [file, sites] of found) {
      const allowed = recorded.get(file) ?? 0;
      if (sites.length > allowed) {
        const lines = sites.map((site) => site.line).join(", ");
        errors.push(`${file}:${sites[0].line}: ${check.describe(sites)} ${plural(sites.length, "time", "times")} (lines ${lines}); `
          + `${allowed ? `${allowed} recorded` : check.zeroTolerance ? "none allowed (zero-tolerance)" : "none recorded"}. ${check.remedy}`);
      } else if (sites.length < allowed) {
        errors.push(`${BASELINE_FILE}: ${check.key}: ${file} now holds ${sites.length}, ${allowed} recorded. Lower the record (${PRUNE}).`);
      }
    }
    for (const [file, allowed] of recorded) {
      if (!found.has(file)) errors.push(`${BASELINE_FILE}: ${check.key}: ${file} now holds 0, ${allowed} recorded. Remove the record (${PRUNE}).`);
    }
  }
  for (const check of FILE_LIST_CHECKS) {
    const found = scan[check.key];
    const recorded = baseline[check.key];
    for (const file of [...found.keys()].sort(byName)) {
      if (!recorded.has(file)) errors.push(check.added(file, found.get(file)));
    }
    for (const file of [...recorded].sort(byName)) {
      if (!found.has(file)) errors.push(`${BASELINE_FILE}: ${check.key}: ${check.gone(file)}`);
    }
  }
  return errors;
}

/** What pruning keeps: every record lowered to what exists now. Never raises a count, never adds a file. */
export function prunedRecords(scan, baseline) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const { key, zeroTolerance } of COUNT_CHECKS) {
    out[key] = new Map();
    if (zeroTolerance) continue;
    for (const [file, allowed] of baseline[key]) {
      const now = Math.min(allowed, scan[key].get(file)?.length ?? 0);
      if (now > 0) out[key].set(file, now);
    }
  }
  for (const { key } of FILE_LIST_CHECKS) out[key] = new Set([...baseline[key]].filter((file) => scan[key].has(file)));
  return out;
}

/** The total a record set holds per check: `{ [check key]: { total, files } }`. */
export function totalsOf(records) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const { key } of COUNT_CHECKS) out[key] = { total: [...records[key].values()].reduce((sum, n) => sum + n, 0), files: records[key].size };
  for (const { key } of FILE_LIST_CHECKS) out[key] = { total: records[key].size, files: records[key].size };
  return out;
}

/** One line per check with the current totals, for a passing run. */
export function summaryLines(scan) {
  const totals = totalsOf(recordsOf(scan));
  const lines = COUNT_CHECKS.map((check) => {
    const { total, files } = totals[check.key];
    if (check.zeroTolerance) return `${check.label} passed: none (zero-tolerance); no ${check.what}.`;
    return `${check.label} passed: ${total} recorded ${check.what} in ${plural(files, "file", "files")}, none new.`;
  });
  for (const check of FILE_LIST_CHECKS) lines.push(`${check.label} passed: ${totals[check.key].total} recorded ${check.what}, none new.`);
  return lines;
}

function sourceFiles(root, rel, out = []) {
  if (!existsSync(path.join(root, rel))) return out;
  for (const item of readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const child = path.posix.join(rel, item.name);
    if (item.isDirectory()) sourceFiles(root, child, out);
    else if (/\.(?:js|mjs|cjs|ts)$/.test(item.name)) out.push(child);
  }
  return out;
}

/** The scan of the tree at `root`: src/ and the dashboard sources. Throws, naming the file, when one does not parse. */
export function scanTree(root) {
  const scan = emptyScan();
  const files = ["src", ...DASHBOARD_DIRS.map((dir) => dir.slice(0, -1))].flatMap((dir) => sourceFiles(root, dir));
  for (const file of files.sort()) {
    const raw = readFileSync(path.join(root, file), "utf8");
    try {
      addFile(scan, file, file.endsWith(".ts") ? stripTypeScriptTypes(raw, { mode: "strip" }) : raw);
    } catch (error) {
      throw new Error(`${file}: does not parse as a module: ${error.message}`);
    }
  }
  return scan;
}

/**
 * The command, against the tree at `root`: check it (default) or lower its baseline (`prune`).
 * Returns the exit code and the lines to print; writes only the baseline file, only when pruning.
 */
export function runGuardRails(root, { prune = false } = {}) {
  const baselinePath = path.join(root, BASELINE_FILE);
  let scan;
  let baseline;
  try {
    scan = scanTree(root);
  } catch (error) {
    return { code: 1, out: [], err: [error.message] };
  }
  try {
    baseline = readBaseline(readFileSync(baselinePath, "utf8"));
  } catch (error) {
    return { code: 1, out: [], err: [`${BASELINE_FILE}: ${error.message}`] };
  }
  if (prune) {
    const kept = prunedRecords(scan, baseline);
    writeFileSync(baselinePath, formatBaseline(kept));
    const before = totalsOf(baseline);
    const after = totalsOf(kept);
    const lines = [...COUNT_CHECKS, ...FILE_LIST_CHECKS].map(({ key, zeroTolerance }) => (zeroTolerance
      ? `${key}: zero-tolerance; nothing recorded.`
      : `${key}: pruned ${before[key].total - after[key].total}; ${after[key].total} remain.`));
    return { code: 0, out: lines, err: [] };
  }
  const errors = compareWithBaseline(scan, baseline);
  return errors.length ? { code: 1, out: [], err: errors } : { code: 0, out: summaryLines(scan), err: [] };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const result = runGuardRails(root, { prune: process.argv.includes("--prune") });
  if (result.err.length) console.error(result.err.join("\n"));
  if (result.out.length) console.log(result.out.join("\n"));
  process.exit(result.code);
}
