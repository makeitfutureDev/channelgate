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

test("Microsoft Teams and Google Chat conversations: platform ids are judged the same way, and the audit row carries the removed ids", async () => {
  // A later boot of an older database: the pass has not run there yet.
  getDb().prepare("DELETE FROM _meta WHERE key = ?").run(GUEST_LIST_CLEANUP_FLAG);
  await setUser("29:teams-approved", { approved: true });
  await setUser("29:teams-admin", { isAdmin: true });
  await setUser("users/111", { approved: true });
  await setUser("admin@example.com", { isAdmin: true });
  await setUser("users/333", { approved: false });
  const teams = await upsertChannelEntry("msteams:19:guest-cleanup@thread.v2", { name: "Teams cleanup", type: "channel", isDM: false, platform: "msteams" });
  writeRaw(teams.slug, JSON.stringify({ ...defaultChannelMeta({ channelId: "msteams:19:guest-cleanup@thread.v2", name: "Teams cleanup", type: "channel", isDM: false, platform: "msteams" }),
    access: "approved", manageAccess: "custom", allowedUsers: ["29:teams-stranger", "29:teams-approved", "29:teams-admin"], managers: ["29:teams-admin", "29:teams-gone"] }));
  const chat = await upsertChannelEntry("gchat:spaces/GUESTCLEAN", { name: "Chat cleanup", type: "channel", isDM: false, platform: "googlechat" });
  writeRaw(chat.slug, JSON.stringify({ ...defaultChannelMeta({ channelId: "gchat:spaces/GUESTCLEAN", name: "Chat cleanup", type: "channel", isDM: false, platform: "googlechat" }),
    access: "none", allowedUsers: ["users/111", "users/222", "stranger@example.com", "admin@example.com", "users/333"] }));

  const pass = await cleanGuestLists({ log: quiet });
  assert.equal(pass.ran, true);
  // (The first test left a stranger on a Slack record after its own pass: this pass takes it too.)
  assert.ok(pass.changed.includes(teams.slug) && pass.changed.includes(chat.slug), JSON.stringify(pass.changed));
  const teamsAfter = (await getChannelMeta(teams.slug)) as Meta;
  assert.deepEqual([teamsAfter.allowedUsers, teamsAfter.managers], [["29:teams-approved", "29:teams-admin"], ["29:teams-admin"]]);
  const chatAfter = (await getChannelMeta(chat.slug)) as Meta;
  assert.deepEqual(chatAfter.allowedUsers, ["users/111", "admin@example.com"]);
  assert.equal(chatAfter.access, "none", "the access mode is never changed");
  // Undo by hand: the row names what each list held before and after.
  const [row] = events(chat.slug);
  assert.deepEqual(row.keys, ["allowedUsers"]);
  assert.match(JSON.stringify(row.changes), /users\/222/);
  assert.match(JSON.stringify(row.changes), /stranger@example\.com/);
  assert.match(JSON.stringify(events(teams.slug)[0].changes), /29:teams-gone/);
  // And once only.
  assert.deepEqual(await cleanGuestLists({ log: quiet }), { ran: false, changed: [], skipped: [] });
  assert.equal(events(chat.slug).length, 1);
});
