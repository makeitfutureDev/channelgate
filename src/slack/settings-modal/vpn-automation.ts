// The Slack Settings modal's VPN row (drawn after the page opens, switched through the settings
// layer) and its Schedules page controls (pause, resume, delete). Moved out of src/slack/app.js
// (bf-app-settings-helpers).
import { getScheduleMaxPerChannel } from "../../config/settings.js";
import { countEnabledForChannel, deleteSchedule as deleteScheduleJs, listForChannel as listForChannelJs, updateSchedule } from "../../config/schedules.js";
import { changeSettings, describeSettings } from "../../gateway/settings/service.ts";
import { VPN_ENABLED } from "../../gateway/settings/vpn.ts";
import { logEvent } from "../../util/logger.js";
import {
  assertVpnActionBinding, buildChannelSettingsErrorView, escapeMrkdwn, parseActionValue as parseChannelSettingsActionValue, parseSettingsMetadata,
  CHANNEL_SETTINGS_AUTOMATION_DELETE_ACTION_ID, CHANNEL_SETTINGS_AUTOMATION_TOGGLE_ACTION_ID, CHANNEL_SETTINGS_VPN_TOGGLE_ACTION_ID,
} from "../channel-settings.js";
import {
  channelSettingsContext, settingsClickAdmission, settingsRuntimeDoor, SETTINGS_PURPOSE,
  type Loose, type SettingsState, type SlackClient, type SlackHandlerArgs,
} from "./access.ts";
import { settingsRootView, settingsVpnView } from "./snapshot.ts";

// The JavaScript helpers below take more than TypeScript infers from their default values
// (`meta = null`, `options = {}`); they are called here as the untyped functions they are.
type Js = (...args: any[]) => any;
const listForChannel = listForChannelJs as Js;
const deleteSchedule = deleteScheduleJs as Js;

// One Automations-page control, applied by the caller only after channelSettingsContext admitted
// the clicker. The authority is the one the agent's own schedule tools give any authorized user.
// The row is looked up among THIS channel's schedules, so an id from another channel (or a row
// deleted since the page was drawn) is refused rather than touched. Returns the page notice.
export async function applyAutomationAction({ channelId, slug, actorId, actionId, command = {} }: {
  channelId: string; slug: string; actorId: string; actionId: string; command?: Loose;
}) {
  const id = String(command.id || "");
  const sched: Loose | undefined = listForChannel(channelId).find((row: Loose) => row.id === id);
  if (!sched) throw new Error("That automation no longer exists in this channel. Reopen Settings to see the current list.");
  const title = escapeMrkdwn(String(sched.description || sched.loopReason || sched.prompt || id).slice(0, 80));
  if (actionId === CHANNEL_SETTINGS_AUTOMATION_DELETE_ACTION_ID) {
    deleteSchedule(id, channelId);
    await logEvent("schedule_deleted", { channel: channelId, slug, schedule: id, author: actorId, via: "slack_settings" });
    return `🗑️ Removed *${title}*.`;
  }
  if (actionId !== CHANNEL_SETTINGS_AUTOMATION_TOGGLE_ACTION_ID) throw new Error("This channel settings control expired. Open Settings again from a recent reply.");
  if (sched.loop || sched.once || sched.runAt) throw new Error("Only recurring schedules can be paused. Delete this one instead.");
  const enable = command.enabled === true;
  if (enable && !sched.enabled) {
    const max = getScheduleMaxPerChannel();
    if (countEnabledForChannel(channelId) >= max) throw new Error(`This channel already has ${max} enabled schedules (the limit). Pause or delete one first.`);
  }
  updateSchedule(id, { enabled: enable });
  await logEvent("schedule_updated", { channel: channelId, slug, schedule: id, enabled: enable, author: actorId, via: "slack_settings" });
  return `${enable ? "▶️ Resumed" : "⏸️ Paused"} *${title}*.`;
}

// Membership is a live Slack request. Re-read both channel policy and global roles AFTER it
// resolves, so a revocation during that request is what the VPN row is built for. Who may switch
// the VPN is the settings layer's call, made again when the switch is made.
export async function channelVpnSettingsContext(client: SlackClient, state: SettingsState, userId: string) {
  if (!userId || state.ownerId !== userId) throw new Error("This channel settings view isn't yours. Open your own from a recent reply.");
  await channelSettingsContext(client, { channelId: state.channelId, userId, expectedSlug: state.slug, verifyMembership: true });
  return channelSettingsContext(client, { channelId: state.channelId, userId, expectedSlug: state.slug });
}

