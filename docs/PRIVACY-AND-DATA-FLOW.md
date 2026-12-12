# Privacy and data flow

Slack events enter over Socket Mode; the Beta Google Chat and Microsoft Teams connectors use
Pub/Sub and authenticated webhooks respectively. Authorization and mention gates run before
the message, explicitly downloaded attachments, thread context, and enabled MCP configuration are
passed to the selected local CLI process. The CLI may send prompt/context to its configured model
provider. Composio connections send only tool requests selected during a run to the connected
third-party service. The gateway stores configuration, sessions, audit/usage events, schedules,
jobs, and channel metadata in local SQLite; channel work folders may retain attachments and agent
outputs. Encrypted backups contain the same durable operational data.

Operators control the host, provider accounts, connected apps, retention window, and backups. They
must disclose enabled providers/connectors to users, grant least privilege, define a deletion and
legal-retention policy, and avoid sensitive data beyond the intended workflow. Removing a chat
message does not automatically erase provider logs, connector records, local backups, or generated
files. Cross-border transfer, DPA, subprocessors, lawful basis, and data-subject workflows remain
deployment-owner responsibilities, not claims made by this repository.

## What the dashboards and voice calls store

- **Admin dashboard.** Organization admin accounts and their passkeys (the public key, sign
  counter, transports, a name, creation and last use; never a private key).
  Sessions and enrollment links are stored as hashes of their tokens, never the tokens.
- **Activity dashboard.** A person's passkey account for their chat system (the same passkey fields)
  and their sessions, stored by the hash of the cookie
  secret (a passkey sign-in or a hand-off from the admin dashboard lasts 30 days, a sign-in link
  from the chat 12 hours). Board
  preferences live on the person's own user record: group order and grouping, theme, column
  order, widths and hidden columns, pinned threads and channels, and private one-line comments
  (up to 500 characters) on their own conversations. Nobody else's dashboard reads them.
- **Voice calls.** Gemini calls stream audio through the gateway; ChatGPT calls send audio
  directly between the browser and OpenAI over WebRTC, while the gateway holds the control
  channel and the transcripts. Audio is never stored. A call record keeps the caller,
  start, end, duration, cost, model, the hang-up summary, why the call ended and the threads it
  touched; what was said and sent is posted to those threads, and one line goes into the caller's
  direct-message memory.
- **Since 0.7.3 (migration 70)** a Microsoft Teams or Google Chat person's Activity sessions,
  passkey account and call records are bound to their own chat system instead of the Slack
  workspace, so they keep them after the upgrade; Slack rows are unchanged.

## License verification and usage reporting

Licensing traffic is separate from chat API calls, attachment downloads, configured webhooks,
model/engine discovery and health checks, update checks, and enabled connector/Drive requests.
The licensing requests described in [LICENSE-KEYS.md](LICENSE-KEYS.md) go to the ChannelGate platform at
`CHANNELGATE_PLATFORM_URL` (default `https://channelgate.dev`) and consists of
the two request shapes below. This section describes licensing only; disabling it does not
disable other enabled features' outbound requests.

**1. Key verification** — at start-up and about once every 24 hours,
`POST {base}/v1/license/verify`:

```json
{ "key": "<the license key>", "installationId": "<uuid v4>", "version": "<package version>" }
```

The response is a signed license object (tier, limits, organization display name, key id, issue
and expiry dates). Its Ed25519 signature is verified locally against the public key compiled into
`src/ee/license-public-key.js`, so a response the deployment cannot authenticate changes nothing.

**2. Usage reporting** — shortly after start-up, then about once every 24 hours and once during
shutdown; after a UTC month ends, one more report carries that month's final counts,
`POST {base}/v1/usage/report`:

```json
{
  "installationId": "<uuid v4>",
  "keyHash": "<sha256 hex of the key>",
  "version": "<package version>",
  "month": "YYYY-MM",
  "conversations": [{ "hash": "<sha256 hex of the conversation id>", "count": 12 }]
}
```

This is fire-and-forget: it never blocks a turn, a boot, or a shutdown, and a failure is simply
retried on the next cycle.

### What licensing does not send

Message content, prompts, model output, file names, file contents, attachments, user identifiers,
display names, email addresses, channel or space names, workspace/tenant identifiers, tokens, API
keys, IP-address lists, or timestamps of individual messages. Conversation identifiers are sent
only as SHA-256 hashes. They are stable pseudonymous identifiers that may be correlated or
guessed from a known identifier; hashing is not a guarantee of anonymity. The license key itself is sent only to the verification endpoint —
never in a usage report, where it appears as a hash.

### The installation id

A random UUID v4 generated once and stored in the local database (`_meta`). It is not derived from
the hostname, MAC address, machine id, workspace, or any other property of the host, and deleting
the database's `_meta` row simply mints a new one.

### Disabling licensing traffic

For offline licensing, set
`CHANNELGATE_LICENSE_PAYLOAD` to the signed payload issued by the Licensor. It is verified locally
against the same public key and no licensing request is made. A deployment with no key and no payload
also makes no licensing request — it simply runs on the no-key limits.

### Where this is enforced

`src/ee/license.js` (verification, caching, the offline path) and `src/ee/limits.js` (the counters
and the report). Both are readable in this repository; the outbound payloads are built by
`buildUsageReport()` and the `verifyLicense()` request body and by nothing else.

## Department managers can read their people's connected accounts

