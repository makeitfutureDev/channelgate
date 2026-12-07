> **0.7.3 candidate preparation (2026-12-07, `release/0.7.3`):** see
> [the candidate record](releases/0.7.3.md) and *0.7.3 candidate* at the end of this checklist.
> 0.7.1 and 0.7.2 were never released. Nothing live has run on the candidate yet; every gate
> below is open. No release tag, version bump or publication is authorized by preparation alone.

> **0.7.0 candidate preparation (2026-11-06 as 0.6.5, renamed 2026-11-21):** see
> [the candidate record](releases/0.7.0.md).
> Stable promotion is pending exact-candidate automated and live acceptance evidence and
> organization-admin approval. Historical approvals and deferrals below do not authorize this
> candidate. No release tag or publication is authorized by preparation alone.

> 0.6.3 API conversation candidate (2026-10-11): focused backport of `ac523624`,
> migration 32 schema prerequisite to preserve upgrade ordering, and the compatible dependency
> lock refresh from `6d72d299`. No unrelated beta runtime changes are included. Package version
> 0.6.2 has a separate pending update-hotfix candidate; this candidate uses 0.6.3.
> Automated checks and native-engine API acceptance passed; interactive Slack continuation/stop
> and real bot-access removal/restoration remain pending for both engines. An organization administrator selected the exact tested candidate on 2026-10-12,
> explicitly deferring those two checks as recorded below. Stable deployment through an older
> updater uses the reviewed modern transaction runner staged separately for this update.

# Release checklist

> 0.6.3 candidate `412f7017` was selected for release by an organization administrator on
> 2026-10-12 after the exact candidate's full automated checks, CI and real Slack/native
> Claude and Codex API acceptance passed. The administrator explicitly deferred the remaining
> interactive Slack continuation/stop checks in API-CONV-02 and real bot-access
> removal/restoration checks in API-CONV-04. These checks remain open (in TEST-PLAN-ARCHIVE.md since 2026-12-06);
> the release decision does not mark them as passed. The stable candidate adds persistent
> HTTP API conversations and the applicable production dependency security fixes.

> 0.6.1 was selected for release by the owner on 2026-10-06 after the exact candidate's
> automated checks and CI passed. The owner was told that the remaining channel-specific Codex
> account isolation, Cloud MCP, UI, and failover live cases are unexecuted and requested promotion
> anyway. Those cases remain open (in TEST-PLAN-ARCHIVE.md since 2026-12-06); this decision does not mark them as passed.

