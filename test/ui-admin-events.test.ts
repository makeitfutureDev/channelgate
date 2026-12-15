// The admin Activity page's event wording (ui/views/admin-events.ts) and engine names
// (ui/views/engine-names.ts), in Node. The release's event table is held to the legacy admin
// module's (public/admin-events.js) while that module still serves the server-side readers, so the
// two can never drift; the wording assertions are those of test/admin-events-view.test.js.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const events = await import("../ui/views/admin-events.ts");
const legacy = await import("../public/admin-events.js");
const names = await import("../ui/views/engine-names.ts");
const licenses = await import("../public/admin-licenses.js");

test("the release's event labels are the legacy module's, kind for kind", () => {
  assert.deepEqual({ ...events.EVENT_LABELS }, { ...legacy.EVENT_LABELS });
  for (const kind of [...Object.keys(legacy.EVENT_LABELS), "some_future_event", "constructor", "", undefined]) {
    assert.equal(events.eventLabel(kind), legacy.eventLabel(kind), String(kind));
    assert.equal(events.isAdminEvent({ event: kind as string }), legacy.isAdminEvent({ event: kind }), String(kind));
  }
});

test("an admin keeping or resetting a page of the chat operating manual shows in the default view", () => {
  // src/web/routes/gateway-guide.ts audits both; the table opens on labelled kinds only.
  for (const [kind, label] of [["gateway_guide_kept", "Chat operating manual page kept"], ["gateway_guide_reset", "Chat operating manual page reset"]]) {
    assert.deepEqual([events.isAdminEvent({ event: kind }), events.eventLabel(kind)], [true, label], kind);
  }
  assert.equal(events.describeEvent({ event: "gateway_guide_reset", file: "references/skills.md", actor: "admin-ui", source: "admin-ui" }), "file: references/skills.md · source: admin-ui");
});

test("a channel policy change reads as key: before → after, and a truncated list as counts", () => {
  assert.equal(events.describeEvent({
    event: "channel_meta_changed", slug: "acme", actor: "admin-ui", keys: ["allowNetwork", "adminMode", "workDir"],
    changes: { allowNetwork: { from: true, to: false }, adminMode: { from: false, to: true }, workDir: { from: "", to: "/home/agent/Code/acme" } },
  }), "allowNetwork: on → off · adminMode: off → on · workDir: — → /home/agent/Code/acme");
  assert.equal(events.describeEvent({ event: "channel_meta_changed", changes: { allowedUsers: { fromCount: 3, toCount: 412, truncated: true } } }),
    "allowedUsers: 3 → 412 entries");
});

test("a session's settings change reads as key: before → after per setting, never [object Object]", () => {
  // The row src/gateway/settings/audit.ts writes when a Slack model picker clears a thread's runtime.
  const line = events.describeEvent({
    ts: "2026-12-14T10:00:00.000Z", event: "thread_setting_changed", channel: "C1", slug: "acme", author: "U1",
    thread: "1797296368.003939", door: "menu", source: "slack-runtime-picker",
    changed: [
      { key: "runtime.harness", from: "codex", to: "" },
      { key: "runtime.license", from: ["codex"], to: [] },
      { key: "runtime.model", from: "gpt-6.2-astra", to: "" },
      { key: "runtime.effort", from: "low", to: "" },
    ],
  });
  assert.equal(line, "runtime.harness: codex → — · runtime.license: codex → (none) · runtime.model: gpt-6.2-astra → — · runtime.effort: low → — · thread: 1797296368.003939 · door: menu · source: slack-runtime-picker");
  assert.doesNotMatch(line, /object Object/);
  assert.equal(events.describeEvent({ event: "thread_setting_changed", changed: [{ key: "runtime.effort", from: "low", to: "high" }] }), "runtime.effort: low → high");
});

