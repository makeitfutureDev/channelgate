// Departments' logic (src/gateway/departments.ts over departments-store.ts):
//   - names: trimmed, 1–80 characters, no control characters or line breaks, unique without regard
//     to case in any script; a rename to the same name changes nothing;
//   - people: an id in both lists is a manager; a person newly added must be an approved user or an
//     admin, someone already in the department may stay after losing approval; at most 500 people;
//     a change that moves nobody writes nothing;
//   - every write is audited with ids only (actor, source) and announced as a `department` change;
//     deleting a department removes its people's places and nobody's user record;
//   - the standing helpers read live: departmentsOf / managedDepartments count linked accounts on
//     other chat systems, only while the asking account is approved or an admin; a person who
//     loses approval, or a link that is removed, loses the standing at the next question;
//   - departmentAuthority: a current manager over a current manager or member of the same
//     department, never over themself or their own linked account, never for someone unapproved.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { setUser, getUser } = await import("../src/config/store.js");
const { readEvents } = await import("../src/util/logger.js");
const { onConfigChange } = await import("../src/config/change-events.js");
const { getDb } = await import("../src/db/index.js");
const departments = await import("../src/gateway/departments.ts");
const { DepartmentError } = departments;

const BY = { actor: "admin:acct-1", source: "admin-ui", userId: "U_ADMIN" };
const events = (prefix = "department_") => readEvents({ limit: 500 }).filter((event: any) => String(event.event).startsWith(prefix));
const refusal = (code: string, pattern?: RegExp) => (error: unknown) => {
  assert.ok(error instanceof DepartmentError, `a DepartmentError, got ${error}`);
  assert.equal((error as InstanceType<typeof DepartmentError>).code, code);
  if (pattern) assert.match((error as Error).message, pattern);
  return true;
};
const changes: any[] = [];
onConfigChange((change: any) => { if (change.kind === "department") changes.push(change); });
const tick = () => new Promise((resolve) => setImmediate(resolve));

// People on three chat systems: a Slack-shaped main account with a linked Teams account, a Google
// Chat account, an admin, an unapproved person and someone with no record at all.
await setUser("U_ADMIN", { name: "Ada Admin", isAdmin: true });
await setUser("U_MAIN", { name: "Mia Main", approved: true });
await setUser("29:mia-teams", { name: "Mia on Teams", approved: true, platform: "msteams" });
await setUser("U_MAIN", { activityIdentities: ["29:mia-teams"] });
await setUser("users/1234567890", { name: "Gus Chat", approved: true, platform: "googlechat" });
await setUser("U_BOB", { name: "Bob", approved: true });
await setUser("U_CARL", { name: "Carl", approved: true });
await setUser("U_PENDING", { name: "Pending Pat", approved: false });

test("a name is trimmed, bounded and free of control characters", async () => {
  for (const name of [undefined, 42, "", "   ", "a".repeat(81), "Line\nbreak", "Tab\there", "Bell\u0007", "Para graph"]) {
    await assert.rejects(departments.createDepartment({ name }, BY), refusal("invalid"), JSON.stringify(name));
  }
  const long = await departments.createDepartment({ name: `  ${"é".repeat(80)}  ` }, BY);
  assert.equal(long.name, "é".repeat(80));
  await departments.deleteDepartment(long.id, BY);
});

