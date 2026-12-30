// The agent's door to the settings layer (src/mcp/tools/settings.ts): `list_settings` and
// `change_setting`, called over a real MCP connection to the control server each caller gets.
// What this file holds the tools to:
//   1. they exist on the full surface only, are offered to everyone and are named in the catalog;
//   2. a person's turn reads and changes its own thread, on every chat system and both harnesses;
//   3. who may: the table per principal and per origin — a run nobody started changes nothing;
//   4. the thread comes from the capability: no argument aims the tool somewhere else;
//   5. a refusal is worded, changes nothing and writes no audit row;
//   6. the conversation's own settings (mode, Auto, network, skill swapping, approved harnesses):
//      listed per caller, changed by whoever may, Clean excluded, the Admin-mode card, the older
//      tool names refused with the call to use now, and the gate deciding as the older tools did.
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
const { AGENT_MESSAGE_TOOLSET, SSH_TOOLSET, buildControlPlane, ctxFromClaims, createGatewayMcpServer, gateAuthz, gateCardTier } = await load("../src/mcp/gateway-server.js");
const { RUN_ORIGINS, INTERACTIVE_ORIGINS, reachesSettings } = await import("../src/gateway/origins.ts");
const { settingsToolActor, settingsToolDoor, settingsToolTarget, settingsToolScope, conversationToolDoor } = await import("../src/mcp/tools/settings.ts");
const { getChannelMeta, patchChannelMeta } = await load("../src/config/store.js");
const { decisionKey, decisionNow, readGateBase } = await import("./fixtures/gate-decision-matrix.ts");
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
    // A session over SSH changes nothing through the agent: it lists only the read-only listing
    // (section 6). A delivered agent message and the memory reviewer have no thread a person is
    // watching: the tools are not there at all.
    for (const who of [LISTING_ADMIN, LISTING_MEMBER]) {
      const ssh = await toolListing({ ...place.channel, authorId: who, toolset: SSH_TOOLSET, origin: "ssh_session" });
      assert.ok(ssh.listed.includes("list_settings") && !ssh.registered.includes("change_setting"), `${place.platform}: ssh, ${who}`);
      assert.equal(ssh.audiences.get("list_settings"), "everyone");
    }
    for (const claims of [
      { ...place.channel, authorId: agentPrincipal("other-channel"), toolset: AGENT_MESSAGE_TOOLSET, origin: "agent_message" },
      { ...place.channel, authorId: LISTING_MEMBER, toolset: "memory-review", origin: "memory_review" },
    ]) {
      const reduced = await toolListing(claims);
      assert.ok(!reduced.registered.includes("list_settings") && !reduced.registered.includes("change_setting"), `${place.platform}: ${claims.toolset}`);
    }
  }
  // The change is in the control-plane gate. For a thread or a person the gate is open to every
  // caller and automatic: the settings layer is the whole check. A conversation's setting is
  // gated per key, as the single-switch tools it replaces were (section 6). Reading has no gate.
  const plane = buildControlPlane({ loadMeta: async () => ({}) });
  const gate = plane.get("change_setting");
  for (const args of [{ key: "runtime.harness", value: "codex" }, { key: "personal.replyMentions", value: "on" }, {}]) {
    assert.deepEqual([gateAuthz(gate, args), gateCardTier(gate, args), await gate.precheck(args), await gate.details(args)], ["any", "", "", null], JSON.stringify(args));
  }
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

test("a reset that leaves the thread on the harness its session started on leads with that, marked as what the person is told", async () => {
  const { saveSession } = await load("../src/gateway/sessions.js");
  const claims = thread(slack, { engine: "codex" });
  // The thread's session was started on Codex; the gateway's default is Claude Code.
  await saveSession(claims.slug, claims.threadKey, "session-kept-by-tool", "codex");
  assert.equal((await call(claims, "change_setting", { key: "runtime.harness", value: "codex" })).error, false);
  const back = await call(claims, "change_setting", { key: "runtime.harness", value: "default" });
  assert.equal(back.error, false, back.text);
  assert.equal(back.text.split(": This session")[0], "Tell the person this first", back.text);
  assert.match(back.text, /^Tell the person this first: This session has no harness or license of its own now, but it started on codex and keeps it: its next message still runs on codex, not on the gateway default \(claude\)\. To move it, set its harness or license to claude for this session\. Stored for this thread — Harness: codex \(this session started on it and keeps it; the gateway default is claude\)/);
  // Nothing after the headline says the change applies with the next message: the session does not move.
  assert.doesNotMatch(back.text, /applies from the next message|follows the (conversation|gateway)/);
  assert.equal(fx.threadRows(claims.slug, claims.threadKey).engine, undefined);
});

// ── 3. Who may ───────────────────────────────────────────────────────────────────────────────

