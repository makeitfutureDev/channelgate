// The catalog pages of the conversation settings card (Variables, MCP, Skills) and the browser's
// private settings window: the same credential, grant and catalog stores as Slack Settings. Card
// state carries identifiers only; stored credentials never become input defaults.
import { enterpriseFeatureEnabled } from "../../ee/feature-entitlements.js";
import { listChannelEnv, patchChannelEnv } from '../../config/channel-env.js';
import { listOrgEnv, listUserEnv, patchOrgEnv, patchUserEnv } from '../../config/scoped-env.js';
import { getOrgAccessGrants, getComposioMode, getEmailAccountsEnabled } from '../../config/settings.js';
import { getChannelMeta, getUser } from '../../config/store.js';
import { personalSettingsCardRows, personalCardDoor } from '../personal-settings-card.ts';
import { changePersonalSettings } from '../../gateway/personal-settings.ts';
import { effectiveMeta as effectiveMetaJs } from '../../gateway/run.js';
import { resolveMakeToolboxUpdate } from '../../gateway/make-toolbox.js';
import { assertNewConnectionSelections, connectionListById, connectionListChoice, connectionListChoices, connectionListRows, listAfterToggle, oneConnectionList, selectionForKey, selectionKeyFor } from '../../gateway/connection-selection.ts';
import { getSkill, listSkills } from '../../gateway/skills/catalog.js';
import { canSeeSkill, grantSkillsToChannel, revokeSkillsFromChannel } from '../../gateway/skills/authoring.js';
import { assignTemplateToChannel, channelSkillGrants, listTemplateSummaries, templateOfMeta } from '../../gateway/skills/templates.js';
import { ensureChannelFolder } from '../../gateway/folders.js';
import { canManage } from '../../gateway/modes.js';
import { assertCanManageChannelConnections, canManageChannelConnections, CHANNEL_CONNECTIONS_REFUSAL } from '../../gateway/channel-connections.ts';
import { listEmailAccounts, normalizeEmailAccountName } from '../../gateway/email-accounts.js';
import { listUserEmailAccounts, removeChannelEmailAccount, removeUserEmailAccount, saveChannelEmailAccount, saveUserEmailAccount } from '../../gateway/email-account-store.js';
import { logEvent } from '../../util/logger.js';
import type { ActionData, CardElement, Meta, PageContent, SettingsCardUi, SettingsContext } from './types.ts';

const effectiveMeta = effectiveMetaJs as (meta: Meta) => Meta;
/** One catalog skill or connection as a page lists it. */
type CatalogItem = { key: string; name: string; description?: string; active?: boolean; inherited?: boolean; direct?: boolean; [key: string]: any };

const PAGE_SIZE = 6;
const SCOPES = ['channel', 'personal', 'organization'];
const EMAIL_SCOPES = ['channel', 'personal'];
// One form serves both scopes: card input ids are unique per card and an Action.Execute submits
// every input, so the scope is a choice field rather than a second copy of the eleven inputs.
export const EMAIL_ACCOUNT_FIELDS = Object.freeze(['name', 'address', 'displayName', 'imapHost', 'imapPort', 'imapUser', 'imapPassword', 'smtpHost', 'smtpPort', 'smtpUser', 'smtpPassword']);
const emailSummary = (account: any) => `${account.name} · ${account.address} · IMAP ${account.imap.host}:${account.imap.port} · SMTP ${account.smtp.host}:${account.smtp.port}`;
function emailAccountRows(ui: SettingsCardUi, scope: string, accounts: any[], emptyText: string): CardElement[] {
  if (!accounts.length) return [ui.text(emptyText)];
  return accounts.flatMap(account => [ui.text(emailSummary(account)),
    ui.buttons([ui.execute('Remove', 'settings.email.remove', { emailScope: scope, name: account.name }, 'none')])]);
}
const label = (scope: string) => ({ channel: 'Channel', organization: 'Organization', personal: 'Personal' } as Record<string, string>)[scope];
const str = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const configured = (value: unknown) => value ? `Configured${typeof value === 'string' && value.length >= 12 ? ` (••••${value.slice(-4)})` : ''}` : 'Not configured';
// The roles the shared-connections rule (gateway/channel-connections.ts) is asked with: always the
// settings window's verified owner and the roles `authorize()` last read, never card data.
export const connectionRoles = (ctx: SettingsContext) => ({ authorId: ctx.ownerId, isAdminUser: ctx.userIsAdmin === true, isApprovedUser: ctx.userIsApproved === true });
export const canChangeConnections = (ctx: SettingsContext) => canManageChannelConnections(ctx.meta, connectionRoles(ctx));
export const CONNECTIONS_LOCKED_TEXT = CHANNEL_CONNECTIONS_REFUSAL;
// `list` names one of the conversation's connection lists (gateway/connection-selection.ts): the
// one list of selected connections, or the own list of a channel account. Card data calls it `engine`.
export const keyFor = (list: string, item: unknown) => selectionKeyFor(connectionListById(list), item);
export const orgKeys = () => new Set<string>((getOrgAccessGrants().skills || []).map((value: string) => value.toLowerCase()));

