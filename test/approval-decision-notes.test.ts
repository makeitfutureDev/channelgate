// A durable approval card ends the turn that asked for it ("awaiting approval"), and the click is
// applied by the daemon later. The decision must still reach that thread's session: its next turn
// leads with one note naming what was decided (src/gateway/approval-decision-notes.ts), once, and
// a repeated call after a denial posts a NEW card instead of "already pending". Proven on the
// approval layer and at the run boundary with the prompt-echo stubs (the "answer" is the prompt
// the gateway built), for Claude Code and Codex.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures", "prompt-echo")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
const scratch = ensureTestEnv() as string;
const { useFakeRuntime } = await import("./runtime-fake.js");
await useFakeRuntime();
process.env.CG_WORKSPACE_DIR = path.join(scratch, "approval-note-workspaces");

const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage } = await import("../src/gateway/run.js");
const { effectiveWorkDir } = await import("../src/gateway/folders.js");
const { requestApproval, lookupApproval, applyApprovalDecision, setDurableApprovalExecutor } = await import("../src/gateway/approvals.ts");
const { setApprovalClient } = await import("../src/slack/approvals.js");
const { buildControlPlaneAction } = await import("../src/gateway/control-plane-approvals.js");
const { buildSecretHostAction } = await import("../src/gateway/secret-host-approvals.js");
const { getApprovalRequest } = await import("../src/gateway/approval-requests.js");
const { approvalDecisionNote, markApprovalDecisionNoteTold } = await import("../src/gateway/approval-decision-notes.ts");

const OWNER = "U_NOTE_OWNER";
const ADMIN = "U_NOTE_ADMIN";
await setUser(OWNER, { name: "Note Owner", approved: true, isAdmin: false });
await setUser(ADMIN, { name: "Note Admin", approved: true, isAdmin: true });

