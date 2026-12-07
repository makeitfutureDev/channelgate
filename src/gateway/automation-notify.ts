// Who an automation pings, and where its failures go. One module for every surface that edits an
// automation (the Automations page, the admin console, the create/update_schedule tools) and for
// the scheduler that posts.
//
// Two independent settings, each a "where" plus a "who":
//
// - The RESULT: `delivery` (where), `executionVisibility` (whether the start is announced),
//   `resultPolicy` (which results post), `notify` + `notifyUserId` (who is pinged).
// - A FAILURE: `failureDelivery` (where the notice goes) + `failureThread` / `failureWebhook`, and
//   `failurePing` + `failurePingUserId` (who is pinged).
//
// "owner" in a ping is resolved at post time to the automation's CURRENT owner (`createdBy`), so
// handing an automation to someone else moves its pings with it. Rows written before these fields
// existed keep their behavior: no `failureDelivery` reads from the old `failureNotify` boolean
// (true → the run's own thread, false → nowhere) and no `failurePing` pings nobody.

export const PING_MODES = ["channel", "owner", "user", "none"] as const;
export type PingMode = (typeof PING_MODES)[number];

export const FAILURE_DESTINATIONS = ["run-thread", "channel", "thread", "dm", "webhook", "none"] as const;
export type FailureDestination = (typeof FAILURE_DESTINATIONS)[number];

export const WEBHOOK_TIMEOUT_MS = 10_000;
const MAX_WEBHOOK_URL = 2000;

export interface AutomationNotifyFields {
  id?: string;
  channelId?: string;
  description?: string;
  prompt?: string;
  createdBy?: string;
  delivery?: string;
  notify?: string;
  notifyUserId?: string;
  failureNotify?: boolean;
  failureDelivery?: string;
  failureThread?: string;
  failureWebhook?: string;
  failurePing?: string;
  failurePingUserId?: string;
}

/** A ping in the shape the mention renderers read: a whole conversation, one person, or nobody. */
export interface ResolvedPing { notify: "channel" | "user" | "none"; notifyUserId: string }

const isPing = (v: unknown): v is PingMode => typeof v === "string" && (PING_MODES as readonly string[]).includes(v);
const isDestination = (v: unknown): v is FailureDestination => typeof v === "string" && (FAILURE_DESTINATIONS as readonly string[]).includes(v);

/**
 * A stored person id, without the `<@…>` wrapping someone may have pasted. Only the wrapper goes:
 * a Google Chat person may be stored by email, whose `@` is part of the id.
 */
export function cleanUserId(value: unknown): string {
  const raw = String(value ?? "").trim();
  const wrapped = /^<@!?([^<>\s]+)>$/.exec(raw);
  return (wrapped ? wrapped[1] : raw.replace(/^@(?=[A-Z0-9]+$)/, "")).slice(0, 256);
}

export function resolvePing(mode: unknown, userId: unknown, ownerId: unknown): ResolvedPing {
  if (mode === "channel") return { notify: "channel", notifyUserId: "" };
  const person = mode === "owner" ? cleanUserId(ownerId) : mode === "user" ? cleanUserId(userId) : "";
  return person ? { notify: "user", notifyUserId: person } : { notify: "none", notifyUserId: "" };
}

/** Who a posted result (and the "Running" announcement) pings. Unset = the whole conversation. */
export function resultPing(s: AutomationNotifyFields): ResolvedPing {
  return resolvePing(s.notify || "channel", s.notifyUserId, s.createdBy);
}

/** Who a failure notice pings. Unset = nobody (the behavior before this setting existed). */
export function failurePingOf(s: AutomationNotifyFields): ResolvedPing {
  return resolvePing(isPing(s.failurePing) ? s.failurePing : "none", s.failurePingUserId, s.createdBy);
}

export function failureDestination(s: AutomationNotifyFields): FailureDestination {
  if (isDestination(s.failureDelivery)) return s.failureDelivery;
  return s.failureNotify === false ? "none" : "run-thread";
}

/** The webhook's host, for every listing: the full URL may carry a token and is never echoed. */
export function webhookHost(url: unknown): string {
  try { return url ? new URL(String(url)).host : ""; } catch { return ""; }
}

