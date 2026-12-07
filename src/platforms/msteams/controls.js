// Native Teams controls hold conversation/session authority server-side. Card data carries only
// an opaque, expiring state ID; editing the card payload cannot select another user's workspace.
import { randomUUID } from 'node:crypto';
import { getPublicUrl, getDefaultModel, getMentionReactions } from '../../config/settings.js';
import { harnessOf, effortsForModel, modelBelongsToEngine } from '../../engines/registry.js';
import { describeSelectionText, harnessSelection, resolveLicensePick } from '../../gateway/license-pool.js';
import { settingOptions } from '../../gateway/settings/service.ts';
import { menuRuntimeChoices } from '../runtime-menu-choices.ts';
import { SESSION_RUNTIME_SAVED, createConversationControls } from '../conversation-controls.js';
import { createTeamsQueueControls } from './queue-controls.js';
import { createTeamsHarnessSwitchControls } from './harness-switch-controls.ts';
import { createTeamsQuestionControls } from './question-controls.ts';
import { createTeamsBackgroundControls } from './background-controls.js';
import { createTeamsRecoveryControls } from './recovery-controls.js';
import { createTeamsReminderAckControls } from './reminder-ack-controls.ts';
import { teamsWorkspaceContext } from './workspace-access.js';
import { listVisibleDirectory, normalizeRelativePath, parentRelative, canEditChannelFiles, readEditableFile, resolveVisiblePath, PREVIEW_BYTES, formatFileSize } from '../../gateway/channel-files.ts';
import { createFileDownloadGrantUrl } from '../../web/file-download.js';
import { createFileEditorGrantUrl, BROWSER_EDIT_MAX_CHARS, BROWSER_EDIT_MAX_BYTES } from '../../web/file-editor.js';
import { docxText, DOCX_MAX_FILE_BYTES } from '../../util/docx-text.js';
import { createFileUploadGrantUrl } from '../../web/file-upload.js';
import { createTeamsFileConsent } from './file-consent.js';
import { createTeamsInteractionHandler, teamsCardErrorResponse, normalizeTeamsInteraction } from './interactions.js';
import { routeCardAction } from '../../gateway/card-actions.ts';
import { routeTeamsCardClick } from './ui-actions.ts';
import { acquireKeyedLock } from '../../util/keyed-lock.js';
import { buildTeamsSettings, createTeamsSettingsContext, handleTeamsSettings, teamsSettingsUi } from './settings.js';
import { generalRuntimeScopes, licenseStepRows, loadText, staleLicenseStep } from '../conversation-settings/general.ts';
import { effectiveMeta } from '../../gateway/run.js';
import { teamsHelpText, teamsHelpTopicText, createTeamsHelpCard, TEAMS_HELP_TOPICS } from './help.js';
import { settingsLauncher, filesLauncher, settingsDialogResponse } from './settings-dialog.js';
import { openConfinedFile } from '../../gateway/confined-file.js';
import { parseConversationId } from '../ids.js';
import { teamsRequest } from './request.js';
import { recordTeamsFileLauncher, inspectTeamsFileLauncher, forgetTeamsFileLauncher } from './file-launchers.js';
import { verifyMenuAction, LAUNCH_KINDS } from './reply-menu.js';
import { replyButtonLaunch } from '../../gateway/dashboard-launch.ts';
import { getChannelEntry, getChannelMeta, isAdmin } from '../../config/store.js';
import { createTeamsMessageActions, isTeamsMessageActionInvoke, messageActionVerb } from './message-actions.ts';

const card = (title, body = [], actions = []) => ({ type: 'AdaptiveCard', version: '1.4', body: [{ type: 'TextBlock', text: title, weight: 'Bolder', wrap: true }, ...body], actions });
const text = value => ({ type: 'TextBlock', text: String(value), wrap: true });
const execute = (title, verb, stateId, data = {}) => ({ type: 'Action.Execute', title, verb, data: { cgAction: verb, stateId, ...data }, fallback: { type: 'Action.Submit', title, data: { cgAction: verb, stateId, ...data } } });
const link = (title, url) => ({ type: 'Action.OpenUrl', title, url });
const response = value => ({ status: 200, body: { statusCode: 200, type: 'application/vnd.microsoft.card.adaptive', value } });
// The listing page a detail/upload page returns to. Only a display hint: the listing clamps it.
const listingPage = value => Math.min(Math.max(0, Math.floor(Number(value)) || 0), 100_000);

// What the private window of an Automation, Dashboard or Call click says around the clicker's link.
const LAUNCH_WORDS = Object.freeze({
  automation: { title: 'Automation settings', text: 'A sign-in link for you only. It expires in 10 minutes.', link: 'Open automation settings' },
  dashboard: { title: 'Activity dashboard', text: 'A sign-in link for you only. It expires in 10 minutes.', link: 'Open my Activity' },
  call: { title: 'Call the agent', text: 'Your private call link. It expires in 10 minutes; the call is logged into this conversation.', link: '📞 Call the agent' },
});