export function pageSlice<T>(items: T[], requested: unknown, size = PAGE_SIZE): { items: T[]; page: number; totalPages: number } {
  const totalPages = Math.max(1, Math.ceil(items.length / size));
  const page = Math.min(Math.max(0, Number.isSafeInteger(Number(requested)) ? Number(requested) : 0), totalPages - 1);
  return { items: items.slice(page * size, (page + 1) * size), page, totalPages };
}
export function pager(ui: SettingsCardUi, pageKey: string, page: number, totalPages: number, extra: Record<string, unknown> = {}): CardElement[] {
  const actions: CardElement[] = [];
  if (page) actions.push(ui.execute('Previous', 'settings.catalog.page', { page: pageKey, index: page - 1, ...extra }, 'none'));
  if (page + 1 < totalPages) actions.push(ui.execute('Next', 'settings.catalog.page', { page: pageKey, index: page + 1, ...extra }, 'none'));
  return actions;
}
export function skillItems(ctx: SettingsContext): CatalogItem[] {
  const channel = new Set(channelSkillGrants(effectiveMeta(ctx.meta)).map((value: string) => value.toLowerCase()));
  const org = orgKeys();
  const direct = new Set((ctx.meta.skills || []).map(value => value.toLowerCase()));
  const rows = new Map<string, CatalogItem>();
  for (const skill of listSkills({ viewer: ctx.userIsAdmin ? '*' : ctx.ownerId })) {
    const key = skill.slug.toLowerCase();
    const active = channel.has(key) || org.has(key);
    if (skill.visibility === 'personal' || !canSeeSkill(skill, { userId: ctx.ownerId, isAdmin: ctx.userIsAdmin && !ctx.isShared, active })) continue;
    rows.set(key, { key: skill.slug, name: skill.name || skill.slug, description: skill.description || '', active, inherited: org.has(key), direct: direct.has(key) });
  }
  // Preserve removal controls for legacy grants whose source disappeared.
  for (const key of ctx.meta.skills || []) if (!rows.has(key.toLowerCase())) rows.set(key.toLowerCase(), { key, name: key, description: getSkill(key)?.visibility === 'personal' ? 'Personal skill — not loaded here (only its author can use it); deactivate to remove' : 'Unavailable in catalog', direct: true, active: true, inherited: org.has(key.toLowerCase()) });
  return [...rows.values()].sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
}
// One row per connection of the list, with its per-harness availability as `note`. A channel card
// must not publish the administrator's ungranted/private connection catalog: it lists what is stored.
export async function cloudItems(ctx: SettingsContext, list: string): Promise<CatalogItem[]> {
  const choice = connectionListChoice(ctx.meta, list) || oneConnectionList();
  const rows = await connectionListRows(ctx.meta, choice, { organization: getOrgAccessGrants(), catalog: !ctx.isShared, channelId: ctx.channelId });
  return (rows as CatalogItem[]).sort((a, b) => Number(b.direct || b.inherited) - Number(a.direct || a.inherited) || a.name.localeCompare(b.name));
}
// The lists this conversation's Cloud MCP page offers, and the one a card's state names.
const cloudLists = (ctx: SettingsContext) => connectionListChoices(ctx.meta);
const cloudList = (ctx: SettingsContext, id: unknown) => connectionListChoice(ctx.meta, id);

