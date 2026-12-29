// What the Slack Settings modal saves: the inline forms (connections, custom MCP servers, email
// accounts, API tokens, variables) and their Remove buttons, the per-row menus and in-place
// confirmations, the Agent page's configuration inputs, the runtime rows of both scopes, and a
// direct message's mode and options. Every write goes through the settings layer or the store
// that owns it, as before. Moved out of src/slack/app.js (bf-app-settings-helpers).
import { randomUUID } from "node:crypto";
import { getChannelMeta, getUser, patchChannelMeta } from "../../config/store.js";
import { getPublicUrl } from "../../config/settings.js";
import { assertValidEnvName, assertValidEnvValue, listChannelEnv, patchChannelEnv as patchChannelEnvJs } from "../../config/channel-env.js";
import { listOrgEnv, listUserEnv, patchOrgEnv as patchOrgEnvJs, patchSecretEntry as patchSecretEntryJs, patchUserEnv as patchUserEnvJs } from "../../config/scoped-env.js";
import { commitChannelSettingsChange } from "../../config/channel-settings-service.ts";
import { assertEngineSelectable as assertEngineSelectableJs } from "../../engines/selection.js";
import { engineLabel, harnessOf } from "../../engines/registry.js";
import { harnessLabel } from "../../engines/license-state.js";
import { ApiTokenError, createApiToken as createApiTokenJs, curlExample, revokeConversationToken as revokeConversationTokenJs } from "../../gateway/api-tokens.js";
import { assertChannelEngineApproved } from "../../gateway/channel-engines.js";
import { assertCanManageChannelConnections } from "../../gateway/channel-connections.ts";
import { normalizeCustomMcpName, normalizeCustomMcpToken, normalizeCustomMcpUrl } from "../../gateway/custom-mcps.js";
import { removeChannelCustomMcp, removeUserCustomMcp, saveChannelCustomMcp, saveUserCustomMcp } from "../../gateway/custom-mcp-store.js";
import { assertValidSwapRuleFields } from "../../gateway/egress/catalog-rules.js";
import { normalizeEmailAccountInput } from "../../gateway/email-accounts.js";
import { removeChannelEmailAccount, removeUserEmailAccount, saveChannelEmailAccount, saveUserEmailAccount } from "../../gateway/email-account-store.js";
import { ensureChannelFolder } from "../../gateway/folders.js";
import { resolveMakeToolboxUpdate } from "../../gateway/make-toolbox.js";
import { canManage } from "../../gateway/modes.js";
import { changePersonalSettings } from "../../gateway/personal-settings.ts";
import { effectiveMeta as effectiveMetaJs } from "../../gateway/run.js";
import { POSTURE_AUTO, POSTURE_LEAN, POSTURE_MODE, POSTURE_NETWORK, POSTURE_SKILL_SWAP } from "../../gateway/settings/posture.ts";
import { nextRuntimeTriple, runtimeSettingsPatch } from "../../gateway/settings/runtime.ts";
import { changeSettings } from "../../gateway/settings/service.ts";
import { getThreadEffort, getThreadEngine, getThreadLicensePool, getThreadModel } from "../../gateway/thread-engine.js";
import { logEvent } from "../../util/logger.js";
import {
  offeredModeFlags, parseCustomMcpPairs, parseSettingsMetadata, readConfigSubmission, readSettingsForm, settingsFieldBlockId,
  CHANNEL_SETTINGS_AUTOMATION_DELETE_ACTION_ID, CHANNEL_SETTINGS_DM_MODE_ACTION_ID, CONNECTION_COMPOSIO_BLOCK_ID,
  CONNECTION_MAKE_KEY_BLOCK_ID, CONNECTION_MAKE_URL_BLOCK_ID, RUNTIME_LICENSE_FIELDS, SETTINGS_DEFAULT_VALUE, SETTINGS_DRAFT_FIELDS,
} from "../channel-settings.js";
import { slackSettingsYouDoor } from "../home-settings-door.ts";
import { namedSelection as namedSelectionJs, nextLicenseSelection as nextLicenseSelectionJs, samePool, selectionLabel as selectionLabelJs } from "../license-controls.js";
import { storeSlackRuntime } from "../runtime-door.ts";
import {
  admittedByCaller, channelSettingsContext, EXPIRED_SETTINGS_VIEW, requireAdmission, settingsRuntimeDoor,
  type Admission, type Loose, type SettingsEntry, type SettingsState, type SlackClient, type SlackHandlerArgs,
} from "./access.ts";
import { hydrateComposioSettings } from "./composio.ts";
import { assertCustomMcpManager, inlineMcpName } from "./custom-mcp.ts";
import { inheritedChannelRuntime, settingsRootView, threadRuntimeEngine } from "./snapshot.ts";
import { applyAutomationAction } from "./vpn-automation.ts";

// The JavaScript helpers below take more than TypeScript infers from their default values
// (`meta = null`, `options = {}`); they are called here as the untyped functions they are.
type Js = (...args: any[]) => any;
const effectiveMeta = effectiveMetaJs as Js;
const patchOrgEnv = patchOrgEnvJs as Js;
const patchUserEnv = patchUserEnvJs as Js;
const patchChannelEnv = patchChannelEnvJs as Js;
const patchSecretEntry = patchSecretEntryJs as Js;
const createApiToken = createApiTokenJs as Js;
const revokeConversationToken = revokeConversationTokenJs as Js;
const namedSelection = namedSelectionJs as Js;
const nextLicenseSelection = nextLicenseSelectionJs as Js;
const selectionLabel = selectionLabelJs as Js;
const assertEngineSelectable = assertEngineSelectableJs as Js;

/** The admitted clicker a form is saved for: the conversation, their roles, and who they are. */
export interface FormContext {
  entry: SettingsEntry;
  meta: Loose;
  clicker: string;
  userIsAdmin?: boolean;
  userIsApproved?: boolean;
  // Re-checks the editor's current authority after a slow part, right before the write.
  authorize?: () => Promise<unknown>;
}
type Refusal = { field: string; error: string };

// ── Settings redesign (2026-10): the snapshot extras each page needs, the inline forms' save and
// remove paths, and the per-row menus. Everything below runs only after channelSettingsContext
// admitted the clicker, who must also own the modal; each mutation then asserts its own scope's
// authority, because the pages mix scopes with different rules on one screen.

