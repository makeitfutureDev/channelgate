// The Slack App Home: app_home_opened (the Home tab's orientation dashboard, and the Agent
// messaging experience's Messages tab with its suggested prompts), the Home tab's sections and
// controls, and the ack-only "Open Activity" link button. Moved out of src/slack/app.js, which
// registers them through register() at the place the inline registrations stood
// (test/slack-app-registrations.test.ts pins that order).
import type { App } from "@slack/bolt";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hasComposioSdkEntitlement } from "../../ee/composio-entitlement.js";
import { getChannelEntry, getChannelMeta, getComposioToken, getUser, isAdmin, isApproved, listChannels } from "../../config/store.js";
import {
  getComposioMode, getComposioSdkApiKey, getContextWindow, getEngine, getOrgAccessGrants, getPublicUrl, userNudgesEnabled,
} from "../../config/settings.js";
import { userReplyMentionsEnabled, userVoiceAutoStartEnabled } from "../../config/user-preferences.js";
import { HOME_CONVERSATION_LIST_MAX, usableConversations, visibleConversations, type HomeConversation } from "../../gateway/home-conversations.ts";
import { modeLabel } from "../../gateway/modes.js";
import { personalGrantsInForce } from "../../gateway/skills/grants-in-force.ts";
import { eligibleSlackThreadsForUser } from "../../gateway/slack-threads.js";
import { appContextObservedAt } from "../app-context.js";
import { activityHomeActions } from "../home-activity.js";
import { composioHomeButtons } from "../home-composio.js";
import { nudgeHomeBlocks } from "../home-nudges.js";
import { replyMentionsHomeBlocks } from "../home-reply-mentions.js";
import { buildHomeTabView as buildHomeTabViewJs, createHomePublisher as createHomePublisherJs, normalizeHomeTab, registerHomeActions } from "../home-tabs.js";
import { createHomeThreadReader } from "../home-thread-reader.js";
import { HOME_REFRESH_RECHECK_MAX, homeThreadBlocks, homeThreadsRefreshKey, homeThreadsSnapshot as homeThreadsSnapshotJs } from "../home-threads.js";
import { voiceAutoStartHomeBlocks } from "../home-voice-auto-start.js";
import { confirmedPublicConversation } from "../conversation-privacy.ts";
import { listConversationMemberIds } from "../members.js";
import { ensureUserKnown } from "../message-pipeline.js";
import type { AppContextStore } from "./messages.ts";

// Repo root (this file is src/slack/handlers/home.ts).
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
// Gateway version for the App Home footer — read once from package.json (never throws).
const GATEWAY_VERSION = (() => {
  try { return JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version || "?"; }
  catch { return "?"; }
})();

type Block = Record<string, unknown>;
// The Home tab's view state (./home-tabs.js): the selected section and the Activity section's flags.
type HomeView = { tab?: string; discoverThreads?: boolean; forceThreads?: boolean; [field: string]: unknown };
interface HomeClient { apiCall: (method: string, params: Record<string, unknown>) => Promise<unknown> }
interface HomeOpenedEvent { user: string; tab?: string; channel?: string; context?: unknown; [field: string]: unknown }
interface HomeOpenedArgs { event: HomeOpenedEvent; client: HomeClient; body?: Record<string, unknown> }
// The untyped JavaScript of ../home-tabs.js and ../home-threads.js, with the arguments given here
// (their defaults, `null` and `[]`, are all TypeScript infers from them).
type HomePublisher = ((client: unknown, userId: string, view?: HomeView) => Promise<unknown>) & { pause: (userId: string) => void; stop: () => Promise<void> };
const createHomePublisher = createHomePublisherJs as unknown as (render: (client: unknown, userId: string, view?: HomeView) => Promise<unknown>,
  options: { refreshKey: (userId: string) => string; refreshState: (state: HomeView) => HomeView }) => HomePublisher;
