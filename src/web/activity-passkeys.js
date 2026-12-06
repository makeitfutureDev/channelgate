import crypto from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse } from '@simplewebauthn/server';
import { activityAccount, activityPasskeys, activityPasskey, saveActivityPasskey, advanceActivityPasskey, removeActivityPasskey } from '../config/activity-passkeys.js';
import { clientKey, createLoginLimiter, timingSafeEqualStr } from './security.js';
import { activityAccessPage } from './activity-access-page.js';
import { bootSignInAsset } from './dashboard-release.ts';
import { adminAccount, adminAccountForUser, adminPasskeys, adminPasskeyById, advanceAdminCounter, listAdminAccounts } from '../config/admin-accounts.js';
import { configDir } from '../config/paths.js';
import { writeSecretFile } from '../config/harden.js';

const FIVE_MIN = 5 * 60_000;
// Adding or removing a passkey needs a session issued this recently, or a passkey confirmation
// (step-up) this recent. A longer-lived session, and any script that holds its csrf, cannot.
export const PASSKEY_FRESH_SESSION_MS = 10 * 60_000;
export const PASSKEY_STEP_UP_MS = 5 * 60_000;
const COOKIE = 'cg_activity_webauthn';
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
function reject(status = 400, code = '') { throw Object.assign(new Error('Activity passkey request failed'), { status, ...(code ? { code } : {}) }); }
const MESSAGES = {
  passkey_token_required: 'Open Manage passkeys from Activity Settings to change your passkeys.',
  passkey_step_up_required: 'Confirm with one of your passkeys to continue.',
  passkey_step_up_unavailable: 'For your safety, changing passkeys needs a recent sign-in. Open a new Dashboard link from your chat with the agent, then try again within 10 minutes.',
};

