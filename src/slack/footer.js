// Reply-footer cluster: the run-stats line ("Opus 4.8 1M · high · 14.4s · 36.8k/192 · $0.31 · 18%"),
// its Block Kit form, and the reply menu (Fork / 📂 Files / 🔑 Variables / ⚙️ Settings / 📊 Dashboard) that rides under it.
// Extracted from slack/app.js (the 2026-08 restructure notes (internal repo) Phase 2.4) so
// unattended delivery (slack/deliver.js) and the Bolt wiring share one implementation without
// importing the whole app module.
import { footerText } from "../gateway/reply-stats.js";
import { referencedWorkspaceFiles } from "../gateway/reply-files.js";
export { referencedWorkspaceFiles } from "../gateway/reply-files.js";
export { footerText } from "../gateway/reply-stats.js";
import { actionValue as fileActionValue, FILES_ACTION_ID } from "./file-explorer.js";
import { actionValue as secretActionValue, SECRETS_ACTION_ID } from "./secret-explorer.js";
import { actionValue as settingsActionValue, CHANNEL_SETTINGS_ACTION_ID } from "./channel-settings.js";
import { REPLY_AUTOMATION_ACTION_ID, REPLY_DASHBOARD_ACTION_ID } from "./reply-dashboard.js";
import { REPLY_CALL_ACTION_ID } from "./call-button.js";
import { slackThreadSudoOn, sudoOffButton } from "./sudo-button.js";
import { voiceCallsAvailable } from "../config/settings.js";
import { AUTOMATION_ID, MENU_LABELS, menuFileLabel, replyMenuKinds } from "../gateway/reply-menu.ts";

// The resume command and the bare `/resume` answer are the core's (src/gateway/resume-command.ts);
// re-exported for this folder's callers.
export { buildResumeCommand, resumeCommandReply } from "../gateway/resume-command.ts";

// The reply MENU — 📂 Files · 🔑 Variables · ⚙️ Settings · 📊 Dashboard — rides the end of EVERY answer the AI
// posts into Slack: a streamed or classic reply, an error, a stop, a scheduled/background/API/
// recovery delivery, and the `/menu` card. It is one fixed set with visible labels, so a reply never
// shows a partial or icon-only variant of it. The resume command is deliberately NOT here: it lives
// in Channel Settings → Diagnostics and `/resume`. Forking is deliberately not a button either:
// a per-reply Fork could only replay Slack text into a fresh session (neither engine forks at an
// earlier point), so branching stays the typed `/fork <message>`, which clones the engine session.
//
// Binding: a button carries the requester (`u`) when the post has one, and the handlers refuse a
// different non-admin clicker. Admins open every menu button under their own identity.
// Dashboard is viewer-specific and always opens the actual clicker's own Activity.
// An automation post (schedule, background job, API run, restart recovery) has
// no Slack requester, so its menu is UNBOUND (`u: ""`) and opens for whoever clicks. That grants
// nothing: every open re-applies the clicker's own live channel authorization, and the modal it
// opens is bound to that clicker.
export function filesButton(channelId, threadTs, authorId = "", label = MENU_LABELS.files) {
  if (!channelId) return null;
  return {
    type: "button",
    action_id: FILES_ACTION_ID,
    text: { type: "plain_text", text: String(label).slice(0, 75), emoji: true },
    accessibility_label: "Open channel files",
    value: fileActionValue("open", { c: channelId, t: threadTs || "", u: authorId || "" }),
  };
}

// Opens this channel's environment variables (config/channel-env.js), including when the channel
// has none yet, so the first one can be added without knowing `/secrets`.
export function secretsButton(channelId, threadTs, authorId = "", label = MENU_LABELS.secrets) {
  if (!channelId) return null;
  return {
    type: "button",
    action_id: SECRETS_ACTION_ID,
    text: { type: "plain_text", text: String(label).slice(0, 75), emoji: true },
    accessibility_label: "Manage channel variables",
    value: secretActionValue("open", { c: channelId, t: threadTs || "", u: authorId || "" }),
  };
}

// Opens the current channel setup. The action handler applies the live authorization check, so a
// stale button never preserves old privileges and there is nothing to gate at render time.
export function settingsButton(channelId, threadTs, authorId = "", label = MENU_LABELS.settings) {
  if (!channelId) return null;
  return {
    type: "button",
    action_id: CHANNEL_SETTINGS_ACTION_ID,
    text: { type: "plain_text", text: String(label).slice(0, 75), emoji: true },
    accessibility_label: "View channel settings",
    value: settingsActionValue("open", { c: channelId, t: threadTs || "", u: authorId || "" }),
  };
}