// ── a webhook the agent asks for ───────────────────────────────────────────────────────────
// A failure webhook is POSTed by the DAEMON, outside the channel's egress proxy and its network
// switch, so its destination is a person's decision. The agent's create_schedule and
// update_schedule tools ask a card (src/mcp/gateway-server.js) whenever a call would SAVE a URL the
// automation does not already hold; the Automations page and the admin console are a person's own
// action and ask nothing. Turning webhook delivery on needs a saved URL (buildNotifyPatch), and
// leaving the URL alone, switching delivery away or an empty value (which keeps the saved URL)
// saves no new destination.

/** The URL this call would newly save as the automation's failure webhook, or "" when it saves none. */
export function newFailureWebhook(current: Pick<AutomationNotifyFields, "failureWebhook"> | null | undefined, requested: unknown): string {
  const url = typeof requested === "string" ? requested.trim() : "";
  if (!url) return "";
  return String(current?.failureWebhook ?? "").trim() === url ? "" : url;
}

/**
 * The approval card's text for a new failure webhook: the destination first (scheme, host and
 * path), never a query string or sign-in details (either may carry a token; the card says they
 * exist, and says when the path is shortened), then the automation's name.
 */
export function failureWebhookCard(url: string, name: unknown): string {
  let where = "";
  let extras: string[] = [];
  try {
    const parsed = new URL(url);
    const hidden = parsed.pathname.length - 500;
    const pathname = hidden > 0 ? `${parsed.pathname.slice(0, 500)}…` : parsed.pathname;
    where = `${parsed.protocol}//${parsed.host}${pathname}`.replace(/`/g, "%60");
    extras = [hidden > 0 ? `${hidden} more characters of the path` : "", parsed.search ? "a query string" : "", parsed.username || parsed.password ? "sign-in details" : ""].filter(Boolean);
  } catch {
    where = "an invalid URL (the call will be rejected)";
  }
  // The agent chose the name: the destination comes first, and the name cannot close its own
  // quotes or open a code span to stage a second, forged destination.
  const label = String(name ?? "").replace(/["`\u201c\u201d]/g, "'").replace(/\s+/g, " ").trim().slice(0, 200) || "this automation";
  return `Send failures to the webhook \`${where}\`${extras.length ? ` (with ${extras.join(" and ")}, not shown)` : ""}, for the automation "${label}"? `
    + "Each time it fails, the gateway itself POSTs the automation's name, this conversation, its owner, the run id and the error text there, "
    + "from outside this channel's network switch, until someone changes it. A different URL asks again.";
}

// ── validation ──────────────────────────────────────────────────────────────────────────────
export interface NotifyPatchInput {
  notify?: unknown; notifyUserId?: unknown;
  failureDelivery?: unknown; failureThread?: unknown; failureWebhook?: unknown;
  failurePing?: unknown; failurePingUserId?: unknown;
}
type CheckUrl = (url: string) => Promise<unknown>;
type ValidThread = (key: string) => boolean;

/**
 * Validate the notification fields present in `body` against the automation `current`. Returns
 * `{ patch }` (only the fields to write) or `{ error }`. Never mutates `current`.
 */
