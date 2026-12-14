// The per-attempt credential note ends its egress part with the one rule a model skipped: a
// request to change how a secret is exposed or where it may be sent is carried out with
// change_credential, never answered "already readable" / "already approved" from the note.
// change_credential's own description says the same for both of its choices.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { channelCredentialsPreamble, CHANGE_RULE, NOTE_SCOPE } = await load("../src/gateway/channel-credentials.js");
const { SECRET_LINES } = await load("../src/mcp/tools/tokens.js");

const linesOf = (prompt: string) => prompt.split("\n");

test("a note that shows readable, hidden or withheld secrets ends its egress part with the change rule", () => {
  for (const facts of [
    { unprotected: ["DB_PASSWORD"] },
    { placeholders: { STRIPE_KEY: "cgph_x" }, hosts: { STRIPE_KEY: ["api.stripe.com"] }, approval: ["STRIPE_KEY"] },
    { placeholders: { GITHUB_TOKEN: "cgph_y" }, hosts: { GITHUB_TOKEN: ["api.github.com"] } },
  ]) {
    const prompt = channelCredentialsPreamble({ DB_PASSWORD: "v", STRIPE_KEY: "v", GITHUB_TOKEN: "v" }, facts);
    const lines = linesOf(prompt);
    const at = lines.indexOf(CHANGE_RULE);
    assert.ok(at > 0, JSON.stringify(facts));
    assert.match(lines[at + 1], /^This inventory replaces earlier turns'/, "the rule closes the egress part");
  }
  const withheld = channelCredentialsPreamble({ OTHER: "v" }, { withheld: ["LEGACY_KEY"] });
  assert.ok(linesOf(withheld).includes(CHANGE_RULE), "a withheld secret is still the tool's to change");
  assert.match(CHANGE_RULE, /carried out with change_credential \(type `secret`\) even when this note already shows it that way: never answer it from this note/);
});

test("the note's opening line says the list is environment variables and where the other credentials are listed", () => {
  const prompt = channelCredentialsPreamble({ PLAIN: "v" }, {});
  assert.match(prompt, /^Available channel environment variable names: \["PLAIN"\]\. These are environment variables only; API tokens, skill tokens, SSH keys and app connections are listed by list_credentials\.$/m);
  assert.equal(NOTE_SCOPE, "These are environment variables only; API tokens, skill tokens, SSH keys and app connections are listed by list_credentials.");
});

test("a note with no egress facts, and a lean conversation's, carry no change rule", () => {
  assert.ok(!channelCredentialsPreamble({ PLAIN: "v" }, {}).includes(CHANGE_RULE));
  assert.equal(channelCredentialsPreamble({ DB_PASSWORD: "v" }, { clean: true, unprotected: ["DB_PASSWORD"] }), "");
});

test("change_credential's description refuses an answer from the note for mode and allow_host alike", () => {
  assert.match(SECRET_LINES.change, /never answered from the credential note of this attempt/);
  assert.match(SECRET_LINES.change, /an `allow_host` request is carried out with this call, never answered "already approved" from that note/);
});
