// The agent's door to the settings layer (src/mcp/tools/settings.ts): `list_settings` and
// `change_setting`, called over a real MCP connection to the control server each caller gets.
// What this file holds the tools to:
//   1. they exist on the full surface only, are offered to everyone and are named in the catalog;
//   2. a person's turn reads and changes its own thread, on every chat system and both harnesses;
//   3. who may: the table per principal and per origin — a run nobody started changes nothing;
//   4. the thread comes from the capability: no argument aims the tool somewhere else;
//   5. a refusal is worded, changes nothing and writes no audit row.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MEMBER, seedToolListing, toolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const load = (name: string) => import(name);
const { saveSettings } = await load("../src/config/settings.js");
const { setUser } = await load("../src/config/store.js");
const { agentPrincipal, API_PRINCIPAL } = await load("../src/config/api-principal.js");
const { GATEWAY_TOOL_NAMES } = await load("../src/gateway/mcp-catalog.js");
const { AGENT_MESSAGE_TOOLSET, SSH_TOOLSET, buildControlPlane, ctxFromClaims } = await load("../src/mcp/gateway-server.js");
const { RUN_ORIGINS, INTERACTIVE_ORIGINS } = await import("../src/gateway/origins.ts");
const { settingsToolActor, settingsToolDoor, settingsToolTarget } = await import("../src/mcp/tools/settings.ts");
const fx = await import("./fixtures/settings-fixture.ts");

type Loose = Record<string, unknown>;
saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol" });
let places: ListingPlace[] = [];
let slack: ListingPlace;
test.before(async () => { places = await seedToolListing(); slack = places.find((place) => place.platform === "slack")!; });

const bodyText = (result: any): string => (result.content || []).map((entry: any) => entry.text || "").join("\n");
/** One tool call as the caller these claims make. `overrides` forces a field of the per-run context. */
async function call(claims: Loose, name: string, args: Loose = {}, overrides: Loose = {}): Promise<{ text: string; error: boolean }> {
  return withGatewayClient(claims, async (client) => {
    const result = await client.callTool({ name, arguments: args });
    return { text: bodyText(result), error: result.isError === true };
  }, { overrides });
}
let sequence = 0;
/** A thread of its own, so one test's change is never another's starting point. */
const thread = (place: ListingPlace, extra: Loose = {}): Loose & { slug: string; threadKey: string } =>
  ({ ...place.channel, threadKey: `17000${String(++sequence).padStart(5, "0")}.000100`, authorId: LISTING_MEMBER, ...extra }) as unknown as Loose & { slug: string; threadKey: string };
const audits = () => fx.events("thread_setting_changed");
const STARTED_BY_A_PERSON = /Settings can be changed only from a turn a person started and is watching, not from scheduled or background work\./;

// ── 1. Where the tools exist ─────────────────────────────────────────────────────────────────

test("both tools are registered on the full surface only, offered to everyone and named in the catalog", async () => {
  for (const place of places) {
    for (const who of [LISTING_ADMIN, LISTING_MEMBER]) {
      const full = await toolListing({ ...place.channel, authorId: who });
      const direct = await toolListing({ ...place.dm, authorId: LISTING_MEMBER });
      for (const name of ["list_settings", "change_setting"]) {
        assert.ok(full.listed.includes(name) && direct.listed.includes(name), `${place.platform}: ${name} is offered to ${who}`);
        assert.equal(full.audiences.get(name), "everyone");
        assert.ok(GATEWAY_TOOL_NAMES.includes(name), `${name} runs without a second permission card`);
      }
    }
    // A session over SSH, a delivered agent message and the memory reviewer have no thread a
    // person is watching: the tools are not there at all.
    for (const claims of [
      { ...place.channel, authorId: LISTING_ADMIN, toolset: SSH_TOOLSET, origin: "ssh_session" },
      { ...place.channel, authorId: agentPrincipal("other-channel"), toolset: AGENT_MESSAGE_TOOLSET, origin: "agent_message" },
      { ...place.channel, authorId: LISTING_MEMBER, toolset: "memory-review", origin: "memory_review" },
    ]) {
      const reduced = await toolListing(claims);
      assert.ok(!reduced.registered.includes("list_settings") && !reduced.registered.includes("change_setting"), `${place.platform}: ${claims.toolset}`);
    }
  }
  // The change is in the control-plane gate, open to every caller and automatic: the settings
  // layer is the whole check, and no setting this door offers needs a card. Reading has no gate.
  const plane = buildControlPlane({ loadMeta: async () => ({}) });
  const gate = plane.get("change_setting");
  assert.deepEqual([gate.authz, gate.tier, gate.precheck, gate.details({ key: "runtime.harness", value: "codex" })], ["any", undefined, undefined, null]);
  assert.equal(plane.has("list_settings"), false);
});

