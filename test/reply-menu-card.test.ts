// The reply menu defined once (src/gateway/reply-menu.ts): its kinds, labels, order and typed
// commands come from the core on Slack, Teams and Google Chat; Teams and Google Chat buttons are
// sealed under the one card key over the namespaced conversation; buttons on replies posted before
// that key (captured below, sealed under the retired per-chat-system keys) keep verifying. No engine
// is invoked.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const core = await load("../src/gateway/reply-menu.ts");
const { verifyCardAction, LEGACY_MENU_KEYS } = await load("../src/gateway/card-action-seal.ts");
const { metaGet, metaSetDefault } = await load("../src/db/index.js");
const teams = await load("../src/platforms/msteams/reply-menu.js");
const chat = await load("../src/platforms/googlechat/reply-menu.js");
const footer = await load("../src/slack/footer.js");
const { voiceCallsAvailable } = await load("../src/config/settings.js");
const { FILES_ACTION_ID } = await load("../src/slack/file-explorer.js");
const { SECRETS_ACTION_ID } = await load("../src/slack/secret-explorer.js");
const { CHANNEL_SETTINGS_ACTION_ID } = await load("../src/slack/channel-settings.js");
const { REPLY_DASHBOARD_ACTION_ID } = await load("../src/slack/reply-dashboard.js");
const { REPLY_CALL_ACTION_ID } = await load("../src/slack/call-button.js");

type Json = Record<string, any>;
const TEAMS = "19:menu-card@thread.tacv2";
const SPACE = "spaces/MENU";
const files = Array.from({ length: 5 }, (_, index) => ({ relative: `docs/f${index}.md`, name: `f${index}.md` }));
const teamsMenu = { conversationId: TEAMS, sessionKey: "1700000000001", authorId: "29:owner", dashboard: true, call: true, files };
const chatMenu = { conversationId: SPACE, sessionKey: `${SPACE}/threads/t1`, authorId: "users/1", dashboard: true, call: true, files };
const chatButtons = (card: Json) => card.sections.flatMap((section: Json) => section.widgets.flatMap((widget: Json) => widget.buttonList?.buttons || []));
const chatParams = (button: Json) => Object.fromEntries(button.onClick.action.parameters.filter((item: Json) => !["cgAction", "stateId"].includes(item.key))
  .map((item: Json) => [item.key, JSON.parse(item.value)]));

test("one menu: the kinds, their order, labels and typed commands are the core's", () => {
  assert.deepEqual(core.replyMenuKinds({}), ["files", "secrets", "settings"]);
  assert.deepEqual(core.replyMenuKinds({ dashboard: true, call: true }), ["files", "secrets", "settings", "dashboard", "call"]);
  const { card, buttons, lines } = core.replyMenu({ platform: "msteams", footer: "Opus 5.5 · 12s", menu: teamsMenu });
  assert.deepEqual(buttons.map((item: Json) => item.label), ["📂 Files", "🔑 Variables", "⚙️ Settings", "📊 Dashboard", "📞 Call", "📄 f0.md", "📄 f1.md", "📄 f2.md"]);
  assert.deepEqual(buttons.map((item: Json) => item.launch), [false, false, false, true, true, false, false, false]);
  // The same menu as a card of the neutral model: one action button per menu button, named menu.<kind>.
  assert.deepEqual(card.actions.map((item: Json) => [item.action, item.label, item.opens ?? ""]), buttons.map((item: Json) => [item.action, item.label, item.launch ? "" : "dialog"]));
  assert.deepEqual(card.body, [{ kind: "text", md: "Opus 5.5 · 12s" }]);
  assert.deepEqual(lines, ["Files: /files · Variables: /secrets · Settings: /settings · Dashboard: /dashboard · Call: /call",
    "📄 /sendfile docs/f0.md", "📄 /sendfile docs/f1.md", "📄 /sendfile docs/f2.md"]);
  assert.equal(card.text, ["Opus 5.5 · 12s", ...lines].join("\n"), "the card's text rung is the stats line and the typed commands");
  assert.deepEqual(core.replyMenuTypedLines({ conversationId: SPACE }), ["Files: /files · Variables: /secrets · Settings: /settings"]);
  assert.deepEqual(core.replyMenu({ platform: "msteams", footer: "stats" }).buttons, [], "no conversation, no buttons");
});