export async function renderCatalogPage(page: string, ctx: SettingsContext, ui: SettingsCardUi): Promise<PageContent | null> {
  const body: CardElement[] = [], actions: CardElement[] = [];
  if (page === 'secrets') {
    body.push(ui.heading('Variables'), ui.text('Values are write-only. Rotating a value keeps its existing destination rule unless you replace or clear Used on hosts.'),
      ui.text(ctx.isShared ? 'This channel card manages channel variables. Personal and organization variables remain in authenticated settings.'
        : 'Personal variables belong to you; organization variables are shared across conversations.'));
    const rows = [
      ...listChannelEnv(ctx.meta).map(row => ({ ...row, scope: 'channel' })),
      ...(ctx.isShared ? [] : (await listUserEnv(ctx.ownerId)).map(row => ({ ...row, scope: 'personal' }))),
      ...(ctx.isShared ? [] : listOrgEnv().map(row => ({ ...row, scope: 'organization' }))),
    ];
    const slice = pageSlice(rows, ctx.state.variablePage);
    body.push(ui.text(`${rows.length} variables — page ${slice.page + 1}/${slice.totalPages}`));
    for (const row of slice.items) {
      body.push(ui.text(`${label(row.scope)} · ${row.name} · ${row.last4 ? `••••${row.last4}` : 'set'} · ${row.provider}\n${row.protected ? 'Hidden' : 'Readable'}${row.hosts.length ? ` · Used on: ${row.hosts.join(', ').slice(0, 700)}` : ''}${row.setBy ? `\nSet by: ${String(row.setBy).slice(0, 100)}` : ''}${Number.isFinite(Number(row.setAt)) && Number(row.setAt) > 0 && Number(row.setAt) <= 8.64e15 ? ` · ${new Date(Number(row.setAt)).toISOString()}` : ''}`));
      if (row.scope !== 'organization' || ctx.userIsAdmin) body.push(ui.buttons([
        ...(!ctx.publicCredentials ? [ui.execute('Update', 'settings.catalog.page', { page: 'secrets', variableScope: row.scope, variableName: row.name }, 'none')] : []),
        ui.execute('Remove', 'settings.variable.remove', { variableScope: row.scope, name: row.name }, 'none'),
      ]));
    }
    if (ctx.publicCredentials) {
      body.push(ui.text('Add and rotate credentials in your private browser settings. Never submit secrets in a space card.'));
      actions.push(ui.execute('Open private settings', 'settings.private', { page: 'secrets' }, 'none'), ...pager(ui, page, slice.page, slice.totalPages));
      return { body, actions };
    }
    const scopes = ctx.isShared ? ['channel'] : SCOPES.filter(value => value !== 'organization' || (ctx.userIsAdmin && enterpriseFeatureEnabled('organizationVariables')));
    const scope = scopes.includes(ctx.state.variableScope) ? ctx.state.variableScope : 'channel';
    body.push(ui.heading('Add or update variable'), ui.choice('variableScope', 'Scope', scope, scopes.map(value => ({ title: label(value), value }))),
      ui.input('variableName', 'Name', ctx.state.variableName || ''), ui.input('variableValue', 'New value (never displayed)', ''),
      ui.choice('variableHostsMode', 'Used on hosts', 'preserve', [{ title: 'Keep existing rule', value: 'preserve' }, { title: 'Replace rule with hosts below', value: 'replace' }, { title: 'Clear declared rule', value: 'clear' }]),
      ui.input('variableHosts', 'Hosts (comma-separated; HTTPS hostnames only)', ''));
    actions.push(ui.execute('Save variable', 'settings.variable.save'), ...pager(ui, page, slice.page, slice.totalPages));
    return { body, actions };
  }
  if (page === 'skills') {
    const effective = effectiveMeta(ctx.meta);
    const template = templateOfMeta(effective);
    const templates = listTemplateSummaries() as { slug: string; name?: string }[];
    const templateSlice = pageSlice(templates, ctx.state.templatePage, 20);
    const choices = [...templateSlice.items];
    if (template && !choices.some(item => item.slug === template.slug)) choices.push(template);
    body.push(ui.heading('Skills'), ui.text(`Template: ${String(template?.name || 'None').slice(0, 100)}\nChannel skills: ${channelSkillGrants(effective).join(', ').slice(0, 800) || 'None'}\nOrganization skills: ${(getOrgAccessGrants().skills || []).join(', ').slice(0, 800) || 'None'}`));
    if (enterpriseFeatureEnabled('skillTemplates')) {
      body.push(ui.choice('skillTemplate', 'Skill template', template?.slug || 'none', [{ title: 'None', value: 'none' }, ...choices.map(item => ({ title: String(item.name || item.slug).slice(0, 100), value: item.slug }))]), ui.buttons([ui.execute('Apply template', 'settings.template')]));
      if (templateSlice.totalPages > 1) body.push(ui.text(`Templates — page ${templateSlice.page + 1}/${templateSlice.totalPages}`), ui.buttons(pager(ui, page, templateSlice.page, templateSlice.totalPages, { catalog: 'templates' })));
    } else {
      body.push(ui.text('Skill templates require Enterprise. Saved assignments are retained and inactive; direct channel skills remain available.'));
      if (effective.skillTemplate) body.push(ui.choice('skillTemplate', 'Clear saved template', 'none', [{ title: 'None', value: 'none' }]), ui.buttons([ui.execute('Clear template', 'settings.template')]));
    }
    const all = skillItems(ctx), slice = pageSlice(all, ctx.state.skillPage);
    body.push(ui.text(`${all.length} catalog skills — page ${slice.page + 1}/${slice.totalPages}`));
    for (const item of slice.items) {
      body.push(ui.text(`${item.name} · ${item.inherited ? 'Organization (inherited)' : item.active ? 'Active in channel' : 'Inactive'}${item.description ? `\n${item.description.slice(0, 350)}` : ''}`));
      if (!item.inherited) body.push(ui.buttons([ui.execute(item.active ? 'Deactivate' : 'Activate', 'settings.skills.toggle', { key: item.key, activate: !item.active }, 'none')]));
    }
    actions.push(...pager(ui, page, slice.page, slice.totalPages));
    return { body, actions };
  }
  if (page !== 'mcp') return null;
  const meta = ctx.meta;
  const connectionSummary = ctx.isShared
    ? `Composio (${getComposioMode()}): ${meta.composioToken ? 'Configured' : 'Not configured'}\nMake MCP: ${meta.makeToolboxUrl && meta.makeToolboxKey ? 'Configured' : 'Not configured'}`
    : `Composio (${getComposioMode()}): ${configured(meta.composioToken)}${meta.composioTokenLabel ? ` · ${meta.composioTokenLabel}` : ''}\nMake MCP: ${configured(meta.makeToolboxUrl && meta.makeToolboxKey)}`;
  body.push(ui.heading('MCP connections'), ui.text(connectionSummary));
  // The shared connections act for every run here: only the conversation's managers (or an admin)
  // are offered the controls, and the handlers below ask the same rule again before writing.
  const canConnect = canChangeConnections(ctx);
  if (!canConnect) body.push(ui.text(CONNECTIONS_LOCKED_TEXT));
  else if (ctx.publicCredentials) {
    body.push(ui.text('Add and rotate connection credentials in your private browser settings.'),
      ui.buttons([ui.execute('Open private settings', 'settings.private', { page: 'mcp' }, 'none')]));
  } else body.push(
    ui.text('Leave token fields blank to keep their stored value.'), ui.input('composioToken', 'New Composio token', ''),
    ui.input('composioTokenLabel', ctx.isShared ? 'New account label (blank keeps existing)' : 'Composio account label', ctx.isShared ? '' : meta.composioTokenLabel || ''),
    ui.input('makeToolboxUrl', 'Make MCP server URL', meta.makeToolboxUrl || ''), ui.input('makeToolboxKey', 'New Make MCP token', ''),
    ui.buttons([ui.execute('Save connections', 'settings.connections.save')]));
  const disconnect: CardElement[] = [];
  if (canConnect && meta.composioToken) disconnect.push(ui.execute('Disconnect Composio', 'settings.connections.remove', { connection: 'composio' }, 'none'));
  if (canConnect && (meta.makeToolboxUrl || meta.makeToolboxKey)) disconnect.push(ui.execute('Disconnect Make MCP', 'settings.connections.remove', { connection: 'make' }, 'none'));
  if (disconnect.length) body.push(ui.buttons(disconnect));
  body.push(...await mailAndPersonalRows(ctx, ui));
  return cloudRows(ctx, ui, page, body, actions);
}

