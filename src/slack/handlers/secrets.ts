// The Slack secrets manager's Bolt handlers: the 🔐 buttons and the "Manage channel secrets"
// shortcut, the manager's own controls (add, remove, hidden/readable) and the add/update form.
// Moved out of src/slack/app.js, which registers them through register() and registerForm() at the
// places the inline registrations stood (test/slack-app-registrations.test.ts pins that order).
//
// The Slack half of config/channel-env.js. It can list (masked) and write; it cannot read a
// value, and neither can anything else — see that module's header for why that is the whole
// design rather than a limitation of this view.
import type {
  AllMiddlewareArgs, App, BlockAction, SlackActionMiddlewareArgs, SlackShortcutMiddlewareArgs, SlackViewMiddlewareArgs,
} from "@slack/bolt";
import { getChannelMeta, patchChannelMeta } from "../../config/store.js";
import { assertValidEnvName, assertValidEnvValue, listChannelEnv, patchChannelEnv as patchChannelEnvJs } from "../../config/channel-env.js";
import {
  listOrgEnv, listUserEnv, patchOrgEnv as patchOrgEnvJs, patchSecretEntry as patchSecretEntryJs, patchUserEnv as patchUserEnvJs,
} from "../../config/scoped-env.js";
import { cliEnvKeys, cliIntegrationIds } from "../../config/cli-catalog.js";
import { assertValidSwapRuleFields } from "../../gateway/egress/catalog-rules.js";
import { logEvent } from "../../util/logger.js";
import { createFileFormNavigation } from "../file-form-navigation.js";
import { ensureUserKnown } from "../message-pipeline.js";
import {
  buildSecretFormView as buildSecretFormViewJs, buildSecretsErrorView, buildSecretsView, parseActionValue as parseSecretActionValue,
  parseSecretsMetadata, readSecretForm, SECRETS_ACTION_PATTERN, SECRETS_ADD_ACTION_ID,
  SECRETS_ADD_ORG_ACTION_ID, SECRETS_ADD_PERSONAL_ACTION_ID, normalizeSecretScope, scopeFromActionId,
  SECRETS_FORM_CALLBACK_ID, SECRETS_MODE_ACTION_PREFIX, SECRETS_NAME_BLOCK_ID, SECRETS_REMOVE_ACTION_PREFIX, SECRETS_SHORTCUT_ID,
  SECRETS_VALUE_BLOCK_ID,
  SECRETS_DOMAINS_BLOCK_ID,
} from "../secret-explorer.js";
import { fileExplorerContext, updateFileExplorerView, type MenuCommand } from "./file-explorer.ts";

type ActionArgs = SlackActionMiddlewareArgs<BlockAction> & AllMiddlewareArgs;
type ShortcutArgs = SlackShortcutMiddlewareArgs & AllMiddlewareArgs;
type ViewArgs = SlackViewMiddlewareArgs & AllMiddlewareArgs;
type SlackClient = AllMiddlewareArgs["client"];
// A Block Kit modal as ../secret-explorer.js builds it (untyped JavaScript).
type ModalView = Parameters<SlackClient["views"]["update"]>[0]["view"];

type SecretsContext = typeof secretsContext;
type ContextResult = Awaited<ReturnType<SecretsContext>>;

/** What the handlers need from src/slack/app.js, passed in so this module never imports it. */
export interface SecretsDeps {
  // app.js openChannelMenuControl: opens the manager for a shared 🔐 button as the clicker.
  openMenuControl: (request: { body: ActionArgs["body"]; command: MenuCommand; client: SlackClient; kind: string }) => Promise<void>;
  // settings-modal/snapshot.ts settingsRootView (passed in by app.js): the Settings page a change made from its Secrets tab returns to.
  rootView: (entry: ContextResult["entry"], meta: unknown, state: Record<string, unknown>, userIsAdmin: boolean, options: { notice: string }) => Promise<unknown>;
  // Tests replace the authorization context; production always uses secretsContext.
  context?: (client: unknown, request: { channelId: string; userId: string; expectedSlug?: string; verifyMembership?: boolean }) => Promise<
    Pick<ContextResult, "entry" | "mayEdit" | "userIsAdmin">>;
}

export interface OpenSecretsOptions {
  channelId: string;
  userId: string;
  threadTs?: string;
  verifyMembership?: boolean;
}

// The JavaScript stores and views below take more than TypeScript infers from their default values
// (`set = null`, `suggested = []`, `exposure = undefined`). Their shapes:
interface EnvValue { name: string; value: string; hosts?: string; exposure?: string }
interface EnvChange { set?: EnvValue; remove?: string; actor?: string }
const patchOrgEnv = patchOrgEnvJs as unknown as (change: EnvChange) => unknown;
const patchUserEnv = patchUserEnvJs as unknown as (userId: string, change: EnvChange) => Promise<unknown>;
const patchChannelEnv = patchChannelEnvJs as unknown as (env: unknown, change: EnvChange) => unknown;
const patchSecretEntry = patchSecretEntryJs as unknown as (change: { scope: string; slug: string; userId: string; name: string; exposure: string }) =>
  Promise<{ protected?: boolean; exposureReason?: string } | null>;
