// Department skills at their boundaries (review findings on slice 2 of Departments):
//   - a skill a department gives its people (always active, or available and switched on) never
//     moves into anything other people receive: a conversation's own skills are judged on what
//     the conversation already has (organization + channel/template), never on the author's own
//     tier, on every chat system and through the shared channel picker;
//   - a personal grant made through a department's availability that no department offers any
//     more lapses EVERYWHERE, not only in runs: the catalog tool, a personal catalog token and the
//     personal picker stop showing the hidden skill, and it cannot be added to a channel; adding it
//     again where it is active anyway keeps it a department grant;
//   - a department's skills change only from a turn a person's own message started: every
//     unattended or delegated origin is refused in words and nothing is written; reading stays;
//   - the hot path: a person no department with skills names is answered by one statement, a
//     linked account still counts, and a store failure means no department skills, never an error.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MANAGER, LISTING_MEMBER, seedToolListing, withGatewayClient } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const { setUser, getUser, getChannelMeta } = await import("../src/config/store.js");
const { getDb } = await import("../src/db/index.js");
const catalog: any = await import("../src/gateway/skills/catalog.js");
const departments = await import("../src/gateway/departments.ts");
const store = await import("../src/gateway/departments-store.ts");
const lists = await import("../src/gateway/skill-grant-lists.ts");
const tokenScope: any = await import("../src/gateway/skills/token-scope.js");
const picker: any = await import("../src/gateway/skills/channel-picker.js");
const userSettings: any = await import("../src/gateway/user-settings.js");
const { personalGrantsInForce } = await import("../src/gateway/skills/grants-in-force.ts");

const md = (name: string) => ({ path: "SKILL.md", content: `---\nname: ${name}\ndescription: the ${name} fixture\n---\n\n# ${name}\nBODY-OF-${name}\n` });
for (const name of ["bd-open", "bd-hidden-active", "bd-hidden-avail", "bd-hidden-lapse", "bd-hidden-here"]) {
  catalog.putSkillRevision({ files: [md(name)], ownerKind: "local" });
  if (name !== "bd-open") catalog.setSkillDiscoverable(name, false);
}
const ADMIN_BY = { actor: "admin:acct", source: "admin-ui", adminSession: true };
const OTHER = "U_BD_OTHER";
const text = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");

const places = await seedToolListing();
await setUser(OTHER, { name: "Other", approved: true });
const sales = await departments.createDepartment({ name: "BD Sales" }, ADMIN_BY);
const people = (members: string[]) => departments.setDepartmentPeople(sales.id, { managers: [LISTING_MANAGER], members }, ADMIN_BY);
await people([LISTING_MEMBER]);
const skillsOf = (level: { active?: string[]; available?: string[] }) => departments.setDepartmentSkills(sales.id, { active: [], available: [], ...level }, ADMIN_BY);
const grant = (claims: Record<string, unknown>, args: Record<string, unknown>) => withGatewayClient(claims, async (client: any) => text(await client.callTool({ name: "skill_grants", arguments: args })));
const catalogCall = (claims: Record<string, unknown>, args: Record<string, unknown>) => withGatewayClient(claims, async (client: any) => text(await client.callTool({ name: "skill_catalog", arguments: args })));
const channelSkills = async (slug: string) => ((await getChannelMeta(slug))?.skills || []).map((name: string) => name.toLowerCase());
const sharedFor = async (slug: string, authorId: string) => lists.skillGrantLists(await lists.principalAccessGrants({ channelMeta: (await getChannelMeta(slug)) || {}, authorId }), { clean: false });