// Never spend a Slack trigger's lifetime on service subprocesses. Render first, then hydrate;
// the returned view hash prevents a slow status response overwriting a newer tab selection.
export async function hydrateChannelVpnSettings(client: SlackClient, view: Loose, state: SettingsState, {
  describe = describeSettings, context = channelVpnSettingsContext, rootView = settingsRootView,
}: { describe?: typeof describeSettings; context?: typeof channelVpnSettingsContext; rootView?: typeof settingsRootView } = {}) {
  try {
    const first = await context(client, state, state.ownerId);
    const vpn = await settingsVpnView({ ...first.entry, channelId: state.channelId }, first.meta, state.ownerId, { describe });
    const { entry, meta, userIsAdmin } = await context(client, state, state.ownerId);
    await client.views.update({ view_id: view.id, ...(view.hash ? { hash: view.hash } : {}),
      view: await rootView(entry, meta, { ...state, tab: "agent" }, userIsAdmin, { vpn }),
    });
  } catch (error) {
    // Hash conflicts mean the user already moved on; do not replace that newer view.
    if ((error as Loose)?.data?.error === "hash_conflict") return;
    await client.views.update({ view_id: view.id, ...(view.hash ? { hash: view.hash } : {}),
      view: buildChannelSettingsErrorView((error as Error).message || "Couldn't read VPN status. Reopen Settings and try again."),
    }).catch(() => {});
  }
}

// The VPN row's two buttons, each bound to this view's channel, slug and owner. Turn on / Turn off
// is a change of the settings layer's `vpn.enabled` through the page's door: the layer checks who
// may switch it — when it starts and again inside the control's lock — and hands the change to the
// VPN control, whose audit rows name this door. Refresh reads the layer's view again. Either way
// the row is drawn from what the layer answers afterwards; a refusal is the error view, in the
// layer's words.
export async function handleChannelVpnSettingsAction({ ack, body, action, client }: SlackHandlerArgs, {
  describe = describeSettings, change = changeSettings,
  context = channelVpnSettingsContext, rootView = settingsRootView,
}: { describe?: typeof describeSettings; change?: typeof changeSettings; context?: typeof channelVpnSettingsContext; rootView?: typeof settingsRootView } = {}) {
  await ack();
  try {
    if (body?.view?.callback_id !== "cg_channel_settings_modal") throw new Error(SETTINGS_PURPOSE.expired);
    const state = parseSettingsMetadata(body.view.private_metadata);
    const userId = body?.user?.id;
    if (!userId || state.ownerId !== userId) throw new Error("This channel settings view isn't yours. Open your own from a recent reply.");
    const command = parseChannelSettingsActionValue(action?.value);
    assertVpnActionBinding(state, command, action?.action_id);
    const current = await context(client, state, userId);
    if ((action as Loose).action_id === CHANNEL_SETTINGS_VPN_TOGGLE_ACTION_ID) {
      const door = settingsRuntimeDoor(userId, settingsClickAdmission(async () => { await context(client, state, userId); }));
      const result = await change({ target: { channelId: state.channelId, slug: current.entry.slug }, scope: "channel",
        changes: [{ key: VPN_ENABLED, value: command.enabled }] }, door);
      if (!result.ok) throw new Error(result.refusal.text);
    }
    const { entry, meta, userIsAdmin } = await context(client, state, userId);
    const vpn = await settingsVpnView({ ...entry, channelId: state.channelId }, meta, userId, { describe });
    await client.views.update({ view_id: body.view.id, ...(body.view.hash ? { hash: body.view.hash } : {}),
      view: await rootView(entry, meta, { ...state, tab: "agent" }, userIsAdmin, { vpn }),
    });
  } catch (error) {
    if (body?.view?.id && (error as Loose)?.data?.error !== "hash_conflict") await client.views.update({
      view_id: body.view.id, ...(body.view.hash ? { hash: body.view.hash } : {}),
      view: buildChannelSettingsErrorView((error as Error).message || "Couldn't change the VPN. Reopen Settings to check its status."),
    }).catch(() => {});
  }
}
