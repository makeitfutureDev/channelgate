// The one card-action seal (src/gateway/card-action-seal.ts): an HMAC under one key in `_meta`,
// binding the action, the conversation the envelope names and the sealed fields; retired reply-menu
// seals (Teams and Google Chat, a key each) still verify for their own native conversation.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { sealCardAction, verifyCardAction, CARD_ACTION_KEY, LEGACY_MENU_KEYS } = await load("../src/gateway/card-action-seal.ts");
const { metaGet, metaSetDefault } = await load("../src/db/index.js");

const CONVERSATION = "teams:19:seal@thread.tacv2";
const FIELDS = ["k", "t", "u", "p"] as const;
const sealed = () => sealCardAction("menu.file", CONVERSATION, { k: "file", t: "1700000000001", u: "29:author", p: "docs/plan.md" });

test("a retired reply-menu key is only read, never created: without one no legacy button verifies", () => {
  for (const key of LEGACY_MENU_KEYS) assert.equal(metaGet(key), null);
  const forged = { k: "files", c: "19:seal@thread.tacv2", t: "", u: "", p: "", s: "A".repeat(43) };
  assert.equal(verifyCardAction("menu.files", CONVERSATION, forged, { nativeConversationId: "19:seal@thread.tacv2" }), null);
  for (const key of LEGACY_MENU_KEYS) assert.equal(metaGet(key), null, `${key} stays absent`);
});

test("round trip: the sealed fields come back, whatever order they were listed in, under one stored key", () => {
  const data = sealed();
  assert.equal(typeof metaGet(CARD_ACTION_KEY), "string");
  assert.equal(Buffer.from(metaGet(CARD_ACTION_KEY), "base64").length, 32);
  assert.match(data.s, /^[A-Za-z0-9_-]{43}$/);
  assert.equal("c" in data, false, "the conversation is bound by the seal, never carried in the button");
  assert.deepEqual(verifyCardAction("menu.file", CONVERSATION, data, { fields: FIELDS }), { fields: { k: "file", t: "1700000000001", u: "29:author", p: "docs/plan.md" }, legacy: false });
  assert.deepEqual(verifyCardAction("menu.file", CONVERSATION, data, { fields: ["p", "u", "t", "k"] })?.fields, verifyCardAction("menu.file", CONVERSATION, data, { fields: FIELDS })?.fields);
  const reordered = sealCardAction("menu.file", CONVERSATION, { p: "docs/plan.md", u: "29:author", t: "1700000000001", k: "file" });
  assert.equal(reordered.s, data.s, "the same fields give the same seal");
  // Keys the action does not seal are ignored and never returned.
  const verified = verifyCardAction("menu.file", CONVERSATION, { ...data, cgAction: "menu.file", actorId: "29:other", msteams: { type: "task/fetch" } }, { fields: FIELDS });
  assert.deepEqual(Object.keys(verified.fields).sort(), ["k", "p", "t", "u"]);
  assert.equal(metaGet(CARD_ACTION_KEY), metaGet(CARD_ACTION_KEY), "the key is stable");
});

test("tampering, another action, another conversation or a missing field verify nothing", () => {
  const data = sealed();
  const verify = (changed: Record<string, unknown>, action = "menu.file", conversation = CONVERSATION) => verifyCardAction(action, conversation, changed, { fields: FIELDS });
  assert.equal(verify({ ...data, u: "29:other" }), null, "another requester");
  assert.equal(verify({ ...data, p: "../secrets.env" }), null, "another file");
  const flip = (c: string) => (c === "A" ? "B" : "A");
  assert.equal(verify({ ...data, s: `${flip(data.s[0])}${data.s.slice(1)}` }), null, "a changed seal");
  assert.equal(verify({ ...data, s: `${data.s.slice(0, 20)}${flip(data.s[20])}${data.s.slice(21)}` }), null, "a seal changed in the middle");
  // The last character holds two spare bits: every other spelling of the same bytes is refused too.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  for (const last of alphabet) {
    if (last === data.s.at(-1)) continue;
    assert.equal(verify({ ...data, s: `${data.s.slice(0, -1)}${last}` }), null, `a seal ending in ${last} instead`);
  }
  assert.equal(verify({ ...data, s: data.s.slice(0, -1) }), null, "a short seal");
  assert.equal(verify({ ...data, s: 42 }), null, "a seal that is not text");
  assert.equal(verify({ ...data, s: undefined }), null, "no seal");
  const { p: _p, ...withoutPath } = data;
  assert.equal(verify(withoutPath), null, "a sealed field left out");
  assert.equal(verify({ ...data, p: ["docs/plan.md"] }), null, "a sealed field that is not text");
  assert.equal(verify(data, "menu.files"), null, "another action");
  assert.equal(verify(data, "menu.file", "teams:19:other@thread.tacv2"), null, "another conversation");
  assert.equal(verify(data, "menu.file", "19:seal@thread.tacv2"), null, "the same conversation under another name");
  assert.equal(verifyCardAction("menu.file", CONVERSATION, data, { fields: ["k", "t", "u"] }), null, "fewer fields than were sealed");
  assert.equal(verifyCardAction("menu.file", CONVERSATION, null, { fields: FIELDS }), null);
  assert.equal(verifyCardAction("Menu File", CONVERSATION, data, { fields: FIELDS }), null);
  assert.equal(verifyCardAction("menu.file", "", data, { fields: FIELDS }), null);
});

