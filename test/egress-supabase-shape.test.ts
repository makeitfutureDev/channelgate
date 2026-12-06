// The Supabase-shaped placeholder (src/gateway/egress/hex-placeholder.ts + placeholders.js): the
// pinned Supabase CLI refuses any SUPABASE_ACCESS_TOKEN that is not `sbp_` + 40 hex digits before it
// sends a request, so a proxy-mode container must hold a placeholder in that shape — one the
// detector still reads as ONE token naming its core, the swap still replaces whole, and the grant
// row still stores only the core.
import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

// The JavaScript modules are untyped (checkJs is off): read them through a loose shape.
type Loose = Record<string, any>;
const hex = await import("../src/gateway/egress/hex-placeholder.ts");
const ph = (await import("../src/gateway/egress/placeholders.js")) as Loose;
const { swapHeaders, swapRequest, placeholdersInRequest } = (await import("../src/gateway/egress/rules.js")) as Loose;
const { scrubText } = (await import("../src/gateway/egress/scrub.js")) as Loose;
const { rulesFor, catalogRuleFor } = (await import("../src/gateway/egress/catalog-rules.js")) as Loose;
const grants = (await import("../src/gateway/egress/grants.js")) as Loose;
const { patchChannelEnv } = (await import("../src/config/channel-env.js")) as Loose;
const { upsertChannelEntry, patchChannelMeta, getChannelMeta, defaultChannelMeta } = (await import("../src/config/store.js")) as Loose;
const { getDb } = (await import("../src/db/index.js")) as Loose;

// The CLI's own check, copied verbatim from supabase/cli v2.122.1: apps/cli-go/internal/utils/
// access_token.go `AccessTokenPattern` and its TypeScript twin apps/cli/src/auth/access-token.ts
// `ACCESS_TOKEN_PATTERN`. v3.5.0 (the version containers/versions.json pins) carries the same
// pattern in its binary.
const SUPABASE_CLI_ACCESS_TOKEN_PATTERN = /^sbp_(oauth_|v0_)?[a-f0-9]{40}$/;

const REAL = "sbp_" + "0123456789abcdef".repeat(2) + "01234567"; // shaped like a real token, not one

function grantFor(core: string) {
  return { placeholder: core, value: REAL, secretName: "SUPABASE_ACCESS_TOKEN", scope: "channel", hosts: ["api.supabase.com", "supabase.com"], headers: ["authorization"], format: ["bearer"] };
}

test("the supabase shape satisfies the CLI's own token check and names exactly one core", () => {
  for (const scope of ["org", "channel", "personal", "relay"]) {
    const token = ph.shapePlaceholder({ scope, shape: "supabase" });
    assert.match(token, SUPABASE_CLI_ACCESS_TOKEN_PATTERN, `${scope}: the CLI accepts it`);
    assert.ok(token.startsWith(`sbp_${hex.HEX_MARKER}`));
    const core = ph.corePlaceholder(token);
    assert.match(core, /^cgph_[ocpr][a-z2-7]{32}$/);
    assert.equal(ph.placeholderScope(token), scope);
    assert.equal(ph.placeholderScope(core), scope, "the core keeps the scope letter");
    assert.equal(ph.wrapPlaceholder(core, { shape: "supabase" }), token, "core → token → core is a bijection");
    assert.equal(hex.coreFromHex(token.slice(4)), core);
    assert.ok(ph.coreFitsShape(core, "supabase"));
  }
  // Two mints differ (128 random bits each).
  assert.notEqual(ph.shapePlaceholder({ scope: "channel", shape: "supabase" }), ph.shapePlaceholder({ scope: "channel", shape: "supabase" }));
});

test("the codec is exact: a pinned random part round-trips, and only a core minted for the shape has a hex form", () => {
  const random = Buffer.from("00112233445566778899aabbccddeeff", "hex");
  const core = hex.mintHexCore("c", random);
  assert.equal(hex.hexFromCore(core), `${hex.HEX_MARKER}200112233445566778899aabbccddeeff`);
  assert.equal(hex.coreFromHex(hex.hexFromCore(core)!), core);
  // An ordinary core (random 160 bits) is not shapeable, and wrapping it refuses loudly.
  let ordinary = ph.mintPlaceholder({ scope: "channel" });
  while (hex.hexShapeable(ordinary)) ordinary = ph.mintPlaceholder({ scope: "channel" });
  assert.equal(ph.coreFitsShape(ordinary, "supabase"), false);
  assert.equal(ph.coreFitsShape(ordinary, ""), true, "no shape: any core fits");
  assert.equal(ph.coreFitsShape(ordinary, "anthropic-oauth"), true, "a prefix shape does not constrain the core");
  assert.throws(() => ph.wrapPlaceholder(ordinary, { shape: "supabase" }), /not minted for the supabase shape/);
  // A core whose scope letter disagrees with the scope digit is not shapeable either.
  assert.equal(hex.hexFromCore(`cgph_p${core.slice(6)}`), null);
  // Bodies that are not ours.
  assert.equal(hex.coreFromHex("0".repeat(40)), null, "no marker");
  assert.equal(hex.coreFromHex(`${hex.HEX_MARKER}5${"0".repeat(32)}`), null, "unknown scope digit");
  assert.equal(hex.coreFromHex(`${hex.HEX_MARKER}2${"A".repeat(32)}`), null, "uppercase is not the CLI's shape");
  assert.throws(() => hex.mintHexCore("x", random), /unknown placeholder scope letter/);
  assert.throws(() => hex.mintHexCore("c", random.subarray(0, 15)), /16 random bytes/);
});

