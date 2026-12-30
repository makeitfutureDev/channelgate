// The gateway control server lists the tools the CALLER can use (src/mcp/tool-audience.ts). What
// this file holds the change to:
//   1. every tool declares an audience, and the declaration agrees with the control-plane gate;
//   2. hiding never removes something that works: every tool a caller is not offered, called by
//      name as that caller, is refused by its own gate or handler, in words;
//   3. the list follows the caller's standing of the moment, on one connection and across the
//      turns of a warm engine process;
//   4. the server instructions and the operating manual never send a member to a tool they are
//      not offered.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MANAGER, LISTING_MEMBER, seedToolListing, toolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const load = (name: string) => import(name);
const { buildControlPlane, gatewayServerInstructions, toolAudienceFacts, LISTED_FOR_REQUESTER, NAMESPACE_LINE_WINDOW, SSH_TOOLSET, AGENT_MESSAGE_TOOLSET } = await load("../src/mcp/gateway-server.js");
const { TOOL_AUDIENCES, audience, audienceOf, audienceStamp, offeredTo, NO_STANDING } = await import("../src/mcp/tool-audience.ts");
const { setUser } = await load("../src/config/store.js");
const { buildEngineMcpRuntime } = await load("../src/gateway/run-engine-mcp.js");
const { createSessionPool } = await load("../src/engines/session-pool.js");
const { agentPrincipal, API_PRINCIPAL } = await load("../src/config/api-principal.js");
const { readEvents } = await load("../src/util/logger.js");

let places: ListingPlace[] = [];
test.before(async () => { places = await seedToolListing(); });

const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");
const RESTRICTED = ["admin", "manager", "dm-owner"];
// The sentence a caller without the rank gets, from the gate ("Only admins can run …") or from the
// handler of a tool the gate does not list ("Only admins can browse …").
const REFUSAL: Record<string, RegExp> = {
  admin: /Only (?:gateway |organization )?admins\b/i,
  manager: /Only this channel's (?:current )?managers\b/i,
};

// ── 1. The declaration ───────────────────────────────────────────────────────────────────────