const buildSecretFormView = buildSecretFormViewJs as unknown as (state: unknown, options: {
  channelName?: string; suggested?: string[]; scope?: string;
}) => unknown;

const buttonValue = (action: BlockAction["actions"][number] | undefined): string | undefined => (action && "value" in action ? action.value : undefined);

const SECRETS_PURPOSE = {
  expired: "This secrets manager expired. Open it again with `/secrets`.",
  denied: "You're not authorized to see this channel's secrets.",
};

export async function secretsContext(client: unknown, { channelId, userId, expectedSlug = "", verifyMembership = false }: {
  channelId: string; userId: string; expectedSlug?: string; verifyMembership?: boolean;
}) {
  const ctx = await fileExplorerContext(client, { channelId, userId, expectedSlug, verifyMembership, purpose: SECRETS_PURPOSE });
  // Authorized users can manage write-only credentials in every channel mode.
  return { ...ctx, mayEdit: true };
}

// The three masked lists one viewer may see: the organization's, THEIR OWN, and this channel's.
// `personal` is always the viewer's — the modal is bound to one owner and refuses a different
// clicker, so another person's secrets have no path into this view.
export async function secretScopeLists(meta: Parameters<typeof listChannelEnv>[0], viewerId: string) {
  return {
    organization: listOrgEnv(),
    personal: await listUserEnv(viewerId),
    channel: listChannelEnv(meta),
  };
}

export async function openSecretsManager(client: SlackClient, triggerId: string, { channelId, userId, threadTs = "", verifyMembership = false }: OpenSecretsOptions) {
  await ensureUserKnown(client, userId);
  const { entry, meta, mayEdit, userIsAdmin } = await secretsContext(client, { channelId, userId, verifyMembership });
  const state = { channelId, slug: entry.slug, threadTs, ownerId: userId };
  await client.views.open({
    trigger_id: triggerId,
    view: buildSecretsView(await secretScopeLists(meta, userId), state, { channelName: entry.name, mayEdit, canEditOrg: userIsAdmin }) as ModalView,
  });
  // The names are worth an audit line; there is no value to omit, because we never had one.
  await logEvent("channel_secrets_opened", { channel: channelId, author: userId, slug: entry.slug });
}

// Who may change WHICH scope. The channel's is the existing rule; the organization's is
// admin-only because it reaches every conversation; a person's own is always theirs to change —
// the modal already refuses any clicker who is not its owner, so "personal" here IS the clicker.
function assertMaySecretScope(scope: unknown, { mayEdit = false, userIsAdmin = false } = {}) {
  const where = normalizeSecretScope(scope);
  if (where === "organization" && !userIsAdmin) throw new Error("Only organization admins can change the organization's secrets.");
  if (where === "channel" && !mayEdit) throw new Error("You can't change this channel's secrets.");
  return where;
}

