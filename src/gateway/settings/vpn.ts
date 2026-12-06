// A conversation's VPN switch as a setting of the settings layer: `vpn.enabled`, the same on every
// door (typed /vpn in every chat, the settings pages, the agent's `change_setting`); never by voice.
//
// Its value lives in the host VPN service the operator prepared for the conversation (the systemd
// unit scripts/channel-vpn.mjs controls), not in the conversation's record. So it has no stored
// field: its writer's plan is EXTERNAL (./service.ts WriterPlan.external). The change is made by
// the one control every door already used (../channel-vpn-control.js setEnabled), with its keyed
// lock, its two authorize checks, its own checks and its audit events; the layer hands it an
// `authorize` that judges the door's admission and the actor's authority again at that instant.
// The control is injectable (createVpnSetting) so a test never runs the host helper.
//
// Who may: whoever manages the conversation, in a direct message its owner, and an organization
// admin always (owner-or-manager-strict). A direct message stored before its manager rule was
// recorded reads as admins-only, so there only an organization admin may (owner decision
// 2026-12-06). Everybody in the conversation reads it (the status tool was everyone's). A
// conversation without a prepared service has no VPN setting at all: it is not shown, offers
// nothing and never runs the helper.
//
// PERFORMANCE CONTRACT FOR DOORS. Reading this setting for a conversation with a prepared service
// runs the status helper (up to 45 seconds; one read per call, shared through the call's cache,
// and concurrent reads of one conversation share one helper run). A door therefore asks for group
// `vpn` separately from the rest of its form (Slack already fills its VPN row after the modal
// opens). The definition is `listedOnRequest`: a listing that names neither its group nor its key
// leaves it out unless it asks with `onRequest` (list_settings does, and then runs the helper only
// where a VPN is configured), so a form that draws other settings never waits on it.
import type { ChannelSettings } from "../../config/channel-settings.ts";
import { channelVpnConfigured, getChannelVpnStatus, setChannelVpnEnabled, unconfiguredChannelVpnStatus } from "../channel-vpn-control.js";
import { BY_VOICE, POSTURE_NETWORK, parseSwitch } from "./posture.ts";
import type { OutcomeDiff, SettingWriter, WriterInput, WriterPlan } from "./service.ts";
import type { AuthorityRule, DoorEntry, ReadContext, SettingDefinition, SettingDoor } from "./types.ts";

export const VPN_ENABLED = "vpn.enabled";

/** What the control answers about a conversation's VPN (../channel-vpn-control.js readStatus). Never a profile or a secret's value. */
export interface VpnStatus {
  configured: boolean;
  allowNetwork: boolean;
  missingSecrets: string[];
  enabled: boolean;
  running: boolean;
  busy: boolean;
  state: string;
  message: string;
}
/** The two functions of the control this setting uses. */
export interface VpnControl {
  getStatus(channelId: string): Promise<VpnStatus>;
  setEnabled(channelId: string, enabled: boolean, options: { actor: string; source: string; authorize(): Promise<boolean> }): Promise<VpnStatus>;
}

const UNCONFIGURED = "VPN is not configured. An administrator must import the profile and prepare the service first.";
const UNREADABLE = "VPN status is unavailable. Ask an administrator to check the service.";
const CHANGING = "The VPN is changing state. Refresh its status before retrying.";
const NETWORK_FIRST = "Turn on Network for this channel before enabling VPN.";
const STARTING = "A starting VPN is not connected yet: check its status before relying on it.";
/** The tool's own words for a control failure that carries no status code. */
const CONTROL_FAILED = "VPN control failed. Refresh its status before retrying.";

const configured = channelVpnConfigured as (meta: ChannelSettings | null | undefined) => boolean;
const unconfiguredStatus = unconfiguredChannelVpnStatus as (meta: ChannelSettings | null | undefined) => VpnStatus | null;
const missingText = (names: readonly string[]): string => `Missing channel Secrets: ${names.join(", ")}.`;

/** On, as every chat menu reads it: enabled, running, or on its way (the Teams rule). */
export const vpnIsOn = (status: VpnStatus): boolean => status.enabled || status.running || status.state === "on" || status.state === "starting";

const channelIdOf = (ctx: { target: { channelId?: string }; meta: ChannelSettings | null }): string => String(ctx.target.channelId || ctx.meta?.channelId || "");

