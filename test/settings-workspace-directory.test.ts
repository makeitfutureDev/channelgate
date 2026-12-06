// Where a conversation's agent works (its work folder, additional folders and Google Drive folder)
// and how it is described in the agent directory, as settings-layer settings
// (src/gateway/settings/workspace.ts, directory.ts): who sees and changes each, the containment
// checks every value goes through, the writers, the typed commands on both intakes, and the
// Enterprise gate on linking a Drive folder.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import express from "express";
import { clearTestLicense, ensureTestEnv, tempDir, testLicenseEnv } from "./helpers.js";
import type { DoorContext, SettingActor, SettingDefinition, SettingDoor, SettingRefusal, SettingsChangeResult, SettingValue, SettingView } from "../src/gateway/settings/types.ts";

ensureTestEnv();
const ROOT = realpathSync(tempDir("cg-sw-root-"));
process.env.CG_FS_ROOT = ROOT;
await import("./fixtures/shipped-model-lists.ts");
const { SETTINGS, SETTING_DOORS } = await import("../src/gateway/settings/registry.ts");
const { doorRuleOf } = await import("../src/gateway/settings/authority.ts");
const { changeSettings, describeSettings, prepareSettingsChange } = await import("../src/gateway/settings/service.ts");
const { WORKSPACE_SETTINGS, extraFoldersWidening } = await import("../src/gateway/settings/workspace.ts");
const { DIRECTORY_SETTINGS } = await import("../src/gateway/settings/directory.ts");
const { parseSettingCommand, whoChanges } = await import("../src/gateway/settings/setting-commands.ts");
const { COMMANDS } = await import("../src/gateway/commands.ts");
const { settingsRoutes } = await import("../src/web/settings-api.ts");
const { getChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { gatewayRoot } = await import("../src/config/paths.js");
const fx = await import("./fixtures/settings-fixture.ts");
const { PEOPLE, doorOf, person } = fx;

type Loose = Record<string, unknown>;
type Target = { channelId: string; slug: string };
const metaOf = async (slug: string) => (await getChannelMeta(slug)) as Loose;
const change = (target: Target, changes: { key: string; value: unknown }[], door: DoorContext) => changeSettings({ target, scope: "channel", changes }, door);
const refusalOf = (result: SettingsChangeResult): SettingRefusal => {
  if (!result.ok) return result.refusal;
  assert.fail(`expected a refusal, got ${JSON.stringify(result)}`);
};
const okOf = (result: SettingsChangeResult) => {
  if (!result.ok) assert.fail(`expected a stored change, got ${JSON.stringify(result.refusal)}`);
  return result;
};

// ── The host folders the tests choose between ─────────────────────────────────────────────────
const dir = (...parts: string[]) => { const at = path.join(ROOT, ...parts); mkdirSync(at, { recursive: true }); return realpathSync(at); };
const PROJECT = dir("Code", "project");
const INSIDE_PROJECT = dir("Code", "project", "sub");
const A = dir("Projects", "a");
const B = dir("Projects", "b");
const SPACED = dir("Projects", "two  spaces");
const LINK = path.join(ROOT, "Projects", "link-to-a");
symlinkSync(A, LINK);
const FILE = path.join(ROOT, "Projects", "notes.txt");
writeFileSync(FILE, "not a folder");
const MANY = Array.from({ length: 17 }, (_, index) => dir("Many", `f${String(index).padStart(2, "0")}`));
const GATEWAY = realpathSync(gatewayRoot());
const DAEMON_TREE = path.join(GATEWAY, "config");
mkdirSync(DAEMON_TREE, { recursive: true });

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol",
  // The gateway's own root is reachable, so the daemon-tree rule is what refuses it.
  fsRoots: [GATEWAY], driveSyncEnabled: false });
await fx.seedPeople();
testLicenseEnv({ tier: "enterprise" });
after(() => testLicenseEnv({ tier: "enterprise" }));

const menu = (account: string) => doorOf("menu", person(account));
const ADMIN_CONSOLE: SettingActor = { accountId: "admin-ui", principal: "admin-console", trusted: true };
const RUN_API: SettingActor = { accountId: "api", principal: "api", trusted: true, origin: "api_foreground" };

