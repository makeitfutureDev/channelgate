// Teams' conversation settings console. The opaque card state owns conversation/session authority;
// submitted fields are values only. Runtime previews retain validated drafts, never authority
// fields or credentials, until the owner applies a complete scope.
//
// `batch` (Teams' private settings window) collects every editable section's changes as pending
// drafts with ONE Save area per section — Apply to channel / Apply to thread / Discard — in a
// compact full-width layout (settings-layout.js). Without it (Google Chat's public cards) every
// control saves as it always did.
import { randomUUID } from 'node:crypto';
import { getChannelMeta, isAdmin, isApproved } from '../../config/store.js';
import { isAuthorized } from '../../gateway/modes.js';
import { commitChannelSettingsChange } from '../../config/channel-settings-service.ts';
import { namedMembersNote } from '../../config/named-members.ts';
import { listForChannel, countEnabledForChannel, updateSchedule, deleteSchedule } from '../../config/schedules.js';
import { getScheduleMaxPerChannel } from '../../config/settings.js';
import { logEvent } from '../../util/logger.js';
import { nextCronRun } from '../../util/cron.js';
import { zonedStamp, daemonTimeZone } from '../../util/timezone.js';
import { resolveResumeSession } from '../../gateway/resume-session.ts';
import { effectiveMeta } from '../../gateway/run.js';
import { describeSelectionText } from '../../gateway/license-pool.js';
import { renderGeneral, handleGeneral, captureGeneralDraft, generalPending } from './settings-general.js';
import { renderCatalogPage, handleCatalogAction } from './settings-catalog.js';
import { renderDraftPage, handleDraftAction, pendingCount } from './settings-drafts.js';
import { renderAutomations, handleAutomations, automationPending } from './settings-automations.js';
import { teamsSettingsCard } from './settings-layout.js';
import { redactSecretValues } from '../../util/redact.js';

export const TEAMS_SETTINGS_PAGES = Object.freeze([
  ['general', 'General'], ['secrets', 'Variables'], ['mcp', 'MCPs'],
  ['skills', 'Skills'], ['automations', 'Automations'], ['resume', 'Resume'],
]);
// A surface may supply its own page set as [id, title, source, part]: `source` is the shared page
// that renders it (and the id the shared handlers store in `state.tab`), `part` a slice of it.
// Without one, every surface gets the six pages above, each its own source.
const pagesOf = ctx => ctx.pages || TEAMS_SETTINGS_PAGES;
const sourceOf = entry => entry[2] || entry[0];
const validPage = (ctx, page) => pagesOf(ctx).some(entry => entry[0] === page || sourceOf(entry) === page);
// The page to show: an exact id, else the page already on screen when it renders the stored
// source (an Access change must not jump to Agent), else the first page of that source.
function currentPage(ctx) {
  const pages = pagesOf(ctx), tab = ctx.state.tab;
  const shown = pages.find(entry => entry[0] === ctx.state.shownPage);
  return pages.find(entry => entry[0] === tab) || [shown, ...pages].find(entry => entry && sourceOf(entry) === tab) || pages[0];
}
const text = value => ({ type: 'TextBlock', text: String(value).slice(0, 2400), wrap: true });

export function teamsSettingsUi(stateId) {
  const execute = (title, verb, data = {}, associatedInputs = 'auto') => {
    const payload = { ...data, cgAction: verb, stateId };
    return { type: 'Action.Execute', title: String(title).slice(0, 80), verb, data: payload, associatedInputs,
      fallback: { type: 'Action.Submit', title: String(title).slice(0, 80), data: payload, associatedInputs } };
  };
  return {
    text, execute,
    heading: value => ({ ...text(value), weight: 'Bolder', separator: true }),
    buttons: actions => ({ type: 'ActionSet', actions }),
    choice: (id, label, value, choices) => ({ type: 'Input.ChoiceSet', id, label, style: 'compact',
      value: String(value ?? ''), choices: choices.map(item => ({ title: String(item.title || item.label || item.value).slice(0, 100), value: String(item.value) })) }),
    input: (id, label, value = '') => ({ type: 'Input.Text', id, label, value: String(value), maxLength: 8000,
      // Teams supports client-side masking as an extension to the Adaptive Card input style.
      ...(['variableValue', 'composioToken', 'makeToolboxKey', 'personalComposioToken', 'imapPassword', 'smtpPassword'].includes(id) ? { style: 'password' } : {}) }),
  };
}

