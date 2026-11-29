// "Which accounts are this person?" An administrator links a person's Google Chat and Microsoft
// Teams accounts to their main account; the group is the same asked from either side, and a link
// stops counting the moment it is removed or one of its accounts is no longer approved.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser } = await load("../src/config/store.js");
const { setActivityIdentities } = await load("../src/config/activity-identities.js");
const { personIdentities } = await import("../src/gateway/person-identities.ts");

const SLACK = "U_MAIN", TEAMS = "29:teams-me", CHAT = "users/1234567";

beforeEach(async () => {
  getDb().exec("DELETE FROM users");
  await setUser(SLACK, { approved: true, isAdmin: false, name: "Tiberiu" });
  await setUser(TEAMS, { approved: true, isAdmin: false, name: "Tiberiu", platform: "msteams" });
  await setUser(CHAT, { approved: true, isAdmin: false, name: "Tiberiu", platform: "googlechat" });
});

test("an unlinked account is a group of one, on its own chat system", async () => {
  assert.deepEqual(await personIdentities(SLACK), [{ userId: SLACK, platform: "slack" }]);
  assert.deepEqual(await personIdentities(TEAMS), [{ userId: TEAMS, platform: "msteams" }]);
  assert.deepEqual(await personIdentities(CHAT), [{ userId: CHAT, platform: "googlechat" }]);
  assert.deepEqual(await personIdentities("U_NOBODY"), [{ userId: "U_NOBODY", platform: "slack" }], "an unknown account never gains anyone else's");
});

test("the group is the same from either side of the link, the asked account first", async () => {
  await setActivityIdentities(SLACK, [TEAMS, CHAT]);
  assert.deepEqual(await personIdentities(SLACK), [{ userId: SLACK, platform: "slack" }, { userId: TEAMS, platform: "msteams" }, { userId: CHAT, platform: "googlechat" }]);
  assert.deepEqual(await personIdentities(TEAMS), [{ userId: TEAMS, platform: "msteams" }, { userId: SLACK, platform: "slack" }, { userId: CHAT, platform: "googlechat" }]);
  assert.deepEqual((await personIdentities(CHAT)).map((identity) => identity.userId), [CHAT, SLACK, TEAMS]);
});

test("a link stops counting at once: removed, or an account no longer approved", async () => {
  await setActivityIdentities(SLACK, [TEAMS, CHAT]);
  // A linked account loses approval: it is alone, and the others no longer reach it.
  await setUser(TEAMS, { approved: false });
  assert.deepEqual((await personIdentities(SLACK)).map((identity) => identity.userId), [SLACK, CHAT]);
  assert.deepEqual((await personIdentities(TEAMS)).map((identity) => identity.userId), [TEAMS]);
  await setUser(TEAMS, { approved: true });
  // The main account loses approval: no linked account reaches through it.
  await setUser(SLACK, { approved: false });
  assert.deepEqual((await personIdentities(TEAMS)).map((identity) => identity.userId), [TEAMS]);
  assert.deepEqual((await personIdentities(SLACK)).map((identity) => identity.userId), [SLACK]);
  await setUser(SLACK, { approved: true });
  // The administrator removes one link, then all of them.
  await setActivityIdentities(SLACK, [CHAT]);
  assert.deepEqual((await personIdentities(TEAMS)).map((identity) => identity.userId), [TEAMS]);
  assert.deepEqual((await personIdentities(CHAT)).map((identity) => identity.userId), [CHAT, SLACK]);
  await setActivityIdentities(SLACK, []);
  assert.deepEqual((await personIdentities(CHAT)).map((identity) => identity.userId), [CHAT]);
});

test("a link is never chained: an account belongs to one person", async () => {
  await setUser("U_OTHER", { approved: true, isAdmin: false, name: "Other" });
  await setActivityIdentities(SLACK, [TEAMS]);
  await assert.rejects(setActivityIdentities("U_OTHER", [TEAMS]), /belongs to another/);
  await assert.rejects(setActivityIdentities("U_OTHER", ["U_MAIN"]), /Choose an existing approved Google Chat or Microsoft Teams user/);
  // A hand-edited record that claims someone else's linked account gains nothing.
  getDb().prepare("UPDATE users SET data=json_set(data,'$.activityIdentities',json(?)) WHERE user_id='U_OTHER'").run(JSON.stringify([TEAMS]));
  assert.deepEqual((await personIdentities("U_OTHER")).map((identity) => identity.userId), ["U_OTHER"]);
  assert.deepEqual((await personIdentities(SLACK)).map((identity) => identity.userId), [SLACK], "a contested account counts for neither");
});
