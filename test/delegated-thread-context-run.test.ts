// The case live QA found, through the real run core: an organization admin asks in a channel
// thread and the agent answers (the thread's session is in the admin lane); then an approved
// member sends a request into that thread from their direct message. The member's delegated turn
// runs in the project lane, where a Claude Code license without channel-shared history cannot
// resume the admin's session, so the run core
// starts a fresh one and replays the thread into it from the caller's `getFallbackContext`. The
// conversation service must hand it one, or the turn answers "this thread has no earlier messages".
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
process.env.PATH = `${fileURLToPath(new URL("./fixtures", import.meta.url))}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";

const load = (name: string) => import(name);
const { setUser, upsertChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { saveSettings } = await load("../src/config/settings.js");
const { runMessage, setRuntimeResolver } = await load("../src/gateway/run.js");
const { getSessionRuntime } = await load("../src/gateway/sessions.js");
const { resolveRuntime } = await load("../src/runtimes/resolve.js");
const { createRunQueue } = await load("../src/slack/util.js");
const { createFakeRuntimeBackend } = await load("./runtime-fake.js");
const { createConversationService } = await import("../src/gateway/conversations.ts");
const { DM_REQUEST_ORIGIN } = await import("../src/gateway/delegated-turn.ts");

const WORDS = Object.freeze({ icon: "💬", via: "via direct message", request: "request", task: "request from a direct message", queued: "request", who: "requester", intermediary: "request" });

test("claude: a member's delegated request into an admin-lane thread gets the thread's earlier messages in its fresh session, once", async () => {
  saveSettings({ engine: "claude", codexEnabled: true, memoryReviewEvery: 0, engineFallback: false,
    composioMode: "personal", containerClaudeOauthToken: "test-delegated-context-token" });
  await setUser("U_DC_MEMBER", { name: "Member", approved: true, isAdmin: false });
  await setUser("U_DC_ADMIN", { name: "Admin", approved: true, isAdmin: true });
  const channelId = "C_DELEGATED_CONTEXT";
  const entry = await upsertChannelEntry(channelId, { name: "delegated-context", type: "channel" });
  await saveChannelMeta(entry.slug, { platform: "slack", channelId, engine: "claude", template: "custom", allowedMcps: [], allowNetwork: true });
  const fake = createFakeRuntimeBackend();
  const scopes: string[] = [];
  setRuntimeResolver((slug: string, runMeta: any, options: any) => {
    const target = resolveRuntime(slug, runMeta, options);
    scopes.push(target.runtimeScope);
    mkdirSync(target.workDir, { recursive: true });
    // As for an added Claude Code sign-in license (src/engines/license-adapters.js declares no
    // channel-shared history), the lane QA ran on: each lane keeps its own native sessions.
    return { ...target, container: { ...target.container, sharedHistory: false }, runtime: fake };
  });
  const THREAD = "1797107044.422629";
  try {
    // The admin's own turn in the thread: its session is the admin lane's.
    await runMessage({ channelId, authorId: "U_DC_ADMIN", text: "Which shell does this channel use?", threadKey: THREAD, origin: "slack_foreground", preferCold: true });
    assert.equal((await getSessionRuntime(entry.slug, THREAD)).scope, "admin");

    let requests = 0;
    const thread = () => [
      { ts: THREAD, id: THREAD, at: 1797107044_423, from: "U_DC_ADMIN", text: "Which shell does this channel use?" },
      { ts: "1797107060.000200", id: "1797107060.000200", at: 1797107060_000, from: "agent", text: "It runs bash 5.2 in the container." },
      ...Array.from({ length: requests }, (_, i) => ({ ts: `17971073${i}0.000100`, id: `17971073${i}0.000100`, at: 1797107300_000 + i * 10_000, from: "U_DC_MEMBER", text: `Summarize this thread ${i}` })),
    ];
    const service = createConversationService({
      // The live service lets the warm pool choose; the stub engine is read from its argv here.
      runner: (args: any) => runMessage({ ...args, preferCold: true }),
      queue: createRunQueue(), record: async () => {},
      post: async () => ({ messageId: `17971073${requests++}0.000100` }),
      progress: () => null, directory: async () => null, deliver: async () => {}, recordRequest: async () => true,
      access: async () => ({ user: { approved: true, isAdmin: false }, allows: () => true }),
      readThread: async () => thread(),
    });
    const member = { client: {}, userId: "U_DC_MEMBER", name: "Member", workspaceId: "T1", botUserId: "U_BOT" };
    const ask = async (n: number) => {
      const request = { runId: `dm:dc-${n}`, origin: DM_REQUEST_ORIGIN, channelId, slug: entry.slug, isDM: false, threadKey: THREAD,
        shown: `Summarize this thread ${n}`, text: `Summarize this thread ${n}`, taskKind: "dm-request", answerAccess: "delegated" as const, words: WORDS };
      const reservation = service.reserve(member, request);
      assert.ok(reservation.accepted);
      const outcome: any = await service.run(member, request, reservation);
      await service.release(reservation, request.runId);
      assert.equal(outcome.failure, "", `request ${n} ran`);
      return fake.calls.spawn.at(-1).args.join("\n");
    };

    const first = await ask(0);
    assert.equal(scopes.at(-1), "project", "the member's turn runs in the project lane");
    assert.equal((await getSessionRuntime(entry.slug, THREAD)).scope, "project", "a fresh session replaced the admin lane's");
    assert.match(first, /\[Thread context — the earlier messages of this EXISTING Slack thread/, "the fresh session is handed the thread");
    assert.match(first, /Admin: Which shell does this channel use\?/);
    assert.match(first, /Agent: It runs bash 5\.2 in the container\./);
    assert.equal(first.match(/Summarize this thread 0/g)?.length, 1, "the request is not replayed as an earlier message");

    // The member's next request resumes the project lane's session: the thread is not sent again.
    const second = await ask(1);
    assert.match(second, /(^|\n)-r\n/, "the second request resumes");
    assert.doesNotMatch(second, /Thread context/);
    assert.doesNotMatch(second, /Which shell does this channel use/);
  } finally {
    setRuntimeResolver(null);
  }
});
