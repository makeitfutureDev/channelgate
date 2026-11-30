import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureTestEnv } from './helpers.js';
ensureTestEnv();
const { renderInboundMentions } = await import('../src/platforms/inbound-mentions.ts');
const { buildDirectory, normalizeName, _resetDirectory } = await import('../src/slack/directory.js');
const { buildNameDirectory } = await import('../src/platforms/format/mentions.js');
const { resolveMentions, defangControlSeqs } = await import('../src/slack/format.js');
const { normalizeActivity } = await import('../src/platforms/msteams/activity.js');
const { normalizeGraphEvents } = await import('../src/platforms/msteams/graph-activity.js');
const { normalizeMessage } = await import('../src/platforms/googlechat/events.js');
const { createIngest } = await import('../src/platforms/ingest.js');
const { setUser, upsertChannelEntry, saveChannelMeta } = await import('../src/config/store.js');
const { saveSettings } = await import('../src/config/settings.js');
const { mentionsBot, stripMentions, parseSlashCommand } = await import('../src/slack/message-normalize.js');
const { liftMentionSelector } = await import('../src/config/model-shortcuts.js');
const directory = buildDirectory([
  { id: 'UTARGET', name: 'contact', real_name: 'Contact Member', profile: { display_name: 'Contact' } },
  { id: 'UOTHER', name: 'other', real_name: 'Other Member' },
]);
const target = { token: '<@UTARGET>', id: 'UTARGET' };

test('inbound mention: raw Slack identities round-trip through sanctioned outbound names', async () => {
  const text = await renderInboundMentions('Post "<@UTARGET> done", then <@UTARGET>.', [target], async () => directory);
  assert.equal(text, 'Post "@contact (user UTARGET) done", then @contact (user UTARGET).');
  assert.equal(await renderInboundMentions('Hello<@UTARGET>', [target], async () => directory), 'Hello @contact (user UTARGET)');
  assert.equal(resolveMentions(defangControlSeqs('@contact done'), directory), '<@UTARGET> done');
  assert.equal(resolveMentions(defangControlSeqs('<@UTARGET> done'), directory), '&lt;@UTARGET> done');
});

test('inbound mention: ambiguous, unsupported, missing and reserved aliases never become fabricated pings', async () => {
  const dir = buildNameDirectory([
    { id: '1', names: ['Sam', 'Sam Lee', 'one'] }, { id: '2', names: ['Sam', 'Sam Ross'] },
    { id: '3', names: ['☀️ Sunshine', 'Sun Shine'] }, { id: '4', names: ['everyone'] },
    { id: '5', names: ['One Two Three Four Five Six'] },
  ], normalizeName);
  for (const [id, name, expected] of [['1', 'Sam', '@sam lee (user 1)'], ['3', '☀️ Sunshine', '@sun shine (user 3)'],
    ['4', 'everyone', '(user 4; name everyone)'], ['5', '', '(user 5)'], ['missing', '', '(user missing)']]) {
    assert.equal(await renderInboundMentions('TOKEN', [{ token: 'TOKEN', id, name }], async () => dir), expected);
  }
  assert.equal(await renderInboundMentions('<@UTARGET>', [target], async () => { throw Error('no roster'); }), '(user UTARGET)');
});

test('inbound mention: duplicate display tokens cannot choose between different people', async () => {
  const dir = buildNameDirectory([{ id: '1', names: ['Sam Lee'] }, { id: '2', names: ['Sam Ross'] }], normalizeName);
  const refs = [{ token: '@Sam', id: '1', name: 'Sam Lee' }, { token: '@Sam', id: '2', name: 'Sam Ross' }];
  assert.equal(await renderInboundMentions('ask @Sam', refs, async () => dir), 'ask (users 1, 2; ambiguous mention)');
});

test('inbound mention: ordinary text and bot-only removal do not read a directory', async () => {
  const never = async () => assert.fail('unnecessary directory read');
  assert.equal(await renderInboundMentions('hello', [target], never), 'hello');
  assert.equal(await renderInboundMentions('legacy', undefined, never), 'legacy');
  assert.equal(await renderInboundMentions('<at>Bot</at> hi', [{ token: '<at>Bot</at>', id: 'bot', bot: true }], never), 'hi');
  const native = '<@UBOT>:sol /help <@UTARGET>';
  assert.equal(mentionsBot(native, 'UBOT'), true);
  assert.equal(stripMentions(native, 'UBOT'), ':sol /help <@UTARGET>');
  assert.match(liftMentionSelector(native, 'UBOT'), /^:sol/);
  assert.deepEqual(parseSlashCommand(stripMentions('<@UBOT> /help <@UTARGET>', 'UBOT')), { cmd: 'help', arg: '<@UTARGET>' });
});

const teamsMessage = () => normalizeActivity({ type: 'message', id: '100', from: { id: '29:author', name: 'Author' },
  conversation: { id: '19:mentions@thread.v2', conversationType: 'groupchat' },
  text: '<at>Bot</at> schedule "<at>Contact</at> done"', entities: [
    { type: 'mention', text: '<at>Bot</at>', mentioned: { id: '28:bot', name: 'Bot' } },
    { type: 'mention', text: '<at>Contact</at>', mentioned: { id: '29:target', name: 'Contact' } },
  ] }, { botId: '28:bot' });
const chatMessage = () => normalizeMessage({ space: { name: 'spaces/MENTIONS', displayName: 'Mentions' }, message: {
  name: 'spaces/MENTIONS/messages/1', sender: { name: 'users/author', displayName: 'Author' },
  text: '<users/bot> schedule "<users/123> done"', argumentText: 'schedule "<users/123> done"',
  annotations: [{ type: 'USER_MENTION', userMention: { user: { name: 'users/bot', type: 'BOT' } } },
    { type: 'USER_MENTION', userMention: { user: { name: 'users/123', displayName: 'Contact' } } }],
} });

