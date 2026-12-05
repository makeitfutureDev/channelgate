// src/gateway/turn-request.ts documents what `runMessage` accepts and what an attempt hands its
// harness. run.js is unchecked JavaScript, so nothing but this test keeps the two in step: it
// reads run.js and fails when the orchestrator accepts a key the interface does not declare, or
// the interface declares one the orchestrator never reads.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import * as acorn from "acorn";
import ts from "typescript";

const read = (relative: string) => readFileSync(fileURLToPath(new URL(`../${relative}`, import.meta.url)), "utf8");
const runSource = read("src/gateway/run.js");
const typesSource = read("src/gateway/turn-request.ts");

type Node = { type: string; [field: string]: any };
const program = acorn.parse(runSource, { ecmaVersion: "latest", sourceType: "module" }) as unknown as Node;

function walk(node: unknown, visit: (node: Node) => void) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const item of node) walk(item, visit); return; }
  const current = node as Node;
  if (typeof current.type === "string") visit(current);
  for (const key of Object.keys(current)) if (key !== "type") walk(current[key], visit);
}

function functionNamed(name: string): Node {
  let found: Node | null = null;
  walk(program, (node) => { if (node.type === "FunctionDeclaration" && node.id?.name === name) found = node; });
  assert.ok(found, `run.js declares ${name}()`);
  return found as Node;
}

/** The keys `runMessageImpl` destructures from its one argument. */
function destructuredKeys(): string[] {
  const [param] = functionNamed("runMessageImpl").params;
  assert.equal(param?.type, "ObjectPattern", "runMessageImpl takes one destructured argument");
  return param.properties.map((property: Node) => {
    assert.equal(property.type, "Property", "runMessageImpl takes no rest element: every accepted key is named");
    assert.equal(property.computed, false);
    return property.key.name as string;
  });
}

/** The keys `runMessage` reads off its argument before handing it on. */
function wrapperKeys(): string[] {
  const wrapper = functionNamed("runMessage");
  assert.equal(wrapper.params[0]?.name, "args");
  const keys = new Set<string>();
  walk(wrapper.body, (node) => {
    if (node.type !== "MemberExpression" || node.object?.type !== "Identifier" || node.object.name !== "args") return;
    assert.equal(node.computed, false, "runMessage reads its argument by literal key only");
    keys.add(node.property.name);
  });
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
    "a turn option is one key in src/gateway/turn-request.ts and one in runMessage (src/gateway/run.js)");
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