// ── The door matrix ───────────────────────────────────────────────────────────────────────────
test("every workspace and directory setting names what each door does with it", () => {
  const summary = (definition: SettingDefinition, door: SettingDoor, from: SettingValue, to: SettingValue): string => {
    const rule = doorRuleOf(definition, doorOf(door, person(PEOPLE.admin, { origin: "slack_foreground" })), { scope: "channel", from, to });
    if (rule === "open") return "open";
    if ("excluded" in rule) return "excluded";
    if ("card" in rule) return `card:${rule.card}`;
    return `stricter:${rule.stricter}`;
  };
  const keys = [...WORKSPACE_SETTINGS, ...DIRECTORY_SETTINGS].map((definition) => definition.key);
  assert.deepEqual(keys, ["workspace.workDir", "workspace.extraFolders", "workspace.driveFolder", "directory.description", "directory.examples", "directory.hidden"]);
  const matrix = Object.fromEntries(keys.map((key) => {
    const definition = SETTINGS.get(key)!;
    const [from, to]: [SettingValue, SettingValue] = definition.kind === "toggle" ? [false, true] : ["", ""];
    return [key, Object.fromEntries(SETTING_DOORS.map((door) => [door, summary(definition, door, from, to)]))];
  }));
  const every = { command: "open", menu: "open", activity: "open", admin: "open", voice: "excluded", tool: "open" };
  assert.deepEqual(matrix, Object.fromEntries(keys.map((key) => [key, every])));
  // Through the agent, only a folder added or widened to read-write needs an admin's approval card.
  const folders = SETTINGS.get("workspace.extraFolders")!;
  assert.equal(summary(folders, "tool", "", `rw ${A}`), "card:admin");
  assert.equal(summary(folders, "tool", `ro ${A}`, `rw ${A}`), "card:admin");
  assert.equal(summary(folders, "tool", `rw ${A}`, `ro ${A}`), "open");
  assert.equal(summary(folders, "tool", `rw ${A}\nro ${B}`, `ro ${B}`), "open");
  assert.equal(summary(folders, "menu", "", `rw ${A}`), "open");
  assert.deepEqual(extraFoldersWidening(`ro ${A}\nrw ${B}`, `rw ${A}\nrw ${B}\nro ${PROJECT}`), [{ path: A, mode: "rw" }, { path: PROJECT, mode: "ro" }]);
  // By voice, none of them, in words.
  const voice = doorRuleOf(SETTINGS.get("workspace.workDir")!, doorOf("voice", person(PEOPLE.admin)), { scope: "channel", from: "", to: A });
  assert.ok(voice !== "open" && "excluded" in voice && /voice agent changes only what a thread runs on/.test(voice.excluded));
});

// ── What each person sees ─────────────────────────────────────────────────────────────────────
test("everybody in the conversation reads them; an admin changes the folders, a manager the directory profile", async () => {
  const at = await fx.channel({ workDir: PROJECT, extraFolders: [{ path: A, mode: "ro" }], agentDirectory: { description: "Builds the website.", examples: ["Fix a page"], hidden: false } });
  const dm = await fx.directMessage(PEOPLE.owner);
  const views = async (target: Target, door: DoorContext): Promise<Record<string, boolean>> => {
    const all = await describeSettings(target, door, { scope: "channel" });
    return Object.fromEntries(all.filter((view) => /^(workspace|directory)\./.test(view.key)).map((view) => [view.key, view.editable]));
  };
  const all = (workspace: boolean, directory: boolean | null) => ({
    "workspace.workDir": workspace, "workspace.extraFolders": workspace, "workspace.driveFolder": workspace,
    ...(directory === null ? {} : { "directory.description": directory, "directory.examples": directory, "directory.hidden": directory }),
  });
  assert.deepEqual(await views(at, menu(PEOPLE.admin)), all(true, true), "organization admin");
  assert.deepEqual(await views(at, menu(PEOPLE.manager)), all(false, true), "manager");
  assert.deepEqual(await views(at, menu(PEOPLE.member)), all(false, false), "approved member");
  assert.deepEqual(await views(at, doorOf("admin", ADMIN_CONSOLE)), all(true, true), "admin console");
  assert.deepEqual(await views(at, doorOf("tool", RUN_API)), all(true, true), "run API principal");
  // A direct message has no directory entry, and its owner changes none of its folders.
  assert.deepEqual(await views(dm, menu(PEOPLE.owner)), all(false, null), "direct-message owner");
  // What a member reads: the values as stored, and what the work folder resolves to.
  const read = await describeSettings(at, menu(PEOPLE.member), { scope: "channel", group: "workspace" });
  const byKey = Object.fromEntries(read.map((view) => [view.key, view])) as Record<string, SettingView>;
  assert.deepEqual([byKey["workspace.workDir"].value, byKey["workspace.workDir"].effective, byKey["workspace.workDir"].reason], [PROJECT, PROJECT, "Only organization admins can change that."]);
  assert.equal(byKey["workspace.extraFolders"].value, `ro ${A}`);
  assert.equal(byKey["workspace.extraFolders"].multiline, true);
  const profile = await describeSettings(at, menu(PEOPLE.member), { scope: "channel", group: "directory" });
  assert.deepEqual(profile.map((view) => [view.key, view.value]), [["directory.description", "Builds the website."], ["directory.examples", "Fix a page"], ["directory.hidden", false]]);
});

