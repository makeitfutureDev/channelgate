// The Slack file explorer's Bolt handlers: the 📂 buttons and the "Browse channel files" shortcut,
// the explorer's own controls (folders, pages, preview, share, send to DM, the browser doors) and
// the three forms it pushes (edit a file, new file, new folder). Moved out of src/slack/app.js,
// which registers them through register() and registerForms() at the places the inline
// registrations stood (test/slack-app-registrations.test.ts pins that order). The views are built
// by ../file-explorer.js; every filesystem rule lives in the core (src/gateway/channel-files.ts).
import path from "node:path";
import type {
  AllMiddlewareArgs, App, BlockAction, SlackActionMiddlewareArgs, SlackShortcutMiddlewareArgs, SlackViewMiddlewareArgs,
} from "@slack/bolt";
import { getChannelEntry } from "../../config/store.js";
import { getPublicUrl } from "../../config/settings.js";
import { effectiveMeta } from "../../gateway/run.js";
import { logEvent } from "../../util/logger.js";
import { BROWSER_EDIT_MAX_BYTES, BROWSER_EDIT_MAX_CHARS, createFileEditorGrantUrl as createFileEditorGrantUrlJs } from "../../web/file-editor.js";
import { createFileDownloadGrantUrl as createFileDownloadGrantUrlJs } from "../../web/file-download.js";
import { createFileUploadGrantUrl as createFileUploadGrantUrlJs } from "../../web/file-upload.js";
import {
  buildFileEditView, buildFilePreviewView as buildFilePreviewViewJs, buildFilesLoadingView, buildFilesView, buildNewFileView, buildNewFolderView,
  canEditChannelFiles, createVisibleDirectory, createVisibleFile, FILES_ACTION_PATTERN, FILES_NEW_FILE_CONTENT_BLOCK_ID,
  FILES_NEW_FILE_CONTENT_INPUT_ACTION_ID, FILES_NEW_FILE_NAME_BLOCK_ID, FILES_NEW_FILE_NAME_INPUT_ACTION_ID,
  FILES_NEW_FOLDER_BLOCK_ID, FILES_NEW_FOLDER_INPUT_ACTION_ID, FILES_SHORTCUT_ID, normalizeNewFileName,
  normalizeNewFolderName, normalizeRelativePath, parseActionValue as parseFileActionValue,
  parseExplorerMetadata as parseExplorerMetadataJs, resolveVisiblePath, writeEditableFile,
} from "../file-explorer.js";
import { createFileFormNavigation } from "../file-form-navigation.js";
import { ensureRegistered, ensureUserKnown } from "../message-pipeline.js";
import { uploadLocalFile as uploadLocalFileJs } from "../upload.js";
import { slackWorkspaceContext, type WorkspacePurpose } from "../workspace-access.ts";

type ActionArgs = SlackActionMiddlewareArgs<BlockAction> & AllMiddlewareArgs;
type ShortcutArgs = SlackShortcutMiddlewareArgs & AllMiddlewareArgs;
type ViewArgs = SlackViewMiddlewareArgs & AllMiddlewareArgs;
type SlackClient = AllMiddlewareArgs["client"];
// A Block Kit modal as ../file-explorer.js builds it (untyped JavaScript).
type ModalView = Parameters<SlackClient["views"]["update"]>[0]["view"];

/** The decoded value of a menu or explorer button: `o` the operation, `c`/`t`/`u` its conversation, thread and owner. */
export interface MenuCommand {
  o?: string;
  c?: string;
  t?: string;
  u?: string;
  p?: string;
  g?: string | number;
}

/** What the handlers need from src/slack/app.js, passed in so this module never imports it. */
export interface FileExplorerDeps {
  // app.js openChannelMenuControl: opens the explorer for a shared 📂 button as the clicker.
  openMenuControl: (request: { body: ActionArgs["body"]; command: MenuCommand; client: SlackClient; kind: string }) => Promise<void>;
  // app.js syntheticChannelType: the only conversation kind a synthetic event may claim.
  channelTypeOf: (channelId: string) => string | undefined;
}

export interface OpenExplorerOptions {
  channelId: string;
  userId: string;
  threadTs?: string;
  file?: string;
  verifyMembership?: boolean;
}

interface ExplorerState {
  channelId: string;
  slug: string;
  threadTs: string;
  ownerId: string;
  relative: string;
  page: number;
}

