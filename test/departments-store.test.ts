// The rows of departments and their people (src/gateway/departments-store.ts, migration 76):
//   - a department round-trips its name, its JSON data and its times; reads are by name;
//   - the unique name index refuses a second name that differs only in ASCII case;
//   - replacing a department's people keeps a person's first-added time, changes a role in place,
//     removes the people not named, and writes nothing for a department that does not exist;
//   - the role CHECK refuses anything but manager and member;
//   - deleting a department deletes its people's rows (ON DELETE CASCADE) and no other's;
//   - memberships are read for a set of accounts across departments.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const store = await import("../src/gateway/departments-store.ts");

test("a department round-trips its name, data and times, and reads come by name", () => {
  store.insertDepartment({ id: "dep-000000000001", name: "zeta crew", data: { activeSkills: ["a"], later: { x: 1 } } }, 1000);
  store.insertDepartment({ id: "dep-000000000002", name: "Alpha" }, 2000);
  const one = store.readDepartment("dep-000000000001");
  assert.deepEqual(one, { id: "dep-000000000001", name: "zeta crew", data: { activeSkills: ["a"], later: { x: 1 } }, createdMs: 1000, updatedMs: 1000 });
  assert.deepEqual(store.readDepartment("dep-000000000002")?.data, {});
  assert.equal(store.readDepartment("dep-ffffffffffff"), null);
  assert.deepEqual(store.readDepartments().map((row) => row.name), ["Alpha", "zeta crew"]);
  // A hand-broken data blob reads as empty rather than failing every listing.
  getDb().prepare("UPDATE departments SET data = 'not json' WHERE id = ?").run("dep-000000000002");
  assert.deepEqual(store.readDepartment("dep-000000000002")?.data, {});
});

test("the name index refuses a name that differs only in ASCII case", () => {
  assert.throws(() => store.insertDepartment({ id: "dep-000000000003", name: "ALPHA" }), /UNIQUE/);
  assert.throws(() => store.renameDepartmentRow("dep-000000000001", "alpha"), /UNIQUE/);
  assert.equal(store.readDepartment("dep-000000000001")?.name, "zeta crew");
});

test("renaming touches the name and the update time only", () => {
  assert.equal(store.renameDepartmentRow("dep-000000000001", "Zeta crew", 5000), true);
  const row = store.readDepartment("dep-000000000001")!;
  assert.deepEqual([row.name, row.createdMs, row.updatedMs, row.data.later], ["Zeta crew", 1000, 5000, { x: 1 }]);
  assert.equal(store.renameDepartmentRow("dep-ffffffffffff", "Nobody"), false);
});

test("replacing people keeps first-added times, changes roles in place and removes the rest", () => {
  const id = "dep-000000000001";
  assert.equal(store.replaceDepartmentMembers(id, [{ userId: "U1", role: "manager" }, { userId: "U2", role: "member" }, { userId: "U3", role: "member" }], 100), true);
  assert.deepEqual(store.readDepartmentMembers(id).map((row) => [row.userId, row.role, row.addedMs]), [["U1", "manager", 100], ["U2", "member", 100], ["U3", "member", 100]]);
  assert.equal(store.readDepartment(id)?.updatedMs, 100);

  assert.equal(store.replaceDepartmentMembers(id, [{ userId: "U2", role: "manager" }, { userId: "U1", role: "manager" }, { userId: "U4", role: "member" }], 200), true);
  assert.deepEqual(store.readDepartmentMembers(id).map((row) => [row.userId, row.role, row.addedMs]), [["U1", "manager", 100], ["U2", "manager", 100], ["U4", "member", 200]]);

  // A department that does not exist gets no rows.
  assert.equal(store.replaceDepartmentMembers("dep-ffffffffffff", [{ userId: "U9", role: "member" }], 300), false);
  assert.deepEqual(store.readMembershipsOf(["U9"]), []);
});

test("the role CHECK refuses anything but manager and member", () => {
  assert.throws(() => store.replaceDepartmentMembers("dep-000000000001", [{ userId: "U5", role: "owner" as never }]), /CHECK/);
  // The failed transaction left the stored people as they were.
  assert.deepEqual(store.readDepartmentMembers("dep-000000000001").map((row) => row.userId), ["U1", "U2", "U4"]);
});

test("memberships are read for a set of accounts across departments", () => {
  store.replaceDepartmentMembers("dep-000000000002", [{ userId: "U1", role: "member" }, { userId: "U7", role: "manager" }], 400);
  const rows = store.readMembershipsOf(["U1", "U7", "U1", "", "nobody"]);
  assert.deepEqual(rows.map((row) => [row.departmentId, row.userId, row.role]),
    [["dep-000000000001", "U1", "manager"], ["dep-000000000002", "U1", "member"], ["dep-000000000002", "U7", "manager"]]);
  assert.deepEqual(store.readMembershipsOf([]), []);
  assert.equal(store.readDepartmentMembers().length, 5);
});

test("deleting a department deletes its people's rows and nobody else's", () => {
  assert.equal(store.deleteDepartmentRow("dep-000000000001"), true);
  assert.equal(store.deleteDepartmentRow("dep-000000000001"), false);
  assert.equal(store.readDepartment("dep-000000000001"), null);
  assert.deepEqual(store.readDepartmentMembers("dep-000000000001"), []);
  assert.deepEqual(store.readDepartmentMembers().map((row) => [row.departmentId, row.userId]), [["dep-000000000002", "U1"], ["dep-000000000002", "U7"]]);
});
