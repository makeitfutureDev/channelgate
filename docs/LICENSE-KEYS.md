# License keys, tiers, and usage limits

Referenced by Section 3.2 of [`LICENSE.md`](../LICENSE.md). This page describes the tiers and
limits that apply to the current version; the Licensor may set different limits for future
versions and for the keys it issues. Limits are delivered to a deployment by the ChannelGate
platform, so they can change without a new release; the limits that apply to an enterprise key
are fixed for its agreed term.

## Tiers

| Tier | How you get it | Registered channels | Registered users | Active chat threads per channel per UTC month | AI runs per channel per UTC month |
| --- | --- | --- | --- | --- | --- |
| **No key** | install and run | 10 (one active channel per month) | 10 | 100 in the active channel | 500 |
| **Registered (free key)** | create an account with your email on the ChannelGate platform | 10 | 10 | 100 in each channel | 500 |
| **Enterprise key** | Enterprise License with Makeitfuture | unlimited by default | unlimited by default | unlimited by default | unlimited by default |

## Definitions

- A **channel** is a persistent channel, group or direct-message record on a supported chat
  platform. A **conversation** for the 100 allowance is an active chat thread within that channel,
  not another channel and not an individual AI message. Each channel has its own UTC-month
  allowance. Repeated messages and automation in the same admitted thread reuse its slot.
- **Registered channels** include DMs, groups and the synthetic API conversation. **Registered
  users** are all stored human account records, including unapproved users; the synthetic API
  principal is excluded. Inventory counts do not reset monthly. Non-Enterprise deployments
  cannot create an 11th record of either kind. Existing records remain editable and usable after
  an upgrade or downgrade; growth is refused until below the cap, and other limits still apply.
- Free installations allow 100 active threads **per channel per UTC month**, 10 channels and 10
  users. Legacy or newly signed Free payloads cannot raise these compiled ceilings by omitting
  fields, supplying `null`, or granting larger values. Signed smaller caps are honored.
  Enterprise defaults to unlimited and may carry agreed limits.
- Without a key, the first active channel admitted in a UTC month remains the one served that
  month; its thread allowance is 100. A registered Free key allows activity in its registered
  channels, each with its own 100-thread allowance.
- Threads already admitted before a stricter limit or Enterprise downgrade remain usable for
  that UTC month. New threads are refused once their channel's allowance is reached. The set
  resets at the next UTC month boundary; admitted threads still obey the AI-run allowance.
- An **AI run** is one engine run started for a channel. User turns, follow-ups, schedules,
  background agents and SSH sessions into the channel's container share the existing 500-run
  allowance per channel per UTC month (an SSH session counts once, in its developer's own thread
  slot). Memory-review runs are excluded. The 100-thread allowance does not grant 500 runs to each
  thread.
- Engines started *inside* the container — a nested `claude` or `codex` in an SSH session, in a
  turn's shell or in a background shell job — are not counted one by one: the egress proxy cannot
  tell where such a run starts. Instead, once a channel has used its monthly allowance, the proxy
  refuses to swap the engine sign-ins (the Claude and Codex logins and provider API-key relays)
  for that channel's container unless a turn the license admitted, or the memory review, is
  running there; the refused engine prints the reason. No engine work of any other kind runs in
  the channel until the next UTC month. This applies to channels behind the egress proxy: under
  the legacy `containerEgressMode = "bridge"` the container holds the login itself and the pause
  does not apply.
- Thread tracking begins with post-upgrade activity. The upgrade does not fabricate past thread
  history: an old thread counts when it is next used, and existing channel AI-run counts remain.
- At a monthly limit the assistant answers with a short notice instead of starting a run. The
  existing AI-run allowance warns once at 80 %.

Standalone automation fires without an existing chat thread use a stable logical conversation identity for that fire. Once a delivery thread is known, later runs in that thread share its slot. Background agents and question continuations in an existing conversation keep the parent conversation identity even when their engine sessions are isolated.

## Whose key

A key belongs to the **organization that operates the deployment** — an end-user key. An agency or
service provider that installs or operates ChannelGate for a customer under Section 3.1 uses the
customer's key: the customer creates the account with its own email and may add the provider as a
manager. Keys are never shared, pooled, or transferred across organizations.

