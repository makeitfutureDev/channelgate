// Slack's conversation access: the work folder of one Slack conversation for one person right
// now. The file explorer, the secrets manager and the channel menu call it on every open and click
// (src/slack/handlers/file-explorer.ts fileExplorerContext); the core reaches it as the Slack adapter's
// `workspaceAccess` service (src/platforms/contract.js ADAPTER_SERVICES) — the browser file links
// (src/web/app.js) and question forms (src/gateway/question-access.js) — exactly as it reaches the
// Teams and Google Chat ones. Same resolution, same authorization gate, same "are you still a
// member" re-check everywhere; `purpose` only shapes the message a person reads, never the checks.
import { getChannelEntry, getChannelMeta, isAdmin, isApproved } from "../config/store.js";
import { isAuthorized } from "../gateway/modes.js";
import { channelFileRoot } from "../gateway/channel-file-root.js";
import { effectiveMeta } from "../gateway/effective-meta.js";
import { canEditChannelFiles, type ExplorerRoot } from "../gateway/channel-files.ts";
import { transportManager } from "../platforms/live.js";
import { listConversationMemberIds } from "./members.js";

/** What a person reads when the conversation is gone or the gateway refuses them. */
export type WorkspacePurpose = { expired: string; denied: string };

export const FILE_EXPLORER_PURPOSE: WorkspacePurpose = Object.freeze({
  expired: "This channel file explorer expired. Open it again with the 📂 button on a reply.",
  denied: "You're not authorized to browse files in this channel.",
});

/** The browser grant shape every chat system's workspace access takes. */
export type WorkspaceGrant = { channelId: string; ownerId: string; slug?: string };

/** A Slack Web API client (conversations.members is the roster read). */
type SlackClient = { conversations: { members: (...args: never[]) => unknown } };

export type SlackWorkspaceContext = {
  entry: { slug: string; name?: string } & Record<string, unknown>;
  meta: Record<string, unknown>;
  userIsAdmin: boolean;
  userIsApproved: boolean;
  userId: string;
  /** The working folder plus the channel's additional folders as named mounts. */
  root: ExplorerRoot;
  /** The conversation's members when the roster was read (the Teams and Google Chat shape). */
  members?: { id: string }[];
};

// A decided "no", told apart from a roster that could not be read by its code, as the Teams and
// Google Chat workspace access do.
const refused = (message: string) => Object.assign(new Error(message), { code: "access_refused" });

/**
 * The checks themselves. A slash command or shortcut proves membership when a modal opens, so the
 * roster is read only when `verifyMembership` asks (every click on an open view, every browser
 * link); a direct message is skipped unless `directMessageRoster` asks too.
 */
export async function slackWorkspaceContext(grant: WorkspaceGrant, { client = null, verifyMembership = false, directMessageRoster = false, purpose = FILE_EXPLORER_PURPOSE }: {
  client?: unknown; verifyMembership?: boolean; directMessageRoster?: boolean; purpose?: WorkspacePurpose;
} = {}): Promise<SlackWorkspaceContext> {
  const { channelId, ownerId: userId, slug: expectedSlug = "" } = grant;
  const entry = await getChannelEntry(channelId);
  if (!entry || (expectedSlug && entry.slug !== expectedSlug)) throw refused(purpose.expired);
  const meta = await getChannelMeta(entry.slug);
  if (!meta) throw refused("This channel isn't registered with the gateway yet.");
  const userIsAdmin = await isAdmin(userId);
  const userIsApproved = await isApproved(userId);
  if (!isAuthorized(meta, userId, Boolean(meta.isDM), { isAdminUser: userIsAdmin, isApprovedUser: userIsApproved })) {
    throw refused(purpose.denied);
  }
  // Re-check membership so a person who has since left the channel cannot keep working through a
  // stale open view or link.
  let members: { id: string }[] | undefined;
  if (verifyMembership && (directMessageRoster || !meta.isDM)) {
    const ids: string[] = await listConversationMemberIds(client, channelId);
    if (!ids.includes(userId)) throw refused("You are no longer a member of this channel.");
    members = ids.map((id) => ({ id }));
  }
  // The working folder plus the channel's additional folders as named mounts (channel-file-root.js).
  return { entry, meta, userIsAdmin, userIsApproved, userId, root: channelFileRoot(entry.slug, meta), ...(members ? { members } : {}) };
}

/** What a browser link is for, in the core's words; each chat system words its own refusals. */
export type WorkspaceUse = "edit" | "download" | "upload";

const BROWSER_USES: Record<WorkspaceUse, { disconnected: string; readOnly?: string }> = {
  edit: { disconnected: "Slack is disconnected; reconnect the gateway and reopen the editor.",
    readOnly: "Editing is no longer enabled for you in this channel mode." },
  download: { disconnected: "Slack is disconnected; reconnect the gateway and reopen the file preview." },
  upload: { disconnected: "Slack is disconnected; reconnect the gateway and reopen the uploader.",
    readOnly: "Uploading is no longer enabled for you in this channel mode." },
};

const isSlackClient = (value: unknown): value is SlackClient =>
  typeof (value as SlackClient | null)?.conversations?.members === "function";

// The roster reader: a Web API client handed in (`client`, or a `connector` that is one or wraps
// one), else the connected workspace's own.
function webClientOf(client: unknown, connector: unknown): SlackClient | null {
  for (const candidate of [client, connector, (connector as { client?: unknown } | null)?.client]) {
    if (isSlackClient(candidate)) return candidate;
  }
  const live = (transportManager("slack") as { getClient?: () => unknown } | null)?.getClient?.();
  return isSlackClient(live) ? live : null;
}

/**
 * The Slack adapter's `workspaceAccess` service: re-reads the roster on every call, as the Teams
 * and Google Chat ones do, except in a direct message unless `directMessageRoster` is set (the
 * conversation itself proves its owner; the result then carries no `members`). `use` (a browser link) words a disconnected workspace and, for a link that
 * writes, refuses a person this channel's mode no longer lets edit, in Slack's own words.
 * `directMessageRoster` also reads a direct message's members (question forms).
 */
export async function slackWorkspaceAccess(grant: WorkspaceGrant, { client, connector, use, directMessageRoster = false, purpose }: {
  client?: unknown; connector?: unknown; use?: WorkspaceUse; directMessageRoster?: boolean; purpose?: WorkspacePurpose;
} = {}): Promise<SlackWorkspaceContext> {
  const words = use ? BROWSER_USES[use] : null;
  const slack = webClientOf(client, connector);
  if (!slack) throw new Error(words?.disconnected ?? "Slack is disconnected; reconnect the gateway and try again.");
  const context = await slackWorkspaceContext(grant, { client: slack, verifyMembership: true, directMessageRoster, ...(purpose ? { purpose } : {}) });
  if (words?.readOnly && !canEditChannelFiles(effectiveMeta(context.meta), { isAdminUser: context.userIsAdmin })) {
    throw new Error(words.readOnly);
  }
  return context;
}