// The parts of the MCP page that are not conversation/thread settings: the email accounts (their
// logins are verified on save) and the person's own connections. Shared with the Teams batch page.
export async function mailAndPersonalRows(ctx: SettingsContext, ui: SettingsCardUi): Promise<CardElement[]> {
  const body: CardElement[] = [], meta = ctx.meta;
  // Email accounts: the list is masked (hosts, ports, user names — never a password). Inputs are
  // never prefilled, and a public space card gets no inputs at all.
  const email = getEmailAccountsEnabled();
  if (email) body.push(ui.heading('Email accounts'), ...emailAccountRows(ui, 'channel', listEmailAccounts(meta.emailAccounts, 'channel'), 'No email account is connected to this conversation.'));
  if (!email) { /* Email accounts are off gateway-wide (Settings). */ }
  else if (ctx.publicCredentials) body.push(ui.text('Connect or update an email account in your private browser settings.'));
  else {
    body.push(ui.text('Connect a mailbox by its IMAP and SMTP settings. Both logins are tested before anything is saved. Blank ports mean 993 (IMAP) and 587 (SMTP); blank SMTP user and password mean the IMAP ones. Leave passwords blank to keep the stored ones when editing.'),
      ...(ctx.isShared ? [] : [ui.choice('emailScope', 'Belongs to', EMAIL_SCOPES.includes(ctx.state.emailScope) ? ctx.state.emailScope : 'channel', [{ title: 'This conversation', value: 'channel' }, { title: 'Me (personal)', value: 'personal' }])]),
      ui.input('name', 'Account name ("work", "support")', ''), ui.input('address', 'Email address', ''), ui.input('displayName', 'Display name (optional)', ''),
      ui.input('imapHost', 'IMAP server', ''), ui.input('imapPort', 'IMAP port (blank = 993)', ''), ui.input('imapUser', 'IMAP user', ''), ui.input('imapPassword', 'IMAP password', ''),
      ui.input('smtpHost', 'SMTP server', ''), ui.input('smtpPort', 'SMTP port (blank = 587)', ''), ui.input('smtpUser', 'SMTP user (blank = IMAP user)', ''), ui.input('smtpPassword', 'SMTP password (blank = IMAP password)', ''),
      ui.buttons([ui.execute('Save email account', 'settings.email.save', ctx.isShared ? { emailScope: 'channel' } : {})]));
  }
  if (!ctx.isShared) {
    const personal = await getUser(ctx.ownerId);
    // The person's own preferences, as the settings layer shows them to this door.
    body.push(...await personalSettingsCardRows(ctx, ui) as CardElement[]);
    body.push(ui.heading('My connections'),
      ui.text(`Personal Composio: ${personal?.composioToken ? 'Configured' : 'Not configured'}`),
      ui.text('These tokens apply only to your own requests. Leave a field blank to keep its stored value. In SDK mode, a saved Personal-mode Composio token is inactive.'),
      ui.input('personalComposioToken', 'New personal Composio token', ''),
      ui.buttons([ui.execute('Save my connections', 'settings.personal.save')]));
    const remove: CardElement[] = [];
    if (personal?.composioToken) remove.push(ui.execute('Disconnect my Composio', 'settings.personal.remove', { connection: 'composio' }, 'none'));
    if (remove.length) body.push(ui.buttons(remove));
    if (email) body.push(ui.heading('My email accounts'), ...emailAccountRows(ui, 'personal', await listUserEmailAccounts(ctx.ownerId), 'You have no personal email account here.'),
      ...(ctx.publicCredentials ? [] : [ui.text('Add or update one with the email account form above, choosing "Me (personal)". It is used only for your own requests.')]));
  }
  return body;
}

