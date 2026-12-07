// src/gateway/turn-request.ts documents what `runMessage` accepts and what an attempt hands its
// harness. `runMessage` (src/gateway/run.ts) takes a TurnRequest, so the compiler already refuses
// a key the orchestrator reads that the interface does not declare; this test also fails when the
// interface declares a key the orchestrator never reads, and keeps an attempt's recorded context
// in step with its declared shape.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";

const read = (relative: string) => readFileSync(fileURLToPath(new URL(`../${relative}`, import.meta.url)), "utf8");
const runSource = read("src/gateway/run.ts");
const typesSource = read("src/gateway/turn-request.ts");

const program = ts.createSourceFile("run.ts", runSource, ts.ScriptTarget.Latest, true);

function functionNamed(name: string): ts.FunctionDeclaration {
  const found = program.statements.find((statement): statement is ts.FunctionDeclaration => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
  assert.ok(found, `run.ts declares ${name}()`);
  return found;
}

/** The keys `runMessageImpl` destructures from its one argument. */
function destructuredKeys(): string[] {
  const [param] = functionNamed("runMessageImpl").parameters;
  assert.ok(param && ts.isObjectBindingPattern(param.name), "runMessageImpl takes one destructured argument");
  return param.name.elements.map((element) => {
    assert.ok(!element.dotDotDotToken, "runMessageImpl takes no rest element: every accepted key is named");
    const key = element.propertyName ?? element.name;
    assert.ok(ts.isIdentifier(key), "runMessageImpl reads its argument by literal key only");
    return key.text;
  });
}

/** The keys `runMessage` reads off its argument before handing it on. */
function wrapperKeys(): string[] {
  const wrapper = functionNamed("runMessage");
  const [param] = wrapper.parameters;
  assert.ok(param && ts.isIdentifier(param.name), "runMessage takes one named argument");
  assert.equal(param.type?.getText(program), "TurnRequest", "runMessage(request: TurnRequest)");
  const name = param.name.text;
  const keys = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) {
      assert.fail("runMessage reads its argument by literal key only");
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) keys.add(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(wrapper.body as ts.Node);
  return [...keys];
}

function interfaceKeys(name: string): { key: string; optional: boolean; documented: boolean }[] {
  const file = ts.createSourceFile("turn-request.ts", typesSource, ts.ScriptTarget.Latest, true);
  const declaration = file.statements.find((statement): statement is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(statement) && statement.name.text === name);
  assert.ok(declaration, `turn-request.ts declares ${name}`);
  return declaration.members.map((member) => {
    assert.ok(ts.isPropertySignature(member) && ts.isIdentifier(member.name), `${name} declares plain keys only`);
    return {
      key: (member.name as ts.Identifier).text,
      optional: Boolean((member as ts.PropertySignature).questionToken),
      documented: (ts.getLeadingCommentRanges(typesSource, member.getFullStart()) || []).length > 0,
    };
  });
}

test("TurnRequest declares exactly the keys runMessage accepts", () => {
  const accepted = [...new Set([...destructuredKeys(), ...wrapperKeys()])].sort();
  const declared = interfaceKeys("TurnRequest");
  assert.deepEqual(declared.map((entry) => entry.key).sort(), accepted,
    "a turn option is one key in src/gateway/turn-request.ts and one in runMessage (src/gateway/run.ts)");
  assert.deepEqual(declared.filter((entry) => !entry.documented).map((entry) => entry.key), [], "every key says what it means");
});

test("TurnRequest requires exactly what a turn cannot start without", () => {
  // The identity of the turn and its origin gate. Everything else has a default in runMessageImpl
  // or is read with a fallback.
  assert.deepEqual(interfaceKeys("TurnRequest").filter((entry) => !entry.optional).map((entry) => entry.key).sort(),
    ["authorId", "channelId", "origin", "text", "threadKey"]);
});

test("RunAttemptContext declares exactly what an attempt hands its harness", () => {
  // The recorded contexts of test/run-attempt-context.test.ts are what the orchestrator really
  // passes; a key added to the builder without a declaration (or the reverse) shows here.
  const recorded = JSON.parse(read("test/fixtures/run-attempt-context.json")) as Record<string, { primary: Record<string, any>; fallback?: Record<string, any> }>;
  const context = interfaceKeys("RunAttemptContext").map((entry) => entry.key).sort();
  const runtime = interfaceKeys("RunAttemptRuntime");
  const own = runtime.map((entry) => entry.key).sort();
  assert.deepEqual(runtime.filter((entry) => entry.optional), [], "no optional key: a takeover carries every fact the turn's own attempt does");
  for (const [name, { primary, fallback }] of Object.entries(recorded)) {
    assert.deepEqual(Object.keys(primary).sort(), context, name);
    assert.deepEqual(Object.keys(primary.runtime).sort(), own, name);
    if (!fallback) continue;
    assert.deepEqual(Object.keys(fallback).sort(), context, name);
    assert.deepEqual(Object.keys(fallback.runtime).sort(), own, `${name}: a takeover leaves no key out`);
  }
});
