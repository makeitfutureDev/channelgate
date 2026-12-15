// The order of a turn's pre-attempt stages, and the product license admission inside it.
//
// The run orchestrator (src/gateway/run.ts) executes the stages of src/gateway/run-stages/ from one
// explicit, typed list (run-stages/order.ts). This test pins that list, and guards the one stage
// that must never be skipped, moved or duplicated: `admitProductLicense`, the only caller of
// `licenseAdmission()` (src/ee/).
//
// It fails when
//   - run.ts, run.js or a stage file other than product-license.ts mentions `licenseAdmission` in code;
//   - the admission stage is missing from the ordered list, or listed twice;
//   - its position changes relative to the origin gate, the channel budget check, the first stage
//     with a side effect, or the run slot;
//   - a context can reach a later stage, or leave the pipeline, without an admission this stage
//     issued, or an ordered list leaves the admission out or moves it (also compile errors: see
//     the `@ts-expect-error` lines).
// What each refusal returns is pinned separately by test/run-pre-attempt-refusals.test.ts.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { stripTypeScriptTypes } from "node:module";
import { ensureTestEnv } from "./helpers.js";
import { orchestratorSource } from "./run-source.ts";
import { HARNESS_IDS, literalComparisons } from "../scripts/static-guard-rails.mjs";

ensureTestEnv();
const root = fileURLToPath(new URL("..", import.meta.url));
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
// Code only: a comment may name the function it explains.
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ .*$/gm, "");

const { PRE_ATTEMPT_STAGES } = await import("../src/gateway/run-stages/order.ts");
const stages = await import("../src/gateway/run-stages/index.ts");
type AfterBudget = import("../src/gateway/run-stages/types.ts").AfterBudget;
type TurnStart = import("../src/gateway/run-stages/types.ts").TurnStart;
type PreAttemptStageList = import("../src/gateway/run-stages/types.ts").PreAttemptStageList;

const STAGE_DIR = "src/gateway/run-stages";
const stageFiles = readdirSync(path.join(root, STAGE_DIR)).filter((name) => name.endsWith(".ts")).sort();
const runSource = read("src/gateway/run.ts");
const names = PRE_ATTEMPT_STAGES.map((stage: { name: string }) => stage.name);

test("the stages run in exactly this order", async () => {
  assert.deepEqual(names, [
    "originGate",
    "resolvePrincipal",
    "resolveEffectiveSettings",
    "recheckSudoAuthority",
    "selectLicense",
    "refuseUnauthorizedSudo",
    "resolveCompactSession",
    "substituteDisabledHarness",
    "admitChannelHarness",
    "checkChannelBudget",
    "admitProductLicense",
    "resolveRuntimeTarget",
    "provisionChannelFolder",
    "resolveThreadSession",
    "resolveModel",
    "resolveClaudeCredential",
    "carryThreadHistory",
    "resolveRunEnvironment",
    "resolveIntegrations",
    "resolvePosture",
    "recordRunConfig",
    "prepareGrantArtifacts",
    "resolvePreambles",
  ], "a turn's checks moved: the order is safety-relevant, change it only on purpose and re-record the refusals");
  assert.ok(Object.isFrozen(PRE_ATTEMPT_STAGES), "the list cannot be changed at run time");
  for (const stage of PRE_ATTEMPT_STAGES) assert.equal(stage, (stages as Record<string, unknown>)[stage.name], `${stage.name} is the stage exported by ${STAGE_DIR}/`);
  assert.equal(stages.PRE_ATTEMPT_STAGES, PRE_ATTEMPT_STAGES, `${STAGE_DIR}/index.ts exports the list of order.ts`);
  const run = await import("../src/gateway/run.js") as Record<string, unknown>;
  assert.equal(run.PRE_ATTEMPT_STAGES, PRE_ATTEMPT_STAGES, "the orchestrator's door exports the same list");
});

