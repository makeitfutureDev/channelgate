// The Slack slash commands (/stop, /menu, /status, /home, /secrets, /model, /license, /effort and
// the retired /engine), the message buttons that sit beside them (Resume, the reply menu's
// Dashboard / Call / sudo-off buttons) and the /model wizard's controls. Moved out of
// src/slack/app.js, which registers them through registerModelWizard(), registerResumeAction()
// and register() at the places the inline registrations stood (test/slack-app-registrations.test.ts
// pins that order).
import type {
  AllMiddlewareArgs, App, BlockAction, Middleware, SlackActionMiddlewareArgs, SlackCommandMiddlewareArgs,
} from "@slack/bolt";
import type { RuntimeCommand } from "../../gateway/runtime-commands.ts";
import { registerReplyCallActions } from "../call-button.js";
import { buildResumeCommand as buildResumeCommandJs } from "../footer.js";
import { MENU_RESUME_ACTION_ID } from "../menu.js";
import { stopRunsInChannel } from "../message-pipeline.js";
import {
  EFFORT_PICKER_ACTION_PATTERN, ENGINE_PICKER_ACTION, MODEL_PICKER_ACTION_PATTERN, MODEL_WIZARD_ALSO_ACTION, MODEL_WIZARD_BACK_ACTION_PATTERN,
  MODEL_WIZARD_ENGINE_RESET_ACTION, MODEL_WIZARD_LICENSE_ACTION_PATTERN, MODEL_WIZARD_LICENSE_DONE_ACTION, MODEL_WIZARD_SCOPE_CHANNEL_ACTION,
  MODEL_WIZARD_SCOPE_THREAD_ACTION, handleModelWizard,
} from "../model-wizard.js";
import { registerReplyDashboardActions } from "../reply-dashboard.js";
import { answerRuntimeSlashCommand } from "../runtime-slash.ts";
import { buildStatusReport } from "../status-controller.js";
import { registerSudoOffAction } from "../sudo-button.js";
import { openSecretsManager } from "./secrets.ts";

type CommandArgs = SlackCommandMiddlewareArgs & AllMiddlewareArgs;
// ../footer.js (untyped JavaScript) takes each part of a Resume button's value as it was stored.
const buildResumeCommand = buildResumeCommandJs as (cwd?: string, sessionId?: string, engine?: string) => string;
type ControlEntry = { slug: string } | null;

/** What the command handlers need from src/slack/app.js connectAndWire. */
export interface CommandDeps {
  teamId: string;
  // app.js authorizedControlEntry: the run-control gate (/stop, /status and the stop reaction).
  authorizedControlEntry: (channelId: string, userId: string) => Promise<ControlEntry>;
  // app.js syntheticChannelType: the kind a synthetic event may claim (only a DM is certain).
  channelTypeOf: (channelId: string) => string | undefined;
  // app.js handleMenuCommand and handleMenuResumeAction (exported there for their tests).
  handleMenuCommand: Middleware<SlackCommandMiddlewareArgs>;
  handleMenuResumeAction: Middleware<SlackActionMiddlewareArgs<BlockAction>>;
}

// The /model wizard's controls.
export function registerModelWizard(app: App) {
  // Indexed ids (`cg_model_pick_2`) are the per-choice buttons; the bare id is the retired
  // static_select, still clickable in Slack history. One pattern covers both.
  app.action(MODEL_PICKER_ACTION_PATTERN, handleModelWizard);
  app.action(EFFORT_PICKER_ACTION_PATTERN, handleModelWizard);
  app.action(MODEL_WIZARD_SCOPE_CHANNEL_ACTION, handleModelWizard);
  app.action(MODEL_WIZARD_SCOPE_THREAD_ACTION, handleModelWizard);
  app.action(/^cg_mw_engine_(?!reset$)[a-z0-9_-]+$/, handleModelWizard);
  app.action(MODEL_WIZARD_ENGINE_RESET_ACTION, handleModelWizard);
  // The license step (shown only for a harness with more than one usable license): one button
  // per license, the "also use" multi-select, and Continue.
  app.action(MODEL_WIZARD_LICENSE_ACTION_PATTERN, handleModelWizard);
  app.action(MODEL_WIZARD_ALSO_ACTION, handleModelWizard);
  app.action(MODEL_WIZARD_LICENSE_DONE_ACTION, handleModelWizard);
  // "← Back" on steps 2–4 and "Change again" on the done card — same handler, which reads the
  // destination step off the action_id.
  app.action(MODEL_WIZARD_BACK_ACTION_PATTERN, handleModelWizard);
  // The retired /engine dropdown may still sit in old Slack messages — ack it with a pointer
  // instead of leaving a dead control that errors in the client.
  app.action<BlockAction>(ENGINE_PICKER_ACTION, async ({ ack, body, client }) => {
    await ack();
    const channel = body?.channel?.id || body?.container?.channel_id;
    const threadTs = body?.message?.thread_ts;
    if (!channel || !body?.user?.id) return;
    await client.chat
      .postEphemeral({ channel, user: body.user.id, ...(threadTs ? { thread_ts: threadTs } : {}), text: "This picker is from the retired `/engine` command — use `/model`, which now asks scope → harness → model → effort." })
      .catch(() => {});
  });
}

