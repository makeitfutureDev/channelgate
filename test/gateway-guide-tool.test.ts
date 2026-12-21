// gateway_guide is the gateway-usage guide (the chat operating manual every conversation receives),
// one tool with an `action` (get, update, reset), merged in 0.7.3 from get_gateway_guide,
// update_gateway_guide and reset_gateway_guide (src/mcp/tools/channel-admin.js):
//   - every caller of a turn is offered it, on Slack, Microsoft Teams and Google Chat; a member and
//     a channel manager see the actions `get` and `compare`, an admin also `update`, `reset` and
//     `keep` (compare and keep: test/guide-override-staleness.test.ts);
//   - the description keeps every statement of the three tools it replaces, and calls the guide the
//     chat operating manual for each chat system, never the Slack one;
//   - `update` and `reset` called by a member are refused by the gate in words and change nothing;
//   - an admin's `update` posts an admin's card and writes nothing until it is applied; applied, it
//     overrides the file, `get` says so, and an admin's `reset` (no card) restores the default;
//   - the three older names are refused with gateway_guide and the action, and run nothing.
// The gate's frozen decisions of update_gateway_guide and reset_gateway_guide are held by
// test/retired-tool-names.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MANAGER, LISTING_MEMBER, seedToolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const { retiredToolAnswer } = await import("../src/mcp/tool-names.ts");
const { readGatewayGuide, resetGatewayGuide } = await import("../src/gateway/guide.js");

const OLD: Record<string, string> = { get_gateway_guide: "get", update_gateway_guide: "update", reset_gateway_guide: "reset" };
const FILE = "references/guide-tool-test.md";
const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");
// Whether the guide's file list shows `file` as an admin's override (reading an unknown file throws).
const overridden = async (file: string) => ((await readGatewayGuide({})) as { files: { file: string; overridden?: boolean }[] }).files.some((entry) => entry.file === file && entry.overridden === true);

let places: ListingPlace[] = [];
test.before(async () => { places = await seedToolListing(); });
test.after(async () => { await resetGatewayGuide({ file: FILE }).catch(() => {}); });

test("every caller is offered gateway_guide; a member and a manager see get and compare, an admin every action", async () => {
  for (const place of places) {
    for (const [authorId, actions] of [[LISTING_ADMIN, ["get", "compare", "update", "reset", "keep"]], [LISTING_MANAGER, ["get", "compare"]], [LISTING_MEMBER, ["get", "compare"]]] as const) {
      await withGatewayClient({ ...place.channel, authorId }, async (client) => {
        const tools = (await client.listTools()).tools as { name: string; description: string; inputSchema: any }[];
        const tool = tools.find((candidate) => candidate.name === "gateway_guide");
        assert.deepEqual(tool?.inputSchema.properties.action.enum, actions, `${place.platform} / ${authorId}`);
        assert.equal(/^- `update`: /m.test(tool!.description), actions.includes("update" as never), `${place.platform} / ${authorId}: the description's lines follow the offered actions`);
        for (const old of Object.keys(OLD)) assert.ok(!tools.some((candidate) => candidate.name === old), `${old} is never listed`);
      });
    }
  }
});

