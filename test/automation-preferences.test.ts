// The Automations board's and ROI page's day ranges on the person's user record (API v3): the
// server's validation, the Activity route (CSRF, the session owner only), boot `prefs`, and the
// admin routes on the administrator account's linked user behind the real admin gate (403
// `identity_link_required` for an unlinked account once administrator users exist, 409
// `preference_unlinked` for one on an install with none yet).
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { getUser, setUser } = await import("../src/config/store.js");
const { automationPreferences, automationPreferencesPatch, saveAutomationPreferences, BOARD_WINDOWS } = await import("../src/gateway/automations-view.js");
const { ROI_WINDOWS } = await import("../src/gateway/roi.js");
const { UI_API_VERSION } = await import("../src/web/ui-contract.ts");
const { AUTOMATION_BOARD_DAYS, AUTOMATION_ROI_DAYS } = await import("../ui/contracts/automations.ts");
const { createAdminAccount, ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession, authMiddleware } = await import("../src/web/auth.js");
const { saveSettings } = await import("../src/config/settings.js");
const { createSchedulesRouter } = await import("../src/web/routes/schedules.js");
const { activityApp, OWNERS } = await import("./ui-browser-fixture.ts");

beforeEach(() => {
  for (const table of ["users", "activity_sessions", "admin_accounts"]) getDb().exec(`DELETE FROM ${table}`);
});

const OUTSIDE = [0, 2, 14, 60, 90, -7, 7.5, "7", "30", null, true, [7], { days: 7 }, Number.NaN];
const OUTSIDE_ROI = [0, 1, 14, 60, 365, "30", "90", null, false, [30]];

test("the contract's sets are the server's, and anything outside them is refused", async () => {
  assert.equal(UI_API_VERSION, 3);
  assert.deepEqual([...AUTOMATION_BOARD_DAYS], BOARD_WINDOWS);
  assert.deepEqual([...AUTOMATION_ROI_DAYS], ROI_WINDOWS);
  for (const days of BOARD_WINDOWS) assert.deepEqual(automationPreferencesPatch({ days }), { automationBoardDays: days });
  for (const roiDays of ROI_WINDOWS) assert.deepEqual(automationPreferencesPatch({ roiDays }), { automationRoiDays: roiDays });
  assert.deepEqual(automationPreferencesPatch({ days: 1, roiDays: 90 }), { automationBoardDays: 1, automationRoiDays: 90 });
  for (const days of OUTSIDE) assert.throws(() => automationPreferencesPatch({ days }), { status: 400, userFacing: true }, `days ${JSON.stringify(days)}`);
  for (const roiDays of OUTSIDE_ROI) assert.throws(() => automationPreferencesPatch({ roiDays }), { status: 400 }, `roiDays ${JSON.stringify(roiDays)}`);
  for (const body of [undefined, null, {}, [], "days=7", { days: 7, userId: "U_OTHER" }, { automationBoardDays: 7 }, { days: 7, __proto__x: 1 }]) {
    assert.throws(() => automationPreferencesPatch(body), { status: 400 }, JSON.stringify(body));
  }
  // A stored value outside its set reads as the default; the defaults are 7 and 30.
  assert.deepEqual(automationPreferences(undefined), { automationDays: 7, roiDays: 30 });
  assert.deepEqual(automationPreferences({ automationBoardDays: 14, automationRoiDays: "90" }), { automationDays: 7, roiDays: 30 });
  assert.deepEqual(automationPreferences({ automationBoardDays: 30, automationRoiDays: 90 }), { automationDays: 30, roiDays: 90 });
  // A record that is gone is never re-created for a display choice.
  await assert.rejects(saveAutomationPreferences("U_GONE", { days: 30 }), { status: 404 });
  assert.equal(await getUser("U_GONE"), null);
});

