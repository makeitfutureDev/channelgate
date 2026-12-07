// No function on a turn's run path grows past 120 lines.
//
// The orchestrator was one function of 800 lines before it was split into the typed entry
// (src/gateway/run.ts), the ordered pre-attempt stages (src/gateway/run-stages/), the attempt loop
// (src/gateway/run-attempts/) and the one attempt builder (src/gateway/attempt-context.ts). This
// test keeps it split: it parses those files with the TypeScript compiler and fails on any function
// (a declaration, an expression, an arrow or a method) longer than the limit, counted from the line
// its declaration starts on to the line it ends on. A function still over the limit is listed in
// OVER_LIMIT by name with its measured size; that list only shrinks: an entry that grew, or no
// longer exceeds the limit, fails until it is updated or removed.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";

const LIMIT = 120;
// "<file>: <function>" → its size in lines today. Nothing is over the limit.
const OVER_LIMIT: Record<string, number> = {};

const root = fileURLToPath(new URL("..", import.meta.url));
const tsFiles = (dir: string) => readdirSync(path.join(root, dir)).filter((name) => name.endsWith(".ts")).sort().map((name) => `${dir}/${name}`);
const FILES = ["src/gateway/run.ts", ...tsFiles("src/gateway/run-stages"), ...tsFiles("src/gateway/run-attempts"), "src/gateway/attempt-context.ts"];

/** A readable name for a function node: its own name, or the variable, property or call it sits in. */
function nameOf(node: ts.SignatureDeclaration, file: ts.SourceFile): string {
  if (node.name && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) || ts.isPrivateIdentifier(node.name))) return node.name.text;
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (ts.isPropertyAssignment(parent) && (ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name))) return parent.name.text;
  if (ts.isBinaryExpression(parent)) return parent.left.getText(file);
  return `<anonymous at line ${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}>`;
}

/** Every function of a file with its size in lines. */
function functionSizes(relative: string): { name: string; lines: number }[] {
  const source = readFileSync(path.join(root, relative), "utf8");
  const file = ts.createSourceFile(relative, source, ts.ScriptTarget.Latest, true);
  const out: { name: string; lines: number }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)
      || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node) || ts.isConstructorDeclaration(node)) {
      if (node.body) {
        const first = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
        const last = file.getLineAndCharacterOfPosition(node.getEnd()).line;
        out.push({ name: nameOf(node, file), lines: last - first + 1 });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

const measured = FILES.flatMap((relative) => functionSizes(relative).map(({ name, lines }) => ({ key: `${relative}: ${name}`, lines })));

test("the run path is the files this guard reads", () => {
  assert.ok(FILES.length > 20, "run.ts, the stages, the attempt loop and the attempt builder");
  for (const key of ["src/gateway/run.ts: runMessageImpl", "src/gateway/run.ts: runMessage", "src/gateway/run-attempts/takeover.ts: takeOver", "src/gateway/run-stages/session.ts: resolveThreadSession"]) {
    assert.ok(measured.some((entry) => entry.key === key), `${key} is measured`);
  }
});

test(`no function on the run path is longer than ${LIMIT} lines`, () => {
  const over = Object.fromEntries(measured.filter((entry) => entry.lines > LIMIT).map((entry) => [entry.key, entry.lines]));
  for (const [key, lines] of Object.entries(over)) {
    assert.ok(key in OVER_LIMIT, `${key} is ${lines} lines (limit ${LIMIT}): split it into named steps`);
    assert.ok(lines <= OVER_LIMIT[key], `${key} grew to ${lines} lines (recorded ${OVER_LIMIT[key]}): the list only shrinks`);
  }
  for (const [key, recorded] of Object.entries(OVER_LIMIT)) {
    assert.ok(key in over, `${key} is no longer over the limit: remove it from OVER_LIMIT`);
    assert.equal(over[key], recorded, `${key} shrank to ${over[key]} lines: record the new size`);
  }
});