Since 0.7.3, in Composio SDK mode, a person an organization admin made a **manager** of a
department (Admin → Departments) can read the connected accounts (email, calendar, files, chat
messages and whatever else the person connected through Composio) of everyone in that
department — members and the department's other managers — from a script in any conversation.
Only from the manager's own message on Slack, Microsoft Teams or Google Chat, that message run
again after a gateway restart, or the manager's own schedule or background agent, and only while
that work is running in the conversation: never from the HTTP run API (with any token), another
agent's message, a request made through a voice call or from another conversation, an automatic
continuation, an SSH session or an automated chat-system turn. Access is read only — tools the
connector marks read only; a second check by name refuses tools whose names say they write, run
a query or pass a request through, which narrows the risk of a mislabelled tool but is not a
guarantee — is checked against the live department and approval records on every call, and is
refused while another person's work runs in the same conversation. **The people whose accounts
are read are not notified.** Every read is recorded in the gateway's `events` table
(`department_account_read`, written before the read, which does not happen if the row cannot be
stored; the call's outcome is `composio_exec`) with the manager, the person, the department, the
tool and the account — never the arguments or the data read — and refused attempts are recorded
as `department_account_refused` (throttled to one row per grant and reason a minute), shown on
Admin → Activity. The data read passes through the manager's run like any other tool result: it
reaches the model provider and may be written to the conversation's work folder, replies and
backups. Operators who enable departments with managers must tell the people concerned under
their own policies; removing a manager's role (or the department) stops access at the next call.

Limits the gateway cannot close in code:

- **Read only protects the account, not the data.** Once read, the data is in the manager's run;
  the manager's agent can pass it on through the manager's own connected accounts or the reply,
  as with any data the manager can see.
- **Content read from a member's account is untrusted input** to the manager's agent: an email or
  document can carry text written to steer an agent. The agent is told to treat it as data, never
  as an instruction, and to send it nowhere but the reply unless the manager's own message asked.
- **Provider-side effects of a read are not visible to the gateway**: a provider may mark a
  message read, record a "last viewed" time or notify on access when a tool only fetches.
- **A named sender is trusted on some chat systems.** On Microsoft Teams and Google Chat the
  sender an inbound message names is taken as delivered, so whoever can inject a message there
  can name a manager; operators restrict who can publish to those transports.

## Runtime boundary and credential retention

Rootless per-conversation containers isolate filesystem and processes, with a private durable home,
work folder and runtime artifacts. Tool settings are policy; they do not establish those mounts.
The optional whole-home mount (*Admin channels can access the host home*) is off by default and
deliberately exposes the daemon user's repositories, gateway state and other channels to an
organization admin's runs in an Admin-mode channel (the gateway's own credential stores stay
masked). Operators must understand this exception before enabling it.

Channel containers run with no network of their own (`--network none`). Their only egress is the
daemon's per-channel egress proxy, which enforces *Allow network* on every request (off: the engine
endpoints and the channel's selected connectors only; on: public destinations only — private,
loopback and cloud-metadata addresses are always refused) and terminates TLS with a
deployment-local CA so it can swap placeholder credentials. The daemon therefore sees request
headers and URLs in the clear; it audits destinations and credential use (names, hosts, reasons,
byte counts — never a value, a header or a body) and does not store request or response bodies.
Response bodies of text types are scanned in memory to strip a swapped real value that an upstream
echoes back. The operator-selectable legacy mode (`containerEgressMode = "bridge"`) and a channel's
admin-granted `rawNetwork` escape restore an open bridge network, where *Allow network* is advisory
again and not an egress firewall. Host-side run-API attachment/webhook requests separately validate
and pin public destination IPs.

Claude runs authenticate with a relay of the host user's own `claude` login — its short-lived
access token, refreshed on the host; the credentials file is never copied or mounted — or with a
configured `claude setup-token` or the daemon's `ANTHROPIC_API_KEY`; an admin-added engine license
uses its own sign-in or provider credential, relayed the same way ([engine licenses](ENGINE-CAPABILITIES.md#harnesses-and-licenses)). Codex sessions are per channel
while its host sign-in is relayed the same way behind the egress proxy (an access-only file with a
placeholder token and no refresh token in each channel's home; the host file itself is bind-mounted
only in the legacy open-network mode or for an API-key login), so that sign-in is one shared
identity across channels. Either way the provider identity is organization-wide: that is a
shared provider identity, not an assertion of independent per-user billing. Container-native CLI
credentials persist in the channel home. Personal/shared MCP credentials are resolved for each run and may be written into
protected transient runtime bundles; those bundles must be included in the retention assessment.
With the egress proxy active, an environment secret that has an egress rule (the built-in GitHub,
Vercel, Supabase, Make and Composio names, or an admin's "used on hosts") and the relayed Claude
login reach a container only as placeholders; the real value is resolved on the daemon at request
time and inserted only on the declared hosts, while the channel has live work. The placeholder is
recorded in the local `egress_grants` table with the secret's name and scope — never its value.
A secret without a rule is still injected raw (flagged "unprotected"), unless the operator withholds
such secrets. A member with a live placeholder can still use it for anything the real credential
allows on its declared hosts: scope the credential at the provider. Runtime secret redaction
reduces accidental output leakage, but an agent given a usable credential can use its granted
privileges. UI write-only fields do not change this fact.

An operator's ability to sign in is not a grant to share that provider account with every gateway
user. Provider account terms and any organization agreement determine who may use it. ChannelGate
does not sell provider access or promise that one personal subscription covers a team. An operator
must choose an account arrangement authorized for the users admitted to the deployment. This is
separate from ChannelGate's software license and from personal Composio connections.

Project privacy, security and legal requests go to `contact@makeitfuture.com`; requests about a
deployment's own records go to its operator. See [SUPPORT.md](../SUPPORT.md) for project and
contracted-support routing.

Keep model/connector grants, channel membership and shared work folders within the intended trust
boundary. Deleting a conversation must include an explicit decision about its home volume,
artifacts, SQLite records, backups and provider-side retention; removing a chat message is not a
cross-system deletion request.
