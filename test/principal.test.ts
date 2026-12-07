// A Principal carries identity only: its role facts are read from the store at every call.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { setUser, isAdminPrincipal } = await import("../src/config/store.js");
const { API_PRINCIPAL, agentPrincipal } = await import("../src/config/api-principal.js");
const { principalOf, isAdminAuthorNow } = await import("../src/gateway/principal.ts");

test("a principal holds identity and no rights", async () => {
  const person = principalOf("UPRINCIPAL1", "slack");
  assert.deepEqual(Object.keys(person).sort(), ["id", "kind", "platform", "roles"]);
  assert.deepEqual([person.id, person.platform, person.kind], ["UPRINCIPAL1", "slack", "person"]);
  assert.ok(Object.isFrozen(person));
  assert.throws(() => principalOf(""), /needs an id/);
  assert.throws(() => principalOf(undefined), /needs an id/);
});

test("roles are the store's CURRENT facts at every call", async () => {
  const person = principalOf("UPRINCIPAL2", "msteams");
  assert.deepEqual(await person.roles(), { admin: false, approved: false }); // unknown to the store
  await setUser("UPRINCIPAL2", { approved: true });
  assert.deepEqual(await person.roles(), { admin: false, approved: true });
  await setUser("UPRINCIPAL2", { isAdmin: true });
  assert.deepEqual(await person.roles(), { admin: true, approved: true });
  assert.equal(await isAdminAuthorNow("UPRINCIPAL2"), true);
  // A demotion is seen by the SAME object: nothing was cached on it.
  await setUser("UPRINCIPAL2", { isAdmin: false, approved: false });
  assert.deepEqual(await person.roles(), { admin: false, approved: false });
  assert.equal(await isAdminAuthorNow("UPRINCIPAL2"), false);
});

test("the run API principal ranks as an admin author with no person behind it; an agent has no rank", async () => {
  const api = principalOf(API_PRINCIPAL, "slack");
  assert.deepEqual([api.kind, api.platform], ["api", ""]);
  assert.deepEqual(await api.roles(), { admin: true, approved: false });
  const agent = principalOf(agentPrincipal("ops"));
  assert.deepEqual([agent.kind, agent.platform], ["agent", ""]);
  assert.deepEqual(await agent.roles(), { admin: false, approved: false });
});

test("the author helper is the store's author lookup, id for id", async () => {
  await setUser("UPRINCIPAL3", { isAdmin: true, approved: true });
  for (const id of ["UPRINCIPAL3", "UPRINCIPAL2", "UNKNOWN", API_PRINCIPAL, agentPrincipal("ops"), ""]) {
    assert.equal(await isAdminAuthorNow(id), await isAdminPrincipal(id), id);
  }
});
