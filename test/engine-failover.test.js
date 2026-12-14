// Bidirectional harness failover + the per-harness on/off switch.
//
// The bug this covers: a run whose PRIMARY engine was Codex died on "You've hit your usage limit …
// try again at Aug 20th" and nothing recovered it — the failover graph made Codex a terminal node,
// the Codex runner never classified a plan-limit rejection, and the orchestrator's replay check was
// hardcoded to Claude. Every turn in that channel then failed the same way for days.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const { classifyCodexFailure, codexTurnError } = await import("../src/engines/codex.js");
const { fallbackTargets } = await import("../src/engines/registry.js");
const { replaySafeFallbackKind, isUsageLimited } = await import("../src/gateway/run.js");
const {
  saveSettings, getEngine, getEngineFallback, isEngineEnabled, getEnabledEngines,
  getEngineEnabledMap, settingsForApi,
} = await import("../src/config/settings.js");
const { engineSwitchHint, engineIdAlternation, engineIdOfWord } = await import("../src/slack/message-pipeline.js");
const { anchoredEngineDirective } = await import("../src/gateway/engine-directive.ts");

const LIVE_LIMIT_MESSAGE =
  "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Aug 20th, 2026 6:35 AM.";

// ── Codex failure classification ───────────────────────────────────────────────

test("the live Codex plan-limit message classifies as a usage limit", () => {
  assert.equal(classifyCodexFailure({ message: LIVE_LIMIT_MESSAGE, providerType: "usage_limit_reached" }), "usage_limit");
  assert.equal(classifyCodexFailure({ message: "Rate limit exceeded, retry later", status: 429 }), "usage_limit");
  assert.equal(classifyCodexFailure({ message: "You have run out of credits" }), "usage_limit");
});

test("authentication failures are classified apart from limits; server and connection errors are transient; the rest stays unclassified", () => {
  assert.equal(classifyCodexFailure({ message: "Not logged in. Run `codex login` to continue." }), "authentication");
  assert.equal(classifyCodexFailure({ message: "unauthorized", status: 401 }), "authentication");
  assert.equal(classifyCodexFailure({ message: "The server had an error while processing your request" }), "transient");
  assert.equal(classifyCodexFailure({ message: "connection reset by peer" }), "transient");
  assert.equal(classifyCodexFailure({ message: "stub failure detail" }), "", "an unexplained failure is still nobody's to retry");
  assert.equal(classifyCodexFailure({ message: "Something in the request is malformed", status: 400 }), "", "a 400 means the request was wrong, not that the provider was away");
});

test("a model rejection still wins over the limit/auth patterns", () => {
  assert.equal(
    classifyCodexFailure({ message: "The 'gpt-5.6' model is not supported for this account.", providerType: "invalid_request_error", status: 400 }),
    "model_rejected",
    "a pre-flight model rejection must keep routing to the same-engine model retry, not a cross-engine replay",
  );
});

// The shape a ChatGPT-account Codex actually reports a refused model with: the whole HTTP response
// body arrives as the message of a turn.failed event, so the status and the error type are inside
// the document rather than on the event. Read from the outside only, it classifies as nothing at
// all — which is how a channel with a mistyped model dead-ended on raw JSON in the thread.
test("a rejection carried as the provider's raw JSON body classifies as a model rejection", () => {
  const body = '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'gpt-nope\' model is not supported when using Codex with a ChatGPT account."}}';
  const { message, details } = codexTurnError({ type: "turn.failed", error: { message: body } });
  assert.equal(message, "The 'gpt-nope' model is not supported when using Codex with a ChatGPT account.");
  assert.ok(!/[{}]/.test(message), "the thrown message is a sentence, never the document");
  assert.equal(details.providerError, true);
  assert.equal(details.providerStatus, 400);
  assert.equal(details.providerCode, "invalid_request_error");
  assert.equal(details.providerKind, "model_rejected");
});

test("codexTurnError attaches the classification to the thrown details", () => {
  const { message, details } = codexTurnError({
    type: "error",
    error: { type: "usage_limit_reached", message: LIVE_LIMIT_MESSAGE },
  });
  assert.equal(message, LIVE_LIMIT_MESSAGE);
  assert.equal(details.engine, "codex");
  assert.equal(details.providerError, true);
  assert.equal(details.providerKind, "usage_limit");
});