test("the origin decides: only a turn a person started and is watching changes or reads a setting", async () => {
  assert.deepEqual([...INTERACTIVE_ORIGINS].sort(), ["api_foreground", "dm_request", "googlechat_foreground", "msteams_foreground", "side_question", "slack_foreground", "voice_call"]);
  // A side question (0.7.3) waits in the interactive lane but only reads: it reaches no setting.
  assert.deepEqual(RUN_ORIGINS.filter(reachesSettings).sort(), ["api_foreground", "dm_request", "googlechat_foreground", "msteams_foreground", "slack_foreground", "voice_call"]);
  for (const origin of RUN_ORIGINS) {
    // The same trusted person and the full surface for every origin: the origin alone differs.
    const claims = thread(slack, { origin });
    const changed = await call(claims, "change_setting", { key: "runtime.effort", value: "high" }, { toolset: "full" });
    const shown = await call(claims, "list_settings", {}, { toolset: "full" });
    if (reachesSettings(origin)) {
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
  assert.deepEqual([door.door, door.source, door.surface, door.lane, door.announce, door.cardApproved], ["tool", "mcp", "shared", undefined, undefined, undefined]);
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
  // Antigravity's own id is a license-only template: refused with the remedy until a license exists.
  assert.equal(await refused("runtime.harness", "agy"), "🚫 Antigravity runs through an added license. An organization admin adds one on the gateway's Licenses page, then picks Antigravity again. Nothing was changed.");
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
    for (const origin of RUN_ORIGINS.filter(reachesSettings)) {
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

// ── 6. The conversation's own settings ───────────────────────────────────────────────────────
// `set_channel_admin_mode`, `set_channel_bash`, `set_channel_network`, `set_channel_auto_mode`,
// `set_channel_skill_swap` and `get/set_channel_approved_harnesses` became keys of these two tools
// in 0.7.3; the older names are retired (src/mcp/tool-names.ts): a call by one is refused with
// the call to use now.

const MERGED = ["set_channel_admin_mode", "set_channel_bash", "set_channel_network", "set_channel_auto_mode", "set_channel_skill_swap", "set_channel_approved_harnesses", "get_channel_approved_harnesses"];
// The settings layer's refusals (src/gateway/settings/authority.ts), as change_setting answers them.
const LAYER_ADMINS = "🚫 Only organization admins can change that. Nothing was changed.";
const LAYER_SHARED_POSTURE = "🚫 Only organization admins change a shared conversation's mode, Auto and Clean. Nothing was changed.";
const LAYER_MANAGERS = "🚫 Only someone who manages this conversation can change that. Nothing was changed.";
const conversationAudits = (slug: string) => fx.events("channel_meta_changed").filter((row) => row.slug === slug);
const flagsOf = async (slug: string) => {
  const meta = await getChannelMeta(slug) as Loose;
  return { adminMode: Boolean(meta.adminMode), allowBash: Boolean(meta.allowBash), autoMode: Boolean(meta.autoMode), allowNetwork: Boolean(meta.allowNetwork), cleanMode: Boolean(meta.cleanMode) };
};
/** A stored channel of its own (only fx.PEOPLE.manager manages it), and its turn's claims for `who`. */
async function conversation(extra: Loose = {}) {
  await fx.seedPeople();
  const place = await fx.channel({ access: "approved", ...extra });
  return { ...place, as: (who: string, more: Loose = {}): Loose => ({ ...place, threadKey: `17100${String(++sequence).padStart(5, "0")}.000100`, origin: "slack_foreground", engine: "claude", principalTrusted: true, toolset: "", authorId: who, ...more }) };
}

test("the scope of a key comes from its definition: runtime is a thread's, personal a person's, posture and policy the conversation's", () => {
  assert.deepEqual(["runtime.harness", "runtime.license", "runtime.model", "runtime.effort"].map(settingsToolScope), ["thread", "thread", "thread", "thread"]);
  assert.equal(settingsToolScope("personal.replyMentions"), "person");
  assert.deepEqual(["posture.mode", "posture.auto", "posture.lean", "posture.network", "posture.skillSwap", "policy.approvedHarnesses"].map(settingsToolScope), Array(6).fill("channel"));
  // A name the registry does not hold is answered as a thread's, where the layer refuses it in words.
  assert.equal(settingsToolScope("no.such"), "thread");
  // Only a click on a saved card is an approved card; every other origin is the plain door.
  const claims = { ...slack.channel, authorId: LISTING_ADMIN };
  assert.equal(conversationToolDoor(ctxFromClaims({ ...claims, origin: "approval" })).cardApproved, true);
  for (const origin of ["slack_foreground", "api_foreground", "schedule"]) assert.equal(conversationToolDoor(ctxFromClaims({ ...claims, origin })).cardApproved, undefined, origin);
});

test("list_settings shows this conversation's settings with who may change them, and the approvable licenses to an admin only", async () => {
  const place = await conversation();
  const sections = async (who: string, more: Loose = {}) => {
    const text = (await call(place.as(who, more), "list_settings")).text;
    const [thread, conversationPart = ""] = text.split("Settings of this conversation (every thread here):");
    return { thread, conversation: conversationPart, line: (key: string) => conversationPart.split("\n").find((line) => line.startsWith(`- \`${key}\``)) || "" };
  };
  const admin = await sections(fx.PEOPLE.admin);
  // The thread's own settings stay in the thread section, the conversation's in their own.
  assert.match(admin.thread, /`runtime\.effort` — Effort:/);
  assert.doesNotMatch(admin.thread, /posture\.|policy\./);
  assert.doesNotMatch(admin.conversation, /runtime\./);
  assert.match(admin.line("posture.mode"), /— Mode: read\. Choices: read \(Read-only\), worker \(Worker\), admin \(Admin\) \[approval card\]\./);
  assert.match(admin.line("posture.auto"), /— Auto: off\./);
  assert.match(admin.line("posture.network"), /— Network: (on|off)\./);
  assert.match(admin.line("policy.approvedHarnesses"), /— Approved harnesses: every harness and license \(no restriction\)\./);
  assert.match(admin.line("policy.approvedHarnesses"), /harness:codex \(Codex \(any license\)\)/, "an admin sees what could be approved");
  for (const key of ["posture.mode", "posture.auto", "posture.network", "policy.approvedHarnesses"]) assert.doesNotMatch(admin.line(key), /Not changeable/, key);
  assert.match(admin.conversation, /Change one with `change_setting` too \(a switch takes on or off\)\./);
  // Clean is excluded from this door: not offered at all, to anyone.
  assert.equal(admin.line("posture.lean"), "");

  const member = await sections(fx.PEOPLE.member);
  for (const key of ["posture.mode", "posture.auto", "posture.network", "posture.skillSwap", "policy.approvedHarnesses"]) assert.match(member.line(key), /Not changeable from here: /, `member: ${key}`);
  assert.doesNotMatch(member.line("policy.approvedHarnesses"), /harness:codex/, "what could be approved is an admin's list");
  const manager = await sections(fx.PEOPLE.manager);
  assert.match(manager.line("posture.mode"), /Not changeable from here: /, "a manager does not change the mode");
  assert.doesNotMatch(manager.line("posture.skillSwap"), /Not changeable from here: Only/, "a manager changes skill swapping");
  // The older read is refused with the call to use now.
  const older = await call(place.as(fx.PEOPLE.admin), "get_channel_approved_harnesses");
  assert.equal(older.error, true);
  assert.match(older.text, /^`get_channel_approved_harnesses` is not a gateway tool any more .* Call `list_settings`\./);
});

test("a session over SSH still reads the conversation's approved harnesses under the new name, is told the new name for the older one, and changes nothing", async () => {
  const place = await conversation();
  const ssh = { toolset: SSH_TOOLSET, origin: "ssh_session" };
  const admin = await call(place.as(fx.PEOPLE.admin, ssh), "list_settings");
  assert.equal(admin.error, false, admin.text);
  assert.match(admin.text, /^Approved here: every harness and license \(no restriction\)\.\nEntries an admin can approve \(pass them to `change_setting` with key `policy\.approvedHarnesses`\):/);
  assert.match(admin.text, /harness:codex/);
  const member = await call(place.as(fx.PEOPLE.member, ssh), "list_settings");
  // Since 0.7.3 it also reads the work folder, the additional folders, the Drive folder (in the
  // words of the older readers) and, with current access, the VPN status; and says where to change them.
  assert.equal(member.text, [
    "Approved here: every harness and license (no restriction).\nOnly an organization admin can change this list.",
    "This channel uses the default gateway working folder (~/ChannelGate/<platform>/<channel>).",
    "This channel mounts no additional folders. Its container sees only its working folder, clean workspace and artifacts.",
    /^No Google Drive folder is linked to this channel \(sync off\)\.\n/,
    'VPN: {"configured":false,"allowNetwork":false,"missingSecrets":[],"enabled":false,"running":false,"busy":false,"state":"unconfigured","message":"VPN is not configured. An administrator must import the profile and prepare the service first."}',
    "Settings are only read in an SSH session: change them from a chat turn in this conversation (`change_setting`) or in its Settings.",
  ].map((part, index) => (typeof part === "string" ? part : member.text.split("\n\n")[index])).join("\n\n"));
  assert.match(member.text.split("\n\n")[3], /^No Google Drive folder is linked to this channel \(sync off\)\.\n/);
  // The older name is refused with the call to use now: list_settings is offered here.
  for (const who of [fx.PEOPLE.admin, fx.PEOPLE.member]) {
    const older = await call(place.as(who, ssh), "get_channel_approved_harnesses");
    assert.equal(older.error, true, who);
    assert.match(older.text, /nothing was run\. Call `list_settings`\./, who);
  }
  // Nothing is changed over SSH: the change tool is not there, and the older name says so.
  const before = await flagsOf(place.slug);
  assert.match((await call(place.as(fx.PEOPLE.admin, ssh), "change_setting", { key: "posture.network", value: "on" })).text, /not found/i);
  assert.equal((await call(place.as(fx.PEOPLE.admin, ssh), "set_channel_network", { enabled: true })).text,
    "`set_channel_network` is not a gateway tool any more (renamed in 0.7.3); nothing was run. It was renamed to `change_setting`, which this session does not offer.");
  assert.deepEqual(await flagsOf(place.slug), before);
});

test("who may change a conversation's setting: admin, manager, member, the owner of a direct message and the run API principal", async () => {
  const place = await conversation();
  const dm = await fx.directMessage(fx.PEOPLE.owner);
  const dmTurn: Loose = { ...dm, threadKey: "1710000000.000200", origin: "slack_foreground", engine: "claude", principalTrusted: true, toolset: "", authorId: fx.PEOPLE.owner };
  // The gate decides who may ask; its refusal is the settings layer's own, as on every other door.
  const ADMINS = (_key: string) => LAYER_ADMINS;
  const SHARED = (_key: string) => LAYER_SHARED_POSTURE;
  const MANAGERS = (_key: string) => LAYER_MANAGERS;
  type Row = { who: string; claims: Loose; key: string; value: string; said: RegExp | string };
  const rows: Row[] = [
    // An organization admin changes every switch at once, with the old tools' words.
    { who: "admin", claims: place.as(fx.PEOPLE.admin), key: "posture.mode", value: "worker", said: /^✅ Bash \+ file edits ON inside this channel's container/ },
    { who: "admin", claims: place.as(fx.PEOPLE.admin), key: "posture.auto", value: "on", said: /^✅ Auto mode ON — engine tool prompts auto-approved/ },
    { who: "admin", claims: place.as(fx.PEOPLE.admin), key: "posture.network", value: "off", said: /^(✅ Network OFF|Nothing changed: this conversation already has that\.$)/ },
    { who: "admin", claims: place.as(fx.PEOPLE.admin), key: "posture.auto", value: "off", said: /^✅ Auto mode OFF/ },
    // A channel manager changes skill swapping and nothing else of the posture.
    { who: "manager", claims: place.as(fx.PEOPLE.manager), key: "posture.mode", value: "read", said: SHARED("posture.mode") },
    { who: "manager", claims: place.as(fx.PEOPLE.manager), key: "posture.auto", value: "on", said: SHARED("posture.auto") },
    { who: "manager", claims: place.as(fx.PEOPLE.manager), key: "posture.network", value: "on", said: ADMINS("posture.network") },
    { who: "manager", claims: place.as(fx.PEOPLE.manager), key: "policy.approvedHarnesses", value: "all", said: ADMINS("policy.approvedHarnesses") },
    { who: "manager", claims: place.as(fx.PEOPLE.manager), key: "posture.skillSwap", value: "off", said: /^(✅ Skill engine\/model swapping OFF|Nothing changed: this conversation already has that\.$)/ },
    // A member changes none of it.
    ...["posture.mode", "posture.auto", "posture.network", "policy.approvedHarnesses"].map((key) => ({ who: "member", claims: place.as(fx.PEOPLE.member), key, value: key === "posture.mode" ? "read" : key === "policy.approvedHarnesses" ? "all" : "on", said: key.startsWith("posture.") && key !== "posture.network" ? SHARED(key) : ADMINS(key) })),
    { who: "member", claims: place.as(fx.PEOPLE.member), key: "posture.skillSwap", value: "on", said: MANAGERS("posture.skillSwap") },
    // The owner of a direct message who is no organization admin: the mode, Auto and network are an admin's there too.
    { who: "DM owner", claims: dmTurn, key: "posture.mode", value: "worker", said: ADMINS("posture.mode") },
    { who: "DM owner", claims: dmTurn, key: "posture.network", value: "on", said: ADMINS("posture.network") },
    // The run API key is an admin credential.
    { who: "API principal", claims: place.as(API_PRINCIPAL, { origin: "api_foreground" }), key: "posture.network", value: "on", said: /^✅ Network ON/ },
    { who: "API principal", claims: place.as(API_PRINCIPAL, { origin: "api_foreground" }), key: "posture.network", value: "off", said: /^✅ Network OFF/ },
  ];
  const approvals: unknown[] = [];
  for (const row of rows) {
    const before = await flagsOf(String(row.claims.slug));
    const audited = conversationAudits(String(row.claims.slug)).length;
    const result = await withGatewayClient(row.claims, async (client) => bodyText(await client.callTool({ name: "change_setting", arguments: { key: row.key, value: row.value } })),
      { handlers: { approval: (body: unknown) => { approvals.push(body); return { pending: true, approvalId: "never" }; } } });
    const label = `${row.who}: ${row.key}=${row.value} — ${result}`;
    if (typeof row.said === "string") assert.equal(result, row.said, label); else assert.match(result, row.said, label);
    if (result.startsWith("🚫")) {
      assert.deepEqual(await flagsOf(String(row.claims.slug)), before, `${label}: nothing changed`);
      assert.equal(conversationAudits(String(row.claims.slug)).length, audited, `${label}: no audit row`);
    } else if (result.startsWith("✅")) {
      const row2 = conversationAudits(String(row.claims.slug)).at(-1)!;
      assert.deepEqual([row2.author, (row2.data as Loose).source], [row.claims.authorId, "mcp"], `${label}: audited as the caller, source mcp`);
    }
  }
  assert.deepEqual(approvals, [], "none of these changes posts a card");
  assert.deepEqual(await flagsOf(place.slug), { adminMode: false, allowBash: true, autoMode: false, allowNetwork: false, cleanMode: false });
});

test("runtime keys stay a thread's, a conversation's key never writes a thread, and Clean is excluded", async () => {
  const place = await conversation();
  const claims = place.as(fx.PEOPLE.admin);
  const before = await getChannelMeta(place.slug);
  assert.equal((await call(claims, "change_setting", { key: "runtime.effort", value: "high" })).error, false);
  assert.deepEqual(fx.threadRows(place.slug, String(claims.threadKey)), { effort: "high" });
  assert.deepEqual(await getChannelMeta(place.slug), before, "a thread's setting is not the conversation's");
  assert.match((await call(claims, "change_setting", { key: "posture.auto", value: "on" })).text, /^✅ Auto mode ON/);
  assert.deepEqual(fx.threadRows(place.slug, String(claims.threadKey)), { effort: "high" }, "the conversation's switch is not the thread's");
  // Clean: listed, never changed by the agent, for anyone.
  for (const who of [fx.PEOPLE.admin, fx.PEOPLE.member]) {
    const lean = await call(place.as(who), "change_setting", { key: "posture.lean", value: "on" });
    assert.deepEqual([lean.error, lean.text], [true, "🚫 Clean is changed by an organization admin, in the conversation's settings or by typing /clean-mode channel. Nothing was changed."], who);
  }
  assert.equal((await flagsOf(place.slug)).cleanMode, false);
  // A value the switch cannot take, a mode that is no mode.
  assert.match((await call(claims, "change_setting", { key: "posture.network", value: "sometimes" })).text, /^🚫 .*Nothing was changed\.$/);
  assert.match((await call(claims, "change_setting", { key: "posture.mode", value: "superuser" })).text, /^🚫 .*Nothing was changed\.$/);
});

test("entering or leaving Admin mode is an admin's card: refused in the turn, applied from the click, and a card saved under the older name is refused at the click", async () => {
  const place = await conversation({ allowBash: true });
  const approvals: Loose[] = [];
  const handlers = { approval: (body: Loose) => { approvals.push(body); return { pending: true, approvalId: `card-${approvals.length}` }; } };
  // Through the gate: the card is posted, at the admin tier, with the words the older tool used.
  const asked = await withGatewayClient(place.as(fx.PEOPLE.admin), async (client) => bodyText(await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "admin" } })), { handlers });
  assert.match(asked, /^⏳ `change_setting` for `posture\.mode` is awaiting approval \(request card-1\)/);
  assert.equal(approvals.length, 1);
  assert.deepEqual([approvals[0].approvalType, approvals[0].requiredTier, (approvals[0].durableAction as Loose).tool, (approvals[0].durableAction as Loose).args],
    ["agent", "admin", "change_setting", { key: "posture.mode", value: "admin" }]);
  assert.equal((approvals[0].toolInput as Loose).details, "Turn ADMIN MODE (no sandbox, no prompts for admin authors) ON for this channel.");
  assert.equal((await flagsOf(place.slug)).adminMode, false, "nothing changes before the click");
  // The handler, reached without the gate in a person's turn, refuses: only the click applies it.
  const inTurn = await createGatewayMcpServer(ctxFromClaims(place.as(fx.PEOPLE.admin))).invokeApproved("change_setting", { key: "posture.mode", value: "admin" });
  assert.deepEqual(inTurn, { ok: false, text: "🚫 Switching a conversation into or out of Admin mode through the agent needs an organization admin's approval card. Nothing was changed." });
  // The click: the run with origin "approval", as the requester.
  const clicked = await createGatewayMcpServer(ctxFromClaims(place.as(fx.PEOPLE.admin, { origin: "approval" }))).invokeApproved("change_setting", { key: "posture.mode", value: "admin" });
  assert.equal(clicked.ok, true, clicked.text);
  assert.match(clicked.text, /^✅ Admin mode ON — admin authors bypass engine tool permission prompts/);
  assert.equal((await flagsOf(place.slug)).adminMode, true);
  const audit = conversationAudits(place.slug).at(-1)!;
  assert.deepEqual([audit.author, (audit.data as Loose).source], [fx.PEOPLE.admin, "mcp"]);
  assert.ok(((audit.data as Loose).keys as string[]).includes("adminMode"), "the audit row names the switch");
  // A card saved before the upgrade, under the older name, is refused at the click: nothing changes.
  await assert.rejects(createGatewayMcpServer(ctxFromClaims(place.as(fx.PEOPLE.admin, { origin: "approval" }))).invokeApproved("set_channel_admin_mode", { enabled: false }),
    /unknown gateway tool "set_channel_admin_mode"/);
  assert.equal((await flagsOf(place.slug)).adminMode, true, "the refused card changed nothing");
  // Leaving Admin mode from a card for Worker keeps the shell, and says Admin mode is off.
  const older = await createGatewayMcpServer(ctxFromClaims(place.as(fx.PEOPLE.admin, { origin: "approval" }))).invokeApproved("change_setting", { key: "posture.mode", value: "worker" });
  assert.equal(older.ok, true, older.text);
  assert.match(older.text, /^✅ Admin mode OFF/);
  assert.deepEqual(await flagsOf(place.slug), { adminMode: false, allowBash: true, autoMode: false, allowNetwork: false, cleanMode: false }, "leaving Admin mode keeps Worker where the channel had shell access");
  // Leaving it for Read-only lands on Read-only, and the answer still says Admin mode is off.
  await patchChannelMeta(place.slug, { adminMode: true, allowBash: false, autoMode: false });
  const toRead = await createGatewayMcpServer(ctxFromClaims(place.as(fx.PEOPLE.admin, { origin: "approval" }))).invokeApproved("change_setting", { key: "posture.mode", value: "read" });
  assert.equal(toRead.ok, true, toRead.text);
  assert.match(toRead.text, /^✅ Admin mode OFF — this channel is back to the restricted tool allowlist/);
  assert.deepEqual(await flagsOf(place.slug), { adminMode: false, allowBash: false, autoMode: false, allowNetwork: false, cleanMode: false });
  await patchChannelMeta(place.slug, { allowBash: true });
  // Leaving Admin mode asks for the card too; asking for the mode it already has posts none.
  await patchChannelMeta(place.slug, { adminMode: true });
  approvals.length = 0;
  const leave = await withGatewayClient(place.as(fx.PEOPLE.admin), async (client) => bodyText(await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "read" } })), { handlers });
  assert.match(leave, /awaiting approval/);
  assert.match(String((approvals[0].toolInput as Loose).details), /LEAVES Admin mode/);
  const same = await withGatewayClient(place.as(fx.PEOPLE.admin), async (client) => bodyText(await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "admin" } })), { handlers });
  assert.equal(same, "Nothing changed: this conversation already has that.");
  assert.equal(approvals.length, 1, "a request that changes nothing posts no card");
  // A member asking for Admin mode is refused before any card.
  const member = await withGatewayClient(place.as(fx.PEOPLE.member), async (client) => bodyText(await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "admin" } })), { handlers });
  assert.equal(member, LAYER_ADMINS);
  assert.equal(approvals.length, 1);
});