export function createTeamsControls({ connector, conversation = createConversationControls(), now = Date.now, authorize = teamsWorkspaceContext, route = routeCardAction, publicUrl = getPublicUrl, fileInvokeTimeoutMs = 3500, launch: launchFor = replyButtonLaunch, log = console } = {}) {
  const states = new Map();
  const queue = createTeamsQueueControls({ connector, conversation, log, route });
  const harnessSwitch = createTeamsHarnessSwitchControls({ connector, log, route });
  const questions = createTeamsQuestionControls({ connector, log, route });
  const background = createTeamsBackgroundControls({ connector, log, route });
  const recovery = createTeamsRecoveryControls({ connector, route });
  const reminderAck = createTeamsReminderAckControls({ connector, route });
  // Every card click outside this module's own windows goes through the one card action router
  // (gateway/card-actions.ts). Each feature hands it its transport hooks and keeps its Teams look;
  // the approval card's decision repaints its own cards (gateway/approvals.ts), and its answer keeps
  // the two-line card it has always had.
  const cardRoutes = [queue.cardRoute, harnessSwitch.cardRoute, questions.cardRoute, background.cardRoute, recovery.cardRoute, reminderAck.cardRoute,
    { actions: ['approval.respond'], look: { repaintsItself: true,
      settled: result => card('Approval recorded', [text(result.text)]),
      answer: (_interaction, result) => card('Approval unavailable', [text(result.text)]) } }];
  const consent = createTeamsFileConsent({ connector, now, authorizeWorkspace: ({ message, entry }) => authorize({ channelId: message.conversationId, ownerId: message.userId, slug: entry.slug }, { connector }) });
  const prune = () => { for (const [id, state] of states) if (state.expires < now()) states.delete(id); while (states.size > 500) states.delete(states.keys().next().value); };
  const grant = state => ({ channelId: state.message.conversationId, slug: state.entry.slug, ownerId: state.message.userId, threadTs: state.sessionKey });
  async function settings(state, stateId) {
    const ctx = createTeamsSettingsContext(state, { connector, authorize, batch: true });
    await ctx.authorize();
    return buildTeamsSettings(ctx, stateId);
  }
  // Teams ChoiceSets send no change events, so the card cannot narrow the license and model lists
  // on its own when the harness changes. Like /settings → General, the Load button repaints the
  // card with the chosen harness's licenses and the chosen license's models and efforts without
  // saving; Apply saves. The harness and the license whose models are on the card are held
  // server-side, and Apply must name that same harness and a license those models belong to.
  async function modelRuntime(state) {
    const context = await authorize(grant(state), { connector });
    state.meta = context.meta; state.authorIsAdmin = context.userIsAdmin;
    return generalRuntimeScopes({ meta: state.meta, entry: state.entry, sessionKey: state.sessionKey });
  }
  // What the card offers is the settings layer's answer for the person who opened it, for this
  // session, on the door its Apply writes through: the typed /model and /effort commands
  // (gateway/runtime-commands.ts). The lists are read right after the card authorized the person
  // (modelRuntime, or the click's own check); a repaint only shows them, and the save asks again.
  const modelChoices = state => {
    const door = { door: 'command', source: 'chat-command', surface: 'shared',
      actor: { accountId: state.message.userId, principal: 'person', trusted: true }, admission: async () => {} };
    const target = { channelId: state.message.conversationId, slug: state.entry.slug, sessionKey: state.sessionKey, meta: effectiveMeta(state.meta) };
    return menuRuntimeChoices((key, draft) => settingOptions(key, 'thread', target, door, draft));
  };
  // The license step as submitted: the License control and the "also use" multi-select (Teams
  // sends its values as one comma-separated string). Both are absent when the step was not shown.
  const licenseInput = data => {
    const read = key => { const value = data[key]; if (value === undefined || value === null || value === '') return ''; if (typeof value !== 'string' || value.length > 4096) throw new Error('Choose a license and try again.'); return value.trim(); };
    return { harness: data.engine, license: read('license'), also: read('also') };
  };
  const pickOf = (input, meta) => input.license && !staleLicenseStep(input)
    ? resolveLicensePick({ harness: input.harness, meta, license: input.license, also: input.also.split(',').map(id => id.trim()).filter(Boolean) }) : null;
  // `pick` is the license step just chosen on the card ({ engine, licensePool }); without one the
  // card opens on the session's own selection when it is on this harness, else on the
  // conversation's selection for it.
  async function modelCard(state, stateId, { harness: requested = state.loadedHarness, pick = null, draft = null, notice = '' } = {}) {
    const { thread: current } = await modelRuntime(state);
    const choices = modelChoices(state), harnesses = await choices.harnesses();
    const summary = text(`Current harness: ${describeSelectionText({ engine: current.engine, pool: current.pool, meta: state.meta }) || current.engine}; model: ${current.model || 'engine default'}; effort: ${current.values.effort || 'inherited default'}.`);
    const offered = value => harnesses.some(item => item.value === value);
    const harness = [requested, harnessOf(current.engine)].find(offered) || harnesses[0]?.value;
    if (!harness) return card('Session model', [summary, text('No harness has a license this conversation can use.')]);
    const stored = pick || (harness === harnessOf(current.engine) ? { engine: current.engine, licensePool: current.pool } : harnessSelection(harness, effectiveMeta(state.meta)));
    const picker = await choices.licenseStep(harness, { meta: state.meta, engine: stored.engine, pool: stored.licensePool });
    // The license whose models the card shows: the one a turn would run on.
    const engine = resolveLicensePick({ harness, meta: state.meta, license: picker.selected }).engine;
    const previous = state.loadedEngine;
    state.loadedHarness = harness; state.loadedEngine = engine;
    const ui = teamsSettingsUi(stateId);
    const models = await choices.models(engine);
    // Keep the saved model and effort, or the ones chosen before the reload, while they still fit.
    const wanted = draft ? (engine === previous ? draft : {}) : engine === current.engine ? current.values : {};
    const savedModel = wanted.model && wanted.model !== 'default' && modelBelongsToEngine(wanted.model, engine) ? wanted.model : '';
    if (savedModel && !models.some(item => item.value === savedModel)) models.push({ value: savedModel, label: `Current: ${savedModel}` });
    // The efforts of the model the card shows (Default: the model this session then follows).
    const efforts = await choices.efforts(engine, savedModel);
    const savedEffort = efforts.includes(wanted.effort) ? wanted.effort : '';
    const licenses = await choices.anyLicenseStep(harnesses);
    const steps = licenses
      ? 'Licenses and models are shown only for the selected harness, efforts only for the selected model. After changing Harness, License or Model, use Load licenses and models, then choose model and effort and Apply to this session.'
      : 'Models are shown only for the selected harness, efforts only for the selected model. After changing Harness or Model, use Load models, then choose model and effort and Apply to this session.';
    const body = [summary, ...(notice ? [text(notice)] : []),
      text(`${steps} Changes apply to the next turn. Use /settings → General for conversation defaults.`),
      ui.choice('engine', 'Harness', harness, harnesses), ...licenseStepRows(ui, '', picker), ui.buttons([ui.execute(loadText(licenses), 'model.load')]),
      ui.choice('model', 'Model', savedModel || 'default', [{ label: 'Default model for selected engine', value: 'default' }, ...models]),
      ui.choice('effort', 'Effort', savedEffort || 'default', [{ label: 'Inherited default', value: 'default' }, ...efforts.map(value => ({ label: value, value }))])];
    // Apply names the same harness whose licenses and models were loaded into this card.
    return card('Session model', body, [ui.execute('Apply to this session', 'model.save', { engine: harness })]);
  }
  async function files(state, stateId, context, relative = '', page = 0, signal) {
    const listing = await listVisibleDirectory(context.root, normalizeRelativePath(relative), { page, pageSize: 12 });
    signal?.throwIfAborted();
    const body = [text(`Folder: /${listing.relative} — page ${listing.page + 1}/${listing.totalPages}`)];
    const visible = listing.entries.filter(item => item.accessible !== false);
    for (const file of visible) {
      // A file button carries its listing page so Back to files returns to the same page.
      const data = file.type === 'directory' ? { relative: file.relative } : { relative: file.relative, page: listing.page };
      body.push({ type: 'ActionSet', actions: [execute(`${file.type === 'directory' ? '📁' : '📄'} ${file.name}`.slice(0, 80), file.type === 'directory' ? 'files.browse' : 'files.download', stateId, data)] });
    }
    if (!visible.length) body.push(text('No visible files or folders on this page.'));
    // At most six actions: Teams renders no more than six on a card.
    const actions = [execute('Root', 'files.browse', stateId)];
    if (listing.relative) actions.push(execute('Parent folder', 'files.browse', stateId, { relative: parentRelative(listing.relative) }));
    actions.push(execute('Refresh', 'files.browse', stateId, { relative: listing.relative, page: listing.page }));
    if (listing.page) actions.push(execute('Previous', 'files.browse', stateId, { relative: listing.relative, page: listing.page - 1 }));
    if (listing.page + 1 < listing.totalPages) actions.push(execute('Next', 'files.browse', stateId, { relative: listing.relative, page: listing.page + 1 }));
    if (canEditChannelFiles(context.meta, { isAdminUser: context.userIsAdmin })) actions.push(execute('Upload files', 'files.upload', stateId, { relative: listing.relative, page: listing.page }));
    return card('Conversation files', body, actions);
  }
  async function fileDetails(state, relative, context, stateId, signal, page = 0) {
    signal?.throwIfAborted();
    const target = await resolveVisiblePath(context.root, relative, { kind: 'file' });
    // An in-conversation PREVIEW for an authorized requester, not an export: protected names stay
    // viewable here exactly as in the Slack explorer.
    const opened = await openConfinedFile(context.root, target.relative, { protectedNames: false });
    const isDocx = /\.docx$/i.test(target.relative);
    let bytes, documentText = null;
    try {
      // A .docx is read whole (bounded) so its body text can be extracted; other files only
      // need the first preview bytes.
      const whole = isDocx && opened.stat.size <= DOCX_MAX_FILE_BYTES;
      const buffer = Buffer.alloc(whole ? opened.stat.size : Math.min(PREVIEW_BYTES, opened.stat.size));
      const { bytesRead } = await opened.handle.read(buffer, 0, buffer.length, 0);
      bytes = buffer.subarray(0, bytesRead);
      if (whole) { try { documentText = docxText(bytes); } catch { /* falls back to download guidance */ } }
    } finally { await opened.handle.close(); }
    signal?.throwIfAborted();
    const body = [text(target.relative), text(formatFileSize(opened.stat.size))];
    const binary = /\.(?:pdf|docx?|xlsx?|pptx?|odt|ods|odp|zip|gz|7z|png|jpe?g|gif|webp|mp[34]|wav)$/i.test(target.relative)
      || bytes.some(byte => byte < 9 || (byte > 13 && byte < 32));
    if (documentText !== null) {
      // Read-only: formatting cannot survive a plain-text round trip, so a .docx never offers Edit.
      const shown = Buffer.from(documentText || '(No text in this document)').subarray(0, PREVIEW_BYTES).toString('utf8').replace(/\uFFFD$/, '');
      body.push(text('Text preview — formatting, images and layout are not shown. Download the file to open it in Word.'));
      body.push({ type: 'RichTextBlock', inlines: [{ type: 'TextRun', text: shown }] });
      if (Buffer.byteLength(documentText) > PREVIEW_BYTES) body.push(text(`Preview shows the first ${PREVIEW_BYTES.toLocaleString()} bytes of text; downloading returns the complete document.`));
    } else if (binary) body.push(text('This file has no text preview. Download it to open it in its application.'));
    else {
      body.push({ type: 'RichTextBlock', inlines: [{ type: 'TextRun', text: bytes.toString('utf8') || '(Empty file)', fontType: 'Monospace' }] });
      if (opened.stat.size > bytes.length) body.push(text(`Preview shows the first ${PREVIEW_BYTES.toLocaleString()} bytes; downloading returns the complete file.`));
    }
    const baseUrl = publicUrl();
    const input = { ...grant(state), baseUrl, relative: target.relative };
    const actions = baseUrl ? [link('Download file', createFileDownloadGrantUrl(input))] : [];
    if (!baseUrl) body.push(text('Set the gateway Public URL to enable downloads and browser editing.'));
    if (baseUrl && !binary && canEditChannelFiles(context.meta, { isAdminUser: context.userIsAdmin })) {
      try { const editable = await readEditableFile(context.root, target.relative, { maxChars: BROWSER_EDIT_MAX_CHARS, maxBytes: BROWSER_EDIT_MAX_BYTES, label: 'Browser editing' }); actions.push(link('Edit file', createFileEditorGrantUrl({ ...input, expectedHash: editable.hash }))); } catch { /* binary/protected/large files are download only */ }
    }
    actions.push(execute('Back to files', 'files.browse', stateId, { relative: target.relative.split('/').slice(0, -1).join('/'), page: listingPage(page) }));
    return card('File', body, actions);
  }
  const filesResponse = value => settingsDialogResponse(value, { title: 'Conversation files' });
  // Each opening gets its own private dialog state. A launcher (or reply-menu button) never
  // receives the window's contents, even on clients using legacy Submit elsewhere.
  async function openFilesDialog(state, signal) {
    const context = await authorize(grant(state), { connector, signal });
    signal?.throwIfAborted();
    const id = randomUUID();
    const dialog = { ...state, filesLauncher: false, filesDialog: true, inConversation: false,
      messageId: '', expires: now() + 15 * 60_000 };
    const result = filesResponse(state.selectedFile
      ? await fileDetails(dialog, state.relative, context, id, signal) : await files(dialog, id, context, state.relative, 0, signal));
    signal?.throwIfAborted();
    prune(); states.set(id, dialog);
    return result;
  }
  async function openSettingsDialog(state) {
    const id = randomUUID();
    const dialog = { ...state, settingsLauncher: false, settingsDialog: true, sharedSettings: false,
      inConversation: false, messageId: '', expires: now() + 15 * 60_000 };
    const result = settingsDialogResponse(await settings(dialog, id));
    prune(); states.set(id, dialog);
    return result;
  }
  // Reply-menu buttons hold no server state (reply-menu.js): the sealed fields name the
  // conversation, session and requester, Teams' own envelope names the clicker and conversation,
  // and the opened window re-authorizes the clicker exactly like /files, /secrets and /settings.
  async function openMenu(interaction, signal) {
    const fetch = { type: 'invoke', name: 'task/fetch' };
    if (interaction.invokeName !== 'task/fetch') throw new Error('Use the reply menu buttons.');
    const sealed = verifyMenuAction(interaction.action, interaction.data);
    if (!sealed || sealed.conversationId !== interaction.nativeConversationId) {
      return teamsCardErrorResponse(fetch, 403, 'Forbidden', 'This button belongs to a different conversation. Use the buttons under a reply in this conversation.');
    }
    const launching = LAUNCH_KINDS.includes(sealed.kind);
    if (!launching && sealed.authorId && sealed.authorId !== interaction.actorId) {
      return teamsCardErrorResponse(fetch, 403, 'Forbidden', 'These buttons belong to the person who asked. Send /files, /secrets or /settings here to open your own.');
    }
    const conversationId = `teams:${sealed.conversationId}`;
    // Automation, Dashboard and Call work for anyone with access, whoever asked: a sign-in link
    // minted for the person Teams says clicked (never the requester the button names), shown in a
    // window only they see. The shared rule decides whether that account may, and for Automation
    // whether the automation still lives here (gateway/dashboard-launch.ts, replyButtonLaunch); a
    // refusal is its plain sentence, and nothing is ever posted into the conversation.
    if (launching) {
      const launch = await launchFor({ kind: sealed.kind, platform: connector.platform, userId: interaction.actorId,
        conversationId, threadKey: sealed.sessionKey || '', connector, ...(sealed.automationId ? { automationId: sealed.automationId } : {}) });
      signal?.throwIfAborted();
      const words = LAUNCH_WORDS[sealed.kind] || LAUNCH_WORDS.dashboard;
      return settingsDialogResponse(launch.ok
        ? card(words.title, [text(words.text)], [link(words.link, launch.url)])
        : card(words.title, [text(launch.text)]), { title: words.title });
    }
    const entry = await getChannelEntry(conversationId);
    const meta = entry ? await getChannelMeta(entry.slug) : null;
    if (!entry || !meta) throw new Error('This conversation is not set up.');
    signal?.throwIfAborted();
    const state = { message: { conversationId, rawConversationId: sealed.conversationId, userId: interaction.actorId,
      threadKey: interaction.threadKey || '', isDM: Boolean(meta.isDM), raw: { tenantId: interaction.tenantId } },
      entry, meta, sessionKey: sealed.sessionKey || conversationId, deliveryId: sealed.conversationId,
      relative: sealed.relative, selectedFile: sealed.kind === 'file' };
    if (sealed.kind === 'files' || sealed.kind === 'file') return openFilesDialog(state, signal);
    return openSettingsDialog({ ...state, authorIsAdmin: await isAdmin(interaction.actorId), tab: sealed.kind === 'secrets' ? 'secrets' : 'general' });
  }
  // Message actions (the "…" menu on a message, message-actions.ts) open the same private files
  // and Variables windows as the reply menu, bound to the person who invoked them.
  const messageActions = createTeamsMessageActions({
    enqueue: input => {
      if (typeof connector.enqueueMessageAction !== 'function') throw new Error('Teams intake is not connected.');
      return connector.enqueueMessageAction(input);
    },
    openFiles: async state => {
      try { return await teamsRequest(signal => openFilesDialog(state, signal), { timeoutMs: fileInvokeTimeoutMs }); }
      catch {
        log.warn?.('[msteams] message-action files window failed or exceeded its response deadline');
        return teamsCardErrorResponse({ type: 'invoke', name: 'task/fetch' }, 504, 'Timeout', 'Files could not be opened. Close this window and try the action again, or send /files in the conversation. No file was changed.');
      }
    },
    openSettings: state => openSettingsDialog(state),
    now, log,
  });
  async function deliverCard(state, build) {
    const destination = state.message.rawConversationId;
    prune(); const id = randomUUID();
    state = { ...state, deliveryId: destination, inConversation: true, expires: now() + 15 * 60_000 };
    states.set(id, state);
    try {
      const payload = { card: await build(state, id), text: state.modelCommand ? 'Session model settings' : state.filesLauncher ? 'Conversation files' : 'Conversation settings' };
      // Persist before sending: an immediately clicked card must already have its reference.
      if (state.filesLauncher) recordTeamsFileLauncher(id, connector.botId, state, now());
      const posted = state.replyCard ? await state.replyCard(payload)
        : await connector.postCard({ conversationId: destination, threadKey: state.message.threadKey, ...payload });
      // A 2xx send is delivery. Teams often returns no activity id for channel-thread replies;
      // the card is visible regardless, so its reference must survive. Only in-place repaints
      // use the id, and each of those is skipped when it is empty.
      state.messageId = posted?.messageId || '';
      return posted;
    }
    catch (error) { states.delete(id); if (state.filesLauncher) forgetTeamsFileLauncher(id); throw error; }
  }
  async function shareFile({ channelId, slug, authorId, threadKey, relative }) {
    const parsed = parseConversationId(channelId);
    if (parsed.platform !== 'msteams' || !threadKey) throw new Error('A current Teams conversation is required.');
    if (!publicUrl()) throw new Error('Set the gateway Public URL to enable file downloads.');
    const context = await authorize({ channelId, slug, ownerId: authorId }, { connector });
    const target = await resolveVisiblePath(context.root, relative, { kind: 'file' });
    const state = { message: { conversationId: channelId, rawConversationId: parsed.id, userId: authorId, threadKey },
      entry: { slug }, sessionKey: threadKey, relative: target.relative, selectedFile: true, filesLauncher: true };
    return deliverCard(state, (_state, id) => filesLauncher(id, true));
  }
  async function onCommand(args) {
    const { message, reply } = args;
    if (message.trigger === 'reaction') return false;
    if (await background.command(args)) return true;
    const topic = /^\/help\s+(\S+)\s*$/i.exec(message.text.trim());
    if (topic) {
      await reply(teamsHelpTopicText(topic[1], getMentionReactions('msteams'))
        || `There is no help topic \`${topic[1].replace(/[^\w-]/g, "").slice(0, 40)}\`. Topics: ${TEAMS_HELP_TOPICS.map(id => `\`${id}\``).join(', ')}. Send \`/help\` for the guide.`);
      return true;
    }
    if (message.text.trim().toLowerCase() === '/help') {
      if (args.replyCard) {
        try {
          await args.replyCard({ card: createTeamsHelpCard(getMentionReactions('msteams')), text: 'Teams help' });
          return true;
        } catch { /* Keep the full, spaced guide available if native card delivery fails. */ }
      }
      await reply(teamsHelpText(getMentionReactions('msteams')));
      return true;
    }
    if (message.text.trim().toLowerCase() === '/model') {
      try {
        const recipient = message.raw?.activity?.recipient?.id;
        if (recipient && connector.botId && recipient !== connector.botId) throw new Error('This command is addressed to a different bot.');
        await deliverCard({ ...args, modelCommand: true }, modelCard);
      }
      catch (error) { await reply(`${error.message} You can change this session with /model <harness> <model|default>, /license and /effort <level|default>.`); }
      return true;
    }
    const match = /^\/(settings|files|secrets|sendfile)(?:\s+(.*))?$/is.exec(message.text.trim());
    if (!match) return false;
    try {
      const command = match[1].toLowerCase();
      const recipient = message.raw?.activity?.recipient?.id;
      if (recipient && connector.botId && recipient !== connector.botId) {
        throw new Error('This command is addressed to a different bot. Check the Teams app registration and messaging endpoint.');
      }
      if (command === 'sendfile' && message.isDM) {
        if (!match[2]?.trim()) throw new Error('Use /sendfile followed by a workspace-relative file path.');
        await consent.send({ ...args, relative: normalizeRelativePath(match[2].trim()) });
        await reply('Accept or decline the file in this conversation.');
        return true;
      }
      const fileCommand = ['files', 'sendfile'].includes(command);
      if (command === 'sendfile' && !match[2]?.trim()) throw new Error('Use /sendfile followed by a workspace-relative file path.');
      const relative = fileCommand ? normalizeRelativePath(match[2]?.trim() || '') : '';
      await deliverCard({ ...args, settingsLauncher: !fileCommand, filesLauncher: fileCommand,
        relative, selectedFile: command === 'sendfile', tab: command === 'secrets' ? 'secrets' : 'general' },
        async (state, id) => {
          const context = await authorize(grant(state), { connector });
          if (fileCommand) {
            if (state.selectedFile) await resolveVisiblePath(context.root, relative, { kind: 'file' });
            return filesLauncher(id, state.selectedFile);
          }
          return settingsLauncher(id, state.entry.name);
        });
    } catch (error) { await reply(error.message); }
    return true;
  }
  const dispatchInvoke = createTeamsInteractionHandler({ dispatch: async (interaction, { signal, messageAction = false } = {}) => {
    signal?.throwIfAborted();
    const taskInvoke = ['task/fetch', 'task/submit'].includes(interaction.invokeName);
    if (taskInvoke && !['settings.', 'files.', 'menu.'].some(prefix => interaction.action.startsWith(prefix))) throw new Error('Unsupported dialog action.');
    if (interaction.action.startsWith('menu.')) return openMenu(interaction, signal);
    // Settings, files and model windows hold their state here; every other card click is the router's.
    if (!/^(settings|files|model)\./.test(interaction.action)) return routeTeamsCardClick(interaction, { respond: response, connector, routes: cardRoutes, route });
    prune(); let state = states.get(interaction.data.stateId);
    if (!state && interaction.invokeName === 'task/fetch' && interaction.action === 'files.open') {
      const restored = inspectTeamsFileLauncher(interaction.data.stateId, connector.botId, now());
      state = restored.state;
      if (!state) {
        // Reasons are fixed constants; never log opaque references, identities or card contents.
        log.warn?.(`[msteams] file launcher unavailable: ${restored.reason}`);
        const message = restored.reason === 'expired' ? 'This file button expired after 15 minutes.'
          : restored.reason === 'missing-reference' ? 'This file button did not include a valid reference.'
            : 'This file button is no longer available.';
        return teamsCardErrorResponse({ type: 'invoke', name: 'task/fetch' }, 410, 'Gone', `${message} Close this window, send /files in the original conversation and use the new Open files button.`);
      }
    }
    if (!state || state.message.userId !== interaction.actorId || state.deliveryId !== interaction.nativeConversationId) throw new Error('These controls expired or belong to a different conversation/user. Reopen them.');
    // A window answers only the transport that opened it: a message action's window its
    // composeExtension submits, a /files or /settings window its task submits.
    if (Boolean(state.messageAction) !== messageAction || (messageAction && !state.filesDialog && !state.settingsDialog)) throw new Error('Use the window this action opened.');
    const tenantId = state.message.raw?.tenantId;
    if ((state.settingsLauncher || state.settingsDialog || state.filesLauncher || state.filesDialog) && tenantId && interaction.tenantId !== tenantId) throw new Error('These controls belong to another tenant.');
    if (state.filesLauncher) {
      if (interaction.invokeName !== 'task/fetch' || interaction.action !== 'files.open') throw new Error('Open the files window first.');
      return openFilesDialog(state, signal);
    }
    if (state.settingsLauncher) {
      if (interaction.invokeName !== 'task/fetch' || interaction.action !== 'settings.open') throw new Error('Open the settings window first.');
      return openSettingsDialog(state);
    }
    if (state.settingsDialog && (interaction.invokeName !== 'task/submit' || !interaction.action.startsWith('settings.'))) throw new Error('Use the settings window.');
    if (state.filesDialog && (interaction.invokeName !== 'task/submit' || !interaction.action.startsWith('files.'))) throw new Error('Use the files window.');
    if (taskInvoke && !state.settingsDialog && !state.filesDialog) throw new Error('Invalid dialog window.');
    if (interaction.action.startsWith('settings.') && !state.settingsDialog) throw new Error('Open the settings window first.');
    if (interaction.action.startsWith('files.') && !state.filesDialog) throw new Error('Open the files window first.');
    if (interaction.action.startsWith('settings.')) {
      const release = await acquireKeyedLock('teams-settings-card', interaction.data.stateId);
      try {
        prune();
        if (states.get(interaction.data.stateId) !== state) throw new Error('These controls expired. Reopen them.');
        const ctx = createTeamsSettingsContext(state, { connector, authorize, batch: true });
        const updated = await handleTeamsSettings(interaction.action, interaction.data, ctx, interaction.data.stateId);
        if (state.settingsDialog) return settingsDialogResponse(updated);
        // Updating the bot's stored card works for both Execute and Submit clients and avoids
        // depending on the client's user-specific Execute response replacing a shared message.
        if (state.inConversation && state.messageId) await connector.updateCard({ conversationId: state.deliveryId,
          messageId: state.messageId, card: updated, text: 'Conversation settings' });
        return response(updated);
      } finally { release(); }
    }
    const context = await authorize(grant(state), { connector, signal });
    signal?.throwIfAborted();
    state.meta = context.meta; state.authorIsAdmin = context.userIsAdmin;
    if (interaction.action === 'files.browse') return filesResponse(await files(state, interaction.data.stateId, context, interaction.data.relative || '', Number(interaction.data.page) || 0, signal));
    const repaintModel = async updated => {
      if (state.inConversation && state.messageId) await connector.updateCard({ conversationId: state.deliveryId,
        messageId: state.messageId, card: updated, text: 'Session model settings' });
      return response(updated);
    };
    const offeredHarness = async harness => {
      if (typeof harness !== 'string' || !harness || harness.length > 64) throw new Error('Choose a harness first.');
      if (!(await modelChoices(state).harnesses()).some(item => item.value === harness)) throw new Error('Choose an enabled harness.');
    };
    if (interaction.action === 'model.load') {
      const { engine: harness, model: draftModel, effort } = interaction.data;
      await offeredHarness(harness);
      // A license step left over from another harness says nothing about this one.
      const pick = harness === state.loadedHarness ? pickOf(licenseInput(interaction.data), state.meta) : null;
      return repaintModel(await modelCard(state, interaction.data.stateId, { harness, pick, draft: { model: String(draftModel || ''), effort: String(effort || '') } }));
    }
    if (interaction.action === 'model.save') {
      if (!state.loadedHarness || !state.loadedEngine || typeof interaction.data.engine !== 'string') throw new Error('Reopen /model.');
      const harness = interaction.data.engine;
      // Apply must name the harness whose licenses and models the card shows. A changed Harness
      // without a reload loads them instead of saving a choice made from the other harness's lists.
      if (harness !== state.loadedHarness) {
        await offeredHarness(harness);
        const choices = modelChoices(state), licenses = await choices.anyLicenseStep(await choices.harnesses());
        return repaintModel(await modelCard(state, interaction.data.stateId, { harness, draft: {},
          notice: `Harness changed, so its ${licenses ? 'licenses and ' : ''}models were loaded and nothing was saved. Choose a model and effort, then Apply.` }));
      }
      if (['model', 'effort'].some(field => typeof interaction.data[field] !== 'string' || !interaction.data[field] || interaction.data[field].length > 128)) throw new Error('Select a model and effort before applying.');
      const input = licenseInput(interaction.data), pick = pickOf(input, state.meta);
      // No license step on the card: the harness alone is the choice, and its models are the loaded ones.
      const engine = pick ? pick.engine : state.loadedEngine;
      const model = interaction.data.model === 'default' ? '' : String(interaction.data.model || ''), effort = interaction.data.effort === 'default' ? '' : String(interaction.data.effort || '');
      await offeredHarness(harness);
      const inheritedModel = effectiveMeta(state.meta).model;
      const actualModel = model || (modelBelongsToEngine(inheritedModel, engine) ? inheritedModel : '') || getDefaultModel(engine);
      if ((model && !modelBelongsToEngine(model, engine)) || (effort && !effortsForModel(engine, actualModel).includes(effort))) {
        // The model list on the card belongs to the license that was loaded. Another license
        // that cannot run this choice gets its own list instead of an error.
        if (engine === state.loadedEngine) throw new Error('Select a compatible enabled harness, model, and effort.');
        return repaintModel(await modelCard(state, interaction.data.stateId, { harness, pick, draft: {},
          notice: 'License changed, so its models were loaded and nothing was saved. Choose a model and effort, then Apply.' }));
      }
      if (states.get(interaction.data.stateId) !== state) throw new Error('These settings were already submitted. Reopen the controls.');
      states.delete(interaction.data.stateId);
      const replies = [];
      const command = async (value, extra = {}) => state.controls.command({ ...state, ...extra, slug: state.entry.slug, message: { ...state.message, text: value }, reply: async value => replies.push(value) });
      // The license step chosen on the card travels beside the harness word; without one this is
      // a bare harness pick, as when it is typed.
      await command(`/model ${harness} ${model || 'default'}`, { picked: pick ? { license: input.license, also: input.also.split(',').map(id => id.trim()).filter(Boolean) } : null });
      // A busy-lane refusal must not be followed by another mutation.
      if (replies.at(-1)?.startsWith(SESSION_RUNTIME_SAVED)) await command(`/effort ${effort || 'default'}`);
      return repaintModel(card('Session settings', replies.map(text)));
    }
    const relative = normalizeRelativePath(interaction.data.relative || '');
    if (interaction.action === 'files.download') {
      return filesResponse(await fileDetails(state, relative, context, interaction.data.stateId, signal, interaction.data.page));
    }
    const baseUrl = publicUrl(); if (!baseUrl) throw new Error('Set the gateway Public URL before opening browser files.');
    const input = { ...grant(state), baseUrl, relative };
    if (interaction.action === 'files.upload') {
      if (!canEditChannelFiles(context.meta, { isAdminUser: context.userIsAdmin })) throw new Error('This conversation is read-only for you.');
      // The destination is the folder the user was browsing in this window; name the real one.
      const destination = await resolveVisiblePath(context.root, relative, { kind: 'directory' });
      signal?.throwIfAborted();
      return filesResponse(card('Upload files', [text(`Destination: /${destination.relative}`),
        text('Open the uploader to choose files or a folder in the browser. Come back here and select Refresh to see them.')], [
        link('Open uploader', createFileUploadGrantUrl({ ...input, relative: destination.relative })),
        execute('Back to files', 'files.browse', interaction.data.stateId, { relative: destination.relative, page: listingPage(interaction.data.page) }),
      ]));
    }
    throw new Error('Unsupported Teams action.');
  } });
  async function onInvoke(activity) {
    if (activity.recipient?.id && connector.botId && activity.recipient.id !== connector.botId) {
      if (['task/fetch', 'task/submit'].includes(activity.name) || isTeamsMessageActionInvoke(activity)) return teamsCardErrorResponse(activity, 403, 'Forbidden', 'Reopen settings with the bot installed in this conversation.');
      return response(card('Bot registration mismatch', [text('Reopen settings with the bot installed in this channel. An administrator must check its Teams app registration and messaging endpoint.')]));
    }
    if (activity.type === 'invoke' && activity.name === 'fileConsent/invoke') return consent.handle(activity);
    // A window a message action opened submits as composeExtension/submitAction rather than
    // task/submit. Its files/settings steps are the same dialog steps, held to the same dialog
    // state (actor, conversation, tenant, expiry); the action's own steps belong to its module.
    let messageActionWindow = false;
    if (isTeamsMessageActionInvoke(activity)) {
      if (!/^(files|settings)\./.test(messageActionVerb(activity))) {
        try { return await messageActions.handle(activity); }
        catch { return teamsCardErrorResponse(activity, 500, 'InternalServerError', 'Action could not be completed. Open it from the message again.'); }
      }
      activity = { ...activity, name: 'task/submit' };
      messageActionWindow = true;
    }
    let boundedFileRead = false;
    if (activity.type === 'invoke' && ['task/fetch', 'task/submit'].includes(activity.name)) {
      try { boundedFileRead = ['files.open', 'files.browse', 'files.download', 'menu.files', 'menu.file'].includes(normalizeTeamsInteraction(activity).action); } catch { /* normal parser returns the safe error */ }
    }
    let result;
    if (boundedFileRead) {
      // Only read-only file dialogs have this deadline. Never abandon settings/approval
      // mutations while an external write might still be in progress.
      try {
        result = await teamsRequest(signal => dispatchInvoke(activity, { signal, messageAction: messageActionWindow }), { timeoutMs: fileInvokeTimeoutMs });
      } catch {
        log.warn?.('[msteams] read-only file dialog exceeded its response deadline');
        return teamsCardErrorResponse(activity, 504, 'Timeout', 'Files could not be opened in time. Close this window, send /files in the original conversation and try the new Open files button. No file was changed.');
      }
    } else result = await dispatchInvoke(activity, { messageAction: messageActionWindow });
    // Legacy Submit is a message activity: HTTP response cards are ignored by Teams clients.
    // Model cards update inside their authorized dispatcher; file/settings dialogs accept only
    // task invokes and never publish their contents through a legacy message replacement.
    if (activity.type === 'message' && result.body?.type === 'application/vnd.microsoft.card.adaptive') {
      return { status: 200, body: {} };
    }
    // A message-extension window answers with another window, never a dialog's plain message.
    if (messageActionWindow && result.body?.task?.type === 'message') {
      return teamsCardErrorResponse({ type: 'invoke', name: 'composeExtension/submitAction' }, 400, 'BadRequest', String(result.body.task.value || 'Action could not be completed.'));
    }
    return result;
  }
  return { onCommand, onInvoke, shareFile, queueNotice: queue.notice, harnessSwitch, conversation, stop() { states.clear(); consent.stop(); } };
}
