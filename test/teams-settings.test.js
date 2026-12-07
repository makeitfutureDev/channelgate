import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestEnv } from './helpers.js';
ensureTestEnv();
// The settings doors refresh a model list before offering it: keep this machine's own CLIs out of it.
await import("./fixtures/shipped-model-lists.ts");
const { createTeamsControls } = await import('../src/platforms/msteams/controls.js');
const { upsertChannelEntry, saveChannelMeta, getChannelMeta, patchChannelMeta, setUser, getUser } = await import('../src/config/store.js');
const { addSchedule, listForChannel } = await import('../src/config/schedules.js');
const { getThreadEngine, setThreadEngine, getThreadModel } = await import('../src/gateway/thread-engine.js');
const { saveSession } = await import('../src/gateway/sessions.js');
const { adaptiveCardAttachment } = await import('../src/platforms/msteams/cards.js');
const { modelsForEngine, modelBelongsToEngine } = await import('../src/engines/registry.js');
const { getDb } = await import('../src/db/index.js');
let sequence = 0;
async function fixture({ admin = true, privateChat = true, personal = false } = {}) {
  const suffix = ++sequence, channelId = personal ? `teams:a:settings-${suffix}` : `teams:19:settings-${suffix}@thread.v2`, owner = `29:settings-${suffix}`;
  const entry = await upsertChannelEntry(channelId, { name: `Settings ${suffix}`, platform: 'msteams', type: personal ? 'dm' : 'mpim' });
  const meta = { channelId, isDM: personal, platform: 'msteams', engine: 'claude', access: 'approved', manageAccess: 'admins', allowBash: true, allowNetwork: false };
  await saveChannelMeta(entry.slug, meta); await setUser(owner, { approved: true, isAdmin: admin });
  const sent = [], replies = [];
  const connector = { botId: '28:bot', api: { sendActivity: async () => ({ messageId: 'file-consent' }), listMembers: async () => [{ id: owner, name: 'Settings owner' }] },
    postCard: async value => { adaptiveCardAttachment(value.card); sent.push(value); return { messageId: 'card1' }; },
    updateCard: async value => sent.push(value), openDm: async () => privateChat ? `a:private-${suffix}` : '' };
  const controls = createTeamsControls({ connector, publicUrl: () => 'https://gateway.example' });
  const args = command => ({ message: { text: command, trigger: 'message', conversationId: channelId,
    rawConversationId: channelId.slice(6), userId: owner, isDM: personal, threadKey: 'original-root' },
    entry, meta, sessionKey: 'original-session', authorIsAdmin: admin, reply: async value => replies.push(value) });
  const invoke = (data, action, actor = owner, destination = channelId.slice(6)) => controls.onInvoke({
    type: 'invoke', name: action === 'settings.open' ? 'task/fetch' : 'task/submit', from: { id: actor }, conversation: { id: destination },
    replyToId: 'card1', serviceUrl: 'https://smba.trafficmanager.net/teams/',
    value: { data: { ...data, cgAction: action } },
  });
  await controls.onCommand(args('/settings'));
  const launcherId = sent[0].card.actions[0].data.stateId;
  const menu = value(await invoke({ stateId: launcherId }, 'settings.open'));
  const stateId = navigation(menu)[0].data.stateId;
  return { controls, connector, sent, replies, args, invoke, entry, owner, channelId, stateId, menu, launcherId };
}
const value = result => result.body.task?.type === 'continue' ? result.body.task.value.card.content : result.body.task?.value || result.body.value;
const nodes = item => !item || typeof item !== 'object' ? [] : [item, ...Object.values(item).flatMap(nodes)];
const input = (card, id) => nodes(card.body).find(item => item.id === id);
const allActions = card => nodes(card.body).filter(item => typeof item.type === 'string' && item.type.startsWith('Action.'));
const texts = card => nodes(card.body).filter(item => item.type === 'TextBlock').map(item => item.text);
const navigation = card => card.body.filter(item => item.type === 'ColumnSet').flatMap(row => row.columns.flatMap(column => column.items[0].actions));
test('six settings pages navigate inside a private popup without updating the launcher', async () => {
  const f = await fixture();
  assert.equal(f.sent[0].conversationId, f.channelId.slice(6));
  assert.equal(f.sent[0].threadKey, 'original-root');
  assert.equal(f.sent[0].text, 'Conversation settings');
  assert.deepEqual(f.replies, []);
  const menu = f.menu;
  assert.ok(input(menu, 'channel_engine'));
  assert.deepEqual(menu.actions, []);
  assert.deepEqual(menu.msteams, { width: 'Full' });
  assert.equal(menu.version, '1.4');
  const tabs = navigation(menu);
  assert.deepEqual(tabs.map(action => action.title), ['✓ General', 'Variables', 'MCPs', 'Skills', 'Automations', 'Resume']);
  // Two-column navigation: three rows of two, one action per cell.
  const rows = menu.body.filter(item => item.type === 'ColumnSet');
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => row.columns.length === 2 && row.columns.every(column => column.items[0].actions.length === 1)));
  for (const page of ['general', 'secrets', 'mcp', 'skills', 'automations', 'resume']) {
    const action = tabs.find(item => item.data.page === page);
    const card = value(await f.invoke(action.data, action.data.cgAction));
    assert.equal(card.body[0].text, 'Channel settings');
    adaptiveCardAttachment(card);
    assert.equal(navigation(card).length, 6);
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].card.actions[0].title, 'Open settings');
    assert.ok(navigation(card).some(item => item.title === `✓ ${action.title.replace(/^✓ /, '')}`));
    assert.equal(navigation(card).filter(item => item.title.startsWith('✓ ')).length, 1);
    // Teams renders at most six actions per action set.
    assert.ok(nodes(card).filter(item => item.type === 'ActionSet').every(set => set.actions.length <= 6));
    if (page !== 'general') assert.equal(input(card, 'channel_engine'), undefined);
  }
  const secrets = value(await f.invoke({ stateId: f.stateId, page: 'secrets' }, 'settings.page'));
  assert.ok(input(secrets, 'variableValue'));
  assert.equal(input(secrets, 'variableValue').value, '');
  assert.equal(input(secrets, 'variableValue').style, 'password');
});
test('/secrets opens Variables directly while /settings starts on General', async () => {
  const f = await fixture();
  assert.equal(input(f.sent[0].card, 'variableValue'), undefined);
  await f.controls.onCommand(f.args('/secrets'));
  const secrets = value(await f.invoke(f.sent.at(-1).card.actions[0].data, 'settings.open'));
  assert.ok(input(secrets, 'variableValue'));
  assert.ok(navigation(secrets).some(item => item.title === '✓ Variables'));
});
test('dialog runtime Apply actions save only the chosen scope', async () => {
  const f = await fixture({ admin: false });
  const general = value(await f.invoke({ stateId: f.stateId, page: 'general' }, 'settings.page'));
  const applies = allActions(general).filter(item => item.data?.cgAction === 'settings.runtime.apply');
  assert.deepEqual(applies.map(item => item.title), ['Apply to channel', 'Apply to thread']);
  const channel = applies[0];
  const saved = value(await f.invoke({ ...channel.data, channel_engine: 'codex', channel_model: modelsForEngine('codex')[0].value,
    channel_effort: 'high', thread_engine: 'claude' }, channel.data.cgAction));
  assert.equal((await getChannelMeta(f.entry.slug)).engine, 'codex');
  assert.equal(await getThreadEngine(f.entry.slug, 'original-session'), '');
  const thread = allActions(saved).find(item => item.data?.scope === 'thread' && item.data.cgAction === 'settings.runtime.apply');
  const before = f.sent.length;
  const result = await f.invoke({ ...thread.data, thread_engine: 'claude', thread_model: modelsForEngine('claude')[0].value, thread_effort: 'high', channel_engine: 'claude' }, thread.data.cgAction);
  assert.equal(result.body.task.type, 'continue');
  assert.equal(await getThreadEngine(f.entry.slug, 'original-session'), 'claude');
  assert.equal((await getChannelMeta(f.entry.slug)).engine, 'codex');
  assert.equal(f.sent.length, before);
});
test('Load models refreshes the popup without saving or updating the chat', async () => {
  const f = await fixture({ admin: false });
  const general = value(await f.invoke({ stateId: f.stateId, page: 'general' }, 'settings.page'));
  const load = allActions(general).find(item => item.data?.cgAction === 'settings.runtime.models' && item.data.scope === 'channel');
  assert.equal(load.title, 'Load models');
  assert.equal(load.associatedInputs, 'auto');
  assert.equal(load.type, 'Action.Submit');
  assert.equal(load.fallback, undefined);
  const before = await getChannelMeta(f.entry.slug);
  const updated = value(await f.invoke({ ...load.data, channel_engine: 'codex', channel_model: '__default__', channel_effort: '__default__' }, load.data.cgAction));
  assert.ok(input(updated, 'channel_model').choices.slice(1).every(item => modelBelongsToEngine(item.value, 'codex')));
  assert.equal(input(updated, 'channel_engine').value, 'codex');
  assert.deepEqual(await getChannelMeta(f.entry.slug), before);
  const sent = f.sent.length;
  const reloaded = value(await f.invoke({ ...load.data, channel_engine: 'claude', channel_model: '__default__', channel_effort: '__default__' }, load.data.cgAction));
  assert.equal(f.sent.length, sent);
  assert.ok(input(reloaded, 'channel_model').choices.slice(1).every(item => modelBelongsToEngine(item.value, 'claude')));
  assert.deepEqual(await getChannelMeta(f.entry.slug), before);
  assert.equal(await getThreadEngine(f.entry.slug, 'original-session'), '');
});
test('Resume permits current admins and protects admin sessions from members', async () => {
  for (const admin of [true, false]) {
    const f = await fixture({ admin, personal: true });
    await saveSession(f.entry.slug, 'original-session', 'admin-session', 'claude', null, JSON.stringify({ backend: 'container', scope: 'admin' }));
    const card = value(await f.invoke({ stateId: f.stateId, page: 'resume' }, 'settings.page'));
    if (admin) assert.match(input(card, 'resumeCommand')?.value || '', /admin-session/);
    else assert.equal(input(card, 'resumeCommand'), undefined);
    await saveSession(f.entry.slug, 'original-session', 'project-session', 'claude', null, JSON.stringify({ backend: 'container', scope: 'project' }));
    const projectCard = value(await f.invoke({ stateId: f.stateId, page: 'resume' }, 'settings.page'));
    assert.match(input(projectCard, 'resumeCommand')?.value || '', /project-session/);
  }
});
test('approved member runtime changes write only the dispatched field to the original scope', async () => {
  const f = await fixture({ admin: false });
  await setThreadEngine(f.entry.slug, 'original-session', 'codex');
  const result = value(await f.invoke({ stateId: f.stateId, scope: 'channel', field: 'model',
    channel_model: modelsForEngine('claude')[0].value, thread_engine: 'claude' }, 'settings.runtime'));
  assert.equal(result.body[0].text, 'Channel settings');
  assert.equal((await getChannelMeta(f.entry.slug)).model, modelsForEngine('claude')[0].value);
  assert.equal(await getThreadEngine(f.entry.slug, 'original-session'), 'codex');
  const updated = value(await f.invoke({ stateId: f.stateId, scope: 'thread', field: 'model',
    thread_model: modelsForEngine('codex')[0].value, channel_model: 'forged' }, 'settings.runtime'));
  assert.equal(updated.body[0].text, 'Channel settings');
  assert.equal(await getThreadModel(f.entry.slug, 'original-session'), modelsForEngine('codex')[0].value);
});
test('settings do not require personal-chat delivery', async () => {
  const f = await fixture({ privateChat: false });
  assert.equal(f.sent[0].conversationId, f.channelId.slice(6));
  assert.deepEqual(f.replies, []);
});
test('personal connection setup and removal stay inside the thread-launched settings dialog', async () => {
  const f = await fixture({ admin: false, privateChat: false });
  const connections = value(await f.invoke({ stateId: f.stateId, page: 'mcp' }, 'settings.page'));
  assert.equal(input(connections, 'personalComposioToken').value, '');
  assert.equal(input(connections, 'personalComposioToken').style, 'password');
  const saved = value(await f.invoke({ stateId: f.stateId, personalComposioToken: 'own-composio-token-fixture',
    userId: '29:other' }, 'settings.personal.save'));
  assert.equal((await getUser(f.owner)).composioToken, 'own-composio-token-fixture');
  assert.doesNotMatch(JSON.stringify(saved), /own-composio-token-fixture/);
  assert.equal(input(saved, 'personalComposioToken').value, '');
  assert.equal(f.sent.length, 1);
  const confirm = value(await f.invoke({ stateId: f.stateId, connection: 'composio' }, 'settings.personal.remove'));
  assert.equal((await getUser(f.owner)).composioToken, 'own-composio-token-fixture');
  const token = confirm.actions[0].data.token;
  value(await f.invoke({ stateId: f.stateId, token }, 'settings.confirm'));
  assert.equal((await getUser(f.owner)).composioToken, '');
  assert.equal(f.sent.length, 1);
  assert.doesNotMatch(JSON.stringify(f.sent), /own-composio|personalComposioToken/);
});
test('dialog navigation ignores forged reply targets and never updates a chat message', async () => {
  const f = await fixture();
  const skills = navigation(f.menu).find(action => action.data.page === 'skills');
  // Leaving General carries its inputs so its unsaved edits stay pending; other pages submit none.
  assert.equal(skills.associatedInputs, 'auto');
  const before = f.sent.length;
  const result = await f.controls.onInvoke({ type: 'invoke', name: 'task/submit', from: { id: f.owner },
    conversation: { id: `${f.channelId.slice(6)};messageid=1760000000000` }, recipient: { id: '28:bot' },
    replyToId: 'forged-message', serviceUrl: 'https://smba.trafficmanager.net/teams/', value: { data: skills.data } });
  assert.equal(result.body.task.type, 'continue');
  assert.equal(f.sent.length, before);
  assert.ok(texts(value(result)).includes('Skills'));
  assert.ok(navigation(value(result)).filter(action => action.data.page !== 'general').every(action => action.associatedInputs === 'none'));
});
test('private dialog Resume permits an admin command but never publishes it to the channel', async () => {
  const f = await fixture();
  await saveSession(f.entry.slug, 'original-session', 'admin-private-session', 'claude', null, JSON.stringify({ backend: 'container', scope: 'admin' }));
  const card = value(await f.invoke({ stateId: f.stateId, page: 'resume' }, 'settings.page'));
  assert.match(input(card, 'resumeCommand').value, /admin-private-session/);
  assert.doesNotMatch(JSON.stringify(f.sent), /admin-private-session/);
});
test('a different bot recipient cannot open or operate the settings card', async () => {
  const f = await fixture();
  const args = f.args('/settings'); args.message.raw = { activity: { recipient: { id: '28:other-bot' } } };
  const before = f.sent.length;
  await f.controls.onCommand(args);
  assert.equal(f.sent.length, before);
  assert.match(f.replies.at(-1), /different bot/);
  const result = await f.controls.onInvoke({ type: 'invoke', name: 'adaptiveCard/action', from: { id: f.owner },
    recipient: { id: '28:other-bot' }, conversation: { id: f.channelId.slice(6) }, serviceUrl: 'https://smba.trafficmanager.net/teams/',
    value: { action: { type: 'Action.Execute', verb: 'settings.page', data: { stateId: f.stateId, page: 'secrets' } } } });
  assert.equal(value(result).body[0].text, 'Bot registration mismatch');
  assert.equal(f.sent.length, before);
});
test('card ownership, delivery conversation and revoked roles are checked for every interaction', async () => {
  const f = await fixture();
  for (const [actor, destination] of [['29:other', f.channelId.slice(6)], [f.owner, 'a:foreign']]) {
    const result = value(await f.invoke({ stateId: f.stateId, page: 'mcp' }, 'settings.page', actor, destination));
    assert.match(result, /^Action could not be completed/);
  }
  await setUser(f.owner, { approved: false, isAdmin: false });
  const rejected = value(await f.invoke({ stateId: f.stateId, scope: 'channel', field: 'engine', channel_engine: 'codex' }, 'settings.runtime'));
  assert.match(rejected, /^Action could not be completed/);
  assert.equal((await getChannelMeta(f.entry.slug)).engine, 'claude');
});
test('automation removals are staged, applied only in this conversation, and confirmations stay one-use', async () => {
  const f = await fixture();
  const own = addSchedule({ channelId: f.channelId, slug: f.entry.slug, prompt: 'Own reminder', runAt: '2030-01-01T00:00:00Z', once: true });
  const foreign = addSchedule({ channelId: 'teams:19:foreign@thread.v2', slug: 'foreign', prompt: 'Foreign reminder', cron: '0 * * * *' });
  const staged = value(await f.invoke({ stateId: f.stateId, id: own.id }, 'settings.automation.delete'));
  assert.equal(staged.body[0].text, 'Channel settings');
  assert.equal(listForChannel(f.channelId).length, 1, 'staging writes nothing');
  for (const action of ['settings.automation.delete', 'settings.automation.toggle']) {
    assert.match(texts(value(await f.invoke({ stateId: f.stateId, id: foreign.id, enabled: false }, action))).join('\n'), /Not saved: This automation is no longer in this conversation/);
  }
  value(await f.invoke({ stateId: f.stateId, scope: 'channel' }, 'settings.automation.apply'));
  assert.equal(listForChannel(f.channelId).length, 0);
  assert.equal(listForChannel('teams:19:foreign@thread.v2').length, 1);
  // Immediate destructive actions still need a one-use confirmation.
  await setThreadEngine(f.entry.slug, 'original-session', 'codex');
  const prompt = value(await f.invoke({ stateId: f.stateId }, 'settings.thread.reset'));
  const token = prompt.actions[0].data.token;
  await f.invoke({ stateId: f.stateId, token }, 'settings.confirm');
  assert.equal(await getThreadEngine(f.entry.slug, 'original-session'), '');
  const replay = value(await f.invoke({ stateId: f.stateId, token }, 'settings.confirm'));
  assert.match(replay, /^Action could not be completed/);
});
test('role revocation while membership is in flight prevents an access mutation', async () => {
  const f = await fixture();
  f.connector.api.listMembers = async () => {
    await setUser(f.owner, { approved: true, isAdmin: false });
    return [{ id: f.owner }];
  };
  const result = value(await f.invoke({ stateId: f.stateId, field: 'allowNetwork', access_allowNetwork: 'on' }, 'settings.access'));
  assert.match(result, /^Action could not be completed/);
  assert.equal((await getChannelMeta(f.entry.slug)).allowNetwork, false);
});
test('metadata audit logs contain policy keys and never submitted credential inputs', async () => {
  const f = await fixture();
  await f.invoke({ stateId: f.stateId, scope: 'channel', field: 'engine', channel_engine: 'codex',
    variableValue: 'private-neighbour-value' }, 'settings.runtime');
  assert.equal((await getChannelMeta(f.entry.slug)).engine, 'codex');
  const logs = JSON.stringify(getDb().prepare('SELECT * FROM events').all());
  assert.match(logs, /teams_settings/);
  assert.doesNotMatch(logs, /private-neighbour-value/);
});
test('all variable scopes can be removed through normalized Teams inputs and one-use confirmations', async () => {
  const f = await fixture({ personal: true });
  const { listChannelEnv } = await import('../src/config/channel-env.js');
  const { listUserEnv, listOrgEnv } = await import('../src/config/scoped-env.js');
  for (const scope of ['channel', 'personal', 'organization']) {
    const name = `REMOVE_${scope.toUpperCase()}_TOKEN`;
    const saved = value(await f.invoke({ stateId: f.stateId, variableScope: scope,
      variableName: name, variableValue: 'private-variable-remove-fixture' }, 'settings.variable.save'));
    assert.equal(saved.body[0].text, 'Channel settings');
    assert.doesNotMatch(JSON.stringify(saved), /private-variable-remove-fixture/);
    const prompt = value(await f.invoke({ stateId: f.stateId, variableScope: scope, name }, 'settings.variable.remove'));
    assert.equal(prompt.body[0].text, 'Confirm change');
    const removed = value(await f.invoke(prompt.actions[0].data, 'settings.confirm'));
    assert.equal(removed.body[0].text, 'Channel settings');
    const listed = scope === 'channel' ? listChannelEnv(await getChannelMeta(f.entry.slug)) : scope === 'personal' ? await listUserEnv(f.owner) : listOrgEnv();
    assert.ok(!listed.some(row => row.name === name));
  }
});
test('disconnect confirmation retains the exact connection and blank credential fields', async () => {
  const f = await fixture();
  await patchChannelMeta(f.entry.slug, { composioToken: 'disconnect-secret-fixture', makeToolboxUrl: 'https://eu1.make.com/mcp/server/keep', makeToolboxKey: 'keep-make-fixture' });
  const prompt = value(await f.invoke({ stateId: f.stateId, connection: 'composio' }, 'settings.connections.remove'));
  await f.invoke(prompt.actions[0].data, 'settings.confirm');
  const stored = await getChannelMeta(f.entry.slug);
  assert.equal(stored.composioToken, '');
  assert.equal(stored.makeToolboxKey, 'keep-make-fixture');
});
test('automation pages keep later schedules reachable and native cards within bounds', async () => {
  const f = await fixture({ admin: false });
  for (let index = 0; index < 15; index++) addSchedule({ channelId: f.channelId, slug: f.entry.slug,
    prompt: `Schedule ${index}`, description: `Schedule ${index}`, cron: '0 * * * *', createdBy: f.owner });
  const first = value(await f.invoke({ stateId: f.stateId, page: 'automations' }, 'settings.page'));
  adaptiveCardAttachment(first);
  assert.ok(allActions(first).some(action => action.title === 'Next'));
  const last = value(await f.invoke(allActions(first).find(action => action.title === 'Next').data, 'settings.automation.page'));
  adaptiveCardAttachment(last);
  assert.ok(texts(last).includes('Schedule 14'));
});
test('named member grants reject bots and targets removed during write authorization', async () => {
  const f = await fixture();
  f.connector.api.listMembers = async () => [{ id: f.owner }, { id: '28:other-bot' }];
  const bot = value(await f.invoke({ stateId: f.stateId, field: 'allowedUsers', access_allowedUsers: '28:other-bot' }, 'settings.access'));
  assert.match(bot, /^Action could not be completed/);
  let calls = 0;
  f.connector.api.listMembers = async () => ++calls < 4 ? [{ id: f.owner }, { id: '29:departing' }] : [{ id: f.owner }];
  const left = value(await f.invoke({ stateId: f.stateId, field: 'allowedUsers', access_allowedUsers: '29:departing' }, 'settings.access'));
  assert.match(left, /^Action could not be completed/);
  assert.deepEqual((await getChannelMeta(f.entry.slug)).allowedUsers, undefined);
});
