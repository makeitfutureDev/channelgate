// Channel-level user API tokens, from inside the conversation (src/gateway/api-tokens.js).
//
// A token belongs to THIS conversation and to the person who asked for it; a run it starts acts as
// that person with their live rank. So creating one needs a verified human author (a turn the chat
// system authenticated — never the API principal or a daemon-owned run) who is authorized here.
// Listing shows the caller their own tokens; a channel manager or an admin sees every token of
// the conversation. Revoking follows the same rule. The value is returned exactly once, inside
// this tool result, and is never logged, stored or echoed again — not even its tail.
//
// Creating is bound to a person's own foreground turn and announced in the thread
// (src/gateway/credential-tools.ts): a schedule, a background agent or an API run carries a
// verified author too, but nobody is watching it, and the token would outlive it.
//
// The tools are `add_credential`, `list_credentials` and `remove_credential` with type `api_token`
// (./credentials.ts); this module holds their handlers.
import { ApiTokenError, conversationTokensFor, createApiToken, curlExample, getApiToken, revokeConversationToken } from "../../gateway/api-tokens.js";
import { announceCredential, credentialOriginRefusal, CREDENTIAL_NOTICE_MISSING, relayToPerson } from "../../gateway/credential-tools.ts";
import { getSettings } from "../../config/settings.js";
import { logEvent } from "../../util/logger.js";

function fmt(t) {
  const when = (v) => (v ? String(v).slice(0, 16).replace("T", " ") : "never");
  return `• #${t.id} \`${t.name}\` (${t.prefix}…${t.last4}) — created by <@${t.createdBy}> ${when(t.createdAt)}, last used ${when(t.lastUsedAt)}${t.revoked ? `, REVOKED ${when(t.revokedAt)}` : ""}`;
}

/** The handlers of type `api_token` (./credentials.ts): add, list and remove. */
export function apiTokenHandlers(ctx) {
  const { channelId, slug, createdBy, text, principalTrusted, requireManage, requireChannelAccess } = ctx;

  const personOnly = async () => {
    if (!principalTrusted || !createdBy) return "Only a person working in this conversation (an author the chat system verified) can own an API token — not an API run or a scheduled one.";
    if (!channelId || !slug) return "No conversation context — tokens belong to one registered conversation.";
    if (!(await requireChannelAccess())) return "You are not authorized in this conversation.";
    return "";
  };

  const add = async ({ name }) => {
    const refusal = (await personOnly()) || credentialOriginRefusal(ctx);
    if (refusal) return text(refusal);
    let minted;
    try {
      minted = createApiToken({ name, channelId, slug, createdBy });
    } catch (e) {
      return text(`Could not create the token: ${e.message}`);
    }
    await logEvent("api_token_created", { channel: channelId, slug, id: minted.record.id, name: minted.record.name, author: createdBy });
    const announced = await announceCredential(ctx, { kind: "api_token", name: minted.record.name, id: minted.record.id });
    const base = String(getSettings().publicUrl || "").trim();
    return text(relayToPerson(
      `✅ Token \`${minted.record.name}\` (#${minted.record.id}) created for this conversation, acting as <@${createdBy}>. ` +
      (announced ? "The gateway announced it in the thread by name and id, never the value." : CREDENTIAL_NOTICE_MISSING.trim()),
      `Your API token \`${minted.record.name}\` (#${minted.record.id}) for this conversation. ` +
      `Copy it now — it is shown only this once and the gateway keeps no copy:\n\`${minted.token}\`\n\n` +
      "Example:\n```\n" + curlExample(base, minted.token) + "\n```\n" +
      (base ? "" : "No public URL is configured in Settings: replace <your-gateway> with the gateway's address.\n") +
      "Runs it starts are posted in this channel as threads. Revoke it any time with `remove_credential` (type `api_token`).",
    ));
  };

  const list = async () => {
    const refusal = await personOnly();
    if (refusal) return text(refusal);
    const manager = await requireManage();
    const tokens = conversationTokensFor({ channelId, userId: createdBy, manager });
    if (!tokens.length) return text(manager ? "No API tokens exist for this conversation." : "You have no API tokens in this conversation. `add_credential` with type `api_token` makes one.");
    return text(`${manager ? "API tokens of this conversation" : "Your API tokens in this conversation"}:\n${tokens.map(fmt).join("\n")}`);
  };

  const remove = async ({ id }) => {
    const refusal = await personOnly();
    if (refusal) return text(refusal);
    const owned = getApiToken(id)?.createdBy === createdBy;
    let token;
    try {
      token = revokeConversationToken({ id, channelId, userId: createdBy, manager: !owned && (await requireManage()) });
    } catch (e) {
      if (e instanceof ApiTokenError) return text(e.message);
      throw e;
    }
    await logEvent("api_token_revoked", { channel: channelId, slug, id: token.id, name: token.name, owner: token.createdBy, author: createdBy });
    return text(`✅ Token #${token.id} \`${token.name}\` revoked. The next request with it is refused.`);
  };

  return { add, list, remove };
}
