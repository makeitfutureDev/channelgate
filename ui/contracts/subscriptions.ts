// The subscription usage both dashboards show (type-only): GET /activity/<id>/api/subscriptions and
// the admin GET /api/subscriptions answer this list (src/gateway/subscription-usage.js reads it; an
// organization administrator's answer also carries each license's `defaults` from
// src/gateway/default-license.ts). Make default answers MakeDefaultAnswer. Every field a page
// reads is checked again in ui/views/subscriptions.ts, so an older or partial answer renders
// rather than breaks.

/** One usage window of a subscription ("Weekly", "5 hours", …). */
export interface SubscriptionWindow {
  id?: string;
  label: string;
  /** 0 to 100. */
  usedPercent: number;
  /** ISO time, or null when the provider did not say. */
  resetsAt?: string | null;
}

/** One reset credit the account holds. */
export interface SubscriptionResetCredit {
  label?: string;
  expiresAt?: string | null;
  remaining?: number;
  paused?: boolean;
  usableNow?: boolean;
}

/** A conversation that keeps its own license when the default changes. */
export interface HardcodedConversation {
  channelId: string;
  name: string;
  isDM: boolean;
  /** The conversation's chat system id. */
  platform: string;
  /** The chat system's name, when the answer declares it (today's gateways do not; older answers never). */
  platformLabel?: string;
  /** Pinned threads in it (thread lists only). */
  threads?: number;
}

/** An administrator's facts about one license: is it the default, and where is it hard-coded. */
export interface SubscriptionDefaults {
  isDefault: boolean;
  canBeDefault: boolean;
  /** Why it cannot be the default ("" when it can). */
  why: string;
  channels: HardcodedConversation[];
  threads: number;
  threadChannels: HardcodedConversation[];
}

export type SubscriptionStatus = "ok" | "expired" | "not-connected" | "api-key" | "unavailable" | "unsupported";

export interface SubscriptionRow {
  /** The license id (the engine id). */
  provider: string;
  /** The harness the license belongs to ("claude", "codex", …). */
  harness: string;
  /** "subscription", "api-key" or "unsupported"; older answers may omit it. */
  kind?: string;
  status: SubscriptionStatus | string;
  name: string;
  plan?: string;
  message?: string;
  account?: { email?: string; workspace?: string } | null;
  windows: SubscriptionWindow[];
  resetCredits?: { available: number; resets?: SubscriptionResetCredit[] } | null;
  expiresAt?: string | null;
  checkedAt?: string | null;
  updatedAt?: string | null;
  stale?: boolean;
  /** An organization administrator's answer only. */
  defaults?: SubscriptionDefaults | null;
}

export interface SubscriptionList {
  subscriptions: SubscriptionRow[];
  refreshAfterSeconds?: number;
  /** An organization administrator's answer only. */
  canManageDefaults?: boolean;
}

/** What Make default answers. */
export interface MakeDefaultAnswer {
  ok?: boolean;
  engine?: string;
  previous?: string;
  threadsMoving?: number;
}