test("the gate decides each older tool's calls as the frozen base recorded, but for a request that changes nothing", async () => {
  // A request for the mode a conversation already has changes nothing, so it posts no card: the
  // older admin-mode tool posted one for every call (reviewed in test/retired-tool-names.test.ts too).
  const rows = readGateBase().filter((row) => MERGED.includes(row.tool));
  assert.ok(rows.length >= 40, `the base holds the merged tools' rows (${rows.length})`);
  let cardless = 0;
  for (const row of rows) {
    const today = await decisionNow(row);
    assert.ok(today, decisionKey(row));
    assert.deepEqual([today!.authz, today!.tier, today!.precheck], [row.authz, row.tier, row.precheck], decisionKey(row));
    if (today!.card === row.card) continue;
    assert.equal(row.tool, "set_channel_admin_mode", decisionKey(row));
    assert.equal(today!.card, false, decisionKey(row));
    cardless += 1;
  }
  assert.equal(cardless, 6, "the six reviewed no-change rows");
});

// ── 6. The work folder, additional folders, Drive folder, VPN and agent profile (0.7.3) ────────
// The twelve older tools that read or changed these are retired names of the two settings tools.
// The answers keep their words; who may ask is as before, but only a turn a person started.

const FOLDED = ["get_channel_workdir", "set_channel_workdir", "clear_channel_workdir", "list_channel_folders", "add_channel_folder", "remove_channel_folder",
  "get_channel_drive_folder", "set_channel_drive_folder", "clear_channel_drive_folder", "get_channel_vpn_status", "set_channel_vpn", "set_channel_agent_profile"];
