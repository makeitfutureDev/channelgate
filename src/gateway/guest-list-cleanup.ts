// One-time boot step: the names left in conversations' named-member lists of people who are no
// ChannelGate user. A conversation's named members (`allowedUsers`) and named managers
// (`managers`) admit only admins and approved users now (config/named-members.ts); an id of
// anybody else on either list is a leftover of the retired per-channel guest grant that admits
// nobody, yet still shows on the Access page as if it did.
//
// For every stored conversation, the ids on those two lists of people who are neither an
// organization admin nor an approved user are removed, through the store's audited write, with
// one `channel_meta_changed` event per conversation that changed. Nothing else is touched: not the
// pending access requests, not the access or manage policy, not the exclusion list, and a record
// with nothing to remove is not written at all (it stays byte-identical). A record that cannot be
// read is skipped and logged; the pass never fails a boot. Done once, flagged in `_meta`.
import { logChannelPolicyChange } from "../config/channel-audit.js";
import { channelMetaRows, notApprovedUserIds, patchChannelMeta } from "../config/store.js";
import { metaGet, metaSet } from "../db/index.js";

export const GUEST_LIST_CLEANUP_FLAG = "guest_list_cleanup_v1";
/** The lists the cleanup reads; every other key of a record is left as it is. */
export const CLEANED_LISTS = ["allowedUsers", "managers"] as const;
const SOURCE = "guest-list-cleanup";
const ACTOR = "gateway";

type Meta = Record<string, unknown>;
type Log = { warn(message: string): void; log(message: string): void };
const rows = channelMetaRows as () => { slug: string; data: string }[];
const notApproved = notApprovedUserIds as (ids: string[]) => string[];
const patch = patchChannelMeta as (slug: string, update: (current: Meta | null) => Meta | null) => Promise<Meta | null>;
const audit = logChannelPolicyChange as (change: { channelId: string; slug: string; actor: string; before: Meta; after: Meta; source: string }) => Promise<unknown>;

/** The lists without the ids of people who are no ChannelGate user, or null when nothing would go. */
export function cleanedLists(meta: Meta): Partial<Record<(typeof CLEANED_LISTS)[number], string[]>> | null {
  const next: Partial<Record<(typeof CLEANED_LISTS)[number], string[]>> = {};
  for (const key of CLEANED_LISTS) {
    const list = meta[key];
    if (!Array.isArray(list) || !list.length) continue;
    const gone = new Set(notApproved(list.filter((id): id is string => typeof id === "string")));
    if (!gone.size) continue;
    next[key] = list.filter((id) => !gone.has(id as string)) as string[];
  }
  return Object.keys(next).length ? next : null;
}

/** Run the pass once. Returns what it did; never throws. */
export async function cleanGuestLists({ log = console as Log }: { log?: Log } = {}): Promise<{ ran: boolean; changed: string[]; skipped: string[] }> {
  const result = { ran: false, changed: [] as string[], skipped: [] as string[] };
  try {
    if (metaGet(GUEST_LIST_CLEANUP_FLAG)) return result;
    result.ran = true;
    for (const row of rows()) {
      let stored: Meta | null = null;
      try {
        const parsed = JSON.parse(row.data);
        stored = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Meta : null;
      } catch { stored = null; }
      if (!stored) {
        result.skipped.push(row.slug);
        log.warn(`[gateway] guest-list cleanup skipped conversation ${row.slug}: its stored record cannot be read`);
        continue;
      }
      if (!cleanedLists(stored)) continue;
      try {
        let before: Meta | null = null;
        // Judged again inside the write, on the record being replaced.
        const after = await patch(row.slug, (current) => {
          if (!current) return null;
          const next = cleanedLists(current);
          if (!next) return null;
          before = structuredClone(current);
          return next;
        });
        if (!after || !before) continue;
        await audit({ channelId: String((after as Meta).channelId || ""), slug: row.slug, actor: ACTOR, before, after, source: SOURCE });
        result.changed.push(row.slug);
      } catch (error) {
        result.skipped.push(row.slug);
        log.warn(`[gateway] guest-list cleanup skipped conversation ${row.slug}: ${(error as Error)?.message || error}`);
      }
    }
    metaSet(GUEST_LIST_CLEANUP_FLAG, new Date().toISOString());
    if (result.changed.length) log.log(`[gateway] guest-list cleanup removed people who are no ChannelGate user from ${result.changed.length} conversation(s)`);
  } catch (error) {
    log.warn(`[gateway] guest-list cleanup did not run: ${(error as Error)?.message || error}`);
  }
  return result;
}
