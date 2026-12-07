// A saved text that still names a renamed gateway tool, and where it is said.
//
// Since 0.7.3 a call by an older gateway tool name is refused (src/mcp/tool-names.ts). A skill or
// an admin-saved manual page that names one makes an agent following it fail and search. Nothing
// blocks or rewrites such a text; what this file holds the change to:
//   1. an admin-saved manual page's status carries the older names it mentions (guideOverrideStatus
//      `retiredNames`), the file list flags it BROKEN, and the startup log names it, also when the
//      page is otherwise current;
//   2. `gateway_guide` `get` flags a broken page and `update` answers with one warning line naming
//      the older names and what to call now; the page is saved exactly as given;
//   3. `skill` `create` and `update` answer with the same kind of line; the skill is saved as given;
//   4. scripts/retired-tool-names.mjs lists the broken manual pages and catalog skills, read-only,
//      in "these calls fail now; update them" words;
//   5. the text every agent reads — the manual (but its renamed-tools page), the bundled skills,
//      the gateway's own preambles and server instructions, every listed tool description — and the
//      operator documents (AGENTS.md, docs/*.md, the documentation site, FEATURES.md) name no older tool.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MEMBER, seedToolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const load = (name: string) => import(name);
const overrides = await import("../src/gateway/guide-overrides.ts");
const { RETIRED_TOOLS, retiredToolMentions } = await import("../src/mcp/tool-names.ts");
const { readGatewayGuide, resetGatewayGuide, overrideGuideDir } = await load("../src/gateway/guide.js");
const { gatewayServerInstructions, SSH_TOOLSET, AGENT_MESSAGE_TOOLSET } = await load("../src/mcp/gateway-server.js");
const { dbFile } = await load("../src/config/paths.js");
const { getDb } = await load("../src/db/index.js");
const script = await import("../scripts/retired-tool-names.mjs");

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");
const FILE = "references/retired-mentions-test.md";
const BROKEN_PAGE = "# A page\n\nPost it with `slack_post_table`, then call list_skills.\n";

let places: ListingPlace[] = [];
test.before(async () => { places = await seedToolListing(); });
test.after(async () => { await resetGatewayGuide({ file: FILE }).catch(() => {}); });

// ── 1. The status of an admin-saved page ─────────────────────────────────────────────────────

test("a saved page's status names the older tools it mentions; the flag and the startup log call it broken", async () => {
  const defaultDir = tempDir("cg-retired-default-");
  const dirs = { defaultDir, overrideDir: tempDir("cg-retired-ovr-"), git: null };
  mkdirSync(path.join(defaultDir, "references"), { recursive: true });
  writeFileSync(path.join(defaultDir, "references", "shipped.md"), "# Shipped\n");
  for (const [rel, content] of [["references/ours.md", BROKEN_PAGE], ["references/clean.md", "# Clean\n\nCall `post_table`.\n"]]) {
    mkdirSync(path.dirname(path.join(dirs.overrideDir, rel)), { recursive: true });
    writeFileSync(path.join(dirs.overrideDir, rel), content);
  }
  const [ours, clean] = await overrides.guideOverrideStatus(dirs, ["references/ours.md", "references/clean.md"]);
  assert.deepEqual([ours.state, ours.retiredNames], ["new-page", ["list_skills", "slack_post_table"]]);
  assert.deepEqual([clean.state, clean.retiredNames], ["new-page", []]);
  assert.equal(overrides.isBroken(ours), true);
  assert.equal(overrides.needsLook(clean), false);
  assert.match(overrides.overrideFlag(ours), /; a page an admin added, no shipped page has this name; BROKEN: names gateway tools that are refused now \(`list_skills`, `slack_post_table`\), so an agent following it gets an error$/);
  assert.doesNotMatch(overrides.overrideFlag(clean), /BROKEN/);
  // A page that needs no other look is logged for being broken alone; a clean current one is not.
  assert.match(overrides.overrideLogLine(ours), /^\[guide\] references\/ours\.md: admin-saved page \(\d{4}-\d\d-\d\d\) is BROKEN: it names gateway tools that are refused now \(`list_skills`, `slack_post_table`\), so an agent following it gets an error; update it with the names in references\/renamed-tools\.md\. Update: gateway_guide update; restore: gateway_guide reset\.$/);
  assert.equal(overrides.overrideLogLine(clean), "");
  // A stale page that is also broken says both.
  const both = overrides.overrideLogLine({ ...ours, state: "stale", shippedChangedAt: "2026-02-01T00:00:00Z" });
  assert.match(both, / is older than the shipped page and hides later shipped changes \(last 2026-02-01\)\. It is BROKEN: it names gateway tools that are refused now \(`list_skills`, `slack_post_table`\)/);
  assert.match(both, /Compare: gateway_guide compare; restore: gateway_guide reset; keep as reviewed: gateway_guide keep\.$/);
  const lines: string[] = [];
  assert.equal(await overrides.logGuideOverrideStatus(dirs, async () => ["references/ours.md", "references/clean.md"], (line) => lines.push(line)), 1);
  assert.match(lines[0], /references\/ours\.md.* is BROKEN/);
});