const { tempDir: folderTemp, testLicenseEnv } = await load("./helpers.js");
const { workspaceFolder } = await load("../src/config/paths.js");
const { realpathSync, mkdirSync } = await import("node:fs");
const pathModule = await import("node:path");
const FOLD_ROOT = realpathSync(folderTemp("cg-settings-tool-root-"));
const folder = (...parts: string[]) => { const at = pathModule.join(FOLD_ROOT, ...parts); mkdirSync(at, { recursive: true }); return realpathSync(at); };
const FOLD_PROJECT = folder("Code", "project");
const FOLD_SHARED = folder("Shared", "data");
const SERVICE_ACCOUNT = "drive-sync@example.iam.gserviceaccount.com";
/** One change_setting through the gate, as `claims` make the caller; approvals are recorded, never decided. */
async function folded(claims: Loose, key: string, value: string, { overrides = {}, handlers = {}, approvals = [] as Loose[] }: { overrides?: Loose; handlers?: Loose; approvals?: Loose[] } = {}): Promise<string> {
  return withGatewayClient(claims, async (client) => bodyText(await client.callTool({ name: "change_setting", arguments: { key, value } })),
    { overrides, handlers: { approval: (body: Loose) => { approvals.push(body); return { pending: true, approvalId: `fold-${approvals.length}` }; }, ...handlers } });
}
/** The saved call applied as the daemon applies a click: a run with origin `approval`, as the requester. */
const clicked = (claims: Loose, args: Loose) => createGatewayMcpServer(ctxFromClaims({ ...claims, origin: "approval" })).invokeApproved("change_setting", args);
const folderCard = (dir: string, mode: "ro" | "rw") =>
  `Mount the host folder ${dir} into THIS channel's container at the same path, ${mode === "ro" ? "read-only" : "read-write"}, beside its working folder? Every run here (turns, background jobs, schedules, memory reviews) will see it until an admin removes it.`;