test("the views say what a value does not: the default folder, a refused stored folder, an unarmed Drive sync", async () => {
  const fresh = await fx.channel();
  const views = Object.fromEntries((await describeSettings(fresh, menu(PEOPLE.member), { scope: "channel", group: "workspace" })).map((view) => [view.key, view])) as Record<string, SettingView>;
  const workDir = views["workspace.workDir"];
  assert.equal(workDir.value, "");
  assert.equal(workDir.inheritedFrom, "gateway");
  assert.equal(workDir.detail, `Default gateway folder (~/ChannelGate/slack/${fresh.slug})`);
  assert.ok(String(workDir.effective).endsWith(path.join("slack", fresh.slug)), String(workDir.effective));
  assert.equal(views["workspace.driveFolder"].detail, "⚠️ Not syncing yet — the global switch is OFF and no service-account key is configured (an admin sets these in Settings → Google Drive sync).");
  // A work folder stored before the boundary refused it says so; runs are refused until it changes.
  const refused = await fx.channel({ workDir: GATEWAY });
  const [stored] = await describeSettings(refused, menu(PEOPLE.member), { scope: "channel", keys: ["workspace.workDir"] });
  assert.match(String(stored.detail), new RegExp(`^Stored work folder ${GATEWAY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is .+ — runs are refused until an admin changes it\\.$`));
  // A linked folder on an armed gateway will sync on the next sweep.
  saveSettings({ driveSyncEnabled: true, driveSyncKeyJson: JSON.stringify({ type: "service_account", client_email: "sync@example.iam.gserviceaccount.com", private_key: "k" }) });
  try {
    const linked = await fx.channel({ syncDriveFolder: "https://drive.google.com/drive/folders/AbCdEf123456" });
    const [drive] = await describeSettings(linked, menu(PEOPLE.member), { scope: "channel", keys: ["workspace.driveFolder"] });
    assert.equal(drive.detail, "Drive sync is enabled and a service-account key is configured — this folder will sync on the next sweep.");
  } finally {
    saveSettings({ driveSyncEnabled: false, driveSyncKeyJson: "" });
  }
});