const DENIED = /was DENIED by <@U_NOTE_ADMIN> at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC; it was not carried out/;
const APPROVED = /was APPROVED by <@U_NOTE_ADMIN> at .*, and the gateway carried it out: Secret QA_TOKEN is now readable\./;
const NOTE = /\[Approval decisions — /;

function fakeClient() {
  const posted: any[] = [];
  return {
    posted,
    chat: {
      postMessage: async (payload: any) => { const ts = `181${posted.length + 1}.000100`; posted.push({ ...payload, ts }); return { ts }; },
      postEphemeral: async () => ({}),
      update: async () => ({}),
    },
  };
}
const client = fakeClient();
setApprovalClient(client);
// The daemon's executor, standing in for the saved tool call: applied, with the handler's words.
setDurableApprovalExecutor(async (record: any) => ({ ok: true, completed: true, label: record.action?.tool || "x", message: "Secret QA_TOKEN is now readable." }));

async function conversation(channelId: string, name: string, engine = "claude") {
  const entry = await upsertChannelEntry(channelId, { name, type: "channel" });
  const meta = { channelId, name, type: "channel", template: "custom", engine, cleanMode: false, allowNetwork: false, memory: false, access: "approved" };
  await saveChannelMeta(entry.slug, meta);
  await mkdir(effectiveWorkDir(entry.slug, meta), { recursive: true });
  return entry;
}

// The card `change_credential` (type secret, make a personal secret readable) posts: a durable
// control-plane action, saved exactly, owner-tier.
async function askReadable(channelId: string, slug: string, threadKey: string) {
  // The builder is JavaScript: its inferred parameter type knows only the keys that have a default.
  const build = buildControlPlaneAction as (ctx: Record<string, string>, call: { tool: string; args: Record<string, string>; tier: string }) => Record<string, unknown>;
  const durableAction = build({ channelId, slug, createdBy: OWNER, threadKey }, {
    tool: "change_credential", args: { type: "secret", scope: "personal", name: "QA_TOKEN", mode: "readable" }, tier: "owner",
  });
  return requestApproval(null, {
    channelId, slug, authorId: OWNER, threadKey, toolName: "change_credential", approvalType: "agent",
    toolInput: { details: "Make your personal secret `QA_TOKEN` READABLE — containers will receive its RAW value." },
    requiredTier: "owner", durableAction,
  }) as Promise<{ pending?: boolean; approvalId?: string }>;
}

async function decide(id: string, decision: "approve" | "deny", comment = "") {
  const { entry, durable } = lookupApproval(id);
  const result = await applyApprovalDecision({ id, entry, durable, decision, scope: "once", actorId: ADMIN, comment });
  assert.equal(result.ok, true, String(result.error || ""));
}

test("a denied card is reported once; a repeated call after the denial posts a new card", async () => {
  const entry = await conversation("C_NOTE_LAYER", "note-layer");
  const threadKey = "9400.001";
  const first = await askReadable("C_NOTE_LAYER", entry.slug, threadKey);
  assert.equal(first.pending, true);
  const again = await askReadable("C_NOTE_LAYER", entry.slug, threadKey);
  assert.equal(again.approvalId, first.approvalId, "while the card is open, the same call answers with the same card");
  assert.equal(approvalDecisionNote(entry.slug, threadKey).text, "", "an open card is not a decision");

  const before = client.posted.length;
  await decide(first.approvalId!, "deny");
  const note = approvalDecisionNote(entry.slug, threadKey);
  assert.match(note.text, DENIED);
  assert.match(note.text, /`change_credential` — Make your personal secret `QA_TOKEN` READABLE/);
  assert.equal(note.ids.length, 1);
  assert.equal(approvalDecisionNote(entry.slug, "9400.999").text, "", "another thread is never told");
  assert.equal(approvalDecisionNote("another-slug", threadKey).text, "", "another conversation is never told");
  markApprovalDecisionNoteTold(note);
  assert.equal(approvalDecisionNote(entry.slug, threadKey).text, "", "told once");
  assert.equal(getApprovalRequest(first.approvalId).sessionNote, "told");

  // The person asks again: the same call posts a NEW card, not "already pending".
  const repeat = await askReadable("C_NOTE_LAYER", entry.slug, threadKey);
  assert.equal(repeat.pending, true);
  assert.notEqual(repeat.approvalId, first.approvalId);
  assert.equal(client.posted.length, before + 1, "a fresh card is posted for the repeated request");
});

test("a comment is reported with its words; an approval with the applied outcome; an executor's own continuation needs none", async () => {
  const entry = await conversation("C_NOTE_KINDS", "note-kinds");
  const threadKey = "9401.001";
  const commented = await askReadable("C_NOTE_KINDS", entry.slug, threadKey);
  await decide(commented.approvalId!, "deny", "use the team secret instead");
  const withComment = approvalDecisionNote(entry.slug, threadKey);
  assert.match(withComment.text, /was NOT approved: <@U_NOTE_ADMIN> requested changes at .*: "use the team secret instead"/);
  markApprovalDecisionNoteTold(withComment);

  const approved = await askReadable("C_NOTE_KINDS", entry.slug, threadKey);
  await decide(approved.approvalId!, "approve");
  const applied = approvalDecisionNote(entry.slug, threadKey);
  assert.match(applied.text, APPROVED);
  assert.doesNotMatch(applied.text, /DENIED|pending\b(?! any more)/);
  markApprovalDecisionNoteTold(applied);

  // A server approval whose continuation turn was queued: that turn tells the session itself.
  setDurableApprovalExecutor(async () => ({ ok: true, completed: true, sessionTold: true, label: "secret server approval", message: "QA_TOKEN may now be used on api.example.com." }));
  try {
    const action = buildSecretHostAction({ channelId: "C_NOTE_KINDS", slug: entry.slug, authorId: OWNER, threadKey, secretName: "QA_TOKEN", scope: "personal", ownerId: OWNER, host: "api.example.com", entrySetAt: 1 });
    const card: any = await requestApproval(null, { channelId: "C_NOTE_KINDS", slug: entry.slug, authorId: OWNER, threadKey, toolName: "Use variable QA_TOKEN on api.example.com", approvalType: "agent", toolInput: { details: "Allow?" }, requiredTier: "owner", durableAction: action });
    await decide(card.approvalId, "approve");
    assert.equal(approvalDecisionNote(entry.slug, threadKey).text, "", "the continuation already told the session");
    // Its denial has no continuation: the session is told.
    const card2: any = await requestApproval(null, { channelId: "C_NOTE_KINDS", slug: entry.slug, authorId: OWNER, threadKey, toolName: "Use variable QA_TOKEN on api.example.org", approvalType: "agent", toolInput: { details: "Allow?" }, requiredTier: "owner", durableAction: { ...action, host: "api.example.org" } });
    await decide(card2.approvalId, "deny");
    assert.match(approvalDecisionNote(entry.slug, threadKey).text, /\(Use variable QA_TOKEN on api\.example\.org — Allow\?\) was DENIED/);
  } finally {
    setDurableApprovalExecutor(async (record: any) => ({ ok: true, completed: true, label: record.action?.tool || "x", message: "Secret QA_TOKEN is now readable." }));
  }
});

for (const engine of ["claude", "codex"]) {
  test(`${engine}: the next turn of the thread carries the denial once; an approval carries no stale denial`, async () => {
    saveSettings({ engine, agentMemory: false, memoryReviewEvery: 0, composioMode: "personal" });
    const channelId = `C_NOTE_RUN_${engine.toUpperCase()}`;
    const entry = await conversation(channelId, `note-run-${engine}`, engine);
    const threadKey = engine === "claude" ? "9500.001" : "9500.002";
    const send = (text: string) => runMessage({ channelId, authorId: OWNER, text, threadKey, origin: "slack_foreground", preferCold: true });

    const opening = await send("make QA_TOKEN readable");
    assert.ok(!opening.engineError, String(opening.content));
    assert.doesNotMatch(opening.content, NOTE);
    const card = await askReadable(channelId, entry.slug, threadKey);
    await decide(card.approvalId!, "deny");

    const next = await send("please make QA_TOKEN readable");
    assert.match(next.content, DENIED);
    assert.equal(next.content.match(new RegExp(NOTE.source, "g"))?.length, 1, "one block");
    assert.match(next.content, /\[End approval decisions\.\]\n\n[\s\S]*please make QA_TOKEN readable$/, "the note precedes the unchanged request");

    const after = await send("and now?");
    assert.doesNotMatch(after.content, NOTE, "said once");

    const second = await askReadable(channelId, entry.slug, threadKey);
    assert.notEqual(second.approvalId, card.approvalId, "the repeated request is a new card");
    await decide(second.approvalId!, "approve");
    const approvedTurn = await send("did it work?");
    assert.match(approvedTurn.content, APPROVED);
    assert.doesNotMatch(approvedTurn.content, DENIED, "the earlier denial is not told again");
    const quiet = await send("thanks");
    assert.doesNotMatch(quiet.content, NOTE);
  });
}
