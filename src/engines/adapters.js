import { readFileSync } from "node:fs";
import { CODEX_INTERACTIVE_RESUME } from "./codex-resume.ts";
import path from "node:path";
import { resolveClaudeMcpConfig } from "./claude-mcp.js";
import { runClaude, buildClaudeEnv, buildPersistentArgs, canUseClaudeWarmPool } from "./claude.js";
import { runCodex } from "./codex.js";
import { discoverQwenModels, qwenCredentialState, qwenProviderEnv, isQwenTextModel, resolveQwenProvider, QWEN_PROVIDERS } from "./qwen.js";
import { runPooled, retirePooled, abortPooled } from "./session-pool.js";
import { compileNetworkPolicy } from "./network-policy.js";
import { listEngineMcps, codexMcpPolicyFor } from "../gateway/mcp-discovery.js";
import { commandHealth, validateEngineAdapter } from "./contract.js";
import { runtimeTargetOr } from "./runtime-target.js";
import { readCodexAuthState } from "./codex-auth.js";
import { codexEngineHome } from "../config/paths.js";
import { hostClaudeStateDir, hostCodexStateDir } from "./host-state.js";
import { discoverAgyModels, discoverCodexModels } from "./model-discovery.js";
import { requirePluginRuntime } from "../gateway/plugin-runtime.js";
import { makeChannelCodexAdapter } from "./codex-channel.js";
import { makeCodexEuAdapter } from "./codex-eu.js";
import { makeBedrockAdapter } from "./bedrock.js";
import { buildLicenseAdapters } from "./license-adapters.js";
import { claudeUtilityTurn, codexUtilityTurn } from "./utility-turn.ts";
import { runAgy } from "./agy.ts";
import { AGY_EFFORTS, agyModelFamilies, agyModelSlug, agySlugsOf } from "./agy-models.ts";
import { resolveAgyMcpConfig } from "./agy-mcp.ts";

// Which Claude login the gateway is using (src/gateway/claude-login.js). Imported LAZILY: that
// module reads a setting, src/config/settings.js imports the engine registry, and the registry
// imports this file — a static import would close that cycle and leave `BUILTIN_ENGINE_ADAPTERS` in
// its temporal dead zone. Same pattern the platform adapters use for their own settings reads.
async function claudeLogin() {
  const { resolveClaudeLogin } = await import("../gateway/claude-login.js");
  return resolveClaudeLogin();
}

// ── Where a harness keeps a SESSION's own transcript (the `sessionState` fact) ─────────────────
// A session id is only half the story: resuming a thread also needs the engine's own files, and
// those live in the engine's state dir, which is a different directory when the run happens inside
// a container. Each adapter therefore declares three things and nothing more:
//   hostDir()          the state dir on the daemon's filesystem
//   containerDirKey    the key on `target.container` that names the SAME directory in an image
//                      (set by src/runtimes/container/image-paths.js — read off the target rather
//                      than imported, because src/engines/ does not depend on src/runtimes/)
//   files({cwd, sessionId})  the paths, RELATIVE to that dir, this session's history occupies
// A `rel` may carry `*` inside a segment; the carry expands it on whichever side owns the files.
// src/gateway/session-carry.js is the only consumer.

// Claude keys a project's transcripts by its working directory with every non-alphanumeric
// character replaced by a dash — the same rule Claude Code itself applies, verified against a live
// ~/.claude/projects. Derived from the RUN's cwd, so clean mode (which runs in the bare clean
// workspace) keys the directory it actually ran in.
function claudeProjectKey(cwd) {
  return String(cwd || "").replace(/[^a-zA-Z0-9]/g, "-");
}

// Full network capability, shared by the two container-run engines. Each adapter passes ITS OWN
// declared modes into the compiler, so supports.networkModes is the single source of truth.
const FULL_NETWORK_MODES = Object.freeze(["off", "on"]);

// Category-only, like claude-mcp.js REJECTION: this text is posted into the channel.
const CODEX_MCP_UNSAFE_REASON = "has no complete credential-free launch definition in the host Codex configuration";

const baseCompile = (engine, request = {}, supportedModes = ["off"]) => {
  const network = compileNetworkPolicy({ engine, allowNetwork: Boolean(request.allowNetwork), supportedModes });
  return { supported: network.supported, reason: network.reason || "", network, writable: Boolean(request.writable), bypass: Boolean(request.dangerouslySkip) };
};

