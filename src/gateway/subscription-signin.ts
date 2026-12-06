// What an administrator can do about a subscription login from the Subscriptions page: renew
// its access token (the same refresh the relay runs before a turn), or sign it in again — a
// browser code flow for Claude (claude-signin.ts), a ChatGPT device code for Codex
// (channel-codex-login.js) — with the equivalent gateway-host terminal command as a fallback.
// Every login is resolved from the license's manifest exactly as the usage reader resolves it,
// so a button always acts on the account its card shows.
import os from "node:os";
import path from "node:path";
import { adapterFor } from "../engines/registry.js";
import { licenseKindOfId, licenseLoginCommand, licenseLoginHome, licenseRecord } from "../engines/license-state.js";
import { BEDROCK_ENGINE_ID, bedrockLoginHome, resolveExtraClaudeProvider, resolveExtraClaudeToken } from "../engines/bedrock.js";
import { operatorClaudeConfigDir, resolveClaudeLogin } from "./claude-login.js";
import { resolveContainerClaudeToken } from "./claude-token-relay.js";
import { resolveContainerCodexToken } from "./codex-token-relay.js";
import { codexEuLoginHint, codexEuLoginHome } from "./channel-codex-paths.js";
import {
  cancelCodexEuLogin, cancelGatewayCodexLogin, cancelLicenseCodexLogin, codexEuLoginStatus, gatewayCodexLoginStatus,
  licenseCodexLoginStatus, startCodexEuLogin, startGatewayCodexLogin, startLicenseCodexLogin,
} from "./channel-codex-login.js";
import {
  cancelClaudeSignIn, claudeSignInStatus, startClaudeSignIn, submitClaudeSignInCode, type ClaudeSignInTarget,
} from "./claude-signin.ts";
import type { SubscriptionProviderId, SubscriptionUsage } from "./subscription-providers.ts";

type Renewal = { renewed: boolean; message: string };
type Status = Record<string, unknown>;
type StartOptions = { onAuthenticated?: () => unknown; spawnImpl?: unknown };
export type SubscriptionSignIn = {
  engine: string;
  harness: "claude" | "codex";
  flow: "claude-code" | "codex-device" | "command";
  command: string;      // the gateway-host terminal equivalent ("" when there is none)
  note: string;         // one sentence shown above the controls
  renewable: boolean;
  status?: () => Promise<Status>;
  start?: (options?: StartOptions) => Promise<Status>;
  submit?: (code: unknown) => Status;
  cancel?: () => boolean;
  renew?: () => Promise<Renewal>;
};
// What a browser may see of a target: facts only, never a path it could act on by itself.
export type PublicSignIn = Pick<SubscriptionSignIn, "flow" | "command" | "note" | "renewable">;

const quote = (value: string) => `'${String(value).replaceAll("'", "'\\''")}'`;
const claudeCommand = (configDir: string, { create = true } = {}) =>
  `${create ? `install -d -m 700 ${quote(configDir)} && ` : ""}CLAUDE_CONFIG_DIR=${quote(configDir)} claude auth login`;

const RENEWED = "Renewed. The usage reading updates on the next refresh.";
const NOT_RENEWED = "Could not renew this login. Its session has probably ended — sign in again.";
const renewal = (token: unknown): Renewal => token ? { renewed: true, message: RENEWED } : { renewed: false, message: NOT_RENEWED };

function claudeTarget(engine: string, target: ClaudeSignInTarget, { command, note, renew }: { command: string; note: string; renew: (() => Promise<Renewal>) | null }): SubscriptionSignIn {
  return {
    engine, harness: "claude", flow: "claude-code", command, note, renewable: Boolean(renew),
    status: async () => claudeSignInStatus(target),
    start: (options = {}) => startClaudeSignIn(target, options as Parameters<typeof startClaudeSignIn>[1]),
    submit: (code) => submitClaudeSignInCode(target, code),
    cancel: () => cancelClaudeSignIn(target.key),
    ...(renew ? { renew } : {}),
  };
}

// A dedicated Claude login directory: a Claude sign-in license, or Claude Extra's subscription.
function dedicatedClaude(engine: string, configDir: string): SubscriptionSignIn {
  const verify = () => {
    const provider = resolveExtraClaudeProvider({ configDir });
    return provider.kind === "subscription" && provider.configured === true;
  };
  return claudeTarget(engine, { key: `claude:${engine}`, configDir, home: os.homedir(), verify }, {
    command: claudeCommand(configDir),
    note: "Signs this license in to the Claude account you choose. Its directory is used by this license only.",
    renew: async () => renewal((await resolveExtraClaudeToken({ configDir }))?.token),
  });
}

