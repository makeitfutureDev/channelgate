# MCP identities and skills

## MCP configuration and identities

Every non-clean run receives the channel-scoped `gateway` control MCP. It acts as the bot and owns
current-conversation operations such as memory, schedules, progress, approvals, the chat system's
native rich replies (tables, charts, snippets, Lists where it has them), file retrieval, and
channel administration. Its tools are listed per caller: a member sees only the actions they may
use, and a retired tool name is refused with the call to use now.

Personal direct Gmail connections are also available when the administrator configured Google
OAuth and the requester signed in through Activity → Settings → Connections. Each appears as
`my-gmail-<connection id>`; its server instructions identify the account and alias. These act as
the requester, independently of Composio. Use them for an explicitly requested direct Gmail
connection and never substitute a shared or Composio account silently. Read-only access is
enforced by the daemon and Google scopes. Google may ask the exact owner to respond on their
Connections page; Auto and Admin mode do not answer that form. See `docs/GMAIL-CONNECTIONS.md`
in the ChannelGate repository for operator setup, token refresh, and limitations.

Composio apps come from two deliberately distinct identities when configured:

- `composio-user`: the active requester's personal account — “my inbox/calendar/account”.
- `composio-agent`: the shared agent account — “your/the agent's/team account”. Its credential is
  the conversation's own token only: there is no organization-wide default, so a conversation
  without one has no shared identity. DMs do not receive this shared identity.

Personal and SDK provisioning modes preserve this semantic split. Pronouns select the identity;
for a named account, inspect connection aliases. Unrestricted reads and searches may use either
or both identities without asking which account. Explicit account and record restrictions remain
binding. Writes, sends and other state changes require the intended identity and connected
account: reuse an established choice, or ask which account before mutating if still unresolved.
Independent authorized reads can continue while waiting; a read does not select the writing
account. Never substitute or silently fall back against an explicit identity restriction.

The MCP server ids are hyphenated, but harness registries may expose callable prefixes with
normalized underscores (`mcp__composio_user__*` / `mcp__composio_agent__*`). Determine presence by
the semantic server identity and `COMPOSIO_*` tool suffix, not by matching only one spelling.
Before declaring an app unavailable, use the selected identity's `COMPOSIO_SEARCH_TOOLS` and read
`toolkit_connection_statuses[].has_active_connection` together with that entry's `accounts[]`
aliases. That search call is the only side-effect-free existence check, and it answers both a
named-app question and a broad inventory. `COMPOSIO_MANAGE_CONNECTIONS` with `action: "list"` must
never be used for discovery or inventory: on a toolkit with no connection on that identity it
creates a pending authorization (`status: "initiated"`) instead of reporting nothing, so it is
reserved for a toolkit the search tool already shows as connected there, or for a connection the
user explicitly asked for. An inventory request never authorizes initiating connections.

Running code against connections has two paths (detail: `gateway-usage` →
`references/composio-scripts.md`). Composio's remote Workbench works with either injected identity
and needs no key in the container. In **SDK mode** a script in the channel container uses the
gateway's **Composio script relay** — no key at all: each turn gets a short-lived grant file (named
in its prompt) and the daemon executes every call with the organization key, as exactly the
requester's (`identity: "user"`) or the channel's (`"agent"`) SDK identity, with the allowed-apps
policy, account ownership and the membership approval card enforced. An organization admin's run
in an Admin-mode channel may also pass any `userId` in the organization project (re-checked live
per call). In **Personal mode** a local script still needs a Composio **project API key** stored
as a channel or personal secret (hidden, approved for `backend.composio.dev`). The gateway's own
Personal-mode tokens and its SDK-mode organization key stay daemon-side and are never exposed to a
container. A project key can act as any user id in
its project, so it is admin-level: keep it personal or in an admin-only conversation, never in
organization scope or in channels with other members, and have scripts use only the userId and
connected account of the identity the request selected. Both paths execute app calls on Composio;
the container keeps code, intermediate data and results out of the remote sandbox.

The gateway may also inject a configured Make MCP connection for the conversation.
Clean runs and reduced-tool memory reviews omit optional identities.

The daemon builds a fresh explicit MCP config for each spawn and uses strict MCP mode. A channel's
selected MCPs plus daemon-injected servers are the whole set; locally configured host MCPs are not
mounted into containers. A conversation keeps ONE list of selected catalog connections, whichever
harness answers it (`channel_connections` for the agent); a harness that cannot open a selected
connection runs without it and the thread is told once. Custom MCP connections people add by URL
and Bearer token are relayed with a per-dial public-address check. Remote Claude servers must be admitted by URL, not merely server name.
See [folder and headless configuration](folder-headless.md) for the low-level policy recipe.

