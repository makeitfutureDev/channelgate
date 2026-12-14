// A catalog skill's governance switches (Enabled, Discoverable, Mandatory) change what every
// conversation of the organization receives, so each door that moves one writes ONE
// `skill_governance_changed` event per request with the before and after values as stored
// (src/gateway/skills/governance-audit.ts): the admin dashboard's Skills routes and the agent's
// `skill` / `skill_sources` / `skill_grants` tools. A request that moves nothing writes nothing.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

ensureTestEnv();
testLicenseEnv({ tier: "enterprise" });
const { saveSettings } = await import("../src/config/settings.js");
const { putSkillRevision }: any = await import("../src/gateway/skills/catalog.js");
const { createSkillsRouter } = await import("../src/web/routes/skills.js");
const { register } = await import("../src/mcp/tools/skills.js");
const { readEvents } = await import("../src/util/logger.js");
const { describeEvent, eventLabel } = await import("../ui/views/admin-events.ts");
const legacy = await import("../public/admin-events.js");

const files = (slug: string) => [{ path: "SKILL.md", content: `---\nname: ${slug}\ndescription: Governance audit regression.\n---\nFollow it.\n` }];
for (const slug of ["gov-admin", "gov-tool", "gov-org-a", "gov-org-b"]) putSkillRevision({ ownerKind: "local", files: files(slug) });
saveSettings({ accessGrants: { skills: [] } });

const app = express();
app.use(express.json());
app.use(createSkillsRouter());
const server = await new Promise<import("node:http").Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
after(() => { server.close(); saveSettings({ accessGrants: { skills: [] } }); });
const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
const post = async (path: string, body: unknown) => {
  const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
  return response.json();
};

type AuditRow = Record<string, unknown>;
const governanceEvents = (): AuditRow[] => readEvents({ limit: 1000 }).filter((e: AuditRow) => e.event === "skill_governance_changed");
// Run one request and return the governance events it wrote, oldest first.
const eventsOf = async (request: () => Promise<unknown>): Promise<AuditRow[]> => {
  const before = governanceEvents().length;
  await request();
  const all = governanceEvents();
  return all.slice(0, all.length - before).reverse();
};

const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
register({ registerTool: (name: string, _definition: unknown, handler: (args: Record<string, unknown>) => Promise<unknown>) => handlers.set(name, handler) }, {
  channelId: "C_GOV", slug: "gov-channel", createdBy: "U_GOV_ADMIN",
  text: (text: string) => ({ content: [{ type: "text", text }] }), requireAdmin: async () => true, requireManage: async () => true,
});
const tool = (name: string, args: Record<string, unknown>) => handlers.get(name)!(args);

test("admin dashboard: each governance request writes one event with what it moved, implied moves included", async () => {
  let events = await eventsOf(() => post("/skills/catalog/gov-admin/governance", { discoverable: false }));
  assert.equal(events.length, 1);
  assert.deepEqual({ ...events[0], ts: undefined }, {
    ts: undefined, event: "skill_governance_changed", skill: "gov-admin", skills: ["gov-admin"],
    changes: { "gov-admin": { discoverable: { from: true, to: false } } }, author: "admin-ui", source: "admin-ui",
  });

  events = await eventsOf(() => post("/skills/catalog/gov-admin/governance", { mandatory: true }));
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].changes, { "gov-admin": { discoverable: { from: false, to: true }, mandatory: { from: false, to: true } } });

  events = await eventsOf(() => post("/skills/catalog/gov-admin/governance", { enabled: false }));
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].changes, { "gov-admin": { enabled: { from: true, to: false }, mandatory: { from: true, to: false } } });

  assert.deepEqual(await eventsOf(() => post("/skills/catalog/gov-admin/governance", { enabled: false })), [], "a request that changes nothing writes nothing");

  events = await eventsOf(() => post("/skills/catalog/gov-admin/restore", {}));
  assert.deepEqual(events.map((e) => e.changes), [{ "gov-admin": { enabled: { from: false, to: true } } }]);

  events = await eventsOf(() => post("/skills/org/grant", { slugs: ["gov-org-a", "gov-org-b", "no-such-skill"] }));
  assert.equal(events.length, 1, "one event per request, however many skills it moved");
  assert.equal(events[0].skill, undefined);
  assert.deepEqual(events[0].skills, ["gov-org-a", "gov-org-b"]);
  assert.deepEqual(events[0].changes, { "gov-org-a": { mandatory: { from: false, to: true } }, "gov-org-b": { mandatory: { from: false, to: true } } });
  events = await eventsOf(() => post("/skills/org/revoke", { slugs: ["gov-org-a", "gov-org-b"] }));
  assert.deepEqual(events.map((e) => e.changes), [{ "gov-org-a": { mandatory: { from: true, to: false } }, "gov-org-b": { mandatory: { from: true, to: false } } }]);
});