// One status read per call of the layer, shared by the read, the deployment's `withheld` and the plan.
const CACHE = "vpn.status";
type Held = { pending: Promise<VpnStatus>; status?: VpnStatus };
function statusOf(ctx: ReadContext, control: VpnControl): Promise<VpnStatus> {
  let held = ctx.cache.get(CACHE) as Held | undefined;
  if (!held) {
    const unconfigured = configured(ctx.meta) ? null : unconfiguredStatus(ctx.meta);
    const read = unconfigured ? Promise.resolve(unconfigured)
      : control.getStatus(channelIdOf(ctx)).catch((): VpnStatus => ({ configured: true, allowNetwork: ctx.meta?.allowNetwork === true, missingSecrets: [], enabled: false, running: false, busy: false, state: "unavailable", message: UNREADABLE }));
    const fresh: Held = { pending: read.then((status) => { fresh.status = status; return status; }) };
    held = fresh;
    ctx.cache.set(CACHE, fresh);
  }
  return held.pending;
}
/** The status this call already read, for the synchronous `withheld`. */
const statusRead = (ctx: ReadContext): VpnStatus | null => (ctx.cache.get(CACHE) as Held | undefined)?.status ?? null;

/** Status words beyond on/off: the control's message and the secrets it lacks, by name only. */
function detailOf(status: VpnStatus): string {
  return [status.message, status.missingSecrets?.length ? missingText(status.missingSecrets) : ""].filter(Boolean).join(" ");
}

const ownerOrManagerStrict = (): AuthorityRule => "owner-or-manager-strict";
const anyParticipant = (): AuthorityRule => "participant";
const DOORS: Record<SettingDoor, DoorEntry> = Object.freeze({ command: "open", menu: "open", activity: "open", admin: "open", voice: { excluded: BY_VOICE }, tool: "open" });

/** The `vpn.enabled` definition and its writer, over one control. */
export function createVpnSetting(control: VpnControl): { settings: readonly SettingDefinition[]; writer: SettingWriter } {
  const enabled: SettingDefinition<boolean> = {
    key: VPN_ENABLED,
    group: "vpn",
    scopes: ["channel"],
    writer: "vpn",
    label: "VPN",
    description: "This conversation's isolated VPN service, with its automatic startup, on or off. An administrator imports its profile and prepares the service first; "
      + "turning it on needs Network on and the VPN's channel secrets. A VPN that is starting is not connected yet. Nothing here configures profiles, routes or container rights.",
    kind: "toggle",
    authority: ownerOrManagerStrict,
    readable: anyParticipant,
    doors: DOORS,
    dependsOn: [POSTURE_NETWORK],
    listedOnRequest: true,
    appliesTo: (_target, meta) => (configured(meta) ? null : UNCONFIGURED),
    read: async (ctx) => {
      const status = await statusOf(ctx, control);
      const value = vpnIsOn(status);
      const detail = detailOf(status);
      return { value, effective: value, inheritedFrom: null, ...(detail ? { detail } : {}) };
    },
    // What the deployment refuses whoever asks, as the control itself would (its checks still run).
    withheld: (ctx, { from, to }) => {
      const status = statusRead(ctx);
      if (!status?.configured) return null;
      if (status.state === "unavailable") return status.message || UNREADABLE;
      if (status.busy || status.state === "stopping") return CHANGING;
      const turningOn = to === true && from !== true;
      if (turningOn && !status.allowNetwork) return NETWORK_FIRST;
      if (turningOn && status.missingSecrets?.length) return missingText(status.missingSecrets);
      return null;
    },
    parse: (raw) => parseSwitch(raw),
    command: { name: "vpn", usage: "/vpn [on|off]", appliesNow: true },
  };

  const writer: SettingWriter = {
    async plan(input: WriterInput): Promise<WriterPlan> {
      const change = input.changes.find((item) => item.definition.key === VPN_ENABLED);
      const channelId = channelIdOf(input.ctx);
      // What the control answered after the change, for the sentences that follow it.
      let after: VpnStatus | null = null;
      return {
        // Nothing stored in the record: the value is the host service's.
        stored: [],
        comparesStored: false,
        preview: change ? [{ key: VPN_ENABLED, from: change.from, to: change.value }] : [],
        // Always external, a value equal to what is on included: a request naming the VPN beside
        // another setting is refused, whatever either holds.
        external: {
          failed: CONTROL_FAILED,
          async apply({ authorize }): Promise<OutcomeDiff[]> {
            if (!change) return [];
            after = await control.setEnabled(channelId, change.value === true, { actor: input.door.actor.accountId, source: input.door.source, authorize });
            return [{ key: VPN_ENABLED, from: change.from, to: vpnIsOn(after) }];
          },
        },
        effects: async () => {
          if (!after) return;
          return { notes: [after.message, after.state === "starting" ? STARTING : ""].filter(Boolean) };
        },
      };
    },
  };
  return { settings: Object.freeze([Object.freeze(enabled) as unknown as SettingDefinition]), writer };
}

const BUILT_IN = createVpnSetting({ getStatus: getChannelVpnStatus as VpnControl["getStatus"], setEnabled: setChannelVpnEnabled as VpnControl["setEnabled"] });
export const VPN_SETTINGS: readonly SettingDefinition[] = BUILT_IN.settings;
export const vpnWriter: SettingWriter = BUILT_IN.writer;