// ── 2. gateway_guide ─────────────────────────────────────────────────────────────────────────

test("gateway_guide: an admin's update saves the page as given and warns once; get flags it broken for everyone", async () => {
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (_client, server) => {
    const applied = await server.invokeApproved("gateway_guide", { action: "update", file: FILE, content: BROKEN_PAGE });
    assert.equal(applied.ok, true);
    assert.match(applied.text, /\n⚠️ This saved page names gateway tools that are refused since 0\.7\.3: `list_skills` \(now `skill_catalog` action `list`\); `slack_post_table` \(now `post_table`\)\. An agent that follows it gets an error instead; update it with the new names\.$/);
  }, { handlers: { approval: () => ({ pending: true, approvalId: "retired-guide" }) } });
  assert.equal(readFileSync(path.join(overrideGuideDir(), FILE), "utf8"), BROKEN_PAGE, "the page is saved exactly as given");
  const status = (await readGatewayGuide({ file: FILE })).status;
  assert.deepEqual(status.retiredNames, ["list_skills", "slack_post_table"]);
  for (const [authorId, hint] of [[LISTING_ADMIN, /gateway_guide action `update`\), or `reset` the page/], [LISTING_MEMBER, /An admin can update the page with the new names or reset it/]] as const) {
    await withGatewayClient({ ...places[0].channel, authorId }, async (client) => {
      const one = bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "get", file: FILE } }));
      assert.match(one, /^📄 references\/retired-mentions-test\.md \(customized override\):\n⚠️ Admin-saved page: .*BROKEN: names gateway tools that are refused now \(`list_skills`, `slack_post_table`\)/);
      assert.match(one, hint);
      const list = bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "get" } }));
      assert.match(list, /\n⚠️ 1 admin-saved page is BROKEN: it names gateway tools that are refused now\./);
      assert.match(list, /• references\/retired-mentions-test\.md {2}— customized \(.*BROKEN/);
    });
  }
  // A clean save answers without the line.
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (_client, server) => {
    const applied = await server.invokeApproved("gateway_guide", { action: "update", file: FILE, content: "# A page\n\nCall `post_table`.\n" });
    assert.doesNotMatch(applied.text, /refused/);
  });
});

// ── 3. skill create and update ───────────────────────────────────────────────────────────────

const skillFiles = (slug: string, body: string) => [{ path: "SKILL.md", content: `---\nname: ${slug}\ndescription: A test skill for retired names.\n---\n\n${body}\n` }];

test("skill create and update save the files as given and warn once when they name an older tool", async () => {
  const slug = "retired-names-probe";
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (client) => {
    const created = bodyText(await client.callTool({ name: "skill", arguments: { action: "create", slug, files: skillFiles(slug, "Make a table with `slack_post_table`.") } }));
    assert.match(created, /^✅ Created channel skill `retired-names-probe`/);
    assert.match(created, /\n⚠️ This skill names gateway tools that are refused since 0\.7\.3: `slack_post_table` \(now `post_table`\)\. An agent that follows it gets an error instead; update it with the new names\.\n/);
    const updated = bodyText(await client.callTool({ name: "skill", arguments: { action: "update", skill: slug, files: skillFiles(slug, "List with `list_my_ssh_keys`, as base64 too.").map((file) => ({ ...file, content: Buffer.from(file.content).toString("base64"), encoding: "base64" })) } }));
    assert.match(updated, /is now revision 2/);
    assert.match(updated, /⚠️ This skill names gateway tools that are refused since 0\.7\.3: `list_my_ssh_keys` \(now `list_credentials` type `ssh_key`\)\./);
    const clean = bodyText(await client.callTool({ name: "skill", arguments: { action: "update", skill: slug, files: skillFiles(slug, "Make a table with `post_table`.") } }));
    assert.match(clean, /is now revision 3/);
    assert.doesNotMatch(clean, /refused/);
    // Revision 2 is kept as given.
    await client.callTool({ name: "skill", arguments: { action: "update", skill: slug, files: skillFiles(slug, "Then `get_schedule_runs`.") } });
  });
  const { getSkill, effectiveRevisionFor, revisionFile } = await load("../src/gateway/skills/catalog.js");
  const revision = effectiveRevisionFor(getSkill(slug));
  assert.match(Buffer.from(revisionFile(revision.id, "SKILL.md").content).toString("utf8"), /Then `get_schedule_runs`\./, "saved as given");
});

