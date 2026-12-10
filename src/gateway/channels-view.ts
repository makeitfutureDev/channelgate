// Activity → Channels: the conversations one person may set up, and what one of them is set up
// with, read for the page (src/web/activity-channels.ts). Reads only: every write goes through
// the door, which asks the rule each setting already has.
//
// A conversation is listed for the account the person holds on its chat system
// (dashboard-viewers.ts): the Activity access rule, a direct message only for its own person.
// What the person may CHANGE there is said per conversation from the same functions the writes
// ask (`canManage`, `canManageChannelConnections`, the account's live admin flag), so the page
// offers a control exactly where a change would be accepted. The flags are a courtesy: a write
// asks again.
//
// Nothing here returns a secret's value: a variable is its name, kind and last four characters, a
// server its address and the last four characters of its token, a mailbox its hosts.
import { listChannelEnv, MAX_CHANNEL_ENV_VARS } from "../config/channel-env.js";
import type { ChannelSettings } from "../config/channel-settings.ts";
import { getComposioMode, getEmailAccountsEnabled, getOrgAccessGrants } from "../config/settings.js";
import { getChannelMeta, getUser, isAdmin, isApproved, listChannels } from "../config/store.js";
import { activityChannelName, isActivityDM } from "./activity-names.ts";
import { canManageChannelConnections } from "./channel-connections.ts";
import { connectionListRows, oneConnectionList } from "./connection-selection.ts";
import { CUSTOM_MCP_LIMIT, listCustomMcps } from "./custom-mcps.js";
import { conversationViewers, isLiveMember, type ConversationViewers } from "./dashboard-viewers.ts";
import { effectiveMeta as effectiveMetaJs } from "./effective-meta.js";
import { EMAIL_ACCOUNT_LIMIT, listEmailAccounts } from "./email-accounts.js";
import { canManage as canManageJs } from "./modes.js";
import { channelSkillGrants } from "./skills/templates.js";
import type { PersonAccess } from "../platforms/conversation-surface.ts";
import { platformOfConversation } from "../platforms/ids.js";
import { platformLabel } from "../platforms/registry.js";

type Meta = ChannelSettings & Record<string, any>;
type Entry = { channelId: string; slug: string; name?: string; isDM?: unknown; type?: unknown };
type Roles = { authorId: string; isAdminUser: boolean; isApprovedUser: boolean };
const effectiveMeta = effectiveMetaJs as (meta: Meta) => Meta;
const canManage = canManageJs as (meta: Meta, roles: Roles) => boolean;

/** A conversation as the account that opened it (automations-view.js checkedConversation). */
export interface OpenedConversation { entry: Entry; access: PersonAccess; userId: string }

/** What the account may change in one conversation. */
export interface ChannelAbilities {
  /** Access, the agent's description, the conversation's own servers and mailboxes. */
  manage: boolean;
  /** The shared application account and the Make toolbox. */
  connections: boolean;
  /** An organization admin: mode and options, the catalog's connections. */
  admin: boolean;
}

export interface ChannelSummary {
  channelId: string;
  name: string;
  /** The person's own direct messages with the agent. */
  personal: boolean;
  /** It shares another conversation's setup, changed there. */
  linked: boolean;
  skills: number;
  can: ChannelAbilities;
  /** The chat system it is on: its id (for a neutral mark) and its declared label. */
  platform: string;
  platformLabel: string;
}

/** The account's standing, from the gateway's own user records as they are now. */
/** The account's live standing, as the authority checks read it. */
export async function rolesOf(userId: string): Promise<Roles> {
  return { authorId: userId, isAdminUser: Boolean(await isAdmin(userId)), isApprovedUser: Boolean(await isApproved(userId)) };
}

function abilities(meta: Meta, roles: Roles): ChannelAbilities {
  return { manage: canManage(meta, roles), connections: canManageChannelConnections(meta, roles), admin: roles.isAdminUser };
}

// The chat system a conversation is on, as the page shows it.
function platformOf(entry: Entry): { platform: string; platformLabel: string } {
  const platform = String(platformOfConversation(entry.channelId) || "");
  return { platform, platformLabel: String(platformLabel(platform) || "") };
}