test("create answers an empty department and audits it; names are unique in any case", async () => {
  const before = events().length;
  const sales = await departments.createDepartment({ name: "  Sales " }, BY);
  assert.match(sales.id, /^dep-[0-9a-f]{12}$/);
  assert.deepEqual({ ...sales, createdMs: 0, updatedMs: 0 }, {
    id: sales.id, name: "Sales", managers: [], members: [], activeSkills: [], availableSkills: [], createdMs: 0, updatedMs: 0,
  });
  await assert.rejects(departments.createDepartment({ name: "SALES" }, BY), refusal("duplicate", /already a department named “Sales”/));
  await departments.createDepartment({ name: "Ärzte" }, BY);
  // SQLite's NOCASE folds ASCII only; the logic's own check covers every script.
  await assert.rejects(departments.createDepartment({ name: "ärzte" }, BY), refusal("duplicate"));
  const created = events().slice(0, events().length - before);
  assert.deepEqual(created.map((event: any) => [event.event, event.name]).reverse(), [["department_created", "Sales"], ["department_created", "Ärzte"]]);
  const row: any = created.at(-1);
  assert.deepEqual([row.department, row.actor, row.author, row.userId, row.source], [sales.id, "admin:acct-1", "admin:acct-1", "U_ADMIN", "admin-ui"]);
  await tick();
  assert.ok(changes.some((change) => change.departmentId === sales.id));
});

test("rename: the same name changes nothing, a new case of its own name is allowed, a taken name is refused", async () => {
  const [sales] = (await departments.listDepartments()).filter((entry) => entry.name === "Sales");
  const before = events("department_renamed").length;
  assert.equal((await departments.renameDepartment(sales.id, " Sales ", BY)).name, "Sales");
  assert.equal(events("department_renamed").length, before, "no audit row for a rename to the same name");
  assert.equal((await departments.renameDepartment(sales.id, "SALES", BY)).name, "SALES");
  await assert.rejects(departments.renameDepartment(sales.id, "ÄRZTE", BY), refusal("duplicate"));
  await assert.rejects(departments.renameDepartment(sales.id, "", BY), refusal("invalid"));
  for (const id of ["dep-ffffffffffff", "nonsense", "", "../x"]) await assert.rejects(departments.renameDepartment(id, "X", BY), refusal("not-found"));
  const renamed = await departments.renameDepartment(sales.id, "Sales", BY);
  assert.equal(renamed.name, "Sales");
  const [last]: any[] = events("department_renamed");
  assert.deepEqual([last.department, last.name, last.from, last.source], [sales.id, "Sales", "SALES", "admin-ui"]);
});

test("people: both lists replaced, an id in both is a manager, names and standing listed", async () => {
  const [sales] = (await departments.listDepartments()).filter((entry) => entry.name === "Sales");
  const before = events("department_people_changed").length;
  const saved = await departments.setDepartmentPeople(sales.id, {
    managers: ["U_MAIN", "U_BOB"],
    members: ["U_BOB", "users/1234567890", "U_CARL", "U_ADMIN"],
  }, BY);
  assert.deepEqual(saved.managers.map((person) => [person.id, person.name, person.standing]), [["U_BOB", "Bob", true], ["U_MAIN", "Mia Main", true]]);
  assert.deepEqual(saved.members.map((person) => person.name), ["Ada Admin", "Carl", "Gus Chat"]);
  const [row]: any[] = events("department_people_changed");
  assert.equal(events("department_people_changed").length, before + 1);
  assert.deepEqual([row.department, row.name, row.actor, row.source], [sales.id, "Sales", "admin:acct-1", "admin-ui"]);
  assert.deepEqual([...row.managersAdded].sort(), ["U_BOB", "U_MAIN"]);
  assert.deepEqual([...row.membersAdded].sort(), ["U_ADMIN", "U_CARL", "users/1234567890"]);
  assert.deepEqual([row.managersRemoved, row.membersRemoved], [[], []]);

  // The same lists again move nobody: no write, no audit row.
  const updated = saved.updatedMs;
  await departments.setDepartmentPeople(sales.id, { managers: ["U_BOB", "U_MAIN"], members: ["U_ADMIN", "U_CARL", "users/1234567890"] }, BY);
  assert.equal(events("department_people_changed").length, before + 1);
  assert.equal((await departments.getDepartment(sales.id))?.updatedMs, updated);

  // Bob becomes a member, Carl leaves: one row says each move.
  await departments.setDepartmentPeople(sales.id, { managers: ["U_MAIN"], members: ["U_BOB", "U_ADMIN", "users/1234567890"] }, BY);
  const [moved]: any[] = events("department_people_changed");
  assert.deepEqual([moved.managersAdded, moved.managersRemoved, moved.membersAdded, moved.membersRemoved], [[], ["U_BOB"], ["U_BOB"], ["U_CARL"]]);
});

