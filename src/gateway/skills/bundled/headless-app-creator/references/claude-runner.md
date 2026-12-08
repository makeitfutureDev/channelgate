# Runner contract

Read `src/engines/claude.js`, `persistent-session.js`, `session-pool.js` and `watchdog.js`, the
Codex runner (`src/engines/codex.js` with its argv builder `codex-args.ts`, `codex-stream.ts` and
`codex-events.ts`), and the orchestrator `src/gateway/run.ts` with its stages under
`src/gateway/run-stages/` and its attempt loop under `src/gateway/run-attempts/`. Reuse their
helpers rather than copying a standalone example that can drift from container execution and
authorization.

- Build argument arrays without a shell. A cold Claude turn is `claude -p <prompt>
  --output-format stream-json --verbose --include-partial-messages --setting-sources ""`, then
  `--session-id <new>` for a new session, `-r <id>` to resume or `-r <source> --fork-session` to
  fork, and as the turn needs them `--settings <lockdown file>`, `--model`, `--effort`,
  `--plugin-dir` (per-run personal grants), `--append-system-prompt-file <CLAUDE.md>`,
  `--disallowedTools` (the memory review), `--allowedTools Glob,Grep` on every launch (Claude
  Code drops its dedicated search tools unless the launch names them, and a Read-mode turn has
  no shell to search with), `--permission-prompt-tool
  mcp__gateway__permission_prompt`, `--mcp-config <0600 file path>` with `--strict-mcp-config`,
  and `--dangerously-skip-permissions` for an admin author in an Admin-mode conversation only. A
  warm process passes the same flags with `--input-format stream-json` and reads prompts from
  stdin. Codex is `codex exec` (or `exec resume <id>`, `exec fork <id>`) `--json
  --skip-git-repo-check -o <answer file>` with `-c` overrides for the approval policy, MCP servers
  and apps; `--ignore-user-config` and `--sandbox read-only|danger-full-access` (`-c sandbox_mode`
  on a resume), or `--dangerously-bypass-approvals-and-sandbox` for the admin bypass. Credentials
  never ride argv. A new session and a resumed session have different CLI arguments; use the
  adapter's session contract and persist the actual identity. `test/fixtures/codex-args-argv.json`
  records the Codex argv for a matrix of inputs.
- Resolve a runtime target for each spawn, including jobs and memory reviewers. Container mounts
  establish confinement; folder settings establish tool policy. The admin bypass requires an
  admin author and an admin-mode channel. Requested run overrides can only reduce stored policy.
- Resolve credentials through their declared provider module. Do not copy or relay operator
  subscription refresh credentials into a channel. Keep channel-native logins in its own HOME.
- Pass curated environment variables. Filter reserved variable names at the runner boundary,
  apply gateway-owned identity last, redact values from output and retire warm processes when
  credentials or permissions change.
- Every runner uses `createStallWatchdog`. Inactivity triggers a process probe and a visible wait
  update; it is not an execution-duration limit. Stdout activity resets silence, stderr chatter
  does not. Respect explicit stop and the configured absolute silence budget.
- A warm process is reusable only when its complete identity/permission/runtime fingerprint
  matches. An author change must not reuse another author's personal MCP identity.
- A thread explicitly pinned to an engine/model never silently fails over. Otherwise the
  conversation's license pool is walked first, and cross-harness fallback is limited to classified
  replay-safe failures before tools have run.
- Recovery paths are bounded and already exist: a recoverable process death is resumed once with
  a continue prompt that checks what was already done first (`src/gateway/turn-resume.ts`); an
  interactive turn a restart interrupted is run again from its durable `active_runs` row, with a
  persisted attempt counter so a crash mid-replay cannot loop; a stopped turn is never replayed.
  Do not add another blind prompt replay.
- Drain and classify subprocess output on exit; preserve bounded diagnostics and distinguish
  authentication, provider limit, network, cancellation, silence and process-loss failures.