// ── 2. A person's turn, on every chat system and both harnesses ──────────────────────────────

test("a person's turn reads and changes what its own thread runs on, on every chat system and both harnesses", async () => {
  for (const place of places) {
    for (const engine of ["claude", "codex"]) {
      const claims = thread(place, { engine });
      const where = `${place.platform}/${engine}`;
      const shown = await call(claims, "list_settings");
      assert.equal(shown.error, false, where);
      assert.match(shown.text, /`runtime\.harness` — Harness: claude \(from the gateway default\)\. Choices: claude \(Claude Code\), codex \(Codex\)\./, where);
      assert.match(shown.text, /`runtime\.model` — Model: sonnet \(from the gateway default\)\. Choices: /, where);
      assert.match(shown.text, /`runtime\.effort` — Effort: default \(from the gateway default\)\. Choices: low, medium, high, xhigh\./, where);
      // One license per harness here: there is nothing to choose, so it is not listed.
      assert.doesNotMatch(shown.text, /runtime\.license/, where);

      const before = audits().length;
      const effort = await call(claims, "change_setting", { key: "runtime.effort", value: "high" });
      assert.deepEqual([effort.error, effort.text], [false, "Changed for this thread — Effort: high. It applies from the next message in this thread: the turn that is running now finishes on what it started with."], where);
      assert.deepEqual(fx.threadRows(claims.slug, claims.threadKey), { effort: "high" }, where);
      const row = audits().at(-1)!;
      assert.equal(audits().length, before + 1);
      assert.deepEqual([row.channel, row.author, row.data], [claims.channelId, LISTING_MEMBER,
        { thread: claims.threadKey, door: "tool", source: "mcp", changed: [{ key: "runtime.effort", from: "", to: "high" }] }], where);

      // Another harness: the thread's own pin from the next message on, and the answer says so.
      const harness = await call(claims, "change_setting", { key: "runtime.harness", value: "codex" });
      assert.equal(harness.error, false, harness.text);
      assert.match(harness.text, /^Changed for this thread — Harness: codex/, where);
      assert.match(harness.text, /applies from the next message in this thread/, where);
      assert.match(harness.text, /no longer answered by the other harness when this one fails/, where);
      assert.equal(fx.threadRows(claims.slug, claims.threadKey).engine, "codex", where);
      const model = await call(claims, "change_setting", { key: "runtime.model", value: "gpt-6.2-sol" });
      assert.equal(model.error, false, model.text);
      assert.deepEqual(fx.threadRows(claims.slug, claims.threadKey), { engine: "codex", model: "gpt-6.2-sol", effort: "high" }, where);
      assert.match((await call(claims, "list_settings")).text, /`runtime\.harness` — Harness: codex\. Choices/, where);

      // The same value again is no change and no audit row; `default` gives the pin back.
      const rows = audits().length;
      assert.equal((await call(claims, "change_setting", { key: "runtime.model", value: "gpt-6.2-sol" })).text, "Nothing changed: this thread already uses that.", where);
      assert.equal(audits().length, rows);
      const followed = await call(claims, "change_setting", { key: "runtime.harness", value: "default" });
      assert.equal(followed.error, false, followed.text);
      assert.doesNotMatch(followed.text, /no longer answered by the other harness/, where);
      assert.equal(fx.threadRows(claims.slug, claims.threadKey).engine, undefined, where);
    }
  }
});

// ── 3. Who may ───────────────────────────────────────────────────────────────────────────────