test("Slack, Teams and Google Chat draw the core's labels in the core's order; Slack keeps its action ids", () => {
  const labels = (kinds: string[]) => kinds.map((kind) => core.MENU_LABELS[kind]);
  const slack = footer.menuButtons({ channel: "C1", threadTs: "1.2", authorId: "U1", sudo: false });
  const slackKinds = core.replyMenuKinds({ dashboard: true, call: voiceCallsAvailable() });
  assert.deepEqual(slack.map((item: Json) => item.text.text), labels(slackKinds));
  const ids: Json = { files: FILES_ACTION_ID, secrets: SECRETS_ACTION_ID, settings: CHANNEL_SETTINGS_ACTION_ID, dashboard: REPLY_DASHBOARD_ACTION_ID, call: REPLY_CALL_ACTION_ID };
  assert.deepEqual(slack.map((item: Json) => item.action_id), slackKinds.map((kind: string) => ids[kind]));
  assert.equal(footer.menuButtons({ channel: "C1", threadTs: "1.2", sudo: true })[0].action_id, "cg_sudo_off", "a /sudo thread still leads with Sudo off");
  const folder = mkdtempSync(path.join(os.tmpdir(), "reply-menu-card-"));
  writeFileSync(path.join(folder, "AGENTS.md"), "# Agents");
  const review = footer.reviewFileButtons({ content: "see `AGENTS.md`", cwd: folder }, { channel: "C1", threadTs: "1.2" });
  assert.equal(review[0]?.text.text, core.menuFileLabel("AGENTS.md"));

  // Teams: the fixed three and the files in the card's own set, Dashboard and Call in their own row.
  const adaptive = teams.replyMenuCard({ footer: "stats", menu: teamsMenu });
  assert.deepEqual(adaptive.body.find((item: Json) => item.type === "ActionSet").actions.map((item: Json) => item.title), labels(["dashboard", "call"]));
  assert.deepEqual(adaptive.actions.map((item: Json) => item.title), [...labels(["files", "secrets", "settings"]), "📄 f0.md", "📄 f1.md", "📄 f2.md"]);
  for (const action of [...adaptive.actions, ...adaptive.body.find((item: Json) => item.type === "ActionSet").actions]) {
    assert.deepEqual(action.data.msteams, { type: "task/fetch" });
    assert.equal(action.data.cgAction, `menu.${action.data.k}`);
  }

  // Google Chat: dialogs where the connection has them, Dashboard and Call always plain clicks.
  const withDialogs = chatButtons(chat.replyMenuCard({ menu: chatMenu, capabilities: { buttons: true, modals: true } }));
  assert.deepEqual(withDialogs.map((item: Json) => item.text), [...labels(["files", "secrets", "settings", "dashboard", "call"]), "📄 f0.md", "📄 f1.md", "📄 f2.md"]);
  assert.deepEqual(withDialogs.map((item: Json) => item.onClick.action.interaction ?? ""), ["OPEN_DIALOG", "OPEN_DIALOG", "OPEN_DIALOG", "", "", "OPEN_DIALOG", "OPEN_DIALOG", "OPEN_DIALOG"]);
  assert.ok(chatButtons(chat.replyMenuCard({ menu: chatMenu, capabilities: { buttons: true } })).every((item: Json) => !item.onClick.action.interaction));
  // Over Pub/Sub the menu is the core's typed commands, line for line, under the stats line.
  const typed = chat.replyMenuCard({ footer: "stats", menu: chatMenu, capabilities: { buttons: false } });
  assert.equal(chatButtons(typed).length, 0);
  assert.deepEqual(typed.sections[0].widgets.map((item: Json) => item.textParagraph.text), ["stats", ...core.replyMenuTypedLines(chatMenu)]);
});