test("every gateway tool registration declares its audience, in the source", () => {
  const toolsDir = new URL("../src/mcp/tools/", import.meta.url);
  const files = [
    ...readdirSync(toolsDir).filter((name) => /\.(js|ts)$/.test(name)).sort().map((name) => new URL(name, toolsDir)),
    new URL("../src/mcp/gateway-server.js", import.meta.url),
  ];
  const declared = new RegExp(`\\.registerTool\\(\\s*"[^"]+",(?:\\s*//[^\\n]*\\n)?\\s*audience\\("(?:${TOOL_AUDIENCES.join("|")})",`, "g");
  let total = 0;
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const calls = [...source.matchAll(/\.registerTool\(/g)].length;
    total += calls;
    // A tool registered behind a switch (a chat system, a setting, a toolset) is read here even
    // when no test builds the server that registers it.
    assert.equal([...source.matchAll(declared)].length, calls, `${path.basename(file.pathname)}: every registerTool call wraps its definition in audience("…", {…})`);
    // A tool with actions (src/mcp/tool-actions.ts) declares an audience per action; actionTool
    // refuses an action without one, and test/tool-actions.test.ts holds that rule.
    total += [...source.matchAll(/\bactionTool\(\s*[\w.]+\s*,\s*[\w.]+\s*,\s*\{\s*name:\s*"[^"]+"/g)].length;
  }
  // 0.7.3 merged the skill tools into six tools with actions, the requester's own preferences
  // and Composio key into change_setting, nine credential tools into three, and the public file
  // link and secret tools into those three plus change_credential, and Slack's four history, file
  // and share tools into the neutral ones: about 101 registrations remain; the egress destination
  // and SSH access tools into channel_hosts and channel_ssh: about 97; the five schedule tools and
  // the three code channel tools (registered by two modules) into schedules and code_channel: about 89;
  // the work folder, additional folder, Drive, VPN and agent profile tools into change_setting: about 77;
  // the five Slack List tools into chat_list: about 73; the four MCP connection tools into
  // channel_connections: about 70; the three guide tools and the three license tools into
  // gateway_guide and gateway_license: about 66; the four own-conversation tools into
  // my_conversations: about 63.
  assert.ok(total >= 61, `the scan found the registrations (${total})`);
});

test("a registration without an audience, or with an unknown one, fails", async () => {
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (_client, server) => {
    assert.throws(() => server.registerTool("undeclared_tool", { inputSchema: {} }, async () => ({ content: [] })), /declares no audience/);
  });
  assert.throws(() => audience("members" as any, {}), /unknown gateway tool audience/);
  assert.equal(audienceOf({}), undefined);
  assert.equal(audienceOf(null), undefined);
  const definition = { description: "x" };
  assert.equal(audience("admin", definition), definition, "the definition object reaches the SDK unchanged");
  assert.deepEqual(Object.keys(definition), ["description"]);
  assert.equal(audienceOf(definition), "admin");
});

test("an audience is offered to exactly the callers it names", () => {
  const admin = { admin: true, manager: true, dmOwner: false };
  const manager = { admin: false, manager: true, dmOwner: false };
  const owner = { admin: false, manager: false, dmOwner: true };
  const table: [string, boolean[]][] = [
    ["always", [true, true, true, true]],
    ["everyone", [true, true, true, true]],
    ["manager", [true, true, false, false]],
    ["admin", [true, false, false, false]],
    ["dm-owner", [false, false, true, false]],
  ];
  assert.deepEqual(table.map(([who]) => who).sort(), [...TOOL_AUDIENCES].sort(), "every audience has a row");
  for (const [who, expected] of table) {
    assert.deepEqual([admin, manager, owner, NO_STANDING].map((facts) => offeredTo(who as any, facts)), expected, who);
  }
  assert.equal(offeredTo(undefined as any, admin), false, "a tool with no audience is offered to nobody");
  assert.deepEqual([admin, manager, owner, NO_STANDING].map(audienceStamp), ["am", "m", "d", ""]);
});

test("the declared audience agrees with the control-plane gate, and the exceptions are named", async () => {
  const audiences = new Map<string, string>();
  for (const place of places) {
    for (const toolset of ["", SSH_TOOLSET, AGENT_MESSAGE_TOOLSET, "memory-review"]) {
      for (const claims of [place.channel, place.dm]) {
        const listing = await toolListing({ ...claims, authorId: LISTING_ADMIN, toolset });
        for (const [name, who] of listing.audiences) {
          assert.ok(!audiences.has(name) || audiences.get(name) === who, `${name} declares one audience everywhere`);
          audiences.set(name, who);
        }
      }
    }
  }
  const plane = buildControlPlane({ loadMeta: async () => ({}) });
  const ungated: string[] = [];
  // A tool with actions (src/mcp/tool-actions.ts) is held to the same rule per action: the
  // action's own gate entry against the action's own audience.
  const actionAudiences = new Map<string, Record<string, string>>();
  for (const place of places) {
    for (const claims of [place.channel, place.dm]) {
      await withGatewayClient({ ...claims, authorId: LISTING_ADMIN }, async (_client, server) => {
        for (const [name, actions] of server.toolActionAudiences as Map<string, Record<string, string>>) actionAudiences.set(name, actions);
      });
    }
  }
  for (const [name, actions] of actionAudiences) {
    const entries = plane.get(name)?.byAction || {};
    for (const [action, who] of Object.entries(actions)) {
      const authz = entries[action]?.authz;
      if (authz === "admin") assert.equal(who, "admin", `${name} ${action}: the gate admits admins only`);
      else if (authz === "manage") assert.equal(who, "manager", `${name} ${action}: the gate admits managers only`);
      else if (Object.hasOwn(entries, action)) assert.ok(who === "everyone", `${name} ${action}: its gate tier depends on the call, so it is listed for everyone`);
    }
    audiences.delete(name);
  }
  for (const [name, who] of audiences) {
    assert.ok(TOOL_AUDIENCES.includes(who as any), `${name}: ${who}`);
    const authz = plane.get(name)?.authz;
    // A fixed tier in the gate IS the audience. A tier that depends on the arguments (a sudo
    // schedule, an organization secret) serves someone without rank, so the tool stays listed.
    if (authz === "admin") assert.equal(who, "admin", `${name}: the gate admits admins only`);
    else if (authz === "manage") assert.equal(who, "manager", `${name}: the gate admits managers only`);
    else {
      if (who === "admin" || who === "manager") ungated.push(name);
      if (plane.has(name)) assert.ok(who === "everyone", `${name}: its gate tier depends on the call, so it is listed for everyone`);
    }
  }
  // Restricted by the handler alone (read-only, so no gate entry). A new name here is a tool whose
  // only refusal is its first line: check that line before adding it.
  assert.deepEqual(ungated.sort(), ["list_folders"]);
  assert.deepEqual([...audiences].filter(([, who]) => who === "always").map(([name]) => name).sort(), ["permission_prompt", "report_progress"]);
  // No handler asks for "the owner, in their own direct message" today: `my_conversations` also
  // serves a thread of a channel (gateway/dm-conversations.ts), so hiding them outside a
  // direct message would remove something that works.
  assert.deepEqual([...audiences].filter(([, who]) => who === "dm-owner").map(([name]) => name), []);
  // One tool with four actions since 0.7.3, each offered to everyone.
  assert.deepEqual(actionAudiences.get("my_conversations"), { list: "everyone", read: "everyone", send: "everyone", done: "everyone" });
});

// ── 2. What each caller is offered, and that nothing hidden would have worked ────────────────

interface Caller { label: string; claims: Record<string, unknown> }
function callersOf(place: ListingPlace): Caller[] {
  return [
    { label: "admin in a channel", claims: { ...place.channel, authorId: LISTING_ADMIN } },
    { label: "manager in a channel", claims: { ...place.channel, authorId: LISTING_MANAGER } },
    { label: "member in a channel", claims: { ...place.channel, authorId: LISTING_MEMBER } },
    { label: "member in their own direct message", claims: { ...place.dm, authorId: LISTING_MEMBER } },
    { label: "ssh session, admin", claims: { ...place.channel, authorId: LISTING_ADMIN, toolset: SSH_TOOLSET, origin: "ssh_session" } },
    { label: "ssh session, member", claims: { ...place.channel, authorId: LISTING_MEMBER, toolset: SSH_TOOLSET, origin: "ssh_session" } },
    { label: "run API principal", claims: { ...place.channel, authorId: API_PRINCIPAL, origin: "api_foreground" } },
    { label: "unvouched run naming a member", claims: { ...place.channel, authorId: LISTING_MEMBER, principalTrusted: false, origin: "api_foreground" } },
    { label: "agent message", claims: { ...place.channel, authorId: agentPrincipal("other-channel"), toolset: AGENT_MESSAGE_TOOLSET, origin: "agent_message" } },
    // Never minted (an agent message always carries its reduced toolset): the full surface for a
    // principal with no standing at all, to prove the listing gives it nothing a rank would.
    { label: "agent principal on the full surface", claims: { ...place.channel, authorId: agentPrincipal("other-channel"), origin: "agent_message" } },
  ];
}

// The smallest arguments a tool's own input schema accepts: the call must reach the gate and the
// handler, never stop at input validation.
function minimal(schema: any): unknown {
  if (!schema || typeof schema !== "object") return "x";
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  const union = schema.anyOf || schema.oneOf;
  if (Array.isArray(union)) return minimal(union[0]);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "object" || schema.properties) {
    return Object.fromEntries((schema.required || []).map((key: string) => [key, minimal(schema.properties?.[key])]));
  }
  if (type === "array") return Array.from({ length: Math.max(1, schema.minItems || 0) }, () => minimal(schema.items));
  if (type === "boolean") return true;
  if (type === "number" || type === "integer") return Math.max(1, schema.minimum ?? 1);
  return "x".repeat(Math.max(1, schema.minLength || 0));
}

test("each caller is offered the tools of the audiences they belong to, on every chat system", async (t) => {
  for (const place of places) {
    const counts: string[] = [];
    for (const caller of callersOf(place)) {
      const { listed, registered, audiences } = await toolListing(caller.claims);
      const facts = await withGatewayClient(caller.claims, async (_client, _server, ctx) => toolAudienceFacts(ctx));
      assert.deepEqual(listed, registered.filter((name) => offeredTo(audiences.get(name) as any, facts)), `${place.platform}: ${caller.label}`);
      counts.push(`${caller.label}: ${registered.length} registered, ${listed.length} listed`);
    }
    t.diagnostic(`${place.label} — ${counts.join("; ")}`);

    const of = async (label: string) => toolListing(callersOf(place).find((caller) => caller.label === label)!.claims);
    const admin = await of("admin in a channel");
    const manager = await of("manager in a channel");
    const member = await of("member in a channel");
    const direct = await of("member in their own direct message");
    const restricted = (who: string) => admin.registered.filter((name) => admin.audiences.get(name) === who);
    // The skill tools' admin and manager operations are actions of `skill` and `skill_templates`
    // since 0.7.3 (narrowed per caller below the tool), so fewer whole tools are restricted.
    // The work folder, additional folder, Drive, VPN and directory profile tools became
    // `change_setting` keys in 0.7.3, and the two manager tools that remained, adding and removing
    // MCP connections, actions of `channel_connections` (narrowed per caller: test/channel-connections-tool.test.ts):
    // eight admin tools remained whole; four since setting and clearing the license key and
    // updating and resetting the guide became actions of `gateway_license` and `gateway_guide`.
    assert.ok(restricted("admin").length >= 4, `${place.platform}: the restricted tools are registered`);
    assert.deepEqual(admin.listed, admin.registered, `${place.platform}: an admin is offered every tool`);
    assert.deepEqual(manager.listed, admin.registered.filter((name) => admin.audiences.get(name) !== "admin"), `${place.platform}: a manager loses the admin tools only`);
    for (const view of [member, direct]) {
      assert.deepEqual(view.listed, view.registered.filter((name) => !RESTRICTED.includes(view.audiences.get(name)!)), `${place.platform}: a member is offered no admin or manager tool`);
      for (const name of ["restart_gateway", "update_gateway", "list_folders"]) {
        assert.ok(view.registered.includes(name) && !view.listed.includes(name), `${place.platform}: ${name} is registered and not offered to a member`);
      }
      // What a member's turn works with is untouched.
      for (const name of ["permission_prompt", "report_progress", "update_channel_memory", "schedules", "list_credentials", "gateway_license", "gateway_guide", "my_conversations", "list_settings", "change_setting"]) {
        assert.ok(view.listed.includes(name), `${place.platform}: ${name} is offered to a member`);
      }
    }
    // The reduced toolsets register no restricted tool, so nobody loses anything there.
    const agentMessage = await of("agent message");
    assert.deepEqual(agentMessage.listed, agentMessage.registered);
    const review = await toolListing({ ...place.channel, authorId: LISTING_MEMBER, toolset: "memory-review", origin: "memory_review" });
    assert.deepEqual(review.listed, ["update_channel_memory"]);
  }
});

test("every tool a caller is not offered refuses that caller when it is called by name", async () => {
  // A daemon effect reached by a hidden tool would be something that works: none may be asked for.
  const { DAEMON_IPC_KINDS } = await load("../src/mcp/gateway-server.js");
  const reached: string[] = [];
  const handlers = Object.fromEntries((DAEMON_IPC_KINDS as string[]).map((kind) => [kind, () => { reached.push(kind); return { ok: false, allow: false }; }]));
  let proved = 0;
  for (const place of places) {
    // The schemas come from the one listing that shows every tool.
    const schemas = await withGatewayClient({ ...place.channel, authorId: LISTING_ADMIN }, async (client) =>
      new Map<string, any>(((await client.listTools()).tools as any[]).map((tool) => [tool.name, tool.inputSchema])));
    for (const caller of callersOf(place)) {
      await withGatewayClient(caller.claims, async (client, server) => {
        const listed = new Set(((await client.listTools()).tools as { name: string }[]).map((tool) => tool.name));
        for (const [name, who] of server.toolAudiences as Map<string, string>) {
          if (listed.has(name)) continue;
          assert.ok(REFUSAL[who], `${name}: only an audience with a refusal of its own may be hidden (${who})`);
          const result = await client.callTool({ name, arguments: minimal(schemas.get(name)) });
          const answer = bodyText(result);
          assert.match(answer, REFUSAL[who], `${place.platform}, ${caller.label}: ${name} must refuse — got: ${answer.slice(0, 200)}`);
          assert.doesNotMatch(answer, /not found|Input validation|Invalid arguments/i, `${name}: refused by its own check, not by the protocol`);
          proved += 1;
        }
      }, { handlers });
    }
  }
  assert.deepEqual(reached, [], "no hidden tool reached the daemon");
  // The restricted tools × (member in a channel, member in a direct message, the ssh member, the
  // agent principal) + the admin tools for the manager: about 86 on each chat system since the
  // conversation's switches became `change_setting` keys and the skill tools became tools with
  // actions (0.7.3; a hidden action of a listed tool is refused in test/skill-source-tools-refusal.test.ts),
  // and 48 since the work folder, folder, Drive, VPN and profile tools became keys too; 40 since
  // adding and removing MCP connections became actions of `channel_connections` (their member
  // refusals: test/channel-connections-tool.test.ts); 20 since setting and clearing the license key
  // and updating and resetting the guide became actions of `gateway_license` and `gateway_guide`
  // (their member refusals: test/license-mcp-tools.test.js, test/gateway-guide-tool.test.ts).
  assert.ok(proved >= places.length * 20, `refusals proved: ${proved}`);
});

test("a hidden tool answers in words; only a name nothing registers gets the protocol's answer", async () => {
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_MEMBER }, async (client) => {
    const names = ((await client.listTools()).tools as { name: string }[]).map((tool) => tool.name);
    assert.ok(!names.includes("restart_gateway"));
    const restart = await client.callTool({ name: "restart_gateway", arguments: {} });
    assert.equal(bodyText(restart), "🚫 Only admins can run `restart_gateway`. Nothing was changed.");
    // A hidden action of a listed tool: the gate refuses it in words, and never repeats the key.
    const license = await client.callTool({ name: "gateway_license", arguments: { action: "set", key: "cg_live_example" } });
    assert.equal(bodyText(license), "🚫 Only admins can run `gateway_license` with action `set`. Nothing was changed.");
    // A shared conversation's mode and Auto are an organization admin's (src/gateway/settings/posture.ts):
    // `change_setting` is offered to everyone, and its gate refuses those keys to a member in the
    // settings layer's own words, as every other door says them.
    const auto = await client.callTool({ name: "change_setting", arguments: { key: "posture.auto", value: "on" } });
    assert.equal(bodyText(auto), "🚫 Only organization admins change a shared conversation's mode, Auto and Clean. Nothing was changed.");
    const swap = await client.callTool({ name: "change_setting", arguments: { key: "posture.skillSwap", value: "on" } });
    assert.equal(bodyText(swap), "🚫 Only someone who manages this conversation can change that. Nothing was changed.");
    // The older name is refused with the call to use now, whoever asks; the new call then meets the gate.
    const older = await client.callTool({ name: "set_channel_auto_mode", arguments: { enabled: true } });
    assert.equal(older.isError, true);
    assert.match(bodyText(older), /^`set_channel_auto_mode` is not a gateway tool any more .* Call `change_setting` with key `posture\.auto`, value `on`\./);
    const browse = await client.callTool({ name: "list_folders", arguments: {} });
    assert.equal(bodyText(browse), "Only admins can browse the host filesystem.");
    // What the MCP SDK itself says for a name with no registration: never the answer for a hidden tool.
    const unknown = await client.callTool({ name: "no_such_gateway_tool", arguments: {} });
    assert.equal(unknown.isError, true);
    assert.match(bodyText(unknown), /Tool no_such_gateway_tool not found/);
  });
});