test("the description keeps every statement of the three tools and names the chat operating manual, not Slack's", async () => {
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (client) => {
    const { description } = ((await client.listTools()).tools as { name: string; description: string }[]).find((candidate) => candidate.name === "gateway_guide")!;
    assert.match(description, /^The gateway-usage guide: the chat operating manual injected into every channel, resolved for each conversation's chat system\. Its built-in default ships with the gateway/);
    assert.doesNotMatch(description, /Slack operating manual|operate the gateway in Slack/);
    assert.match(description, /^- `get`: Show the guide\. With no `file`, lists its files, says which are admin-saved and flags a saved page older than the shipped one or naming a retired tool\. Pass `file` \(e\.g\. "SKILL\.md" or "references\/reminders\.md"\) to read that file's raw text, placeholders kept\.$/m);
    assert.match(description, /^- `update`: ADMIN ONLY\. Customize the guide: replaces one file's content in the override overlay; it applies in every channel on the next message\. `file` is the path within the skill — "SKILL\.md" \(the always-on overview; default\) or "references\/<name>\.md" \(a reference page; a new name is allowed\)\. `content` is the full new Markdown, built from the text `get` file:… returns \(keep its placeholders such as \{\{PLATFORM\}\}\), never from the folder's copy\. Keep it GENERAL \(how to operate the gateway in chat\) — org-specific facts belong in channel memory\/instructions\. An admin approves it on a card before the file is written\. `reset` restores the built-in default\.$/m);
    assert.match(description, /^- `reset`: ADMIN ONLY\. Restore the guide to its built-in default \(the version shipped in the repo\)\. Pass `file` \(e\.g\. "SKILL\.md" or "references\/reminders\.md"\) to reset just that file; omit `file` to drop ALL customizations and restore the entire guide\. Takes effect in every channel on the next message\.$/m);
    assert.doesNotMatch(description, /Replaces:/, "the description names no older tool");
  });
});

test("update and reset called by a member are refused by the gate in words, and nothing changes", async () => {
  for (const place of places) {
    const approvals: unknown[] = [];
    await withGatewayClient({ ...place.channel, authorId: LISTING_MEMBER }, async (client) => {
      for (const [action, args] of [["update", { file: FILE, content: "# Member text" }], ["reset", { file: FILE }]] as const) {
        const result = await client.callTool({ name: "gateway_guide", arguments: { action, ...args } });
        assert.equal(bodyText(result), `🚫 Only admins can run \`gateway_guide\` with action \`${action}\`. Nothing was changed.`, `${place.platform}: ${action}`);
      }
      assert.equal(await overridden(FILE), false, `${place.platform}: nothing was written`);
      // The member's own action answers.
      assert.match(bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "get" } })), /built-in default|customizations/);
    }, { handlers: { approval: (body: unknown) => { approvals.push(body); return { pending: true }; } } });
    assert.deepEqual(approvals, [], `${place.platform}: a refused call posts no card`);
  }
});

test("an admin's update waits for an admin's card; applied, get shows the override, and reset (no card) restores the default", async () => {
  const approvals: any[] = [];
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (client, server) => {
    const asked = await client.callTool({ name: "gateway_guide", arguments: { action: "update", file: FILE, content: "# Guide tool test\n\nGeneral text." } });
    assert.match(bodyText(asked), /^⏳ `gateway_guide` with action `update` is awaiting approval/);
    assert.equal(approvals.length, 1, "one card");
    const [card] = approvals;
    assert.deepEqual([card.toolName, card.requiredTier, card.durableAction.tool], ["gateway_guide", "admin", "gateway_guide"]);
    assert.match(String(card.toolInput?.details || ""), /Overwrite gateway-usage guide file references\/guide-tool-test\.md for EVERY channel\./);
    assert.doesNotMatch(String(card.toolInput?.details || ""), /has lost/, "a page the shipped manual does not have gets no placeholder warning");
    assert.deepEqual(card.durableAction.args, { action: "update", file: FILE, content: "# Guide tool test\n\nGeneral text." });
    assert.equal(await overridden(FILE), false, "nothing is written before the click");

    // The click applies the saved call as the requester.
    const applied = await server.invokeApproved(card.durableAction.tool, card.durableAction.args);
    assert.equal(applied.ok, true);
    assert.match(applied.text, /Updated the gateway-usage guide file `references\/guide-tool-test\.md`.*Restore the built-in default with gateway_guide action `reset`/s);
    assert.doesNotMatch(applied.text, /has lost/);
    assert.equal(await overridden(FILE), true);
    const read = bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "get", file: FILE } }));
    assert.match(read, /^📄 references\/guide-tool-test\.md \(customized override\):\n\n# Guide tool test/);

    const reset = await client.callTool({ name: "gateway_guide", arguments: { action: "reset", file: FILE } });
    assert.equal(bodyText(reset), "✅ Restored the built-in default for `references/guide-tool-test.md`. Active in every channel on the next message.");
    assert.equal(approvals.length, 1, "reset posts no card");
    assert.equal(await overridden(FILE), false);
    assert.match(bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "get" } })), /Read one with gateway_guide action `get` file:"references\/<name>\.md"\./);
  }, { handlers: { approval: (body: any) => { approvals.push(body); return { pending: true, approvalId: `guide-${approvals.length}` }; } } });
});

