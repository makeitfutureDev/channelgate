import { getLogoColor } from "../config/settings.js";
import crypto from 'node:crypto';
import { ACTIVITY_THEME_CSS, ACTIVITY_BRAND } from './activity-theme.js';
import { activityAppHead } from './activity-app.js';

async function accessBrowser({ mode, base, csrf, passkey, adminPasskeysAvailable }, env) {
  const { document, location, history, fetch, confirm, ChannelGatePasskeys: helper } = env;
  // Adding, listing and removing passkeys go through the helper, which sends this page's own token.
  const passkeys = mode === 'manage' ? helper.manager({ base, csrf, passkey }) : null;
  const el = id => document.getElementById(id);
  const status = el('status'), signIn = el('sign-in'), add = el('add-passkey');
  let busy = false, waiting = false, timer;
  const browserSignIn = Boolean(signIn && mode !== 'browser-login' && helper.needsBrowserSignIn());
  // Snapshot before any click can open the browser. A live older session must not
  // complete a new sign-in before the user chooses their passkey/account.
  const previousSession = browserSignIn
    ? request('/activity/app/session', undefined, 'GET').then(data => data.url).catch(() => '')
    : Promise.resolve('');
  async function resumeApp() {
    if (!waiting) return;
    try {
      const previous = await previousSession;
      const data = await request('/activity/app/session', undefined, 'GET');
      if (!waiting || data.url === previous) return;
      waiting = false; env.clearTimeout(timer); navigate(data);
    } catch { /* No session yet, or a temporary connection failure. */ }
  }
  function waitForBrowser() {
    waiting = true;
    const until = Date.now() + 5 * 60_000;
    status.textContent = 'Complete sign-in in your browser. This app will open automatically.';
    const check = async () => {
      await resumeApp();
      if (!waiting) return;
      if (Date.now() >= until) {
        waiting = false; status.textContent = 'Browser sign-in timed out. Please try again.'; return;
      }
      timer = env.setTimeout(check, 1500);
    };
    void check();
  }
  env.addEventListener?.('focus', () => { void resumeApp(); });
  env.addEventListener?.('pagehide', () => { waiting = false; env.clearTimeout(timer); });
  async function request(url, body, method = 'POST') {
    const response = await fetch(url, { method, credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-CG-Request': '1', ...(csrf ? { 'X-CG-CSRF': csrf } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Activity is unavailable. Open a new Dashboard link from your chat with the agent.');
    return data;
  }
  function navigate(data) {
    // The session page, or the one in-app destination a launch may carry: the voice-call overlay
    // bound to a conversation of ANY chat system, one automation's tab on the session's
    // Automations page, or the person's own Settings → Connections page. Every destination
    // validActivityNext() admits must be admitted here too, or the exchange signs the person in
    // and this page then says the link expired (test/activity.test.js holds the two together). The server validated the destination through that chat system
    // (activity-launch.ts); here it only has to stay on this origin's session pages with
    // `call`/`thread` as plain bounded values, or the board's own percent-encoded hash, so no
    // system's id shape is assumed.
    const raw = typeof data.url === 'string' ? data.url : '';
    let url;
    try { url = new URL(raw, location.origin); } catch { url = null; }
    const control = /[\u0000-\u001f\u007f-\u009f]/, plain = value => value.length <= 512 && !control.test(value);
    const keys = url ? [...url.searchParams.keys()] : [];
    if (url && !control.test(raw) && url.origin === location.origin && !url.search && /^\/activity\/[A-Za-z0-9_-]{16}\/automations$/.test(url.pathname)
      && /^#automation=[A-Za-z0-9%._~!*'()-]{1,1600}&tab=(?:overview|runs|settings)$/.test(url.hash)) {
      location.replace(url.pathname + url.hash);
      return;
    }
    // The person's own Settings → Connections page (a Reconnect button's destination,
    // activity-launch.ts ACTIVITY_CONNECTIONS_PATH): that one fixed path, no query, no fragment.
    if (url && !control.test(raw) && url.origin === location.origin && !url.search && !url.hash
      && /^\/activity\/[A-Za-z0-9_-]{16}\/settings\/connections$/.test(url.pathname)) {
      location.replace(url.pathname);
      return;
    }
    if (!url || control.test(raw) || url.origin !== location.origin || url.hash || !/^\/activity\/[A-Za-z0-9_-]{16}$/.test(url.pathname)
      || keys.some(key => key !== 'call' && key !== 'thread') || keys.length !== new Set(keys).size
      || [...url.searchParams.values()].some(value => !plain(value))) throw new Error('Activity is unavailable.');
    location.replace(url.pathname + url.search);
  }
  async function run(action) {
    if (busy) return;
    busy = true; status.textContent = '';
    for (const button of document.querySelectorAll('button')) button.disabled = true;
    try { await action(); } catch (error) { status.textContent = helper.errorMessage(error); }
    finally { busy = false; for (const button of document.querySelectorAll('button')) button.disabled = !helper.available() && (button === add || button === signIn); }
  }
  function render(keys) {
    const list = el('passkey-list'); list.replaceChildren();
    if (!keys.length) list.textContent = adminPasskeysAvailable ? 'No Activity-only passkeys saved.' : 'No passkeys saved yet.';
    for (const key of keys) {
      const row = document.createElement('li'), name = document.createElement('span'), remove = document.createElement('button');
      name.textContent = key.name;
      remove.type = 'button'; remove.textContent = 'Remove'; remove.setAttribute('aria-label', 'Remove ' + key.name);
      remove.addEventListener('click', () => {
        if (!confirm('Remove this passkey? You can still open a new Dashboard link from your chat with the agent.')) return;
        void run(async () => {
            render(await passkeys.remove(key.id));
            status.textContent = 'Passkey removed.';
          });
      });
      row.append(name, remove); list.append(row);
    }
  }
  if (signIn) {
    signIn.disabled = !helper.available();
    if (browserSignIn) {
      signIn.textContent = 'Continue in browser';
      el('login-help').textContent = 'Use your usual passkey in your browser, then return to this app.';
    }
    signIn.addEventListener('click', () => {
      if (browserSignIn) {
        // Opening synchronously from the click avoids popup blocking. No window features:
        // Chromium should open a normal tab rather than another app-style popup.
        env.open('/activity-sign-in', '_blank', 'noopener,noreferrer');
        if (!waiting) waitForBrowser();
        return;
      }
      void run(async () => {
        const { options } = await request('/activity/auth/login/options', {});
        const response = await helper.get(options);
        const data = await request('/activity/auth/login/verify', { response });
        if (mode === 'browser-login') {
          signIn.hidden = true;
          el('login-help').textContent = 'You are signed in. Return to the Activity app to continue.';
          el('return-app').hidden = false;
          status.textContent = '';
        } else navigate(data);
      });
    });
  }
  if (add) {
    add.disabled = !helper.available();
    add.addEventListener('click', () => void run(async () => {
      render(await passkeys.add(el('passkey-name').value));
      el('passkey-name').value = ''; status.textContent = 'Passkey saved. You can now return using Sign in with a passkey.';
    }));
  }
  if (mode === 'manage') void run(async () => render(await passkeys.list()));
  if (!helper.available()) status.textContent = 'Passkeys need a supported browser and HTTPS (or localhost). You can still use your Dashboard link from your chat with the agent.';
  if (mode === 'open') {
    const secret = location.hash.slice(1); history.replaceState(null, '', location.pathname);
    return run(async () => {
      if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) throw new Error('This private link expired or is unavailable. Sign in with your saved passkey, or open a new Dashboard link from your chat with the agent.');
      status.textContent = 'Opening your private dashboard…';
      try { navigate(await request('/activity/exchange', { token: secret })); }
      catch { throw new Error('This private link expired or is unavailable. Sign in with your saved passkey, or open a new Dashboard link from your chat with the agent.'); }
    });
  }
}