test("people: only approved users and admins can be added; someone already in may stay unapproved", async () => {
  const [sales] = (await departments.listDepartments()).filter((entry) => entry.name === "Sales");
  const stored = (await departments.getDepartment(sales.id))!;
  const keep = { managers: stored.managers.map((person) => person.id), members: stored.members.map((person) => person.id) };
  await assert.rejects(departments.setDepartmentPeople(sales.id, { ...keep, members: [...keep.members, "U_PENDING", "U_NOBODY"] }, BY),
    refusal("unknown-user", /U_PENDING, U_NOBODY/));
  assert.deepEqual((await departments.getDepartment(sales.id))!.members.map((person) => person.id), stored.members.map((person) => person.id), "nothing written");

  // Gus loses approval: the department keeps him (without standing), and the next edit still saves.
  await setUser("users/1234567890", { approved: false });
  const listed = (await departments.getDepartment(sales.id))!;
  assert.equal(listed.members.find((person) => person.id === "users/1234567890")?.standing, false);
  const next = await departments.setDepartmentPeople(sales.id, { managers: keep.managers, members: [...keep.members, "U_CARL"] }, BY);
  assert.ok(next.members.some((person) => person.id === "users/1234567890"));
  // ... and he may change role while he stays, but cannot be added anywhere new.
  await departments.setDepartmentPeople(sales.id, { managers: [...keep.managers, "users/1234567890"], members: keep.members.filter((id) => id !== "users/1234567890") }, BY);
  const other = await departments.createDepartment({ name: "Other" }, BY);
  await assert.rejects(departments.setDepartmentPeople(other.id, { members: ["users/1234567890"] }, BY), refusal("unknown-user"));
  await setUser("users/1234567890", { approved: true });
  await departments.setDepartmentPeople(sales.id, keep, BY);
  await departments.deleteDepartment(other.id, BY);
});

test("people: lists must be lists of ids, at most 500 people, and the department must exist", async () => {
  const [sales] = (await departments.listDepartments()).filter((entry) => entry.name === "Sales");
  for (const input of [{ managers: "U_BOB" }, { members: [42] }, { members: [""] }, { members: [" U_BOB"] }, { members: ["x".repeat(257)] }, { managers: { a: 1 } }]) {
    await assert.rejects(departments.setDepartmentPeople(sales.id, input, BY), refusal("invalid"), JSON.stringify(input));
  }
  const many = Array.from({ length: 501 }, (_, index) => `U_MANY_${index}`);
  await assert.rejects(departments.setDepartmentPeople(sales.id, { members: many }, BY), refusal("invalid", /at most 500/));
  await assert.rejects(departments.setDepartmentPeople("dep-ffffffffffff", { members: ["U_BOB"] }, BY), refusal("not-found"));
  // Missing lists are empty ones.
  const temp = await departments.createDepartment({ name: "Temp" }, BY);
  assert.deepEqual((await departments.setDepartmentPeople(temp.id, {}, BY)).managers, []);
  await departments.deleteDepartment(temp.id, BY);
});

test("the skills a department carries are read from its data and default to none", async () => {
  const lab = await departments.createDepartment({ name: "Lab" }, BY);
  getDb().prepare("UPDATE departments SET data = ? WHERE id = ?").run(JSON.stringify({ activeSkills: ["deploy", 7], availableSkills: ["review"], later: true }), lab.id);
  const read = (await departments.getDepartment(lab.id))!;
  assert.deepEqual([read.activeSkills, read.availableSkills], [["deploy"], ["review"]]);
  // A rename and a change of people leave the data as stored.
  await departments.renameDepartment(lab.id, "Lab 2", BY);
  await departments.setDepartmentPeople(lab.id, { members: ["U_BOB"] }, BY);
  assert.deepEqual(JSON.parse((getDb().prepare("SELECT data FROM departments WHERE id = ?").get(lab.id) as any).data),
    { activeSkills: ["deploy", 7], availableSkills: ["review"], later: true });
  await departments.deleteDepartment(lab.id, BY);
});

