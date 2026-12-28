// What a conversation lets its agent do: its mode (Read-only, Worker, Admin), the Auto and Lean
// options, the Allow network switch and skill model swapping. Declared once here, written by the
// one posture writer below, the same on every door.
//
// A mode is a friendly name over stored flags (modes.js): `adminMode`, `allowBash`, and `autoMode`
// beside them. The writer turns every change of the mode, Auto and Lean into ONE patch through
// modes.js modeSettingsPatch, the function every door used before the layer, so a mode is always
// a coherent set of flags (Read-only clears Auto; Auto on Read-only selects Worker) whichever door
// asked. Network and skill swapping are plain switches beside it.
//
// A direct message that follows a template (effective-meta.js) reads its posture from the template:
// its own stored flags are not what its runs get. A change to it makes the direct message custom
// (it keeps the template's other values as its own, the way every chat door did before the layer),
// so the change is what its runs get from then on.
//
// After a change the conversation's folder is provisioned again at once (its lockdown file and the
// managed CLAUDE.md block say the mode), on every door.
import type { ChannelSettings } from "../../config/channel-settings.ts";
import { getChannelMeta } from "../../config/store.js";
import { ENTERPRISE_FEATURES, enterpriseFeatureEnabled } from "../../ee/feature-entitlements.js";
import { effectiveMeta } from "../effective-meta.js";
import { MODES, channelMode, modeLabel, modeNetworkGuidance, modeSettingsPatch } from "../modes.js";
import { invalid } from "./refusal.ts";
import type { OutcomeDiff, SettingWriter, WriterInput, WriterPlan } from "./service.ts";
import type { AuthorityRule, DoorEntry, ReadContext, SettingDefinition, SettingDoor, SettingScope } from "./types.ts";

type Meta = ChannelSettings;
const project = effectiveMeta as (meta: Meta) => Meta;
const modeOf = channelMode as (meta: Meta) => string;
const modePatch = modeSettingsPatch as (current: Meta, change: { mode?: string; autoMode?: boolean; cleanMode?: boolean }, options: { isAdminUser?: boolean; canEnableAdmin?: boolean }) => Partial<Meta>;

export const POSTURE_MODE = "posture.mode";
export const POSTURE_AUTO = "posture.auto";
export const POSTURE_LEAN = "posture.lean";
export const POSTURE_NETWORK = "posture.network";
export const POSTURE_SKILL_SWAP = "posture.skillSwap";

/** A direct message whose posture is its template's (effective-meta.js). */
export const followsTemplate = (meta: Meta | null | undefined): boolean =>
  Boolean(meta?.isDM && !meta.workspaceLink && (meta.template === "user" || meta.template === "admin"));
/** The record as a turn reads its posture: a template-following direct message's are the template's. */
const postureOf = (meta: Meta | null | undefined): Meta => project(meta || {});

// ── Who may change them ───────────────────────────────────────────────────────────────────────
// Owner decision: a shared conversation's mode, Auto, Lean and network switch are an organization
// admin's, on every door of every chat system (a channel manager no longer changes them). In a
// direct message its owner keeps the mode and Auto (today's behaviour, kept until the owner says
// whether "admin only" covers a person's own direct message), except that only an organization
// admin switches any conversation INTO Admin mode (owner decision 3). A change that keeps the mode
// is not one. Lean and the network switch are an organization admin's everywhere, a direct message
// included (owner decision: Lean is a testing switch). An existing Lean-on direct message stays on
// until an organization admin turns it off. Skill model swap follows the VPN's rule
// (owner-or-manager-strict): a channel's managers, an organization admin, and in a direct message
// its owner only when its stored manager rule admits them (an older one without a rule reads as
// admins-only) — the rule the agent's tool always asked for (canManage), now on every door.
const intoAdmin = (change: { from: unknown; to: unknown }): boolean => change.to === "admin" && change.from !== "admin";
const modeAuthority = (_scope: SettingScope, change: { from: unknown; to: unknown }): AuthorityRule => (intoAdmin(change) ? "admin" : "owner-or-admin");
const ownerOrAdmin = (): AuthorityRule => "owner-or-admin";
const adminOnly = (): AuthorityRule => "admin";
const ownerOrManagerStrict = (): AuthorityRule => "owner-or-manager-strict";
const anyParticipant = (): AuthorityRule => "participant";

