import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestEnv } from './helpers.js';
ensureTestEnv();
const { createTeamsControls } = await import('../src/platforms/msteams/controls.js');
const { createConversationControls } = await import('../src/platforms/conversation-controls.js');
const { createIngest } = await import('../src/platforms/ingest.js');
const { makeInbound } = await import('../src/platforms/inbound.js');
const { sessionKeyForMessage } = await import('../src/platforms/reply-sessions.js');
const { saveSettings } = await import('../src/config/settings.js');
const { setUser } = await import('../src/config/store.js');
const { getThreadEngine, getThreadModel, getThreadEffort, setThreadRuntimeOverrides } = await import('../src/gateway/thread-engine.js');
const { saveSession } = await import('../src/gateway/sessions.js');
const { adaptiveCardAttachment } = await import('../src/platforms/msteams/cards.js');

let sequence = 0;
function fixture({ meta = {}, isAdmin = true, isDM = false, now = Date.now } = {}) {
  const slug = `teams-model-${++sequence}`, sent = [], replies = [];
  const message = { ...makeInbound({ platform: 'msteams', kind: isDM ? 'dm' : 'group',
    conversationId: `19:${slug}`, messageId: 'root', userId: '29:model-owner', text: '/model', mentionsBot: true }) };
  const context = { meta: { engine: 'claude', model: 'sonnet', ...meta }, userIsAdmin: isAdmin };
  const connector = { platform: 'msteams',
    api: { sendActivity: async () => assert.fail('picker must not send file consent') },
    openDm: async () => assert.fail('model controls stay in their source conversation'),
    postCard: async payload => { sent.push(payload); return { messageId: `card-${sent.length}` }; },
    updateCard: async payload => sent.push(payload),
  };
  const native = createTeamsControls({ connector, now, authorize: async () => context });
  const controls = createConversationControls();
  const args = { message, sessionKey: 'group:root', entry: { slug }, meta: context.meta,
    authorIsAdmin: isAdmin, reply: async value => replies.push(value), controls };
  // Acts on the card currently shown (the posted card, or its latest in-place update).
  const submit = async (data = {}, { actor = message.userId, conversation = message.rawConversationId, legacy = false, verb = 'model.save' } = {}) => {
    const shown = sent.at(-1).card;
    const action = [...shown.actions, ...shown.body.filter(item => item.type === 'ActionSet').flatMap(item => item.actions)].find(item => item.verb === verb);
    if (!action) return { status: 200, body: { value: { body: [{ text: 'Action could not be completed' }] } } };
    const activity = { type: legacy ? 'message' : 'invoke', name: 'adaptiveCard/action',
      serviceUrl: 'https://smba.trafficmanager.net/teams/',
      from: { id: actor }, conversation: { id: conversation }, replyToId: 'forged-target',
      value: legacy ? { ...action.data, ...data } : { action: { type: 'Action.Execute', verb: action.verb, data: { ...action.data, ...data } } } };
    return native.onInvoke(activity);
  };
  // Choose the harness and press Load models, then Apply the model/effort inputs with that harness.
  const load = (engine, options = {}) => submit({ engine }, { ...options, verb: 'model.load' });
  const apply = async (engine, data, options = {}) => { await load(engine, options); return submit({ engine, ...data }, options); };
  return { native, connector, controls, args, context, sent, replies, submit, load, apply };
}
saveSettings({ engine: 'claude', defaultClaudeModel: 'sonnet', defaultCodexModel: 'gpt-6-luna', engineEnabled: { qwen: false } });

