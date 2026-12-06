// How a conversation's agent is described in the agent directory (search_agents): a short
// purpose, example tasks, and whether it is hidden from discovery (`meta.agentDirectory`).
// Declared once here and written by the one directory writer below, the same on every door (typed
// /agent-description, /agent-examples and /agent-hidden in every chat, the settings pages, the
// agent's `change_setting`); never by voice. A direct message is never a directory entry, so the
// profile does not exist there.
//
// The stored shape is gateway/agent-directory.js sanitizeAgentDirectoryProfile's, the one rule
// that normalises a profile wherever it is written or read.
import type { ChannelSettings } from "../../config/channel-settings.ts";
import { sanitizeAgentDirectoryProfile } from "../agent-directory.js";
import { logEvent } from "../../util/logger.js";
import { BY_VOICE, parseSwitch } from "./posture.ts";
import { invalid } from "./refusal.ts";
import type { OutcomeDiff, SettingWriter, WriterInput, WriterPlan } from "./service.ts";
import type { AuthorityRule, DoorEntry, ReadContext, SettingDefinition, SettingDoor, SettingTarget } from "./types.ts";

type Meta = ChannelSettings;
type Profile = { description: string; examples: string[]; hidden: boolean };
const sanitize = sanitizeAgentDirectoryProfile as (value: unknown) => Profile;

export const DIRECTORY_DESCRIPTION = "directory.description";
export const DIRECTORY_EXAMPLES = "directory.examples";
export const DIRECTORY_HIDDEN = "directory.hidden";

const MAX_DESCRIPTION = 600, MAX_EXAMPLES = 6, MAX_EXAMPLE = 160;

// Whoever manages the conversation, as the agent's tool asked (canManage); everybody in it may read it.
const managers = (): AuthorityRule => "manager";
const anyParticipant = (): AuthorityRule => "participant";
const DOORS: Record<SettingDoor, DoorEntry> = Object.freeze({ command: "open", menu: "open", activity: "open", admin: "open", voice: { excluded: BY_VOICE }, tool: "open" });
const NOT_IN_DM = "A direct message is never listed in the agent directory.";
const isDirectMessage = (meta: Meta | null): boolean => Boolean(meta && (meta.isDM === true || meta.type === "im"));
const appliesTo = (_target: SettingTarget, meta: Meta | null): string | null => (isDirectMessage(meta) ? NOT_IN_DM : null);

const profileOf = (meta: Meta | null | undefined): Profile => sanitize(meta?.agentDirectory);
const examplesText = (examples: readonly string[]): string => examples.join("\n");

const text = (raw: unknown, what: string): string => {
  if (raw == null) return "";
  if (typeof raw !== "string") throw invalid(`${what} is text.`);
  return raw;
};

/** A description as submitted: at most 600 characters; `none` (or nothing) clears it. */
export function parseDescription(raw: unknown): string {
  const trimmed = text(raw, "A description").trim();
  if (/^none$/i.test(trimmed)) return "";
  if (trimmed.length > MAX_DESCRIPTION) throw invalid(`The description is at most ${MAX_DESCRIPTION} characters; that one has ${trimmed.length}.`);
  return sanitize({ description: trimmed }).description;
}

/**
 * Example tasks as submitted: one per line, or `;` separated on one line; at most six different
 * ones of at most 160 characters each. `none` (or nothing) clears them. Stored one per line.
 */
export function parseExamples(raw: unknown): string {
  const value = Array.isArray(raw) ? raw.map((entry) => String(entry ?? "")).join("\n") : text(raw, "Examples are");
  const trimmed = value.trim();
  if (!trimmed || /^none$/i.test(trimmed)) return "";
  const entries = (/\r?\n/.test(trimmed) ? trimmed.split(/\r?\n/) : trimmed.split(";")).map((entry) => entry.trim()).filter(Boolean);
  const long = entries.find((entry) => entry.length > MAX_EXAMPLE);
  if (long) throw invalid(`An example is at most ${MAX_EXAMPLE} characters: "${long.slice(0, 40)}…" has ${long.length}.`);
  const different = new Set(entries).size;
  if (different > MAX_EXAMPLES) throw invalid(`Name at most ${MAX_EXAMPLES} examples; that list has ${different}.`);
  return examplesText(sanitize({ examples: entries }).examples);
}

const base = { group: "directory", scopes: ["channel"], writer: "directory", authority: managers, readable: anyParticipant, doors: DOORS, appliesTo } as const;
const read = <V>(of: (profile: Profile) => V) => async (ctx: ReadContext) => {
  const value = of(profileOf(ctx.meta));
  return { value, effective: value, inheritedFrom: null };
};

