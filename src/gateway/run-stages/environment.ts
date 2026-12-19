// Stages 18 and 19 of a turn: the environment secrets it runs with and the connections it gets.
//
// Both resolve credentials before any engine exists, so every value handed to the turn's own
// attempt or to a takeover is in the redaction list from the first byte it streams.
import { workIntent } from "../chat-work.ts";
import { skillGrantLists } from "../skill-grant-lists.ts";
import { resolveEgressRunEnv } from "../egress/grants.js";
import { channelEnvFingerprint, safeSpawnEnv } from "../../config/channel-env.js";
import { channelCredentialsPreamble } from "../channel-credentials.js";
import { browserNamespaceFor } from "../browser-env.js";
import { serviceSecretValues } from "../../engines/child-env.js";
import { getPerplexityResearchConfig } from "../../config/settings.js";
import { resolveRunIntegrations } from "../run-integrations.js";
import { customMcpTokens } from "../custom-mcps.js";
import { allowedFsRoot } from "../../web/security.js";
import { workspaceRoot } from "../../config/paths.js";
import { progressReportIsVisible } from "../run-attempts/turn-events.ts";
import type { AfterCarry, AfterEnvironment, EnvironmentFacts, IntegrationsFacts, Untyped } from "./types.ts";

export async function resolveRunEnvironment(ctx: AfterCarry): Promise<EnvironmentFacts> {
  const { channelId, authorId, untrustedPrincipal, entry, meta, runGrants, target, settingsKey, threadSettings, sideQuestion } = ctx;
  // Clean mode: run bare — inject NO MCP servers (not even the gateway control server), no
  // personal/shared Composio and Skills tokens, and strip the skills-favorites block. The goal is to load
  // as close to the model's base prompt as possible (no MCP tool schemas, no skills catalog).
  // A side question always runs bare: it answers from the conversation and the files it may
  // read, and acts on nothing. Only the run is bare; the folder it runs in stays the thread's,
  // because the session it forks lives there.
  const clean = Boolean(meta.cleanMode) || sideQuestion || Boolean(workIntent(ctx.chatInput)?.review);
  const { userSkills } = skillGrantLists(runGrants, { clean });

  // The environment secrets this turn runs with, across all three scopes (config/scoped-env.js):
  // the ORGANIZATION's shared credentials, the AUTHOR's own, and the CHANNEL's per-project CLI
  // logins — merged most-specific-last, so the channel's own account is never displaced by a
  // personal one. Resolved once per turn and handed to the engine as process environment, not a
  // project .env or another channel's credentials. Clean mode runs bare, so it gets none, for the
  // same reason it gets no MCP servers and no Composio tokens. A resolve FAILURE throws: a turn
  // that quietly ran without the credential looks like a deploy that did nothing.
  //
  // untrustedPrincipal withholds the PERSONAL scope only: the HTTP run API authenticates its key,
  // not the author it names, so that caller must not be able to borrow someone's personal token by
  // naming them. The organization and channel scopes are not identity claims and still apply.
  //
  // Egress (src/gateway/egress/grants.js): when the proxy is this container's network, every name
  // with a swap rule arrives as its PLACEHOLDER — stable per key, swapped for the live value only
  // on its declared hosts — and a name without one arrives raw and is flagged unprotected (or is
  // withheld under egressSecretsStrict). `redactionValues` carries hidden values AND this run's
  // placeholders for the redactor.
  const egressRunEnv: Record<string, any> = await (resolveEgressRunEnv as Untyped)({
    meta, channelId, authorId, untrustedPrincipal, clean, target,
    thread: { key: settingsKey, env: threadSettings.secrets.env, removed: threadSettings.secrets.removed },
  });
  const { env: resolvedRunEnv, scopes: runEnvScopes } = egressRunEnv;
  const channelEnv = safeSpawnEnv(resolvedRunEnv) as Record<string, string>;
  // The warm pool keys on this digest, so it must cover every scope: without the personal values
  // in it, a process started for one author would be reused for the next message in the thread —
  // still holding the first author's secrets. (A placeholder is stable per key, so a rotation
  // behind one no longer retires the warm process — it does not need to: the proxy swaps live.)
  const channelEnvFp = channelEnvFingerprint(channelEnv);
  const channelCredentialsPrefix = channelCredentialsPreamble(channelEnv, {
    clean, scopes: runEnvScopes,
    placeholders: egressRunEnv.placeholders, hosts: egressRunEnv.hosts,
    unprotected: egressRunEnv.unprotected, withheld: egressRunEnv.withheld, approval: egressRunEnv.approval || [],
    exposureChoices: egressRunEnv.exposureChoices || {},
    personalPaused: egressRunEnv.personalPaused,
    threadWithheld: egressRunEnv.threadWithheld, threadPaused: egressRunEnv.threadPaused,
  });
  // Which browser daemon this channel's browser MCP server attaches to. Unconditional — clean
  // mode included: it injects no MCP servers, but the isolation must not depend on that staying
  // true, and a namespace costs nothing when nothing reads it. See gateway/browser-env.js.
  const browserNamespace = browserNamespaceFor({ platform: meta.platform, slug: entry.slug });
  // Write-only in the UI is not write-only at runtime — the agent can read its own environment and
  // a failing CLI will echo a token into its error line. Redact the values out of everything this
  // turn says, in the stream (holdback, so a value split across two deltas still matches) and in
  // the final content. Both must use the same values or finalize()'s streamed-prefix check breaks.
  // Hidden real values and every placeholder the run holds (a hidden secret reads [REDACTED] in
  // whichever form the process saw it; redact.js also masks any other `cgph_` core, e.g. an engine
  // relay token); readable variables remain shareable in output.
  const outputSecrets: string[] = [...new Set<string>([
    ...egressRunEnv.redactionValues,
    ...serviceSecretValues(),
    getPerplexityResearchConfig().sessionToken,
  ])];
  return { clean, userSkills, egressRunEnv, channelEnv, channelEnvFp, channelCredentialsPrefix, browserNamespace, outputSecrets };
}