test("the origin decides: only a turn a person started and is watching changes or reads a setting", async () => {
  assert.deepEqual([...INTERACTIVE_ORIGINS].sort(), ["api_foreground", "dm_request", "googlechat_foreground", "msteams_foreground", "slack_foreground", "voice_call"]);
  for (const origin of RUN_ORIGINS) {
    // The same trusted person and the full surface for every origin: the origin alone differs.
    const claims = thread(slack, { origin });
    const changed = await call(claims, "change_setting", { key: "runtime.effort", value: "high" }, { toolset: "full" });
    const shown = await call(claims, "list_settings", {}, { toolset: "full" });
    if ((INTERACTIVE_ORIGINS as readonly string[]).includes(origin)) {
      assert.equal(changed.error, false, `${origin}: ${changed.text}`);
      assert.deepEqual(fx.threadRows(claims.slug, claims.threadKey), { effort: "high" }, origin);
      assert.match(shown.text, /`runtime\.effort` — Effort: high\./, origin);
    } else {
      assert.equal(changed.error, true, origin);
      assert.match(changed.text, STARTED_BY_A_PERSON, origin);
      assert.match(changed.text, /Nothing was changed\.$/, origin);
      assert.match(shown.text, STARTED_BY_A_PERSON, origin);
      assert.deepEqual(fx.threadRows(claims.slug, claims.threadKey), {}, origin);
    }
  }
  // A capability that names no origin at all is refused in words, never an exception.
  const none = thread(slack, { origin: "" });
  const refused = await call(none, "change_setting", { key: "runtime.effort", value: "high" });
  assert.deepEqual([refused.error, refused.text], [true, "🚫 Settings can be reached only from a turn the gateway started: this run carries no origin. Nothing was changed."]);
  assert.match((await call(none, "list_settings")).text, /this run carries no origin/);
  assert.deepEqual(fx.threadRows(none.slug, none.threadKey), {});
});

test("a schedule, a background agent and a meeting-transcript summary change nothing, whoever they name", async () => {
  const before = audits().length;
  for (const author of [LISTING_MEMBER, LISTING_ADMIN]) {
    for (const origin of ["schedule", "background_agent", "continuation", "memory_review"]) {
      const claims = thread(slack, { origin, authorId: author });
      const refused = await call(claims, "change_setting", { key: "runtime.harness", value: "codex" });
      assert.equal(refused.error, true, origin);
      assert.match(refused.text, STARTED_BY_A_PERSON, origin);
      assert.deepEqual(fx.threadRows(claims.slug, claims.threadKey), {}, origin);
    }
    // A meeting-transcript summary names the organizer and nobody vouched for it. On the surface
    // it really gets, the tools do not exist …
    const transcript = thread(slack, { origin: "msteams_meeting_transcript", authorId: author, principalTrusted: false });
    const absent = await call(transcript, "change_setting", { key: "runtime.harness", value: "codex" });
    assert.equal(absent.error, true);
    assert.match(absent.text, /Tool change_setting not found/);
    // … and with the full surface forced back the layer still sees a run nobody started.
    const forced = await call(transcript, "change_setting", { key: "runtime.harness", value: "codex" }, { toolset: "full" });
    assert.equal(forced.error, true);
    assert.match(forced.text, STARTED_BY_A_PERSON);
    assert.deepEqual(fx.threadRows(transcript.slug, transcript.threadKey), {});
  }
  assert.equal(audits().length, before, "a refused change writes no audit row");
});

