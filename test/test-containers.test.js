// scripts/test-containers.mjs: the runner's and the pretest sweeper's view of runtime containers
// the suite started. A leaked one holds a host-wide kernel key quota slot until removed.
import test from "node:test";
import assert from "node:assert/strict";

const { scratchRootOf, selectTestContainers } = await import("../scripts/test-containers.mjs");

const tmp = "/tmp";
const record = (name, sources, volumes = [], Created = "2026-12-07T14:33:40.236825846+02:00") => ({
  Id: `id-${name}`, Name: name, Created,
  Mounts: [...sources.map((Source) => ({ Type: "bind", Source })), ...volumes.map((Name) => ({ Type: "volume", Name, Source: `/var/lib/vol/${Name}` }))],
});

test("a mount source maps to the suite scratch root directly under the temp dir", () => {
  assert.equal(scratchRootOf("/tmp/cg-test-ab12-XyZ/run", { tmp }), "/tmp/cg-test-ab12-XyZ");
  assert.equal(scratchRootOf("/tmp/cg-ws-1/slack/dm", { tmp }), "/tmp/cg-ws-1");
  assert.equal(scratchRootOf("/tmp/other/run", { tmp }), "");
  assert.equal(scratchRootOf("/home/op/.channelgate/run", { tmp }), "");
  assert.equal(scratchRootOf("/tmp", { tmp }), "");
});

test("production containers are never selected; a run window selects only what it started", () => {
  const records = [
    record("cg-prod-slack-general", ["/home/op/.channelgate/run", "/home/op/ChannelGate/slack/general"], ["cg-prod-slack-general-home"]),
    record("cg-new-slack-dm", ["/tmp/cg-test-aaaa/run"], ["cg-new-slack-dm-home", "cg-new-slack-dm-tmp"]),
    record("cg-old-slack-dm", ["/tmp/cg-test-bbbb/run"], [], "2026-12-05T13:36:33.308570506Z"),
  ];
  assert.deepEqual(selectTestContainers(records, { tmp }).map((c) => c.name), ["cg-new-slack-dm", "cg-old-slack-dm"]);
  const mine = selectTestContainers(records, { tmp, createdAfter: Date.parse("2026-12-07T12:00:00Z") });
  assert.deepEqual(mine.map((c) => c.name), ["cg-new-slack-dm"]);
  assert.deepEqual(mine[0].volumes, ["cg-new-slack-dm-home", "cg-new-slack-dm-tmp"]);
  assert.deepEqual(selectTestContainers([record("x", ["/tmp/cg-test-c/run"], [], "not a date")], { tmp, createdAfter: 1 }), []);
});

test("the orphan sweep leaves a container alone while any of its scratch roots still exists", () => {
  const records = [
    record("gone", ["/tmp/cg-test-1/run", "/tmp/cg-ws-1/x"]),
    record("half", ["/tmp/cg-test-2/run", "/tmp/cg-ws-2/x"]),
  ];
  const exists = (dir) => dir === "/tmp/cg-ws-2";
  assert.deepEqual(selectTestContainers(records, { tmp, orphansOnly: true, exists }).map((c) => c.name), ["gone"]);
});

test("malformed inspect output selects nothing", () => {
  assert.deepEqual(selectTestContainers(null, { tmp }), []);
  assert.deepEqual(selectTestContainers([{}, { Mounts: "x" }], { tmp }), []);
});
