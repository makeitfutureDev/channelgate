// One shape for who set a write-only entry (src/config/setter-identity.ts). Regression (fire 70):
// the Slack Variables form stored `<@U…>`, the chat tools stored `U…`, and list_secrets wrapped
// whatever it found — "<@<@U…>>".
import assert from "node:assert/strict";
import test from "node:test";
import { setterId, setterMention } from "../src/config/setter-identity.ts";

test("setterId unwraps a legacy mention and leaves a bare id or label alone", () => {
  assert.equal(setterId("<@U0123ABCD>"), "U0123ABCD");
  assert.equal(setterId("<@U0123ABCD|someone>"), "U0123ABCD");
  assert.equal(setterId(" U0123ABCD "), "U0123ABCD");
  assert.equal(setterId("admin UI"), "admin UI");
  assert.equal(setterId(""), "");
  assert.equal(setterId(undefined), "");
  assert.equal(setterId(null), "");
});

test("setterMention renders exactly one mention for a Slack user id, legacy or bare", () => {
  assert.equal(setterMention("<@U0123ABCD>"), "<@U0123ABCD>");
  assert.equal(setterMention("U0123ABCD"), "<@U0123ABCD>");
  assert.equal(setterMention("W0123ABCD"), "<@W0123ABCD>");
  assert.equal(setterMention(""), "");
});

test("setterMention keeps a label or a non-Slack id plain and never emits a control sequence", () => {
  assert.equal(setterMention("admin UI"), "admin UI");
  assert.equal(setterMention("29:1a2b-teams-id"), "29:1a2b-teams-id");
  assert.equal(setterMention("users/1234567890"), "users/1234567890");
  assert.equal(setterMention("<!channel>"), "!channel");
});
