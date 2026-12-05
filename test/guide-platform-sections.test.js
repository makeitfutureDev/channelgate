// The exact-URL rule must reach every Slack turn, not only a turn that opens a reference.
//
// QA ENV-READABLE-OUTPUT-CHANNEL (fire178, again fire186): Slack's streaming renderer displays a
// bare URL, or a link labelled with its own URL, shortened (`public.example.test/8175/…/example`).
// PR #476 told the model to also write the full URL in inline code, but only in
// references/writing-replies.md; a low-effort Claude turn never opened it and the reply showed the
// shortened link alone. The rule now sits in rule 1 of SKILL.md (the guide's entry point), in a
// Slack-only section: Microsoft Teams and Google Chat display a URL in full, so it is not their rule.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();

const SOURCE = readFileSync(new URL("../src/gateway/gateway-usage/SKILL.md", import.meta.url), "utf8");
const RULE = /exact text of a URL[\s\S]*inline code/;

async function materializedFile(platform, rel) {
  const root = tempDir("cg-guide-sections-");
  try {
    const { applyGatewayGuide } = await import("../src/gateway/guide.js");
    const cwd = path.join(root, "channel");
    await mkdir(cwd, { recursive: true });
    await applyGatewayGuide(cwd, { platform });
    return await readFile(path.join(cwd, ".claude", "skills", "gateway-usage", rel), "utf8");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const materialized = (platform) => materializedFile(platform, "SKILL.md");

test("a Slack channel's SKILL.md carries the exact-URL rule inside rule 1, with no markers left", async () => {
  const skill = await materialized("slack");
  const rule1 = skill.slice(skill.indexOf("1. **Keep it short"), skill.indexOf("2. **Tag people"));
  assert.match(rule1, RULE, "the exact-URL rule is in rule 1 of the eight every-turn rules");
  assert.match(rule1, /`https:\/\/[^`]+`/, "it shows the inline-code form");
  assert.match(rule1, /shortened/);
  assert.match(rule1, /descriptive label/);
  assert.doesNotMatch(skill, /<!--platform:|<!--endplatform-->/);
  // The Slack surface notes (read first, and injected for a linked-folder turn) carry it as well.
  assert.match(await materializedFile("slack", "references/platform.md"), /shortened[\s\S]*exact text[\s\S]*inline code/);
});

test("Teams and Google Chat channels do not get Slack's exact-URL rule", async () => {
  for (const platform of ["msteams", "googlechat"]) {
    const skill = await materialized(platform);
    assert.doesNotMatch(skill, RULE, `${platform} SKILL.md must not carry the Slack-only rule`);
    assert.doesNotMatch(skill, /<!--platform:|<!--endplatform-->/);
    assert.match(skill, /1\. \*\*Keep it short and write standard Markdown\.\*\*/);
  }
});

test("platform sections: blocks and line suffixes keep only the named platform's text", async () => {
  const { applyPlatformSections } = await import("../src/gateway/guide.js");
  const src = [
    "a",
    "<!--platform:slack-->",
    "slack block",
    "<!--endplatform-->",
    "  <!--platform:msteams-->",
    "teams block",
    "  <!--endplatform-->",
    "slack line <!--platform:slack-->",
    "chat line <!--platform:googlechat-->",
    "unknown <!--platform:hipchat-->",
    "z",
  ].join("\n");
  assert.equal(applyPlatformSections(src, "slack"), "a\nslack block\nslack line\nz");
  assert.equal(applyPlatformSections(src, "msteams"), "a\nteams block\nz");
  assert.equal(applyPlatformSections(src, "googlechat"), "a\nchat line\nz");
  // An unknown platform id keeps no section at all (fail closed, like an unknown if: condition).
  assert.equal(applyPlatformSections(src, "hipchat-x"), "a\nz");
});

test("the rule is live under the deployed guide renderer too: no if: condition hides it", async () => {
  // A daemon that predates platform sections passes the section markers through verbatim, so the
  // rule reaches Slack turns as soon as the guide file lands; an <!--if:…--> wrapper would hide it.
  const { applyGuideConditions } = await import("../src/gateway/guide.js");
  assert.match(applyGuideConditions(SOURCE), RULE);
  // SKILL.md has more than one Slack section; the rule's own is the one that carries it.
  const block = [...SOURCE.matchAll(/<!--platform:slack-->([\s\S]*?)<!--endplatform-->/g)].find((m) => RULE.test(m[1]));
  assert.ok(block, "the exact-URL rule sits in a Slack platform section of SKILL.md");
  assert.match(block[1], RULE);
  assert.doesNotMatch(block[1], /<!--if:/);
});

test("every shipped guide file uses only well-formed platform sections, and none survives materialization", async () => {
  const { isPlatformId, PLATFORM_IDS } = await import("../src/platforms/registry.js");
  const { applyGatewayGuide } = await import("../src/gateway/guide.js");
  const guideDir = fileURLToPath(new URL("../src/gateway/gateway-usage/", import.meta.url));
  const files = readdirSync(guideDir, { recursive: true }).filter((f) => String(f).endsWith(".md"));
  assert.ok(files.length > 10);
  for (const rel of files) {
    const text = readFileSync(path.join(guideDir, rel), "utf8");
    let open = false;
    for (const line of text.split("\n")) {
      // Any marker-like comment (spacing, capitals) must be in the exact form the renderer reads,
      // or its text would ship to every platform inside an invisible comment.
      for (const m of line.matchAll(/<!--\s*(end)?(platform|if)\b[^>]*-->/gi)) {
        assert.match(m[0], /^<!--(platform:[a-z0-9-]+|endplatform|if:[a-z0-9-]+|endif)-->$/, `${rel}: malformed guide marker "${m[0]}"`);
      }
      for (const m of line.matchAll(/<!--platform:([^>]*?)-->/g)) assert.ok(isPlatformId(m[1]), `${rel}: unknown platform id "${m[1]}"`);
      if (/^<!--platform:[a-z0-9-]+-->$/.test(line.trim())) { assert.equal(open, false, `${rel}: nested platform block`); open = true; }
      else if (line.trim() === "<!--endplatform-->") { assert.equal(open, true, `${rel}: stray endplatform`); open = false; }
      else if (/<!--platform:/.test(line)) assert.match(line, / <!--platform:[a-z0-9-]+-->$/, `${rel}: a platform suffix must end the line`);
    }
    assert.equal(open, false, `${rel}: unclosed platform block`);
  }
  for (const platform of PLATFORM_IDS) {
    const root = tempDir("cg-guide-lint-");
    try {
      const cwd = path.join(root, "channel");
      await mkdir(cwd, { recursive: true });
      await applyGatewayGuide(cwd, { platform });
      const skillDir = path.join(cwd, ".claude", "skills", "gateway-usage");
      for (const rel of readdirSync(skillDir, { recursive: true }).filter((f) => String(f).endsWith(".md"))) {
        const text = readFileSync(path.join(skillDir, rel), "utf8");
        assert.doesNotMatch(text, /<!--(platform:|endplatform-->|if:|endif-->)/, `${platform} ${rel} keeps a guide marker`);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