interface ExplorerViewRequest {
  state: ExplorerState;
  entry: { slug: string; name?: string };
  mayEdit: boolean;
  notice?: string;
}

// ../file-explorer.js and ../upload.js are JavaScript: TypeScript reads their option types off the
// default values (`createDownloadUrl = null`, `= {}`), narrower than what they accept. Their shapes:
type ExplorerRoot = Awaited<ReturnType<typeof slackWorkspaceContext>>["root"];
const buildFilePreviewView = buildFilePreviewViewJs as unknown as (
  root: ExplorerRoot, state: ExplorerState, relative: string, options: ReturnType<typeof filePreviewOptions>) => Promise<ModalView>;
const parseExplorerMetadata = parseExplorerMetadataJs as unknown as (raw: unknown) => ExplorerState & { editRelative?: string; editHash?: string };
const uploadLocalFile = uploadLocalFileJs as unknown as (upload: {
  filePath: string; rootPath?: string; filename?: string; title?: string; channelId?: string; threadTs?: string; comment?: string;
}) => Promise<unknown>;
// The three browser doors' signed links (src/web/file-*.js): one grant per file and owner.
interface GrantLink { baseUrl: string; channelId: string; slug: string; ownerId: string; relative: string; threadTs: string }
const createFileUploadGrantUrl = createFileUploadGrantUrlJs as unknown as (grant: GrantLink) => string;
const createFileDownloadGrantUrl = createFileDownloadGrantUrlJs as unknown as (grant: GrantLink) => string;
const createFileEditorGrantUrl = createFileEditorGrantUrlJs as unknown as (grant: GrantLink & { expectedHash: string }) => string;

const buttonValue = (action: BlockAction["actions"][number] | undefined): string | undefined => (action && "value" in action ? action.value : undefined);

// Shared by the file explorer and the secrets manager: same channel resolution, same
// authorization gate, same "are you still a member" re-check on a modal click
// (../workspace-access.ts, also the Slack adapter's workspaceAccess). `purpose` only shapes the
// message a user reads — never the checks.
export async function fileExplorerContext(client: unknown, { channelId, userId, expectedSlug = "", verifyMembership = false, purpose }: {
  channelId: string; userId: string; expectedSlug?: string; verifyMembership?: boolean; purpose?: WorkspacePurpose;
}) {
  return slackWorkspaceContext({ channelId, ownerId: userId, slug: expectedSlug }, { client, verifyMembership, ...(purpose ? { purpose } : {}) });
}

export async function openFileExplorer(client: SlackClient, triggerId: string, { channelId, userId, threadTs = "", file = "", verifyMembership = false }: OpenExplorerOptions,
  { channelTypeOf }: Pick<FileExplorerDeps, "channelTypeOf">) {
  if (!(await getChannelEntry(channelId))) {
    await ensureRegistered(client, {
      channel: channelId,
      user: userId,
      channel_type: channelTypeOf(channelId),
    });
  }
  await ensureUserKnown(client, userId);
  const { entry, meta, userIsAdmin, root } = await fileExplorerContext(client, { channelId, userId, verifyMembership });
  const relativeFile = normalizeRelativePath(file || "");
  const parent = relativeFile ? path.posix.dirname(relativeFile) : "";
  const state = { channelId, slug: entry.slug, threadTs, ownerId: userId, relative: parent === "." ? "" : parent, page: 0 };
  const mayEdit = canEditChannelFiles(effectiveMeta(meta), { isAdminUser: userIsAdmin });
  // Consume Slack's short-lived trigger immediately; a very large host directory may take longer
  // to stat than the trigger window. Fill the already-open modal once the confined listing is ready.
  const opened = await client.views.open({ trigger_id: triggerId, view: buildFilesLoadingView(state, { channelName: entry.name }) as ModalView });
  if (!opened?.view?.id) throw new Error("Slack opened the file explorer without returning a view id.");
  try {
    await client.views.update({
      view_id: opened.view.id,
      ...(opened.view.hash ? { hash: opened.view.hash } : {}),
      view: (relativeFile
        ? await buildFilePreviewView(root, state, relativeFile, filePreviewOptions({ state, entry, mayEdit }))
        : await buildFilesView(root, state, fileExplorerViewOptions({ state, entry, mayEdit }))) as ModalView,
    });
  } catch (e) {
    await client.views.update({ view_id: opened.view.id, view: fileExplorerErrorView((e as Error).message) as ModalView }).catch(() => {});
    throw e;
  }
  await logEvent("channel_files_opened", { channel: channelId, author: userId, slug: entry.slug });
}

