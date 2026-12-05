// Teams onboarding: Slack has App Home; Teams has no equivalent surface, so a person who installs
// the app in personal scope gets ONE concise welcome message in that personal chat.
//
// The welcome is read from the same authorization every message uses — it describes what the
// person can already do, and never changes it:
//   • admins and approved people: what to do here, and where else it works;
//   • everyone else: that they are not approved yet and how to get approved. Nothing is granted —
//     not approval, not a place on a channel's list, not a channel.
//
// Exactly once per person per bot: the claim is a durable row (inbound_events, its own namespace,
// keyed by the person's Bot Framework id), taken atomically before the post and released again if
// the post fails, so the personal-scope `installationUpdate` and the `conversationUpdate` that
// arrive together — or a reinstall next month — never produce a second welcome.
import { getDb } from "../../db/index.js";
import { isAdmin, isApproved } from "../../config/store.js";
import { logEvent } from "../../util/logger.js";
import type { LifecycleEvent } from "./membership.ts";

export const WELCOME_EVENT = "teams_welcome_sent";

export interface WelcomeAudience { admin: boolean; approved: boolean; name?: string }

// Concise on purpose: the full guide is /help.
export function welcomeText({ admin, approved, name: rawName = "" }: WelcomeAudience): string {
  // A display name is text, never formatting or a link.
  const name = String(rawName).replace(/[*_`~<>[\]()#|\\]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
  const hello = `👋 Hi${name ? ` ${name}` : ""}, I'm ChannelGate — an agent that works on your requests in its own workspace.`;
  if (admin || approved) {
    return [
      hello,
      admin ? "You're an **administrator**, so you can use me everywhere I'm installed and manage access in the admin UI." : "You're **approved**, so you can use me right away.",
      "**Here** — just send a request; no mention needed. Attach a file or a voice note if it helps.",
      "**Channels and group chats** — add the app there, then `@mention` me with your request. A conversation's own access setting decides who may use me in it.",
      "Type `/help` for commands, `/settings` for this conversation's settings and `/model` to choose the harness.",
    ].join("\n\n");
  }
  return [
    hello,
    "You're **not approved** to use ChannelGate yet, so I won't run requests from you.",
    "To get access, ask a ChannelGate administrator to approve you in the admin UI (**Users**). You're already listed there under your Teams name, and installing the app did not change your access.",
    "Once you're approved, send me a request here — no mention needed.",
  ].join("\n\n");
}

export function welcomeNamespace(appId: string): string { return `msteams-onboarding:${appId}`; }

// Atomic once-per-person claim. True only for the caller that inserted the row.
export function claimWelcome(appId: string, userId: string, conversationId: string, now = Date.now()): boolean {
  const result = getDb().prepare("INSERT OR IGNORE INTO inbound_events(namespace, event_id, conversation_id, status, created_ms, owner, data) VALUES (?, ?, ?, 'done', ?, '', '{}')")
    .run(welcomeNamespace(appId), userId, conversationId, now);
  return Number(result.changes) === 1;
}
export function releaseWelcome(appId: string, userId: string): void {
  getDb().prepare("DELETE FROM inbound_events WHERE namespace = ? AND event_id = ?").run(welcomeNamespace(appId), userId);
}
export function welcomed(appId: string, userId: string): boolean {
  return Boolean(getDb().prepare("SELECT 1 FROM inbound_events WHERE namespace = ? AND event_id = ?").get(welcomeNamespace(appId), userId));
}

// The personal-scope install (or the bot joining a personal chat) by a real Teams person.
export function wantsWelcome(event: LifecycleEvent | null): event is LifecycleEvent {
  return Boolean(event && event.scope === "personal" && event.actorId && (event.kind === "installed" || event.kind === "bot-added"));
}

export interface WelcomeDeps {
  appId: string;
  post: (message: { conversationId: string; text: string }) => Promise<unknown>;
  audience?: (userId: string) => Promise<WelcomeAudience>;
  log?: typeof logEvent;
}

export async function sendWelcome(event: LifecycleEvent, { appId, post, audience, log = logEvent }: WelcomeDeps): Promise<"sent" | "already" | "skipped" | "failed"> {
  if (!wantsWelcome(event) || !appId) return "skipped";
  if (!claimWelcome(appId, event.actorId, event.conversationId)) return "already";
  try {
    const who = audience ? await audience(event.actorId)
      : { admin: await isAdmin(event.actorId), approved: await isApproved(event.actorId) };
    // The personal chat the install arrived in IS the person's 1:1 chat with the bot.
    await post({ conversationId: event.nativeId, text: welcomeText({ ...who, name: who.name || event.actorName }) });
    await log(WELCOME_EVENT, { channel: event.conversationId, author: event.actorId, platform: "msteams", approved: who.approved || who.admin });
    return "sent";
  } catch {
    // Not delivered: let the next install or personal-chat event try again.
    try { releaseWelcome(appId, event.actorId); } catch { /* the claim stays; no duplicate either way */ }
    return "failed";
  }
}