const claude = validateEngineAdapter({
  pluginCapabilities: { manifest: "claude", components: ["skills", "commands", "agents", "hooks", "mcpServers"] },
  resolveOptionalMcpConfig: resolveClaudeMcpConfig,
  subscriptionUsage: { provider: "claude" },
  id: "claude", label: "Claude", cli: "claude", goalMode: "condition", defaultModelKey: "defaultClaudeModel", defaultEffortKey: "defaultClaudeEffort", mcpMetaKey: "allowedMcps",
  instructionFile: "CLAUDE.md", skillsDir: ".claude/skills", mcpTransport: "file", contextWindow: 200_000,
  // Read/Glob/Grep are allowed in every mode (gateway/folders.js SAFE_BUILTIN_TOOLS).
  nativeFileRead: true,
  efforts: ["low", "medium", "high", "xhigh"], models: [
    { label: "Opus 5.6", value: "claude-opus-5-6", description: "Current Opus model for coding and knowledge work." },
    { label: "Opus 5.5", value: "claude-opus-5-5", description: "Previous Opus model." },
    { label: "Fable 5.2", value: "claude-fable-5-2", description: "Current Fable model for demanding long-running work." },
    { label: "Sonnet 5.6", value: "claude-sonnet-5-6", description: "Current Sonnet model for everyday work." },
    { label: "Sonnet 5.5", value: "claude-sonnet-5-5", description: "Previous Sonnet model." },
    { label: "Haiku 5.5", value: "claude-haiku-5-5", description: "Current Haiku model for fast, low-cost work." },
  ], mintsOwnSessionId: false,
  // `claude -r` (and `-r --fork-session`) replays the session's first system prompt, recorded in
  // its transcript, and ignores the --append-system-prompt-file it is handed (Claude Code 2.1.3xx,
  // checked 2026-12-12). A warm process holds its launch prompt the same way. Its licenses (sign-in,
  // provider, Bedrock) run the same CLI and inherit this by spreading.
  resumeKeepsInstructions: true,
  // Provider-failure kinds (stream.js claudeProviderError) the orchestrator may replay IN PLACE on
  // this engine: the provider did not answer the request. Never the limit/credential kinds (their
  // own failover) and never the catch-all "provider" (a rejected request fails the same way twice).
  transientKinds: Object.freeze(["availability", "connection"]),
  supports: { nativeFork: true, warmPool: true, interruptSteer: true, permissionPrompt: true, compact: true, realCost: true, usageLimitFallback: true, userSkillOverlay: true, settingsFile: true, networkModes: FULL_NETWORK_MODES },
  modelBelongs: (m) => /^(?:best|fable|haiku|opusplan|opus|sonnet|(?:opus|sonnet)\[1m\])$|^claude-/.test(m),
  resumeCommand: (id) => `claude --resume ${id}`,
  sessionState: Object.freeze({
    channelHistory: true,
    // A direct `/sudo` turn uses the daemon account's native Claude config/state directory.
    hostDir: () => hostClaudeStateDir(),
    containerDirKey: "claudeConfigDir",
    files: ({ cwd, sessionId }) => {
      const key = claudeProjectKey(cwd);
      return [
        { rel: `projects/${key}/${sessionId}.jsonl`, kind: "file" },
        // Subagent transcripts for the same session, when the turn used any. Optional by nature —
        // a session that never spawned one has no such directory, and a missing source carries 0.
        { rel: `projects/${key}/${sessionId}`, kind: "dir" },
      ];
    },
  }),
  compileConfinement: (request) => baseCompile("claude", request, FULL_NETWORK_MODES),
  // The restricted utility turn (utility-turn.ts; today the memory reviewer): on ONE fixed model,
  // the operator's `memoryReviewModel` or this small default — never a thread's or a channel's.
  utilityTurn: claudeUtilityTurn({ engine: "claude", modelKey: "memoryReviewModel", model: "haiku" }),
  async run(ctx) {
    const r = ctx.runtime;
    requirePluginRuntime(r.pluginRuntime, this.id);
    // WHERE this turn runs (src/runtimes/): the channel's container, resolved once per turn by
    // run.js and put on the context.
    const target = runtimeTargetOr(ctx.target, ctx.cwd);
    // The gateway relays the ACCESS token of whichever login it resolved (src/gateway/claude-login.js
    // — the operator's own ~/.claude first), because a container has no login of its own.
    const claudeOauthToken = ctx.claudeOauthToken ?? r.claudeOauthToken ?? "";
    const idleMs = canUseClaudeWarmPool(r) ? r.keepAliveMs : 0;
    if (idleMs > 0) {
      const args = buildPersistentArgs({ sessionId: ctx.session.id, isNewSession: ctx.session.fresh, mcpConfig: r.mcpConfigFile, strictMcp: r.strictMcp, dangerouslySkip: r.dangerouslySkip, settingsFile: r.settingsFile, model: r.model, effort: r.effort, permissionPromptTool: r.permissionPromptTool, pluginDirs: r.claudePluginDirs, instructionFile: r.instructionFile, clean: r.clean === true });
      const isolationFingerprint = JSON.stringify({
        settingsFile: r.settingsFile,
        // The channel's environment secrets, as a DIGEST (gateway/run.js). A warm process holds
        // the environment it was started with, so a rotated secret must retire it — otherwise the
        // pool keeps answering with the credential the operator just replaced.
        channelEnv: r.channelEnvFingerprint || "",
        // Same reason, no digest needed: this one is not a secret, and a pooled process that
        // kept an older namespace would drive another channel's browser daemon.
        browserNamespace: r.browserNamespace || "",
        // WHERE the process runs is fingerprinted by the pool itself (session-pool.js), from the
        // backend's own create-time digest.
        instructionFile: r.instructionFile,
        pluginDirs: r.claudePluginDirs || [],
        // A clean run starts the CLI with its skills switched off; never answer one from a
        // process started with them, or the reverse.
        clean: r.clean === true,
        // The relayed login, as its SOURCE + the expiry of the token this turn was handed (never
        // the token text — see gateway/claude-token-relay.claudeTokenFingerprint). A warm process
        // holds the environment it launched with and an env token has no refresh half, so a
        // refreshed token must retire it or the pool keeps presenting one that is about to die.
        claudeToken: r.claudeTokenFingerprint || "",
      });
      // The warm process never learns the model it was started with; a provider failure it reports
      // still needs `requestedModel` for the same-engine model retry (see gateway/run.js).
      return runPooled({ key: r.poolKey, cwd: ctx.cwd, args, env: buildClaudeEnv({ home: r.claudeHome, configDir: r.claudeConfigDir, extraEnv: r.channelEnv, browserNamespace: r.browserNamespace, target, oauthToken: claudeOauthToken }), idleMs, target, mcpConfigJson: r.mcpConfigFingerprint || r.mcpConfigJson, dangerouslySkip: r.dangerouslySkip, fingerprintExtra: `${r.model}|${r.effort}|${r.permissionPromptTool}|${isolationFingerprint}`, text: ctx.prompt, turnTimeoutMs: r.timeoutMs, maxSilenceMs: r.maxSilenceMs, signal: r.signal, onDelta: r.onDelta, onEvent: r.onEvent }).catch((error) => {
        if (error?.details?.providerError === true && error.details.requestedModel === undefined) error.details.requestedModel = r.model;
        throw error;
      });
    }
    await retirePooled(r.poolKey);
    if (r.signal?.aborted) throw Object.assign(new Error("Run aborted while queued"), { name: "AbortError" });
    return runClaude({ cwd: ctx.cwd, prompt: ctx.prompt, sessionId: ctx.session.id, isNewSession: ctx.session.fresh, forkSourceSessionId: r.forkSourceSessionId, mcpConfig: r.mcpConfigFile, strictMcp: r.strictMcp, dangerouslySkip: r.dangerouslySkip, settingsFile: r.settingsFile, model: r.model, effort: r.effort, timeoutMs: r.timeoutMs, maxSilenceMs: r.maxSilenceMs, signal: r.signal, onDelta: r.onDelta, onEvent: r.onEvent, onSessionResolved: r.onSessionResolved, permissionPromptTool: r.permissionPromptTool, pluginDirs: r.claudePluginDirs, instructionFile: r.instructionFile, home: r.claudeHome, configDir: r.claudeConfigDir, extraEnv: r.channelEnv, browserNamespace: r.browserNamespace, target, claudeOauthToken, sideQuestion: r.sideQuestion === true, reviewOnly: r.reviewOnly === true, clean: r.clean === true });
  },
  interrupt: ({ poolKey }) => abortPooled(poolKey),
  discoverMcps: () => listEngineMcps("claude"),
  // Same optional hook Codex declares: "is this harness's credential usable right now, and is it
  // the SAME one that failed?". `authenticated` is true whenever the gateway resolved SOME usable
  // login (the operator's own, a gateway sign-in, a setup-token or the daemon's API key); the
  // fingerprint is opaque and the orchestrator only ever compares it.
  async updateSmoke(args) {
    const { resolveContainerClaudeToken } = await import("../gateway/claude-token-relay.js");
    const relay = await resolveContainerClaudeToken({ minFreshMs: 0, refresh: async () => {
      throw new Error("Claude login expired; refresh the operator login before updating");
    } });
    if (!relay.token && relay.source !== "api-key") throw new Error(relay.error || "Claude login is unavailable");
    return runClaude({ ...args, claudeOauthToken: relay.token });
  },
  async credentialState() {
    const login = await claudeLogin();
    return {
      known: true,
      authenticated: login.kind !== "none",
      method: login.kind,
      detail: login.detail,
      source: login.file,
      fingerprint: login.fingerprint,
    };
  },
  // `claude --version` answers "is the CLI installed", which stays true with no login at all — so
  // the login is probed too and reported beside it. It never flips `ready`: boot logs and the admin
  // rail say WHICH login is in use and when it dies, instead of leaving that to be inferred from
  // turns that quietly fail over.
  async health(options) {
    const base = await commandHealth("claude", options);
    let auth = { known: false, authenticated: false, method: "", detail: "" };
    try {
      const [{ describeClaudeLogin, claudeLoginExpiryWarning }, login] = await Promise.all([
        import("../gateway/claude-login.js"),
        claudeLogin(),
      ]);
      const described = describeClaudeLogin(login);
      const expiring = claudeLoginExpiryWarning(login);
      auth = {
        known: true,
        authenticated: login.kind !== "none",
        method: login.kind,
        detail: expiring || described.detail,
        login: described,
        ...(expiring ? { expiring } : {}),
      };
    } catch (error) {
      auth = { known: false, authenticated: false, method: "", detail: String(error?.message || error) };
    }
    return { ...base, auth };
  },
});

