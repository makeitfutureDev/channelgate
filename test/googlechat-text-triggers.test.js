// Google Chat plain-text triggers: "@atlas" / "#atlas" typed as text (not picked from the mention
// list) addresses the app in a space. Google delivers such a message to the app only through the
// Workspace Events `message.v1.created` subscription, so the transport matches it there, dedupes
// it against the real-mention interaction path and resolves people the gateway has never seen.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestEnv } from './helpers.js';
ensureTestEnv();

const { parseTextTriggers, defaultTextTriggers, matchTextTrigger, stripTextTriggers } = await import('../src/platforms/text-triggers.js');
const { MESSAGE_CREATED, MESSAGE_BATCH_CREATED, isMessageCreatedEventType, isWorkspaceEventsPayload, parseMessageCreatedEvent, createdIsFresh } = await import('../src/platforms/googlechat/text-triggers.js');
const { createReactionSubscriptions, SUBSCRIPTION_EVENT_TYPES } = await import('../src/platforms/googlechat/workspace-events.js');
const { startGoogleChat } = await import('../src/platforms/googlechat/transport.js');
const { googleChatAdapter } = await import('../src/platforms/googlechat.js');
const { createIngest } = await import('../src/platforms/ingest.js');
const { setUser } = await import('../src/config/store.js');
const { saveSettings, getSettings } = await import('../src/config/settings.js');

const quiet = { info() {}, warn() {}, error() {} };
const TOPIC = 'projects/cg-test/topics/chat-events';
const APP = 'users/app';
const iso = ms => new Date(ms).toISOString();
const settle = async (predicate, label) => { for (let i = 0; i < 2000 && !predicate(); i++) await new Promise(r => setTimeout(r, 2)); assert.ok(predicate(), label); };
const pause = ms => new Promise(r => setTimeout(r, ms));

test('trigger words: configured list, defaults from the app name, whole-word case-insensitive matching', () => {
  assert.deepEqual(parseTextTriggers('@Atlas, #atlas ,atlas, @atlas\n#x'), ['@atlas', '#atlas', '#x'], 'prefix required, lower-cased, deduplicated');
  assert.deepEqual(parseTextTriggers(''), []);
  assert.deepEqual(defaultTextTriggers('Atlas'), ['@atlas', '#atlas']);
  assert.deepEqual(defaultTextTriggers(''), []);
  const words = ['@atlas', '#atlas'];
  for (const text of ['@atlas how are you?', 'hey @Atlas, ping', '(#ATLAS) check', 'done @atlas.', '@atlas']) assert.equal(Boolean(matchTextTrigger(text, words)), true, text);
  for (const text of ['@atlassian down?', 'mail me@atlas.io', 'x#atlas', 'atlas only', '@atlas-team', '@atlas.io']) assert.equal(matchTextTrigger(text, words), '', text);
  assert.equal(stripTextTriggers('@atlas how are. you?', words), 'how are. you?');
  assert.equal(stripTextTriggers('please #Atlas summarize this', words), 'please summarize this');
});

test('only bare Workspace Events payloads are text-trigger candidates; Chat interaction events are not', () => {
  assert.equal(isMessageCreatedEventType(MESSAGE_CREATED), true);
  assert.equal(isMessageCreatedEventType(MESSAGE_BATCH_CREATED), true);
  assert.equal(isMessageCreatedEventType('google.workspace.chat.message.v1.updated'), false);
  assert.equal(isWorkspaceEventsPayload({ message: { name: 'spaces/A/messages/1' } }), true);
  assert.equal(isWorkspaceEventsPayload({ messages: [] }), true);
  // A Pub/Sub-connected app's own interaction events share the ce-type: never treated as triggers.
  assert.equal(isWorkspaceEventsPayload({ chat: { messagePayload: { message: {} } } }), false);
  assert.equal(isWorkspaceEventsPayload({ type: 'MESSAGE', message: {} }), false);
  assert.equal(isWorkspaceEventsPayload(null), false);
  const [item] = parseMessageCreatedEvent({ message: { name: 'spaces/A/messages/1', text: '@atlas hi', sender: { name: 'users/9', type: 'HUMAN', displayName: 'Ext' }, createTime: iso(Date.now()) } },
    { 'ce-type': MESSAGE_CREATED, 'ce-time': iso(Date.now()) });
  assert.equal(item.space, 'spaces/A');
  assert.equal(item.senderName, 'users/9');
  assert.equal(item.senderDisplayName, 'Ext');
  assert.equal(createdIsFresh(item), true);
  assert.equal(createdIsFresh({ createTime: iso(Date.now() - 2 * 3600_000) }), false, 'an hour-plus old message never acts');
  assert.equal(createdIsFresh({ createTime: 'nope' }), false);
});