export async function handleSecretsAction({ ack, body, action, client }: ActionArgs, { context = secretsContext, rootView, openMenuControl }: SecretsDeps) {
  await ack();
  const clicker = body?.user?.id;
  const command = parseSecretActionValue(buttonValue(action));
  try {
    if (command.o === "open") {
      await openMenuControl({ body, command, client, kind: "variables" });
      return;
    }
    const state = parseSecretsMetadata(body?.view?.private_metadata);
    if (body?.view?.callback_id === "cg_channel_settings_modal") state.returnTo = "settings";
    if (!clicker || state.ownerId !== clicker) throw new Error("This secrets manager isn't yours. Open your own with `/secrets`.");
    const { entry, mayEdit, userIsAdmin } = await context(client, {
      channelId: state.channelId, userId: clicker, expectedSlug: state.slug, verifyMembership: true,
    });
    // No blanket gate: the three scopes have different authority, so each branch asserts its own
    // (assertMaySecretScope). Reaching here only means the clicker owns this modal and is
    // authorized in this conversation at all.
    const addScope = action?.action_id === SECRETS_ADD_ORG_ACTION_ID ? "organization"
      : action?.action_id === SECRETS_ADD_PERSONAL_ACTION_ID ? "personal"
        : action?.action_id === SECRETS_ADD_ACTION_ID ? "channel" : "";
    if (addScope) {
      assertMaySecretScope(addScope, { mayEdit, userIsAdmin });
      await client.views.push({
        trigger_id: body.trigger_id,
        view: buildSecretFormView(state, { channelName: entry.name, suggested: cliEnvKeys(cliIntegrationIds()), scope: addScope }) as ModalView,
      });
      return;
    }
    if (String(action?.action_id || "").startsWith(SECRETS_MODE_ACTION_PREFIX)) {
      const name = String(command.n || "");
      // Scope from the action_id (as for Remove); the clicked value only says which way to switch.
      const scope = scopeFromActionId(action.action_id);
      assertMaySecretScope(scope, { mayEdit, userIsAdmin });
      const exposure = command.x === "readable" ? "readable" : "hidden";
      const row = await patchSecretEntry({ scope, slug: entry.slug, userId: clicker, name, exposure });
      await logEvent("secret_mode_set", { scope, slug: entry.slug, name, exposure, actor: clicker });
      const notice = exposure === "readable"
        ? `👁 *${name}* is readable: the next run receives the real value.`
        : row?.protected
          ? `🔒 *${name}* is secret again: the next run receives a stand-in.`
          : `*${name}* stays readable: it ${row?.exposureReason?.replace(/^auto: it |^kept readable although hidden was chosen: it /, "") || "is used outside HTTPS"}. Add allowed servers to hide it.`;
      const meta = await getChannelMeta(entry.slug);
      const nextView = state.returnTo === "settings"
        ? await rootView(entry, meta, { ...state, tab: "variables" }, userIsAdmin, { notice })
        : buildSecretsView(await secretScopeLists(meta, clicker), state, { channelName: entry.name, mayEdit, canEditOrg: userIsAdmin, notice });
      await updateFileExplorerView(client, body, nextView);
      return;
    }
    if (String(action?.action_id || "").startsWith(SECRETS_REMOVE_ACTION_PREFIX)) {
      const name = String(command.n || "");
      // The scope comes from the action_id, not from the clicked value: a value is attacker-shaped
      // input on a surface where the three scopes carry different authority.
      const scope = scopeFromActionId(action.action_id);
      assertMaySecretScope(scope, { mayEdit, userIsAdmin });
      let saved = null;
      if (scope === "organization") {
        patchOrgEnv({ remove: name, actor: clicker });
        await logEvent("org_env_removed", { name, actor: clicker });
      } else if (scope === "personal") {
        await patchUserEnv(clicker, { remove: name });
        await logEvent("user_env_removed", { user: clicker, name, actor: clicker });
      } else {
        // Runs resolve env at spawn; no folder/skill provisioning is needed for an env-only edit.
        saved = await patchChannelMeta(entry.slug, (existing: { env?: unknown } | null) => ({ env: patchChannelEnv(existing?.env, { remove: name }) }));
        await logEvent("channel_env_removed", { slug: entry.slug, name, actor: clicker });
      }
      const meta = saved || await getChannelMeta(entry.slug);
      const notice = scope === "organization"
        ? `🗑️ Removed *${name}*. No conversation receives it any more.`
        : scope === "personal"
          ? `🗑️ Removed *${name}*. Runs you author no longer receive it.`
          : `🗑️ Removed *${name}*. New runs in this channel no longer receive it.`;
      const nextView = state.returnTo === "settings"
        ? await rootView(entry, meta, { ...state, tab: "variables" }, userIsAdmin, { notice })
        : buildSecretsView(await secretScopeLists(meta, clicker), state, { channelName: entry.name, mayEdit, canEditOrg: userIsAdmin, notice });
      await updateFileExplorerView(client, body, nextView);
    }
  } catch (e) {
    const message = (e as Error).message;
    if (body?.view?.id) {
      await client.views.update({ view_id: body.view.id, view: buildSecretsErrorView(message) as ModalView }).catch(() => {});
    } else if (body?.channel?.id && clicker) {
      await client.chat.postEphemeral({ channel: body.channel.id, user: clicker, text: message }).catch(() => {});
    }
  }
}

export async function handleSecretsShortcut({ ack, body, client }: ShortcutArgs) {
  await ack();
  const message = body && "message" in body ? body.message : undefined;
  const channelId = body && "channel" in body ? body.channel?.id : undefined;
  const userId = body?.user?.id;
  try {
    if (!channelId || !userId || !body?.trigger_id) throw new Error("Slack didn't provide a channel for this shortcut.");
    await openSecretsManager(client, body.trigger_id, { channelId, userId, threadTs: message?.thread_ts || message?.ts || "" });
  } catch (e) {
    const text = (e as Error).message;
    console.warn(`[slack] secrets shortcut error: ${text}`);
    if (channelId && userId) await client.chat.postEphemeral({ channel: channelId, user: userId, text }).catch(() => {});
  }
}