## What the deployment sends to the platform

Key verification runs at start-up and about once a day; usage is reported as counts, shortly
after start-up and then about once a day. After a UTC month ends, the next report also sends that
month's final counts once, so the runs after its last daily report are not lost; a report that
fails is retried on the next one. The payload
for verification contains the raw license key, installation id and software version. Usage
reports contain a key hash and per-conversation **hashed** ids with message counts. Licensing
payloads never contain message content, user identities, channel names, provider credentials or
files. The stable hashes are pseudonymous, not guaranteed anonymous. The full data-flow description is in
[`PRIVACY-AND-DATA-FLOW.md`](PRIVACY-AND-DATA-FLOW.md).

## Offline behaviour

A deployment that cannot reach the platform keeps its last verified tier for **14 days** and shows
a banner in the admin UI. After the grace period it falls back to the no-key limits at the start of
the next calendar month — never mid-month, never silently. An unlicensed or unreachable state is a
healthy state: the daemon keeps running and no run is ever killed by the license check. The grace
period covers a platform that cannot be reached, not a key the platform has refused: a key answered
`invalid` or `revoked` stays on the no-key limits through any later outage (see States below).

## Changing the limits

The Licensor may raise or lower the no-key and free-key limits for future versions and for keys
it issues after the change; changes are announced in `CHANGELOG.md`.

## Where the code lives

License verification and enforcement live in **`src/ee/`**. That directory is **proprietary,
source-visible** code owned by MAKEITFUTURE S.R.L. — it is deliberately readable so that an
operator can audit exactly what the check does and what leaves the install, but it is **not**
covered by the Sustainable Use License in `LICENSE.md`. Its own terms are in
[`src/ee/LICENSE-EE.md`](../src/ee/LICENSE-EE.md), and Sections 3.2 and 4.5 of `LICENSE.md` make
removing, disabling, or circumventing what it implements a licence violation.

| File | What it is |
| --- | --- |
| `src/ee/LICENSE-EE.md` | the terms for the directory |
| `src/ee/tiers.js` | the platform URL, the compiled-in no-key limits, the canonical JSON the signature covers |
| `src/ee/license-public-key.js` | the Ed25519 public key every license payload is verified against |
| `src/ee/license.js` | key storage, installation id, verification, the state machine, the license clock (`licenseNow()`) |
| `src/ee/limits.js` | conversation admission, the monthly cap, the usage report |

Inventory admission is checked atomically inside the user/channel store transactions before new
records are written. `licenseAdmission()` is called by the run orchestrator (the
`admitProductLicense` stage, `src/gateway/run-stages/product-license.ts`, in the ordered list of
`src/gateway/run.js`) before a turn provisions a folder, mints a session, or spawns an engine. A
refused turn is a short reply, never an error and never silence.

## Setting a key

Any one of these; the first that is set wins.

1. **Admin UI** — Settings → License → *License key*, then *Verify now*. The value is stored in
   `settings.json`, never returned by a listing (only `hasLicenseKey` and the last four
   characters), and can be read back one at a time through the same password-protected reveal as
   every other secret.
2. **Chat** — an admin can use the `gateway_license` gateway tool, action `set` (and `clear`).
   Both are admin-only and apply without an approval card (the key is in the admin's own message,
   and a mistaken change is undone by setting it again); action `status` is readable by anyone
   allowed in the channel and never shows the key.
3. **Environment** — `CHANNELGATE_LICENSE_KEY`, the bootstrap source for a container that has
   never had an admin session.

| Variable | Meaning |
| --- | --- |
| `CHANNELGATE_LICENSE_KEY` | the key, when it is not set in the admin UI |
| `CHANNELGATE_PLATFORM_URL` | the platform base URL (default `https://channelgate.dev`); also settable in the UI. Must be `https://` (plain `http://` only to `localhost`, `127.0.0.1` or `[::1]`), with no user name, password, query or fragment, because the license key is sent to it. Another value is refused when saved and again before every request (the check is then recorded as unreachable and no request is made) |
| `CHANNELGATE_LICENSE_PAYLOAD` | a signed offline license (see below) |
| `CHANNELGATE_LICENSE_PUBLIC_KEY` | overrides the compiled-in production verification key (staging or an explicitly coordinated key rotation only) |

