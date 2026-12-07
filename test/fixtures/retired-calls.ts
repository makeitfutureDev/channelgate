// The call an older gateway tool name stood for, for the frozen gate equivalence
// (test/fixtures/gate-decision-matrix.ts, test/retired-tool-names.test.ts).
//
// The gateway no longer translates an old name (src/mcp/tool-names.ts refuses it with the call to
// use now), but every merged tool must still decide each frozen call of
// test/fixtures/gate-decisions-base.json as the old tool did. retiredCall gives that new call for
// every name whose routing needs nothing but the old arguments. Three names needed more when they
// were aliases; their mappers are kept here, verbatim, so the base keeps proving the gate:
//   • set_channel_admin_mode: "off" left Admin mode for the mode the conversation would have
//     without it, and changed nothing elsewhere — it read the conversation;
//   • set_channel_bash: "on" in an Admin-mode conversation kept Admin (it already has a shell) —
//     it read the conversation;
//   • set_channel_approved_harnesses: the old list became the setting's one-entry-per-line value
//     (`change_setting` takes a string).
// Three names folded into the settings tools in 0.7.3 never had a mapper, because the retired
// answer only tells the caller the key: the new value is composed from the old fields here.
//   • add_channel_folder: `path` and `mode` became the value `add <path> <mode>` (rw by default);
//   • remove_channel_folder: `path` became the value `remove <path>`;
//   • set_channel_agent_profile: one field per call; the frozen samples set the description.
// Call ensureTestEnv() before importing this module (tool-names.ts itself imports nothing).
import { retiredCall } from "../../src/mcp/tool-names.ts";

type ToolArgs = Record<string, unknown>;
type PostureMeta = Record<string, unknown>;

export interface RetiredCallContext {
  channelId?: string;
  slug?: string;
  createdBy?: string;
  threadKey?: string;
  loadMeta?: () => Promise<unknown>;
}

const load = (name: string) => import(name);

// ── The alias mappers as they shipped before the names were retired (src/mcp/tool-names.ts) ──
async function postureOf(ctx: RetiredCallContext): Promise<{ mode: (meta: PostureMeta) => string; meta: PostureMeta }> {
  const [{ channelMode }, { effectiveMeta }, { followsTemplate }] = await Promise.all([
    load("../../src/gateway/modes.js"), load("../../src/gateway/effective-meta.js"), load("../../src/gateway/settings/posture.ts"),
  ]);
  const stored = ((ctx.loadMeta ? await ctx.loadMeta() : null) || {}) as PostureMeta;
  return { mode: channelMode as (meta: PostureMeta) => string, meta: followsTemplate(stored) ? (effectiveMeta as (meta: PostureMeta) => PostureMeta)(stored) : stored };
}
const asSetting = (key: string, value: string): ToolArgs => ({ key, value });
/** `set_channel_admin_mode`: on is Admin; off leaves Admin for Worker or Read-only as before, and changes nothing elsewhere. */
async function adminModeSetting(args: ToolArgs, ctx: RetiredCallContext): Promise<ToolArgs> {
  const { mode, meta } = await postureOf(ctx);
  if (args.enabled === true) return asSetting("posture.mode", "admin");
  return asSetting("posture.mode", mode(meta) === "admin" ? mode({ ...meta, adminMode: false }) : mode(meta));
}
/** `set_channel_bash`: on is Worker (Admin already has a shell: no change), off is Read-only. */
async function shellSetting(args: ToolArgs, ctx: RetiredCallContext): Promise<ToolArgs> {
  const { mode, meta } = await postureOf(ctx);
  if (args.enabled === true && mode(meta) === "admin") return asSetting("posture.mode", "admin");
  return asSetting("posture.mode", args.enabled === true ? "worker" : "read");
}
/** `set_channel_approved_harnesses`: "all", or the entries one per line (a license name may hold spaces). */
const approvedSetting = (args: ToolArgs): ToolArgs =>
  asSetting("policy.approvedHarnesses", Array.isArray(args.approved) ? args.approved.map(String).join("\n") : String(args.approved ?? ""));

const OVERRIDES: Record<string, { tool: string; args: (args: ToolArgs, ctx: RetiredCallContext) => ToolArgs | Promise<ToolArgs> }> = {
  set_channel_admin_mode: { tool: "change_setting", args: adminModeSetting },
  set_channel_bash: { tool: "change_setting", args: shellSetting },
  set_channel_approved_harnesses: { tool: "change_setting", args: approvedSetting },
  add_channel_folder: { tool: "change_setting", args: (args) => asSetting("workspace.extraFolders", `add ${String(args.path ?? "")} ${args.mode === "ro" ? "ro" : "rw"}`) },
  remove_channel_folder: { tool: "change_setting", args: (args) => asSetting("workspace.extraFolders", `remove ${String(args.path ?? "")}`) },
  set_channel_agent_profile: { tool: "change_setting", args: (args) => asSetting("directory.description", String(args.description ?? "")) },
};

/** The new call an older name stands for: an override above, or retiredCall. Null when the name is not retired. */
export async function retiredCallForTest(name: string, args: ToolArgs, ctx: RetiredCallContext = {}): Promise<{ tool: string; args: ToolArgs } | null> {
  const call = retiredCall(name, args);
  if (!call) return null;
  if (!Object.hasOwn(OVERRIDES, name)) return call;
  const override = OVERRIDES[name];
  return { tool: override.tool, args: await override.args({ ...args }, ctx) };
}

export const RETIRED_CALL_OVERRIDES = Object.freeze(Object.keys(OVERRIDES));