> 0.5.0 was published on 2026-09-06 by decision of the Licensor. Items still unticked below stay
> tracked for the next release.
> 0.5.1 was published on 2026-09-21 by explicit owner decision after the full automated gate and
> CI passed on the exact candidate and a live smoke ran for Claude and Qwen. The owner released it
> without Codex live acceptance (the Codex account was usage-limited until 2026-09-24) and without
> the full live campaign; both remain open for the next release, see RELEASE-ACCEPTANCE.md.
> 0.6.0 was published on 2026-09-28 by explicit owner decision after the full automated gate and
> CI passed on the exact candidate. It carries the container-secrets work (P1–P4): every container
> runs with `--network none` behind the per-channel egress proxy, secrets and the Claude/Codex
> logins reach containers only as placeholders, remote MCP credentials stay in the daemon, SSH
> sessions run on placeholders. On top of that: every variable is hidden by default and an admin
> approves each new server once (readable only for passwords, connection strings, signing keys and
> configuration), the Slack form and admin page say *Variables* with a single "It's a secret"
> checkbox and optional Allowed domains, non-admin turns are read-only while an Admin channel
> mounts the operator home, Codex Read mode runs commands again, the Claude model pickers show exact
> versions, and Codex usage metrics are switched off on every spawn. The image is spec 1.6.1
> (bubblewrap, per-channel `/tmp` volumes); the updater (Settings → Update or `scripts/update.sh`)
> rebuilds the default image automatically — `npm run build:image` by hand only if it reports the
> image build failed or the host uses a custom image. Live on Xavier before the cut (Claude and Codex through the QA actors, recorded in the
> private QA base): EGR-01/03/04/05/07/09/10, CDX-01..04/08, EN-01 and EN-09 on Codex, CTR-30 on both
> engines, SSHP-01..05 from the gateway host, and the hidden-variable first-use approval with the
> post-approval swap. Still open for the next release: SSHP-06/07 (need a desktop VS Code), the Slack
> add-variable form walk-through (needs a person in the modal), RELAY-01 after the owner rotates the
> Composio tokens, CDX-05 (needs a Codex login near expiry), and the definition-only failures
> corrected in TEST-PLAN.md that still need a rerun (open in TEST-PLAN-ARCHIVE.md since 2026-12-06). Dependabot #114 was deferred: its mcp-remote bump
> needs an image spec bump and its Composio SDK 0.21 a live SDK-mode check.
> 0.5.7 was published on 2026-09-25 by explicit owner decision after the full automated gate and
> CI passed on the exact candidate. It makes an HTTP run API turn behave like an admin's message
> in its channel (the API key is an admin credential acting as the `api` principal, with no
> personal scope), joins API runs to their thread's queue, keeps a per-run mode from rebuilding a
> channel's container and fixes the container resume command. Unit and integration coverage is
> in TEST-PLAN.md ("HTTP run API channel parity"); its live Claude/Codex cases had not run at the
> cut and stay open for the next release (in TEST-PLAN-ARCHIVE.md since 2026-12-06).
> 0.5.6 was published on 2026-09-25 by explicit owner decision after the full automated gate and
> CI passed on the exact candidate. Live on Xavier before the cut (QA-0925, Airtable): the Composio
> staging route for consumer keys (FSHARE-02 both engines, after the Codex handoff-rule fix), the
> Drive empty-listing resync (the wedged channel recovered and synced), Codex over SSH with the
> gateway, Composio and secrets (owner-verified), SSH governance SSH-GOV-01 (shell) and -03. One SSH
> hardening item was deferred by owner decision and is tracked in the private QA base. The
> whole-folder Drive sync's first pass on the one linked channel was still uploading at the cut
> (its timeout cleanup verified live); the remaining QA-0925 cases continue after release.
> 0.5.5 was published on 2026-09-24 by explicit owner decision after the full automated gate and
> CI passed on the exact candidate. It exists to produce the first signed release artifacts since
> 0.5.2: the `v0.5.3` Release evidence run failed its artifact scan (seven findings in the image
> archive, nothing published), and `v0.5.4` carries the same image plus Codex 0.156.1's two new
> matches. Three findings were real, unused SSH host private keys from `openssh-server`'s
> post-install, now deleted in the install step. The other four were reviewed against their
> re-downloaded official archives and catalogued; see TEST-PLAN.md → "Release image evidence
> findings after the 0.5.3 image". `v0.5.3` and `v0.5.4` remain tags without release artifacts.
> 0.5.4 was published on 2026-09-24 by explicit owner decision after the full automated gate and
> CI passed on the exact candidate. It carries one change on top of 0.5.3: Claude Opus 5.5 and
> GPT-6 Sol / Luna reach the gateway (Claude Code `2.1.281`, Codex CLI `0.156.1`, the Codex rate
> table). No live campaign ran; the owner is testing it on the deployment. Before the owner made
> GPT-6 Sol the deployment's default Codex model, a one-prompt Codex smoke on `gpt-6-sol` through
> the `0.156.1` CLI passed on Xavier. The image pins changed, so every other host must run
> `npm run build:image` before restarting — the daemon fails a run closed on a stale image.
> Everything 0.5.3 left open stays open.
> 0.5.3 was published on 2026-09-24 by explicit owner decision after the full automated gate and
> CI passed on the exact candidate and a live Claude campaign ran on Xavier through the QA actors
> (Apps, Contact) in the `cg-qa` fixtures, recorded in TEST-PLAN.md → "0.5.3 live acceptance". Codex
> live acceptance was skipped by owner instruction: the account was usage-limited until 10:40 on
> 2026-09-24, past the release window. SSH access was proven end to end: the container half with a
> real `ssh` client through `cg-sshd`, the shared VS Code server over an SSH port forward, and —
> after `scripts/install-ssh-access.sh` was rerun as root — the host-sshd hop with a GUI VS Code
> Remote-SSH client on the owner's Mac. Live testing found and fixed three defects before promotion
> (a guide that suggested a blanket prune; failover notices that never reached a streamed answer;
> interactive `claude` over SSH looking signed out: first-run onboarding never recorded, and SSH
> sessions starting without the container's environment), then made an SSH session the same
> environment a chat turn gets (lockdown, gateway + Composio + catalog MCP, secrets, an
> account-shaped access-only login) and stopped Claude self-updating inside channels. The image
> is spec 1.5.1 (an interactive SSH login starts in the channel folder); Atlas must run
> `npm run build:image`. The live re-check of the streamed
> failover notice stays open: it needs a Codex usage-limit failover on the running daemon. Carried forward as a known issue: the content-addressed
> `claude-plugins` cache under each channel's artifact dir is never collected (~14 GB on Xavier).
> Four administration-UI changes landed after that campaign ran and are therefore covered by the
> automated gate only — their live gates (in `TEST-PLAN-ARCHIVE.md` since 2026-12-06) are still unticked: the channel-runtime
> reset's scope choice (*Channels only* / *Channels + threads*), that reset now clearing a
> channel's reasoning effort with its engine and model, the skill template picked in place on the
> Slack Settings page, and the VPN moved onto the row under the network switch. All four are Block
> Kit / admin-page interactions that only a human can exercise on a running daemon.
> 0.5.2 was published on 2026-09-22 by explicit owner decision after the full automated gate
> passed on the exact candidate. It carries the cross-engine failover spawn-contract fix, the VPN
> health-check fix and on-demand Google Drive sync. The owner again released it without Codex
> live acceptance — the same account was still usage-limited until 2026-09-24, which is the
> condition the failover fix addresses and therefore could not be exercised live — and without
> the full live campaign. The failover live gates (both directions; in `TEST-PLAN-ARCHIVE.md` since 2026-12-06) and the
> items still unticked below remain open for the next release; see RELEASE-ACCEPTANCE.md.

- [x] Authorized owner selected and documented the Makeitfuture Sustainable Use License; the
      bundled Poppins OFL notice is present and third-party components retain upstream terms.
- [ ] Counsel reviewed license **v1.4** — specifically §3.1 (dedicated deployments, per customer,
      customer's key), §3.2 + §4.5 (license keys, usage limits, anti-circumvention), §6 + `CLA.md`
      (inbound contribution terms), and §11 (Romanian law, Cluj-Napoca venue).
      This is review evidence, not a claim that the existing text is unfinished.
- [x] Owner confirmed **ChannelGate** as the name and deferred registration to a later date
      (2026-09-07). This records the release decision, not trademark clearance or registration.
- [x] Every commit in the candidate carries a `Signed-off-by` trailer per `CLA.md`, and any
      contribution predating the CLA has a recorded acceptance (all authorship is the Licensor's).
- [x] The published version's public-availability date is recorded in `CHANGELOG.md` (0.5.0 — 2026-09-06).
- [ ] Freeze the exact 0.5.1 candidate; verify its package, lockfile, changelog and compatibility
      metadata and create its release tag only as part of approved promotion.
- [ ] The exact candidate passes all required automated checks, CI and applicable live gates
      defined in `AGENTS.md` and `TEST-PLAN.md`.
- [ ] Generate and independently verify 0.5.1 image inventories, model records, archive,
      checksums and exact-source attestations. Historical `v0.6.0-rc.2` evidence remains valid
      only for source `7842559b0350434a3651f66ce32e4bb74468c439` in the
      [earlier workflow](https://github.com/makeitfutureDev/channelgate/actions/runs/34165366930);
      it is not evidence for the renamed release or later beta changes.
- [x] Encrypted backup and `npm run restore:drill` passed using isolated synthetic data,
      including replacement restore with database/config verification (2026-09-08,
      [Linux lifecycle evidence](https://github.com/makeitfutureDev/channelgate/actions/runs/34164530300)).
      This does not claim a restore of this deployment's production data.
- [x] Linux systemd installation, restart, real CLI updater rollback and uninstall passed in
      the disposable lifecycle VM above; actual OS reboot, automatic service startup and
      database/container-volume persistence passed in the
      [separate guest reboot](https://github.com/makeitfutureDev/channelgate/actions/runs/34164530261).
      Rollback uses controlled engine smoke and test commands; authenticated canary remains below.
- [ ] Canary passed health, Slack, engine, approval, confinement, update, and rollback checks.
- [ ] A read-only browser pass over every dashboard page of the candidate's canary, as an admin and as
      a person: `npm run browser:pass -- --base <url> --storage <storageState.json> --out <dir> --as admin|person`
      (`scripts/browser-pass.ts`; keep the session file outside the evidence folder).
- [x] Project requests use GitHub; direct security/privacy/legal/support requests use
      `contact@makeitfuture.com`. Contracted support requires an active Makeitfuture or approved
      partner agreement (owner decision, 2026-09-07; `SUPPORT.md`).
- [ ] Candidate deployment retention, restore and incident procedures verified against
      `docs/OPERATIONS.md`; project contact details do not prove a deployment's deletion behavior.
- [ ] Independent review has no unresolved critical/high finding (or documented authorized acceptance).
      Historical review of the 0.6.0-rc.2 installer, lifecycle, scanner and release evidence found no
      critical/high issue; this does not close the separate legal, provider-account or live gates.
- [ ] Previous release and runtime snapshot retained for the rollback window.

## 0.7.3 candidate

Prepared 2026-12-07 on `release/0.7.3` (record: [releases/0.7.3.md](releases/0.7.3.md)). Every
gate below is OPEN: no live check has run on the candidate, and the project owner runs the testing
campaign at the end. A skipped, blocked or unexecuted gate is not a pass; a deferral needs an
organization admin's explicit decision on the exact candidate.

- [ ] Freeze the exact candidate SHA; `package.json` and the lockfile stay 0.7.0 until promotion,
      then move to 0.7.3 together with the `v0.7.3` tag on main.
- [ ] Node 24.22.3 or newer on every target host (Xavier first) BEFORE the candidate reaches it;
      the first update is run by the older runner, which does not check the floor.
- [ ] Full automated gate on the exact SHA (`npm run test:coverage`, `npm run check:static`,
      `npm run check:types`, `npm run secret-scan`, `npm run test:security-coverage`,
      `npm audit --omit=dev --audit-level=high`, `npm run check:dco -- origin/main..HEAD`) and CI
      (test, browser, hygiene, documentation).
- [ ] Lifecycle VM: install, update from 0.7.0 (old runner, schema 65 → 71 at provisioning),
      restart, rollback to 0.7.0 (database left at 71; Teams/Google Chat Activity sessions signed
      out), reboot persistence (`linux-lifecycle.yml`, `linux-reboot.yml`).
- [ ] Testing-gateway update: update the testing gateway from its current version to the
      candidate through Settings → Update; record the check level (`checkLevel`,
      `checkLevelReason`), the transports and dashboards held after the restart, the
      `[boot] ready in …` line, migration 71's translated and closed cards and the
      `guest-list-cleanup` audit rows.
- [ ] Browser pass over every dashboard page of the candidate's canary, as an admin and as a
      person: `npm run browser:pass -- --base <url> --storage <storageState.json> --out <dir> --as admin|person`.
- [ ] Image canary: `npm run build:image -- --no-cache` on spec 1.7.0, the update's image check
      (Node, Claude Code 2.1.337, Codex 0.174.0, `agy --version` 1.5.25 from the update after the
      first), and the nightly canaries (pinned and latest Claude Code, Codex and Antigravity) green
      on the candidate's pins.
- [ ] Cards acceptance on Slack, Microsoft Teams and Google Chat (HTTP and Pub/Sub): approval,
      harness switch, queued message (Added to queue, Steer, Cancel), question forms, background
      job and reminder cards, private decision links, and a saved card carried over by
      migration 71.
- [ ] Dual-engine (Claude and Codex) live acceptance of the QA registry's 0.7.3 families,
      inventoried with current-candidate results (none recorded yet): AGY-01 … AGY-38
      (Antigravity), AUT-* (automations), SCHED-THREAD-* (a scheduled run's posts in its thread),
      UPDATE-QUICK-* (quick update checks), BOOT-* (faster start), and the families named in
      TEST-PLAN.md's 0.7.1–0.7.3 sections, among them ONE-USER, ONE-RULE, NARROW, SCOPE-CMD,
      ADMIN-POSTURE, ADMIN-LOCK, ADMIN-RUNTIME, AGENT-SETTINGS, SETTINGS-CONV-KEYS,
      RUNTIME-AUDIT, CARD-RUNTIME, SLACK-RUNTIME, HSC, CLR-GCHAT, GCHAT-*, TEAMS-*, HOME-*,
      SLACK-HOME, VOICE-SETTINGS, VOICE-AUTOSTART, ACT-THREAD-SETTINGS, ACT-XPLAT-LISTS,
      DASH-ROSTER, DEFAULT-LICENSE-PREVIEW, GUIDE-PAGES, SKILL-TOOLS-MERGED, SKILL-AUTHOR-TOOLS,
      CREDENTIAL-LINKS-SECRETS, API-STREAM-RECIPIENT, PENDING, TURN-PARITY and CTR.
- [ ] Upgrade notes walked on the target deployment: Teams/Google Chat admin accounts and Pub/Sub
      publish rights reviewed, channel guests reviewed, host Codex at 0.174.0, the Slack manifest
      re-imported, `node scripts/retired-tool-names.mjs` run and saved texts updated.
- [ ] Previous release and runtime snapshot retained for the rollback window.
- [ ] An organization admin approves the exact tested candidate after reviewing this evidence.