test("a menu button is sealed under the one card key, bound to its chat system's conversation", () => {
  for (const key of LEGACY_MENU_KEYS) assert.equal(metaGet(key), null, `${key} is never created`);
  const data = core.menuActionData({ platform: "msteams", kind: "file", conversationId: TEAMS, sessionKey: "s1", authorId: "29:owner", relative: "docs/plan.md" });
  assert.equal(typeof metaGet("card_action_key"), "string");
  assert.deepEqual(Object.keys(data), ["k", "c", "t", "u", "p", "s"]);
  assert.deepEqual(verifyCardAction("menu.file", `teams:${TEAMS}`, data, { fields: ["k", "t", "u", "p"] }),
    { fields: { k: "file", t: "s1", u: "29:owner", p: "docs/plan.md" }, legacy: false });
  assert.deepEqual(teams.verifyMenuAction("menu.file", data), { kind: "file", conversationId: TEAMS, sessionKey: "s1", authorId: "29:owner", relative: "docs/plan.md" });
  for (const [key, value] of [["c", "19:other@thread.tacv2"], ["t", "s2"], ["u", ""], ["p", "../outside"], ["k", "files"], ["s", "forged"]]) {
    assert.equal(teams.verifyMenuAction("menu.file", { ...data, [key]: value }), null, `tampered ${key}`);
  }
  assert.equal(teams.verifyMenuAction("menu.files", data), null, "a seal is for one kind");
  assert.equal(chat.verifyMenuAction("menu.file", data), null, "a Teams button verifies nowhere in Google Chat");
  assert.equal(teams.verifyMenuAction("menu.files", chat.menuActionData({ kind: "files", conversationId: TEAMS })), null, "nor a Google Chat one in Teams");
  // Only a file or folder button seals a path; Teams offers no model picker on a button.
  assert.equal(core.menuActionData({ platform: "googlechat", kind: "settings", conversationId: SPACE, relative: "src" }).p, "");
  assert.equal(chat.verifyMenuAction("menu.files", chat.menuActionData({ kind: "files", conversationId: SPACE, relative: "src" }))?.relative, "src");
  assert.equal(teams.verifyMenuAction("menu.model", core.menuActionData({ platform: "msteams", kind: "model", conversationId: TEAMS })), null);
  assert.throws(() => teams.menuActionData({ kind: "model", conversationId: TEAMS }));
  assert.throws(() => chat.menuActionData({ kind: "files", conversationId: "" }));
  for (const key of LEGACY_MENU_KEYS) assert.equal(metaGet(key), null, `${key} is still never created`);
});