// ── The work folder ───────────────────────────────────────────────────────────────────────────
test("a work folder must be an absolute, existing directory inside the allowed roots and outside the daemon's trees", async () => {
  const at = await fx.channel();
  const admin = menu(PEOPLE.admin);
  const say = async (value: string) => refusalOf(await change(at, [{ key: "workspace.workDir", value }], admin));
  assert.deepEqual([(await say("relative/dir")).code, (await say("relative/dir")).text], ["invalid", "Provide an ABSOLUTE path, e.g. /srv/projects/app."]);
  assert.match((await say(path.join(ROOT, "missing"))).text, /^That path doesn't exist or is outside the allowed roots \(/);
  assert.match((await say(path.dirname(ROOT))).text, /^That path doesn't exist or is outside the allowed roots \(/);
  assert.equal((await say(FILE)).text, `That path is not a directory:\n${FILE}`);
  assert.match((await say(DAEMON_TREE)).text, new RegExp(`^Refused: ${DAEMON_TREE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is .+\\. Choose a project directory instead\\.$`));
  assert.equal((await metaOf(at.slug)).workDir ?? "", "");
  // A link is stored as the folder it points to.
  okOf(await change(at, [{ key: "workspace.workDir", value: LINK }], admin));
  assert.equal((await metaOf(at.slug)).workDir, A);
  // none and off go back to the default folder.
  for (const word of ["none", "off"]) {
    okOf(await change(at, [{ key: "workspace.workDir", value: PROJECT }], admin));
    okOf(await change(at, [{ key: "workspace.workDir", value: word }], admin));
    assert.equal((await metaOf(at.slug)).workDir, "", word);
  }
  // Only an organization admin, the admin console and the run API change it.
  assert.deepEqual([(await change(at, [{ key: "workspace.workDir", value: PROJECT }], menu(PEOPLE.manager)))].map((result) => refusalOf(result).needs), ["admin"]);
  okOf(await change(at, [{ key: "workspace.workDir", value: PROJECT }], doorOf("admin", ADMIN_CONSOLE)));
  okOf(await change(at, [{ key: "workspace.workDir", value: B }], doorOf("tool", RUN_API)));
  assert.equal((await metaOf(at.slug)).workDir, B);
  const row = fx.events("channel_meta_changed").at(-1)!;
  assert.deepEqual(row.data.changedKeys ?? row.data.keys, ["workDir"]);
});

test("anybody but an organization admin is refused before a path is looked up on the host", async () => {
  const at = await fx.channel();
  const fs = createRequire(import.meta.url)("node:fs") as Record<string, (...args: unknown[]) => unknown>;
  const MARK = path.join(ROOT, "probe-marker-folder");
  const touched: string[] = [];
  const names = ["statSync", "lstatSync", "realpathSync", "existsSync", "accessSync", "readdirSync"] as const;
  const originals = Object.fromEntries(names.map((name) => [name, fs[name]]));
  for (const name of names) {
    const original = originals[name];
    const wrapped = (...args: unknown[]) => { if (String(args[0]).includes("probe-marker")) touched.push(`${name} ${String(args[0])}`); return original(...args); };
    if (name === "realpathSync") Object.assign(wrapped, { native: (original as unknown as { native: unknown }).native });
    fs[name] = wrapped;
  }
  syncBuiltinESMExports();
  try {
    for (const account of [PEOPLE.manager, PEOPLE.member]) {
      for (const [key, value] of [["workspace.workDir", MARK], ["workspace.extraFolders", `add ${MARK} ro`], ["workspace.extraFolders", `rw ${MARK}`]] as const) {
        const refused = refusalOf(await change(at, [{ key, value }], menu(account)));
        assert.deepEqual([refused.code, refused.needs, refused.text], ["authority", "admin", "Only organization admins can change that."], `${account} ${key}`);
      }
      const said: string[] = [];
      await COMMANDS.dispatch({ name: "workdir", arg: MARK }, { intake: "platform-ingest", channelId: at.channelId, slug: at.slug, sessionKey: "1.0", actor: account, isAdmin: false, meta: await metaOf(at.slug) },
        async (reply) => { said.push((reply as { text?: string }).text || ""); });
      assert.deepEqual(said, ["Nothing was changed: Only organization admins can change that."]);
    }
    assert.deepEqual(touched, [], "nothing was looked up for a person who may not change it");
    // The same path from an organization admin is looked up (and does not exist).
    refusalOf(await change(at, [{ key: "workspace.workDir", value: MARK }], menu(PEOPLE.admin)));
    assert.ok(touched.length > 0);
  } finally {
    for (const name of names) fs[name] = originals[name];
    syncBuiltinESMExports();
  }
});

// ── The additional folders ────────────────────────────────────────────────────────────────────
test("additional folders: add with a mode, remove, the whole list, and every containment rule", async () => {
  const at = await fx.channel({ workDir: PROJECT });
  const admin = menu(PEOPLE.admin);
  const set = (value: unknown) => change(at, [{ key: "workspace.extraFolders", value }], admin);
  const stored = async () => (await metaOf(at.slug)).extraFolders;
  okOf(await set(`add ${A} ro`));
  // A path holding two spaces, read-write unless the LAST word is ro.
  okOf(await set(`add ${SPACED}`));
  assert.deepEqual(await stored(), [{ path: A, mode: "ro" }, { path: SPACED, mode: "rw" }]);
  assert.equal(refusalOf(await set(`add ${A}`)).text, `Refused: ${A} is already on this channel's additional folders.`);
  assert.equal(refusalOf(await set(`add ${INSIDE_PROJECT} ro`)).text, `Refused: ${INSIDE_PROJECT} is inside this channel's working folder (${PROJECT}) and is already visible there.`);
  assert.match(refusalOf(await set(`add ${DAEMON_TREE}`)).text, /^Refused: .+ is (inside )?the gateway /);
  assert.equal(refusalOf(await set(`remove ${B}`)).text, `${B} is not one of this channel's additional folders.`);
  okOf(await set(`remove ${A}`));
  assert.deepEqual(await stored(), [{ path: SPACED, mode: "rw" }]);
  // The whole list, `;` separated or one per line; a bare path is read-write; a link is its target.
  okOf(await set(`ro ${LINK}; ${B}`));
  assert.deepEqual(await stored(), [{ path: A, mode: "ro" }, { path: B, mode: "rw" }]);
  // Read-only to read-write through a list.
  okOf(await set(`rw ${A}\nrw ${B}`));
  assert.deepEqual(await stored(), [{ path: A, mode: "rw" }, { path: B, mode: "rw" }]);
  assert.match(refusalOf(await set(`rw ${A}\nro ${path.join(A, "..", "a")}`)).text, /is already on this channel's additional folders/);
  // At most sixteen, as a list or one more.
  assert.equal(refusalOf(await set(MANY.join("\n"))).text, "A channel mounts at most 16 additional folders; that list names 17.");
  okOf(await set(MANY.slice(0, 16).join("; ")));
  assert.equal((await stored() as unknown[]).length, 16);
  assert.equal(refusalOf(await set(`add ${MANY[16]}`)).text, "This channel already mounts 16 additional folders, the maximum. Remove one first.");
  okOf(await set("none"));
  assert.deepEqual(await stored(), []);
});

test("folders submitted with a new work folder are checked against the work folder that change ends up with", async () => {
  const admin = menu(PEOPLE.admin);
  const both = (at: Target, workDir: string, folders: string) => change(at, [{ key: "workspace.workDir", value: workDir }, { key: "workspace.extraFolders", value: folders }], admin);
  // Moving the work folder to PROJECT while adding a folder inside it: refused, nothing written.
  const moving = await fx.channel();
  for (const folders of [`rw ${INSIDE_PROJECT}`, `add ${INSIDE_PROJECT}`]) {
    const refused = refusalOf(await both(moving, PROJECT, folders));
    assert.deepEqual([refused.key, refused.text], ["workspace.extraFolders", `Refused: ${INSIDE_PROJECT} is inside this channel's working folder (${PROJECT}) and is already visible there.`], folders);
  }
  assert.deepEqual([(await metaOf(moving.slug)).workDir ?? "", (await metaOf(moving.slug)).extraFolders ?? []], ["", []]);
  // Moving the work folder away from PROJECT while adding PROJECT itself: accepted.
  const away = await fx.channel({ workDir: PROJECT });
  okOf(await both(away, B, `add ${PROJECT} ro`));
  assert.deepEqual([(await metaOf(away.slug)).workDir, (await metaOf(away.slug)).extraFolders], [B, [{ path: PROJECT, mode: "ro" }]]);
  // Back to the default folder in the same change: PROJECT no longer overlaps it.
  const back = await fx.channel({ workDir: PROJECT });
  okOf(await both(back, "none", `${PROJECT}`));
  assert.deepEqual([(await metaOf(back.slug)).workDir, (await metaOf(back.slug)).extraFolders], ["", [{ path: PROJECT, mode: "rw" }]]);
  // A work folder that is refused is refused for itself.
  assert.equal(refusalOf(await both(await fx.channel(), "relative/path", `add ${A}`)).key, "workspace.workDir");
});

test("two folder additions prepared on the same record both land", async () => {
  const at = await fx.channel({ workDir: PROJECT });
  const admin = menu(PEOPLE.admin);
  const request = (value: string) => ({ target: at, scope: "channel" as const, changes: [{ key: "workspace.extraFolders", value }] });
  const first = await prepareSettingsChange(request(`add ${A} ro`), admin);
  const second = await prepareSettingsChange(request(`add ${B}`), admin);
  assert.ok(!("refusal" in first) && !("refusal" in second));
  okOf(await first.commit());
  okOf(await second.commit());
  assert.deepEqual((await metaOf(at.slug)).extraFolders, [{ path: A, mode: "ro" }, { path: B, mode: "rw" }]);
});

test("through the agent, adding a folder or widening one to read-write needs an organization admin's approval card", async () => {
  const at = await fx.channel({ workDir: PROJECT, extraFolders: [{ path: A, mode: "ro" }] });
  const tool = (extra: Partial<DoorContext> = {}) => doorOf("tool", person(PEOPLE.admin, { origin: "slack_foreground" }), extra);
  const set = (value: string, door: DoorContext) => change(at, [{ key: "workspace.extraFolders", value }], door);
  for (const value of [`add ${B}`, `rw ${A}`]) {
    const refused = refusalOf(await set(value, tool()));
    assert.deepEqual([refused.code, refused.needs, refused.text], ["card", "admin", "Mounting another host folder into this conversation's container through the agent needs an organization admin's approval card."], value);
  }
  assert.deepEqual((await metaOf(at.slug)).extraFolders, [{ path: A, mode: "ro" }]);
  okOf(await set(`rw ${A}`, tool({ cardApproved: true })));
  assert.deepEqual((await metaOf(at.slug)).extraFolders, [{ path: A, mode: "rw" }]);
  // Narrowing and removing widen nothing; the work folder needs no card.
  okOf(await set(`ro ${A}`, tool()));
  okOf(await set(`remove ${A}`, tool()));
  assert.deepEqual((await metaOf(at.slug)).extraFolders, []);
  okOf(await change(at, [{ key: "workspace.workDir", value: B }], tool()));
  // A member through the agent is refused for authority, card or not.
  const member = refusalOf(await set(`add ${A}`, doorOf("tool", person(PEOPLE.member, { origin: "slack_foreground" }), { cardApproved: true })));
  assert.equal(member.code, "authority");
});

// ── The Google Drive folder ───────────────────────────────────────────────────────────────────
test("a Drive folder: the link forms, off, and the Enterprise gate on linking only", async () => {
  const at = await fx.channel();
  const admin = menu(PEOPLE.admin);
  const set = (value: string) => change(at, [{ key: "workspace.driveFolder", value }], admin);
  // A link as Slack delivers a pasted one is stored without Slack's markup.
  for (const wrapped of ["<https://drive.google.com/drive/folders/AbC123_-xyz>", "<https://drive.google.com/drive/folders/AbC123_-xyz|my folder>"]) {
    okOf(await set("off"));
    okOf(await set(wrapped));
    assert.equal((await metaOf(at.slug)).syncDriveFolder, "https://drive.google.com/drive/folders/AbC123_-xyz", wrapped);
  }
  for (const link of ["https://drive.google.com/drive/folders/AbC123_-xyz", "https://drive.google.com/open?id=AbC123_-xyz", "AbCdEf123456"]) {
    okOf(await set(link));
    assert.equal((await metaOf(at.slug)).syncDriveFolder, link);
  }
  assert.equal(refusalOf(await set("https://example.com/folder")).text,
    "That doesn't look like a Google Drive folder link. Paste the folder URL (…/folders/<id>), an ?id=<id> link, or the bare folder id.");
  assert.equal(refusalOf(await change(at, [{ key: "workspace.driveFolder", value: "ZyXwVu987654" }], menu(PEOPLE.manager))).needs, "admin");

  // Without Enterprise: linking is withheld whoever asks (403 through the JSON routes), unlinking is not.
  const app = express();
  app.use("/page", settingsRoutes(async () => ({ target: at, door: doorOf("activity", person(PEOPLE.admin), { source: "activity" }) })));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/page`;
  const post = async (value: string) => {
    const response = await fetch(`${base}/settings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: "channel", changes: [{ key: "workspace.driveFolder", value }] }) });
    return { status: response.status, body: await response.json() as Loose };
  };
  clearTestLicense();
  try {
    const refused = await post("https://drive.google.com/drive/folders/Other123456");
    assert.deepEqual([refused.status, (refused.body.refusal as Loose).code, (refused.body.refusal as Loose).text], [403, "withheld", "Google Drive synchronization requires an active Enterprise license."]);
    assert.equal((await metaOf(at.slug)).syncDriveFolder, "AbCdEf123456");
    // Still linked: the setting stays editable, for unlinking.
    const linked = ((await (await fetch(`${base}/settings?scope=channel&keys=workspace.driveFolder`)).json()) as { settings: Loose[] }).settings[0];
    assert.equal(linked.editable, true);
    assert.deepEqual([(await post("off")).status], [200]);
    assert.equal((await metaOf(at.slug)).syncDriveFolder, "");
    // Nothing linked: there is nothing left to do without the license.
    const unlinked = ((await (await fetch(`${base}/settings?scope=channel&keys=workspace.driveFolder`)).json()) as { settings: Loose[] }).settings[0];
    assert.deepEqual([unlinked.editable, unlinked.reason], [false, "Google Drive synchronization requires an active Enterprise license."]);
  } finally {
    testLicenseEnv({ tier: "enterprise" });
    await new Promise((resolve) => server.close(resolve));
  }
});