// ── 4. The operator's report ─────────────────────────────────────────────────────────────────

test("the report lists broken manual pages and catalog skills, read-only, with what to call now", async () => {
  const overrideDir = tempDir("cg-retired-report-");
  mkdirSync(path.join(overrideDir, "references"), { recursive: true });
  mkdirSync(path.join(overrideDir, "platforms", "msteams"), { recursive: true });
  mkdirSync(path.join(overrideDir, ".base", "references"), { recursive: true });
  writeFileSync(path.join(overrideDir, "references", "a.md"), BROKEN_PAGE);
  writeFileSync(path.join(overrideDir, "platforms", "msteams", "b.md"), "Use set_secret.\n");
  writeFileSync(path.join(overrideDir, "references", "clean.md"), "Use `add_credential`.\n");
  // The shipped copies an override was based on are not admin text.
  writeFileSync(path.join(overrideDir, ".base", "references", "a.md"), "slack_post_chart\n");
  writeFileSync(path.join(overrideDir, ".base.json"), "{\"files\":{\"x\":\"create_schedule\"}}\n");
  assert.deepEqual(await script.guideFindings(overrideDir), [
    { file: "platforms/msteams/b.md", names: ["set_secret"] },
    { file: "references/a.md", names: ["list_skills", "slack_post_table"] },
  ]);
  assert.deepEqual(await script.guideFindings(path.join(overrideDir, "missing")), []);

  // The catalog: the skill of the test above, at its effective revision (the latest).
  getDb();
  const before = statSync(dbFile()).mtimeMs;
  const findings = await script.retiredNameFindings({ overrideDir, database: dbFile() });
  const probe = findings.skills.find((skill: any) => skill.slug === "retired-names-probe");
  assert.deepEqual(probe, { slug: "retired-names-probe", owner: probe.owner, revision: 4, files: [{ path: "SKILL.md", names: ["get_schedule_runs"] }] });
  assert.equal(statSync(dbFile()).mtimeMs, before, "the database is only read");
  const readOnly = new DatabaseSync(dbFile(), { readOnly: true });
  try {
    assert.deepEqual(script.skillFindings(readOnly).map((skill: any) => skill.slug), findings.skills.map((skill: any) => skill.slug));
  } finally {
    readOnly.close();
  }
  const text = script.formatReport(findings);
  assert.match(text, /^These texts name gateway tools that were renamed\. A call by an older name fails now: update them\.\n/);
  assert.match(text, /\n {2}references\/a\.md\n {4}list_skills -> skill_catalog action list\n {4}slack_post_table -> post_table\n/);
  assert.match(text, /\n {2}retired-names-probe \(\w+, revision 4\)\n {4}SKILL\.md\n {6}get_schedule_runs -> schedules action runs\n/);
  assert.match(text, new RegExp(`${Object.keys(RETIRED_TOOLS).length} older names are refused`));
  assert.equal(script.formatReport({ guide: [], skills: [] }), "No saved manual page or catalog skill names a renamed gateway tool.");
  // No database yet: only the pages.
  assert.deepEqual((await script.retiredNameFindings({ overrideDir, database: path.join(overrideDir, "none.db") })).skills, []);
});

