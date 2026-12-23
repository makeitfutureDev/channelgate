// How one Slack message picks the runtime of its thread, through the real message pipeline: a
// `:shortcut [:effort]` prefix, an explicit `claude` / `codex` directive, a harness-switch card's
// choice, `/clean` on and off, and a busy thread's dedupe of a redelivered message. Each row
// records what the gateway answers, the pins the thread keeps afterwards (harness, model, effort,
// clean), which harness the message runs on and with what prompt, and whether the earlier thread
// is replayed to it (the trigger a harness switch fires). Recorded against the pipeline before the
// runtime selection moved out of it (src/slack/turn/runtime-selection.ts), so it pins the refusal
// texts, the pins written, the replay trigger and the dedupe, and the order the steps run in.
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";

const scratch = ensureTestEnv();
process.env.SESSION_KEEPALIVE = "0";
process.env.PROGRESS_VIEW = "shimmer";
process.env.CG_WORKSPACE_DIR = path.join(String(scratch), "workspaces");
const { useFakeRuntime } = await import("./runtime-fake.js");
const runtime = await useFakeRuntime();
process.env.PATH = `${fileURLToPath(new URL("./fixtures", import.meta.url))}${path.delimiter}${process.env.PATH || ""}`;

const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { getThreadEngine, getThreadModel, getThreadEffort, getThreadClean, setThreadEngine, setThreadClean, setThreadModel } = await import("../src/gateway/thread-engine.js");
const { saveSession } = await import("../src/gateway/sessions.js");
const { processMessageEvent, runQueue } = await import("../src/slack/message-pipeline.js");
const { busyThreadChoices } = await import("../src/slack/busy-thread-choice.js");
const { shutdownPool } = await import("../src/engines/session-pool.js");

saveSettings({
  engine: "claude", engineEnabled: { claude: true, codex: true }, memoryReviewEvery: 0, composioMode: "personal",
  modelShortcuts: {
    sol: { engine: "codex", model: "gpt-6.1-terra" },
    opus: { engine: "claude", model: "claude-opus-5-5" },
    // A shortcut whose model is not its harness's: refused before anything is pinned.
    broken: { engine: "codex", model: "claude-opus-5-5" },
  },
});
const BOT = "BRTSEL";
const USER = "U_RTSEL";
// `/clean` is an organization admin's (gateway/commands.ts): the rows that switch it are sent by one.
const ADMIN = "U_RTSEL_ADMIN";
await setUser(USER, { name: "Runtime Selector", approved: true });
await setUser(ADMIN, { name: "Runtime Admin", approved: true, isAdmin: true });
test.after(() => shutdownPool());

type Message = { channel?: string; thread_ts?: string; text?: string; blocks?: unknown[] };
type Spawn = { cmd: string; args: string[] };
type Pins = { engine: string; model: string; effort: string; clean: boolean };
type Ctx = { slug: string; channel: string; root: string; ts: string; runKey: string };
type Row = {
  name: string;
  text: string;
  /** Options the card handlers pass when a click re-enters the pipeline. */
  options?: { engineChoice?: string; engineChoiceSwitch?: boolean; busyChoice?: string };
  /** The conversation's approved harnesses (meta.approvedEngines). */
  approved?: string[];
  /** The message is a reply in a thread that already has a session minted by this harness. */
  session?: string;
  setup?: (ctx: Ctx) => Promise<void | (() => Promise<void> | void)>;
  /** "engine": the message ran; "thread": answered in the thread and nothing ran; "none": silent. */
  lane: "engine" | "thread" | "none";
  /** The answer (exact text) for "thread"; the end of the prompt for "engine". */
  expect?: string | RegExp;
  /** The harness the message ran on. */
  ran?: "claude" | "codex";
  /** The earlier thread was replayed into the prompt. */
  replay?: boolean;
  pins: Partial<Pins>;
  /** Sent by an organization admin instead of the approved member. */
  admin?: boolean;
};