const metaOf = async (slug: string) => (await getChannelMeta(slug)) as Loose;

test("the twelve folded tools are retired names: each answers with the call to use now and changes nothing", async () => {
  saveSettings({ fsRoots: [FOLD_ROOT] });
  const place = await conversation();
  const before = JSON.stringify(await metaOf(place.slug));
  for (const name of FOLDED) {
    assert.equal(GATEWAY_TOOL_NAMES.includes(name), false, name);
    const older = await call(place.as(fx.PEOPLE.admin), name, name === "set_channel_workdir" ? { path: FOLD_PROJECT } : {});
    assert.equal(older.error, true, name);
    assert.match(older.text, new RegExp(`^\`${name}\` is not a gateway tool any more .*nothing was run\\. Call \`(list_settings|change_setting)\``), name);
  }
  assert.equal(JSON.stringify(await metaOf(place.slug)), before, "no older name changed the conversation");
});

test("who may change the work folder, folders, Drive folder, VPN and profile: admin, manager, member, DM owner, run API and agent", async () => {
  saveSettings({ fsRoots: [FOLD_ROOT] });
  const place = await conversation();
  const dm = await fx.directMessage(fx.PEOPLE.owner);
  const dmTurn: Loose = { ...dm, threadKey: "1710000000.000300", origin: "slack_foreground", engine: "claude", principalTrusted: true, toolset: "", authorId: fx.PEOPLE.owner };
  const ADMINS = (_key: string) => LAYER_ADMINS;
  const MANAGERS = (_key: string) => LAYER_MANAGERS;
  const PROFILE_CALLER = (key: string) => `Couldn't request \`change_setting\` for \`${key}\`: Only this channel's authenticated managers or admins with current channel access can edit its agent profile. No approval card was posted and nothing was changed.`;
  const api = place.as(API_PRINCIPAL, { origin: "api_foreground" });
  const rows: { who: string; claims: Loose; key: string; value: string; said: RegExp | string }[] = [
    // An organization admin: the work folder, and the profile as a manager would.
    { who: "admin", claims: place.as(fx.PEOPLE.admin), key: "workspace.workDir", value: FOLD_PROJECT, said: new RegExp(`^✅ This channel now runs in:\\n${FOLD_PROJECT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\nActive on the next message\\. \\(Dangerous tools still also require admin mode \\+ an admin author\\.\\)$`) },
    { who: "admin", claims: place.as(fx.PEOPLE.admin), key: "workspace.workDir", value: "none", said: "✅ Reverted to the default gateway working folder (on the next message)." },
    { who: "admin", claims: place.as(fx.PEOPLE.admin), key: "directory.hidden", value: "on", said: /^✅ Agent profile saved for this channel\. Discovery uses it on the next lookup\.\n\{.*"hidden":true\}$/ },
    // A channel manager: the profile, never the folders.
    { who: "manager", claims: place.as(fx.PEOPLE.manager), key: "directory.description", value: "Answers billing questions.", said: /^✅ Agent profile saved for this channel\..*\n\{"description":"Answers billing questions\.","examples":\[\],"hidden":true\}$/ },
    { who: "manager", claims: place.as(fx.PEOPLE.manager), key: "workspace.workDir", value: FOLD_PROJECT, said: ADMINS("workspace.workDir") },
    { who: "manager", claims: place.as(fx.PEOPLE.manager), key: "workspace.extraFolders", value: `add ${FOLD_SHARED} ro`, said: ADMINS("workspace.extraFolders") },
    { who: "manager", claims: place.as(fx.PEOPLE.manager), key: "workspace.driveFolder", value: "https://drive.google.com/drive/folders/abc", said: ADMINS("workspace.driveFolder") },
    // A member: none of it.
    { who: "member", claims: place.as(fx.PEOPLE.member), key: "workspace.workDir", value: FOLD_PROJECT, said: ADMINS("workspace.workDir") },
    { who: "member", claims: place.as(fx.PEOPLE.member), key: "workspace.extraFolders", value: `remove ${FOLD_SHARED}`, said: ADMINS("workspace.extraFolders") },
    { who: "member", claims: place.as(fx.PEOPLE.member), key: "workspace.driveFolder", value: "off", said: ADMINS("workspace.driveFolder") },
    { who: "member", claims: place.as(fx.PEOPLE.member), key: "vpn.enabled", value: "on", said: MANAGERS("vpn.enabled") },
    { who: "member", claims: place.as(fx.PEOPLE.member), key: "directory.description", value: "x", said: MANAGERS("directory.description") },
    // The owner of a direct message who is no organization admin: the folders are an admin's there too.
    { who: "DM owner", claims: dmTurn, key: "workspace.workDir", value: FOLD_PROJECT, said: ADMINS("workspace.workDir") },
    { who: "DM owner", claims: dmTurn, key: "workspace.extraFolders", value: `add ${FOLD_SHARED} ro`, said: ADMINS("workspace.extraFolders") },
    // The run API key is an admin credential: the work folder is open to it, the profile is not.
    { who: "API principal", claims: api, key: "workspace.workDir", value: FOLD_PROJECT, said: /^✅ This channel now runs in:\n/ },
    { who: "API principal", claims: api, key: "workspace.workDir", value: "none", said: /^✅ Reverted to the default gateway working folder/ },
    ...["directory.description", "directory.examples", "directory.hidden"].map((key) => ({ who: "API principal", claims: api, key, value: key === "directory.hidden" ? "off" : "From the API", said: PROFILE_CALLER(key) })),
    // Another conversation's agent: refused before anything is written.
    ...["workspace.workDir", "directory.description"].map((key) => ({ who: "agent", claims: place.as(agentPrincipal("other-channel")), key, value: key === "workspace.workDir" ? FOLD_PROJECT : "x", said: /^🚫 / })),
  ];
  for (const row of rows) {
    const slug = String(row.claims.slug);
    const before = JSON.stringify(await metaOf(slug));
    const audited = conversationAudits(slug).length;
    const result = await folded(row.claims, row.key, row.value);
    const label = `${row.who}: ${row.key}=${row.value} — ${result}`;
    if (typeof row.said === "string") assert.equal(result, row.said, label); else assert.match(result, row.said, label);
    if (!result.startsWith("✅")) {
      assert.equal(JSON.stringify(await metaOf(slug)), before, `${label}: nothing changed`);
      assert.equal(conversationAudits(slug).length, audited, `${label}: no audit row`);
    }
  }
  const stored = await metaOf(place.slug);
  assert.equal(stored.workDir || "", "");
  assert.deepEqual(stored.agentDirectory, { description: "Answers billing questions.", examples: [], hidden: true });
});

