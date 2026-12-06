// The agent's door to the settings layer (src/mcp/tools/settings.ts): `list_settings` and
// `change_setting`, called over a real MCP connection to the control server each caller gets.
// What this file holds the tools to:
//   1. they exist on the full surface only, are offered to everyone and are named in the catalog;
//   2. a person's turn reads and changes its own thread, on every chat system and both harnesses;
//   3. who may: the table per principal and per origin — a run nobody started changes nothing;
//   4. the thread comes from the capability: no argument aims the tool somewhere else;
//   5. a refusal is worded, changes nothing and writes no audit row;
//   6. the conversation's own settings (mode, Auto, network, skill swapping, approved harnesses):
//      listed per caller, changed by whoever may, Lean excluded, the Admin-mode card, the older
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
const { RUN_ORIGINS, INTERACTIVE_ORIGINS } = await import("../src/gateway/origins.ts");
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

// ── 6. The conversation's own settings ───────────────────────────────────────────────────────
// `set_channel_admin_mode`, `set_channel_bash`, `set_channel_network`, `set_channel_auto_mode`,
// `set_channel_skill_swap` and `get/set_channel_approved_harnesses` became keys of these two tools
// in 0.7.3; the older names are retired (src/mcp/tool-names.ts): a call by one is refused with
// the call to use now.

const MERGED = ["set_channel_admin_mode", "set_channel_bash", "set_channel_network", "set_channel_auto_mode", "set_channel_skill_swap", "set_channel_approved_harnesses", "get_channel_approved_harnesses"];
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
  // Lean is excluded from this door: not offered at all, to anyone.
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
  assert.equal(member.text, "Approved here: every harness and license (no restriction).\nOnly an organization admin can change this list.");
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
  const ADMINS = (key: string) => `🚫 Only admins can run \`change_setting\` for \`${key}\`. Nothing was changed.`;
  const MANAGERS = (key: string) => `🚫 Only this channel's managers (or an admin) can run \`change_setting\` for \`${key}\`. Nothing was changed.`;
  type Row = { who: string; claims: Loose; key: string; value: string; said: RegExp | string };
  const rows: Row[] = [
    // An organization admin changes every switch at once, with the old tools' words.
    { who: "admin", claims: place.as(fx.PEOPLE.admin), key: "posture.mode", value: "worker", said: /^✅ Bash \+ file edits ON inside this channel's container/ },
    { who: "admin", claims: place.as(fx.PEOPLE.admin), key: "posture.auto", value: "on", said: /^✅ Auto mode ON — engine tool prompts auto-approved/ },
    { who: "admin", claims: place.as(fx.PEOPLE.admin), key: "posture.network", value: "off", said: /^(✅ Network OFF|Nothing changed: this conversation already has that\.$)/ },
    { who: "admin", claims: place.as(fx.PEOPLE.admin), key: "posture.auto", value: "off", said: /^✅ Auto mode OFF/ },
    // A channel manager changes skill swapping and nothing else of the posture.
    { who: "manager", claims: place.as(fx.PEOPLE.manager), key: "posture.mode", value: "read", said: ADMINS("posture.mode") },
    { who: "manager", claims: place.as(fx.PEOPLE.manager), key: "posture.auto", value: "on", said: ADMINS("posture.auto") },
    { who: "manager", claims: place.as(fx.PEOPLE.manager), key: "posture.network", value: "on", said: ADMINS("posture.network") },
    { who: "manager", claims: place.as(fx.PEOPLE.manager), key: "policy.approvedHarnesses", value: "all", said: ADMINS("policy.approvedHarnesses") },
    { who: "manager", claims: place.as(fx.PEOPLE.manager), key: "posture.skillSwap", value: "off", said: /^(✅ Skill engine\/model swapping OFF|Nothing changed: this conversation already has that\.$)/ },
    // A member changes none of it.
    ...["posture.mode", "posture.auto", "posture.network", "policy.approvedHarnesses"].map((key) => ({ who: "member", claims: place.as(fx.PEOPLE.member), key, value: key === "posture.mode" ? "worker" : key === "policy.approvedHarnesses" ? "all" : "on", said: ADMINS(key) })),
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

test("runtime keys stay a thread's, a conversation's key never writes a thread, and Lean is excluded", async () => {
  const place = await conversation();
  const claims = place.as(fx.PEOPLE.admin);
  const before = await getChannelMeta(place.slug);
  assert.equal((await call(claims, "change_setting", { key: "runtime.effort", value: "high" })).error, false);
  assert.deepEqual(fx.threadRows(place.slug, String(claims.threadKey)), { effort: "high" });
  assert.deepEqual(await getChannelMeta(place.slug), before, "a thread's setting is not the conversation's");
  assert.match((await call(claims, "change_setting", { key: "posture.auto", value: "on" })).text, /^✅ Auto mode ON/);
  assert.deepEqual(fx.threadRows(place.slug, String(claims.threadKey)), { effort: "high" }, "the conversation's switch is not the thread's");
  // Lean: listed, never changed by the agent, for anyone.
  for (const who of [fx.PEOPLE.admin, fx.PEOPLE.member]) {
    const lean = await call(place.as(who), "change_setting", { key: "posture.lean", value: "on" });
    assert.deepEqual([lean.error, lean.text], [true, "🚫 Lean is changed by an organization admin, in the conversation's settings or by typing /lean channel. Nothing was changed."], who);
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
  assert.equal(member, "🚫 Only admins can run `change_setting` for `posture.mode`. Nothing was changed.");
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
