// `/my`: a person's OWN settings, typed in any conversation of any chat system and answered only
// privately (src/gateway/chat-home.ts answers it like `/home`):
//
//   /my                          every personal setting this door shows, one per line
//   /my reminders                one of them
//   /my reminders off            change it (on/off, a choice, or text)
//
// The settings, their checks and their one writer are the settings layer's
// (src/gateway/settings/personal.ts); this file is the "command" door and the short names people
// type. The layer decides who may: only the verified author, for themselves. A key is never typed
// (the layer excludes the Composio key from this door), and nothing here is answered in the
// shared conversation.
import { getUser } from "../config/store.js";
import { personalDoor } from "./personal-settings.ts";
import { PERSONAL_COMPOSIO_TOKEN } from "./settings/personal.ts";
import { describeSettings, changeSettings, SettingsReadRefused } from "./settings/service.ts";
import type { DoorContext, SettingView } from "./settings/types.ts";

/** The short names `/my` takes, beside the keys themselves. */
export const MY_SETTING_NAMES: Readonly<Record<string, string>> = Object.freeze({
  reminders: "personal.nudges",
  summaries: "personal.followupDigests",
  mentions: "personal.replyMentions",
  "voice-clips": "personal.voiceAutoStart",
  "voice-language": "personal.voice.language",
  "voice-style": "personal.voice.style",
  "voice-patience": "personal.voice.patience",
  "voice-provider": "personal.voice.provider",
  "voice-speed": "personal.voice.taskSpeed",
  "voice-commands": "personal.voice.commands",
  "voice-instructions": "personal.voice.instructions",
  "mute-phrases": "personal.voice.mutePhrases",
  "unmute-phrases": "personal.voice.unmutePhrases",
  composio: "personal.composioToken",
});
const SHORT_NAME = Object.fromEntries(Object.entries(MY_SETTING_NAMES).map(([name, key]) => [key, name]));
const NOT_A_USER = "Your own settings are for approved users. An administrator can approve you.";
/** A key typed into a message stays in that conversation's history: the person is told to remove it. */
export const DELETE_TYPED_KEY = "⚠️ Now delete the message that contained the key: it stays readable in this conversation's history (and search) until you do.";

/** The command door for one verified author: answered privately, and only while they are a user. */
export function myCommandDoor(actor: string, source = "command"): DoorContext {
  return personalDoor({ door: "command", source, accountId: actor, surface: "private",
    admission: async () => {
      const user = (await (getUser as (id: string) => Promise<{ approved?: boolean; isAdmin?: boolean } | null>)(actor).catch(() => null)) || {};
      if (user.approved !== true && user.isAdmin !== true) throw new Error(NOT_A_USER);
    } });
}

const keyOf = (name: string): string => MY_SETTING_NAMES[name.toLowerCase()] || (name.startsWith("personal.") ? name : "");
const choices = (view: SettingView): string => (view.kind === "toggle" ? " (on/off)"
  : view.options?.length ? ` (${view.options.map((option) => option.value).join(", ")})` : "");
const line = (view: SettingView): string => `• \`${SHORT_NAME[view.key] || view.key}\` — ${view.said}${view.editable ? choices(view) : ` — ${view.reason}`}`;

/** The private answer to `/my …` for `actor`, after making the change it asks for. */
export async function myCommandText({ actor, text, source = "command", onChanged }: { actor: string; text: string; source?: string; onChanged?: () => void }): Promise<string> {
  const door = myCommandDoor(actor, source);
  const [, name = "", ...rest] = String(text || "").trim().split(/\s+/);
  const value = rest.join(" ");
  let views: SettingView[];
  try {
    views = await describeSettings({}, door, { scope: "person" });
  } catch (error) {
    if (error instanceof SettingsReadRefused) return error.refusal.text;
    throw error;
  }
  if (!views.length) return NOT_A_USER;
  if (!name) {
    return ["⚙️ **Your own settings** (yours only, in every conversation):", ...views.map(line),
      "Change one: `/my reminders off`, `/my voice-style concise`. A Composio key is entered only in your private settings (Slack App Home, your private browser settings or the Activity page)."].join("\n");
  }
  const key = keyOf(name);
  const view = views.find((candidate) => candidate.key === key);
  if (!key) return `I don't know a setting called \`${name}\`. Send \`/my\` for the list.`;
  if (!value) return view ? line(view) : `\`${name}\` is not changed here. Send \`/my\` for the list.`;
  const result = await changeSettings({ target: {}, scope: "person", changes: [{ key, value }] }, door);
  if (!result.ok) return `🚫 ${result.refusal.text} Nothing was changed.${key === PERSONAL_COMPOSIO_TOKEN ? `\n${DELETE_TYPED_KEY}` : ""}`;
  if (!result.changed.length) return `Nothing changed: ${view ? view.said : "that is already your setting"}.`;
  onChanged?.();
  return `✅ Changed for you — ${result.changed.map((outcome) => outcome.said).join("; ")}.${result.notes.length ? ` ${result.notes.join(" ")}` : ""}`;
}