// A value can be narrower than its action: skill_grants `add`/`remove` serve everyone at channel
// and personal scope, and an organization grant is an admin's. The listing drops the value from
// the `scope` enum for anyone else, and the gate still refuses it when it is called anyway. The
// department scope is listed for everyone: a department's manager need not be an admin, and the
// handler refuses whoever manages none of it (test/department-skills.test.ts).
test("skill_grants offers the organization scope to admins only, and the gate still refuses it to anyone else", async () => {
  const scopes = async (claims: Record<string, unknown>) => withGatewayClient(claims, async (client) => {
    const tool = ((await client.listTools()).tools as any[]).find((entry) => entry.name === "skill_grants");
    return { actions: tool.inputSchema.properties.action.enum, scope: tool.inputSchema.properties.scope.enum };
  });
  for (const place of places) {
    assert.deepEqual(await scopes({ ...place.channel, authorId: LISTING_ADMIN }), { actions: ["show", "add", "remove"], scope: ["channel", "personal", "organization", "department"] }, `${place.platform}: admin`);
    const others: Record<string, unknown>[] = [{ ...place.channel, authorId: LISTING_MANAGER }, { ...place.channel, authorId: LISTING_MEMBER }, { ...place.dm, authorId: LISTING_MEMBER }, { ...place.channel, authorId: LISTING_MEMBER, toolset: SSH_TOOLSET, origin: "ssh_session" }];
    for (const claims of others) {
      assert.deepEqual(await scopes(claims), { actions: ["show", "add", "remove"], scope: ["channel", "personal", "department"] }, `${place.platform}: ${String(claims.authorId)} ${String(claims.toolset || "")}`);
    }
    const approvals: any[] = [];
    await withGatewayClient({ ...place.channel, authorId: LISTING_MEMBER }, async (client) => {
      for (const action of ["add", "remove"]) {
        const refused = await client.callTool({ name: "skill_grants", arguments: { action, scope: "organization", slugs: ["pdf"] } });
        assert.equal(bodyText(refused), `🚫 Only admins can run \`skill_grants\` with action \`${action}\`. Nothing was changed.`, `${place.platform}: ${action}`);
      }
    }, { handlers: { approval: (body: any) => { approvals.push(body); return { pending: true }; } } });
    assert.deepEqual(approvals, [], `${place.platform}: a refused call posts no card`);
  }
});