// ── What each door does with them ─────────────────────────────────────────────────────────────
export const BY_VOICE = "The voice agent changes only what a thread runs on (harness, license, model and effort). Change this in the conversation's settings or by typing it in the chat.";
const ADMIN_CARD_WHY = "Switching a conversation into or out of Admin mode through the agent needs an organization admin's approval card.";
const SKILL_SWAP_ENTERPRISE = `${(ENTERPRISE_FEATURES as Record<string, string>).skillModelRouting} requires an active Enterprise license.`;
const LEAN_BY_AGENT = "Lean is changed by an organization admin, in the conversation's settings or by typing /lean channel.";
// Through the agent (`change_setting`) the mode and Auto are an organization admin's everywhere,
// a direct message included: the agent's tools never gave a direct message's owner more than that.
const MODE_BY_AGENT = "Through the agent only an organization admin changes the mode.";
const AUTO_BY_AGENT = "Through the agent only an organization admin changes Auto.";
// The agent's tools change the mode with an organization admin's card whenever Admin mode is
// entered or left: what every other approval card relies on is decided by a person.
const toolMode: DoorEntry = ({ from, to }) => (from === "admin" || to === "admin" ? { card: "admin", needs: "admin", why: ADMIN_CARD_WHY } : { stricter: "admin", why: MODE_BY_AGENT });
const everyDoor = (overrides: Partial<Record<SettingDoor, DoorEntry>>): Record<SettingDoor, DoorEntry> =>
  ({ command: "open", menu: "open", activity: "open", admin: "open", voice: { excluded: BY_VOICE }, tool: "open", ...overrides });

// What a bare /mode says beyond the mode's name: the options and network beside it, what each
// mode lets the agent do, and whether the network switch is enforced for this conversation.
const labelOf = modeLabel as (meta: Meta, options?: { detail?: boolean }) => string;
const networkGuidance = modeNetworkGuidance as (meta: Meta) => string;
const modeDetail = (meta: Meta): string => [
  `Now: ${labelOf(meta, { detail: true })}.`,
  "• read — read-only; other tools ask for approval",
  "• worker — commands and file writes inside the conversation's container",
  "• admin — every tool without asking for organization admins; Worker with the selected options for everyone else",
  "Auto, Lean and network are separate options: /auto, /lean channel, /network.",
  networkGuidance(meta),
].join("\n");

// `/lean on` without the scope word is meant for one thread (the brief's grammar). Lean for one
// thread is not built yet, so that form refuses instead of quietly changing every thread.
const LEAN_FOR_ONE_THREAD = "Lean for this thread alone is not available yet. Type /lean channel on or /lean channel off to change it for the whole conversation.";

// ── Reading ───────────────────────────────────────────────────────────────────────────────────
type Read<V> = { value: V; effective: V; inheritedFrom: "template" | null };
function readPosture<V>(ctx: ReadContext, of: (meta: Meta) => V): Read<V> {
  const meta = ctx.meta || {};
  const value = of(postureOf(meta));
  return { value, effective: value, inheritedFrom: followsTemplate(meta) ? "template" : null };
}
const flag = (field: keyof Meta) => (meta: Meta): boolean => Boolean(meta[field]);

/** A switch as typed or sent: a boolean, or on/off (true/false, yes/no). */
export function parseSwitch(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (["on", "true", "yes", "enable", "enabled"].includes(text)) return true;
  if (["off", "false", "no", "disable", "disabled"].includes(text)) return false;
  throw invalid("Use on or off.");
}
/** A mode as typed or sent: read, worker or admin (`bash` and `full` are older names). */
export function parseMode(raw: unknown): string {
  const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  // `bash` and `full` are the names older surfaces used for Worker and Admin.
  const mode = text === "bash" ? "worker" : text === "full" ? "admin" : text;
  if (!(MODES as string[]).includes(mode)) throw invalid("Mode must be read, worker or admin.");
  return mode;
}

const base = { group: "posture", scopes: ["channel"], writer: "posture", readable: anyParticipant } as const;

export const READ_MODE_GUIDANCE = 'For a conversation setting request such as "turn shell access off", "turn off shell access" or "disable shell access", set `posture.mode` to `read`. For "don\'t use the shell for this", follow the task instruction without changing settings.';

