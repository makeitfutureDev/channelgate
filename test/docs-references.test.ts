// The names and paths the agents' manual and the operator documents cite must exist.
//
// The text an agent reads (the `gateway-usage` manual with its platform overlays, the bundled
// skills) and the text an operator or contributor reads (AGENTS.md, README.md, INSTALL.md,
// CONTRIBUTING.md, docs/*.md) name gateway tools and repository files in inline code. A tool that
// is renamed or removed, or a file that moves, leaves those names behind, and nothing failed until
// someone followed one. This file holds every such citation to:
//   1. a backticked snake_case name (`list_settings`, an elided `…_add_item` after a full name) is
//      a gateway tool from the real server assembly, one of those tools' argument names or
//      enumerated values, a retired tool name (src/mcp/tool-names.ts `RETIRED_TOOLS`: the
//      manual's renamed-tools page names them), or an entry of the reviewed allow-list test/docs-references-allowlist.json (an audit
//      event, a table, a column, another system's tool, an example, …) whose kind the code confirms
//      where the code can. A name in a tool's place — `gateway` → `<name>` and the comma-separated
//      names after it, single words included, or `mcp__gateway__<name>` — must be a tool, an alias
//      or allow-listed: an argument name or value never stands in for a tool there;
//   2. a backticked repository path (src/, scripts/, public/, ui/, docs/, containers/, test/; in a
//      skill also its own references/ and scripts/) exists, unless the allow-list names it;
//   3. the allow-list only shrinks: an entry nothing cites any more, or that a tool now covers, fails.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { LISTING_ADMIN, seedToolListing, withGatewayClient } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const load = (name: string) => import(name);
const { SSH_TOOLSET, AGENT_MESSAGE_TOOLSET } = await load("../src/mcp/gateway-server.js");
const { saveSettings } = await load("../src/config/settings.js");
const { registerTransport } = await load("../src/platforms/live.js");
const { getDb } = await load("../src/db/index.js");

const REPO = fileURLToPath(new URL("..", import.meta.url));
const ALLOWLIST_FILE = "test/docs-references-allowlist.json";
const MANUAL = "src/gateway/gateway-usage";
const BUNDLED = "src/gateway/skills/bundled";

interface Entry { kind: string; reason: string }
interface Allowlist { names: Record<string, Entry>; paths: Record<string, Entry> }
const allowlist: Allowlist = JSON.parse(readFileSync(path.join(REPO, ALLOWLIST_FILE), "utf8"));

// What an allow-listed name may be, and what the code must say about it. `present`: the name is in
// the gateway's own code (not its Markdown); `absent`: it is not (a name the text cites as retired
// or as never existing); `table`: a table of the migrated database; `skills-mcp`: a tool of the
// skills catalog's own MCP endpoint (src/web/skills-mcp.js); `outside`: a name from another system
// or an example, which no file here can confirm.
const NAME_KINDS: Record<string, "present" | "absent" | "table" | "skills-mcp" | "outside"> = {
  "event": "present",
  "table": "table",
  "column": "present",
  "config key": "present",
  "value": "present",
  "voice tool": "present",
  "skills-MCP tool": "skills-mcp",
  "retired": "absent",
  "Composio": "outside",
  "Codex tool": "outside",
  "external": "outside",
  "example": "outside",
};
const PATH_KINDS = ["example", "branch", "forbidden"];

// ── The documents and what they cite ─────────────────────────────────────────────────────────

const markdownUnder = (dir: string) => (readdirSync(path.join(REPO, dir), { recursive: true }) as string[])
  .filter((name) => name.endsWith(".md")).map((name) => path.posix.join(dir, name.split(path.sep).join("/")));

function documents(): string[] {
  return [
    ...markdownUnder(MANUAL),
    ...markdownUnder(BUNDLED),
    "AGENTS.md", "README.md", "INSTALL.md", "CONTRIBUTING.md",
    ...readdirSync(path.join(REPO, "docs")).filter((name) => name.endsWith(".md")).map((name) => `docs/${name}`),
  ].sort();
}

interface Citation { name: string; at: string; tool: boolean }
interface PathCitation { path: string; at: string }
interface Cited { names: Citation[]; elided: { suffix: string; after: string; at: string }[]; paths: PathCitation[] }

