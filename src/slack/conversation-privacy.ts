// Whether a Slack conversation may be named to someone who is not in it: only a channel Slack
// itself reports as PUBLIC right now. The stored `type` alone is never that proof. Rows written
// before the kind was read from Slack (and a channel converted to private since) can say
// "channel" for a private conversation, and showing its name on the strength of that row is
// exactly what a non-member must never see. Every Slack listing that skips the membership check
// for a public channel (App Home's Channels tab, the Activity and conversation-service access in
// ./home-threads.js) asks here first; anything this does not confirm takes the membership path.
//
// Cost: one paged `users.conversations` listing of the public channels the app is in, cached per
// client, confirms every public row of a page at once. Only a row stored as public that the
// listing does not hold is asked of `conversations.info` (cached too), and when Slack answers
// with a private kind the stored type is corrected through the store, so that row takes the
// membership path from then on without asking again. A lookup that fails confirms nothing.
import { getChannelEntry, upsertChannelEntry } from "../config/store.js";

/** The stored spellings of a public channel: message events say "channel", membership events "C". */
const STORED_PUBLIC_TYPES = new Set(["channel", "C"]);
export const PUBLIC_LISTING_TTL_MS = 5 * 60 * 1000;
export const CONVERSATION_KIND_TTL_MS = 10 * 60 * 1000;
// A failed kind lookup is remembered briefly, so a page of unreadable rows does not ask again on
// every open; it still confirms nothing.
const FAILED_KIND_TTL_MS = 60 * 1000;
const LISTING_PAGE_SIZE = 200;
const LISTING_PAGE_LIMIT = 25;

type Kind = "channel" | "group" | "mpim" | "im" | "";
type SlackChannelInfo = { id?: string; is_im?: boolean; is_mpim?: boolean; is_private?: boolean };
type PrivacyClient = {
  users?: { conversations?: (args: Record<string, unknown>) => Promise<{ ok?: boolean; channels?: { id?: string }[]; response_metadata?: { next_cursor?: string } }> };
  conversations?: { info?: (args: Record<string, unknown>) => Promise<{ ok?: boolean; channel?: SlackChannelInfo }> };
};
type Timed<T> = { at: number; ttl: number; value: T } | { pending: Promise<T> };
type ClientCache = { listing?: Timed<Set<string> | null>; kinds: Map<string, Timed<Kind>> };

let caches = new WeakMap<object, ClientCache>();

/** Forget every cached answer (tests, and a reconnected app starts empty anyway: keyed by client). */
export function resetConversationPrivacyCache(): void { caches = new WeakMap(); }

/** True when the stored row CLAIMS a public channel; only a claim is ever confirmed. */
export function storedAsPublic(entry: { type?: unknown } | null | undefined): boolean {
  return STORED_PUBLIC_TYPES.has(String(entry?.type ?? ""));
}

function cacheOf(client: object): ClientCache {
  let cache = caches.get(client);
  if (!cache) { cache = { kinds: new Map() }; caches.set(client, cache); }
  return cache;
}

async function remembered<T>(slot: Timed<T> | undefined, store: (value: Timed<T>) => void, read: () => Promise<{ value: T; ttl: number }>, now: () => number): Promise<T> {
  if (slot && "pending" in slot) return slot.pending;
  if (slot && now() - slot.at <= slot.ttl) return slot.value;
  const pending = read().then(({ value, ttl }) => { store({ at: now(), ttl, value }); return value; });
  store({ pending });
  return pending;
}

// The public channels the app is a member of, from its own listing; null when it could not be
// read whole (the caller then asks a row on its own).
async function publicListing(client: PrivacyClient, now: () => number): Promise<Set<string> | null> {
  const cache = cacheOf(client);
  return remembered(cache.listing, (v) => { cache.listing = v; }, async () => {
    const list = client.users?.conversations;
    if (typeof list !== "function") return { value: null, ttl: FAILED_KIND_TTL_MS };
    try {
      const ids = new Set<string>();
      let cursor = "";
      for (let page = 0; page < LISTING_PAGE_LIMIT; page++) {
        const response = await list.call(client.users, { types: "public_channel", exclude_archived: true, limit: LISTING_PAGE_SIZE, ...(cursor ? { cursor } : {}) });
        if (response?.ok === false) return { value: null, ttl: FAILED_KIND_TTL_MS };
        for (const channel of response?.channels ?? []) if (channel?.id) ids.add(channel.id);
        cursor = response?.response_metadata?.next_cursor || "";
        if (!cursor) return { value: ids, ttl: PUBLIC_LISTING_TTL_MS };
      }
      return { value: null, ttl: PUBLIC_LISTING_TTL_MS }; // too long to read whole: ask per row
    } catch {
      return { value: null, ttl: FAILED_KIND_TTL_MS };
    }
  }, now);
}

function kindOf(channel: SlackChannelInfo | undefined): Kind {
  if (!channel) return "";
  if (channel.is_im === true) return "im";
  if (channel.is_mpim === true) return "mpim";
  if (channel.is_private === true) return "group";
  if (channel.is_private === false) return "channel";
  return "";
}

// The conversation's kind as Slack reports it now; "" when it could not be read.
async function liveKind(client: PrivacyClient, channelId: string, now: () => number): Promise<Kind> {
  const { kinds } = cacheOf(client);
  return remembered(kinds.get(channelId), (v) => { kinds.set(channelId, v); }, async () => {
    const info = client.conversations?.info;
    if (typeof info !== "function") return { value: "" as Kind, ttl: FAILED_KIND_TTL_MS };
    try {
      const response = await info.call(client.conversations, { channel: channelId });
      const kind = response?.ok === false || (response?.channel?.id && response.channel.id !== channelId) ? "" : kindOf(response?.channel);
      return { value: kind, ttl: kind ? CONVERSATION_KIND_TTL_MS : FAILED_KIND_TTL_MS };
    } catch {
      return { value: "" as Kind, ttl: FAILED_KIND_TTL_MS };
    }
  }, now);
}

// Bring the stored row in line with what Slack said, through the store's own write: a private
// kind always (the safe direction), the public spelling only over the membership-event letter.
// Never creates a row, and never fails the listing.
async function correctStoredType(channelId: string, kind: Kind): Promise<void> {
  try {
    const stored = await getChannelEntry(channelId) as { type?: string } | null;
    if (!stored || stored.type === kind) return;
    if (kind === "group" || kind === "mpim" || (kind === "channel" && stored.type === "C")) await upsertChannelEntry(channelId, { type: kind });
  } catch { /* the next confirmation asks again */ }
}

/**
 * True only when Slack confirms that this conversation, stored as a public channel, is public
 * now: then anyone the gateway admits may see its name without a membership check. False for
 * every other row (a stored private or unknown kind, a private kind Slack reports, a lookup that
 * failed); the caller then requires membership.
 */
export async function confirmedPublicConversation(client: unknown, entry: { channelId?: string; type?: unknown } | null | undefined,
  { now = Date.now }: { now?: () => number } = {}): Promise<boolean> {
  const channelId = String(entry?.channelId || "");
  if (!channelId || !storedAsPublic(entry) || !client || typeof client !== "object") return false;
  const slack = client as PrivacyClient;
  const listing = await publicListing(slack, now);
  if (listing?.has(channelId)) {
    if (entry?.type !== "channel") await correctStoredType(channelId, "channel");
    return true;
  }
  const kind = await liveKind(slack, channelId, now);
  if (kind) await correctStoredType(channelId, kind);
  return kind === "channel";
}
