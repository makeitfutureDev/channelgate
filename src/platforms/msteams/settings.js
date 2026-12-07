// Teams' conversation settings: the card and the private settings window of the shared
// conversation settings engine (src/platforms/conversation-settings/). The engine decides what each
// page holds and what each action does; this file is the Teams half — the Adaptive Card vocabulary
// and card the engine draws in, how a Teams conversation lists its members, and the settings
// window (`batch`) Teams opens in its task module.
//
// `batch` (Teams' private settings window) collects every editable section's changes as pending
// drafts with ONE Save area per section — Apply to channel / Apply to thread / Discard — in a
// compact full-width layout (settings-layout.js). Without it every control saves as it always did.
import { createSettingsContext, buildSettingsPage, handleSettingsAction, resumePage, SETTINGS_PAGES } from '../conversation-settings/engine.ts';
import { renderGeneral, generalPending } from '../conversation-settings/general.ts';
import { renderDraftPage, handleDraftAction, pendingCount } from './settings-drafts.js';
import { renderAutomations, handleAutomations, automationPending } from './settings-automations.js';
import { teamsSettingsCard } from './settings-layout.js';
import { toConversationId } from './connector.js';

export const TEAMS_SETTINGS_PAGES = SETTINGS_PAGES;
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

// The card around the engine's pages. One action per column keeps all six tabs on one line without
// relying on the host's per-ActionSet action limit or alignment. Form actions keep their host layout.
export const teamsSettingsKit = Object.freeze({
  ui: teamsSettingsUi,
  navigation: (tabs, ui) => ({ type: 'ColumnSet', horizontalAlignment: 'Center',
    columns: tabs.map(action => ({ type: 'Column', width: 'auto', spacing: 'Small', items: [ui.buttons([action])] })) }),
  card: (body, actions) => ({ $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', body, actions }),
  confirmation: (body, actions) => ({ type: 'AdaptiveCard', version: '1.4', body, actions }),
});

// A Teams roster lists the bot itself (a `28:` id) beside the people.
const teamsHuman = connector => member => !member.id.startsWith('28:') && member.id !== connector?.botId;

const pendingBySection = ctx => ({ general: generalPending(ctx), secrets: pendingCount(ctx, 'secrets'), mcp: pendingCount(ctx, 'mcp'),
  skills: pendingCount(ctx, 'skills'), automations: automationPending(ctx), resume: 0 });

async function buildBatchSettings(ctx, stateId, ui) {
  const page = (TEAMS_SETTINGS_PAGES.find(([id]) => id === ctx.state.tab) || TEAMS_SETTINGS_PAGES[0])[0];
  ctx.state.tab = page; ctx.state.shownPage = page;
  const content = page === 'general' ? await renderGeneral(ctx, ui, { batch: true })
    : page === 'automations' ? renderAutomations(ctx, ui)
      : page === 'resume' ? await resumePage(ctx, ui)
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

// The settings window: its own pages and Save areas; the drafts and automations it stages are its own.
const TEAMS_SETTINGS_WINDOW = Object.freeze({
  build: buildBatchSettings,
  handle: async (action, data, ctx) => await handleDraftAction(action, data, ctx) || await handleAutomations(action, data, ctx),
});

export function createTeamsSettingsContext(state, { connector, authorize, source = 'teams_settings', surfaceLabel = 'Teams', listMembers = null, isHumanMember = null, publicCredentials = false, pages = null, renderPage = null, batch = false }) {
  return createSettingsContext(state, { connector, authorize, kit: teamsSettingsKit, source, surfaceLabel, publicCredentials, pages, renderPage,
    listMembers: listMembers || (async () => {
      if (!connector?.api?.listMembers) throw new Error('Current conversation membership is unavailable.');
      return connector.api.listMembers(toConversationId(state.message.conversationId));
    }),
    isHumanMember: isHumanMember || teamsHuman(connector),
    batch: batch === true ? TEAMS_SETTINGS_WINDOW : false });
}

export function buildTeamsSettings(ctx, stateId) {
  return buildSettingsPage(ctx, stateId);
}
export function handleTeamsSettings(action, data, ctx, stateId) {
  return handleSettingsAction(action, data, ctx, stateId);
}