export async function updateFileExplorerView(client: SlackClient, body: { view?: { id: string; hash?: string } }, view: unknown) {
  await client.views.update({ view_id: body.view!.id, ...(body.view!.hash ? { hash: body.view!.hash } : {}), view: view as ModalView });
}

export function fileExplorerViewOptions({ state, entry, mayEdit, notice = "" }: ExplorerViewRequest) {
  const baseUrl = getPublicUrl();
  return {
    channelName: entry.name,
    notice,
    canUpload: mayEdit,
    ...(mayEdit && baseUrl
      ? {
          browserUploadUrl: createFileUploadGrantUrl({
            baseUrl,
            channelId: state.channelId,
            slug: entry.slug,
            ownerId: state.ownerId,
            relative: state.relative,
            threadTs: state.threadTs,
          }),
        }
      : {}),
  };
}

export function filePreviewOptions({ state, entry, mayEdit, notice = "" }: ExplorerViewRequest) {
  const baseUrl = getPublicUrl();
  return {
    notice,
    canEdit: mayEdit,
    ...(baseUrl
      ? {
          createDownloadUrl: ({ relative }: { relative: string }) => createFileDownloadGrantUrl({
            baseUrl,
            channelId: state.channelId,
            slug: entry.slug,
            ownerId: state.ownerId,
            relative,
            threadTs: state.threadTs,
          }),
        }
      : {}),
    ...(mayEdit && baseUrl
      ? {
          browserEditLimits: { maxChars: BROWSER_EDIT_MAX_CHARS, maxBytes: BROWSER_EDIT_MAX_BYTES, label: "Browser editing" },
          createEditUrl: ({ relative, expectedHash }: { relative: string; expectedHash: string }) => createFileEditorGrantUrl({
            baseUrl,
            channelId: state.channelId,
            slug: entry.slug,
            ownerId: state.ownerId,
            relative,
            expectedHash,
            threadTs: state.threadTs,
          }),
        }
      : {}),
  };
}

export function fileExplorerErrorView(message: string) {
  return {
    type: "modal",
    callback_id: "cg_channel_files_modal",
    title: { type: "plain_text", text: "Channel files" },
    close: { type: "plain_text", text: "Close" },
    blocks: [{ type: "section", text: { type: "mrkdwn", text: `⚠️ ${String(message || "Couldn't browse files.").slice(0, 2800)}` } }],
  };
}

// Slack does not infer the source thread for an ephemeral posted from a Block Kit action. Carry
// the thread encoded into the button (falling back to the action's message envelope) explicitly.
export function fileButtonNoticePayload(body: { channel?: { id?: string }; message?: { ts?: string; thread_ts?: string } } | undefined,
  command: MenuCommand | undefined, clicker: string, text: string) {
  const channel = body?.channel?.id || command?.c || "";
  const threadTs = command?.t || body?.message?.thread_ts || body?.message?.ts || "";
  return {
    channel,
    user: clicker,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    text,
  };
}

