// Remembered native-tool approvals must not undo a run's narrower mode.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { requestApproval, lookupApproval, applyApprovalDecision } = await import("../src/gateway/approvals.ts");
const { setApprovalClient } = await import("../src/slack/approvals.js");
const { approvalPostureFor } = await import("../src/gateway/approval-posture.ts");
const { applyRunOverrides } = await import("../src/gateway/run.js");
const { buildSettings } = await import("../src/gateway/folders.js");

const AUTHOR = "U_REMEMBERED_ADMIN";
await setUser(AUTHOR, { name: "Approval tester", approved: true, isAdmin: true });
let sequence = 0;
async function fixture(meta) {
  const slug = `remembered-posture-${++sequence}`;
  const channelId = `C_REMEMBERED_${sequence}`;
  await upsertChannelEntry(channelId, { name: slug, type: "channel", isDM: false });
  await saveChannelMeta(slug, { ...(await getChannelMeta(slug)), access: "approved", ...meta });
  return { slug, channelId, authorId: AUTHOR, threadKey: `1900.${String(sequence).padStart(6, "0")}` };
}

// The request a card's first button names (the card model's value carries it as `r`).
const cardId = (posted) => {
  const value = posted[0]?.blocks.find((block) => block.type === "actions")?.elements[0]?.value;
  return value ? JSON.parse(value).r : undefined;
};

async function prompt(request) {
  const posted = [];
  const client = { chat: {
    postMessage: async (payload) => { posted.push(payload); return { ts: "1901.000100" }; },
    postEphemeral: async () => {}, update: async () => {},
  } };
  setApprovalClient(client);
  let settled = null;
  const pending = requestApproval(null, { toolName: "Write", toolInput: { file_path: "example.txt", content: "example" }, ...request })
    .then((decision) => { settled = decision; return decision; });
  for (let i = 0; i < 50; i++) {
    const id = cardId(posted);
    if (settled || (id && lookupApproval(id).entry)) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  const id = cardId(posted);
  return { settled, posted, async decide(decision = "deny", scope = "once") {
    if (id) await applyApprovalDecision({ id, entry: lookupApproval(id).entry, decision, scope, actorId: AUTHOR, client });
    return pending;
  } };
}

const WORKER = { allowBash: true, autoMode: false, adminMode: false };
const AUTO = { ...WORKER, autoMode: true };

test("read-mode Claude lockdown asks for write tools instead of denying them", async () => {
  const meta = applyRunOverrides(AUTO, { mode: "read" });
  const settings = await buildSettings(meta);
  assert.ok(settings.permissions.ask.includes("Bash"));
  assert.ok(!settings.permissions.allow.includes("Write"));
  assert.ok(!settings.permissions.deny.includes("Write"));
  assert.ok(!settings.permissions.deny.includes("Bash"));
});

for (const [label, channelMeta] of [["Worker", WORKER], ["Auto", AUTO]]) {
  for (const scope of ["forever", "thread"]) {
    test(`read on ${label}: a ${scope} Write approval needs a fresh decision`, async () => {
      const f = await fixture({ ...channelMeta, approvedTools: scope === "forever" ? ["Write"] : [] });
      if (scope === "thread") {
        await saveChannelMeta(f.slug, { ...(await getChannelMeta(f.slug)), ...WORKER });
        const seed = await prompt({ ...f, runPosture: approvalPostureFor(WORKER) });
        assert.equal(seed.posted.length, 1);
        assert.equal((await seed.decide("approve", "thread")).allow, true);
        await saveChannelMeta(f.slug, { ...(await getChannelMeta(f.slug)), ...channelMeta });
      }
      const narrowed = await prompt({ ...f, runPosture: approvalPostureFor(applyRunOverrides(channelMeta, { mode: "read" })) });
      try {
        assert.equal(narrowed.settled, null, "stored approval must not answer the narrowed run");
        assert.equal(narrowed.posted.length, 1, "a new card must ask about this request");
      } finally { await narrowed.decide(); }
      const ordinary = await prompt({ ...f, runPosture: approvalPostureFor(channelMeta) });
      try {
        assert.equal(ordinary.settled?.allow, true);
        assert.equal(ordinary.posted.length, 0);
      } finally { await ordinary.decide(); }
      const legacy = await prompt(f);
      try { assert.equal(legacy.settled?.allow, true, "older tokens keep the stored behavior"); }
      finally { await legacy.decide(); }
    });
  }
}

test("Worker narrowed from Auto cannot reuse a forever approval", async () => {
  const f = await fixture({ ...AUTO, approvedTools: ["Write"] });
  const result = await prompt({ ...f, runPosture: approvalPostureFor(applyRunOverrides(AUTO, { mode: "worker" })) });
  try { assert.equal(result.posted.length, 1); assert.equal(result.settled, null); }
  finally { await result.decide(); }
});

test("an ordinary Read channel still reuses its own remembered approval", async () => {
  const meta = { allowBash: false, autoMode: false, adminMode: false, approvedTools: ["Write"] };
  const f = await fixture(meta);
  const result = await prompt({ ...f, runPosture: approvalPostureFor(meta) });
  try { assert.equal(result.settled?.allow, true); assert.equal(result.posted.length, 0); }
  finally { await result.decide(); }
});