export function createTeamsSettingsContext(state, { connector, authorize, source = 'teams_settings', surfaceLabel = 'Teams', listMembers = null, isHumanMember = null, publicCredentials = false, pages = null, renderPage = null, batch = false }) {
  const context = { state, connector, source, surfaceLabel, listMembers, isHumanMember, publicCredentials, pages, renderPage, batch: batch === true && state.sharedSettings !== true, ownerId: state.message.userId,
    channelId: state.message.conversationId, sessionKey: state.sessionKey, entry: state.entry, meta: state.meta,
    isShared: state.sharedSettings === true };
  context.authorize = async () => {
    const fresh = await authorize({ channelId: context.channelId, slug: state.entry.slug, ownerId: context.ownerId }, { connector });
    // Roles/policy may have changed during the roster request. Read them again after it returns.
    const persisted = await getChannelMeta(state.entry.slug);
    const userIsAdmin = await isAdmin(context.ownerId);
    const userIsApproved = await isApproved(context.ownerId);
    const meta = persisted || fresh.meta;
    if (!meta || !isAuthorized(meta, context.ownerId, Boolean(meta.isDM), { isAdminUser: userIsAdmin, isApprovedUser: userIsApproved })) {
      throw new Error('Your access to these settings has changed.');
    }
    Object.assign(context, { meta, entry: fresh.entry || state.entry, userIsAdmin, userIsApproved, members: fresh.members });
    state.meta = meta;
    return context;
  };
  context.patch = async updater => {
    const fresh = await context.authorize();
    // The audited write is the shared one (config/channel-settings-service.ts). `admit` runs inside
    // its write transaction: the person is authorized again against the record stored right then.
    // What a tightening of the access did to the named members (people taken off the list, the
    // person who saved named so they keep access) is the write's own result; the access handlers
    // append it to their notice as `context.namedMembersNote`, the sentence every door uses.
    context.namedMembersNote = '';
    const committed = await commitChannelSettingsChange({ channelId: context.channelId, slug: state.entry.slug,
      actor: context.ownerId, source: context.source,
      admit: current => {
        if (!current || !isAuthorized(current, context.ownerId, Boolean(current.isDM), {
          isAdminUser: fresh.userIsAdmin, isApprovedUser: fresh.userIsApproved,
        })) throw new Error('Your access to these settings has changed.');
        return current;
      },
      patch: current => typeof updater === 'function' ? updater(current, fresh) : updater });
    if (committed) await committed.audit();
    const after = committed ? committed.settings : null;
    context.namedMembersNote = namedMembersNote(committed);
    context.meta = after; state.meta = after;
    return after;
  };
  return context;
}

