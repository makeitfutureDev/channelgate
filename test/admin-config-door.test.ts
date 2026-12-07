// The admin dashboard's work folder, additional folders, Drive folder, agent directory profile and
// VPN switch through the settings layer (src/web/admin-config-door.ts): the conversation editor's
// save hands only the keys it CHANGES to the layer's admin door and folds what the layer prepares
// into its one audited write; the folders are validated against the work folder the same save
// ends up with; a stored value is never checked again by an unrelated save; linking a Drive folder
// without Enterprise is refused 403 in the layer's words; the VPN switch is the layer's
// `vpn.enabled`, answered with the status the control read after the change.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import express from "express";
import { clearTestLicense, ensureTestEnv, tempDir, testLicenseEnv } from "./helpers.js";
import type { VpnControl, VpnStatus } from "../src/gateway/settings/vpn.ts";

ensureTestEnv();
const ROOT = realpathSync(tempDir("cg-admin-config-root-"));
process.env.CG_FS_ROOT = ROOT;
testLicenseEnv({ tier: "enterprise" });
after(() => testLicenseEnv({ tier: "enterprise" }));
const { createChannelsRouter } = await import("../src/web/routes/channels.js");
const { adminConfigChanges, changeAdminVpn, vpnRefusalStatus } = await import("../src/web/admin-config-door.ts");
const { ADMIN_SESSION_ENDED } = await import("../src/web/admin-runtime-door.ts");
const { upsertChannelEntry, saveChannelMeta, getChannelMeta, defaultChannelMeta, setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { readEvents } = await import("../src/util/logger.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");

type Json = Record<string, unknown>;
saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, driveSyncEnabled: false });

const dir = (...parts: string[]) => { const at = path.join(ROOT, ...parts); mkdirSync(at, { recursive: true }); return realpathSync(at); };
const PROJECT = dir("Code", "project");
const A = dir("Projects", "a");
const B = dir("Projects", "b");
const OUTSIDE = realpathSync(tempDir("cg-admin-config-outside-"));
const LINK = "https://drive.google.com/drive/folders/AbCdEf123456";

const app = express();
app.use(express.json());
const vpnCalls: { channelId: string; enabled: boolean; actor: string; source: string }[] = [];
let vpnStatus: VpnStatus = { configured: true, allowNetwork: true, missingSecrets: [], enabled: false, running: false, busy: false, state: "off", message: "VPN is off." };
app.use(createChannelsRouter({
  getVpnStatus: async () => ({ ...vpnStatus }),
  setVpnEnabled: async (channelId: string, enabled: boolean, options: { actor: string; source: string; authorize(): Promise<boolean> }) => {
    if (!await options.authorize()) throw Object.assign(new Error("Your permission to control this channel's VPN has changed."), { statusCode: 403 });
    vpnCalls.push({ channelId, enabled, actor: options.actor, source: options.source });
    vpnStatus = { ...vpnStatus, enabled, state: enabled ? "starting" : "off", message: enabled ? "VPN is connecting. The connection is not ready yet." : "VPN is off." };
    return { ...vpnStatus };
  },
} as Parameters<typeof createChannelsRouter>[0]));
app.use((error: { statusCode?: number; status?: number; message: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.statusCode || error.status || 500).json({ error: error.message }); });
const listener = await new Promise<import("node:http").Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
after(() => { listener.closeAllConnections(); listener.close(); });
const base = `http://127.0.0.1:${(listener.address() as import("node:net").AddressInfo).port}`;

let serial = 0;
async function conversation(stored: Json = {}, dm = false) {
  const id = `${dm ? "D" : "C"}_ADM_CF_${++serial}`;
  const entry = await (upsertChannelEntry as (id: string, entry: Json) => Promise<{ slug: string; name: string }>)(id, { name: id.toLowerCase(), type: dm ? "im" : "channel", isDM: dm });
  await saveChannelMeta(entry.slug, { ...(defaultChannelMeta as unknown as (input: Json) => Json)({ channelId: id, name: entry.name, type: dm ? "im" : "channel", isDM: dm }), ...stored });
  return { id, slug: entry.slug };
}
const stored = async (slug: string) => (await getChannelMeta(slug)) as Json;
async function request(method: string, url: string, body: Json, cookie = "") {
  const response = await fetch(base + url, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as Json };
}
const save = (id: string, body: Json, cookie = "") => request("PUT", `/channels/${id}/meta`, body, cookie);
const events = (name: string, channel: string) => (readEvents as (filter: Json) => Json[])({ limit: 2000 }).filter((row) => row.event === name && row.channel === channel);