const description: SettingDefinition<string> = {
  ...base,
  key: DIRECTORY_DESCRIPTION,
  label: "Agent description",
  description: "What this conversation's agent is for, in a sentence or two (at most 600 characters): other conversations' agents find it with search_agents when they look for a specialist. `none` clears it.",
  kind: "text",
  read: read((profile) => profile.description),
  parse: parseDescription,
  command: { name: "agent-description", usage: "/agent-description <text>", freeText: true },
};

const examples: SettingDefinition<string> = {
  ...base,
  key: DIRECTORY_EXAMPLES,
  label: "Agent examples",
  description: "Example tasks this conversation's agent handles, shown with its directory entry: one per line, or separated by `;` on one line (at most 6, each at most 160 characters). `none` clears them.",
  kind: "text",
  multiline: true,
  read: read((profile) => examplesText(profile.examples)),
  parse: parseExamples,
  command: { name: "agent-examples", usage: "/agent-examples <one; two; three>", freeText: true },
};

const hidden: SettingDefinition<boolean> = {
  ...base,
  key: DIRECTORY_HIDDEN,
  label: "Hidden from the agent directory",
  description: "Keep this conversation's agent out of agent discovery (search_agents). It does not change who may use the conversation.",
  kind: "toggle",
  read: read((profile) => profile.hidden),
  parse: parseSwitch,
  command: { name: "agent-hidden", usage: "/agent-hidden [on|off]" },
};

export const DIRECTORY_SETTINGS: readonly SettingDefinition[] = Object.freeze([description, examples, hidden].map((definition) => Object.freeze(definition) as unknown as SettingDefinition));

// ── The writer ────────────────────────────────────────────────────────────────────────────────
/** The profile's field each setting writes. */
const FIELDS: Record<string, keyof Profile> = { [DIRECTORY_DESCRIPTION]: "description", [DIRECTORY_EXAMPLES]: "examples", [DIRECTORY_HIDDEN]: "hidden" };
/** Each field as `expected` names it: the profile is one stored record, its fields three settings. */
const storedField = (field: keyof Profile): string => `agentDirectory.${field}`;
const READS: Record<keyof Profile, (profile: Profile) => unknown> = {
  description: (profile) => profile.description,
  examples: (profile) => examplesText(profile.examples),
  hidden: (profile) => profile.hidden,
};

/** Every directory setting a write moved, as the settings read them before and after. */
export function directoryOutcomes(before: Meta, after: Meta): OutcomeDiff[] {
  const was = profileOf(before), now = profileOf(after);
  return Object.entries(FIELDS).map(([key, field]) => ({ key, from: READS[field](was), to: READS[field](now) }));
}

/** A setting's value as the profile stores it. */
const stored = (field: keyof Profile, value: unknown): unknown => (field === "examples" ? String(value ?? "").split("\n").filter(Boolean) : value);

export const directoryWriter: SettingWriter = {
  async plan(input: WriterInput): Promise<WriterPlan> {
    if (input.scope !== "channel") throw invalid("A conversation's directory profile is a setting of the conversation.");
    const meta = input.ctx.meta || {};
    const fields = input.changes.map((change) => FIELDS[change.definition.key]);
    // Merged into the profile being replaced: another field changed in between is kept.
    const patch = (current: Meta): Partial<Meta> | null => {
      if (!input.changes.length) return null;
      const merged = { ...(current.agentDirectory as Record<string, unknown> | undefined) };
      for (const change of input.changes) merged[FIELDS[change.definition.key]] = stored(FIELDS[change.definition.key], change.value);
      const next = { agentDirectory: sanitize(merged) };
      return directoryOutcomes(current, { ...current, ...next }).some(({ from, to }) => from !== to) ? next : null;
    };
    let wrote = false;
    const slug = String(input.target.slug || "");
    const channel = String(input.target.channelId || meta.channelId || "");
    return {
      stored: input.changes.map((change) => ({ field: storedField(FIELDS[change.definition.key]), setting: change.definition.key, value: change.from })),
      // Each field is set to what was asked whatever the others hold by then.
      comparesStored: false,
      storedIn: (current) => {
        const profile = profileOf(current as Meta);
        return Object.fromEntries((Object.keys(READS) as (keyof Profile)[]).map((field) => [storedField(field), READS[field](profile)]));
      },
      preview: directoryOutcomes(meta, { ...meta, ...(patch(meta) || {}) }),
      channel: {
        patch: (current) => {
          const next = patch(current);
          wrote = Boolean(next);
          return next;
        },
        outcomes: directoryOutcomes,
      },
      // The audit row the agent's tool always wrote, naming the profile fields that were asked for.
      effects: async () => {
        if (wrote) await (logEvent as (event: string, fields: Record<string, unknown>) => Promise<void>)("agent_directory_profile_changed", { channel, author: input.door.actor.accountId, slug, keys: fields });
      },
    };
  },
};
