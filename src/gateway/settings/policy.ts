// The approved-harness lock: which harnesses and licenses a conversation may run on
// (`meta.approvedEngines`, Enterprise). Declared once here and written by the policy writer below,
// the same on every door: the Settings pickers, the agent's tool and the typed `/harnesses`.
//
// The value is "all" (no restriction) or the list of entries: a whole harness (`harness:<cli>`) or
// single license ids. A submitted entry may be a name that fits exactly one option
// (gateway/approved-harnesses.js resolveApprovedHarnessEntry). The rules are the ones every door
// already shared: the Enterprise entitlement and the stored shape (assertApprovedEnginesUpdate),
// and never a list that leaves out the license the conversation runs on now.
import type { ChannelSettings } from "../../config/channel-settings.ts";
import { getEngine } from "../../config/settings.js";
import { engineLabel } from "../../engines/registry.js";
import { approvedHarnessOptions, resolveApprovedHarnessEntry } from "../approved-harnesses.js";
import { assertApprovedEnginesUpdate, assertChannelEngineApproved } from "../channel-engines.js";
import { effectiveMeta } from "../effective-meta.js";
import { getLicenseStatus } from "../../ee/license.js";
import { invalid } from "./refusal.ts";
import type { OutcomeDiff, SettingWriter, WriterInput, WriterPlan } from "./service.ts";
import type { AuthorityRule, ReadContext, SettingDefinition, SettingOption } from "./types.ts";

type Meta = ChannelSettings;
type Policy = string | string[];
export const POLICY_APPROVED_HARNESSES = "policy.approvedHarnesses";
/** The value that means "no restriction". */
export const ALL_HARNESSES = "all";

const optionsFor = approvedHarnessOptions as (meta: Meta | null) => SettingOption[];
const resolveEntry = resolveApprovedHarnessEntry as (entry: unknown, options: SettingOption[]) => string;
const label = engineLabel as (id: unknown) => string;

/** The stored list as this setting reads it. */
export const approvedPolicyOf = (meta: Meta | null | undefined): Policy =>
  (Array.isArray(meta?.approvedEngines) ? (meta!.approvedEngines as unknown[]).map(String) : ALL_HARNESSES);

/** The words of the store's own gate (channel-engines.js assertApprovedEnginesUpdate). */
const HARNESS_POLICY_ENTERPRISE = "Changing a channel's approved harnesses requires an active Enterprise license.";
const harnessPolicyEntitled = (): boolean => (getLicenseStatus as () => { features: Record<string, unknown> })().features.channelHarnessPolicy === true;
/** Two lists with the same entries in another order: what the store keeps as no change. */
const reordered = (from: Policy, to: Policy): boolean =>
  Array.isArray(from) && Array.isArray(to) && JSON.stringify(from) !== JSON.stringify(to) && JSON.stringify([...from].sort()) === JSON.stringify([...to].sort());

const optionLines = (options: SettingOption[]) => options.map((option) => `- \`${option.value}\` — ${option.label}`).join("\n");

/** A submitted list: "all", or entries (an array, or text separated by commas or new lines). */
export function parseApprovedHarnesses(raw: unknown, meta: Meta | null): Policy {
  if (typeof raw === "string" && /^(all|any|none|unrestricted|everything)$/i.test(raw.trim())) return ALL_HARNESSES;
  const entries = Array.isArray(raw) ? raw.map((entry) => String(entry ?? "").trim()) : typeof raw === "string" ? raw.split(/[,\n]+/).map((part) => part.trim()) : [];
  const options = optionsFor(meta);
  const named = entries.filter(Boolean);
  if (!named.length) throw invalid(`Name at least one entry, or \`all\`. Use one of:\n${optionLines(options)}`);
  const resolved: string[] = [], unknown: string[] = [];
  for (const entry of named) {
    const value = resolveEntry(entry, options);
    if (!value) unknown.push(entry);
    else if (!resolved.includes(value)) resolved.push(value);
  }
  if (unknown.length) {
    throw invalid(`${unknown.map((entry) => `"${entry}"`).join(", ")} ${unknown.length === 1 ? "is" : "are"} not an entry I can approve (unknown, or a name more than one license carries). Use one of:\n${optionLines(options)}`);
  }
  return resolved;
}

