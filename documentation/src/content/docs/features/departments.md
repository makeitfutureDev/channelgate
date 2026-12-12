---
title: Departments
description: Group people into departments with managers and members.
---

The **Departments** page of the admin dashboard, right after **Users**, groups the gateway's people into named departments. Each department has **managers** and **members**: every person in it is one or the other, a manager counts as one of the department's people too, and a person may belong to several departments. People are chosen the same way whichever chat system their account is on.

A department's managers can read the connected accounts of its people (see below). Department skills build on it in a later release.

## Create and staff a department

1. Open **Departments** and choose **+ Add department**. Type a name (up to 80 characters; names are unique regardless of upper and lower case) and press **Add**. The new department's editor opens beside the list.
2. Under **Managers** and **Members**, search the user directory by name or user ID and pick people with the pointer or the keyboard. An account on another chat system shows that chat system's name next to the person, so two accounts of the same person can be told apart.
3. Choose **Save people**. Someone picked in both lists is saved as a manager.

Only approved users and administrators can be added. A person who later loses their approval stays in the department, marked **not approved** in the list and named in the editor, and the department gives them nothing until they are approved again. Remove them, or approve them on the [Users](/docs/features/user-administration) page.

## Rename, search and delete

- **Rename** changes the name in place; a name already in use is refused.
- The search box above the list matches department names and the names and IDs of their people.
- **Delete department** asks first, naming the department and how many managers and members lose their place in it. The people remain users of the gateway; only their membership of that department is removed.

## Linked accounts

When an administrator has linked a person's accounts on several chat systems (on the Users page), the department applies to the person: being named under any of their accounts counts, as long as the account in use is approved. Two accounts of the same person never count as a manager and a member of each other.

## A manager reads the department's connected accounts

With Composio in SDK mode, a department's manager can have a script read the connected accounts of the department's people — for example a daily report on everyone's email — in any conversation, from a message or from their own schedule or background agent. Ask in plain words ("summarise my department's unread emails"); the agent writes a script that uses the gateway's Composio script relay, which lists the departments you manage and their people and reads each person's accounts.

- **Read only.** Only tools Composio marks as read only, and whose name names no change (send, create, delete, label, mark, share, move, …), can run on a person's account. Anything else is refused.
- **Checked on every call.** You must manage a department the person is in, and both of you must be approved, at that moment: a removed role stops the next call, even in a running script. Your own accounts are read with your own identity, not through the department.
- **Not while someone else is working.** A call is refused while another person's work is running in the same conversation.
- **Not for unverified runs.** Runs started through the run API, by another channel's agent or by an automated chat-system event cannot use it.
- **The people are not notified.** Every read and every refused attempt is recorded in the audit log (see below).
- A person whose account is on a chat system the conversation cannot name for Composio (a Slack account read from a Microsoft Teams or Google Chat conversation, or a Google Chat account the gateway has not seen send a message yet) is skipped with a reason.

## Audit

Every change appears among the administrator events of **Activity**: `department_created`, `department_renamed`, `department_deleted` and `department_people_changed` (which people were added to or removed from each list). Each names the administrator and carries IDs and names only.

A manager's reads appear there too: `department_account_read` (the manager, the person, the department, the tool and whether it succeeded) and `department_account_refused` (the same, with the reason class). They never contain what was read or the arguments of the call.

## Related guides

- [User administration](/docs/features/user-administration)
- [Activity and audit](/docs/features/activity-and-audit)
- [Admin dashboard](/docs/features/admin-dashboard)
- [Composio SDK](/docs/features/composio-sdk)
