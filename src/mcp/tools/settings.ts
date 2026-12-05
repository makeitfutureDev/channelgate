// The agent's door to the settings layer (src/gateway/settings/): `list_settings` and
// `change_setting`, for the settings of the thread the turn runs in. Today those are what the
// thread runs on: harness, license, model and effort.
//
// This file is a DOOR and decides nothing. It hands the layer three facts and words the answer:
//   - who is acting: the author of the signed capability, the principal kind the capability
//     makes it (a person, the run API, another channel's agent, or a person nobody vouched for)
//     and the run's signed origin;
//   - its admission: the capability's own channel-access check, which the layer runs again
//     directly before it writes;
//   - its surface: shared (a tool's answer lands in the thread).
// The conversation and the thread come from the capability alone. No argument names a
// conversation, a thread or a scope, so text a turn read cannot aim the tool somewhere else.
//
// The layer refuses everybody who is not a person the gateway vouched for (or the run API), and
// every run a person did not start and is not watching: a schedule, a background agent, a loop
// tick, a memory review, a meeting-transcript summary. None of that is decided again here.
//
// `change_setting` is in the control-plane gate (gateway-server.js) as automatic: no setting this
// door offers needs an approval card. A setting whose door rule asks for one is refused by the
// layer in the rule's own words and nothing is posted, because a saved card cannot be applied
// here yet (the click is applied from a run with no origin of its own, which this door refuses).
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Origin } from "../../gateway/origins.ts";
import { toolDoorRefusal } from "../../gateway/settings/authority.ts";
import { RUNTIME_HARNESS } from "../../gateway/settings/runtime.ts";
import * as settings from "../../gateway/settings/service.ts";
import type { DoorContext, SettingActor, SettingRefusal, SettingTarget, SettingView } from "../../gateway/settings/types.ts";
import { audience } from "../tool-audience.ts";

type Reply = { content: { type: "text"; text: string }[]; isError?: boolean };
/** What these tools read of the per-run context (src/mcp/gateway-server.js ctxFromClaims). */
export interface SettingsToolContext {
  channelId: string;
  slug: string;
  createdBy: string;
  threadKey: string;
  settingsThreadKey?: string;
  origin: string;
  toolset: string;
  principalTrusted: boolean;
  apiPrincipal?: boolean;
  agentPrincipal?: boolean;
  requireChannelAccess: () => Promise<boolean>;
  text: (message: string) => Reply;
}
/** The two service functions the tools call (a test hands over a service of its own). */
export type SettingsToolService = Pick<settings.SettingsService, "describeSettings" | "changeSettings">;

const NO_ACCESS = "The person this turn runs for no longer has access to this conversation.";
const NO_ORIGIN = "Settings can be reached only from a turn the gateway started: this run carries no origin.";
// Said when the layer did not see the thread working (it then says so itself, in `notes`): the
// turn that called this tool is running either way.
const NEXT_MESSAGE = "It applies from the next message in this thread: the turn that is running now finishes on what it started with.";
const PINNED = "The harness is now this thread's own choice: a turn here is no longer answered by the other harness when this one fails. `default` as the value removes it.";

/** Who acts through the tool door: the capability's author, as the kind of principal the capability makes it. */
export function settingsToolActor(ctx: SettingsToolContext): SettingActor {
  const principal: SettingActor["principal"] = ctx.agentPrincipal ? "agent" : ctx.apiPrincipal ? "api" : "person";
  // A person the gateway did not vouch for stays a person, untrusted: the layer gives them nothing.
  return { accountId: ctx.createdBy, principal, trusted: ctx.principalTrusted === true, origin: ctx.origin as Origin };
}

export function settingsToolDoor(ctx: SettingsToolContext): DoorContext {
  return {
    door: "tool", source: "mcp", surface: "shared",
    actor: settingsToolActor(ctx),
    admission: async () => { if (!(await ctx.requireChannelAccess())) throw new Error(NO_ACCESS); },
  };
}

/** The thread the capability was signed for, and nothing a caller chose. */
export const settingsToolTarget = (ctx: SettingsToolContext): SettingTarget =>
  ({ channelId: ctx.channelId, slug: ctx.slug, sessionKey: ctx.settingsThreadKey || ctx.threadKey });