// Dashboard always opens the clicker's own Activity, independently of the reply's requester.
export function dashboardButton(channelId, threadTs, authorId = "") {
  if (!channelId) return null;
  return {
    type: "button",
    action_id: REPLY_DASHBOARD_ACTION_ID,
    text: { type: "plain_text", text: MENU_LABELS.dashboard, emoji: true },
    accessibility_label: "Open your personal Activity page",
    value: JSON.stringify({ o: "open", c: channelId, t: threadTs || "", u: authorId || "" }),
  };
}

// Opens THIS automation's settings in the clicker's Activity dashboard. It rides first on every post
// an automation makes (its result, its failure notice, a reminder). Like Dashboard the value carries
// no credential: the click mints the clicker's own private link (slack/reply-dashboard.js) under the
// rule every chat system's Automation button shares (gateway/dashboard-launch.ts).
export function automationButton(channelId, threadTs, automationId) {
  if (!channelId || !AUTOMATION_ID.test(String(automationId || ""))) return null;
  return {
    type: "button",
    action_id: REPLY_AUTOMATION_ACTION_ID,
    text: { type: "plain_text", text: MENU_LABELS.automation, emoji: true },
    accessibility_label: "Open this automation's settings in your dashboard",
    value: JSON.stringify({ o: "automation", c: channelId, t: threadTs || "", s: String(automationId) }),
  };
}

// Opens a voice call with this channel's agent, bound to this thread (slack/call-button.js). Like
// Dashboard it is viewer-specific: the click mints the clicker's own private launch. Rendered only
// while the gateway has voice calls configured, so the menu stays the fixed four otherwise.
export function callButton(channelId, threadTs, authorId = "") {
  if (!channelId) return null;
  return {
    type: "button",
    action_id: REPLY_CALL_ACTION_ID,
    text: { type: "plain_text", text: MENU_LABELS.call, emoji: true },
    accessibility_label: "Start a voice call with the agent in this thread",
    value: JSON.stringify({ o: "open", c: channelId, t: threadTs || "", u: authorId || "" }),
  };
}

// Slack's button for each reply-menu kind (the kinds, their order and labels are the core's,
// src/gateway/reply-menu.ts). Slack keeps its own action ids and values.
const MENU_BUTTONS = { files: filesButton, secrets: secretsButton, settings: settingsButton, dashboard: dashboardButton, call: callButton };

// The menu's kinds, as Slack draws them: ⏰ Automation (an automation's post) leads, ahead of 🔓 Sudo
// off; then the core's fixed order.
function slackMenu(kinds, { channel, threadTs, authorId, automationId, sudoOn }) {
  const lead = kinds.includes("automation") ? [automationButton(channel, threadTs, automationId)] : [];
  return [...lead, ...(sudoOn ? [sudoOffButton(channel, threadTs, authorId)] : []),
    ...kinds.filter(kind => kind !== "automation").map(kind => MENU_BUTTONS[kind](channel, threadTs, authorId))];
}

// The fixed menu, in the core's order, or nothing (no channel to bind to). Dashboard always, Call
// while the gateway offers voice calls. A thread in `/sudo` posture LEADS with 🔓 Sudo off
// (slack/sudo-button.js), read live at render time, so every answer there shows the host posture
// and a one-click way back to the container. `sudo` overrides the live read (tests, or a caller
// that already knows the state). An automation's post (`automationId`) leads with ⏰ Automation,
// ahead of everything else.
export function menuButtons({ channel = "", threadTs = "", authorId = "", sudo, automationId = "" } = {}) {
  if (!channel) return [];
  const sudoOn = typeof sudo === "boolean" ? sudo : slackThreadSudoOn(channel, threadTs);
  return slackMenu(replyMenuKinds({ dashboard: true, call: voiceCallsAvailable(), automationId }), { channel, threadTs, authorId, automationId, sudoOn });
}

// The menu as a standalone actions row, for a message that carries no run stats (an error, a stop).
export function menuBlocks(context = {}) {
  const buttons = menuButtons(context);
  return buttons.length ? [{ type: "actions", elements: buttons }] : [];
}

// Slack caps one section block's text at 3,000 characters.
const MAX_SECTION_CHARS = 3000;

// A gateway notice (an error, "🛑 Stopped.") with the menu under it, as one message's blocks.
// Returns null when the text cannot ride a section block, so the caller posts it plainly and the
// menu separately rather than truncating the notice.
export function noticeWithMenuBlocks(text, context = {}) {
  const body = String(text || "").trim();
  const menu = menuBlocks(context);
  if (!body || !menu.length || body.length > MAX_SECTION_CHARS) return null;
  return [{ type: "section", text: { type: "mrkdwn", text: body } }, ...menu];
}

