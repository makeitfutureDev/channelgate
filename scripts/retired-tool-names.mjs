#!/usr/bin/env node
// Which saved texts still name a gateway tool that was renamed, so a call by that name fails now.
//
//   node scripts/retired-tool-names.mjs           # the report, for a person
//   node scripts/retired-tool-names.mjs --json    # the same findings as JSON
//
// Since 0.7.3 a call by an older gateway tool name is refused (src/mcp/tool-names.ts RETIRED_TOOLS):
// an agent that follows a skill or a manual page naming one gets an error and has to search for the
// new tool. This report lists, for an operator, every such text this install holds:
//   - the admin-saved pages of the chat operating manual (<runtime root>/config/gateway-usage/,
//     the pages `gateway_guide` action `update` wrote);
//   - the catalog skills, as the revision conversations receive (the pinned one, else the current one).
// It is READ-ONLY: the database is opened read-only (no migration, no write) and nothing is
// rewritten. Fix a page with `gateway_guide` action `update` (or `reset`), a skill with `skill`
// action `update` (a synced skill at its source). Run it as the gateway's OS user.
import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { configDir, dbFile } from "../src/config/paths.js";
import { replacementOf, retiredToolMentions, retiredTools } from "../src/mcp/tool-names.ts";

/** The manual's admin-saved pages under `overrideDir` that name retired tools: [{ file, names }]. */
export async function guideFindings(overrideDir) {
  const out = [];
  const walk = async (dir, rel) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // no overrides
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      // `.base.json` and `.base/` hold the SHIPPED pages an override was based on, not admin text.
      if (entry.name.startsWith(".")) continue;
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), next);
      else if (entry.isFile()) {
        const names = retiredToolMentions(await readFile(path.join(dir, entry.name), "utf8"));
        if (names.length) out.push({ file: next, names });
      }
    }
  };
  await walk(overrideDir, "");
  return out;
}

/**
 * The catalog skills whose effective revision names retired tools, from an open database handle:
 * [{ slug, owner, revision, files: [{ path, names }] }]. Deleted skills are left out.
 */
export function skillFindings(db) {
  const skills = db.prepare(`
    SELECT s.slug, s.owner_kind AS owner, r.id AS revisionId, r.revision_no AS revision
      FROM skills s JOIN skill_revisions r ON r.id = COALESCE(s.pinned_revision_id, s.current_revision_id)
     WHERE s.deleted_at = '' ORDER BY s.slug`).all();
  const files = db.prepare("SELECT path, content FROM skill_revision_files WHERE revision_id = ? ORDER BY path");
  const out = [];
  for (const skill of skills) {
    const hits = [];
    for (const file of files.all(skill.revisionId)) {
      const names = retiredToolMentions(Buffer.from(file.content).toString("utf8"));
      if (names.length) hits.push({ path: file.path, names });
    }
    if (hits.length) out.push({ slug: skill.slug, owner: skill.owner, revision: skill.revision, files: hits });
  }
  return out;
}

/** Every finding of this install: the database is opened read-only, and only when it exists. */
export async function retiredNameFindings({ overrideDir = path.join(configDir(), "gateway-usage"), database = dbFile() } = {}) {
  const guide = await guideFindings(overrideDir);
  let skills = [];
  if (existsSync(database)) {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      skills = skillFindings(db);
    } finally {
      db.close();
    }
  }
  return { guide, skills };
}

const replacement = (name) => `${name} -> ${replacementOf(name).replaceAll("`", "")}`;

/** The report for a person. */
export function formatReport({ guide, skills }) {
  if (!guide.length && !skills.length) return "No saved manual page or catalog skill names a renamed gateway tool.";
  const lines = ["These texts name gateway tools that were renamed. A call by an older name fails now: update them.", ""];
  if (guide.length) {
    lines.push("Chat operating manual, admin-saved pages (fix with gateway_guide action `update`, or `reset` to the shipped page):");
    for (const hit of guide) lines.push(`  ${hit.file}`, ...hit.names.map((name) => `    ${replacement(name)}`));
    lines.push("");
  }
  if (skills.length) {
    lines.push("Catalog skills (fix with skill action `update`; a synced skill at its source):");
    for (const skill of skills) {
      lines.push(`  ${skill.slug} (${skill.owner}, revision ${skill.revision})`);
      for (const file of skill.files) lines.push(`    ${file.path}`, ...file.names.map((name) => `      ${replacement(name)}`));
    }
    lines.push("");
  }
  lines.push(`${Object.keys(retiredTools()).length} older names are refused; the full list is the manual's references/renamed-tools.md.`);
  return lines.join("\n");
}

async function main(argv) {
  const json = argv.includes("--json");
  const unknown = argv.filter((arg) => arg !== "--json");
  if (unknown.length) {
    console.error(`usage: node scripts/retired-tool-names.mjs [--json]  (unknown: ${unknown.join(" ")})`);
    return 2;
  }
  const findings = await retiredNameFindings();
  console.log(json ? JSON.stringify(findings, null, 1) : formatReport(findings));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(`retired-tool-names: ${error?.message || error}`);
    process.exitCode = 1;
  });
}