// Who may open or save a form, by its key's kind and scope letter (c = this conversation,
// o = organization, p = the viewer's own).
export function assertSettingsFormAllowed(key: unknown, { meta, clicker, userIsAdmin, userIsApproved }: Pick<FormContext, "meta" | "clicker" | "userIsAdmin" | "userIsApproved">) {
  const [kind, scope] = String(key || "").split(":");
  if (!["c", "o", "p"].includes(scope)) throw new Error("This form expired. Open Settings again.");
  if (scope === "o" && !userIsAdmin) throw new Error("Only admins change organization variables.");
  if (scope === "c" && (kind === "cm" || kind === "cm-add")) assertCustomMcpManager(meta, { authorId: clicker, isAdminUser: userIsAdmin, isApprovedUser: userIsApproved });
  // The conversation's shared Composio account and Make toolbox act for every run here, so
  // setting, replacing or removing one is a manager's call (gateway/channel-connections.ts). A
  // person's own account (scope p) stays theirs.
  if (scope === "c" && (kind === "composio" || kind === "make")) assertCanManageChannelConnections(meta, { authorId: clicker, isAdminUser: userIsAdmin, isApprovedUser: userIsApproved });
  // An email account connected here reads and sends mail for every run, so it is a manager's call.
  if (scope === "c" && isEmailForm(kind) && !canManage(meta, { authorId: clicker, isAdminUser: userIsAdmin, isApprovedUser: userIsApproved })) {
    throw new Error("Only this channel's managers or an admin can change its email accounts.");
  }
  if (scope === "o" && !kind.startsWith("var")) throw new Error("This form expired. Open Settings again.");
  return { kind, scope };
}

const isEmailForm = (kind: string) => kind === "em" || kind === "em-add";

// Which form field an email account refusal belongs under (src/gateway/email-accounts.js and the
// store's "IMAP/SMTP login failed" messages). A login failure lands under the password.
const EMAIL_FIELD_ERROR_PATTERNS: [RegExp, string][] = [
  [/IMAP login/i, "imapPassword"], [/SMTP login/i, "smtpPassword"],
  [/IMAP server/i, "imapHost"], [/IMAP port/i, "imapPort"], [/IMAP user/i, "imapUser"], [/IMAP password/i, "imapPassword"],
  [/SMTP server/i, "smtpHost"], [/SMTP port/i, "smtpPort"], [/SMTP user/i, "smtpUser"], [/SMTP password/i, "smtpPassword"],
  [/Email address/i, "address"], [/Display name/i, "displayName"], [/Account name|email accounts here/i, "name"],
];
export function fieldForEmailError(message: unknown, fallback = "name") {
  const text = String(message || "");
  for (const [pattern, field] of EMAIL_FIELD_ERROR_PATTERNS) if (pattern.test(text)) return field;
  return fallback;
}

// The flat input the email account store takes, from a form's values and the key's name on an update.
function emailAccountFormInput(name: unknown, values: Loose = {}): Loose {
  return {
    name, address: values.address, displayName: values.displayName,
    imapHost: values.imapHost, imapPort: values.imapPort, imapUser: values.imapUser, imapPassword: values.imapPassword,
    smtpHost: values.smtpHost, smtpPort: values.smtpPort, smtpUser: values.smtpUser, smtpPassword: values.smtpPassword,
  };
}

const SECRET_SCOPE_BY_LETTER: Readonly<Record<string, string>> = Object.freeze({ c: "channel", o: "organization", p: "personal" });

// One variable write in the scope that owns it; the audit row carries the name only.
async function writeVariable(letter: string, { slug, clicker }: { slug: string; clicker: string }, { set = null, remove = "" }: { set?: Loose | null; remove?: string }) {
  const scope = SECRET_SCOPE_BY_LETTER[letter];
  if (scope === "organization") {
    patchOrgEnv({ ...(set ? { set } : { remove }), actor: clicker });
    await logEvent(set ? "org_env_set" : "org_env_removed", { name: set?.name || remove, actor: clicker });
  } else if (scope === "personal") {
    await patchUserEnv(clicker, { ...(set ? { set } : { remove }) });
    await logEvent(set ? "user_env_set" : "user_env_removed", { user: clicker, name: set?.name || remove, actor: clicker });
  } else {
    await patchChannelMeta(slug, (existing: Loose | null) => ({ env: patchChannelEnv(existing?.env, { ...(set ? { set } : { remove }), actor: clicker }) }));
    await logEvent(set ? "channel_env_set" : "channel_env_removed", { slug, name: set?.name || remove, actor: clicker });
  }
}

async function variableRow(letter: string, { slug, clicker }: { slug: string; clicker: string }, name: string) {
  const scope = SECRET_SCOPE_BY_LETTER[letter];
  const list: Loose[] = scope === "organization" ? listOrgEnv() : scope === "personal" ? await listUserEnv(clicker) : listChannelEnv(await getChannelMeta(slug));
  return list.find((entry) => entry.name === name) || null;
}

const FIELD_ERROR_PATTERNS: [RegExp, string][] = [[/^Token|Bearer token|token is required|Key|key/i, "token"], [/^URL|url/i, "url"], [/^Name|name/i, "name"]];
function fieldForError(message: string, fields: string[], fallback: string) {
  for (const [pattern, field] of FIELD_ERROR_PATTERNS) if (fields.includes(field) && pattern.test(message)) return field;
  return fallback;
}

// The checks a form can fail without asking anyone: field syntax only. Run before Slack is
// answered, so these refusals still land under their field with Slack's own error styling.
export function localSettingsFormProblem(key: unknown, values: Loose = {}): Refusal | null {
  const [kind, , ...rest] = String(key || "").split(":");
  const refuse = (field: string, error: unknown) => ({ field, error: String(error).slice(0, 150) });
  if (values.token && values.token.length < 6) return refuse("token", "That doesn't look like a valid token.");
  if (isEmailForm(kind)) {
    // Syntax only. On an update a blank password keeps the stored one, which this check cannot
    // see, so a stand-in fills it; the store merges the real one before the connection test.
    const input = emailAccountFormInput(kind === "em" ? rest.join(":") : values.name, values);
    if (kind === "em" && !input.imapPassword) input.imapPassword = "stand-in";
    try { normalizeEmailAccountInput(input); } catch (error) { return refuse(fieldForEmailError((error as Error).message, kind === "em" ? "imapHost" : "name"), (error as Error).message); }
    return null;
  }
  try {
    if (kind === "var-add") {
      try { assertValidEnvName(values.name); } catch (error) { return refuse("name", (error as Error).message); }
      try { assertValidEnvValue(values.value); } catch (error) { return refuse("value", (error as Error).message); }
      if (values.hosts) assertValidSwapRuleFields({ hosts: values.hosts });
    }
    if (kind === "var-val") assertValidEnvValue(values.value);
    if (kind === "var-hosts" && values.hosts) assertValidSwapRuleFields({ hosts: values.hosts });
    if (kind === "cm-add") {
      try { normalizeCustomMcpName(values.name); } catch (error) { return refuse("name", (error as Error).message); }
    }
    if ((kind === "cm-add" || kind === "cm") && values.url) {
      try { normalizeCustomMcpUrl(values.url); } catch (error) { return refuse("url", (error as Error).message); }
    }
    if (kind === "cm-add" && values.token) normalizeCustomMcpToken(values.token);
  } catch (error) {
    return refuse(kind === "var-val" ? "value" : kind.startsWith("var") ? "hosts" : "token", (error as Error).message);
  }
  return null;
}