test("Codex's statusless native model_not_found refusal preserves its code and classification", () => {
  const message = "The 'gpt-qa-nonexistent' model is not supported when using Codex with a ChatGPT account.";
  const failure = codexTurnError({ type: "turn.failed", error: { message, codex_error_info: "model_not_found" } });
  assert.equal(failure.message, message);
  assert.equal(failure.details.providerStatus, null);
  assert.equal(failure.details.providerCode, "model_not_found");
  assert.equal(failure.details.providerKind, "model_rejected");
  const nativeOnly = codexTurnError({ type: "turn.failed", error: { message: "The requested model was not found.", codex_error_info: "model_not_found" } });
  assert.equal(nativeOnly.details.providerKind, "model_rejected", "the native code suffices without the ChatGPT-specific sentence");
  const structured = codexTurnError({ type: "turn.failed", error: { message: "The requested model was not found.", type: "invalid_request_error", codex_error_info: { unexpected: true } } });
  assert.equal(structured.details.providerCode, "invalid_request_error", "an unknown native shape cannot shadow the existing provider type");
  assert.equal(structured.details.providerKind, "model_rejected");
});

test("the exact statusless ChatGPT model refusal classifies even when exec omits its native code", () => {
  const message = "The 'gpt-qa-nonexistent' model is not supported when using Codex with a ChatGPT account.";
  assert.equal(codexTurnError({ type: "error", message }).details.providerKind, "model_rejected");
  assert.equal(classifyCodexFailure({ message, source: "stderr" }), "", "a log line alone cannot authorize model replay");
  assert.equal(classifyCodexFailure({ message: "The model is not supported by this tool." }), "");
  assert.equal(classifyCodexFailure({ message: "Malformed request", providerType: "model_not_found" }), "");
});

test("a plain-text turn.failed capacity error is a transient provider failure", () => {
  const message = "Selected model is at capacity. Please try a different model.";
  const failure = codexTurnError({ type: "turn.failed", error: message });
  assert.equal(failure.message, message);
  assert.equal(failure.details.engine, "codex");
  assert.equal(failure.details.providerError, true, "turn.failed is the terminal provider verdict even when error is a string");
  assert.equal(failure.details.providerKind, "transient");
});

// ── Failover graph + replay safety ─────────────────────────────────────────────

test("either harness is the other's failover target", () => {
  assert.deepEqual(fallbackTargets("claude"), ["codex"]);
  assert.deepEqual(fallbackTargets("codex"), ["claude"]);
  assert.deepEqual(fallbackTargets("qwen"), [], "a provider harness is not a failover source");
});

test("replay safety is judged against the engine that actually ran the turn", () => {
  const codexLimit = { details: { engine: "codex", providerError: true, providerKind: "usage_limit", replaySafe: true } };
  assert.equal(replaySafeFallbackKind(codexLimit, "codex"), "usage_limit");
  assert.equal(replaySafeFallbackKind(codexLimit, "claude"), "", "an error from another engine can never authorize this turn's replay");
  assert.equal(replaySafeFallbackKind(codexLimit, ""), "");
  assert.equal(
    replaySafeFallbackKind({ details: { engine: "codex", providerError: true, providerKind: "usage_limit", replaySafe: false } }, "codex"),
    "",
    "a turn that may have run a tool is never replayed",
  );
  assert.equal(
    replaySafeFallbackKind({ details: { engine: "codex", providerError: true, providerKind: "availability", replaySafe: true } }, "codex"),
    "",
    "availability/network failures stay ordinary errors",
  );
});

test("a zero-work Codex limit NOTICE (exit 0) is detected like Claude's", () => {
  assert.equal(isUsageLimited({ content: LIVE_LIMIT_MESSAGE, usage: { input_tokens: 0, output_tokens: 0 } }), true);
  assert.equal(
    isUsageLimited({ content: LIVE_LIMIT_MESSAGE, usage: { input_tokens: 120, output_tokens: 40 } }),
    false,
    "a real answer always does work — tokens are the guard against a false positive",
  );
});

// ── Per-harness enable/disable ─────────────────────────────────────────────────

test("engines are enabled by default and the map round-trips through settings", () => {
  saveSettings({ engineEnabled: undefined });
  assert.equal(isEngineEnabled("claude"), true);
  assert.equal(isEngineEnabled("codex"), true);
  assert.equal(isEngineEnabled("nope"), false, "an unknown id is never enabled");

  // …except an OPT-IN harness (Qwen), which needs a provider credential nobody has by default and
  // is therefore available only where an admin explicitly switched it on.
  assert.equal(isEngineEnabled("qwen"), false, "an opt-in harness is not enabled by a missing key");
  assert.equal(isEngineEnabled("qwen-eu"), false, "and so is every other provider harness in the table");

  saveSettings({ engineEnabled: { claude: true, codex: false } });
  assert.equal(isEngineEnabled("codex"), false);
  assert.deepEqual(getEnabledEngines(), ["claude"]);
  assert.deepEqual(getEngineEnabledMap(), { claude: true, codex: false, "codex-channel": false, "codex-eu": false, "claude-bedrock": false, qwen: false, "qwen-eu": false, agy: false });
  assert.equal(settingsForApi().engineEnabled.codex, false);
});