test("buttons on replies posted before the one card key keep working (captured payloads under the retired keys)", () => {
  // The keys and buttons exactly as the retired Teams and Google Chat menus stored and sealed them.
  metaSetDefault("teams_reply_menu_key", Buffer.alloc(32, 7).toString("base64"));
  metaSetDefault("googlechat_reply_menu_key", Buffer.alloc(32, 9).toString("base64"));
  const native = "19:legacy-menu@thread.tacv2";
  const teamsSeals: Json = { files: "qJWCwu_jL0QhPInBtwcZK8LXDOhBXl_P15aCbJ9hRkE", secrets: "VNSc2hFmKB-EIxLjF58ArB96E_1AL2YRqk9lUrsPAso",
    settings: "zFEKDJDiPYkHw7-MV4nFOTWYI5Sz1yA2gW1V3gV_HJs", dashboard: "igXwtme9MluJVsvoI5feVr3FWXbsOChwJAG6A02gSjU", call: "lcpSkMmlxi8zBec5ub1DBbVIfRvyJ2NSfr9AGMBiKWk" };
  for (const [kind, s] of Object.entries(teamsSeals)) {
    const data = { msteams: { type: "task/fetch" }, cgAction: `menu.${kind}`, k: kind, c: native, t: "1700000000001", u: "29:owner", s };
    assert.deepEqual(teams.verifyMenuAction(`menu.${kind}`, data), { kind, conversationId: native, sessionKey: "1700000000001", authorId: "29:owner", relative: "" }, kind);
    assert.equal(teams.verifyMenuAction(`menu.${kind}`, { ...data, u: "29:other" }), null, `${kind}: another requester`);
  }
  const teamsFile = { msteams: { type: "task/fetch" }, cgAction: "menu.file", k: "file", c: native, t: "1700000000001", u: "29:owner", p: "docs/plan.md", s: "E3aU5iiu4N_GKXzPhISgzYtXeeZIbz1eM0xYbFaNE50" };
  assert.deepEqual(teams.verifyMenuAction("menu.file", teamsFile), { kind: "file", conversationId: native, sessionKey: "1700000000001", authorId: "29:owner", relative: "docs/plan.md" });
  assert.equal(teams.verifyMenuAction("menu.file", { ...teamsFile, p: "docs/other.md" }), null);
  assert.equal(teams.verifyMenuAction("menu.file", { ...teamsFile, c: "19:other@thread.tacv2" }), null);

  const space = "spaces/LEGACY", thread = "spaces/LEGACY/threads/t1";
  const chatSeals: Json = { settings: "eOkJQ5B7P8XR326KQrdpf4L-WKaJumQs7TDRHTSPyWc", secrets: "ISY-eViWKAJSqCvMYjBRQFihWzU1vjmlVWFB_Srdhjg",
    dashboard: "zNCErltPjs9w7LLZ4RnMD66G1gkYK6KOE7v_fRCyZoQ", call: "mBWkZ5w3JJC1evilOEnF6I3i7HSWLpN4vpVBdahQ5mI", model: "y9TM-blnB8hndKP2hLA7OFqfL-k25RC511m6hHxZ6QY" };
  for (const [kind, s] of Object.entries(chatSeals)) {
    const data = { k: kind, c: space, t: thread, u: "users/1", p: "", s };
    assert.deepEqual(chat.verifyMenuAction(`menu.${kind}`, data), { kind, conversationId: space, sessionKey: thread, authorId: "users/1", relative: "" }, kind);
    assert.equal(chat.verifyMenuAction(`menu.${kind}`, { ...data, t: `${space}/threads/t2` }), null, `${kind}: another session`);
  }
  const folder = { k: "files", c: space, t: thread, u: "users/1", p: "src", s: "TsLJwUbRkityF8tVCtrKfQw9yYwWHFREUCRBbMLTqw0" };
  assert.equal(chat.verifyMenuAction("menu.files", folder)?.relative, "src");
  const file = { k: "file", c: space, t: thread, u: "", p: "docs/a b.md", s: "yE5NVyUGQEvjsovY_pM0ES_7YF4GbF-rCZPLieBPJgk" };
  assert.deepEqual(chat.verifyMenuAction("menu.file", file), { kind: "file", conversationId: space, sessionKey: thread, authorId: "", relative: "docs/a b.md" });
  assert.equal(chat.verifyMenuAction("menu.file", { ...file, p: "docs/b.md" }), null);
  assert.equal(chat.verifyMenuAction("menu.files", file), null, "an old button is still one kind");
  // New buttons are sealed under the one key, never the retired ones.
  const fresh = teams.menuActionData({ kind: "files", conversationId: native, sessionKey: "1700000000001", authorId: "29:owner" });
  assert.notEqual(fresh.s, teamsSeals.files);
  assert.ok(verifyCardAction("menu.files", `teams:${native}`, fresh, { fields: ["k", "t", "u", "p"] }));
});