async function cloudRows(ctx: SettingsContext, ui: SettingsCardUi, page: string, body: CardElement[], actions: CardElement[]): Promise<PageContent> {
  body.push(ui.heading('Cloud MCP'));
  if (!ctx.userIsAdmin) { body.push(ui.text('Only administrators can manage Cloud MCP.')); return { body, actions }; }
  if (ctx.isShared) body.push(ui.text('Active channel connections are shown here. Browse additional private connections in authenticated settings.'));
  // One list of selected connections whichever harness runs; a second list only where a channel
  // account keeps its own. Each entry says which harness cannot open it.
  const lists = cloudLists(ctx);
  const list = cloudList(ctx, ctx.state.cloudEngine) || oneConnectionList();
  const engine = list.id;
  if (lists.length > 1) body.push(ui.buttons(lists.map((value: any) => ui.execute(value.label, 'settings.catalog.page', { page: 'mcp', engine: value.id, index: 0 }, 'none'))));
  const all = await cloudItems(ctx, engine), slice = pageSlice(all, ctx.state.cloudPage);
  body.push(ui.text(`${list.label} — ${all.length} capabilities — page ${slice.page + 1}/${slice.totalPages}`));
  for (const item of slice.items) {
    body.push(ui.text(`${item.name} · ${item.inherited ? 'Organization (inherited)' : item.direct ? 'Active in channel' : 'Inactive'}${item.selectable || item.direct ? '' : ` · unavailable: ${item.admissionReason}`}${item.note ? `\n${String(item.note).slice(0, 300)}` : ''}`));
    if (!item.inherited && (item.direct || item.selectable)) body.push(ui.buttons([ui.execute(item.direct ? 'Deactivate' : 'Activate', 'settings.cloud.toggle', { engine, key: item.key, activate: !item.direct }, 'none')]));
  }
  actions.push(...pager(ui, page, slice.page, slice.totalPages, { engine }));
  return { body, actions };
}

