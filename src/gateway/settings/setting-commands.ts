// The typed commands the settings definitions declare (`command` on a definition), generated once
// for every chat system: `/mode`, `/auto`, `/lean` and `/network` today. Grammar:
//
//   /<name> [channel] [value]
//
// With no value the command shows the setting as it applies here; with one it changes the
// conversation's setting through the settings layer (./service.ts changeSettings), which decides
// who may (./posture.ts), writes the audited record and words a refusal. `channel` may be typed
// for symmetry with /model and /effort: these settings belong to the whole conversation anyway.
// A definition may reserve the bare form for a narrower scope this build does not offer yet
// (`needsScopeWord`: `/lean on` is meant for one thread): that form is refused in words, and only
// `/lean channel on|off` changes the conversation.
// `default` is refused in words: these settings have no level above the conversation to follow.
import type { ChannelSettings } from "../../config/channel-settings.ts";
import type { Command, CommandContext, CommandEmit, CommandIntake } from "../commands.ts";
import { SETTINGS } from "./registry.ts";
import { changeSettings, describeSettings } from "./service.ts";
import type { DoorContext, SettingDefinition, SettingOption, SettingValue } from "./types.ts";

const INTAKES: readonly CommandIntake[] = ["slack-pipeline", "platform-ingest"];
const SOURCE: Record<CommandIntake, string> = { "slack-pipeline": "slack-command", "platform-ingest": "chat-command" };

/** What follows the name: whether `channel` was typed, and the value text ("" to show it). */
export function parseSettingCommand(arg: string): { channel: boolean; value: string } {
  const words = String(arg ?? "").trim().split(/\s+/).filter(Boolean);
  const channel = words[0]?.toLowerCase() === "channel";
  return { channel, value: (channel ? words.slice(1) : words).join(" ") };
}

function commandDoor(ctx: CommandContext): DoorContext {
  return {
    door: "command",
    source: SOURCE[ctx.intake],
    surface: "shared",
    actor: { accountId: ctx.actor, principal: "person", trusted: true },
    admission: ctx.admission || (async () => {}),
  };
}

// Who changes it, as the help line says: the setting's rule for switching it on.
const whoChanges = (definition: SettingDefinition): string =>
  (definition.authority("channel", { from: false, to: true }) === "admin" ? "Only an organization admin changes it" : "An organization admin changes a channel's; a direct message's owner their own");

const valueText = (value: SettingValue, options: SettingOption[] | null): string =>
  typeof value === "boolean" ? (value ? "on" : "off") : options?.find((option) => option.value === value)?.label || String(value);

/** The command a definition declares, for the command registry (../commands.ts). */
function settingCommand(definition: SettingDefinition): Command {
  const declared = definition.command!;
  const label = definition.label;
  return {
    name: declared.name,
    ...(declared.aliases ? { aliases: declared.aliases } : {}),
    summary: definition.description,
    control: true,
    may: "participant",
    intakes: INTAKES,
    help: {
      "slack-pipeline": `• \`${declared.usage}\` — ${label}: ${definition.description} ${whoChanges(definition)}`,
      "platform-ingest": declared.usage,
    },
    parse: (arg: string) => parseSettingCommand(arg),
    run: async (ctx: CommandContext, args: unknown, emit: CommandEmit) => {
      const { channel, value } = args as ReturnType<typeof parseSettingCommand>;
      const target = { channelId: String(ctx.meta.channelId || ctx.channelId), slug: ctx.slug };
      const door = commandDoor(ctx);
      if (!value) {
        const [view] = await describeSettings(target, door, { scope: "channel", keys: [definition.key] });
        const detail = view && declared.detail ? `\n${declared.detail(ctx.meta as ChannelSettings)}` : "";
        await emit({ kind: "said", text: view ? `${label}: ${valueText(view.effective, view.options)}. Change it with ${declared.usage}.${detail}` : `${label} does not apply here.` });
        return;
      }
      if (value.toLowerCase() === "default") {
        await emit({ kind: "said", text: `${label} has no default to follow: it belongs to this conversation. Name a value: ${declared.usage}.` });
        return;
      }
      if (declared.needsScopeWord && !channel) {
        await emit({ kind: "said", text: `Nothing was changed: ${declared.needsScopeWord}` });
        return;
      }
      const result = await changeSettings({ target, scope: "channel", changes: [{ key: definition.key, value }] }, door);
      if (!result.ok) {
        await emit({ kind: "said", text: `Nothing was changed: ${result.refusal.text}` });
        return;
      }
      const moved = result.changed.find((outcome) => outcome.key === definition.key);
      const [view] = await describeSettings(target, door, { scope: "channel", keys: [definition.key] });
      const now = view ? valueText(view.effective, view.options) : value;
      await emit({ kind: "said", text: moved ? `✅ ${label} is now ${now} for this conversation. Applies to the next turn.${result.notes.length ? ` ${result.notes.join(" ")}` : ""}` : `${label} is already ${now}.` });
    },
  };
}

/** Every typed command the settings definitions declare, in declaration order. */
export function settingCommands(): Command[] {
  return SETTINGS.all().filter((definition) => definition.command).map(settingCommand);
}
