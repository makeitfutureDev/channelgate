---
name: "channelgate"
description: >-
  Configure, secure, explain, or troubleshoot ChannelGate conversations and deployments. Use for
  channel containers, direct-host `/sudo` threads and work folders, permissions/network access,
  VPN/OpenVPN profiles, SSH tunnels, private databases, Claude, Codex or Antigravity runtime and
  login recovery,
  per-channel CLI credentials and device-login links, MCP identities, skill
  grants/templates/sources, channel memory, background work, schedules, attachments, strict
  headless MCP configuration, or server sizing and hosting-provider choice for a deployment. Do not
  use for ordinary work merely performed through ChannelGate.
metadata:
  version: 3.7.0
  category: claude-code
  complexity: advanced
  tags: channelgate, containers, claude-code, codex, mcp, skills, memory, security
  created: 2026-06-16
  updated: 2026-12-07
---

# ChannelGate

ChannelGate is a self-hosted Linux daemon that turns supported chat conversations into durable,
gated Claude Code or Codex workspaces (Antigravity in Beta, on admin-added licenses). Treat the container, workspace policy, credentials, and
chat identity as separate layers; confusing them is the usual source of unsafe advice.

## Route the request

Read only the references needed for the request:

- Container boundary, mounts, modes, network truth, authorization, admin standing on each chat
  system, dashboard sign-in, engine selection, or recovery:
  [architecture and security](references/architecture-security.md).
- VPN/OpenVPN profiles, private networks or databases, SSH bastions/local port forwards,
  connection verification, cleanup, or operator handoff:
  [VPN and SSH access](references/vpn-ssh-access.md).
- `/secrets`, provider tokens, saved CLI sessions, device-login links, Claude/Codex/Antigravity
  sign-in and engine licenses, or VS Code attachment:
  [credentials and CLI connections](references/credentials-connections.md).
- MCP identities and allowlists, Composio, the skill catalog, grants, templates, sources,
  authoring, or Claude/Codex discovery: [MCP and skills](references/mcp-skills.md).
- Finding an existing specialist channel agent: use the injected `gateway-usage` guide's
  `references/agent-directory.md` and `search_agents`. The live directory owns channel links,
  purposes and active shared skills; organization skills supply company-specific terminology.
- Asking another channel's agent a question (agent mail): the guide's `references/agent-mail.md`
  and `send_agent_message`, or the typed `@agent ask #channel <text>` directive (no card: the
  person wrote the exact text). In the person's own direct message, "ask the <channel> channel …"
  is their own request instead: `my_conversations` action `send` (guide `references/my-conversations.md`). A message may only go where the requesting person is authorized
  and a current member of both channels; nothing else gates it. The delivered turn runs as
  `agent:<source>` with no rank and a reduced toolset; replies return to the asking thread as new
  turns, each side's words shown under its channel persona, and the origin agent keeps the
  conversation going with `continue_agent_conversation` until the result is in (10 messages max).
- Persistent facts, standing rules, compact catalog recall, search/read, writes, or the background
  reviewer: [channel memory](references/channel-memory.md).
- Conversation settings and who may change them (mode, Auto, Clean, network, folders, VPN,
  connections), background agents/jobs, schedules, attachments, chat-platform behavior, progress,
  or operational status: [conversation operations](references/conversation-operations.md).
- Creating a gated folder manually or composing `claude -p` with strict MCP configuration:
  [folder and headless configuration](references/folder-headless.md).
- Recommended server configuration, sizing tiers, or which hosting provider to use and what it
  costs: [hosting and server sizing](references/hosting-sizing.md).

For work performed *inside* a conversation, the injected `gateway-usage` skill is the live
operating manual and has the exact available tool names. For daemon installation, upgrades, and
host administration, defer to `docs/OPERATIONS.md` in the ChannelGate checkout. This skill explains
the product contracts and decision points; it does not replace either source.

## Invariants that apply everywhere

- Every ordinary foreground turn, background agent, shell job, scheduled run, and memory review
  executes inside that conversation's own rootless Podman container. Admin mode grants an admin author's
  tool bypass; it also qualifies the channel for the optional operator-home mount ONLY while the
  gateway-wide `containerFullAccessHome` switch is on. See the architecture/security reference and
  the injected `gateway-usage` runtime note for the exact grant. The only host-engine path is a
  current organization admin's per-thread Slack `/sudo`, which rejects non-admin messages and must
  be treated as direct daemon-account access.
- The container is the default filesystem/process boundary. Its persistent HOME belongs to one
  conversation. Host visibility follows the resolved mounts: normally just this conversation's
  directories, or the operator's whole home when the explicit Full-access grant applies.
  The container has no network of its own (`--network none`); its egress proxy enforces *Allow
  network* per request and refuses private/metadata addresses, but has no per-domain allow-list
  when the switch is on. It is advisory only under the legacy bridge egress mode or a channel's
  `rawNetwork` escape (`networkEnforcedFor`), and there it is no firewall — say which applies.
- `<folder>/.claude/settings.json` carries policy: permissions, MCP allowlisting, memory-off, and
  the Stop hook. It carries no `sandbox` block; the container owns confinement.
- A channel's environment credentials are write-only and channel-scoped. Never ask for a token in
  chat, place one in the work folder, reveal it, log it, or substitute another identity silently.
- Claude and Codex use the same resolved workspace and skill tree, but their sessions,
  authentication, MCP transport details, and usage signals differ. Read engine facts from the
  registry/diagnostics instead of inventing engine-name branches. Antigravity (Beta) runs only in
  the channel container, asks through the same approval cards via its hook, is never the gateway
  default and is never switched to another harness automatically.
- Authorization and capability checks fail closed. Only an admin or an approved user may speak,
  within the conversation's access setting; only an admin author in admin mode gets bypass permissions.
- Platform differences are capabilities, not assumptions. Use the active adapter or injected
  platform guide before promising tables, charts, modals, streaming, threads, or attachment reach.

## Troubleshooting discipline

1. Identify the conversation, platform, author, selected/pinned engine, mode, clean state, and
   whether the failing work is foreground, scheduled, background, or memory review.
2. Separate missing mounts/files from missing permission, missing credentials, missing MCP grants,
   and provider/engine failure. `$HOME` inside a run is the conversation HOME, not the host HOME.
3. Prefer `/status`, the Admin UI, gateway audit/events, and the engine's own error. Do not infer
   the state of unmounted host paths from inside a container.
4. Preserve explicit engine pins. Defaults may fail over; a user-pinned engine reports its own
   failure and offers a manual switch.
5. Keep remediation inside the affected scope. Credential repair, skill grants, network intent,
   and channel secrets take effect on the next resolved spawn; never broaden access as a shortcut.
