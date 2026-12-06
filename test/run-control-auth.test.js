import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const [{ authorizedControlEntry }, store] = await Promise.all([
  import("../src/slack/app.js"),
  import("../src/config/store.js"),
]);

// /stop, /status, and the 🛑 stop-reaction cancel or inspect OTHER users' runs, so they must be
// gated exactly like messages: admin/approved (or an explicit channel guest grant) only. An
// unauthorized workspace member must not be able to stop anyone's work or read run status.

async function registerChannel(channelId, slugName, metaPatch = {}) {
  await store.ensureRoot();
  const entry = await store.upsertChannelEntry(channelId, { name: slugName, type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, {
    ...store.defaultChannelMeta({ channelId, name: slugName, type: "channel", isDM: false }),
    access: "approved",
    ...metaPatch,
  });
  return entry;
}

test("approved users and admins may control runs; unknown users may not", async () => {
  const entry = await registerChannel("C_CTRL", "ctrl");
  await store.setUser("U_CTRL_ADMIN", { name: "Admin", approved: true, isAdmin: true });
  await store.setUser("U_CTRL_OK", { name: "Approved", approved: true });
  await store.setUser("U_CTRL_NO", { name: "Unknown", approved: false, isAdmin: false });

  assert.equal((await authorizedControlEntry("C_CTRL", "U_CTRL_ADMIN"))?.slug, entry.slug);
  assert.equal((await authorizedControlEntry("C_CTRL", "U_CTRL_OK"))?.slug, entry.slug);
  assert.equal(await authorizedControlEntry("C_CTRL", "U_CTRL_NO"), null);
  assert.equal(await authorizedControlEntry("C_CTRL", "U_NEVER_SEEN"), null);
});

test("a place on a channel's list admits nobody who is not approved to run controls; a named approved user of a locked channel is admitted", async () => {
  const entry = await registerChannel("C_CTRL_GUEST", "ctrl-guest", { access: "none", allowedUsers: ["U_CTRL_GUEST", "U_CTRL_OK"] });
  await store.setUser("U_CTRL_GUEST", { name: "Guest", approved: false, isAdmin: false });

  assert.equal(await authorizedControlEntry("C_CTRL_GUEST", "U_CTRL_GUEST"), null);
  assert.equal((await authorizedControlEntry("C_CTRL_GUEST", "U_CTRL_OK"))?.slug, entry.slug);
});

test("an unregistered channel yields no control entry", async () => {
  assert.equal(await authorizedControlEntry("C_CTRL_NOWHERE", "U_CTRL_OK"), null);
});

test("/stop, /status, and the stop reaction all resolve through the authorization gate", () => {
  // Lock the wiring, not just the helper: each control surface must call authorizedControlEntry
  // instead of the ungated getChannelEntry.
  // The slash commands and the reactions are src/slack/handlers/commands.ts and reactions.ts.
  const commands = readFileSync(new URL("../src/slack/handlers/commands.ts", import.meta.url), "utf8");
  const reactions = readFileSync(new URL("../src/slack/handlers/reactions.ts", import.meta.url), "utf8");

  const stopCmd = commands.match(/app\.command\("\/stop",[\s\S]*?\n  \}\);/)?.[0] || "";
  const statusCmd = commands.match(/async function handleStatusCommand\([\s\S]*?\n  \}/)?.[0] || "";
  const stopReaction = reactions.match(/async function stopByReaction\([\s\S]*?\n\}/)?.[0] || "";

  for (const [label, handler] of [["/stop", stopCmd], ["/status", statusCmd], ["🛑 reaction", stopReaction]]) {
    assert.ok(handler.length > 0, `${label} handler found`);
    assert.match(handler, /authorizedControlEntry\(/, `${label} gates through authorizedControlEntry`);
    assert.doesNotMatch(handler, /await getChannelEntry\(/, `${label} does not use the ungated lookup`);
  }
});

test("the stop reaction asks the gate before it reads the thread, and a redelivered reaction is dropped", async () => {
  // src/slack/handlers/reactions.ts, registered by src/slack/app.js connectAndWire with this deps shape.
  await registerChannel("C_CTRL_RX", "ctrl-rx");
  await store.setUser("U_CTRL_RX_OK", { name: "Approved", approved: true });
  const { registerAdded } = await import("../src/slack/handlers/reactions.ts");
  const { createTtlSet } = await import("../src/slack/util.js");
  const gated = [];
  let onReaction = null;
  registerAdded({ event: (name, listener) => { assert.equal(name, "reaction_added"); onReaction = listener; } }, {
    botUserId: "UBOT", teamId: "T0TEST", seenEvents: createTtlSet(), channelTypeOf: () => undefined,
    authorizedControlEntry: async (channelId, userId) => { gated.push(userId); return authorizedControlEntry(channelId, userId); },
  });
  const reads = [];
  const client = { reactions: { get: async (request) => { reads.push(request); return { message: { ts: "171.2", thread_ts: "171.1" } }; } } };
  const reaction = (user, eventId) => onReaction({ event: { user, reaction: "octagonal_sign", event_ts: "171.9", item: { type: "message", channel: "C_CTRL_RX", ts: "171.2" } },
    client, body: { event_id: eventId } });

  await reaction("U_CTRL_RX_NOBODY", "EvRX1");
  assert.deepEqual(gated, ["U_CTRL_RX_NOBODY"]);
  assert.equal(reads.length, 0, "a refused reactor's stop reads nothing");

  await reaction("U_CTRL_RX_OK", "EvRX2");
  await reaction("U_CTRL_RX_OK", "EvRX2");
  assert.deepEqual(gated, ["U_CTRL_RX_NOBODY", "U_CTRL_RX_OK"], "the redelivered envelope is dropped");
  assert.deepEqual(reads, [{ channel: "C_CTRL_RX", timestamp: "171.2", full: true }]);

  await reaction("UBOT", "EvRX3");
  assert.equal(gated.length, 2, "the bot's own reaction is ignored");
});
