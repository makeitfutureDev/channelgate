// The license tool for the gateway control MCP server, `gateway_license`: read the deployment's
// license state (action `status`, anyone allowed in the channel) and set/clear the key (actions
// `set` / `clear`, admins only, at the control-plane gate in gateway-server.js and again in the
// handler — a license key is persistent gateway state, exactly the class of change injected
// content must never be able to make on the model's authority).
//
// The KEY VALUE is never echoed back, not even masked: it arrives inside a chat message, so it is
// already in that conversation's history until the author deletes it, and repeating it would put
// it in a second place.
import { z } from "zod";
import { clearLicenseKey, getLicenseStatus, setLicenseKey, verifyLicense } from "../../ee/license.js";
import { conversationUsage, usageReportStatus, usageTotals } from "../../ee/limits.js";
import { actionTool } from "../tool-actions.ts";

const fmtLimit = (v) => (v === null ? "unlimited" : String(v));

export function renderLicenseStatus(status, totals, report = null) {
  const lines = [
    `*ChannelGate license*`,
    `• state: \`${status.state}\`${status.banner ? ` — ${status.banner.text}` : ""}`,
    `• tier: ${status.tier}${status.organization ? ` (${status.organization})` : ""}`,
    `• key: ${status.hasLicenseKey ? `…${status.licenseKeyLast4} (${status.licenseKeySource})` : "none"}`,
    `• registered channels: ${fmtLimit(status.limits.channels)} · registered users: ${fmtLimit(status.limits.users)}`,
    `• active conversation threads per channel per month: ${fmtLimit(status.limits.conversationsPerChannelPerMonth)} · AI messages per channel per month: ${fmtLimit(status.limits.messagesPerConversationPerMonth)}`,
    `• last verified: ${status.verifiedAt || "never"}${status.nextCheckAt ? ` · next check: ${status.nextCheckAt}` : ""}`,
  ];
  if (status.expiresAt) lines.push(`• expires: ${status.expiresAt}`);
  // The banner already carries the reason when the rejected payload decided the state.
  if (status.offlinePayloadRejected && status.state !== "payload_rejected") lines.push(`• offline payload: rejected — ${status.offlinePayloadRejected}`);
  if (status.tier !== "free" && status.limits.conversations !== null) lines.push(`• active channels per month: ${fmtLimit(status.limits.conversations)}`);
  if (totals) lines.push(`• this month (${totals.month}): ${totals.runs} AI message(s), ${totals.activeConversations ?? 0} active conversation thread(s) across ${totals.admitted} channel(s)`);
  if (report?.applies) {
    lines.push(`• last usage report: ${report.lastSentAt ? `${report.lastSentAt} (${report.lastSentMonth})` : "none yet"}${report.lastOutcome === "failed" && report.lastError ? ` · last attempt failed: ${report.lastError}` : ""}`);
    if (report.warning) lines.push(`• ⚠️ ${report.warning}`);
  }
  return lines.join("\n");
}

export function register(server, ctx) {
  const { text, requireAdmin } = ctx;

  // `gateway_license` (merged in 0.7.3 from get_license_status, set_license_key and
  // clear_license_key, retired names in ../tool-names.ts). Each action's handler is the older
  // tool's own, moved unchanged, calling the same src/ee functions.

  // Read-only, so anyone allowed to talk in the channel may ask. "Why did the bot refuse in the
  // other channel?" is a question a non-admin has every reason to ask, and the answer contains no
  // secret — only the tier, the limits, and the last four characters of the key.
  async function licenseStatus() {
    const status = getLicenseStatus();
    const totals = usageTotals();
    const top = conversationUsage({ limit: 5 });
    const busiest = top.length
      ? `\n• busiest channels this month: ${top.map((c) => `${c.runs} run(s) / ${c.activeConversations} thread(s)`).join(", ")}`
      : "";
    return text(`${renderLicenseStatus(status, totals, usageReportStatus())}${busiest}\n\nManage the key in the admin UI under Settings → License, or with gateway_license action \`set\` (admins only).`);
  }

  async function licenseSet({ key }) {
    if (!(await requireAdmin())) return text("🚫 Only gateway admins can set the license key. Nothing was changed.");
    const value = String(key || "").trim();
    if (value.length < 8) return text("That doesn't look like a ChannelGate license key. Nothing was changed.");
    setLicenseKey(value, { verify: false });
    const result = await verifyLicense();
    return text(
      `✅ Saved the license key (…${value.slice(-4)}) and verified it: \`${result.outcome}\`.\n\n` +
        `${renderLicenseStatus(getLicenseStatus(), usageTotals())}\n\n` +
        "⚠️ Now DELETE the message that contained the key — it stays readable in chat history (and search) until you do."
    );
  }

  async function licenseClear() {
    if (!(await requireAdmin())) return text("🚫 Only gateway admins can clear the license key. Nothing was changed.");
    clearLicenseKey();
    return text(`🗑️ Removed the license key.\n\n${renderLicenseStatus(getLicenseStatus(), usageTotals())}`);
  }

  actionTool(server, ctx, {
    name: "gateway_license",
    header: "This ChannelGate deployment's product license (not an engine license).",
    actions: {
      status: {
        audience: "everyone",
        fields: {},
        line: "Show this ChannelGate deployment's license state: tier, registered-channel/user, per-channel conversation-thread and " +
          "monthly-message limits, when the key was last verified, and this month's usage. Use it to " +
          "explain why a conversation was refused or is near its limit. Never reveals the key itself.",
        handler: licenseStatus,
      },
      set: {
        audience: "admin",
        fields: { key: z.string() },
        line: "Set this deployment's ChannelGate license key (ADMINS ONLY). Send it in a DM with the " +
          "bot, never in a shared channel, and DELETE the message containing the key immediately " +
          "after — it stays readable in chat history until you do. The key is verified against the " +
          "ChannelGate platform right away; the new tier applies to the next run.",
        handler: licenseSet,
      },
      clear: {
        audience: "admin",
        fields: {},
        line: "Remove this deployment's ChannelGate license key (ADMINS ONLY). The deployment falls back " +
          "to the no-key limits: one active channel per UTC month, 100 conversation threads in it, 500 AI messages/channel/month, and 10 registered channels/users.",
        handler: licenseClear,
      },
    },
    replaces: ["get_license_status", "set_license_key", "clear_license_key"],
  });
}
