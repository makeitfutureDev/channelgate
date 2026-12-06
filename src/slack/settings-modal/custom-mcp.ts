// The Slack Settings modal's custom MCP servers (MCP page): the Add/Remove buttons and the pushed
// add-or-update form. Moved out of src/slack/app.js (bf-app-settings-helpers); the store and its
// address checks are src/gateway/custom-mcp-store.js.
import { getChannelMeta, getUser } from "../../config/store.js";
import { listCustomMcps, patchCustomMcps } from "../../gateway/custom-mcps.js";
import { listUserCustomMcps, removeChannelCustomMcp, removeUserCustomMcp, saveChannelCustomMcp, saveUserCustomMcp } from "../../gateway/custom-mcp-store.js";
import { canManage } from "../../gateway/modes.js";
import {
  buildChannelSettingsErrorView, buildCustomMcpEditorView as buildCustomMcpEditorViewJs, buildCustomMcpStatusView as buildCustomMcpStatusViewJs, customMcpScope,
  parseEditorMetadata, parseSettingsMetadata, readCustomMcpForm as readCustomMcpFormJs, settingsCommand,
  CHANNEL_SETTINGS_CUSTOM_MCP_ADD_ACTION_ID, CHANNEL_SETTINGS_CUSTOM_MCP_REMOVE_ACTION_ID,
  CUSTOM_MCP_AUTH_BLOCK_ID, CUSTOM_MCP_HEADERS_BLOCK_ID, CUSTOM_MCP_NAME_BLOCK_ID, CUSTOM_MCP_QUERY_BLOCK_ID,
  CUSTOM_MCP_TOKEN_BLOCK_ID, CUSTOM_MCP_URL_BLOCK_ID,
} from "../channel-settings.js";
import { createFileFormNavigation } from "../file-form-navigation.js";
import { channelSettingsContext, type Loose, type SettingsEntry, type SettingsState, type SlackHandlerArgs } from "./access.ts";
import { settingsRootView } from "./snapshot.ts";

// The JavaScript view builders take more than TypeScript infers from their default values
// (`{ retry = false } = {}`); they are called here as the untyped functions they are.
type Js = (...args: any[]) => any;
const buildCustomMcpEditorView = buildCustomMcpEditorViewJs as Js;
const buildCustomMcpStatusView = buildCustomMcpStatusViewJs as Js;
const readCustomMcpForm = readCustomMcpFormJs as Js;

type Who = { authorId: string; isAdminUser?: boolean; isApprovedUser?: boolean };

// A conversation's custom MCP servers reach every run in it: only its managers and admins change
// them (the same authority as its access settings). A person's own need no check beyond owning the
// modal, which channelSettingsContext and the owner match already did.
export function assertCustomMcpManager(meta: Loose, who: Who) {
  if (!canManage(meta, who)) throw new Error("Only this channel's managers or an admin can change its custom MCP servers.");
}

// Which form field a custom MCP refusal belongs under (src/gateway/custom-mcps.js messages).
export function customMcpErrorBlock(message = "") {
  const text = String(message);
  if (/^Headers|^Header/i.test(text)) return CUSTOM_MCP_HEADERS_BLOCK_ID;
  if (/^Query/i.test(text)) return CUSTOM_MCP_QUERY_BLOCK_ID;
  if (/^Authentication/.test(text)) return CUSTOM_MCP_AUTH_BLOCK_ID;
  if (/^Token|token is required|Bearer token|consumer key/i.test(text)) return CUSTOM_MCP_TOKEN_BLOCK_ID;
  if (/^URL/.test(text)) return CUSTOM_MCP_URL_BLOCK_ID;
  return CUSTOM_MCP_NAME_BLOCK_ID;
}

export function inlineMcpName(name: unknown) {
  return `\`${String(name || "").replaceAll("`", "'")}\``;
}

