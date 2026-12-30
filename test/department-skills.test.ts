// Department skills (src/gateway/departments.ts setDepartmentSkills / departmentSkillsOf, the run
// grant resolver in src/gateway/access-grants.js, the warm-pool rule in skill-grant-lists.ts, the
// gateway tool's `department` scope and the Activity door src/web/activity-departments.ts):
//   - who may choose: a current manager of the department (this account or a linked one) or an
//     organization admin, read live right before the write; a former manager and a stranger are
//     refused in words and nothing is written;
//   - what may be chosen: an enabled catalog skill that is nobody's personal skill; a manager who
//     is not an admin chooses only what they can see (a discoverable skill), an admin any;
//   - every change is one `department_skills_changed` row with the four deltas;
//   - a turn of a person of the department loads its always active skills on the per-author path
//     (never the shared tier), on a linked account too; a non-member, another author, an untrusted
//     principal and a person who lost approval get none; a removal applies on the next turn;
//   - a skill a department makes available is theirs to switch on, and lapses (kept, not loaded,
//     named) when no department offers it any more;
//   - the session offer carries a department skill as the author's own, so its withdrawal is named.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import test, { after } from "node:test";
import express from "express";
import { ensureTestEnv } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MANAGER, LISTING_MEMBER, seedToolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const { setUser, getUser } = await import("../src/config/store.js");
const { readEvents } = await import("../src/util/logger.js");
const catalog: any = await import("../src/gateway/skills/catalog.js");
const authoring: any = await import("../src/gateway/skills/authoring.js");
const departments = await import("../src/gateway/departments.ts");
const { DepartmentError } = departments;
const grants: any = await import("../src/gateway/access-grants.js");
const lists = await import("../src/gateway/skill-grant-lists.ts");
const offers = await import("../src/gateway/skills/session-offers.ts");
const view: any = await import("../src/gateway/skills-view.js");
const userSettings: any = await import("../src/gateway/user-settings.js");
const { activityDepartments } = await import("../src/web/activity-departments.ts");

const md = (name: string, description: string, requires: string[] = []) => ({
  path: "SKILL.md",
  content: `---\nname: ${name}\ndescription: ${description}\n${requires.length ? `requires: [${requires.join(", ")}]\n` : ""}---\n\n# ${name}\n`,
});
catalog.putSkillRevision({ files: [md("ds-style", "the house style")], ownerKind: "local" });
catalog.putSkillRevision({ files: [md("ds-glossary", "the glossary")], ownerKind: "local" });
catalog.putSkillRevision({ files: [md("ds-pricing", "the price list", ["ds-glossary"])], ownerKind: "local" });
catalog.putSkillRevision({ files: [md("ds-hidden", "a skill not listed for everyone")], ownerKind: "local" });
catalog.setSkillDiscoverable("ds-hidden", false);
await authoring.createLocalSkill({ files: [md("ds-mine", "somebody's own")], createdBy: "U_DS_ADMIN", personal: true, publish: false });

const ADMIN_BY = { actor: "admin:acct", source: "admin-ui", userId: "U_DS_ADMIN" };
await setUser("U_DS_ADMIN", { name: "Ada", isAdmin: true });
await setUser("U_DS_MGR", { name: "Max Manager", approved: true });
await setUser("U_DS_MEM", { name: "Mel Member", approved: true });
await setUser("29:ds-mem-teams", { name: "Mel on Teams", approved: true, platform: "msteams" });
await setUser("U_DS_MEM", { activityIdentities: ["29:ds-mem-teams"] });
await setUser("U_DS_OUT", { name: "Otto Outsider", approved: true });

const sales = await departments.createDepartment({ name: "DS Sales" }, ADMIN_BY);
await departments.setDepartmentPeople(sales.id, { managers: ["U_DS_MGR"], members: ["U_DS_MEM"] }, ADMIN_BY);
const support = await departments.createDepartment({ name: "DS Support" }, ADMIN_BY);
await departments.setDepartmentPeople(support.id, { managers: ["U_DS_OUT"], members: [] }, ADMIN_BY);

