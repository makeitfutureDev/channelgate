import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { ensureTestEnv, tempDir } from './helpers.js';

ensureTestEnv();
process.env.PATH = `${fileURLToPath(new URL('./fixtures', import.meta.url))}${path.delimiter}${process.env.PATH || ''}`;
process.env.SESSION_KEEPALIVE = '0';
process.env.PROGRESS_VIEW = 'shimmer';
const { useFakeRuntime } = await import('./runtime-fake.js');
const backend = await useFakeRuntime();
const { saveSettings } = await import('../src/config/settings.js');
const { patchChannelMeta, setUser, upsertChannelEntry } = await import('../src/config/store.js');
const { processMessageEvent } = await import('../src/slack/message-pipeline.js');
const { postVoiceTranscripts } = await import('../src/slack/voice-transcripts.js');

test('long transcripts preserve clip order, Unicode and literal control text in bounded Slack blocks', async () => {
  const posts = [];
  const long = 'hello 😀 <@U123> <!channel> & ``` '.repeat(220);
  await postVoiceTranscripts({ chat: { async postMessage(p) { posts.push(p); } } }, {
    channel: 'D_VOICE', thread_ts: '123.456',
    transcripts: [{ name: 'first.wav', text: long }, { name: 'empty.wav', text: '' }, { name: 'last.wav', text: 'Last clip' }],
  });
  assert.ok(posts.length > 2);
  const combined = posts.map(p => p.blocks[0].text.text).join('');
  assert.equal(combined, `🎙️ Transcript — first.wav\n\n${long.trim()}🎙️ Transcript — last.wav\n\nLast clip`);
  for (const p of posts) {
    assert.equal(p.channel, 'D_VOICE'); assert.equal(p.thread_ts, '123.456');
    assert.ok(p.blocks[0].text.text.length <= 3000);
    assert.equal(p.blocks[0].text.type, 'plain_text'); assert.equal(p.parse, 'none');
    assert.equal(p.mrkdwn, false); assert.equal(p.unfurl_links, false);
    assert.doesNotMatch(p.text, /<@|<!channel>/);
    assert.equal(p.blocks[0].text.text.isWellFormed(), true);
  }
});

test('transcript notices redact token-shaped strings before chunking', async () => {
  const posts = [];
  await postVoiceTranscripts({ chat: { async postMessage(p) { posts.push(p); } } }, {
    channel: 'D_VOICE', thread_ts: '123.456', transcripts: [{ name: 'voice.wav', text: 'xoxb-fixture-secret' }],
  });
  assert.match(posts[0].blocks[0].text.text, /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(posts), /fixture-secret/);
});

function slack(onTranscript) {
  const posts = []; let seq = 0;
  const ok = async () => ({ ok: true });
  const client = {
    posts,
    chat: { async postMessage(p) { if (p.blocks?.[0]?.text?.type === 'plain_text') await onTranscript(p); posts.push(p); return { ok: true, ts: `bot.${++seq}` }; }, update: ok, postEphemeral: ok },
    users: { info: async ({ user }) => ({ user: { id: user, real_name: 'Voice fixture' } }), list: async () => ({ members: [], response_metadata: {} }) },
    conversations: { history: async () => ({ messages: [] }), replies: async () => ({ messages: [], response_metadata: {} }) },
    apiCall: ok,
  };
  client.chatStream = ({ channel, thread_ts }) => {
    let text = '';
    return { ts: `stream.${++seq}`, append: async ({ markdown_text = '' }) => { text += markdown_text; }, stop: async ({ markdown_text = '' } = {}) => { posts.push({ channel, thread_ts, text: text + markdown_text }); return { ok: true }; } };
  };
  return client;
}

const clip = { id: 'F_VOICE', name: 'voice.wav', mimetype: 'audio/wav', transcription: { status: 'complete', preview: { content: 'Please say hello.', has_more: false } } };