test("a department's always active hidden skill cannot be added to a conversation, on any chat system", async () => {
  await skillsOf({ active: ["bd-hidden-active"] });
  for (const place of places) {
    const member = { ...place.channel, authorId: LISTING_MEMBER };
    // The member has it, and may read it, for themself.
    assert.match(await catalogCall(member, { action: "file", skill: "bd-hidden-active" }), /BODY-OF-bd-hidden-active/, place.label);
    assert.ok((await sharedFor(String(place.channel.slug), LISTING_MEMBER)).userSkills.includes("bd-hidden-active"), place.label);
    // ...but it is not this conversation's to receive.
    const reply = await grant(member, { action: "add", scope: "channel", slugs: ["bd-hidden-active"] });
    assert.match(reply, /None of those are grantable catalog skills: bd-hidden-active/, `${place.label}: ${reply}`);
    assert.equal((await channelSkills(String(place.channel.slug))).includes("bd-hidden-active"), false, place.label);
    assert.equal((await sharedFor(String(place.channel.slug), OTHER)).sharedSkills.includes("bd-hidden-active"), false, place.label);
    // The same rule through the conversation picker every settings surface shares.
    const meta = (await getChannelMeta(String(place.channel.slug))) || {};
    assert.equal(picker.channelSkillRows(meta, { userId: LISTING_MEMBER }).some((row: any) => row.key === "bd-hidden-active"), false);
    await assert.rejects(picker.applyChannelSkillSelection(String(place.channel.slug), meta, [...(meta.skills || []), "bd-hidden-active"], { userId: LISTING_MEMBER }), /no longer available to this channel/);
  }
  // A discoverable skill is still anyone's to add.
  assert.match(await grant({ ...places[0].channel, authorId: LISTING_MEMBER }, { action: "add", scope: "channel", slugs: ["bd-open"] }), /Active here: `bd-open`/);
});

test("an available hidden skill switched on for oneself cannot then be added to a conversation", async () => {
  await skillsOf({ available: ["bd-hidden-avail"] });
  for (const place of places) {
    const member = { ...place.channel, authorId: LISTING_MEMBER };
    assert.match(await grant(member, { action: "add", scope: "personal", slugs: ["bd-hidden-avail"] }), /Added to your skills|nothing new/, place.label);
    const reply = await grant(member, { action: "add", scope: "channel", slugs: ["bd-hidden-avail"] });
    assert.match(reply, /None of those are grantable catalog skills: bd-hidden-avail/, `${place.label}: ${reply}`);
    assert.equal((await channelSkills(String(place.channel.slug))).includes("bd-hidden-avail"), false, place.label);
  }
  assert.deepEqual((await getUser(LISTING_MEMBER)).departmentSkillGrants, ["bd-hidden-avail"], "recorded as a department grant");
});

test("a lapsed department grant shows nothing: catalog tool, personal token, picker, and no channel add", async () => {
  await skillsOf({ available: ["bd-hidden-lapse"] });
  const dm = { ...places[0].dm, authorId: LISTING_MEMBER };
  assert.match(await grant(dm, { action: "add", scope: "personal", slugs: ["bd-hidden-lapse"] }), /Added to your skills/);
  assert.match(await catalogCall(dm, { action: "file", skill: "bd-hidden-lapse" }), /BODY-OF-bd-hidden-lapse/, "readable while offered");
  assert.equal((await tokenScope.userTokenScope({ ownerId: LISTING_MEMBER })).canRead(catalog.getSkill("bd-hidden-lapse")), true);

  await people([]);
  for (const action of ["file", "info"]) {
    assert.match(await catalogCall(dm, { action, skill: "bd-hidden-lapse" }), /No catalog skill named "bd-hidden-lapse"/, action);
  }
  assert.equal(/bd-hidden-lapse/.test(await catalogCall(dm, { action: "list", query: "bd-hidden" })), false, "not listed");
  assert.equal((await tokenScope.userTokenScope({ ownerId: LISTING_MEMBER })).canRead(catalog.getSkill("bd-hidden-lapse")), false, "a personal catalog token no longer reaches it");
  const reply = await grant({ ...places[1].channel, authorId: LISTING_MEMBER }, { action: "add", scope: "channel", slugs: ["bd-hidden-lapse"] });
  assert.match(reply, /None of those are grantable catalog skills: bd-hidden-lapse/);
  assert.equal((await channelSkills(String(places[1].channel.slug))).includes("bd-hidden-lapse"), false);
  const own = await userSettings.personalSkillPicker(LISTING_MEMBER, false);
  assert.ok(own.lapsed.includes("bd-hidden-lapse"));
  assert.equal(own.options.some((option: any) => option.key === "bd-hidden-lapse"), false);
  const inForce = await personalGrantsInForce(LISTING_MEMBER);
  assert.ok(inForce.stored.includes("bd-hidden-lapse"), "kept on the record");
  assert.equal(inForce.inForce.includes("bd-hidden-lapse"), false);
  // Nobody else reads it either.
  assert.match(await catalogCall({ ...places[0].dm, authorId: OTHER }, { action: "file", skill: "bd-hidden-lapse" }), /No catalog skill named/);
  assert.equal((await tokenScope.userTokenScope({ ownerId: OTHER })).canRead(catalog.getSkill("bd-hidden-lapse")), false);

  // Back in the department: it is in force again by itself.
  await people([LISTING_MEMBER]);
  assert.match(await catalogCall(dm, { action: "file", skill: "bd-hidden-lapse" }), /BODY-OF-bd-hidden-lapse/);
});