const SNAKE = /^([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?:\(.*\))?$/;
const WORD = /^([a-z][a-z0-9]*)(?:\(.*\))?$/;
// What precedes a span in a tool's place: `gateway` → and any comma-separated spans after it.
const TOOL_PLACE = /`gateway`\s*(?:→|->)\s*(?:`[^`]+`\s*,\s*)*$/;
const ELIDED = /^(?:…|\.\.\.)(_[a-z0-9_]+)$/;
const REPO_PATH = /^(?:src|scripts|public|ui|docs|containers|test)\//;
const SKILL_PATH = /^(?:references|scripts)\//;

/** Every inline-code citation of one document. Fenced blocks are blanked, so line numbers hold. */
function citations(doc: string, text: string): Cited {
  const body = text.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, (block) => block.replace(/[^\n]/g, ""));
  const out: Cited = { names: [], elided: [], paths: [] };
  body.split("\n").forEach((line, index) => {
    const at = `${doc}:${index + 1}`;
    let previous = "";
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      const span = match[1].trim();
      const tool = TOOL_PLACE.test(line.slice(0, match.index));
      const name = span.match(SNAKE)?.[1] ?? (tool ? span.match(WORD)?.[1] : undefined);
      if (name) { out.names.push({ name, at, tool }); previous = name; }
      for (const prefixed of span.matchAll(/\bmcp__gateway__([a-z0-9_]+)/g)) out.names.push({ name: prefixed[1], at, tool: true });
      const elided = span.match(ELIDED);
      if (elided && previous) out.elided.push({ suffix: elided[1], after: previous, at });
      if (REPO_PATH.test(span) || SKILL_PATH.test(span)) out.paths.push({ path: span, at });
    }
  });
  return out;
}

const expandBraces = (value: string): string[] => {
  const group = value.match(/\{([^{}]*)\}/);
  if (!group) return [value];
  return group[1].split(",").flatMap((alternative) => expandBraces(value.replace(group[0], alternative.trim())));
};

/** The file paths one cited span stands for: every path in it (a span may list several, separated
 *  by commas or spaces), skipping patterns (`<slug>`, `*`, `…`). */
function pathsOf(span: string): string[] {
  return span.split(/(?:,\s*|\s+)(?![^{]*\})/)
    .map((token) => token.replace(/[),.;:]+$/, "").replace(/:\d+(?:[-–]\d+)?$/, "").replace(/#.*$/, ""))
    .filter((token) => (REPO_PATH.test(token) || SKILL_PATH.test(token)) && !/[<>*…$]|\.\.\./.test(token))
    .flatMap(expandBraces);
}

const skillRootOf = (doc: string): string => {
  if (doc.startsWith(`${MANUAL}/`)) return MANUAL;
  if (doc.startsWith(`${BUNDLED}/`)) return doc.split("/").slice(0, 5).join("/");
  return "";
};

/** Whether a cited path exists: at the repository root, or within the citing skill. A module may be
 *  cited without its extension. A `references/<name>.md` of the manual may be a platform overlay,
 *  and a bundled skill may point at the manual's pages ("the guide's `references/…`"). */
function pathExists(doc: string, cited: string, repo = REPO): boolean {
  const exists = (relative: string) => ["", ".js", ".ts"].some((extension) => existsSync(path.join(repo, relative + extension)));
  const skill = skillRootOf(doc);
  if (skill && SKILL_PATH.test(cited)) {
    if (exists(path.posix.join(skill, cited))) return true;
    if (cited.startsWith("references/")) {
      const page = cited.slice("references/".length);
      if (exists(path.posix.join(MANUAL, cited))) return true;
      if (readdirSync(path.join(repo, MANUAL, "platforms")).some((platform) => exists(path.posix.join(MANUAL, "platforms", platform, page)))) return true;
    }
    return REPO_PATH.test(cited) && exists(cited);
  }
  return exists(cited);
}

// ── What the code says exists ────────────────────────────────────────────────────────────────

interface Known { tools: Set<string>; arguments: Set<string>; aliases: Set<string> }

/** Every gateway tool any caller can be offered, with the switches that hide some of them on: the
 *  union over every chat system's channel and direct message, every toolset, as an admin. */
async function knownNames(): Promise<Known> {
  saveSettings({ emailAccountsEnabled: true });
  const connector = { readHistory: async () => ({ messages: [] }), historyFile: async () => null };
  for (const platform of ["msteams", "googlechat"]) registerTransport(platform, { getConnector: () => connector });
  const places = await seedToolListing();
  const tools = new Set<string>();
  const args = new Set<string>();
  const walk = (schema: any) => {
    if (!schema || typeof schema !== "object") return;
    for (const [key, value] of Object.entries(schema.properties || {})) { args.add(key); walk(value); }
    for (const value of schema.enum || []) if (typeof value === "string") args.add(value);
    if (typeof schema.const === "string") args.add(schema.const);
    for (const key of ["items", "additionalProperties"]) walk(schema[key]);
    for (const key of ["anyOf", "oneOf", "allOf"]) for (const branch of schema[key] || []) walk(branch);
  };
  for (const place of places) {
    for (const toolset of ["", SSH_TOOLSET, AGENT_MESSAGE_TOOLSET, "memory-review"]) {
      for (const claims of [place.channel, place.dm]) {
        await withGatewayClient({ ...claims, authorId: LISTING_ADMIN, toolset }, async (client, server) => {
          for (const name of server.toolAudiences.keys()) tools.add(name);
          for (const tool of (await client.listTools()).tools) walk(tool.inputSchema);
        });
      }
    }
  }
  const aliases = new Set<string>();
  if (existsSync(path.join(REPO, "src/mcp/tool-names.ts"))) {
    const declared = (await load("../src/mcp/tool-names.ts")).RETIRED_TOOLS;
    const entries: unknown[] = declared instanceof Map ? [...declared.keys()] : Array.isArray(declared) ? declared : Object.keys(declared || {});
    for (const entry of entries) aliases.add(Array.isArray(entry) ? String(entry[0]) : typeof entry === "string" ? entry : String((entry as any)?.alias || (entry as any)?.name || ""));
  }
  return { tools, arguments: args, aliases };
}

let known: Known;
const cited = new Map<string, Cited>();
test.before(async () => {
  known = await knownNames();
  for (const doc of documents()) cited.set(doc, citations(doc, readFileSync(path.join(REPO, doc), "utf8")));
});

const isKnown = (name: string) => known.tools.has(name) || known.arguments.has(name) || known.aliases.has(name);

/** Where a citation fails, for one document's citations. */
function findings(doc: string, found: Cited, repo = REPO): string[] {
  const out: string[] = [];
  for (const { name, at, tool } of found.names) {
    if (Object.hasOwn(allowlist.names, name)) continue;
    if (tool && !known.tools.has(name) && !known.aliases.has(name)) out.push(`${at} \`${name}\` stands as a tool but is no gateway tool or alias, and not on the allow-list`);
    else if (!tool && !isKnown(name)) out.push(`${at} \`${name}\` is no gateway tool, argument or alias, and not on the allow-list`);
  }
  for (const { suffix, after, at } of found.elided) {
    const parts = after.split("_");
    const full = parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("_") + suffix).find((name) => known.tools.has(name));
    if (!full) out.push(`${at} \`…${suffix}\` after \`${after}\` completes to no gateway tool`);
  }
  for (const { path: span, at } of found.paths) {
    for (const cite of pathsOf(span)) {
      if (!pathExists(doc, cite, repo) && !Object.hasOwn(allowlist.paths, cite)) out.push(`${at} \`${cite}\` does not exist`);
    }
  }
  return out;
}