/**
 * The Agent page's Save: the work folder, additional folders, Drive folder and agent profile inputs
 * whose value differs from what they showed (channel-settings.js readConfigSubmission), written
 * in ONE change of the settings layer through the page's door — the layer checks who may make
 * each, reads each value (a path is resolved on disk only for whoever may change it) and writes
 * them together or not at all. Slack needs the answer within three seconds and a refusal has to
 * be that answer to land under its field, so the change is made before Slack is answered, under a
 * budget below that window that can never save late: the clicker's membership is listed once
 * first; right before the layer writes, their standing in the conversation (roles and record) is
 * read again without a second listing, and a save still short of that point when the budget runs
 * out is refused there — Slack is told nothing was saved, under the first changed field. A
 * refusal is shown under the input it is about (else the first changed one), in the layer's
 * words, and nothing is saved; a save closes the modal. The VPN is never part of it: its row
 * switches on its own.
 */
export const SETTINGS_CONFIG_SAVE_BUDGET_MS = 2_500;
const SETTINGS_CONFIG_SAVE_TIMED_OUT = "That took too long; nothing was saved. Try again.";
type ConfigChange = { key: string; value: unknown; blockId: string };
export async function saveSettingsConfig({ ack, client, state, clicker, changes }: {
  ack: SlackHandlerArgs["ack"]; client: SlackClient; state: SettingsState; clicker: string; changes: ConfigChange[];
}, { context = channelSettingsContext, change = changeSettings, timeoutMs = SETTINGS_CONFIG_SAVE_BUDGET_MS }: {
  context?: typeof channelSettingsContext; change?: typeof changeSettings; timeoutMs?: number;
} = {}) {
  if (!changes.length) {
    await ack();
    return;
  }
  const refuse = (blockId: string, message: unknown) => ack({ response_action: "errors", errors: { [blockId]: String(message || "Couldn't save.").slice(0, 150) } });
  const request = { channelId: state.channelId, userId: clicker, expectedSlug: state.slug };
  // `expired` refuses every admission from the moment the budget runs out; `committing` is set once
  // the last admission (the one right before the write) has passed, after which the write is local
  // and the outcome is awaited rather than reported as not saved.
  let expired = false;
  let committing = false;
  let admissions = 0;
  const timedOut = () => new Error(SETTINGS_CONFIG_SAVE_TIMED_OUT);
  // The layer asks when it starts on the change (the membership check just made answers it) and
  // again right before it stores (roles and record read again, no second member listing).
  const admission = async () => {
    if (expired) throw timedOut();
    if (admissions++ === 0) return;
    await context(client, { ...request, verifyMembership: false });
    if (expired) throw timedOut();
    committing = true;
  };
  type Outcome = { result?: Awaited<ReturnType<typeof changeSettings>>; error?: Loose };
  const work: Promise<Outcome> = (async () => {
    const { entry } = await context(client, { ...request, verifyMembership: true });
    if (expired) throw timedOut();
    return change({ target: { channelId: state.channelId, slug: entry.slug }, scope: "channel",
      changes: changes.map(({ key, value }) => ({ key, value })) }, settingsRuntimeDoor(clicker, admission));
  })().then((result) => ({ result }), (error) => ({ error }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<Outcome>((resolve) => {
    timer = setTimeout(() => { if (!committing) { expired = true; resolve({ error: timedOut() }); } }, timeoutMs);
  });
  const outcome = await Promise.race([work, deadline]);
  clearTimeout(timer);
  if (outcome.error) {
    await refuse(changes[0].blockId, outcome.error?.message);
    return;
  }
  const result = outcome.result as Loose;
  if (!result.ok) {
    await refuse((changes.find((item) => item.key === result.refusal.key) || changes[0]).blockId, result.refusal.text);
    return;
  }
  await ack();
}

export const SETTINGS_FORM_TIMEOUT_MS = 15_000;
// An email save logs in to the IMAP and SMTP servers first, which can take tens of seconds.
export const EMAIL_SETTINGS_FORM_TIMEOUT_MS = 45_000;

// The root view's submission: save the open inline form and return to the page. Slack expects an
// answer within three seconds, and a save can need a Slack membership lookup and a DNS check, so:
// field syntax and the editor's local authority are checked first (refusals land under their
// field); then Slack is answered with the page saying "Saving…"; then membership, the write and
// its DNS check run under a 15-second budget that can never save late, with the editor's current
// authority re-checked after the slow parts and right before the write. The outcome repaints the
// same view — a remote refusal reopens the form with the error under its field and the token box
// cleared. A submission with no form open saves the Agent page's configuration inputs
// (saveSettingsConfig) and closes the modal; with none changed it just closes it.
export async function handleSettingsFormSubmission({ ack, body, view, client }: SlackHandlerArgs, {
  context = channelSettingsContext, rootView = settingsRootView, save = saveSettingsForm, timeoutMs, change = changeSettings,
}: {
  context?: typeof channelSettingsContext; rootView?: typeof settingsRootView;
  save?: (key: string, values: Loose, ctx: FormContext) => Promise<Loose>; timeoutMs?: number; change?: typeof changeSettings;
} = {}) {
  const clicker = body?.user?.id;
  const firstField = (view?.blocks || []).find((block: Loose) => block.type === "input")?.block_id;
  const refuseOnForm = (message: unknown) => ack(firstField ? { response_action: "errors", errors: { [firstField]: String(message).slice(0, 150) } } : undefined).catch(() => {});
  let state: SettingsState;
  try {
    state = parseSettingsMetadata(view?.private_metadata);
    if (!clicker || state.ownerId !== clicker) throw new Error("This settings view isn't yours. Open your own from a recent reply.");
  } catch (error) {
    await refuseOnForm((error as Error).message);
    return;
  }
  if (!state.form) {
    await saveSettingsConfig({ ack, client, state, clicker, changes: readConfigSubmission(view) }, { context, change });
    return;
  }
  const values: Loose = readSettingsForm(view, state.form, state.formSecretId);
  const request = { channelId: state.channelId, userId: clicker, expectedSlug: state.slug };
  let local: Awaited<ReturnType<typeof channelSettingsContext>>;
  try {
    local = await context(client, { ...request, verifyMembership: false });
    assertSettingsFormAllowed(state.form, { ...local, clicker });
    const problem = localSettingsFormProblem(state.form, values);
    if (problem) {
      // Slack is answered first, with nothing awaited: building the page (the You page above all)
      // takes store reads and a Slack lookup that can outlast Slack's three-second window, and a
      // late answer is a "trouble connecting" error with no field message and the secret kept.
      await ack({ response_action: "errors", errors: { [settingsFieldBlockId(state.form, problem.field, state.formSecretId)]: problem.error } });
      // A custom MCP form carries write-only inputs (token, headers, query parameters) that a
      // refusal must clear: repaint the same form with them rotated, the error under its field
      // and the non-secret fields refilled.
      if (values.headers !== undefined || values.queryParams !== undefined) {
        const draft = Object.fromEntries(Object.entries(values).filter(([field]) => SETTINGS_DRAFT_FIELDS.includes(field)));
        try {
          await client.views.update({ view_id: (view as Loose).id, view: await rootView(local.entry, local.meta, { ...state, formSecretId: randomUUID(), formError: problem, formDraft: draft }, local.userIsAdmin, {}) });
        } catch { /* the field error is already shown; the next submission re-validates */ }
      }
      return;
    }
  } catch (error) {
    await refuseOnForm((error as Error).message || "Couldn't save.");
    return;
  }
  await ack({ response_action: "update", view: await rootView(local.entry, local.meta, { ...state, form: "", confirm: "" }, local.userIsAdmin, { notice: "⏳ Saving…", quick: true }) });

  // Only the non-secret fields survive into a reopened form; a token or password is always typed again.
  const draft = Object.fromEntries(Object.entries(values).filter(([field]) => SETTINGS_DRAFT_FIELDS.includes(field)));
  const emailForm = isEmailForm(String(state.form).split(":")[0]);
  const budgetMs = timeoutMs ?? (emailForm ? EMAIL_SETTINGS_FORM_TIMEOUT_MS : SETTINGS_FORM_TIMEOUT_MS);
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = () => new Error(`The ${emailForm ? "mailbox login" : "access or address check"} timed out. Nothing was saved; try again.`);
  const authorize = async () => {
    if (expired) throw timedOut();
    await context(client, { ...request, verifyMembership: true });
    if (expired) throw timedOut();
    const fresh = await context(client, { ...request, verifyMembership: false });
    assertSettingsFormAllowed(state.form, { ...fresh, clicker });
    if (expired) throw timedOut();
    return fresh;
  };
  let fresh = local;
  let saved = false;
  try {
    const work = (async () => {
      fresh = await authorize();
      return save(state.form, values, { ...fresh, clicker, authorize });
    })();
    const result = await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => { expired = true; reject(timedOut()); }, budgetMs); })]);
    clearTimeout(timer);
    const meta = (await getChannelMeta(fresh.entry.slug)) || fresh.meta;
    if (result.error) {
      await client.views.update({ view_id: (view as Loose).id, view: await rootView(fresh.entry, meta, { ...state, formSecretId: randomUUID(), formError: result, formDraft: draft }, fresh.userIsAdmin, {}) });
      return;
    }
    saved = true;
    const nextState = { ...state, form: "", confirm: "", composioPage: 0 };
    const updated = await client.views.update({ view_id: (view as Loose).id, view: await rootView(fresh.entry, meta, nextState, fresh.userIsAdmin, { notice: result.notice }) });
    await hydrateComposioSettings(client, updated?.view, nextState);
  } catch (error) {
    clearTimeout(timer);
    const meta = (await getChannelMeta(local.entry.slug).catch(() => null)) || local.meta;
    const notice = saved
      ? "✅ Saved, but Settings couldn't refresh. Reopen it to check."
      : `⚠️ ${String((error as Error).message || "Couldn't save.").slice(0, 200)} Nothing was saved.`;
    await client.views.update({ view_id: (view as Loose).id, view: await rootView(local.entry, meta, { ...state, form: "", confirm: "" }, local.userIsAdmin, { notice }) }).catch(() => {});
  }
}

