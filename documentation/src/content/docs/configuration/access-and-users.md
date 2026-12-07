---
title: Access and users
description: Approve users and separate conversation use, conversation management, and organization administration.
---

**Enterprise availability.** Exact company email-domain auto-approval requires an effective Enterprise license. Saved policies do not approve users after expiry; manual user approval remains available.


ChannelGate checks who may talk to the bot before starting an agent run. Permission to use a conversation, permission to manage it, and organization administrator status are separate decisions.

## Approve a user

Open **Users** in the admin interface. Select an existing user, or use the add-user control with the platform identifier, and set their approval status. The user drawer also contains administrator status, personal connections, skill grants, and reminder preferences. A person's display name alone is not a reliable identifier.

Only organization administrators and approved users talk to the agent, in channels and direct messages alike. There are no per-channel guests: a person who is not approved is refused everywhere. An approved user can use their own DM with the bot; a channel's policy can still narrow what the same user may do in that channel. The bot's presence in a chat does not approve everyone who can see it.

When someone who is not approved mentions the bot in a channel where approval would admit them, they are refused in words and the gateway posts one card in that conversation: **Approve *name* as a ChannelGate user?** Only an organization administrator can decide it, on any chat system or from the dashboard's **Approvals** page. Approving it is the same change as approving the person on the **Users** page. On a Google Chat connection that delivers no clicks (Pub/Sub), the request is announced without buttons; decide it on the Approvals page. Where approving would not let the person in (an Admins-only or Locked conversation that does not name them, or one that excludes them), they get the plain refusal and no card; a Locked conversation also refuses administrators it does not name.

## Conversation access policies

Use **Conversations → [conversation] → Access**, or the conversation's **Settings** in Slack, Microsoft Teams or Google Chat.

| Policy | Who can start runs |
| --- | --- |
| Approved members | Admins and approved users participating in the conversation, unless excluded there |
| Admins only | Admins, plus approved users named as members of the conversation |
| Locked — named members only | Only the admins and approved users named as members of the conversation |

**Named members** are admins and approved users that a conversation admits whatever its policy: the way into an admins-only or locked conversation. Naming a person who is not an approved user admits nobody, and the settings surfaces do not let you select such a person. A policy only narrows; it never admits someone who is not approved. A conversation still stored with the retired *Everyone* policy reads as **Approved members**.

The default for newly registered channels is **Approved members** unless the administrator changes **Settings → Access & security → Default channel access**. Changing this default does not rewrite existing channels.

Each admitted person uses the conversation's effective settings; admin-only privileges are still checked against their own identity.

## Delegate conversation management

The conversation management policy offers **admins**, **members**, or a **custom** list of managers. Its default is admins. The members option allows approved members to manage the settings covered by that policy; a custom list names specific managers. Gateway admins retain management access.

1. Choose the narrowest conversation use policy that fits the team.
2. Name members only where an admins-only or locked conversation needs them.
3. Choose who manages that conversation's Access settings.
4. Review **Who can change the model/runtime in channels** separately. Its default is **Org admins only**.
5. Verify with an approved member and, where appropriate, an account that is not approved (it should be refused and an approval card posted).

## Effects and boundaries

User and access changes are checked on subsequent admissions; no daemon restart is needed. Changing a user's role does not change the container mounts by itself. Admin mode, host-home access, and an explicit `/sudo` thread are separate controls.

A trusted automation app also needs the required author approval and a real bot mention outside DMs; adding its ID under **Trusted bot apps** does not bypass authorization.

See [Permissions](/docs/features/permissions), [Approvals](/docs/features/approvals), [Sudo threads](/docs/features/sudo-threads), and [Model defaults](/docs/configuration/model-defaults).
