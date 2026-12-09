// What needs the person on Activity → Settings: the red badges on the top navigation's Settings
// item and on the Settings menu (GET /activity/<session>/api/settings/attention). It counts only
// what the person can already see and act on, read through the same readers the Settings page
// uses, and decides nothing:
//
//   - your connections: your own application accounts (composio-user) whose sign-in lapsed and
//     that you can sign in again: the accounts Settings → Connections offers Reconnect for
//     (`canReconnect`, the same reader as GET …/api/connections);
//   - a conversation's connections: in each conversation you may change the shared connections of
//     (the Channels list's `can.connections`, not a direct message, not one sharing another's
//     setup), the conversation's own accounts (composio-agent) whose status is lapsed (expired,
//     failed, inactive or revoked: `isReconnectable`, the statuses the reconnect flow treats as
//     lapsed), read with the conversation Connections section's own reader;
//   - a conversation's skills: the skill requests waiting for approval there (the "Waiting for
//     approval" card) that the person can decide: those its members decide (the person is one:
//     the list holds only conversations they are a live member of) and, for an organization
//     admin, those an organization admin decides.
//
// Composio is asked at most once per account or conversation every five minutes (a short cache,
// a few conversations at a time and at most 24 per answer); an account list that could not be
// read counts nothing. The whole answer is kept a minute per person. When Settings itself reads
// your connections or a conversation's (GET …/api/connections, …/api/channels/<id>/apps), that
// fresh list replaces the kept count, so the badge follows a reconnect as soon as the page
// shows it.
import { Router, type Request, type RequestHandler, type Response } from "express";
import { getChannelEntry, getChannelMeta } from "../config/store.js";
import { activityConnectionInventory } from "../gateway/activity-connections.js";
import { setupChannels } from "../gateway/channels-view.ts";
import { loadComposioInventory } from "../gateway/composio-inventory.js";
import { isReconnectable } from "../gateway/connection-reconnect.ts";
import { pendingSkillApprovals } from "../gateway/skills-view.js";
import type { PersonAccess } from "../platforms/conversation-surface.ts";
import type { SettingsAttention } from "../../ui/contracts/attention.ts";

type Session = { ownerId: string; teamId?: string };

/** What the Activity router hands over: its own session check. */
export interface ActivityAttentionPage {
  context(req: Request): Promise<{ session: Session; client: unknown }>;
  access(session: Session, client: unknown): Promise<PersonAccess>;
  unavailable(res: Response, status?: number): unknown;
}

export interface ActivityAttentionDeps {
  conversations?: typeof setupChannels;
  ownInventory?: (input: { ownerId: string; teamId: string }) => Promise<unknown>;
  channelInventory?: (input: { kind: "channel"; id: string; record: Record<string, unknown> }) => Promise<unknown>;
  pending?: (input: { channelSlug: string; channelId: string }) => Promise<{ decider?: string }[]>;
  now?: () => number;
}

// How long an answer, and one account's or conversation's inventory, is kept.
const ANSWER_MS = 60_000;
const INVENTORY_MS = 5 * 60_000;
// At most this many conversations' accounts are read for one answer, this many at a time.
const MAX_INVENTORIES = 24;
const AT_ONCE = 4;
const MAX_CACHED = 500;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const accountsOf = (value: unknown): Record<string, unknown>[] => (isRecord(value) && Array.isArray(value.accounts) ? value.accounts.filter(isRecord) : []);

/** Your own accounts that Settings → Connections offers a new sign-in for. */
export const ownLapsed = (inventory: unknown): number => accountsOf(inventory).filter(account => account.canReconnect === true).length;
/** A conversation's own accounts whose sign-in lapsed. */
export const channelLapsed = (inventory: unknown): number => accountsOf(inventory).filter(account => isReconnectable(account.status)).length;
/** The waiting skill requests the person can decide: their conversation's own, and an admin's when they are one. */
export const decidable = (pending: readonly { decider?: string }[], admin: boolean): number =>
  pending.filter(item => item.decider === "here" || (admin && item.decider === "admin")).length;

class Expiring<T> {
  private readonly entries = new Map<string, { at: number; value: Promise<T> }>();
  private readonly ttl: number;
  private readonly now: () => number;
  constructor(ttl: number, now: () => number) { this.ttl = ttl; this.now = now; }
  get(key: string, load: () => Promise<T>): Promise<T> {
    const held = this.entries.get(key);
    if (held && this.now() - held.at < this.ttl) return held.value;
    return this.put(key, load());
  }
  put(key: string, value: Promise<T>): Promise<T> {
    if (this.entries.size >= MAX_CACHED && !this.entries.has(key)) this.entries.clear();
    this.entries.set(key, { at: this.now(), value });
    // A failed read is not kept.
    value.catch(() => { if (this.entries.get(key)?.value === value) this.entries.delete(key); });
    return value;
  }
  clear() { this.entries.clear(); }
}

