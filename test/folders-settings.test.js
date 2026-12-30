import { readFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const [
  { buildSettings, ensureChannelFolder },
  { composioRef, composioUserRef, makeToolboxRef, namespacesFor, GATEWAY_TOOL_NAMES, GATEWAY_TOOL_ALLOW_BASES, GATEWAY_TOOLS_REVIEWED_ALLOWED, GATEWAY_ACTION_TOOL_BASES, GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED, GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED_REASONS, gatewayToolRefs, composioUrl, injectedRemoteAllowMatches },
  { channelSettingsFile, channelAdminSettingsFile, gatewayRoot },
  { buildControlPlane, HOOK_ONLY_TOOLS },
] = await Promise.all([
  import("../src/gateway/folders.js"),
  import("../src/gateway/mcp-catalog.js"),
  import("../src/config/paths.js"),
  import("../src/mcp/gateway-server.js"),
]);

// Claude Code accepts only "disable"/absent for disableBypassPermissionsMode. ANY other value
// (including "allow") makes the CLI silently discard the ENTIRE settings file — no Stop hook, no
// deny list, no memory-off. So the shared variant must pin "disable" and the admin bypass variant
// must OMIT the key rather than set a permissive value.
// A Full-access channel whose container mounts the operator home must be able to Read/Edit it,
// not only see it from Bash: Claude Code confines its file tools to the cwd plus
// `permissions.additionalDirectories`. The entry is derived from the resolved target's mounts
// (kind "operator-home"), never typed in, so the settings file can never name a host path the
// container does not have — and it appears in the ADMIN variant only.
test("the admin variant lists the operator home as an additional directory only when the container mounts it", async () => {
  const mounted = { container: { mounts: [{ kind: "workdir", source: "/w", target: "/w", mode: "rw" }, { kind: "operator-home", source: "/home/op", target: "/home/op", mode: "rw" }, { kind: "mask", type: "tmpfs", source: "", target: "/home/op/.local/share/containers", mode: "rw" }] } };
  const unmounted = { container: { mounts: [{ kind: "workdir", source: "/w", target: "/w", mode: "rw" }] } };

  const bypass = await buildSettings({ _slug: "home-admin", adminMode: true, allowedMcps: [] }, { allowBypass: true, target: mounted });
  assert.deepEqual(bypass.permissions.additionalDirectories, ["/home/op"], "the mount target, and never the mask");

  const bypassNoGrant = await buildSettings({ _slug: "home-admin", adminMode: true, allowedMcps: [] }, { allowBypass: true, target: unmounted });
  assert.deepEqual(bypassNoGrant.permissions.additionalDirectories, []);
  const bypassNoTarget = await buildSettings({ _slug: "home-admin", adminMode: true, allowedMcps: [] }, { allowBypass: true });
  assert.deepEqual(bypassNoTarget.permissions.additionalDirectories, []);

  // The SHARED file (every non-admin author's turn) never widens the file tools, mount or not.
  const shared = await buildSettings({ _slug: "home-admin", adminMode: true, allowedMcps: [] }, { target: mounted });
  assert.deepEqual(shared.permissions.additionalDirectories, []);
});

test("bypass key is 'disable' in shared settings and absent in the bypass variant", async () => {
  const shared = await buildSettings({ _slug: "bypass-probe", allowedMcps: [] });
  assert.equal(shared.permissions.disableBypassPermissionsMode, "disable");

  const bypass = await buildSettings({ _slug: "bypass-probe", allowedMcps: [] }, { allowBypass: true });
  assert.equal("disableBypassPermissionsMode" in bypass.permissions, false);
  // Confinement is the channel container, so neither variant carries an engine sandbox block: an
  // admin turn is "full tools" inside the same boundary, not a boundary switched off.
  assert.equal("sandbox" in bypass, false);
  assert.equal("sandbox" in shared, false);
  // The bypass allowance and the shell grant it implies are the ONLY deltas: the admin variant is
  // exactly the same channel built WITH the shell, plus the omitted bypass key. Stating it against
  // the bashy build (rather than the read-mode shared file) is what keeps the two halves of the
  // escalation — the flag and the permissions the file admits — from drifting apart again.
  const bashy = await buildSettings({ _slug: "bypass-probe", allowBash: true, allowedMcps: [] });
  assert.deepEqual({ ...bypass, permissions: { ...bypass.permissions, disableBypassPermissionsMode: "disable" } }, bashy);
});

test("admin-mode channels get an admin settings file the CLI will honour", async () => {
  const slug = "bypass-admin-probe";
  await ensureChannelFolder(slug, { adminMode: true, allowedMcps: [] });

  const shared = JSON.parse(readFileSync(channelSettingsFile(slug), "utf8"));
  assert.equal(shared.permissions.disableBypassPermissionsMode, "disable");

  const admin = JSON.parse(readFileSync(channelAdminSettingsFile(slug), "utf8"));
  // Key must be ABSENT (that is what permits --dangerously-skip-permissions). Every other lockdown
  // protection survives in the same file: memory off, the deny list, the Stop hook. Neither file
  // carries an engine sandbox block — the container is the confinement for admin turns too.
  assert.equal("disableBypassPermissionsMode" in admin.permissions, false);
  assert.equal(admin.autoMemoryEnabled, false);
  assert.equal("sandbox" in admin, false);
  assert.equal("sandbox" in shared, false);
  assert.ok(Array.isArray(admin.permissions.deny) && admin.permissions.deny.length > 0);
  assert.ok(admin.hooks && Object.keys(admin.hooks).length > 0);
});

// Read mode's contract is "Read/Glob/Grep only — every other tool asks for approval". Expressing
// that by merely OMITTING Bash from `allow` did not hold: Claude Code answers a simple command
// whose argv head is on its own built-in read-only list (`id`, `cat`, `head`, `strings`, …) before
// it consults --permission-prompt-tool, and a read-mode turn ran `id -un` in the channel's
// container with no card and no approval row (QA, 2026-09-05). An `ask` rule is evaluated ahead of
// that layer, so every mode that does NOT grant the shell must name Bash there.
test("a channel without the shell grants sends every Bash command to the approval card", async () => {
  const askless = [
    { label: "read", meta: {} },
    { label: "read, memory off", meta: { memory: false } },
    { label: "clean", meta: { cleanMode: true } },
  ];
  for (const { label, meta } of askless) {
    const settings = await buildSettings({ _slug: "claude-ask-bash", ...meta, allowedMcps: [] });
    assert.ok(settings.permissions.ask.includes("Bash"), `${label}: Bash must ask`);
    assert.equal(settings.permissions.allow.includes("Bash"), false, `${label}: Bash must not be pre-approved`);
    // `deny` outranks `allow`, so the shell must never be denied outright here: that would also
    // be the wrong contract (approval is possible), and the same mistake applied to Write/Edit
    // would void the narrow MEMORY.md grant below.
    assert.equal(settings.permissions.deny.includes("Bash"), false, `${label}: ask, never deny`);
    for (const tool of ["Write", "Edit", "MultiEdit", "Write(MEMORY.md)", "Edit(MEMORY.md)"]) {
      assert.equal(settings.permissions.deny.includes(tool), false, `${label}: ${tool} must stay out of deny`);
    }
  }

  // The narrow folder-scoped memory grant survives the ask rule (it is an allow on a scoped
  // Write/Edit, which the Bash ask never touches).
  const readSettings = await buildSettings({ _slug: "claude-ask-bash-memory", allowedMcps: [] });
  assert.ok(readSettings.permissions.allow.includes("Write(MEMORY.md)"));
  assert.ok(readSettings.permissions.allow.includes("Edit(MEMORY.md)"));
});

// `ask` outranks `allow`: naming Bash there for a channel that GRANTED the shell would put an
// approval card in front of every command a bash/auto channel exists to run.
test("granting the shell leaves Bash out of the ask list", async () => {
  for (const { label, meta } of [
    { label: "bash", meta: { allowBash: true } },
    { label: "auto", meta: { autoMode: true } },
    { label: "admin fallback", meta: { adminMode: true } },
    { label: "admin + bash", meta: { adminMode: true, allowBash: true } },
    { label: "clean + bash", meta: { cleanMode: true, allowBash: true } },
  ]) {
    const settings = await buildSettings({ _slug: "claude-ask-bash-granted", ...meta, allowedMcps: [] });
    assert.ok(settings.permissions.allow.includes("Bash"), `${label}: shell granted`);
    assert.equal((settings.permissions.ask || []).includes("Bash"), false, `${label}: granted shell must not ask`);
  }
});

test("Admin lockdown files grant Worker tools to members while keeping admin bypass separate", async () => {
  const slug = "ask-bash-files";
  await ensureChannelFolder(slug, { adminMode: true, allowedMcps: [] });

  const shared = JSON.parse(readFileSync(channelSettingsFile(slug), "utf8"));
  const admin = JSON.parse(readFileSync(channelAdminSettingsFile(slug), "utf8"));
  // The shared file grants Worker tools but still disables the admin bypass.
  assert.equal(shared.permissions.ask, undefined, "shared: Worker fallback does not ask for Bash");
  assert.equal(shared.permissions.allow.includes("Bash"), true, "shared: Worker fallback grants Bash");
  // The admin variant is the bypassed admin turn's file, so it grants the shell instead of asking
  // for it — an ask rule there is not merely redundant, it took the shell away (2026-09-07).
  assert.ok(admin.permissions.allow.includes("Bash"), "admin: Bash granted on disk");
  assert.equal("ask" in admin.permissions, false, "admin: no ask rule on disk");

  const bashSlug = "ask-bash-files-shell";
  await ensureChannelFolder(bashSlug, { allowBash: true, allowedMcps: [] });
  const bashSettings = JSON.parse(readFileSync(channelSettingsFile(bashSlug), "utf8"));
  assert.ok(bashSettings.permissions.allow.includes("Bash"));
  assert.equal((bashSettings.permissions.ask || []).includes("Bash"), false);
});

// CTR-30 (live, 2026-09-27): with the operator home mounted read-write for the whole container, the
// shared Admin-mode file handed a MEMBER'S turn the shell, and the member rewrote a file in the
// operator's home unprompted. The home-guard variant is what such a turn gets instead: the read
// tools stay, the shell and every file-writing tool are DENIED (an `ask` would let the run's own
// author approve their own card), and no host path is named.
test("the home-guard variant denies the shell and every file-writing tool outright", async () => {
  for (const meta of [{ adminMode: true, allowBash: true }, { adminMode: true, allowBash: true, autoMode: true }]) {
    const s = await buildSettings({ ...meta, allowedMcps: [] }, { homeGuard: true });
    for (const tool of ["Bash", "Monitor", "Write", "Edit", "MultiEdit", "NotebookEdit"]) {
      assert.ok(s.permissions.deny.includes(tool), `${tool} denied (${JSON.stringify(meta)})`);
      assert.ok(!s.permissions.allow.some((rule) => rule === tool || rule.startsWith(`${tool}(`)), `${tool} never allowed`);
    }
    for (const tool of ["Read", "Glob", "Grep"]) assert.ok(s.permissions.allow.includes(tool), `${tool} stays`);
    assert.equal(s.permissions.ask, undefined, "nothing is left to the run's own author to approve");
    assert.equal(s.permissions.disableBypassPermissionsMode, "disable");
    assert.deepEqual(s.permissions.additionalDirectories, []);
  }
  await assert.rejects(buildSettings({ adminMode: true }, { homeGuard: true, allowBypass: true }), /mutually exclusive/);
});

// The gateway's tools are admitted ONE BY ONE. The bare server rule `mcp__gateway` — which Claude
// Code reads as "every tool of that server" — is never written, so the per-tool list is the real
// boundary and a tool nobody named reaches the permission card. The server itself must still be
// reachable: that is `allowedMcpServers`, a different list.
test("Claude settings pre-approve the gateway's tools by name and never the bare server rule", async () => {
  const settings = await buildSettings({ _slug: "claude-gateway-tools", cleanMode: false, allowedMcps: [] });
  const allow = settings.permissions.allow;

  assert.equal(allow.includes("mcp__gateway"), false, "the bare server rule");
  assert.ok(settings.allowedMcpServers.some((match) => match.serverName === "gateway"), "the server stays reachable");
  assert.ok(allow.includes("mcp__gateway__schedules"));
  assert.ok(!allow.includes("mcp__gateway__create_schedule"), "a retired name is not pre-approved");
  assert.ok(allow.includes("mcp__gateway__run_in_background"));
  assert.ok(allow.includes("mcp__gateway__report_progress"));
  assert.ok(allow.includes("mcp__gateway__permission_prompt"));
  assert.ok(GATEWAY_TOOL_NAMES.includes("report_progress"));
  assert.deepEqual(gatewayToolRefs().filter((tool) => !allow.includes(tool)), []);
});

// Every mode, option and settings variant (the shared file, the admin-run file, the home-guard
// file), with and without a channel pick that resolves to the gateway's own namespace: no rule in
// allow, ask or deny may name the gateway server without naming a tool.
const BARE_GATEWAY_RULE = /^mcp__gateway(?:__\*?)?(?:\(.*\))?$/;
const MODE_FLAGS = { read: { adminMode: false, allowBash: false }, worker: { adminMode: false, allowBash: true }, admin: { adminMode: true, allowBash: true } };

test("no generated settings file carries a bare gateway server rule, in any mode or variant", async () => {
  for (const rule of ["mcp__gateway", "mcp__gateway__*", "mcp__gateway__", "mcp__gateway(*)"]) assert.match(rule, BARE_GATEWAY_RULE);
  assert.doesNotMatch("mcp__gateway__permission_prompt", BARE_GATEWAY_RULE);
  const picks = [[], [{ name: "gateway", namespace: "mcp__gateway", match: { serverName: "gateway" } }, { name: "docs", namespace: "mcp__docs", match: { serverName: "docs" } }]];
  let checked = 0;
  for (const [mode, flags] of Object.entries(MODE_FLAGS)) {
    for (const autoMode of [false, true]) for (const cleanMode of [false, true]) for (const allowedMcps of picks) {
      for (const variant of [{}, { allowBypass: true }, { homeGuard: true }]) {
        const label = `${mode} auto=${autoMode} lean=${cleanMode} ${JSON.stringify(variant)}`;
        const settings = await buildSettings({ _slug: "claude-no-bare-gateway", ...flags, autoMode, cleanMode, allowedMcps }, variant);
        const rules = [...settings.permissions.allow, ...(settings.permissions.ask || []), ...settings.permissions.deny];
        assert.deepEqual(rules.filter((rule) => BARE_GATEWAY_RULE.test(rule)), [], label);
        if (!cleanMode && allowedMcps.length) assert.ok(settings.permissions.allow.includes("mcp__docs"), `${label}: another picked server keeps its rule`);
        checked++;
      }
    }
  }
  assert.equal(checked, 72);
  assert.equal(namespacesFor([{ namespace: "mcp__gateway" }]).includes("mcp__gateway"), false);
});

// The exact allow list of the shared settings file, pinned for the three modes x Auto x Clean. A
// rule that appears or disappears in any cell fails here and is reviewed as a policy change.
test("the allow list is exactly the mode's tools, the whole-server rules and the named gateway tools", async () => {
  const wholeServers = ["mcp__composio-user", "mcp__composio-agent", "mcp__make-toolbox"];
  const memory = ["Write(MEMORY.md)", "Edit(MEMORY.md)"];
  // Claude Code's Monitor runs a shell command: it is allowed, asked and denied with Bash.
  const shell = ["Bash", "Monitor", "Write", "Edit", "MultiEdit"];
  const read = ["Read", "Glob", "Grep"];
  const named = GATEWAY_TOOL_NAMES.map((name) => `mcp__gateway__${name}`);
  assert.equal(named.length, 63);
  for (const [mode, flags] of Object.entries(MODE_FLAGS)) {
    for (const autoMode of [false, true]) for (const cleanMode of [false, true]) {
      const label = `${mode} auto=${autoMode} lean=${cleanMode}`;
      const settings = await buildSettings({ _slug: "claude-exact-allow", ...flags, autoMode, cleanMode, allowedMcps: [] });
      // Read mode without Auto is the one cell with no shell: it gets the narrow memory writes
      // instead (channel memory is off in Clean).
      const shellGranted = mode !== "read" || autoMode;
      const expected = [...read, ...(shellGranted ? shell : cleanMode ? [] : memory), ...(cleanMode ? [] : [...wholeServers, ...named])];
      assert.deepEqual(settings.permissions.allow, expected, label);
      assert.deepEqual(settings.permissions.ask, shellGranted ? undefined : ["Bash", "Monitor"], `${label}: ask`);
      assert.deepEqual(settings.permissions.deny, ["mcp__claude-in-chrome", "mcp__computer-use"], `${label}: deny`);
      assert.equal(settings.allowedMcpServers.some((match) => match.serverName === "gateway"), !cleanMode, `${label}: the gateway server is reachable`);
    }
  }
});

test("clean mode does not pre-approve gateway MCP tools", async () => {
  const settings = await buildSettings({ _slug: "claude-clean", cleanMode: true, allowedMcps: [] });
  const allow = settings.permissions.allow;

  assert.equal(allow.includes("mcp__gateway"), false);
  assert.deepEqual(gatewayToolRefs().filter((tool) => allow.includes(tool)), []);
});

test("Claude settings pre-approve personal and shared Composio MCPs outside clean mode", async () => {
  const settings = await buildSettings({ _slug: "claude-composio", cleanMode: false, allowedMcps: [] });
  const cleanSettings = await buildSettings({ _slug: "claude-composio-clean", cleanMode: true, allowedMcps: [] });

  assert.ok(settings.permissions.allow.includes(composioRef().namespace));
  assert.ok(settings.permissions.allow.includes(composioUserRef().namespace));
  assert.equal(cleanSettings.permissions.allow.includes(composioRef().namespace), false);
  assert.equal(cleanSettings.permissions.allow.includes(composioUserRef().namespace), false);
});

test("Claude settings allow the stable Make toolbox namespace only outside clean mode", async () => {
  const settings = await buildSettings({ _slug: "claude-make-toolbox", cleanMode: false, allowedMcps: [] });
  const cleanSettings = await buildSettings({ _slug: "claude-make-toolbox-clean", cleanMode: true, allowedMcps: [] });

  assert.ok(settings.permissions.allow.includes(makeToolboxRef().namespace));
  assert.ok(settings.allowedMcpServers.some((match) => match.serverName === "make-toolbox"));
  assert.equal(cleanSettings.permissions.allow.includes(makeToolboxRef().namespace), false);
  assert.equal(cleanSettings.allowedMcpServers.some((match) => match.serverName === "make-toolbox"), false);
});

// The "Allow network" switch is the container's business (the engine network policy and, next,
// the egress proxy), never the settings file's: there is no sandbox to punch git/gh credential
// holes into, and the channel's own logins live in its HOME volume inside the container.
test("the Allow network switch never reaches the settings file", async () => {
  for (const mode of [{ allowBash: true }, { autoMode: true }, {}]) {
    const on = await buildSettings({ _slug: "claude-network", ...mode, allowNetwork: true, allowedMcps: [] });
    const off = await buildSettings({ _slug: "claude-network", ...mode, allowNetwork: false, allowedMcps: [] });
    assert.deepEqual(on, off, JSON.stringify(mode));
  }
});

// What the file carries is POLICY (tool permissions, MCP allowlist, memory off, the Stop hook);
// confinement is the channel container. So no variant may name a host path — the engine never
// sees the daemon's filesystem, and a path into it would be a file the engine cannot open.
test("no settings variant carries a sandbox block or a host path", async () => {
  const cases = [
    { label: "read-only", meta: {} },
    { label: "network on, read-only", meta: { allowNetwork: true } },
    { label: "bash on, network off", meta: { allowBash: true } },
    { label: "bash + network", meta: { allowBash: true, allowNetwork: true } },
    { label: "auto", meta: { autoMode: true, allowNetwork: true } },
    { label: "admin", meta: { adminMode: true, allowBash: true, allowNetwork: true } },
    { label: "clean", meta: { cleanMode: true } },
  ];
  for (const { label, meta } of cases) {
    for (const allowBypass of [false, true]) {
      const settings = await buildSettings({ _slug: "claude-no-host-paths", ...meta, allowedMcps: [] }, { allowBypass });
      assert.equal("sandbox" in settings, false, `${label}: sandbox block`);
      const rendered = JSON.stringify(settings);
      assert.equal(rendered.includes(os.homedir()), false, `${label}: leaked the operator's home`);
      assert.equal(rendered.includes(gatewayRoot()), false, `${label}: leaked the gateway root`);
    }
  }
});

// Every gateway tool is declared twice: its registerTool call, and its name in ONE of the two
// lists in mcp-catalog.js — GATEWAY_TOOL_NAMES (named in a channel's Claude allow-list, so it runs
// without a permission card) or GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED (registered, not named
// there, so Claude Code asks first). The modules are
// discovered, never listed here: a tool in a new module is checked the day the module exists.
function registeredGatewayTools() {
  const toolsDir = new URL("../src/mcp/tools/", import.meta.url);
  const files = [
    ...readdirSync(toolsDir).filter((name) => /\.(js|ts)$/.test(name)).sort().map((name) => new URL(name, toolsDir)),
    new URL("../src/mcp/gateway-server.js", import.meta.url),
  ];
  const byName = new Map();
  for (const file of files) {
    const label = path.basename(file.pathname);
    const source = readFileSync(file, "utf8");
    const calls = [...source.matchAll(/\.registerTool\(/g)].length;
    const names = [...source.matchAll(/\.registerTool\(\s*"([^"]+)"/g)].map((m) => m[1]);
    // A name built at runtime would be invisible to this scan, and so to both lists.
    assert.equal(names.length, calls, `${label}: every registerTool call names its tool with a string literal`);
    // A tool with actions (src/mcp/tool-actions.ts) is registered by actionTool(server, ctx, { name: "…" }).
    const actionCalls = [...source.matchAll(/\bactionTool\(/g)].length;
    const actionNames = [...source.matchAll(/\bactionTool\(\s*[\w.]+\s*,\s*[\w.]+\s*,\s*\{\s*name:\s*"([^"]+)"/g)].map((m) => m[1]);
    assert.equal(actionNames.length, actionCalls, `${label}: every actionTool call names its tool with a string literal \`name: "…"\` first`);
    for (const name of [...names, ...actionNames]) byName.set(name, [...(byName.get(name) || []), label]);
  }
  return { byName, modules: files.map((file) => path.basename(file.pathname)) };
}

test("every registered gateway tool is in exactly one of the two declared lists", () => {
  const { byName: registered, modules } = registeredGatewayTools();
  // The modules the old hard-coded list never read are part of the scan.
  for (const module of ["workspace-read.js", "my-conversations.ts", "incoming-calls.ts", "code-spaces.ts", "license.js"]) {
    assert.ok(modules.includes(module), `${module} not scanned`);
  }
  const named = new Set(GATEWAY_TOOL_NAMES);
  const unnamed = new Set(GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED);
  assert.equal(named.size, GATEWAY_TOOL_NAMES.length, "GATEWAY_TOOL_NAMES repeats a name");

  assert.deepEqual([...named].filter((name) => unnamed.has(name)), [], "a tool is in both lists");
  // The Antigravity hook's decision tool is listed only under the hook's own signed toolset, never
  // to a model, so it belongs to neither list (src/mcp/gateway-server.js HOOK_ONLY_TOOLS).
  assert.deepEqual([...HOOK_ONLY_TOOLS].filter((name) => named.has(name) || unnamed.has(name) || !registered.has(name)), [], "a hook-only tool is registered and in neither list");
  assert.deepEqual([...registered.keys()].filter((name) => !named.has(name) && !unnamed.has(name) && !HOOK_ONLY_TOOLS.includes(name)).sort(), [],
    "registered tools missing from both lists in src/gateway/mcp-catalog.js (add each to "
    + "GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED unless the owner decided it belongs in GATEWAY_TOOL_NAMES)");
  assert.deepEqual([...named].filter((name) => !registered.has(name)).sort(), [], "GATEWAY_TOOL_NAMES names a tool nothing registers");
  assert.deepEqual([...unnamed].filter((name) => !registered.has(name)).sort(), [], "GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED names a tool nothing registers");

  for (const name of GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED) {
    const changes = GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED_REASONS[name];
    assert.ok(typeof changes === "string" && changes.length > 20, `${name}: say what the tool can change`);
  }
});

// Which tools are named in the allow-list is a security decision: this pins both sides, so moving
// a name is a visible, reviewed edit here and never a side effect of another change. With the bare
// server rule gone the list IS the boundary: a named tool runs, any other reaches the card.
test("the gateway tools reviewed on 2026-12-05 are named with a recorded basis, and none is left unnamed", async () => {
  assert.deepEqual(Object.keys(GATEWAY_TOOLS_REVIEWED_ALLOWED).sort(), [
    "call_user",
    "continue_agent_conversation",
    "send_agent_message", "stage_file_for_composio",
    "workspace_list", "workspace_read", "workspace_search",
  ]);
  assert.deepEqual(GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED, []);
  assert.equal(GATEWAY_TOOL_NAMES.length, 63);
  const settings = await buildSettings({ _slug: "claude-reviewed-tools", allowedMcps: [] });
  const plane = buildControlPlane({ loadMeta: async () => ({}) });
  const basisOf = Object.fromEntries(Object.entries(GATEWAY_TOOLS_REVIEWED_ALLOWED).map(([name, entry]) => [name, entry.basis]));
  for (const [name, entry] of Object.entries(GATEWAY_TOOLS_REVIEWED_ALLOWED)) {
    assert.ok(GATEWAY_TOOL_ALLOW_BASES.includes(entry.basis), `${name}: basis`);
    assert.ok(typeof entry.why === "string" && entry.why.length > 20, `${name}: reason`);
    assert.ok(settings.permissions.allow.includes(`mcp__gateway__${name}`), `${name} named in the allow-list`);
    // "gateway-gated" is a claim about the control-plane gate: it must have the entry, and a tool
    // recorded on another basis must not silently depend on one.
    assert.equal(plane.has(name), entry.basis === "gateway-gated", `${name}: control-plane gate entry`);
  }
  // The one "narrowing" tool, revoke_public_file_link, is remove_credential's public_link type
  // since 0.7.3 (its basis is recorded beside GATEWAY_TOOL_NAMES).
  assert.deepEqual(Object.entries(basisOf).filter(([, basis]) => basis === "narrowing").map(([name]) => name), []);
});

// A tool with actions is admitted whole by Claude Code, whichever action is called: it is named only
// when every one of its actions has a recorded basis, and the record holds exactly its actions.
test("every named tool with actions records a basis for each of its actions, and nothing more", async () => {
  const { LISTING_ADMIN, seedToolListing, withGatewayClient } = await import("./fixtures/gateway-tool-listing.ts");
  const places = await seedToolListing();
  const registered = new Map();
  for (const place of places) {
    for (const claims of [place.channel, place.dm]) {
      await withGatewayClient({ ...claims, authorId: LISTING_ADMIN }, async (_client, server) => {
        for (const [name, actions] of server.toolActionAudiences) registered.set(name, Object.keys(actions));
      });
    }
  }
  assert.deepEqual(Object.keys(GATEWAY_ACTION_TOOL_BASES).sort(), ["channel_connections", "channel_hosts", "channel_ssh", "chat_list", "code_channel", "gateway_guide", "gateway_license", "gateway_settings", "my_conversations", "schedules", "skill", "skill_catalog", "skill_grants", "skill_proposals", "skill_sources", "skill_templates"]);
  const plane = buildControlPlane({ loadMeta: async () => ({}) });
  for (const [name, actions] of registered) {
    assert.ok(Object.hasOwn(GATEWAY_ACTION_TOOL_BASES, name), `${name}: a named tool with actions records a basis per action in GATEWAY_ACTION_TOOL_BASES`);
    assert.ok(GATEWAY_TOOL_NAMES.includes(name), `${name} is named in the allow-list`);
    const bases = GATEWAY_ACTION_TOOL_BASES[name];
    assert.deepEqual(Object.keys(bases).sort(), [...actions].sort(), `${name}: one basis per registered action`);
    for (const [action, entry] of Object.entries(bases)) {
      assert.ok(GATEWAY_TOOL_ALLOW_BASES.includes(entry.basis), `${name} ${action}: basis`);
      assert.ok(typeof entry.why === "string" && entry.why.length > 20, `${name} ${action}: reason`);
      // "gateway-gated" is a claim about the gate: the action has an entry of its own there.
      if (entry.basis === "gateway-gated") assert.ok(Object.hasOwn(plane.get(name)?.byAction || {}, action), `${name} ${action}: control-plane gate entry`);
    }
  }
  for (const name of Object.keys(GATEWAY_ACTION_TOOL_BASES)) assert.ok(registered.has(name), `${name} is registered as a tool with actions`);
});

// A tool the permission flow itself depends on must never wait for a permission card: the card for
// `permission_prompt` would be asked through `permission_prompt`. The same holds for what a turn
// uses to work at all, and for every gateway tool the operating manual tells the model to call.
test("the permission tool, the turn's own tools and every tool the manual names are pre-approved", async () => {
  const { byName: registered } = registeredGatewayTools();
  const unnamed = new Set(GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED);
  const mustNeverPrompt = [
    "permission_prompt", "report_progress", "request_approval", "ask_questions",
    "search_channel_memory", "read_channel_memory", "update_channel_memory",
    "run_in_background", "run_agent_in_background", "continue_agent_conversation",
  ];
  for (const name of mustNeverPrompt) {
    assert.ok(registered.has(name), `${name} is registered`);
    assert.ok(GATEWAY_TOOL_NAMES.includes(name) && !unnamed.has(name), `${name} must be pre-approved`);
  }
  // The reduced toolsets (a delivered agent message, the memory reviewer) run on the same settings
  // file: everything they register must be named too, or an unattended run stalls on a card.
  // (Their memory tools are in the list above.)
  const toolsDir = new URL("../src/mcp/tools/", import.meta.url);
  for (const module of ["workspace-read.js", "chat-replies.ts", "teams-native.js", "conversation-history.js"]) {
    for (const [, name] of readFileSync(new URL(module, toolsDir), "utf8").matchAll(/\.registerTool\(\s*"([^"]+)"/g)) {
      assert.ok(!unnamed.has(name), `${name} (${module}) is registered in a reduced toolset and must be pre-approved`);
    }
  }
  // The gateway-usage manual, every platform overlay included.
  const manual = new URL("../src/gateway/gateway-usage/", import.meta.url);
  const pages = readdirSync(manual, { recursive: true }).filter((file) => String(file).endsWith(".md"));
  assert.ok(pages.length > 20, "the manual was found");
  const mentioned = new Set();
  for (const page of pages) {
    const body = readFileSync(new URL(String(page), manual), "utf8");
    for (const [word] of body.matchAll(/[a-z][a-z0-9_]+/g)) if (registered.has(word)) mentioned.add(word);
  }
  assert.ok(mentioned.has("report_progress") && mentioned.has("update_channel_memory") && mentioned.size > 40, "the scan found the manual's tools");
  assert.deepEqual([...mentioned].filter((name) => unnamed.has(name)).sort(), [],
    "the manual tells the model to call a tool that would wait for a permission card");
  const settings = await buildSettings({ _slug: "claude-manual-tools", allowedMcps: [] });
  for (const name of mentioned) assert.ok(settings.permissions.allow.includes(`mcp__gateway__${name}`), `${name} named in the allow-list`);
});

test("progress report registration uses the shared contract and remains ack-only", () => {
  const source = readFileSync(new URL("../src/mcp/tools/background.js", import.meta.url), "utf8");
  const reportTool = source.match(/server\.registerTool\(\s*\n\s*"report_progress",[\s\S]*?\n\s*\);/)?.[0] || "";

  assert.match(source, /import \{ progressReportInputSchema \} from "\.\.\/\.\.\/engines\/progress-report\.js";/);
  assert.match(source, /if \(ctx\.progressReport\)/); // the ctx field, not a process-wide env side channel
  assert.match(reportTool, /before substantive work/);
  assert.match(reportTool, /inputSchema: progressReportInputSchema/);
  assert.match(reportTool, /async \(\) => text\("Foreground progress plan accepted\."\)/);
});

test("gateway MCP channel controls use the list the active engine reads", () => {
  const entry = readFileSync(new URL("../src/mcp/gateway-server.js", import.meta.url), "utf8");
  const source = readFileSync(new URL("../src/mcp/tools/channel-admin.js", import.meta.url), "utf8");

  assert.match(entry, /claims\.engine/);
  // One list of selected connections for every harness; a channel account's own list for a
  // license that signs in as the channel (gateway/connection-selection.ts).
  assert.match(source, /connectionListById\(activeEngine\)/);
  assert.match(source, /assertNewConnectionSelections\(/);
});

// Claude Code matches a REMOTE server against `allowedMcpServers` by URL as soon as the list has any
// serverUrl entry — a channel's picked global server adds one — and a serverName entry then no
// longer admits it: the CLI dropped composio-user / composio-agent as "blocked by enterprise policy"
// and the model never saw them (#int-sales, 2026-09-04). Every injected remote server therefore
// carries its URL beside its name, and clean mode still carries nothing.
test("the lockdown admits the injected remote servers by URL next to a picked global server", async () => {
  const picked = { name: "aioutreach", namespace: "mcp__aioutreach", match: { serverUrl: "https://mcp.example.test/aioutreach" } };
  const settings = await buildSettings({ _slug: "claude-remote-allow", cleanMode: false, allowedMcps: [picked], makeToolboxUrl: "https://hook.eu2.make.com/mcp/example" });
  const urls = settings.allowedMcpServers.filter((m) => m.serverUrl).map((m) => m.serverUrl);
  for (const url of [composioUrl(), "https://hook.eu2.make.com/mcp/example", picked.match.serverUrl]) {
    assert.ok(urls.includes(url), `missing serverUrl entry for ${url}`);
  }
  assert.ok(settings.allowedMcpServers.some((m) => m.serverName === composioRef().name));
  assert.ok(settings.allowedMcpServers.some((m) => m.serverName === composioUserRef().name));

  const cleanSettings = await buildSettings({ _slug: "claude-remote-allow-clean", cleanMode: true, allowedMcps: [picked] });
  assert.deepEqual(cleanSettings.allowedMcpServers, []);
});

test("SDK-mode Composio adds its tool-router host pattern; a malformed Make toolbox URL adds nothing", () => {
  const sdk = injectedRemoteAllowMatches({ composioSdk: true }).map((m) => m.serverUrl);
  assert.ok(sdk.includes("https://*.composio.dev/*"));
  assert.ok(sdk.includes(composioUrl()));
  const personal = injectedRemoteAllowMatches({}).map((m) => m.serverUrl);
  assert.equal(personal.includes("https://*.composio.dev/*"), false);
  assert.equal(injectedRemoteAllowMatches({ makeToolboxUrl: "not a url" }).some((m) => m.serverUrl === "not a url"), false);
});

// The "full" capability profile sets adminMode ONLY (never allowBash/autoMode), so an admin
// channel's meta normally has no shell grant of its own — and the admin-run variant inherited the
// read-mode `ask: ["Bash"]` rule from the shared file. Claude Code still evaluated that rule for a
// --dangerously-skip-permissions turn: a bare `pwd` came back denied, `kill -9 $PPID` was refused
// as "Contains simple_expansion", and the admin turn reported the shell "not actually granted" and
// fell back to Read-only (QA, 2026-09-07). The variant is handed ONLY to an admin author in an
// adminMode channel — the same turn that receives the bypass flag — so granting the shell there
// widens nothing that the flag did not already permit, and the file must stop contradicting it.
test("the admin-run variant grants the shell outright and carries no ask rule", async () => {
  const admin = await buildSettings({ _slug: "admin-shell", adminMode: true, allowedMcps: [] }, { allowBypass: true });
  for (const tool of ["Bash", "Monitor", "Write", "Edit", "MultiEdit"]) {
    assert.ok(admin.permissions.allow.includes(tool), `${tool} granted in the admin variant`);
  }
  assert.equal("ask" in admin.permissions, false, "no ask rule may contradict the bypass");
  assert.equal("disableBypassPermissionsMode" in admin.permissions, false);
  // Same shape as the bashy branch: the broad Write/Edit grant makes the narrow MEMORY.md pair
  // redundant, so it is not emitted twice.
  for (const scoped of ["Write(MEMORY.md)", "Edit(MEMORY.md)"]) {
    assert.equal(admin.permissions.allow.includes(scoped), false, `${scoped} is redundant beside the broad grant`);
  }
  // Everything else the lockdown carries survives the widening.
  assert.equal(admin.autoMemoryEnabled, false);
  assert.equal("sandbox" in admin, false);
  assert.ok(admin.permissions.deny.includes("mcp__claude-in-chrome"));
  assert.ok(admin.hooks && Object.keys(admin.hooks).length > 0);

  // The shared file grants the non-admin Worker fallback, with bypass still disabled.
  const shared = await buildSettings({ _slug: "admin-shell", adminMode: true, allowedMcps: [] });
  assert.equal(shared.permissions.ask, undefined);
  assert.equal(shared.permissions.allow.includes("Bash"), true);
  assert.equal(shared.permissions.disableBypassPermissionsMode, "disable");

  // A channel that is not in admin mode is untouched on both variants (nothing ever hands it the
  // bypass file, but the generator must not widen a read-mode channel either way).
  const readShared = await buildSettings({ _slug: "read-shell", allowedMcps: [] });
  assert.deepEqual(readShared.permissions.ask, ["Bash", "Monitor"]);
  assert.equal(readShared.permissions.allow.includes("Bash"), false);
});