test("the principal decides: a person the gateway vouched for and the run API may; an agent and an unvouched name may not", async () => {
  const table: { label: string; claims: Loose; overrides?: Loose; allowed: boolean; refusal?: RegExp }[] = [
    { label: "a member's own turn", claims: {}, allowed: true },
    { label: "an admin's own turn", claims: { authorId: LISTING_ADMIN }, allowed: true },
    { label: "a member's own direct message", claims: { ...slack.dm }, allowed: true },
    { label: "the run API principal", claims: { authorId: API_PRINCIPAL, origin: "api_foreground" }, allowed: true },
    { label: "a spoken task", claims: { origin: "voice_call" }, allowed: true },
    { label: "a request from the person's direct message", claims: { origin: "dm_request" }, allowed: true },
    // Named by something the gateway did not authenticate: nobody, whatever that person's rank.
    { label: "an unvouched run naming a member", claims: { principalTrusted: false, origin: "api_foreground" }, overrides: { toolset: "full" }, allowed: false, refusal: /Only someone taking part in this conversation can change that\./ },
    { label: "an unvouched run naming an admin", claims: { authorId: LISTING_ADMIN, principalTrusted: false, origin: "slack_foreground" }, overrides: { toolset: "full" }, allowed: false, refusal: /Only someone taking part in this conversation can change that\./ },
    // Never minted with an interactive origin; forced here to prove the principal alone refuses.
    { label: "another channel's agent", claims: { authorId: agentPrincipal("other-channel"), origin: "slack_foreground" }, allowed: false, refusal: /Only someone taking part in this conversation can change that\./ },
  ];
  for (const row of table) {
    const claims = thread(slack, row.claims);
    const changed = await call(claims, "change_setting", { key: "runtime.effort", value: "low" }, row.overrides);
    const shown = await call(claims, "list_settings", {}, row.overrides);
    if (row.allowed) {
      assert.equal(changed.error, false, `${row.label}: ${changed.text}`);
      assert.deepEqual(fx.threadRows(claims.slug, claims.threadKey), { effort: "low" }, row.label);
      assert.equal(audits().at(-1)!.author, claims.authorId, row.label);
      assert.match(shown.text, /`runtime\.effort` — Effort: low\./, row.label);
    } else {
      assert.equal(changed.error, true, row.label);
      assert.match(changed.text, row.refusal!, row.label);
      assert.deepEqual(fx.threadRows(claims.slug, claims.threadKey), {}, row.label);
      assert.equal(shown.text, "No setting of this thread can be shown to this run.", row.label);
    }
  }
  // The actor is read from the capability's own facts, never from an argument.
  const ctx = (claims: Loose) => ctxFromClaims({ ...slack.channel, ...claims });
  assert.deepEqual(settingsToolActor(ctx({ authorId: LISTING_MEMBER })), { accountId: LISTING_MEMBER, principal: "person", trusted: true, origin: "slack_foreground" });
  assert.deepEqual(settingsToolActor(ctx({ authorId: LISTING_ADMIN, principalTrusted: false })), { accountId: LISTING_ADMIN, principal: "person", trusted: false, origin: "slack_foreground" });
  assert.deepEqual(settingsToolActor(ctx({ authorId: API_PRINCIPAL, origin: "api_foreground" })), { accountId: API_PRINCIPAL, principal: "api", trusted: false, origin: "api_foreground" });
  assert.equal(settingsToolActor(ctx({ authorId: agentPrincipal("sales") })).principal, "agent");
  // The door hands over nothing that differs from the layer's own rules: no busy refusal (the
  // calling turn is itself running in the thread), no notice line, no approved card.
  const door = settingsToolDoor(ctx({ authorId: LISTING_MEMBER }));
  assert.deepEqual([door.door, door.source, door.surface, door.preserve, door.lane, door.announce, door.cardApproved], ["tool", "mcp", "shared", undefined, undefined, undefined, undefined]);
});

test("a person who lost access to the conversation between two calls is refused by the door's own admission", async () => {
  const subject = "U_SETTINGS_TOOL_LEAVER";
  await setUser(subject, { approved: true, isAdmin: false, name: "Leaver" });
  const claims = thread(slack, { authorId: subject });
  assert.equal((await call(claims, "change_setting", { key: "runtime.effort", value: "high" })).error, false);
  await setUser(subject, { approved: false, isAdmin: false, name: "Leaver" });
  const refused = await call(claims, "change_setting", { key: "runtime.effort", value: "low" });
  assert.deepEqual([refused.error, refused.text], [true, "🚫 The person this turn runs for no longer has access to this conversation. Nothing was changed."]);
  assert.equal((await call(claims, "list_settings")).text, "The person this turn runs for no longer has access to this conversation.");
  assert.deepEqual(fx.threadRows(claims.slug, claims.threadKey), { effort: "high" });
});

// ── 4. The target ────────────────────────────────────────────────────────────────────────────

test("no argument aims the tool at another thread, another conversation or the conversation's default", async () => {
  const mine = thread(slack), other = thread(slack);
  const elsewhere = places.find((place) => place.platform !== "slack")!;
  const smuggled = { key: "runtime.effort", value: "high", scope: "channel", thread: other.threadKey, threadKey: other.threadKey, sessionKey: other.threadKey, settingsThreadKey: other.threadKey,
    channel: elsewhere.channel.channelId, channelId: elsewhere.channel.channelId, slug: elsewhere.channel.slug, target: { slug: elsewhere.channel.slug, sessionKey: other.threadKey }, actor: LISTING_ADMIN };
  const changed = await call(mine, "change_setting", smuggled);
  assert.equal(changed.error, false, changed.text);
  assert.deepEqual(fx.threadRows(mine.slug, mine.threadKey), { effort: "high" });
  assert.deepEqual(fx.threadRows(other.slug, other.threadKey), {});
  assert.deepEqual(fx.threadRows(elsewhere.channel.slug as string, other.threadKey), {});
  assert.deepEqual([audits().at(-1)!.author, audits().at(-1)!.data.thread], [LISTING_MEMBER, mine.threadKey]);
  // The thread is the capability's settings thread: a run on a synthetic key uses the thread that launched it.
  const ctx = ctxFromClaims({ ...slack.channel, threadKey: "1700000000.000100::agent-1", settingsThreadKey: "1700000000.000100", authorId: LISTING_MEMBER });
  assert.deepEqual(settingsToolTarget(ctx), { channelId: slack.channel.channelId, slug: slack.channel.slug, sessionKey: "1700000000.000100" });
});