test("a saved approval is still applied through a tool its requester is no longer offered", async () => {
  // The control-plane executor (server.js) builds a server for the REQUESTER and calls the handler
  // directly. Were a hidden tool unregistered, an admin demoted before the click would get
  // "unknown gateway tool" instead of the handler's own refusal.
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_MEMBER }, async (_client, server) => {
    const outcome = await server.invokeApproved("gateway_guide", { action: "reset", file: "SKILL.md" });
    assert.deepEqual(outcome, { ok: true, text: "Only admins can restore the gateway-usage guide." });
  });
});

// ── 3. Standing that changes ─────────────────────────────────────────────────────────────────

test("the list is read when it is asked for: one connection follows a promotion and a demotion", async () => {
  const subject = "U_LISTING_PROMOTED";
  await setUser(subject, { approved: true, isAdmin: false, name: "Promoted" });
  await withGatewayClient({ ...places[0].channel, authorId: subject }, async (client) => {
    const names = async () => ((await client.listTools()).tools as { name: string }[]).map((tool) => tool.name);
    assert.ok(!(await names()).includes("restart_gateway"));
    await setUser(subject, { approved: true, isAdmin: true, name: "Promoted" });
    assert.ok((await names()).includes("restart_gateway"), "an admin is not stuck with a member's list");
    await setUser(subject, { approved: true, isAdmin: false, name: "Promoted" });
    assert.ok(!(await names()).includes("restart_gateway"), "a demoted admin does not keep the admin list");
  });
});