export async function handleSecretFormSubmission({ ack, body, view, client }: ViewArgs, { context = secretsContext, rootView }: Omit<SecretsDeps, "openMenuControl">) {
  const navigation = createFileFormNavigation({ ack, client, view });
  const clicker = body?.user?.id;
  let state;
  try {
    state = parseSecretsMetadata(view?.private_metadata);
    if (!clicker || state.ownerId !== clicker) throw new Error("This secrets manager isn't yours. Open your own with `/secrets`.");
  } catch (e) {
    await ack({ response_action: "errors", errors: { [SECRETS_NAME_BLOCK_ID]: (e as Error).message.slice(0, 150) } });
    return;
  }
  const { name: typedName, value, ...rule } = readSecretForm(view);
  // Validate each field against its own input so the error lands on the box that is wrong.
  // assertValidEnvName returns the CANONICAL (uppercase) name — use that from here on so the
  // stored key, the "added vs updated" check, the audit line and the confirmation all agree.
  const errors: Record<string, string> = {};
  let name = String(typedName || "").trim();
  try { name = assertValidEnvName(typedName); } catch (e) { errors[SECRETS_NAME_BLOCK_ID] = (e as Error).message.slice(0, 150); }
  try { assertValidEnvValue(value); } catch (e) { errors[SECRETS_VALUE_BLOCK_ID] = (e as Error).message.slice(0, 150); }
  try { if (rule.hosts !== undefined) assertValidSwapRuleFields({ hosts: rule.hosts }); } catch (e) { errors[SECRETS_DOMAINS_BLOCK_ID] = (e as Error).message.slice(0, 150); }
  if (Object.keys(errors).length > 0) {
    await ack({ response_action: "errors", errors });
    return;
  }
  try {
    const { entry, mayEdit, userIsAdmin } = await context(client, {
      channelId: state.channelId, userId: clicker, expectedSlug: state.slug, verifyMembership: true,
    });
    // The scope was fixed when the form was opened and rides in its metadata — re-authorize it
    // here anyway: a submission is a separate request, and the clicker's admin status may have
    // been revoked between opening the form and pressing Save.
    const scope = assertMaySecretScope(state.scope, { mayEdit, userIsAdmin });
    let saved = null;
    let existed = false;
    if (scope === "organization") {
      existed = listOrgEnv().some((v: { name: string }) => v.name === name);
      patchOrgEnv({ set: { name, value, ...rule }, actor: clicker });
      await logEvent("org_env_set", { name, actor: clicker });
    } else if (scope === "personal") {
      existed = (await listUserEnv(clicker)).some((v: { name: string }) => v.name === name);
      await patchUserEnv(clicker, { set: { name, value, ...rule } });
      await logEvent("user_env_set", { user: clicker, name, actor: clicker });
    } else {
      existed = listChannelEnv(await getChannelMeta(entry.slug)).some((v: { name: string }) => v.name === name);
      saved = await patchChannelMeta(entry.slug, (existing: { env?: unknown } | null) => ({
        env: patchChannelEnv(existing?.env, { set: { name, value, ...rule }, actor: clicker }),
      }));
      await logEvent("channel_env_set", { slug: entry.slug, name, actor: clicker });
    }
    const meta = saved || await getChannelMeta(entry.slug);
    const reach = scope === "organization"
      ? "Every conversation's next run receives it."
      : scope === "personal"
        ? "It reaches the next run you author, in any conversation."
        : "It reaches the next run in this channel.";
    const notice = `✅ ${existed ? "Updated" : "Added"} *${name}*. ${reach}`;
    const nextView = state.returnTo === "settings"
      ? await rootView(entry, meta, { ...state, tab: "variables" }, userIsAdmin, { notice })
      : buildSecretsView(await secretScopeLists(meta, clicker), { ...state, editName: "" }, { channelName: entry.name, mayEdit, canEditOrg: userIsAdmin, notice });
    // Pop the temporary form and refresh its existing parent, preserving Settings navigation
    // and Slack's three-view stack budget across repeated saves.
    await navigation.show(nextView);
  } catch (e) {
    if (navigation.acknowledged) {
      await client.views.update({ view_id: view.previous_view_id || view.id, view: buildSecretsErrorView((e as Error).message) as ModalView });
    } else {
      await ack({ response_action: "errors", errors: { [SECRETS_NAME_BLOCK_ID]: (e as Error).message.slice(0, 150) } });
    }
  }
}

// The manager's controls and its message shortcut: registered where app.js registered them inline,
// right after the file explorer's.
export function register(app: App, deps: SecretsDeps) {
  app.action<BlockAction>(SECRETS_ACTION_PATTERN, (args) => handleSecretsAction(args, deps));
  app.shortcut(SECRETS_SHORTCUT_ID, handleSecretsShortcut);
}

// Submitting the add/update form is the only moment a value exists in this process outside the
// store. It is validated, written, and dropped — never put back into a view.
export function registerForm(app: App, deps: Omit<SecretsDeps, "openMenuControl">) {
  app.view(SECRETS_FORM_CALLBACK_ID, (args) => handleSecretFormSubmission(args, deps));
}