test("sealing refuses what it could not verify the same way: bad action names, field names and values", () => {
  assert.throws(() => sealCardAction("Menu.File", CONVERSATION, {}), TypeError);
  assert.throws(() => sealCardAction("menu.file", "", {}), TypeError);
  assert.throws(() => sealCardAction("menu.file", CONVERSATION, { s: "x" }), TypeError, "the seal's own key");
  assert.throws(() => sealCardAction("menu.file", CONVERSATION, { "bad key": "x" }), TypeError);
  assert.throws(() => sealCardAction("menu.file", CONVERSATION, { k: 1 }), TypeError);
  assert.throws(() => sealCardAction("menu.file", CONVERSATION, { k: "x".repeat(2001) }), TypeError);
  const empty = sealCardAction("queue.cancel", CONVERSATION);
  assert.deepEqual(verifyCardAction("queue.cancel", CONVERSATION, empty), { fields: {}, legacy: false }, "a seal over no fields binds the action and conversation");
  assert.equal(verifyCardAction("queue.steer", CONVERSATION, empty), null);
});

test("buttons sealed under the retired Teams and Google Chat menu keys keep working in their own conversation only", () => {
  // Buttons as the retired menus sealed them (captured from msteams/reply-menu.js and
  // googlechat/reply-menu.js before the one card key), under the keys those menus had stored.
  metaSetDefault("teams_reply_menu_key", Buffer.alloc(32, 7).toString("base64"));
  metaSetDefault("googlechat_reply_menu_key", Buffer.alloc(32, 9).toString("base64"));
  const teamsNative = "19:legacy-menu@thread.tacv2";
  const teams = { msteams: { type: "task/fetch" }, cgAction: "menu.file", k: "file", c: teamsNative, t: "1700000000001", u: "29:owner", p: "docs/plan.md", s: "E3aU5iiu4N_GKXzPhISgzYtXeeZIbz1eM0xYbFaNE50" };
  const teamsFiles = { msteams: { type: "task/fetch" }, cgAction: "menu.files", k: "files", c: teamsNative, t: "1700000000001", u: "29:owner", s: "qJWCwu_jL0QhPInBtwcZK8LXDOhBXl_P15aCbJ9hRkE" };
  assert.deepEqual(verifyCardAction("menu.file", `teams:${teamsNative}`, teams, { nativeConversationId: teamsNative }),
    { fields: { k: "file", c: teamsNative, t: "1700000000001", u: "29:owner", p: "docs/plan.md" }, legacy: true });
  assert.deepEqual(verifyCardAction("menu.files", `teams:${teamsNative}`, teamsFiles, { nativeConversationId: teamsNative })?.fields,
    { k: "files", c: teamsNative, t: "1700000000001", u: "29:owner", p: "" });

  const space = "spaces/LEGACY";
  const chat = { k: "files", c: space, t: `${space}/threads/t1`, u: "users/1", p: "src", s: "TsLJwUbRkityF8tVCtrKfQw9yYwWHFREUCRBbMLTqw0" };
  assert.deepEqual(verifyCardAction("menu.files", `gchat:${space}`, chat, { nativeConversationId: space }),
    { fields: { k: "files", c: space, t: `${space}/threads/t1`, u: "users/1", p: "src" }, legacy: true });

  // Each old button verifies only for the native conversation it names, and only as its own kind.
  assert.equal(verifyCardAction("menu.file", `teams:${teamsNative}`, teams, { nativeConversationId: "19:other@thread.tacv2" }), null);
  assert.equal(verifyCardAction("menu.file", `teams:${teamsNative}`, teams), null, "no native conversation, no legacy acceptance");
  assert.equal(verifyCardAction("menu.files", `teams:${teamsNative}`, teams, { nativeConversationId: teamsNative }), null, "another kind");
  assert.equal(verifyCardAction("queue.cancel", `teams:${teamsNative}`, teams, { nativeConversationId: teamsNative }), null, "not a menu action");
  assert.equal(verifyCardAction("menu.file", `teams:${teamsNative}`, { ...teams, u: "29:other" }, { nativeConversationId: teamsNative }), null, "another requester");
  assert.equal(verifyCardAction("menu.files", `gchat:${space}`, { ...chat, p: "/" }, { nativeConversationId: space }), null, "another folder");
  assert.equal(verifyCardAction("menu.files", `gchat:${space}`, chat, { nativeConversationId: "spaces/OTHER" }), null);
  // A new seal is never read as a legacy one, nor a legacy one as new.
  assert.equal(verifyCardAction("menu.file", `teams:${teamsNative}`, teams, { fields: ["k", "t", "u", "p"] }), null);
});

test("every seal comparison is constant-time", () => {
  const source = readFileSync(new URL("../src/gateway/card-action-seal.ts", import.meta.url), "utf8");
  assert.match(source, /timingSafeEqual\(given, expected\)/);
  assert.doesNotMatch(source, /\.s\s*===|===\s*[a-z.]*\.s\b|\.digest\("base64url"\)\s*===/);
});