test("a caller whose standing cannot be read is offered what everyone is offered, and the fallback is on the record", async () => {
  const claims: Record<string, unknown> = { ...places[0].channel, authorId: LISTING_ADMIN };
  const fallbacks = () => (readEvents({ limit: 500 }) as any[]).filter((event) => event.event === "tool_listing_no_standing");
  const before = fallbacks().length;
  let reads = 0;
  const failing = { requireAdmin: async () => { reads += 1; throw new Error("database is locked"); } };
  const { listed, registered, audiences } = await toolListing(claims, { overrides: failing });
  assert.deepEqual(listed, registered.filter((name) => !RESTRICTED.includes(audiences.get(name)!)));
  // One read at `initialize` (the rank-dependent instructions: not retried, not recorded, and
  // then nothing rank-dependent is said), then the list's two.
  assert.equal(reads, 3, "the list's read is tried once more before the caller is listed as having no standing");
  // Diagnosable: which conversation, whose list, which read, why. Ids and the reason, nothing else.
  const [logged] = fallbacks();
  assert.equal(fallbacks().length, before + 1);
  assert.deepEqual({ channel: logged.channel, slug: logged.slug, author: logged.author, at: logged.at, error: logged.error },
    { channel: claims.channelId, slug: claims.slug, author: LISTING_ADMIN, at: "list", error: "database is locked" });
  assert.deepEqual(Object.keys(logged).sort(), ["at", "author", "channel", "error", "event", "slug", "ts"]);

  // One failed read is not a member's list: the second try answers, and nothing is recorded.
  let attempts = 0;
  const flaky = { requireManage: async () => { attempts += 1; if (attempts === 1) throw new Error("database is locked"); return true; } };
  const recovered = await toolListing(claims, { overrides: flaky });
  assert.deepEqual(recovered.listed, recovered.registered, "an admin whose first read failed is still offered every tool");
  assert.equal(fallbacks().length, before + 1);

  // The warm stamp's own read says so when it is the one that fell back.
  assert.deepEqual(await toolAudienceFacts({ channelId: "C_STAMP", createdBy: "U_STAMP" }, "stamp"), NO_STANDING);
  assert.equal(fallbacks()[0].at, "stamp");
  assert.deepEqual(await toolAudienceFacts({}), NO_STANDING);
});

test("the owner of a direct message is told apart from everyone else there", async () => {
  const place = places[0];
  const facts = (claims: Record<string, unknown>) => withGatewayClient(claims, async (_client, _server, ctx) => toolAudienceFacts(ctx));
  assert.deepEqual(await facts({ ...place.dm, authorId: LISTING_MEMBER }), { admin: false, manager: false, dmOwner: true });
  assert.equal((await facts({ ...place.channel, authorId: LISTING_MEMBER })).dmOwner, false, "a channel is nobody's direct message");
  assert.equal((await facts({ ...place.dm, authorId: LISTING_ADMIN })).dmOwner, false, "an admin does not own another person's direct message");
  assert.equal((await facts({ ...place.dm, authorId: LISTING_MEMBER, principalTrusted: false })).dmOwner, false, "a named id nobody vouched for owns nothing");
  // The audience end to end, on a tool of the test's own (no shipped tool declares it today).
  const offered = (claims: Record<string, unknown>) => withGatewayClient(claims, async (client, server) => {
    server.registerTool("owner_only_probe", audience("dm-owner", { inputSchema: {} }), async () => ({ content: [{ type: "text", text: "ok" }] }));
    return ((await client.listTools()).tools as { name: string }[]).some((tool) => tool.name === "owner_only_probe");
  });
  assert.equal(await offered({ ...place.dm, authorId: LISTING_MEMBER }), true);
  assert.equal(await offered({ ...place.channel, authorId: LISTING_MEMBER }), false);
  assert.equal(await offered({ ...place.dm, authorId: LISTING_ADMIN }), false);
});

test("a warm engine process never serves a list read for another author or another standing", async () => {
  const place = places[0];
  const subject = "U_LISTING_WARM";
  await setUser(subject, { approved: true, isAdmin: false, name: "Warm" });
  const turn = (authorId: string) => buildEngineMcpRuntime({ channelId: place.channel.channelId, slug: place.channel.slug, authorId, threadKey: place.channel.threadKey,
    origin: place.channel.origin, principalTrusted: true, engine: "claude", fingerprintNow: 10_000 });
  const asMember = await turn(subject);
  assert.equal((await turn(subject)).mcpConfigFingerprint, asMember.mcpConfigFingerprint, "the same standing keeps the warm process");
  const admin = await turn(LISTING_ADMIN);
  const manager = await turn(LISTING_MANAGER);
  assert.notEqual(admin.mcpConfigFingerprint, asMember.mcpConfigFingerprint);
  assert.notEqual(manager.mcpConfigFingerprint, asMember.mcpConfigFingerprint);
  await setUser(subject, { approved: true, isAdmin: true, name: "Warm" });
  const promoted = await turn(subject);
  assert.notEqual(promoted.mcpConfigFingerprint, asMember.mcpConfigFingerprint, "a promotion retires the warm process that holds the member's list");
  assert.match(promoted.mcpConfigFingerprint, /\\"toolAudience\\":\\"am\\"/);
  assert.match(asMember.mcpConfigFingerprint, /\\"toolAudience\\":\\"\\"/);
  await setUser(subject, { approved: true, isAdmin: false, name: "Warm" });
  assert.equal((await turn(subject)).mcpConfigFingerprint, asMember.mcpConfigFingerprint, "and a demotion the one that holds the admin's");
  // The clean (Clean) payload has no gateway server and so no list to keep.
  assert.equal((await buildEngineMcpRuntime({ clean: true, engine: "claude" })).mcpConfigFingerprint, JSON.stringify({ mcpServers: {} }));

  // The pool itself, with those fingerprints: one thread, an admin's turn, then a member's, then
  // the member's again after a promotion. Each change of fingerprint is a new process.
  const created: { terminated: boolean; fingerprint: string }[] = [];
  let launching = "";
  const pool = createSessionPool({
    createSession: () => {
      const session = { alive: true, state: "idle", terminated: false, fingerprint: launching, start() {}, async send() { return session.fingerprint; }, terminate() { session.alive = false; session.terminated = true; } };
      created.push(session);
      return session;
    },
  });
  const run = (fingerprint: string) => { launching = fingerprint; return pool.runPooled({ key: "listing::thread", cwd: process.cwd(), args: [], env: {}, mcpConfigJson: fingerprint, dangerouslySkip: false, text: "hello" }); };
  try {
    assert.equal(await run(admin.mcpConfigFingerprint), admin.mcpConfigFingerprint);
    assert.equal(await run(asMember.mcpConfigFingerprint), asMember.mcpConfigFingerprint, "the member's turn is answered by a process launched for the member");
    assert.equal(await run(asMember.mcpConfigFingerprint), asMember.mcpConfigFingerprint);
    assert.equal(await run(promoted.mcpConfigFingerprint), promoted.mcpConfigFingerprint);
    assert.deepEqual(created.map((session) => session.terminated), [true, true, false]);
  } finally {
    pool.shutdownPool();
  }
});

