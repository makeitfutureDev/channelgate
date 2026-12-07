// Cards carry values only. The Google event supplies the actor/space; opaque state owns scope.
import { randomUUID } from 'node:crypto';
import { getPublicUrl } from '../../config/settings.js';
import { getChannelEntry, getChannelMeta, getUser, setUser } from '../../config/store.js';
import { acquireKeyedLock } from '../../util/keyed-lock.js';
import { normalizeRelativePath, listVisibleDirectory, resolveVisiblePath, canEditChannelFiles, readEditableFile, PREVIEW_BYTES, formatFileSize } from '../../gateway/channel-files.ts';
import { effectiveMeta } from '../../gateway/run.js';
import { openConfinedFile } from '../../gateway/confined-file.js';
import { docxText, DOCX_MAX_FILE_BYTES } from '../../util/docx-text.js';
import { createFileDownloadGrantUrl } from '../../web/file-download.js';
import { createFileEditorGrantUrl, BROWSER_EDIT_MAX_CHARS, BROWSER_EDIT_MAX_BYTES } from '../../web/file-editor.js';
import { createFileUploadGrantUrl } from '../../web/file-upload.js';
import { createConversationSettingsGrantUrl } from '../../web/conversation-settings.js';
import { rememberReplySession } from '../reply-sessions.js';
import { googleChatWorkspaceContext } from './workspace-access.js';
import { isSpaceName, isMessageName, isThreadName } from './api.js';
import { chatText, chatButtons, chatAction, chatDialogAction, chatLink, chatCard, validateChatCard, controlError, GoogleChatControlError } from './cards.js';
import { googleChatHelpText, createGoogleChatHelpCard } from './help.js';
import { buildGoogleChatSettings, handleGoogleChatSettings, createGoogleChatSettingsContext } from './settings.js';
import { parseSettingsCommand, GOOGLE_CHAT_SETTINGS_USAGE } from './settings-commands.js';
import { handleGeneral, generalRuntimeScopes } from '../conversation-settings/general.ts';
import { verifyMenuAction, menuActionData, LAUNCH_KINDS } from './reply-menu.js';
import { replyButtonLaunch } from '../../gateway/dashboard-launch.ts';
import { createGoogleChatDialogs } from './dialogs.ts';
import { createGoogleChatModelDialog } from './model-dialog.ts';
import { routeCardAction } from '../../gateway/card-actions.ts';
import { routeChatCardClick } from './ui-actions.ts';
import { createConversationControls } from '../conversation-controls.js';
import { createGoogleChatQueueControls } from './queue-controls.js';
import { createGoogleChatHarnessSwitchControls } from './harness-switch-controls.ts';
import { createGoogleChatQuestionControls } from './question-controls.ts';
import { createGoogleChatBackgroundControls } from './background-controls.js';
import { createGoogleChatReminderAckControls } from './reminder-ack-controls.ts';

const FORMS = /^(?:(?:channel|thread)_(?:engine|license|also|model|effort)|access_(?:mode|access|manageAccess|autoMode|cleanMode|allowNetwork|skillRuntimeSwap|approvedEngines|allowedUsers|managers)|config_(?:workDir|extraFolders|driveFolder|agentDescription|agentExamples|agentHidden)|skillTemplate|resumeCommand|scope|comment|settingsPage)$/;
// The private settings DIALOG (dialogs.ts) also takes the credential forms a posted card never may:
// variables, connections and email accounts. Their values are used once and never stored here.
const DIALOG_FORMS = /^(?:variable(?:Scope|Name|Value|HostsMode|Hosts)|composioToken(?:Label)?|makeToolbox(?:Url|Key)|personalComposioToken|emailScope|name|address|displayName|(?:imap|smtp)(?:Host|Port|User|Password))$/;
export function googleChatActionData(event, { dialog = false } = {}) {
  const fn = event.action?.function;
  if (typeof fn !== 'string' || !/^[a-z][a-z0-9_.-]{0,79}$/.test(fn)) throw new Error('Invalid card action.');
  const supplied = event.action?.parameters || {};
  const parameters = Array.isArray(supplied) ? Object.fromEntries(supplied.map(item => [item.key, item.value])) : supplied;
  if (Buffer.byteLength(JSON.stringify(parameters)) > 16_384) throw new Error('Invalid card values.');
  const data = Object.create(null);
  const reserved = new Set(['__proto__', 'constructor', 'prototype', 'actorId', 'userId', 'ownerId', 'channelId', 'conversationId', 'threadKey']);
  for (const [key, value] of Object.entries(parameters)) {
    if (reserved.has(key) || key === 'cgAction' || typeof value !== 'string' || value.length > 8000) continue;
    if (key === 'stateId') { data[key] = value; continue; }
    let parsed;
    try { parsed = JSON.parse(value); } catch { throw new Error('Invalid card parameter.'); }
    if (parsed !== null && !['string', 'number', 'boolean'].includes(typeof parsed)) throw new Error('Card values must be scalar.');
    data[key] = parsed;
  }
  const ignoreInputs = data.cgInputs === 'none';
  delete data.cgInputs;
  for (const [key, input] of Object.entries(ignoreInputs ? {} : event.formInputs || event.commonEventObject?.formInputs || {})) {
    if (!FORMS.test(key) && !(dialog && DIALOG_FORMS.test(key))) continue;
    const values = input?.stringInputs?.value;
    if (!Array.isArray(values) || values.length > 100 || values.some(value => typeof value !== 'string' || value.length > 8000)) throw new Error('Invalid card form.');
    data[key] = values.join(',');
  }
  return { action: fn, data };
}