// Settings → API tokens. The modal's context already admitted the clicker as authorized in this
// conversation (channelSettingsContext → isAuthorized) and as the modal's owner; a token is then
// theirs, bound to this conversation. The value appears only in the returned notice, painted once
// into the clicker's own modal; it is never logged, stored or rebuilt into a later view.
async function createSettingsApiToken(values: Loose, { entry, meta, clicker }: FormContext) {
  let minted;
  try {
    minted = createApiToken({ name: values.name, channelId: meta.channelId || entry.channelId, slug: entry.slug, createdBy: clicker });
  } catch (error) {
    if (error instanceof ApiTokenError) return { field: "name", error: error.message.slice(0, 150) };
    throw error;
  }
  await logEvent("api_token_created", { channel: minted.record.channelId, slug: entry.slug, id: minted.record.id, name: minted.record.name, author: clicker, via: "slack-settings" });
  return { notice: `✅ Token ${inlineMcpName(minted.record.name)} created. *Copy it now* — it is shown only this once and the gateway keeps no copy:\n\`${minted.token}\`\n`
    + "```" + curlExample(getPublicUrl(), minted.token) + "```" };
}

export async function revokeSettingsApiToken(id: string, { entry, meta, clicker, userIsAdmin, userIsApproved }: FormContext) {
  const manager = canManage(meta, { authorId: clicker, isAdminUser: userIsAdmin, isApprovedUser: userIsApproved });
  const token = revokeConversationToken({ id, channelId: meta.channelId || entry.channelId, userId: clicker, manager });
  await logEvent("api_token_revoked", { channel: token.channelId, slug: entry.slug, id: token.id, name: token.name, owner: token.createdBy, author: clicker, via: "slack-settings" });
  return `🗑️ Revoked ${inlineMcpName(token.name)}. The next request with it is refused.`;
}