// One adapter per Anthropic-compatible PROVIDER (src/engines/qwen.js holds the table, and explains
// why each is an engine rather than a per-channel env override): QwenCloud's Token Plan, Model
// Studio's EU region, and whatever the table gains next. All of them are driven through the SAME
// `claude` binary, so the factory below is the only place their shared guarantees are written.
// Everything the CLI owns — stream protocol, tool loop, permission prompt, MCP file transport,
// CLAUDE.md, `.claude/skills`, cold resume — is therefore literally Claude's. Everything the
// PROVIDER owns is different and is declared here rather than inherited:
//   • `optIn` — never enabled implicitly. A gateway that pulls this release must not suddenly
//     offer a harness nobody configured (and whose every turn would fail for want of a key). This
//     is also why a provider ADDED to the table appears in no picker until an admin switches it on.
//   • no fallback edge (see FALLBACK_GRAPH) — a Qwen usage limit must not silently spend the
//     operator's Anthropic quota, and Claude's must not silently spend their QwenCloud one.
//   • `realCost: false` + the cost the CLI reports is DROPPED. Claude Code prices every turn with
//     Anthropic's own table: a trivial qwen3.8-flash turn came back as $0.0286 with
//     `costBasis: "unknown"`. Recording that would put fiction in the usage ledger.
//   • `warmPool: false` — a warm process holds the environment it launched with, and the pool key
//     (slug::threadKey) carries no engine, so a rotated provider key or a mid-thread harness
//     switch would be served by a process still holding the old credential. Cold runs only, which
//     is how Codex has always run.
const makeQwenAdapter = (entry) => validateEngineAdapter({
  pluginCapabilities: { manifest: "claude", components: ["skills", "commands", "agents", "hooks", "mcpServers"] },
  resolveOptionalMcpConfig: resolveClaudeMcpConfig,
  id: entry.id, label: entry.label, cli: "claude", defaultModelKey: entry.defaultModelKey, defaultEffortKey: entry.defaultEffortKey,
  // The shared model-ID vocabulary these harnesses draw from (Qwen/GLM/DeepSeek/Kimi/MiniMax).
  // Declared so the admin UI can recognise a provider harness's model without a hard-coded engine
  // id — a provider added to the table would otherwise have its saved model silently dropped from
  // the pickers by a client-side check that had never heard of it.
  modelFamily: "qwen",
  // The conversation's one list of selected catalog connections, like every harness; this one
  // also shares Claude's CLI, file transport and catalog entries, so it serves the same ones.
  mcpMetaKey: "allowedMcps",
  instructionFile: "CLAUDE.md", skillsDir: ".claude/skills", mcpTransport: "file", contextWindow: 200_000,
  // Claude Code's own CLI, with its Read/Glob/Grep.
  nativeFileRead: true,
  efforts: ["low", "medium", "high", "xhigh"],
  models: entry.models,
  // Shipped list until the account's own is read; `discoverModels` below replaces it with the live
  // one, so a model QwenCloud adds tomorrow is selectable without a release.
  modelCatalogSource: "fallback",
  mintsOwnSessionId: false,
  // Claude Code's own CLI: a resume replays the session's first system prompt (see claude above).
  resumeKeepsInstructions: true,
  optIn: true,
  // The key and endpoint this provider is configured with; removing the license deletes both.
  ownCredential: Object.freeze({ kind: "api-key", settingsKeys: Object.freeze([entry.settings.apiKey, entry.settings.baseUrl]) }),
  transientKinds: Object.freeze(["availability", "connection"]),
  supports: { warmPool: false, interruptSteer: false, permissionPrompt: true, compact: true, realCost: false, usageLimitFallback: false, userSkillOverlay: true, settingsFile: true, networkModes: FULL_NETWORK_MODES },
  modelBelongs: (m) => isQwenTextModel(m),
  resumeCommand: (id) => `claude --resume ${id}`,
  // Identical to Claude's: the same binary, writing the same transcripts, keyed by the same
  // project-directory rule into the same config dir.
  sessionState: Object.freeze({
    channelHistory: true,
    hostDir: () => hostClaudeStateDir(),
    containerDirKey: "claudeConfigDir",
    files: ({ cwd, sessionId }) => {
      const key = claudeProjectKey(cwd);
      return [
        { rel: `projects/${key}/${sessionId}.jsonl`, kind: "file" },
        { rel: `projects/${key}/${sessionId}`, kind: "dir" },
      ];
    },
  }),
  compileConfinement: (request) => baseCompile(entry.id, request, FULL_NETWORK_MODES),
  async run(ctx) {
    const r = ctx.runtime;
    requirePluginRuntime(r.pluginRuntime, this.id);
    const target = runtimeTargetOr(ctx.target, ctx.cwd);
    const provider = await resolveQwenProvider(entry.id);
    // Fail closed and name the remedy. Never fall through to the ambient Anthropic credential:
    // that would answer a Qwen-pinned thread with Claude, on the operator's Anthropic quota.
    if (!provider.configured) {
      throw Object.assign(new Error(`The ${entry.harnessLabel} harness is selected, but ${provider.error}.`), {
        details: { runtimeCredential: true, runtime: target.backend, engine: this.id },
      });
    }
    const result = await runClaude({
      cwd: ctx.cwd, prompt: ctx.prompt, sessionId: ctx.session.id, isNewSession: ctx.session.fresh,
      mcpConfig: r.mcpConfigFile, strictMcp: r.strictMcp, dangerouslySkip: r.dangerouslySkip,
      settingsFile: r.settingsFile, model: r.model || entry.models[0].value, effort: r.effort, timeoutMs: r.timeoutMs,
      maxSilenceMs: r.maxSilenceMs, signal: r.signal, onDelta: r.onDelta, onEvent: r.onEvent,
      permissionPromptTool: r.permissionPromptTool, pluginDirs: r.claudePluginDirs, clean: r.clean === true,
      instructionFile: r.instructionFile, extraEnv: r.channelEnv, browserNamespace: r.browserNamespace,
      target, engineId: this.id,
      // No Anthropic login of any kind reaches this child — buildClaudeEnv strips the family.
      claudeOauthToken: "", providerEnv: qwenProviderEnv(provider), reviewOnly: r.reviewOnly || r.sideQuestion,
    });
    // The CLI's `total_cost_usd` is Anthropic pricing applied to QwenCloud tokens. Tokens are real
    // and are kept; the dollar figure is not this provider's and is dropped at the boundary rather
    // than filtered later, so nothing downstream can mistake it for a reported cost.
    return { ...result, costUSD: null };
  },
  interrupt: () => false,
  // The same catalog Claude sees: identical CLI, identical MCP transport.
  discoverMcps: () => listEngineMcps("claude"),
  discoverModels: () => discoverQwenModels({ providerId: entry.id }),
  credentialState: () => qwenCredentialState(entry.id),
  async selectionReadiness(options) {
    const provider = await resolveQwenProvider(entry.id, options);
    return { ready: provider.configured, reason: provider.error };
  },
  // `claude --version` answers "is the CLI installed" — true even with no QwenCloud key at all —
  // so the configured provider is reported beside it. Like the other adapters it never flips
  // `ready`: the run path fails closed with the remedy, and the admin rail says "not configured"
  // instead of leaving that to be inferred from turns that die.
  async health(options) {
    const base = await commandHealth("claude", options);
    const auth = await qwenCredentialState(entry.id).catch((error) => ({
      known: false, authenticated: false, method: "", detail: String(error?.message || error), source: "",
    }));
    return { ...base, auth: { known: auth.known, authenticated: auth.authenticated, method: auth.method, detail: auth.detail } };
  },
});

