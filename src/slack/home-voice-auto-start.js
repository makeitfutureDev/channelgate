// Voice auto-start is personal: only the authenticated clicking user can change their setting.
import { slackActorId } from "./actor.js";
import { appHomeDoor } from "./home-settings-door.ts";
import { changePersonalSettings } from "../gateway/personal-settings.ts";

export const VOICE_AUTO_START_HOME_TOGGLE_ACTION = "cg_home_voice_auto_start_toggle";

export function voiceAutoStartHomeBlocks({ enabled = false } = {}) {
  return [{
    type: "section",
    text: {
      type: "mrkdwn",
      text: `*Start on voice clips in agent threads* — ${enabled ? "on" : "off"}\nWhen you reply with a voice clip in a thread where I answered last, I start without an @mention or 🤖. Never on top-level channel messages, and never when the clip mentions someone.`,
    },
    accessory: {
      type: "button",
      action_id: VOICE_AUTO_START_HOME_TOGGLE_ACTION,
      value: enabled ? "off" : "on",
      text: { type: "plain_text", text: enabled ? "Turn off" : "Turn on", emoji: false },
      ...(enabled ? {} : { style: "primary" }),
    },
  }];
}

export function registerVoiceAutoStartHomeActions(app, { publishHome } = {}) {
  app.action(VOICE_AUTO_START_HOME_TOGGLE_ACTION, async ({ ack, body, action, client }) => {
    await ack();
    const userId = slackActorId(body);
    const value = action?.value;
    if (!userId || !["on", "off"].includes(value)) return;
    const enabled = value === "on";
    try {
      // The settings layer's one writer stores it and writes its audit row (src/gateway/settings/personal.ts).
      const result = await changePersonalSettings(appHomeDoor(userId), { "personal.voiceAutoStart": enabled });
      if (!result.ok) throw new Error(result.refusal.text);
      if (typeof publishHome === "function") await publishHome(client, userId);
    } catch (error) {
      console.error("[slack] voice auto-start preference error:", error.message);
    }
  });
}