// ── The mapping: only what a save changes ─────────────────────────────────────────────────────
test("a save hands the layer only the keys it changes", () => {
  const record = { workDir: PROJECT, extraFolders: [{ path: A, mode: "ro" }], syncDriveFolder: LINK, agentDirectory: { description: "Ships releases", examples: ["cut a release"], hidden: false } };
  // The whole form as the editor sends it, every value as stored: nothing.
  const same = { workDir: ` ${PROJECT} `, extraFolders: [{ path: `${A}/`, mode: "ro" }, { path: A, mode: "rw" }], syncDriveFolder: `${LINK} `,
    agentDirectory: { description: " Ships releases ", examples: ["cut a release", "cut a release"], hidden: false }, memory: true };
  assert.deepEqual(adminConfigChanges(same, record), []);
  assert.deepEqual(adminConfigChanges({ workDir: "" }, record), [{ key: "workspace.workDir", value: "" }]);
  assert.deepEqual(adminConfigChanges({ extraFolders: [{ path: A, mode: "rw" }, { path: B }] }, record), [{ key: "workspace.extraFolders", value: `rw ${A}\nrw ${B}` }]);
  assert.deepEqual(adminConfigChanges({ extraFolders: [] }, record), [{ key: "workspace.extraFolders", value: "" }]);
  assert.deepEqual(adminConfigChanges({ syncDriveFolder: "" }, record), [{ key: "workspace.driveFolder", value: "" }]);
  // The profile: each of its three fields only when it differs.
  assert.deepEqual(adminConfigChanges({ agentDirectory: { description: "Ships releases", examples: ["cut a release", "roll back"], hidden: true } }, record),
    [{ key: "directory.examples", value: ["cut a release", "roll back"] }, { key: "directory.hidden", value: true }]);
  // Keys the form did not send are not changes; a direct message has no profile.
  assert.deepEqual(adminConfigChanges({ memory: false }, record), []);
  assert.deepEqual(adminConfigChanges({ agentDirectory: { description: "new" } }, { ...record, isDM: true }), []);
  // Something that is no profile field value is the layer's to refuse.
  assert.deepEqual(adminConfigChanges({ agentDirectory: { description: 7 } }, record), [{ key: "directory.description", value: 7 }]);
});