// `passkey` is the passkeys page's own token (activity-passkeys.js): rendered here, in the manage
// page only, and nowhere else.
export function activityAccessPage({ mode = 'login', base = '', csrf = '', passkey = '', adminPasskeysAvailable = false } = {}) {
  const nonce = crypto.randomBytes(16).toString('base64url');
  const manage = mode === 'manage';
  const config = JSON.stringify({ mode, base, csrf, ...(manage ? { passkey } : {}), adminPasskeysAvailable }).replaceAll('<', '\\u003c');
  return { nonce, html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${manage ? 'Passkeys' : 'Sign in'} · ChannelGate Activity</title>${activityAppHead(getLogoColor())}<style nonce="${nonce}">${ACTIVITY_THEME_CSS}
body{display:grid;place-items:center;min-height:100dvh;margin:0}main{box-sizing:border-box;margin:20px;padding:28px;width:min(480px,calc(100% - 40px));background:var(--panel);border:1px solid var(--line);border-radius:12px}.brand{margin-bottom:24px}h1{font-size:22px}p{color:var(--muted);line-height:1.6;font-size:14px}a{color:var(--orange);overflow-wrap:anywhere}button,input{box-sizing:border-box;font:inherit;padding:10px 12px;border:1px solid var(--line);border-radius:7px;color:var(--ink);background:var(--panel-2)}button{cursor:pointer}button:disabled{opacity:.5;cursor:default}input{display:block;width:100%;margin:8px 0 12px}label{font-size:14px}#status{min-height:1.6em}ul{list-style:none;padding:0}li{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:12px 0}li span{overflow-wrap:anywhere;min-width:0}li button{flex:none;font-size:13px}.primary{background:var(--orange);color:var(--brand-ink);border-color:var(--orange)}.return{margin-top:24px}#sign-in{width:100%}
</style></head><body><main>${ACTIVITY_BRAND}<h1>${manage ? 'Your Activity passkeys' : 'Your private Activity'}</h1>
${manage ? `${adminPasskeysAvailable ? '<p>Your administrator passkeys already work for Activity. You do not need another passkey.</p><p><a href="/settings#set-admin-access">Manage administrator passkeys</a></p><p>Any older Activity-only passkeys are listed below.</p>' : '<p>Save a passkey to sign back in without opening another Slack link.</p>'}<ul id="passkey-list" aria-label="Your passkeys"></ul>${adminPasskeysAvailable ? '' : '<label for="passkey-name">Passkey name</label><input id="passkey-name" maxlength="80" placeholder="My phone or laptop" autocomplete="off"><button id="add-passkey" class="primary" type="button">Add passkey</button>'}<p>For your safety, adding or removing a passkey more than 10 minutes after you signed in first asks you to confirm with one of your passkeys, and every change is sent to you as a chat message.</p><p>Bookmark <a href="/activity/login">Activity sign-in</a> to return later.</p><p class="return"><a href="${base}/settings">Back to Settings</a></p>` : `<p id="login-help">Sign in with your saved passkey. Your administrator passkey works here too. To set up your first Activity passkey, open Dashboard from Slack, then go to Settings → General → Manage passkeys.</p><button id="sign-in" class="primary" type="button">Sign in with a passkey</button><p id="return-app" hidden><a href="/activity/app">Open Activity</a></p>`}
<p id="status" role="status" aria-live="polite"></p><noscript><p>Enable JavaScript to open Activity and use passkeys.</p></noscript></main><script nonce="${nonce}" src="/activity/passkeys.js"></script><script nonce="${nonce}">(${accessBrowser.toString()})(${config}, globalThis);</script></body></html>` };
}