// One MCPs-page custom MCP button, after channelSettingsContext admitted the clicker: "Add or
// update" answers the form to push; "Remove" removes and answers the page notice plus fresh meta.
export async function applyCustomMcpAction({ actionId, command = {}, entry, meta, state, clicker, userIsAdmin = false, userIsApproved = false }: {
  actionId: string; command?: Loose; entry: SettingsEntry; meta: Loose; state: SettingsState; clicker: string; userIsAdmin?: boolean; userIsApproved?: boolean;
}): Promise<{ view?: unknown; meta?: Loose; notice?: string }> {
  const scope = customMcpScope(command.s);
  if (!scope || ![CHANNEL_SETTINGS_CUSTOM_MCP_ADD_ACTION_ID, CHANNEL_SETTINGS_CUSTOM_MCP_REMOVE_ACTION_ID].includes(actionId)) throw new Error("This custom MCP control expired. Open Settings again.");
  if (scope === "channel") assertCustomMcpManager(meta, { authorId: clicker, isAdminUser: userIsAdmin, isApprovedUser: userIsApproved });
  if (actionId === CHANNEL_SETTINGS_CUSTOM_MCP_ADD_ACTION_ID) {
    return {
      view: buildCustomMcpEditorView(state, {
        scope,
        channelName: entry.name,
        existing: scope === "channel" ? listCustomMcps(meta.customMcps, "channel") : await listUserCustomMcps(clicker),
      }),
    };
  }
  const name = String(command.n || "");
  if (scope === "channel") await removeChannelCustomMcp(entry.slug, name, { actor: `<@${clicker}>` });
  else await removeUserCustomMcp(clicker, name, { actor: clicker });
  return {
    meta: (await getChannelMeta(entry.slug)) || meta,
    notice: `🗑️ Removed ${inlineMcpName(`${scope === "channel" ? "custom" : "my"}-${name}`)}. Runs stop receiving it, including any in progress.`,
  };
}

// Consume Add's short-lived trigger before calling Slack for current membership. Only a safe,
// owner-bound placeholder is pushed until both membership and fresh local authority admit it.
export async function handleCustomMcpSettingsAction({ ack, body, action, client }: SlackHandlerArgs, {
  context = channelSettingsContext, rootView = settingsRootView,
}: { context?: typeof channelSettingsContext; rootView?: typeof settingsRootView } = {}) {
  await ack();
  const clicker = body?.user?.id;
  const actionId = action?.action_id;
  const command = settingsCommand(action);
  let target = body?.view;
  try {
    const state = parseSettingsMetadata(body?.view?.private_metadata);
    if (!clicker || state.ownerId !== clicker) throw new Error("This channel settings view isn't yours. Open your own from a recent reply.");
    if (![CHANNEL_SETTINGS_CUSTOM_MCP_ADD_ACTION_ID, CHANNEL_SETTINGS_CUSTOM_MCP_REMOVE_ACTION_ID].includes(actionId)) throw new Error("This custom MCP control expired. Open Settings again.");
    const scope = customMcpScope(command.s);
    if (!scope) throw new Error("This custom MCP control expired. Open Settings again.");
    const request = { channelId: state.channelId, userId: clicker, expectedSlug: state.slug };
    if (actionId === CHANNEL_SETTINGS_CUSTOM_MCP_ADD_ACTION_ID) {
      const local = await context(client, request);
      if (scope === "channel") assertCustomMcpManager(local.meta, { authorId: clicker, isAdminUser: local.userIsAdmin, isApprovedUser: local.userIsApproved });
      if (!body?.trigger_id) throw new Error("Slack didn't provide a trigger for this editor. Reopen Settings and try again.");
      const opened = await client.views.push({ trigger_id: body.trigger_id, view: buildCustomMcpStatusView(state, { scope }) });
      if (!opened?.view?.id) throw new Error("Slack did not return the editor identity. Reopen Settings and try again.");
      target = opened.view;
    }
    await context(client, { ...request, verifyMembership: true });
    const fresh = await context(client, { ...request, verifyMembership: false });
    const result = await applyCustomMcpAction({ actionId, command, ...fresh, state, clicker });
    await client.views.update({
      view_id: target.id,
      ...(result.view && target.hash ? { hash: target.hash } : {}),
      view: result.view || await rootView(fresh.entry, result.meta as Loose, { ...state, tab: "mcp" }, fresh.userIsAdmin, { tab: "mcp", notice: result.notice }),
    });
  } catch (error) {
    if (target?.id) await client.views.update({ view_id: target.id, view: buildChannelSettingsErrorView((error as Error).message || "Couldn't update this server. Reopen Settings to check it.") });
  }
}