const managerBy = (userId: string) => ({ actor: userId, source: "activity", userId, via: "activity_skills" });
const refusal = (code: string, pattern?: RegExp) => (error: unknown) => {
  assert.ok(error instanceof DepartmentError, `a DepartmentError, got ${error}`);
  assert.equal((error as InstanceType<typeof DepartmentError>).code, code);
  if (pattern) assert.match((error as Error).message, pattern);
  return true;
};
const skillEvents = () => (readEvents({ limit: 500 }) as any[]).filter((event) => event.event === "department_skills_changed");
const reset = (id = sales.id) => departments.setDepartmentSkills(id, { active: [], available: [] }, ADMIN_BY);

// ── Who may choose, and what ──────────────────────────────────────────────────────────────────

test("a current manager and an admin choose a department's skills; a stranger and a former manager are refused", async () => {
  await reset();
  const saved = await departments.setDepartmentSkills(sales.id, { active: ["DS-Style"], available: ["ds-pricing"] }, managerBy("U_DS_MGR"));
  assert.deepEqual([saved.activeSkills, saved.availableSkills], [["ds-style"], ["ds-pricing"]], "stored as the catalog's slugs");
  const forbidden = refusal("forbidden", /Only this department's managers or an organization admin/);
  // A manager of another department, a member and someone in no department at all.
  for (const userId of ["U_DS_OUT", "U_DS_MEM", "U_DS_NOBODY"]) {
    await assert.rejects(departments.setDepartmentSkills(sales.id, { active: [] }, managerBy(userId)), forbidden, userId);
  }
  // No user id at all, and no admin session, is nobody.
  await assert.rejects(departments.setDepartmentSkills(sales.id, { active: [] }, { actor: "x", source: "test" }), forbidden);
  // The manager is moved out: the next write is refused.
  await departments.setDepartmentPeople(sales.id, { managers: [], members: ["U_DS_MEM", "U_DS_MGR"] }, ADMIN_BY);
  await assert.rejects(departments.setDepartmentSkills(sales.id, { active: [] }, managerBy("U_DS_MGR")), forbidden);
  assert.deepEqual((await departments.getDepartment(sales.id))!.activeSkills, ["ds-style"], "nothing was written");
  await departments.setDepartmentPeople(sales.id, { managers: ["U_DS_MGR"], members: ["U_DS_MEM"] }, ADMIN_BY);
  // An organization admin by their user record, and an admin dashboard session.
  await departments.setDepartmentSkills(sales.id, { active: ["ds-style", "ds-hidden"] }, managerBy("U_DS_ADMIN"));
  await departments.setDepartmentSkills(sales.id, { available: ["ds-hidden"] }, { actor: "admin:acct", source: "admin-ui", adminSession: true });
  assert.deepEqual((await departments.getDepartment(sales.id))!.availableSkills, ["ds-hidden"]);
  // The read side asks the same rule.
  assert.deepEqual(await departments.departmentSkillsAuthority(sales.id, managerBy("U_DS_MGR")), { admin: false });
  assert.deepEqual(await departments.departmentSkillsAuthority(sales.id, managerBy("U_DS_ADMIN")), { admin: true });
  assert.equal(await departments.departmentSkillsAuthority(sales.id, managerBy("U_DS_OUT")), null);
});

test("authority is checked before existence: a non-manager cannot tell a real department from an unknown id", async () => {
  const unknown = "dep-000000000000";
  assert.ok(departments.isDepartmentId(unknown));
  const forbidden = refusal("forbidden", /Only this department's managers or an organization admin/);
  for (const userId of ["U_DS_OUT", "U_DS_MEM", "U_DS_MGR"]) {
    for (const id of [unknown, "not-an-id"]) {
      await assert.rejects(departments.setDepartmentSkills(id, { active: [] }, managerBy(userId)), forbidden, `${userId} ${id}`);
    }
    // Input the write would refuse is not looked at before the authority either.
    await assert.rejects(departments.setDepartmentSkills(unknown, { active: "nonsense" }, managerBy(userId)), forbidden);
  }
  await assert.rejects(departments.setDepartmentSkills(sales.id, { active: "nonsense" }, managerBy("U_DS_OUT")), forbidden, "a real one answers the same");
  // An organization admin (by record or by a dashboard session) learns that it is gone.
  for (const by of [managerBy("U_DS_ADMIN"), { actor: "admin:acct", source: "admin-ui", adminSession: true }]) {
    await assert.rejects(departments.setDepartmentSkills(unknown, { active: [] }, by), refusal("not-found", /There is no such department/));
  }
});

test("only an enabled catalog skill nobody owns can be given; a manager chooses what they can see", async () => {
  await reset();
  await assert.rejects(departments.setDepartmentSkills(sales.id, { active: ["ds-mine"] }, ADMIN_BY), refusal("invalid", /is a personal skill and cannot be given to a department/));
  await assert.rejects(departments.setDepartmentSkills(sales.id, { active: ["no-such-skill"] }, ADMIN_BY), refusal("invalid", /not a catalog skill you can choose/));
  // Hidden from the manager: refused for them, allowed for an admin.
  await assert.rejects(departments.setDepartmentSkills(sales.id, { available: ["ds-hidden"] }, managerBy("U_DS_MGR")), refusal("invalid", /“ds-hidden” is not a catalog skill you can choose/));
  await departments.setDepartmentSkills(sales.id, { available: ["ds-hidden"] }, ADMIN_BY);
  // Already the department's: the manager may move it or switch it off.
  await departments.setDepartmentSkills(sales.id, { active: ["ds-hidden"] }, managerBy("U_DS_MGR"));
  assert.deepEqual((await departments.getDepartment(sales.id))!.activeSkills, ["ds-hidden"]);
  // A list that cannot be stored.
  for (const active of ["ds-style", [42], ["x".repeat(161)], Array(201).fill("ds-style")]) {
    await assert.rejects(departments.setDepartmentSkills(sales.id, { active }, ADMIN_BY), refusal("invalid", /must be a list of at most 200 skill names/));
  }
  await assert.rejects(departments.setDepartmentSkills("dep-000000000000", { active: [] }, ADMIN_BY), refusal("not-found"));
  // A skill deleted since it was chosen never blocks the next edit.
  catalog.putSkillRevision({ files: [md("ds-gone", "deleted later")], ownerKind: "local" });
  await departments.setDepartmentSkills(sales.id, { active: ["ds-hidden", "ds-gone"] }, ADMIN_BY);
  catalog.tombstoneSkill("ds-gone");
  const kept = await departments.setDepartmentSkills(sales.id, { active: ["ds-hidden", "ds-gone"], available: ["ds-style"] }, managerBy("U_DS_MGR"));
  assert.deepEqual(kept.activeSkills, ["ds-hidden", "ds-gone"]);
  const rows = departments.departmentSkillRows(kept, { admin: false, userId: "U_DS_MGR" });
  assert.deepEqual(rows.find((row) => row.key === "ds-gone"), { key: "ds-gone", name: "ds-gone", description: "deleted later", level: "active", unavailable: true });
  assert.equal(rows.find((row) => row.key === "ds-mine"), undefined, "a personal skill is never offered");
  assert.deepEqual(rows.slice(0, 3).map((row) => row.level), ["active", "active", "available"], "by level, then name");
  assert.ok(rows.some((row) => row.key === "ds-glossary" && row.level === "off"), "every visible skill is a row");
  assert.equal(departments.departmentSkillRows({ activeSkills: [], availableSkills: [] }, { admin: false, userId: "U_DS_MGR" }).some((row) => row.key === "ds-hidden"), false);
  assert.ok(departments.departmentSkillRows({ activeSkills: [], availableSkills: [] }, { admin: true }).some((row) => row.key === "ds-hidden"));
});

test("a change is one audit row with the four deltas; a skill in both lists is active; no change writes nothing", async () => {
  await reset();
  const before = skillEvents().length;
  const saved = await departments.setDepartmentSkills(sales.id, { active: ["ds-style"], available: ["ds-style", "ds-glossary"] }, managerBy("U_DS_MGR"));
  assert.deepEqual([saved.activeSkills, saved.availableSkills], [["ds-style"], ["ds-glossary"]]);
  const [row] = skillEvents();
  assert.equal(skillEvents().length, before + 1);
  assert.deepEqual([row.department, row.name, row.activeAdded, row.activeRemoved, row.availableAdded, row.availableRemoved, row.source, row.via],
    [sales.id, "DS Sales", ["ds-style"], [], ["ds-glossary"], [], "activity", "activity_skills"]);
  await departments.setDepartmentSkills(sales.id, { active: ["DS-STYLE"], available: ["ds-glossary"] }, managerBy("U_DS_MGR"));
  assert.equal(skillEvents().length, before + 1, "the same lists in another case change nothing");
  await departments.setDepartmentSkills(sales.id, { active: ["ds-glossary"], available: ["ds-style"] }, managerBy("U_DS_MGR"));
  const [moved] = skillEvents();
  assert.deepEqual([moved.activeAdded, moved.activeRemoved, moved.availableAdded, moved.availableRemoved], [["ds-glossary"], ["ds-style"], ["ds-style"], ["ds-glossary"]]);
});

// ── What a person's turn loads ────────────────────────────────────────────────────────────────

const runGrants = (authorId: string, untrustedPrincipal = false) => lists.principalAccessGrants({ channelMeta: { skills: [] }, authorId, untrustedPrincipal });

test("a person of the department gets its always active skills on their own path, on a linked account too; nobody else does", async () => {
  await departments.setDepartmentSkills(sales.id, { active: ["ds-pricing"], available: ["ds-style"] }, ADMIN_BY);
  const mine = await departments.departmentSkillsOf("U_DS_MEM");
  assert.deepEqual(mine.active, [{ name: "ds-pricing", departments: [{ id: sales.id, name: "DS Sales" }] }]);
  assert.deepEqual(mine.available.map((grant) => grant.name), ["ds-style"]);
  assert.deepEqual(await departments.departmentSkillsOf("29:ds-mem-teams"), mine, "the linked account has the same standing");

  for (const author of ["U_DS_MEM", "29:ds-mem-teams", "U_DS_MGR"]) {
    const run = await runGrants(author);
    const { sharedSkills, userSkills } = lists.skillGrantLists(run, { clean: false });
    assert.deepEqual(sharedSkills, [], `${author}: never the conversation's shared skills`);
    // What it requires is pulled in where the skills are materialized, as for every tier.
    assert.deepEqual(userSkills, ["ds-pricing"], `${author}: per author`);
    assert.equal(userSkills.includes("ds-style"), false, `${author}: an available skill is not on until they switch it on`);
    assert.deepEqual(run.department.sources, [{ name: "ds-pricing", departments: [{ id: sales.id, name: "DS Sales" }] }]);
  }
  for (const [author, untrusted] of [["U_DS_OUT", false], ["U_DS_MEM", true], ["", false]] as const) {
    const { userSkills } = lists.skillGrantLists(await runGrants(author, untrusted), { clean: false });
    assert.deepEqual(userSkills, [], `${author || "no author"}${untrusted ? " (untrusted)" : ""}`);
  }
  // Clean offers nothing beyond the gateway's own skills, as for every other tier.
  assert.deepEqual(lists.skillGrantLists(await runGrants("U_DS_MEM"), { clean: true }).userSkills, []);
  // Approval lost: no standing, no skills; restored: back on the next turn.
  await setUser("U_DS_MEM", { approved: false });
  assert.deepEqual(lists.skillGrantLists(await runGrants("U_DS_MEM"), { clean: false }).userSkills, []);
  assert.deepEqual(lists.skillGrantLists(await runGrants("29:ds-mem-teams"), { clean: false }).userSkills, [], "nor through the linked account");
  await setUser("U_DS_MEM", { approved: true });
  // Removed from the department: gone on the next turn.
  await departments.setDepartmentSkills(sales.id, { active: [], available: ["ds-style"] }, ADMIN_BY);
  assert.deepEqual(lists.skillGrantLists(await runGrants("U_DS_MEM"), { clean: false }).userSkills, []);
});

test("a department skill that is someone's personal skill, or requires one, is skipped and named with its department", async () => {
  await reset();
  // Stored before it became personal (a skill already in the list is never re-validated).
  catalog.putSkillRevision({ files: [md("ds-turned", "made personal later")], ownerKind: "local" });
  await departments.setDepartmentSkills(sales.id, { active: ["ds-turned"] }, ADMIN_BY);
  catalog.setSkillVisibility("ds-turned", "personal");
  const run = await runGrants("U_DS_MEM");
  assert.deepEqual(lists.skillGrantLists(run, { clean: false }).userSkills, []);
  const skipped = run.skippedSkills.find((entry: any) => entry.name === "ds-turned");
  assert.equal(skipped.tier, "department");
  assert.deepEqual(skipped.departments, [{ id: sales.id, name: "DS Sales" }]);
  const warning = grants.skippedSkillGrantsWarning(run.skippedSkills);
  assert.match(warning, /DS Sales/);
  assert.doesNotMatch(warning, /your personal/i);
  catalog.setSkillVisibility("ds-turned", "org");
  await reset();
});

test("an available skill is the person's to switch on, and lapses — kept, not loaded, named — when no department offers it", async () => {
  await departments.setDepartmentSkills(sales.id, { available: ["ds-hidden"] }, ADMIN_BY);
  await setUser("U_DS_MEM", { skills: [], departmentSkillGrants: [] });
  // The personal picker offers it, badged with the department, though it is hidden from everyone else.
  const picker = await userSettings.personalSkillPicker("U_DS_MEM", false);
  const option = picker.options.find((entry: any) => entry.key === "ds-hidden");
  assert.deepEqual([option.viaDepartment, option.departments], [true, ["DS Sales"]]);
  assert.equal((await userSettings.personalSkillPicker("U_DS_OUT", false)).options.some((entry: any) => entry.key === "ds-hidden"), false);
  await authoring.grantSkillsToUser("U_DS_MEM", ["ds-hidden"], { throughDepartment: userSettings.addedThroughDepartment(picker, ["ds-hidden"]) });
  assert.deepEqual((await getUser("U_DS_MEM")).departmentSkillGrants, ["ds-hidden"]);
  assert.ok(lists.skillGrantLists(await runGrants("U_DS_MEM"), { clean: false }).userSkills.includes("ds-hidden"));

  // No department offers it now: kept on the record, not loaded, named.
  await reset();
  const run = await runGrants("U_DS_MEM");
  assert.equal(lists.skillGrantLists(run, { clean: false }).userSkills.includes("ds-hidden"), false);
  assert.deepEqual((await getUser("U_DS_MEM")).skills, ["ds-hidden"]);
  assert.ok(run.skippedSkills.some((entry: any) => entry.name === "ds-hidden" && entry.reason === "department-unavailable"));
  assert.match(grants.skippedSkillGrantsWarning(run.skippedSkills), /ds-hidden/);
  const mineView = await view.personalSkillsView("U_DS_MEM", false);
  assert.deepEqual(mineView.lapsed, ["ds-hidden"]);
  // Offered again: it loads again, with nothing for the person to do.
  await departments.setDepartmentSkills(sales.id, { available: ["ds-hidden"] }, ADMIN_BY);
  assert.ok(lists.skillGrantLists(await runGrants("U_DS_MEM"), { clean: false }).userSkills.includes("ds-hidden"));
  // A grant an admin made is never marked, so it never lapses.
  await authoring.grantSkillsToUser("U_DS_OUT", ["ds-hidden"]);
  assert.deepEqual((await getUser("U_DS_OUT")).departmentSkillGrants || [], []);
  assert.ok(lists.skillGrantLists(await runGrants("U_DS_OUT"), { clean: false }).userSkills.includes("ds-hidden"));
  await authoring.revokeSkillsFromUser("U_DS_MEM", ["ds-hidden"]);
  assert.deepEqual((await getUser("U_DS_MEM")).departmentSkillGrants, [], "the marker goes with the grant");
  await authoring.revokeSkillsFromUser("U_DS_OUT", ["ds-hidden"]);
  await reset();
});

test("the person's own view lists department skills with the department, always active ones locked on", async () => {
  await departments.setDepartmentSkills(sales.id, { active: ["ds-style"], available: ["ds-glossary"] }, ADMIN_BY);
  const data = await view.personalSkillsView("U_DS_MEM", false);
  const style = data.skills.find((row: any) => row.key === "ds-style");
  assert.deepEqual([style.selected, style.locked, style.source, style.department], [true, true, "department", "DS Sales"]);
  const glossary = data.skills.find((row: any) => row.key === "ds-glossary");
  assert.deepEqual([glossary.locked, glossary.source, glossary.department], [false, "department-available", "DS Sales"]);
  assert.equal(data.skills.some((row: any) => row.source === "personal" && row.key === "ds-style"), false, "never called personal");
  // Saving the person's own list never stores the department's always active skill as theirs.
  await view.saveSkillSelection({ user: { isAdmin: false } }, "U_DS_MEM", "me", ["ds-glossary"]);
  assert.deepEqual((await getUser("U_DS_MEM")).skills, ["ds-glossary"]);
  await view.saveSkillSelection({ user: { isAdmin: false } }, "U_DS_MEM", "me", []);
  await reset();
});

test("the session offer carries a department skill as the author's own: added mid-session it is offered, removed it is named", async () => {
  await reset();
  const offer = async () => {
    const { sharedSkills, userSkills } = lists.skillGrantLists(await runGrants("U_DS_MEM"), { clean: false });
    return offers.turnSkillOffer({ authorId: "U_DS_MEM", sharedSkills, userSkills, clean: false });
  };
  const first = await offer();
  assert.deepEqual(first.personal, []);
  await departments.setDepartmentSkills(sales.id, { active: ["ds-style"] }, ADMIN_BY);
  const second = await offer();
  assert.deepEqual([second.owner, second.personal], ["U_DS_MEM", ["ds-style"]]);
  const previous = new Map([["U_DS_MEM", second.personal]]);
  assert.equal(offers.withdrawnSkillsPreamble(previous, second), "", "still offered: nothing to say");
  await reset();
  const third = await offer();
  assert.match(offers.withdrawnSkillsPreamble(previous, third), /the skill "ds-style" that this conversation offered earlier has been withdrawn/);
  // Another person's turn in the same session never hears its name.
  assert.doesNotMatch(offers.withdrawnSkillsPreamble(previous, { owner: "U_DS_OUT", shared: [], personal: [] }), /ds-style/);
});

test("the warm pool keeps a department's discoverable skills, and only those, on one content-addressed copy", async () => {
  await departments.setDepartmentSkills(sales.id, { active: ["ds-pricing"] }, ADMIN_BY);
  const run = await runGrants("U_DS_MEM");
  const { userSkills } = lists.skillGrantLists(run, { clean: false });
  assert.equal(lists.stableUserSkillPlugin(run, userSkills), true, "a department's discoverable skill and what it requires");
  // A hidden one, or any personal grant beside it, keeps the per-run copy.
  await departments.setDepartmentSkills(sales.id, { active: ["ds-pricing", "ds-hidden"] }, ADMIN_BY);
  const hidden = await runGrants("U_DS_MEM");
  assert.equal(lists.stableUserSkillPlugin(hidden, lists.skillGrantLists(hidden, { clean: false }).userSkills), false);
  await departments.setDepartmentSkills(sales.id, { active: ["ds-pricing"] }, ADMIN_BY);
  await setUser("U_DS_MEM", { skills: ["ds-style"] });
  const personal = await runGrants("U_DS_MEM");
  assert.equal(lists.stableUserSkillPlugin(personal, lists.skillGrantLists(personal, { clean: false }).userSkills), false);
  await setUser("U_DS_MEM", { skills: [] });
  assert.equal(lists.stableUserSkillPlugin(run, []), false, "nothing of the author's: no copy at all");
  // A requirement that is hidden counts too.
  assert.equal(lists.stableUserSkillPlugin({ department: { skills: ["x"] } }, ["x"], (name: string) => (name === "x" ? { slug: "x", discoverable: true, requires: ["y"] } : { slug: "y", discoverable: false })), false);
  await reset();
});

// ── The gateway tool's department scope ───────────────────────────────────────────────────────

let places: ListingPlace[] = [];
const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");
test("skill_grants at department scope: its manager and an admin change it, a member reads it, anyone else is refused in words", async () => {
  places = await seedToolListing();
  const tools = await departments.createDepartment({ name: "DS Tools" }, ADMIN_BY);
  await departments.setDepartmentPeople(tools.id, { managers: [LISTING_MANAGER], members: [LISTING_MEMBER] }, ADMIN_BY);
  for (const place of places) {
    await departments.setDepartmentSkills(tools.id, { active: [], available: [] }, ADMIN_BY);
    await withGatewayClient({ ...place.channel, authorId: LISTING_MANAGER }, async (client) => {
      const call = (args: Record<string, unknown>) => client.callTool({ name: "skill_grants", arguments: args });
      assert.match(bodyText(await call({ action: "add", scope: "department", slugs: ["ds-style"] })), /Name the department in `department`/);
      assert.match(bodyText(await call({ action: "add", scope: "department", department: "DS Tools", slugs: ["ds-style"] })), /`level: "active"`/);
      assert.match(bodyText(await call({ action: "add", scope: "channel", department: "DS Tools", slugs: ["ds-style"] })), /belong to scope `department` only/);
      const added = bodyText(await call({ action: "add", scope: "department", department: "ds tools", slugs: ["ds-style"], level: "active" }));
      assert.match(added, /\*\*DS Tools\*\* — always active: `ds-style`; available: \(none\)\./, place.platform);
      await call({ action: "add", scope: "department", department: tools.id, slugs: ["ds-glossary"], level: "available" });
      assert.match(bodyText(await call({ action: "add", scope: "department", department: "DS Tools", slugs: ["ds-hidden"], level: "available" })), /🚫 “ds-hidden” is not a catalog skill you can choose/);
      assert.match(bodyText(await call({ action: "remove", scope: "department", department: "DS Tools", slugs: ["ds-style"] })), /always active: \(none\); available: `ds-glossary`/);
    });
    assert.deepEqual((await departments.getDepartment(tools.id))!.availableSkills, ["ds-glossary"]);
    const [row] = skillEvents();
    assert.deepEqual([row.source, row.via, row.userId], ["gateway-mcp", "gateway-mcp", LISTING_MANAGER]);
    // A member reads it; a member changing it, and someone in another department, are refused.
    await withGatewayClient({ ...place.channel, authorId: LISTING_MEMBER }, async (client) => {
      assert.match(bodyText(await client.callTool({ name: "skill_grants", arguments: { action: "show", department: "DS Tools" } })), /\*\*DS Tools\*\* — always active: \(none\); available: `ds-glossary`/);
      assert.match(bodyText(await client.callTool({ name: "skill_grants", arguments: { action: "add", scope: "department", department: "DS Tools", slugs: ["ds-style"], level: "active" } })),
        /You cannot choose skills for a department named "DS Tools": only its managers and organization admins can\./);
      assert.match(bodyText(await client.callTool({ name: "skill_grants", arguments: { action: "show", department: "DS Sales" } })), /No department named "DS Sales" that you are in or manage\./);
    });
    // An admin who is in no department may change it.
    await withGatewayClient({ ...place.channel, authorId: LISTING_ADMIN }, async (client) => {
      assert.match(bodyText(await client.callTool({ name: "skill_grants", arguments: { action: "add", scope: "department", department: "DS Tools", slugs: ["ds-hidden"], level: "active" } })), /always active: `ds-hidden`/);
    });
    assert.deepEqual((await departments.getDepartment(tools.id))!.activeSkills, ["ds-hidden"], place.platform);
  }
  // The member's own show names the department where it lists their skills.
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_MEMBER }, async (client) => {
    assert.match(bodyText(await client.callTool({ name: "skill_grants", arguments: { action: "show" } })), /always active for you from your department DS Tools/);
  });
});

