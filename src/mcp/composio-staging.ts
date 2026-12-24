// SDK uploads use the daemon's project key. The signed identity authorizes staging;
// the eventual tool executor still authorizes the connected account independently.
import { Composio } from "@composio/core";
import { getComposioMode, getComposioSdkApiKey, getComposioSdkPolicy } from "../config/settings.js";
import { normalizeComposioSdkPolicy } from "../config/composio-sdk-policy.js";
import { requireComposioSdkEntitlement } from "../ee/composio-entitlement.js";
import { otherOwnerActive } from "../gateway/egress/liveness.js";
import { normalizeSlug } from "../gateway/composio-files.js";

type Claims = { principalTrusted?: boolean; channelId?: string; authorId?: string; composioSessions?: Array<{ kind: string; id?: string }> };
type Verification = { ok: boolean; claims?: Claims; personalComposioPaused?: boolean };
type Context = { verifyCapability?: (args: { tool: string }) => Verification | Promise<Verification>; daemon?: { mode?: string } };
type MetadataClient = { tools: { getRawComposioToolBySlug: (slug: string) => Promise<{ toolkit?: { slug?: string } }> } };
type Options = {
  mode?: () => string; apiKey?: () => string; policy?: () => Record<string, unknown>; entitlement?: () => void;
  otherPersonActive?: (channel: string, author: string) => boolean;
  client?: (key: string) => MetadataClient;
};

export function createSdkStagingResolver({
  mode = getComposioMode,
  apiKey = getComposioSdkApiKey,
  policy = getComposioSdkPolicy,
  entitlement = requireComposioSdkEntitlement,
  otherPersonActive = otherOwnerActive,
  client = (key) => new Composio({ apiKey: key }),
}: Options = {}) {
  return async function resolve({ identity, tool, ctx }: { identity: string; tool: string; ctx?: Context }) {
    if (mode() !== "sdk") throw new Error("SDK file staging requires Composio SDK mode.");
    const checked = await ctx?.verifyCapability?.({ tool: "stage_file_for_composio" });
    if (!checked?.ok) throw new Error("This run's Composio capability is no longer active.");
    const claims = checked.claims || {};
    const kind = identity === "user" ? "user" : identity === "agent" ? "channel" : "";
    const grant = claims?.composioSessions?.find((item) => item.kind === kind && item.id);
    if (!kind || !grant || (identity === "user" && claims.principalTrusted !== true)) {
      throw new Error(`This run has no authorized composio-${identity} SDK identity.`);
    }
    entitlement();
    if (identity === "user") {
      if (ctx?.daemon?.mode === "http" && typeof checked.personalComposioPaused !== "boolean") {
        throw new Error("The daemon could not confirm personal Composio staging access; restart the updated gateway.");
      }
      if (checked.personalComposioPaused || otherPersonActive(claims.channelId || "", claims.authorId || "")) {
        throw new Error("Another person's work is active here; personal Composio staging is paused. Retry later.");
      }
    }
    const key = apiKey();
    if (!key) throw new Error("Composio SDK mode needs its organization API key configured in Settings.");
    const slug = normalizeSlug(tool, "tool");
    let toolkit;
    try {
      const metadata = await client(key).tools.getRawComposioToolBySlug(slug);
      toolkit = String(metadata?.toolkit?.slug || "").toLowerCase();
    } catch {
      // SDK errors can include request details. Never expose a credential-bearing error.
      throw new Error("Cannot verify the Composio destination tool; no file was uploaded.");
    }
    if (!toolkit) throw new Error("Composio did not identify the destination tool's app.");
    const { allowedApps } = normalizeComposioSdkPolicy(policy());
    if (allowedApps !== null && !allowedApps.includes(toolkit)) {
      throw new Error(`The app ${toolkit} is not enabled for Composio in this organization.`);
    }
    return { key, source: `sdk-${identity}`, toolkit };
  };
}

export const resolveSdkStaging = createSdkStagingResolver();