test("a list that leaves the admission out, or moves it, does not type-check", () => {
  // Each position of the list takes the context after the position before it (run-stages/types.ts
  // `PreAttemptStageList`); only `admitProductLicense` turns an `AfterBudget` into a context with an
  // admission, which every later position requires. The `@ts-expect-error` lines fail
  // `npm run check:types` the day such a list compiles.
  const s = stages;
  const kept: PreAttemptStageList = [s.originGate, s.resolvePrincipal, s.resolveEffectiveSettings, s.recheckSudoAuthority, s.selectLicense, s.refuseUnauthorizedSudo, s.resolveCompactSession, s.substituteDisabledHarness, s.admitChannelHarness, s.checkChannelBudget, s.admitProductLicense, s.resolveRuntimeTarget, s.provisionChannelFolder, s.resolveThreadSession, s.resolveModel, s.resolveClaudeCredential, s.carryThreadHistory, s.resolveRunEnvironment, s.resolveIntegrations, s.resolvePosture, s.recordRunConfig, s.prepareGrantArtifacts, s.resolvePreambles];
  // @ts-expect-error the admission left out
  const omitted: PreAttemptStageList = [s.originGate, s.resolvePrincipal, s.resolveEffectiveSettings, s.recheckSudoAuthority, s.selectLicense, s.refuseUnauthorizedSudo, s.resolveCompactSession, s.substituteDisabledHarness, s.admitChannelHarness, s.checkChannelBudget, s.resolveRuntimeTarget, s.provisionChannelFolder, s.resolveThreadSession, s.resolveModel, s.resolveClaudeCredential, s.carryThreadHistory, s.resolveRunEnvironment, s.resolveIntegrations, s.resolvePosture, s.recordRunConfig, s.prepareGrantArtifacts, s.resolvePreambles];
  // @ts-expect-error the admission moved before the channel budget
  const early: PreAttemptStageList = [s.originGate, s.resolvePrincipal, s.resolveEffectiveSettings, s.recheckSudoAuthority, s.selectLicense, s.refuseUnauthorizedSudo, s.resolveCompactSession, s.substituteDisabledHarness, s.admitChannelHarness, s.admitProductLicense, s.checkChannelBudget, s.resolveRuntimeTarget, s.provisionChannelFolder, s.resolveThreadSession, s.resolveModel, s.resolveClaudeCredential, s.carryThreadHistory, s.resolveRunEnvironment, s.resolveIntegrations, s.resolvePosture, s.recordRunConfig, s.prepareGrantArtifacts, s.resolvePreambles];
  // @ts-expect-error the admission moved after the first stage with a side effect
  const late: PreAttemptStageList = [s.originGate, s.resolvePrincipal, s.resolveEffectiveSettings, s.recheckSudoAuthority, s.selectLicense, s.refuseUnauthorizedSudo, s.resolveCompactSession, s.substituteDisabledHarness, s.admitChannelHarness, s.checkChannelBudget, s.resolveRuntimeTarget, s.admitProductLicense, s.provisionChannelFolder, s.resolveThreadSession, s.resolveModel, s.resolveClaudeCredential, s.carryThreadHistory, s.resolveRunEnvironment, s.resolveIntegrations, s.resolvePosture, s.recordRunConfig, s.prepareGrantArtifacts, s.resolvePreambles];
  // @ts-expect-error another stage in the admission's place
  const replaced: PreAttemptStageList = [s.originGate, s.resolvePrincipal, s.resolveEffectiveSettings, s.recheckSudoAuthority, s.selectLicense, s.refuseUnauthorizedSudo, s.resolveCompactSession, s.substituteDisabledHarness, s.admitChannelHarness, s.checkChannelBudget, s.checkChannelBudget, s.resolveRuntimeTarget, s.provisionChannelFolder, s.resolveThreadSession, s.resolveModel, s.resolveClaudeCredential, s.carryThreadHistory, s.resolveRunEnvironment, s.resolveIntegrations, s.resolvePosture, s.recordRunConfig, s.prepareGrantArtifacts, s.resolvePreambles];
  assert.deepEqual(kept.map((stage) => stage.name), names, "the list order.ts declares, written out");
  assert.deepEqual([omitted.length, early.length, late.length, replaced.length], [22, 23, 23, 23]);
});