test("the detector finds a shaped token as one placeholder and leaves real Supabase tokens alone", () => {
  const token = ph.shapePlaceholder({ scope: "channel", shape: "supabase" });
  const core = ph.corePlaceholder(token);
  const bare = ph.mintPlaceholder({ scope: "org" });
  assert.deepEqual(ph.findPlaceholders(`export SUPABASE_ACCESS_TOKEN=${token}; also ${bare}`), [core, bare]);
  assert.deepEqual(ph.findPlaceholders(`${token} and again "${token}"`), [core], "deduplicated by core");
  assert.ok(ph.mayContainPlaceholder(token));
  // A real token (no marker), and a marker run embedded in a longer word, are not placeholders.
  const realLooking = `sbp_${crypto.randomBytes(20).toString("hex").replace(/^c9f0c9f/, "0000000")}`;
  assert.deepEqual(ph.findPlaceholders(realLooking), []);
  assert.equal(ph.corePlaceholder(realLooking), null);
  assert.deepEqual(ph.findPlaceholders(`x${token}`), [], "glued to a preceding letter");
  assert.deepEqual(ph.findPlaceholders(`${token}0`), [], "41 hex digits is not the shape");
  assert.equal(ph.corePlaceholder(`sbp_oauth_${token.slice(4)}`), null, "only the plain sbp_ form is ours");
  assert.equal(ph.corePlaceholder(`${token} `), null, "exactly one token");
});

test("the proxy swaps the whole shaped token on the declared host only, and the scrubber puts it back", () => {
  const token = ph.shapePlaceholder({ scope: "channel", shape: "supabase" });
  const core = ph.corePlaceholder(token);
  const resolveGrant = (c: string) => (c === core ? grantFor(core) : null);
  const headers = { host: "api.supabase.com", authorization: `Bearer ${token}`, "user-agent": "SupabaseCLI/2.122.1" };
  assert.deepEqual(placeholdersInRequest({ headers, path: "/v1/projects" }), [core]);
  const out = swapRequest({ headers, path: "/v1/projects", hostname: "api.supabase.com", resolveGrant, canUse: () => ({ ok: true }) });
  assert.equal(out.headers.authorization, `Bearer ${REAL}`);
  assert.deepEqual(out.swapped.map((s: { secretName: string }) => s.secretName), ["SUPABASE_ACCESS_TOKEN"]);
  assert.deepEqual(out.refused, []);
  assert.equal(out.scrub.get(REAL), token, "the scrub map restores the token the container sent");
  assert.equal(scrubText(out.scrub, `{"echo":"${REAL}"}`), `{"echo":"${token}"}`);

  // Wrong host: untouched and refused by host. Wrong position (raw instead of bearer): refused by format.
  const elsewhere = swapHeaders({ headers: { host: "evil.example", authorization: `Bearer ${token}` }, hostname: "evil.example", resolveGrant, canUse: () => ({ ok: true }) });
  assert.equal(elsewhere.headers.authorization, `Bearer ${token}`);
  assert.deepEqual(elsewhere.refused.map((r: { reason: string }) => r.reason), ["host"]);
  const raw = swapHeaders({ headers: { host: "api.supabase.com", authorization: token }, hostname: "api.supabase.com", resolveGrant, canUse: () => ({ ok: true }) });
  assert.equal(raw.headers.authorization, token);
  assert.deepEqual(raw.refused.map((r: { reason: string }) => r.reason), ["format"]);
  // Embedded in other text: never swapped.
  const embedded = swapHeaders({ headers: { host: "api.supabase.com", authorization: `Bearer ${token},x` }, hostname: "api.supabase.com", resolveGrant, canUse: () => ({ ok: true }) });
  assert.equal(embedded.headers.authorization, `Bearer ${token},x`);
});

test("the catalog marks SUPABASE_ACCESS_TOKEN with the supabase shape, and only that name", () => {
  assert.equal(catalogRuleFor("SUPABASE_ACCESS_TOKEN")?.shape, "supabase");
  assert.equal(rulesFor("SUPABASE_ACCESS_TOKEN", null)?.shape, "supabase");
  assert.equal(rulesFor("SUPABASE_ACCESS_TOKEN", { hosts: ["api.supabase.com"] })?.shape, "supabase", "an entry's own hosts keep the CLI's shape");
  assert.equal(rulesFor("SUPABASE_ACCESS_TOKEN", { exposure: "readable" }), null);
  for (const name of ["GITHUB_TOKEN", "GH_TOKEN", "VERCEL_TOKEN", "MAKE_API_TOKEN", "COMPOSIO_API_KEY"]) {
    assert.equal(rulesFor(name, null)?.shape, undefined, `${name}: its CLI accepts the bare placeholder`);
  }
});

