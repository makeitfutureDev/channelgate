---
title: Permissions and modes
description: Choose Read-only, Worker, or Admin and configure Auto, Clean, and conversation access.
---

Permissions determine what an assistant may do in a conversation. Conversation access determines who may use it. Configure both: granting someone access to a powerful channel also grants them the tools available to an ordinary member of that channel.

## Choose a mode

Open the conversation in the admin website, or **Settings → General Settings** from a Slack reply.

- **Read-only** permits ordinary inspection. Changes and commands outside the allowed policy need approval.
- **Worker** permits commands and file edits in the conversation's container and mounted workspace, while unusual actions can still require approval.
- **Admin** gives current organization admins all tools without permission prompts. Other admitted members receive Worker behavior with the selected Auto and Clean options.

Only an administrator can enable Admin mode. Admin mode does not by itself execute on the host or grant Linux root access.

## Configure the independent switches

**Auto** automatically approves tool requests for conversation members. Enabling Auto from Read-only also enables Worker; choosing Read-only clears Auto.

**Clean** removes optional skills and connectors to reduce injected context. In Admin mode, an admin author's turn retains full context even when Clean is enabled. **Network** is a separate switch and does not change just because the mode changes.

For a review-only channel, choose Read-only and leave network off. For a development channel, choose Worker and allow network if package downloads or public APIs are needed. Inspect Auto before delegating changes that should require human review.

## Who can use and manage it

Only admins and approved users talk to the agent. The default channel access policy admits all of them; a channel can instead be **Admins only** or **Locked — named members only**, and its named members are the approved users it admits whatever the policy. Channel managers control the access settings; the default management policy is admins. There are no per-channel guests.

New channel templates default to Worker + Auto + network on; new DM templates default to Read-only + network off. Operators can customize templates, and existing conversations retain their saved settings.

An optional operator-home mount is configured separately under **Container runtime** (*Admin channels can access the host home*, off by default). It gives only a current organization admin's run in an Admin-mode channel the daemon user's whole home, with the gateway's own credential stores masked; other members run in a separate project container without it. Inspect its actual state before assuming normal workspace confinement.

## Related guides

- [Access and users](/docs/configuration/access-and-users)
- [Approvals](/docs/features/approvals)
- [Container isolation](/docs/features/container-isolation)
- [Network access](/docs/features/network-access)