const mode: SettingDefinition<string> = {
  ...base,
  key: POSTURE_MODE,
  label: "Mode",
  description: `What the agent may do here: Read-only (reads, asks before anything else), Worker (commands and file edits in the conversation's container) or Admin (every tool without asking, for organization admins; Worker for everyone else). ${READ_MODE_GUIDANCE}`,
  kind: "choice",
  authority: modeAuthority,
  doors: everyDoor({ tool: toolMode }),
  read: async (ctx) => readPosture(ctx, modeOf),
  options: async () => [{ value: "read", label: "Read-only" }, { value: "worker", label: "Worker" }, { value: "admin", label: "Admin" }],
  parse: parseMode,
  command: { name: "mode", usage: "/mode [read|worker|admin]", detail: (meta) => modeDetail(postureOf(meta)) },
};

const auto: SettingDefinition<boolean> = {
  ...base,
  key: POSTURE_AUTO,
  label: "Auto",
  description: "Approve the agent's tool requests automatically. Turning it on in Read-only selects Worker.",
  kind: "toggle",
  authority: ownerOrAdmin,
  doors: everyDoor({ tool: { stricter: "admin", why: AUTO_BY_AGENT } }),
  read: async (ctx) => readPosture(ctx, flag("autoMode")),
  parse: parseSwitch,
  command: { name: "auto", usage: "/auto [on|off]" },
};

const lean: SettingDefinition<boolean> = {
  ...base,
  key: POSTURE_LEAN,
  label: "Lean",
  description: "Run the bare model, without skills or connectors.",
  kind: "toggle",
  authority: adminOnly,
  doors: everyDoor({ tool: { excluded: LEAN_BY_AGENT } }),
  read: async (ctx) => readPosture(ctx, flag("cleanMode")),
  parse: parseSwitch,
  command: { name: "lean", usage: "/lean channel [on|off]", needsScopeWord: LEAN_FOR_ONE_THREAD },
};

const network: SettingDefinition<boolean> = {
  ...base,
  key: POSTURE_NETWORK,
  label: "Network",
  description: "Let the agent reach public internet hosts. Off: only the engine and the conversation's selected connectors.",
  kind: "toggle",
  authority: adminOnly,
  // Through the agent only an organization admin changes it, as on every other door.
  doors: everyDoor({ tool: { stricter: "admin", why: "Through the agent only an organization admin changes the network switch." } }),
  read: async (ctx) => readPosture(ctx, flag("allowNetwork")),
  parse: parseSwitch,
  command: { name: "network", usage: "/network [on|off]" },
};

const skillSwap: SettingDefinition<boolean> = {
  ...base,
  key: POSTURE_SKILL_SWAP,
  label: "Skill model swap",
  description: "Let a skill that prefers another model switch the turn to it when the skill is used.",
  kind: "toggle",
  authority: ownerOrManagerStrict,
  doors: everyDoor({}),
  read: async (ctx) => readPosture(ctx, flag("skillRuntimeSwap")),
  // Turning it on needs the Enterprise entitlement, whoever asks (the store's gate words it the
  // same, store.js validateChannelPolicy); one that is on can always be turned off.
  withheld: (_ctx, { from, to }) => (to === true && from !== true && !(enterpriseFeatureEnabled as (key: string) => boolean)("skillModelRouting") ? SKILL_SWAP_ENTERPRISE : null),
  parse: parseSwitch,
};

export const POSTURE_SETTINGS: readonly SettingDefinition[] = Object.freeze([mode, auto, lean, network, skillSwap].map((definition) => Object.freeze(definition) as unknown as SettingDefinition));

// ── The writer ────────────────────────────────────────────────────────────────────────────────
// The stored flags each setting reads, as a turn reads them.
const READS: Record<string, (meta: Meta) => unknown> = {
  [POSTURE_MODE]: modeOf,
  [POSTURE_AUTO]: flag("autoMode"),
  [POSTURE_LEAN]: flag("cleanMode"),
  [POSTURE_NETWORK]: flag("allowNetwork"),
  [POSTURE_SKILL_SWAP]: flag("skillRuntimeSwap"),
};
const FIELDS: Record<string, string> = { [POSTURE_MODE]: "mode", [POSTURE_AUTO]: "autoMode", [POSTURE_LEAN]: "cleanMode", [POSTURE_NETWORK]: "allowNetwork", [POSTURE_SKILL_SWAP]: "skillRuntimeSwap" };

const MODE_FIELDS = ["adminMode", "allowBash"] as const;

/** Every posture setting the write moved, as a turn reads it before and after. */
export function postureOutcomes(before: Meta, after: Meta): OutcomeDiff[] {
  const was = postureOf(before), now = postureOf(after);
  return Object.entries(READS).map(([key, read]) => ({ key, from: read(was), to: read(now) }));
}

