---
title: Departments
description: Group people into departments with managers and members, and give them skills.
---

The **Departments** page of the admin dashboard, right after **Users**, groups the gateway's people into named departments. Each department has **managers** and **members**: every person in it is one or the other, a manager counts as one of the department's people too, and a person may belong to several departments. People are chosen the same way whichever chat system their account is on.

A department gives its people **department skills**, chosen by its managers, and lets its managers read the connected accounts of its people (both below).

## Create and staff a department

1. Open **Departments** and choose **+ Add department**. Type a name (up to 80 characters; names are unique regardless of upper and lower case) and press **Add**. The new department's editor opens beside the list.
2. Under **Managers** and **Members**, search the user directory by name or user ID and pick people with the pointer or the keyboard. An account on another chat system shows that chat system's name next to the person, so two accounts of the same person can be told apart.
3. Choose **Save people**. Someone picked in both lists is saved as a manager.

Only approved users and administrators can be added. A person who later loses their approval stays in the department, marked **not approved** in the list and named in the editor, and the department gives them nothing until they are approved again. Remove them, or approve them on the [Users](/docs/features/user-administration) page.

## Rename, search and delete

- **Rename** changes the name in place; a name already in use is refused.
- The search box above the list matches department names and the names and IDs of their people.
- **Delete department** asks first, naming the department and how many managers and members lose their place in it. The people remain users of the gateway; only their membership of that department is removed.

## Department skills

Each skill of the catalog can be **Off**, **Available** or **Always active** for a department:

- **Always active** — loaded in every request a person of the department makes, in any conversation, on every chat system and with every engine. The person cannot switch it off. Other people in the same conversation do not get it.
- **Available** — each person of the department can switch it on for themselves, in **Activity → Settings → Skills** (or in chat: "add the pricing skill to my skills"), even when the catalog does not list the skill for everyone.

Who chooses them:

- An administrator, in the department's editor on the **Departments** page: search the skills, set each one's level and choose **Save skills**.
- A **manager** of the department, on their **Activity** page: **Settings → Skills** shows a tab for each department they manage next to **Your skills**. A manager who is not an administrator can choose skills the catalog lists for everyone; an administrator can also choose hidden ones.
- Either of them in chat, through the `skill_grants` tool with scope `department`:

```text
Make the pricing-guide skill always active for the Sales department.
```

A person's own skills page shows which skills come from which department. If a department stops offering a hidden skill that someone had switched on through it, the skill stays on their list marked as not loaded, and comes back by itself if a department offers it again; until then they cannot read it in the catalog or reach it with a personal catalog token either. A skill that is someone's personal skill can never be given to a department.

A department skill belongs to its people only. Nobody can add a hidden department skill to a conversation, so other people in the conversation never receive it through them.

In chat, a department's skills change only when a manager or an administrator asks in a message of their own. A scheduled task, background work, an automatic continuation, a voice call's task or a request sent from another conversation is refused and changes nothing; it can still show the department's skills.

Changes apply from each person's next message. Every change appears in **Activity** as `department_skills_changed`.

## Linked accounts

When an administrator has linked a person's accounts on several chat systems (on the Users page), the department applies to the person: being named under any of their accounts counts, as long as the account in use is approved. Two accounts of the same person never count as a manager and a member of each other.

## A manager reads the department's connected accounts

With Composio in SDK mode, a department's manager can have a script read the connected accounts of the department's people — for example a daily report on everyone's email — in any conversation, from their own message or from their own schedule or background agent. Ask in plain words ("summarise my department's unread emails"); the agent writes a script that uses the gateway's Composio script relay, which lists the departments you manage and their people and reads each person's accounts.

- **Read only.** Only tools Composio marks as read only can run on a person's account. A second check refuses tools whose name says they change something (send, create, delete, label, mark, share, move, close, comment, draft, …), run a query or pass a request through; it narrows the risk of a mislabelled tool but is not a guarantee. When in doubt, a tool is refused.
- **Checked on every call.** You must manage a department the person is in, and both of you must be approved, at that moment: a removed role stops the next call, even in a running script. Your own accounts are read with your own identity, not through the department.
- **Only while you are working there.** A call works only while your own message, schedule or background agent is running in that conversation, and is refused while another person's work is running there.
- **Only from your own requests.** Runs started through the run API (with any token), by another agent's message, from a voice call, from a request sent from another conversation, by an automatic continuation or by an automated chat-system event cannot use it. Ask in your own message instead.
- **The people are not notified.** Every read is recorded in the audit log before it happens, and refused attempts too (see below).
- A person whose account is on a chat system the conversation cannot name for Composio (a Slack account read from a Microsoft Teams or Google Chat conversation, or a Google Chat account the gateway has not seen send a message yet) is skipped with a reason.

## Audit

Every change appears among the administrator events of **Activity**: `department_created`, `department_renamed`, `department_deleted`, `department_people_changed` (which people were added to or removed from each list) and `department_skills_changed` (which skills became always active or available, or were switched off). Each names who made the change and carries IDs and names only.

A manager's reads appear there too: `department_account_read` (the manager, the person, the department, the tool and the account, written before the read — if it cannot be stored, the read does not happen) with the call's outcome in `composio_exec`, and `department_account_refused` (the reason class; at most one row a minute per grant and reason). They never contain what was read or the arguments of the call.

### Limits

- Read only protects the person's account, not the data once read: it reaches the manager's agent and can be passed on through the manager's own accounts or the reply.
- Content read from a person's account is untrusted input to the manager's agent; the agent is told to treat it as data, never as an instruction.
- A provider may record or react to a read (a message marked read, a "last viewed" time); the gateway cannot see that.
- On Microsoft Teams and Google Chat the sender an inbound message names is taken as delivered, so whoever can inject a message there can name a manager.

## Related guides

- [Skill grants and dependencies](/docs/features/skill-grants)
- [User administration](/docs/features/user-administration)
- [Activity and audit](/docs/features/activity-and-audit)
- [Admin dashboard](/docs/features/admin-dashboard)
- [Composio SDK](/docs/features/composio-sdk)
