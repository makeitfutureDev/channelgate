// The per-attempt credential note gives each variable the label list_credentials gives it: hidden
// or readable, and whether that is PINNED (change_credential `mode`) or decided BY ITS KIND
// (QA CREDENTIAL-PIN-LABEL-01). Asked "which variables does this conversation have and how is each
// protected?", a model answered from the note without calling the tool, and the note said hidden or
// readable but never whether anyone had pinned it. One function chooses the words for both
// (src/gateway/egress/exposure-label.ts); the last test holds the two answers equal for one
// conversation.
import assert from "node:assert/strict";
import test from "node:test";
import { rmSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

const scratch = ensureTestEnv();
const load = (name: string) => import(name);
const { channelCredentialsPreamble, LISTING_RULE, CHANGE_RULE } = await load("../src/gateway/channel-credentials.js");
const { exposureLabel, EXPOSURE_LABELS } = await load("../src/gateway/egress/exposure-label.ts");
const { resolveEgressRunEnv } = await load("../src/gateway/egress/grants.js");
const { patchChannelEnv } = await load("../src/config/channel-env.js");
const store = await load("../src/config/store.js");
const { register } = await load("../src/mcp/tools/credentials.ts");
const { ctxFromClaims } = await load("../src/mcp/gateway-server.js");
const { saveSettings } = await load("../src/config/settings.js");

test.after(() => { if (scratch) rmSync(scratch, { recursive: true, force: true }); });

const LABEL_RE = /\[(pinned hidden|hidden by kind \(not pinned\)|pinned readable|readable by kind \(not pinned\))[\]:]/;
const ph = (letter: string) => `cgph_c${letter.repeat(32)}`;

test("the shared label: hidden by kind, readable by kind, pinned hidden, pinned readable; none for a known destination", () => {
  assert.equal(exposureLabel({ approval: true, protected: true, exposureChoice: "auto" }), "hidden by kind (not pinned)");
  assert.equal(exposureLabel({ approval: true, protected: true, exposureChoice: "hidden" }), "pinned hidden");
  assert.equal(exposureLabel({ protected: false, exposureChoice: "auto" }), "readable by kind (not pinned)");
  assert.equal(exposureLabel({ protected: false, exposureChoice: "readable" }), "pinned readable");
  // Hidden was chosen, but a password stays readable: the choice is not what is in force.
  assert.equal(exposureLabel({ protected: false, exposureChoice: "hidden" }), "readable by kind (not pinned)");
  assert.equal(exposureLabel({ protected: true, exposureChoice: "hidden" }), "", "a known destination is described by its servers");
  assert.deepEqual(Object.values(EXPOSURE_LABELS).sort(), ["hidden by kind (not pinned)", "pinned hidden", "pinned readable", "readable by kind (not pinned)"]);
});

const fourKinds = {
  env: { PAY_API_TOKEN: ph("a"), PINNED_API_TOKEN: ph("b"), APP_DB_PASSWORD: "raw-1", REPORT_API_TOKEN: "raw-2", GITHUB_TOKEN: ph("d") },
  facts: {
    placeholders: { PAY_API_TOKEN: ph("a"), PINNED_API_TOKEN: ph("b"), GITHUB_TOKEN: ph("d") },
    hosts: { PAY_API_TOKEN: [], PINNED_API_TOKEN: ["api.pay.example"], GITHUB_TOKEN: ["api.github.com"] },
    approval: ["PAY_API_TOKEN", "PINNED_API_TOKEN"],
    unprotected: ["APP_DB_PASSWORD", "REPORT_API_TOKEN"],
    exposureChoices: { PINNED_API_TOKEN: "hidden", REPORT_API_TOKEN: "readable" },
  },
};

test("the note labels a variable hidden by kind, readable by kind, pinned hidden and pinned readable", () => {
  const note = channelCredentialsPreamble(fourKinds.env, fourKinds.facts);
  assert.match(note, /^PAY_API_TOKEN \[hidden by kind \(not pinned\)\] is HIDDEN: /m);
  assert.match(note, /^PINNED_API_TOKEN \[pinned hidden\] is HIDDEN: /m);
  assert.match(note, /^Readable \([^\n]*\): APP_DB_PASSWORD \[readable by kind \(not pinned\)\], REPORT_API_TOKEN \[pinned readable\]\. /m);
  assert.match(note, /^GITHUB_TOKEN is proxy-protected: /m, "a known destination keeps its servers, no pin label");
  // The listing rule says to give these labels, and where the rest of the detail is.
  const lines = note.split("\n");
  assert.equal(lines[lines.indexOf(CHANGE_RULE) - 1], LISTING_RULE, "the listing rule sits just before the change rule");
  assert.match(LISTING_RULE, /how each is protected, give each name with its \[label\]/);
  assert.match(LISTING_RULE, /list_credentials \(type `secret`\) has the full detail: last 4 characters, who set it, approved servers/);
  // Never a value or a placeholder.
  for (const forbidden of ["raw-1", "raw-2", ph("a"), ph("b"), ph("d")]) assert.ok(!note.includes(forbidden), forbidden);
});

test("the note's labels are the labels list_credentials reports for the same conversation", async () => {
  saveSettings({ containerEgressSecretsStrict: false });
  const ADMIN = "U_PINLABEL_ADMIN";
  await store.setUser(ADMIN, { name: "Admin", isAdmin: true, approved: true });
  const channelId = "C_PINLABEL";
  const entry = await store.upsertChannelEntry(channelId, { name: "pin-label", type: "channel", isDM: false, platform: "slack" });
  let env = {};
  for (const set of [
    { name: "PAY_API_TOKEN", value: "pay-value-1234567890" },
    { name: "PINNED_API_TOKEN", value: "pinned-value-1234567890", exposure: "hidden" },
    { name: "APP_DB_PASSWORD", value: "db-password-1234567890" },
    { name: "REPORT_API_TOKEN", value: "report-value-1234567890", exposure: "readable" },
  ]) env = patchChannelEnv(env, { set });
  await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId, name: "pin-label", type: "channel", isDM: false }), env });
  const meta = await store.getChannelMeta(entry.slug);

  const target = {
    backend: "container", runtime: { capabilities: { isolated: true } }, slug: entry.slug, meta: { channelId },
    settings: { egressMode: "proxy", egressSecretsStrict: false },
    container: { egress: { mode: "proxy", active: true, network: "none", rawNetwork: false, socketDir: "/x", caBundle: "/y", caSpki: "z" } },
  };
  const run = await resolveEgressRunEnv({ meta, channelId, authorId: ADMIN, target });
  const note: string = channelCredentialsPreamble(run.env, {
    scopes: run.scopes, placeholders: run.placeholders, hosts: run.hosts, unprotected: run.unprotected,
    withheld: run.withheld, approval: run.approval, exposureChoices: run.exposureChoices,
  });

  const tools = new Map();
  register({ registerTool: (name: string, def: unknown, handler: Function) => tools.set(name, { def, handler }) },
    ctxFromClaims({ channelId, slug: entry.slug, authorId: ADMIN, threadKey: "1700000000.000900", principalTrusted: true, engine: "claude" }));
  const listing: string = (await tools.get("list_credentials").handler({ type: "secret", scope: "conversation" })).content[0].text;

  const fromNote = (name: string) => note.match(new RegExp(`${name} ${LABEL_RE.source}`))?.[1];
  const fromTool = (name: string) => listing.split("\n").find((line) => line.includes(`\`${name}\``))?.match(LABEL_RE)?.[1];
  const expected: Record<string, string> = {
    PAY_API_TOKEN: "hidden by kind (not pinned)",
    PINNED_API_TOKEN: "pinned hidden",
    APP_DB_PASSWORD: "readable by kind (not pinned)",
    REPORT_API_TOKEN: "pinned readable",
  };
  for (const [name, label] of Object.entries(expected)) {
    assert.equal(fromTool(name), label, `list_credentials labels ${name}`);
    assert.equal(fromNote(name), fromTool(name), `the note labels ${name} as list_credentials does`);
  }
  for (const value of ["pay-value", "pinned-value", "db-password-1234567890", "report-value"]) assert.ok(!note.includes(value));
});