test("a list of objects in any other field reads as its objects, never [object Object]", () => {
  // run_mcp_dropped's `dropped`, the egress row's `swapped` / `refused`, ssh_session_start's `secrets`.
  const line = events.describeEvent({ event: "run_mcp_dropped", origin: "voice_call", dropped: [{ name: "crm", reason: "unsupported transport" }, { name: "docs" }] });
  assert.equal(line, 'origin: voice_call · dropped: {"name":"crm","reason":"unsupported transport"}, {"name":"docs"}');
  assert.equal(events.eventValue([{ name: "A", scope: "personal" }, "plain", null]), '{"name":"A","scope":"personal"}, plain, —');
  assert.equal(events.eventValue(["deploy", "review"]), "deploy, review");
  assert.doesNotMatch(events.describeEvent({ event: "egress", host: "example.com", swapped: [{ name: "TOKEN_NAME", scope: "personal" }], refused: [] }), /object Object/);
});

test("other kinds fall back to their own fields, and an unknown kind still reads", () => {
  assert.equal(
    events.describeEvent({ ts: "2026-09-06T10:00:00.000Z", event: "secret_reveal_rejected", scope: "settings", field: "adminPassword", id: "", actor: "admin-ui", reason: '"adminPassword" is not revealable' }),
    'scope: settings · field: adminPassword · id: — · reason: "adminPassword" is not revealable',
  );
  assert.equal(events.describeEvent({ event: "skill_granted", slug: "acme", author: "U1", skills: ["deploy", "review"] }), "skills: deploy, review");
  assert.equal(events.eventLabel("some_future_event"), "some future event");
  assert.equal(events.isAdminEvent({ event: "constructor" }), false);
  assert.equal(events.eventLabel("constructor"), "constructor");
  assert.equal(events.eventValue(""), "—");
  assert.equal(events.eventValue(null), "—");
  assert.equal(events.eventValue([]), "(none)");
  assert.equal(events.eventValue(false), "off");
  assert.equal(events.eventValue(0), "0");
  // The same lines as the legacy module, for every shape it is given.
  for (const event of [{ event: "user_approved", author: "U1", decidedBy: "U2", source: "approval_card", namedIn: ["C1", "C2"] }, { event: "run_done", channel: "C1", costUSD: 0.12, nested: { a: 1 } }]) {
    assert.equal(events.describeEvent(event), legacy.describeEvent(event));
  }
});

test("engine names come from the manifests the settings answer carries, as the legacy pages name them", () => {
  const manifests = names.readEngineManifests({
    adminPassword: "never-kept", hasApiKey: true,
    engines: [
      { id: "claude", label: "Claude Code", harness: "claude", harnessLabel: "Claude Code" },
      { id: "codex", label: "Codex", harness: "codex", harnessLabel: "Codex" },
      { id: "codex-lic-1a2b3c4d", label: "Work account", harness: "codex", harnessLabel: "Codex", builtin: false, licenseLabel: "Work account" },
      { label: "no id" }, "not a manifest",
    ],
  });
  assert.equal(manifests.length, 3, "only manifests with an id");
  assert.ok(!JSON.stringify(manifests).includes("never-kept"), "nothing else of the settings answer is kept");
  for (const id of ["claude", "codex", "codex-lic-1a2b3c4d", "unknown-engine", ""]) {
    assert.equal(names.engineDisplayName(manifests, id), licenses.engineDisplayName(manifests, id), id || "(empty)");
  }
  assert.equal(names.engineDisplayName(manifests, "claude"), "Claude Code");
  assert.equal(names.engineDisplayName(manifests, "codex-lic-1a2b3c4d"), "Codex · Work account");
  assert.equal(names.engineDisplayName(null, "claude"), "claude");
  // A license-only template is no license: the one license added beside it reads as the harness.
  const withTemplate = names.readEngineManifests({ engines: [
    { id: "agy", label: "Antigravity", harness: "agy", harnessLabel: "Antigravity", licenseOnly: true },
    { id: "agy-api-1a2b3c4d", label: "Gemini key", harness: "agy", harnessLabel: "Antigravity", builtin: false, licenseLabel: "Gemini key" },
  ] });
  for (const id of ["agy", "agy-api-1a2b3c4d"]) {
    assert.equal(names.engineDisplayName(withTemplate, id), licenses.engineDisplayName(withTemplate, id), id);
    assert.equal(names.engineDisplayName(withTemplate, id), "Antigravity", id);
  }
  assert.throws(() => names.readEngineManifests(null), /not an object/);
});
