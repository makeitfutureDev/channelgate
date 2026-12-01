#!/usr/bin/env node
// Static rule: a chat system is a leaf. Nothing outside a chat system's own folder imports it.
//
// Why: a feature lives ONCE in the core (src/gateway, src/mcp, src/web, src/engines, ...). A chat
// system (Slack, Google Chat, Teams) only turns its events into the shared message shape on the
// way in and renders replies on the way out. Every time the core imports a chat system's module
// directly, the feature it serves works on that chat system only and has to be written again for
// the next one. The core reaches a chat system through src/platforms/ instead: the adapter's
// declared capabilities, postNotice/postDirectMessage, the conversation surface.
//
// What is checked, per file under src/:
//   - an import, re-export or literal dynamic import whose target lies in a chat system's folder
//     is a CROSSING unless the importing file belongs to that same chat system (its folder or its
//     adapter file) or is one of the WIRING files, whose job is to connect chat systems;
//   - type-only imports are erased before this runs and are not counted;
//   - a dynamic import of a computed path cannot be resolved and is not counted.
//
// The crossings that existed when the rule was adopted are listed in layer-import-baseline.json.
// That list only shrinks: a crossing that is not in it fails the check, and so does an entry
// whose import is gone (remove it with `node scripts/static-layer-imports.mjs --prune`). Adding
// an entry is a hand edit to the JSON file, visible in review, and needs a reason in the pull
// request.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import { parse } from "acorn";

export const BASELINE_FILE = "scripts/layer-import-baseline.json";

/** Each chat system's own folder, and its adapter file in the chat-surface layer. */
export const CHAT_SYSTEMS = Object.freeze({
  slack: Object.freeze({ dir: "src/slack/", adapter: "src/platforms/slack.js" }),
  googlechat: Object.freeze({ dir: "src/platforms/googlechat/", adapter: "src/platforms/googlechat.js" }),
  msteams: Object.freeze({ dir: "src/platforms/msteams/", adapter: "src/platforms/msteams.js" }),
});

/** Files whose job is to connect chat systems; they may import any of them. Keep this list short. */
export const WIRING = Object.freeze({
  "src/server.js": "the process entry starts and connects every chat system",
  "src/platforms/boot.js": "starts the chat transports the process entry asks for",
  "src/platforms/conversation-surface.ts": "registers each chat system's conversation surface",
});

/** The chat system whose folder holds this file, or "". */
export function chatSystemOf(file) {
  return Object.keys(CHAT_SYSTEMS).find((id) => file.startsWith(CHAT_SYSTEMS[id].dir)) || "";
}

/** The chat system this file belongs to: its folder or its adapter file. "" for the core. */
export function homeOf(file) {
  return chatSystemOf(file) || Object.keys(CHAT_SYSTEMS).find((id) => CHAT_SYSTEMS[id].adapter === file) || "";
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

function literalSpecifier(node) {
  if (!node) return "";
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0]?.value?.cooked || "";
  return "";
}

/** Every relative module this source imports, as a repo-relative path with the line it is on. */
export function relativeImports(file, source) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true, locations: true });
  const out = [];
  visit(ast, (node) => {
    const statement = node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration";
    const specifier = statement ? literalSpecifier(node.source) : node.type === "ImportExpression" ? literalSpecifier(node.source) : "";
    if (!specifier.startsWith(".")) return;
    out.push({ target: path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)), line: node.loc?.start?.line ?? 0 });
  });
  return out;
}

/** The imports in this file that cross into a chat system it does not belong to. */
export function findLayerCrossings(file, source) {
  if (!file.startsWith("src/") || Object.hasOwn(WIRING, file)) return [];
  const home = homeOf(file);
  const seen = new Set();
  const out = [];
  for (const { target, line } of relativeImports(file, source)) {
    const into = chatSystemOf(target);
    if (!into || into === home || seen.has(target)) continue;
    seen.add(target);
    out.push({ file, target, line, from: home || "core", into });
  }
  return out;
}

/** The baseline as a Map of file → Set of targets. Throws on a shape it does not understand. */
export function readBaseline(text) {
  const parsed = JSON.parse(text);
  const imports = parsed?.imports;
  if (!imports || typeof imports !== "object" || Array.isArray(imports)) throw new Error("expected { \"imports\": { file: [targets] } }");
  const out = new Map();
  for (const [file, targets] of Object.entries(imports)) {
    if (!Array.isArray(targets) || targets.some((target) => typeof target !== "string")) throw new Error(`${file}: expected a list of file paths`);
    out.set(file, new Set(targets));
  }
  return out;
}

export function formatBaseline(crossings) {
  const imports = {};
  for (const { file, target } of [...crossings].sort((a, b) => a.file.localeCompare(b.file) || a.target.localeCompare(b.target))) {
    (imports[file] ||= []).push(target);
  }
  return `${JSON.stringify({ imports }, null, 2)}\n`;
}

/** New crossings and stale baseline entries, as the lines the static check prints. */
export function compareWithBaseline(crossings, baseline) {
  const errors = [];
  const found = new Set();
  for (const { file, target, line, from, into } of crossings) {
    found.add(`${file}\n${target}`);
    if (baseline.get(file)?.has(target)) continue;
    const who = from === "core" ? "The core" : `Another chat system (${from})`;
    errors.push(`${file}:${line}: imports ${target}. ${who} must not import the ${into} chat system directly: `
      + "put the feature in the core and reach the chat system through src/platforms/ (see \"Layering\" in AGENTS.md).");
  }
  for (const [file, targets] of baseline) {
    for (const target of targets) {
      if (!found.has(`${file}\n${target}`)) {
        errors.push(`${BASELINE_FILE}: ${file} no longer imports ${target}. Remove the entry (node scripts/static-layer-imports.mjs --prune).`);
      }
    }
  }
  return errors;
}

/** What pruning keeps: the recorded entries whose import still exists. Never adds one. */
export function keptEntries(crossings, baseline) {
  return crossings.filter(({ file, target }) => baseline.get(file)?.has(target));
}

function sourceFiles(root, rel = "src", out = []) {
  for (const item of readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const child = path.posix.join(rel, item.name);
    if (item.isDirectory()) sourceFiles(root, child, out);
    else if (/\.(?:js|mjs|ts)$/.test(item.name)) out.push(child);
  }
  return out;
}

/** Every crossing in the tree at `root`. */
export function scanTree(root) {
  const out = [];
  for (const file of sourceFiles(root).sort()) {
    const raw = readFileSync(path.join(root, file), "utf8");
    out.push(...findLayerCrossings(file, file.endsWith(".ts") ? stripTypeScriptTypes(raw, { mode: "strip" }) : raw));
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const baselinePath = path.join(root, BASELINE_FILE);
  const crossings = scanTree(root);
  const baseline = readBaseline(readFileSync(baselinePath, "utf8"));
  if (process.argv.includes("--prune")) {
    // Only ever removes: an entry stays when its import still exists, and nothing is added.
    const kept = keptEntries(crossings, baseline);
    writeFileSync(baselinePath, formatBaseline(kept));
    const before = [...baseline.values()].reduce((sum, targets) => sum + targets.size, 0);
    console.log(`Pruned ${before - kept.length} stale entr${before - kept.length === 1 ? "y" : "ies"}; ${kept.length} remain.`);
  } else {
    const errors = compareWithBaseline(crossings, baseline);
    if (errors.length) {
      console.error(errors.join("\n"));
      process.exit(1);
    }
    console.log(`Layer check passed: ${crossings.length} recorded imports of a chat system from outside it, none new.`);
  }
}