const buildHomeTabView = buildHomeTabViewJs as (view: {
  tab?: string; userId: string; role: string; sections: Record<string, () => Promise<Block[]>>; footer: string[];
  activityActions: unknown[]; needsActivityRetry: () => boolean;
}) => Promise<unknown>;
const homeThreadsSnapshot = homeThreadsSnapshotJs as (client: unknown, userId: string, requested: HomeView,
  options: { reader: unknown; discover: boolean; reconcile: boolean; force: boolean; discoverBatch?: number }) => Promise<{ unavailable: boolean }>;

/** What the Home handlers need from src/slack/app.js connectAndWire. */
export interface HomeDeps {
  teamId: string;
  activeAppContexts: AppContextStore;
  // The Web API client Home's own reads go through (thread inspections, history roots,
  // permalinks, membership): one of its own, so a rate-limited Home read never pauses the
  // listener client that card clicks and replies share. Absent, the listener's client is used.
  homeReadClient?: unknown;
}

// A stored public type ("channel", or the membership-event letter "C") is only a CLAIM: rows
// written before the kind was read from Slack, and channels converted to private since, can say
// "channel" for a private conversation. ../conversation-privacy.ts confirms the claim with Slack
// (one cached listing for the whole page, and corrects a stored type Slack contradicts); a row it
// does not confirm takes the membership path below like any private one.
// App Home channel list: authorization decides who may USE a channel, but a PRIVATE channel's
// NAME is itself confidential — Slack only shows it to members. Mirror that: private entries stay
// in the list only when the viewing user is actually a member, and a failed lookup fails closed
// (the entry is hidden). Membership is cached briefly — App Home opens are low-frequency, but one
// open shouldn't re-page conversations.members for every channel the gateway manages.
const HOME_MEMBERS_TTL_MS = 60 * 1000;
// How many channel lines the App Home section renders. Also the probe budget (see below).
const HOME_CHANNEL_LIST_MAX = HOME_CONVERSATION_LIST_MAX;
type MembersEntry = { at: number; ids: string[] };
const homeMembersCache = new Map<string, MembersEntry>(); // channelId -> { at, ids }
// `limit` caps the number of VISIBLE entries collected, and the loop stops as soon as it is
// reached. Without it, a gateway managing hundreds of private channels probed membership for
// every single one on every Home open just to throw all but the first 25 away — a self-inflicted
// conversations.members rate-limit storm.
// The bounded, fail-closed pass itself is shared with the other chat systems' `/home`
// (src/gateway/home-conversations.ts); Slack hands in its own membership proof.
export async function homeVisibleChannels<T extends HomeConversation>(client: unknown, channels: readonly T[], userId: string,
  { now = Date.now, cache = homeMembersCache, limit = Infinity }: { now?: () => number; cache?: Map<string, MembersEntry>; limit?: number } = {}): Promise<T[]> {
  const { visible } = await visibleConversations(channels, async (c) => {
    if (await confirmedPublicConversation(client, c, { now })) return true;
    let entry = cache.get(c.channelId);
    if (!entry || now() - entry.at > HOME_MEMBERS_TTL_MS) {
      // A failed lookup throws: the shared pass hides the entry (the private name is not leaked).
      entry = { at: now(), ids: await listConversationMemberIds(client, c.channelId) };
      cache.set(c.channelId, entry);
    }
    return entry.ids.includes(userId);
  }, { limit });
  return visible;
}