test("only a turn a person started changes them: schedules, background work, loops and a voice call are refused", async () => {
  saveSettings({ fsRoots: [FOLD_ROOT] });
  const place = await conversation();
  const before = JSON.stringify(await metaOf(place.slug));
  const changes: [string, string][] = [["workspace.workDir", FOLD_PROJECT], ["workspace.extraFolders", `add ${FOLD_SHARED} ro`], ["workspace.extraFolders", `remove ${FOLD_SHARED}`],
    ["workspace.driveFolder", "https://drive.google.com/drive/folders/abc"], ["workspace.driveFolder", "off"], ["vpn.enabled", "on"],
    ["directory.description", "From a schedule"], ["directory.examples", "one"], ["directory.hidden", "on"]];
  for (const origin of ["schedule", "background_agent", "continuation"]) {
    for (const [key, value] of changes) {
      assert.match(await folded(place.as(fx.PEOPLE.admin, { origin }), key, value), STARTED_BY_A_PERSON, `${origin}: ${key}`);
    }
  }
  // A spoken task is a person's turn, but a call changes none of these (the voice door's
  // exclusion), and posts no card a click could apply as the plain tool door: not for a folder,
  // and not for Admin mode either.
  const approvals: Loose[] = [];
  for (const [key, value] of [...changes.filter(([key]) => key !== "vpn.enabled"), ["posture.mode", "admin"] as [string, string]]) {
    assert.equal(await folded(place.as(fx.PEOPLE.admin, { origin: "voice_call" }), key, value, { approvals }),
      "🚫 A request made through another conversation or a call cannot change this setting. Change it in the conversation itself. Nothing was changed.", `voice_call: ${key}`);
  }
  assert.deepEqual(approvals, [], "no card was posted for a call");
  assert.equal(JSON.stringify(await metaOf(place.slug)), before);
});

test("adding an additional folder posts the older tool's admin card; a saved card applies once on the click and fails when the requester lost the authority", async () => {
  saveSettings({ fsRoots: [FOLD_ROOT] });
  const place = await conversation();
  const requester = "U0SETFOLDREQ";
  await setUser(requester, { name: "Folder requester", approved: true, isAdmin: true });
  const turn = place.as(requester);
  const approvals: Loose[] = [];
  // Widening: a card per new entry, in the older tool's words, at the admin tier; nothing stored yet.
  const asked = await folded(turn, "workspace.extraFolders", `add ${FOLD_SHARED} ro`, { approvals });
  assert.match(asked, /^⏳ `change_setting` for `workspace\.extraFolders` is awaiting approval \(request fold-1\)/);
  assert.equal(approvals.length, 1);
  assert.deepEqual([approvals[0].approvalType, approvals[0].requiredTier, (approvals[0].durableAction as Loose).tool, (approvals[0].durableAction as Loose).args],
    ["agent", "admin", "change_setting", { key: "workspace.extraFolders", value: `add ${FOLD_SHARED} ro` }]);
  assert.equal((approvals[0].toolInput as Loose).details, folderCard(FOLD_SHARED, "ro"));
  assert.deepEqual((await metaOf(place.slug)).extraFolders || [], [], "nothing is mounted before the click");
  // The click applies it once.
  const first = await clicked(turn, { key: "workspace.extraFolders", value: `add ${FOLD_SHARED} ro` });
  assert.equal(first.ok, true, first.text);
  assert.equal(first.text, `✅ ${FOLD_SHARED} is now mounted into this channel's container (read-only) at the same path. Active on the next message, which recreates the container.`);
  assert.deepEqual((await metaOf(place.slug)).extraFolders, [{ path: FOLD_SHARED, mode: "ro" }]);
  const again = await clicked(turn, { key: "workspace.extraFolders", value: `add ${FOLD_SHARED} ro` });
  assert.match(again.text, /^(Nothing changed|🚫)/, "a second click mounts nothing more");
  assert.deepEqual((await metaOf(place.slug)).extraFolders, [{ path: FOLD_SHARED, mode: "ro" }]);
  // Turning it read-write widens again: a card; removing it only narrows: none, in the turn.
  approvals.length = 0;
  assert.match(await folded(turn, "workspace.extraFolders", `add ${FOLD_SHARED} rw`, { approvals }), /awaiting approval/);
  assert.equal((approvals[0].toolInput as Loose).details, folderCard(FOLD_SHARED, "rw"));
  approvals.length = 0;
  assert.equal(await folded(turn, "workspace.extraFolders", `remove ${FOLD_SHARED}`, { approvals }), `✅ ${FOLD_SHARED} is no longer mounted into this channel's container (on the next message).`);
  assert.equal(approvals.length, 0, "removing posts no card");
  // A card the requester could ask for, clicked after they lost the authority, changes nothing.
  await setUser(requester, { name: "Folder requester", approved: true, isAdmin: false });
  const lost = await clicked(turn, { key: "workspace.extraFolders", value: `add ${FOLD_SHARED} ro` });
  assert.match(lost.text, /^🚫 /, lost.text);
  assert.deepEqual((await metaOf(place.slug)).extraFolders, []);
  // A card saved under the older name before the upgrade is refused at the click.
  await setUser(requester, { name: "Folder requester", approved: true, isAdmin: true });
  await assert.rejects(createGatewayMcpServer(ctxFromClaims({ ...turn, origin: "approval" })).invokeApproved("add_channel_folder", { path: FOLD_SHARED, mode: "ro" }),
    /unknown gateway tool "add_channel_folder"/);
  assert.deepEqual((await metaOf(place.slug)).extraFolders, []);
  // A refused path is refused in the turn with its reason, before any card.
  approvals.length = 0;
  assert.match(await folded(turn, "workspace.extraFolders", "add relative/path ro", { approvals }), /^🚫 /);
  assert.equal(approvals.length, 0);
});

test("the work folder is stored as its real path, and a linked default folder says so", async () => {
  saveSettings({ fsRoots: [FOLD_ROOT] });
  const place = await conversation();
  const { symlinkSync } = await import("node:fs");
  const link = pathModule.join(FOLD_ROOT, "project-link");
  symlinkSync(FOLD_PROJECT, link);
  assert.match(await folded(place.as(fx.PEOPLE.admin), "workspace.workDir", link), new RegExp(`^✅ This channel now runs in:\\n${FOLD_PROJECT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n`));
  assert.equal((await metaOf(place.slug)).workDir, FOLD_PROJECT, "the link's real target");
  // Another conversation's default folder is shared setup: the answer names the conversation.
  // (The visible workspace is moved under the allowed root for this one check.)
  const previousWorkspace = process.env.CG_WORKSPACE_DIR;
  process.env.CG_WORKSPACE_DIR = folder("ChannelGate");
  try {
    const other = await conversation();
    const otherDefault = workspaceFolder(other.slug, "slack");
    mkdirSync(otherDefault, { recursive: true });
    const linked = await folded(place.as(fx.PEOPLE.admin), "workspace.workDir", otherDefault);
    assert.match(linked, new RegExp(`^✅ This channel now runs in:\\n${realpathSync(otherDefault).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\nShared setup is linked to .+; edit shared settings there\\. Harness and model remain independent\\.\\nActive on the next message\\.`));
    assert.equal(((await metaOf(place.slug)).workspaceLink as Loose).slug, other.slug);
    assert.match(await folded(place.as(fx.PEOPLE.admin), "workspace.workDir", "none"), /^✅ Reverted/);
  } finally {
    if (previousWorkspace === undefined) delete process.env.CG_WORKSPACE_DIR; else process.env.CG_WORKSPACE_DIR = previousWorkspace;
  }
  saveSettings({ fsRoots: [FOLD_ROOT] });
});