function automations(ctx, ui, title = 'Automations') {
  const rows = listForChannel(ctx.channelId);
  const pages = Math.max(1, Math.ceil(rows.length / 12));
  const page = Math.min(Math.max(0, Number.isSafeInteger(ctx.state.automationPage) ? ctx.state.automationPage : 0), pages - 1);
  const body = [ui.heading(title), ui.text(`${rows.length} automations — page ${page + 1}/${pages}. Times are shown in ${daemonTimeZone()}. Ask the agent to create a task or reminder.`)];
  for (const row of rows.slice(page * 12, (page + 1) * 12)) {
    const next = row.runAt || (row.enabled && row.cron ? nextCronRun(row.cron) : null);
    body.push(ui.heading(String(row.description || row.loopReason || row.prompt || row.id).slice(0, 120)),
      ui.text(`${row.loop ? 'Loop' : row.kind === 'reminder' ? 'Reminder' : 'Task'} · ${row.enabled ? 'On' : 'Paused'}${row.cron ? ` · ${row.cron}` : ''}${next ? ` · Next: ${zonedStamp(next)}` : ''}${row.loop ? ` · Ticks remaining: ${row.ticksRemaining ?? '—'}` : ''}`),
      ui.text(`Creator: ${String(row.createdBy || 'Unknown').slice(0, 100)} · Last status: ${String(row.lastStatus || 'Not run yet').slice(0, 120)}`));
    const actions = [];
    if (!row.loop && !row.once && !row.runAt) actions.push(ui.execute(row.enabled ? 'Pause' : 'Resume', 'settings.automation.toggle', { id: row.id, enabled: !row.enabled }, 'none'));
    actions.push(ui.execute(row.loop ? 'Stop loop' : row.once || row.runAt ? 'Cancel' : 'Delete', 'settings.automation.delete', { id: row.id }, 'none'));
    body.push(ui.buttons(actions));
  }
  if (!rows.length) body.push(ui.text('No automations for this conversation.'));
  const actions = [];
  if (page) actions.push(ui.execute('Previous', 'settings.automation.page', { page: page - 1 }, 'none'));
  if (page + 1 < pages) actions.push(ui.execute('Next', 'settings.automation.page', { page: page + 1 }, 'none'));
  return { body, actions };
}

// The harness — and, where it has several here, the license — a session was started on.
const ranOn = (ctx, engine) => describeSelectionText({ engine, meta: ctx.meta }) || engine || '';
const PICKER_NOTE = 'The native pickers do not list sessions started from chat: Claude\'s /resume skips "claude -p" sessions, and Codex shows them only with "codex resume --include-non-interactive". Resume by id with the commands above.';
async function resume(ctx, ui, part) {
  if (part === 'commands') return resumeCommands(ctx, ui);
  const current = await resolveResumeSession({ entry: ctx.entry, meta: effectiveMeta(ctx.meta), isAdminAuthor: ctx.userIsAdmin && !ctx.isShared }, ctx.sessionKey);
  const body = [ui.heading('Resume Session')];
  if (!current.command) body.push(ui.text(current.sessionId && ctx.isShared
    ? 'This session has a private administrator runtime. Open Resume in authenticated settings.'
    : current.inThread ? 'This session has not run a turn yet.' : 'Open settings from the session you want to resume.'));
  else body.push(ui.text(`Harness: ${ranOn(ctx, current.engine)}`), ui.text(`Session: ${current.sessionId}`), ui.text(`Folder: ${current.workDir}`),
    { ...ui.input('resumeCommand', 'Copy terminal command', current.command), isMultiline: true });
  return { body, actions: [] };
}