async function inBatches<T, R>(items: readonly T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(work)));
  return out;
}

export interface SettingsAttentionService {
  /** GET /: the person's counts. */
  router: RequestHandler;
  /** The person's own inventory, just read by Settings → Connections: kept as this route's count. */
  noteOwn<T>(input: { ownerId: string; teamId?: string }, inventory: T): T;
  /** A conversation's inventory, just read by its Connections section: kept as this route's count. */
  noteChannel<T>(channelId: string, inventory: T): T;
}

export function activityAttention(page: ActivityAttentionPage, deps: ActivityAttentionDeps = {}): SettingsAttentionService {
  const router = Router({ mergeParams: true });
  const now = deps.now || Date.now;
  const conversations = deps.conversations || setupChannels;
  const ownInventory = deps.ownInventory || (activityConnectionInventory as (input: { ownerId: string; teamId: string }) => Promise<unknown>);
  const channelInventory = deps.channelInventory || (loadComposioInventory as (input: { kind: "channel"; id: string; record: Record<string, unknown> }) => Promise<unknown>);
  const pending = deps.pending || (pendingSkillApprovals as (input: { channelSlug: string; channelId: string }) => Promise<{ decider?: string }[]>);
  const answers = new Expiring<SettingsAttention>(ANSWER_MS, now);
  const inventories = new Expiring<number>(INVENTORY_MS, now);
  const ownKey = (ownerId: string, teamId: unknown) => `user\0${ownerId}\0${String(teamId || "")}`;
  const channelKey = (channelId: string) => `channel\0${channelId}`;
  // A page's own fresh read replaces the kept count; the answers built on an older one go.
  const note = (key: string, count: number) => {
    void inventories.put(key, Promise.resolve(count));
    answers.clear();
  };

  const count = async (session: Session, client: unknown): Promise<SettingsAttention> => {
    const access = await page.access(session, client);
    const list = await conversations(access, session.ownerId);
    const teamId = String(session.teamId || "");
    const own = inventories.get(ownKey(session.ownerId, teamId), async () => ownLapsed(await ownInventory({ ownerId: session.ownerId, teamId })))
      .catch(() => 0);
    const checked = new Set(list.filter(channel => !channel.personal && !channel.linked && channel.can.connections).slice(0, MAX_INVENTORIES));
    const lapsed = new Map<string, number>();
    const skills = new Map<string, number>();
    await inBatches(list, AT_ONCE, async channel => {
      const entry = await getChannelEntry(channel.channelId).catch(() => null) as { slug?: string } | null;
      if (!entry?.slug) return;
      if (checked.has(channel)) {
        const meta = (await getChannelMeta(entry.slug).catch(() => null)) as Record<string, unknown> | null;
        const record = { ...entry, ...meta, isDM: false };
        lapsed.set(channel.channelId, await inventories.get(channelKey(channel.channelId), async () => channelLapsed(await channelInventory({ kind: "channel", id: channel.channelId, record })))
          .catch(() => 0));
      }
      skills.set(channel.channelId, decidable(await pending({ channelSlug: entry.slug, channelId: channel.channelId }).catch(() => []), channel.can.admin));
    });
    const channels = list.map(channel => ({ channelId: channel.channelId, connections: lapsed.get(channel.channelId) ?? 0, skills: skills.get(channel.channelId) ?? 0 }))
      .filter(channel => channel.connections || channel.skills);
    const you = { connections: await own, skills: 0 };
    return { you, channels, total: you.connections + you.skills + channels.reduce((sum, channel) => sum + channel.connections + channel.skills, 0) };
  };

  router.get("/", async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    try {
      const { session, client } = await page.context(req);
      const answer = await answers.get(`${session.ownerId}\0${String(session.teamId || "")}`, () => count(session, client));
      // The session is asked again before anything leaves.
      await page.context(req);
      res.json(answer);
    } catch (error) { page.unavailable(res, (error as { status?: number })?.status || 503); }
  });
  return {
    router,
    noteOwn(input, inventory) {
      if (isRecord(inventory) && inventory.state === "ready") note(ownKey(input.ownerId, input.teamId), ownLapsed(inventory));
      return inventory;
    },
    noteChannel(channelId, inventory) {
      if (isRecord(inventory) && inventory.state === "ready") note(channelKey(channelId), channelLapsed(inventory));
      return inventory;
    },
  };
}
