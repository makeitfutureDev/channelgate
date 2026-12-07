// Passkey enrolment and removal are isolated from dashboard release code (src/web/activity-passkeys.js),
// in a real Chromium, for a Slack, a Microsoft Teams and a Google Chat owner:
// - a release module holding the boot csrf is refused register/options and removal, cannot fetch
//   the passkeys page, and cannot read the page out of a window it opens;
// - the passkeys page itself still enrols with a virtual authenticator on a fresh session, asks
//   for a passkey confirmation (step-up) before a removal late in the session, and every change
//   reaches the owner as a direct message on their own chat system.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { activityApp, cspCollector, harnessOverlay, launchBrowser, overlaySource, OWNERS } = await import("./ui-browser-fixture.ts");
const { createActivityGrantUrl, createAccountActivityUrl } = await import("../src/web/activity.js");
const { PASSKEY_FRESH_SESSION_MS } = await import("../src/web/activity-passkeys.js");
const { createGoogleChatConnector } = await import("../src/platforms/googlechat/connector.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");

type Owner = "slack" | "teams" | "gchat";
type Sent = { platform: string; conversationId: string; text: string };

// The release module a compromised dashboard release could ship: it has the boot block (and so
// the session csrf) and tries every way to a passkey change.
const PROBE_JS = `const boot = JSON.parse(document.getElementById("cg-boot").textContent);
const headers = { "Content-Type": "application/json", "X-CG-Request": "1", "X-CG-CSRF": boot.csrf, "X-CG-UI-Client": boot.ui };
const out = { bootHasToken: /"passkey"/.test(document.getElementById("cg-boot").textContent) };
const options = await fetch(boot.base + "/api/passkeys/register/options", { method: "POST", headers, body: "{}" });
out.options = options.status; out.code = (await options.json().catch(() => ({}))).code || "";
out.stepUp = (await fetch(boot.base + "/api/passkeys/step-up/options", { method: "POST", headers, body: "{}" })).status;
out.remove = (await fetch(boot.base + "/api/passkeys/any", { method: "DELETE", headers })).status;
const page = await fetch(boot.base + "/passkeys");
out.page = page.status; out.pageHasToken = (await page.text()).includes('"passkey"');
globalThis.__probe = out;
document.documentElement.dataset.probe = "done";
`;
const PROBE_PAGE = { view: "probe", label: "Probe", order: 46, paths: ["probe"], entry: "activity/pages/probe.js", styles: [] };
const PLATFORM: Record<Owner, string> = { slack: "slack", teams: "msteams", gchat: "googlechat" };

