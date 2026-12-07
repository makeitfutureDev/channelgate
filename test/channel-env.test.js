import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";
import { settingsPageSource, settingsReleased } from "./settings-release.js";

ensureTestEnv();
const {
  assertValidEnvName, assertValidEnvValue, channelEnvFingerprint, listChannelEnv,
  MAX_CHANNEL_ENV_VARS, normalizeChannelEnv, normalizeEnvName, patchChannelEnv, resolveChannelEnv, safeSpawnEnv,
} = await import("../src/config/channel-env.js");
const { createSecretRedactor, redactSecretValues } = await import("../src/util/redact.js");
const { buildClaudeEnv } = await import("../src/engines/claude.js");
const { buildCodexEnv } = await import("../src/engines/codex.js");
const { CONTAINER_HOME } = await import("../src/engines/runtime-target.js");
const { createFakeRuntime } = await import("./fixtures/fake-runtime-backend.js");
const { buildSecretFormView, buildSecretsView, describeSecret, readSecretForm } = await import("../src/slack/secret-explorer.js");

const metaWith = (vars) => ({ env: vars });
const localVar = (value, extra = {}) => ({ provider: "local", value, setBy: "<@U1>", setAt: 1_700_000_000_000, ...extra });

// ── Names ───────────────────────────────────────────────────────────────────
// Injecting an arbitrary NAME is code execution, not configuration. These are the cases that make
// the reserved list part of the security boundary rather than an ergonomic nicety.
test("env names must look like env names", () => {
  assert.equal(assertValidEnvName("SUPABASE_ACCESS_TOKEN"), "SUPABASE_ACCESS_TOKEN");
  assert.equal(assertValidEnvName("  VERCEL_TOKEN  "), "VERCEL_TOKEN");
  for (const bad of ["", "1STARTS_WITH_DIGIT", "HAS-DASH", "HAS SPACE", "HAS$SIGN"]) {
    assert.throws(() => assertValidEnvName(bad), /valid name|Give the variable a name/, `"${bad}" must be refused`);
  }
});

// Case is the ONE thing that is forgiven, because UPPER_SNAKE is the convention every surface
// already renders — typing it in lower case is a spelling, not a different variable.
test("a lowercase name is normalized to the canonical uppercase one", () => {
  assert.equal(assertValidEnvName("supabase_access_token"), "SUPABASE_ACCESS_TOKEN");
  assert.equal(assertValidEnvName("  MixedCase_Token  "), "MIXEDCASE_TOKEN");
  assert.equal(normalizeEnvName(" vercel_token "), "VERCEL_TOKEN");
  // Folding happens BEFORE the reserved check, so lower case cannot smuggle a reserved name past it.
  for (const reserved of ["path", "node_options", "anthropic_api_key", "Ld_Preload"]) {
    assert.throws(() => assertValidEnvName(reserved), /reserved/, `${reserved} must still be reserved`);
  }
  // Everything else stays a refusal, and the message quotes what was TYPED, not the folded form.
  assert.throws(() => assertValidEnvName("my-token"), /"my-token" is not a valid name/);
});

test("a lowercase spelling writes, lists and removes the same canonical variable", () => {
  const added = patchChannelEnv({}, { set: { name: "supabase_access_token", value: "sbp_0123456789abcdef" }, actor: "<@U1>" });
  assert.deepEqual(Object.keys(added), ["SUPABASE_ACCESS_TOKEN"]);
  assert.equal(listChannelEnv({ env: added })[0].name, "SUPABASE_ACCESS_TOKEN");
  // Setting it again in the other case is an UPDATE of the same entry, never a second one.
  const updated = patchChannelEnv(added, { set: { name: "SUPABASE_ACCESS_TOKEN", value: "sbp_fedcba9876543210" }, actor: "<@U1>" });
  assert.deepEqual(Object.keys(updated), ["SUPABASE_ACCESS_TOKEN"]);
  assert.deepEqual(Object.keys(patchChannelEnv(updated, { remove: "supabase_access_token" })), []);
});

