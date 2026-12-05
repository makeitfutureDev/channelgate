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
import { footerText } from "../gateway/reply-stats.js";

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
}

// `ownPost` ({ kind, sessionKey, ownerId }) marks an unattended report people may answer under
// without a mention on surfaces that declare `ownPostReplies` (src/platforms/own-posts.ts).
// `notifyMention` is the same trusted ping for another surface, already in its native form
// (platforms/notify-mentions.ts); it goes in front of the first chunk with its entities.
export async function deliverResult(client: any, { channel, threadKey, result, dir, footer = false, trustedPrefix = "", notifyMention = null, uploadFile, ownPost = null }: DeliverResultOptions = {}): Promise<any> {
  if (client?.platform && typeof client.post === "function") {
    const directory = dir !== undefined ? dir : await client.directory(channel).catch(() => null);
    // The prefix is renderer-specific trusted markup; Slack controls never reach another platform.
    // Its native mention is added after the model text was formatted and defanged.
    const formatted = withNotifyMention(formatOutboundFor(client.platform, result?.content || "", { directory }), notifyMention);
    const posted = await postFormatted(client, { conversationId: channel, threadKey, formatted,
      footer: footer ? footerText(result) : "" } as Loose);
    if (ownPost && client.capabilities?.ownPostReplies === true) {
      rememberPostedOwn(client.platform, posted, { kind: ownPost.kind || "result", sessionKey: ownPost.sessionKey || "", ownerId: ownPost.ownerId || "", root: !threadKey });
    }
    return posted;
  }
  // A bare Slack WebClient: Block Kit, the reply menu and answer images are Slack's own rendering.
  const { deliverSlackResult } = await slackDelivery();
  return deliverSlackResult(client, { channel, threadKey, result, dir, footer, trustedPrefix, uploadFile } as Loose);
}

// A gateway-authored notice that ENDS a reply — a failed run, a stopped one — carries the same menu
// an answer does. Slack only: another surface gets the plain text through postNotice. The menu is
// Block Kit, so a surface that renders it is handed to Slack's own builder (src/slack/deliver.js).
export async function postNoticeWithMenu(client: any, { channel, threadKey = "", text, authorId = "" }: { channel?: string; threadKey?: string; text?: string; authorId?: string } = {}): Promise<any> {
  if (asConnector(client)?.capabilities?.richCards !== "block-kit") {
    return postNotice(client, { conversationId: channel, threadKey, text });
  }
  const { postSlackNoticeWithMenu } = await slackDelivery();
  return postSlackNoticeWithMenu(client, { channel, threadKey, text, authorId } as Loose);
}