const codex = validateEngineAdapter({
  pluginCapabilities: { sourceManifest: "codex", manifest: "", components: ["skills", "mcpServers"] },
  // Same contract as Claude's resolver: { servers, rejected, unavailable }. A selected server the
  // runtime can only launch with host credentials is dropped with a reason, never fatal — see
  // claude-mcp.js. `unavailable` names the connections of the one list this harness will not open
  // (mcp-discovery.js codexMcpPolicyFor).
  async resolveOptionalMcpConfig(allowed, { channelId = "" } = {}) {
    const servers = {};
    const rejected = [];
    if (!Array.isArray(allowed) || !allowed.length) return { servers, rejected, unavailable: [] };
    const policy = codexMcpPolicyFor(await listEngineMcps("codex", { channelId }), allowed);
    for (const server of policy.servers) {
      if (!server.enabled) continue;
      if (!server.definition) {
        rejected.push({ name: server.name, reason: CODEX_MCP_UNSAFE_REASON });
        continue;
      }
      servers[server.name] = server.definition.transport === "http"
        ? { type: "http", url: server.definition.url }
        : { command: server.definition.command, args: server.definition.args || [] };
    }
    return { servers, rejected, unavailable: policy.unavailable };
  },
  subscriptionUsage: { provider: "codex" },
  id: "codex", label: "Codex", cli: "codex", goalMode: "tool", defaultModelKey: "defaultCodexModel", defaultEffortKey: "defaultCodexEffort",
  // The conversation's ONE list of selected catalog connections, the same key every harness reads
  // (config/connection-list.ts). What this harness cannot serve of it is reported by the resolver
  // above, not kept in a second list.
  mcpMetaKey: "allowedMcps",
  // Codex reports no dollar cost, so the ledger prices it from this configured rate (Settings →
  // Audit). Declared here so no other engine inherits OpenAI's rates by falling through.
  costRateKey: "codexRatePer1MTokens",
  instructionFile: "AGENTS.md", skillsDir: ".agents/skills", mcpTransport: "argv", contextWindow: 272_000,
  // Read mode runs `--sandbox read-only` with approval_policy "never": the sandbox refuses writes,
  // not reads, so listing, reading and searching (ls, cat, rg) run there without a card, in the
  // additional folders too. Its variants and licenses inherit this by spreading.
  nativeFileRead: true,
  // ... and those commands ARE its file tools: it has no reader beside the shell, so a Read-only
  // attempt is told to read with read-only commands (contract.js `readsFilesWithShell`).
  readsFilesWithShell: true,
  efforts: ["none", "low", "medium", "high", "xhigh", "max", "ultra"], models: [
    // GPT-6.3 Astra (2026-12-11): OpenAI's model page lists low through max reasoning; live CLI
    // discovery replaces this fallback list when the signed-in account reports its own, minus the
    // models the gateway retired (retired-models.ts: 2026-12-19, the previous-generation Astra and
    // Sol models, GPT-5.6 and GPT-5.5).
    {
      label: "GPT-6.3 Astra", value: "gpt-6.3-astra",
      description: "GPT-6.3 astra model.", efforts: ["low", "medium", "high", "xhigh", "max"],
    },
    {
      label: "GPT-6.2 Sol", value: "gpt-6.2-sol",
      description: "GPT-6.2 sol model.", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    },
    ...["codex", "gpt-6.1-terra", "gpt-6-luna"].map((value) => ({ label: value === "codex" ? "Codex" : value.toUpperCase().replace("GPT-", "GPT-"), value, description: `${value} model.` })),
  ], mintsOwnSessionId: true,
  // `codex exec` is a new process per message and reads AGENTS.md again on each, a resume included
  // (live QA 2026-12-12: a switch changed mid-thread was answered with its new value). Its variants
  // and licenses inherit this by spreading.
  resumeKeepsInstructions: false,
  // The runner's own "the provider did not answer" kind (classifyCodexFailure), replayable in place.
  transientKinds: Object.freeze(["transient"]),
  // A capacity refusal after tools ran continues in the same session (contract.js). Its variants
  // and sign-in licenses inherit this by spreading; provider licenses turn it off.
  capacityContinuation: true,
  // A selected connection is stored as an entry of the app-server inventory (mcp-discovery.js),
  // not as a pattern. Its variants and every license it backs (sign-in and provider) inherit this.
  mcpSelection: "inventory",
  supports: { nativeFork: true, warmPool: false, interruptSteer: false, permissionPrompt: false, compact: false, realCost: false, usageLimitFallback: true, userSkillOverlay: true, networkModes: FULL_NETWORK_MODES },
  modelBelongs: (m) => /^(?:gpt-|o[0-9]|codex)/.test(m),
  // The INTERACTIVE resume: a person pastes this in a terminal. `codex exec resume <id>` is the
  // non-interactive form the gateway's own turns use (codex-args.ts); without a prompt it only
  // prints "No prompt provided" and exits.
  resumeCommand: (id) => `${CODEX_INTERACTIVE_RESUME} ${id}`,
  sessionState: Object.freeze({
    channelHistory: true,
    // A direct `/sudo` turn uses the daemon account's native CODEX_HOME.
    hostDir: () => hostCodexStateDir(),
    containerDirKey: "codexHome",
    // A rollout is `sessions/YYYY/MM/DD/rollout-<timestamp>-<id>.jsonl`. The timestamp cannot be
    // recomputed, so the location is a PATTERN — and the date directories must survive the copy,
    // because that tree is how `codex exec resume <id>` finds the file.
    files: ({ sessionId }) => [{ rel: `sessions/*/*/*/*-${sessionId}.jsonl`, kind: "file" }],
    // A forked thread (`exec fork`) is a PAGINATED rollout: its `session_meta` names the source
    // rollout it continues and the file holds only the child's own turns, so `exec resume` walks
    // that chain and refuses ("invalid paginated history lineage … missing source rollout") when a
    // link is absent. The first line of the rollout is enough to name the next link; a legacy
    // (non-paginated) rollout carries its whole history and needs nothing.
    parentSession: (firstLine) => {
      let record;
      try {
        record = JSON.parse(String(firstLine || ""));
      } catch {
        return "";
      }
      const payload = record?.type === "session_meta" ? record.payload : null;
      if (!payload || payload.history_mode !== "paginated") return "";
      const parent = String(payload.history_base?.thread_id || payload.forked_from_id || "").trim();
      return parent && parent !== String(payload.id || "") ? parent : "";
    },
  }),
  compileConfinement: (request) => baseCompile("codex", request, FULL_NETWORK_MODES),
  // The restricted utility turn (utility-turn.ts; today the memory reviewer): on ONE fixed model,
  // the operator's `memoryReviewCodexModel` or this small default — the cheapest model of the
  // list above. The model id is declared here and nowhere else.
  utilityTurn: codexUtilityTurn({ engine: "codex", modelKey: "memoryReviewCodexModel", model: "gpt-6-luna", adapter: () => codex }),
  async run(ctx) {
    const r = ctx.runtime;
    requirePluginRuntime(r.pluginRuntime, this.id);
    const target = runtimeTargetOr(ctx.target, ctx.cwd);
    const catalog = await listEngineMcps("codex", { channelId: target?.meta?.engine === "codex-channel" ? target.meta.channelId : "" }).catch(() => []);
    const codexMcpPolicy = codexMcpPolicyFor(catalog, r.allowedMcps || []);
    codexMcpPolicy.servers.push(...(r.pluginMcpServers || []));
    codexMcpPolicy.servers.push(...(r.managedMcpServers || []));
    // Mirrors the drop resolveOptionalMcpConfig already recorded for the payload: a selected server
    // with no credential-safe definition is disabled for this launch instead of failing the turn.
    // Plugin-provided servers arrive with their definition already proven by run-engine-mcp.js.
    for (const server of codexMcpPolicy.servers) {
      if (server.enabled && !server.definition) server.enabled = false;
    }
    // `utilityRunner` is the test seam of a restricted utility turn (utility-turn.ts); an ordinary
    // turn's runtime never carries one. `runId` and `ephemeral` likewise come only from such a
    // turn, whose caller holds a lease under the same id; blank lets the runner mint its own, as it
    // always has, and an ordinary turn keeps its rollout.
    return (r.utilityRunner || runCodex)({ runId: r.runId || "", ephemeral: r.ephemeral === true || r.sideQuestion === true, cwd: ctx.cwd, prompt: ctx.prompt, extraEnv: r.channelEnv, browserNamespace: r.browserNamespace, sessionId: ctx.session.id, isNewSession: ctx.session.fresh, forkSourceSessionId: r.forkSourceSessionId, dangerouslySkip: r.dangerouslySkip, writable: r.writable, networkMode: ctx.policy.network.mode, clean: r.clean, autoApprove: r.autoApprove, composioUserEndpoint: r.composioUserEndpoint, composioEndpoint: r.composioEndpoint, composioUserToken: r.composioUserToken, composioToken: r.composioToken, makeToolboxUrl: r.makeToolboxUrl, makeToolboxKey: r.makeToolboxKey, customMcps: r.customMcps, codexMcpPolicy, gatewayCapability: r.gatewayCapability, gatewayFsRoot: r.gatewayFsRoot, gatewayWorkspaceRoot: r.gatewayWorkspaceRoot, progressReport: r.progressReport, model: r.model, effort: r.effort, codexStateDir: r.codexStateDir, personalSkills: r.personalSkillCatalog, pluginSkills: requirePluginRuntime(r.pluginRuntime, this.id).skills, attachments: r.attachments, target, artifactDir: ctx.artifactDir ?? target.artifactDir ?? null, signal: r.signal, timeoutMs: r.timeoutMs, maxSilenceMs: r.maxSilenceMs, onDelta: r.onDelta, onEvent: r.onEvent, onSessionResolved: r.onSessionResolved, provider: r.codexProvider || null });
  },
  interrupt: () => false,
  discoverMcps: ({ channelId = "" } = {}) => listEngineMcps("codex", { channelId }),
  // Run against the daemon's own Codex environment: container channels share that operator login,
  // and `CODEX_HOME` (when explicitly configured) remains authoritative.
  discoverModels: () => discoverCodexModels(),
  // Optional per-engine fact: "is this harness's credential usable right now, and is it the SAME
  // one that failed?" The orchestrator only ever compares the opaque fingerprint, so an engine
  // that cannot answer simply doesn't declare this hook.
  updateSmoke: (args) => runCodex({ ...args, clean: true, writable: false, networkMode: "off", artifactDir: args.target.artifactDir }),
  credentialState: () => readCodexAuthState({ codexHome: codexEngineHome() }),
  // `codex --version` answers "is the CLI installed", which stays true for a logged-OUT host — so
  // the credential is probed too. It never flips `ready` (an unauthenticated CLI is still present,
  // and the run path fails over on its own); it is reported so boot logs and the admin rail can
  // say "signed out" instead of leaving the operator to infer it from stalled turns.
  async health(options) {
    const base = await commandHealth("codex", options);
    const auth = await readCodexAuthState({ codexHome: codexEngineHome() }).catch((error) => ({
      known: false, authenticated: false, method: "", detail: String(error?.message || error), source: "",
    }));
    return { ...base, auth: { known: auth.known, authenticated: auth.authenticated, method: auth.method, detail: auth.detail } };
  },
});

