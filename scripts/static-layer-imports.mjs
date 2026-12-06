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
// Zero-tolerance: every crossing fails. The 104 crossings recorded when the rule was adopted have
// all moved behind src/platforms/ (the adapter's capabilities and services, the conversation
// surface, postNotice/postDirectMessage), and the list that recorded them is gone, so there is no
// way to admit one. A function the core needs from one chat system is an adapter service
// (ADAPTER_SERVICES in src/platforms/contract.js, reached with platformService() from
// src/platforms/registry.js), never an import. The WIRING files below are the only exception; a
// new one is a design decision with its reason.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import { parse } from "acorn";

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

/** Every crossing, as the lines the static check prints (zero-tolerance: none is admitted). */
export function crossingErrors(crossings) {
  return crossings.map(({ file, target, line, from, into }) => {
    const who = from === "core" ? "The core" : `Another chat system (${from})`;
    return `${file}:${line}: imports ${target}. ${who} must not import the ${into} chat system directly: `
      + "put the feature in the core and reach the chat system through src/platforms/ (see \"Layering\" in AGENTS.md).";
  });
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
  const errors = crossingErrors(scanTree(root));
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  console.log("Layer check passed: none (zero-tolerance); no import of a chat system from outside it.");
}