// ── 4. What the model is told ────────────────────────────────────────────────────────────────

// TOOLLIST-RESTART-01: a member's "restart the gateway" was answered with "someone with access to
// the host" and `systemctl`, because nothing the member's agent reads said the action exists for
// admins. A requester who is not an admin is told, in words, which gateway actions are an
// admin's and what to answer; an admin never is; only the toolsets that register admin tools.
const { ADMIN_ONLY_FOR_REQUESTER } = await load("../src/mcp/gateway-server.js");
// Each family the sentence names, and the registration that makes it admin-only.
const ADMIN_FAMILIES: { words: RegExp; tool: string; actions?: string[] }[] = [
  { words: /restarting or updating the gateway/, tool: "restart_gateway" },
  { words: /restarting or updating the gateway/, tool: "update_gateway" },
  { words: /setting or clearing the product license key/, tool: "gateway_license", actions: ["set", "clear"] },
  { words: /changing the gateway-usage manual/, tool: "gateway_guide", actions: ["update", "reset"] },
  { words: /changing the gateway's own settings/, tool: "gateway_settings", actions: ["list", "change"] },
];
test("a requester who is not an admin is told the admin-only gateway actions exist and to say an admin can ask here; an admin is not", async () => {
  assert.match(ADMIN_ONLY_FOR_REQUESTER, /needs an organization admin and that an admin can ask for it here in this conversation; call nothing, and suggest no shell, systemctl or host command\./);
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (_client, server) => {
    for (const family of ADMIN_FAMILIES) {
      assert.match(ADMIN_ONLY_FOR_REQUESTER, family.words, family.tool);
      if (!family.actions) assert.equal(server.toolAudiences.get(family.tool), "admin", `${family.tool} is still admin-only`);
      else for (const action of family.actions) assert.equal(server.toolActionAudiences.get(family.tool)?.[action], "admin", `${family.tool} ${action} is still admin-only`);
    }
    // Words only: the sentence names no registered tool.
    for (const name of server.toolAudiences.keys()) assert.doesNotMatch(ADMIN_ONLY_FOR_REQUESTER, new RegExp(`\\b${name}\\b`), name);
  });
  const told = async (claims: Record<string, unknown>) => withGatewayClient(claims, async (client) => (client.getInstructions() || "") as string);
  for (const place of places) {
    for (const [who, claims, expected] of [
      ["member", { ...place.channel, authorId: LISTING_MEMBER }, true],
      ["manager", { ...place.channel, authorId: LISTING_MANAGER }, true],
      ["member in their DM", { ...place.dm, authorId: LISTING_MEMBER }, true],
      ["admin", { ...place.channel, authorId: LISTING_ADMIN }, false],
      ["run API principal", { ...place.channel, authorId: API_PRINCIPAL, origin: "api_foreground" }, false],
      ["member over SSH", { ...place.channel, authorId: LISTING_MEMBER, toolset: SSH_TOOLSET, origin: "ssh_session" }, true],
      ["admin over SSH", { ...place.channel, authorId: LISTING_ADMIN, toolset: SSH_TOOLSET, origin: "ssh_session" }, false],
      ["agent message", { ...place.channel, authorId: LISTING_MEMBER, toolset: AGENT_MESSAGE_TOOLSET }, false],
    ] as [string, Record<string, unknown>, boolean][]) {
      const text = await told(claims);
      assert.equal(text.includes(ADMIN_ONLY_FOR_REQUESTER), expected, `${place.platform} / ${who}: ${text}`);
      assert.match(text, /^ChannelGate control plane\./, `${place.platform} / ${who}: the rest of the instructions are kept`);
    }
  }
  // Without the requester's standing (the synchronous build) nothing rank-dependent is said.
  assert.ok(!(gatewayServerInstructions({ toolset: "full" }) as string).includes(ADMIN_ONLY_FOR_REQUESTER));
  // A standing that cannot be read says nothing rank-dependent either.
  const failing = await withGatewayClient({ ...places[0].channel, authorId: LISTING_MEMBER }, async (client) => client.getInstructions() as string, { overrides: { requireAdmin: async () => { throw new Error("database is locked"); } } });
  assert.ok(!failing.includes(ADMIN_ONLY_FOR_REQUESTER));
});

