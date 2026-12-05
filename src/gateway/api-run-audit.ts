// Admission can refuse before a job/usage row exists. Audit at the public start boundary so
// every caller (including same-key waiters) gets one event, without changing the refusal.
import { API_PRINCIPAL } from "../config/api-principal.js";
import { logEvent } from "../util/logger.js";
import { redactLogValue, redactSecretValues } from "../util/redact.js";

type AuditInput = {
  principal?: { createdBy?: string; channelId?: string } | null;
  channel?: unknown;
  conversationKey?: unknown;
  [key: string]: unknown;
};
type Entry = { channelId?: string; slug?: string } | null;
type Outcome = { ok: boolean; code?: number; error?: string };

// Refusals sometimes interpolate invalid fields or an attachment/download error. Keep the
// sentence and remedy, but remove request values and quoted details, URLs and filesystem paths.
// Never serialize the input, file contents, attribution, or the actual conversation key.
export function apiRefusalReason(error: string | undefined, input: AuditInput): string {
  if (error?.startsWith("File could not be saved:")) return "File could not be saved.";
  let reason = redactLogValue(redactSecretValues(String(error || "Run API start refused.")));
  const file = input.file && typeof input.file === "object" ? input.file as Record<string, unknown> : {};
  const values = [...Object.values(input), ...Object.values(file), ...(Array.isArray(input.licenses) ? input.licenses : [])]
    .filter((value): value is string => typeof value === "string" && Boolean(value))
    // Credential redaction can change a whole request string before it is removed. Match
    // both representations so a message containing a credential cannot leave its prose behind.
    .flatMap((value) => [value, redactLogValue(redactSecretValues(value))])
    .sort((a, b) => b.length - a.length);
  for (const value of values) reason = reason.split(value).join("[REDACTED]");
  return redactLogValue(redactSecretValues(reason))
    .replace(/https?:\/\/[^\s]+/gi, "[REDACTED]")
    .replace(/(["'`])[^"'`\r\n]*\1/g, "[REDACTED]")
    .replace(/(?:\/[A-Za-z0-9._~-]+){2,}/g, "[REDACTED]")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .slice(0, 500);
}

export async function auditApiRunStart<T extends Outcome>(input: AuditInput, start: () => Promise<T>, resolve: (ref: unknown) => Promise<Entry>): Promise<T> {
  const outcome = await start();
  if (!outcome.ok) {
    // Resolve only registered metadata, never provision a folder just to describe a refusal.
    const entry = await resolve(input.channel || input.principal?.channelId).catch(() => null);
    await logEvent("api_run_refused", {
      code: outcome.code || 400,
      reason: apiRefusalReason(outcome.error, input),
      slug: entry?.slug || "",
      channel: entry?.channelId || "",
      author: input.principal?.createdBy || API_PRINCIPAL,
      conversationKey: input.conversationKey !== undefined && input.conversationKey !== null && input.conversationKey !== "",
    });
  }
  return outcome;
}
