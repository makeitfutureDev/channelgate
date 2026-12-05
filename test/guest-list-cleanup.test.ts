// The one-time boot pass that removes people who are no ChannelGate user from conversations'
// named-member and manager lists (the retired per-channel guest grant).
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb, metaGet } = await import("../src/db/index.js");
const { upsertChannelEntry, setUser, defaultChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { cleanGuestLists, cleanedLists, GUEST_LIST_CLEANUP_FLAG } = await import("../src/gateway/guest-list-cleanup.ts");

type Meta = Record<string, unknown>;
const rawRow = (slug: string) => (getDb().prepare("SELECT data FROM channel_meta WHERE slug = ?").get(slug) as { data: string }).data;
const writeRaw = (slug: string, data: string) => getDb().prepare("INSERT INTO channel_meta(slug, data) VALUES(?, ?) ON CONFLICT(slug) DO UPDATE SET data = excluded.data").run(slug, data);
async function conversation(channelId: string, extra: Meta): Promise<string> {
  const entry = await upsertChannelEntry(channelId, { name: channelId.toLowerCase(), type: "channel", isDM: false, platform: "slack" });
  // Written as an older gateway left it: the store's narrowing on write is not the subject here.
  writeRaw(entry.slug, JSON.stringify({ ...defaultChannelMeta({ channelId, name: entry.name, type: "channel", isDM: false, platform: "slack" }), ...extra }));
  return entry.slug;
}
const events = (slug: string) => (getDb().prepare("SELECT data FROM events WHERE event = 'channel_meta_changed' AND slug = ?").all(slug) as { data: string }[])
  .map((row) => JSON.parse(row.data));
const quiet = { warned: [] as string[], warn(message: string) { this.warned.push(message); }, log() {} };

test("removes only people who are neither admin nor approved user, once, auditing each changed conversation", async () => {
  await setUser("U0GLADMIN", { isAdmin: true });
  await setUser("U0GLAPPROVED", { approved: true });
  await setUser("U0GLREVOKED", { approved: false });
  const access = { access: "admins", manageAccess: "custom", excludedUsers: ["U0GLSTRANGER"], accessRequests: [{ userId: "U0GLSTRANGER", at: "2026-11-01T00:00:00.000Z" }] };
  const dirty = await conversation("C0GLDIRTY", { ...access, allowedUsers: ["U0GLAPPROVED", "U0GLSTRANGER", "U0GLADMIN", "U0GLREVOKED"], managers: ["U0GLSTRANGER", "U0GLAPPROVED"] });
  const clean = await conversation("C0GLCLEAN", { ...access, allowedUsers: ["U0GLAPPROVED"], managers: ["U0GLADMIN"] });
  const cleanBefore = rawRow(clean);
  const corrupt = await conversation("C0GLCORRUPT", {});
  writeRaw(corrupt, "{not json");

  assert.deepEqual(cleanedLists({ allowedUsers: ["U0GLAPPROVED"], managers: [] }), null);
  const log = { ...quiet, warned: [] as string[] };
  const first = await cleanGuestLists({ log });
  assert.equal(first.ran, true);
  assert.deepEqual(first.changed, [dirty]);
  assert.deepEqual(first.skipped, [corrupt]);
  assert.match(log.warned.join("\n"), /skipped conversation .*cannot be read/);
  assert.ok(metaGet(GUEST_LIST_CLEANUP_FLAG));

  const after = (await getChannelMeta(dirty)) as Meta;
  assert.deepEqual(after.allowedUsers, ["U0GLAPPROVED", "U0GLADMIN"]);
  assert.deepEqual(after.managers, ["U0GLAPPROVED"]);
  // What the pass never touches: the policies, the exclusion list, the pending requests.
  assert.equal(after.access, "admins");
  assert.equal(after.manageAccess, "custom");
  assert.deepEqual(after.excludedUsers, ["U0GLSTRANGER"]);
  assert.deepEqual(after.accessRequests, access.accessRequests);
  assert.equal(rawRow(clean), cleanBefore, "a clean record is not written at all");
  assert.equal(rawRow(corrupt), "{not json", "an unreadable record is left as it is");

  const audited = events(dirty);
  assert.equal(audited.length, 1);
  assert.deepEqual(audited[0].keys.sort(), ["allowedUsers", "managers"]);
  assert.equal(audited[0].source, "guest-list-cleanup");
  assert.equal(events(clean).length, 0);

  // Idempotent: flagged done, a second boot changes nothing even when a stranger is named again.
  writeRaw(clean, JSON.stringify({ ...JSON.parse(cleanBefore), allowedUsers: ["U0GLSTRANGER"] }));
  const second = await cleanGuestLists({ log: quiet });
  assert.deepEqual(second, { ran: false, changed: [], skipped: [] });
  assert.deepEqual(JSON.parse(rawRow(clean)).allowedUsers, ["U0GLSTRANGER"]);
});
