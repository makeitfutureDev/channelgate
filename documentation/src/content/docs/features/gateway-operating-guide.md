---
title: Customizing the gateway operating guide
description: Keep common agent behavior consistent across every conversation.
---

The bundled `gateway-usage` skill is the agent's operating manual for ChannelGate. It explains supported chat output, tool identities, questions, files, approvals, memory, and administration. The gateway delivers the resolved guide to channel folders on subsequent requests.

## Inspect the effective guide

Ask the agent to list guide files and identify customized overrides, then read the relevant file. `gateway_guide` with action `get` and no file returns the inventory; a file such as `references/sharing-files.md` returns its active content.

```text
Show the current gateway guide's file list, then read the sharing-files reference and say whether it is customized.
```

The shipped defaults remain in the repository. Administrators can overlay individual files without editing those defaults. Unmodified files continue following the bundled version when the gateway is updated.

## Customize one reference

An administrator supplies the complete new Markdown with `gateway_guide` action `update`. The default target is `SKILL.md`; a named `references/<name>.md` can update or introduce a reference. Changes propagate to every conversation on the next message.

Keep the guide general: how the agent should operate on supported chat surfaces. Customer facts belong in [memory](/docs/features/memory); local behavioral rules belong in [channel instructions](/docs/features/channel-instructions); specialized procedures belong in [skills](/docs/features/skill-authoring).

## Find pages that fell behind the shipped guide

An administrator's saved page keeps winning after a gateway update, so it also hides every later change to the shipped page, such as a renamed tool. Each saved page therefore records the shipped version it was based on. `gateway_guide` action `get` flags a saved page that is older than today's shipped page, with the save date, when the shipped page changed and, when known, the older shipped version it is identical to; the gateway also logs one `[guide]` warning per such page when it starts. Pages saved before this record existed are matched against the gateway's git history once when the installation is a git checkout, and otherwise by file dates.

Anyone can see the difference with action `compare`: against `shipped` (the default) it shows how the saved page differs from today's shipped page; against `base` it shows what the shipped page changed since the version the saved page was based on. An administrator then either restores the shipped page with `reset` or marks the saved page as reviewed with action `keep`, which stops the flag until the shipped page changes again. Nothing is reset automatically, and the flag never changes what conversations receive.

```text
Is our operating manual customized, and is any customized page out of date? Show me what changed in the shipped page.
```

The admin dashboard shows the same in **Settings → Chat operating manual**: one row per saved page with its state (Current, Older than shipped, Same as shipped, New page or Unknown), when it was saved and when the shipped page last changed, and the number of out-of-date pages beside the section's title. **Compare** opens the difference against the shipped page, with a second tab for what the shipped page changed since when that is known; **Keep mine** marks a page as reviewed and **Reset to shipped** deletes one saved page, each after a confirmation and recorded in the audit log. Resetting the whole guide at once stays a `gateway_guide` action.

## Restore the baseline

`gateway_guide` action `reset` with a file removes that override. With no file it removes all guide customizations and restores the shipped baseline. Administrator changes follow the gateway's administration/approval policy.

Platform-specific overlays adjust the general guide to Slack, Teams, or Google Chat capabilities; unavailable platform functions are removed at materialization. A common rule cannot make an unsupported rich artifact render on a platform.

Related: [permissions](/docs/features/permissions), [chat platforms](/docs/platforms), and [channel instructions](/docs/features/channel-instructions).