const approvedHarnesses: SettingDefinition<Policy> = {
  key: POLICY_APPROVED_HARNESSES,
  group: "policy",
  scopes: ["channel"],
  label: "Approved harnesses",
  description: "Which harnesses and licenses this conversation may run on (Enterprise). People here choose among them with /model.",
  kind: "multi-choice",
  writer: "policy",
  authority: (): AuthorityRule => "admin",
  readable: (): AuthorityRule => "participant",
  // The whole license inventory is an admin's business, not a member's.
  optionsReadable: "admin",
  doors: { command: "open", menu: "open", activity: "open", admin: "open", tool: "open",
    voice: { excluded: "The voice agent changes only what a thread runs on. Which harnesses a conversation may use is an organization admin's setting." } },
  read: async (ctx: ReadContext) => {
    const value = approvedPolicyOf(ctx.meta);
    return { value, effective: value, inheritedFrom: null };
  },
  options: async (ctx: ReadContext) => [{ value: ALL_HARNESSES, label: "Every harness and license (no restriction)" }, ...optionsFor(ctx.meta)],
  // Without the Enterprise entitlement the list is kept as it is, whoever asks: a downgrade never
  // widens a restriction. Asked with the stored list on both sides, it answers whether any change
  // is withheld (./types.ts SettingDefinition.withheld).
  withheld: (_ctx, { from, to }) => (harnessPolicyEntitled() || reordered(from, to) ? null : HARNESS_POLICY_ENTERPRISE),
  parse: (raw, ctx) => parseApprovedHarnesses(raw, ctx.meta),
};

export const POLICY_SETTINGS: readonly SettingDefinition[] = Object.freeze([Object.freeze(approvedHarnesses) as unknown as SettingDefinition]);

const outcomes = (before: Meta, after: Meta): OutcomeDiff[] => [{ key: POLICY_APPROVED_HARNESSES, from: approvedPolicyOf(before), to: approvedPolicyOf(after) }];

/**
 * The writer of the approved-harness lock. `checksRunningLicense`: refuse a list that leaves out
 * the license the conversation runs on. A door whose own save also changes that license (the
 * admin dashboard's editor) judges it itself, after its license is written, and passes false.
 */
export const approvedHarnessesWriter = ({ checksRunningLicense = true }: { checksRunningLicense?: boolean } = {}): SettingWriter => ({
  async plan(input: WriterInput): Promise<WriterPlan> {
    if (input.scope !== "channel") throw invalid("The approved harnesses belong to the conversation.");
    const change = input.changes.find((item) => item.definition.key === POLICY_APPROVED_HARNESSES);
    const meta = input.ctx.meta || {};
    const wanted = change ? change.value as Policy : approvedPolicyOf(meta);
    const stored = wanted === ALL_HARNESSES ? null : wanted;
    return {
      stored: change ? [{ field: "approvedEngines", setting: POLICY_APPROVED_HARNESSES, value: change.from }] : [],
      comparesStored: false,
      preview: outcomes(meta, { ...meta, approvedEngines: stored } as Meta),
      channel: {
        patch: (current) => {
          if (!change) return null;
          const approvedEngines = (assertApprovedEnginesUpdate as (meta: Meta, value: unknown) => string[] | null)(current, stored);
          // A list that leaves out what the conversation runs on would refuse its very next turn.
          if (checksRunningLicense) {
            const after = { ...current, approvedEngines } as Meta;
            try {
              (assertChannelEngineApproved as (meta: Meta, engine: string) => void)(after, (effectiveMeta as (meta: Meta) => Meta)(after).engine as string || (getEngine as () => string)());
            } catch (error) {
              const refused = error as { code?: string; details?: { engine?: string } };
              if (refused?.code === "channel_engine_not_approved") {
                throw invalid(`This channel currently runs on ${label(refused.details?.engine)}, which that list leaves out. Include it, or change the channel's license with /model first.`);
              }
              throw error;
            }
          }
          return { approvedEngines } as Partial<Meta>;
        },
        outcomes,
      },
    };
  },
});

export const policyWriter: SettingWriter = approvedHarnessesWriter();