// The Antigravity CLI version the image pins (containers/versions.json binaries.agy.version), read
// from the file the image build reads, never from a process. "" when it cannot be read.
function pinnedAgyVersion() {
  try {
    const versions = JSON.parse(readFileSync(new URL("../../containers/versions.json", import.meta.url), "utf8"));
    return String(versions?.binaries?.agy?.version || "");
  } catch {
    return "";
  }
}

// What the image's `cg.agy.version` label says about the pin, from labels a caller already read
// (a health check never inspects the image itself): true or false when they were handed in, null
// when nothing said.
function agyImageFacts(options = {}) {
  const pinned = pinnedAgyVersion();
  const labels = options?.imageLabels && typeof options.imageLabels === "object" ? options.imageLabels : null;
  const built = labels ? String(labels["cg.agy.version"] || "") : "";
  const matches = labels ? Boolean(pinned) && built === pinned : null;
  const detail = matches === null
    ? "the built image was not inspected by this check; `npm run build:image` brings it to the pin"
    : matches ? `the built image carries Antigravity ${built}`
      : `the built image carries Antigravity ${built || "(none)"}, not the pinned ${pinned || "(unknown)"}; run \`npm run build:image\``;
  return { pinned, label: "cg.agy.version", built, matches, detail };
}

// Antigravity (Google's `agy` CLI, a Beta harness), registered as a LICENSE-ONLY TEMPLATE
// (contract.js `licenseOnly`): its id stays a registered harness so a directive, the run API and an
// approved-harness entry can name it, but this adapter holds no credential and never runs — every
// Antigravity turn runs on a license an administrator added (license-state.js agy kinds), which
// spreads these facts. Until one exists it is offered nowhere (registry isOfferedHarness), enabled
// nowhere (settings isEngineEnabled) and refused as the gateway default.
//   • Runs only in the channel container (`hostRuntime: false`): the CLI ships in the image only.
//   • Its MCP servers reach it through a private per-run HOME (`home-file`, gateway/agy-run-home.ts).
//   • Its models carry the effort in the slug (agy-models.ts): the pickers list families and
//     efforts, the runner passes the joined slug.
//   • Every tool call goes through its PreToolUse hook to the daemon's approval policy
//     (gateway/agy-tool-policy.ts): Claude's posture, Claude's cards and remember scopes
//     (`supports.permissionPrompt`). The CLI's own bypass flag is never passed.
//   • No warm pool, steer, native fork or /compact; tokens only, never a cost.
//   • No cross-harness failover edge (registry FALLBACK_GRAPH): a failed default ends the turn
//     with Antigravity's own error and the manual-switch hint (run-attempts/failover.ts).
const AGY_FAMILIES = agyModelFamilies();
const agy = validateEngineAdapter({
  pluginCapabilities: { sourceManifest: "codex", manifest: "", components: ["skills", "mcpServers"] },
  resolveOptionalMcpConfig: resolveAgyMcpConfig,
  id: "agy", label: "Antigravity", cli: "agy", goalMode: "objective", defaultModelKey: "defaultAgyModel", defaultEffortKey: "defaultAgyEffort",
  // The conversation's one list of selected catalog connections, stored as Claude stores it.
  mcpMetaKey: "allowedMcps", mcpSelection: "pattern",
  instructionFile: "AGENTS.md", skillsDir: ".agents/skills", mcpTransport: "home-file", contextWindow: 1_000_000,
  // The CLI lists, reads and searches with tools of its own in every mode.
  nativeFileRead: true,
  efforts: [...AGY_EFFORTS],
  models: AGY_FAMILIES,
  mintsOwnSessionId: true,
  optIn: true,
  licenseOnly: true,
  // The runner's own "the provider did not answer" kind (agy-stream.ts classifyAgyFailure).
  transientKinds: Object.freeze(["transient"]),
  supports: { nativeFork: false, warmPool: false, interruptSteer: false, permissionPrompt: true, compact: false, realCost: false, usageLimitFallback: false, userSkillOverlay: true, settingsFile: false, hostRuntime: false, networkModes: FULL_NETWORK_MODES },
  modelBelongs: (m) => /^gemini-/.test(m),
  resumeCommand: (id) => `agy --conversation ${id}`,
  // The network fact only: the tool posture is not compiled into a flag (the CLI has no bypass).
  compileConfinement: (request) => baseCompile("agy", request, FULL_NETWORK_MODES),
  async run(ctx) {
    const r = ctx.runtime || {};
    const target = runtimeTargetOr(ctx.target, ctx.cwd);
    // Lazy for the reason claudeLogin() is: the registry imports this file.
    const { licenseTemplateRefusal, hostRuntimeRefusal } = await import("./registry.js");
    const refused = (message) => Object.assign(new Error(message), {
      details: { engine: this.id, runtime: target?.backend || "", replaySafe: true, toolUseCount: 0 },
    });
    // The template has no credential: it fails before anything is spawned, naming the remedy.
    if (!this.license) throw Object.assign(refused(licenseTemplateRefusal(this.id)), { code: "engine_license_only" });
    // The run-stage refuses a host turn first (run-stages/runtime.ts); this is the runner's own
    // guard, for a caller that reached the adapter another way.
    if (this.supports.hostRuntime === false && target?.backend === "host") throw refused(hostRuntimeRefusal(this.id));
    const helper = target?.runtime?.helperCommand?.(target, "agy-launcher");
    if (!helper || !r.runHome) throw refused("Antigravity was not started: this run has no private home to start it in.");
    // The approval hook (gateway/agy-tool-policy.ts): armed before the spawn, since agy reads its
    // hooks once at start; a run that cannot be armed is refused, never started without it.
    const artifactDir = ctx.artifactDir ?? target.artifactDir ?? null;
    const hookHelper = target?.runtime?.helperCommand?.(target, "agy-pretool-hook");
    let hook;
    try {
      if (!hookHelper) throw new Error("the image has no approval hook helper");
      if (!r.gatewayCapability) throw new Error("this run has no gateway capability");
      const { armAgyApprovalHook } = await import("../gateway/agy-tool-policy.ts");
      hook = await armAgyApprovalHook({
        runCapability: r.gatewayCapability, secret: process.env.CG_APPROVAL_SECRET || "", artifactDir, runHome: r.runHome, cwd: ctx.cwd, target,
        helper: hookHelper, bypass: r.dangerouslySkip === true, clean: r.clean === true, autoApprove: r.autoApprove === true,
        // The memory reviewer's utility turn (utility-turn.ts agyUtilityTurn): the reviewer row set.
        reviewer: r.reviewer === true, readOnly: r.reviewOnly === true || r.sideQuestion === true,
      });
    } catch (error) {
      throw refused(`Antigravity was not started: its approval hook could not be armed (${error?.message || error}).`);
    }
    const onToolStep = (step) => {
      hook.onToolStep(step);
      r.onToolStep?.(step);
    };
    try {
      // `utilityRunner` is the test seam of a restricted utility turn (utility-turn.ts); an ordinary
      // turn never sets it.
      return await (r.utilityRunner || runAgy)({
      cwd: ctx.cwd, prompt: ctx.prompt, engine: this.id, runId: r.runId || "",
      sessionId: ctx.session?.id, isNewSession: ctx.session?.fresh,
      model: agyModelSlug(r.model || "", r.effort || "", agySlugsOf(this.models)),
      settings: r.agySettings || null,
      launcher: [helper.command, ...(helper.args || []), r.runHome, "--"],
      extraEnv: r.channelEnv, identityEnv: r.agyIdentityEnv || null, browserNamespace: r.browserNamespace,
        target, artifactDir,
        timeoutMs: r.timeoutMs, maxSilenceMs: r.maxSilenceMs, signal: r.signal,
        onDelta: r.onDelta, onEvent: r.onEvent, onSessionResolved: r.onSessionResolved, onToolStep,
      });
    } finally {
      hook.release();
    }
  },
  interrupt: () => false,
  discoverMcps: () => listEngineMcps("claude"),
  // The pinned CLI's catalog, from agy-models.ts: never a process.
  discoverModels: () => discoverAgyModels(),
  // Never starts a process: the CLI exists only inside the image. It reports the version the image
  // pins and, when the caller read the built image's labels, whether `cg.agy.version` matches (no
  // caller hands them in yet: the image's whole-content digest check flags a stale image
  // separately). The template says it is one (`licenseOnly`), so a health reader never shows the id
  // that runs nothing as a usable engine; /api/health also reports it switched off.
  async health(options = {}) {
    const image = agyImageFacts(options);
    const template = this?.license ? {} : { licenseOnly: true };
    return image.pinned
      ? { ready: true, version: `${image.pinned} (image pin)`, image, ...template }
      : { ready: false, error: "the Antigravity pin in containers/versions.json could not be read", image, ...template };
  },
});

export const BUILTIN_ENGINE_ADAPTERS = Object.freeze([claude, codex, makeChannelCodexAdapter(codex), makeCodexEuAdapter(codex), makeBedrockAdapter(claude), ...QWEN_PROVIDERS.map(makeQwenAdapter), agy]);

// The adapters of the licenses an administrator added (license-adapters.js), built from the same
// base harnesses as every built-in above. Unvalidated: the registry validates the set.
export const licenseAdaptersFor = (records) => buildLicenseAdapters({ claude, codex, agy }, records);