export async function buildNotifyPatch(current: AutomationNotifyFields & { kind?: string; loop?: boolean }, body: NotifyPatchInput,
  { checkUrl, validThread }: { checkUrl: CheckUrl; validThread: ValidThread }): Promise<{ patch?: Record<string, unknown>; error?: string }> {
  const has = (key: string) => Object.hasOwn(body, key);
  const patch: Record<string, unknown> = {};
  if (has("notify")) {
    if (!isPing(body.notify)) return { error: "invalid notification setting" };
    patch.notify = body.notify;
  }
  if (has("notifyUserId")) {
    if (typeof body.notifyUserId !== "string") return { error: "invalid person to notify" };
    patch.notifyUserId = cleanUserId(body.notifyUserId);
  }
  if ((patch.notify ?? current.notify) === "user" && !(patch.notifyUserId ?? current.notifyUserId)) return { error: "choose a person to notify" };

  const failureFields = ["failureDelivery", "failureThread", "failureWebhook", "failurePing", "failurePingUserId"];
  if (failureFields.some(has) && (current.kind === "reminder" || current.loop)) return { error: "Failure settings are for agent tasks, not reminders or thread loops." };
  if (has("failurePing")) {
    if (!isPing(body.failurePing)) return { error: "invalid failure notification setting" };
    patch.failurePing = body.failurePing;
  }
  if (has("failurePingUserId")) {
    if (typeof body.failurePingUserId !== "string") return { error: "invalid person to notify about failures" };
    patch.failurePingUserId = cleanUserId(body.failurePingUserId);
  }
  if ((patch.failurePing ?? current.failurePing) === "user" && !(patch.failurePingUserId ?? current.failurePingUserId)) return { error: "choose a person to notify about failures" };
  if (has("failureDelivery")) {
    if (!isDestination(body.failureDelivery)) return { error: "invalid failure destination" };
    patch.failureDelivery = body.failureDelivery;
    // The old boolean stays in step, so older readers (and the result-policy rule) agree.
    patch.failureNotify = body.failureDelivery !== "none";
  }
  if (has("failureThread")) {
    if (typeof body.failureThread !== "string" || body.failureThread.length > 500 || /[\r\n\x00]/.test(body.failureThread)) return { error: "enter a valid failure thread ID" };
    patch.failureThread = body.failureThread.trim();
  }
  if (has("failureWebhook")) {
    if (typeof body.failureWebhook !== "string" || body.failureWebhook.length > MAX_WEBHOOK_URL) return { error: "enter a valid webhook URL" };
    const url = body.failureWebhook.trim();
    // Empty keeps the saved URL: the page never receives it back, so it cannot resend it.
    if (url) {
      try { await checkUrl(url); }
      catch (error) { return { error: `The failure webhook ${error instanceof Error ? error.message : "is not allowed"}.` }; }
      patch.failureWebhook = url;
    }
  }
  const destination = failureDestination({ ...current, ...patch } as AutomationNotifyFields);
  if (destination === "thread") {
    const key = String(patch.failureThread ?? current.failureThread ?? "");
    if (!key || !validThread(key)) return { error: "Posting failures in an existing thread needs a valid thread ID in THIS conversation." };
  }
  if (destination === "webhook" && !(patch.failureWebhook ?? current.failureWebhook)) return { error: "enter the webhook URL failures are sent to" };
  return { patch };
}

// ── delivery ────────────────────────────────────────────────────────────────────────────────
export interface FailureNotice {
  /** Slack mrkdwn text. */
  slack: string;
  /** Standard Markdown for every other surface (defaults to `slack`). */
  markdown?: string;
  /** The thread the failed run posted in, if any (the default destination). */
  runThread?: string;
  runId?: string;
  error?: string;
}

export interface FailureDeps {
  /** Post in the conversation. `ping` is already resolved; the poster renders it per surface. */
  post: (args: { threadKey: string; slack: string; markdown: string; ping: ResolvedPing; runThread: boolean }) => Promise<unknown>;
  /** Direct-message one person; resolves falsy when no DM could be opened. */
  dm: (userId: string, text: string) => Promise<unknown>;
  /** POST the failure to a webhook; resolves `{ ok, error? }`, never throws. */
  webhook?: (url: string, payload: Record<string, unknown>, idempotencyKey: string) => Promise<{ ok: boolean; error?: string }>;
  now?: () => Date;
}

export interface FailureOutcome { destination: FailureDestination; delivered: boolean; fallback?: "channel"; webhookError?: string }

export function failurePayload(s: AutomationNotifyFields, notice: FailureNotice, at: Date): Record<string, unknown> {
  return {
    event: "automation.failed",
    automationId: s.id || "",
    name: String(s.description || s.prompt || s.id || "").trim().slice(0, 300),
    conversationId: s.channelId || "",
    owner: s.createdBy || "",
    runId: notice.runId || null,
    error: notice.error || notice.markdown || notice.slack,
    failedAt: at.toISOString(),
  };
}

/**
 * Send one failure notice where the automation asks. A webhook that cannot be reached falls back
 * to a top-level post in the conversation, so a failure is never silently lost; a DM that cannot be
 * opened falls back the same way.
 */