/**
 * The keys to write over `current` for these changes: one modeSettingsPatch for the mode, Auto
 * and Lean, the two switches beside it, and for a template-following direct message the template's
 * values made its own. Null when nothing would move.
 */
export function posturePatch(current: Meta, changes: ReadonlyMap<string, unknown>): Partial<Meta> | null {
  const baseline = postureOf(current);
  const options: { mode?: string; autoMode?: boolean; cleanMode?: boolean } = {};
  if (changes.has(POSTURE_MODE)) options.mode = String(changes.get(POSTURE_MODE));
  if (changes.has(POSTURE_AUTO)) options.autoMode = Boolean(changes.get(POSTURE_AUTO));
  if (changes.has(POSTURE_LEAN)) options.cleanMode = Boolean(changes.get(POSTURE_LEAN));
  // Who may enter Admin mode is the layer's decision (authority above), judged on the direction
  // the write really has: the patch itself never refuses it.
  const patch: Partial<Meta> = Object.keys(options).length ? modePatch(baseline, options, { canEnableAdmin: true }) : {};
  // The mode's name is stored only when the mode is a change: it moves, its canonical flags
  // settle, or a stored name disagrees with it. A save that carries the mode a turn already reads
  // beside another switch (Slack's Settings page submits the whole form) changes that switch alone,
  // so a record without a stored profile keeps none.
  if (options.mode && Object.hasOwn(patch, "profile")) {
    const after = { ...baseline, ...patch };
    const flagsSettle = MODE_FIELDS.some((field) => Object.hasOwn(patch, field) && Boolean(baseline[field]) !== Boolean(patch[field]));
    const storedName = typeof baseline.profile === "string" && baseline.profile ? baseline.profile : "";
    const keepsName = !storedName || storedName === patch.profile;
    if (modeOf(after) === modeOf(baseline) && !flagsSettle && keepsName) delete patch.profile;
  }
  if (changes.has(POSTURE_NETWORK)) patch.allowNetwork = Boolean(changes.get(POSTURE_NETWORK));
  if (changes.has(POSTURE_SKILL_SWAP)) patch.skillRuntimeSwap = Boolean(changes.get(POSTURE_SKILL_SWAP));
  // A template-following direct message becomes custom, keeping what it got from the template.
  const next = followsTemplate(current) ? { ...baseline, ...patch, template: "custom" } : patch;
  const moved = postureOutcomes(current, { ...current, ...next }).some(({ from, to }) => from !== to);
  // A mode asked for by name is stored as its canonical flags even where a turn already reads the
  // same mode (a legacy record in Worker by Auto alone gains its shell flag).
  const settles = MODE_FIELDS.some((field) => Object.hasOwn(next, field) && Boolean(current[field]) !== Boolean(next[field]));
  return moved || settles ? next : null;
}

async function reprovision(slug: string): Promise<void> {
  // Loaded here: the folder provisioning module sits above the store this layer writes through.
  const { ensureChannelFolder } = await import("../folders.js");
  const stored = await getChannelMeta(slug) as Meta | null;
  if (stored) await (ensureChannelFolder as (slug: string, meta: Meta) => Promise<unknown>)(slug, project(stored));
}

export const postureWriter: SettingWriter = {
  async plan(input: WriterInput): Promise<WriterPlan> {
    if (input.scope !== "channel") throw invalid("A conversation's mode, options and network are settings of the conversation.");
    // A mode asked for by name that a turn already reads still settles its canonical flags
    // (posturePatch decides whether that writes anything).
    const asked = [...input.changes, ...input.unchanged.filter((entry) => entry.definition.key === POSTURE_MODE)];
    const changes = new Map(asked.map((change) => [change.definition.key, change.value as unknown]));
    const meta = input.ctx.meta || {};
    const slug = String(input.target.slug || "");
    const preview = postureOutcomes(meta, { ...meta, ...(posturePatch(meta, changes) || {}) });
    return {
      stored: input.changes.map((change) => ({ field: FIELDS[change.definition.key], setting: change.definition.key, value: change.from })),
      // A switch is set to what was asked whatever the others hold by then; the mode and its
      // options are planned again on the record being replaced.
      comparesStored: false,
      preview,
      channel: {
        patch: (current) => posturePatch(current, changes),
        outcomes: (before, after) => postureOutcomes(before, after),
      },
      effects: async () => { if (slug) await reprovision(slug); },
      effectsFailed: "The change is stored; the conversation's folder is provisioned again with its next message.",
    };
  },
};
