// The admin dashboard's door to the settings layer (src/gateway/settings/) for a conversation's
// posture and its approved-harness lock: the `profile` (the mode, or a legacy preset), `adminMode`,
// `allowBash`, `autoMode`, `cleanMode`, `allowNetwork`, `skillRuntimeSwap` and `approvedEngines`
// keys of the conversation editor's save (PUT /channels/:channelId/meta and PUT /dms/:channelId
// in routes/channels.js).
//
// Who is acting is the signed-in admin session, as for the runtime keys (./admin-runtime-door.ts
// adminDoor): the console, which every authority rule admits, judged again on its session at
// every check. The save stays ONE audited write of the whole form, so this door prepares its keys
// as a settings change and the route folds the result into its own write
// (AdminPostureSave.channelPatch), on the record that write replaces.
//
// What the layer decides here, as on every other door:
//   - the mode, Auto and Clean are written by the one mode function (posture.ts posturePatch over
//     modes.js modeSettingsPatch), so the stored flags are always a coherent set: Read-only clears
//     Auto, Auto in Read-only selects Worker, a mode asked for by name settles its own flags;
//   - the network switch and skill model swap are plain switches beside it;
//   - the approved-harness lock is the policy writer's (the Enterprise rule and the stored shape).
// What stays this door's own, as it was before the layer:
//   - what the form sends: the mode by name as `profile`; a legacy preset (`auto`, `full`,
//     `lean`) is the mode and options it always stood for, and keeps its name as the stored label,
//     as `custom` does; flags sent without a mode name ask for the mode they make;
//   - the editor changes a direct message's OWN values; whether its template applies instead is
//     the `template` key of the same save, so a direct message that follows a template is not
//     made custom by a change to its own values here;
//   - the lock is checked against the license the conversation runs on by the route, after the
//     save's own license is written (the policy writer is told not to), in the route's words;
//   - the conversation's folder is provisioned again by the route itself, as before.
import type { ChannelSettings } from "../config/channel-settings.ts";
import { normalizeApprovedEngines } from "../gateway/channel-engines.js";
import { BASE_MODE_FLAGS, PROFILE_FLAGS, channelMode } from "../gateway/modes.js";
import { ALL_HARNESSES, POLICY_APPROVED_HARNESSES, approvedHarnessesWriter } from "../gateway/settings/policy.ts";
import { POSTURE_AUTO, POSTURE_LEAN, POSTURE_MODE, POSTURE_NETWORK, POSTURE_SKILL_SWAP, followsTemplate } from "../gateway/settings/posture.ts";
import { SETTINGS } from "../gateway/settings/registry.ts";
import { createSettingsService } from "../gateway/settings/service.ts";
import type { SettingChange, SettingRefusal } from "../gateway/settings/types.ts";
import { adminDoor } from "./admin-runtime-door.ts";

type Meta = ChannelSettings;
type Body = Record<string, unknown>;
type Flags = { adminMode?: boolean; allowBash?: boolean; autoMode?: boolean; cleanMode?: boolean };
const BASE = BASE_MODE_FLAGS as Record<string, Flags>;
const PRESETS = PROFILE_FLAGS as Record<string, Flags>;
const modeOf = channelMode as (flags: Flags) => string;
const normalized = normalizeApprovedEngines as (value: unknown) => string[] | null;
const flag = (value: unknown): value is boolean => typeof value === "boolean";

/** The posture keys of one save, as the layer's settings, and the label a legacy preset keeps. */
export function adminPostureChanges(body: Body, record: Meta | null | undefined): { changes: SettingChange[]; label: string } {
  const own = record || {};
  const profile = typeof body.profile === "string" ? body.profile : "";
  const preset = !BASE[profile] && PRESETS[profile] ? PRESETS[profile] : null;
  let auto = flag(body.autoMode) ? body.autoMode : undefined;
  let clean = flag(body.cleanMode) ? body.cleanMode : undefined;
  let mode = "";
  if (BASE[profile]) mode = profile;
  else if (preset) {
    // A legacy preset is the whole set of flags it always stood for: the options sent beside it
    // were overridden by it before, and still are.
    mode = modeOf(preset);
    auto = Boolean(preset.autoMode);
    clean = Boolean(preset.cleanMode);
  } else if (flag(body.adminMode) || flag(body.allowBash)) {
    // Flags without a mode name: the mode they make, as a turn reads them.
    mode = modeOf({
      adminMode: flag(body.adminMode) ? body.adminMode : Boolean(own.adminMode),
      allowBash: flag(body.allowBash) ? body.allowBash : Boolean(own.allowBash),
      autoMode: auto ?? Boolean(own.autoMode),
    });
  }
  const changes: SettingChange[] = [];
  if (mode) changes.push({ key: POSTURE_MODE, value: mode });
  if (auto !== undefined) changes.push({ key: POSTURE_AUTO, value: auto });
  if (clean !== undefined) changes.push({ key: POSTURE_LEAN, value: clean });
  if (flag(body.allowNetwork)) changes.push({ key: POSTURE_NETWORK, value: body.allowNetwork });
  if (flag(body.skillRuntimeSwap)) changes.push({ key: POSTURE_SKILL_SWAP, value: body.skillRuntimeSwap });
  // The stored shape is checked first, in the words the editor has always shown (400).
  if (Object.hasOwn(body, "approvedEngines")) changes.push({ key: POLICY_APPROVED_HARNESSES, value: normalized(body.approvedEngines) ?? ALL_HARNESSES });
  return { changes, label: preset || profile === "custom" ? profile : "" };
}

/** The record as this door edits it: a direct message's own values, whether or not it follows a template. */
const ownValues = (record: Meta | null | undefined): Meta | null =>
  (record && followsTemplate(record) ? { ...record, template: "custom" } : record ?? null);

const saves = createSettingsService(SETTINGS, { writers: { policy: approvedHarnessesWriter({ checksRunningLicense: false }) } });

export interface AdminPostureSave {
  /**
   * The posture keys to write over `record` — the record this save replaces, with the save's other
   * changes already on it — or null when they move nothing. Synchronous, for the store's write
   * transaction; throws a refusal of the lock's Enterprise rule as it always did ({ statusCode }).
   */
  channelPatch(record: ChannelSettings): Partial<ChannelSettings> | null;
}

/**
 * The posture keys of one conversation-editor save, prepared: null when the save sent none, a
 * refusal when the layer refuses them (answered by the route; an `authority` refusal is the
 * admin session's). Throws the stored shape's 400 for a malformed `approvedEngines`.
 * `meta`: the conversation's record as stored (null when it has none yet).
 */
export async function prepareAdminPostureSave(input: { body: Body; channelId: string; slug: string; meta: ChannelSettings | null; actor?: string; request?: { headers?: unknown } }): Promise<AdminPostureSave | { refusal: SettingRefusal } | null> {
  const meta = ownValues(input.meta);
  const { changes, label } = adminPostureChanges(input.body, meta);
  if (!changes.length && !label) return null;
  const prepared = changes.length
    ? await saves.prepareSettingsChange({ target: { channelId: input.channelId, slug: input.slug, meta }, scope: "channel", changes }, adminDoor(input.actor, input.request))
    : null;
  if (prepared && "refusal" in prepared) return prepared;
  return {
    channelPatch(record) {
      const patch = prepared?.channelPatch(ownValues(record) as Meta) ?? null;
      // A legacy preset's name, and "custom", stay the stored label (the flags are the layer's).
      return label ? { ...(patch || {}), profile: label } : patch;
    },
  };
}