function listed(view: SettingView): string {
  const choices = (view.options || []).map((option) => (option.label && option.label !== option.value ? `${option.value} (${option.label})` : option.value));
  return `- \`${view.key}\` — ${view.said}.${choices.length ? ` Choices: ${choices.join(", ")}.` : ""}${view.editable ? "" : ` Not changeable from here: ${view.reason}`}`;
}

function refusalText(refusal: SettingRefusal): string {
  const detail = refusal.detail;
  // The licenses a person may choose between, when the name that was given fits none of them.
  const licenses = detail?.kind === "license-unknown" && detail.licenses.length ? ` Licenses here: ${detail.licenses.map((item) => `${item.label} (${item.id})`).join("; ")}.` : "";
  return `${refusal.text}${licenses}`;
}

export function register(server: McpServer, ctx: SettingsToolContext, service: SettingsToolService = settings): void {
  // A session over SSH and the reduced surfaces have no thread a person is watching.
  if (ctx.toolset !== "full") return;
  const refused = (message: string): Reply => ({ ...ctx.text(`🚫 ${message} Nothing was changed.`), isError: true });

  server.registerTool("list_settings", audience("everyone", {
    description: "Show what THIS thread runs on: harness (the coding agent: Claude Code or Codex), license (only when the harness has several here), model and effort — "
      + "each with its key, its current value, where an inherited value comes from, and the choices `change_setting` accepts. "
      + "Use it when someone asks which model, harness or effort this thread uses, and before `change_setting` to read the exact choices. Changes nothing.",
    inputSchema: {},
  }), async () => {
    if (!ctx.origin) return ctx.text(NO_ORIGIN);
    const door = settingsToolDoor(ctx);
    let views: SettingView[];
    try {
      views = await service.describeSettings(settingsToolTarget(ctx), door, { scope: "thread" });
    } catch (error) {
      if (error instanceof settings.SettingsReadRefused) return ctx.text(error.refusal.text);
      throw error;
    }
    if (!views.length) return ctx.text(toolDoorRefusal(door) || "No setting of this thread can be shown to this run.");
    // A setting that lists no choice has nothing to choose here (the license of a harness with one license).
    const shown = views.filter((view) => !(view.options && !view.options.length));
    return ctx.text(`Settings of this thread:\n${shown.map(listed).join("\n")}\n`
      + "Change one with `change_setting` (`key`, `value`); the value `default` removes this thread's own choice so it follows the conversation again. "
      + "A change applies from the next message in this thread.");
  });

  server.registerTool("change_setting", audience("everyone", {
    description: "Change ONE setting of THIS thread when the person asked for it in their message: `runtime.harness` (claude, codex), `runtime.license` "
      + "(a license name or id from `list_settings`, several separated by commas, or `any`), `runtime.model` (a model name of the harness) or `runtime.effort` (a level). "
      + "The value `default` removes this thread's own choice. To move to another harness AND a model of it, change the harness first, then the model. "
      + "The change applies from the NEXT message in this thread (the running turn finishes on what it started with), and a harness set here is a pin: "
      + "that thread is no longer answered by the other harness on failure. Works only in a turn a person started; it never changes another thread or the conversation's default. "
      + "Say in your reply what was changed.",
    inputSchema: {
      key: z.string().min(1).max(80).describe("The setting's key, exactly as `list_settings` prints it (for example runtime.model)."),
      value: z.string().max(400).describe("The new value: one of the choices `list_settings` prints, or `default` to remove this thread's own choice."),
    },
  }), async ({ key, value }) => {
    if (!ctx.origin) return refused(NO_ORIGIN);
    const result = await service.changeSettings({ target: settingsToolTarget(ctx), scope: "thread", changes: [{ key, value }] }, settingsToolDoor(ctx));
    if (!result.ok) return refused(refusalText(result.refusal));
    if (!result.changed.length) return ctx.text("Nothing changed: this thread already uses that.");
    const pinned = result.changed.some((outcome) => outcome.key === RUNTIME_HARNESS && Boolean(outcome.to));
    return ctx.text([`Changed for this thread — ${result.changed.map((outcome) => outcome.said).join("; ")}.`, ...result.notes, ...(result.working ? [] : [NEXT_MESSAGE]), ...(pinned ? [PINNED] : [])].join(" "));
  });
}