export async function handleFileExplorerAction({ ack, body, action, client }: ActionArgs, { openMenuControl }: Pick<FileExplorerDeps, "openMenuControl">) {
  await ack();
  const clicker = body?.user?.id;
  const command: MenuCommand = parseFileActionValue(buttonValue(action));
  try {
    if (command.o === "open" || command.o === "open_file") {
      await openMenuControl({ body, command, client, kind: "files" });
      return;
    }
    const state = parseExplorerMetadata(body?.view?.private_metadata);
    if (!clicker || state.ownerId !== clicker) throw new Error("This file explorer isn't yours. Open your own with the 📂 button on a reply.");
    const { entry, meta, userIsAdmin, root } = await fileExplorerContext(client, {
      channelId: state.channelId,
      userId: clicker,
      expectedSlug: state.slug,
      verifyMembership: true,
    });
    const mayEdit = canEditChannelFiles(effectiveMeta(meta), { isAdminUser: userIsAdmin });
    let view;
    if (command.o === "directory") {
      const nextState = { ...state, relative: command.p || "", page: 0 };
      view = await buildFilesView(root, nextState, fileExplorerViewOptions({ state: nextState, entry, mayEdit }));
    } else if (command.o === "page") {
      const nextState = { ...state, page: Math.max(0, Number(command.g) || 0) };
      view = await buildFilesView(root, nextState, fileExplorerViewOptions({ state: nextState, entry, mayEdit }));
    } else if (command.o === "browser_upload") {
      if (!mayEdit) throw new Error("Uploading is no longer enabled for you in this channel mode.");
      return; // Slack opens the URL; the browser route repeats every authorization check.
    } else if (command.o === "new_file") {
      if (!mayEdit) throw new Error("Creating files is available only in Worker or Auto mode. Full mode requires an admin.");
      if (!body?.trigger_id) throw new Error("Slack didn't provide a trigger for file creation. Reopen Files and try again.");
      await client.views.push({ trigger_id: body.trigger_id, view: buildNewFileView(state) as ModalView });
      return;
    } else if (command.o === "new_folder") {
      if (!mayEdit) throw new Error("Creating folders is available only in Worker or Auto mode. Full mode requires an admin.");
      if (!body?.trigger_id) throw new Error("Slack didn't provide a trigger for folder creation. Reopen Files and try again.");
      await client.views.push({ trigger_id: body.trigger_id, view: buildNewFolderView(state) as ModalView });
      return;
    } else if (command.o === "preview") {
      view = await buildFilePreviewView(root, state, command.p || "", filePreviewOptions({ state, entry, mayEdit }));
    } else if (command.o === "share") {
      const file = await resolveVisiblePath(root, command.p || "", { kind: "file" });
      const name = path.basename(file.relative);
      await uploadLocalFile({
        filePath: file.path,
        rootPath: file.rootReal, // re-proved through /proc/self/fd at open time (symlink-swap race)
        filename: name,
        title: name,
        channelId: state.channelId,
        threadTs: state.threadTs,
        comment: `Shared from this channel's workspace by <@${clicker}>.`,
      });
      await logEvent("channel_file_shared", {
        channel: state.channelId,
        author: clicker,
        slug: entry.slug,
        file: file.relative,
        bytes: file.stat.size,
      });
      view = await buildFilePreviewView(root, state, file.relative, filePreviewOptions({
        state,
        entry,
        mayEdit,
        notice: `✅ Shared ${name} ${state.threadTs ? "in this thread" : "in the channel"}.`,
      }));
    } else if (command.o === "send_dm") {
      const file = await resolveVisiblePath(root, command.p || "", { kind: "file" });
      const name = path.basename(file.relative);
      const opened = await client.conversations.open({ users: clicker });
      const dmChannelId = opened?.channel?.id;
      if (!dmChannelId) throw new Error("Slack couldn't open your DM with the bot.");
      await uploadLocalFile({
        filePath: file.path,
        rootPath: file.rootReal,
        filename: name,
        title: name,
        channelId: dmChannelId,
        comment: `Private copy of ${name} from <#${state.channelId}>.`,
      });
      await logEvent("channel_file_sent_to_user", {
        channel: state.channelId,
        author: clicker,
        slug: entry.slug,
        file: file.relative,
        bytes: file.stat.size,
      });
      view = await buildFilePreviewView(root, state, file.relative, filePreviewOptions({
        state,
        entry,
        mayEdit,
        notice: `✅ Sent the complete ${name} file to your Slack DM.`,
      }));
    } else if (command.o === "browser_download") {
      return; // Slack opens the URL; the browser route repeats every authorization check.
    } else if (command.o === "browser_edit") {
      if (!mayEdit) throw new Error("Editing is no longer enabled for you in this channel mode.");
      return; // Slack opens the button URL; the browser route repeats every security check.
    } else if (command.o === "edit") {
      if (!mayEdit) throw new Error("Editing is available only in Worker or Auto mode. Full mode requires an admin.");
      if (!body?.trigger_id) throw new Error("Slack didn't provide a trigger for the editor. Reopen the preview and try again.");
      await client.views.push({
        trigger_id: body.trigger_id,
        view: await buildFileEditView(root, state, command.p || "") as ModalView,
      });
      return;
    } else {
      throw new Error("This file explorer control expired. Open it again with the 📂 button on a reply.");
    }
    await updateFileExplorerView(client, body, view);
  } catch (e) {
    const message = (e as Error).message;
    console.warn(`[slack] file explorer error: ${message}`);
    if (body?.view?.id) {
      await updateFileExplorerView(client, body, fileExplorerErrorView(message)).catch(() => {});
    } else if ((body?.channel?.id || command?.c) && clicker) {
      await client.chat.postEphemeral(fileButtonNoticePayload(body, command, clicker, message)).catch(() => {});
    }
  }
}