async function nameOf(entry: Entry, suffix = ""): Promise<string> {
  const dm = isActivityDM(entry);
  return `${dm ? "Your direct messages" : `#${String(await activityChannelName(entry)).replace(/^#+/, "")}`}${suffix}`;
}

export { isLiveMember };

/** Every conversation the person may set up: their own direct messages first, then by name. */
export async function setupChannels(access: PersonAccess, userId: string, { viewers }: { viewers?: ConversationViewers } = {}): Promise<ChannelSummary[]> {
  const rows: ChannelSummary[] = [];
  const who = viewers || await conversationViewers(access, userId);
  const entries = await listChannels() as Entry[];
  const roles = new Map<string, Promise<Roles>>();
  const standing = (id: string) => { if (!roles.has(id)) roles.set(id, rolesOf(id)); return roles.get(id)!; };
  // Membership checks for private conversations are chat-system calls: a few at a time.
  for (let i = 0; i < entries.length; i += 8) {
    const batch = await Promise.all(entries.slice(i, i + 8).map(async (entry): Promise<ChannelSummary | null> => {
      const viewer = await who.in(entry, { list: true });
      if (!viewer || !await isLiveMember(viewer.access, entry, { list: true })) return null;
      const meta = ((await getChannelMeta(entry.slug)) || {}) as Meta;
      const dm = isActivityDM(entry);
      if (dm && meta.dmUserId && meta.dmUserId !== viewer.userId) return null; // only the viewer's OWN direct messages
      return {
        channelId: entry.channelId, name: await nameOf(entry, who.suffix(entry)), personal: dm, linked: Boolean(meta.workspaceLink),
        skills: channelSkillGrants(effectiveMeta({ ...meta, channelId: entry.channelId })).length,
        can: abilities(meta, await standing(viewer.userId)),
        ...platformOf(entry),
      };
    }));
    rows.push(...batch.filter((row): row is ChannelSummary => row !== null));
  }
  return rows.sort((a, b) => Number(b.personal) - Number(a.personal) || a.name.localeCompare(b.name));
}

/**
 * A conversation's variable. `setBy` is the stored setter (a bare chat user id, or a label such as
 * "admin UI"); `setByName` that person's name from the gateway's user records, "" when none.
 */
export interface ChannelVariable { name: string; exposure: string; hosts: string[]; last4: string; provider: string; setBy: string; setByName: string; setAt: number | string }
export interface ChannelServer { name: string; serverName: string; url: string; authType: string; tokenLast4: string; headers: number; queryParams: number; setAt: number | string }
export interface ChannelMailbox { name: string; address: string; displayName: string; imap: unknown; smtp: unknown; sendEnabled: boolean; verifiedAt: string }
export interface CatalogConnection {
  key: string;
  name: string;
  description: string;
  /** On for this conversation: picked here, or granted to the whole organization. */
  on: boolean;
  /** Granted to the whole organization: on everywhere, changed by an admin in the admin dashboard. */
  organization: boolean;
  /** An admin can switch it here. */
  selectable: boolean;
  /** Why it cannot be switched on, in words; "" when it can. */
  reason: string;
  note: string;
}

export interface ChannelSetup extends ChannelSummary {
  /** The conversation whose setup this one shares, by name; null for one with its own. */
  sharedWith: string | null;
  /** A direct message that follows the organization's default setup. */
  followsDefault: boolean;
  variables: ChannelVariable[];
  variableLimit: number;
  mcps: { limit: number; servers: ChannelServer[] };
  connections: {
    composioMode: "sdk" | "personal";
    composio: { configured: boolean; last4: string; label: string };
    make: { configured: boolean; url: string; keyLast4: string };
    email: ChannelMailbox[];
    emailLimit: number;
    /** The catalog's connections: what is on, and for an admin what could be switched on. */
    catalog: CatalogConnection[];
  };
}

const last4 = (value: unknown): string => (typeof value === "string" && value.length >= 12 ? value.slice(-4) : "");
const count = (value: unknown): number => (Array.isArray(value) ? value.length : 0);

