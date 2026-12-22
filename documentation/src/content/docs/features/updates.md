---
title: Updates and rollback
description: Update the gateway and runtime image, monitor transaction progress, and recover a failed candidate.
---

ChannelGate's updater treats an upgrade as a transaction: inspect prerequisites, preserve recovery data, install the candidate, restart, and verify the daemon. A failed candidate can return to the previous revision rather than leaving a partly upgraded installation.

## Choose the update path

Every edition supports the host updater. The systemd installer creates `channelgate` with
a `nologin` shell. From an administrator's shell, change to the unit's `WorkingDirectory`
and invoke the updater as that account:

```sh
cd /path/to/channelgate &&
  sudo -u channelgate env HOME=/var/lib/channelgate CHANNELGATE_DIR=/var/lib/channelgate \
    XDG_RUNTIME_DIR="/run/user/$(id -u channelgate)" npm run update
```

For a custom service, use the account and environment values from its unit, including its
`PATH` if Node or npm is outside the system path. For a user-scope service, run
`npm run update` as its owner with the service's runtime environment. See
[Safe updates](/docs/installation#safe-updates).

Entitled Enterprise installations also expose managed Update controls in the admin website and through authorized chat requests. Managed update requests are admin-only; an administrator's chat request starts the update in every mode without an approval card. Other editions can inspect their behind count and use the host command.

Use the deployment's configured branch. Stable installations follow `main`. Beta installations
follow `beta`.

## Prepare and observe

The 0.7.0 stable release requires Node.js 24.0.0 or later. Upgrade the service's Node.js to
24.22.3 or later before updating to 0.7.3. Before a material upgrade, create an encrypted backup
and test the restore drill. Check disk capacity, current work, and service health. Keep recovery
files until the updated installation has been verified.

The updater takes a recovery snapshot before a full update. For a separate encrypted config
backup, use the same service-account command with `npm run backup` and confirm it succeeds
before updating.

Only one update transaction can run at a time. A second request reports the existing transaction. The updater checks Git safety and disk space, snapshots the revision/dependencies/configuration, installs exact dependencies, runs security and regression checks, provisions configuration, checks the runtime image, restarts, and verifies authenticated readiness.

The full restart check verifies the revision, container runtime availability, and chat
reconnection (Slack in 0.7.0, all previously connected chat transports in 0.7.3).
It does not send a live Claude or Codex prompt.

Manual updates print progress to the terminal. Managed updates write to
`<runtime root>/logs/update.log`. Both save status in `<runtime root>/update-state.json`
(`/var/lib/channelgate/update-state.json` for the default system service).

### Quick checks for a candidate whose CI passed (0.7.3)

The 0.7.0 stable updater runs static and regression tests. The options below apply
when the host is already running the 0.7.3 updater.

The updater picks a check level before it changes anything. **Full** runs the static checks, the test suite and, when the host can, the real-browser suite. **Quick** runs the static checks and a boot smoke instead of the test suites: the candidate starts in a throwaway folder on a free loopback port, with no chat token, admin password or license key and without touching any channel container, and must answer `/api/health` with its own revision. Quick is used only when GitHub's public API shows every CI check of that exact commit completed successfully, including the `test`, `browser` and `hygiene` jobs; anything else (no checks, a check still running or failing, a rate limit, a network error, a remote that is not on GitHub) runs full and logs why. Everything else in the transaction is unchanged, and a failed static check or boot smoke rolls back before the running gateway stops.

```sh
npm run update -- --full-checks     # always run the full checks
npm run update -- --quick-checks    # ask for quick; still needs the CI proof
```

Adding `--trust-candidate` to `--quick-checks` runs quick without the proof and logs a warning. Every update, including a plain `npm run update` and one started from the dashboard or a chat, follows the hand-edited `updateChecks` setting in `settings.json`: `"auto"` (the default) or `"full"`. A command-line flag overrides it, and `--full-checks` wins over everything. The level and its reason appear in the update log (`→ Checks: <level> — <reason>`), in the update state on `/api/health`, and in a successful quick update's result.

The admin interface reports progress and the final result. Check for **updated**, **rolled back**, or an explicit failure; a restart by itself is not proof that the update completed.

## Runtime image updates

The default image ships its own Claude Code and Codex binaries, pinned in
[`containers/versions.json`](https://github.com/makeitfutureDev/channelgate/blob/main/containers/versions.json).
Upgrading the host CLIs leaves the channel versions unchanged. To install a newer channel CLI,
update to a ChannelGate release that pins it. The updater rebuilds the managed image when its
inputs change. “Image is current” means the build already matches those inputs. Active work
keeps its container until image adoption is safe.

An image build failure remains visible and is retried by a later update. The daemon update can
succeed with an image warning. To retry the image build directly, use the same service-account
command above with `npm run build:image` in place of `npm run update`.

Custom image references are operator-managed and are not silently replaced with the default image.

## Recovery

A candidate failure triggers the documented rollback path for code and dependencies. Runtime database snapshots are not silently restored, because doing so could erase work recorded during the transaction. Inspect the result and verify chat, enabled engines, permissions, and your workflows after recovery.

## Related guides

- [Backup and restore](/docs/features/backup-and-restore)
- [Container isolation](/docs/features/container-isolation)
- [System health](/docs/features/system-health)
- [Operations reference](/docs/operations)

- [Restart and recovery](/docs/features/restart-and-recovery)
- [Runtime lifecycle](/docs/features/runtime-lifecycle)