test("adding a department grant again where the skill is active anyway keeps it a department grant", async () => {
  await skillsOf({ available: ["bd-hidden-here"] });
  const where = places[1].channel;
  assert.match(await grant({ ...where, authorId: LISTING_MEMBER }, { action: "add", scope: "personal", slugs: ["bd-hidden-here"] }), /Added to your skills/);
  // An admin makes it this conversation's own; the member adds it for themself again here.
  assert.match(await grant({ ...where, authorId: LISTING_ADMIN }, { action: "add", scope: "channel", slugs: ["bd-hidden-here"] }), /Active here: `bd-hidden-here`/);
  assert.match(await grant({ ...where, authorId: LISTING_MEMBER }, { action: "add", scope: "personal", slugs: ["bd-hidden-here"] }), /nothing new/);
  assert.ok((await getUser(LISTING_MEMBER)).departmentSkillGrants.includes("bd-hidden-here"), "still marked");
  await people([]);
  const lapsed = await lists.principalAccessGrants({ channelMeta: { skills: [] }, authorId: LISTING_MEMBER });
  assert.equal(lists.skillGrantLists(lapsed, { clean: false }).userSkills.includes("bd-hidden-here"), false, "it lapses with the department");
  await people([LISTING_MEMBER]);
});

const UNATTENDED = ["schedule", "background_agent", "agent_message", "continuation", "diagnosis", "memory_review", "voice_call", "dm_request", "api_foreground", "msteams_meeting_transcript", ""];