for (const engine of ['claude', 'codex']) {
  test(`${engine}: Slack awaits transcript delivery before spawning; the answer follows it in the same thread`, async () => {
    saveSettings({ engine, whisperEnabled: false, slackBotToken: 'xoxb-test-voice', composioMode: 'personal' });
    await setUser('U_VOICE', { approved: true });
    const before = backend.calls.spawn.length;
    let release; const pendingPost = new Promise(resolve => { release = resolve; });
    let arrived; const posting = new Promise(resolve => { arrived = resolve; });
    const client = slack(async () => { arrived(); await pendingPost; });
    const event = { type: 'message', channel: `D_VOICE_${engine}`, channel_type: 'im', user: 'U_VOICE', text: '', files: [clip], ts: '3000.001', thread_ts: '3000.000' };
    const turn = processMessageEvent(event, client, { botUserId: 'U_BOT' });
    try {
      await Promise.race([posting, turn.then(() => { throw new Error(`transcript not posted: ${JSON.stringify(client.posts)}`); })]);
      assert.equal(backend.calls.spawn.length, before, 'no engine starts while transcript delivery is pending');
    } finally { release(); }
    await turn;
    const transcript = client.posts.findIndex(p => p.blocks?.[0]?.text?.type === 'plain_text');
    const reply = client.posts.findIndex(p => /[Ss]tub.*reply/.test(p.text || ''));
    assert.ok(transcript >= 0); assert.ok(reply > transcript, JSON.stringify(client.posts));
    assert.match(client.posts[reply].text, engine === 'codex' ? /Codex stub reply/ : /Stub engine reply/);
    assert.equal(client.posts[transcript].thread_ts, event.thread_ts);
    assert.equal(client.posts[reply].thread_ts, event.thread_ts);
    assert.ok(backend.calls.spawn.length > before);
  });
}

test('failed Slack transcript delivery prevents engine processing and reports the failure', async () => {
  saveSettings({ whisperEnabled: false, slackBotToken: 'xoxb-test-voice' });
  await setUser('U_VOICE', { approved: true });
  const before = backend.calls.spawn.length;
  const client = slack(async () => { throw new Error('fixture delivery failure'); });
  await processMessageEvent({ type: 'message', channel: 'D_VOICE_FAILED', channel_type: 'im', user: 'U_VOICE', text: '', files: [clip], ts: '3001.001' }, client, { botUserId: 'U_BOT' });
  assert.equal(backend.calls.spawn.length, before);
  assert.ok(client.posts.some(p => /processing hasn’t started/.test(p.text || '')));
});

