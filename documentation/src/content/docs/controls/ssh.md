---
title: SSH access controls
description: Reference for personal public keys, conversation grants, and connection status.
---

SSH gives a person a full interactive shell inside a conversation’s shared container. These tools use the verified requester identity. Personal key changes are self-service. Your own conversation SSH grant is immediate for an administrator, a conversation manager and the owner of a direct message; anyone else’s request is saved and applied when a conversation manager or administrator approves its card. Changes to another person’s grant require a manager/admin, for whom they are immediate. Host SSH setup is separate from key registration. A person registers, lists and removes their own public keys with the credential tools (type `ssh_key`): see [`add_credential`](/docs/controls/accounts-and-secrets#add_credential). See [SSH access](/docs/features/ssh-access) and [VS Code](/docs/features/vscode-access).

## channel_ssh

Ask for, remove and show SSH access to this conversation's container: one tool with an `action` (`show`, `grant`, `revoke`). It replaces `show_channel_ssh`, `grant_channel_ssh` and `revoke_channel_ssh`. The older names no longer work: a call by one runs nothing and is answered with the tool, action and fields to use now, and an approval card saved under one before the upgrade is carried over to the new call by the update.

### `grant` (was `grant_channel_ssh`)

**Optional:** `user` (gateway user ID or supported mention); omit it to select your own verified identity.

```json
{ "action": "grant" }
```

**Scope and result:** Asks for your own SSH access when you are already authorized in this conversation. Passing your own id or mention has the same effect. An administrator, a conversation manager and the owner of a direct message are granted at once. For anyone else the tool answers that the request is awaiting approval: the exact call is saved with no deadline, an approval card is posted in the thread, and the grant is applied when a conversation manager or administrator approves it. The requester’s own click and Auto mode never approve it, and it is refused at the click if the requester has lost access. Selecting another person requires a current conversation manager or administrator and is immediate for them. A granted person is saved in this conversation’s SSH grant list, and the result reports any outstanding setup/key conditions.

**Limits:** Asking requires current conversation access; someone the conversation does not admit is refused with no card. The approval is asked on every request by someone who holds no grant, so access that was removed is not restored without a new approval. A manager selecting another person must select an approved gateway user or administrator. The broker checks conversation authorization on every connection. A grant can be saved before a key exists, but the key and host setup are still required to connect. Connections remain refused under the applicable Admin plus operator-home-mount policy.

### `revoke` (was `revoke_channel_ssh`)

**Optional:** `user` (gateway user ID or supported mention); omit it to select your own verified identity.

```json
{ "action": "revoke" }
```

**Scope and result:** Removes your own conversation SSH grant immediately. Selecting another person requires a conversation manager or administrator, for whom it is immediate. Returns whether any open sessions remain.

**Limits:** New connections are refused immediately; open sessions are closed on the next refresh. This does not remove the person’s globally registered public key or other conversation grants.

### `show` (was `show_channel_ssh`)

**Arguments:** none.

```json
{ "action": "show" }
```

**Scope and result:** Read-only connection/status view for a requester authorized in this conversation. Returns host setup state, granted people, registered-key readiness, live sessions, the SSH config block, and the working-folder/VS Code command when setup permits.

**Limits:** A displayed snippet is not a access grant. The broker rechecks the key ownership, conversation authorization/grant, and operator-home restriction on connection. The container stays leased while a SSH session is live; daemon restart drops it. All people in the container share its operating-system user, so set Git identity and coordinate edits.

## channel_hosts

Let this conversation's container reach one exact outbound destination through the egress proxy, or remove one: one tool with an `action` (`allow_ssh`, `allow_private`, `revoke_private`). It replaces `allow_channel_ssh_host`, `allow_channel_private_host` and `revoke_channel_private_host`. The older names no longer work: a call by one runs nothing and is answered with the tool, action and fields to use now, and an approval card saved under one before the upgrade is carried over to the new call by the update. Every request is checked and made exact before a card is posted; a destination that is already allowed needs no card.

### `allow_ssh` (was `allow_channel_ssh_host`)

**Required:** `host` (one exact public DNS hostname or IPv4/IPv6 address, without a URL, wildcard or port).

**Optional:** `port` (integer TCP port 1–65535). Pass the actual SSH port, including 22 for standard SSH. An explicit port grants only that exact host:port; omitting it preserves legacy ports 22, 5432 and 6543.

```json
{
  "action": "allow_ssh",
  "host": "ssh.example.com",
  "port": 32921
}
```

**Scope and result:** Requests a durable human approval card for outbound SSH from this conversation's container. Any currently authorized conversation member with write access may approve; manager/admin rights and `/sudo` are not required. The gateway appends the approved exact host:port (or legacy hostname when port is omitted) to this conversation's `egressRawHosts`, preserving other entries and settings. An existing exact entry needs no additional card.

**Limits:** Network must be on and the conversation must permit writes. Auto mode never approves the card. The saved request survives restarts and applies once; the requester and approver must still be authorized when it is decided. The card discloses the exact TCP port, which is saved with the approval and cannot widen on replay. Legacy hostname approvals cover ports 22, 5432 and 6543 and do not cover custom ports. Private, loopback and metadata addresses remain blocked, including after DNS changes. Approval supplies no SSH key or secret permission. Once approved, retry SSH with the existing key, `-p 32921` for the example above, and `-o ProxyCommand='/opt/channelgate/bin/cg-egress-connect %h %p'`.

### `allow_private` (was `allow_channel_private_host`)

Request access from this conversation to one private or loopback service. Pass an exact `host` and integer TCP `port` from 1 to 65535. The gateway resolves the host, fills in `address`, and shows the pinned address on the approval card. An organization admin must approve the destination. The conversation must permit writes and have Network on.

For example, `{"action":"allow_private","host":"files.internal.example","port":22}` requests the SSH port on one host. Connections use the egress proxy and require the approved address to still match. For a service on the gateway host’s loopback, connect through `host.channelgate.internal` on the approved port. The gateway excludes cloud metadata, link-local addresses, and its own admin port from approval.

### `revoke_private` (was `revoke_channel_private_host`)

With write access to this conversation, pass `host` and an optional `port` to remove approved private destinations. For example, `{"action":"revoke_private","host":"files.internal.example","port":22}` revokes that port. Omit `port` to remove every matching port. The result lists the removed entries or reports that nothing matched. The change applies to new connections.