// The automation button alone under a notice (a reminder, a failure notice posted outside the run
// thread), as one message's blocks; null when the text cannot ride a section block.
export function noticeWithAutomationBlocks(text, { channel = "", threadTs = "", automationId = "" } = {}) {
  const body = String(text || "").trim();
  const button = automationButton(channel, threadTs, automationId);
  if (!body || !button || body.length > MAX_SECTION_CHARS) return null;
  return [{ type: "section", text: { type: "mrkdwn", text: body } }, { type: "actions", elements: [button] }];
}

// ⏰ Automation leading a card's own controls (a reminder's Acknowledge card): put first in the card's
// first actions row, or in a row of its own when the card has none. The card is not changed.
export function withAutomationButton(blocks, { channel = "", threadTs = "", automationId = "" } = {}) {
  const button = automationButton(channel, threadTs, automationId);
  if (!button || !Array.isArray(blocks)) return blocks;
  const row = blocks.findIndex(block => block?.type === "actions");
  if (row === -1) return [...blocks, { type: "actions", elements: [button] }];
  return blocks.map((block, index) => (index === row ? { ...block, elements: [button, ...(block.elements || [])] } : block));
}

export function reviewFileButtons(result, { channel = "", threadTs = "", authorId = "" } = {}) {
  if (!channel) return [];
  return referencedWorkspaceFiles(result?.content, result?.cwd).map((file, index) => ({
    type: "button",
    // Slack rejects duplicate action_ids inside one actions block. Keep the stable prefix so the
    // shared FILES_ACTION_PATTERN handler still owns every direct-preview control.
    action_id: `${FILES_ACTION_ID}_review_${index}`,
    text: { type: "plain_text", text: menuFileLabel(file.name).slice(0, 75), emoji: true },
    accessibility_label: `Open ${file.name} in channel files`.slice(0, 75),
    value: fileActionValue("open_file", { c: channel, t: threadTs || "", u: authorId || "", p: file.relative }),
  }));
}

export function footerButtons(result, { channel = "", threadTs = "", authorId = "", sudo, automationId = "" } = {}) {
  const menu = menuButtons({ channel, threadTs, authorId, sudo, automationId });
  if (!menu.length) return [];
  return [...menu, ...reviewFileButtons(result, { channel, threadTs, authorId })];
}

// Slack's native 👍 / 👎 answer feedback (a `context_actions` block with `feedback_buttons`). The
// click is recorded as a `reply_feedback` event (slack/app.js) — the value names the verdict, the
// message it rode identifies the answer. Bound like the menu: `u` is the requester (or "" for an
// automation post), and the handler accepts any channel member's verdict either way, since a
// reader's opinion of an answer is not a privilege.
export const REPLY_FEEDBACK_ACTION_ID = "cg_reply_feedback";
export function feedbackBlocks({ channel = "", threadTs = "", authorId = "" } = {}) {
  if (!channel) return [];
  const bound = JSON.stringify({ c: channel, t: threadTs || "", u: authorId || "" });
  return [{
    type: "context_actions",
    elements: [{
      type: "feedback_buttons",
      action_id: REPLY_FEEDBACK_ACTION_ID,
      positive_button: { text: { type: "plain_text", text: "Mark as done (thread owner only)" }, accessibility_label: "Mark conversation as done (thread owner only)", value: `up:${bound}` },
      negative_button: { text: { type: "plain_text", text: "Move to Later (thread owner only)" }, accessibility_label: "Move conversation to Later (thread owner only)", value: `down:${bound}` },
    }],
  }];
}

// Decode a feedback click's value. Returns null for anything that isn't ours.
export function parseFeedbackValue(value) {
  const raw = String(value || "");
  const separator = raw.indexOf(":");
  const verdict = separator === -1 ? raw : raw.slice(0, separator);
  if (verdict !== "up" && verdict !== "down") return null;
  let bound = {};
  if (separator !== -1) {
    try { bound = JSON.parse(raw.slice(separator + 1)) || {}; } catch { bound = {}; }
  }
  return { verdict, channel: String(bound.c || ""), threadTs: String(bound.t || ""), authorId: String(bound.u || "") };
}

// Same run-stats footer as footerText, but as Block Kit — used to append the footer to a
// streamed reply (chat.stopStream takes `blocks`, not appended text): the compact stats context
// directly above the actions row holding the menu (and any referenced-file buttons), then the
// 👍/👎 feedback controls. `feedback:false` leaves the controls out (the retry tier progress.js
// uses when Slack rejects the richer block set).
export function footerBlocks(result, context = {}, { feedback = true } = {}) {
  const buttons = footerButtons(result, context);
  const stats = { type: "context", elements: [{ type: "mrkdwn", text: footerText(result) }] };
  const menu = buttons.length ? [stats, { type: "actions", elements: buttons }] : [stats];
  return feedback ? [...menu, ...feedbackBlocks(context)] : menu;
}
