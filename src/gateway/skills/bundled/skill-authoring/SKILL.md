---
name: skill-authoring
description: >-
  Create a new reusable skill, update one you authored, or propose a change to a shared skill
  from this conversation using the gateway's skill tools. Use when someone asks to "save this as
  a skill", "turn this procedure into a skill", "add a skill to the library", "improve the X
  skill", or when a task has become a repeatable procedure worth keeping.
category: Skills
version: 1.2.2
tags:
  - skills
  - authoring
---

# Authoring skills

Skills are folders with a `SKILL.md` (YAML frontmatter + Markdown body) plus optional
`references/`, `scripts/` and `assets/` files. The gateway keeps them in its gateway catalog and
materializes them into every conversation that is granted them — Claude and Codex both discover
them natively by their frontmatter `name` and `description`.

## Where agents must save skills

Create and grant skills through the ChannelGate catalog using the `skill` tool (action `create`) and `skill_grants`. Do not install active skills by writing directly into `.claude/skills`, `.agents/skills`, or engine HOME skill folders: gateway reconciliation replaces managed copies and archives unmanaged workspace entries, and a HOME skill folder (`~/.claude/skills`, `~/.codex/skills`, `~/.agents/skills`) is not a catalog skill at all. An on-disk export is only an export, not a durable active channel skill. This rule overrides a generic skill creator's local-folder default.

If a skill was written into the workspace skill folder anyway, the next turn says it was moved aside and leads with a gateway note naming it. Writing to disk is still wrong; this is the recovery: when the person wants it, save it with `skill` action `create` and `from_displaced: "<name>"` instead of `files` (exactly one of the two). The gateway reads the moved copy itself without following any link (symbolic links in it are skipped and named, as is a nested folder that is a skill of its own), and the create then takes the ordinary path (the default scope and the personal and organization rules, promotion requests, and the ROI question first). The moved copy stays, so a refused create can be retried. An unknown name is refused with up to 10 names moved out of this conversation's skill folder, newest first.

Repository-synced skills can be used read-only without a write token. To create or modify a skill in an external source repository, first verify that an available token or authenticated connection has write access to that exact repository and tracked branch. A token name or successful read does not prove write access. Only then edit, commit, push and sync the source; verify the effective revision. Without write access, treat the source as read-only and create any additions as a catalog companion skill. Do not add an external repository as the writable home for a new skill unless write access is established. Never request or paste a token in chat; use the gateway secret/connection flow. Do not bypass this by editing materialized files or pinning a catalog override.

## The SKILL.md contract