test('bare /model matches Settings: Harness, Load models, then only that harness\'s models and efforts', async () => {
  const f = fixture();
  await saveSession(f.args.entry.slug, f.args.sessionKey, 'retained-codex-session', 'codex');
  await setThreadRuntimeOverrides(f.args.entry.slug, f.args.sessionKey, { model: 'gpt-6.1-terra', effort: 'high' });
  f.args.message.text = '  /MODEL  ';
  assert.equal(await f.native.onCommand(f.args), true);
  const opened = f.sent[0].card;
  assert.match(opened.body[1].text, /Current harness: Codex; model: gpt-6.1-terra; effort: high/);
  assert.equal(opened.body.find(item => item.id === 'engine').value, 'codex');
  const loadButton = opened.body.find(item => item.type === 'ActionSet').actions[0];
  assert.equal(loadButton.title, 'Load models');
  assert.equal(loadButton.verb, 'model.load');
  assert.equal(loadButton.fallback.type, 'Action.Submit');
  const codexModels = opened.body.find(item => item.id === 'model');
  assert.equal(codexModels.value, 'gpt-6.1-terra');
  assert.ok(!codexModels.choices.some(item => item.value.startsWith('claude-') || item.value.startsWith('qwen')), 'only Codex models');
  assert.equal(opened.body.find(item => item.id === 'effort').value, 'high');
  assert.deepEqual(opened.actions.map(item => item.verb), ['model.save']);
  adaptiveCardAttachment(opened);

  await f.load('claude');
  const claude = f.sent.at(-1).card;
  assert.equal(f.sent.at(-1).messageId, 'card-1', 'Load models replaces the same card');
  assert.equal(claude.body.find(item => item.id === 'engine').value, 'claude');
  const claudeModels = claude.body.find(item => item.id === 'model').choices.slice(1).map(item => item.value);
  assert.ok(claudeModels.length && claudeModels.every(value => value.startsWith('claude-')), `only Claude models: ${claudeModels}`);
  assert.equal(claude.body.find(item => item.id === 'model').value, 'default', 'another engine\'s saved model is not preselected');
  adaptiveCardAttachment(claude);

  // Changing Harness and pressing Apply without Load models loads that harness instead of saving.
  await f.submit({ engine: 'codex', model: 'claude-opus-5-5', effort: 'default' });
  const reloaded = f.sent.at(-1).card;
  assert.match(JSON.stringify(reloaded), /nothing was saved/);
  assert.ok(!reloaded.body.find(item => item.id === 'model').choices.some(item => item.value.startsWith('claude-')));
  assert.equal(await getThreadEngine(f.args.entry.slug, f.args.sessionKey), '', 'loading never saves');
  assert.equal(await getThreadModel(f.args.entry.slug, f.args.sessionKey), 'gpt-6.1-terra');
});

for (const legacy of [false, true]) test(`Apply persists session runtime and replaces the source card (${legacy ? 'Submit' : 'Execute'})`, async () => {
  const f = fixture(); await f.native.onCommand(f.args);
  const data = { model: 'gpt-6-luna', effort: 'high' };
  const result = await f.apply('codex', data, { legacy });
  assert.equal(result.status, 200);
  assert.equal(await getThreadEngine(f.args.entry.slug, f.args.sessionKey), 'codex');
  assert.equal(await getThreadModel(f.args.entry.slug, f.args.sessionKey), data.model);
  assert.equal(await getThreadEffort(f.args.entry.slug, f.args.sessionKey), 'high');
  assert.equal(await getThreadModel(f.args.entry.slug, 'other-session'), '');
  assert.equal(f.context.meta.engine, 'claude');
  assert.equal(f.sent[2].messageId, 'card-1');
  assert.equal(f.sent[2].conversationId, f.args.message.rawConversationId);
  assert.match(JSON.stringify(f.sent[2].card), /Session harness: Codex/);
  const loaded = f.sent[1].card.actions.find(item => item.verb === 'model.save');
  await f.native.onInvoke({ type: 'invoke', name: 'adaptiveCard/action', serviceUrl: 'https://smba.trafficmanager.net/teams/',
    from: { id: f.args.message.userId }, conversation: { id: f.args.message.rawConversationId },
    value: { action: { type: 'Action.Execute', verb: loaded.verb, data: { ...loaded.data, model: 'gpt-6.1-terra', effort: 'default' } } } });
  assert.equal(f.sent.length, 3, 'consumed controls cannot be replayed');
  assert.equal(await getThreadEngine(f.args.entry.slug, f.args.sessionKey), 'codex');
});

test('invalid, incomplete, disabled, tampered and foreign submissions never mutate runtime', async () => {
  const f = fixture(); await f.native.onCommand(f.args);
  const failed = result => assert.equal(result.body.value.body[0].text, 'Action could not be completed');
  failed(await f.load('qwen'));
  failed(await f.load('codex', { actor: '29:other' }));
  await f.load('codex');
  for (const [data, envelope] of [
    [{ engine: 'codex', model: 'sonnet', effort: 'default' }],
    [{ engine: 'codex', model: 'claude-opus-5-5', effort: 'default' }],
    [{ engine: 'codex', model: 'gpt-6.1-terra', effort: 'impossible' }],
    [{ engine: 'codex', model: 'gpt-6.1-terra' }],
    [{ engine: 'qwen', model: 'default', effort: 'default' }],
    [{ engine: 'codex', model: 'gpt-6.1-terra', effort: 'default' }, { actor: '29:other' }],
    [{ engine: 'codex', model: 'gpt-6.1-terra', effort: 'default' }, { conversation: 'a:other' }],
  ]) {
    failed(await f.submit(data, envelope));
    assert.equal(await getThreadEngine(f.args.entry.slug, f.args.sessionKey), '');
    assert.equal(await getThreadModel(f.args.entry.slug, f.args.sessionKey), '');
  }
  assert.equal(f.sent.length, 2);
});