// ── 5. Refusals ──────────────────────────────────────────────────────────────────────────────

test("an unknown setting and a value the setting cannot take are refused in words and change nothing", async () => {
  const claims = thread(slack);
  const before = audits().length;
  const refused = async (key: string, value: string) => { const result = await call(claims, "change_setting", { key, value }); assert.equal(result.error, true, `${key}=${value}`); return result.text; };
  assert.equal(await refused("runtime.speed", "fast"), "🚫 There is no setting called \"runtime.speed\". Nothing was changed.");
  assert.equal(await refused("constructor", "x"), "🚫 There is no setting called \"constructor\". Nothing was changed.");
  assert.equal(await refused("runtime.effort", "no-such-effort"), "🚫 Choose an effort from: low, medium, high, xhigh, default. Nothing was changed.");
  assert.equal(await refused("runtime.model", "gpt-6.2-sol"), "🚫 That model does not belong to the selected harness. Nothing was changed.");
  assert.equal(await refused("runtime.harness", "no-such-harness"), "🚫 That harness is not one this conversation can run on. Nothing was changed.");
  assert.equal(await refused("runtime.license", "Work"), "🚫 Claude Code has a single license here, so there is nothing to choose. Nothing was changed.");
  assert.deepEqual(fx.threadRows(claims.slug, claims.threadKey), {});
  assert.equal(audits().length, before);
});

test("no setting this door offers needs an approval card, and one that did is refused in words with nothing posted", async () => {
  const { SETTINGS, defineSetting, createSettingsRegistry } = await import("../src/gateway/settings/registry.ts");
  const { createSettingsService, doorRuleFor } = await import("../src/gateway/settings/service.ts");
  const { RUNTIME_SETTINGS } = await import("../src/gateway/settings/runtime.ts");
  const { register } = await import("../src/mcp/tools/settings.ts");
  const claims = thread(slack);
  const ctx = ctxFromClaims(claims);
  // Every setting of this build, on the door and at the scope the tools use.
  for (const definition of SETTINGS.all().filter((item: { scopes: readonly string[] }) => item.scopes.includes("thread"))) {
    for (const origin of INTERACTIVE_ORIGINS) {
      const rule = await doorRuleFor(definition.key, "thread", settingsToolTarget(ctx), settingsToolDoor({ ...ctx, origin }), { value: "x" });
      assert.equal(rule, "open", `${definition.key} from ${origin}`);
    }
  }
  // A setting that asks for a card on this door: the tools hand it to the layer like any other.
  const WHY = "Turning the test switch on needs an organization admin's approval.";
  const guarded = defineSetting<boolean>({
    key: "test.guarded", group: "policy", scopes: ["thread"], label: "Guarded", description: "A switch behind a card.", kind: "toggle", writer: "policy",
    authority: () => "participant", readable: () => "participant",
    doors: { command: "open", menu: "open", activity: "open", admin: "open", voice: "open", tool: { card: "admin", needs: "admin", why: WHY } },
    read: async () => ({ value: false, effective: false, inheritedFrom: null }),
    parse: (raw) => raw === "on",
  });
  const service = createSettingsService(createSettingsRegistry([...RUNTIME_SETTINGS, guarded]));
  const posted: unknown[] = [];
  const daemon = { available: () => true, call: async (...sent: unknown[]) => { posted.push(sent); return {}; } };
  const before = audits().length;
  for (const author of [LISTING_MEMBER, LISTING_ADMIN]) {
    const asAuthor = new Map<string, (args: Loose) => Promise<{ content: { text: string }[]; isError?: boolean }>>();
    register({ registerTool: (name: string, _definition: unknown, handler: never) => { asAuthor.set(name, handler); } } as never,
      { ...ctxFromClaims({ ...claims, authorId: author }), daemon } as never, service);
    const refused = await asAuthor.get("change_setting")!({ key: "test.guarded", value: "on" });
    assert.deepEqual([refused.isError, refused.content[0].text], [true, `🚫 ${WHY} Nothing was changed.`], author);
    // It is listed, with why it cannot be changed from here.
    assert.match((await asAuthor.get("list_settings")!({})).content[0].text, /`test\.guarded` — Guarded: off\. Not changeable from here: Turning the test switch on needs an organization admin's approval\./, author);
  }
  assert.deepEqual([posted, audits().length], [[], before]);
});