test("the server instructions name no tool a member is not offered, and say what a missing tool means", async () => {
  const { audiences } = await toolListing({ ...places[0].channel, authorId: LISTING_ADMIN });
  for (const toolset of ["full", SSH_TOOLSET]) {
    for (const progressReport of [true, false]) {
      const text = gatewayServerInstructions({ toolset, progressReport }) as string;
      for (const [name, who] of audiences) {
        if (new RegExp(`\\b${name}\\b`).test(text)) assert.ok(!RESTRICTED.includes(who), `${toolset}: the instructions name ${name}, which a member is not offered`);
      }
      assert.ok(text.includes(LISTED_FOR_REQUESTER), toolset);
      const first = LISTED_FOR_REQUESTER.slice(0, LISTED_FOR_REQUESTER.indexOf(".") + 1);
      assert.ok(text.indexOf(first) + first.length <= NAMESPACE_LINE_WINDOW, `${toolset}: "${first}" ends inside the namespace-line window`);
    }
  }
  // The rule stops working AROUND a rank; it must never read as "do not ask". The request path a
  // member has for the hidden skill and template tools is named, and is in a member's list.
  assert.doesNotMatch(LISTED_FOR_REQUESTER, /another way|do not ask|instead of/i);
  assert.match(LISTED_FOR_REQUESTER, /do not call it anyway or work around the rank/);
  assert.match(LISTED_FOR_REQUESTER, /\bskill_proposals\b \(action `propose`\)/);
  assert.equal(audiences.get("skill_proposals"), "everyone");
  for (const toolset of ["", SSH_TOOLSET]) {
    const member = await toolListing({ ...places[0].channel, authorId: LISTING_MEMBER, toolset, ...(toolset ? { origin: "ssh_session" } : {}) });
    assert.ok(member.listed.includes("skill_proposals"), `${toolset || "full"}: a member is offered the request path the instructions name`);
    assert.ok(!member.listed.includes("skill_sources"), `${toolset || "full"}: skill_sources`);
    // The admin actions of the tools a member is offered are not offered with them.
    await withGatewayClient({ ...places[0].channel, authorId: LISTING_MEMBER, toolset, ...(toolset ? { origin: "ssh_session" } : {}) }, async (client) => {
      const tools = new Map(((await client.listTools()).tools as any[]).map((tool) => [tool.name, tool]));
      assert.deepEqual(tools.get("skill_proposals").inputSchema.properties.action.enum, ["propose", "list", "decide"]);
      assert.deepEqual(tools.get("skill_templates").inputSchema.properties.action.enum, ["list", "preview", "apply"], `${toolset || "full"}: skill_templates update`);
      assert.deepEqual(tools.get("skill").inputSchema.properties.action.enum, ["create", "update", "delete"], `${toolset || "full"}: skill set_scope, set_governance, publish`);
    });
  }
  for (const toolset of [AGENT_MESSAGE_TOOLSET, "memory-review"]) {
    assert.ok(!(gatewayServerInstructions({ toolset }) as string).includes(LISTED_FOR_REQUESTER), `${toolset} registers no restricted tool`);
  }
});

