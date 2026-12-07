// The Slack Settings modal's view submissions: the Access form, the pre-form connections editor,
// the custom MCP form, the root page's inline forms and the template editor. Moved out of
// src/slack/app.js connectAndWire (bf-app-settings-actions), which registers them through
// register() right after the Settings controls, in the order they stood
// (test/slack-app-registrations.test.ts pins it).
import type { App } from "@slack/bolt";
import { getChannelMeta } from "../../config/store.js";
import { ensureChannelFolder } from "../../gateway/folders.js";
import { effectiveMeta } from "../../gateway/run.js";
import { assignTemplateToChannel } from "../../gateway/skills/templates.js";
import { assertCanManageChannelConnections } from "../../gateway/channel-connections.ts";
import { logEvent } from "../../util/logger.js";
import { ACCESS_CALLBACK_ID } from "../access-settings.js";
import {
  parseEditorMetadata, readConnectionsForm, readTemplateForm,
  CHANNEL_SETTINGS_CONNECTIONS_CALLBACK_ID, CHANNEL_SETTINGS_CUSTOM_MCP_CALLBACK_ID, CHANNEL_SETTINGS_ROOT_CALLBACK_ID,
  CHANNEL_SETTINGS_TEMPLATE_CALLBACK_ID, CONNECTION_COMPOSIO_BLOCK_ID, SETTINGS_NONE_VALUE, TEMPLATE_BLOCK_ID,
} from "../channel-settings.js";
import { channelSettingsContext, handleAccessSettingsSubmission, type SettingsState, type SlackHandlerArgs } from "./access.ts";
import { settingsRootView } from "./snapshot.ts";
import { connectionSettingsPatch, handleSettingsFormSubmission, patchAuditedChannelSettings } from "./save.ts";
import { handleCustomMcpFormSubmission } from "./custom-mcp.ts";

// The pre-form connections editor (pushed by a Settings view opened before the inline forms).
export async function handleConnectionsFormSubmission({ ack, body, view, client }: SlackHandlerArgs) {
  const clicker = body?.user?.id;
  let state: SettingsState;
  let form;
  try {
    state = parseEditorMetadata(view?.private_metadata) as SettingsState;
    if (!clicker || state.ownerId !== clicker || state.view !== "connections") throw new Error("This connection editor expired. Open Settings again.");
    form = readConnectionsForm(view);
  } catch (error) {
    await ack({ response_action: "errors", errors: { [CONNECTION_COMPOSIO_BLOCK_ID]: String((error as Error).message).slice(0, 150) } });
    return;
  }
  try {
    const { entry, meta, userIsAdmin, userIsApproved } = await channelSettingsContext(client, {
      channelId: state.channelId, userId: clicker, expectedSlug: state.slug, verifyMembership: true,
    });
    assertCanManageChannelConnections(meta, { authorId: clicker, isAdminUser: userIsAdmin, isApprovedUser: userIsApproved });
    const resolved = connectionSettingsPatch(meta, form);
    if (Object.keys(resolved.errors).length) {
      await ack({ response_action: "errors", errors: resolved.errors });
      return;
    }
    const { patch, changed } = resolved;
    const saved = await patchAuditedChannelSettings(entry, clicker, patch);
    await logEvent("channel_connections_updated", { channel: state.channelId, slug: entry.slug, connections: changed, author: clicker });
    await ack({
      response_action: "update",
      view: await settingsRootView(entry, saved, { ...state, tab: "mcp" }, userIsAdmin, {
        tab: "mcp",
        notice: changed.length ? `✅ Updated connection settings: ${changed.join(", ")}.` : "No connection settings changed.",
      }),
    });
  } catch (error) {
    await ack({ response_action: "errors", errors: { [CONNECTION_COMPOSIO_BLOCK_ID]: String((error as Error).message || "Couldn't update connection credentials.").slice(0, 150) } });
  }
}

// The pre-dropdown template editor (pushed by a Settings view opened before the in-place select).
export async function handleTemplateFormSubmission({ ack, body, view, client }: SlackHandlerArgs) {
  const clicker = body?.user?.id;
  let state: SettingsState;
  try {
    state = parseEditorMetadata(view?.private_metadata) as SettingsState;
    if (!clicker || state.ownerId !== clicker || state.view !== "template") throw new Error("This template editor expired. Open Settings again.");
    const { entry, userIsAdmin } = await channelSettingsContext(client, {
      channelId: state.channelId, userId: clicker, expectedSlug: state.slug, verifyMembership: true,
    });
    const picked = readTemplateForm(view);
    const assigned = await assignTemplateToChannel(entry.slug, picked === SETTINGS_NONE_VALUE ? "" : picked);
    if (!assigned) throw new Error("That skill template is no longer available.");
    const saved = await getChannelMeta(entry.slug);
    await ensureChannelFolder(entry.slug, effectiveMeta(saved));
    await logEvent("skill_template_assigned", { channel: state.channelId, slug: entry.slug, template: assigned.template?.slug || "none", author: clicker });
    await ack({
      response_action: "update",
      view: await settingsRootView(entry, saved, { ...state, tab: "skills" }, userIsAdmin, {
        tab: "skills",
        notice: assigned.template ? `✅ This channel now follows the *${assigned.template.name}* skill template.` : "✅ The channel no longer follows a skill template.",
      }),
    });
  } catch (error) {
    await ack({ response_action: "errors", errors: { [TEMPLATE_BLOCK_ID]: String((error as Error).message || "Couldn't update the template.").slice(0, 150) } });
  }
}

/** Registers the Settings modal's view submissions, in the order app.js connectAndWire registered them inline. */
export function register(app: App) {
  const asArgs = (args: unknown) => args as SlackHandlerArgs;
  app.view(ACCESS_CALLBACK_ID, (args) => handleAccessSettingsSubmission(asArgs(args)));
  app.view(CHANNEL_SETTINGS_CONNECTIONS_CALLBACK_ID, (args) => handleConnectionsFormSubmission(asArgs(args)));
  app.view(CHANNEL_SETTINGS_CUSTOM_MCP_CALLBACK_ID, (args) => handleCustomMcpFormSubmission(asArgs(args)));
  // The root Settings view's footer is "Save" only while an inline form is open (Slack allows input
  // blocks only in a modal that can submit); saving it is this submission.
  app.view(CHANNEL_SETTINGS_ROOT_CALLBACK_ID, (args) => handleSettingsFormSubmission(asArgs(args)));
  app.view(CHANNEL_SETTINGS_TEMPLATE_CALLBACK_ID, (args) => handleTemplateFormSubmission(asArgs(args)));
}
