// Channel access "Everyone in this channel" and the per-person access request card.
//
// "everyone" admits ANY human member of a channel to talk to the agent — approved or not, inside
// or outside the organization — but grants nothing that needs a standing identity: approvals,
// network widening, personal scope. A refused person in a channel gets ONE durable card the
// channel's admins/managers can approve; approval adds them to that channel's named guests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestEnv } from './helpers.js';
ensureTestEnv();

const { isAuthorized, isIndividuallyAuthorized, admittedByOpenAccess, authorizationDenialReason, accessRequestReply } = await import('../src/gateway/modes.js');
const { CHANNEL_ACCESS_MODES, getDefaultChannelAccess, saveSettings, getSettings } = await import('../src/config/settings.js');
const { requestChannelAccess, executeChannelAccessApproval, channelAccessAction, CHANNEL_ACCESS_ACTION } = await import('../src/gateway/channel-access-approvals.js');
const { upsertChannelEntry, saveChannelMeta, getChannelMeta, setUser } = await import('../src/config/store.js');

const roles = (admin = false, approved = false) => ({ isAdminUser: admin, isApprovedUser: approved });

test('"everyone" admits every member of a channel, never a DM stranger, and honours exclusions', () => {
  const open = { access: 'everyone' };
  assert.equal(isAuthorized(open, 'stranger@else.example', false, roles()), true, 'unapproved / external member');
  assert.equal(isAuthorized(open, 'gchat:users/9', false, roles()), true, 'unrecognized Google Chat member');
  assert.equal(isAuthorized(open, '', false, roles()), false, 'no author, no admission');
  assert.equal(isAuthorized(open, 'stranger@else.example', true, roles()), false, 'a DM stays approved-only');
  assert.equal(isAuthorized({ ...open, excludedUsers: ['x@y.example'] }, 'x@y.example', false, roles()), false, 'an exclusion still applies');
  // Default and the other policies are unchanged.
  assert.equal(isAuthorized({}, 'stranger@else.example', false, roles()), false);
  assert.equal(isAuthorized({ access: 'admins' }, 'a@b.example', false, roles(false, true)), false);
  assert.ok(CHANNEL_ACCESS_MODES.includes('everyone'));
});

test('open access is talk-only: individual authorization and personal scope ignore it', () => {
  const open = { access: 'everyone' };
  assert.equal(isIndividuallyAuthorized(open, 'stranger@else.example', false, roles()), false);
  assert.equal(admittedByOpenAccess(open, 'stranger@else.example', false, roles()), true);
  assert.equal(isIndividuallyAuthorized(open, 'member@org.example', false, roles(false, true)), true, 'an approved member keeps everything');
  assert.equal(admittedByOpenAccess(open, 'member@org.example', false, roles(false, true)), false);
  assert.equal(isIndividuallyAuthorized({ ...open, allowedUsers: ['guest@else.example'] }, 'guest@else.example', false, roles()), true, 'a named guest is an individual grant');
  assert.equal(admittedByOpenAccess({ access: 'approved' }, 'member@org.example', false, roles(false, true)), false);
});

test('new channels take the gateway default, which may be "everyone"; invalid values fall back', () => {
  const before = getSettings().defaultChannelAccess;
  try {
    saveSettings({ defaultChannelAccess: 'everyone' });
    assert.equal(getDefaultChannelAccess(), 'everyone');
    saveSettings({ defaultChannelAccess: 'bogus' });
    assert.equal(getDefaultChannelAccess(), 'approved');
  } finally { saveSettings({ defaultChannelAccess: before || 'approved' }); }
});

