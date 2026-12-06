// Settings-layer views for the Slack Settings page builder (src/slack/channel-settings.js), shaped
// as describeSettings returns them (src/gateway/settings/types.ts SettingView): for a person who may
// change every one of the conversation's posture, access and approved-harness settings, or none.
// A test of who may change what asks the real layer (src/slack/app.js settingsModalViews); these
// serve the tests that only need the page to have its controls or not.
import { channelMode } from "../../src/gateway/modes.js";
import { channelAccessOf, manageAccessOf } from "../../src/config/channel-settings.ts";

type Meta = Record<string, unknown>;
type Option = { value: string; label: string };
type Options = { editable?: boolean; reason?: string; harnesses?: Option[]; modes?: string[] };

const view = (key: string, kind: string, value: unknown, options: Option[] | null, accepts: unknown[] | null, editable: boolean, reason: string) => ({
  key, scope: "channel", group: key.split(".")[0], label: key, description: "", kind, value, effective: value, inheritedFrom: null,
  options, accepts, dependsOn: [], editable, reason: editable ? "" : reason, said: "",
});

/** `modes`: the modes offered (default all three). */
export function settingViews(meta: Meta = {}, { editable = true, reason = "Only organization admins can change that.", harnesses = [], modes: offered = ["read", "worker", "admin"] }: Options = {}) {
  const mode = (channelMode as (meta: Meta) => string)(meta);
  const modes = [{ value: "read", label: "Read-only" }, { value: "worker", label: "Worker" }, { value: "admin", label: "Admin" }].filter((option) => offered.includes(option.value));
  const toggle = (key: string, field: string) => view(key, "toggle", Boolean(meta[field]), null, editable ? [true, false] : [], editable, reason);
  const choice = (key: string, value: string, options: Option[]) => view(key, "choice", value, options, editable ? options.map((option) => option.value) : [], editable, reason);
  const views = [
    choice("posture.mode", mode, modes),
    toggle("posture.auto", "autoMode"), toggle("posture.lean", "cleanMode"), toggle("posture.network", "allowNetwork"), toggle("posture.skillSwap", "skillRuntimeSwap"),
    view("policy.approvedHarnesses", "multi-choice", Array.isArray(meta.approvedEngines) ? meta.approvedEngines : "all",
      editable ? [{ value: "all", label: "Every harness and license (no restriction)" }, ...harnesses] : null, null, editable, reason),
  ];
  if (meta.isDM) return views;
  return [
    ...views,
    choice("access.who", channelAccessOf(meta), [{ value: "approved", label: "Approved members" }, { value: "admins", label: "Admins only" }, { value: "none", label: "Locked — named members only" }]),
    choice("access.managePolicy", manageAccessOf(meta), [{ value: "admins", label: "Org admins only" }, { value: "members", label: "Approved channel members" }, { value: "custom", label: "Named managers" }]),
    ...["access.managers", "access.namedUsers", "access.excluded"].map((key) => view(key, "multi-choice", [], null, null, editable, reason)),
  ];
}