function defaultClaude(engine: string): SubscriptionSignIn | null {
  const login = resolveClaudeLogin();
  if (login.kind === "api-key") return null;
  if (login.kind === "settings") {
    return { engine, harness: "claude", flow: "command", renewable: false, command: "claude setup-token",
      note: "This license runs on a setup token saved in Settings → Container runtime. Run this on any machine signed in to the account, then paste the new token there." };
  }
  // The file login the gateway uses now, or — with none usable — the operator's own, which is
  // what the resolver tries first.
  const file = login.kind === "operator" || login.kind === "gateway";
  const configDir = file ? login.configDir : operatorClaudeConfigDir();
  const home = file ? login.home : os.homedir();
  const operatorDefault = configDir === path.join(os.homedir(), ".claude");
  const verify = () => {
    const now = resolveClaudeLogin();
    return (now.kind === "operator" || now.kind === "gateway") && now.configDir === configDir;
  };
  return claudeTarget(engine, { key: `claude:${engine}`, configDir, home, verify }, {
    command: operatorDefault ? "claude auth login" : claudeCommand(configDir, { create: false }),
    note: login.kind === "gateway"
      ? "Signs in the gateway's own Claude login. Every license that uses the default Claude sign-in runs on the account you choose."
      : "Signs in the gateway host's own Claude Code login (the one a terminal on the host uses). Every license that uses the default Claude sign-in runs on the account you choose.",
    renew: file ? async () => renewal((await resolveContainerClaudeToken())?.token) : null,
  });
}

function codexTarget(engine: string, { home, command, note, status, start, cancel }: {
  home: string; command: string; note: string;
  status: () => Promise<Status>; start: (options?: StartOptions) => Promise<Status>; cancel: () => boolean;
}): SubscriptionSignIn {
  return {
    engine, harness: "codex", flow: "codex-device", command, note, renewable: true, status, start, cancel,
    renew: async () => {
      // A dedicated login reads only its own file and never inherits the daemon's API key.
      const options = home ? { candidates: [path.join(home, "auth.json")], env: {} } : {};
      const relay = await resolveContainerCodexToken(options as Parameters<typeof resolveContainerCodexToken>[0]);
      return relay?.source === "chatgpt" ? renewal(relay.token) : { renewed: false, message: NOT_RENEWED };
    },
  };
}

// A Claude Code login: the gateway's default one, a Claude sign-in license or Claude Extra's.
function claudeSignIn(engine: string, usage: SubscriptionUsage): SubscriptionSignIn | null {
  if (!usage.login) return defaultClaude(engine);
  if (licenseKindOfId(usage.login)?.id === "claude-login") return dedicatedClaude(engine, licenseLoginHome(usage.login));
  if (usage.login === BEDROCK_ENGINE_ID && resolveExtraClaudeProvider().kind === "subscription") return dedicatedClaude(engine, bedrockLoginHome());
  return null;
}

// A Codex sign-in with ChatGPT: the gateway's default one, Codex EU's or a Codex sign-in license's.
function codexSignIn(engine: string, usage: SubscriptionUsage): SubscriptionSignIn | null {
  if (!usage.login) {
    return codexTarget(engine, { home: "", command: "codex login --device-auth",
      note: "Signs in the gateway's own Codex login with ChatGPT. Every license that uses the default Codex sign-in runs on the account you choose.",
      status: gatewayCodexLoginStatus, start: (options) => startGatewayCodexLogin("device", options), cancel: cancelGatewayCodexLogin });
  }
  if (usage.login === "codex-eu") {
    return codexTarget(engine, { home: codexEuLoginHome(), command: codexEuLoginHint(),
      note: "Signs Codex EU in with ChatGPT. Choose the intended ChatGPT workspace when asked.",
      status: codexEuLoginStatus, start: startCodexEuLogin, cancel: cancelCodexEuLogin });
  }
  if (licenseKindOfId(usage.login)?.id === "codex-login") {
    const id = usage.login;
    return codexTarget(engine, { home: licenseLoginHome(id), command: licenseLoginCommand(licenseRecord(id) || { id, kind: "codex-login" }),
      note: "Signs this license in with ChatGPT. Choose the intended ChatGPT workspace when asked.",
      status: () => licenseCodexLoginStatus(id), start: (options) => startLicenseCodexLogin(id, options), cancel: () => cancelLicenseCodexLogin(id) });
  }
  return null;
}

// The sign-in targets of each subscription provider, keyed like SUBSCRIPTION_PROVIDERS
// (subscription-providers.ts) by the provider id an adapter's manifest declares. The type
// requires an entry for every provider in that table.
export const SUBSCRIPTION_SIGN_INS: Readonly<Record<SubscriptionProviderId, (engine: string, usage: SubscriptionUsage) => SubscriptionSignIn | null>> =
  Object.freeze({ claude: claudeSignIn, codex: codexSignIn });

export function subscriptionSignIn(engine: string): SubscriptionSignIn | null {
  const usage = adapterFor(engine)?.subscriptionUsage as SubscriptionUsage | undefined;
  const provider = usage?.provider;
  return usage && typeof provider === "string" && Object.hasOwn(SUBSCRIPTION_SIGN_INS, provider)
    ? SUBSCRIPTION_SIGN_INS[provider as SubscriptionProviderId](engine, usage) : null;
}

export function publicSignIn(target: SubscriptionSignIn | null): PublicSignIn | null {
  return target ? { flow: target.flow, command: target.command, note: target.note, renewable: target.renewable } : null;
}

// Renewals of one login coalesce: a double click must not start two refresh turns.
const renewing = new Map<string, Promise<Renewal>>();
export function renewSubscriptionLogin(target: SubscriptionSignIn): Promise<Renewal> {
  if (!target.renew) return Promise.resolve({ renewed: false, message: "This login cannot be renewed from here." });
  const pending = renewing.get(target.engine);
  if (pending) return pending;
  const run = target.renew().catch((): Renewal => ({ renewed: false, message: NOT_RENEWED })).finally(() => renewing.delete(target.engine));
  renewing.set(target.engine, run);
  return run;
}