// Deliberate guidance (ours, the shared file explorer's, the settings policy's) is shown to the
// requester. System and REST errors carry host paths or Google response bodies: never shown.
const GENERIC_FAILURE = 'Reopen the controls or retry the original request in this conversation to check your access and try again.';
export function googleChatControlMessage(error) {
  if (error instanceof GoogleChatControlError) return error.message;
  if (error?.code === 'ENOENT') return 'That file or folder was not found in this workspace.';
  if (!(error instanceof Error) || error.code || error.status || error.constructor !== Error) return GENERIC_FAILURE;
  const message = String(error.message || '');
  return message && message.length <= 300 && !/[\r\n]/.test(message) && !/^Google Chat /.test(message) ? message : GENERIC_FAILURE;
}

// What the private card of an Automation, Dashboard or Call click says around the clicker's link.
const LAUNCH_WORDS = Object.freeze({
  automation: { title: 'Automation settings', text: 'A sign-in link for you only. It expires in 10 minutes.', link: 'Open automation settings' },
  dashboard: { title: 'Activity dashboard', text: 'A sign-in link for you only. It expires in 10 minutes.', link: 'Open my Activity' },
  call: { title: 'Call the agent', text: 'Your private call link. It expires in 10 minutes; the call is logged into this conversation.', link: '📞 Call the agent' },
});

