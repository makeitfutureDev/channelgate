// Admin → Departments' pure rules, in Node (ui/admin-pages/departments/model.ts): reading the
// listing and a change answer (an older or partial answer reads, a broken one throws), the user
// directory the pickers offer (approved users and admins; a person already in a department is
// always shown), a person's chat system next to their name from the shell's labels, the save's
// lists (someone in both is a manager), the local search, the table's words, and a delete
// confirmation that names the department and what goes. The page's audit events read with
// labels in the admin Activity view.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const model = await import("../ui/admin-pages/departments/model.ts");
const events = await import("../ui/views/admin-events.ts");

const person = (id: string, name: string, standing = true) => ({ id, name, standing });
const SALES = {
  id: "dep-000000000001", name: "Sales",
  managers: [person("U_ANN", "Ann")],
  members: [person("U_BEN", "Ben"), person("29:cleo", "Cleo", false)],
  activeSkills: ["deploy"], availableSkills: [], createdMs: 1, updatedMs: 2,
};
const EMPTY = { ...SALES, id: "dep-000000000002", name: "Legal", managers: [], members: [], activeSkills: [] };

test("the listing and a change answer read, partial ones too, broken ones throw", () => {
  assert.deepEqual(model.readDepartments({ departments: [SALES] }), [SALES]);
  const partial = model.readDepartments({ departments: [{ id: "dep-1", managers: [{ id: "U1" }, { name: "no id" }], members: "x" }, null, { name: "no id" }] });
  assert.deepEqual(partial, [{ id: "dep-1", name: "dep-1", managers: [{ id: "U1", name: "U1", standing: true }], members: [], activeSkills: [], availableSkills: [], createdMs: 0, updatedMs: 0 }]);
  assert.throws(() => model.readDepartments({}), TypeError);
  assert.throws(() => model.readDepartments(null), TypeError);
  assert.deepEqual(model.readChange({ ok: true, department: SALES }), SALES);
  assert.throws(() => model.readChange({ ok: true }), TypeError);
});

test("the pickers offer approved users and admins, named with their chat system", () => {
  const directory = model.readPeopleDirectory({ users: {
    U_ANN: { name: "Ann", approved: true, activityPlatform: "" },
    U_ADA: { name: "Ada", isAdmin: true, approved: false },
    "29:cleo": { name: "Cleo", approved: false, activityPlatform: "msteams" },
    U_NEW: { name: "", approved: false },
    broken: "not a record",
  } });
  assert.deepEqual(Object.keys(directory).sort(), ["29:cleo", "U_ADA", "U_ANN", "U_NEW"]);
  const eligible = model.eligibleId(directory);
  assert.deepEqual(["U_ANN", "U_ADA", "29:cleo", "U_NEW", "U_GONE"].map(eligible), [true, true, false, false, false]);
  const label = (platform: string) => (platform ? `System ${platform}` : "");
  assert.equal(model.pickerName("29:cleo", directory["29:cleo"], label), "Cleo · System msteams");
  assert.equal(model.pickerName("U_ANN", directory.U_ANN, label), "Ann", "the main chat system carries no label");
  assert.equal(model.pickerName("U_NEW", directory.U_NEW), "U_NEW");
  // Someone of the department the directory no longer lists keeps the department's name for them.
  const gone = { ...SALES, members: [...SALES.members, person("U_GONE", "Gone Person", false)] };
  const users = model.pickerUsers(directory, gone, label);
  assert.deepEqual(users["U_GONE"], { name: "Gone Person" });
  assert.deepEqual(users["29:cleo"], { name: "Cleo · System msteams" });
  assert.throws(() => model.readPeopleDirectory({}), TypeError);
});

test("a save sends someone chosen in both lists as a manager, once", () => {
  assert.deepEqual(model.peopleChange(["U_ANN", "U_BEN", "U_ANN"], ["U_BEN", "U_CAL", "U_CAL"]), { managers: ["U_ANN", "U_BEN"], members: ["U_CAL"] });
  assert.equal(model.samePeople(["a", "b"], ["b", "a"]), true);
  assert.equal(model.samePeople(["a"], ["a", "b"]), false);
  assert.equal(model.samePeople(["a", "a"], ["a"]), true);
});

test("the search matches a department's name and its people's names and ids", () => {
  const list = [SALES, EMPTY];
  assert.deepEqual(model.filterDepartments(list, "").map((entry) => entry.name), ["Sales", "Legal"]);
  assert.deepEqual(model.filterDepartments(list, " leg ").map((entry) => entry.name), ["Legal"]);
  assert.deepEqual(model.filterDepartments(list, "cleo").map((entry) => entry.name), ["Sales"]);
  assert.deepEqual(model.filterDepartments(list, "29:").map((entry) => entry.name), ["Sales"]);
  assert.deepEqual(model.filterDepartments(list, "nobody"), []);
});

test("the table's words: names with how many more, and who has no standing", () => {
  assert.equal(model.namesPreview([]), "—");
  assert.equal(model.namesPreview([person("1", "A"), person("2", "B")]), "A, B");
  assert.equal(model.namesPreview([person("1", "A"), person("2", "B"), person("3", "C"), person("4", "D"), person("5", "E")]), "A, B, C +2");
  assert.deepEqual(model.withoutStanding(SALES).map((entry) => entry.id), ["29:cleo"]);
  assert.equal(model.plural(1, "member"), "1 member");
  assert.equal(model.plural(0, "member"), "0 members");
});

test("the delete confirmation names the department and what goes with it", () => {
  const dialog = model.deleteDialog(SALES);
  assert.equal(dialog.title, "Delete “Sales”?");
  assert.equal(dialog.danger, true);
  assert.equal(dialog.confirmLabel, "Delete department");
  assert.match(dialog.body ?? "", /Its 1 manager and 2 members lose their place in it, and its 1 skill choice are dropped\./);
  assert.match(dialog.body ?? "", /The people stay users of the gateway\. This can't be undone\./);
  assert.match(model.deleteDialog(EMPTY).body ?? "", /^It has no people\./);
});

test("the department audit events read with labels in the admin Activity view", () => {
  for (const [kind, label] of [["department_created", "Department added"], ["department_renamed", "Department renamed"],
    ["department_deleted", "Department deleted"], ["department_people_changed", "Department people changed"]]) {
    assert.deepEqual([events.isAdminEvent({ event: kind }), events.eventLabel(kind)], [true, label], kind);
  }
  assert.equal(events.describeEvent({ event: "department_people_changed", department: "dep-000000000001", name: "Sales", managersAdded: ["U_ANN"], managersRemoved: [], membersAdded: ["U_BEN", "U_CAL"], membersRemoved: [], actor: "admin:a", source: "admin-ui" }),
    "department: dep-000000000001 · name: Sales · managersAdded: U_ANN · managersRemoved: (none) · membersAdded: U_BEN, U_CAL · membersRemoved: (none) · source: admin-ui");
});
