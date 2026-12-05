#!/usr/bin/env node
// Dedicated coverage floors for the four security-sensitive areas. Each area runs independently,
// so excellent coverage in ordinary UI code cannot hide a regression in an authorization boundary.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const help = spawnSync(process.execPath, ["--help"], { encoding: "utf8" }).stdout || "";
const branchFlag = help.includes("--test-coverage-branches") ? "--test-coverage-branches" : "--test-coverage-branch";
const areas = [
  {
    name: "incoming-iphone-calls", floor: [90, 80, 70],
    include: ["src/gateway/voice/apns.ts", "src/gateway/voice/incoming.ts", "src/gateway/voice/incoming-store.ts", "src/mcp/tools/incoming-calls.ts"],
    tests: ["test/incoming-calls.test.ts", "test/incoming-calls-routes.test.ts", "test/incoming-calls-tools.test.ts"],
  },
  {
    name: "agent-directory", floor: [98, 83, 95],
    include: ["src/gateway/agent-directory.js", "src/gateway/agent-directory-refresh.js", "src/slack/agent-directory.js", "src/platforms/googlechat/agent-directory.js", "src/mcp/tools/agent-directory.js"],
    tests: ["test/agent-directory.test.js", "test/agent-directory-refresh.test.js", "test/agent-directory-tools.test.js", "test/agent-directory-slack-boot.test.js", "test/googlechat-agent-mail.test.js"],
  },
  {
    // Channel-to-channel agent mail: a cross-channel write on a person's access. The gate, the
    // principal and the tool are one boundary, on Slack and on Google Chat.
    // Function coverage counts the abort/cleanup arrow callbacks that only fire on a live Slack
    // stream; lines and branches are the meaningful floors here.
    name: "agent-mail", floor: [95, 70, 55],
    include: ["src/gateway/agent-mail.js", "src/gateway/agent-mail-store.ts", "src/mcp/tools/agent-mail.js", "src/config/api-principal.js"],
    tests: ["test/agent-mail.test.js", "test/agent-mail-tools.test.js", "test/googlechat-agent-mail.test.js"],
  },
  {
    name: "plugin-packages", floor: [95, 85, 90],
    include: ["src/gateway/plugin-runtime.js", "src/gateway/skills/plugin-package.js"],
    tests: ["test/plugin-runtime.test.js", "test/plugin-grant-integration.test.js", "test/skills-plugin-import.test.js"],
  },
  { name: "authorization", floor: [95, 95, 95], include: ["src/gateway/modes.js"], tests: ["test/authorization.test.js", "test/modes.test.js", "test/one-kind-of-user.test.ts"] },
  // Who becomes a ChannelGate user, and who is let into a restricted conversation: the two access
  // cards (their request rules and their executors' authority re-checks), the one entry both
  // intake paths call, and the one approval write the Users page shares with the card.
  // Function coverage counts the `.catch(() => {})` guards on audit rows; lines and branches are
  // the meaningful floors. Set just under measured reality when added (99/86/76 on 2026-12-05).
  {
    name: "access-requests", floor: [95, 82, 72],
    include: ["src/gateway/user-approval-requests.ts", "src/gateway/access-requests.ts", "src/gateway/channel-access-approvals.js", "src/config/user-approval.ts", "src/config/named-members.ts"],
    tests: ["test/one-kind-of-user.test.ts", "test/named-members-upkeep.test.ts", "test/access-card-top-level.test.ts", "test/conversation-presence.test.ts"],
  },
  {
    name: "access-grants",
    floor: [95, 75, 70],
    include: [
      "src/gateway/access-grants.js",
      "src/gateway/mcp-capability.js",
      "src/gateway/run-engine-mcp.js",
      "src/gateway/run-grant-artifacts.js",
    ],
    tests: [
      "test/access-grants.test.js",
      "test/mcp-capability.test.js",
      "test/run-engine-mcp.test.js",
      "test/run-grant-isolation.test.js",
      "test/plugin-grant-integration.test.js",
      "test/plugin-runtime.test.js",
    ],
  },
  { name: "modes", floor: [90, 90, 80], include: ["src/gateway/modes.js", "src/engines/child-env.js"], tests: ["test/modes.test.js", "test/folders-settings.test.js", "test/child-env.test.js"] },
  // folders.js GENERATES the per-channel settings file (.claude/settings.json: permissions, MCP
  // allowlist, memory-off, the Stop hook).
  // Ratchet floors set just under measured reality (73/58/77 on 2026-09-03, after the host sandbox
  // block and its credential carve-outs left the generator — less code, and the remaining
  // uncovered lines are the skill-copy and instruction-file paths; 80/67/82 on 2026-08-26 before).
  //
  // The previous floors (50/85/35) came from a 2026-08-08 measurement of 55/93/40, taken when
  // 59% of this file's functions were never called by these tests at all. `23ce670` added tests
  // that DID call them: lines 55->80, functions 41->83. Branch % fell 93->66 in the same step,
  // because V8 barely counts branches inside a function it never entered — calling those
  // functions pulls all of their branches into the denominator at once. Coverage improved; the
  // branch RATIO dropped. Read this area's three numbers together: a branch % that falls while
  // lines and functions climb is new code being reached, not a regression. Raise as tests appear.
  //
  // 2026-09-05: the skills catalog reshaped enableSkills/listAvailableSkills (functions 77->64.5
  // with the old test list); test/folders-generator-paths.test.js reaches the containment,
  // instruction-update and host-folder-grant paths and brings the area back over its floor.
  //
  { name: "settings-generator", floor: [72, 57, 75], include: ["src/gateway/folders.js"], tests: ["test/folders-settings.test.js", "test/folders-generator-paths.test.js", "test/subagent-completion.test.js", "test/runtime-integration-folders.test.js"] },
  // channel-env.js belongs here because its name rules
  // are what stop a "secret" from being LD_PRELOAD or ANTHROPIC_BASE_URL, so a bug in it is a
  // confinement bug. Floor set just under measured reality when it was added (2026-08-26).
  //
  // browser-env.js is the third file in this area for the same reason: it decides WHICH channel's
  // browser daemon a run attaches to, and that daemon is spawned outside the folder sandbox with
  // live cookies and tabs — so a bug in it is one channel reading another channel's logged-in
  // session, not a preference.
  { name: "secrets", floor: [90, 80, 65], include: ["src/web/secrets.js", "src/engines/child-env.js", "src/config/channel-env.js", "src/gateway/browser-env.js"], tests: ["test/secret-reveal.test.js", "test/child-env.test.js", "test/channel-env.test.js", "test/browser-env.test.js"] },
  // File export is a security area because it is the only path that serves channel bytes to a
  // caller with NO gateway session. public-file-links.js owns the token/expiry/cap/revocation
  // rules, public-files.js is the unauthenticated route, and confined-file.js is the shared
  // lookup-then-open race guard all three exporters (Slack download, public link, Composio
  // staging) go through — a bug in it is a channel publishing the operator's home.
  // Floors set just under measured reality when the area was added (97/82/74 on 2026-09-23).
  {
    name: "file-export", floor: [95, 80, 70],
    include: [
      "src/gateway/public-file-links.js",
      "src/web/public-files.js",
      "src/gateway/confined-file.js",
      "src/gateway/composio-files.js",
    ],
    tests: [
      "test/public-file-links.test.js",
      "test/file-sharing-tools.test.js",
      "test/file-download.test.js",
      "test/composio-files.test.js",
    ],
  },
  { name: "web-boundary", floor: [80, 80, 75], include: ["src/web/security.js", "src/web/password-hash.js", "src/web/boot-posture.js", "src/web/ip-policy.js"], tests: ["test/web-security.test.js", "test/web-auth-posture.test.js", "test/ssrf.test.js", "test/host-guard.test.js"] },
  // The old include named src/gateway/update-runner.js, which no longer exists — this area had
  // been passing vacuously (exactly the failure the existence check below now refuses). Floors
  // re-based on measured reality for scripts/update-runner.mjs (58/74/57 on 2026-08-08); the
  // transactional heavy paths are live-update-exercised, not unit-covered. Raise as tests grow.
  { name: "updates", floor: [55, 70, 52], include: ["src/gateway/update-state.js", "scripts/update-runner.mjs"], tests: ["test/update-state.test.js", "test/update-runner.test.js", "test/update-smoke.test.js", "test/update-entrypoints.test.js", "test/update-marker.test.js", "test/update-script.test.js"] },
];

// A floor over a file that no longer exists passes VACUOUSLY (empty report = 100%), so a rename
// silently deletes the gate. Every include and test path is a literal — require each to exist.
const missing = areas.flatMap((area) => [...area.include, ...area.tests].filter((file) => !existsSync(path.join(root, file))));
if (missing.length) {
  console.error(`Security coverage: missing files (update scripts/security-coverage.mjs):\n  ${missing.join("\n  ")}`);
  process.exit(1);
}

for (const area of areas) {
  const [lines, branches, functions] = area.floor;
  const args = [
    "--experimental-test-coverage",
    `--test-coverage-lines=${lines}`,
    `${branchFlag}=${branches}`,
    `--test-coverage-functions=${functions}`,
    ...area.include.flatMap((file) => ["--test-coverage-include", file]),
    "--test",
    ...area.tests,
  ];
  console.log(`\nSecurity coverage: ${area.name} (lines ${lines}, branches ${branches}, functions ${functions})`);
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