// Save the inline form `key`. → { notice } on success, { field, error } on a refusal.
export async function saveSettingsForm(key: string, values: Loose, ctx: FormContext): Promise<Loose> {
  const { entry, meta, clicker } = ctx;
  const { kind, scope } = assertSettingsFormAllowed(key, ctx);
  const name = String(key).split(":").slice(2).join(":");
  const refuse = (field: string, error: unknown) => ({ field, error: String(error).slice(0, 150) });
  const token = values.token || "";
  if (token && token.length < 6) return refuse("token", "That doesn't look like a valid token.");
  if (kind === "composio") {
    if (scope === "c") {
      const form = { composioToken: token, composioTokenLabel: values.label ?? undefined };
      if (!token && !meta.composioToken) return refuse("token", "Enter the token.");
      const resolved = connectionSettingsPatch(meta, form);
      if (Object.keys(resolved.errors).length) return refuse("token", Object.values(resolved.errors)[0]);
      await patchAuditedChannelSettings(entry, clicker, resolved.patch);
      await logEvent("channel_connections_updated", { channel: meta.channelId, slug: entry.slug, connections: resolved.changed, author: clicker });
      return { notice: `✅ Saved the channel's Composio account.` };
    }
    const user: Loose = (await getUser(clicker)) || {};
    if (!token && !user.composioToken) return refuse("token", "Enter the token.");
    // The settings layer's one writer (src/gateway/settings/personal.ts); this window is private.
    const result = await changePersonalSettings(slackSettingsYouDoor(clicker, ctx), { "personal.composioToken": token || undefined, "personal.composioLabel": values.label ?? undefined });
    if (!result.ok) return refuse(result.refusal.key === "personal.composioLabel" ? "label" : "token", result.refusal.text);
    return { notice: `✅ Saved your Composio account.` };
  }
  if (kind === "make") {
    if (!values.url) return refuse("url", "Enter the Make MCP server URL.");
    if (!token && !meta.makeToolboxKey) return refuse("token", "Enter the key.");
    const resolved = connectionSettingsPatch(meta, { makeToolboxUrl: values.url, makeToolboxKey: token });
    if (Object.keys(resolved.errors).length) {
      const [block, error] = Object.entries(resolved.errors)[0];
      return refuse(block === CONNECTION_MAKE_URL_BLOCK_ID ? "url" : "token", error);
    }
    await patchAuditedChannelSettings(entry, clicker, resolved.patch);
    await logEvent("channel_connections_updated", { channel: meta.channelId, slug: entry.slug, connections: resolved.changed, author: clicker });
    return { notice: "✅ Saved the Make toolbox." };
  }
  if (kind === "cm-add" || kind === "cm") {
    let input: Loose;
    try {
      input = { name: kind === "cm" ? name : values.name, url: values.url, token, ...(values.authType !== undefined ? { authType: values.authType } : {}) };
      for (const field of ["headers", "queryParams"]) {
        const pairs = parseCustomMcpPairs(values[field], field === "headers" ? "Headers" : "Query parameters");
        if (pairs !== undefined) input[field] = pairs;
      }
    } catch (error) { return refuse(/^Headers/.test((error as Error).message) ? "headers" : "queryParams", (error as Error).message); }
    try {
      // `authorize` re-checks the editor's current authority after the DNS check, right before the write.
      const options = { actor: scope === "c" ? `<@${clicker}>` : clicker, ...(ctx.authorize ? { authorize: ctx.authorize } : {}) };
      const servers: Loose[] = scope === "c"
        ? await saveChannelCustomMcp(entry.slug, input, options)
        : await saveUserCustomMcp(clicker, input, options);
      const saved = servers.find((item) => item.name === String(input.name).trim().toLowerCase());
      return { notice: `✅ Saved ${inlineMcpName(saved?.serverName || input.name)}. Its tools reach the next run.` };
    } catch (error) {
      const message = (error as Error).message;
      return refuse(/^Headers?|^Header/i.test(message) ? "headers" : /^Query/i.test(message) ? "queryParams" : /^Authentication/.test(message) ? "authType" : fieldForError(message, kind === "cm" ? ["url", "token"] : ["name", "url", "token"], kind === "cm" ? "url" : "name"), message);
    }
  }
  if (isEmailForm(kind)) {
    const input = emailAccountFormInput(kind === "em" ? name : values.name, values);
    try {
      // The store logs in to both servers first; `authorize` re-checks the editor's authority after
      // that slow part, right before the write.
      const options = { actor: scope === "c" ? `<@${clicker}>` : clicker, ...(ctx.authorize ? { authorize: ctx.authorize } : {}) };
      const accounts: Loose[] = scope === "c"
        ? await saveChannelEmailAccount(entry.slug, input, options)
        : await saveUserEmailAccount(clicker, input, options);
      const saved = accounts.find((item) => item.name === String(input.name || "").trim().toLowerCase());
      return { notice: `✅ Email account ${inlineMcpName(saved?.name || input.name)} ${kind === "em" ? "updated" : "connected"} (IMAP and SMTP logins verified).` };
    } catch (error) {
      return refuse(fieldForEmailError((error as Error).message, kind === "em" ? "imapHost" : "name"), (error as Error).message);
    }
  }
  if (kind === "tok-add") return createSettingsApiToken(values, ctx);
  if (kind === "var-add") {
    let varName;
    try { varName = assertValidEnvName(values.name); } catch (error) { return refuse("name", (error as Error).message); }
    try { assertValidEnvValue(values.value); } catch (error) { return refuse("value", (error as Error).message); }
    let hosts: string[] | undefined;
    try { if (values.hosts) hosts = assertValidSwapRuleFields({ hosts: values.hosts }).hosts; } catch (error) { return refuse("hosts", (error as Error).message); }
    if (await variableRow(scope, { slug: entry.slug, clicker }, varName)) return refuse("name", `${varName} already exists — use its ⋯ menu → Replace value.`);
    const exposure = hosts?.length || values.secret !== false ? "hidden" : "readable";
    try {
      await writeVariable(scope, { slug: entry.slug, clicker }, { set: { name: varName, value: values.value, exposure, ...(hosts?.length ? { hosts } : {}) } });
    } catch (error) { return refuse("name", (error as Error).message); }
    return { notice: `✅ Added *${varName}*.` };
  }
  if (kind === "var-val") {
    try { assertValidEnvValue(values.value); } catch (error) { return refuse("value", (error as Error).message); }
    if (!(await variableRow(scope, { slug: entry.slug, clicker }, name))) return refuse("value", `${name} no longer exists.`);
    // No hosts and no exposure: a replaced value keeps its type and allowed servers.
    await writeVariable(scope, { slug: entry.slug, clicker }, { set: { name, value: values.value } });
    return { notice: `✅ Replaced *${name}*. Same type and allowed servers; the old value stops working now.` };
  }
  if (kind === "var-hosts") {
    let row: Loose | null;
    try {
      row = await patchSecretEntry({ scope: SECRET_SCOPE_BY_LETTER[scope], slug: entry.slug, userId: clicker, name, hosts: values.hosts || "" });
    } catch (error) { return refuse("hosts", (error as Error).message); }
    await logEvent("secret_hosts_changed", { scope: SECRET_SCOPE_BY_LETTER[scope], slug: entry.slug, name, actor: clicker, count: row?.hosts?.length || 0 });
    return { notice: values.hosts ? `🔒 *${name}* is sent only to ${(row?.hosts || []).join(", ")}.` : `🔒 *${name}* has no allowed servers of its own any more${row?.protected && !row?.approval ? ` — its built-in servers apply: ${(row.hosts || []).join(", ")}` : row?.protected ? "; an admin approves each new server" : ""}.` };
  }
  throw new Error("This form expired. Open Settings again.");
}