test("a department's skills change only from a person's own message; every other origin is refused and nothing is written", async () => {
  await skillsOf({ active: ["bd-open"] });
  const before = await departments.getDepartment(sales.id);
  for (const origin of UNATTENDED) {
    for (const authorId of [LISTING_MANAGER, LISTING_ADMIN]) {
      const claims = { ...places[0].channel, origin, authorId };
      const added = await grant(claims, { action: "add", scope: "department", department: "BD Sales", slugs: ["bd-open"], level: "available" });
      assert.match(added, /A department's skills change only when its manager or an organization admin asks for it in a message of their own/, `${origin} ${authorId}: ${added}`);
      assert.match(added, /so nothing changed\. Ask for it in a message of your own, or change it on the Activity page/);
      if (origin) assert.match(added, /This turn was started by /, origin);
      else assert.match(added, /This turn was not started by your own message/);
      const removed = await grant(claims, { action: "remove", scope: "department", department: "BD Sales", slugs: ["bd-open"] });
      assert.match(removed, /in a message of their own/, `${origin}: ${removed}`);
      // Reading stays open to them.
      assert.match(await grant(claims, { action: "show", department: "BD Sales" }), /\*\*BD Sales\*\* — always active: `bd-open`/, origin);
    }
  }
  assert.deepEqual(await departments.getDepartment(sales.id), before, "nothing was written");
  // The manager's own message, on every chat system, and the continuation of one.
  for (const place of places) {
    const moved = await grant({ ...place.channel, authorId: LISTING_MANAGER }, { action: "add", scope: "department", department: "BD Sales", slugs: ["bd-open"], level: "available" });
    assert.match(moved, /✅ \*\*BD Sales\*\* — always active: \(none\); available: `bd-open`/, `${place.label}: ${moved}`);
    await skillsOf({ active: ["bd-open"] });
  }
  for (const origin of ["approved_continuation", "recovery"]) {
    assert.match(await grant({ ...places[0].channel, origin, authorId: LISTING_MANAGER }, { action: "remove", scope: "department", department: "BD Sales", slugs: ["bd-open"] }), /✅/, origin);
    await skillsOf({ active: ["bd-open"] });
  }
});

test("the hot path: one statement answers a person no department with skills names; linked accounts count", async () => {
  await skillsOf({ active: ["bd-open"] });
  assert.equal(store.mayHaveDepartmentSkills(LISTING_MEMBER), true);
  assert.equal(store.mayHaveDepartmentSkills(LISTING_MANAGER), true);
  assert.equal(store.mayHaveDepartmentSkills(OTHER), false);
  assert.equal(store.mayHaveDepartmentSkills(""), false);
  // A department with people and no skills gives nobody anything.
  const empty = await departments.createDepartment({ name: "BD Empty" }, ADMIN_BY);
  await setUser("U_BD_EMPTY", { name: "Em", approved: true });
  await departments.setDepartmentPeople(empty.id, { managers: [], members: ["U_BD_EMPTY"] }, ADMIN_BY);
  assert.equal(store.mayHaveDepartmentSkills("U_BD_EMPTY"), false);
  assert.deepEqual(await departments.departmentSkillsOf("U_BD_EMPTY"), { active: [], available: [] });
  // One person, three accounts: the main one links two others; the department names only one of those.
  await setUser("29:bd-one", { name: "Lin on Teams", approved: true, platform: "msteams" });
  await setUser("29:bd-two", { name: "Lin on Teams 2", approved: true, platform: "msteams" });
  await setUser("U_BD_MAIN", { name: "Lin", approved: true, activityIdentities: ["29:bd-one", "29:bd-two"] });
  await departments.setDepartmentPeople(empty.id, { managers: [], members: ["29:bd-two"] }, ADMIN_BY);
  await departments.setDepartmentSkills(empty.id, { active: ["bd-open"] }, ADMIN_BY);
  for (const account of ["U_BD_MAIN", "29:bd-one", "29:bd-two"]) {
    assert.equal(store.mayHaveDepartmentSkills(account), true, account);
    assert.deepEqual((await departments.departmentSkillsOf(account)).active.map((entry) => entry.name), ["bd-open"], account);
  }
  assert.equal(store.mayHaveDepartmentSkills("U_BD_EMPTY"), false, "moved out");
});

test("a store failure means no department skills for that turn, never an error, for people in and out of departments", async () => {
  await skillsOf({ active: ["bd-hidden-active"] });
  const db = getDb();
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  db.exec("ALTER TABLE departments RENAME TO departments_unreadable");
  try {
    assert.deepEqual(await departments.departmentSkillsOf(LISTING_MEMBER), { active: [], available: [] });
    assert.deepEqual(await departments.departmentSkillsOf(OTHER), { active: [], available: [] });
    // A turn still resolves: nobody's, and the member's without their department's skills.
    const outsider = await lists.principalAccessGrants({ channelMeta: { skills: ["bd-open"] }, authorId: OTHER });
    assert.deepEqual(lists.skillGrantLists(outsider, { clean: false }).sharedSkills, ["bd-open"]);
    const member = await lists.principalAccessGrants({ channelMeta: { skills: [] }, authorId: LISTING_MEMBER });
    assert.equal(lists.skillGrantLists(member, { clean: false }).userSkills.includes("bd-hidden-active"), false);
    assert.match(await catalogCall({ ...places[0].dm, authorId: LISTING_MEMBER }, { action: "file", skill: "bd-hidden-active" }), /No catalog skill named/, "fails closed");
    assert.ok(warnings.some((line) => /could not read the department skills/.test(line)), warnings.join("\n"));
  } finally {
    db.exec("ALTER TABLE departments_unreadable RENAME TO departments");
    console.warn = warn;
  }
  assert.deepEqual((await departments.departmentSkillsOf(LISTING_MEMBER)).active.map((entry) => entry.name), ["bd-hidden-active"]);
});