/** The conversation's variables with who set each, by name where the gateway knows the person. */
async function channelVariables(meta: Meta): Promise<ChannelVariable[]> {
  const items = listChannelEnv(meta) as Record<string, any>[];
  const names = new Map<string, string>();
  for (const id of new Set(items.map((item) => String(item.setBy || "")).filter(Boolean))) {
    names.set(id, String((await getUser(id).catch(() => null) as { name?: unknown } | null)?.name || "").slice(0, 120));
  }
  return items.map((item) => {
    const setBy = String(item.setBy || "");
    return { name: String(item.name), exposure: String(item.exposure || ""), hosts: Array.isArray(item.hosts) ? item.hosts.map(String) : [],
      last4: String(item.last4 || ""), provider: String(item.provider || ""), setBy, setByName: names.get(setBy) || "", setAt: item.setAt || 0 };
  });
}

/** What one conversation is set up with, for the account that opened it. */
export async function channelSetupView(opened: OpenedConversation): Promise<ChannelSetup> {
  const entry = opened.entry;
  const meta = ((await getChannelMeta(entry.slug)) || {}) as Meta;
  const roles = await rolesOf(opened.userId);
  const can = abilities(meta, roles);
  const dm = isActivityDM(entry);
  const link = meta.workspaceLink as { name?: unknown; slug?: unknown } | undefined;
  // The catalog is the gateway's: someone who cannot switch a connection sees what is on, no more.
  const rows = await connectionListRows(meta, oneConnectionList(), { organization: getOrgAccessGrants(), catalog: can.admin, channelId: entry.channelId }).catch(() => []);
  const mailboxes = getEmailAccountsEnabled() ? listEmailAccounts(meta.emailAccounts, "channel") as Record<string, any>[] : [];
  return {
    channelId: entry.channelId, name: await nameOf(entry), personal: dm, linked: Boolean(link),
    skills: channelSkillGrants(effectiveMeta({ ...meta, channelId: entry.channelId })).length,
    can,
    ...platformOf(entry),
    sharedWith: link ? String(link.name || link.slug || "another conversation") : null,
    followsDefault: Boolean(dm && !link && ["user", "admin"].includes(String(meta.template || ""))),
    variables: await channelVariables(meta),
    variableLimit: MAX_CHANNEL_ENV_VARS,
    mcps: {
      limit: CUSTOM_MCP_LIMIT,
      servers: (listCustomMcps(meta.customMcps, "channel") as Record<string, any>[]).map((item) => ({ name: String(item.name), serverName: String(item.serverName), url: String(item.url), authType: String(item.authType),
        tokenLast4: String(item.tokenLast4 || ""), headers: count(item.headers), queryParams: count(item.queryParams), setAt: item.setAt || "" })),
    },
    connections: {
      composioMode: getComposioMode() === "sdk" ? "sdk" : "personal",
      composio: { configured: Boolean(meta.composioToken), last4: last4(meta.composioToken), label: String(meta.composioTokenLabel || "").slice(0, 80) },
      make: { configured: Boolean(meta.makeToolboxUrl), url: String(meta.makeToolboxUrl || ""), keyLast4: last4(meta.makeToolboxKey) },
      email: mailboxes.map((account) => ({ name: String(account.name), address: String(account.address), displayName: String(account.displayName || ""),
        imap: account.imap, smtp: account.smtp, sendEnabled: account.sendEnabled !== false, verifiedAt: String(account.verifiedAt || "") })),
      emailLimit: EMAIL_ACCOUNT_LIMIT,
      catalog: (rows as Record<string, any>[]).filter((row) => row.direct || row.inherited || can.admin).map((row) => ({
        key: String(row.key), name: String(row.name || row.key), description: String(row.description || "").slice(0, 300),
        on: Boolean(row.direct || row.inherited), organization: Boolean(row.inherited), selectable: Boolean(row.selectable || row.direct),
        reason: row.selectable || row.direct ? "" : String(row.admissionReason || ""), note: String(row.note || "").slice(0, 300),
      })).sort((a, b) => Number(b.on) - Number(a.on) || a.name.localeCompare(b.name)),
    },
  };
}