// The admin card folds case as the admin types (ADM-010/SEC-02: the name is VISIBLY normalized),
// and sends the folded name — so the row that comes back is the one that was on screen.
test("the admin env form upper-cases the name it shows and sends", () => {
  // One editor now serves all three scopes (public/admin-secrets.js) — a channel's own secrets,
  // the organization's and a person's — so this property is asserted once, where it lives.
  const form = readFileSync(new URL("../public/admin-secrets.js", import.meta.url), "utf8");
  assert.match(form, /nameInput\.addEventListener\("input"/);
  assert.match(form, /nameInput\.value = upper/);
  assert.match(form, /nameInput\.addEventListener\("blur", \(\) => \{ nameInput\.value = nameInput\.value\.trim\(\)\.toUpperCase\(\); \}\)/);
  assert.match(form, /const name = nameInput\.value\.trim\(\)\.toUpperCase\(\);/);
  // And the value box is emptied the moment the value is stored, in that same one place.
  assert.match(form, /valueInput\.value = "";/);
});

// ADM-009: these fields save through their OWN request (a variable is stored the moment "Save
// variable" is pressed, and a write-only value must never round-trip through the card's Save), so
// typing in them — or storing one — must not raise the card's "Unsaved changes" bar over edits that
// do not exist.
test("the env card is exempt from the conversation card's unsaved-changes tracking", () => {
  const client = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  // The conversation editors are the legacy ones in app.js and index.html, or the admin page of the
  // checkout's dashboard release once the shell no longer carries their template
  // (ui/admin-pages/channels/: editor.ts holds the list, channel-editor.ts the card).
  const releaseEditors = !html.includes('<template id="channel-card">');
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const editors = releaseEditors
    ? ["editor.ts", "channel-editor.ts", "dm-editor.ts", "template-editor.ts"].map((file) => read(`../ui/admin-pages/channels/${file}`)).join("\n")
    : client;
  for (const source of releaseEditors ? [client, editors] : [client]) {
    const selfSaving = source.match(/const SELF_SAVING_CONTROLS = "([^"]+)";/)?.[1].split(/,\s*/);
    assert.ok(selfSaving?.includes(".channel-env-card"));
    assert.ok(selfSaving?.includes(".ch-vpn-controls"));
  }
  // Each of the three dirty-trackers (conversation card, DM/template card, Settings page) exempts it.
  assert.match(editors, /\[data-pane="instructions"\], \[data-pane="memory"\], \.detail-savebar, \.checks-filter, \.skill-assignment-filters, \$\{SELF_SAVING_CONTROLS\}/);
  if (releaseEditors) assert.match(editors, /trackEdits\(card, `\.detail-savebar, \.checks-filter, \$\{SELF_SAVING_CONTROLS\}`/);
  else assert.match(client, /\.detail-savebar, \.checks-filter, \$\{SELF_SAVING_CONTROLS\}`\)\) mark\(\)/);
  if (settingsReleased()) {
    // The Settings page of the dashboard release (ui/admin-pages/settings.ts) is told the same list.
    assert.match(settingsPageSource(), /const exempt = \[".checks-filter", host\.selfSaving \|\| ".admin-access-card"\]/);
    assert.match(client, /selfSaving: SELF_SAVING_CONTROLS/);
  } else {
    assert.match(client, /\.checks-filter, \$\{SELF_SAVING_CONTROLS\}`\)\) markSettingsDirty\(\)/);
  }
  if (releaseEditors) assert.match(editors, /h\("div", \{ class: "setcard channel-env-card" \}/);
  else assert.match(html, /<div class="setcard channel-env-card">/);
});

test("names that would rewrite what the child executes are reserved", () => {
  for (const reserved of [
    "PATH", "HOME", "TMPDIR",                    // the daemon sets these itself
    "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", // load code into every child
    "NODE_OPTIONS", "PYTHONSTARTUP", "BASH_ENV", "PERL5OPT",  // interpreter hooks
    "GIT_SSH_COMMAND", "GIT_EXTERNAL_DIFF", "PAGER",          // git will run these for you
    "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", // re-point the model itself
    "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CG_ANYTHING", "SLACK_BOT_TOKEN", "XDG_CONFIG_HOME",
  ]) {
    assert.throws(() => assertValidEnvName(reserved), /reserved/, `${reserved} must be reserved`);
  }
});