for (const platform of ['msteams', 'googlechat']) {
  test(`inbound mention: ${platform} engine gets names and IDs after unchanged admission and command handling`, async () => {
    const message = platform === 'msteams' ? teamsMessage() : chatMessage();
    const nativeText = message.text;
    await setUser(message.userId, { approved: false });
    let reads = 0, runs = 0, seen;
    const dir = buildNameDirectory([{ id: platform === 'msteams' ? '29:target' : '123', names: ['Contact'] }], normalizeName);
    const connector = { platform, post: async () => ({ messageId: '2' }), edit: async () => {},
      directory: async () => { reads++; return dir; } };
    const ingest = createIngest({ connector, run: async args => { runs++; seen = args.text; return { content: 'Done.' }; } });
    assert.deepEqual(await ingest(message), { skipped: 'unauthorized' });
    assert.equal(reads, 0);
    await setUser(message.userId, { approved: true });
    await ingest(message);
    assert.equal(runs, 1);
    assert.equal(seen, `schedule "@Contact (user ${platform === 'msteams' ? '29:target' : '123'}) done"`);
    assert.equal(message.text, nativeText);
    assert.equal(message.mentionsBot, true);
  });
}

test('inbound mention: Google annotation offsets use original text and preserve name-form mentions', async () => {
  const text = '@Bot ask @Contact';
  const message = normalizeMessage({ space: { name: 'spaces/OFFSETS' }, message: {
    text, argumentText: 'ask @Contact', sender: { name: 'users/a' }, annotations: [
      { type: 'USER_MENTION', length: 4, userMention: { user: { name: 'users/b', type: 'BOT' } } },
      { type: 'USER_MENTION', startIndex: 9, length: 8, userMention: { user: { name: 'users/123', displayName: 'Contact' } } },
    ],
  } });
  const dir = buildNameDirectory([{ id: '123', names: ['Contact'] }], normalizeName);
  assert.equal(await renderInboundMentions(message.text, message.mentions, async () => dir), 'ask @Contact (user 123)');
});

test('inbound mention: Teams Graph edits retain people with Bot Framework identities', async () => {
  const [message] = await normalizeGraphEvents({ id: '1', messageType: 'message', from: { user: { id: 'author' } },
    lastEditedDateTime: '2026-11-30T00:01:00Z', body: { contentType: 'html', content: '<p><at id="0">Bot</at> ask <at id="1">Contact</at> &amp; wait</p>' },
    mentions: [{ id: 0, mentionText: 'Bot', mentioned: { application: { id: 'bot' } } },
      { id: 1, mentionText: 'Contact', mentioned: { user: { id: 'target' } } }],
  }, { startedAt: '2026-11-30T00:00:00Z', conversationId: 'teams:19:graph@thread.v2',
    context: { conversation: { id: '19:graph@thread.v2', conversationType: 'groupchat' } } }, {
    now: () => Date.parse('2026-11-30T00:02:00Z'), botId: '28:bot', resolveMember: async id => ({ id: `29:${id}`, name: id }),
  });
  assert.equal(message.text, 'ask & wait');
  const dir = buildNameDirectory([{ id: '29:target', names: ['Contact'] }], normalizeName);
  assert.equal(await renderInboundMentions(message.promptText, message.mentions, async () => dir), 'ask @Contact (user 29:target) & wait');
});

test('inbound mention: Slack real pipeline hands named current request to both engine CLIs', async () => {
  const { useFakeRuntime } = await import('./runtime-fake.js');
  const runtime = await useFakeRuntime();
  process.env.PATH = `${fileURLToPath(new URL('./fixtures', import.meta.url))}${path.delimiter}${process.env.PATH || ''}`;
  process.env.SESSION_KEEPALIVE = '0';
  saveSettings({ memoryReviewEvery: 0, composioMode: 'personal' });
  const { processMessageEvent } = await import('../src/slack/message-pipeline.js');
  for (const engine of ['claude', 'codex']) {
    _resetDirectory();
    const channel = `CMENTION${engine.toUpperCase()}`, author = `UAUTHOR${engine.toUpperCase()}`;
    const entry = await upsertChannelEntry(channel, { name: channel, type: 'channel' });
    await saveChannelMeta(entry.slug, { channelId: channel, type: 'channel', engine, access: 'approved', template: 'custom' });
    await setUser(author, { approved: true });
    const ok = async () => ({ ok: true });
    const client = { apiCall: ok, chat: { postMessage: async () => ({ ts: '101.1' }), update: ok, delete: ok, postEphemeral: ok },
      users: { info: async ({ user }) => ({ user: { id: user, real_name: 'Author' } }), list: async () => ({ members: [
        { id: 'UTARGET', name: 'contact', profile: { display_name: 'Contact' } },
      ] }) },
      conversations: { info: async () => ({ channel: { id: channel } }), members: async () => ({ members: [author, 'UTARGET'] }),
        history: async () => ({ messages: [] }), replies: async () => ({ messages: [] }) },
      chatStream: () => ({ ts: '102.1', append: ok, stop: ok }) };
    const before = runtime.calls.spawn.length;
    await processMessageEvent({ type: 'message', channel, channel_type: 'channel', user: author,
      text: '<@UBOT> schedule "<@UTARGET> done"', ts: '100.1' }, client, { botUserId: 'UBOT', teamId: 'TTEST' });
    const args = runtime.calls.spawn.slice(before).flatMap(call => call.args).join('\n');
    assert.match(args, /schedule "@contact \(user UTARGET\) done"/);
    assert.doesNotMatch(args, /<@UTARGET>/);
  }
});