## Offline (air-gapped) deployments

A deployment with no route to the platform can be issued the **signed payload** directly and set
it as `CHANNELGATE_LICENSE_PAYLOAD` (the JSON `{"license": …, "signature": …}` the verification
endpoint would have returned, raw or base64url). It is verified locally against the same public
key, so it can only ever say what the Licensor signed and it stops working at its own `expiresAt`.
An install running on one makes **no licensing request at all** — no verification and no usage
report.

## A license can name the installation it is for

A signature proves what the Licensor granted. On its own it does not say to whom the answer was
sent, so an answer one deployment received would verify on any other. The signed `license` object
may therefore carry two optional fields, and a daemon that finds one requires it to match:

| Field | Must equal |
| --- | --- |
| `installationId` | this deployment's installation id (the one each verification request sends, shown on the admin License card) |
| `keyHash` | the lowercase hex SHA-256 of the license key configured here |

A license with neither field is accepted exactly as before, so licenses issued before the fields
existed keep working. A signed answer that names another installation or key is treated like an
answer whose signature does not verify: it can neither raise nor lower a tier, and the banner says
the answer was issued for a different installation or license key. An offline payload bound to
another installation is `payload_rejected` with that reason; an offline payload bound to a key
needs that key configured.

## States

The gate is a small state machine. Every state is a *healthy* daemon state: no run is ever killed,
crashed, or silently dropped by the license check, and every state other than `no_key` and `valid`
raises a banner on the admin License card that says what happened and what to do about it.

| State | When | Limits in force |
| --- | --- | --- |
| `no_key` | no key configured | no-key tier |
| `valid` | the last check succeeded and the payload is in date | the payload's |
| `invalid` | the platform returned `401 invalid_key`, and no valid answer since | no-key tier, immediately |
| `revoked` | the platform returned `403 revoked`, and no valid answer since | no-key tier, immediately |
| `expired` | the licence passed its own `expiresAt` | no-key tier, immediately |
| `grace` | the platform is unreachable, within 14 days of the last success | the last verified tier (no-key tier if there has never been one) |
| `expired_grace` | unreachable for more than 14 days | the last verified tier **until the next UTC month boundary**, then the no-key tier |
| `payload_rejected` | `CHANNELGATE_LICENSE_PAYLOAD` is set but unreadable, malformed, fails its signature check or is issued for another installation or key, and no key verified online grants a tier | no-key tier |

`invalid` and `revoked` drop immediately because the platform has positively stated that the key
is not valid — that is a Section 3.2 statement, not a network problem. They are also sticky: the
answer deletes the cached license, and a later check that cannot reach the platform (or whose
answer cannot be trusted) does not bring any tier back. Only a new valid signed answer for the
key, or a different key, ends them. `expired` drops immediately
for the mirror-image reason: a licence that ran out on its own terms did not lose contact with
anything, and its end date was known in advance, so the offline courtesies do not apply to it. This
is checked *before* the unreachable lane and holds for an offline payload too — an air-gapped
deployment's payload stops granting its tier the moment it expires, exactly as this page has always
said it would. Only the *unreachable* path gets the month-boundary courtesy, because that failure
is usually the Licensor's, not yours. A response whose signature does not verify is treated as
unreachable in both directions: it can neither raise nor lower a tier — but the banner says the
platform's answer failed signature verification, not that the platform is unreachable.

The cached license is only a copy of a signed answer, so it is checked against the license
public key every time it is read. The signature covers the license itself, not the time this
gateway verified it, which is stamped locally. A cached license whose signature does not verify
(the license edited, or written into the database by hand) grants nothing: the no-key limits
apply, the License card shows an error banner that says the cached license failed its signature
check, and *Verify now* replaces it. A cached license that says it was verified later than the
current license time is refused the same way, with its own banner, so a restored row cannot keep
itself inside the grace window. A verification made while the system clock ran ahead is
therefore ignored once the clock is corrected, until the next check (*Verify now* at once). Only
a platform-signed answer time could protect the verification time fully; the platform's answer
carries none today.