## Local governed skill catalog

ChannelGate's SQLite catalog stores exact, content-hashed skill revisions and bundled resources.
Skills may be bundled, gateway-owned, imported from reviewed host folders, synchronized from Git
sources, or synchronized from a peer gateway. Review mode stages source changes; auto mode
activates them. Excluding a skill is sticky across future syncs; deleting/tombstoning and restoring
retain revision history.

The active profile is the union of:

- organization grants;
- the conversation's followed template plus its own additions;
- the requester's personal grants;
- transitive `requires` dependencies.

Development, Sales, Marketing, and Management templates are seeded and remain live links: editing
a template updates following conversations without removing their additions.
Resolution reports missing/review-pending skills, cycles, compatibility, and estimated always-on
description context.

## Where agents must save skills

Create and grant skills through the ChannelGate catalog using `skill` (action `create`) and `skill_grants` (`add` with a `scope`: `channel`, `personal` or, for admins, `organization`); search and read the catalog with `skill_catalog`. Do not install active skills by writing directly into `.claude/skills`, `.agents/skills`, or engine HOME skill folders: gateway reconciliation replaces managed copies and archives unmanaged workspace entries, and a HOME skill folder (`~/.claude/skills`, `~/.codex/skills`, `~/.agents/skills`) is not a catalog skill at all (it is neither granted, governed nor announced). An on-disk export is only an export, not a durable active channel skill. This rule overrides a generic skill creator's local-folder default.

If a skill was written into the workspace skill folder anyway, the next turn says it was moved aside and leads with a gateway note naming it. Writing to disk is still wrong; this is the recovery: when the person wants it, save it with `skill` action `create` and `from_displaced: "<name>"` instead of `files` (exactly one of the two). The gateway reads the moved copy itself without following any link (symbolic links in it are skipped and named, as is a nested folder that is a skill of its own), and the create then takes the ordinary path (the default scope and the personal and organization rules, promotion requests, and the ROI question first). The moved copy stays, so a refused create can be retried. An unknown name is refused with up to 10 names moved out of this conversation's skill folder, newest first.

Repository-synced skills can be used read-only without a write token. To create or modify a skill in an external source repository, first verify that an available token or authenticated connection has write access to that exact repository and tracked branch. A token name or successful read does not prove write access. Only then edit, commit, push and sync the source; verify the effective revision. Without write access, treat the source as read-only and create any additions as a catalog companion skill. Do not add an external repository as the writable home for a new skill unless write access is established. Never request or paste a token in chat; use the gateway secret/connection flow. Do not bypass this by editing materialized files or pinning a catalog override.

## Materialization and discovery

The gateway mirrors organization, channel and template grants as exact files in the real project
`.claude/skills/<slug>/`. Personal grants remain isolated to the author’s run. Selected copies
replace local versions; unselected local entries and conflicting Codex discovery paths are
archived under the daemon root `skill-backups/` before removal (a skill-shaped one is announced on
the next turn, as described above). The relative
`.agents/skills -> ../.claude/skills` link exposes the same complete tree to local Codex.
Admin saves refresh it immediately; daemon reconciliation checks MCP/catalog changes every
five seconds and reports write failures. Every run verifies actual files and repairs drift even if a revision marker matches.
Clean runs use a separate bare folder while the normal project stays current. Claude records exact skill-tool activation; Codex activation is
inferred when it reads a skill entrypoint and is labelled accordingly.

Use the injected `gateway-usage` skills reference for exact tools to list, inspect, grant, revoke,
template, author, propose, review, synchronize, publish, exclude, or report usage: `skill_catalog`
(list, info, file, usage), `skill_grants` (show, add, remove), `skill` (create, update, delete;
publish for admins and channel managers; set_scope and set_governance for admins),
`skill_proposals` (propose, list, decide), `skill_templates` and, for admins, `skill_sources`.
Authoring must follow the active `skill-authoring`/skill-creator guidance: precise trigger
descriptions, progressive disclosure, preserved user scope, reviewed sources, and validation of
every referenced resource. The former Skills Manager runtime injection and favorites stubs are retired; the local
catalog is authoritative.