// ── The agent-directory profile ───────────────────────────────────────────────────────────────
test("the directory profile: a manager changes it field by field, each write audited with the fields it changed", async () => {
  const at = await fx.channel();
  const manager = menu(PEOPLE.manager);
  const before = fx.events("agent_directory_profile_changed").length;
  okOf(await change(at, [{ key: "directory.description", value: "  Builds   and ships the website.  " }], manager));
  okOf(await change(at, [{ key: "directory.examples", value: "Fix a broken page; Add a blog post;Fix a broken page" }], manager));
  okOf(await change(at, [{ key: "directory.hidden", value: "on" }], manager));
  const profile = (await metaOf(at.slug)).agentDirectory as Loose;
  assert.equal(profile.hidden, true);
  assert.deepEqual(profile.examples, ["Fix a broken page", "Add a blog post"]);
  assert.match(String(profile.description), /^Builds\s+and ships the website\.$/);
  const rows = fx.events("agent_directory_profile_changed").slice(before);
  assert.deepEqual(rows.map((row) => [row.author, row.slug, row.data.keys]), [
    [PEOPLE.manager, at.slug, ["description"]], [PEOPLE.manager, at.slug, ["examples"]], [PEOPLE.manager, at.slug, ["hidden"]]]);
  // One per line works too; a change that moves nothing writes and logs nothing.
  okOf(await change(at, [{ key: "directory.examples", value: "Fix a broken page\nAdd a blog post" }], manager));
  assert.equal(fx.events("agent_directory_profile_changed").length, before + 3);
  // The bounds.
  assert.equal(refusalOf(await change(at, [{ key: "directory.description", value: "x".repeat(601) }], manager)).text, "The description is at most 600 characters; that one has 601.");
  assert.equal(refusalOf(await change(at, [{ key: "directory.examples", value: "1;2;3;4;5;6;7" }], manager)).text, "Name at most 6 examples; that list has 7.");
  assert.match(refusalOf(await change(at, [{ key: "directory.examples", value: "y".repeat(161) }], manager)).text, /^An example is at most 160 characters/);
  // none clears; the other fields stay.
  okOf(await change(at, [{ key: "directory.description", value: "none" }], manager));
  assert.deepEqual((await metaOf(at.slug)).agentDirectory, { description: "", examples: ["Fix a broken page", "Add a blog post"], hidden: true });
  // A member does not change it; a direct message has none.
  assert.equal(refusalOf(await change(at, [{ key: "directory.hidden", value: false }], menu(PEOPLE.member))).needs, "manager");
  const dm = await fx.directMessage(PEOPLE.owner);
  assert.equal(refusalOf(await change(dm, [{ key: "directory.description", value: "Mine" }], menu(PEOPLE.owner))).code, "authority");
  const refused = refusalOf(await change(dm, [{ key: "directory.description", value: "Mine" }], doorOf("admin", ADMIN_CONSOLE)));
  assert.deepEqual([refused.code, refused.text], ["not-applicable", "A direct message is never listed in the agent directory."]);
});