test("departmentsOf and managedDepartments count linked accounts, live", async () => {
  const [sales] = (await departments.listDepartments()).filter((entry) => entry.name === "Sales");
  const support = await departments.createDepartment({ name: "Support" }, BY);
  // Mia manages Sales under her main account and is a member of Support under her Teams account.
  await departments.setDepartmentPeople(support.id, { managers: ["U_CARL"], members: ["29:mia-teams", "U_BOB"] }, BY);

  const expected = [{ id: sales.id, name: "Sales", role: "manager" }, { id: support.id, name: "Support", role: "member" }];
  assert.deepEqual(await departments.departmentsOf("U_MAIN"), expected);
  assert.deepEqual(await departments.departmentsOf("29:mia-teams"), expected, "asked from the linked account: the same standing");
  assert.deepEqual(await departments.managedDepartments("29:mia-teams"), [expected[0]]);
  assert.deepEqual(await departments.departmentsOf("U_BOB"), [{ id: sales.id, name: "Sales", role: "member" }, { id: support.id, name: "Support", role: "member" }]);
  assert.deepEqual(await departments.managedDepartments("U_BOB"), []);
  assert.deepEqual(await departments.departmentsOf("U_ADMIN"), [{ id: sales.id, name: "Sales", role: "member" }]);
  for (const nobody of ["", "U_NOBODY", "U_PENDING", undefined as never]) assert.deepEqual(await departments.departmentsOf(nobody), []);

  // Both accounts in the same department: the stronger role counts.
  await departments.setDepartmentPeople(support.id, { managers: ["U_CARL", "U_MAIN"], members: ["29:mia-teams", "U_BOB"] }, BY);
  assert.equal((await departments.departmentsOf("29:mia-teams")).find((entry) => entry.id === support.id)?.role, "manager");
  await departments.setDepartmentPeople(support.id, { managers: ["U_CARL"], members: ["29:mia-teams", "U_BOB"] }, BY);

  // The link is removed: each account keeps only what it is named under.
  await setUser("U_MAIN", { activityIdentities: [] });
  assert.deepEqual(await departments.departmentsOf("U_MAIN"), [expected[0]]);
  assert.deepEqual(await departments.departmentsOf("29:mia-teams"), [expected[1]]);
  await setUser("U_MAIN", { activityIdentities: ["29:mia-teams"] });

  // The main account loses approval: it stands nowhere, and the Teams account no longer reaches it.
  await setUser("U_MAIN", { approved: false });
  assert.deepEqual(await departments.departmentsOf("U_MAIN"), []);
  assert.deepEqual(await departments.departmentsOf("29:mia-teams"), [expected[1]]);
  await setUser("U_MAIN", { approved: true });
  assert.deepEqual(await departments.departmentsOf("U_MAIN"), expected, "approved again: standing is back at once");
  assert.equal((await getUser("U_MAIN"))?.approved, true);
});