// Slack's Diagnostics page: the session facts, then BOTH ways into it, each labelled with where
// it runs — the wrapped command for the gateway machine and the bare one for a shell already
// inside the conversation's container.
async function resumeCommands(ctx, ui) {
  const current = await resolveResumeSession({ entry: ctx.entry, meta: effectiveMeta(ctx.meta), isAdminAuthor: ctx.userIsAdmin && !ctx.isShared }, ctx.sessionKey);
  const body = [ui.heading('Resume this thread')];
  if (!current.inThread) body.push(ui.text('Open settings from the session you want to resume in a terminal.'));
  else if (!current.sessionId) body.push(ui.text('This session has not run a turn yet. Send it a message first, then open Diagnostics again.'));
  else {
    body.push(ui.text(`Harness: ${ranOn(ctx, current.engine) || 'unknown'} · Session: ${current.sessionId}${current.runtimeScope ? ` · ${current.runtimeScope} runtime` : ''}`), ui.text(`Folder: ${current.workDir || '—'}`));
    const host = current.hostCommand, shell = current.shellCommand;
    if (!host && !shell) body.push(ui.text('This session belongs to the conversation\'s administrator runtime. Ask an admin for its resume command.'));
    else {
      if (host) body.push({ ...ui.input('resumeHostCommand', 'On the gateway machine', host), isMultiline: true },
        ui.text('Run it in a terminal on the gateway host as the gateway\'s own user. It opens the conversation\'s container and resumes the session inside it.'));
      if (shell) body.push({ ...ui.input('resumeCommand', host ? 'Inside the container' : 'In a terminal', shell), isMultiline: true },
        ui.text(host ? 'Run it from a shell that is already inside this conversation\'s container: an SSH session into it, or VS Code attached to it.'
          : 'Run it in a terminal on the gateway machine as the gateway\'s own user.'));
      body.push(ui.text(PICKER_NOTE));
    }
  }
  return { body, actions: [] };
}

const pendingBySection = ctx => ({ general: generalPending(ctx), secrets: pendingCount(ctx, 'secrets'), mcp: pendingCount(ctx, 'mcp'),
  skills: pendingCount(ctx, 'skills'), automations: automationPending(ctx), resume: 0 });

async function buildBatchSettings(ctx, stateId, ui) {
  const page = (TEAMS_SETTINGS_PAGES.find(([id]) => id === ctx.state.tab) || TEAMS_SETTINGS_PAGES[0])[0];
  ctx.state.tab = page; ctx.state.shownPage = page;
  const content = page === 'general' ? await renderGeneral(ctx, ui, { batch: true })
    : page === 'automations' ? renderAutomations(ctx, ui)
      : page === 'resume' ? await resume(ctx, ui)
        : await renderDraftPage(page, ctx, ui);
  const pending = pendingBySection(ctx);
  // Leaving General carries its inputs along, so its unsaved choices stay pending; the other pages
  // stage explicitly and their navigation submits nothing.
  const tabs = TEAMS_SETTINGS_PAGES.map(([id, title]) => ui.execute(`${id === page ? '✓ ' : ''}${title}${id !== page && pending[id] ? ` (${pending[id]})` : ''}`,
    'settings.page', { page: id }, page === 'general' ? 'auto' : 'none'));
  return teamsSettingsCard({ ui, tabs, content,
    title: 'Channel settings',
    subtitle: `${ctx.entry.name || 'This conversation'}${ctx.sessionKey ? ' · opened from a thread' : ''} · changes apply to the next turn`,
    notice: ctx.state.notice,
    pendingElsewhere: TEAMS_SETTINGS_PAGES.filter(([id]) => id !== page && pending[id]).map(([id, title]) => `${title} (${pending[id]})`) });
}

export async function buildTeamsSettings(ctx, stateId) {
  const ui = teamsSettingsUi(stateId);
  if (ctx.batch) return buildBatchSettings(ctx, stateId, ui);
  const entry = currentPage(ctx), page = entry[0], shared = sourceOf(entry), part = entry[3];
  ctx.state.tab = page; ctx.state.shownPage = page;
  const content = await ctx.renderPage?.(shared, ctx, ui)
    || (shared === 'general' ? await renderGeneral(ctx, ui, { part })
      : shared === 'automations' ? automations(ctx, ui, entry[1])
        : shared === 'resume' ? await resume(ctx, ui, part)
          : await renderCatalogPage(shared, ctx, ui));
  const tabs = pagesOf(ctx).map(([id, title]) => ui.execute(id === page ? `• ${title}` : title, 'settings.page', { page: id }, 'none'));
  // One action per column keeps all six tabs on one line without relying on the
  // host's per-ActionSet action limit or alignment. Form actions keep their host layout.
  const navigation = { type: 'ColumnSet', horizontalAlignment: 'Center',
    columns: tabs.map(action => ({ type: 'Column', width: 'auto', spacing: 'Small', items: [ui.buttons([action])] })) };
  return { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
    body: [ui.heading('Channel settings'), ui.text(`Settings for ${ctx.entry.name || 'this conversation'}. Changes apply to the next turn.`),
      ...(ctx.isShared ? [ui.text('These controls belong to the person who opened them. Other members can open their own /settings.')] : []),
      navigation,
      ...(ctx.state.notice ? [ui.text(ctx.state.notice)] : []), ...content.body], actions: content.actions || [] };
}