export async function handleFileExplorerShortcut({ ack, body, client }: ShortcutArgs, { channelTypeOf }: Pick<FileExplorerDeps, "channelTypeOf">) {
  await ack();
  const message = body && "message" in body ? body.message : undefined;
  const channelId = body && "channel" in body ? body.channel?.id : undefined;
  const userId = body?.user?.id;
  const threadTs = message?.thread_ts || message?.ts || "";
  try {
    if (!channelId || !userId || !body?.trigger_id) throw new Error("Slack didn't provide a channel for this shortcut.");
    await openFileExplorer(client, body.trigger_id, { channelId, userId, threadTs }, { channelTypeOf });
  } catch (e) {
    const text = (e as Error).message;
    console.warn(`[slack] file explorer shortcut error: ${text}`);
    if (channelId && userId) await client.chat.postEphemeral({ channel: channelId, user: userId, ...(threadTs ? { thread_ts: threadTs } : {}), text }).catch(() => {});
  }
}

export async function handleFileEditSubmission({ ack, body, view, client }: ViewArgs) {
  const clicker = body?.user?.id;
  const navigation = createFileFormNavigation({ ack, client, view });
  try {
    const state = parseExplorerMetadata(view?.private_metadata);
    if (!clicker || state.ownerId !== clicker) throw new Error("This file editor isn't yours. Open your own with the 📂 button on a reply.");
    if (!state.editRelative || !state.editHash) throw new Error("This file editor expired. Reopen the file and try again.");
    const { entry, meta, userIsAdmin, root } = await fileExplorerContext(client, {
      channelId: state.channelId,
      userId: clicker,
      expectedSlug: state.slug,
      verifyMembership: true,
    });
    const mayEdit = canEditChannelFiles(effectiveMeta(meta), { isAdminUser: userIsAdmin });
    if (!mayEdit) throw new Error("Editing is no longer enabled in this channel mode.");
    const submittedContent = view?.state?.values?.file_content?.value?.value;
    const content = submittedContent == null ? "" : submittedContent;
    if (typeof content !== "string") throw new Error("Slack didn't return the edited file contents.");
    const saved = await writeEditableFile(root, state.editRelative, state.editHash, content);
    await logEvent("channel_file_edited", {
      channel: state.channelId,
      author: clicker,
      slug: entry.slug,
      file: saved.relative,
      bytes: saved.bytes.length,
    });
    await navigation.show(await buildFilePreviewView(root, state, saved.relative, filePreviewOptions({
      state,
      entry,
      mayEdit: true,
      notice: `✅ Saved ${path.basename(saved.relative)}.`,
    })));
  } catch (e) {
    console.warn(`[slack] file editor error: ${(e as Error).message}`);
    if (navigation.acknowledged) {
      await navigation.show(fileExplorerErrorView((e as Error).message)).catch(() => {});
      return;
    }
    await ack({
      response_action: "errors",
      errors: { file_content: String((e as Error).message || "Couldn't save this file.").slice(0, 500) },
    }).catch(() => {});
  }
}

export async function handleNewFileSubmission({ ack, body, view, client }: ViewArgs) {
  const clicker = body?.user?.id;
  const navigation = createFileFormNavigation({ ack, client, view });
  try {
    const state = parseExplorerMetadata(view?.private_metadata);
    if (!clicker || state.ownerId !== clicker) throw new Error("This file dialog isn't yours. Open your own with the 📂 button on a reply.");
    const submittedName = view?.state?.values?.[FILES_NEW_FILE_NAME_BLOCK_ID]?.[FILES_NEW_FILE_NAME_INPUT_ACTION_ID]?.value;
    const submittedContent = view?.state?.values?.[FILES_NEW_FILE_CONTENT_BLOCK_ID]?.[FILES_NEW_FILE_CONTENT_INPUT_ACTION_ID]?.value;
    const fileName = normalizeNewFileName(submittedName);
    const initialContent = submittedContent == null ? "" : submittedContent;
    if (typeof initialContent !== "string") throw new Error("Slack didn't return the initial file contents.");

    const loadingEntry = await getChannelEntry(state.channelId);
    if (!loadingEntry || loadingEntry.slug !== state.slug) throw new Error("This channel file explorer expired. Open it again with the 📂 button on a reply.");
    await navigation.show(buildFilesLoadingView(state, { channelName: loadingEntry.name }));
    const { entry, meta, userIsAdmin, root } = await fileExplorerContext(client, {
      channelId: state.channelId,
      userId: clicker,
      expectedSlug: state.slug,
      verifyMembership: true,
    });
    const mayEdit = canEditChannelFiles(effectiveMeta(meta), { isAdminUser: userIsAdmin });
    if (!mayEdit) throw new Error("Creating files is no longer enabled in this channel mode.");
    const created = await createVisibleFile(root, state.relative, fileName, initialContent);
    await logEvent("channel_file_created", {
      channel: state.channelId,
      author: clicker,
      slug: entry.slug,
      file: created.relative,
      bytes: created.bytes.length,
    });
    await navigation.show(await buildFilePreviewView(root, state, created.relative, filePreviewOptions({
      state,
      entry,
      mayEdit: true,
      notice: `✅ Created ${created.name}.`,
    })));
  } catch (e) {
    console.warn(`[slack] file creation error: ${(e as Error).message}`);
    if (!navigation.acknowledged) {
      await ack({
        response_action: "errors",
        errors: { [FILES_NEW_FILE_NAME_BLOCK_ID]: String((e as Error).message || "Couldn't create this file.").slice(0, 500) },
      }).catch(() => {});
      return;
    }
    await navigation.show(fileExplorerErrorView((e as Error).message)).catch(() => {});
  }
}