// ── 1. and 2. Every citation resolves ────────────────────────────────────────────────────────

test("the documents read are the manual, the bundled skills and the operator documents", () => {
  const docs = documents();
  for (const doc of [`${MANUAL}/SKILL.md`, `${MANUAL}/references/administration.md`, `${MANUAL}/platforms/msteams/platform.md`, `${BUNDLED}/channelgate/SKILL.md`, "AGENTS.md", "README.md", "INSTALL.md", "CONTRIBUTING.md", "docs/OPERATIONS.md", "docs/SKILLS.md"]) {
    assert.ok(docs.includes(doc), doc);
  }
  // The union is the whole assembly: the tools behind the email switch and a connected Teams or
  // Google Chat transport are in it, so a page about them is checked like any other.
  for (const name of ["list_settings", "post_chart", "email_search", "conversation_history", "conversation_download_file", "send_agent_message"]) assert.ok(known.tools.has(name), name);
  // A floor just under the assembled count, so a listing that silently drops tools fails: lower
  // it only by the number of tools a slice merges away.
  // 0.7.3 merged the skill tools into tools with actions, the requester's own preferences and
  // Composio key into change_setting, nine credential tools into three, and the public file link
  // and secret tools into those three plus change_credential, and Slack's history, earlier-file and
  // share tools into the neutral ones every chat system offers: 97 remain. The three workspace_*
  // read tools are listed only to a harness without file tools of its own: 94. The three egress
  // destination tools and the three SSH access tools became channel_hosts and channel_ssh: 90. The
  // five schedule tools and the three code channel tools became schedules and code_channel: 84.
  // The work folder, additional folder, Drive folder, VPN and agent profile tools became
  // change_setting / list_settings keys: 72. The five Slack List tools became chat_list: 68. The
  // four MCP connection tools became channel_connections: 65. The three guide tools and the three
  // license tools became gateway_guide and gateway_license: 61. The four own-conversation tools
  // became my_conversations: 58.
  assert.ok(known.tools.size >= 56, `the listing found the tools (${known.tools.size})`);
  const names = [...cited.values()].reduce((sum, found) => sum + found.names.length, 0);
  assert.ok(names >= 500, `the scan read the citations (${names})`);
});

