// The private Activity sign-in link a `/home` or `/dashboard` answer carries on Microsoft Teams
// and Google Chat (createAccountActivityUrl): minted only for an approved account of the chat
// system it was asked from, while an Activity router serves it and that chat system is connected.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { createActivityRouter, createAccountActivityUrl } = await import("../src/web/activity.js");
const { setUser } = await import("../src/config/store.js");

test("no Activity router or no connected chat system → no link; otherwise a one-account grant URL on the public origin", async () => {
  await setUser("29:owner", { approved: true, isAdmin: false, name: "Owner", platform: "msteams" });
  const link = (userId = "29:owner", baseUrl = "https://gw.example.com", platform = "msteams") => createAccountActivityUrl({ platform, userId, baseUrl });
  assert.equal(await link(), "");
  let connection = null;
  createActivityRouter({ getBaseUrl: () => "https://gw.example.com", connectionFor: () => connection, incoming: { start() {}, stop() {} } });
  assert.equal(await link(), "", "chat system disconnected");
  connection = { client: {} };
  const url = await link();
  assert.match(url, /^https:\/\/gw\.example\.com\/activity\/open#[A-Za-z0-9_-]{43}$/);
  assert.notEqual(await link(), url, "every link is a fresh grant");
  assert.equal(await link("29:owner", "http://gw.example.com"), "", "never over plain HTTP to a public host");
  assert.equal(await link(""), "");
  assert.equal(await link("29:stranger"), "", "an account the gateway does not know");
  assert.equal(await link("29:owner", "https://gw.example.com", "googlechat"), "", "an account of another chat system");
});