// Agent (AI app) surface. The user's messages arrive as message.im and are handled in
// ./messages.ts. We offer top-of-Messages-tab suggested prompts (best-effort — no-ops without the
// agent feature), derived from the channel's actual capabilities (its allowed MCP servers + enabled
// skills) so the panel shows relevant starting points instead of two generic lines. Falls back to
// sensible defaults when the channel has no specific capabilities.
async function suggestedPromptsFor(channelId: string): Promise<{ title: string; message: string }[]> {
  const prompts: { title: string; message: string }[] = [];
  try {
    const entry = channelId ? await getChannelEntry(channelId) : null;
    const meta = entry ? await getChannelMeta(entry.slug) : null;
    for (const m of (meta?.allowedMcps || []).slice(0, 3)) {
      const n = m.name;
      prompts.push({ title: `Use ${n}`, message: `Help me with a task using ${n}.` });
    }
    for (const s of (meta?.skills || []).slice(0, 2)) {
      prompts.push({ title: s.replace(/[-_]/g, " "), message: `Use the ${s} skill to help me.` });
    }
  } catch {
    /* fall through to defaults */
  }
  if (!prompts.length) {
    prompts.push(
      { title: "What can you do here?", message: "What can you help me with in this channel?" },
      { title: "Summarize a thread", message: "Summarize the latest discussion for me." }
    );
  }
  return prompts.slice(0, 4);
}
// In the Agent messaging experience the suggested prompts live at the TOP of the app's Messages
// tab, not inside a thread — so thread_ts is no longer required (and there's no per-thread context
// to bind to). We seed them from app_home_opened (tab="messages"), the event that replaces the
// retired assistant_thread_started. thread_ts is kept optional purely so a legacy assistant_view
// caller could still pass one; today nothing does.
async function setSuggested(client: HomeClient, { channelId, threadTs }: { channelId?: string; threadTs?: string } = {}): Promise<void> {
  if (!channelId) return;
  try {
    const params: Record<string, unknown> = {
      channel_id: channelId,
      title: "Ask ChannelGate",
      prompts: await suggestedPromptsFor(channelId),
    };
    if (threadTs) params.thread_ts = threadTs;
    await client.apiCall("assistant.threads.setSuggestedPrompts", params);
  } catch {
    /* agent/assistant feature not enabled / missing scope — ignore */
  }
}
// Note: assistant_thread_started / assistant_thread_context_changed are retired under agent_view.
// Opening a DM now surfaces as app_home_opened with tab="messages" (handled below), and suggested
// prompts are no longer per-thread, so those handlers are gone.

// The Home tab's "Your connections" section.
async function connectionsSection(userId: string): Promise<Block[]> {
  const cTok = await getComposioToken(userId);
  const connLine = (label: string, mine: unknown, note: string) => mine
    ? `✅ *${label}* — your account`
    : `❌ *${label}* — not connected${note ? ` (${note})` : ""}`;
  const mode = getComposioMode();
  const composioLines = mode === "sdk"
    ? (!hasComposioSdkEntitlement()
        ? ["❌ *Composio SDK (Enterprise · Beta)* — an active Enterprise license is required"]
        : getComposioSdkApiKey()
          ? ["✅ *Composio personal (composio-user)* — SDK (Enterprise · Beta) identity created for you at runtime", "✅ *Composio agent (composio-agent)* — SDK (Enterprise · Beta) identity created for each channel at runtime"]
          : ["❌ *Composio SDK (Enterprise · Beta)* — its organization API key is missing"])
    : [
        connLine("Composio personal (composio-user)", cTok, "connect it with the button below"),
        "⚪ *Composio agent (composio-agent)* — set per channel in its Settings → MCP (none in DMs)",
      ];
  const conns = [...composioLines, "🛠 *Gateway control* — always on (schedules, channel admin, workdir)"].join("\n");
  return [
    { type: "divider" },
    { type: "section", text: { type: "mrkdwn", text: `*Your connections* — the MCP tools you get when you run me\n${conns}` } },
    ...composioHomeButtons({ hasToken: Boolean(cTok), enabled: mode !== "sdk" }),
  ];
}

// The Home tab's "Channels I work in" section: the conversations this person may use whose name
// they may see.
async function channelsSection(client: unknown, userId: string, { admin, approved }: { admin: boolean; approved: boolean }): Promise<Block[]> {
  const all = await listChannels();
  const authorized = usableConversations(all as HomeConversation[], userId, { isAdminUser: admin, isApprovedUser: approved });
  const visible = await homeVisibleChannels(client, authorized, userId, { limit: HOME_CHANNEL_LIST_MAX + 1 });
  const count = visible.length > HOME_CHANNEL_LIST_MAX ? `${HOME_CHANNEL_LIST_MAX}+` : String(visible.length);
  const lines = visible.slice(0, HOME_CHANNEL_LIST_MAX).map((c) => {
    const engine = c.meta?.engine ? ` · ${c.meta.engine}` : "";
    return `• *${c.name}* — ${modeLabel(c.meta || {})}${engine}`;
  }).join("\n");
  return [{ type: "divider" }, { type: "section", text: { type: "mrkdwn", text: `*Channels I work in* (${count})\n${lines || "_None yet — add me to a channel and @mention me._"}` } }];
}