```markdown
---
name: customer-record            # short, unique, what the model calls it
description: >-                  # WHEN to use it — this text is always in context, keep it sharp
  Load, create or update a Makeitfuture customer record. Use whenever a task names a customer,
  deal or account by name and needs its ids, owners or history.
category: Sales                  # used by channel templates (Development, Sales, Marketing, …)
version: 1.0.0
tags: [crm, hubspot]
requires: [makeitfuture-organization]   # other catalog skills this one loads (auto-granted with it)
allowed-tools: Read Grep         # optional: tools the skill needs
model: sonnet                    # optional: the model this skill works best with (engine derived)
---

# Customer record

Step-by-step instructions. Keep the body focused; put long material in `references/*.md` and
point to it ("read `references/ids.md` for the field map").
```

`model:` is optional and only worth setting when the skill clearly runs better or cheaper on a
particular model (email triage on a small fast model, deck generation on the strongest one). Any
model one of the gateway's engines knows (`sonnet`, `claude-opus-5-5`, `gpt-6.1-sol`, …) works;
don't name an engine, it follows from the model. When a conversation allows skill engine/model
swapping, using the skill resumes the same session on that model (or delegates to a background
agent on the other engine); otherwise the line is simply ignored. The `skill` actions `create`
and `update` take a `model` argument that writes this line for you — ask the user only when
they mentioned a model or a cost/quality preference; never add one unprompted.

## ROI: ask before creating

Every skill can carry two ROI inputs that feed the ROI board (Activity → ROI): how many
**minutes of manual work one successful use saves**, and the **hourly rate** (USD) of that work.
They are gateway metadata, not `SKILL.md` frontmatter — pass them to `skill` action `create` /
`update` as `roi_minutes_saved` and `roi_hourly_rate`; `skill_catalog` action `info` shows them.

Before calling `skill` action `create`, ask the user once, together with any other open question, and end
the turn to wait for the answer:
"How many minutes does one use of this skill save, and at what hourly rate? (Leave the rate blank
to use the gateway's default rate.)" Propose an estimate from the procedure when they are unsure.
Skip the question only when the request already gave the numbers or said to skip ROI. A request
to create the skill is not an answer: do not create first and ask afterwards. If they decline or
don't know, create the skill without the inputs. Never invent numbers
the user did not give or confirm. Later, `skill` action `update` with only the ROI arguments changes them
without a new revision (0 clears a value; an omitted one is kept). Whoever may edit a skill may set
its ROI; for an organization skill that is an admin, also for synced skills nobody edits in place.

Rules for a description that actually fires:
- Say the **trigger** ("Use when …", "Use whenever a request mentions …"), not just the topic.
- Name the concrete nouns people use (product names, file types, verbs).
- One or two sentences; the body carries the detail.

## Tools

- `skill_catalog` actions `list` / `file` — see what already exists before writing a duplicate.
  Read a skill's `SKILL.md` and references with action `file` (`skill`, `file`).
- `skill` action `create` — add a new skill with its files. Omit `scope`: in a channel it becomes a
  **channel skill** (active here, any member may edit or deactivate it); in a DM, the
  requester's personal skill. `personal: true` keeps it private to the requester. Pass `scope: "organization"` only when the user explicitly asked
  for an organization-level skill (an admin's lands in the shared library at once; anyone else's
  starts as a channel skill with a promotion request for an admin).
  Pass `roi_minutes_saved` / `roi_hourly_rate` when the user gave them.
- `skill` action `update` — new revision. Personal: its author; channel: any member of that channel;
  organization: an admin (a non-admin's edit is filed as a proposal automatically). ROI inputs
  alone change no files.
- A skill whose source this gateway cannot write to (bundled, another repository, a host folder,
  a peer gateway) is not edited in place: create a **companion skill** that lists the original
  under `requires:` and carries the extra references.
- `skill_proposals` action `propose` — ask for a change you cannot make yourself, with a `note`:
  `kind` change (the changed files), feedback, promote, delete, or template. A change or feedback
  for another channel's skill is decided by that channel's members (or an admin); everything else
  by an admin.
- `skill_grants` action `show` — what is active here, what it costs in context, and what is missing.

## Workflow

1. Check for an existing skill (`skill_catalog` action `list` with a `query`). Prefer improving one over cloning it.
2. Draft `SKILL.md` first; test the trigger by asking yourself which requests should load it.
   Ask the ROI question (minutes saved per use, hourly rate) unless the user already answered it,
   and wait for the reply before step 3.
3. For `skill` action `create`, pass every file in the initial package, including `SKILL.md`.
   For action `update`, pass only changed or new files; files you omit are retained. To delete
   a file, name it explicitly in `remove` — omission is not deletion. For example, updating only
   `SKILL.md` keeps an existing `references/ids.md` unchanged.
   For a `skill_proposals` `propose` of kind `change`, pass the changed or new files plus a note;
   approval merges them with the existing package. The proposal tool has no file-removal argument.
   Each resulting revision stores the complete folder; partial input does not replace prior
   revisions or discard unspecified files.
4. Personal and channel skills need no approval — when the user asked for the skill, create or
   update it without asking for confirmation (the ROI question of step 2 is still asked first). Then tell the conversation what was created or changed and
   where it applies. If a proposal was filed, say that an admin has to approve it before it
   becomes active.

Never put secrets, tokens, or personal data in a skill. Scripts run with the channel's normal
permissions only.
