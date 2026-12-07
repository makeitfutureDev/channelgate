// The one unattended-reply delivery path (the 2026-08 restructure notes (internal repo) Phase 1). Every daemon-side
// automation that posts a finished run's answer into a conversation — scheduler, background
// continuations, self-diagnosis, restart recovery, API runs — goes through deliverResult instead
// of hand-rolling the same sequence. It lives in the chat-surface layer because the gateway core
// calls it for every chat system: a connector gets the shared formatter (formatOutboundFor defangs
// model-authored control sequences — an unattended run is the easiest prompt-injection target —
// and postFormatted splits a long answer), and a bare Slack WebClient, which these call sites
// still receive through their existing plumbing (see notify.js), is handed to Slack's own
// renderer in src/slack/deliver.js through the Slack adapter.
import { formatOutboundFor } from "./registry.js";
import { postFormatted } from "./connector.js";
import { asConnector, postNotice } from "./notify.js";
import { rememberPostedOwn } from "./own-posts.ts";
import { withNotifyMention } from "./notify-mentions.ts";
import { slackDelivery } from "./slack.js";
import { parseConversationId } from "./ids.js";
import { footerText } from "../gateway/reply-stats.js";
import { voiceCallsAvailable } from "../config/settings.js";
import type { ReplyMenu } from "../gateway/reply-menu.ts";

// The untyped modules below declare their options through destructuring defaults, which is all the
// checker sees of them.
type Loose = Record<string, unknown>;

interface OwnPostHint { kind?: string; sessionKey?: string; ownerId?: string }

interface DeliverResultOptions {
  channel?: string;
  threadKey?: string;
  result?: any;
  dir?: any;
  footer?: boolean;
  trustedPrefix?: string;
  notifyMention?: any;
  uploadFile?: any;
  ownPost?: OwnPostHint | null;
  /** The automation that made this post: its ⏰ Automation button leads the reply menu. */
  automationId?: string;
}

// The reply menu an automation's post carries on a connector that draws the core's menu (Teams,
// Google Chat; `replyMenu`): unbound like Slack's (an automation post has no requester, so every
// button opens under the clicker's own authorization), ⏰ Automation first, Dashboard always and Call
// while the gateway offers voice calls. `alone`: ⏰ Automation by itself (a connection without clicks
// lists its typed command, `/automation <id>`, in its place).
export function automationMenu(connector: any, { channel = "", sessionKey = "", automationId = "", alone = false }:
  { channel?: string; sessionKey?: string; automationId?: string; alone?: boolean }): ReplyMenu | null {
  if (connector?.replyMenu !== true || !automationId || !channel) return null;
  const conversationId = String((parseConversationId as (id: string) => { id: string })(channel).id || "");
  if (!conversationId) return null;
  return alone ? { conversationId, sessionKey, authorId: "", automationId, automationOnly: true }
    : { conversationId, sessionKey, authorId: "", dashboard: true, call: Boolean((voiceCallsAvailable as () => unknown)()), automationId };
}

