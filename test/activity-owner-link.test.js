// The private Activity sign-in link a `/home` answer carries on Teams and Google Chat
// (createOwnerActivityUrl): minted only while an Activity router serves a connected workspace.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { createActivityRouter, createOwnerActivityUrl } = await import("../src/web/activity.js");

test("no Activity router or no connected workspace → no link; otherwise a one-owner grant URL on the public origin", () => {
  assert.equal(createOwnerActivityUrl("29:owner", { baseUrl: "https://gw.example.com" }), "");
  let client = null;
  createActivityRouter({ getClient: () => client, getTeamId: () => "T_HOME", getBaseUrl: () => "https://gw.example.com", incoming: { start() {}, stop() {} } });
  assert.equal(createOwnerActivityUrl("29:owner", { baseUrl: "https://gw.example.com" }), "", "workspace disconnected");
  client = {};
  const url = createOwnerActivityUrl("29:owner", { baseUrl: "https://gw.example.com" });
  assert.match(url, /^https:\/\/gw\.example\.com\/activity\/open#[A-Za-z0-9_-]{43}$/);
  assert.notEqual(createOwnerActivityUrl("29:owner", { baseUrl: "https://gw.example.com" }), url, "every link is a fresh grant");
  assert.equal(createOwnerActivityUrl("29:owner", { baseUrl: "http://gw.example.com" }), "", "never over plain HTTP to a public host");
  assert.equal(createOwnerActivityUrl("", { baseUrl: "https://gw.example.com" }), "");
});