// ── The work folder ───────────────────────────────────────────────────────────────────────────
test("the work folder: stored through the layer in one audited write, refused in the layer's words, a stored one never checked again", async () => {
  const at = await conversation();
  const ok = await save(at.id, { workDir: PROJECT, memory: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((await stored(at.slug)).workDir, PROJECT);
  const rows = events("channel_meta_changed", at.id);
  assert.equal(rows.length, 1, "one audited write");
  assert.ok((rows[0].keys as string[]).includes("workDir"));
  assert.equal(rows[0].source, "admin-ui");

  // Outside the allowed root, or not a directory: refused, nothing stored.
  const outside = await save(at.id, { workDir: OUTSIDE });
  assert.equal(outside.status, 400);
  assert.match(String(outside.body.error), /^That path doesn't exist or is outside the allowed root/);
  const relative = await save(at.id, { workDir: "relative/path" });
  assert.deepEqual([relative.status, relative.body.error], [400, "Provide an ABSOLUTE path, e.g. /srv/projects/app."]);
  assert.equal((await stored(at.slug)).workDir, PROJECT);

  // A stored work folder the rules would refuse today is not checked again by a save that sends it
  // back unchanged (the editor sends every field); clearing it works.
  const grandfathered = await conversation({ workDir: OUTSIDE });
  assert.equal((await save(grandfathered.id, { workDir: OUTSIDE, memory: false })).status, 200);
  assert.equal((await save(grandfathered.id, { workDir: ` ${OUTSIDE} `, extraFolders: [] })).status, 200);
  assert.equal((await stored(grandfathered.slug)).workDir, OUTSIDE);
  assert.equal((await stored(grandfathered.slug)).memory, false, "the save's other keys are written");
  assert.equal((await save(grandfathered.id, { workDir: "" })).status, 200);
  assert.equal((await stored(grandfathered.slug)).workDir, "");
});

// ── The additional folders, against the work folder of the same save ─────────────────────────
test("additional folders are checked against the work folder the same save ends up with", async () => {
  const at = await conversation({ workDir: PROJECT });
  // The new work folder is what an entry must not overlap: refused, and neither value is stored.
  const clash = await save(at.id, { workDir: A, extraFolders: [{ path: A, mode: "rw" }] });
  assert.equal(clash.status, 400);
  assert.match(String(clash.body.error), /already this channel's working folder/);
  assert.deepEqual([(await stored(at.slug)).workDir, (await stored(at.slug)).extraFolders], [PROJECT, []]);
  // The old work folder is free once the same save moves away from it.
  const moved = await save(at.id, { workDir: A, extraFolders: [{ path: PROJECT, mode: "ro" }] });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual([(await stored(at.slug)).workDir, (await stored(at.slug)).extraFolders], [A, [{ path: PROJECT, mode: "ro" }]]);
  // An entry outside the allowed root: refused in the layer's words, nothing stored.
  const outside = await save(at.id, { extraFolders: [{ path: PROJECT, mode: "ro" }, { path: OUTSIDE }] });
  assert.equal(outside.status, 400);
  assert.match(String(outside.body.error), /outside the allowed root/);
  assert.deepEqual((await stored(at.slug)).extraFolders, [{ path: PROJECT, mode: "ro" }]);
  // The stored list sent back is no change, even when the work folder moves onto... nothing new.
  assert.equal((await save(at.id, { extraFolders: [{ path: PROJECT, mode: "ro" }], memory: true })).status, 200);
  assert.equal((await save(at.id, { extraFolders: [] })).status, 200);
  assert.deepEqual((await stored(at.slug)).extraFolders, []);
});

// ── The Drive folder ──────────────────────────────────────────────────────────────────────────
test("a Drive folder: the layer's link rule, linking refused 403 without Enterprise, clearing always allowed", async () => {
  const at = await conversation();
  const bad = await save(at.id, { syncDriveFolder: "not a link at all" });
  assert.equal(bad.status, 400);
  assert.match(String(bad.body.error), /^That doesn't look like a Google Drive folder link\./);
  assert.equal((await save(at.id, { syncDriveFolder: LINK })).status, 200);
  assert.equal((await stored(at.slug)).syncDriveFolder, LINK);
  clearTestLicense();
  try {
    const refused = await save(at.id, { syncDriveFolder: "https://drive.google.com/drive/folders/Other123456" });
    assert.deepEqual([refused.status, refused.body.error], [403, "Google Drive synchronization requires an active Enterprise license."]);
    assert.equal((await stored(at.slug)).syncDriveFolder, LINK, "nothing stored");
    // The stored link sent back with an unrelated change is no change.
    assert.equal((await save(at.id, { syncDriveFolder: LINK, memory: false })).status, 200);
    assert.equal((await save(at.id, { syncDriveFolder: "" })).status, 200);
    assert.equal((await stored(at.slug)).syncDriveFolder, "");
  } finally {
    testLicenseEnv({ tier: "enterprise" });
  }
});

// ── The agent directory profile ───────────────────────────────────────────────────────────────
test("the agent directory profile: merged into the stored one, its own audit row, refused in the layer's words, ignored in a direct message", async () => {
  const at = await conversation({ agentDirectory: { description: "Ships releases", examples: ["cut a release"], hidden: false } });
  const ok = await save(at.id, { agentDirectory: { description: "Ships releases", examples: ["cut a release", "roll back a release"], hidden: true } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual((await stored(at.slug)).agentDirectory, { description: "Ships releases", examples: ["cut a release", "roll back a release"], hidden: true });
  const rows = events("agent_directory_profile_changed", at.id);
  assert.equal(rows.length, 1);
  assert.deepEqual([...(rows[0].keys as string[])].sort(), ["examples", "hidden"]);
  const long = await save(at.id, { agentDirectory: { description: "x".repeat(601) } });
  assert.deepEqual([long.status, long.body.error], [400, "The description is at most 600 characters; that one has 601."]);
  const many = await save(at.id, { agentDirectory: { examples: ["1", "2", "3", "4", "5", "6", "7"] } });
  assert.deepEqual([many.status, many.body.error], [400, "Name at most 6 examples; that list has 7."]);
  assert.equal(((await stored(at.slug)).agentDirectory as Json).description, "Ships releases");
  // A direct message is never a directory entry: the key is ignored, as before.
  const dm = await conversation({}, true);
  assert.equal((await save(dm.id, { agentDirectory: { description: "Should not be stored" } })).status, 200);
  assert.equal((await stored(dm.slug)).agentDirectory, undefined);
});

// ── The admin session ─────────────────────────────────────────────────────────────────────────
test("a session whose person is no longer an organization admin is refused 403 before anything is written", async () => {
  const userId = "U_ADM_CF_FORMER";
  await (setUser as (id: string, patch: Json) => Promise<unknown>)(userId, { name: "Former administrator", approved: true, isAdmin: true });
  const account = (ensureUserAdminAccount as (id: string) => { id: string })(userId);
  let cookie = "";
  (createAdminSession as (req: unknown, res: unknown, account: unknown) => void)({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, account);
  const at = await conversation();
  await (setUser as (id: string, patch: Json) => Promise<unknown>)(userId, { isAdmin: false });
  const refused = await save(at.id, { workDir: PROJECT }, cookie);
  assert.deepEqual([refused.status, refused.body.error], [403, ADMIN_SESSION_ENDED]);
  assert.equal((await stored(at.slug)).workDir || "", "");
});

// ── The VPN switch ────────────────────────────────────────────────────────────────────────────
test("the VPN switch through the layer: the control's answer, its checks and the refusal statuses", async () => {
  const configured = await conversation({ allowNetwork: true, vpnService: { version: 1 } });
  vpnCalls.length = 0;
  const on = await request("PUT", `/channels/${configured.id}/vpn`, { enabled: true });
  assert.equal(on.status, 200);
  assert.deepEqual(on.body, { ...vpnStatus });
  assert.equal(on.body.state, "starting", "accepted start does not claim a connected tunnel");
  assert.deepEqual(vpnCalls, [{ channelId: configured.id, enabled: true, actor: "admin-ui", source: "admin_ui" }]);
  // Asking for what is already on moves nothing: the control is not run, the status is answered.
  const again = await request("PUT", `/channels/${configured.id}/vpn`, { enabled: true });
  assert.deepEqual([again.status, again.body.state, vpnCalls.length], [200, "starting", 1]);
  assert.equal((await request("PUT", `/channels/${configured.id}/vpn`, { enabled: false })).status, 200);
  // What the deployment refuses, before the control runs: 409, in the layer's words.
  vpnStatus = { ...vpnStatus, allowNetwork: false };
  const network = await request("PUT", `/channels/${configured.id}/vpn`, { enabled: true });
  assert.deepEqual([network.status, network.body.error], [409, "Turn on Network for this channel before enabling VPN."]);
  vpnStatus = { ...vpnStatus, allowNetwork: true };
  // A conversation without a prepared service has no VPN setting; an unknown one is not registered.
  const bare = await conversation();
  const unconfigured = await request("PUT", `/channels/${bare.id}/vpn`, { enabled: true });
  assert.deepEqual([unconfigured.status, unconfigured.body.error], [409, "VPN is not configured. An administrator must import the profile and prepare the service first."]);
  assert.equal((await request("PUT", "/channels/C_ADM_CF_UNKNOWN/vpn", { enabled: true })).status, 404);
  assert.equal(vpnCalls.length, 2);

  // The door on its own: a control error keeps its status, a control without one is unavailable.
  const control = (error: Error): VpnControl => ({ getStatus: async () => ({ ...vpnStatus, enabled: false, state: "off" }), setEnabled: async () => { throw error; } });
  const failed = await changeAdminVpn({ channelId: configured.id, slug: configured.slug, enabled: true, source: "admin_ui", control: control(Object.assign(new Error("VPN server certificate verification failed."), { statusCode: 409 })) });
  assert.ok("refusal" in failed);
  assert.deepEqual([vpnRefusalStatus(failed.refusal), failed.refusal.text], [409, "VPN server certificate verification failed."]);
  const broken = await changeAdminVpn({ channelId: configured.id, slug: configured.slug, enabled: true, source: "admin_ui", control: control(new Error("spawn failed")) });
  assert.ok("refusal" in broken);
  assert.deepEqual([vpnRefusalStatus(broken.refusal), broken.refusal.text], [503, "VPN control failed. Refresh its status before retrying."]);
  assert.equal(vpnRefusalStatus({ code: "authority", key: "vpn.enabled", text: "" }), 403);
  assert.equal(vpnRefusalStatus({ code: "invalid", key: "vpn.enabled", text: "" }), 400);
});
