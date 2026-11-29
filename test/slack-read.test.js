import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { saveSettings } = await import("../src/config/settings.js");
const { threadReplies } = await import("../src/slack/read.js");

test("thread replies count the parent within the requested limit before resolving names", async (t) => {
  saveSettings({ slackBotToken: "slack-read-fixture" });
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const messages = Array.from({ length: 201 }, (_, index) => ({ ts: `1000.${String(index).padStart(6, "0")}`,
    user: `U_READ_${index}`, text: index ? `Reply ${index}` : "Parent", thread_ts: "1000.000000" }));
  let resolvedUsers = [];
  let requests = [];
  globalThis.fetch = async (url, options) => {
    const params = new URLSearchParams(options.body);
    if (String(url).endsWith("/conversations.replies")) {
      requests.push(Object.fromEntries(params));
      // Slack returns the parent in addition to the requested number of replies.
      return Response.json({ ok: true, messages: messages.slice(0, Number(params.get("limit")) + 1) });
    }
    assert.ok(String(url).endsWith("/users.info"));
    resolvedUsers.push(params.get("user"));
    return Response.json({ ok: true, user: { profile: { display_name: params.get("user") } } });
  };
  for (const [limit, expected] of [[2, 2], [1, 1], [3, 3], [undefined, 50], [1000, 200]]) {
    await t.test(`limit ${limit ?? "default"} includes the parent`, async () => {
      resolvedUsers = [];
      requests = [];
      const actual = await threadReplies("C_READ_FIXTURE", "1000.000000", limit);
      assert.equal(actual.length, expected);
      assert.deepEqual(actual.map((message) => message.ts), messages.slice(0, expected).map((message) => message.ts));
      assert.equal(actual[0].text, "Parent");
      assert.deepEqual(requests, [{ channel: "C_READ_FIXTURE", ts: "1000.000000", limit: String(expected) }]);
      assert.ok(resolvedUsers.every((user) => messages.slice(0, expected).some((message) => message.user === user)),
        "discarded messages do not trigger profile reads");
    });
  }
});