test("the report script runs on its own and refuses an unknown option", () => {
  const root = tempDir("cg-retired-script-");
  mkdirSync(path.join(root, "config", "gateway-usage", "references"), { recursive: true });
  writeFileSync(path.join(root, "config", "gateway-usage", "references", "x.md"), "Call `add_org_skills`.\n");
  const env = { ...process.env, CHANNELGATE_DIR: root, CHANNELGATE_DB: "" };
  const out = execFileSync(process.execPath, [path.join(REPO, "scripts/retired-tool-names.mjs")], { env, encoding: "utf8" });
  assert.match(out, /references\/x\.md\n {4}add_org_skills -> skill_grants action add, scope organization\n/);
  const json = JSON.parse(execFileSync(process.execPath, [path.join(REPO, "scripts/retired-tool-names.mjs"), "--json"], { env, encoding: "utf8" }));
  assert.deepEqual(json, { guide: [{ file: "references/x.md", names: ["add_org_skills"] }], skills: [] });
  assert.deepEqual(readdirSync(root).sort(), ["config"], "no database was created");
  assert.throws(() => execFileSync(process.execPath, [path.join(REPO, "scripts/retired-tool-names.mjs"), "--fix"], { env, stdio: "pipe" }), /usage: node scripts\/retired-tool-names\.mjs/);
});

// ── 5. What agents and operators read names no older tool ────────────────────────────────────

const RENAMED_PAGE = "src/gateway/gateway-usage/references/renamed-tools.md";
// Source files of src/gateway/ that may name an older tool in a comment or a pattern, never in a
// text a run receives. permission-input-mask.ts still masks the value on an approval card for a
// call a model makes by the older name: the card is drawn before the call is refused.
const COMMENT_ONLY = new Set(["src/gateway/mcp-catalog.js", "src/gateway/permission-input-mask.ts"]);

function filesUnder(dir: string, pick: (rel: string) => boolean): string[] {
  return (readdirSync(path.join(REPO, dir), { recursive: true }) as string[])
    .map((name) => path.posix.join(dir, name.split(path.sep).join("/")))
    .filter((rel) => statSync(path.join(REPO, rel)).isFile() && pick(rel));
}

test("the manual, the bundled skills, the gateway's preambles, the operator documents, the documentation site and FEATURES.md name no older tool", () => {
  const scanned = [
    ...filesUnder("src/gateway", (rel) => /\.(md|js|ts|py|mjs)$/.test(rel) && rel !== RENAMED_PAGE && !COMMENT_ONLY.has(rel)),
    "AGENTS.md", "README.md", "INSTALL.md", "CONTRIBUTING.md",
    ...filesUnder("docs", (rel) => rel.endsWith(".md")),
    ...filesUnder("documentation/src/content/docs", (rel) => /\.mdx?$/.test(rel) && !rel.includes("/generated/")),
    // The shipped-behaviour record. TEST-PLAN.md is not scanned: its retirement cases name the
    // older tools on purpose (a saved card under one, a skill body that calls one).
    "FEATURES.md",
  ];
  assert.ok(scanned.some((rel) => rel.startsWith("src/gateway/gateway-usage/")) && scanned.some((rel) => rel.startsWith("src/gateway/skills/bundled/")));
  const found = scanned.flatMap((rel) => retiredToolMentions(readFileSync(path.join(REPO, rel), "utf8")).map((name) => `${rel}: ${name}`));
  assert.deepEqual(found, [], "an older tool name is in text an agent or an operator reads; name the tool to call now (references/renamed-tools.md is the one page that lists them)");
  // The renamed-tools page is a template the table fills in: it names none itself either.
  assert.deepEqual(retiredToolMentions(readFileSync(path.join(REPO, RENAMED_PAGE), "utf8")), []);
});

test("the server instructions and every listed tool description name no older tool", async () => {
  for (const toolset of ["full", SSH_TOOLSET, AGENT_MESSAGE_TOOLSET, "memory-review"]) {
    assert.deepEqual(retiredToolMentions(gatewayServerInstructions({ toolset, progressReport: true })), [], toolset);
  }
  for (const place of places) {
    for (const claims of [{ ...place.channel, authorId: LISTING_ADMIN }, { ...place.channel, authorId: LISTING_ADMIN, toolset: SSH_TOOLSET, origin: "ssh_session" }]) {
      await withGatewayClient(claims, async (client) => {
        for (const tool of (await client.listTools()).tools as { name: string; description: string; inputSchema: unknown }[]) {
          assert.deepEqual(retiredToolMentions(`${tool.description}\n${JSON.stringify(tool.inputSchema)}`), [], `${place.platform}: ${tool.name}`);
          assert.doesNotMatch(tool.description, /Replaces:/, `${place.platform}: ${tool.name}`);
        }
      });
    }
  }
});
