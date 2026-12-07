// Follow-ups to the automation control slices:
//
//   1. `/automation` is in the help everywhere `/dashboard` and `/call` are (the shared `/help`
//      line of Teams and Google Chat, both chat systems' guides).
//   2. Only a real automation id is looked up: anything else typed after `/automation` is still
//      a control command (it never reaches an engine) and answers the usage.
//   3. Google Chat over Pub/Sub (no clicks): a reminder's Acknowledge card gets no ⏰ Automation
//      button at all, only the typed `Automation: /automation <id>` line.
//   4. The release Automations board offers the legacy board's "Who gets pinged" choices (the
//      owner, a person picked by name) and gives reminders and thread loops their failure switch
//      back, in the same words on both boards.
//   5. A background agent's `share_file` on Teams and Google Chat opens its file controls in the
//      thread that launched it, through the real controls.
//
// No engine is invoked; links are minted by a recorded stand-in.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string): Promise<any> => import(name);
const { dispatchPersonalCommand, AUTOMATION_COMMAND_ID, AUTOMATION_COMMAND_TEXT_USAGE, AUTOMATION_COMMAND_USAGE } = await load("../src/gateway/chat-home.ts");
const { CONTROL_COMMAND } = await load("../src/gateway/command-names.ts");
const { activityLaunch, LAUNCH_AUTOMATION_GONE } = await load("../src/gateway/dashboard-launch.ts");
const { addSchedule, deleteSchedule } = await load("../src/config/schedules.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { commandHelpLine } = await load("../src/platforms/command-replies.ts");
const { COMMANDS } = await load("../src/gateway/commands.ts");
const { googleChatHelpText } = await load("../src/platforms/googlechat/help.js");
const { teamsHelpText } = await load("../src/platforms/msteams/help.js");
const { platformOr } = await load("../src/platforms/registry.js");
const { createGoogleChatConnector } = await load("../src/platforms/googlechat/connector.js");
const { withLaunchButtons } = await load("../src/platforms/googlechat/reply-menu.js");
const { postNoticeWithAutomation } = await load("../src/platforms/deliver.ts");
const { reminderAckUi } = await load("../src/gateway/reminder-acks.ts");
const { replyMenuLaunchLines } = await load("../src/gateway/reply-menu.ts");
const { buildSchedulePatch } = await load("../src/config/schedule-patch.js");
const { register: registerShareFile } = await load("../src/mcp/tools/teams-native.js");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
const { createTeamsControls } = await load("../src/platforms/msteams/controls.js");
const { createGoogleChatControls } = await load("../src/platforms/googlechat/controls.js");
const failure = await load("../ui/views/automation-failure.ts");

const GRANT = /https:\/\/gw\.example\.com\/activity\/open#/;

// ── 1. help ───────────────────────────────────────────────────────────────────────────────────
test("/automation is listed beside /dashboard and /call in every help that lists them", async () => {
  const line = commandHelpLine(COMMANDS.help("platform-ingest"));
  assert.match(line, /\/dashboard, \/call, \/automation, \/my,/);
  const teams = teamsHelpText([]);
  assert.match(teams, /`\/dashboard`, `\/automation \[id\]` — /);
  assert.match(googleChatHelpText(), /`\/call`[^\n]*\n+`\/automation \[id\]`/);
});

// ── 2. strict id ──────────────────────────────────────────────────────────────────────────────
test("/automation looks up only a real automation id; free text answers the usage and never reaches an engine", async () => {
  await setUser("U_STRICT", { approved: true, isAdmin: false, name: "Strict", platform: "slack" });
  const channel = "C0STRICT";
  const task = addSchedule({ kind: "task", channelId: channel, slug: "strict", cron: "0 9 * * *", prompt: "r", createdBy: "U_STRICT", notify: "none" });
  assert.match(task.id, AUTOMATION_COMMAND_ID, "the id shape matches what the store makes");
  const launched: any[] = [], answers: string[] = [];
  const deps = {
    launch: (request: any) => { launched.push(request); return activityLaunch(request, { grantUrl: async () => "https://gw.example.com/activity/open#abc" }); },
    threadAutomation: async () => "",
    directMessage: async () => assert.fail("a private path exists here"),
  } as any;
  const privately = { where: "here", send: async (text: string) => { answers.push(text); return { where: "here", conversationId: channel, messageId: "p", text }; } };
  const ask = (text: string) => dispatchPersonalCommand({ platform: "slack", actor: "U_STRICT", text, connector: { platform: "slack" }, privately, conversationId: channel, threadKey: "" },
    async () => assert.fail("never the shared thread"), deps);

  // A valid id: the link. The same id in capitals is the same automation.
  assert.equal(await ask(`/automation ${task.id}`), true);
  assert.match(answers.at(-1)!, GRANT);
  await ask(`/automation ${task.id.toUpperCase()}`);
  assert.equal(launched.at(-1).automationId, task.id);
  // An id-shaped word naming nothing: no longer exists.
  await ask("/automation deadbeef");
  assert.equal(answers.at(-1), LAUNCH_AUTOMATION_GONE);
  const lookups = launched.length;
  // Not an id: the usage, plainly, and nothing is looked up.
  for (const text of ["/automation please", "/automation open it please", `/automation ${task.id} now`, "/automation sched42", "/automation 1234567", "/automation ../x"]) {
    assert.ok(CONTROL_COMMAND.test(text), `${text} is a control command, never a prompt`);
    assert.equal(await ask(text), true, text);
    assert.equal(answers.at(-1), AUTOMATION_COMMAND_TEXT_USAGE, text);
  }
  assert.equal(launched.length, lookups, "free text never reaches the lookup");
  assert.ok(AUTOMATION_COMMAND_TEXT_USAGE.endsWith(AUTOMATION_COMMAND_USAGE));
  deleteSchedule(task.id);
});

// ── 3. Google Chat without clicks ─────────────────────────────────────────────────────────────
function chat(buttons: boolean) {
  const sent: any[] = [];
  const api = { createMessage: async (_space: string, body: any) => { sent.push(body); return { messageId: `spaces/AAA/messages/m${sent.length}`, threadName: "spaces/AAA/threads/T9" }; },
    patchMessage: async () => {} };
  const connector = createGoogleChatConnector({ capabilities: { ...platformOr("googlechat").capabilities, buttons }, api, log: { warn() {} } });
  return { connector, sent };
}
const ack = () => reminderAckUi({ ackId: "a1b2c3d4", heading: "⏰ Reminder", body: "File the report" });

test("Google Chat over Pub/Sub: an Acknowledge reminder gets the typed /automation line and no Automation button", async () => {
  const { connector, sent } = chat(false);
  await postNoticeWithAutomation(connector, { channel: "gchat:spaces/AAA", text: "⏰ Reminder: File the report", ui: ack(), automationId: "0a1b2c3d" });
  const posted = JSON.stringify(sent.at(-1));
  assert.doesNotMatch(posted, /menu\.automation|⏰ Automation/, "no button where clicks never arrive");
  assert.match(posted, /Automation: \/automation 0a1b2c3d/, "the typed control is there");

  // The card helper itself: the connection's capabilities decide, never the chat system's name.
  const card = { sections: [{ widgets: [{ textParagraph: { text: "Reminder" } }, { buttonList: { buttons: [{ text: "Acknowledge" }] } }] }] };
  const menu = { conversationId: "spaces/AAA", automationId: "0a1b2c3d", automationOnly: true };
  const typed = withLaunchButtons(card, menu, { buttons: false });
  assert.deepEqual(typed.sections[0].widgets.at(-1), { textParagraph: { text: "Automation: /automation 0a1b2c3d" } });
  assert.deepEqual(typed.sections[0].widgets[1], card.sections[0].widgets[1], "the card's own buttons are untouched");
  assert.doesNotMatch(JSON.stringify(typed), /menu\.automation/);
  // An undeclared capability is the least capable value, as the connector's finalizer reads it.
  const undeclared = withLaunchButtons(card, menu, {});
  assert.deepEqual(undeclared.sections[0].widgets.at(-1), { textParagraph: { text: "Automation: /automation 0a1b2c3d" } });
  assert.doesNotMatch(JSON.stringify(undeclared), /menu\.automation/);
  const clicks = withLaunchButtons(card, menu, { buttons: true });
  assert.equal(clicks.sections[0].widgets[1].buttonList.buttons[0].text, "⏰ Automation");
  assert.deepEqual(replyMenuLaunchLines({ conversationId: "spaces/AAA", automationId: "0a1b2c3d", dashboard: true, call: true }),
    ["Automation: /automation 0a1b2c3d · Dashboard: /dashboard · Call: /call"], "only the launches, never Files/Variables/Settings");
});

// ── 4. the release board's notifications and the reminder/loop failure switch ─────────────────
const legacy = readFileSync(new URL("../src/web/automation-board.js", import.meta.url), "utf8");
const release = readFileSync(new URL("../ui/views/automation-board.ts", import.meta.url), "utf8");
const quoted = (text: string) => JSON.stringify(text);

test("both boards: who gets pinged by name, the same unknown-person fallback, the neutral failure-thread placeholder, the loop/reminder switch", () => {
  // Who gets pinged: the owner and a person from `people`, as the legacy board offers.
  assert.deepEqual(failure.notifyChoices("Ana").map(([v]: [string]) => v), ["channel", "owner", "user", "none"]);
  assert.match(release, /notifyChoices\(a\.createdByName\)/);
  assert.match(release, /const notifyUser = personSelect\(a\.notifyUserId\);/);
  assert.doesNotMatch(release, /The person's user id in this chat system/, "no typed user id");
  for (const text of ["Who gets pinged", "Person to ping"]) {
    assert.ok(legacy.includes(quoted(text)), `legacy: ${text}`);
    assert.ok(release.includes(quoted(text)), `release: ${text}`);
  }
  // The people dropdown and its fallback, word for word with the legacy personSelect.
  assert.ok(legacy.includes(`(nameOf(current) || "Unknown person") + " (" + current + ")"`));
  assert.ok(legacy.includes(`const nameOf = (id) => people.find((p) => p.id === id)?.name || (id === a.createdBy && a.createdByName) || "";`));
  assert.ok(legacy.includes(`p.name + (p.id === a.createdBy ? " (owner)" : "")`));
  const people = [{ id: "U2", name: "Bo", isAdmin: false }, { id: "U1", name: "Ana", isAdmin: true }];
  const owner = { createdBy: "U1", createdByName: "Ana" };
  assert.deepEqual(failure.personChoices(people, "U2", owner).map((c: any) => [c.value, c.label, c.selected, Boolean(c.disabled)]),
    [["", "Choose a person", false, true], ["U2", "Bo", true, false], ["U1", "Ana (owner)", false, false]]);
  assert.deepEqual(failure.personChoices(people, "U9", owner)[1], { value: "U9", label: "Unknown person (U9)", selected: true });
  assert.deepEqual(failure.personChoices([], "U1", owner)[1], { value: "U1", label: "Ana (U1)", selected: true }, "the owner is named even when not listed");
  assert.equal(failure.unknownPersonLabel("U9", ""), "Unknown person (U9)");
  assert.doesNotMatch(release, /"Unknown person \(" \+/, "the release board has no second fallback wording");
  // Both people dropdowns of the release board (who to ping, who to ping about failures) use it.
  assert.equal((release.match(/personSelect\(a\.(notifyUserId|failurePingUserId)\)/g) || []).length, 2);
  // The failure thread's placeholder: neutral on both boards.
  assert.equal(failure.FAILURE_THREAD_PLACEHOLDER, "Thread id in this conversation");
  assert.ok(legacy.includes(`placeholder: ${quoted(failure.FAILURE_THREAD_PLACEHOLDER)}`));
  assert.match(release, /placeholder: FAILURE_THREAD_PLACEHOLDER/);
  assert.doesNotMatch(legacy, /const failThread = [^\n]*Thread timestamp/);
  // A reminder's and a thread loop's failure switch: the same words, sent only when changed, never for a task.
  for (const text of [failure.SIMPLE_FAILURE_LABEL, failure.REMINDER_FAILURE_HINT]) assert.ok(legacy.includes(quoted(text)), `legacy: ${text}`);
  assert.ok(legacy.includes("if (!task && failureSwitch.checked !== a.failureNotify) body.failureNotify = failureSwitch.checked;"));
  assert.ok(release.includes("if (!task && failureSwitch.checked !== a.failureNotify) body.failureNotify = failureSwitch.checked;"));
  for (const source of [legacy, release]) assert.match(source, /disabled: ro \|\| \(reminder && a\.failureNotify\)/);
});

test("the server decides the reminder/loop switch: a loop turns failure notices off and on, a reminder only on", async () => {
  const loop = { id: "l1", kind: "task", loop: true, channelId: "C1", createdBy: "U1", failureNotify: true, failureDelivery: "run-thread" };
  const off = await buildSchedulePatch(loop, { failureNotify: false }, {});
  assert.deepEqual([off.error, off.patch?.failureNotify, off.patch?.failureDelivery], [undefined, false, "none"]);
  const on = await buildSchedulePatch({ ...loop, failureNotify: false, failureDelivery: "none" }, { failureNotify: true }, {});
  assert.deepEqual([on.error, on.patch?.failureNotify, on.patch?.failureDelivery], [undefined, true, "run-thread"]);
  const reminder = { id: "r1", kind: "reminder", channelId: "C1", createdBy: "U1", failureNotify: true };
  assert.match((await buildSchedulePatch(reminder, { failureNotify: false }, {})).error, /not reminders/);
  assert.equal((await buildSchedulePatch({ ...reminder, failureNotify: false }, { failureNotify: true }, {})).error, undefined);
});

// ── 5. a background agent's shared file lands in its launching thread ─────────────────────────
const root = await mkdtemp(path.join(os.tmpdir(), "automation-followups-"));
await writeFile(path.join(root, "report.md"), "# Report\n");
const text = (value: string) => ({ content: [{ type: "text", text: value }] });

async function shareAsAgent(platform: string, channelId: string, slug: string, agentKey: string, shareFile: (args: any) => Promise<any>) {
  registerTransport(platform, { getConnector: () => ({ ready: () => true, shareFile }) });
  try {
    const tools = new Map<string, (args: any) => Promise<any>>();
    registerShareFile({ registerTool: (name: string, _definition: unknown, handler: any) => { tools.set(name, handler); } },
      { channelId, slug, createdBy: "29:agent-owner", text, requireChannelAccess: async () => true, threadKey: agentKey, origin: "background_agent" });
    return await tools.get("share_file")!({ path: "report.md" });
  } finally { unregisterTransport(platform); }
}

test("Teams: a background agent's share_file posts its file controls in the launching thread", async () => {
  const posted: any[] = [];
  const controls = createTeamsControls({ connector: { api: { sendActivity: async () => ({ messageId: "x" }) }, updateCard: async () => {},
    openDm: async () => assert.fail("never a DM"), postCard: async (value: any) => { posted.push(value); return { messageId: "card1" }; } },
  authorize: async () => ({ root, meta: { allowBash: true }, userIsAdmin: true }), publicUrl: () => "https://gw.example.com" });
  const result = await shareAsAgent("msteams", "teams:19:agentfiles@thread.tacv2", "agentfiles", "1700000000200::agent-7", (args) => controls.shareFile(args));
  assert.match(result.content[0].text, /Posted Open file controls/);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].conversationId, "19:agentfiles@thread.tacv2");
  assert.equal(posted[0].threadKey, "1700000000200", "a reply in the launching thread, not a top-level post");
  controls.stop();
});