// The Remove button inside a connection's form.
export async function removeSettingsForm(key: string, ctx: FormContext) {
  const { entry, meta, clicker } = ctx;
  const { kind, scope } = assertSettingsFormAllowed(key, ctx);
  const name = String(key).split(":").slice(2).join(":");
  if (scope === "c" && ["composio", "make"].includes(kind)) {
    const patch = kind === "composio" ? { composioToken: "" } : { makeToolboxUrl: "", makeToolboxKey: "" };
    await patchAuditedChannelSettings(entry, clicker, patch);
    const connection = ({ composio: "Composio token", make: "Make MCP connection" } as Record<string, string>)[kind];
    await logEvent("channel_connection_removed", { channel: meta.channelId, slug: entry.slug, connection, author: clicker });
    return `🗑️ Removed the channel's ${connection}.`;
  }
  if (scope === "p" && kind === "composio") {
    // The settings layer's one writer: the label goes with the key and the live relays are dropped.
    const result = await changePersonalSettings(slackSettingsYouDoor(clicker, ctx), { "personal.composioToken": "" });
    if (!result.ok) throw new Error(result.refusal.text);
    return `🗑️ Removed your Composio account.`;
  }
  if (kind === "cm") {
    if (scope === "c") await removeChannelCustomMcp(entry.slug, name, { actor: `<@${clicker}>` });
    else await removeUserCustomMcp(clicker, name, { actor: clicker });
    return `🗑️ Removed ${inlineMcpName(`${scope === "c" ? "custom" : "my"}-${name}`)}. Runs stop receiving it, including any in progress.`;
  }
  if (kind === "em") {
    if (scope === "c") await removeChannelEmailAccount(entry.slug, name, { actor: `<@${clicker}>` });
    else await removeUserEmailAccount(clicker, name, { actor: clicker });
    return `🗑️ Removed email account ${inlineMcpName(name)}. Runs stop reading and sending mail with it, including any in progress.`;
  }
  throw new Error("This form expired. Open Settings again.");
}

// A variable's ⋯ menu choice. Replace value / Allowed servers open their form; Make secret applies
// at once; Make readable and Remove ask in place first. → { form } | { confirm } | { notice }.
export async function applyVariableMenu(choice: Loose = {}, ctx: FormContext) {
  const letter = String(choice.s || "");
  const name = String(choice.n || "");
  assertSettingsFormAllowed(`var:${letter}`, ctx);
  if (!(await variableRow(letter, { slug: ctx.entry.slug, clicker: ctx.clicker }, name))) throw new Error(`${name || "That variable"} no longer exists. Reopen Settings.`);
  if (choice.a === "value") return { form: `var-val:${letter}:${name}` };
  if (choice.a === "hosts") return { form: `var-hosts:${letter}:${name}` };
  if (choice.a === "readable") return { confirm: `var-read:${letter}:${name}` };
  if (choice.a === "remove") return { confirm: `var-rm:${letter}:${name}` };
  if (choice.a === "secret") {
    const row: Loose | null = await patchSecretEntry({ scope: SECRET_SCOPE_BY_LETTER[letter], slug: ctx.entry.slug, userId: ctx.clicker, name, exposure: "hidden" });
    await logEvent("secret_mode_set", { scope: SECRET_SCOPE_BY_LETTER[letter], slug: ctx.entry.slug, name, exposure: "hidden", actor: ctx.clicker });
    return { notice: row?.protected ? `🔒 *${name}* is secret again.` : `*${name}* stays readable: it ${row?.exposureReason?.replace(/^auto: it |^kept readable although hidden was chosen: it /, "") || "is used outside HTTPS"}. Add allowed servers to hide it.` };
  }
  throw new Error("Unknown variable action.");
}

// An in-place confirmation's Confirm button.
export async function applySettingsConfirm(key: unknown, ctx: FormContext) {
  const [kind, letter, ...rest] = String(key || "").split(":");
  if (kind === "sched-rm") {
    return applyAutomationAction({ channelId: ctx.meta.channelId, slug: ctx.entry.slug, actorId: ctx.clicker, actionId: CHANNEL_SETTINGS_AUTOMATION_DELETE_ACTION_ID, command: { id: [letter, ...rest].join(":") } });
  }
  const name = rest.join(":");
  assertSettingsFormAllowed(`var:${letter}`, ctx);
  if (kind === "var-rm") {
    await writeVariable(letter, { slug: ctx.entry.slug, clicker: ctx.clicker }, { remove: name });
    return `🗑️ Removed *${name}*. Runs stop receiving it.`;
  }
  if (kind === "var-read") {
    await patchSecretEntry({ scope: SECRET_SCOPE_BY_LETTER[letter], slug: ctx.entry.slug, userId: ctx.clicker, name, exposure: "readable" });
    await logEvent("secret_mode_set", { scope: SECRET_SCOPE_BY_LETTER[letter], slug: ctx.entry.slug, name, exposure: "readable", actor: ctx.clicker });
    return `👁 *${name}* is readable: programs here see the real value.`;
  }
  throw new Error("This confirmation expired. Open Settings again.");
}