test("tool door: set_governance, exclude and organization grants write the same event as the verified author", async () => {
  let events = await eventsOf(() => tool("skill", { action: "set_governance", skill: "gov-tool", mandatory: true }));
  assert.equal(events.length, 1);
  assert.deepEqual({ ...events[0], ts: undefined }, {
    ts: undefined, event: "skill_governance_changed", skill: "gov-tool", skills: ["gov-tool"],
    changes: { "gov-tool": { mandatory: { from: false, to: true } } }, author: "U_GOV_ADMIN", source: "gateway-mcp", channel: "C_GOV", slug: "gov-channel",
  });

  events = await eventsOf(() => tool("skill", { action: "set_governance", skill: "gov-tool", enabled: false }));
  assert.deepEqual(events.map((e) => e.changes), [{ "gov-tool": { enabled: { from: true, to: false }, mandatory: { from: true, to: false } } }]);
  assert.deepEqual(await eventsOf(() => tool("skill", { action: "set_governance", skill: "gov-tool", enabled: false })), []);

  events = await eventsOf(() => tool("skill_sources", { action: "exclude", skill: "gov-tool", excluded: false }));
  assert.deepEqual(events.map((e) => e.changes), [{ "gov-tool": { enabled: { from: false, to: true } } }]);
  events = await eventsOf(() => tool("skill_sources", { action: "exclude", skill: "gov-tool", excluded: true }));
  assert.deepEqual(events.map((e) => e.changes), [{ "gov-tool": { enabled: { from: true, to: false } } }]);

  events = await eventsOf(() => tool("skill_grants", { action: "add", scope: "organization", slugs: ["gov-org-a"] }));
  assert.deepEqual(events.map((e) => [e.skill, e.changes, e.author]), [["gov-org-a", { "gov-org-a": { mandatory: { from: false, to: true } } }, "U_GOV_ADMIN"]]);
  events = await eventsOf(() => tool("skill_grants", { action: "remove", scope: "organization", slugs: ["gov-org-a"] }));
  assert.deepEqual(events.map((e) => e.changes), [{ "gov-org-a": { mandatory: { from: true, to: false } } }]);
  assert.deepEqual(await eventsOf(() => tool("skill_grants", { action: "remove", scope: "organization", slugs: ["gov-org-a"] })), []);
});

test("the Activity page labels the event and reads it as skill: switch before → after", () => {
  const event = { event: "skill_governance_changed", skill: "deploy", skills: ["deploy"], author: "admin-ui", source: "admin-ui",
    changes: { deploy: { enabled: { from: true, to: false }, mandatory: { from: true, to: false } } } };
  assert.equal(eventLabel("skill_governance_changed"), "Skill governance changed");
  assert.equal(describeEvent(event), "deploy: enabled on → off, mandatory on → off · source: admin-ui");
  assert.equal(legacy.describeEvent(event), describeEvent(event));
});