test('a member who is not an administrator opens the card and applies a runtime; personal chats too', async () => {
  const member = fixture({ isAdmin: false }); await member.native.onCommand(member.args);
  assert.doesNotMatch(JSON.stringify(member.sent[0].card), /restricted to administrators/);
  assert.ok(member.sent[0].card.body.find(row => row.id === 'engine'));
  assert.deepEqual(member.sent[0].card.actions.map(item => item.verb), ['model.save']);
  await member.apply('codex', { model: 'gpt-6.1-terra', effort: 'high' });
  assert.equal(await getThreadEngine(member.args.entry.slug, member.args.sessionKey), 'codex');
  assert.equal(await getThreadModel(member.args.entry.slug, member.args.sessionKey), 'gpt-6.1-terra');
  const dm = fixture({ isAdmin: false, isDM: true }); await dm.native.onCommand(dm.args);
  await dm.apply('codex', { model: 'gpt-6.1-terra', effort: 'high' });
  assert.equal(await getThreadModel(dm.args.entry.slug, dm.args.sessionKey), 'gpt-6.1-terra');
});

test('channel login permits engine switching and expired/revoked access cannot submit', async () => {
  const locked = fixture({ meta: { codexAuthSource: 'channel' } }); await locked.native.onCommand(locked.args);
  const lockedCard = locked.sent[0].card;
  assert.ok(lockedCard.body.find(row => row.id === 'engine'));
  assert.ok(lockedCard.body.find(row => row.type === 'ActionSet'));
  await locked.apply('codex', { model: 'gpt-6.1-terra', effort: 'high' });
  assert.equal(await getThreadEngine(locked.args.entry.slug, locked.args.sessionKey), 'codex');
  let time = 0; const expired = fixture({ now: () => time }); await expired.native.onCommand(expired.args);
  time = 16 * 60_000;
  assert.match(JSON.stringify((await expired.load('codex')).body), /Action could not be completed/);
  const revoked = fixture(); await revoked.native.onCommand(revoked.args);
  await revoked.load('codex');
  revoked.context.meta = null;
  await revoked.submit({ engine: 'codex', model: 'default', effort: 'default' });
  assert.equal(await getThreadEngine(revoked.args.entry.slug, revoked.args.sessionKey), '');
});

test('a busy session takes Apply: the model and effort are stored and the answer says when they apply', async () => {
  const f = fixture(); await f.native.onCommand(f.args);
  let start, finish;
  const started = new Promise(resolve => { start = resolve; });
  const done = new Promise(resolve => { finish = resolve; });
  const running = f.controls.execute({ message: f.args.message, sessionKey: f.args.sessionKey, queued: async () => {}, work: async () => { start(); await done; } });
  await started;
  try {
    await f.apply('codex', { model: 'gpt-6.1-terra', effort: 'high' });
    // A change is accepted while the session works, on every door: the request that is running
    // finishes on what it started with.
    assert.match(JSON.stringify(f.sent[2].card), /Session harness: Codex; model: gpt-6.1-terra\. This session is working: the request that is running finishes on what it started with\./);
    assert.equal(await getThreadModel(f.args.entry.slug, f.args.sessionKey), 'gpt-6.1-terra');
    assert.equal(await getThreadEffort(f.args.entry.slug, f.args.sessionKey), 'high');
  } finally { finish(); await running; }
});

test('typed arguments and reactions keep their existing dispatch; card failures show change syntax', async () => {
  const f = fixture(); f.args.message.text = '/model codex gpt-6.1-terra';
  assert.equal(await f.native.onCommand(f.args), false);
  f.args.message.text = '/model'; f.args.message.trigger = 'reaction';
  assert.equal(await f.native.onCommand(f.args), false);
  f.args.message.trigger = 'message'; f.args.replyCard = async () => { throw new Error('Cards unavailable'); };
  assert.equal(await f.native.onCommand(f.args), true);
  assert.match(f.replies[0], /\/model <harness> <model\|default>/);
});

test('ingest posts model picker before engine execution and maps quoted card to source group session', async () => {
  const f = fixture(); await setUser(f.args.message.userId, { approved: true, isAdmin: true });
  const ingest = createIngest({ connector: f.connector, onCommand: f.native.onCommand,
    run: async () => assert.fail('picker must not start an engine'), log: {} });
  for (const kind of ['dm', 'channel', 'group']) {
    const message = makeInbound({ platform: 'msteams', kind, conversationId: `19:picker-${kind}`, userId: f.args.message.userId,
      text: '/model', messageId: `model-${kind}`, mentionsBot: kind !== 'dm', threadKey: kind === 'channel' ? 'channel-root' : '', replyToId: kind === 'group' ? 'quoted-root' : '' });
    assert.deepEqual(await ingest(message), { command: true });
    assert.equal(f.sent.at(-1).conversationId, message.rawConversationId);
    assert.equal(f.sent.at(-1).threadKey, message.threadKey);
    if (kind === 'group') assert.equal(sessionKeyForMessage(makeInbound({ platform: 'msteams', kind, conversationId: message.rawConversationId,
      userId: message.userId, messageId: 'follow-up', text: '/status', replyToId: `card-${f.sent.length}`, mentionsBot: true })), sessionKeyForMessage(message));
  }
});
