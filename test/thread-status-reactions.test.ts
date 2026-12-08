// The reactions that show a thread's state on its first message, chosen by an administrator:
// the rules of the setting, its way through the settings API, and what the Slack markers do
// with a chosen emoji, a changed one and one the workspace does not have.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { reactionName, threadStatusReactionConflict, threadStatusReactionsFromSettings, validateThreadStatusReactions, THREAD_STATUS_REACTION_DEFAULTS: DEFAULTS } = await import("../src/config/status-reactions.ts");
const settings = await import("../src/config/settings.js");
const { getDb } = await import("../src/db/index.js");
const { createSettingsRouter } = await import("../src/web/routes/settings.js");
const { startRunningReaction, retryRunningReactions } = await import("../src/slack/thread-running-reaction.ts");
const { syncThreadDoneMarker } = await import("../src/slack/thread-done-marker.js");
const { resetUnknownStatusReactions } = await import("../src/slack/status-reactions.ts");
const { getSlackThread, indexSlackThread, setSlackThreadDone, setSlackThreadLater } = await import("../src/gateway/slack-threads.js");

const app = express();
app.use(express.json());
app.use(createSettingsRouter({ slack: { snapshot: () => ({ connected: false, status: "disconnected" }) } } as never));
const server = await new Promise<import("node:http").Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
after(() => { server.closeAllConnections(); server.close(); });
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const put = async (patch: Record<string, unknown>) => {
  const response = await fetch(`${base}/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...patch, connectSlack: false }) });
  return { status: response.status, body: await response.json() as Record<string, any> };
};
const choose = (reactions: Record<string, string>) => { settings.saveSettings({ threadStatusReactions: validateThreadStatusReactions(reactions) }); resetUnknownStatusReactions(); };

type Reaction = { name: string; timestamp: string; channel: string };
function fakeSlack(unknownEmoji: string[] = []) {
  const calls: string[] = [];
  const answer = (verb: string) => async (args: Reaction) => {
    calls.push(`${verb} ${args.name}`);
    return unknownEmoji.includes(args.name) ? { ok: false, error: "invalid_name" } : { ok: true };
  };
  return { calls, client: { reactions: { add: answer("add"), remove: answer("remove") }, auth: { test: async () => ({ user_id: "B_GATEWAY" }) } } };
}
function personThread(channelId: string, ts: string, user = "USTATUS") {
  indexSlackThread({ channelId, slug: `slug-${channelId}`, root: { ts, user, text: "Please look at this" }, agentEngaged: true });
  return { channel: channelId, timestamp: ts };
}
const rowOf = (channel: string) => getDb().prepare("SELECT shown, name, retry_ms FROM slack_running_reactions WHERE channel_id=?").get(channel) as { shown: string; name: string; retry_ms: number | null } | undefined;

test("an emoji name is read with or without its colons, in any case, and nothing else is one", () => {
  assert.equal(reactionName(":Hourglass_Flowing_Sand:"), "hourglass_flowing_sand");
  assert.equal(reactionName("  +1  "), "+1");
  assert.equal(reactionName("wave::skin-tone-3"), "wave::skin-tone-3");
  assert.equal(reactionName("our-custom_emoji2"), "our-custom_emoji2");
  for (const bad of ["", ":", "two words", "man's_shoe", "🟠", "<script>", "a".repeat(101), "na\nme", "wave::skin-tone-9", 7, null, ["wave"]]) assert.equal(reactionName(bad), "", JSON.stringify(bad));
});

test("the reactions in effect are the stored choices over the built-in ones", () => {
  assert.deepEqual(threadStatusReactionsFromSettings(null), { working: "arrow_forward", waiting: "large_orange_circle", done: "white_check_mark", later: "clock3" });
  assert.deepEqual(threadStatusReactionsFromSettings({ threadStatusReactions: { waiting: ":hourglass:", later: "not a name", extra: "x" } }),
    { ...DEFAULTS, waiting: "hourglass" }, "an unusable stored value and an unknown state fall back");
  assert.deepEqual(threadStatusReactionsFromSettings({ threadStatusReactions: ["hourglass"] }), { ...DEFAULTS });
  // A hand-edited file cannot bring in a set the settings page would refuse.
  for (const stored of [{ working: "white_check_mark" }, { waiting: "hourglass", later: "hourglass" }, { later: "x" }, { waiting: "arrow_forward" }])
    assert.deepEqual(threadStatusReactionsFromSettings({ threadStatusReactions: stored }), { ...DEFAULTS }, JSON.stringify(stored));
});

test("a save keeps only what differs from the built-in reactions and refuses what cannot work", () => {
  assert.deepEqual(validateThreadStatusReactions({ working: ":loading:", waiting: "", done: "white_check_mark", later: null }), { working: "loading" });
  assert.deepEqual(validateThreadStatusReactions({}), {});
  // A state the request leaves out keeps the stored choice; a blank one goes back to the built-in.
  const current = { threadStatusReactions: { waiting: "hourglass", later: "zzz" } };
  assert.deepEqual(validateThreadStatusReactions({ working: "loading", later: "" }, current), { working: "loading", waiting: "hourglass" });
  assert.throws(() => validateThreadStatusReactions({ working: "hourglass" }, current), /cannot use the same reaction/, "against the stored choices too");
  assert.deepEqual(validateThreadStatusReactions({ done: "heavy_check_mark" }), { done: "heavy_check_mark" }, "Done may be a check mark");
  assert.throws(() => validateThreadStatusReactions("hourglass"), /one emoji name per state/);
  assert.throws(() => validateThreadStatusReactions({ waiting: "two words" }), /Waiting for a person reaction: use one emoji name/);
  assert.throws(() => validateThreadStatusReactions({ waiting: 5 }), /Waiting for a person reaction/);
  assert.throws(() => validateThreadStatusReactions({ waiting: "white_check_mark" }), /check mark is how people mark a thread Done/);
  assert.throws(() => validateThreadStatusReactions({ later: "heavy_check_mark" }), /Later reaction: a check mark/);
  assert.throws(() => validateThreadStatusReactions({ working: "hourglass", waiting: "hourglass" }), /Working and Waiting for a person cannot use the same reaction \(hourglass\)/);
  assert.throws(() => validateThreadStatusReactions({ later: "arrow_forward" }), /cannot use the same reaction \(arrow_forward\)/, "a built-in reaction of another state counts");
  // People click a reaction that is already on a message: a marker is never one that gives an order.
  assert.throws(() => validateThreadStatusReactions({ working: "x" }), /Working reaction: x stops a running turn when someone reacts with it/);
  assert.throws(() => validateThreadStatusReactions({ done: "raised_hand::skin-tone-3" }), /Done reaction: raised_hand::skin-tone-3 stops a running turn/);
  const four = { ...DEFAULTS, waiting: "robot_face", later: "eyes" };
  assert.match(threadStatusReactionConflict(four, { activation: ["robot_face"] }), /The Waiting for a person thread status reaction \(robot_face\) is also an activation reaction/);
  assert.match(threadStatusReactionConflict(four, { activation: [], followupDone: ["eyes"] }), /The Later thread status reaction \(eyes\) is also a follow-up done reaction/);
  assert.equal(threadStatusReactionConflict({ ...DEFAULTS, done: "tada" }, { activation: ["robot_face"], followupDone: ["tada", "white_check_mark"] }), "", "Done may be a follow-up done reaction");
});

test("the settings API stores, lists and resets the reactions, and refuses a bad set whole", async () => {
  const saved = await put({ threadStatusReactions: { working: ":Loading:", waiting: "hourglass", done: "", later: "" } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.threadStatusReactions, { ...DEFAULTS, working: "loading", waiting: "hourglass" });
  assert.deepEqual(settings.getSettings().threadStatusReactions, { working: "loading", waiting: "hourglass" }, "only the changed states are stored");
  const listed = await (await fetch(`${base}/settings`)).json() as Record<string, unknown>;
  assert.deepEqual(listed.threadStatusReactions, saved.body.threadStatusReactions);
  const version = settings.getSettingsVersion();
  const refused = await put({ sessionKeepalive: "99m", threadStatusReactions: { working: "hourglass" } });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /cannot use the same reaction/);
  assert.equal(settings.getSettingsVersion(), version, "nothing of a refused save is stored");
  assert.deepEqual(settings.getThreadStatusReactions(), { ...DEFAULTS, working: "loading", waiting: "hourglass" });
  // A marker may not be a reaction that starts a turn or clears a follow-up, whichever setting moves.
  const activation = await put({ threadStatusReactions: { waiting: "robot_face" } });
  assert.equal(activation.status, 400);
  assert.match(activation.body.error, /thread status reaction \(robot_face\) is also an activation reaction/);
  const together = await put({ mentionReactions: "rocket", threadStatusReactions: { waiting: "robot_face" } });
  assert.equal(together.status, 200, "judged on the settings as they would be stored");
  const reverse = await put({ mentionReactions: "robot_face, rocket" });
  assert.equal(reverse.status, 400);
  assert.match(reverse.body.error, /Waiting for a person thread status reaction \(robot_face\) is also an activation reaction/);
  const followup = await put({ followupDoneReactions: "white_check_mark, loading" });
  assert.equal(followup.status, 400);
  assert.match(followup.body.error, /Working thread status reaction \(loading\) is also a follow-up done reaction/);
  assert.deepEqual(settings.getMentionReactions(), ["rocket"]);
  const reset = await put({ mentionReactions: "robot_face", threadStatusReactions: { working: "", waiting: "", done: "", later: "" } });
  assert.equal(reset.status, 200);
  assert.deepEqual(reset.body.threadStatusReactions, { ...DEFAULTS });
});

test("the working and waiting markers go on with the chosen emoji, and a changed one is swapped on the next pass", async () => {
  choose({ working: "loading", waiting: "hourglass" });
  const { client, calls } = fakeSlack();
  const at = personThread("CSTATUS1", "401.000100");
  const stop = startRunningReaction(client, at.channel, at.timestamp);
  await turn();
  stop();
  await turn();
  assert.deepEqual(calls, ["add loading", "remove loading", "add hourglass"]);
  assert.deepEqual({ ...rowOf(at.channel) }, { shown: "pending", name: "hourglass", retry_ms: null });
  // Nothing to do while the setting stands.
  await retryRunningReactions(client, Date.now() + 120_000);
  assert.equal(calls.length, 3);
  // The administrator picks another emoji: the marker in place comes off under the emoji it went
  // on with, and the new one goes on.
  choose({ working: "loading", waiting: "eyes" });
  await retryRunningReactions(client);
  assert.deepEqual(calls.slice(3), ["remove hourglass", "add eyes"]);
  assert.deepEqual({ ...rowOf(at.channel) }, { shown: "pending", name: "eyes", retry_ms: null });
  // Back to the built-in ones.
  choose({});
  await retryRunningReactions(client);
  assert.deepEqual(calls.slice(5), ["remove eyes", "add large_orange_circle"]);
  const again = startRunningReaction(client, at.channel, at.timestamp);
  await turn();
  assert.deepEqual(calls.slice(7), ["remove large_orange_circle", "add arrow_forward"]);
  again();
  await turn();
});

test("an emoji the workspace does not have is set aside for the built-in one, once", async () => {
  choose({ working: "no_such_emoji", waiting: "also_missing" });
  const { client, calls } = fakeSlack(["no_such_emoji", "also_missing"]);
  const at = personThread("CSTATUS2", "402.000100");
  const stop = startRunningReaction(client, at.channel, at.timestamp);
  await turn();
  assert.deepEqual(calls, ["add no_such_emoji", "add arrow_forward"]);
  assert.deepEqual({ ...rowOf(at.channel) }, { shown: "running", name: "arrow_forward", retry_ms: null }, "the row names what is on the message");
  stop();
  await turn();
  assert.deepEqual(calls.slice(2), ["remove arrow_forward", "add also_missing", "add large_orange_circle"]);
  // Known by now: no further attempt with either name, and no swap on the next pass.
  const other = personThread("CSTATUS3", "403.000100");
  startRunningReaction(client, other.channel, other.timestamp)();
  await turn();
  assert.deepEqual(calls.slice(5), ["add large_orange_circle"]);
  await retryRunningReactions(client, Date.now() + 120_000);
  assert.equal(calls.length, 6);
  choose({});
});

test("an emoji a newer setting gave to another marker of the thread is left to that marker", async () => {
  choose({ waiting: "hourglass" });
  const { client, calls } = fakeSlack();
  const at = personThread("CSTATUS6", "406.000100");
  startRunningReaction(client, at.channel, at.timestamp)();
  await turn();
  assert.deepEqual(calls, ["add hourglass"]);
  // The hourglass becomes the Done mark before the pass has swapped this thread's waiting marker.
  choose({ waiting: "eyes", done: "hourglass" });
  setSlackThreadDone(at.channel, at.timestamp, "USTATUS", true);
  await syncThreadDoneMarker(client, at.channel, at.timestamp);
  assert.deepEqual(calls.slice(1), ["add hourglass"], "the waiting marker only forgets the reaction: it is the Done mark now");
  assert.equal(rowOf(at.channel), undefined);
  assert.equal(getSlackThread(at.channel, at.timestamp).done_marker_name, "hourglass");
  // Later takes the emoji the Done mark carries: moving the thread to Later keeps it on.
  choose({ waiting: "eyes", done: "tada", later: "hourglass" });
  setSlackThreadDone(at.channel, at.timestamp, "USTATUS", false);
  setSlackThreadLater(at.channel, at.timestamp, "USTATUS", true);
  await syncThreadDoneMarker(client, at.channel, at.timestamp);
  assert.deepEqual(calls.slice(2), ["add hourglass"]);
  // Resume takes it off for good and the waiting marker returns under its own emoji.
  setSlackThreadLater(at.channel, at.timestamp, "USTATUS", false);
  await syncThreadDoneMarker(client, at.channel, at.timestamp);
  // (The Done mark's emoji is asked off once more: whether it is still there is Slack's to say.)
  assert.deepEqual(calls.slice(3), ["remove hourglass", "remove hourglass", "add eyes"]);
  choose({});
});

test("a name Slack refused is tried again after the settings are saved", async () => {
  getDb().prepare("DELETE FROM slack_running_reactions").run(); // the earlier tests' threads
  choose({ waiting: "team_logo" });
  const missing = ["team_logo"];
  const { client, calls } = fakeSlack(missing);
  const at = personThread("CSTATUS7", "407.000100");
  startRunningReaction(client, at.channel, at.timestamp)();
  await turn();
  assert.deepEqual(calls, ["add team_logo", "add large_orange_circle"]);
  await retryRunningReactions(client, Date.now() + 120_000);
  assert.equal(calls.length, 2, "no write while nothing changes");
  // The emoji is uploaded and an administrator saves the settings again.
  missing.length = 0;
  settings.saveSettings({});
  await retryRunningReactions(client);
  assert.deepEqual(calls.slice(2), ["remove large_orange_circle", "add team_logo"]);
  assert.deepEqual({ ...rowOf(at.channel) }, { shown: "pending", name: "team_logo", retry_ms: null });
  choose({});
});

test("Done and Later use the chosen emoji and come off under the emoji they went on with", async () => {
  choose({ waiting: "hourglass", done: "tada", later: "zzz" });
  const { client, calls } = fakeSlack();
  const at = personThread("CSTATUS4", "404.000100");
  setSlackThreadLater(at.channel, at.timestamp, "USTATUS", true);
  await syncThreadDoneMarker(client, at.channel, at.timestamp);
  assert.deepEqual(calls, ["add zzz"]);
  assert.equal(getSlackThread(at.channel, at.timestamp).later_marker_name, "zzz");
  // The emoji changes while the thread is in Later: Resume still takes the one that is there.
  choose({ waiting: "hourglass", done: "tada", later: "sleeping" });
  setSlackThreadLater(at.channel, at.timestamp, "USTATUS", false);
  await syncThreadDoneMarker(client, at.channel, at.timestamp);
  assert.deepEqual(calls.slice(1), ["remove zzz", "add hourglass"]);
  setSlackThreadDone(at.channel, at.timestamp, "USTATUS", true);
  await syncThreadDoneMarker(client, at.channel, at.timestamp);
  assert.deepEqual(calls.slice(3), ["add tada", "remove hourglass"]);
  assert.equal(getSlackThread(at.channel, at.timestamp).done_marker_name, "tada");
  choose({ waiting: "hourglass", done: "trophy" });
  setSlackThreadDone(at.channel, at.timestamp, "USTATUS", false);
  await syncThreadDoneMarker(client, at.channel, at.timestamp);
  assert.deepEqual(calls.slice(5), ["remove tada", "add hourglass"], "Reopen removes the mark that was put on, not the one chosen since");
  // A thread still Done when the emoji changes gets the new mark in place of the old at its next write.
  setSlackThreadDone(at.channel, at.timestamp, "USTATUS", true);
  await syncThreadDoneMarker(client, at.channel, at.timestamp);
  choose({ done: "medal" });
  await syncThreadDoneMarker(client, at.channel, at.timestamp);
  // (The earlier mark is asked off once more: whether it is still there is Slack's to say.)
  assert.deepEqual(calls.slice(7), ["remove tada", "add trophy", "remove hourglass", "remove trophy", "add medal"]);
  choose({});
});

test("a thread marked before the setting existed loses the built-in emoji, and an unknown Done emoji falls back", async () => {
  const { client, calls } = fakeSlack(["gone_emoji"]);
  const at = personThread("CSTATUS5", "405.000100");
  setSlackThreadDone(at.channel, at.timestamp, "USTATUS", true);
  await syncThreadDoneMarker(client, at.channel, at.timestamp);
  assert.deepEqual(calls, ["add white_check_mark"]);
  getDb().prepare("UPDATE slack_threads SET done_marker_name='' WHERE channel_id=?").run(at.channel);
  choose({ done: "gone_emoji" });
  setSlackThreadDone(at.channel, at.timestamp, "USTATUS", false);
  await syncThreadDoneMarker(client, at.channel, at.timestamp);
  assert.deepEqual(calls.slice(1), ["remove white_check_mark", "add large_orange_circle"]);
  setSlackThreadDone(at.channel, at.timestamp, "USTATUS", true);
  await syncThreadDoneMarker(client, at.channel, at.timestamp);
  assert.deepEqual(calls.slice(3), ["remove white_check_mark", "add gone_emoji", "add white_check_mark", "remove large_orange_circle"]);
  assert.equal(getSlackThread(at.channel, at.timestamp).done_marker_name, "white_check_mark");
  choose({});
});