test("the HTTP run API principal is refused at department scope and nothing is written", async () => {
  const { API_PRINCIPAL } = await import("../src/config/api-principal.js");
  const tools = (await departments.listDepartments()).find((entry) => entry.name === "DS Tools")!;
  const before = await departments.getDepartment(tools.id);
  await withGatewayClient({ ...places[0].channel, authorId: API_PRINCIPAL }, async (client) => {
    const answer = bodyText(await client.callTool({ name: "skill_grants", arguments: { action: "add", scope: "department", department: "DS Tools", slugs: ["ds-style"], level: "active" } }));
    assert.match(answer, /Department skills are chosen by a person/);
  });
  assert.deepEqual(await departments.getDepartment(tools.id), before);
});

// ── The Activity door ─────────────────────────────────────────────────────────────────────────

const sessions = new Map<string, { ownerId: string }>();
const page = {
  context: async (req: any) => {
    const session = sessions.get(String(req.headers["x-session"] || ""));
    if (!session) throw Object.assign(new Error("no session"), { status: 401 });
    return { session, client: null };
  },
  csrfOk: (req: any) => req.headers["x-cg-csrf"] === "token",
  unavailable: (res: any, status = 503) => res.status(status).json({ error: "unavailable" }),
};
sessions.set("mgr", { ownerId: "U_DS_MGR" });
sessions.set("mem", { ownerId: "U_DS_MEM" });
sessions.set("admin", { ownerId: "U_DS_ADMIN" });
const app = express();
app.use(express.json());
app.use("/activity/:id/api/departments", activityDepartments(page));
const server: Server = await new Promise((resolve) => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/activity/a1/api/departments`;
after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
async function call(method: string, route: string, session: string, { body, csrf = true }: { body?: unknown; csrf?: boolean } = {}) {
  const headers: Record<string, string> = { "x-session": session };
  if (csrf) headers["x-cg-csrf"] = "token";
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${route}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, json: await response.json().catch(() => null), cache: response.headers.get("cache-control") };
}

test("Activity: a manager lists and saves their department's skills; the write needs the session's CSRF token", async () => {
  await reset();
  const listed = await call("GET", "/", "mgr");
  assert.deepEqual([listed.status, listed.cache, listed.json], [200, "no-store", { departments: [{ id: sales.id, name: "DS Sales" }] }]);
  const shown = await call("GET", `/${sales.id}/skills`, "mgr");
  assert.equal(shown.status, 200);
  assert.deepEqual(shown.json.department, { id: sales.id, name: "DS Sales" });
  assert.ok(shown.json.skills.some((row: any) => row.key === "ds-style" && row.level === "off"));
  assert.equal(shown.json.skills.some((row: any) => row.key === "ds-hidden"), false, "a manager is offered what they can see");

  const unsigned = await call("POST", `/${sales.id}/skills`, "mgr", { body: { active: ["ds-style"] }, csrf: false });
  assert.equal(unsigned.status, 403);
  assert.deepEqual((await departments.getDepartment(sales.id))!.activeSkills, []);
  const saved = await call("POST", `/${sales.id}/skills`, "mgr", { body: { active: ["ds-style"], available: ["ds-glossary"] } });
  assert.deepEqual([saved.status, saved.json.department], [200, { id: sales.id, name: "DS Sales" }]);
  assert.match(saved.json.notice, /DS Sales’s skills are saved/);
  assert.equal(skillEvents()[0].via, "activity_skills");
  const refused = await call("POST", `/${sales.id}/skills`, "mgr", { body: { active: ["ds-hidden"] } });
  assert.deepEqual([refused.status, refused.json.error], [400, "“ds-hidden” is not a catalog skill you can choose for a department."]);
});

test("Activity: a member and a manager of another department see nothing of it; no session is refused", async () => {
  assert.deepEqual((await call("GET", "/", "mem")).json, { departments: [] }, "a person who manages nothing sees nothing new");
  for (const session of ["mem"]) {
    assert.equal((await call("GET", `/${sales.id}/skills`, session)).status, 403);
    const write = await call("POST", `/${sales.id}/skills`, session, { body: { active: [] } });
    assert.deepEqual([write.status, write.json.error], [403, "Only this department's managers or an organization admin can choose its skills."]);
  }
  sessions.set("other", { ownerId: "U_DS_OUT" });
  assert.equal((await call("GET", `/${sales.id}/skills`, "other")).status, 403);
  assert.equal((await call("GET", "/not-an-id/skills", "mgr")).status, 403);
  // Authority before existence: anyone who may not choose gets 403 for an unknown id too; an admin gets 404.
  for (const session of ["mgr", "mem", "other"]) {
    assert.equal((await call("GET", "/dep-000000000000/skills", session)).status, 403, session);
    const write = await call("POST", "/dep-000000000000/skills", session, { body: { active: [] } });
    assert.deepEqual([write.status, write.json.error], [403, "Only this department's managers or an organization admin can choose its skills."], session);
  }
  for (const id of ["dep-000000000000", "not-an-id"]) {
    assert.deepEqual(await call("GET", `/${id}/skills`, "admin").then((r) => [r.status, r.json.error]), [404, "There is no such department. It may have been deleted; reload the page."], id);
    assert.equal((await call("POST", `/${id}/skills`, "admin", { body: { active: [] } })).status, 404, id);
  }
  assert.equal((await call("GET", "/", "nobody")).status, 401);
  assert.equal((await call("POST", `/${sales.id}/skills`, "nobody", { body: {} })).status, 401);
  // An admin who manages nothing gets no list, but may open a department by its id (the admin rule).
  assert.deepEqual((await call("GET", "/", "admin")).json, { departments: [] });
  assert.ok((await call("GET", `/${sales.id}/skills`, "admin")).json.skills.some((row: any) => row.key === "ds-hidden"));
  // The manager is moved out between reading and saving: the save is refused.
  await departments.setDepartmentPeople(sales.id, { managers: [], members: ["U_DS_MEM"] }, ADMIN_BY);
  assert.equal((await call("POST", `/${sales.id}/skills`, "mgr", { body: { active: [] } })).status, 403);
  await departments.setDepartmentPeople(sales.id, { managers: ["U_DS_MGR"], members: ["U_DS_MEM"] }, ADMIN_BY);
  assert.deepEqual((await departments.getDepartment(sales.id))!.activeSkills, ["ds-style"], "nothing was written");
});
