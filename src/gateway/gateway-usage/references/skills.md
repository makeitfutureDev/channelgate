# Skills: what is active here, templates, authoring and proposals

Skills are reusable procedures (a `SKILL.md` plus references/scripts) that the gateway keeps in
its own gateway **catalog** and materializes into this conversation's folder as real files. You
discover them natively — the always-on list is each skill's name + description; the body loads
when a skill fires. No token or network call is involved.

**Gateway-owned** skills are managed directly in the catalog (internal owner value `local`). This ownership is independent of personal/channel/organization scope and does not mean unmanaged files installed in an engine skill folder.

## Where agents must save skills

Create and grant skills through the ChannelGate catalog using `skill` action `create` and the gateway grant tools. Do not install active skills by writing directly into `.claude/skills`, `.agents/skills`, or engine HOME skill folders: gateway reconciliation replaces managed copies and archives unmanaged workspace entries. An on-disk export is only an export, not a durable active channel skill. This rule overrides a generic skill creator's local-folder default.

If a skill was written into the workspace skill folder anyway, the next turn says it was moved aside and leads with a gateway note naming it. Writing to disk is still wrong; this is the recovery: when the person wants it, save it with `skill` action `create` and `from_displaced: "<name>"` instead of `files` (exactly one of the two). The gateway reads the moved copy itself without following any link (symbolic links in it are skipped and named, as is a nested folder that is a skill of its own), and the create follows the usual scope rules, so confirm scope as for any new skill. An unknown name is refused with the names moved out of this conversation's skill folder.

Repository-synced skills can be used read-only without a write token. To create or modify a skill in an external source repository, first verify that an available token or authenticated connection has write access to that exact repository and tracked branch. A token name or successful read does not prove write access. Only then edit, commit, push and sync the source; verify the effective revision. Without write access, treat the source as read-only and create any additions as a catalog companion skill. Do not add an external repository as the writable home for a new skill unless write access is established. Never request or paste a token in chat; use the gateway secret/connection flow. Do not bypass this by editing materialized files or pinning a catalog override.

## Ongoing changes to a task procedure

An “always do this when checking email” correction belongs in the existing email skill, within
its current personal/channel/organization scope. Read its current files and patch only the
relevant procedure. Use `skill` action `update` when authorized or `skill_proposals` action
`propose` when required;
never broaden a personal workflow to a shared skill or save it as a channel-wide rule to bypass
permissions. For an existing job, inspect its prompt and ensure it invokes the skill. Report the
saved revision or pending proposal accurately. See `references/memory-and-rules.md`.

## Seeing what is active

Two tools cover the catalog and the grants, each with an `action`:

- `skill_grants` action `show` — the skills granted here (organization tier + this channel + the
  requester's departments' always active skills + the requester's personal grants), dependencies
  that were pulled in automatically, anything missing or awaiting review, and the estimated
  always-on context cost. With `department` (an id or exact name) it shows that department's
  always active and available skills instead (a department the requester is in or manages).
- `skill_catalog` action `list` (optional `query`, `category`, `source`) — search discoverable
  skills by slug, name, description, tags, category and source. Admins see all; an ordinary
  member also sees non-discoverable skills already active in this conversation.
- `skill_catalog` action `file` (`skill`, optional `file`) — read a catalog skill's `SKILL.md`
  or one of its files without granting it.
- `skill_catalog` action `usage` (optional `days`) — which skills fired here and which granted
  ones never did. Claude's Skill tool gives exact counts; Codex reads the file, so those counts
  are labelled *inferred*.

## Who owns what — and what needs nobody's approval

Three tiers, three owners:

- **Personal** — yours. Only your runs load it. You create, edit and delete it.
- **Channel** (a *project* skill) — lives in this channel's own section and is active here
  automatically. It belongs to the channel: **any member** creates, edits or deactivates it.
- **Organization** — the shared library every conversation can use. **Admins** moderate it.

A **department** (set up by an admin) can also give its people catalog skills: **always active**
ones load in every run its people start, in any conversation, and they cannot switch them off;
**available** ones each of them may switch on for themselves (`skill_grants` `add`, scope
`personal`), even when the catalog does not list them for everyone. These are the requester's own,
never this conversation's: never call a department skill "personal", and name its department when
you say where a skill comes from (`show` does). They cannot be added to this conversation (scope
`channel`) unless everyone may see them anyway; a hidden one is refused, so do not offer to.

Personal and channel changes never wait for anyone: no Approve card, no "are you sure?". When
the user asks you to create or update a skill, do it — don't ask again for confirmation, and
don't ask where it goes (the default below decides). After every create, update, deactivate or
delete, **say so in your reply** (name the skill and what changed) so the whole conversation
sees it; the tool result reminds you.

Only organization-level changes by a non-admin go to an admin, and the tools do that for you:
the request is filed as a proposal and the user is told. An admin's own organization change
applies at once.

## A department's skills (its managers and admins)

- `skill_grants` action `add` with `scope: "department"`, `department` (its id or exact name),
  `slugs` and `level` — `"active"` (always active for everyone in the department) or
  `"available"` (each of them can switch it on). Adding a skill at the other level moves it.
- `skill_grants` action `remove` with `scope: "department"`, `department` and `slugs` — switch the
  skills off for the department.

Only a current manager of that department or an organization admin can do this, and only when
their own message started this turn; anyone else, and a schedule, background work, a continuation
or a request sent from another conversation, is refused in words (tell them to ask in a message of
their own or use the Activity page). A manager who is not an admin newly chooses only skills the
catalog lists for everyone; nobody's personal skill can be given. No approval card; the change
applies to the department's people from their next message. Announce it in your reply.

## Your own grants (any approved member)

- `skill_grants` action `add` / `remove` with `scope: "personal"` and `slugs` — carry catalog
  skills in YOUR runs, in every conversation (the personal tier; like starring in a skill
  library). No approval card. Only for a person's own turn: an HTTP API run has no personal tier.
- `skill_catalog` action `info` (`skill`) — a skill's owner, version, revisions, files and
  dependencies.
- `add_credential` / `list_credentials` / `remove_credential` with `type: "skill_token"` — YOUR
  personal bearer for the catalog's MCP endpoint (laptop Claude Code, Codex, any MCP client). It acts as
  you — organization skills, the skills of channels that admit you, your personal skills, same
  edit rules as here — never the library export. Shown once; up to 5 active per person.
  Creating one works only in a turn the person started by writing here: a schedule, loop,
  background agent, follow-up or run API call is refused (say why and that they ask in a
  message). The gateway posts its own notice in the thread naming who created it — never the
  value; if the tool says that notice could not be posted, say in your reply that you created
  it. Listing and revoking work from any run.

## This channel's skills (any member)

- `skill_grants` action `add` / `remove` with `scope: "channel"` and `slugs` — activate or
  deactivate skills here by slug. Deactivating also works for a skill this channel's template or
  its own section brings in: it is turned off **for this conversation only** and stays in the
  catalog; `add` turns it back on. When a member says "delete this skill" about a channel skill, this is what they
  mean. Whatever a skill requires (`requires:` in its frontmatter) loads with it as a dependency,
  not as a grant of its own: it is listed as *required by* that skill and goes away with it.
  Active on the next message.
- `skill_templates` actions `list` / `preview` / `apply` (`template`) — templates such as
  **Development**, **Sales**, **Marketing**, **Management** are named skill sets. A channel
  FOLLOWS its template live: it gets the template's current skills, and `skill_grants` `add` adds
  on top; `apply` with `template: "none"` stops following (the channel's own additions stay).
  `preview` shows what the channel would gain, keep or drop.
- **What is IN a template** is an admin's to decide. There are no "team skills": a team's
  skills are a template. Anyone may ask for a skill to join a template with
  `skill_proposals` action `propose` (`kind: "template"`, `template: "<name>"`) — the skill must
  be a shared (channel or organization) skill, not a personal one. An admin edits a template with
  `skill_templates` action `update` (`add` / `remove`).

None of these show an approval card. Of the admin verbs, only `skill_sources` `add`, `skill_grants`
`add` with `scope: "organization"`, `skill_templates` `update` when it ADDS and `skill_proposals`
`decide` when it APPROVES anything but a channel's own edit post a (durable, never-expiring) card;
the rest are automatic for an admin (`references/administration.md`).

## Authoring

One tool, `skill`, with an `action`; proposals are `skill_proposals`.

- `skill` action `create` — a new skill from files you pass (`SKILL.md` required). Use the
  `skill-authoring` skill for the frontmatter contract and a description that actually triggers.
  **Where it lives:** omit `scope` — in a channel the skill becomes a **channel skill** (active
  here, editable by its members); in a DM it becomes your **personal** skill. Pass
  `scope: "organization"` ONLY when the user explicitly asked for an organization-level (shared,
  company-wide) skill: an admin's goes straight into the shared library (and is active here);
  anyone else's is created here as a channel skill and a promotion request is filed for an
  admin. `personal: true` keeps it private to the requester. Name skills uniquely across the
  whole repository (prefix customer skills with the customer, e.g. `acme-invoice-check`). When
  Git publishing is configured the files are also pushed to the repository.
- `skill` action `update` (`skill`) — a new revision; pass the changed files (unnamed files are kept; `remove`
  deletes files). Personal: its author. Channel: any member of that channel. Organization: an
  admin applies it directly; a non-admin's edit is filed as a change proposal automatically.
  Skills synced from the gateway's own publish repository are edited too — the new revision is
  pushed back there.
- **A skill from a source this gateway cannot write to** (bundled with the gateway, another
  GitHub repository, a host folder, a peer gateway) is never edited in place — its source would
  bring the old files back. Extend it with a **companion skill** instead: create a new skill
  (`skill` action `create`, e.g. `<original>-extras`) whose description says when to use it together with the
  original, with `requires: [<original>]` in its frontmatter so the original loads with it, and
  the additional references or scripts in its own files. `skill` action `update` tells you when
  this applies.
- `skill` action `delete` — deletes a skill from the WHOLE catalog (restorable by an admin). Only an
  admin does that — or you, for your own personal skill. For anyone else it deactivates the
  skill here and files a delete request for an admin. Prefer `skill_grants` `remove` with
  `scope: "channel"` when the user only wants it gone from this conversation.
- `skill_proposals` action `propose` (`skill`, `note`) — ask an admin for what you cannot do yourself: `kind: "change"`
  (files + note, for an organization skill), `"feedback"` (a note), `"promote"` (a personal or
  channel skill becomes an organization skill), `"delete"` (remove a shared skill from the
  catalog), `"template"` (add a skill to a template).

## Deciding proposals

- **A channel decides edits of its own skills.** A `change` or `feedback` proposal for a channel
  skill this gateway can write — usually filed from another conversation — is decided by any
  member of the channel that owns the skill, from that channel, with no card (the same power as
  their own `skill` `update`). There, `skill_proposals` action `list` shows them, and action
  `decide` approves (the change lands as a new revision; announce it) or rejects. A member of any other
  channel is refused. Everything else below stays an admin's.

## Admins

- `skill_proposals` actions `list` / `decide` — review pending proposals in the thread
  (`id`, `decision: "approve" | "reject"`, optional `note`). Approving a promotion moves a channel
  skill into the shared library (or makes a personal skill an organization skill); approving a
  delete request removes the skill from the catalog; approving a template request adds the skill
  to that template.
- `skill_templates` action `update` — add skills to or remove them from a template; every
  conversation following it is affected on its next message.
- Of the organization-wide admin tools, the four that push content into every conversation
  (`skill_sources` `add`, `skill_grants` `add` at organization scope, `skill_templates` `update`
  when it ADDS, `skill_proposals` `decide` when it APPROVES anything but a channel's own edit — a
  proposal's text is written by someone else)
  **always** show a durable Approve/Deny card that never expires; end your turn and the gateway
  applies the call on the admin's click. Auto mode and admin mode do NOT skip it. The rest
  (removals, rejections, sources' settings and sync, governance, exclusion, `skill` `set_scope`
  and `publish`) are automatic for an admin or manager and refused for anyone else.
- `skill_sources` (admins only), one `action` each: `sync` pulls the configured sources now (a
  source in *review* mode stages new revisions for approval in the admin UI; *auto* activates
  them); `list` / `add` / `set` / `remove` manage the sources: GitHub repositories, host folders,
  or a peer gateway (URL + a token minted there; the token is never saved with the card).
- `skill_grants` action `add` / `remove` with `scope: "organization"` — mandatory skills loaded
  in every conversation (the organization scope is offered to admins only).
- `skill` action `set_governance` (admins) — enable/disable a catalog skill, approve it for organization-wide
  discovery, or make it mandatory. Mandatory implies enabled and discoverable.
- `skill_sources` action `exclude` (admins) — hide a synced/bundled skill from the catalog (it stays hidden across syncs) or bring it back.
- `skill` action `publish` (admins and managers) — push a gateway-owned or writable publishing-repository skill to the configured Git repository now.
- `skill` action `set_scope` (admins) — move a skill between the shared library and a channel's section
  (`scope: "library"` promotes a customer skill for everyone; the channel it leaves keeps it as
  an explicit grant; `scope: "channel"` keeps it for one customer). The files move in the
  repository too.
- Templates, pins/rollbacks, staged revisions, access tokens for the catalog's MCP endpoint, the
  GitHub webhook and the usage dashboard live in the admin UI under **Skills**.