// One Home view for this viewer, its role and content resolved afresh. Each section loads only
// its own data.
async function renderHomeView(client: unknown, userId: string, homeView: HomeView, { teamId, reader }: { teamId: string; reader: unknown }) {
  await ensureUserKnown(client, userId);
  const admin = await isAdmin(userId);
  const approved = await isApproved(userId);
  const role = admin ? "an *admin*" : approved ? "an *approved* user" : "*not yet approved* (an admin can approve you)";
  const homeUser = (await getUser(userId)) || {};
  const footer = [`ChannelGate v${GATEWAY_VERSION}`, `engine: ${getEngine()}`];
  if (admin) footer.push(`⚙️ Admin UI: http://localhost:${process.env.PORT || 4747}`);
  let retryActivity = false;
  const sections = {
    activity: async () => {
      let threads;
      try {
        const snapshot = await homeThreadsSnapshot(client, userId, homeView, {
          reader,
          discover: homeView.discoverThreads === true || !eligibleSlackThreadsForUser(userId).length,
          reconcile: homeView.forceThreads === true,
          force: homeView.forceThreads === true,
          // A Refresh press indexes a bounded batch of history; Load older threads a full one.
          ...(homeView.forceThreads === true && homeView.loadOlder !== true ? { discoverBatch: HOME_REFRESH_RECHECK_MAX } : {}),
        });
        retryActivity = snapshot.unavailable;
        threads = homeThreadBlocks(snapshot);
      }
      catch {
        retryActivity = true;
        threads = [{ type: "section", text: { type: "mrkdwn", text: "*My threads*\nThreads are temporarily unavailable. Retrying automatically." } }];
      }
      return threads;
    },
    help: async () => [
        { type: "divider" },
        ...nudgeHomeBlocks({ enabled: userNudgesEnabled(homeUser) }),
        ...replyMentionsHomeBlocks({ enabled: userReplyMentionsEnabled(homeUser) }),
        ...voiceAutoStartHomeBlocks({ enabled: userVoiceAutoStartEnabled(homeUser) }),
        { type: "divider" },
        { type: "section", text: { type: "mrkdwn", text: "*DM me* (no mention needed) or *@mention me* in a channel. Use `/status` for current channel work, `/pending` for threads awaiting your reply, or `/help` for all commands." } },
        { type: "section", text: { type: "mrkdwn", text: "*Commands* (type in a thread)\n`/menu` · `/help` · `/status` · `/clear` · `/context` · `/mode` · `/model` · `/compact` · `/stop` · `/sudo` _(admin)_" } },
        { type: "section", text: { type: "mrkdwn", text: `*Engine & models*\n• Default engine: *${getEngine()}* · context window ~${Math.round(getContextWindow() / 1000)}k tokens\n• Switch runtime: \`/model\` — channel or one thread → harness → model → effort` } },
      ],
    connections: () => connectionsSection(userId),
    skills: async () => {
      // Their own grants as the gateway applies them (gateway/skills/grants-in-force.ts): a grant
      // made through a department's availability that no department offers any more is named as lapsed.
      const personal = await personalGrantsInForce(userId, { user: homeUser, isAdmin: admin });
      const personalSkills = personal.stored;
      const orgSkills = Array.isArray(getOrgAccessGrants().skills) ? getOrgAccessGrants().skills : [];
      let lines = personalSkills.length
        ? personalSkills.slice(0, 8).map((name: string) => `• *${name}*${personal.lapsed.has(name.toLowerCase()) ? " _(lapsed: no department offers it now)_" : ""}`).join("\n") + (personalSkills.length > 8 ? `\n_+ ${personalSkills.length - 8} more_` : "")
        : '_No personal skills yet — ask me "add the X skill for me" in any thread, or browse the catalog with "list skills"._';
      if (orgSkills.length) lines += `\n_Organization-wide: ${orgSkills.length} skill(s) every conversation gets._`;
      // A department's skills are named as the department's, never as personal ones.
      const fromDepartments = personal.departments;
      const named = (grants: { name: string; departments: { name: string }[] }[]) => grants.slice(0, 8).map((grant) => `*${grant.name}* (${grant.departments.map((entry) => entry.name).join(", ")})`).join(", ") + (grants.length > 8 ? ` + ${grants.length - 8} more` : "");
      if (fromDepartments.active.length) lines += `\n_Always active from your departments:_ ${named(fromDepartments.active)}`;
      if (fromDepartments.available.length) lines += `\n_Available from your departments (switch on in Settings → You):_ ${named(fromDepartments.available)}`;
      return [{ type: "divider" }, { type: "section", text: { type: "mrkdwn", text: `*Your skills*\n${lines}` } }];
    },
    channels: () => channelsSection(client, userId, { admin, approved }),
  };
  return buildHomeTabView({ tab: homeView.tab, userId, role, sections, footer,
    activityActions: normalizeHomeTab(homeView.tab) === "activity"
      ? activityHomeActions({ ownerId: userId, teamId, baseUrl: getPublicUrl(), approved: admin || approved })
      : [],
    needsActivityRetry: () => retryActivity });
}