const EARLIER = "earlier-thread-sentinel";
let seq = 0;
async function send(row: Row) {
  const author = row.admin ? ADMIN : USER;
  const channel = `D_RTSEL_${++seq}`;
  const entry = await upsertChannelEntry(channel, { name: `rtsel-${seq}`, type: "im", isDM: true });
  await saveChannelMeta(entry.slug, {
    channelId: channel, name: entry.name, type: "im", isDM: true, template: "custom", engine: "claude",
    ...(row.approved ? { approvedEngines: row.approved } : {}),
  });
  const root = `${7000 + seq}.000100`;
  const ts = row.session ? `${7000 + seq}.000200` : root;
  const ctx: Ctx = { slug: entry.slug, channel, root, ts, runKey: `${entry.slug}::${root}` };
  // The runtime stamp a channel container's project lane writes, so the session resumes.
  if (row.session) await saveSession(entry.slug, root, `rtsel-session-${seq}`, row.session, undefined, JSON.stringify({ backend: "container", scope: "project", history: "channel-v1" }));
  const teardown = await row.setup?.(ctx);
  const posts: Message[] = [];
  const ok = async () => ({ ok: true });
  const client = {
    chat: {
      postMessage: async (message: Message) => { posts.push(message); return { ok: true, ts: `bot.${posts.length}` }; },
      postEphemeral: ok, update: ok, delete: ok,
    },
    apiCall: ok,
    users: { info: async ({ user }: { user: string }) => ({ user: { id: user, real_name: "Runtime Selector" } }), list: async () => ({ members: [] }) },
    conversations: {
      info: async () => ({ channel: { id: channel, is_im: true } }),
      history: async () => ({ messages: [] }),
      replies: async () => ({ messages: [{ ts: root, user: author, text: EARLIER }, { ts, user: author, text: `<@${BOT}> ${row.text}` }], response_metadata: {} }),
    },
    chatStream: () => ({ ts: "stream.1", append: ok, stop: ok }),
  };
  const before = runtime.calls.spawn.length;
  try {
    await processMessageEvent({
      type: "message", channel, channel_type: "im", user: author, text: `<@${BOT}> ${row.text}`, ts,
      ...(row.session ? { thread_ts: root } : {}),
    }, client, { botUserId: BOT, ...(row.options || {}) });
  } finally {
    await teardown?.();
  }
  const spawns = (runtime.calls.spawn.slice(before) as Spawn[]).filter((call) => /(claude|codex)$/.test(call.cmd));
  const pins: Pins = {
    engine: await getThreadEngine(entry.slug, root), model: await getThreadModel(entry.slug, root),
    effort: await getThreadEffort(entry.slug, root), clean: Boolean(await getThreadClean(entry.slug, root)),
  };
  return { posts, spawns, pins };
}

const runsOn = (spawn: Spawn) => (spawn.cmd.endsWith("codex") ? "codex" : "claude");
const promptOf = (spawn: Spawn) => spawn.args.find((arg) => arg.includes("sentinel-task")) || "";
const NO_PINS: Pins = { engine: "", model: "", effort: "", clean: false };
const NOT_ADMIN = "Only admins can use `/clean`.";
const REFUSED_CODEX = "Codex is not approved for this conversation. Approved here: Claude Code (any license). Pick one of those, or ask an Enterprise administrator to change Approved harnesses in the channel settings.";

