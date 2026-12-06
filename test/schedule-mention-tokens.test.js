// QA PL-04: a model-authored schedule prompt carrying a raw provider mention token must not be
// replayed and delivered as escaped literal text; it is saved and run in the sanctioned "@Name"
// form, which only the outbound resolver turns back into a real ping.
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { nameAutomationMentions, nameConversationMentions, nativeMentionTokens } = await import("../src/platforms/automation-mentions.ts");
const { buildDirectory, normalizeName } = await import("../src/slack/directory.js");
const { buildNameDirectory } = await import("../src/platforms/format/mentions.js");
const { formatOutboundFor } = await import("../src/platforms/registry.js");
const { registerTransport, resetTransports } = await import("../src/platforms/live.js");
const { register } = await import("../src/mcp/tools/schedules.js");
const schedules = await import("../src/config/schedules.js");
const scheduler = await import("../src/gateway/scheduler.js");

const slackDir = buildDirectory([
  { id: "U0CONTACT", name: "contact", real_name: "Contact Member", profile: { display_name: "Contact" } },
  { id: "U0OTHER", name: "other", real_name: "Other Member" },
]);
const gchatDir = buildNameDirectory([{ id: "111", names: ["Ana Pop"] }], normalizeName);
const teamsDir = buildNameDirectory([{ id: "29:ana", names: ["Ana Pop"] }], normalizeName);
const slackOut = (text) => formatOutboundFor("slack", text, { directory: slackDir }).text;
afterEach(() => resetTransports());

function liveSlack(directory = slackDir) {
  registerTransport("slack", { getConnector: () => ({ platform: "slack", directory: async () => directory }) });
}

test("Slack raw member tokens become the sanctioned name that the outbound resolver pings", async () => {
  const named = await nameAutomationMentions('Post exactly: "<@U0CONTACT> the PL-04 check is done".', "inline-id", async () => slackDir);
  assert.equal(named, 'Post exactly: "@contact the PL-04 check is done".');
  assert.equal(slackOut("@contact the PL-04 check is done"), "<@U0CONTACT> the PL-04 check is done");
  // The old saved form is what was delivered as escaped text.
  assert.equal(slackOut("<@U0CONTACT> the PL-04 check is done"), "&lt;@U0CONTACT&gt; the PL-04 check is done");
});

test("unknown members, broadcasts, code and missing rosters never become fabricated pings", async () => {
  assert.equal(await nameAutomationMentions("ping <@U0GHOST> now", "inline-id", async () => slackDir), "ping (user U0GHOST) now");
  assert.equal(await nameAutomationMentions("<!channel> stays", "inline-id", async () => slackDir), "<!channel> stays");
  assert.equal(slackOut(await nameAutomationMentions("<!channel> stays", "inline-id", async () => slackDir)), "&lt;!channel&gt; stays");
  assert.equal(await nameAutomationMentions("write `<@U0CONTACT>` then <@U0CONTACT>\n", "inline-id", async () => slackDir),
    "write `<@U0CONTACT>` then @contact\n");
  assert.equal(await nameAutomationMentions("hi <@U0CONTACT>", "inline-id", async () => { throw new Error("down"); }), "hi (user U0CONTACT)");
  assert.equal(await nameAutomationMentions("plain text", "inline-id", async () => assert.fail("no roster needed")), "plain text");
  assert.deepEqual(nativeMentionTokens("<@U0CONTACT|contact>", "inline-id"), [{ token: "<@U0CONTACT|contact>", id: "U0CONTACT", name: "contact" }]);
});

test("Google Chat and Teams native tokens use the same sanctioned boundary", async () => {
  assert.equal(await nameAutomationMentions("<users/111> done", "gchat", async () => gchatDir), "@ana pop done");
  assert.equal(await nameAutomationMentions("<users/999> done", "gchat", async () => gchatDir), "(user 999) done");
  assert.equal(await nameAutomationMentions("<at>Ana Pop</at> done", "teams", async () => teamsDir), "@Ana Pop done");
  assert.equal(await nameAutomationMentions("<at>Bob</at> done", "teams", async () => teamsDir), "Bob done");
  assert.equal(await nameConversationMentions("<users/111> hi", "gchat:spaces/AAA", { connector: { directory: async () => gchatDir } }), "@ana pop hi");
});

function tools(channelId = "C_PL04") {
  const registry = new Map();
  register({ registerTool: (name, spec, handler) => registry.set(name, { spec, handler }) },
    { channelId, slug: "pl04", createdBy: "U_APPS", threadKey: "1796003941.531349", requireAdmin: async () => false, text: (t) => t });
  return async (name, args = {}) => {
    const { spec, handler } = registry.get(name);
    return handler(z.object(spec.inputSchema).parse(args));
  };
}

test("create_schedule and update_schedule save the name, not the raw token", async () => {
  liveSlack();
  const call = tools();
  const reply = await call("schedules", { action: "create", prompt: 'Post exactly this message into this thread: "<@U0CONTACT> the PL-04 check is done". Nothing else.',
    description: "PL-04 <@U0CONTACT>", in_minutes: 2, kind: "task", delivery: "thread" });
  const id = /id ([0-9a-f]+)/.exec(reply)[1];
  const saved = schedules.listForChannel("C_PL04").find((s) => s.id === id);
  assert.equal(saved.prompt, 'Post exactly this message into this thread: "@contact the PL-04 check is done". Nothing else.');
  assert.equal(saved.description, "PL-04 @contact");
  await call("schedules", { action: "update", id, expected_prompt: saved.prompt, prompt: "Tell <@U0OTHER> it is done." });
  assert.equal(schedules.listForChannel("C_PL04").find((s) => s.id === id).prompt, "Tell @other member it is done.");
});

test("a previously saved raw-token schedule runs with the name and delivers a real mention", async () => {
  liveSlack();
  scheduler.resetSchedulerState();
  const posts = [];
  const client = { chat: { postMessage: async (p) => { posts.push(p); return { ok: true, ts: `1796004000.00000${posts.length}` }; } } };
  const timer = scheduler.startScheduler({ immediate: false, slack: { snapshot: () => ({ connected: true }), getClient: () => client } });
  try {
    const sched = schedules.addSchedule({ channelId: "C_PL04", slug: "pl04", createdBy: "U_APPS", runAt: new Date().toISOString(), once: true,
      prompt: 'Post exactly this message into this thread: "<@U0CONTACT> the PL-04 check is done".', description: "PL-04", notify: "none",
      kind: "task", delivery: "thread", deliveryThread: "1796003941.531349" });
    let seen = "";
    let delivered = "";
    await scheduler.runSchedule(sched, {
      runner: async ({ text }) => { seen = text; return { engine: "claude", content: "@contact the PL-04 check is done" }; },
      deliver: async (_client, { result }) => { delivered = slackOut(result.content); },
    });
    assert.match(seen, /"@contact the PL-04 check is done"/);
    assert.doesNotMatch(seen, /<@U0CONTACT>/);
    assert.match(delivered, /^<@U0CONTACT> the PL-04 check is done/);
  } finally { clearInterval(timer); }
});