// A thread-scope pick must never silently widen to the channel because the thread id was lost.
function requireThread(state: SettingsState) {
  const threadTs = String(state?.threadTs || "");
  if (!threadTs) throw new Error("Open Settings from a reply inside the thread you want to pin.");
  return threadTs;
}

// Thread pins live in the thread-override store, never in the channel record, so they are not a
// channel policy change and are not audited as one (the /model wizard draws the same line). The
// pin is all that is written: gateway/run.js notices the harness moved, starts a fresh session on
// it and replays the thread, exactly as it does for an in-thread `claude` / `codex` directive.
// A dispatched Harness / License / "also use" control → the selection (`engine` + `licensePool`)
// to store, or null for a model or effort control. `current` is the selection stored at that scope.
function runtimeSelectionPick({ field, value, also, current, meta }: { field: string; value: unknown; also: unknown; current: Loose; meta: Loose }): Loose | null {
  const effective = effectiveMeta(meta);
  if (field === "engine") return !value || value === SETTINGS_DEFAULT_VALUE ? { engine: "", licensePool: "" } : namedSelection(value, effective);
  if (RUNTIME_LICENSE_FIELDS.includes(field)) return nextLicenseSelection({ field, value, also, current, meta: effective });
  return null;
}

/** One runtime control of the Settings page, at either scope, after the clicker was admitted. */
interface RuntimeSelection {
  entry: SettingsEntry;
  meta: Loose;
  state: SettingsState;
  actorId: string;
  field: string;
  value: unknown;
  also?: unknown[];
  admission?: Admission;
}

export async function applyThreadRuntimeSelection({ entry, meta, state, actorId, field, value, also = [], admission }: RuntimeSelection) {
  const threadKey = requireThread(state);
  // A cleared thread field falls back to what this thread would run with no pin at all — the same
  // engine whose catalogs the dropdown just offered, not the channel's when a live session differs.
  const inheritedEngine = await threadRuntimeEngine(entry.slug, threadKey, meta);
  const current = {
    engine: await getThreadEngine(entry.slug, threadKey),
    model: await getThreadModel(entry.slug, threadKey),
    effort: await getThreadEffort(entry.slug, threadKey),
  };
  const currentPool = await getThreadLicensePool(entry.slug, threadKey);
  // A harness or license pick is an engine change for the model and effort beside it.
  const picked = runtimeSelectionPick({ field, value, also, current: { engine: current.engine, licensePool: currentPool }, meta });
  const next = picked ? nextRuntimeTriple(current, "engine", picked.engine, inheritedEngine) : nextRuntimeTriple(current, field, value as string, inheritedEngine);
  // A model or effort edit keeps the thread's existing license, even while it is switched off.
  const { patch, actualEngine } = runtimeSettingsPatch(next, { gatewayEngine: inheritedEngine, retainedEngine: picked ? "" : current.engine });
  assertChannelEngineApproved(meta, actualEngine);
  if (picked && patch.engine) await assertEngineSelectable(patch.engine, { meta });
  // The pool is stored beside the pin and rewritten with it; a model or effort pick leaves both.
  const licensePool = picked ? picked.licensePool : currentPool;
  const moved = patch.engine !== current.engine || !samePool(licensePool, currentPool);
  await storeSlackRuntime(settingsRuntimeDoor(actorId, admission || admittedByCaller), { scope: "thread", channelId: state.channelId, slug: entry.slug, threadKey, meta }, {
    ...(moved ? { selection: { engine: patch.engine, licensePool } } : {}), model: patch.model, effort: patch.effort,
  });
  // The settings layer wrote the audit row (`thread_setting_changed`), as for every door.
  return runtimeNotice("thread", { ...patch, licensePool }, actualEngine, meta);
}

function runtimeNotice(scope: string, { engine, model, effort, licensePool = "" }: { engine?: string; model?: string; effort?: string; licensePool?: unknown }, resolvedEngine: string, meta: Loose = {}) {
  const where = scope === "thread" ? "This thread" : "Channel default";
  const engineText = engine
    ? selectionLabel({ engine, pool: licensePool, meta: effectiveMeta(meta) })
    : `${harnessLabel(harnessOf(resolvedEngine)) || engineLabel(resolvedEngine)} (inherited)`;
  return `✅ ${where}: *${engineText}* · \`${model || "inherited model"}\` · \`${effort || "inherited effort"}\`.`;
}

// One channel-default runtime control of the Settings page, after channelSettingsContext admitted
// the clicker. Returns the stored record and the page notice.
export async function applyChannelRuntimeSelection({ entry, meta, state, actorId, field, value, also = [], admission }: RuntimeSelection) {
  const door = settingsRuntimeDoor(actorId, requireAdmission(admission, "A conversation's runtime default"));
  // The channel's OWN stored triple, so a pick never materializes an inherited value into
  // the record — but validated against the engine an unset field really falls back to.
  const inheritedEngine = inheritedChannelRuntime(meta).engine;
  const stored = { engine: meta.engine, model: meta.model, effort: meta.effort };
  const effective = effectiveMeta(meta);
  // A harness or license pick is an engine change for the model and effort beside it.
  const picked = runtimeSelectionPick({ field, value, also, current: { engine: effective.engine || "", licensePool: effective.licensePool || "" }, meta });
  const next = picked ? nextRuntimeTriple(stored, "engine", picked.engine, inheritedEngine) : nextRuntimeTriple(stored, field, value as string, inheritedEngine);
  const { patch, actualEngine } = runtimeSettingsPatch(next, { gatewayEngine: inheritedEngine });
  assertChannelEngineApproved(meta, actualEngine);
  if (picked && patch.engine) await assertEngineSelectable(patch.engine, { meta });
  // The store keeps a pool beside whatever engine is saved, so a pick that names the
  // license always writes the pool that belongs to it — "" when there is none.
  try {
    await storeSlackRuntime(door, { scope: "channel", channelId: state.channelId, slug: entry.slug, meta }, {
      ...(picked ? { selection: { engine: patch.engine, licensePool: picked.licensePool } } : {}), model: patch.model, effort: patch.effort,
    });
  } catch (error) {
    // The conversation's record is gone: the page it was opened on no longer exists.
    if ((error as Loose)?.refusal?.code === "not-applicable") throw new Error(EXPIRED_SETTINGS_VIEW);
    throw error;
  }
  const saved = await getChannelMeta(entry.slug);
  if (!saved) throw new Error(EXPIRED_SETTINGS_VIEW);
  await ensureChannelFolder(entry.slug, effectiveMeta(saved));
  // The store wrote the audit row of the record (`channel_meta_changed`), as for every door.
  return { meta: saved, notice: runtimeNotice("channel", { ...patch, licensePool: picked ? picked.licensePool : effective.licensePool || "" }, actualEngine, saved) };
}

