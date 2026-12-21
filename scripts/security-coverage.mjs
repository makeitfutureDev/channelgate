#!/usr/bin/env node
// Dedicated coverage floors for the security-sensitive areas. Each area runs independently,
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
    // Personal external OAuth: encrypted rows, requester/session binding, live revocation,
    // read-only enforcement, and actual owner consent over Google's stateless MCP transport.
    name: "direct-oauth-connections", floor: [95, 70, 80],
    include: ["src/gateway/direct-providers.ts", "src/gateway/direct-oauth-crypto.ts", "src/gateway/direct-connections-store.ts", "src/gateway/direct-connections.ts",
      "src/gateway/direct-elicitation.ts", "src/mcp/direct-mcp-client.ts", "src/mcp/google-workspace-client.ts", "src/web/activity-direct-connections.ts"],
    tests: ["test/direct-connections.test.ts", "test/direct-mcp-client.test.ts", "test/google-workspace-client.test.ts", "test/activity-direct-connections.test.ts"],
  },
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
  {
    // Host-side git: the one door through which the daemon runs git in repositories a channel's
    // agent can write (code-channel worktrees and diffs, folder probes, the daemon's own checkout).
    // 98.9/93.7/95.8 on 2026-12-14; the uncovered lines are a missing git directory and a commondir
    // that is not a regular file.
    name: "host-git", floor: [95, 90, 95],
    include: ["src/gateway/safe-git.ts"],
    tests: ["test/safe-git.test.ts", "test/code-channels-host-git.test.ts", "test/folders-host-git.test.ts", "test/checkout-host-git.test.ts"],
  },
  { name: "authorization", floor: [95, 95, 95], include: ["src/gateway/modes.js"], tests: ["test/authorization.test.js", "test/modes.test.js", "test/one-kind-of-user.test.ts"] },
  // Departments: who stands in a department and who manages whom (departmentsOf,
  // departmentAuthority), the live answer later uses of a department authorize on, and the admin
  // routes that change it, and who may choose a department's skills (setDepartmentSkills) and what
  // they give whom (departmentSkillsOf). Measured 98.4/93.7/98.4, and 98.7/93.6/98.9 with the
  // skills; the uncovered lines and the one uncovered function are the unique-index backstop for
  // a write another process makes between the name check and the insert, and the skills write's
  // twin (a department deleted by another process between the read and the write), which no
  // test in one process can reach.
  {
    name: "departments", floor: [97, 90, 98],
    include: ["src/gateway/departments.ts", "src/gateway/departments-store.ts"],
    tests: ["test/departments.test.ts", "test/departments-store.test.ts", "test/departments-routes.test.ts", "test/department-skills.test.ts", "test/department-skills-boundaries.test.ts"],
  },
  // The Composio script relay: a container script acts as a Composio identity with the daemon's
  // organization key — the run's own, an admin's any user id, or (owner exception 2026-12-12) a
  // department member's, read only (composio-read-only.ts). Measured 97.7/84.4/92.2 on 2026-12-12;
  // the uncovered lines are the production SDK client, the membership table refusing a call outright and
  // the socket's oversized-line guard.
  {
    name: "composio-relay", floor: [96, 82, 90],
    include: ["src/mcp/composio-exec.js", "src/mcp/composio-read-only.ts"],
    tests: ["test/composio-exec.test.js", "test/composio-read-only.test.ts"],
  },
  // The daemon's transport in front of every run's Composio connection: the membership approval
  // card and the refusal of a connection removal asked of Composio's own connection tool, which
  // would skip the gateway's cleanup checks and audit. Measured 100/95.7/95.1 on 2026-12-12.
  {
    name: "composio-transport", floor: [99, 93, 93],
    include: ["src/mcp/composio-approval.js", "src/mcp/composio-connection-guard.ts"],
    // The connection note added to a search answer rides the same transport: its test drives that path.
    tests: ["test/composio-connection-guard.test.ts", "test/composio-approval.test.js", "test/composio-chat-toolkits.test.ts", "test/composio-connection-hint.test.ts"],
  },
  // Who becomes a ChannelGate user, and who is let into a restricted conversation: the two access
  // cards (their request rules and their executors' authority re-checks), the one entry both
  // intake paths call, and the one approval write the Users page shares with the card.
  // Function coverage counts the `.catch(() => {})` guards on audit rows; lines and branches are
  // the meaningful floors. Set just under measured reality when added (99/86/76 on 2026-12-05).
  {
    name: "access-requests", floor: [95, 82, 72],
    include: ["src/gateway/user-approval-requests.ts", "src/gateway/access-requests.ts", "src/gateway/channel-access-approvals.js", "src/config/user-approval.ts", "src/config/named-members.ts"],
    tests: ["test/one-kind-of-user.test.ts", "test/named-members-upkeep.test.ts", "test/access-card-top-level.test.ts", "test/conversation-presence.test.ts",
      "test/retired-tool-cards-migration.test.ts"],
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
      "test/agy-approval-hook.test.ts",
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
  // The Antigravity harness's two boundaries: the turn environment (which identity redirectors a
  // channel or the daemon can never hand to `agy`, the license identity over the channel, the egress
  // group last) and the stream reader (a sign-in prompt ends the turn, its link never kept; a soft
  // deny is never an empty success). Set just under measured reality (99/73/97 on 2026-12-07).
  {
    name: "agy-runner", floor: [97, 70, 95],
    include: ["src/engines/agy-env.ts", "src/engines/agy-stream.ts"],
    tests: ["test/agy-env.test.ts", "test/agy-stream.test.ts", "test/agy-runner.test.ts"],
  },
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
      "src/mcp/composio-staging.ts",
    ],
    tests: [
      "test/public-file-links.test.js",
      "test/file-sharing-tools.test.js",
      "test/file-download.test.js",
      "test/composio-files.test.js",
      "test/composio-staging.test.js",
    ],
  },
  { name: "web-boundary", floor: [80, 80, 75], include: ["src/web/security.js", "src/web/password-hash.js", "src/web/boot-posture.js", "src/web/ip-policy.js"], tests: ["test/web-security.test.js", "test/web-auth-posture.test.js", "test/ssrf.test.js", "test/host-guard.test.js"] },
  // The old include named src/gateway/update-runner.js, which no longer exists — this area had
  // been passing vacuously (exactly the failure the existence check below now refuses). Floors
  // re-based on measured reality for scripts/update-runner.mjs (58/74/57 on 2026-08-08); the
  // transactional heavy paths are live-update-exercised, not unit-covered. Raise as tests grow.
  { name: "updates", floor: [55, 70, 52], include: ["src/gateway/update-state.js", "scripts/update-runner.mjs"], tests: ["test/update-state.test.js", "test/update-runner.test.js", "test/update-smoke.test.js", "test/update-entrypoints.test.js", "test/update-marker.test.js", "test/update-script.test.js"] },
  // ── Added 2026-12-05 ──────────────────────────────────────────────────────────────────────
  // Nine areas whose modules decide authority and whose tests existed with no floor under them.
  // Each floor is set just under what was measured that day (the three numbers in each comment
  // are lines/branches/functions as this script runs the area). Read the three together, as the
  // settings-generator note above explains: a branch % that falls while lines and functions
  // climb is new code being reached. Raise a floor as tests appear; never lower one to pass.
  // src/ee/ (the product license plane) has its own area below since the owner approved it
  // (2026-12-05).
  //
  // The gate in front of every control-plane tool: who is offered a tool, who may call it, which
  // calls wait for a card and for whom, and the one-time migration of cards saved under a retired
  // tool name (it must never widen what a card asked for). Measured 98.4/86.1/96.3.
  {
    name: "control-plane", floor: [96, 83, 92],
    include: ["src/mcp/gateway-server.js", "src/mcp/tool-audience.ts", "src/gateway/control-plane-approvals.js", "src/db/retired-tool-cards-migration.ts"],
    tests: ["test/gateway-tool-audience.test.ts", "test/mcp-control-plane-approval.test.js", "test/control-plane-approvals.test.js", "test/gateway-mcp-authz.test.js", "test/unvouched-run-standing.test.ts",
      "test/control-plane-cards-auto-mode.test.ts", "test/skill-source-tools-refusal.test.ts", "test/mcp-socket-tool-listing.test.ts",
      "test/tool-actions.test.ts", "test/retired-tool-names.test.ts", "test/settings-tool.test.ts", "test/permission-prompt-masking.test.ts",
      "test/credential-links-secrets.test.ts", "test/secrets-tool.test.js", "test/engine-native-file-read.test.ts", "test/channel-connections-tool.test.ts", "test/gateway-guide-tool.test.ts", "test/guide-override-staleness.test.ts",
      "test/retired-tool-cards-migration.test.ts", "test/agy-approval-hook.test.ts", "test/automation-webhook-approval.test.ts",
      "test/my-conversations-send-origin.test.ts"],
  },
  // The egress proxy's decisions: the destination policy, the placeholder swap rules and grants,
  // liveness, the response scrubber, the gateway's own address, a secret's approved hosts.
  // Measured 89.3/80.3/87.6; grants.js (74/66/57) and the branches of liveness.js and
  // secret-host-approvals.js (61 and 62) are what hold the area down.
  {
    name: "egress", floor: [87, 77, 84],
    include: ["src/gateway/egress/rules.js", "src/gateway/egress/policy.js", "src/gateway/egress/grants.js", "src/gateway/egress/scrub.js", "src/gateway/egress/liveness.js",
      "src/gateway/egress/self-destination.ts", "src/gateway/egress/catalog-rules.js", "src/gateway/secret-host-approvals.js"],
    tests: ["test/egress-ca.test.js", "test/egress-connect.test.js", "test/egress-decode.test.ts", "test/egress-forwarder.test.js", "test/egress-grants.test.js", "test/egress-hosts.test.js",
      "test/egress-policy.test.js", "test/egress-private-hosts.test.js", "test/egress-proxy-hardening.test.js", "test/egress-proxy.test.js", "test/egress-rules.test.js", "test/egress-run.test.js",
      "test/egress-scrub.test.js", "test/egress-secret-approval.test.js", "test/egress-self-destination.test.ts", "test/egress-service.test.js", "test/egress-supabase-shape.test.ts",
      "test/capability-liveness.test.js", "test/turn-liveness-window.test.ts"],
  },
  // One decision path for every approval: tiers, scopes, replay, the click bound to its card,
  // single-use browser links. Measured 89.4/63.4/74.0; direct-permission-requests.ts
  // (72/38/25) is the least covered file of the nine areas. That figure was inflated: Node's merge
  // of the per-process reports counted fail-closed blocks of approvals.ts no process ran, and CI
  // once merged them honestly (86.4/59.2). approvals-fail-closed.test.ts runs those paths for real;
  // measured 94.1/71.4/81.3 with it and approval-call-ended.test.ts.
  {
    name: "approvals", floor: [87, 60, 70],
    include: ["src/gateway/approvals.ts", "src/gateway/approval-requests.js", "src/gateway/approval-link-tokens.js", "src/gateway/direct-permission-requests.ts", "src/web/approval-links.js"],
    tests: ["test/approvals-layer.test.js", "test/approvals-api.test.js", "test/approval-links.test.js", "test/durable-approvals.test.js", "test/approval-click-mismatch.test.ts",
      "test/card-link-rung.test.ts", "test/approvals-fail-closed.test.ts", "test/approval-call-ended.test.ts"],
  },
  // The HTTP run API and the key that is an admin credential. Measured 62.8/69.2/62.3:
  // api-runs.js is 55/66/55, its run lifecycle is exercised by the live gates more than by units.
  {
    name: "run-api", floor: [60, 66, 59],
    include: ["src/gateway/api-runs.js", "src/web/auth.js"],
    tests: ["test/run-api.test.js", "test/api-tokens.test.js", "test/api-runs-admission.test.js", "test/admin-auth-http.test.js"],
  },
  // Authority nobody is watching: a stored author's standing at the moment an unattended turn
  // starts, the credential tools, a person's own SSH access, a conversation's shared accounts.
  // Measured 99.7/79.7/84.2.
  {
    name: "unattended-authority", floor: [97, 76, 80],
    include: ["src/gateway/stored-author.ts", "src/gateway/credential-tools.ts", "src/gateway/ssh-self-grant.ts", "src/gateway/channel-connections.ts"],
    tests: ["test/stored-author-automation.test.ts", "test/stored-author-edges.test.ts", "test/stored-author-automation-platforms.test.ts", "test/credential-tools.test.ts",
      "test/ssh-self-grant.test.ts", "test/channel-connections.test.ts"],
  },
  // What a container can reach on the host: shared files, no-follow writes, the additional
  // folders, the masks over the operator's home, reads and writes contained on the opened
  // directory beneath a work folder. Measured 91.4/82.1/86.3 with the write helpers; safe-fs.js
  // is 86/78/70 under these six tests (its other callers' tests are not in this list).
  {
    name: "host-boundary", floor: [80, 79, 85],
    include: ["src/gateway/shared-files.ts", "src/gateway/safe-fs.js", "src/gateway/extra-folders.js", "src/runtimes/container/operator-home-masks.ts"],
    tests: ["test/shared-files.test.ts", "test/extra-folders.test.js", "test/operator-home-credential-masks.test.js", "test/container-bind-boundary.test.js",
      "test/memory-read-containment.test.ts", "test/write-containment.test.ts"],
  },
  // SSH into a channel container: key, user, channel, grant, then the session. Measured
  // 94.2/79.3/83.0.
  {
    name: "ssh", floor: [92, 76, 80],
    include: ["src/gateway/ssh-broker.js", "src/gateway/ssh-access.js"],
    tests: ["test/ssh-broker.test.js", "test/ssh-access.test.js", "test/ssh-session.test.js"],
  },
  // Who may change which setting, through which door. Measured 99.1/90.4/98.0.
  {
    name: "settings-layer", floor: [97, 87, 95],
    include: ["src/gateway/settings/authority.ts", "src/gateway/settings/service.ts", "src/gateway/settings/registry.ts"],
    tests: ["test/settings-layer.test.ts", "test/settings-runtime.test.ts", "test/settings-api.test.ts", "test/settings-vpn.test.ts"],
  },
  // The two unauthenticated chat endpoints' proof of sender: the Teams token verification and
  // the Google Chat sender pin. Measured 98.5/82.3/83.3.
  {
    name: "chat-endpoints", floor: [96, 79, 80],
    include: ["src/platforms/msteams/verify.js", "src/platforms/googlechat/sender-pin.ts"],
    tests: ["test/platform-teams.test.js", "test/googlechat-webhook.test.js"],
  },
  // Antigravity's private run HOME and the work-folder configuration check: the files that decide
  // which MCP servers and hooks agy starts, the capability kept out of its config, links never
  // followed, and configuration nobody approved refusing the turn. Measured 98.3/81.9/84.5 when added.
  {
    name: "agy-run-home", floor: [97, 80, 83],
    include: ["src/gateway/agy-run-home.ts", "src/gateway/agy-workspace-guard.ts"],
    tests: ["test/agy-run-home.test.ts", "test/agy-workspace-guard.test.ts", "test/agy-run-home-wiring.test.ts", "test/agy-approval-hook.test.ts",
      "test/memory-read-containment.test.ts"],
  },
  // Antigravity's approval hook: the one tool posture both harnesses read, the policy that answers
  // every agy tool call (managed paths, the home guard, network, Lean, the remember guard fed by the
  // engine stream), the one masker of an approval card's preview both harnesses use, and the hook
  // process that forwards a call and denies on any failure. Measured
  // 99.0/87.6/94.8 when added (the hook's main() runs in child processes, outside the count). The
  // memory reviewer's row set (agyReviewerDecision) is proved by its own test.
  {
    name: "agy-approval-hook", floor: [97, 85, 92],
    include: ["src/gateway/tool-posture.ts", "src/gateway/agy-tool-policy.ts", "src/gateway/hooks/agy-pretool.ts", "src/gateway/permission-input-mask.ts"],
    tests: ["test/agy-tool-policy.test.ts", "test/tool-posture-parity.test.ts", "test/agy-approval-hook.test.ts", "test/permission-prompt-masking.test.ts", "test/memory-review-agy.test.ts"],
  },
  // Antigravity's personal Google sign-in (src/gateway/agy-login.ts, the one reader of the
  // license's sign-in file): a link, an oversized or non-JSON file read as missing, the copy each
  // attempt gets, the refreshed copy written back only by rename under the license's lock, only
  // with a later expiry, never for another account or after a sign-out, the token values handed
  // to the redactor, and the Google endpoints held open only while such an attempt is live.
  // Measured 96.9/85.3/96.2 when added.
  {
    name: "agy-login", floor: [96, 84, 95],
    include: ["src/gateway/agy-login.ts"],
    tests: ["test/agy-login.test.ts", "test/agy-login-script.test.ts", "test/agy-container-credentials.test.ts"],
  },
  // The product license state (src/ee/, owner-approved 2026-12-05): the key's verification, the
  // sticky invalid/revoked answer, the cached licence re-verified on read, the licence clock and
  // the platform URL the key is sent to. Measured 99.2/93.9/95.6 when added.
  {
    name: "license-state", floor: [99, 93, 95],
    include: ["src/ee/license.js", "src/ee/tiers.js", "src/ee/license-diagnostics.ts", "src/ee/license-public-key.js"],
    tests: ["test/license-state-hardening.test.ts", "test/license-verify.test.js", "test/license-state.test.js", "test/license-rejection-reason.test.ts", "test/license-admin-api.test.js",
      "test/license-public-key.test.js", "test/license-mcp-tools.test.js", "test/composio-entitlement.test.js", "test/update-entitlement.test.js"],
  },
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