async function fresh(ctx: SettingsContext): Promise<SettingsContext> {
  const expected = { ownerId: ctx.ownerId, channelId: ctx.channelId, slug: ctx.entry.slug };
  const current = await ctx.authorize();
  if (!current || current.ownerId !== expected.ownerId || current.channelId !== expected.channelId || current.entry.slug !== expected.slug) throw new Error('These settings expired. Open Settings again.');
  return current;
}
function requireScope(scope: unknown, ctx: SettingsContext): void {
  if (!SCOPES.includes(scope as string)) throw new Error('Choose a valid variable scope.');
  if (ctx.isShared && scope !== 'channel') throw new Error('Personal and organization variables require authenticated settings.');
  if (scope === 'organization' && !ctx.userIsAdmin) throw new Error('Only administrators can change organization variables.');
  if (scope === 'personal' && !ctx.ownerId) throw new Error('No authenticated personal account.');
}
async function variableUpdate(ctx: SettingsContext, scope: string, mutation: Record<string, unknown>): Promise<void> {
  requireScope(scope, ctx);
  const options = { ...mutation, actor: ctx.ownerId };
  if (scope === 'organization') patchOrgEnv(options);
  else if (scope === 'personal') await patchUserEnv(ctx.ownerId, options);
  else await ctx.patch(current => ({ env: patchChannelEnv(current.env, options) }));
}
async function record(ctx: SettingsContext, type: string, details: Record<string, unknown>): Promise<void> {
  await logEvent(type, { channel: ctx.channelId, slug: ctx.entry.slug, author: ctx.ownerId, ...details });
}