// `ownPost` ({ kind, sessionKey, ownerId }) marks an unattended report people may answer under
// without a mention on surfaces that declare `ownPostReplies` (src/platforms/own-posts.ts).
// `notifyMention` is the same trusted ping for another surface, already in its native form
// (platforms/notify-mentions.ts); it goes in front of the first chunk with its entities.
export async function deliverResult(client: any, { channel, threadKey, result, dir, footer = false, trustedPrefix = "", notifyMention = null, uploadFile, ownPost = null, automationId = "" }: DeliverResultOptions = {}): Promise<any> {
  if (client?.platform && typeof client.post === "function") {
    const directory = dir !== undefined ? dir : await client.directory(channel).catch(() => null);
    // The prefix is renderer-specific trusted markup; Slack controls never reach another platform.
    // Its native mention is added after the model text was formatted and defanged.
    const formatted = withNotifyMention(formatOutboundFor(client.platform, result?.content || "", { directory }), notifyMention);
    const menu = automationMenu(client, { channel, sessionKey: ownPost?.sessionKey || "", automationId });
    const posted = await postFormatted(client, { conversationId: channel, threadKey, formatted,
      footer: footer ? footerText(result) : "", ...(menu ? { menu } : {}) } as Loose);
    if (ownPost && client.capabilities?.ownPostReplies === true) {
      rememberPostedOwn(client.platform, posted, { kind: ownPost.kind || "result", sessionKey: ownPost.sessionKey || "", ownerId: ownPost.ownerId || "", root: !threadKey });
    }
    return posted;
  }
  // A bare Slack WebClient: Block Kit, the reply menu and answer images are Slack's own rendering.
  const { deliverSlackResult } = await slackDelivery();
  return deliverSlackResult(client, { channel, threadKey, result, dir, footer, trustedPrefix, uploadFile, automationId } as Loose);
}

// A gateway-authored notice that ENDS a reply — a failed run, a stopped one — carries the same menu
// an answer does. The menu is Block Kit there, so a surface that renders it is handed to Slack's own
// builder (src/slack/deliver.js). Another surface gets the plain text through postNotice, except an
// automation's notice (`automationId`) on a connector that draws the core's menu, which carries it
// (with ⏰ Automation first) like the automation's results. `mentions` ride the notice's text there.
export async function postNoticeWithMenu(client: any, { channel, threadKey = "", text, authorId = "", automationId = "", sessionKey = "", mentions = null }:
  { channel?: string; threadKey?: string; text?: string; authorId?: string; automationId?: string; sessionKey?: string; mentions?: unknown[] | null } = {}): Promise<any> {
  const connector = asConnector(client);
  if (connector?.capabilities?.richCards !== "block-kit") {
    const menu = automationMenu(connector, { channel, sessionKey, automationId });
    return postNotice(client, { conversationId: channel, threadKey, text, ...(mentions ? { mentions } : {}), ...(menu ? { menu } : {}) } as Loose);
  }
  const { postSlackNoticeWithMenu } = await slackDelivery();
  return postSlackNoticeWithMenu(client, { channel, threadKey, text, authorId, automationId } as Loose);
}

// A notice an automation posts on its own — a reminder, a failure notice outside the run thread —
// with ⏰ Automation as its control. Slack draws the button (alone, or first in the reminder's own
// Acknowledge card, `ui`). A connector that draws the core's menu does the same: the button alone
// under a plain notice, or first in the card's own buttons when the notice is a card (a reminder's
// Acknowledge card: its click opens a window or card only the clicker sees, so the card itself and
// its Acknowledge are untouched). A connection without clicks lists the typed `/automation <id>`.
export async function postNoticeWithAutomation(client: any, { channel = "", threadKey = "", text, automationId = "", ui = null, keepText = false, mentions = null, ownPost }:
  { channel?: string; threadKey?: string; text?: string; automationId?: string; ui?: unknown; keepText?: boolean; mentions?: unknown[] | null; ownPost?: OwnPostHint } = {}): Promise<any> {
  const connector = asConnector(client);
  const notice = { conversationId: channel, threadKey, text, ...(ui ? { ui, keepText } : {}), ...(mentions ? { mentions } : {}), ...(ownPost ? { ownPost } : {}) };
  if (connector?.capabilities?.richCards === "block-kit") {
    const { postSlackNoticeWithAutomation } = await slackDelivery();
    return postSlackNoticeWithAutomation(client, { channel, threadKey, text, automationId, ui, keepText, ...(mentions ? { mentions } : {}), ...(ownPost ? { ownPost } : {}) } as Loose);
  }
  const menu = automationMenu(connector, { channel, automationId, alone: true });
  return postNotice(client, { ...notice, ...(menu ? { menu } : {}) } as Loose);
}
