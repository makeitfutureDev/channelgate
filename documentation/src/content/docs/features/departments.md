---
title: Departments
description: Group people into departments with managers and members.
---

The **Departments** page of the admin dashboard, right after **Users**, groups the gateway's people into named departments. Each department has **managers** and **members**: every person in it is one or the other, a manager counts as one of the department's people too, and a person may belong to several departments. People are chosen the same way whichever chat system their account is on.

Today a department is a record of who belongs where. Department skills and a manager's access to the department's connected accounts build on it in later releases.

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

## Audit

Every change appears among the administrator events of **Activity**: `department_created`, `department_renamed`, `department_deleted` and `department_people_changed` (which people were added to or removed from each list). Each names the administrator and carries IDs and names only.

## Related guides

- [User administration](/docs/features/user-administration)
- [Activity and audit](/docs/features/activity-and-audit)
- [Admin dashboard](/docs/features/admin-dashboard)