test("a call by each older name, on every chat system, is refused with gateway_guide and its action and runs nothing", async () => {
  for (const place of places) {
    for (const authorId of [LISTING_ADMIN, LISTING_MEMBER]) {
      const approvals: unknown[] = [];
      await withGatewayClient({ ...place.channel, authorId }, async (client) => {
        for (const [old, action] of Object.entries(OLD)) {
          const args = action === "update" ? { file: FILE, content: "# Old name" } : action === "reset" ? { file: FILE } : {};
          const result = await client.callTool({ name: old, arguments: args });
          assert.equal(result.isError, true, old);
          assert.equal(bodyText(result), retiredToolAnswer(old, { args, offered: true }), `${place.platform}: ${old}`);
          assert.match(bodyText(result), new RegExp(`nothing was run\\. Call \`gateway_guide\` with action \`${action}\``), old);
          assert.doesNotMatch(bodyText(result), /# Old name/, "the answer never repeats the content");
        }
        assert.equal(await overridden(FILE), false, `${place.platform}: nothing was written`);
      }, { handlers: { approval: (body: unknown) => { approvals.push(body); return { pending: true }; } } });
      assert.deepEqual(approvals, [], `${place.platform}: no card`);
    }
  }
});

// ── The folder copy is not the source of truth (0.7.3, 2026-12-21) ─────────────────────────────
// A conversation's folder holds a GENERATED copy of the manual: overrides applied and the
// placeholders ({{PLATFORM}} …) filled in for its chat system. The tool says so where every caller
// reads it, `get` file:… answers the raw page, and an `update` whose text lost a placeholder the
// shipped page holds is warned about on the card and in the answer — never refused.
const REMINDERS = "references/reminders.md";
const { readFile } = await import("node:fs/promises");
const path = await import("node:path");
const { defaultGuideDir } = await import("../src/gateway/guide.js");
const { retiredMentionsWarning } = await import("../src/mcp/tool-names.ts");
const { guidePlaceholdersIn, lostGuidePlaceholders, lostPlaceholderWarning } = await import("../src/gateway/guide-placeholders.ts");
const shippedReminders = () => readFile(path.join(defaultGuideDir(), REMINDERS), "utf8");

test("the tool text says the folder copy is generated and sends customized/out-of-date/broken questions and new page text to `get`", async () => {
  for (const place of places) {
    for (const authorId of [LISTING_ADMIN, LISTING_MEMBER]) {
      await withGatewayClient({ ...place.channel, authorId }, async (client) => {
        const { description } = ((await client.listTools()).tools as { name: string; description: string }[]).find((candidate) => candidate.name === "gateway_guide")!;
        const header = description.split("\nActions:")[0];
        assert.match(header, /copy in a conversation's folder is GENERATED \(overrides applied, placeholders such as \{\{PLATFORM\}\} replaced with that chat system's name\)/, `${place.platform} / ${authorId}`);
        assert.match(header, /shows neither which pages an admin saved nor whether one is out of date or broken/);
        assert.match(header, /answer whether the manual is customized, out of date or broken with `get`, never from the folder's files/);
        assert.match(description, /raw text, placeholders kept/);
        if (authorId === LISTING_ADMIN) assert.match(description, /built from the text `get` file:… returns \(keep its placeholders such as \{\{PLATFORM\}\}\), never from the folder's copy/);
      });
    }
  }
});

// A Claude Code run sees a gateway tool's description only after it chose to load the tool, and a
// run asked "is the manual customized / broken?" inspected the folder copy instead (live, on
// 4145a834). So the same pointer sits where such a run looks: the skill's description, which every
// harness lists on every turn (early, inside the ~540 characters a listing may keep), and the
// marker file a listing of the folder shows.
const { applyGatewayGuide, GUIDE_MARKER_NOTICE } = await import("../src/gateway/guide.js");
const { parseFrontmatter } = await import("../src/gateway/skills/frontmatter.js");
const GUIDE_STATE = /Whether this manual is customized, out of date or broken is answered by `gateway` → `gateway_guide` \(`get`\), never from these files: this folder's copy is generated\./;

async function materializedGuide(platform: string, prepare?: (dir: string) => Promise<void>) {
  const root = tempDir("cg-guide-state-");
  const cwd = path.join(root, "channel");
  const dir = path.join(cwd, ".claude", "skills", "gateway-usage");
  await mkdir(cwd, { recursive: true });
  if (prepare) await prepare(dir);
  await applyGatewayGuide(cwd, { platform });
  return { dir, read: (rel: string) => readFile(path.join(dir, rel), "utf8"), cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("the materialized manual's description sends customized/out-of-date/broken questions to gateway_guide get, early, on every chat system", async () => {
  for (const platform of ["slack", "msteams", "googlechat"]) {
    const guide = await materializedGuide(platform);
    try {
      const description = String((parseFrontmatter(await guide.read("SKILL.md")).data as { description?: unknown }).description || "");
      const match = GUIDE_STATE.exec(description);
      assert.ok(match, `${platform}: the description names gateway_guide get: ${description}`);
      assert.ok(match.index + match[0].length <= 540, `${platform}: the sentence ends within the first 540 characters (at ${match.index + match[0].length})`);
      assert.doesNotMatch(description, /<!--/, `${platform}: no marker leaks into the description`);
    } finally { await guide.cleanup(); }
  }
});

test("the marker file explains the folder and names gateway_guide; a folder with the older empty marker is still ours and gets the notice", async () => {
  assert.match(GUIDE_MARKER_NOTICE, /generated by ChannelGate on every run/);
  assert.match(GUIDE_MARKER_NOTICE, /Edits here are\s+overwritten on the next run/);
  assert.match(GUIDE_MARKER_NOTICE, /customized,\s+out of date or broken/);
  assert.match(GUIDE_MARKER_NOTICE, /`gateway` → `gateway_guide` \(`get`/);
  for (const platform of ["slack", "msteams", "googlechat"]) {
    const fresh = await materializedGuide(platform);
    try {
      assert.equal(await fresh.read(".gateway-usage-skill"), GUIDE_MARKER_NOTICE, `${platform}: a new folder's marker carries the notice`);
    } finally { await fresh.cleanup(); }
  }
  // A folder written before this change: empty marker, an outdated SKILL.md. The marker's presence
  // alone makes it ours, so the refresh rewrites the page and the marker.
  const older = await materializedGuide("slack", async (dir) => {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, ".gateway-usage-skill"), "");
    await writeFile(path.join(dir, "SKILL.md"), "---\nname: gateway-usage\ndescription: old\n---\nold\n");
  });
  try {
    assert.equal(await older.read(".gateway-usage-skill"), GUIDE_MARKER_NOTICE);
    assert.match(await older.read("SKILL.md"), GUIDE_STATE);
  } finally { await older.cleanup(); }
  // A same-named skill without the marker is not ours: left as it is, and no marker is added.
  const foreign = await materializedGuide("slack", async (dir) => {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), "---\nname: gateway-usage\ndescription: theirs\n---\ntheirs\n");
  });
  try {
    assert.match(await foreign.read("SKILL.md"), /theirs/);
    await assert.rejects(foreign.read(".gateway-usage-skill"), { code: "ENOENT" });
  } finally { await foreign.cleanup(); }
});

test("get with a file answers the raw page: placeholders kept, and the answer says to keep them", async () => {
  const shipped = await shippedReminders();
  assert.ok(shipped.includes("{{PLATFORM}}"), "the fixture page holds a placeholder");
  const r = await readGatewayGuide({ file: REMINDERS }) as { content: string; placeholders: string[] };
  assert.equal(r.content, shipped, "readGatewayGuide returns the page's bytes, nothing substituted");
  assert.deepEqual(r.placeholders, ["{{PLATFORM}}"]);
  for (const place of places) {
    await withGatewayClient({ ...place.channel, authorId: LISTING_MEMBER }, async (client) => {
      const read = bodyText(await client.callTool({ name: "gateway_guide", arguments: { action: "get", file: REMINDERS } }));
      assert.match(read, /^📄 references\/reminders\.md \(built-in default\):\nRaw page: each conversation's folder copy has `\{\{PLATFORM\}\}` filled in for its chat system; keep it in a new text of this page\.\n/, place.platform);
      assert.ok(read.endsWith(shipped), `${place.platform}: the page itself follows, unsubstituted`);
    });
  }
  assert.deepEqual(((await readGatewayGuide({ file: "references/approvals.md" })) as { placeholders: string[] }).placeholders, ["{{PLATFORM}}"]);
});

test("the placeholder helpers: what a page holds, what a new text lost, and the warning's words", () => {
  assert.deepEqual(guidePlaceholdersIn("a {{PLATFORM}} b {{PLATFORM_ID}} c {{CONTAINER_ACCESS}}"), ["{{PLATFORM}}", "{{PLATFORM_ID}}", "{{CONTAINER_ACCESS}}"]);
  assert.deepEqual(lostGuidePlaceholders("x {{PLATFORM}} {{PLATFORM_ID}}", "x {{PLATFORM_ID}}"), ["{{PLATFORM}}"], "{{PLATFORM_ID}} does not count as {{PLATFORM}}");
  assert.deepEqual(lostGuidePlaceholders("x {{PLATFORM}}", "x {{PLATFORM}} y"), []);
  assert.deepEqual(lostGuidePlaceholders(null, "anything"), [], "no shipped page: nothing lost");
  assert.equal(lostPlaceholderWarning([], REMINDERS), "");
  assert.equal(lostPlaceholderWarning(["{{PLATFORM}}"], REMINDERS),
    "⚠️ The new text of `references/reminders.md` has lost `{{PLATFORM}}`, which the shipped page uses: the gateway fills it in for each chat system, " +
    "so without it the saved page reads the same on every chat system. The page text from gateway_guide action `get` file:\"references/reminders.md\" keeps it.");
  assert.match(lostPlaceholderWarning(["{{PLATFORM}}", "{{PLATFORM_ID}}"], "SKILL.md"), /has lost `\{\{PLATFORM\}\}` and `\{\{PLATFORM_ID\}\}`.*fills them in.*without them.*keeps them\./);
});

test("an update that lost a shipped placeholder is warned about on the card and in the answer, saved all the same; one that keeps it is not", async () => {
  const shipped = await shippedReminders();
  // What a page built from a Slack folder's copy looks like: the placeholder filled in, a line
  // added — and an older tool name, whose own warning must stay as it was.
  const fromFolder = `${shipped.replaceAll("{{PLATFORM}}", "Slack")}\nAsk create_schedule for a one-time reminder.\n`;
  const fromGet = `${shipped}\nOne more general line.\n`;
  const approvals: any[] = [];
  try {
    await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (client, server) => {
      await client.callTool({ name: "gateway_guide", arguments: { action: "update", file: REMINDERS, content: fromFolder } });
      const lostCard = String(approvals.at(-1)?.toolInput?.details || "");
      assert.match(lostCard, /^Overwrite gateway-usage guide file references\/reminders\.md for EVERY channel\.\n⚠️ The new text of `references\/reminders\.md` has lost `\{\{PLATFORM\}\}`, which the shipped page uses: .*reads the same on every chat system\. The page text from gateway_guide action `get` file:"references\/reminders\.md" keeps it\.$/s);
      assert.equal(await overridden(REMINDERS), false, "nothing is written before the click");
      const applied = await server.invokeApproved("gateway_guide", approvals.at(-1).durableAction.args);
      assert.equal(applied.ok, true);
      assert.match(applied.text, /^✅ Updated the gateway-usage guide file `references\/reminders\.md`\./, "the save is not blocked");
      assert.ok(applied.text.includes(lostPlaceholderWarning(["{{PLATFORM}}"], REMINDERS)), "the answer carries the placeholder warning");
      assert.ok(applied.text.includes(retiredMentionsWarning(["create_schedule"], "This saved page")), "the retired-tool warning is unchanged beside it");
      assert.equal(((await readGatewayGuide({ file: REMINDERS })) as { content: string }).content, fromFolder, "saved as sent, nothing rewritten");

      await client.callTool({ name: "gateway_guide", arguments: { action: "update", file: REMINDERS, content: fromGet } });
      const keptCard = String(approvals.at(-1)?.toolInput?.details || "");
      assert.equal(keptCard, "Overwrite gateway-usage guide file references/reminders.md for EVERY channel.");
      const keptAnswer = await server.invokeApproved("gateway_guide", approvals.at(-1).durableAction.args);
      assert.equal(keptAnswer.ok, true);
      assert.doesNotMatch(keptAnswer.text, /has lost|refused since/);
    }, { handlers: { approval: (body: any) => { approvals.push(body); return { pending: true, approvalId: `guide-ph-${approvals.length}` }; } } });
    assert.equal(approvals.length, 2, "one card per update");
  } finally {
    await resetGatewayGuide({ file: REMINDERS });
  }
});