export function register(app: App, deps: HomeDeps) {
  const { teamId, activeAppContexts, homeReadClient } = deps;
  // A connection save returns to Connections; thread controls return to Activity and reminder
  // preferences to Help & settings. Every publication resolves the clicking viewer's current role
  // and content afresh, without shared tab-selection state. The view is read through Home's own
  // client and published (views.publish) through the listener's.
  const homeThreadReader = createHomeThreadReader();
  const publishHomeTab = createHomePublisher(
    (client: unknown, userId: string, view: HomeView = {}) => renderHomeView(homeReadClient || client, userId, view, { teamId, reader: homeThreadReader }),
    { refreshKey: homeThreadsRefreshKey, refreshState: ({ forceThreads: _force, discoverThreads: _discover, ...state }: HomeView) => state });
  const stopSlack = app.stop.bind(app);
  app.action("cg_activity_open", async ({ ack }) => {
    await ack();
    // The same private URL remains reusable until its original ten-minute expiry.
  });
  app.stop = async (...args: Parameters<App["stop"]>) => { await publishHomeTab.stop(); return stopSlack(...args); };

  // App Home tab: an orientation dashboard — the viewer's access level, the channels the
  // bot manages, and a link to the admin UI. Never shows tokens or secrets.
  app.event("app_home_opened", async (args) => {
    const { event, client, body } = args as unknown as HomeOpenedArgs;
    try {
      // Agent messaging experience: opening the Messages tab (a DM with the bot) is the signal that
      // replaces assistant_thread_started. Seed the top-of-tab suggested prompts and stop — there's
      // no Home view to publish for the Messages tab.
      if (event.tab === "messages") {
        publishHomeTab.pause(event.user);
        // Slack calls this field `context` on app_home_opened. An omitted/empty value means there is
        // no active split view, so record a tombstone instead of retaining stale channel metadata.
        activeAppContexts.update({
          teamId,
          userId: event.user,
          context: Object.prototype.hasOwnProperty.call(event, "context") ? event.context : {},
          observedAt: appContextObservedAt(event, body),
        });
        await setSuggested(client, { channelId: event.channel });
        return;
      }
      if (event.tab && event.tab !== "home") return;
      await publishHomeTab(client, event.user);
    } catch (e) {
      console.error("[slack] app_home_opened error:", (e as Error).message);
    }
  });

  registerHomeActions(app, { publishHome: publishHomeTab });
}