test("the operating manual says who a restricted tool is for wherever it names one", async () => {
  const { audiences } = await toolListing({ ...places[0].channel, authorId: LISTING_ADMIN });
  const restricted = [...audiences].filter(([, who]) => who === "admin" || who === "manager").map(([name]) => name);
  const root = new URL("../src/gateway/gateway-usage/", import.meta.url);
  const pages = (readdirSync(root, { recursive: true }) as string[]).filter((name) => name.endsWith(".md")).sort();
  assert.ok(pages.includes("SKILL.md") && pages.some((name) => name.startsWith("references")) && pages.some((name) => name.startsWith("platforms")));
  const says = /\badmins?\b|\bmanagers?\b/i;
  const missing: string[] = [];
  let mentions = 0;
  for (const page of pages) {
    const lines = readFileSync(new URL(page, root), "utf8").split("\n");
    let heading = "";
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (/^#{1,6} /.test(line)) heading = line;
      const named = restricted.filter((name) => new RegExp(`\\b${name}\\b`).test(line));
      if (!named.length) continue;
      mentions += named.length;
      // A table row stands alone; prose is read with the rest of its paragraph or list item, and
      // with the heading it sits under ("## Admins", "## Restarting the gateway safely (admin)").
      let block = line;
      if (!line.startsWith("|")) {
        let from = index, to = index;
        while (from > 0 && lines[from - 1].trim() && !/^#{1,6} /.test(lines[from - 1]) && !/^\s*[-*] /.test(lines[from])) from -= 1;
        while (to < lines.length - 1 && lines[to + 1].trim() && !/^\s*[-*] /.test(lines[to + 1]) && !/^#{1,6} /.test(lines[to + 1])) to += 1;
        block = `${heading}\n${lines.slice(from, to + 1).join("\n")}`;
      }
      if (!says.test(block)) missing.push(`${page}:${index + 1} ${named.join(", ")}`);
    }
  }
  // Fewer whole tools are restricted since the skill tools gained actions (0.7.3): about 32 mentions;
  // 17 since the work folder, folder, Drive, VPN and profile tools became `change_setting` keys;
  // 11 since the guide's update and reset became actions of `gateway_guide`.
  assert.ok(mentions >= 9, `the scan read the manual (${mentions} mentions)`);
  assert.deepEqual(missing, [], "a manual passage names an admin or manager tool without saying who it is for");
  // The one rule that explains a missing tool, in the always-read overview.
  const overview = readFileSync(new URL("SKILL.md", root), "utf8");
  assert.match(overview, /lists only\s+the tools the requester may use/i);
  // Stated where the rule is stated (the overview and the administration page): a missing tool is
  // no reason to drop the request path the manual gives everyone (references/skills.md).
  for (const page of ["SKILL.md", "references/administration.md"]) {
    const body = readFileSync(new URL(page, root), "utf8");
    const rule = body.slice(body.search(/lists only\s+the tools the requester may use/i));
    const paragraph = rule.slice(0, rule.search(/\n(?:\n|- \*\*)/));
    assert.match(paragraph, /request path[\s\S]*`skill_proposals` \(action `propose`\)/, `${page}: the rule names the request path`);
    assert.doesNotMatch(paragraph, /another\s+way/i, `${page}: the rule forbids working around a rank, not asking`);
  }
});

test("the manual gives the member's answer to a gateway restart or update in the overview row and ahead of the admin steps", () => {
  const root = new URL("../src/gateway/gateway-usage/", import.meta.url);
  const overview = readFileSync(new URL("SKILL.md", root), "utf8");
  const row = overview.split("\n").find((line) => line.startsWith("| Change a channel/gateway setting, tokens, update/restart"));
  assert.ok(row, "the routing row exists");
  assert.match(row!, /for anyone who is not an admin, restarting or updating the gateway, changing its own settings or setting the license key needs an organization admin, who can ask for it here — no shell, `systemctl` or host command/);
  const admin = readFileSync(new URL("references/administration.md", root), "utf8");
  for (const [heading, verb] of [["## Restarting the gateway safely (admin)", "restarting"], ["## Updating the gateway itself (Enterprise admin)", "updating"]]) {
    const section = admin.slice(admin.indexOf(heading) + heading.length + 1);
    assert.match(section, new RegExp(`^- Asked by anyone who is not an organization admin[\\s\\S]*?${verb} the gateway needs an organization admin, and that an admin can ask for it here in\\s+this conversation\\. Call nothing`), heading);
  }
});

// ── 5. The chat system the words name ────────────────────────────────────────────────────────

test("on Microsoft Teams and Google Chat no tool a caller is offered says Slack; each names its own chat system", async () => {
  const slackWord = /\bSlack\b/;
  for (const place of places) {
    const callers: [string, Record<string, unknown>][] = [
      ["admin in a channel", { ...place.channel, authorId: LISTING_ADMIN }],
      ["member in a channel", { ...place.channel, authorId: LISTING_MEMBER }],
      ["member in their own direct message", { ...place.dm, authorId: LISTING_MEMBER }],
      ["ssh session, admin", { ...place.channel, authorId: LISTING_ADMIN, toolset: SSH_TOOLSET, origin: "ssh_session" }],
      ["agent message", { ...place.channel, authorId: agentPrincipal("other-channel"), toolset: AGENT_MESSAGE_TOOLSET, origin: "agent_message" }],
    ];
    for (const [who, claims] of callers) {
      await withGatewayClient(claims, async (client, _server, ctx) => {
        const tools = (await client.listTools()).tools as any[];
        assert.ok(tools.length > 0, `${place.platform} / ${who}: tools are listed`);
        // A tool offered only by a Slack-only capability (a native List, table, chart, snippet,
        // composed reply, Slack code channel) is not registered on the other two at all, so on
        // them every listed tool is one every chat system shares, and none may name Slack.
        if (place.label !== "Slack") {
          const naming = tools.filter((tool) => slackWord.test(JSON.stringify(tool))).map((tool) => tool.name);
          assert.deepEqual(naming, [], `${place.platform} / ${who}: these tools say Slack`);
          assert.doesNotMatch(gatewayServerInstructions(ctx), slackWord, `${place.platform} / ${who}: the server instructions say Slack`);
        }
        const byName = new Map(tools.map((tool) => [tool.name, tool]));
        if (byName.has("permission_prompt")) {
          assert.match(byName.get("permission_prompt").description, new RegExp(`${place.label} approval buttons`), `${place.platform} / ${who}: permission_prompt`);
        }
        if (byName.has("request_approval")) {
          assert.match(byName.get("request_approval").description, new RegExp(`visual ${place.label} approval`), `${place.platform} / ${who}: request_approval`);
        }
      });
    }
  }
});

// The listing seed connects no chat transport, so a tool offered only where the conversation's
// connector can (conversation_history, conversation_download_file, share_file) or behind an admin
// switch (email accounts) is not in the listings above. Connected, on Microsoft Teams and Google
// Chat, they too name their own chat system and never Slack; so do the words a call answers with.
test("with a connected Teams or Google Chat transport and email accounts on, no tool says Slack and the answers name the chat system", async (t) => {
  const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
  const { saveSettings, getEmailAccountsEnabled } = await load("../src/config/settings.js");
  const emailBefore = getEmailAccountsEnabled();
  saveSettings({ emailAccountsEnabled: true });
  t.after(() => saveSettings({ emailAccountsEnabled: emailBefore }));
  const slackWord = /\bSlack\b/;
  for (const place of places.filter((entry) => entry.label !== "Slack")) {
    const connector = {
      platform: place.platform, ready: () => true, threadFor: (key: string) => key || null,
      readHistory: async () => [], historyFile: async () => null, shareFile: async () => ({}),
    };
    registerTransport(place.platform, { getConnector: () => connector });
    try {
      for (const [who, claims] of [
        ["admin in a channel", { ...place.channel, authorId: LISTING_ADMIN }],
        ["member in their own direct message", { ...place.dm, authorId: LISTING_MEMBER }],
      ] as [string, Record<string, unknown>][]) {
        await withGatewayClient(claims, async (client) => {
          const tools = (await client.listTools()).tools as any[];
          const names = tools.map((tool) => tool.name);
          for (const name of ["conversation_history", "list_email_accounts"]) assert.ok(names.includes(name), `${place.platform} / ${who}: ${name} is listed`);
          const naming = tools.filter((tool) => slackWord.test(JSON.stringify(tool))).map((tool) => tool.name);
          assert.deepEqual(naming, [], `${place.platform} / ${who}: these tools say Slack`);
          const email = tools.find((tool) => tool.name === "list_email_accounts");
          assert.match(email.description, new RegExp(`${place.label} Settings → MCPs`), `${place.platform} / ${who}: list_email_accounts names the chat system's settings`);
        });
      }
      // A personal secret pasted into a message: the warning names the chat system it was pasted in.
      const saved = await withGatewayClient({ ...place.dm, authorId: LISTING_MEMBER }, async (client) =>
        client.callTool({ name: "add_credential", arguments: { type: "secret", name: "NEUTRAL_WORDING_TEST", value: "neutral-wording-value" } }));
      assert.match(bodyText(saved), new RegExp(`Now DELETE the ${place.label} message that contained the token — it stays readable in ${place.label} history`), place.platform);
      assert.doesNotMatch(bodyText(saved), slackWord, place.platform);
      // The safe restart an admin asks for records the chat system it was asked from.
      const restarts: any[] = [];
      await withGatewayClient({ ...place.channel, authorId: LISTING_ADMIN }, async (client) =>
        client.callTool({ name: "restart_gateway", arguments: {} }),
      { handlers: { approval: () => ({ allow: true }), restart: (body) => { restarts.push(body); return { ok: true, id: "restart-1", waitMs: 0 }; } } });
      assert.deepEqual(restarts.map((body) => body.reason), [`${place.label} admin restart`], place.platform);
    } finally {
      unregisterTransport(place.platform);
    }
  }
});

test("a permission request denied without a reason says which chat system denied it", async () => {
  for (const place of places) {
    const answer = await withGatewayClient({ ...place.channel, authorId: LISTING_MEMBER }, async (client) =>
      client.callTool({ name: "permission_prompt", arguments: { tool_name: "Bash", input: { command: "ls" } } }),
    { handlers: { approval: () => ({ allow: false }) } });
    assert.deepEqual(JSON.parse(bodyText(answer)), { behavior: "deny", message: `Denied in ${place.label}` }, place.platform);
  }
});