for (const engine of ['claude', 'codex']) {
  test(`${engine}: silent local voice reports no speech and starts no engine or successful transcript`, async (t) => {
    const dir = tempDir('cg-test-silent-intake-');
    const ffmpeg = path.join(dir, 'ffmpeg-fixture');
    const whisper = path.join(dir, 'whisper-fixture');
    const modelMarker = path.join(dir, 'model-started');
    await writeFile(ffmpeg, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv.at(-1), 'decoded silent wav');
process.stderr.write('[Parsed_volumedetect_0 @ 0x123] max_volume: -91.0 dB');
`, { mode: 0o700 });
    await writeFile(whisper, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(modelMarker)}, 'called');
process.stdout.write('you');
`, { mode: 0o700 });
    const originalFetch = globalThis.fetch;
    const envNames = ['WHISPER_FFMPEG_PATH', 'WHISPER_CLI_PATH', 'WHISPER_MODEL_PATH'];
    const previousEnv = envNames.map(name => process.env[name]);
    t.after(() => {
      globalThis.fetch = originalFetch;
      envNames.forEach((name, index) => { if (previousEnv[index] === undefined) delete process.env[name]; else process.env[name] = previousEnv[index]; });
    });
    process.env.WHISPER_FFMPEG_PATH = ffmpeg;
    process.env.WHISPER_CLI_PATH = whisper;
    process.env.WHISPER_MODEL_PATH = path.join(dir, 'model');
    // An installed gateway has its model on disk: local Whisper is only tried when it is.
    await writeFile(process.env.WHISPER_MODEL_PATH, 'model fixture');
    let downloads = 0;
    globalThis.fetch = async url => {
      if (String(url) === 'https://files.slack.com/silent.wav') {
        downloads++;
        return new Response(Buffer.alloc(100), { headers: { 'content-type': 'audio/wav' } });
      }
      if (String(url) === 'https://slack.com/api/files.info') assert.fail('proven silence must not query Slack transcripts');
      throw new Error(`Unexpected fixture fetch: ${url}`);
    };
    saveSettings({ engine, whisperEnabled: true, slackBotToken: 'xoxb-test-voice', composioMode: 'personal' });
    await setUser('U_VOICE', { approved: true });
    const before = backend.calls.spawn.length;
    const client = slack(async () => assert.fail('silence must never post a successful transcript'));
    await processMessageEvent({ type: 'message', channel: `D_SILENT_${engine}`, channel_type: 'im', user: 'U_VOICE', text: '',
      files: [{ id: 'F_SILENT', name: 'silent.wav', mimetype: 'audio/wav', url_private: 'https://files.slack.com/silent.wav', transcription: { status: 'complete', preview: { content: 'you', has_more: false } } }], ts: '3010.001',
    }, client, { botUserId: 'U_BOT' });
    assert.equal(downloads, 1, 'local conversion path was reached');
    assert.equal(existsSync(modelMarker), false, 'silence never reaches the model');
    assert.equal(backend.calls.spawn.length, before, 'neither engine starts');
    assert.ok(client.posts.some(p => /No speech detected/.test(p.text || '')), JSON.stringify(client.posts));
    assert.equal(client.posts.some(p => p.blocks?.[0]?.text?.type === 'plain_text'), false);
  });
}

// Regression: a system-service install had Voice notes "on" (an unset setting) with no ffmpeg,
// whisper.cpp or model. Every clip failed locally and Slack answered "disabled or unavailable",
// while the admin UI showed the feature as active.
test('Whisper on but not installed: no raw-audio download, and the reply names what is missing', async (t) => {
  const dir = tempDir('cg-test-whisper-missing-');
  const envNames = ['WHISPER_FFMPEG_PATH', 'WHISPER_CLI_PATH', 'WHISPER_MODEL_PATH'];
  const previousEnv = envNames.map(name => process.env[name]);
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    envNames.forEach((name, index) => { if (previousEnv[index] === undefined) delete process.env[name]; else process.env[name] = previousEnv[index]; });
  });
  process.env.WHISPER_FFMPEG_PATH = path.join(dir, 'absent-ffmpeg');
  process.env.WHISPER_CLI_PATH = path.join(dir, 'absent-whisper-cli');
  process.env.WHISPER_MODEL_PATH = path.join(dir, 'absent-model');
  const fetched = [];
  globalThis.fetch = async (url) => {
    fetched.push(String(url));
    if (String(url) === 'https://slack.com/api/files.info') return Response.json({ ok: true, file: { id: 'F_PENDING', transcription: { status: 'processing' } } });
    throw new Error(`unexpected fetch ${url}`);
  };
  saveSettings({ whisperEnabled: true, slackBotToken: 'xoxb-test-voice' });
  await setUser('U_VOICE', { approved: true });
  const before = backend.calls.spawn.length;
  const client = slack(async () => {});
  const pending = { id: 'F_PENDING', name: 'voice.wav', mimetype: 'audio/wav', url_private_download: 'https://files.slack.com/pending.wav', transcription: { status: 'processing' } };
  await processMessageEvent({ type: 'message', channel: 'D_VOICE_MISSING', channel_type: 'im', user: 'U_VOICE', text: '', files: [pending], ts: '3002.001' }, client, { botUserId: 'U_BOT' });
  assert.equal(backend.calls.spawn.length, before, 'no engine starts without a transcript');
  assert.deepEqual(fetched, ['https://slack.com/api/files.info'], 'the raw audio is never downloaded for a doomed local attempt');
  const notice = client.posts.find(p => /🎙️/.test(p.text || ''));
  assert.ok(notice, JSON.stringify(client.posts));
  assert.match(notice.text, /turned on but not installed on this server \(missing: ffmpeg, whisper\.cpp, speech model\)/);
  assert.match(notice.text, /npm run whisper:install/);
  assert.match(notice.text, /Generate transcript/);
  assert.doesNotMatch(notice.text, /disabled or unavailable/);
});

