// Slack's half of the unattended-reply delivery path. The gateway core calls deliverResult and
// postNoticeWithMenu in src/platforms/deliver.ts; a bare Slack WebClient (and, for the notice, a
// surface that renders Block Kit) lands here through the Slack adapter. mdToMrkdwn escapes
// model-authored <!channel>/<@U…> control sequences (an unattended run is the easiest
// prompt-injection target), resolveMentions restores sanctioned "@Name" pings, and
// postChunkedReply splits long answers instead of hard-truncating them (and falls back to
// "_(no output)_" on an empty reply).
import { getDirectory } from "./directory.js";
import { mdToMrkdwn, resolveMentions } from "./format.js";
import { answerImageBlocks, shareAnswerImageFiles } from "./images.js";
import { isSlackInvalidBlocksError, postChunkedReply } from "./util.js";
import { footerBlocks, footerButtons, footerText, menuBlocks, noticeWithAutomationBlocks, noticeWithMenuBlocks, withAutomationButton } from "./footer.js";
import { asConnector, postNotice } from "../platforms/notify.js";
import { slackThreadFor } from "../platforms/thread-keys.ts";

export async function deliverSlackResult(client, { channel, threadKey, result, dir, footer = false, trustedPrefix = "", uploadFile, automationId = "" } = {}) {
  // Callers that already resolved the workspace directory pass it; otherwise fetch (best-effort —
  // mentions simply stay plain text without it).
  const directory = dir !== undefined ? dir : await getDirectory(client).catch(() => null);
  // The prefix is gateway-authored control markup. Add it only after hostile model content has
  // passed through the normal control-sequence defanging pipeline.
  const md = `${trustedPrefix}${resolveMentions(mdToMrkdwn(result?.content || ""), directory).trim()}`.trim();
  const answerBlocks = answerImageBlocks(result?.content || "");
  // Every answer ends with the reply menu. An automation post has no Slack requester, so the menu
  // is unbound and opens under the clicker's own authorization (footer.js). It rides the answer's
  // last message when that fits one section — a channel-level scheduled post must not grow a second
  // top-level message — and a trailer below a longer one. A scheduled task's result leads the menu
  // with ⏰ Automation (`automationId`).
  const threadTs = slackThreadFor(threadKey) || "";
  const context = { channel, threadTs, automationId };
  const buttons = footerButtons(result, context);
  const trailer = footer ? footerBlocks(result, context) : buttons.length ? [{ type: "actions", elements: buttons }] : null;
  await postChunkedReply(client, channel, threadTs, md, footer ? footerText(result) : "", buttons, { footerBlocks: trailer, answerBlocks });
  await shareAnswerImageFiles({ markdown: result?.content || "", cwd: result?.cwd, channel, threadTs, uploadFile });
}

// The notice-with-menu a Block Kit surface gets (platforms/deliver.ts decides that). A notice too
// long for one section posts plainly with the menu in its own message below; a rejected menu never
// costs the notice itself.
export async function postSlackNoticeWithMenu(client, { channel, threadKey = "", text, authorId = "", automationId = "" } = {}) {
  const context = { channel, threadTs: slackThreadFor(threadKey) || "", authorId, automationId };
  const blocks = noticeWithMenuBlocks(text, context);
  if (blocks) {
    try {
      return await postNotice(client, { conversationId: channel, threadKey, text, blocks });
    } catch (error) {
      if (!isSlackInvalidBlocksError(error)) throw error;
      return postNotice(client, { conversationId: channel, threadKey, text });
    }
  }
  const posted = await postNotice(client, { conversationId: channel, threadKey, text });
  const menu = menuBlocks(context);
  if (menu.length && asConnector(client)?.capabilities?.richCards === "block-kit") {
    await postNotice(client, { conversationId: channel, threadKey, text: "Menu: Files, Variables, Settings", blocks: menu })
      .catch(() => {});
  }
  return posted;
}

// A notice an automation posts on its own (a reminder, a failure notice outside the run thread)
// with ⏰ Automation as its only control, or leading the controls of its own card (a reminder's
// Acknowledge card, `ui`: Slack's renderer draws it and the button goes first in its row). A
// rejected button never costs the notice: it is posted as it would have been without one.
export async function postSlackNoticeWithAutomation(client, { channel, threadKey = "", text, automationId = "", ui = null, keepText = false, ...rest } = {}) {
  const connector = asConnector(client);
  const context = { channel, threadTs: slackThreadFor(threadKey) || "", automationId };
  let blocks = null;
  if (ui && typeof connector?.renderUi === "function") {
    try {
      const shown = await connector.renderUi(ui, keepText && typeof text === "string" ? { lead: text } : {});
      blocks = shown?.blocks ? withAutomationButton(shown.blocks, context) : null;
    } catch { blocks = null; }
  } else if (!ui) blocks = noticeWithAutomationBlocks(text, context);
  if (blocks) {
    try {
      return await postNotice(client, { conversationId: channel, threadKey, text, blocks, ...rest });
    } catch (error) {
      if (!isSlackInvalidBlocksError(error)) throw error;
    }
  }
  return postNotice(client, { conversationId: channel, threadKey, text, ...(ui ? { ui, keepText } : {}), ...rest });
}
