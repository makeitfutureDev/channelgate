import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

test("live: project, member and admin audiences keep native transcripts and per-run files in their own containers", {
  skip: process.env.CG_LIVE_CONTAINER !== "1" && "opt-in: CG_LIVE_CONTAINER=1", timeout: 180_000,
}, async (t) => {
  const { __setContainerRuntime, __resetContainerRuntime, stopContainerRuntime, containerBackend } = await import("../src/runtimes/container/index.js");
  const { resolveRuntime } = await import("../src/runtimes/resolve.js");
  const { gatewayRoot, engineStateDir } = await import("../src/config/paths.js");
  // Exercise the real broad HOME bind and its engine-state mask using only this test’s scratch tree.
  t.mock.method(os, "homedir", () => gatewayRoot());
  mkdirSync(engineStateDir(), { recursive: true });
  const settings = { cli: "auto", image: process.env.CG_LIVE_IMAGE || "channelgate/runtime:latest",
    maxRunning: 8, pidsLimit: 1024, fullAccessHome: true };
  const runtime = __setContainerRuntime({ log() {} });
  const slug = `test-audience-${randomUUID()}`;
  const meta = { adminMode: true, channelId: "C-FIXTURE", platform: "slack" };
  const project = resolveRuntime(slug, meta, { settings, audience: { kind: "project" } });
  const owner = resolveRuntime(slug, meta, { settings, isAdminAuthor: true, audience: { kind: "private", ownerId: "one" } });
  const peer = resolveRuntime(slug, meta, { settings, isAdminAuthor: true, audience: { kind: "private", ownerId: "two" } });
  const memberA = resolveRuntime(slug, meta, { settings, audience: { kind: "private", ownerId: "memberA" } });
  const memberB = resolveRuntime(slug, meta, { settings, audience: { kind: "private", ownerId: "memberB" } });
  const fixtures = [];
  try {
    const caps = await runtime.cli.probe(settings, { image: settings.image });
    if (!caps.ok) return t.skip(caps.reason);
    if (!(await runtime.image.inspect(caps, settings)).present) return t.skip("runtime image unavailable");
    assert.equal(peer.container.mounts.find(m => m.kind === "operator-home")?.source, gatewayRoot());
    for (const target of [project, owner, peer, memberA, memberB]) {
      fixtures.push(target);
      await containerBackend.ensureUp(target);
    }
    const transcriptFiles = ["/home/agent/.claude/projects/fixture/session.jsonl", "/home/agent/.codex/sessions/fixture/rollout.jsonl",
      "/home/agent/.cg-licenses/claude-lic-11111111/projects/fixture/session.jsonl",
      "/home/agent/.cg-licenses/codex-lic-22222222/sessions/fixture/rollout.jsonl", "/tmp/fixture-output"];
    const check = async (target, action, files) => {
      const result = await runtime.cli.runWith(caps, ["exec", target.container.name, "node", "-e", action, ...files]);
      assert.equal(result.code, 0, result.stderr);
    };
    for (const writer of [owner, memberA]) {
      const files = [...transcriptFiles, writer.artifactDir + "/fixture-output"];
      await check(writer, "const fs=require('node:fs'); for(const file of process.argv.slice(1)){fs.mkdirSync(require('node:path').dirname(file),{recursive:true});fs.writeFileSync(file,'owner fixture')}", files);
      for (const target of [project, peer, memberB]) await check(target, "for(const file of process.argv.slice(1))require('node:assert/strict').equal(require('node:fs').existsSync(file),false)", files);
      await check(writer, "for(const file of process.argv.slice(1))require('node:assert/strict').equal(require('node:fs').readFileSync(file,'utf8'),'owner fixture')", files);
    }
  } finally {
    try {
      await Promise.all(fixtures.map(target => containerBackend.destroy(target, { volumes: true, reason: "disposable audience test" })));
    } finally { stopContainerRuntime(); __resetContainerRuntime(); }
  }
});