Every date in this table — a license's `expiresAt`, the 14-day grace window and the month
boundary after it — is judged against the later of the system clock and the latest time this
deployment has seen. That time is kept in the database (`license_clock_high_water` in `_meta`)
and also raised by the `issuedAt` of a verified answer, so setting the system clock back does not
keep an expired license or a lapsed grace window alive. A system clock more than a day behind it
is logged.

That latest time is never lowered, so a system clock that jumps more than a day ahead of it (a
bad hardware clock after a reboot, a virtual machine restored with a wrong clock) is used while
it lasts but only remembered once it has kept running for a full day of gateway uptime; a clock
that is corrected sooner leaves no trace. If a wrong clock did hold for a day and expired the
license, the log says the system clock is more than a day behind; stop the gateway, delete the
`license_clock_high_water` row from the `_meta` table of `gateway.db`, and start it again.

A rejected offline payload is named, never blamed on the network. The banner and the card's
*Offline payload* line say whether it failed against the configured
`CHANNELGATE_LICENSE_PUBLIC_KEY` (the payload was changed after signing, or signed for another key)
or against the embedded production key because `CHANNELGATE_LICENSE_PUBLIC_KEY` is not set (the
public key the payload was issued for is missing from the deployment). `payload_rejected` grants
exactly what `no_key` (or a never-verified key) grants; it exists only so the reason is visible.

## Counting, exactly

- The existing `(UTC month, channel id)` `license_usage` ledger counts AI runs and legacy
  active-channel admission. Its `conversations` signed limit retains this channel-ID meaning for
  compatibility; it is not the 100-thread product allowance. The Free default of 100 there is
  redundant with the 10-channel inventory cap; stricter signed active-channel limits still apply.
- `conversationsPerChannelPerMonth` is the signed thread allowance: 100 for Free and no-key,
  unlimited (`null`) by default for Enterprise. The separate monthly thread ledger is keyed by
  channel and the gateway's resolved thread identity. Platform-qualified channel IDs prevent
  collisions between identically named channels on different platforms.
- Admission and counting happen before engine spawn, atomically, so a refused turn does not
  count and concurrent first messages cannot exceed a cap. A run without a thread identity uses
  the gateway's stable unthreaded identity in that channel; it cannot create unlimited slots.
- A turn that ends after admission but before its engine process starts (the container runtime,
  the folder, the engine sign-in or the environment could not be made ready, the channel budget
  refused, or it was stopped) gives its run back, and a thread slot it opened, in the same ledger:
  one decrement per admitted turn, never below zero. Once the engine process has started the run
  counts. An SSH session that never attaches gives its run back the same way.
- When the ledger cannot be written (the database still busy after its five-second wait, or a
  write error), the turn is admitted rather than lost, a `license_ledger_failopen` event is
  recorded, and the run is counted as soon as the database can be written again. That late count
  is held in the daemon's memory: a restart before the database recovers loses it, and the event
  row (or the log line, when the event itself could not be written) is the record.
- The month a run is counted in is judged on the license plane's effective time, never earlier
  than the newest time the ledger has recorded, so setting the system clock back does not open a
  fresh monthly allowance.
- Memory-review runs are excluded, by origin (`memory_review`) and by toolset
  (`CG_TOOLSET=memory-review`).
- The 80% AI-run warning is posted once per channel per month, prefixed to the answer the user is
  already receiving — it costs no extra message and cannot be missed. An SSH session never takes
  it, and a turn refunded because its engine never started gives it back: the next chat turn past
  80% carries it.

## Seeing the state

- Admin UI: **Settings → License** — tier, key last four, when it was last verified, when the next
  check is due, the state banner, when the usage counts last reached the platform (with a warning
  when that is more than three days ago), and this month's per-channel AI-run and active-thread
  usage with their limit lines. An install on a signed offline payload sends no report and shows
  no report line.
- Chat: the `gateway_license` gateway tool, action `status` (the same last-report line and warning).
- API: `GET /api/license` (admin session), and `POST /api/license/verify` to check now.

## Enterprise integrations and support status