test("every tool-like name the documents cite is a gateway tool, its argument, an alias or allow-listed", () => {
  const out: string[] = [];
  for (const [doc, found] of cited) out.push(...findings(doc, { ...found, paths: [] }));
  assert.deepEqual(out, [], `fix the document, or add a reviewed entry with its kind and reason to ${ALLOWLIST_FILE}`);
});

test("no document, the public documentation site included, says an older tool name still works", () => {
  // Since 0.7.3 an older name is refused with the call to use now, never accepted.
  const site = "documentation/src/content/docs";
  const pages = [
    ...documents(),
    ...(readdirSync(path.join(REPO, site), { recursive: true }) as string[])
      // `generated/` is the site build's gitignored copy of the repository's own documents
      // (CHANGELOG history included): the sources are read above, never the copies.
      .filter((name) => /\.mdx?$/.test(name)).map((name) => path.posix.join(site, name.split(path.sep).join("/")))
      .filter((page) => !page.includes("/generated/")),
  ];
  assert.ok(pages.some((page) => page.startsWith(site)), "the documentation site pages were read");
  const claim = /\bstill\s+accepted\b|\bnames?\s+(?:are|is)\s+(?:still\s+)?accepted\s+in\s+0\.7\.3/i;
  const out: string[] = [];
  for (const page of pages) {
    readFileSync(path.join(REPO, page), "utf8").split("\n").forEach((line, index) => {
      if (claim.test(line)) out.push(`${page}:${index + 1}`);
    });
  }
  assert.deepEqual(out, [], "an older tool name is refused since 0.7.3: say so instead");
});

test("every repository path the documents cite exists", () => {
  const out: string[] = [];
  for (const [doc, found] of cited) out.push(...findings(doc, { names: [], elided: [], paths: found.paths }));
  assert.deepEqual(out, [], `fix the document, or add a reviewed example path to ${ALLOWLIST_FILE}`);
});

// ── 3. The allow-list ────────────────────────────────────────────────────────────────────────

/** Why an allow-list entry should go: nothing cites it, the code covers it, or it is unreviewed. */
function allowlistProblems(list: Allowlist, names: Set<string>, paths: Set<string>, covered: (name: string) => boolean, repo = REPO): string[] {
  const problems: string[] = [];
  for (const [name, entry] of Object.entries(list.names)) {
    if (!names.has(name)) problems.push(`names.${name}: no document cites it any more; remove the entry`);
    if (covered(name)) problems.push(`names.${name}: it is a gateway tool, argument or alias now; remove the entry`);
    if (!Object.hasOwn(NAME_KINDS, entry.kind)) problems.push(`names.${name}: unknown kind "${entry.kind}"`);
    if (!entry.reason?.trim() || entry.reason.includes("\n")) problems.push(`names.${name}: give a one-line reason`);
  }
  for (const [cite, entry] of Object.entries(list.paths)) {
    if (!paths.has(cite)) problems.push(`paths.${cite}: no document cites it any more; remove the entry`);
    if (existsSync(path.join(repo, cite))) problems.push(`paths.${cite}: it exists now; remove the entry`);
    if (!PATH_KINDS.includes(entry.kind)) problems.push(`paths.${cite}: unknown kind "${entry.kind}"`);
    if (!entry.reason?.trim() || entry.reason.includes("\n")) problems.push(`paths.${cite}: give a one-line reason`);
  }
  return problems;
}