export async function handleNewFolderSubmission({ ack, body, view, client }: ViewArgs) {
  const clicker = body?.user?.id;
  const navigation = createFileFormNavigation({ ack, client, view });
  try {
    const state = parseExplorerMetadata(view?.private_metadata);
    if (!clicker || state.ownerId !== clicker) throw new Error("This folder dialog isn't yours. Open your own with the 📂 button on a reply.");
    const submittedName = view?.state?.values?.[FILES_NEW_FOLDER_BLOCK_ID]?.[FILES_NEW_FOLDER_INPUT_ACTION_ID]?.value;
    const folderName = normalizeNewFolderName(submittedName);

    const loadingEntry = await getChannelEntry(state.channelId);
    if (!loadingEntry || loadingEntry.slug !== state.slug) throw new Error("This channel file explorer expired. Open it again with the 📂 button on a reply.");
    await navigation.show(buildFilesLoadingView(state, { channelName: loadingEntry.name }));
    const { entry, meta, userIsAdmin, root } = await fileExplorerContext(client, {
      channelId: state.channelId,
      userId: clicker,
      expectedSlug: state.slug,
      verifyMembership: true,
    });
    const mayEdit = canEditChannelFiles(effectiveMeta(meta), { isAdminUser: userIsAdmin });
    if (!mayEdit) throw new Error("Creating folders is no longer enabled in this channel mode.");
    const created = await createVisibleDirectory(root, state.relative, folderName);
    await logEvent("channel_folder_created", {
      channel: state.channelId,
      author: clicker,
      slug: entry.slug,
      folder: created.relative,
    });
    await navigation.show(await buildFilesView(root, { ...state, page: 0 }, fileExplorerViewOptions({
      state: { ...state, page: 0 },
      entry,
      mayEdit: true,
      notice: `✅ Created ${created.name}.`,
    })));
  } catch (e) {
    console.warn(`[slack] folder creation error: ${(e as Error).message}`);
    if (!navigation.acknowledged) {
      await ack({
        response_action: "errors",
        errors: { [FILES_NEW_FOLDER_BLOCK_ID]: String((e as Error).message || "Couldn't create this folder.").slice(0, 500) },
      }).catch(() => {});
      return;
    }
    await navigation.show(fileExplorerErrorView((e as Error).message)).catch(() => {});
  }
}

// The explorer's controls and its message shortcut: registered where app.js registered them inline,
// before the secrets manager's (Bolt hands a click to matching listeners in registration order).
export function register(app: App, deps: FileExplorerDeps) {
  app.action<BlockAction>(FILES_ACTION_PATTERN, (args) => handleFileExplorerAction(args, deps));
  app.shortcut(FILES_SHORTCUT_ID, (args) => handleFileExplorerShortcut(args, deps));
}

// The three forms the explorer pushes, registered after the settings and secrets forms as before.
export function registerForms(app: App) {
  app.view("cg_channel_files_edit_modal", handleFileEditSubmission);
  app.view("cg_channel_files_new_file_modal", handleNewFileSubmission);
  app.view("cg_channel_files_new_folder_modal", handleNewFolderSubmission);
}
