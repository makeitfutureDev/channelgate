// A department's skills as both editors hold them, in Node: the levels the two lists give (a name
// in both is active), the two lists a save sends back, what a save would change in words, the
// search, the admin drawer's rows (chosen skills first, a stored one that is no longer an option
// kept so it can be switched off) and the Activity editor's reading of the server's answers (an
// older or partial answer reads, a broken one throws). The audit event reads with its label.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const levels = await import("../ui/views/department-skills.ts");
const model = await import("../ui/admin-pages/departments/model.ts");
const activity = await import("../ui/activity/settings/department-skills.ts");
const events = await import("../ui/views/admin-events.ts");

test("the two lists give the levels, and the levels give the two lists back in the rows' order", () => {
  const from = levels.levelsFrom(["Deploy", "notes"], ["notes", "glossary"]);
  assert.deepEqual(from, { glossary: "available", notes: "active", deploy: "active" }, "a name in both lists is active");
  assert.equal(levels.levelOf(from, "DEPLOY"), "active");
  assert.equal(levels.levelOf(from, "other"), "off");
  assert.deepEqual(levels.listsFrom(from, ["glossary", "Deploy", "deploy", "notes", "other"]), { active: ["Deploy", "notes"], available: ["glossary"] });
  assert.ok(levels.isLevel("available") && !levels.isLevel("on") && !levels.isLevel(undefined));
  assert.deepEqual(levels.DEPARTMENT_SKILL_LEVELS.map((level) => levels.LEVEL_LABEL[level]), ["Off", "Available", "Always active"]);
});

test("what a save would change is counted and said; nothing changed says nothing", () => {
  const original = levels.levelsFrom(["a"], ["b"]);
  assert.equal(levels.levelsDirty(original, original), false);
  assert.equal(levels.changeSummary(original, original), "");
  const next = { a: "available", c: "active", d: "active" } as const;
  assert.deepEqual(levels.levelChanges(next, original), { off: 1, available: 1, active: 2 });
  assert.equal(levels.changeSummary(next, original), "2 to make always active · 1 to make available · 1 to switch off");
  assert.ok(levels.levelsDirty(next, original));
});

test("the search matches every term in a skill's name, key or description", () => {
  const skill = { key: "deploy-helper", name: "Deploy Helper", description: "Ships the app to production" };
  assert.ok(levels.skillMatches(skill, ""));
  assert.ok(levels.skillMatches(skill, "  ship  PROD "));
  assert.ok(levels.skillMatches(skill, "helper"));
  assert.equal(levels.skillMatches(skill, "ship staging"), false);
});

test("the admin drawer reads the catalog's options and lists the chosen skills first, a gone one kept", () => {
  assert.deepEqual(model.readSkillOptions({ skillOptions: [{ key: "b", name: "Beta" }, { name: "no key" }, null, { key: "a", description: "first" }] }),
    [{ key: "b", name: "Beta", description: "" }, { key: "a", name: "a", description: "first" }]);
  assert.deepEqual(model.readSkillOptions({ departments: [] }), [], "an older answer has none");
  const rows = model.skillEditorRows({ activeSkills: ["zeta", "gone"], availableSkills: ["Beta"] },
    [{ key: "alpha", name: "Alpha", description: "" }, { key: "beta", name: "Beta", description: "" }, { key: "zeta", name: "Zeta", description: "" }]);
  assert.deepEqual(rows.map((row) => [row.key, row.unavailable]), [["beta", false], ["gone", true], ["zeta", false], ["alpha", false]]);
});

test("the Activity editor reads the managed departments and one department's skills, partial answers too", () => {
  assert.deepEqual(activity.readManagedDepartments({ departments: [{ id: "dep-1", name: "Sales" }, { id: "dep-2" }, { name: "no id" }, 7] }),
    [{ id: "dep-1", name: "Sales" }, { id: "dep-2", name: "dep-2" }]);
  assert.deepEqual(activity.readManagedDepartments(null), []);
  const view = activity.readDepartmentSkills({ department: { id: "dep-1", name: "Sales" }, skills: [
    { key: "a", name: "A", description: "d", level: "active", unavailable: false },
    { key: "b", level: "sometimes" },
    { name: "no key" },
  ] });
  assert.deepEqual(view, { department: { id: "dep-1", name: "Sales" }, skills: [
    { key: "a", name: "A", description: "d", level: "active", unavailable: false },
    { key: "b", name: "b", description: "", level: "off", unavailable: false },
  ] });
  assert.throws(() => activity.readDepartmentSkills({ skills: [] }), TypeError);
  const state = { ...activity.emptyDepartmentSkills(), shown: "dep-1", original: { a: "active" as const }, levels: { a: "active" as const } };
  assert.equal(activity.departmentSkillsDirty(state), false);
  assert.equal(activity.departmentSkillsDirty({ ...state, levels: {} }), true);
  assert.equal(activity.departmentSkillsDirty({ ...state, shown: activity.YOUR_SKILLS, levels: {} }), false, "the person's own view is the picker's");
});

test("the department skills audit event reads with its label", () => {
  assert.deepEqual([events.isAdminEvent({ event: "department_skills_changed" }), events.eventLabel("department_skills_changed")], [true, "Department skills changed"]);
});