test('subscriptions carry message.created, and direct messages are never subscribed', async () => {
  assert.ok(SUBSCRIPTION_EVENT_TYPES.includes(MESSAGE_CREATED));
  const calls = [];
  const client = { list: async () => [], create: async ({ space }) => { calls.push(space); return { name: `subscriptions/${space.slice(7)}` }; },
    renew: async () => {}, reactivate: async () => {}, remove: async () => {}, setEventTypes: async () => {} };
  const manager = createReactionSubscriptions({ client, topic: TOPIC, log: quiet, intervalMs: 1e9,
    listSpaces: async () => [{ name: 'spaces/ROOM', spaceType: 'SPACE' }, { name: 'spaces/DM', spaceType: 'DIRECT_MESSAGE' }, { name: 'spaces/GROUP', spaceType: 'GROUP_CHAT' }] });
  await manager.start(); manager.stop();
  assert.deepEqual(calls, ['spaces/ROOM', 'spaces/GROUP']);
  assert.notEqual(manager.status.state, 'degraded', 'a DM is not counted as a failed space');
});

// ── Workspace Events → transport → durable inbox → ingest ──────────────────────────────────
let n = 0;
async function fixture({ spaceType = 'SPACE', triggers = '@atlas, #atlas', members = [] } = {}) {
  const space = `spaces/TT${++n}`;
  const posts = [];
  const connector = { platform: 'googlechat', async post(p) {
    posts.push(p); return { messageId: `${space}/messages/bot-${posts.length}`, conversationId: p.conversationId, threadKey: p.threadKey };
  }, async edit() {}, async directory() { return null; } };
  const runs = [];
  const ingest = createIngest({ connector, run: async args => { runs.push(args); return { content: 'done', engine: 'claude' }; }, log: quiet });
  const delivered = [];
  const api = {
    getMessage: async () => { const e = new Error('nf'); e.status = 404; throw e; },
    getSpace: async name => ({ name, spaceType, displayName: spaceType === 'DIRECT_MESSAGE' ? '' : 'Room' }),
    listSpaces: async () => [],
    listMembers: async () => members,
  };
  const transport = await startGoogleChat({
    subscription: `projects/cg-test/subscriptions/tt-${n}`, reactionTopic: TOPIC, botUserId: APP,
    getTextTriggers: () => triggers, capabilities: googleChatAdapter.capabilities, log: quiet,
    onMessage: async (m, opts) => { delivered.push(m); return ingest(m, opts); },
    deps: { auth: { token: async () => 't' }, api, eventsApi: api, connector, puller: { start() {}, async stop() {} },
      reactionSubscriptions: { start() {}, stop() {}, reconcile() {}, status: { state: 'active', active: 1, spaces: 1 } } },
  });
  const created = (id, text, { sender = { name: 'users/owner', type: 'HUMAN', displayName: 'Owner' }, thread = 'T1', at = Date.now(), annotations = [] } = {}) =>
    transport.onEvent({ message: { name: `${space}/messages/${id}`, text, sender, thread: { name: `${space}/threads/${thread}` }, space: { name: space }, createTime: iso(at), annotations } },
      { 'ce-type': MESSAGE_CREATED, 'ce-time': iso(at), 'ce-id': `ce-${Math.random()}` });
  // A real @mention: the interaction event a Pub/Sub-connected app receives under the same ce-type.
  const mentioned = (id, text) => transport.onEvent({ chat: { messagePayload: {
    message: { name: `${space}/messages/${id}`, text: `@Atlas ${text}`, argumentText: text, sender: OWNER, thread: { name: `${space}/threads/T1` },
      annotations: [{ type: 'USER_MENTION', startIndex: 0, length: 6, userMention: { user: { name: APP, type: 'BOT', displayName: 'Atlas' } } }] },
    space: { name: space, spaceType, displayName: 'Room' } } } }, { 'ce-type': MESSAGE_CREATED });
  return { space, posts, delivered, runs, transport, created, mentioned };
}
const OWNER = { name: 'users/owner', email: 'owner@tt.test', displayName: 'Owner', type: 'HUMAN' };
await setUser('owner@tt.test', { approved: true, name: 'Owner', googleChatUserName: 'users/owner' });

