// Activity → Channels (type-only): the conversations a person may set up and what one of them is
// set up with. The routes are in src/web/activity-channels.ts over src/gateway/channels-view.ts:
//
//   GET  /activity/<id>/api/channels                        ChannelList
//   GET  /activity/<id>/api/channels/<channel>              { channel: ChannelSetup }
//   POST /activity/<id>/api/channels/<channel>              ChannelChange → ChannelChangeAnswer (with X-CG-CSRF)
//   GET  /activity/<id>/api/channels/<channel>/members      ChannelMembers
//   GET  /activity/<id>/api/channels/<channel>/apps         the shared application accounts (ui/views/composio-inventory.ts)
//   GET  /activity/<id>/api/channels/<channel>/settings…    the settings layer's routes at `scope=channel`
//                                                           (ui/contracts/thread-settings.ts, without `thread`)
//
// A refusal of a change the person can act on is `{ error, field }` (400, 403, 404, 409). Nothing
// here is a secret's value: a variable is its name and last four characters, a server its address
// and the last four characters of its token. Every field a page reads is checked again in
// ui/activity/settings/channel-scope.ts, so an older or partial answer renders rather than breaks.
import type { EmailAccount, McpSettings, SettingsChange, UserVariable } from "./settings.ts";

/** What the person may change in one conversation; a courtesy, the server asks again at a write. */
export interface ChannelAbilities {
  /** Access, the conversation's own servers and mailboxes. */
  manage: boolean;
  /** The shared application account and the Make toolbox. */
  connections: boolean;
  /** An organization admin: the catalog's connections. */
  admin: boolean;
}

export interface ChannelSummary {
  channelId: string;
  name: string;
  /** The person's own direct messages with the agent. */
  personal: boolean;
  /** It shares another conversation's setup, changed there. */
  linked: boolean;
  /** Skills picked there. */
  skills: number;
  can: ChannelAbilities;
  /** The chat system it is on: its id and its declared label ("" when unknown). */
  platform: string;
  platformLabel: string;
}

export interface ChannelList { channels: ChannelSummary[] }

/** A connection of the gateway's catalog as one conversation has it. */
export interface CatalogConnection {
  key: string;
  name: string;
  description: string;
  on: boolean;
  /** Granted to the whole organization: on everywhere. */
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
  variables: UserVariable[];
  variableLimit: number;
  mcps: McpSettings;
  connections: {
    composioMode: "sdk" | "personal";
    composio: { configured?: boolean; last4?: string; label?: string };
    make: { configured?: boolean; url?: string; keyLast4?: string };
    email: EmailAccount[];
    emailLimit: number;
    catalog: CatalogConnection[];
  };
}

/**
 * One change, by its action: `variable.save` / `variable.remove`, `mcp.save` / `mcp.remove` and
 * `email.save` / `email.remove` with the fields of the person's own settings (./settings.ts),
 * `connections.save` { composioToken?, composioTokenLabel?, makeToolboxUrl?, makeToolboxKey? },
 * `connections.remove` { connection: "composio" | "make" } and `catalog.toggle` { key, on }.
 */
export type ChannelChange = SettingsChange;

export interface ChannelChangeAnswer { channel: ChannelSetup; notice: string }

export interface ChannelMember {
  id: string;
  name: string;
  /** false: listed, never choosable (a group, a member the gateway cannot match yet). */
  selectable: boolean;
  note: string;
  /** A ChannelGate user: only these can be named. */
  approved: boolean;
  admin: boolean;
}

export interface ChannelMembers { members: ChannelMember[]; complete: boolean; notes: string[] }