test("departmentAuthority: a current manager over the department's other people, never over themself", async () => {
  const all = await departments.listDepartments();
  const sales = all.find((entry) => entry.name === "Sales")!;
  const support = all.find((entry) => entry.name === "Support")!;
  const sales$ = { id: sales.id, name: "Sales" };
  assert.deepEqual(await departments.departmentAuthority("U_MAIN", "U_BOB"), sales$);
  assert.deepEqual(await departments.departmentAuthority("U_MAIN", "users/1234567890"), sales$);
  assert.deepEqual(await departments.departmentAuthority("29:mia-teams", "U_ADMIN"), sales$, "from the manager's linked account");
  // Carl manages Support, where Mia is a member through her Teams account: asked by either of her accounts.
  assert.deepEqual(await departments.departmentAuthority("U_CARL", "U_MAIN"), { id: support.id, name: "Support" });
  assert.deepEqual(await departments.departmentAuthority("U_CARL", "29:mia-teams"), { id: support.id, name: "Support" });
  // A member has no authority over a manager or another member.
  assert.equal(await departments.departmentAuthority("U_BOB", "U_MAIN"), null);
  assert.equal(await departments.departmentAuthority("U_BOB", "U_ADMIN"), null);
  // Not in a department the manager manages.
  assert.equal(await departments.departmentAuthority("U_CARL", "U_ADMIN"), null);
  // Never over themself, nor their own linked account.
  assert.equal(await departments.departmentAuthority("U_MAIN", "U_MAIN"), null);
  assert.equal(await departments.departmentAuthority("U_MAIN", "29:mia-teams"), null);
  assert.equal(await departments.departmentAuthority("29:mia-teams", "U_MAIN"), null);
  for (const [a, b] of [["", "U_BOB"], ["U_MAIN", ""], ["U_NOBODY", "U_BOB"], ["U_MAIN", "U_NOBODY"]]) assert.equal(await departments.departmentAuthority(a, b), null);

  // A co-manager counts as one of the department's people.
  await departments.setDepartmentPeople(sales.id, { managers: ["U_MAIN", "U_CARL"], members: ["U_BOB", "U_ADMIN", "users/1234567890"] }, BY);
  assert.deepEqual(await departments.departmentAuthority("U_CARL", "U_BOB"), sales$, "the first department by name");
  assert.deepEqual(await departments.departmentAuthority("U_MAIN", "U_CARL"), sales$);

  // Either side losing approval ends it at once; approval back restores it.
  await setUser("U_BOB", { approved: false });
  assert.equal(await departments.departmentAuthority("U_MAIN", "U_BOB"), null);
  await setUser("U_BOB", { approved: true });
  await setUser("U_MAIN", { approved: false });
  assert.equal(await departments.departmentAuthority("U_MAIN", "U_BOB"), null);
  assert.equal(await departments.departmentAuthority("29:mia-teams", "U_BOB"), null, "the linked account no longer reaches the main account's managing");
  await setUser("U_MAIN", { approved: true });

  // Taken off the department: ends at once.
  await departments.setDepartmentPeople(sales.id, { managers: ["U_CARL"], members: ["U_BOB", "U_ADMIN", "users/1234567890"] }, BY);
  assert.equal(await departments.departmentAuthority("U_MAIN", "U_BOB"), null);
});

test("delete removes the department and its people's places, audited with the counts; users stay", async () => {
  const support = (await departments.listDepartments()).find((entry) => entry.name === "Support")!;
  const result = await departments.deleteDepartment(support.id, BY);
  assert.deepEqual(result, { id: support.id, name: "Support" });
  const [row]: any[] = events("department_deleted");
  assert.deepEqual([row.department, row.name, row.managers, row.members, row.actor, row.source], [support.id, "Support", 1, 2, "admin:acct-1", "admin-ui"]);
  assert.equal(await departments.getDepartment(support.id), null);
  assert.ok(!(await departments.departmentsOf("U_BOB")).some((entry) => entry.id === support.id));
  assert.ok(await getUser("U_BOB"), "the people are untouched");
  await assert.rejects(departments.deleteDepartment(support.id, BY), refusal("not-found"));
  // No audit row carries anything but ids, names and counts.
  for (const event of events()) {
    for (const [key, value] of Object.entries(event as Record<string, unknown>)) {
      assert.ok(["ts", "event", "channel", "author", "slug", "department", "name", "from", "actor", "userId", "source", "managers", "members",
        "managersAdded", "managersRemoved", "membersAdded", "membersRemoved"].includes(key), `unexpected audit field ${key}=${JSON.stringify(value)}`);
    }
  }
});