const TABLE: Row[] = [
  // ── Model shortcuts: `:name [:effort] [task]` ──
  { name: "a model shortcut alone pins harness and model and answers", text: ":sol", lane: "thread",
    expect: "✅ This thread now uses *Codex* · `gpt-6.1-terra`.", pins: { engine: "codex", model: "gpt-6.1-terra" } },
  { name: "a model shortcut with an effort alone pins all three", text: ":sol :high", lane: "thread",
    expect: "✅ This thread now uses *Codex* · `gpt-6.1-terra` · `high`.", pins: { engine: "codex", model: "gpt-6.1-terra", effort: "high" } },
  { name: "a model shortcut with a task runs it there without the prefix", text: ":sol sentinel-task one", lane: "engine",
    ran: "codex", expect: /sentinel-task one$/, pins: { engine: "codex", model: "gpt-6.1-terra" } },
  { name: "an unknown shortcut changes nothing", text: ":nope sentinel-task", lane: "thread",
    expect: "Unknown model shortcut `:nope`. Ask an admin to add it in Settings → Model shortcuts.", pins: {} },
  { name: "a shortcut with a model outside its harness changes nothing", text: ":broken sentinel-task", lane: "thread",
    expect: "Model shortcut `:broken` needs an enabled engine and valid model. Update it in Settings.", pins: {} },
  { name: "an invalid effort after a shortcut changes nothing", text: ":sol :bogus sentinel-task", lane: "thread",
    expect: /^Invalid effort `:bogus` for `gpt-6\.1-terra`\. Choose `:/, pins: {} },
  { name: "an effort shortcut alone pins the effort only", text: ":high", lane: "thread",
    expect: /^✅ This thread now uses effort `high`/, pins: { effort: "high" } },
  { name: "an effort shortcut with a task runs it at that effort", text: ":low sentinel-task two", lane: "engine",
    ran: "claude", expect: /sentinel-task two$/, pins: { effort: "low" } },
  { name: "two efforts are refused", text: ":high :low", lane: "thread",
    expect: "`:high` is an effort. Put a model shortcut first (`:opus :high`) or use one effort alone.", pins: {} },
  { name: "a shortcut outside the approved harnesses is answered and pins nothing", text: ":sol sentinel-task", approved: ["harness:claude"],
    lane: "thread", expect: REFUSED_CODEX, pins: {} },
  { name: "a shortcut then /clean: both apply", text: ":sol /clean sentinel-task three", lane: "engine", admin: true,
    ran: "codex", expect: /sentinel-task three$/, pins: { engine: "codex", model: "gpt-6.1-terra", clean: true } },
  // ── The explicit claude / codex directive ──
  { name: "a bare directive pins the harness and asks for the task", text: "codex", lane: "thread",
    expect: "✅ This thread now uses *Codex*. What would you like me to do?", pins: { engine: "codex" } },
  { name: "a directive with a task runs it there", text: "codex: sentinel-task four", lane: "engine",
    ran: "codex", expect: /sentinel-task four$/, pins: { engine: "codex" } },
  { name: "a directive outside the approved harnesses is answered and pins nothing", text: "codex: sentinel-task", approved: ["harness:claude"],
    lane: "thread", expect: REFUSED_CODEX, pins: {} },
  { name: "a directive then /clean: both apply", text: "codex /clean sentinel-task five", lane: "engine", admin: true,
    ran: "codex", expect: /sentinel-task five$/, pins: { engine: "codex", clean: true } },
  // ── A harness-switch card's choice ──
  { name: "Switch on the card pins the chosen harness", text: "sentinel-task six", options: { engineChoice: "codex", engineChoiceSwitch: true },
    lane: "engine", ran: "codex", expect: /sentinel-task six$/, pins: { engine: "codex" } },
  { name: "Switch on the card wins over a directive in the text", text: "claude: sentinel-task seven", options: { engineChoice: "codex", engineChoiceSwitch: true },
    lane: "engine", ran: "codex", expect: /sentinel-task seven$/, pins: { engine: "codex" } },
  { name: "Switch on the card keeps a shortcut's earlier pin and drops its prefix", text: ":opus sentinel-task eight", options: { engineChoice: "codex", engineChoiceSwitch: true },
    setup: async ({ slug, root }) => { await setThreadModel(slug, root, "gpt-6.1-terra"); },
    lane: "engine", ran: "codex", expect: /\n\nsentinel-task eight$/, pins: { engine: "codex", model: "gpt-6.1-terra" } },
  { name: "Try again on the card pins nothing", text: "sentinel-task nine", options: { engineChoice: "codex" },
    lane: "engine", ran: "claude", expect: /sentinel-task nine$/, pins: {} },
  { name: "Switch to a harness outside the approved list is answered and pins nothing", text: "sentinel-task", approved: ["harness:claude"],
    options: { engineChoice: "codex", engineChoiceSwitch: true }, lane: "thread", expect: REFUSED_CODEX, pins: {} },
  // ── /clean on and off ──
  { name: "/clean alone turns the thread clean and answers", text: "/clean", lane: "thread", admin: true,
    expect: "🧼 This thread is now *clean* — a fresh session with no MCP servers, skills, or gateway context; just the base model + your message. Send the message (or `/clean off` to revert).", pins: { clean: true } },
  { name: "/clean with a task runs it clean", text: "/clean sentinel-task ten", lane: "engine", admin: true,
    ran: "claude", expect: /\n\nsentinel-task ten$/, pins: { clean: true } },
  { name: "/clean off reverts", text: "/clean off", admin: true, setup: async ({ slug, root }) => { await setThreadClean(slug, root, true); }, lane: "thread",
    expect: "✅ Clean mode is *off* for this thread — the next message starts a fresh session with the channel's normal tools again.", pins: { clean: false } },
  // /clean takes the separator after it with it, so the shortcut arrives as a plain word.
  { name: "/clean before a shortcut leaves the shortcut as text", text: "/clean :sol sentinel-task eleven", lane: "engine", admin: true,
    ran: "claude", expect: /\n\nsol sentinel-task eleven$/, pins: { clean: true } },
  // ── /clean is an organization admin's: a member is refused once, nothing runs and the flag stays ──
  { name: "a member's /clean is refused and changes nothing", text: "/clean", lane: "thread", expect: NOT_ADMIN, pins: {} },
  { name: "a member's /clean with a task is refused and the task does not run", text: "/clean sentinel-task", lane: "thread", expect: NOT_ADMIN, pins: {} },
  { name: "a member's /clean off in a clean thread is refused and the thread stays clean", text: "/clean off",
    setup: async ({ slug, root }) => { await setThreadClean(slug, root, true); }, lane: "thread", expect: NOT_ADMIN, pins: { clean: true } },
  // The directive before it is the member's own to give (it pins as it always did); the /clean is not.
  { name: "a member's directive then /clean: the directive applies, /clean is refused and nothing runs", text: "codex /clean sentinel-task",
    lane: "thread", expect: NOT_ADMIN, pins: { engine: "codex" } },
  // Sticky by design: a thread an admin made clean runs clean for everyone's later messages.
  { name: "a member's message in a thread an admin made clean runs clean, without the replay", text: "sentinel-task twenty-one", session: "claude",
    setup: async ({ slug, root }) => { await setThreadEngine(slug, root, "codex"); await setThreadClean(slug, root, true); },
    lane: "engine", ran: "codex", replay: false, expect: /sentinel-task twenty-one$/, pins: { engine: "codex", clean: true } },
  // ── Replaying the earlier thread to a harness that did not mint its session ──
  { name: "a reply on the session's own harness resumes without a replay", text: "sentinel-task twelve", session: "claude",
    lane: "engine", ran: "claude", replay: false, expect: /sentinel-task twelve$/, pins: {} },
  { name: "a thread pinned elsewhere out of band replays the thread", text: "sentinel-task thirteen", session: "claude",
    setup: async ({ slug, root }) => { await setThreadEngine(slug, root, "codex"); },
    lane: "engine", ran: "codex", replay: true, expect: /sentinel-task thirteen$/, pins: { engine: "codex" } },
  { name: "a directive that switches replays the thread", text: "codex: sentinel-task fourteen", session: "claude",
    lane: "engine", ran: "codex", replay: true, expect: /sentinel-task fourteen$/, pins: { engine: "codex" } },
  // A directive compares with the thread's pin, not the session: on an unpinned thread it is a switch.
  { name: "a directive on an unpinned thread replays even for the session's own harness", text: "claude: sentinel-task fifteen", session: "claude",
    lane: "engine", ran: "claude", replay: true, expect: /sentinel-task fifteen$/, pins: { engine: "claude" } },
  { name: "a directive for the thread's own pin does not replay", text: "claude: sentinel-task twenty", session: "claude",
    setup: async ({ slug, root }) => { await setThreadEngine(slug, root, "claude"); },
    lane: "engine", ran: "claude", replay: false, expect: /sentinel-task twenty$/, pins: { engine: "claude" } },
  { name: "a shortcut that switches replays the thread", text: ":sol sentinel-task sixteen", session: "claude",
    lane: "engine", ran: "codex", replay: true, expect: /sentinel-task sixteen$/, pins: { engine: "codex", model: "gpt-6.1-terra" } },
  { name: "a card Switch replays the thread", text: "sentinel-task seventeen", session: "claude", options: { engineChoice: "codex", engineChoiceSwitch: true },
    lane: "engine", ran: "codex", replay: true, expect: /sentinel-task seventeen$/, pins: { engine: "codex" } },
  { name: "a clean thread never replays", text: "/clean sentinel-task eighteen", session: "claude", admin: true,
    setup: async ({ slug, root }) => { await setThreadEngine(slug, root, "codex"); },
    lane: "engine", ran: "codex", replay: false, expect: /\n\nsentinel-task eighteen$/, pins: { engine: "codex", clean: true } },
  // ── A busy thread: a redelivered message never becomes a second turn ──
  { name: "a redelivery of the message already running is dropped before any pin", text: ":sol sentinel-task", lane: "none", pins: {},
    setup: async ({ runKey, ts }) => {
      const handle = { aborted: false, controller: new AbortController(), authorId: USER, runId: `${runKey}::${ts}` };
      await runQueue.acquire(runKey, handle);
      return () => runQueue.release(runKey, handle);
    } },
  { name: "a redelivery of a message whose busy-thread card is waiting is dropped", text: "codex: sentinel-task", lane: "none", pins: {},
    setup: async ({ channel, ts, runKey }) => {
      const id = busyThreadChoices.create({ event: { channel, ts, user: USER }, runKey });
      return () => { busyThreadChoices.discard(id); };
    } },
  { name: "the card's own re-entry for that message is not dropped", text: "sentinel-task nineteen", options: { busyChoice: "queue" },
    setup: async ({ channel, ts, runKey }) => {
      const id = busyThreadChoices.create({ event: { channel, ts, user: USER }, runKey });
      return () => { busyThreadChoices.discard(id); };
    },
    lane: "engine", ran: "claude", expect: /sentinel-task nineteen$/, pins: {} },
];

for (const row of TABLE) {
  test(`Slack runtime selection: ${row.name}`, async () => {
    const { posts, spawns, pins } = await send(row);
    if (process.env.RTSEL_PRINT) console.log(JSON.stringify({ row: row.name, posts: posts.map((p) => p.text), spawns: spawns.map((s) => [runsOn(s), promptOf(s)]), pins }));
    assert.deepEqual(pins, { ...NO_PINS, ...row.pins }, "the thread's pins afterwards");
    if (row.lane === "engine") {
      assert.equal(spawns.length, 1, JSON.stringify(posts.map((p) => p.text)));
      assert.equal(runsOn(spawns[0]), row.ran);
      const prompt = promptOf(spawns[0]);
      if (row.expect) assert.match(prompt, row.expect as RegExp);
      if (row.replay !== undefined) assert.equal(prompt.includes(EARLIER), row.replay, prompt);
      return;
    }
    assert.equal(spawns.length, 0, "nothing ran");
    if (row.lane === "none") {
      assert.equal(posts.length, 0, JSON.stringify(posts.map((p) => p.text)));
      return;
    }
    assert.equal(posts.length, 1, JSON.stringify(posts.map((p) => p.text)));
    if (typeof row.expect === "string") assert.equal(posts[0].text, row.expect);
    else assert.match(String(posts[0].text), row.expect as RegExp);
  });
}