Composio SDK mode is **Enterprise-only and Beta**, enforced when settings, sessions and bridge
requests are processed. The standard Composio MCP integration remains available in every tier.
Microsoft Teams and Google Chat connectors are **Beta**, with platform-specific live acceptance
required before relying on them for unattended work. Tier changes never weaken core security.

## Enterprise channel harness approvals

Organization admins can configure **Approved harnesses** in the admin channel editor, in Slack
Settings → Agent, by asking the agent in the channel (`change_setting` with the key
`policy.approvedHarnesses`, admin-only; `list_settings` shows the current list to anyone in the
channel), or with the typed `/harnesses` command in Slack, Teams and Google Chat
(bare shows the list; an admin sets it with `/harnesses harness:claude, <license name>` or clears
it with `/harnesses all`). Leave the policy unrestricted, or approve any mix of whole harnesses and single
engine licenses. An engine license is a provider credential of the Claude Code or Codex harness
(see [the engine capability matrix](ENGINE-CAPABILITIES.md#harnesses-and-licenses)); it is
unrelated to the ChannelGate license key this document describes.

- A **whole-harness** entry (`harness:claude`, `harness:codex`, shown as "Claude Code (any
  license)") admits every license of that harness, including licenses added later.
- A **license** entry admits only that license. A policy saved before engine licenses existed
  that names `claude` or `codex` keeps meaning only that harness's default sign-in.
- A policy that names only a license that has since been removed approves nothing: the channel
  stays closed until an entitled admin selects again. The remaining entries of a longer policy
  keep working.

The channel default must be approved. Channel selection, the further licenses of a selection,
explicit thread pins, saved sessions, per-run overrides, queued work and automatic failover are
checked against the saved policy. A channel locked to one harness never fails over to the other.
A disallowed selected license produces a notice; it is never silently substituted to bypass a pin.
Background/scheduled/API turns use the same launch boundary. The memory reviewer follows it too:
Claude Code when Claude is approved, otherwise Codex when Codex is approved (only on a license the
channel approves), otherwise no review.

Only an effective Enterprise license permits changing the policy. A saved restriction remains
enforced after downgrade or expiry; restoring Enterprise is required to change or clear it.
The default on existing channels is unrestricted. This governs gateway-managed harness launches,
not arbitrary commands a Worker/Admin author is otherwise allowed to execute inside a container.

## Cost-tracking history

Non-Enterprise installations expose one month (30 days) of cost history in audit and dashboard reports. Enterprise history is unlimited. Older accounting remains stored for upgrades; license usage counters and conversation history are independent. Structured costs older than the reporting window are also hidden in audit-event, API-job and schedule-telemetry responses, while their operational records and result text remain available.

## Enterprise organization controls

The following capabilities require an effective Enterprise license (including use of previously
saved configuration after downgrade or expiry):

- Skill preferred-model switching: opt a conversation into honoring a skill's engine/model preference.
- Exact company email-domain auto-approval for new users and policy application to existing users.
- A dedicated Codex login per conversation, separate from the gateway login.
- The external skill-catalog MCP endpoint and its catalog/user access tokens.
- Organization environment variables shared across conversations.
- Google Drive workspace synchronization, both scheduled and on demand.
- Channel skill templates and their inherited skill grants.
- Per-channel monthly USD spending limits.

Other tiers retain ordinary skills, channel/personal environment variables, the shared gateway
Codex login, manual user approval and standard chat connectors. Stored Enterprise configuration
is preserved when an entitlement expires; it does not activate Enterprise behavior. A channel
configured with a dedicated Codex login is refused rather than silently switched to another account.

A spending limit is an admission control against the channel's recorded spend in the current UTC
calendar month. It is not a provider billing limit: an in-flight run can take recorded spend above
the cap, concurrent runs can overshoot, and provider-side costs are not reserved in advance.
`monthlySpendingLimitUSD: null` means no cap; a configured cap is a positive finite USD amount.
A current-month usage row with unknown cost refuses new runs until pricing is repaired or an
admin clears the cap. A saved cap also refuses new runs after downgrade; an admin can clear it
without Enterprise, so the safety control never silently disappears.
See the regression checks under **Enterprise organization controls** in `TEST-PLAN.md`.