interface CodeFacts { inCode: (name: string) => boolean; tables: Set<string>; skillsMcp: string }

/** Where an allow-listed name is not what its kind says, as far as the code can tell. */
function kindProblems(list: Allowlist, code: CodeFacts): string[] {
  const problems: string[] = [];
  for (const [name, { kind }] of Object.entries(list.names)) {
    const rule = NAME_KINDS[kind];
    if (rule === "present" && !code.inCode(name)) problems.push(`${name} (${kind}): the code no longer has it; fix the documents that cite it`);
    if (rule === "absent" && code.inCode(name)) problems.push(`${name} (${kind}): the code has it again; it is not retired`);
    if (rule === "table" && !code.tables.has(name)) problems.push(`${name} (${kind}): no such table in the migrated database`);
    if (rule === "skills-mcp" && !code.skillsMcp.includes(`"${name}"`)) problems.push(`${name} (${kind}): the skills catalog's MCP endpoint does not register it`);
  }
  return problems;
}

test("the allow-list only shrinks: every entry is still cited, needed and reasoned", () => {
  const names = new Set([...cited.values()].flatMap((found) => found.names.map(({ name }) => name)));
  const paths = new Set([...cited.values()].flatMap((found) => found.paths.flatMap(({ path: span }) => pathsOf(span))));
  const sorted = (keys: string[]) => [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(Object.keys(allowlist.names), sorted(Object.keys(allowlist.names)), "names are kept sorted");
  assert.deepEqual(Object.keys(allowlist.paths), sorted(Object.keys(allowlist.paths)), "paths are kept sorted");
  assert.deepEqual(allowlistProblems(allowlist, names, paths, isKnown), []);
});

// The gateway's own code, without its Markdown: where an event, a column or a value is written.
function codeCorpus(): string {
  const roots = ["src", "scripts", "containers", "public", "ui"];
  const files: string[] = [];
  for (const root of roots) {
    for (const name of readdirSync(path.join(REPO, root), { recursive: true }) as string[]) {
      if (name.split(path.sep).includes("node_modules") || /\.(?:md|png|jpe?g|gif|ico|svg|woff2?|webp|mp[34]|wav|db)$/i.test(name)) continue;
      const file = path.join(REPO, root, name);
      try { files.push(readFileSync(file, "utf8")); } catch { /* a directory */ }
    }
  }
  return files.join("\n");
}

test("an allow-listed name is what its kind says, wherever the code can tell", () => {
  const code = codeCorpus();
  const inCode = (name: string) => new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(code);
  const tables = new Set((getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(({ name }) => name));
  const skillsMcp = readFileSync(path.join(REPO, "src/web/skills-mcp.js"), "utf8");
  assert.ok(tables.has("channel_meta") && tables.has("events"), "the migrated schema was read");
  assert.deepEqual(kindProblems(allowlist, { inCode, tables, skillsMcp }), []);
});

// ── The guard fails on what it is for ────────────────────────────────────────────────────────

test("a planted unknown name, elision or path in a copy of a manual page fails the scan", () => {
  const doc = `${MANUAL}/references/reminders.md`;
  const original = readFileSync(path.join(REPO, doc), "utf8");
  const dir = tempDir("cg-docs-references-");
  const copy = path.join(dir, "reminders.md");
  writeFileSync(copy, `${original}\n| Plant | \`gateway\` → \`create_schedule\`, \`schedule_everything_now\`, \`…_teleport\` |\nSee \`src/gateway/no-such-module.ts\` and \`references/no-such-page.md\`.\n`
    + "| Plant | `gateway` → `teleport`; `gateway` → `page_size`, but `page_size` as an argument is fine |\n"
    + "See `src/gateway/run.js, src/gateway/no-such-twin.ts` and `scripts/run-tests.mjs scripts/no-such-script.mjs`.\n");
  assert.deepEqual(findings(doc, citations(doc, original)), [], "the page as it is passes");
  const out = findings(doc, citations(doc, readFileSync(copy, "utf8")));
  const line = original.split("\n").length + 1;
  assert.deepEqual(out, [
    `${doc}:${line} \`schedule_everything_now\` stands as a tool but is no gateway tool or alias, and not on the allow-list`,
    `${doc}:${line + 2} \`teleport\` stands as a tool but is no gateway tool or alias, and not on the allow-list`,
    `${doc}:${line + 2} \`page_size\` stands as a tool but is no gateway tool or alias, and not on the allow-list`,
    `${doc}:${line} \`…_teleport\` after \`schedule_everything_now\` completes to no gateway tool`,
    `${doc}:${line + 1} \`src/gateway/no-such-module.ts\` does not exist`,
    `${doc}:${line + 1} \`references/no-such-page.md\` does not exist`,
    `${doc}:${line + 3} \`src/gateway/no-such-twin.ts\` does not exist`,
    `${doc}:${line + 3} \`scripts/no-such-script.mjs\` does not exist`,
  ]);
  assert.ok(known.arguments.has("page_size") && !known.tools.has("page_size"), "the planted argument is one");
});

test("an allow-list entry that is uncited, covered, of an unknown kind or wrongly retired is reported", () => {
  const list: Allowlist = {
    names: {
      "list_settings": { kind: "example", reason: "a tool covers it now" },
      "never_cited_name": { kind: "event", reason: "no document cites it" },
      "odd_kind_name": { kind: "gadget", reason: "an unknown kind" },
      "revived_name": { kind: "retired", reason: "the code has it again" },
    },
    paths: {},
  };
  const cites = new Set(["list_settings", "odd_kind_name", "revived_name"]);
  const covered = (name: string) => name === "list_settings";
  const problems = [
    ...allowlistProblems(list, cites, new Set(), covered),
    ...kindProblems(list, { inCode: (name) => name === "revived_name" || name === "never_cited_name", tables: new Set(), skillsMcp: "" }),
  ];
  assert.deepEqual(problems, [
    "names.list_settings: it is a gateway tool, argument or alias now; remove the entry",
    "names.never_cited_name: no document cites it any more; remove the entry",
    'names.odd_kind_name: unknown kind "gadget"',
    "revived_name (retired): the code has it again; it is not retired",
  ]);
});

test("the citation reader keeps line numbers, skips fenced blocks and patterns, and expands braces", () => {
  const found = citations("AGENTS.md", "a `list_settings`\n```sh\n`made_up_name`\n```\n`src/{db,config}/x.js` `src/<id>/x.md` `mcp__gateway__create_schedule` `slack_list_create`, `…_add_item`\n");
  assert.deepEqual(found.names, [
    { name: "list_settings", at: "AGENTS.md:1", tool: false },
    { name: "create_schedule", at: "AGENTS.md:5", tool: true },
    { name: "slack_list_create", at: "AGENTS.md:5", tool: false },
  ]);
  // A single word in a tool's place is read, a snake_case one is read once, a pattern is skipped.
  const arrows = citations("AGENTS.md", "| Index | `gateway` → `teleport` |\n`gateway` → `list_settings`, `schedules`, `set_channel_*`\n");
  assert.deepEqual(arrows.names, [
    { name: "teleport", at: "AGENTS.md:1", tool: true },
    { name: "list_settings", at: "AGENTS.md:2", tool: true },
    { name: "schedules", at: "AGENTS.md:2", tool: true },
  ]);
  assert.deepEqual(pathsOf("src/a.js, src/b.ts scripts/c.mjs"), ["src/a.js", "src/b.ts", "scripts/c.mjs"]);
  assert.deepEqual(found.elided, [{ suffix: "_add_item", after: "slack_list_create", at: "AGENTS.md:5" }]);
  assert.deepEqual(found.paths.flatMap(({ path: span }) => pathsOf(span)), ["src/db/x.js", "src/config/x.js"]);
  assert.deepEqual(pathsOf("src/gateway/{background, scheduler}.js:12."), ["src/gateway/background.js", "src/gateway/scheduler.js"]);
  assert.equal(pathExists("AGENTS.md", "src/platforms/registry"), true, "a module cited without its extension");
  assert.equal(pathExists(`${MANUAL}/SKILL.md`, "references/writing-replies.md"), true, "a page only the platform overlays carry");
  assert.equal(pathExists(`${MANUAL}/SKILL.md`, "scripts/analyze_video.py"), true, "the skill's own script");
  assert.equal(pathExists("AGENTS.md", "scripts/analyze_video.py"), false, "outside a skill, a path is the repository's");
});