test("a release module cannot enrol or remove a passkey; the passkeys page still does, with step-up late in a session", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  let clock = Date.now(), local = "";
  const sent: Sent[] = [];
  const slack = { auth: { test: async () => ({ user_id: "B_GATEWAY" }) },
    conversations: { members: async () => ({ members: [OWNERS.slack] }), open: async ({ users }: { users: string }) => ({ ok: true, channel: { id: `D_${users}` } }) },
    chat: { postMessage: async (message: any) => { sent.push({ platform: "slack", conversationId: message.channel, text: message.text }); return { ok: true, ts: "1.000001", channel: message.channel }; } } };
  const connector = (platform: string) => ({ platform, ready: () => true, capabilities: {}, api: { listMembers: async () => [] },
    openDm: async (userId: string) => `${platform}-dm:${userId}`,
    post: async ({ conversationId, text }: Sent) => { sent.push({ platform, conversationId, text }); return { messageId: "m1", conversationId }; } });
  // Google Chat opens its direct message through the real connector's openDm: the notice passes the
  // owner's gateway id (an e-mail) and the connector resolves the users/NNN recorded for them.
  const chatDm = createGoogleChatConnector({ capabilities: googleChatAdapter.capabilities,
    api: { findDirectMessage: async (user: string) => `googlechat-dm:${user}` } } as never);
  const connections: Record<string, unknown> = { msteams: connector("msteams"), googlechat: { ...connector("googlechat"), openDm: chatDm.openDm } };
  // WebAuthn refuses an IP address as its relying party: this app answers on localhost.
  const f = await activityApp(t, { source: overlaySource(harnessOverlay({ files: { "activity/pages/probe.js": PROBE_JS }, activity: [PROBE_PAGE] })),
    options: { getBaseUrl: () => local, now: () => clock, getClient: () => slack, connectionFor: (platform: string) => (connections[platform] ? { client: connections[platform] } : null) } });
  local = f.base.replace("127.0.0.1", "localhost");
  const link = (owner: Owner) => owner === "slack" ? createActivityGrantUrl({ baseUrl: local, ownerId: OWNERS.slack, teamId: "T_WORK" })
    : createAccountActivityUrl({ platform: PLATFORM[owner], userId: OWNERS[owner], baseUrl: local });
  const dm: Record<Owner, string> = { slack: `D_${OWNERS.slack}`, teams: `msteams-dm:${OWNERS.teams}`, gchat: "googlechat-dm:users/9876" };
  const browser = await launchBrowser(t);

  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    clock = Date.now(); sent.length = 0;
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    page.on("dialog", (dialog: any) => dialog.accept());
    const csp = await cspCollector(page);
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal",
      hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    await page.goto(await link(owner));
    await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
    const home = page.url();

    // The release module: the csrf it holds opens nothing.
    await page.goto(`${home}/probe`);
    await page.waitForFunction(() => globalThis.document.documentElement.dataset.probe === "done");
    const probe = await page.evaluate(() => (globalThis as any).__probe);
    assert.deepEqual(probe, { bootHasToken: false, options: 403, code: "passkey_token_required", stepUp: 403, remove: 403, page: 403, pageHasToken: false }, owner);
    assert.deepEqual(await csp.violations(), [], `${owner}: the probe ran under the release policy`);
    // A window it opens onto the passkeys page is put out of its reach.
    const opened = context.waitForEvent("page");
    await page.evaluate((url: string) => { (globalThis as any).__win = globalThis.open(url); }, `${home}/passkeys`);
    const popup = await opened;
    await popup.locator("#passkey-list").waitFor({ state: "attached" });
    const reach = await page.evaluate(() => {
      const win = (globalThis as any).__win;
      let read = "";
      try { read = String(win.document?.documentElement?.outerHTML ?? ""); } catch { read = ""; }
      return { closed: win.closed, read: read.includes('"passkey"') };
    });
    assert.deepEqual(reach, { closed: true, read: false }, `${owner}: the opener cannot read the passkeys page`);
    await popup.close();
    assert.equal(sent.length, 0);

    // The passkeys page enrols on a fresh session.
    await page.goto(`${home}/passkeys`);
    await page.locator("#add-passkey").waitFor({ state: "visible" });
    await page.locator("#passkey-name").fill(`${owner} laptop`);
    await page.locator("#add-passkey").click();
    await page.locator("#status").filter({ hasText: "Passkey saved." }).waitFor();
    assert.equal(await page.locator("#passkey-list li span").innerText(), `${owner} laptop`);
    assert.equal(sent.length, 1, `${owner}: a direct message on add`);
    assert.deepEqual([sent[0].platform, sent[0].conversationId], [PLATFORM[owner], dm[owner]]);
    assert.match(sent[0].text, new RegExp(`"${owner} laptop" was added`));

    // Late in the session a removal first confirms the existing passkey.
    clock += PASSKEY_FRESH_SESSION_MS + 1;
    const stepUps: string[] = [];
    page.on("request", (request: any) => { if (/\/api\/passkeys\/step-up\/verify$/.test(request.url())) stepUps.push(request.url()); });
    await page.locator("#passkey-list li button").click();
    await page.locator("#status").filter({ hasText: "Passkey removed." }).waitFor();
    assert.equal(stepUps.length, 1, `${owner}: one step-up`);
    assert.equal(await page.locator("#passkey-list li").count(), 0);
    assert.equal(sent.length, 2, `${owner}: a direct message on remove`);
    assert.deepEqual([sent[1].platform, sent[1].conversationId], [PLATFORM[owner], dm[owner]]);
    assert.match(sent[1].text, new RegExp(`"${owner} laptop" was removed`));
    assert.deepEqual(errors, [], owner);
    await context.close();
  }
});