export async function deliverAutomationFailure(s: AutomationNotifyFields, notice: FailureNotice, deps: FailureDeps): Promise<FailureOutcome> {
  let destination = failureDestination(s);
  // A "DM on match" task never posted failures in the conversation; only an explicit choice does.
  if (destination === "run-thread" && s.delivery === "dm-on-match" && !isDestination(s.failureDelivery)) destination = "none";
  if (destination === "none") return { destination, delivered: false };
  const markdown = notice.markdown ?? notice.slack;
  const ping = failurePingOf(s);
  let slack = notice.slack;
  let md = markdown;
  let fallback: "channel" | undefined;
  let webhookError: string | undefined;
  if (destination === "webhook") {
    const result = s.failureWebhook && deps.webhook
      ? await deps.webhook(s.failureWebhook, failurePayload(s, notice, (deps.now ?? (() => new Date()))()), notice.runId || `${s.id || "automation"}-${Date.now()}`)
      : { ok: false, error: "No webhook URL is saved." };
    if (result.ok) return { destination, delivered: true };
    webhookError = result.error || "The webhook could not be reached.";
    const note = `The failure webhook (${webhookHost(s.failureWebhook) || "no URL"}) was not reached: ${webhookError} Posted here instead.`;
    slack = `${slack}\n_${note}_`;
    md = `${md}\n\n_${note}_`;
    fallback = "channel";
  } else if (destination === "dm") {
    const owner = cleanUserId(s.createdBy);
    const sent = owner ? await deps.dm(owner, markdown).catch(() => null) : null;
    if (sent) return { destination, delivered: true };
    const note = "The owner's direct message could not be opened. Posted here instead.";
    slack = `${slack}\n_${note}_`;
    md = `${md}\n\n_${note}_`;
    fallback = "channel";
  }
  const threadKey = fallback ? "" : destination === "run-thread" ? String(notice.runThread || "") : destination === "thread" ? String(s.failureThread || "") : "";
  await deps.post({ threadKey, slack, markdown: md, ping, runThread: !fallback && destination === "run-thread" });
  return { destination, delivered: true, ...(fallback ? { fallback } : {}), ...(webhookError ? { webhookError } : {}) };
}

/** A webhook poster over the gateway's pinned public fetch (no private, loopback or metadata address). */
export function publicWebhookPoster(fetchPublic: (url: string, init: Record<string, unknown>) => Promise<{ res: { ok: boolean; status: number; body?: { cancel?: () => Promise<unknown> } | null } }>) {
  return async (url: string, payload: Record<string, unknown>, idempotencyKey: string): Promise<{ ok: boolean; error?: string }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
    try {
      const { res } = await fetchPublic(url, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
        body: JSON.stringify(payload), signal: controller.signal });
      await res.body?.cancel?.().catch(() => {});
      return res.ok ? { ok: true } : { ok: false, error: `It answered HTTP ${res.status}.` };
    } catch {
      return { ok: false, error: controller.signal.aborted ? `It did not answer within ${WEBHOOK_TIMEOUT_MS / 1000} seconds.` : "It could not be reached." };
    } finally {
      clearTimeout(timer);
    }
  };
}

// ── people ──────────────────────────────────────────────────────────────────────────────────
export interface PersonOption { id: string; name: string; platform: string; isAdmin: boolean }

/**
 * The people an automation can name (owner, a person to ping): approved users and admins with a
 * known name, grouped by chat system so a Slack automation never offers a Teams account.
 */
export function peopleDirectory(users: Record<string, { name?: string; approved?: boolean; isAdmin?: boolean; platform?: string }>,
  { isPlatform, defaultPlatform, skip }: { isPlatform: (v: unknown) => boolean; defaultPlatform: string; skip?: (id: string) => boolean }): Record<string, PersonOption[]> {
  const out: Record<string, PersonOption[]> = {};
  for (const [id, u] of Object.entries(users || {})) {
    if (!u || !(u.approved || u.isAdmin) || skip?.(id)) continue;
    const name = String(u.name || "").trim();
    if (!name) continue;
    const platform = isPlatform(u.platform) ? String(u.platform) : defaultPlatform;
    (out[platform] ??= []).push({ id, name, platform, isAdmin: Boolean(u.isAdmin) });
  }
  for (const list of Object.values(out)) list.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}