test("a stored map that disables every harness fails open instead of bricking the gateway", () => {
  saveSettings({ engineEnabled: { claude: false, codex: false } });
  assert.deepEqual(getEnabledEngines(), ["claude", "codex", "codex-channel"]);
});

test("the gateway default engine resolves past a disabled harness", () => {
  saveSettings({ engine: "codex", engineEnabled: { claude: true, codex: false } });
  assert.equal(getEngine(), "claude", "a disabled harness must not stay the default just because it is the stored value");
  saveSettings({ engineEnabled: { claude: true, codex: true } });
  assert.equal(getEngine(), "codex");
});

test("the failover toggle honors the pre-rename settings key", () => {
  saveSettings({ engineFallback: undefined, codexFallback: undefined });
  assert.equal(getEngineFallback(), true, "failover is on unless an admin turned it off");
  saveSettings({ codexFallback: false });
  assert.equal(getEngineFallback(), false, "an existing install's stored choice survives the rename");
  saveSettings({ engineFallback: true });
  assert.equal(getEngineFallback(), true, "the canonical key wins once written");
  const api = settingsForApi();
  assert.equal(api.engineFallback, true);
  assert.equal(api.codexFallback, true, "the legacy key keeps reporting the same value");
  assert.equal(api.engineFallbackMode, "auto", "the mode is reported beside the toggle");
});

// ── The user-facing dead end ───────────────────────────────────────────────────

// ── Naming a harness in a thread ───────────────────────────────────────────────

test("an engine id that is a prefix of another still selects the harness the user named", () => {
  // JavaScript alternation is FIRST-match, not longest-match. In registration order `qwen` would
  // win over `qwen-eu`, so "qwen-eu ship it" would run on the other provider's account — and leave
  // "eu" glued to the front of the prompt.
  const anchored = (text, ids) => anchoredEngineDirective(engineIdAlternation(ids)).exec(text);
  const ids = ["claude", "codex", "qwen", "qwen-eu", "codex-eu"];
  const eu = anchored("qwen-eu ship it", ids);
  assert.equal(eu[1], "qwen-eu");
  assert.equal(eu[2], "ship it", "the id is consumed whole — no fragment is left in the prompt");
  assert.equal(anchored("qwen ship it", ids)[1], "qwen", "the shorter id still matches on its own");
  assert.equal(anchored("claude: hi", ids)[1], "claude");
  assert.equal(anchored("please use qwen-eu", ids), null, "an anchored match still means the message STARTS with the id");

  // An id marked as spoken is also matched with spaces for its hyphen, and read back as the id.
  const spoken = (text) => anchoredEngineDirective(engineIdAlternation(ids, { spoken: (id) => id === "codex-eu" })).exec(text);
  const said = spoken("Codex  EU review the diff");
  assert.equal(engineIdOfWord(said[1]), "codex-eu");
  assert.equal(said[2], "review the diff");
  assert.equal(engineIdOfWord(spoken("codex-eu: hi")[1]), "codex-eu");
  assert.equal(engineIdOfWord(spoken("codex europe is large")[1]), "codex", "a longer word is not the license");
  assert.equal(engineIdOfWord(spoken("codex\neu rules")[1]), "codex", "a line break ends the harness word");
  assert.equal(engineIdOfWord(spoken("qwen eu ship it")[1]), "qwen", "only the ids marked as spoken");
  assert.equal(anchored("codex-eu-west review", ids), null, "a longer hyphenated id is not the license either");
  assert.equal(anchored("claude-sonnet-5-5 review", ids), null, "a model id is not the harness word");
});

test("an uncovered limit failure tells the user how to switch harness by hand", () => {
  const hint = engineSwitchHint({ details: { engine: "codex", providerError: true, providerKind: "usage_limit" } }, { engines: ["claude", "codex"] });
  assert.match(hint, /say `claude`/);
  assert.equal(
    engineSwitchHint({ details: { engine: "codex", providerError: true, providerKind: "availability" } }, { engines: ["claude", "codex"] }),
    "",
    "only limit/auth failures get the switch hint",
  );
  assert.equal(engineSwitchHint({ message: "boom" }), "", "an ordinary crash stays unadorned");
});

test("a pinned thread's failure explains that nothing was switched on purpose", () => {
  const hint = engineSwitchHint(
    { details: { engine: "codex", providerError: true, providerKind: "usage_limit", runtimePinned: true, pinnedModel: "gpt-5.6-sol" } },
    { engines: ["claude", "codex"] },
  );
  assert.match(hint, /pinned to Codex/);
  assert.match(hint, /gpt-5\.6-sol/, "the pinned model is part of what the user chose");
  assert.match(hint, /say `claude`/, "the manual move is still offered");
  assert.doesNotMatch(hint, /unavailable right now/, "this is a respected choice, not an outage");
});