test("Google Chat: a background agent's share_file posts its file controls in the launching thread", async () => {
  const entry = await upsertChannelEntry("gchat:spaces/AGF", { name: "Agent files", type: "channel", platform: "googlechat" });
  await saveChannelMeta(entry.slug, { access: "approved" });
  await setUser("29:agent-owner", { approved: true, name: "Owner", platform: "googlechat" });
  const posted: any[] = [];
  const controls = createGoogleChatControls({ connector: { platform: "googlechat", botUserId: "users/bot", capabilities: { buttons: true, modals: true },
    postCard: async (value: any) => { posted.push(value); return { messageId: "spaces/AGF/messages/c1" }; }, updateCard: async () => {} },
  authorize: async () => ({ root, meta: { allowBash: true }, userIsAdmin: true }), publicUrl: () => "https://gw.example.com", log: { warn() {} } });
  const result = await shareAsAgent("googlechat", "gchat:spaces/AGF", entry.slug, "spaces/AGF/threads/LAUNCH1::agent-7", (args) => controls.shareFile(args));
  assert.match(result.content[0].text, /Posted Open file controls/);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].conversationId, "spaces/AGF");
  assert.equal(posted[0].threadKey, "spaces/AGF/threads/LAUNCH1", "in the launching thread, not at the space's top level");
});
