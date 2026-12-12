---
title: Departments
description: Group people into departments with managers and members, and give them skills.
---

The **Departments** page of the admin dashboard, right after **Users**, groups the gateway's people into named departments. Each department has **managers** and **members**: every person in it is one or the other, a manager counts as one of the department's people too, and a person may belong to several departments. People are chosen the same way whichever chat system their account is on.

A department gives its people **department skills**, chosen by its managers. A manager's access to the department's connected accounts builds on it in a later release.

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

## Audit

Every change appears among the administrator events of **Activity**: `department_created`, `department_renamed`, `department_deleted`, `department_people_changed` (which people were added to or removed from each list) and `department_skills_changed` (which skills became always active or available, or were switched off). Each names who made the change and carries IDs and names only.

## Related guides

- [Skill grants and dependencies](/docs/features/skill-grants)
- [User administration](/docs/features/user-administration)
- [Activity and audit](/docs/features/activity-and-audit)
- [Admin dashboard](/docs/features/admin-dashboard)