test('plain-text "@atlas" from an approved person runs once, as that person, with the trigger removed', async () => {
  const f = await fixture();
  try {
    await f.created('m1', '@atlas how are. you?');
    await f.created('m1', '@atlas how are. you?'); // Pub/Sub redelivery
    await settle(() => f.runs.length === 1, 'ran once');
    const inbound = f.delivered[0];
    assert.equal(inbound.userId, 'owner@tt.test');
    assert.equal(inbound.mentionsBot, true);
    assert.equal(inbound.text, 'how are. you?');
    assert.equal(inbound.threadKey, `${f.space}/threads/T1`);
    await f.created('m2', 'please #Atlas summarize');
    await settle(() => f.runs.length === 2, 'the hashtag form runs too');
    await pause(20);
    assert.equal(f.runs.length, 2);
  } finally { await f.transport.stop(); }
});

test('a real mention is answered once; non-triggers, bots, stale messages and DMs never act', async () => {
  const f = await fixture();
  try {
    await f.mentioned('real', 'first');
    await settle(() => f.runs.length === 1, 'the interaction event ran');
    // The same message arriving through the subscription (with the app's mention) is not run again.
    await f.created('real', '@Atlas first', { annotations: [{ type: 'USER_MENTION', userMention: { user: { name: APP, type: 'BOT' } } }] });
    await f.created('plain', 'atlas is a word here');
    await f.created('other', '@atlassian is down');
    await f.created('bot', '@atlas from a bot', { sender: { name: 'users/otherbot', type: 'BOT' } });
    await f.created('self', '@atlas my own answer', { sender: { name: APP, type: 'BOT' } });
    await f.created('stale', '@atlas late', { at: Date.now() - 2 * 3600_000 });
    await pause(40);
    assert.equal(f.runs.length, 1);
  } finally { await f.transport.stop(); }
  const dm = await fixture({ spaceType: 'DIRECT_MESSAGE' });
  try {
    await dm.created('d1', '@atlas in a DM');
    await pause(40);
    assert.equal(dm.runs.length, 0, 'a DM is delivered as an ordinary message, never through a trigger');
  } finally { await dm.transport.stop(); }
});

test('an outside member is identified by Google and refused, also where the retired "everyone" default is still stored', async () => {
  const members = [{ id: 'users/ext', email: 'Guest@Partner.example', name: 'Partner Guest' }];
  const closed = await fixture({ members });
  try {
    await closed.created('e1', '@atlas can you help?', { sender: { name: 'users/ext', type: 'HUMAN', displayName: 'Partner Guest' } });
    await settle(() => closed.posts.some(p => /not approved/.test(p.text)), 'refused by the channel policy');
    assert.equal(closed.delivered[0].userId, 'guest@partner.example', 'the e-mail Google shares, never a guessed person');
    assert.equal(closed.runs.length, 0);
  } finally { await closed.transport.stop(); }

  const before = getSettings().defaultChannelAccess;
  saveSettings({ defaultChannelAccess: 'everyone' });
  const open = await fixture({ members: [] });
  try {
    await open.created('e2', '#atlas hello', { sender: { name: 'users/anon', type: 'HUMAN', displayName: 'Anon' } });
    // A stored "everyone" default reads as "approved": a person who is not approved is refused.
    await settle(() => open.posts.some(p => /not approved|not a ChannelGate user/.test(p.text)), 'refused: there is no open channel');
    assert.equal(open.runs.length, 0);
    assert.equal(open.delivered[0].userId, 'gchat:users/anon', 'no e-mail: a synthetic id of its own');
    assert.equal(open.delivered[0].raw?.unrecognizedUser, true);
  } finally {
    await open.transport.stop();
    saveSettings({ defaultChannelAccess: before || 'approved' });
  }
});