async function channel(channelId: string, env: Record<string, string>) {
  const entry = await upsertChannelEntry(channelId, { name: channelId, type: "channel", isDM: false, platform: "slack" });
  await patchChannelMeta(entry.slug, (existing: { env?: unknown } | null) => {
    let next = existing?.env || {};
    for (const [name, value] of Object.entries(env)) next = patchChannelEnv(next, { set: { name, value } });
    return { ...(existing || defaultChannelMeta({ channelId, name: channelId, type: "channel", isDM: false })), env: next };
  });
  return getChannelMeta(entry.slug);
}

function activeTarget(channelId: string) {
  return {
    backend: "container",
    runtime: { capabilities: { isolated: true } },
    slug: channelId.toLowerCase(),
    meta: { channelId },
    settings: { egressMode: "proxy", egressSecretsStrict: false },
    container: { egress: { mode: "proxy", active: true, network: "none", rawNetwork: false, socketDir: "/x", caBundle: "/y", caSpki: "z" } },
  };
}

test("a proxy-mode run hands the container the shaped token; the grant row holds the core and resolves to the real value", async () => {
  const CH = "C_SUPABASE_SHAPE";
  const meta = await channel(CH, { SUPABASE_ACCESS_TOKEN: REAL, VERCEL_TOKEN: "vercel-real-value-000001" });
  grants.__resetGrantCaches();
  const out = await grants.resolveEgressRunEnv({ meta, channelId: CH, target: activeTarget(CH) });
  const token = out.env.SUPABASE_ACCESS_TOKEN;
  assert.match(token, SUPABASE_CLI_ACCESS_TOKEN_PATTERN);
  assert.equal(out.placeholders.SUPABASE_ACCESS_TOKEN, token);
  assert.match(out.env.VERCEL_TOKEN, /^cgph_c[a-z2-7]{32}$/, "other CLIs keep the bare placeholder");
  assert.ok(out.realValues.includes(REAL), "the redactor still carries the real value");
  assert.ok(!Object.values(out.env).includes(REAL));
  const core = ph.corePlaceholder(token);
  const row = getDb().prepare("SELECT * FROM egress_grants WHERE placeholder = ?").get(core) as Record<string, unknown>;
  assert.equal(row.secret_name, "SUPABASE_ACCESS_TOKEN");
  assert.ok(!JSON.stringify(row).includes(REAL), "no value in the grants table");
  assert.equal(grants.lookupGrant(token)?.placeholder, core, "lookup by the shaped token finds the core's row");
  const grant = await grants.resolveEgressGrant(core);
  assert.equal(grant.value, REAL);
  assert.equal(grant.secretName, "SUPABASE_ACCESS_TOKEN");
  const again = await grants.resolveEgressRunEnv({ meta, channelId: CH, target: activeTarget(CH) });
  assert.equal(again.env.SUPABASE_ACCESS_TOKEN, token, "stable across runs");
});

test("a live grant minted before the shape existed is replaced once by a shapeable one", async () => {
  const CH = "C_SUPABASE_LEGACY";
  const meta = await channel(CH, { SUPABASE_ACCESS_TOKEN: REAL });
  // The row an older build minted: a bare core with no hex form.
  let legacy = ph.mintPlaceholder({ scope: "channel" });
  while (hex.hexShapeable(legacy)) legacy = ph.mintPlaceholder({ scope: "channel" });
  getDb().prepare("INSERT INTO egress_grants(placeholder, scope, channel_id, owner_id, secret_name, created_ms) VALUES(?, 'channel', ?, '', 'SUPABASE_ACCESS_TOKEN', ?)").run(legacy, CH, Date.now());
  assert.equal(grants.placeholderFor({ scope: "channel", channelId: CH, secretName: "SUPABASE_ACCESS_TOKEN" }), legacy, "an unshaped caller keeps the existing core");
  grants.__resetGrantCaches();
  const out = await grants.resolveEgressRunEnv({ meta, channelId: CH, target: activeTarget(CH) });
  const core = ph.corePlaceholder(out.env.SUPABASE_ACCESS_TOKEN);
  assert.notEqual(core, legacy);
  assert.ok(hex.hexShapeable(core));
  assert.equal(grants.lookupGrant(legacy), null, "the legacy core is revoked");
  const live = getDb().prepare("SELECT COUNT(*) AS n FROM egress_grants WHERE channel_id = ? AND secret_name = 'SUPABASE_ACCESS_TOKEN' AND revoked_ms = 0").get(CH) as { n: number };
  assert.equal(live.n, 1, "still exactly one live row per key");
  const again = await grants.resolveEgressRunEnv({ meta, channelId: CH, target: activeTarget(CH) });
  assert.equal(again.env.SUPABASE_ACCESS_TOKEN, out.env.SUPABASE_ACCESS_TOKEN, "replaced once, then stable");
});