export async function handleCatalogAction(action: string, data: ActionData, ctx: SettingsContext, _ui?: unknown): Promise<boolean> {
  if (action === 'settings.catalog.page') {
    if (!['secrets', 'mcp', 'skills'].includes(data.page)) throw new Error('Unknown settings page.');
    ctx.state.tab = data.page;
    const index = Number.isSafeInteger(Number(data.index)) && Number(data.index) >= 0 ? Number(data.index) : 0;
    ctx.state[data.page === 'skills' && data.catalog === 'templates' ? 'templatePage' : ({ secrets: 'variablePage', mcp: 'cloudPage', skills: 'skillPage' } as Record<string, string>)[data.page]] = index;
    if (data.page === 'mcp' && data.engine) {
      const list = cloudList(ctx, data.engine);
      if (!list) throw new Error('Unknown connection list.');
      ctx.state.cloudEngine = list.id;
    }
    if (data.page === 'secrets' && data.variableName) {
      requireScope(data.variableScope, await fresh(ctx));
      ctx.state.variableName = str(data.variableName);
      ctx.state.variableScope = data.variableScope;
    }
    return true;
  }
  const known = ['settings.variable.save', 'settings.variable.remove', 'settings.connections.save', 'settings.connections.remove', 'settings.personal.save', 'settings.personal.remove', 'settings.personal.toggle', 'settings.email.save', 'settings.email.remove', 'settings.cloud.toggle', 'settings.skills.toggle', 'settings.template'];
  if (!known.includes(action)) return false;
  const current = await fresh(ctx);
  if (ctx.publicCredentials && ['settings.variable.save', 'settings.connections.save', 'settings.personal.save', 'settings.email.save'].includes(action)) {
    throw new Error('Submit credentials only through your private browser settings.');
  }
  if (action === 'settings.email.save' || action === 'settings.email.remove') {
    const scope = data.emailScope;
    if (!EMAIL_SCOPES.includes(scope)) throw new Error('Choose whether the email account belongs to this conversation or to you.');
    if (scope === 'personal' && (current.isShared || !current.ownerId)) throw new Error('Personal email accounts require your authenticated settings window.');
    // A conversation's account reads and sends mail for every run here: a manager's call, as in
    // Slack's Settings (re-read from the fresh roles, never from the card).
    if (scope === 'channel' && !canManage(current.meta, { authorId: current.ownerId, isAdminUser: current.userIsAdmin, isApprovedUser: current.userIsApproved })) {
      throw new Error("Only this conversation's managers or an admin can change its email accounts.");
    }
    if (action === 'settings.email.remove') {
      const name = normalizeEmailAccountName(data.name);
      if (scope === 'personal') await removeUserEmailAccount(current.ownerId, name, { actor: current.ownerId });
      else await removeChannelEmailAccount(current.entry.slug, name, { actor: current.ownerId });
      // The store writes the audit row; this line only records which surface the change came from.
      await record(current, 'email_account_settings_changed', { scope, name, change: 'removed', via: current.source });
      ctx.state.tab = 'mcp'; ctx.state.notice = `Email account "${name}" removed.`;
      return true;
    }
    // Passwords are passed untrimmed and never copied anywhere else; the store verifies both
    // logins (slow) and re-authorizes through `fresh` before it writes.
    const input = Object.fromEntries(EMAIL_ACCOUNT_FIELDS.map(key => [key, typeof data[key] === 'string' ? data[key] : '']));
    const options = { actor: current.ownerId, authorize: () => fresh(ctx) };
    if (scope === 'personal') await saveUserEmailAccount(current.ownerId, input, options);
    else await saveChannelEmailAccount(current.entry.slug, input, options);
    const name = normalizeEmailAccountName(input.name);
    await record(current, 'email_account_settings_changed', { scope, name, change: 'set', via: current.source });
    ctx.state.emailScope = scope;
    ctx.state.tab = 'mcp'; ctx.state.notice = `Email account "${name}" connected — IMAP and SMTP logins verified.`;
    return true;
  }
  if (action.startsWith('settings.personal.')) {
    // A preference is no secret: its toggle works on a shared card too (Google Chat's You page).
    if (!current.ownerId || (current.isShared && action !== 'settings.personal.toggle')) throw new Error('Personal connections require your authenticated settings window.');
    // The settings layer's one writer (src/gateway/settings/personal.ts): a removal takes the
    // label with the token and drops the live relays; `fresh` re-authorizes at the write.
    const door = personalCardDoor(current, () => fresh(ctx));
    let changes: Record<string, unknown>;
    if (action === 'settings.personal.toggle') {
      if (typeof data.setting !== 'string' || !data.setting.startsWith('personal.')) throw new Error('Choose on or off.');
      changes = { [data.setting]: data.enabled };
    } else if (action === 'settings.personal.save') {
      const value = str(data.personalComposioToken);
      if (value && value.length < 6) throw new Error('Connection tokens must contain at least six characters.');
      changes = value ? { 'personal.composioToken': value } : {};
    } else {
      if (data.connection !== 'composio') throw new Error('Unknown personal connection.');
      changes = { 'personal.composioToken': '' };
    }
    const result = Object.keys(changes).length ? await changePersonalSettings(door, changes) : { ok: true, changed: [] };
    if (!result.ok) throw new Error((result as { refusal: { text: string } }).refusal.text);
    ctx.state.tab = 'mcp';
    ctx.state.notice = action === 'settings.personal.toggle' ? (result.changed.length ? `Saved: ${result.changed.map(outcome => outcome.said).join('; ')}.` : 'Nothing changed.')
      : action === 'settings.personal.save' ? 'Your connections saved.' : 'Your connection removed.';
    return true;
  }
  if (action === 'settings.variable.save' || action === 'settings.variable.remove') {
    const saving = action.endsWith('.save');
    const scope = data.variableScope;
    requireScope(scope, current);
    if (saving) {
      const mode = data.variableHostsMode || 'preserve';
      if (!['preserve', 'replace', 'clear'].includes(mode)) throw new Error('Invalid Used on hosts option.');
      const set: { name: unknown; value: unknown; hosts?: string[] } = { name: data.variableName, value: data.variableValue };
      if (mode !== 'preserve') set.hosts = mode === 'clear' ? [] : str(data.variableHosts).split(',').map(host => host.trim()).filter(Boolean);
      await variableUpdate(current, scope, { set });
    } else await variableUpdate(current, scope, { remove: data.name });
    ctx.state.tab = 'secrets';
    ctx.state.notice = saving ? 'Variable saved. Its value remains hidden.' : 'Variable removed.';
    return true;
  }
  // The conversation's shared Composio account and Make toolbox: a manager's call (or an
  // admin's), asked of the fresh roles here and once more against the stored record at the write.
  if (action === 'settings.connections.save' || action === 'settings.connections.remove') {
    assertCanManageChannelConnections(current.meta, connectionRoles(current));
  }
  if (action === 'settings.connections.save') {
    const form = Object.fromEntries(['composioToken', 'composioTokenLabel', 'makeToolboxUrl', 'makeToolboxKey'].map(key => [key, str(data[key])]));
    for (const key of ['composioToken', 'makeToolboxKey']) if (form[key] && form[key].length < 6) throw new Error('Connection tokens must contain at least six characters.');
    await current.patch((stored, authorized) => {
      assertCanManageChannelConnections(stored, connectionRoles(authorized));
      const patch: Partial<Meta> = resolveMakeToolboxUpdate(stored, { makeToolboxUrl: form.makeToolboxUrl, makeToolboxKey: form.makeToolboxKey });
      if (form.composioToken) patch.composioToken = form.composioToken;
      if (typeof data.composioTokenLabel === 'string' && (!current.isShared || form.composioTokenLabel)) patch.composioTokenLabel = form.composioTokenLabel;
      return patch;
    });
    await record(current, 'channel_connections_updated', { connections: ['Composio', 'Make MCP'] });
    ctx.state.tab = 'mcp'; ctx.state.notice = 'Connection settings saved.';
    return true;
  }
  if (action === 'settings.connections.remove') {
    const patches: Record<string, Partial<Meta>> = { composio: { composioToken: '' }, make: { makeToolboxUrl: '', makeToolboxKey: '' } };
    if (!Object.hasOwn(patches, data.connection)) throw new Error('Unknown connection.');
    const patch = patches[data.connection];
    await current.patch((stored, authorized) => {
      assertCanManageChannelConnections(stored, connectionRoles(authorized));
      return patch;
    });
    await record(current, 'channel_connection_removed', { connection: data.connection });
    ctx.state.tab = 'mcp'; ctx.state.notice = 'Connection removed.';
    return true;
  }
  if (action === 'settings.cloud.toggle') {
    if (!current.userIsAdmin) throw new Error('Only administrators can manage Cloud MCP.');
    const list = cloudList(current, data.engine);
    if (!list || typeof data.activate !== 'boolean' || !str(data.key)) throw new Error('Invalid Cloud MCP selection.');
    const engine = list.id, key = str(data.key), field = list.field;
    if ((getOrgAccessGrants()[field] || []).some((item: unknown) => keyFor(engine, item) === key)) throw new Error('Organization MCP grants are inherited and cannot be changed here.');
    let selection = null;
    if (data.activate) {
      // What selecting stores is re-read from the live catalog now, never from the card.
      // Its refusal names the reason (a category such as host credentials, never a value).
      selection = await selectionForKey(current.meta, list, key);
      await assertNewConnectionSelections(list, [selection], current.meta[field] || [], { channelId: list.engine ? current.channelId : '' });
    }
    // Discovery and admission are asynchronous; recheck roles before the write.
    const latest = await fresh(ctx);
    if (!latest.userIsAdmin) throw new Error('Only administrators can manage Cloud MCP.');
    await latest.patch((stored, authorized) => {
      if (!authorized.userIsAdmin) throw new Error('Only administrators can manage Cloud MCP.');
      if ((getOrgAccessGrants()[field] || []).some((item: unknown) => keyFor(engine, item) === key)) throw new Error('Organization MCP grants are inherited and cannot be changed here.');
      return { [field]: listAfterToggle(stored[field], list, key, { activate: Boolean(selection), selection }) };
    });
    ctx.state.tab = 'mcp'; ctx.state.notice = 'Cloud MCP selection saved.';
    return true;
  }
  if (action === 'settings.skills.toggle') {
    const key = str(data.key);
    if (!key || typeof data.activate !== 'boolean') throw new Error('Invalid skill selection.');
    if (orgKeys().has(key.toLowerCase())) throw new Error('Organization skills are inherited and cannot be changed here.');
    const item = skillItems(current).find(skill => skill.key.toLowerCase() === key.toLowerCase());
    if (!item) throw new Error('That skill is no longer available to this channel.');
    if (data.activate) await grantSkillsToChannel(current.entry.slug, [item.key]);
    else await revokeSkillsFromChannel(current.entry.slug, [item.key], { deactivate: true });
    const meta = await getChannelMeta(current.entry.slug);
    await ensureChannelFolder(current.entry.slug, effectiveMeta(meta));
    await record(current, data.activate ? 'skill_granted' : 'skill_revoked', { skills: [item.key] });
    ctx.state.tab = 'skills'; ctx.state.notice = `Skill ${data.activate ? 'activated' : 'deactivated'}.`;
    return true;
  }
  if (action === 'settings.template') {
    if (typeof data.skillTemplate !== 'string') throw new Error('Choose a skill template.');
    const assigned = await assignTemplateToChannel(current.entry.slug, str(data.skillTemplate));
    if (!assigned) throw new Error('That skill template is no longer available.');
    const meta = await getChannelMeta(current.entry.slug);
    await ensureChannelFolder(current.entry.slug, effectiveMeta(meta));
    await record(current, 'skill_template_assigned', { template: assigned.skillTemplate || 'none' });
    ctx.state.tab = 'skills'; ctx.state.notice = 'Skill template saved.';
    return true;
  }
  return false;
}