// ── The typed commands ────────────────────────────────────────────────────────────────────────
test("the typed commands show and change them through the layer, on both intakes", async () => {
  assert.deepEqual(parseSettingCommand(`channel  ${SPACED}`), { channel: true, value: SPACED });
  assert.deepEqual(parseSettingCommand("Channel helpers keep the docs", { scopeWord: false }), { channel: false, value: "Channel helpers keep the docs" });
  for (const intake of ["slack-pipeline", "platform-ingest"] as const) {
    const at = await fx.channel();
    // Each its own folder: two conversations on one folder share its Drive link (workspace-links.js).
    const spaced = dir("Work", `${intake}  folder`);
    const say = async (actor: string, name: string, arg: string) => {
      const said: string[] = [];
      const parsed = COMMANDS.parse(`/${name}${arg ? ` ${arg}` : ""}`, intake);
      assert.equal(parsed?.name, name, `/${name} on ${intake}`);
      const handled = await COMMANDS.dispatch(parsed!, { intake, channelId: at.channelId, slug: at.slug, sessionKey: "1.0", actor, isAdmin: actor === PEOPLE.admin, meta: await metaOf(at.slug) },
        async (reply) => { said.push((reply as { text?: string }).text || ""); });
      assert.equal(handled, true, `/${name} ${arg} on ${intake}`);
      return said.join("\n");
    };
    assert.equal(await say(PEOPLE.member, "workdir", ""),
      `Work folder: ${(await describeSettings(at, menu(PEOPLE.member), { scope: "channel", keys: ["workspace.workDir"] }))[0].effective}. Default gateway folder (~/ChannelGate/slack/${at.slug}) Change it with /workdir [path|none].`);
    // A path with two spaces in a row reaches the setting as typed.
    assert.equal(await say(PEOPLE.admin, "workdir", spaced), `✅ Work folder is now ${spaced} for this conversation. Applies to the next turn.`);
    assert.equal((await metaOf(at.slug)).workDir, spaced);
    assert.equal(await say(PEOPLE.admin, "folders", `add ${A} ro`), `✅ Additional folders is now ro ${A} for this conversation. Applies to the next turn.`);
    assert.equal(await say(PEOPLE.admin, "folders", `add ${B}`), `✅ Additional folders is now ro ${A}; rw ${B} for this conversation. Applies to the next turn.`);
    assert.equal(await say(PEOPLE.member, "folders", ""), `Additional folders: ro ${A}; rw ${B}. Change it with /folders [add <path> [ro|rw]|remove <path>|none].`);
    assert.match(await say(PEOPLE.admin, "drive", "https://drive.google.com/drive/folders/AbC123_-xyz"), /^✅ Google Drive folder is now https:\/\/drive\.google\.com\/drive\/folders\/AbC123_-xyz for this conversation\./);
    assert.match(await say(PEOPLE.member, "drive", ""), /^Google Drive folder: https:\/\/drive\.google\.com\/drive\/folders\/AbC123_-xyz\. ⚠️ Not syncing yet/);
    assert.match(await say(PEOPLE.admin, "drive", "off"), /^✅ Google Drive folder is now none for this conversation\./);
    assert.equal(await say(PEOPLE.manager, "workdir", "none"), "Nothing was changed: Only organization admins can change that.");
    // The description is free text: a leading "Channel" is part of it.
    assert.match(await say(PEOPLE.manager, "agent-description", "Channel  helpers keep the docs."), /^✅ Agent description is now Channel\s+helpers keep the docs\. for this conversation/);
    assert.match(String(((await metaOf(at.slug)).agentDirectory as Loose).description), /^Channel\s+helpers keep the docs\.$/);
    assert.equal(await say(PEOPLE.manager, "agent-examples", "Fix a page; Add a post"), "✅ Agent examples is now Fix a page; Add a post for this conversation. Applies to the next turn.");
    assert.equal(await say(PEOPLE.manager, "agent-hidden", "on"), "✅ Hidden from the agent directory is now on for this conversation. Applies to the next turn.");
    assert.equal(await say(PEOPLE.member, "agent-hidden", ""), "Hidden from the agent directory: on. Change it with /agent-hidden [on|off].");
    assert.equal(await say(PEOPLE.member, "agent-hidden", "off"), "Nothing was changed: Only someone who manages this conversation can change that.");
  }
});