test("linking a Drive folder answers with the service account, a connection test and the last pass; unlinking keeps the files", async () => {
  testLicenseEnv({ tier: "enterprise" });
  saveSettings({ fsRoots: [FOLD_ROOT], driveSyncEnabled: true, driveSyncKeyFile: "", driveSyncKeyJson: JSON.stringify({ client_email: SERVICE_ACCOUNT }) });
  const place = await conversation();
  const tests: Loose[] = [];
  const statusAsked: Loose[] = [];
  const overrides = { testDriveSync: async (link: Loose) => { tests.push(link); return { ok: false, output: "fixture: folder not shared" }; } };
  const handlers = { drivesync: (body: Loose) => { statusAsked.push(body); return { ok: true, status: { running: false, last: { ok: true, at: Date.UTC(2026, 11, 1, 9, 0, 0) } } }; } };
  const link = "https://drive.google.com/drive/folders/fixturefolder123";
  const linked = await folded(place.as(fx.PEOPLE.admin), "workspace.driveFolder", link, { overrides, handlers });
  // The connection test failed: the answer stores the link and says what must be fixed, never "on the next sweep".
  assert.match(linked, /^✅ Linked this channel to Google Drive folder id fixturefolder123\. Once the sync account can open it, it syncs with the whole channel folder/);
  assert.ok(linked.includes(`Make sure the folder is shared (Editor) with the service account: ${SERVICE_ACCOUNT}`), linked);
  assert.match(linked, /⚠️ Connection test failed:\nfixture: folder not shared/);
  assert.ok(linked.includes(`but this folder will not sync until the connection test passes (share the folder (Editor) with ${SERVICE_ACCOUNT} or correct the folder id). The link is stored.`), linked);
  assert.doesNotMatch(linked, /will sync on the next sweep|syncs with the whole channel folder on the next sweep/);
  assert.deepEqual(tests, [{ syncDriveFolder: link }]);
  // list_settings shows the link and, through the daemon, the last pass.
  const listed = (await withGatewayClient(place.as(fx.PEOPLE.member), async (client) => bodyText(await client.callTool({ name: "list_settings", arguments: {} })), { handlers }));
  const line = listed.split("\n").find((entry) => entry.startsWith("- `workspace.driveFolder`")) || "";
  assert.match(line, /fixturefolder123/);
  assert.ok(listed.includes("✔️ Last sync succeeded at 2026-12-01T09:00:00Z."), listed);
  assert.ok(statusAsked.some((body) => body.action === "status" && body.slug === place.slug), "the daemon was asked for this conversation's status");
  // Without the daemon the line is still listed, without the pass.
  const offline = await call(place.as(fx.PEOPLE.member), "list_settings");
  assert.doesNotMatch(offline.text, /Last sync/);
  assert.match(offline.text, /- `workspace\.driveFolder`/);
  // A last pass that could not open the folder: the listing does not promise a sync and says why.
  const lostSummary = "The Google Drive folder fixturefolder123 cannot be opened by the sync account: Google Drive answers that it does not exist for that account.";
  const unreachable = { drivesync: () => ({ ok: true, status: { running: false, last: { ok: false, at: Date.UTC(2026, 11, 1, 9, 0, 0), unreachable: "not_found", summary: lostSummary } } }) };
  const blockedList = await withGatewayClient(place.as(fx.PEOPLE.member), async (client) => bodyText(await client.callTool({ name: "list_settings", arguments: {} })), { handlers: unreachable });
  const blockedLine = blockedList.split("\n").find((entry) => entry.startsWith("- `workspace.driveFolder`")) || "";
  assert.match(blockedLine, /this folder will not sync until the problem the last pass reported \(below\) is fixed/);
  assert.doesNotMatch(blockedLine, /will sync on the next sweep/);
  assert.ok(blockedLine.includes(lostSummary), blockedLine);
  // A passing connection test keeps the promise.
  const passing = { testDriveSync: async () => ({ ok: true, output: "" }) };
  const linkedOk = await folded(place.as(fx.PEOPLE.admin), "workspace.driveFolder", "https://drive.google.com/drive/folders/fixturefolder456", { overrides: passing, handlers });
  assert.match(linkedOk, /It syncs with the whole channel folder on the next sweep/);
  assert.match(linkedOk, /✔️ Connection test passed/);
  assert.match(linkedOk, /this folder will sync on the next sweep\./);
  assert.equal(await folded(place.as(fx.PEOPLE.admin), "workspace.driveFolder", "off"), "✅ Unlinked — this channel's Google Drive sync is off (on the next sweep). The existing Drive/ folder is left as-is.");
  assert.equal((await metaOf(place.slug)).syncDriveFolder || "", "");
  saveSettings({ driveSyncEnabled: false, driveSyncKeyJson: "" });
});

test("the VPN answers with its status JSON, bound to this channel, with the control's authorize re-checking", async () => {
  const { SETTINGS: REGISTRY, createSettingsRegistry } = await load("../src/gateway/settings/registry.ts");
  const { createSettingsService } = await load("../src/gateway/settings/service.ts");
  const { createVpnSetting, VPN_ENABLED } = await load("../src/gateway/settings/vpn.ts");
  const place = await conversation({ vpnService: { version: 1 }, allowNetwork: true });
  const calls: unknown[][] = [];
  let status: Loose = { configured: true, allowNetwork: true, missingSecrets: [], enabled: false, running: false, busy: false, state: "off", message: "VPN is off." };
  const control = {
    getStatus: async (channelId: string) => { calls.push(["read", channelId]); return { ...status }; },
    setEnabled: async (channelId: string, enabled: boolean, options: { authorize(): Promise<boolean> }) => {
      if (!(await options.authorize())) throw Object.assign(new Error("Only this channel's managers or an administrator can control its VPN."), { statusCode: 403 });
      calls.push(["write", channelId, enabled]);
      status = enabled ? { ...status, enabled: true, state: "starting", message: "VPN is connecting. The connection is not ready yet." } : { ...status, enabled: false, state: "off", message: "VPN is off." };
      return { ...status };
    },
  };
  const vpn = createVpnSetting(control);
  const settingsService = createSettingsService(createSettingsRegistry([...REGISTRY.all().filter((definition: { key: string }) => definition.key !== VPN_ENABLED), ...vpn.settings]),
    { writers: { vpn: vpn.writer }, post: async () => {} });
  const overrides = { settingsService, vpnControl: control };
  const on = await folded(place.as(fx.PEOPLE.manager), "vpn.enabled", "on", { overrides });
  assert.match(on, /^✅ VPN on requested\./);
  const json = on.slice(on.lastIndexOf("\n") + 1);
  assert.deepEqual(JSON.parse(json), status, "the status the control reports after the change");
  assert.ok(calls.some((entry) => entry[0] === "write" && entry[1] === place.channelId && entry[2] === true), "the control acted on THIS channel");
  assert.ok(calls.every((entry) => entry[1] === place.channelId), "never another channel");
  // A member cannot; a manager who lost the authority is refused by the gate before the control is asked.
  const writes = () => calls.filter((entry) => entry[0] === "write").length;
  const before = writes();
  assert.equal(await folded(place.as(fx.PEOPLE.member), "vpn.enabled", "off", { overrides }), LAYER_MANAGERS);
  assert.equal(writes(), before);
  // The listing carries the status words.
  const listed = await withGatewayClient(place.as(fx.PEOPLE.member), async (client) => bodyText(await client.callTool({ name: "list_settings", arguments: {} })), { overrides });
  assert.match(listed.split("\n").find((line) => line.startsWith("- `vpn.enabled`")) || "", /VPN is connecting/);
  const off = await folded(place.as(fx.PEOPLE.admin), "vpn.enabled", "off", { overrides });
  assert.match(off, /^✅ VPN off requested\./);
  assert.equal(JSON.parse(off.slice(off.lastIndexOf("\n") + 1)).state, "off");
});

// ── 7. Door parity: the gate refuses in the settings layer's words ───────────────────────────
// One set of functions, many doors: `change_setting` keeps the control-plane gate's per-key check
// (so nobody it refuses sees an approval card), but a refusal is the settings layer's own, the
// words every other door shows. Judged for every conversation setting the tool can change, for
// every kind of caller and conversation, against the layer itself.