test('refusal replies name the access request; channel denials explain the restriction', () => {
  assert.match(accessRequestReply('Ana', { posted: true }), /asked this channel's admins and managers/);
  assert.match(accessRequestReply('Ana', { pending: true }), /still waiting/);
  assert.match(accessRequestReply('Ana', { denied: true }), /declined/);
  assert.equal(accessRequestReply('Ana', {}), '');
  assert.match(authorizationDenialReason({ access: 'admins' }, false), /restricted to admins/);
});

async function channel(id, meta = {}) {
  const entry = await upsertChannelEntry(id, { name: `#${id}`, type: 'channel' });
  await saveChannelMeta(entry.slug, { channelId: id, access: 'approved', ...meta });
  return entry;
}

test('a refused channel member gets one card; DMs, excluded people and declined requests get none', async () => {
  const entry = await channel('CACC1');
  const meta = await getChannelMeta(entry.slug);
  const cards = [];
  const request = async args => { cards.push(args); return { pending: true, reason: cards.length > 1 ? 'already pending' : '' }; };
  const first = await requestChannelAccess({ request, channelId: 'CACC1', slug: entry.slug, meta, requesterId: 'ext@partner.example', requesterName: 'Ext' });
  assert.deepEqual(first, { posted: true });
  assert.equal(cards[0].requiredTier, 'manage', 'only admins or this channel\'s managers decide');
  assert.equal(cards[0].durableAction.kind, CHANNEL_ACCESS_ACTION);
  assert.equal(cards[0].durableAction.threadKey, '', 'one card per person per channel, whichever thread');
  assert.match(cards[0].toolInput.details, /Allow Ext \(ext@partner\.example\)/);
  assert.deepEqual(await requestChannelAccess({ request, channelId: 'CACC1', slug: entry.slug, meta, requesterId: 'ext@partner.example' }), { pending: true });
  const before = cards.length;
  assert.equal((await requestChannelAccess({ request, channelId: 'CACC1', slug: entry.slug, meta, isDM: true, requesterId: 'x@y.example' })).skipped, 'not-applicable');
  assert.equal((await requestChannelAccess({ request, channelId: 'CACC1', slug: entry.slug, meta: { ...meta, excludedUsers: ['x@y.example'] }, requesterId: 'x@y.example' })).skipped, 'excluded');
  assert.equal(cards.length, before, 'no card for a DM or an excluded person');
  const broken = await requestChannelAccess({ request: async () => { throw new Error('slack down'); }, channelId: 'CACC1', slug: entry.slug, meta, requesterId: 'z@y.example' });
  assert.match(broken.skipped, /slack down/, 'a delivery failure never throws into the refusal path');
});

test('approving adds the person as a named guest of that channel only; a non-manager cannot', async () => {
  const entry = await channel('CACC2');
  await setUser('boss@org.example', { approved: true, isAdmin: true, name: 'Boss' });
  await setUser('member@org.example', { approved: true, name: 'Member' });
  const action = channelAccessAction({ channelId: 'CACC2', slug: entry.slug, requesterId: 'ext@partner.example', requesterName: 'Ext' });
  const record = decidedBy => ({ status: 'executing', action, channelId: 'CACC2', slug: entry.slug, authorId: 'ext@partner.example', decidedBy });

  const refused = await executeChannelAccessApproval(record('member@org.example'));
  assert.equal(refused.ok, false);
  assert.match(refused.error, /admin or a manager/);
  assert.equal((await getChannelMeta(entry.slug)).allowedUsers, undefined);

  const granted = await executeChannelAccessApproval(record('boss@org.example'));
  assert.equal(granted.ok, true);
  assert.deepEqual((await getChannelMeta(entry.slug)).allowedUsers, ['ext@partner.example']);
  assert.equal(isAuthorized(await getChannelMeta(entry.slug), 'ext@partner.example', false, roles()), true);
  const again = await executeChannelAccessApproval(record('boss@org.example'));
  assert.match(again.message, /already/);

  const forged = await executeChannelAccessApproval({ ...record('boss@org.example'), authorId: 'someone-else@x.example' });
  assert.equal(forged.ok, false, 'the saved action must match its record');
  await saveChannelMeta(entry.slug, { ...(await getChannelMeta(entry.slug)), excludedUsers: ['late@x.example'] });
  const excluded = await executeChannelAccessApproval({ ...record('boss@org.example'),
    action: channelAccessAction({ channelId: 'CACC2', slug: entry.slug, requesterId: 'late@x.example' }), authorId: 'late@x.example' });
  assert.match(excluded.error, /excluded/);
});