// `conversation` is the live session lanes the ingest owns (boot.js shares one set): the queue
// card's Steer interrupts the run that ingest started.
export function createGoogleChatControls({ connector, conversation = createConversationControls(), authorize = googleChatWorkspaceContext, publicUrl = getPublicUrl, now = Date.now, launch: launchFor = replyButtonLaunch, route = routeCardAction, log = console } = {}) {
  const states = new Map();
  const queue = createGoogleChatQueueControls({ connector, conversation, log, route });
  const harnessSwitch = createGoogleChatHarnessSwitchControls({ connector, log, route });
  const questions = createGoogleChatQuestionControls({ connector, log, route });
  const background = createGoogleChatBackgroundControls({ connector, log, route });
  // What this CONNECTION delivers (config/chat-config/googlechat-connection.ts): clicks and dialogs over the HTTP endpoint only.
  const interactive = () => connector.capabilities?.buttons === true;
  const dialogsOpen = () => interactive() && connector.capabilities?.modals === true;
  const reminderAck = createGoogleChatReminderAckControls({ connector, log, route });
  // Every card click outside this module's own controls goes through the one card action router
  // (gateway/card-actions.ts). Each feature hands it its transport hooks and keeps its Chat look
  // (./ui-actions.ts). An approval's decision repaints its own card with the outcome
  // (gateway/approvals.ts approvalOutcomeNotice), as on Teams, so the router does not paint over it;
  // a refusal is answered privately by onCard's own "Action unavailable" card, as it always was.
  const cardRoutes = [queue.cardRoute, harnessSwitch.cardRoute, questions.cardRoute, background.cardRoute, reminderAck.cardRoute,
    { actions: ['approval.respond'], look: { repaintsItself: true, answer: (_event, result) => { throw controlError(result.reply?.text || result.text); } } }];
  const prune = () => { for (const [id, state] of states) if (state.expires <= now()) states.delete(id); while (states.size >= 500) states.delete(states.keys().next().value); };
  const grant = state => ({ channelId: state.message.conversationId, slug: state.entry.slug, ownerId: state.message.userId, threadTs: state.sessionKey });
  const ownerResource = state => state.message.raw?.senderName || state.message.userId;
  const linkBase = () => { const base = publicUrl(); if (!base) throw controlError('Set the gateway Public URL to enable browser downloads and private settings.'); return base; };
  async function rememberIdentity(userId, resource) {
    // A synthetic id (`gchat:users/NNN`, an unrecognized sender) never claims the resource: the
    // person's real record must be the only one that maps it, or their reactions turn ambiguous.
    if (String(userId || '').startsWith('gchat:')) return;
    if (!resource || !/^users\/[A-Za-z0-9_-]+$/.test(resource) || !await getUser(userId)) return;
    await setUser(userId, { googleChatUserName: resource });
  }
  const fileAction = (label, action, id, data) => chatAction(label, `files.${action}`, id, data);
  async function files(state, id, context) {
    const listing = await listVisibleDirectory(context.root, normalizeRelativePath(state.relative || ''), { page: state.page || 0, pageSize: 12 });
    const widgets = [chatText(`Folder: /${listing.relative} — page ${listing.page + 1}/${listing.totalPages}`)];
    for (const item of listing.entries.filter(item => item.accessible !== false)) widgets.push(chatButtons([
      fileAction(`${item.type === 'directory' ? '📁' : '📄'} ${item.name}`, item.type === 'directory' ? 'browse' : 'preview', id, { relative: item.relative }),
    ]));
    const actions = [fileAction('Root', 'browse', id, { relative: '' })];
    if (listing.page) actions.push(fileAction('Previous', 'browse', id, { relative: listing.relative, page: listing.page - 1 }));
    if (listing.page + 1 < listing.totalPages) actions.push(fileAction('Next', 'browse', id, { relative: listing.relative, page: listing.page + 1 }));
    if (canEditChannelFiles(effectiveMeta(context.meta), { isAdminUser: context.userIsAdmin })) actions.push(fileAction('Upload files', 'upload', id, { relative: listing.relative }));
    widgets.push(chatButtons(actions));
    return chatCard('Conversation files', widgets);
  }
  async function preview(state, id, context) {
    const target = await resolveVisiblePath(context.root, normalizeRelativePath(state.relative), { kind: 'file' });
    // An in-conversation PREVIEW for an authorized requester, not an export: protected names stay
    // viewable here exactly as in the Slack explorer.
    const opened = await openConfinedFile(context.root, target.relative, { protectedNames: false });
    let bytes, document = null;
    try {
      const wholeDoc = /\.docx$/i.test(target.relative) && opened.stat.size <= DOCX_MAX_FILE_BYTES;
      const buffer = Buffer.alloc(wholeDoc ? opened.stat.size : Math.min(PREVIEW_BYTES, opened.stat.size));
      const result = await opened.handle.read(buffer, 0, buffer.length, 0);
      bytes = buffer.subarray(0, result.bytesRead);
      if (wholeDoc) { try { document = docxText(bytes); } catch { /* Download remains available. */ } }
    } finally { await opened.handle.close(); }
    const widgets = [chatText(target.relative), chatText(formatFileSize(opened.stat.size))];
    const binary = /\.(?:pdf|docx?|xlsx?|pptx?|odt|ods|odp|zip|gz|7z|png|jpe?g|gif|webp|mp[34]|wav)$/i.test(target.relative) || bytes.some(byte => byte < 9 || byte > 13 && byte < 32);
    if (document !== null) widgets.push(chatText('Word text preview — formatting, images and layout are not shown. Download to open in Word.'), chatText((document || '(No document text)').slice(0, 2000)));
    else if (!binary) widgets.push(chatText(bytes.toString('utf8').replace(/\uFFFD$/, '').slice(0, 2000)), ...(opened.stat.size > 2000 ? [chatText('Preview truncated. Download the complete file.')] : []));
    else widgets.push(chatText('Download this document to open it in its application.'));
    const actions = [fileAction('Back to files', 'browse', id, { relative: target.relative.split('/').slice(0, -1).join('/') })];
    const baseUrl = publicUrl();
    if (baseUrl) {
      const input = { ...grant(state), relative: target.relative, baseUrl };
      actions.push(chatLink('Download', createFileDownloadGrantUrl(input)));
      if (!binary && canEditChannelFiles(effectiveMeta(context.meta), { isAdminUser: context.userIsAdmin })) {
        try {
          const editable = await readEditableFile(context.root, target.relative, { maxChars: BROWSER_EDIT_MAX_CHARS, maxBytes: BROWSER_EDIT_MAX_BYTES, label: 'Browser editing' });
          actions.push(chatLink('Edit in browser', createFileEditorGrantUrl({ ...input, expectedHash: editable.hash })));
        } catch { widgets.push(chatText('This file is available for download; browser editing is unavailable.')); }
      }
    } else widgets.push(chatText('An administrator must set the gateway Public URL to enable downloads and browser editing.'));
    widgets.push(chatButtons(actions));
    return chatCard('File preview', widgets);
  }
  // One file-browser click, on a posted card (onCard) or inside the files dialog: the listing, a
  // file's preview, or the uploader link — each against the freshly authorized workspace.
  async function fileCard(action, data, state, id, context) {
    if (action === 'files.browse' || action === 'files.preview') {
      state.relative = normalizeRelativePath(data.relative || '');
      if (data.page != null && (!Number.isSafeInteger(data.page) || data.page < 0)) throw controlError('Invalid file page.');
      state.page = data.page || 0;
      return action === 'files.preview' ? preview(state, id, context) : files(state, id, context);
    }
    if (action === 'files.upload') {
      if (!canEditChannelFiles(effectiveMeta(context.meta), { isAdminUser: context.userIsAdmin })) throw controlError('This workspace is read-only for you.');
      const relative = normalizeRelativePath(data.relative || '');
      await resolveVisiblePath(context.root, relative, { kind: 'directory' });
      return chatCard('Upload files', [chatText('Files will be saved into this conversation workspace.'), chatButtons([
        chatLink('Open uploader', createFileUploadGrantUrl({ ...grant(state), baseUrl: linkBase(), relative })), fileAction('Back to files', 'browse', id, { relative }),
      ])]);
    }
    throw new Error('Unsupported card action.');
  }
  // The dialog windows (HTTP endpoint connection, dialogs.ts): the file browser and the model
  // picker beside the built-in settings window. Their clicks are answered inside the request and
  // never queued; each one re-authorizes the opener against the conversation's workspace.
  const filesView = {
    prefix: 'files.',
    kinds: {
      files: sealed => ({ kind: 'files', relative: normalizeRelativePath(sealed.relative || '') }),
      file: sealed => ({ kind: 'file', relative: normalizeRelativePath(sealed.relative || '') }),
    },
    async open(state, id) {
      await rememberIdentity(state.message.userId, state.message.raw?.senderName);
      const context = await authorize(grant(state), { connector });
      state.meta = context.meta;
      return state.kind === 'file' ? preview(state, id, context) : files(state, id, context);
    },
    async handle(action, data, state, id) {
      const context = await authorize(grant(state), { connector });
      state.meta = context.meta;
      return fileCard(action, data, state, id, context);
    },
    back: (state, id) => fileAction('Back to files', 'browse', id, { relative: '' }),
  };
  const modelView = createGoogleChatModelDialog({ connector, authorize, runtimeScopes: generalRuntimeScopes, handleGeneral });
  const dialogs = createGoogleChatDialogs({ connector, authorize, actionData: googleChatActionData, controlMessage: googleChatControlMessage, now, log, views: [filesView, modelView] });
  async function open(state, kind) {
    prune(); const id = randomUUID();
    state = { ...state, expires: now() + 15 * 60_000, kind, messageId: '' };
    await rememberIdentity(state.message.userId, state.message.raw?.senderName);
    const context = await authorize(grant(state), { connector });
    state.meta = context.meta;
    let card = kind === 'file' ? await preview(state, id, context)
      : kind === 'files' ? (interactive() ? await files(state, id, context) : await typedFiles(state, context))
        : interactive() ? await buildGoogleChatSettings(state, id, { connector, authorize }) : typedSettings(state);
    // Typed commands work even where Chat cannot deliver this card's clicks (a Pub/Sub connection).
    // They sit folded under the settings themselves: one visible line, the list behind "Show more".
    if (kind === 'settings' && interactive()) card = validateChatCard({ ...card, sections: [...card.sections, { header: 'Typed commands', collapsible: true, uncollapsibleWidgetsCount: 1,
      widgets: [chatText('Buttons not responding? Type a setting instead.'), chatText(GOOGLE_CHAT_SETTINGS_USAGE)] }] });
    states.set(id, state);
    try {
      const sent = await connector.postCard({ conversationId: state.message.rawConversationId, threadKey: state.message.threadKey,
        card, text: kind === 'file' || kind === 'files' ? 'Conversation files' : 'Conversation settings', privateTo: ownerResource(state) });
      state.messageId = sent?.messageId || '';
      rememberReplySession(state.message.conversationId, state.messageId, state.sessionKey);
      return sent;
    } catch (error) { states.delete(id); throw error; }
  }
  // Pub/Sub connection: Google delivers no clicks, so the controls are what can be TYPED, plus the
  // private browser pages a link button opens (a link needs no click delivery).
  function typedSettings(state) {
    const widgets = [chatText('Buttons are unavailable on this Google Chat connection, so settings are typed.'), chatText(GOOGLE_CHAT_SETTINGS_USAGE)];
    const base = publicUrl();
    const links = base ? ['secrets', 'mcp'].map(tab => [tab, createConversationSettingsGrantUrl({ ...grant(state), baseUrl: base, tab })]).filter(([, url]) => url) : [];
    if (links.length) widgets.push(chatText('Variables, connections and email accounts open in your private browser settings.'),
      chatButtons(links.map(([tab, url]) => chatLink(tab === 'secrets' ? 'Open variables' : 'Open connections', url))));
    else widgets.push(chatText('An administrator must set the gateway Public URL to manage variables and connections from a browser.'));
    return chatCard(state.tab === 'secrets' ? 'Conversation variables' : 'Conversation settings', widgets);
  }
  async function typedFiles(state, context) {
    const listing = await listVisibleDirectory(context.root, normalizeRelativePath(state.relative || ''), { page: 0, pageSize: 30 });
    const rows = listing.entries.filter(item => item.accessible !== false)
      .map(item => `${item.type === 'directory' ? '📁' : '📄'} ${item.relative}${item.type === 'directory' ? '/' : ''}`);
    const widgets = [chatText(`Folder: /${listing.relative}${listing.totalPages > 1 ? ` — first ${rows.length} entries` : ''}`), chatText(rows.join('\n') || 'This folder is empty.'),
      chatText('Type /files <folder> to list a folder, or /sendfile <path> to preview and download a file.')];
    const base = publicUrl();
    if (base && canEditChannelFiles(effectiveMeta(context.meta), { isAdminUser: context.userIsAdmin })) {
      widgets.push(chatButtons([chatLink('Upload files', createFileUploadGrantUrl({ ...grant(state), baseUrl: base, relative: listing.relative }))]));
    }
    return chatCard('Conversation files', widgets);
  }
  // HTTP endpoint connection: /settings, /secrets, /files and /model post a private launcher whose
  // button opens the matching DIALOG. The button is a sealed reply-menu action: it carries no state
  // and survives a restart, and the dialog re-authorizes whoever opens it.
  const LAUNCHERS = {
    settings: { title: 'Conversation settings', button: 'Open settings', text: 'Opens a settings window only you can see. Variable values are write-only: they are never shown or prefilled.', typed: true },
    secrets: { title: 'Conversation variables', button: 'Open variables', text: 'Opens a settings window only you can see. Variable values are write-only: they are never shown or prefilled.', typed: true },
    files: { title: 'Conversation files', button: 'Open files', text: 'Opens a file browser only you can see: open folders and files, download, edit eligible text, or upload with write access.' },
    model: { title: 'Session model', button: 'Choose model', text: 'Opens a window only you can see: choose a model, then its effort, then whether it applies to this thread or the whole conversation.' },
  };
  async function launcher(args, kind, relative = '') {
    await rememberIdentity(args.message.userId, args.message.raw?.senderName);
    const shown = LAUNCHERS[kind];
    const button = chatDialogAction(shown.button, `menu.${kind}`, '', menuActionData({ kind,
      conversationId: args.message.rawConversationId, sessionKey: args.sessionKey, authorId: args.message.userId, relative }));
    const opened = chatCard(shown.title, [chatText(relative ? `${shown.text} Opens on /${relative}.` : shown.text), chatButtons([button])]);
    const card = !shown.typed ? opened : validateChatCard({ ...opened, sections: [...opened.sections,
      { header: 'Typed commands', collapsible: true, uncollapsibleWidgetsCount: 0, widgets: [chatText(GOOGLE_CHAT_SETTINGS_USAGE)] }] });
    const sent = await connector.postCard({ conversationId: args.message.rawConversationId, threadKey: args.message.threadKey,
      card, text: shown.title, privateTo: args.message.raw?.senderName || args.message.userId });
    rememberReplySession(args.message.conversationId, sent?.messageId, args.sessionKey);
    return sent;
  }
  async function applySettingsCommand(args, text) {
    const parsed = parseSettingsCommand(text);
    if (parsed.error) return parsed.error;
    const state = { ...args, kind: 'settings' };
    await rememberIdentity(state.message.userId, state.message.raw?.senderName);
    const context = createGoogleChatSettingsContext(state, { connector, authorize });
    await context.authorize();
    if (!await handleGeneral(parsed.action, parsed.data, context)) throw controlError('Unsupported settings command.');
    return state.notice || 'Setting saved.';
  }
  async function onCommand(args) {
    if (args.message.trigger !== 'reaction' && await background.command(args)) return true;
    const command = /^\/(help|settings|model|files|sendfile|secrets)(?:\s+(.*))?$/is.exec(args.message.text.trim());
    if (!command || args.message.trigger === 'reaction') return false;
    const name = command[1].toLowerCase();
    if (name === 'model' && command[2]?.trim()) return false;
    if (name === 'help') {
      try { if (!args.replyCard) throw new Error('Cards unavailable'); await args.replyCard({ card: createGoogleChatHelpCard() }); }
      catch { await args.reply(googleChatHelpText()); }
      return true;
    }
    if (name === 'settings' && command[2]?.trim()) {
      try { await args.reply(await applySettingsCommand(args, command[2])); }
      catch (error) { await args.reply(googleChatControlMessage(error)); }
      return true;
    }
    try {
      if (name === 'sendfile' && !command[2]?.trim()) throw controlError('Use /sendfile followed by a workspace-relative file path.');
      if (name !== 'sendfile' && dialogsOpen()) { await launcher(args, name, name === 'files' ? normalizeRelativePath(command[2]?.trim() || '') : ''); return true; }
      await open({ ...args, tab: name === 'secrets' ? 'secrets' : 'general', relative: normalizeRelativePath(command[2]?.trim() || '') },
        name === 'sendfile' ? 'file' : name === 'files' ? 'files' : 'settings');
    } catch (error) { await args.reply(googleChatControlMessage(error)); }
    return true;
  }
  async function onCard(event) {
    // Fail closed: none of a forged form's identity/session fields can become a grant.
    if (!isSpaceName(event.rawConversationId) || event.conversationId !== `gchat:${event.rawConversationId}` || !event.userId
      || !isMessageName(event.messageId) || !event.messageId.startsWith(`${event.rawConversationId}/messages/`)
      || event.threadKey && (!isThreadName(event.threadKey) || !event.threadKey.startsWith(`${event.rawConversationId}/threads/`))) return;
    let release;
    try {
      const { action, data } = googleChatActionData(event);
      // Queue, harness, question, background-status, reminder and approval buttons name a durable
      // record only; the router's handler re-checks the clicker against the verified conversation, so
      // they need no opened-controls state. Menu, settings, files (and dialog-only model) clicks stay here.
      if (!/^(?:menu|settings|files|model)\./.test(action)) return await routeChatCardClick(event, { action, data, connector, routes: cardRoutes, route, log });
      if (action.startsWith('menu.')) {
        const sealed = verifyMenuAction(action, data);
        // Files, Variables and Settings open for the requester; Automation, Dashboard and Call are for
        // anyone with access, so the requester a button names decides nothing for those three.
        const launching = LAUNCH_KINDS.includes(sealed?.kind);
        if (!sealed || sealed.conversationId !== event.rawConversationId || !launching && sealed.authorId && sealed.authorId !== event.userId) throw controlError('These buttons belong to the original requester and conversation.');
        const entry = await getChannelEntry(event.conversationId);
        const meta = entry && await getChannelMeta(entry.slug);
        if (!entry || !meta) throw controlError('Conversation no longer exists.');
        // Automation, Dashboard and Call: a sign-in link minted for the person Google Chat says
        // clicked, posted as a card only they can see. The shared rule decides whether that account
        // may, and for Automation whether the automation still lives here
        // (gateway/dashboard-launch.ts, replyButtonLaunch); a private post that fails is reported
        // by the private error card below, never retried in public.
        if (launching) {
          const launch = await launchFor({ kind: sealed.kind, platform: connector.platform, userId: event.userId,
            conversationId: event.conversationId, threadKey: sealed.sessionKey || '', connector, ...(sealed.automationId ? { automationId: sealed.automationId } : {}) });
          const words = LAUNCH_WORDS[sealed.kind] || LAUNCH_WORDS.dashboard;
          const viewer = event.userResourceName || event.raw?.senderName || event.userId;
          if (!viewer) throw controlError('This button is unavailable here. Send /dashboard or /call in your direct message with me.');
          await connector.postCard({ conversationId: event.rawConversationId, threadKey: event.threadKey, privateTo: viewer, text: words.title,
            card: launch.ok ? chatCard(words.title, [chatText(words.text), chatButtons([chatLink(words.link, launch.url)])]) : chatCard(words.title, [chatText(launch.text)]) });
          return;
        }
        return await open({ message: { ...event, isDM: Boolean(meta.isDM), raw: { senderName: event.raw?.senderName || event.userResourceName || '' } },
          entry, meta, sessionKey: sealed.sessionKey, tab: sealed.kind === 'secrets' ? 'secrets' : 'general', relative: sealed.relative }, sealed.kind === 'file' ? 'file' : sealed.kind === 'files' ? 'files' : 'settings');
      }
      release = await acquireKeyedLock('googlechat-controls', data.stateId || '');
      prune(); const state = states.get(data.stateId);
      if (!state || state.message.userId !== event.userId || state.message.conversationId !== event.conversationId || state.messageId !== event.messageId) throw controlError('These controls expired or belong to another requester. Reopen them.');
      const context = await authorize(grant(state), { connector });
      state.meta = context.meta;
      let card;
      if (action === 'settings.private') {
        const url = createConversationSettingsGrantUrl({ ...grant(state), baseUrl: linkBase(), tab: ['mcp', 'you'].includes(data.page) ? 'mcp' : 'secrets' });
        card = chatCard('Private settings', [chatText('Enter credentials only in this private browser form.'), chatButtons([chatLink('Open private settings', url), chatAction('Back to settings', 'settings.page', data.stateId, { page: ['mcp', 'you'].includes(data.page) ? data.page : 'secrets' })])]);
      } else if (action.startsWith('settings.')) card = await handleGoogleChatSettings(action, data, state, data.stateId, { connector, authorize });
      else card = await fileCard(action, data, state, data.stateId, context);
      await connector.updateCard({ conversationId: event.rawConversationId, messageId: state.messageId, card, text: 'Conversation controls' });
    } catch (error) {
      log.warn?.('[googlechat] card action could not be completed');
      await connector.postCard({ conversationId: event.rawConversationId, threadKey: event.threadKey,
        privateTo: event.userResourceName || event.raw?.senderName || event.userId,
        card: chatCard('Action unavailable', [chatText(googleChatControlMessage(error))]), text: 'Action unavailable' }).catch(() => {});
    } finally { release?.(); }
  }
  async function shareFile({ channelId, slug, authorId, threadKey, relative }) {
    if (!channelId.startsWith('gchat:') || !threadKey) throw controlError('A current Google Chat conversation is required.');
    const entry = await getChannelEntry(channelId), meta = entry && await getChannelMeta(entry.slug);
    if (!entry || entry.slug !== slug || !meta) throw controlError('Conversation no longer exists.');
    linkBase();
    const user = await getUser(authorId);
    return open({ message: { conversationId: channelId, rawConversationId: channelId.slice(6), userId: authorId,
      threadKey: isThreadName(threadKey) ? threadKey : '', isDM: Boolean(meta.isDM), raw: { senderName: user?.googleChatUserName || '' } }, entry, meta, sessionKey: threadKey, relative: normalizeRelativePath(relative) }, 'file');
  }
  return { onCommand, onCard, onDialog: dialogs.onDialog, shareFile, queueNotice: queue.notice, harnessSwitch, conversation,
    recordUser: message => rememberIdentity(message.userId, message.raw?.senderName), stop() { states.clear(); dialogs.stop(); } };
}