export async function resolveIntegrations(ctx: AfterEnvironment): Promise<IntegrationsFacts> {
  const { channelId, authorId, threadKey, admissionThreadKey, workspaceId, origin, untrustedPrincipal, progressReport, questionThreadKey, toolset, entry, meta, clean, apiKeyPrincipal, settingsKey, sudoSchedule, sudoQuestion } = ctx;
  const progressReportEnabled = progressReportIsVisible({ progressReport, clean });
  // Composio exposes TWO independent identities: active author (`composio-user`) plus the agent's
  // own account (`composio-agent`, backed by the channel token only). Personal mode resolves the saved user and channel tokens; SDK mode
  // resolves stable user/channel identities into per-thread sessions. Stored personal-mode tokens
  // are never mutated when SDK mode is active. Clean mode injects none.
  const {
    userIdentity, composio, composioUserToken, composioToken, composioUserEndpoint, composioEndpoint, emailSecrets = [],
    makeToolboxUrl, makeToolboxKey, customMcps, composioIdentityPrefix,
  }: Record<string, any> = await resolveRunIntegrations({ meta, channelId, authorId, threadKey, workspaceId, clean, untrustedPrincipal });
  const authorIsAdmin = userIdentity.isAdmin || apiKeyPrincipal;
  // A new list: the environment stage's own is not written to from here.
  const outputSecrets: string[] = [...ctx.outputSecrets, composioUserToken, composioToken, makeToolboxKey, ...customMcpTokens(customMcps), ...emailSecrets];
  // Engine homes are deliberately isolated. Resolve these once in the daemon and carry them into
  // the gateway MCP instead of letting its subprocess derive paths from the disposable HOME.
  const gatewayFsRoot = allowedFsRoot();
  const gatewayWorkspaceRoot = workspaceRoot();
  // Clean mode passes an EMPTY mcp config (with --strict below) so global servers are replaced by
  // nothing; otherwise build the per-run config (gateway + available token-backed integrations).
  const mcpRuntimeInput = {
    clean,
    composioUserEndpoint, composioEndpoint, composioUserToken, composioToken,
    makeToolboxUrl, makeToolboxKey, customMcps,
    channelId, slug: entry.slug, authorId, threadKey, admissionThreadKey, origin,
    // Signed into the capability only when it differs, so a background launch from this run
    // resolves THIS settings thread and no other (gateway-server.js, background.js).
    ...(settingsKey !== threadKey ? { settingsThreadKey: settingsKey } : {}),
    questionThreadKey, sudoSchedule: sudoSchedule || sudoQuestion,
    progressReport: progressReportEnabled,
    principalTrusted: !untrustedPrincipal,
    gatewayFsRoot, gatewayWorkspaceRoot,
    // A caller-chosen REDUCED gateway tool surface (gateway-server.js toolsets); blank is "full".
    // Signed into the capability, so a run can never widen it from its own environment.
    toolset,
  };
  return { userIdentity, composio, composioUserToken, composioToken, composioUserEndpoint, composioEndpoint, emailSecrets, makeToolboxUrl, makeToolboxKey, customMcps, composioIdentityPrefix, authorIsAdmin, outputSecrets, gatewayFsRoot, gatewayWorkspaceRoot, mcpRuntimeInput, progressReportEnabled };
}