for (const engine of ['claude', 'codex']) {
  test(`${engine}: Slack :tcloud transcribes audio and video before the engine runs`, async (t) => {
    const channel = `D_GEMINI_${engine}`;
    await setUser('U_VOICE', { approved: true });
    const entry = await upsertChannelEntry(channel, { isDM: true });
    await patchChannelMeta(entry.slug, { allowNetwork: true });
    saveSettings({
      engine, whisperEnabled: false, slackBotToken: 'xoxb-test-voice',
      transcriptionProvider: 'local', transcriptionGeminiModel: 'gemini-3.8-flash',
      transcriptionGeminiApiKey: 'fixture-gemini-transcription-key',
    });
    const mediaTypes = [];
    const deletes = [];
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      const url = new URL(input);
      if (url.hostname === 'files.slack.com') return new Response('fixture media');
      assert.equal(url.hostname, 'generativelanguage.googleapis.com');
      if (url.pathname === '/upload/v1beta/files') {
        if (!url.search) return new Response(null, { headers: { 'x-goog-upload-url': url.href + '?upload_id=fixture' } });
        for await (const _chunk of init.body) { /* consume the request stream */ }
        return Response.json({ file: { name: 'files/fixture', state: 'ACTIVE' } });
      }
      if (init.method === 'DELETE') {
        deletes.push(url.pathname);
        return new Response(null);
      }
      assert.equal(url.pathname, '/v1beta/interactions');
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'gemini-3.8-flash');
      const type = body.input[1].type;
      mediaTypes.push(type);
      const text = type === 'video'
        ? JSON.stringify({ transcript: engine === 'claude' ? 'Șapte stele albastre.' : '', visualObservations: '[00:00:00] A blue square appears.' })
        : 'Șapte stele albastre.';
      return Response.json({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text }] }] });
    });
    const before = backend.calls.spawn.length;
    const client = slack(() => assert.equal(backend.calls.spawn.length, before, 'transcripts must be delivered before the engine starts'));
    await processMessageEvent({
      type: 'message', channel, channel_type: 'im', user: 'U_VOICE', text: ':tcloud Quote the speech.', ts: '3011.001',
      files: [
        { ...clip, url_private: 'https://files.slack.com/clip.wav' },
        { id: 'FVIDEO', name: 'demo.mp4', mimetype: 'video/mp4', url_private: 'https://files.slack.com/demo.mp4' },
      ],
    }, client, { botUserId: 'U_BOT' });
    assert.deepEqual(mediaTypes, ['audio', 'video'], JSON.stringify(client.posts));
    assert.equal(deletes.length, 2);
    const transcripts = client.posts.filter((post) => post.blocks?.[0]?.text?.type === 'plain_text');
    assert.equal(transcripts.length, engine === 'claude' ? 2 : 1);
    assert.ok(transcripts.every((post) => post.thread_ts === '3011.001'));
    assert.equal(backend.calls.spawn.length, before + 1);
    const run = JSON.stringify(backend.calls.spawn.at(-1));
    assert.match(run, /Quote the speech/);
    assert.match(run, /Șapte stele albastre/);
    assert.match(run, /Gemini visual observations/);
    assert.match(run, /A blue square appears/);
    assert.doesNotMatch(run, /analyze_video\.py|:tcloud|fixture-gemini-transcription-key/);
  });
}