test("Antigravity's own variables are reserved with the reason; Gemini and Google names stay a channel's", () => {
  for (const reserved of ["AGY_X", "AGY_ADC_AUTH", "ANTIGRAVITY_X", "agy_x", "Antigravity_Server"]) {
    assert.throws(() => assertValidEnvName(reserved), /is reserved — the Antigravity CLI reads AGY_ and ANTIGRAVITY_ variables to choose its sign-in and configuration\. Pick a different name\./, `${reserved} must be reserved`);
  }
  assert.throws(() => patchChannelEnv({}, { set: { name: "AGY_X", value: "fixture-value-0001" } }), /reserved — the Antigravity CLI/);
  // A channel's own code may need these; the Antigravity runner strips them at its own spawn.
  for (const name of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT", "AGYX", "MY_AGY_TOKEN"]) assert.equal(assertValidEnvName(name), name);
  const kept = patchChannelEnv({}, { set: { name: "GEMINI_API_KEY", value: "fixture-gemini-value-0001" } });
  assert.deepEqual(Object.keys(kept), ["GEMINI_API_KEY"]);
  // Every other reserved name keeps the generic reason.
  assert.throws(() => assertValidEnvName("CODEX_HOME"), /is reserved — the gateway sets it, or it can change what the agent executes\./);
});

test("values must be a single pasted token", () => {
  assert.equal(assertValidEnvValue("sbp_0123456789abcdef"), "sbp_0123456789abcdef");
  assert.throws(() => assertValidEnvValue(""), /Give the variable a value/);
  assert.throws(() => assertValidEnvValue("KEY=value\nOTHER=value"), /line break/);
  assert.throws(() => assertValidEnvValue("x".repeat(20_000)), /too large/);
});

// ── The stored shape is tolerant on read, strict on write ───────────────────
test("a hand-edited store degrades instead of breaking a run", () => {
  const env = normalizeChannelEnv({
    GOOD: localVar("sbp_good_value_here"),
    lower: localVar("nope"),
    PATH: localVar("/tmp/evil"),               // reserved even if someone wrote it by hand
    WEIRD: "just-a-string",                     // not an entry object
  });
  assert.deepEqual(Object.keys(env), ["GOOD"]);
});

test("an unresolvable provider is kept and shown, not quietly dropped", () => {
  // Dropping it would hide a real variable from the listing AND let the run proceed without the
  // credential — the one outcome this design refuses. It stays visible; resolve is where it fails.
  const listed = listChannelEnv({ env: { VAULTED: { provider: "vault", ref: "kv/x" } } });
  assert.deepEqual(listed.map((v) => [v.name, v.provider, v.last4, v.resolvable]), [["VAULTED", "vault", "", false]]);
});

test("the maximum number of variables is enforced on add but not on replace", () => {
  let env = {};
  for (let i = 0; i < MAX_CHANNEL_ENV_VARS; i += 1) {
    env = patchChannelEnv(env, { set: { name: `VAR_${i}`, value: `value-number-${i}` }, actor: "<@U1>" });
  }
  assert.throws(() => patchChannelEnv(env, { set: { name: "ONE_TOO_MANY", value: "value-here-ok" } }), /maximum/);
  // Replacing an existing one is not an add.
  const replaced = patchChannelEnv(env, { set: { name: "VAR_0", value: "a-brand-new-value" } });
  assert.equal(Object.keys(replaced).length, MAX_CHANNEL_ENV_VARS);
});

test("removing a variable that isn't set says so instead of silently succeeding", () => {
  assert.throws(() => patchChannelEnv({}, { remove: "NOT_THERE" }), /is not set/);
});

test("a removal takes exactly one variable with it", () => {
  const env = patchChannelEnv(
    patchChannelEnv({}, { set: { name: "KEEP_ME", value: "keep-this-value" } }),
    { set: { name: "DROP_ME", value: "drop-this-value" } },
  );
  assert.deepEqual(Object.keys(patchChannelEnv(env, { remove: "DROP_ME" })), ["KEEP_ME"]);
});

test("a patch that asks for nothing is a mistake, not a no-op", () => {
  assert.throws(() => patchChannelEnv({}, {}), /Nothing to change/);
});

test("only providers this build actually has can be written or resolved", async () => {
  assert.throws(() => patchChannelEnv({}, { set: { name: "VAULTED", value: "v", provider: "vault" } }), /Unknown secret provider/);
  // And a row that names one anyway (hand-edited, or written by a later build) fails LOUDLY at
  // resolve time rather than resolving to "" — see the module header.
  await assert.rejects(
    () => resolveChannelEnv({ env: { VAULTED: { provider: "vault", ref: "kv/x" } } }),
    /VAULTED uses secret provider "vault", which this build cannot resolve/,
  );
});

test("a channel with nothing set resolves to nothing at all", async () => {
  assert.deepEqual(listChannelEnv({}), []);
  assert.deepEqual(await resolveChannelEnv({}), {});
  assert.deepEqual(await resolveChannelEnv({ env: null }), {});
});

test("configured operator VPN credentials are excluded from engine env while unrelated channel variables remain", async () => {
  const env = {
    VPN_USERNAME: localVar("vpn-user-secret"),
    VPN_PASSWORD: localVar("vpn-password-secret"),
    MYSQL_USERNAME: localVar("mysql-user-secret"),
    MYSQL_PASSWORD: localVar("mysql-password-secret"),
    CUSTOM_VPN_USER: localVar("custom-vpn-user-secret"),
    SUPABASE_ACCESS_TOKEN: localVar("ordinary-channel-secret"),
  };
  const defaults = {env,vpnService:{version:1,secrets:{}}};
  assert.deepEqual(await resolveChannelEnv(defaults),{
    CUSTOM_VPN_USER:"custom-vpn-user-secret",
    SUPABASE_ACCESS_TOKEN:"ordinary-channel-secret",
  });

  const custom = {env,vpnService:{version:1,secrets:{vpnUsername:"CUSTOM_VPN_USER"}}};
  assert.deepEqual(await resolveChannelEnv(custom),{
    VPN_USERNAME:"vpn-user-secret",
    SUPABASE_ACCESS_TOKEN:"ordinary-channel-secret",
  },"a custom ref replaces only that role's default name");

  const operatorProjection = await resolveChannelEnv({env});
  assert.equal(operatorProjection.CUSTOM_VPN_USER,"custom-vpn-user-secret","the host-side service can still resolve its selected projection");
  assert.equal(listChannelEnv(custom).length,Object.keys(env).length,"write-only inventory still lists configured service entries");
});

// ── Write-only ──────────────────────────────────────────────────────────────
test("the listing shape carries no value, and no tail for a short one", () => {
  const meta = metaWith({
    LONG: localVar("sbp_long_enough_to_mask"),
    SHORT: localVar("abc123"),
  });
  const listed = listChannelEnv(meta);
  const body = JSON.stringify(listed);
  assert.ok(!body.includes("sbp_long_enough_to_mask"), "a value must never ride a listing");
  assert.ok(!body.includes("abc123"), "not even a short one");
  assert.deepEqual(listed.map((v) => v.name), ["LONG", "SHORT"], "sorted by name");
  assert.equal(listed[0].last4, "mask");
  assert.equal(listed[1].last4, "", "four characters of a six-character secret is a third of it");
  assert.equal(listed[0].setBy, "U1", "a legacy `<@U1>` row lists as the bare id (setter-identity.ts)");
});

test("every write stores the setter as the bare id, and a legacy wrapped row reads back bare", () => {
  const wrapped = patchChannelEnv({}, { set: { name: "FROM_FORM", value: "fixture-form-value-1111" }, actor: "<@U_FORM>" });
  assert.equal(wrapped.FROM_FORM.setBy, "U_FORM", "a caller that still passes a mention is stored bare");
  const bare = patchChannelEnv(wrapped, { set: { name: "FROM_TOOL", value: "fixture-tool-value-2222" }, actor: "U_TOOL" });
  assert.equal(bare.FROM_TOOL.setBy, "U_TOOL");
  const label = patchChannelEnv(bare, { set: { name: "FROM_WEB", value: "fixture-web-value-3333" }, actor: "admin UI" });
  assert.equal(label.FROM_WEB.setBy, "admin UI", "a plain label is kept as is");
  const listed = listChannelEnv(metaWith({ OLD: localVar("fixture-old-value-4444", { setBy: "<@U_OLD>" }) }));
  assert.equal(listed[0].setBy, "U_OLD");
});

test("no Slack view ever renders a value", () => {
  const meta = metaWith({ SUPABASE_ACCESS_TOKEN: localVar("sbp_secret_value_9999") });
  const state = { channelId: "C1", slug: "ops", ownerId: "U1" };
  const list = JSON.stringify(buildSecretsView(listChannelEnv(meta), state, { channelName: "ops", mayEdit: true }));
  assert.ok(!list.includes("sbp_secret_value_9999"));
  assert.ok(list.includes("SUPABASE_ACCESS_TOKEN") && list.includes("9999"), "the name and its tail are the point");
  // The update form is never pre-filled: there is nothing to pre-fill it with, and a box that
  // looks like it holds the old value invites someone to read it out.
  const form = JSON.stringify(buildSecretFormView(state, { channelName: "ops", name: "SUPABASE_ACCESS_TOKEN", suggested: ["SUPABASE_ACCESS_TOKEN"] }));
  assert.ok(!form.includes("sbp_secret_value_9999"));
});

test("the Slack form reads back exactly what was typed", () => {
  const view = { state: { values: {
    secret_name: { cg_channel_secrets_name_value: { value: "  SUPABASE_ACCESS_TOKEN " } },
    secret_value: { cg_channel_secrets_value_value: { value: " sbp_typed_value " } },
  } } };
  assert.deepEqual(readSecretForm(view), { name: "SUPABASE_ACCESS_TOKEN", value: "sbp_typed_value" });
});

// ── Injection ───────────────────────────────────────────────────────────────
test("resolved variables reach the child environment, and cannot displace the gateway's own", async () => {
  const meta = metaWith({ SUPABASE_ACCESS_TOKEN: localVar("sbp_injected_value") });
  const resolved = safeSpawnEnv(await resolveChannelEnv(meta));
  assert.deepEqual(resolved, { SUPABASE_ACCESS_TOKEN: "sbp_injected_value" });

  const claude = buildClaudeEnv({ home: "/gateway/home", configDir: "/gateway/home/.claude", extraEnv: { ...resolved, HOME: "/tmp/hijack", PATH: "/tmp/evil" } }, { PATH: "/usr/bin" });
  assert.equal(claude.SUPABASE_ACCESS_TOKEN, "sbp_injected_value");
  assert.equal(claude.HOME, "/gateway/home", "the engine's own home always wins");
  assert.equal(claude.PATH, "/usr/bin", "and so does its PATH");

  // Codex only ever runs inside a channel container: its HOME is the image's, and a channel
  // variable cannot move it any more than it can move Claude's.
  const codex = buildCodexEnv({ extraEnv: { ...resolved, HOME: "/tmp/hijack" }, target: createFakeRuntime().target() }, { PATH: "/usr/bin" });
  assert.equal(codex.SUPABASE_ACCESS_TOKEN, "sbp_injected_value");
  assert.equal(codex.HOME, CONTAINER_HOME, "the container's own home always wins");

  // Antigravity's own names are re-filtered at the runner boundary too; a Gemini key rides in.
  const named = { AGY_ADC_AUTH: "true", ANTIGRAVITY_X: "v", GEMINI_API_KEY: "fixture-gemini" };
  const claudeAgy = buildClaudeEnv({ home: "/gateway/home", configDir: "/gateway/home/.claude", extraEnv: named }, { PATH: "/usr/bin" });
  const codexAgy = buildCodexEnv({ extraEnv: named, target: createFakeRuntime().target() }, { PATH: "/usr/bin" });
  for (const env of [claudeAgy, codexAgy]) {
    assert.equal(env.AGY_ADC_AUTH, undefined);
    assert.equal(env.ANTIGRAVITY_X, undefined);
    assert.equal(env.GEMINI_API_KEY, "fixture-gemini");
  }
});

test("safeSpawnEnv is the merge-site half of the name rule", () => {
  // Validation on write is the primary gate; this exists so a hand-edited store cannot bypass it.
  assert.deepEqual(safeSpawnEnv({ OK_ONE: "value", LD_PRELOAD: "/tmp/x.so", PATH: "/tmp", lower: "v", EMPTY: "" }), { OK_ONE: "value" });
  // A hand-edited store holding Antigravity's own names never reaches a spawn; a Gemini key does.
  assert.deepEqual(safeSpawnEnv({ AGY_X: "v", ANTIGRAVITY_X: "v", AGY_ADC_AUTH: "true", GEMINI_API_KEY: "fixture-gemini" }), { GEMINI_API_KEY: "fixture-gemini" });
});

test("the warm-pool fingerprint tracks the values, not just the names", async () => {
  const before = channelEnvFingerprint(await resolveChannelEnv(metaWith({ TOKEN_NAME: localVar("value-one-here") })));
  const same = channelEnvFingerprint(await resolveChannelEnv(metaWith({ TOKEN_NAME: localVar("value-one-here") })));
  const rotated = channelEnvFingerprint(await resolveChannelEnv(metaWith({ TOKEN_NAME: localVar("value-two-here") })));
  assert.equal(before, same, "an unchanged secret must not retire a healthy warm process");
  assert.notEqual(before, rotated, "a rotated one must, or the pool answers with the old credential");
  assert.equal(channelEnvFingerprint({}), "");
  assert.ok(!before.includes("value-one-here"), "the fingerprint is a digest, never the values");
});

// ── Redaction ───────────────────────────────────────────────────────────────
// Write-only in the UI is not write-only at runtime: the agent can read its own environment.
test("secret values are redacted out of what a turn says", () => {
  assert.equal(
    redactSecretValues("token is sbp_secret_value_9999 ok", ["sbp_secret_value_9999"]),
    "token is [REDACTED] ok",
  );
  // Longest first, so a short secret that is a substring of a long one can't carve it up.
  assert.equal(redactSecretValues("AAABBBCCC", ["AAABBBCCC", "BBB"]), "[REDACTED]");
});

test("a value split across two deltas is still caught", async () => {
  const secret = "sbp_split_across_chunks_1234";
  const redactor = createSecretRedactor([secret]);
  let out = "";
  for (const chunk of ["here it is: sbp_split_", "across_chunks_1234 and done"]) out += redactor.push(chunk);
  out += redactor.flush();
  assert.equal(out, "here it is: [REDACTED] and done");
});

test("the streaming redactor emits everything it was given, in order", () => {
  const redactor = createSecretRedactor(["never-appears-here"]);
  let out = "";
  for (const chunk of ["the ", "quick ", "brown ", "fox"]) out += redactor.push(chunk);
  out += redactor.flush();
  assert.equal(out, "the quick brown fox", "holdback must be released, or answers lose their tail");
});

test("with no secrets the redactor is a pass-through", () => {
  const redactor = createSecretRedactor([]);
  assert.equal(redactor.push("anything at all"), "anything at all");
  assert.equal(redactor.flush(), "");
});

test("a value too short to be distinctive is never redacted, in either form", () => {
  // Replacing "abc" everywhere would mangle the answer to protect nothing, and the two redactors
  // must agree — finalize() checks the streamed text is a prefix of the final content.
  assert.equal(redactSecretValues("abc appears in abcdef", ["abc"]), "abc appears in abcdef");
  const redactor = createSecretRedactor(["abc"]);
  assert.equal(redactor.push("abc stays") + redactor.flush(), "abc stays");
});

// ── API surfaces ────────────────────────────────────────────────────────────
// Every listing path in the channels router spreads the stored meta, which is exactly how a new
// secret-shaped field leaks by accident. This is the regression guard for that spread.
const { maskChannelMeta } = await import("../src/web/routes/channels.js");

test("a masked channel meta carries names and tails, never values", () => {
  const masked = maskChannelMeta({
    name: "ops",
    composioToken: "comp_secret_1111",
    env: { SUPABASE_ACCESS_TOKEN: localVar("sbp_never_serve_this_2222") },
  });
  const body = JSON.stringify(masked);
  assert.ok(!body.includes("sbp_never_serve_this_2222"), "the env value must not ride a listing");
  assert.ok(!body.includes("comp_secret_1111"), "nor the channel's Composio token");
  assert.equal(masked.env, undefined, "the raw bag is dropped, not just shadowed");
  assert.deepEqual(masked.envVars, [{
    name: "SUPABASE_ACCESS_TOKEN", provider: "local", last4: "2222", resolvable: true,
    // The egress rule is a fact about the NAME (the built-in Supabase rule), never a value.
    protected: true, hosts: ["api.supabase.com", "supabase.com"],
    exposure: "hidden", approval: false, exposureChoice: "auto", exposureReason: "known or declared destination",
    setBy: "U1", setAt: 1_700_000_000_000,
  }]);
});

test("the Slack Variables explorer names the setter as exactly one mention, legacy or bare", () => {
  const listed = listChannelEnv(metaWith({
    LEGACY: localVar("fixture-legacy-value-1111", { setBy: "<@U_LEGACY>" }),
    BARE: localVar("fixture-bare-value-2222", { setBy: "U_BARE" }),
    WEB: localVar("fixture-web-value-3333", { setBy: "admin UI" }),
  }));
  const line = (name) => describeSecret(listed.find((v) => v.name === name));
  assert.match(line("LEGACY"), /set by <@U_LEGACY> ·/);
  assert.match(line("BARE"), /set by <@U_BARE> ·/);
  assert.match(line("WEB"), /set by admin UI ·/);
  for (const name of ["LEGACY", "BARE", "WEB"]) assert.doesNotMatch(line(name), /<@<@|>>|fixture-/);
});