// Validate local fields inline, then pop the secret-bearing form before remote membership/DNS
// work. The existing parent receives progress/result/error, never another retained stack layer.
export async function handleCustomMcpFormSubmission({ ack, body, view, client }: SlackHandlerArgs, {
  context = channelSettingsContext, rootView = settingsRootView, lookup, timeoutMs = 15_000,
}: { context?: typeof channelSettingsContext; rootView?: typeof settingsRootView; lookup?: unknown; timeoutMs?: number } = {}) {
  const navigation = createFileFormNavigation({ ack, client, view });
  const clicker = body?.user?.id;
  let state: Loose | undefined, scope: string | undefined, saved = false, timer: ReturnType<typeof setTimeout> | undefined;
  try {
    state = parseEditorMetadata(view?.private_metadata) as Loose;
    scope = state.view === "custom_mcp_c" ? "channel" : state.view === "custom_mcp_p" ? "user" : "";
    if (!clicker || state.ownerId !== clicker || !scope) throw new Error("This form expired. Open Settings again.");
    const editor = state;
    const request = { channelId: editor.channelId, userId: clicker, expectedSlug: editor.slug };
    const admit = ({ meta, userIsAdmin, userIsApproved }: { meta: Loose; userIsAdmin: boolean; userIsApproved: boolean }) => {
      if (scope === "channel") assertCustomMcpManager(meta, { authorId: clicker, isAdminUser: userIsAdmin, isApprovedUser: userIsApproved });
    };
    // No remote roster lookup yet: this checks current local admission, scope and field syntax.
    let current = await context(client, { ...request, verifyMembership: false });
    admit(current);
    // Generic fields contain secrets too: remove the submitted native view before parsing.
    if (view?.state?.values?.[CUSTOM_MCP_HEADERS_BLOCK_ID] || view?.state?.values?.[CUSTOM_MCP_QUERY_BLOCK_ID]) await navigation.show(buildCustomMcpStatusView(editor, { scope }));
    const form = readCustomMcpForm(view);
    patchCustomMcps(scope === "channel" ? current.meta.customMcps : ((await getUser(clicker)) as Loose | null)?.customMcps, { set: form });

    await navigation.show(buildCustomMcpStatusView(editor, { scope }));
    let expired = false;
    const timeoutError = () => new Error("The access or address check timed out. No server was saved; try again.");
    const assertTimely = () => { if (expired) throw timeoutError(); };
    const authorize = async () => {
      assertTimely();
      // DNS and roster calls can be slow. Re-read local authority after BOTH have finished so a
      // removed manager or revoked user cannot use an already-open form to commit a late write.
      await context(client, { ...request, verifyMembership: true });
      assertTimely();
      current = await context(client, { ...request, verifyMembership: false });
      admit(current);
      assertTimely();
    };
    const options = { actor: scope === "channel" ? `<@${clicker}>` : clicker, lookup, authorize };
    const operation = scope === "channel"
      ? saveChannelCustomMcp(current.entry.slug, form, options)
      : saveUserCustomMcp(clicker, form, options);
    const servers: Loose[] = await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => { expired = true; reject(timeoutError()); }, timeoutMs);
    })]);
    clearTimeout(timer);
    saved = true;
    const server = servers.find((entry) => entry.name === String(form.name).trim().toLowerCase());
    const fresh = (await getChannelMeta(current.entry.slug)) || current.meta;
    await navigation.show(await rootView(current.entry, fresh, { ...editor, tab: "mcp" } as SettingsState, current.userIsAdmin, {
      tab: "mcp",
      notice: `✅ Saved ${inlineMcpName(server?.serverName || form.name)}. Its tools reach the next run.`,
    }));
  } catch (error) {
    const message = String((error as Error).message || "Couldn't save that server.").slice(0, 300);
    if (navigation.acknowledged) {
      await navigation.show(buildCustomMcpStatusView(state, {
        scope, retry: !saved,
        message: saved ? "The server was saved, but Settings could not refresh. Reopen Settings to check it."
          : `${message} Reopen the form to retry; the credential drafts have been cleared.`,
      }));
      return;
    }
    await ack({ response_action: "errors", errors: { [customMcpErrorBlock(message)]: message.slice(0, 150) } });
  } finally {
    clearTimeout(timer);
  }
}
