// An isolated ChatGPT login using the existing Codex runner. Residency remains a workspace
// policy: selecting this harness never changes or proves the workspace's configured region.
import { readFile } from "node:fs/promises";
import { CODEX_INTERACTIVE_RESUME } from "./codex-resume.ts";
import path from "node:path";
import { commandHealth, validateEngineAdapter } from "./contract.js";
import { readCodexAuthState } from "./codex-auth.js";
import { discoverCodexModels } from "./model-discovery.js";
import { codexAuthProcessEnv, codexEuLoginHome, codexEuLoginHint } from "../gateway/channel-codex-paths.js";
import { connectionKey, connectionName } from "../config/connection-list.ts";

// A license with a sign-in of its own (this one, and every Codex license an administrator adds)
// opens no catalog connection: the host account's MCP configuration belongs to that account and
// must not cross into another sign-in. It still reads the conversation's ONE list of selected
// connections (config/connection-list.ts) and says so for each entry — the per-harness
// availability report of the engine contract — instead of dropping them without a word.
// Category-only, like claude-mcp.js REJECTION: this text is shown in the thread.
export const ISOLATED_SIGN_IN_REASON = "is not opened by this license, which keeps a sign-in of its own and no catalog connections";
export async function isolatedSignInOpensNoConnections(allowed = []) {
  const unavailable = (Array.isArray(allowed) ? allowed : []).filter((entry) => connectionKey(entry))
    .map((entry) => ({ key: connectionKey(entry), name: connectionName(entry), reason: ISOLATED_SIGN_IN_REASON }));
  return { servers: {}, rejected: [], unavailable };
}
export { codexEuLoginHome, codexEuLoginHint } from "../gateway/channel-codex-paths.js";

// "Is this isolated ChatGPT login usable?" for ANY dedicated login directory: Codex EU's, and each
// Codex license's (license-adapters.js). `planType` is the plan the sign-in itself reports, which
// is what a license's declared type is verified against.
export async function dedicatedCodexCredentialState({ home, label = "Codex EU", loginHint = "", readFileImpl = readFile } = {}) {
  const state = await readCodexAuthState({ codexHome: home, hostCodexHome: home, env: {}, readFileImpl });
  const remedy = `run \`${loginHint}\` on the gateway host and choose the intended ChatGPT workspace`;
  if (!state.known || !state.authenticated) return { ...state, authenticated: false, detail: remedy };
  if (state.method !== "chatgpt") return { ...state, authenticated: false, detail: `${label} requires a ChatGPT sign-in; ${remedy}` };
  let planType = "";
  try {
    const parsed = JSON.parse(await readFileImpl(path.join(home, "auth.json"), "utf8"));
    const claims = JSON.parse(Buffer.from(String(parsed.tokens?.access_token || "").split(".")[1] || "", "base64url").toString("utf8"));
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw new Error("invalid access-token claims");
    planType = String(claims["https://api.openai.com/auth"]?.chatgpt_plan_type || "");
  } catch {
    return { ...state, authenticated: false, detail: `the dedicated ChatGPT login could not be verified; ${remedy}` };
  }
  return { ...state, planType };
}

export function codexEuCredentialState({ readFileImpl = readFile } = {}) {
  return dedicatedCodexCredentialState({ home: codexEuLoginHome(), label: "Codex EU", loginHint: codexEuLoginHint(), readFileImpl });
}

export function makeCodexEuAdapter(base) {
  return validateEngineAdapter({
    ...base,
    subscriptionUsage: { provider: "codex", login: "codex-eu" },
    id: "codex-eu", label: "Codex EU", terminalSetup: true, optIn: true, modelFamily: "codex", defaultModelKey: "defaultCodexEuModel",
    // The dedicated ChatGPT sign-in on the gateway host; removing the license deletes it.
    ownCredential: Object.freeze({ kind: "sign-in", directory: codexEuLoginHome }),
    defaultEffortKey: "defaultCodexEuEffort", mcpMetaKey: "allowedMcps",
    supports: { ...base.supports, usageLimitFallback: false },
    resumeCommand(id, { target = null } = {}) {
      const home = target?.runtime?.capabilities?.isolated === true || target?.backend === "container"
        ? target?.container?.codexEuHome || `${target?.container?.home || "/home/agent"}/.codex-eu`
        : codexEuLoginHome();
      return `env CODEX_HOME='${home.replaceAll("'", "'\\''")}' ${CODEX_INTERACTIVE_RESUME} '${String(id).replaceAll("'", "'\\''")}'`;
    },
    sessionState: { ...base.sessionState, channelHistory: false, hostDir: codexEuLoginHome, containerDirKey: "codexEuHome" },
    // Default Codex MCP account configuration must not cross into this isolated login: it reads
    // the conversation's one list of selected connections and reports that it opens none of them.
    discoverMcps: async () => [],
    resolveOptionalMcpConfig: isolatedSignInOpensNoConnections,
    async discoverModels() {
      const state = await codexEuCredentialState();
      if (!state.authenticated) throw new Error(state.detail);
      return discoverCodexModels({ env: codexAuthProcessEnv(codexEuLoginHome()) });
    },
    credentialState: codexEuCredentialState,
    async selectionReadiness() {
      const auth = await codexEuCredentialState();
      return { ready: auth.authenticated === true, reason: auth.detail };
    },
    async health(options) {
      const cli = await commandHealth("codex", options);
      const auth = await codexEuCredentialState();
      return { ...cli, auth: { known: auth.known, authenticated: auth.authenticated, method: auth.method, detail: auth.detail } };
    },
    async run(ctx) {
      const auth = await codexEuCredentialState();
      if (!auth.authenticated) throw Object.assign(new Error(`Codex EU is not configured: ${auth.detail}`), {
        details: { engine: this.id, providerKind: "authentication", providerError: true, replaySafe: true, toolUseCount: 0 },
      });
      const target = ctx.target;
      const euTarget = { ...target, meta: { ...target?.meta, engine: this.id, codexHarness: "eu" },
        ...(target?.container ? { container: { ...target.container, codexHome: target.container.codexEuHome || `${target.container.home || "/home/agent"}/.codex-eu` } } : {}) };
      try {
        return await base.run.call(this, { ...ctx, target: euTarget, runtime: { ...ctx.runtime,
          allowedMcps: [], codexStateDir: target?.backend === "container" ? "" : codexEuLoginHome() } });
      } catch (error) {
        if (error?.details) error.details = { ...error.details, engine: this.id };
        throw error;
      }
    },
    updateSmoke: undefined,
  });
}
