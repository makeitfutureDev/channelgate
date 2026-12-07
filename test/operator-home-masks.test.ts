// Antigravity's and Google Cloud's operator credential stores inside the operator-home mount
// (containerFullAccessHome): each is masked only when it exists inside the home, a file with a
// read-only /dev/null bind and a directory with an empty tmpfs; the CLI's conversations and
// gcloud's configurations stay visible; and the per-attempt note names what is masked.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
type AnyModule = Record<string, any>;
const { MASK_FILE_SOURCE, credentialMaskCandidates, operatorHomeCredentialMasks }: AnyModule = await import("../src/runtimes/container/operator-home-masks.ts");
const { OPERATOR_HOME_MASK_SUMMARY }: AnyModule = await import("../src/gateway/runtime-access.js");

function touch(file: string, body = "x") {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body, { mode: 0o600 });
}

// The new stores, relative to the home, with the mask each gets when present.
const STORES: Array<{ rel: string; dir: boolean; touch: string }> = [
  { rel: ".gemini/antigravity-cli/antigravity-oauth-token", dir: false, touch: ".gemini/antigravity-cli/antigravity-oauth-token" },
  { rel: ".config/antigravity", dir: true, touch: ".config/antigravity/plugin-secrets.json" },
  { rel: ".gemini/config/mcp_config.json", dir: false, touch: ".gemini/config/mcp_config.json" },
  { rel: ".config/gcloud/application_default_credentials.json", dir: false, touch: ".config/gcloud/application_default_credentials.json" },
  { rel: ".config/gcloud/legacy_credentials", dir: true, touch: ".config/gcloud/legacy_credentials/op@example.com/adc.json" },
  { rel: ".config/gcloud/credentials.db", dir: false, touch: ".config/gcloud/credentials.db" },
  { rel: ".config/gcloud/access_tokens.db", dir: false, touch: ".config/gcloud/access_tokens.db" },
];
// What must stay visible beside them: session histories and plain configuration.
const VISIBLE = [
  ".gemini/antigravity-cli/conversations/c1.db",
  ".gemini/antigravity-cli/conversation_summaries.db",
  ".gemini/antigravity-cli/brain/notes.md",
  ".gemini/config/config.json",
  ".gemini/config/hooks.json",
  ".config/gcloud/configurations/config_default",
  ".config/gcloud/active_config",
];

// Only this slice's stores: the scratch runtime root and the Claude login live outside the home.
const masksFor = (home: string, env: Record<string, string> = {}) =>
  operatorHomeCredentialMasks(home, { candidates: credentialMaskCandidates({ home, cwd: path.join(home, "Code", "gw"), env: { CODEX_HOME: path.join(home, ".codex"), ...env } }) });
const expected = (home: string, store: { rel: string; dir: boolean }) => store.dir
  ? { kind: "mask", type: "tmpfs", source: "", target: path.join(home, store.rel), mode: "rw" }
  : { kind: "mask", type: "bind-file", source: MASK_FILE_SOURCE, target: path.join(home, store.rel), mode: "ro" };
const shape = ({ kind, type, source, target, mode }: AnyModule) => ({ kind, type, source, target, mode });

test("no Antigravity or gcloud store in the home: nothing is masked and nothing is created", () => {
  const home = tempDir("cg-agy-home-");
  for (const file of VISIBLE) touch(path.join(home, file));
  assert.deepEqual(masksFor(home), []);
  for (const store of STORES) assert.equal(existsSync(path.join(home, store.rel)), false, `${store.rel} was not created`);
});

test("each store is masked only when present, with the mask its kind takes", () => {
  for (const store of STORES) {
    const home = tempDir("cg-agy-home-");
    for (const file of VISIBLE) touch(path.join(home, file));
    touch(path.join(home, store.touch));
    const masks = masksFor(home);
    assert.deepEqual(masks.map(shape), [expected(home, store)], store.rel);
    assert.ok(masks[0].reason, `${store.rel} says why`);
  }
});

test("every store at once: only credential files are hidden, histories and configuration stay visible", () => {
  const home = tempDir("cg-agy-home-");
  for (const file of VISIBLE) touch(path.join(home, file));
  for (const store of STORES) touch(path.join(home, store.touch));
  const masks = masksFor(home);
  assert.deepEqual(masks.map(shape), STORES.map((store) => expected(home, store)));
  const hidden = masks.map((mask: AnyModule) => mask.target);
  for (const file of VISIBLE) {
    const full = path.join(home, file);
    assert.ok(!hidden.some((target: string) => full === target || full.startsWith(`${target}${path.sep}`)), `${file} stays visible`);
  }
  assert.ok(!masks.some((mask: AnyModule) => mask.kind === "mask-passthrough"), "none of them is a login directory with entries bound back");
});

test("gcloud's stores follow CLOUDSDK_CONFIG, and one outside the home is not in the container to mask", () => {
  const home = tempDir("cg-agy-home-");
  const relocated = path.join(home, "cloud", "gcloud");
  touch(path.join(relocated, "application_default_credentials.json"));
  touch(path.join(home, ".config", "gcloud", "application_default_credentials.json"));
  assert.deepEqual(masksFor(home, { CLOUDSDK_CONFIG: relocated }).map(shape), [
    { kind: "mask", type: "bind-file", source: MASK_FILE_SOURCE, target: path.join(relocated, "application_default_credentials.json"), mode: "ro" },
  ]);
  const outside = tempDir("cg-agy-gcloud-");
  touch(path.join(outside, "application_default_credentials.json"));
  assert.deepEqual(masksFor(home, { CLOUDSDK_CONFIG: outside }), []);
  // A relative CLOUDSDK_CONFIG names no store: the default location is used.
  assert.deepEqual(masksFor(home, { CLOUDSDK_CONFIG: "gcloud" }).map(shape), [
    { kind: "mask", type: "bind-file", source: MASK_FILE_SOURCE, target: path.join(home, ".config", "gcloud", "application_default_credentials.json"), mode: "ro" },
  ]);
});

test("the per-attempt mask summary names the Antigravity and gcloud stores", () => {
  for (const name of ["Antigravity", "antigravity-oauth-token", "~/.config/antigravity/", "mcp_config.json", "Application Default Credentials", "legacy_credentials/", "credentials.db", "access_tokens.db"]) {
    assert.ok(OPERATOR_HOME_MASK_SUMMARY.includes(name), name);
  }
  // What it said before is still there.
  assert.match(OPERATOR_HOME_MASK_SUMMARY, /Claude `\.credentials\.json` and Codex `auth\.json` login files \(their session histories stay visible\)/);
  assert.match(OPERATOR_HOME_MASK_SUMMARY, /`gateway\.db` is not masked/);
});