test("door parity: change_setting refuses whom the settings layer refuses, in the layer's words, and never posts a card the layer would refuse", async () => {
  saveSettings({ fsRoots: [FOLD_ROOT] });
  const { SETTINGS } = await load("../src/gateway/settings/registry.ts");
  const { prepareSettingsChange } = await load("../src/gateway/settings/service.ts");
  const { conversationSettingAuthz } = await import("../src/mcp/tools/settings.ts");
  // A changing value per setting the tool can change for the conversation (a new one must be added here).
  const SAMPLES: Record<string, string[]> = {
    "posture.mode": ["admin", "worker", "read"], "posture.auto": ["on"], "posture.network": ["on"], "posture.skillSwap": ["on"],
    "policy.approvedHarnesses": ["harness:codex"], "workspace.workDir": [FOLD_PROJECT], "workspace.extraFolders": [`add ${FOLD_SHARED} ro`],
    "workspace.driveFolder": ["https://drive.google.com/drive/folders/parity"], "directory.description": ["Parity."], "directory.examples": ["one"],
    "directory.hidden": ["on"], "vpn.enabled": ["on"],
  };
  const offered = (SETTINGS.all() as { key: string; doors: { tool: unknown } }[])
    .filter((definition) => settingsToolScope(definition.key) === "channel" && !(typeof definition.doors.tool === "object" && definition.doors.tool && "excluded" in definition.doors.tool))
    .map((definition) => definition.key);
  assert.deepEqual([...offered].sort(), Object.keys(SAMPLES).sort(), "every conversation setting the tool can change has a sample here");

  const place = await conversation();
  const dm = await fx.directMessage(fx.PEOPLE.owner);
  const olderDm = await fx.directMessage(fx.PEOPLE.owner);
  await patchChannelMeta(olderDm.slug, { manageAccess: "" });
  const adminsDm = await fx.directMessage(fx.PEOPLE.owner);
  await patchChannelMeta(adminsDm.slug, { manageAccess: "admins" });
  const turn = (where: { channelId: string; slug: string }, who: string, more: Loose = {}): Loose =>
    ({ ...where, threadKey: `17200${String(++sequence).padStart(5, "0")}.000100`, origin: "slack_foreground", engine: "claude", principalTrusted: true, toolset: "", authorId: who, ...more });
  const callers: [string, Loose][] = [
    ["channel admin", place.as(fx.PEOPLE.admin)], ["channel manager", place.as(fx.PEOPLE.manager)], ["channel member", place.as(fx.PEOPLE.member)],
    ["run API", place.as(API_PRINCIPAL, { origin: "api_foreground" })], ["another channel's agent", place.as(agentPrincipal("other-channel"))],
    ["DM owner", turn(dm, fx.PEOPLE.owner)], ["admin in somebody's DM", turn(dm, fx.PEOPLE.admin)],
    ["older DM owner", turn(olderDm, fx.PEOPLE.owner)], ["admin in an older DM", turn(olderDm, fx.PEOPLE.admin)],
    ["owner of a DM storing admins", turn(adminsDm, fx.PEOPLE.owner)],
  ];
  const approvals: Loose[] = [];
  let refusals = 0, unchanged = 0;
  for (const [who, claims] of callers) {
    for (const key of offered) {
      for (const value of SAMPLES[key]) {
        const label = `${who}: ${key}=${value}`;
        const ctx = ctxFromClaims(claims);
        const tier = conversationSettingAuthz(key);
        const gateAdmits = tier === "any" || Boolean(await (tier === "admin" ? ctx.requireAdmin() : ctx.requireManage()));
        // The layer on the same door, judged as if an approval card had been clicked: a card's own
        // authority is then what decides.
        const prepared = await prepareSettingsChange({ target: { channelId: claims.channelId, slug: claims.slug }, scope: "channel", changes: [{ key, value }] }, { ...conversationToolDoor(ctx), cardApproved: true });
        const layerRefusal = "refusal" in prepared && prepared.refusal.code === "authority" ? String(prepared.refusal.text) : "";
        // A value the conversation already has is no change: the layer judges no authority for it.
        if (!("refusal" in prepared) && !prepared.outcomes.length) { unchanged += 1; continue; }
        // The gate never refuses somebody the layer would let change it.
        if (!layerRefusal) assert.equal(gateAdmits, true, `${label}: the gate refuses what the layer allows`);
        // No card is posted for a change the click could not apply.
        const card = gateAdmits && (await buildControlPlane(ctx).get("change_setting").details({ key, value })) !== null;
        if (card) assert.equal(layerRefusal, "", `${label}: the gate posts a card the layer would refuse`);
        if (!layerRefusal) continue;
        // Refused by either: the answer is the layer's words, nothing changes and no card is posted.
        refusals += 1;
        const before = JSON.stringify(await metaOf(String(claims.slug)));
        const posted = approvals.length;
        assert.equal(await folded(claims, key, value, { approvals }), `🚫 ${layerRefusal} Nothing was changed.`, label);
        assert.equal(JSON.stringify(await metaOf(String(claims.slug))), before, `${label}: nothing changed`);
        assert.equal(approvals.length, posted, `${label}: no card`);
      }
    }
  }
  assert.ok(refusals >= 50 && unchanged <= callers.length, `the matrix holds refusals (${refusals}; ${unchanged} rows changed nothing)`);
  // The case this was built for: an older direct message's owner asking for its VPN or skill
  // model swap is told what every other door tells them.
  for (const key of ["vpn.enabled", "posture.skillSwap"]) {
    assert.equal(await folded(turn(olderDm, fx.PEOPLE.owner), key, "on"), "🚫 Only an organization admin can change that in this older direct message. Nothing was changed.", key);
  }
});

test("door parity: a gate refusal in a run the tool door shuts, or for a value already held, is still the layer's words", async () => {
  const { DELEGATED_REFUSAL } = await load("../src/gateway/settings/authority.ts");
  const place = await conversation();
  const before = JSON.stringify(await metaOf(place.slug));
  const approvals: Loose[] = [];
  // A run no person is watching: the tool door's own sentence, before any authority is judged.
  const UNATTENDED = "🚫 Settings can be changed only from a turn a person started and is watching, not from scheduled or background work. Nothing was changed.";
  for (const origin of ["schedule", "background_agent"]) {
    for (const [key, value] of [["posture.mode", "worker"], ["posture.network", "on"], ["posture.skillSwap", "on"]]) {
      assert.equal(await folded(place.as(fx.PEOPLE.member, { origin }), key, value, { approvals }), UNATTENDED, `${origin}: ${key}`);
    }
  }
  // A request asked through a voice call or a direct message (a delegated origin): the layer's door refusal.
  for (const origin of ["voice_call", "dm_request"]) {
    assert.equal(await folded(place.as(fx.PEOPLE.member, { origin }), "posture.mode", "read", { approvals }), `🚫 ${DELEGATED_REFUSAL} Nothing was changed.`, origin);
  }
  // A value the conversation already has is no change for the layer: the words of the rule the gate stands for.
  const meta = await metaOf(place.slug);
  assert.equal(Boolean(meta.allowNetwork), false);
  assert.equal(await folded(place.as(fx.PEOPLE.member), "posture.network", "off", { approvals }), LAYER_ADMINS);
  assert.equal(await folded(place.as(fx.PEOPLE.member), "posture.skillSwap", meta.skillSwap === false ? "off" : "on", { approvals }), LAYER_MANAGERS);
  assert.equal(JSON.stringify(await metaOf(place.slug)), before, "nothing changed");
  assert.equal(approvals.length, 0, "no card");
});
