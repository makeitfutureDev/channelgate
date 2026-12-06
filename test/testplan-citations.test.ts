// Every test file TEST-PLAN.md cites exists. The plan cites a test as proof of a rule or as part of
// a command to run; a citation of a file that was renamed or removed proves nothing and breaks the
// command. Rename the citation with the file, or drop it with the file. Glob patterns such as
// `test/teams-*.test.js` name no single file and are not checked. TEST-PLAN-ARCHIVE.md is not
// checked: it holds what moved, verbatim.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const plan = readFileSync(path.join(repoRoot, "TEST-PLAN.md"), "utf8").split("\n");

// `test/<name>.test.js|ts|mjs|cjs`, not preceded by a path character (so `src/test/…` or
// `ui/test/…` are not read as the repository's test directory).
const CITATION = /(?<![\w./-])test\/[\w./-]+?\.test\.(?:[cm]?js|ts)\b/g;

test("every test file cited in TEST-PLAN.md exists", () => {
  const missing: string[] = [];
  let cited = 0;
  plan.forEach((line, i) => {
    for (const [file] of line.matchAll(CITATION)) {
      cited += 1;
      if (!existsSync(path.join(repoRoot, file))) missing.push(`TEST-PLAN.md:${i + 1} ${file}`);
    }
  });
  assert.ok(cited > 500, `the citation pattern still finds the plan's test citations (found ${cited})`);
  assert.deepEqual(missing, [], "cite the file's new name, or drop the citation of a removed file");
});