// The 💻 "Resume in terminal" button → modal with the copyable command. The command lives in
// the button's value (not the message text), so replies stay clean until someone needs it.
export function registerResumeAction(app: App) {
  app.action("resume_cmd_modal", async ({ ack, body, action, client }) => {
    await ack();
    let v: { cwd?: string; sessionId?: string; engine?: string } | null = null;
    try {
      v = JSON.parse((action as { value?: string })?.value || "");
    } catch {
      /* stale or foreign value — nothing to show */
    }
    const cmd = buildResumeCommand(v?.cwd, v?.sessionId, v?.engine);
    const triggerId = (body as { trigger_id?: string })?.trigger_id;
    if (!cmd || !triggerId) return;
    await client.views
      .open({
        trigger_id: triggerId,
        view: {
          type: "modal",
          title: { type: "plain_text", text: "Resume in terminal" },
          close: { type: "plain_text", text: "Close" },
          blocks: [
            { type: "section", text: { type: "mrkdwn", text: "Run this on the gateway machine to open this thread's session in your terminal:" } },
            { type: "section", text: { type: "mrkdwn", text: "```" + cmd + "```" } },
            { type: "context", elements: [{ type: "mrkdwn", text: "Paste the same line back as `/resume <command>` in this channel to continue that session from a Slack thread." }] },
          ],
        },
      })
      .catch((e: Error) => console.warn("[slack] resume modal failed:", e.message));
  });
}