test("Activity saves the session owner's ranges with CSRF only, and boot carries them on every chat system", async (t) => {
  const f = await activityApp(t);
  const slack = await f.signIn("slack");
  const teams = await f.signIn("teams");
  const gchat = await f.signIn("gchat");
  const prefsOf = async (session: typeof slack) => (await (await f.get(session, "/api/boot")).json() as { prefs: unknown }).prefs;
  for (const session of [slack, teams, gchat]) assert.deepEqual(await prefsOf(session), { automationDays: 7, roiDays: 30 }, "the defaults");

  // CSRF: no token, a wrong token, another origin are each refused, and nothing is stored.
  for (const headers of [{ "X-CG-CSRF": "" }, { "X-CG-CSRF": teams.csrf }, { Origin: "https://elsewhere.example" }]) {
    const refused = await f.post(slack, "/api/automations/preferences", { days: 30 }, headers);
    assert.equal(refused.status, 403, JSON.stringify(headers));
  }
  assert.equal((await getUser(OWNERS.slack))?.automationBoardDays, undefined);
  // Without the session cookie.
  const anonymous = await fetch(`${slack.base}/api/automations/preferences`, { method: "POST", headers: { Origin: f.base, "Content-Type": "application/json", "X-CG-CSRF": slack.csrf }, body: "{\"days\":30}" });
  assert.equal(anonymous.status, 401);

  // Values outside the sets, and any other field, are refused.
  for (const body of [{ days: 14 }, { roiDays: 1 }, { days: "30" }, {}, { days: 30, userId: OWNERS.teams }, { days: 30, ownerId: OWNERS.teams }]) {
    const refused = await f.post(slack, "/api/automations/preferences", body);
    assert.equal(refused.status, 400, JSON.stringify(body));
  }
  assert.equal((await getUser(OWNERS.slack))?.automationBoardDays, undefined);

  const saved = await f.post(slack, "/api/automations/preferences", { days: 30 });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { automationDays: 30, roiDays: 30 });
  assert.equal(saved.headers.get("x-cg-api"), "3", "the page API version");
  const both = await f.post(slack, "/api/automations/preferences", { roiDays: 90 });
  assert.deepEqual(await both.json(), { automationDays: 30, roiDays: 90 }, "one range at a time keeps the other");
  assert.deepEqual(await prefsOf(slack), { automationDays: 30, roiDays: 90 });
  const stored = await getUser(OWNERS.slack);
  assert.equal(stored?.automationBoardDays, 30);
  assert.equal(stored?.automationRoiDays, 90);
  assert.equal(stored?.approved, true, "the rest of the record is untouched");

  // Only the session owner's record: the others keep their own, and set their own.
  for (const [session, owner] of [[teams, OWNERS.teams], [gchat, OWNERS.gchat]] as const) {
    assert.deepEqual(await prefsOf(session), { automationDays: 7, roiDays: 30 }, owner);
    assert.equal((await getUser(owner))?.automationBoardDays, undefined, owner);
  }
  assert.equal((await getUser(OWNERS.linked))?.automationBoardDays, undefined, "not the linked account either");
  assert.deepEqual(await (await f.post(teams, "/api/automations/preferences", { days: 1, roiDays: 7 })).json(), { automationDays: 1, roiDays: 7 });
  assert.deepEqual(await (await f.post(gchat, "/api/automations/preferences", { roiDays: 30, days: 7 })).json(), { automationDays: 7, roiDays: 30 });
  assert.deepEqual(await prefsOf(teams), { automationDays: 1, roiDays: 7 });
  assert.deepEqual(await prefsOf(slack), { automationDays: 30, roiDays: 90 });

  // The shell's boot block carries the same values.
  const shell = await (await f.get(slack, "/harness")).text();
  assert.match(shell, /"prefs":\{"automationDays":30,"roiDays":90\}/);

  // A revoked account cannot write.
  await setUser(OWNERS.teams, { approved: false });
  assert.equal((await f.post(teams, "/api/automations/preferences", { days: 30 })).status, 403);
  assert.equal((await getUser(OWNERS.teams))?.automationBoardDays, 1);
});

test("the admin dashboard keeps the ranges on the account's linked user, behind the admin sign-in gate", async (t) => {
  // Behind the real admin gate, with a password set, as on any gateway.
  saveSettings({ adminPassword: "automation-preferences-test-password" });
  t.after(() => saveSettings({ adminPassword: "" }));
  const app = express();
  app.use(express.json());
  app.use(authMiddleware);
  app.use("/api", createSchedulesRouter());
  const server = await new Promise<Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/automation-board/preferences`;
  const cookieFor = (account: unknown) => {
    let cookie = "";
    createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, account);
    return cookie;
  };
  const get = (cookie: string) => fetch(url, { headers: { Cookie: cookie } });
  const put = (cookie: string, body: unknown, headers: Record<string, string> = { "X-CG-Request": "1" }) =>
    fetch(url, { method: "PUT", headers: { Cookie: cookie, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  const codeOf = async (response: Response) => (await response.json() as { code?: string }).code;

  // No session at all: the gate's 401, never the route.
  assert.equal((await get("")).status, 401);
  assert.equal((await put("", { days: 30 })).status, 401);

  // An account linked to no chat user, on an install with no administrator users yet (the
  // first-run account): the route answers 409 preference_unlinked.
  const unlinked = cookieFor(createAdminAccount("unlinked-admin"));
  for (const response of [await get(unlinked), await put(unlinked, { days: 30 })]) {
    assert.equal(response.status, 409);
    assert.equal(await codeOf(response), "preference_unlinked");
  }

  // Once an administrator user exists, the same unlinked account is stopped by the gate first:
  // 403 identity_link_required, as on every admin route.
  await setUser("U_ADMIN_PREFS", { name: "Prefs admin", isAdmin: true, approved: true });
  await setUser("U_MEMBER_PREFS", { name: "Member", approved: true });
  for (const response of [await get(unlinked), await put(unlinked, { days: 30 })]) {
    assert.equal(response.status, 403);
    assert.equal(await codeOf(response), "identity_link_required");
  }

  const cookie = cookieFor(ensureUserAdminAccount("U_ADMIN_PREFS"));
  assert.deepEqual(await (await get(cookie)).json(), { automationDays: 7, roiDays: 30 });
  // A cookie write needs the gate's X-CG-Request header.
  assert.equal((await put(cookie, { days: 1 }, {})).status, 403);
  assert.equal((await getUser("U_ADMIN_PREFS"))?.automationBoardDays, undefined);
  for (const body of [{ days: 90 }, { roiDays: 1 }, { days: 7, userId: "U_MEMBER_PREFS" }, {}]) assert.equal((await put(cookie, body)).status, 400, JSON.stringify(body));
  const saved = await put(cookie, { days: 1, roiDays: 90 });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { automationDays: 1, roiDays: 90 });
  assert.deepEqual(await (await get(cookie)).json(), { automationDays: 1, roiDays: 90 });
  assert.equal((await getUser("U_ADMIN_PREFS"))?.automationBoardDays, 1, "the same record the Activity dashboard writes");
  assert.equal((await getUser("U_MEMBER_PREFS"))?.automationBoardDays, undefined);
});