// Staging a change writes nothing, so only immediate writes ask for a confirmation.
const destructive = (action, data, ctx) => !action.startsWith('settings.draft.') && !(ctx.batch && action.startsWith('settings.automation.'))
  && (action.endsWith('.remove') || action.endsWith('.delete') || action === 'settings.thread.reset'
  || (['settings.cloud.toggle', 'settings.skills.toggle'].includes(action) && data.activate === false));
const confirmationFields = new Set(['scope', 'variableScope', 'emailScope', 'name', 'id', 'key', 'engine', 'activate', 'connection', 'field']);
function confirmationDetails(action, data, ctx) {
  const name = String(data.name || data.key || '').slice(0, 100);
  if (action === 'settings.variable.remove') return `Remove the ${data.variableScope} variable ${name}?`;
  if (action === 'settings.email.remove') return data.emailScope === 'personal' ? `Remove your personal email account ${name}?` : `Remove the email account ${name} from this conversation?`;
  if (action === 'settings.connections.remove') return `Disconnect the ${data.connection} connection for this conversation?`;
  if (action === 'settings.personal.remove') return `Disconnect your personal ${data.connection} connection?`;
  if (action === 'settings.thread.reset') return 'Clear this session’s harness, model and effort overrides?';
  if (action === 'settings.automation.delete') {
    const row = listForChannel(ctx.channelId).find(item => item.id === data.id);
    if (!row) throw new Error('This automation is no longer in this conversation.');
    return `Remove automation: ${String(row.description || row.loopReason || row.prompt || row.id).slice(0, 120)}?`;
  }
  return `Deactivate ${name} for this conversation?`;
}

// Batch staging and Apply refuse with a reason the person can act on ("needs a fixed destination",
// "changed while you were editing"). It is shown as a notice on the re-authorized card — never for a
// caller who lost access — with every submitted and staged string removed, so no value is echoed.
const BATCH_ACTIONS = ['settings.draft.', 'settings.automation.', 'settings.general.'];
const SECRET_FIELDS = new Set(['value', 'variableValue', 'composioToken', 'makeToolboxKey', 'personalComposioToken', 'imapPassword', 'smtpPassword']);
// Every string under a credential-bearing key, at any depth (submitted inputs, staged intents).
const secretStrings = value => Array.isArray(value) ? value.flatMap(secretStrings)
  : value && typeof value === 'object' ? Object.entries(value).flatMap(([key, item]) => SECRET_FIELDS.has(key) && typeof item === 'string' ? [item] : secretStrings(item)) : [];

export async function handleTeamsSettings(action, data, ctx, stateId) {
  if (!ctx.batch || !(BATCH_ACTIONS.some(prefix => action.startsWith(prefix)) || action === 'settings.runtime.apply')) return handleSettingsAction(action, data, ctx, stateId);
  try {
    return await handleSettingsAction(action, data, ctx, stateId);
  } catch (error) {
    await ctx.authorize();
    const reason = redactSecretValues(String(error?.message || 'This change could not be saved.'), secretStrings([data, ctx.state.drafts]));
    ctx.state.notice = `Not saved: ${reason.slice(0, 400)} Nothing was written.`;
    return buildTeamsSettings(ctx, stateId);
  }
}