export function register(app: App, deps: CommandDeps) {
  const { teamId, authorizedControlEntry, handleMenuCommand, handleMenuResumeAction } = deps;

  // /stop slash command — sweeps EVERY in-flight run in this channel/DM. Slack does not include
  // thread_ts in slash-command payloads (Bolt's SlashCommand type has no such field), so /stop can
  // never be scoped to one thread — the in-thread paths are a plain `stop` message or a 🛑 reaction.
  // command.thread_ts is still forwarded defensively should Slack ever start sending it.
  app.command("/stop", async ({ command, ack, respond, client }) => {
    await ack();
    // Native slash payloads omit the thread. Never widen an active-only request to the channel.
    if (/^active$/i.test((command.text || "").trim())) {
      await respond({ response_type: "ephemeral", text: "Send `stop active` as a message in the thread. Mention me unless this is a DM." });
      return;
    }
    try {
      const entry = await authorizedControlEntry(command.channel_id, command.user_id);
      const stopped = entry ? await stopRunsInChannel(client, command.channel_id, entry.slug, command.user_id, command.thread_ts ?? null) : 0;
      await respond({
        response_type: "ephemeral",
        text: stopped
          ? `🛑 Stopped ${stopped} run${stopped === 1 ? "" : "s"} in this channel.${stopped > 1 ? " _(To stop a single thread, send `stop` in that thread — mentioning me, unless it is a DM — or react 🛑.)_" : ""}`
          : "Nothing is running here right now.",
      });
    } catch (e) {
      console.error("[slack] /stop error:", (e as Error).message);
      await respond({ response_type: "ephemeral", text: "Couldn't stop — check the gateway logs." });
    }
  });

  // Standalone controls, available even before the first engine session.
  app.command("/menu", handleMenuCommand);
  app.action(MENU_RESUME_ACTION_ID, handleMenuResumeAction);
  registerReplyDashboardActions(app, { teamId });
  registerReplyCallActions(app, { teamId });
  registerSudoOffAction(app);

  // /status slash command — reports what the current channel is working on. Slack treats
  // `/status` as one of its built-in commands and rejects it in some app manifests, so the same
  // handler is also registered as `/status-cg`; a manifest may declare either (or both).
  app.command("/status", handleStatusCommand);
  app.command("/status-cg", handleStatusCommand);
  async function handleStatusCommand({ command, ack, respond }: CommandArgs) {
    await ack();
    try {
      const entry = await authorizedControlEntry(command.channel_id, command.user_id);
      if (!entry) {
        await respond({ response_type: "ephemeral", text: "This channel isn't registered with the gateway yet." });
        return;
      }
      const report = await buildStatusReport(entry.slug, command.channel_id);
      await respond({ response_type: "ephemeral", text: report });
    } catch (e) {
      console.error("[slack] /status error:", (e as Error).message);
      await respond({ response_type: "ephemeral", text: "Couldn't build the status — check the gateway logs." });
    }
  }

  // /home — the person's own overview (conversations they may talk in, their open conversations,
  // a 10-minute Activity sign-in link), ephemeral. The typed `@agent /home` in a thread and `/home`
  // in the DM answer the same thing (message-pipeline.js); App Home is unchanged.
  app.command("/home", async ({ command, ack, respond, client }) => {
    await ack();
    try {
      const { answerHomeSlashCommand } = await import("../home-command.ts");
      await answerHomeSlashCommand({ userId: command.user_id, channelId: command.channel_id, client, respond,
        admitted: Boolean(await authorizedControlEntry(command.channel_id, command.user_id)) });
    } catch (e) {
      console.error("[slack] /home error:", (e as Error).message);
      await respond({ response_type: "ephemeral", text: "Couldn't build your home overview — check the gateway logs." }).catch(() => {});
    }
  });

  // Per-channel environment secrets. Lists what exists (names + last 4), and lets anyone who can
  // run commands here add or replace one. No path in or out of this modal reveals a value.
  app.command("/secrets", async ({ command, ack, respond, client }) => {
    await ack();
    try {
      await openSecretsManager(client, command.trigger_id, {
        channelId: command.channel_id,
        userId: command.user_id,
        threadTs: command.thread_ts || "",
      });
    } catch (e) {
      console.error("[slack] /secrets error:", (e as Error).message);
      await respond({ response_type: "ephemeral", text: (e as Error).message || "Couldn't open this channel's secrets." });
    }
  });

  // The registered /model, /license and /effort slash commands: the typed runtime commands of the
  // registry (gateway/commands.ts), answered as an ephemeral (runtime-slash.ts). A bare /model
  // opens the same wizard as before; text after any of the three is the grammar every chat system
  // shares. Where the payload names a thread (thread_ts, which Slack's clients rarely send: see
  // /stop above) the command is about that thread; otherwise about the conversation's default.
  const runtimeSlashCommand = (name: RuntimeCommand) => async ({ command, ack, respond, client }: CommandArgs) => {
    await ack();
    try {
      await answerRuntimeSlashCommand(name, { command, client, respond, channelType: deps.channelTypeOf(command.channel_id) as string });
    } catch (e) {
      console.error(`[slack] /${name} error:`, (e as Error).message);
      await respond({ response_type: "ephemeral", text: name === "model" ? "Couldn't open the model wizard — check the gateway logs." : `Couldn't run \`/${name}\` — check the gateway logs.` }).catch(() => {});
    }
  };
  app.command("/model", runtimeSlashCommand("model"));
  app.command("/license", runtimeSlashCommand("license"));
  app.command("/effort", runtimeSlashCommand("effort"));

  // /engine is retired (folded into /model). The registration stays so a Slack app config that
  // still lists it gets a pointer instead of a dispatch_failed error.
  const retiredCommand = (cmd: string) => async ({ ack, respond }: CommandArgs) => {
    await ack();
    await respond({ response_type: "ephemeral", text: `\`${cmd}\` was removed — \`/model\` now does it all: scope (channel or just this thread) → harness (Claude/Codex) → model → effort.` });
  };
  app.command("/engine", retiredCommand("/engine"));
}