test("the product license admission is one stage, at its position", () => {
  assert.equal(names.filter((name) => name === "admitProductLicense").length, 1, "listed exactly once");
  const at = (name: string) => { const index = names.indexOf(name); assert.notEqual(index, -1, `${name} is in the list`); return index; };
  const admission = at("admitProductLicense");
  assert.ok(at("originGate") < admission, "after the origin gate");
  assert.equal(at("originGate"), 0, "the origin gate is the first thing a turn meets");
  for (const earlier of ["resolvePrincipal", "resolveEffectiveSettings", "recheckSudoAuthority", "refuseUnauthorizedSudo", "admitChannelHarness"]) {
    assert.ok(at(earlier) < admission, `after ${earlier}: the license is asked only about a turn that may run`);
  }
  assert.equal(at("checkChannelBudget"), admission - 1, "directly after the channel budget check");
  assert.equal(at("resolveRuntimeTarget"), admission + 1, "directly before the first stage that resolves or provisions anything");
  for (const later of ["provisionChannelFolder", "resolveThreadSession", "resolveClaudeCredential", "resolveRunEnvironment", "prepareGrantArtifacts"]) {
    assert.ok(at(later) > admission, `before ${later}: a refused turn has no side effect`);
  }
});

test("the stages run before the run slot is acquired, and nothing in the orchestrator runs before them", () => {
  const body = runSource.slice(runSource.indexOf("async function runMessageImpl("));
  assert.ok(body.length > 0);
  const calls = [...body.matchAll(/runPreAttemptStages\(/g)];
  assert.equal(calls.length, 1, "the stages are executed once");
  assert.match(body, /^async function runMessageImpl\(\{[^\n]*\}: TurnImplRequest\) \{\n(?:\s*\/\/[^\n]*\n)*\s*const prepared = await runPreAttemptStages\(PRE_ATTEMPT_STAGES, \{/, "the first statement of a turn is the ordered list");
  assert.match(body, /\n  if \("refused" in prepared\) return prepared\.refused;\n/, "a refusal ends the turn before anything else");
  // The run slot is taken in run-attempts/prepare.ts, which the turn calls once, after the stages.
  const turn = orchestratorSource();
  const stagesRun = turn.indexOf("const prepared = await runPreAttemptStages(PRE_ATTEMPT_STAGES, {");
  const slot = turn.indexOf("acquireRunSlotWithStatus(");
  assert.ok(stagesRun > 0 && slot > stagesRun, "the run slot is acquired after the stages: a refused turn never queues for one");
  assert.doesNotMatch(code(body), /acquireRunSlotWithStatus\(/, "the orchestrator takes no run slot of its own");
  const prepare = [...code(body).matchAll(/await prepareOwnAttempt\(turn\)/g)];
  assert.equal(prepare.length, 1, "the turn's own license is made ready once");
  assert.ok((prepare[0].index as number) > code(body).indexOf("runPreAttemptStages("), "after the stages");
});

test("the steps before the first spawn run in their fixed order", () => {
  // run-attempts/prepare.ts: the slot after the stages; the credential gate before anything is
  // warmed up; the lease before the runtime comes up; the liveness mark before anything the egress
  // proxy could swap; the channel's harness approval re-read before the capability is minted.
  const prepare = code(read("src/gateway/run-attempts/prepare.ts"));
  const own = prepare.slice(prepare.indexOf("export async function prepareOwnAttempt("), prepare.indexOf("async function walkPoolAfterCredentialGate("));
  const steps = [
    "state.releaseRunSlot = await acquireRunSlotWithStatus({ signal, onEvent, origin });",
    "if (signal?.aborted) throw",
    "await seams.assertRuntimeCanStart();",
    "seams.assertRuntimeCredentials(target, engine);",
    "if (credentialGateError && !poolEngines.length) throw credentialGateError;",
    "state.runtimeLease = target.runtime.acquireLease(",
    "shell.releaseEgressLive = (markLive as Untyped)({ channelId, ownerId: untrustedPrincipal || ctx.projectAudience ? \"\" : authorId, kind: \"turn\", id: threadKey, threadKey: settingsKey });",
    "await bringRuntimeUp(turn);",
    "if (state.runWarning) io.announceAnswerNote(state.runWarning);",
    "if (credentialGateError) return { answeredBy: await walkPoolAfterCredentialGate(turn, credentialGateError) };",
    "if (await authCooldownActive(engine))",
    "if (usageLimitActive(engine, entry.slug))",
    "assertChannelEngineApproved((await getChannelMeta(entry.slug)) ?? channelMeta, engine);",
    "const mcpDropNote = await mintOwnMcp();",
    "if (mcpDropNote) io.announceAnswerNote(mcpDropNote);",
    "state.ownMcp.configFile = await io.materializeMcpConfig(engine, state.ownMcp.configJson);",
    "return { mcpDropNote };",
  ];
  const at = steps.map((step) => own.indexOf(step));
  for (const [index, position] of at.entries()) assert.ok(position > 0, `prepareOwnAttempt still does: ${steps[index]}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, "prepareOwnAttempt's steps run in their fixed order");
});

test("the turn's shell opens before the run slot, mints after it, and sweeps in a fixed order", () => {
  // run-attempts/turn-shell.ts: openTurn acquires and mints nothing; closeTurn's steps are the
  // `finally` of runMessageImpl, each on its own, in this order. A reordered step leaks a lease,
  // a slot or a 0600 MCP file, or misses the license's refund of an unstarted turn.
  const body = runSource.slice(runSource.indexOf("async function runMessageImpl("));
  // The slot and the mint are run-attempts/prepare.ts's, called after the turn is opened.
  const turn = orchestratorSource();
  const opened = turn.indexOf("const turn = openTurn(ctx, {");
  const prepared = turn.indexOf("await prepareOwnAttempt(turn);");
  const slot = turn.indexOf("acquireRunSlotWithStatus(");
  const mint = turn.indexOf("await mintOwnMcp();");
  assert.ok(opened > 0 && opened < prepared, "the turn is opened before the run slot is acquired");
  assert.ok(prepared < slot, "prepare.ts follows runMessageImpl in the orchestrator's source");
  assert.ok(slot < mint, "the capability is minted after the run slot, never while queued");
  assert.match(body, /\} catch \(error\) \{\n(?:\s*\/\/[^\n]*\n)*\s*await holdFailureDuringShutdown\(error, signal\);\n(?:\s*\/\/[^\n]*\n)*\s*await failTurn\(turn, error\);\n\s*throw error;\n\s*\} finally \{\n(?:\s*\/\/[^\n]*\n)*\s*await closeTurn\(turn\);\n\s*\}\n\}\n/);
  const shell = code(read("src/gateway/run-attempts/turn-shell.ts"));
  const open = shell.slice(shell.indexOf("export function openTurn("));
  assert.match(open, /^export function openTurn\([^\n]*\{\n\s*requireProductLicenseAdmission\(ctx\);\n/, "no attempt is set up without the product license's admission");
  assert.doesNotMatch(shell, /\blicenseAdmission\b|ee\/limits/, "the shell only checks and settles the admission");
  const close = shell.slice(shell.indexOf("export async function closeTurn("));
  const steps = [
    "const tail = shell.flushAnswerStream();",
    "try { state.runtimeLease?.release(); }",
    "try { shell.unregisterSkillSwap?.(); }",
    "try { shell.releaseEgressLive?.(); }",
    "settleProductLicenseAdmission(ctx, { engineStarted: state.engineStarted });",
    "state.releaseRunSlot?.();",
    "for (const file of shell.mcpConfigFiles) {",
    "for (const jti of io.relayJtis) releaseRemoteMcps(jti);",
    "await grantArtifacts.cleanup().catch(() => {});",
  ];
  const at = steps.map((step) => close.indexOf(step));
  for (const [index, position] of at.entries()) assert.ok(position > 0, `closeTurn still does: ${steps[index]}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, "closeTurn's steps run in their fixed order");
  assert.ok(!/ConnectionNotice|noticeUnavailableConnections/.test(close), "closeTurn posts no notice about connections (owner decision 2026-12-09)");
});

test("only the admission stage calls licenseAdmission", () => {
  assert.doesNotMatch(code(runSource), /licenseAdmission|ee\/limits/, "run.ts does not call the product license itself");
  assert.doesNotMatch(code(read("src/gateway/run.js")), /licenseAdmission|ee\/limits/, "nor does run.js");
  for (const file of stageFiles.filter((name) => name !== "product-license.ts")) {
    assert.doesNotMatch(code(read(`${STAGE_DIR}/${file}`)), /licenseAdmission|ee\/limits/, `${file} must not call the product license`);
  }
  const own = code(read(`${STAGE_DIR}/product-license.ts`));
  assert.match(own, /import \{ licenseAdmission \} from "\.\.\/\.\.\/ee\/limits\.js";/);
  assert.equal([...own.matchAll(/\blicenseAdmission\b/g)].length, 2, "imported once, called at one place");
  const stage = own.slice(own.indexOf("export async function admitProductLicense("));
  assert.match(stage, /\blicenseAdmission\b/, "the one call is inside admitProductLicense");
  assert.match(stage, /\{ conversationId: channelId, threadKey: admissionThreadKey, origin \}/, "with the arguments it has always had");
});

const never = async () => { throw new Error("a later stage ran"); };
const start = {} as TurnStart;

test("a context without an admission cannot leave the pipeline or reach the next stage", async () => {
  // The admission stage left out of the list.
  await assert.rejects(stages.runPreAttemptStages([async () => ({ entry: { slug: "x" } })], start), /not admitted by the product license/);
  // A forged admission: only a record the stage issued counts.
  await assert.rejects(stages.runPreAttemptStages([async () => ({ productLicense: {} })], start), /not admitted by the product license/);
  let resolved = 0;
  const seams = { resolveRuntime: () => { resolved += 1; return {}; } };
  const unadmitted = { seams, entry: { slug: "x" }, meta: {}, channelMeta: {}, runGrants: { shared: {} } } as unknown as AfterBudget;
  // @ts-expect-error a context the product license has not admitted is not this stage's input
  await assert.rejects(stages.resolveRuntimeTarget(unadmitted), /not admitted by the product license/);
  // @ts-expect-error a forged admission is not one either
  await assert.rejects(stages.resolveRuntimeTarget({ ...unadmitted, productLicense: {}, licenseWarning: "" }), /not admitted by the product license/);
  assert.equal(resolved, 0, "no runtime was resolved for either");
});

test("a refusal ends the turn at its stage", async () => {
  const seen: string[] = [];
  const outcome = await stages.runPreAttemptStages([
    async () => { seen.push("first"); return { a: 1 }; },
    async (context: { a: number }) => { seen.push(`second saw ${context.a}`); return stages.refuse({ content: "no", licenseRefused: true }); },
    never,
  ], start);
  assert.deepEqual(outcome, { refused: { content: "no", licenseRefused: true } });
  assert.deepEqual(seen, ["first", "second saw 1"]);
  assert.equal(stages.isRefusal({ content: "no" }), false, "a result that merely looks refused adds facts, it does not end the turn");
});

test("a stage sees the facts of the stages before it, and a replaced fact wins", async () => {
  const seen: unknown[] = [];
  await assert.rejects(stages.runPreAttemptStages([
    async () => ({ engine: "one", kept: true }),
    async (context: Record<string, unknown>) => { seen.push({ ...context }); return { engine: "two" }; },
    async (context: Record<string, unknown>) => { seen.push({ ...context }); return {}; },
  ], start), /not admitted by the product license/);
  assert.deepEqual(seen, [{ engine: "one", kept: true }, { engine: "two", kept: true }]);
});

test("no stage file imports the orchestrator", () => {
  assert.ok(stageFiles.includes("escalation.ts") && stageFiles.includes("overrides.ts"), "the escalation rule and the run overrides are stage modules");
  for (const file of stageFiles) assert.doesNotMatch(code(read(`${STAGE_DIR}/${file}`)), /from "\.\.\/run\.(?:js|ts)"/, `${file} must not import gateway/run.js or run.ts`);
});

test("no attempt file, and not the run slots, imports the orchestrator", () => {
  const attemptDir = "src/gateway/run-attempts";
  const attemptFiles = readdirSync(path.join(root, attemptDir)).filter((name) => name.endsWith(".ts")).sort();
  assert.ok(attemptFiles.includes("classify.ts") && attemptFiles.includes("cooldowns.ts") && attemptFiles.includes("turn-events.ts"));
  for (const file of attemptFiles) assert.doesNotMatch(code(read(`${attemptDir}/${file}`)), /from "\.\.\/run\.(?:js|ts)"/, `${file} must not import gateway/run.js or run.ts`);
  assert.doesNotMatch(code(read("src/gateway/run-slots.ts")), /from "\.\/run\.(?:js|ts)"/, "run-slots.ts must not import gateway/run.js or run.ts");
});

test("the cooldowns and the run slots are one module state, whichever door imports them", async () => {
  // run.js re-exports the names of the modules the attempt loop imports directly: the same
  // functions, so a reset or a slot taken through either reaches the one Map and semaphore.
  const run = await import("../src/gateway/run.js") as Record<string, unknown>;
  const cooldowns = await import("../src/gateway/run-attempts/cooldowns.ts") as Record<string, unknown>;
  const slots = await import("../src/gateway/run-slots.ts") as Record<string, unknown>;
  const classify = await import("../src/gateway/run-attempts/classify.ts") as Record<string, unknown>;
  assert.equal(run.resetEngineCooldowns, cooldowns.resetEngineCooldowns);
  for (const name of ["INTERACTIVE_RUN_ORIGINS", "refreshRunSlots", "resetRunSlots", "runSlotStats", "acquireRunSlot"]) assert.equal(run[name], slots[name], name);
  for (const name of ["isSessionNotFound", "transientProviderFailure", "replaySafeFallbackKind", "isEmptyResult", "parseTimeoutMs"]) assert.equal(run[name], classify[name], name);
});

test("the stages import their helpers; the orchestrator hands over only its own seams", async () => {
  // The escalation rule, the run overrides, the thread-engine rule and the event scoping moved out
  // of run.js. run.js re-exports the same functions, so a test or caller importing them from the
  // orchestrator exercises exactly what the stages call.
  const run = await import("../src/gateway/run.js") as Record<string, unknown>;
  const escalation = await import("../src/gateway/run-stages/escalation.ts") as Record<string, unknown>;
  const overrides = await import("../src/gateway/run-stages/overrides.ts") as Record<string, unknown>;
  const session = await import("../src/gateway/run-stages/session.ts") as Record<string, unknown>;
  const events = await import("../src/gateway/run-attempts/turn-events.ts") as Record<string, unknown>;
  for (const name of ["ESCALATABLE_ORIGINS", "originMayEscalate", "mayEscalate", "adminUnattendedTier", "homeGuardRequired"]) assert.equal(run[name], escalation[name], name);
  assert.equal(run.applyRunOverrides, overrides.applyRunOverrides);
  assert.equal(run.decideThreadEngine, session.decideThreadEngine);
  for (const name of ["progressReportIsVisible", "createScopedRunEventHandler"]) assert.equal(run[name], events[name], name);
  for (const name of ["mayEscalate", "adminUnattendedTier", "homeGuardRequired", "applyRunOverrides", "decideThreadEngine"]) {
    assert.equal((stages as Record<string, unknown>)[name], run[name], `${name} is exported by ${STAGE_DIR}/index.ts`);
  }
  const seams = /const runSeams = \(signal: AbortSignal \| null\): RunSeams => \(\{([\s\S]*?)\}\);/.exec(code(runSource));
  assert.ok(seams, "run.ts still builds runSeams");
  const keys = seams[1].split(",").map((part) => /^\s*([A-Za-z]+)/.exec(part)?.[1]).filter(Boolean).sort();
  assert.deepEqual(keys, ["assertRuntimeCanStart", "claudeCredentialResolver", "resolveRuntime", "warmupNoticeMs"]);
  for (const file of stageFiles) {
    assert.doesNotMatch(code(read(`${STAGE_DIR}/${file}`)), /seams\.(?!assertRuntimeCanStart|resolveRuntime|claudeCredentialResolver|warmupNoticeMs)\w+/, `${file} calls a helper the orchestrator no longer hands over`);
  }
});

test("run.js is a door without logic, and the orchestrator compares no harness name", () => {
  // Callers keep importing gateway/run.js; the orchestrator is run.ts. Harness names are compared
  // only in src/engines/: the Claude credential resolver asks the registry (`isBuiltinClaude`).
  assert.equal(code(read("src/gateway/run.js")).trim(), 'export * from "./run.ts";');
  assert.deepEqual(literalComparisons(stripTypeScriptTypes(runSource), HARNESS_IDS), []);
  assert.match(code(runSource), /if \(!isBuiltinClaude\(forEngine\) \|\| !isolatedRuntime\) return null;/);
});
