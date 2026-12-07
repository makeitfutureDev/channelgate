import { getChannelEntry } from "../config/store.js";
import { accessContext } from "./home-threads.js";
import { activityAutomationPath, createActivityGrantUrl } from "../web/activity.js";
import { getSchedules } from "../config/schedules.js";

export const REPLY_DASHBOARD_ACTION_ID = "cg_reply_dashboard";
export const REPLY_AUTOMATION_ACTION_ID = "cg_reply_automation";
const OPEN_ACTION_ID = "cg_reply_dashboard_open";

// Shared replies carry only a control, never a user's bearer grant. Issue a fresh link privately
// for the verified clicker, including when they click somebody else's or an automation's reply.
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
    const entry = await getChannelEntry(channel);
    const access = await accessContext(client, userId);
    if ((!access.user.approved && !access.user.isAdmin) || !await access.allows(entry && { ...entry, channelId: channel }, threadTs)) {
      throw new Error("You are not authorized to open Activity from this conversation.");
    }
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
      "You are not authorized to open Activity from this conversation.",
      "Activity needs a Public URL. Ask an administrator to configure it, or use Activity in Slack Home."]
      .includes(error.message) ? error.message : "Couldn't open Activity. Try again from Slack Home.";
    await client.chat.postEphemeral({ channel, user: userId, text });
  }
}

const AUTOMATION_MESSAGES = {
  unavailable: "This Automation button is unavailable. Open Automations from your Activity dashboard.",
  denied: "You are not authorized to open this automation.",
  gone: "This automation no longer exists.",
  noUrl: "Activity needs a Public URL. Ask an administrator to configure it, or use Activity in Slack Home.",
};

// ⏰ Automation on an automation's post: the same private, per-clicker launch as Dashboard, landing
// on THIS automation's Settings tab. The button names a schedule id only; the clicker must be
// allowed in this conversation, the automation must still live here, and a `/sudo` automation is
// shown to administrators only (the board's own rule, gateway/automations-view.js).
export async function handleReplyAutomationAction({ ack, body, action, client }, { teamId, baseUrl, schedules = getSchedules } = {}) {
  await ack();
  const userId = body?.user?.id;
  const channel = body?.channel?.id || body?.container?.channel_id;
  if (!userId || !channel) return;
  let threadTs = body?.message?.thread_ts || body?.message?.ts || "";
  try {
    const command = JSON.parse(action?.value || "{}");
    if (command.o !== "automation" || command.c !== channel || !command.s || !teamId || (body?.team?.id && body.team.id !== teamId)) {
      throw new Error(AUTOMATION_MESSAGES.unavailable);
    }
    threadTs = command.t || threadTs;
    const entry = await getChannelEntry(channel);
    const access = await accessContext(client, userId);
    if ((!access.user.approved && !access.user.isAdmin) || !await access.allows(entry && { ...entry, channelId: channel }, threadTs)) {
      throw new Error(AUTOMATION_MESSAGES.denied);
    }
    const schedule = schedules().find((s) => s.id === String(command.s) && s.channelId === channel);
    if (!schedule) throw new Error(AUTOMATION_MESSAGES.gone);
    if (schedule.sudo && !access.user.isAdmin) throw new Error(AUTOMATION_MESSAGES.denied);
    const next = activityAutomationPath(channel, schedule.id);
    const url = next ? createActivityGrantUrl({ ownerId: userId, teamId, baseUrl, next }) : "";
    if (!next) throw new Error(AUTOMATION_MESSAGES.unavailable);
    if (!url) throw new Error(AUTOMATION_MESSAGES.noUrl);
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
    const text = Object.values(AUTOMATION_MESSAGES).includes(error.message) ? error.message : "Couldn't open the automation. Try again from your Activity dashboard.";
    await client.chat.postEphemeral({ channel, user: userId, ...(threadTs ? { thread_ts: threadTs } : {}), text });
  }
}

export function registerReplyDashboardActions(app, { teamId }) {
  app.action(REPLY_DASHBOARD_ACTION_ID, (args) => handleReplyDashboardAction(args, { teamId }));
  app.action(REPLY_AUTOMATION_ACTION_ID, (args) => handleReplyAutomationAction(args, { teamId }));
  app.action(OPEN_ACTION_ID, async ({ ack }) => { await ack(); });
}