async function handleSettingsAction(action, data, ctx, stateId) {
  const ui = teamsSettingsUi(stateId);
  await ctx.authorize();
  if (ctx.isShared && action.startsWith('settings.variable.') && data.variableScope !== 'channel') {
    throw new Error('Personal and organization variables require authenticated settings.');
  }
  if (action === 'settings.page') {
    if (!validPage(ctx, data.page)) throw new Error('Unknown settings page.');
    if (ctx.batch && ctx.state.tab === 'general' && data.page !== 'general') await captureGeneralDraft(data, ctx);
    ctx.state.tab = data.page; ctx.state.notice = ''; ctx.state.confirmation = null;
    return buildTeamsSettings(ctx, stateId);
  }
  if (action === 'settings.confirm.cancel') {
    ctx.state.confirmation = null;
    return buildTeamsSettings(ctx, stateId);
  }
  if (action === 'settings.confirm') {
    const pending = ctx.state.confirmation;
    if (!pending || pending.token !== data.token) throw new Error('This confirmation is no longer available.');
    ctx.state.confirmation = null; // Consume before applying; replay can never apply twice.
    action = pending.action; data = pending.data; ctx.confirmed = true;
  } else if (destructive(action, data, ctx)) {
    const details = confirmationDetails(action, data, ctx);
    const token = randomUUID();
    ctx.state.confirmation = { token, action, data: Object.fromEntries(Object.entries(data).filter(([key]) => confirmationFields.has(key))) };
    return { type: 'AdaptiveCard', version: '1.4', body: [ui.heading('Confirm change'),
      ui.text(details)], actions: [
      ui.execute('Confirm', 'settings.confirm', { token }, 'none'), ui.execute('Cancel', 'settings.confirm.cancel', {}, 'none')] };
  }
  if (ctx.batch && (await handleDraftAction(action, data, ctx) || await handleAutomations(action, data, ctx))) {
    // Pending drafts and their scoped Apply/Discard own every editable control of these pages.
  } else if (action.startsWith('settings.automation.')) {
    if (action === 'settings.automation.page') {
      if (!Number.isSafeInteger(data.page) || data.page < 0) throw new Error('Unknown automations page.');
      ctx.state.automationPage = data.page; ctx.state.tab = 'automations';
      return buildTeamsSettings(ctx, stateId);
    }
    const row = listForChannel(ctx.channelId).find(item => item.id === data.id);
    if (!row) throw new Error('This automation is no longer in this conversation.');
    if (action === 'settings.automation.delete') {
      deleteSchedule(row.id, ctx.channelId);
      await logEvent('schedule_deleted', { channel: ctx.channelId, slug: ctx.entry.slug, schedule: row.id, author: ctx.ownerId, via: ctx.source || 'teams_settings' });
      ctx.state.notice = 'Automation removed.';
    } else if (action === 'settings.automation.toggle') {
      if (typeof data.enabled !== 'boolean' || row.loop || row.once || row.runAt) throw new Error('Only recurring automations can be paused or resumed.');
      if (data.enabled && !row.enabled && countEnabledForChannel(ctx.channelId) >= getScheduleMaxPerChannel()) throw new Error('This conversation has reached its enabled automation limit.');
      updateSchedule(row.id, { enabled: data.enabled });
      await logEvent('schedule_updated', { channel: ctx.channelId, slug: ctx.entry.slug, schedule: row.id, enabled: data.enabled, author: ctx.ownerId, via: ctx.source || 'teams_settings' });
      ctx.state.notice = data.enabled ? 'Automation resumed.' : 'Automation paused.';
    } else throw new Error('Unknown automation action.');
    ctx.state.tab = 'automations';
  } else if (!await handleGeneral(action, data, ctx, ui) && !await handleCatalogAction(action, data, ctx, ui)) {
    throw new Error('Unsupported settings action.');
  }
  await ctx.authorize();
  return buildTeamsSettings(ctx, stateId);
}
