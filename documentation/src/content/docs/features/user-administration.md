---
title: User administration
description: Approve people, assign administrator roles, manage preferences, and inspect masked account configuration.
---

The **Users** page manages people known to the gateway. Approval allows a person to pass user admission, while administrator status grants gateway control authority. Conversation access policies still determine where ordinary users may participate.

## Find and edit a person

Search by name, user ID, visible role, reminder preference, or configured connector status. The search operates on the masked representation, not secret values. Open the person's drawer to edit approval, administrator status, quiet-thread reminders, and supported personal configuration.

A person being approved does not give them access to the admin web interface; a dashboard session is linked to an existing gateway administrator user.

A person who is not approved and mentions the bot in a channel gets a card there, **Approve *name* as a ChannelGate user?**, which only an organization administrator can decide (also from the **Approvals** page). Approving it is the same change, with the same `user_approved` audit event, as approving the person here; un-approving here records `user_unapproved`. There are no per-channel guests: a person must be approved to talk to the agent anywhere.

## Personal configuration

Users can have personal Composio tokens, environment variables, and personal grants. Listings show credential presence and masked suffixes. Blank credential fields retain the current value; removal uses the explicit clear action.

When investigating a connector issue, confirm both the intended identity and the connected service account. An account marker does not prove that a particular provider connection is active.

## Reminders and defaults

New users capture the organization quiet-thread reminder default, which is off unless an administrator enables it. Individuals can change their preference in Slack App Home or with `/my reminders` on any chat system. Applying the default to all existing users deliberately replaces their stored preferences.

## Practical workflow

For a new team member, verify their identity, approve access, grant the appropriate conversation access, and keep the administrator role off unless they need gateway administration. Then have them send a bounded test in the intended conversation.

Do not approve an integration bot as though trust alone were sufficient; [trusted bot triggers](/docs/features/trusted-bot-triggers) also need an allowed integration identity and a real bot mention.

## Related guides

- [Access and users](/docs/configuration/access-and-users)
- [Quiet-thread nudges](/docs/features/quiet-thread-nudges)
- [Connected accounts](/docs/features/connected-accounts)