// The passkeys page's own token (`X-CG-Passkey`): an HMAC of the session's cookie hash under a key
// that lives only in the runtime's config/ folder, so no migration and nothing a container or a
// dashboard release module can see. It is rendered only into the passkeys page, which is served
// only to a top-level navigation; never into cg-boot or any JSON answer. The session csrf, which
// every dashboard module holds, is not enough to enrol or remove a passkey.
let managementKey = null;
function passkeyKey() {
  const file = path.join(configDir(), 'activity-passkey.key');
  if (managementKey?.file === file) return managementKey.key;
  let value = '';
  try { value = readFileSync(file, 'utf8').trim(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const fresh = crypto.randomBytes(32).toString('base64url');
    // Create once; a concurrent creator wins and its key is read back. An unreadable key is replaced.
    try { writeFileSync(file, fresh, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; if (!/^[A-Za-z0-9_-]{43}$/.test(readFileSync(file, 'utf8').trim())) writeSecretFile(file, fresh); }
    value = readFileSync(file, 'utf8').trim();
  }
  managementKey = { file, key: value };
  return value;
}
export function activityPasskeyToken(session) {
  return crypto.createHmac('sha256', passkeyKey()).update(`${session.cookieHash}:passkeys`).digest('base64url');
}
// A passkey name inside a chat message: plain words, never markup or a mention.
const plainName = value => String(value || '').replace(/[<>&*_~`|[\]\\]/g, '').trim() || 'My passkey';
function topLevel(response) {
  const data = JSON.parse(Buffer.from(response?.response?.clientDataJSON || '', 'base64url').toString('utf8'));
  if (data.crossOrigin === true || data.topOrigin !== undefined) reject(403);
}

// Admin credentials can authenticate their linked user's Activity without minting admin sessions.
// Activity-only credentials never acquire administrator authority.
// `notify(session, text)` sends the owner a direct message on the session's own chat system.
export function installActivityPasskeys(router, { context, authorize, issueSession, sendPage, getTeamId, bindingOf = async () => getTeamId(), version, now, notify = async () => null }) {
  const pending = new Map();
  // Sessions (by cookie hash) that confirmed an existing passkey, and when. Memory only: a restart
  // asks again.
  const stepUps = new Map();
  const limiter = createLoginLimiter({ freeAttempts: 10, baseDelayMs: 1000, maxDelayMs: 60_000, ttlMs: 60_000, globalMaxFailures: 500, globalWindowMs: 60_000 });
  const starts = new Map();
  function guard(req, res) {
    if (req.headers.origin !== req.activityOrigin || req.headers['x-cg-request'] !== '1') reject(403);
    const wait = limiter.retryAfterMs(clientKey(req), now());
    if (wait) { res.setHeader('Retry-After', String(Math.ceil(wait / 1000))); reject(429); }
    if (req.path.endsWith('/options')) {
      for (const [id, entry] of starts) if (entry.until <= now()) starts.delete(id);
      const id = clientKey(req), entry = starts.get(id) || { count: 0, until: now() + 60_000 };
      if (entry.count >= 60 || (!starts.has(id) && starts.size >= 2000)) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil((entry.until - now()) / 1000)))); reject(429);
      }
      entry.count++; starts.set(id, entry);
    }
    return { origin: req.activityOrigin, rpID: new URL(req.activityOrigin).hostname.replace(/^\[|\]$/g, '') };
  }
  function binding(req) {
    return String(req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) || '';
  }
  function remember(req, res, kind, rp, options, extra = {}) {
    for (const [id, saved] of pending) if (saved.expiresAt <= now()) pending.delete(id);
    if (pending.size >= 2000) reject(429);
    // Rotate the browser binding at every start. Cookies contain no account or challenge data.
    const secret = crypto.randomBytes(32).toString('base64url');
    const secure = rp.origin.startsWith('https:') ? '; Secure' : '';
    res.append('Set-Cookie', `${COOKIE}=${secret}; HttpOnly; SameSite=Strict; Path=/activity; Max-Age=300${secure}`);
    pending.set(digest(secret), { kind, ...rp, challenge: options.challenge, expiresAt: now() + FIVE_MIN, version: version(), ...extra });
  }
  function consume(req, kind, rp) {
    const id = digest(binding(req)), saved = pending.get(id);
    pending.delete(id); // A failed verification also consumes its challenge.
    if (!saved || saved.kind !== kind || saved.origin !== rp.origin || saved.rpID !== rp.rpID || saved.expiresAt <= now() || saved.version !== version()) reject(401);
    return saved;
  }
  const safe = handler => async (req, res) => {
    try {
      await handler(req, res);
      if (req.path.endsWith('/verify')) limiter.recordSuccess(clientKey(req));
    }
    catch (error) {
      if (req.path.endsWith('/verify') && error.status !== 429) limiter.recordFailure(clientKey(req), now());
      // Never return verifier errors, credential material, or attacker-controlled assertions.
      const code = Object.hasOwn(MESSAGES, error.code || '') ? error.code : '';
      res.status(error.status || 400).json({ error: error.status === 429 ? 'Too many requests. Try again shortly.' : code ? MESSAGES[code] :
        'Passkey request expired, was cancelled, or could not be verified. Try again, or open a new Dashboard link from your chat with the agent.', ...(code ? { code } : {}) });
    }
  };
  async function managed(req) {
    const { session } = await context(req);
    if (req.headers.origin !== req.activityOrigin || !timingSafeEqualStr(String(req.headers['x-cg-csrf'] || ''), session.csrf)) reject(403);
    if (!timingSafeEqualStr(String(req.headers['x-cg-passkey'] || ''), activityPasskeyToken(session))) reject(403, 'passkey_token_required');
    return session;
  }
  function recent(session) {
    if (now() - Number(session.createdAt || 0) <= PASSKEY_FRESH_SESSION_MS) return true;
    const at = stepUps.get(session.cookieHash);
    return at !== undefined && now() - at <= PASSKEY_STEP_UP_MS;
  }
  // Enrolment and removal: the page's token, and a recent sign-in or passkey confirmation.
  async function changing(req) {
    const session = await managed(req);
    if (!recent(session)) reject(403, 'passkey_step_up_required');
    return session;
  }
  // The passkeys that may confirm this session: its own Activity passkeys and, while the account
  // is a linked, enabled administrator, that administrator's passkeys.
  function confirmers(session) {
    const own = activityAccount(session);
    const admin = adminAccountForUser(session.ownerId);
    const adminKeys = admin?.enabled ? adminPasskeys(admin.id) : [];
    return { accountId: own?.id || '', admin: adminKeys.length ? { id: admin.id, authVersion: admin.authVersion } : null,
      credentials: [...activityPasskeys(own?.id), ...adminKeys].map(key => ({ id: key.id, transports: key.transports })) };
  }
  async function tell(session, text) {
    try { if (!await notify(session, text)) console.warn('[activity] a passkey change notice could not be delivered'); }
    catch (error) { console.warn(`[activity] a passkey change notice failed: ${error?.message || error}`); }
  }
  const publicKeys = accountId => activityPasskeys(accountId).map(({ transports: _transports, ...key }) => key);

  // Sign-in code stays on the restart path: the boot commit's verified bytes, whatever is pinned.
  router.get('/passkeys.js', (_req, res) => {
    let script;
    try { script = bootSignInAsset('passkeys.js'); } catch { return res.status(503).type('text/plain').send('Sign-in is unavailable.'); }
    res.setHeader('Cache-Control', 'no-cache');
    return res.type('application/javascript').send(script);
  });
  router.get('/login', (_req, res) => sendPage(res, activityAccessPage({ mode: 'login' })));
  router.get('/:id/passkeys', async (req, res) => {
    // Only a top-level navigation gets the page (and its token). A browser sets these headers
    // itself and a script cannot: fetch() and frames are refused.
    if (req.headers['sec-fetch-dest'] !== 'document' || req.headers['sec-fetch-mode'] !== 'navigate') {
      return res.status(403).type('text/plain').send('Open Manage passkeys from Activity Settings.');
    }
    try {
      const { session } = await context(req);
      const admin = adminAccountForUser(session.ownerId);
      // A window a dashboard page opens onto this page lands in its own browsing context group,
      // so the opener cannot read the token out of it.
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      sendPage(res, activityAccessPage({ mode: 'manage', base: `/activity/${req.params.id}`, csrf: session.csrf, passkey: activityPasskeyToken(session),
        adminPasskeysAvailable: Boolean(admin?.enabled && adminPasskeys(admin.id).length) }));
    } catch { res.removeHeader('Cross-Origin-Opener-Policy'); res.redirect(303, '/activity/login'); }
  });
  router.get('/:id/api/passkeys', safe(async (req, res) => {
    const { session } = await context(req);
    res.json({ passkeys: publicKeys(activityAccount(session)?.id) });
  }));
  router.post('/:id/api/passkeys/register/options', safe(async (req, res) => {
    const rp = guard(req, res), session = await changing(req), before = version();
    const account = activityAccount(session, true);
    const options = await generateRegistrationOptions({ rpName: 'ChannelGate Activity', rpID: rp.rpID,
      userID: Buffer.from(account.id, 'base64url'), userName: `Activity · ${session.ownerId}`, userDisplayName: 'ChannelGate Activity',
      attestationType: 'none', supportedAlgorithmIDs: [-7, -257], timeout: 60_000,
      excludeCredentials: activityPasskeys(account.id).map(key => ({ id: key.id, transports: key.transports })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' } });
    if ((await context(req)).session !== session || before !== version()) reject(401);
    remember(req, res, 'register', rp, options, { session, accountId: account.id });
    res.json({ options });
  }));
  router.post('/:id/api/passkeys/register/verify', safe(async (req, res) => {
    const rp = guard(req, res), saved = consume(req, 'register', rp), session = await changing(req);
    if (saved.session !== session) reject(401);
    topLevel(req.body?.response);
    const result = await verifyRegistrationResponse({ response: req.body?.response, expectedChallenge: saved.challenge,
      expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: true, requireUserPresence: true, supportedAlgorithmIDs: [-7, -257] });
    if (!result.verified || !result.registrationInfo.userVerified || (await context(req)).session !== session || saved.version !== version() || saved.expiresAt <= now()) reject(401);
    saveActivityPasskey(saved.accountId, result.registrationInfo.credential, req.body?.name, now());
    const keys = publicKeys(saved.accountId), name = keys.find(key => key.id === result.registrationInfo.credential.id)?.name;
    await tell(session, `Security notice: a passkey named "${plainName(name)}" was added to your ChannelGate Activity sign-in. If this was not you, remove it in Activity under Settings, Manage passkeys, and tell your administrator.`);
    res.json({ passkeys: keys });
  }));
  router.delete('/:id/api/passkeys/:credentialId', safe(async (req, res) => {
    guard(req, res); const session = await changing(req);
    const account = activityAccount(session);
    const name = account && activityPasskeys(account.id).find(key => key.id === req.params.credentialId)?.name;
    if (!account || !removeActivityPasskey(account.id, req.params.credentialId)) reject(404);
    await tell(session, `Security notice: the passkey named "${plainName(name)}" was removed from your ChannelGate Activity sign-in. If this was not you, tell your administrator.`);
    res.json({ passkeys: publicKeys(account.id) });
  }));
  // Step-up: confirm one of the person's existing passkeys (user verification required), which
  // opens adding and removing passkeys for this session for PASSKEY_STEP_UP_MS.
  router.post('/:id/api/passkeys/step-up/options', safe(async (req, res) => {
    const rp = guard(req, res), session = await managed(req), before = version();
    const { accountId, admin, credentials } = confirmers(session);
    if (!credentials.length) reject(403, 'passkey_step_up_unavailable');
    const options = await generateAuthenticationOptions({ rpID: rp.rpID, userVerification: 'required', timeout: 60_000, allowCredentials: credentials });
    if ((await context(req)).session !== session || before !== version()) reject(401);
    remember(req, res, 'step-up', rp, options, { session, accountId, admin });
    res.json({ options });
  }));
  router.post('/:id/api/passkeys/step-up/verify', safe(async (req, res) => {
    const rp = guard(req, res), saved = consume(req, 'step-up', rp), session = await managed(req);
    if (saved.session !== session) reject(401);
    const response = req.body?.response;
    topLevel(response);
    const activityKey = activityPasskey(response?.id);
    const adminKey = activityKey ? null : adminPasskeyById(response?.id);
    const admin = adminKey ? adminAccount(adminKey.accountId) : null;
    if (activityKey ? !saved.accountId || activityKey.account_id !== saved.accountId || activityKey.origin !== rp.origin
      : !adminKey || !admin?.enabled || admin.userId !== session.ownerId || saved.admin?.id !== admin.id || saved.admin.authVersion !== admin.authVersion) reject(401);
    const key = activityKey || adminKey;
    const result = await verifyAuthenticationResponse({ response, expectedChallenge: saved.challenge, expectedOrigin: rp.origin,
      expectedRPID: rp.rpID, credential: { id: key.id, publicKey: key.publicKey, counter: key.counter, transports: key.transports },
      requireUserVerification: true, requireUserPresence: true });
    if (!result.verified || !result.authenticationInfo.userVerified || (await context(req)).session !== session || saved.version !== version() || saved.expiresAt <= now()) reject(401);
    if (activityKey) { if (!advanceActivityPasskey(key, result.authenticationInfo.newCounter, now())) reject(401); }
    else advanceAdminCounter(admin, key, result.authenticationInfo);
    for (const [hash, at] of stepUps) if (now() - at > PASSKEY_STEP_UP_MS) stepUps.delete(hash);
    if (stepUps.size >= 2000) stepUps.delete(stepUps.keys().next().value);
    stepUps.set(session.cookieHash, now());
    res.json({ confirmed: true });
  }));
  router.post('/auth/login/options', safe(async (req, res) => {
    const rp = guard(req, res);
    // Discoverable login selects its account later. Snapshot versions server-side so an admin
    // revocation (or workspace switch) also invalidates ceremonies already open in a browser.
    const teamId = getTeamId();
    const adminVersions = Object.fromEntries(listAdminAccounts().filter(account => account.enabled && account.userId && account.passkeyCount)
      .map(account => [account.id, account.authVersion]));
    const options = await generateAuthenticationOptions({ rpID: rp.rpID, userVerification: 'required', timeout: 60_000 });
    remember(req, res, 'login', rp, options, { adminVersions, teamId });
    res.json({ options }); // Discoverable: never enumerate users or credential IDs.
  }));
  router.post('/auth/login/verify', safe(async (req, res) => {
    const rp = guard(req, res), saved = consume(req, 'login', rp);
    const response = req.body?.response, activityKey = activityPasskey(response?.id);
    const adminKey = activityKey ? null : adminPasskeyById(response?.id);
    const account = adminKey ? adminAccount(adminKey.accountId) : null;
    if (!activityKey && (!adminKey || !account?.enabled || !account.userId || saved.adminVersions?.[account.id] !== account.authVersion)) reject(401);
    const key = activityKey || adminKey;
    const handle = activityKey ? key.account_id : account.userHandle;
    if ((activityKey && key.origin !== rp.origin) || response.response?.userHandle !== handle) reject(401);
    // An administrator's passkey signs in the account it is linked to, on that account's own chat
    // system. The default system keeps the workspace snapshot taken when the ceremony began, so a
    // workspace switch still invalidates a ceremony already open in a browser.
    const adminBinding = activityKey ? '' : await bindingOf(account.userId);
    const identity = activityKey ? { ownerId: key.owner_id, teamId: key.team_id, origin: key.origin, expiresAt: saved.expiresAt, credentialId: key.id } :
      { ownerId: account.userId, teamId: adminBinding === getTeamId() ? saved.teamId : adminBinding, origin: rp.origin, expiresAt: saved.expiresAt,
        adminAuth: { accountId: account.id, authVersion: account.authVersion, credentialId: key.id } };
    await authorize(identity);
    topLevel(response);
    const result = await verifyAuthenticationResponse({ response, expectedChallenge: saved.challenge, expectedOrigin: rp.origin,
      expectedRPID: rp.rpID, credential: { id: key.id, publicKey: key.publicKey, counter: key.counter, transports: key.transports },
      requireUserVerification: true, requireUserPresence: true });
    await authorize(identity);
    if (!result.verified || !result.authenticationInfo.userVerified || saved.version !== version() || saved.expiresAt <= now()) reject(401);
    if (activityKey) {
      if (!advanceActivityPasskey(key, result.authenticationInfo.newCounter, now())) reject(401);
    } else advanceAdminCounter(account, key, result.authenticationInfo);
    issueSession(res, identity);
  }));
}