test("the help line says who changes each, by the setting's own rule; /mode and /network read as before", () => {
  const rule = (authority: string) => whoChanges({ authority: () => authority } as unknown as SettingDefinition);
  assert.equal(whoChanges(SETTINGS.get("workspace.workDir")!), "Only an organization admin changes it");
  assert.equal(whoChanges(SETTINGS.get("directory.description")!), "Whoever manages the conversation changes it");
  assert.equal(rule("owner-or-manager"), "Whoever manages the conversation (in a direct message, its owner) changes it");
  assert.equal(whoChanges(SETTINGS.get("posture.auto")!), "An organization admin changes a channel's; a direct message's owner their own");
  const help = (name: string) => (COMMANDS.get(name)!.help as Record<string, string>)["slack-pipeline"];
  assert.match(help("workdir"), /^• `\/workdir \[path\|none\]` — Work folder: .+ Only an organization admin changes it$/);
  assert.match(help("agent-examples"), /^• `\/agent-examples <one; two; three>` — Agent examples: .+ Whoever manages the conversation changes it$/);
  assert.equal((COMMANDS.get("folders")!.help as Record<string, string>)["platform-ingest"], "/folders [add <path> [ro|rw]|remove <path>|none]");
  assert.equal(help("network"), "• `/network [on|off]` — Network: Let the agent reach public internet hosts. Off: only the engine and the conversation's selected connectors. Only an organization admin changes it");
  assert.deepEqual(COMMANDS.get("mode")!.parse("channel  worker"), { channel: true, value: "worker" });
  assert.deepEqual(COMMANDS.get("agent-description")!.parse("channel  helpers"), { channel: false, value: "channel  helpers" });
});