// "Clear this thread's pins" on the Settings page: the thread follows the channel default again.
export async function clearThreadRuntimeSelection({ entry, meta = {}, state, actorId, admission }: Pick<RuntimeSelection, "entry" | "state" | "actorId" | "admission"> & { meta?: Loose }) {
  const door = settingsRuntimeDoor(actorId, requireAdmission(admission, "A thread's runtime reset"));
  await storeSlackRuntime(door, { scope: "thread", channelId: state.channelId, slug: entry.slug, threadKey: requireThread(state), meta }, {
    selection: { engine: "", licensePool: "" }, model: "", effort: "",
  });
}

export function connectionSettingsPatch(current: Loose = {}, form: Loose = {}): { errors: Record<string, string>; patch: Loose | null; changed: string[] } {
  const errors: Record<string, string> = {};
  if (form.composioToken && form.composioToken.length < 6) errors[CONNECTION_COMPOSIO_BLOCK_ID] = "That doesn't look like a valid Composio token.";
  if (form.makeToolboxKey && form.makeToolboxKey.length < 6) errors[CONNECTION_MAKE_KEY_BLOCK_ID] = "That doesn't look like a valid Make MCP token.";
  if (Object.keys(errors).length) return { errors, patch: null, changed: [] };
  let make;
  try {
    make = resolveMakeToolboxUpdate(current, {
      makeToolboxUrl: form.makeToolboxUrl,
      makeToolboxKey: form.makeToolboxKey,
    });
  } catch (error) {
    return { errors: { [CONNECTION_MAKE_URL_BLOCK_ID]: String((error as Error).message).slice(0, 150) }, patch: null, changed: [] };
  }
  const patch: Loose = { ...make };
  if (form.composioToken) patch.composioToken = form.composioToken;
  if (typeof form.composioTokenLabel === "string") patch.composioTokenLabel = form.composioTokenLabel.trim();
  const changed = [
    form.composioToken ? "Composio" : "",
    typeof patch.composioTokenLabel === "string" && patch.composioTokenLabel !== String(current.composioTokenLabel || "") ? "Composio label" : "",
    form.makeToolboxKey || form.makeToolboxUrl !== String(current.makeToolboxUrl || "") ? "Make MCP" : "",
  ].filter(Boolean);
  return { errors: {}, patch, changed };
}

// The audited write is the shared one (config/channel-settings-service.ts); this door adds its own
// expired-view message and the folder re-provisioning.
export async function patchAuditedChannelSettings(entry: SettingsEntry, actor: string, patch: unknown) {
  return (await commitAuditedChannelSettings(entry, actor, patch)).settings;
}

// The same write for a caller that also reports what a narrowing took off the named members.
async function commitAuditedChannelSettings(entry: SettingsEntry, actor: string, patch: unknown) {
  const committed = await commitChannelSettingsChange({ channelId: entry.channelId, slug: entry.slug, actor, source: "slack-settings", patch } as Parameters<typeof commitChannelSettingsChange>[0]);
  if (!committed) throw new Error(EXPIRED_SETTINGS_VIEW);
  await committed.audit();
  await ensureChannelFolder(entry.slug, effectiveMeta(committed.settings));
  return committed;
}

// A direct message's mode and options and a channel's approved harnesses, changed from the Settings
// page through the settings layer. Returns the stored record; a refusal is thrown in its words.
export async function changePostureFromSettings(entry: SettingsEntry, clicker: string, admission: Admission, changes: { key: string; value: unknown }[]) {
  const result = await changeSettings({ target: { channelId: entry.channelId, slug: entry.slug }, scope: "channel", changes }, settingsRuntimeDoor(clicker, admission));
  if (!result.ok) {
    const { refusal } = result;
    throw new Error(refusal.code === "authority" && refusal.key === POSTURE_MODE && refusal.needs === "admin" ? "Only administrators can enable Admin mode." : refusal.text);
  }
  const saved = await getChannelMeta(entry.slug);
  if (!saved) throw new Error(EXPIRED_SETTINGS_VIEW);
  await ensureChannelFolder(entry.slug, effectiveMeta(saved));
  return saved;
}

// The direct message's switches each checkbox changes, in the order a save submits them.
const DM_FLAG_SETTINGS = Object.freeze([["autoMode", POSTURE_AUTO], ["cleanMode", POSTURE_LEAN], ["allowNetwork", POSTURE_NETWORK], ["skillRuntimeSwap", POSTURE_SKILL_SWAP]]);
// The boxes a direct message's page offered before it drew them from the settings layer.
const DM_FLAGS_BEFORE_VIEWS = Object.freeze(["autoMode", "cleanMode", "skillRuntimeSwap"]);

/**
 * A direct message's mode dropdown or option checkboxes, after channelSettingsContext admitted the
 * clicker. The checkbox group reports its whole selection, so each box the clicked view offered
 * (offeredModeFlags) is submitted as ticked or not, and a switch it did not offer is left alone.
 * Returns the stored record.
 */
export async function applyDmPostureControl({ entry, meta, clicker, admission, actionId, action, view }: {
  entry: SettingsEntry; meta: Loose; clicker: string; admission: Admission; actionId: string; action?: Loose; view?: Loose;
}) {
  if (!meta.isDM) throw new Error("This control belongs to a direct message. Reopen Settings.");
  let changes;
  if (actionId === CHANNEL_SETTINGS_DM_MODE_ACTION_ID) {
    const mode = String(action?.selected_option?.value || "");
    if (!["read", "worker", "admin"].includes(mode)) throw new Error("Unknown mode.");
    changes = [{ key: POSTURE_MODE, value: mode }];
  } else {
    const offered: readonly string[] = offeredModeFlags(view) || DM_FLAGS_BEFORE_VIEWS;
    const ticked = new Set((action?.selected_options || []).map((entry: Loose) => entry.value));
    changes = DM_FLAG_SETTINGS.filter(([field]) => offered.includes(field)).map(([field, key]) => ({ key, value: ticked.has(field) }));
  }
  // Through the settings layer: the one mode function, the direct message made custom when it
  // followed a template, and who may change each setting (src/gateway/settings/posture.ts).
  return changePostureFromSettings(entry, clicker, admission, changes);
}
