import { LAUNCH_AUTOMATION_DENIED, LAUNCH_AUTOMATION_GONE, LAUNCH_AUTOMATION_UNAVAILABLE, LAUNCH_CALL_UNSURE, LAUNCH_DASHBOARD_DENIED,
  automationDestination, replyButtonAccess } from "../gateway/dashboard-launch.ts";
import { AUTOMATION_ID } from "../gateway/reply-menu.ts";
import { createActivityGrantUrl } from "../web/activity.js";

export const REPLY_DASHBOARD_ACTION_ID = "cg_reply_dashboard";
export const REPLY_AUTOMATION_ACTION_ID = "cg_reply_automation";
const OPEN_ACTION_ID = "cg_reply_dashboard_open";
const PLATFORM = "slack";

// Shared replies carry only a control, never a user's bearer grant. Issue a fresh link privately
// for the verified clicker, including when they click somebody else's or an automation's reply.
// Whether the clicker may is the rule every chat system's reply buttons share (replyButtonAccess).
export async function handleReplyDashboardAction({ ack, body, action, client }, { teamId, baseUrl } = {}) {
  await ack();
  const userId = body?.user?.id;
  const channel = body?.channel?.id || body?.container?.channel_id;
  if (!userId || !channel) return;
  let threadTs = body?.message?.thread_ts || body?.message?.ts || "";
  try {
    const command = JSON.parse(action?.value || "{}");
    if (command.c !== channel || !teamId || (body?.team?.id && body.team.id !== teamId)) {
      throw new Error("This Dashboard button is unavailable. Open Activity from Slack Home.");
    }
    threadTs = command.t || threadTs;
    const access = await replyButtonAccess({ kind: "dashboard", platform: PLATFORM, userId, conversationId: channel, threadKey: threadTs, connector: client });
    if (!access.ok) throw new Error(access.text);
    const url = createActivityGrantUrl({ ownerId: userId, teamId, baseUrl });
    if (!url) throw new Error("Activity needs a Public URL. Ask an administrator to configure it, or use Activity in Slack Home.");
    const message = `This link expires in 10 minutes.\n<${url}|Activity link>`;
    await client.chat.postEphemeral({ channel, user: userId, ...(threadTs ? { thread_ts: threadTs } : {}),
      text: message,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: message } },
        { type: "actions", elements: [{ type: "button", action_id: OPEN_ACTION_ID,
          text: { type: "plain_text", text: "Open my Activity" }, url }] },
      ],
    });
  } catch (error) {
    // Do not include API errors: the successful payload can contain a private launch credential.
    const text = ["This Dashboard button is unavailable. Open Activity from Slack Home.",
      LAUNCH_DASHBOARD_DENIED, LAUNCH_CALL_UNSURE,
      "Activity needs a Public URL. Ask an administrator to configure it, or use Activity in Slack Home."]
      .includes(error.message) ? error.message : "Couldn't open Activity. Try again from Slack Home.";
    await client.chat.postEphemeral({ channel, user: userId, text });
  }
}

// ⏰ Automation on an automation's post: the same private, per-clicker launch as Dashboard, landing
// on THIS automation's Settings tab. The button names a schedule id only. Whether the clicker may,
// and whether the automation still lives here (a `/sudo` one for administrators only), is the rule
// every chat system's Automation button shares (gateway/dashboard-launch.ts: replyButtonAccess, then
// automationDestination); Slack mints the link under its workspace binding, as Dashboard does.
const NO_PUBLIC_URL = "Activity needs a Public URL. Ask an administrator to configure it, or use Activity in Slack Home.";
// Read when a click is answered: this module and the launch rule load each other.
const automationSentences = () => [LAUNCH_AUTOMATION_DENIED, LAUNCH_AUTOMATION_GONE, LAUNCH_AUTOMATION_UNAVAILABLE, LAUNCH_CALL_UNSURE, NO_PUBLIC_URL];
export async function handleReplyAutomationAction({ ack, body, action, client }, { teamId, baseUrl } = {}) {
  await ack();
  const userId = body?.user?.id;
  const channel = body?.channel?.id || body?.container?.channel_id;
  if (!userId || !channel) return;
  let threadTs = body?.message?.thread_ts || body?.message?.ts || "";
  try {
    const command = JSON.parse(action?.value || "{}");
    if (command.o !== "automation" || command.c !== channel || !AUTOMATION_ID.test(String(command.s || "")) || !teamId || (body?.team?.id && body.team.id !== teamId)) {
      throw new Error(LAUNCH_AUTOMATION_UNAVAILABLE);
    }
    threadTs = typeof command.t === "string" && command.t ? command.t : threadTs;
    const click = { kind: "automation", platform: PLATFORM, userId, conversationId: channel, threadKey: threadTs, automationId: String(command.s), connector: client };
    const access = await replyButtonAccess(click);
    if (!access.ok) throw new Error(access.text);
    const destination = await automationDestination(click);
    if (!destination.ok) throw new Error(destination.text);
    const url = createActivityGrantUrl({ ownerId: userId, teamId, baseUrl, next: destination.next });
    if (!url) throw new Error(NO_PUBLIC_URL);
    const message = `This link expires in 10 minutes.\n<${url}|Automation settings>`;
    await client.chat.postEphemeral({ channel, user: userId, ...(threadTs ? { thread_ts: threadTs } : {}),
      text: message,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: message } },
        { type: "actions", elements: [{ type: "button", action_id: OPEN_ACTION_ID,
          text: { type: "plain_text", text: "Open automation settings" }, url }] },
      ],
    });
  } catch (error) {
    // Never echo API errors: the successful payload carries a private launch credential.
    const text = automationSentences().includes(error.message) ? error.message : "Couldn't open the automation. Try again from your Activity dashboard.";
    await client.chat.postEphemeral({ channel, user: userId, ...(threadTs ? { thread_ts: threadTs } : {}), text });
  }
}

export function registerReplyDashboardActions(app, { teamId }) {
  app.action(REPLY_DASHBOARD_ACTION_ID, (args) => handleReplyDashboardAction(args, { teamId }));
  app.action(REPLY_AUTOMATION_ACTION_ID, (args) => handleReplyAutomationAction(args, { teamId }));
  app.action(OPEN_ACTION_ID, async ({ ack }) => { await ack(); });
}
