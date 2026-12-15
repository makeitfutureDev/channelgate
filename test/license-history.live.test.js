// Real container proof of the per-license transcript mounts. No provider credentials or model
// calls: fixture transcript bytes stand in for the native files; orchestration is covered in
// runtime-integration-run.test.js. Opt in with CG_LIVE_CONTAINER=1.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const LIVE = process.env.CG_LIVE_CONTAINER === "1";

test("live: added Claude and Codex license transcripts follow the thread across role containers", {
  skip: !LIVE && "opt-in: CG_LIVE_CONTAINER=1", timeout: 180_000,
}, async (t) => {
  const { __setContainerRuntime, __resetContainerRuntime, stopContainerRuntime, containerBackend } = await import("../src/runtimes/container/index.js");
  const { resolveRuntime } = await import("../src/runtimes/resolve.js");
  const { setLicenseRecords } = await import("../src/engines/license-state.js");
  const settings = { cli: "auto", image: process.env.CG_LIVE_IMAGE || "channelgate/runtime:latest",
    idleMinutes: 10, maxRunning: 8, pidsLimit: 1024, hasClaudeOauthToken: true };
  setLicenseRecords([
    { id: "claude-lic-11111111", kind: "claude-login", label: "Fixture Claude", type: "subscription" },
    { id: "codex-lic-22222222", kind: "codex-login", label: "Fixture Codex", type: "subscription" },
  ]);
  const runtime = __setContainerRuntime({ log() {} });
  const slug = `cg-license-history-${randomUUID().slice(0, 8)}`;
  const meta = { platform: "slack", channelId: "C-LICENSE-HISTORY-FIXTURE" };
  const admin = resolveRuntime(slug, meta, { settings, isAdminAuthor: true });
  const member = resolveRuntime(slug, meta, { settings });
  let mayHaveContainer = false;
  try {
    const caps = await runtime.cli.probe(settings, { image: settings.image });
    if (!caps.ok) return t.skip(caps.reason);
    const image = await runtime.image.inspect(caps, settings);
    if (!image.present) return t.skip(image.reason);
    mayHaveContainer = true;
    await containerBackend.ensureUp(admin);
    await containerBackend.ensureUp(member);
    const exec = async (target, code) => {
      const result = await runtime.cli.runWith(caps, ["exec", target.container.name, "node", "-e", code]);
      assert.equal(result.code, 0, result.stderr);
      return result.stdout.trim();
    };
    for (const [engine, id, relative] of [
      ["Claude", "claude-lic-11111111", "projects/fixture/session.jsonl"],
      ["Codex", "codex-lic-22222222", "sessions/2026/12/15/rollout-session.jsonl"],
    ]) {
      const home = `/home/agent/.cg-licenses/${id}`;
      const file = `${home}/${relative}`;
      const bytes = JSON.stringify({ fixture: true, session: "same-thread", engine });
      await exec(admin, `const fs=require('node:fs');fs.mkdirSync(require('node:path').dirname(${JSON.stringify(file)}),{recursive:true});fs.writeFileSync(${JSON.stringify(file)},${JSON.stringify(bytes)});fs.writeFileSync(${JSON.stringify(`${home}/auth.json`)},'admin-only-fixture');`);
      assert.equal(await exec(member, `process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(file)},'utf8'))`), bytes);
      assert.equal(await exec(member, `process.stdout.write(String(require('node:fs').existsSync(${JSON.stringify(`${home}/auth.json`)})))`), "false", `${engine}: auth is scope-local`);
      await exec(member, `require('node:fs').appendFileSync(${JSON.stringify(file)},' member-turn')`);
      assert.equal(await exec(admin, `process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(file)},'utf8'))`), `${bytes} member-turn`);
      t.diagnostic(`${engine}: admin → member → admin sees the same transcript; private auth stays in its original HOME`);
    }
  } finally {
    try {
      if (mayHaveContainer) for (const target of [admin, member]) {
        await containerBackend.destroy(target, { volumes: true, reason: "disposable license history fixture cleanup" });
      }
    } finally {
      stopContainerRuntime(); __resetContainerRuntime(); setLicenseRecords([]);
    }
  }
});
