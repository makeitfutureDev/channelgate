// The typed commands the settings definitions declare (`command` on a definition), generated once
// for every chat system: `/mode`, `/auto`, `/lean` and `/network` (./posture.ts), `/workdir`,
// `/folders` and `/drive` (./workspace.ts), `/agent-description`, `/agent-examples` and
// `/agent-hidden` (./directory.ts), and `/vpn` (./vpn.ts). Grammar:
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
// The value is kept as typed, apart from the surrounding blanks and the scope word: a path or a
// description may hold two spaces in a row, a list of folders one entry per line. A definition
// whose value is free text (`freeText`: a description may begin with "Channel") reads no scope word.
import type { ChannelSettings } from "../../config/channel-settings.ts";
import type { Command, CommandContext, CommandEmit, CommandIntake } from "../commands.ts";
import { SETTINGS } from "./registry.ts";
import { changeSettings, describeSettings } from "./service.ts";
import type { AuthorityRule, DoorContext, SettingDefinition, SettingOption, SettingValue } from "./types.ts";

const INTAKES: readonly CommandIntake[] = ["slack-pipeline", "platform-ingest"];
const SOURCE: Record<CommandIntake, string> = { "slack-pipeline": "slack-command", "platform-ingest": "chat-command" };

/** What follows the name: whether `channel` was typed, and the value text as typed ("" to show it). */
export function parseSettingCommand(arg: string, { scopeWord = true }: { scopeWord?: boolean } = {}): { channel: boolean; value: string } {
  const text = String(arg ?? "").trim();
  const word = scopeWord ? /^channel(?:\s+|$)/i.exec(text) : null;
  return { channel: Boolean(word), value: word ? text.slice(word[0].length).trim() : text };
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
const WHO_CHANGES: Record<AuthorityRule, string> = {
  admin: "Only an organization admin changes it",
  manager: "Whoever manages the conversation changes it",
  "owner-or-manager": "Whoever manages the conversation (in a direct message, its owner) changes it",
  "owner-or-manager-strict": "Whoever manages the conversation (in a direct message, its owner; in an older one, an organization admin) changes it",
  "owner-or-admin": "An organization admin changes a channel's; a direct message's owner their own",
  participant: "Anyone taking part in the conversation changes it",
  self: "Only the person it belongs to changes it",
  operator: "It is changed in the admin dashboard only",
};
export const whoChanges = (definition: SettingDefinition): string => WHO_CHANGES[definition.authority("channel", { from: false, to: true })];

/** A value in an answer: on/off, an option's label, a list's entries separated by `;`, "none" for nothing. */
const valueText = (value: SettingValue, options: SettingOption[] | null): string => {
  if (typeof value === "boolean") return value ? "on" : "off";
  const listed = options?.find((option) => option.value === value)?.label;
  if (listed) return listed;
  const text = Array.isArray(value) ? value.join("; ") : String(value);
  return text ? text.split("\n").join("; ") : "none";
};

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
    parse: (arg: string) => parseSettingCommand(arg, { scopeWord: !declared.freeText }),
    run: async (ctx: CommandContext, args: unknown, emit: CommandEmit) => {
      const { channel, value } = args as ReturnType<typeof parseSettingCommand>;
      const target = { channelId: String(ctx.meta.channelId || ctx.channelId), slug: ctx.slug };
      const door = commandDoor(ctx);
      if (!value) {
        const [view] = await describeSettings(target, door, { scope: "channel", keys: [definition.key] });
        const detail = view && declared.detail ? `\n${declared.detail(ctx.meta as ChannelSettings)}` : "";
        const status = view?.detail ? ` ${view.detail}` : "";
        await emit({ kind: "said", text: view ? `${label}: ${valueText(view.effective, view.options)}.${status} Change it with ${declared.usage}.${detail}` : `${label} does not apply here.` });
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
      // A change that applies at once answers what its control read after it: not read again.
      const [view] = moved && declared.appliesNow ? [] : await describeSettings(target, door, { scope: "channel", keys: [definition.key] });
      const now = view ? valueText(view.effective, view.options) : moved ? valueText(moved.effective, null) : value;
      // A change that applies at once and did not move says why, in its control's words (what it
      // read after acting, or the status read now): an unreadable or failed service is not "already" silent.
      const why = declared.appliesNow && !moved ? (result.notes.length ? result.notes : view?.detail ? [view.detail] : []) : [];
      await emit({ kind: "said", text: moved ? `✅ ${label} is now ${now} for this conversation.${declared.appliesNow ? "" : " Applies to the next turn."}${result.notes.length ? ` ${result.notes.join(" ")}` : ""}` : `${label} is already ${now}.${why.length ? ` ${why.join(" ")}` : ""}` });
    },
  };
}

/** Every typed command the settings definitions declare, in declaration order. */
export function settingCommands(): Command[] {
  return SETTINGS.all().filter((definition) => definition.command).map(settingCommand);
}
