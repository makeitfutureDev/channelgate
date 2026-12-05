// ensureTestEnv() keeps this machine's own Codex account out of every test process's model
// lists (test/helpers.js): `codex … debug models` fails, every other invocation reaches the
// `codex` it would have reached, and a test that puts its own `codex` on PATH afterwards is
// first again, discovery included.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

/** A `codex` that lists one model of its own for `debug models` and names itself for anything else. */
function fakeCodex(model: string): string {
  const bin = tempDir("cg-fake-codex-");
  const listing = JSON.stringify({ models: [{ slug: model, display_name: model, visibility: "list", supported_reasoning_levels: [{ effort: "low" }], default_reasoning_level: "low" }] });
  writeFileSync(path.join(bin, "codex"), `#!/bin/sh\ncase " $* " in *" debug models "*) printf '%s' '${listing}'; exit 0 ;; esac\necho "${model} $*"\n`);
  chmodSync(path.join(bin, "codex"), 0o755);
  return bin;
}
const prepend = (bin: string): void => { process.env.PATH = `${bin}${path.delimiter}${process.env.PATH || ""}`; };

// What a developer's machine looks like: a `codex` that answers discovery, on PATH before the test starts.
prepend(fakeCodex("gpt-machine-account"));
ensureTestEnv();
const { modelsForEngine, refreshEngineModels } = await import("../src/engines/registry.js");
const listed = (): string[] => (modelsForEngine("codex") as { value: string }[]).map((item) => item.value);
const refresh = refreshEngineModels as (engine: string, options?: { force?: boolean }) => Promise<unknown>;

test("in a test process Codex model discovery fails, so the registry keeps the lists it ships", async () => {
  const shipped = listed();
  assert.ok(shipped.length && !shipped.includes("gpt-machine-account"));
  const warn = console.warn;
  console.warn = () => {};
  try { await refresh("codex", { force: true }); } finally { console.warn = warn; }
  assert.deepEqual(listed(), shipped, "the machine's own account is not what a test lists");
});

test("every other invocation reaches the codex that was on PATH, with its arguments", () => {
  assert.equal(execFileSync("codex", ["exec", "--json", "two words"], { encoding: "utf8" }).trim(), "gpt-machine-account exec --json two words");
  // Discovery through the same PATH is what fails.
  assert.throws(() => execFileSync("codex", ["-c", "analytics.enabled=false", "debug", "models"], { stdio: "pipe" }));
});

test("a codex a test puts on PATH afterwards is first again, discovery included", async () => {
  prepend(fakeCodex("gpt-test-own"));
  assert.equal(execFileSync("codex", ["--version"], { encoding: "utf8" }).trim(), "gpt-test-own --version");
  await refresh("codex", { force: true });
  assert.deepEqual(listed(), ["gpt-test-own"]);
});
