// Reply-footer cluster: the run-stats line ("Opus 4.8 1M · high · 14.4s · 36.8k/192 · $0.31 · 18%"),
// its Block Kit form, and the reply menu (Fork / 📂 Files / 🔑 Variables / ⚙️ Settings / 📊 Dashboard) that rides under it.
// Extracted from slack/app.js (the 2026-08 restructure notes (internal repo) Phase 2.4) so
// unattended delivery (slack/deliver.js) and the Bolt wiring share one implementation without
// importing the whole app module.
import { adapterFor, engineDisplayName, resumeCommandFor, requireAdapter } from "../engines/registry.js";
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

// The terminal command that reopens a thread's session locally. It `cd`s into the channel's
// working folder first, because Claude/Codex locate a session by the directory you run them in
// (running it elsewhere gives "No conversation found"). Returns "" without a session/cwd.
// `target` (a RuntimeTarget) is optional and only matters for a runtime whose sessions cannot be
// reopened from a bare shell: resumeCommandFor wraps the engine's own command in the backend's form
// (an exec into the channel's container), and the `cd` that a host resume needs is then already
// carried by that command. A host target — or none — returns the engine command verbatim, so this
// stays today's `cd "<folder>" && <cmd>` line, byte for byte.
export function buildResumeCommand(cwd, sessionId, engine, target = null) {
  if (!sessionId || !cwd) return "";
  // A license deleted since this session ran has no command to offer; a footer never throws for it.
  if (!adapterFor(engine)) return "";
  if (requireAdapter(engine).channelScoped && !target?.meta?.channelId) return "";
  const base = requireAdapter(engine).resumeCommand(sessionId, { target });
  const wrapped = target ? resumeCommandFor(engine, sessionId, { target }) : base;
  if (wrapped && wrapped !== base) return wrapped;
  return `cd ${JSON.stringify(cwd)} && ${base}`;
}

// What `/resume` with no argument answers. A license whose credential stays with the gateway has no
// terminal form: its command only prints why, and names no session. The thread's id is then given
// by itself, because `/resume <id>` in another thread of the channel is the one way left to carry
// that conversation somewhere else.
export function resumeCommandReply(cmd, sessionId, engine) {
  if (!cmd) return "No session in this thread yet — send a message first. To continue an existing session here, use `/resume <command or session id>`.";
  if (!String(cmd).includes(String(sessionId))) {
    return `🔒 This thread's session runs on ${engineDisplayName(engine)}, whose credential stays with the gateway, so it cannot be opened in a terminal. ` +
      `Its id is \`${sessionId}\` — to continue it in another thread of this channel, send \`/clear\` here and \`/resume ${sessionId}\` there.`;
  }
  return `💻 Open this thread's session in a terminal on the gateway machine:\n\`\`\`${cmd}\`\`\`\n_Paste that line back as \`/resume <command>\` in this channel to continue the session from a thread._`;
}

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
export function filesButton(channelId, threadTs, authorId = "", label = "📂 Files") {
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
export function secretsButton(channelId, threadTs, authorId = "", label = "🔑 Variables") {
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
export function settingsButton(channelId, threadTs, authorId = "", label = "⚙️ Settings") {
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
    text: { type: "plain_text", text: "📊 Dashboard", emoji: true },
    accessibility_label: "Open your personal Activity page",
    value: JSON.stringify({ o: "open", c: channelId, t: threadTs || "", u: authorId || "" }),
  };
}

// Opens THIS automation's settings in the clicker's Activity dashboard. It rides first on every post
// an automation makes (its result, its failure notice, a reminder). Like Dashboard the value carries
// no credential: the click mints the clicker's own private link (slack/reply-dashboard.js).
export function automationButton(channelId, threadTs, automationId) {
  if (!channelId || !automationId) return null;
  return {
    type: "button",
    action_id: REPLY_AUTOMATION_ACTION_ID,
    text: { type: "plain_text", text: "⏰ Automation", emoji: true },
    accessibility_label: "Open this automation's settings in your dashboard",
    value: JSON.stringify({ o: "automation", c: channelId, t: threadTs || "", s: String(automationId) }),
  };
}

// The automation button alone under a notice (a reminder, a failure notice posted outside the run
// thread), as one message's blocks; null when the text cannot ride a section block.
export function noticeWithAutomationBlocks(text, { channel = "", threadTs = "", automationId = "" } = {}) {
  const body = String(text || "").trim();
  const button = automationButton(channel, threadTs, automationId);
  if (!body || !button || body.length > MAX_SECTION_CHARS) return null;
  return [{ type: "section", text: { type: "mrkdwn", text: body } }, { type: "actions", elements: [button] }];
}

// Opens a voice call with this channel's agent, bound to this thread (slack/call-button.js). Like
// Dashboard it is viewer-specific: the click mints the clicker's own private launch. Rendered only
// while the gateway has voice calls configured, so the menu stays the fixed four otherwise.
export function callButton(channelId, threadTs, authorId = "") {
  if (!channelId) return null;
  return {
    type: "button",
    action_id: REPLY_CALL_ACTION_ID,
    text: { type: "plain_text", text: "📞 Call", emoji: true },
    accessibility_label: "Start a voice call with the agent in this thread",
    value: JSON.stringify({ o: "open", c: channelId, t: threadTs || "", u: authorId || "" }),
  };
}

// The fixed menu, in this order, or nothing (no channel to bind to). A thread in `/sudo` posture
// LEADS with 🔓 Sudo off (slack/sudo-button.js), read live at render time, so every answer there
// shows the host posture and a one-click way back to the container. `sudo` overrides the live read
// (tests, or a caller that already knows the state).
// An automation's post (`automationId`) leads with ⏰ Automation, ahead of everything else.
export function menuButtons({ channel = "", threadTs = "", authorId = "", sudo, automationId = "" } = {}) {
  if (!channel) return [];
  const sudoOn = typeof sudo === "boolean" ? sudo : slackThreadSudoOn(channel, threadTs);
  return [
    ...(automationId ? [automationButton(channel, threadTs, automationId)] : []),
    ...(sudoOn ? [sudoOffButton(channel, threadTs, authorId)] : []),
    filesButton(channel, threadTs, authorId),
    secretsButton(channel, threadTs, authorId),
    settingsButton(channel, threadTs, authorId),
    dashboardButton(channel, threadTs, authorId),
    ...(voiceCallsAvailable() ? [callButton(channel, threadTs, authorId)] : []),
  ];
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

export function reviewFileButtons(result, { channel = "", threadTs = "", authorId = "" } = {}) {
  if (!channel) return [];
  return referencedWorkspaceFiles(result?.content, result?.cwd).map((file, index) => ({
    type: "button",
    // Slack rejects duplicate action_ids inside one actions block. Keep the stable prefix so the
    // shared FILES_ACTION_PATTERN handler still owns every direct-preview control.
    action_id: `${FILES_ACTION_ID}_review_${index}`,
    text: { type: "plain_text", text: `📄 ${file.name}`.slice(0, 75), emoji: true },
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
