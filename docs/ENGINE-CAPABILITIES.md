# Engine capability matrix

The executable source of truth is the validated manifest in `src/engines/adapters.js`; every chat
system, both dashboards and the Admin API consume that registry.

## Harnesses and licenses

There are three **harnesses**: Claude Code (`claude`), Codex (`codex`) and, in Beta, Antigravity
(`agy`, Google's Antigravity CLI). Every other engine ID is a **license** of one of them: one
credential plus the server it talks to. `harnessOf(id)` in `src/engines/registry.js` answers which
harness a license belongs to, and each manifest entry carries `harness`, `harnessLabel`,
`licenseLabel` and `builtin`.

| License | Engine ID | Harness | Notes |
| --- | --- | --- | --- |
| Default sign-in | `claude` | Claude Code | The gateway's own Claude authentication |
| Claude Extra | `claude-bedrock` | Claude Code | Opt-in; its own Claude subscription login or a Bedrock bearer-key setup |
| Qwen (Claude Code) | `qwen` | Claude Code | Opt-in provider endpoint (QwenCloud) |
| Qwen EU (Claude Code) | `qwen-eu` | Claude Code | Opt-in provider endpoint (Alibaba Cloud Model Studio, EU region) |
| Default sign-in | `codex` | Codex | The gateway's own Codex login |
| Codex EU | `codex-eu` | Codex | Opt-in dedicated ChatGPT login |
| Codex (channel account) | `codex-channel` | Codex | Legacy: one conversation's own Codex login. Migrated at boot to a license limited to that conversation (2026-11-24); remains only for a channel that could not be moved; Enterprise |
| ChatGPT sign-in (admin-added) | `codex-lic-<8 hex>` | Codex | Types: subscription, business, enterprise, education |
| Claude sign-in (admin-added) | `claude-lic-<8 hex>` | Claude Code | Types: subscription, business, enterprise; signed in with a command on the gateway host |
| API key or custom server (admin-added) | `claude-api-<8 hex>` | Claude Code | The Anthropic API or any `https://` server that speaks the Anthropic Messages API; key as `x-api-key` or bearer |
| Amazon Bedrock (admin-added) | `claude-aws-<8 hex>` | Claude Code | Region + Bedrock API key (bearer); `CLAUDE_CODE_USE_BEDROCK` |
| Google Vertex AI (admin-added) | `claude-gcp-<8 hex>` | Claude Code | Project + location + service-account key; `CLAUDE_CODE_USE_VERTEX` with gateway-minted access tokens |
| Microsoft Azure (admin-added) | `claude-azure-<8 hex>` | Claude Code | Foundry resource endpoint + key (`x-api-key` or bearer); `CLAUDE_CODE_USE_FOUNDRY` |
| API key or custom server (admin-added) | `codex-api-<8 hex>` | Codex | The OpenAI API or any `https://` server that speaks the OpenAI Responses API (`wire_api="responses"`; chat completions is not supported by the CLI) |
| Amazon Bedrock (admin-added) | `codex-aws-<8 hex>` | Codex | Region + Bedrock API key; Codex's built-in `amazon-bedrock` provider |
| Google Vertex AI (admin-added) | `codex-gcp-<8 hex>` | Codex | Project + location + service-account key; Codex's built-in `gcp` provider, whose token command reads the gateway-minted access token from the environment |
| Microsoft Azure (admin-added) | `codex-azure-<8 hex>` | Codex | Azure OpenAI v1 endpoint + key (`api-key` header or bearer), optional `api-version`, deployment names |
| Google sign-in (personal) (admin-added) | `agy-lic-<8 hex>` | Antigravity (Beta) | The only Antigravity kind in 0.7.3. Signed in by an admin in the server terminal (`npm run agy-login -- <id>`); every conversation that selects it uses that one sign-in, and each turn gets a copy of the sign-in file in its container |
| Gemini API key or model gateway | `agy-api-<8 hex>` | Antigravity (Beta) | Declared, not available (later release) |
| Google Cloud project | `agy-gcp-<8 hex>` | Antigravity (Beta) | Declared, not available (later release) |

`agy` itself is a **license-only template**: it holds no credential and never runs, and it is
offered (Harness setting, `/model`, the `agy` directive, `harness:agy` in Approved harnesses, the
run API's `harness: "agy"`) only once an Antigravity license is added and switched on. An
Antigravity license is never the gateway default. Google's terms for individual accounts are shown
next to the personal sign-in kind; they never block saving. See FEATURES.md "Antigravity (Beta)
harness" for every approved limit.

The eight kinds with a stored credential are **provider licenses** (types: api, business,
enterprise). Their facts — the fields each asks for, the ways its key may be sent, the header the
egress proxy may swap it into, and the hosts of its server — are declared once per kind in
`src/engines/license-state.js`; the store, the admin form, the relay rule and both runners read
them from there.

Admin-added licenses (`src/config/engine-licenses.js`, `src/engines/license-adapters.js`, at most
200) are registered live without a restart and are switched on when added. All of them are opt-in
cold runs with their own session directories: no warm pool and no interrupt/steer on a Claude Code
license. A sign-in license compares the plan its sign-in reports with the declared type, and a
mismatch makes it not ready. A provider license is checked against its server (its model list;
for Vertex, the exchange of the service-account key for a token at Google's fixed token endpoint)
when added, when its credential, server, region or key scheme changes, and on demand, never per
turn. It records a dollar figure only on the vendor's own API (Anthropic's reported cost, the
Codex estimate for `api.openai.com`), declares no `nativeFork`, and its sessions cannot be taken
over in a terminal. An added Codex license does not receive the default Codex login's MCP
configuration.

A provider license's credential never enters a container. The run receives the channel's
placeholder for that license; the egress proxy swaps it for the stored key — or for a Vertex
access token the daemon mints from the stored service-account key (`src/gateway/vertex-token.js`)
— only on that license's hosts and only in the header its kind declares. Outside the egress proxy
(the legacy bridge mode) a provider license refuses to run. A direct-host `/sudo` turn receives the
real value, with a Vertex token that has at least 50 minutes left. Codex is routed with per-run
`-c model_providers.*` overrides and reads the credential from one gateway-owned environment
name; Claude Code gets the route's own switches. On a cloud route, inherited or channel-stored
`AWS_*`, Google/Vertex and (for Claude Code) `ANTHROPIC_*`/Foundry variables are stripped from
that process so they cannot redirect the license.
Bedrock licenses take a Bedrock API key only: SigV4 keys sign the request, and a placeholder
cannot be substituted after signing.

A selection is a license plus an optional pool of more licenses of the same harness: none,
`"any"`, or an ordered list. It is stored as `engine` + `enginePool` in gateway settings, `engine`
+ `licensePool` on a channel or DM, a thread pin with its own pool, and `harness` + `licenses` on
a run API call. The shared picker shape (harness → license → model → effort) is
`src/gateway/license-pool.js`; the license step is omitted when a harness has a single usable
license in the conversation.

Failover order: the selection's other licenses first, in order, automatically — also in ask mode
and for a pinned thread — skipping a license that is switched off, not approved, not available in
the conversation, or unable to serve a picked model. Then the other harness, only under the
gateway failover setting and its ask/auto mode, never for a pinned turn. Only `claude`, `codex`
and admin-added licenses of Claude Code and Codex have a cross-harness edge, and its target is the
other harness's own sign-in; the other built-in licenses have no cross-harness edge in either
direction. Antigravity has none either (an owner-approved exception for a Beta harness): an
Antigravity failure that no other Antigravity license of the selection takes over ends with its own
error and the manual-switch hint, whether a person pinned it or a default chose it.

### A license answering for another

When another license answers a turn (a license of the pool, or the other harness), it runs inside
the same machine boundary with the run's credential facts re-pointed at itself: its own login (the
relay of its own sign-in, or its own provider key) and its own session directory, never the first
license's. It runs cold, on its own session key for the thread. Its prompt is the one chain every
attempt assembles (`src/gateway/run-attempts/`), with one addition: a hand-over note saying whose
conversation it continues and why. A session of one license is never forked or resumed by
another, so a fresh hand-over session leads with the memory catalog like any fresh session, and a
`/compact` turn, which needs the thread's own session, has nobody to move to. A license of the same
harness keeps the model and effort somebody picked; the other harness runs on its own defaults.

**A model a person picked is never substituted.** A model pinned for the thread (`/model`) or
sent with one run (`model` in the run API) holds on every path (`mayRunOnModel` in
`src/gateway/run-attempts/failover.ts`): failover goes only to licenses that serve that model, and
the one retry on the license's gateway default model, which an unpinned turn gets when the harness
rejects its model before executing (with a note naming both), is not made. The turn fails with
the harness's own error instead.

**Capacity after tools ran.** A "selected model is at capacity" refusal after tools already ran
continues in the same session where the license declares `capacityContinuation` (Codex, its
variants and its sign-in licenses; provider licenses turn it off); it never moves a pinned model.

The channel lock **Approved harnesses** (`approvedEngines`, Enterprise) holds license IDs and
`harness:claude` / `harness:codex` entries. A whole-harness entry admits every license of that
harness, including ones added later; a stored plain `claude` or `codex` entry admits only that
default sign-in; a lock that names only a removed license approves nothing. See
[license keys](LICENSE-KEYS.md#enterprise-channel-harness-approvals).

The lock also covers the `claude` every channel container carries for tools and terminals, which
is the gateway's own Claude login (the license `claude`): where the lock leaves it out, that
login is not loaded into the container, the egress proxy refuses its placeholder for that channel,
and `claude` starts signed out and says why. A terminal uses an added Claude license the channel
may use instead, when there is one.

"License" here means an engine license. The ChannelGate product license key is a separate thing,
documented in [LICENSE-KEYS.md](LICENSE-KEYS.md). The administrator guide to engine licenses is
[engine-licenses.md](../documentation/src/content/docs/features/engine-licenses.md).

## Built-in optional licenses

Two opt-in built-in licenses reuse the native runners: **Codex EU** (`codex-eu`) requires a
dedicated ChatGPT login (including Pro Lite; no Enterprise requirement), and **Claude Extra**
(retained engine ID `claude-bedrock`) accepts either its own Claude subscription login or an
isolated terminal setup with a regional Bedrock bearer API key. Both are cold, keep separate
session directories and have no cross-harness failover edges. Container authentication requires proxy egress;
`/sudo` uses the same dedicated host login/provider setup. Subscription authentication never
borrows regular Claude's login or API key. AWS setup, including an incomplete one, selects
Bedrock and never falls back to a subscription. Codex EU retains Codex token accounting;
Bedrock records tokens with unknown AWS cost. Claude Extra container terminal takeover is
unavailable; chat continuation still resumes its own session. See
[terminal setup and limitations](PROVIDER-HARNESSES.md).

## Capability matrix

Slack `/fork` and the thread forks an agent proposes on every chat system require the adapter's
`supports.nativeFork` capability. Claude and Codex declare
it; Claude Extra, Codex EU and Codex channel accounts inherit it with their own session state.
The Qwen licenses, admin-added API key licenses and Antigravity do not declare it. A shortcut to a different engine uses a fresh
child with bounded thread history, even when both engines share the same CLI.

| Capability | Claude | Codex | Qwen licenses (Claude Code CLI) | Antigravity (Beta) |
| --- | --- | --- | --- | --- |
| Filesystem confinement | Per-conversation container mounts by default; Claude permissions control tools. Admin-only Slack `/sudo` threads deliberately run on the host | Same default container boundary; Read-only mode adds a CLI read-only sandbox. `/sudo` deliberately runs on the host | Identical to Claude — same CLI, same lockdown file, same resolved runtime | Channel container only (`supports.hostRuntime: false`); a `/sudo` thread is refused. Work-folder `.agents` hook, MCP and plugin files refuse the turn until an admin approves their exact content |
| Network policy | Off/on enforced by the per-channel egress proxy (`--network none` container; no per-domain filtering when on); advisory under the legacy bridge egress mode or a `rawNetwork` channel; direct daemon-account network in `/sudo` | Same resolved-runtime policy; CLI Read-only mode also restricts its own network access outside bypass | Same as Claude (the configured provider endpoint is reachable with the switch off) | Same egress proxy. With the switch off, its Google endpoints are admitted per channel while an `agy-login` attempt is live there; web search and URL tools are refused by its hook |
| Warm process / steer | yes | no; one-shot resume | no; cold runs only, so a rotated provider key can never be served by a warm process | no; one cold `agy -p` per attempt, prompt on stdin |
| Session identity | gateway-minted UUID | CLI-minted thread ID, persisted after the turn | gateway-minted UUID (same CLI, same transcript layout, so session carry works unchanged) | CLI-minted conversation id, resumed with `--conversation <id>` from any later run home |
| Permission prompts | Interactive tool approval cards in the chat; automatic approval with Auto | Headless deny or eligible automatic review with Auto | Interactive tool approval cards, as Claude | A PreToolUse hook asks the gateway: Claude's posture and cards (once / thread / forever), Auto, the admin bypass as the hook approving; no CLI bypass flag |
| Own file tools (`nativeFileRead`) | yes: Read, Glob, Grep | yes: read-only shell commands, also in Read-only mode | yes, as Claude | yes: its own read, list and search tools |
| MCP transport | Protected per-run configuration; HTTP/stdio servers and the gateway socket bridge | Per-run `-c` definitions; native HTTP with a credential helper for managed remote connections, stdio bridges for gateway/SDK | Identical to Claude, and shares Claude's per-channel selection key | `home-file`: the run's `mcp_config.json` in a private per-run HOME, the capability in a 0600 secret-bridge bundle; stdio and streamable HTTP only |
| Optional MCPs | Explicitly selected server definitions | Selected runtime apps and complete credential-free stdio/HTTP definitions; managed credentialed integrations use separate protected paths | Explicitly selected server definitions (the same selection Claude uses) | Explicitly selected server definitions (Claude's selection key); SSE-only servers listed unavailable |
| Skills | Organization/channel repository skills plus per-author grants | Native organization/channel repository skills plus a per-run personal skill catalog; personal delivery does not register slash commands | Same as Claude (`CLAUDE.md`, `.claude/skills`, plugin dirs) | Shared grants in `.agents/skills`; personal grants in the run home (`~/.gemini/config/skills`); `AGENTS.md` plus an always-on rule file (about 24,000 bytes loaded per file) |
| Usage/cost | provider-reported cost | token usage with configured rate estimate | token usage only — the CLI's Anthropic-priced figure is dropped and no rate is inferred | token usage only, no cost ("cost not reported") |
| Health | adapter-owned `--version` boot probe | adapter-owned `--version` boot probe | adapter-owned `--version` boot probe plus "is a QwenCloud key configured" | the image's pinned version, never a process; per license, signed in or not |
| Memory review | where the conversation approves a Claude sign-in (the gateway's or an added one): a small `claude -p` with every mutating tool denied, on the `memoryReviewModel` setting | otherwise, where it approves a Codex sign-in: a small read-only `codex exec`, on the `memoryReviewCodexModel` setting | none of its own; a provider license never reviews | after those: a read-and-save-only `agy` turn on a sign-in license, on the `memoryReviewAgyModel` setting |
| Container login | a relay of the host's Claude access token in `CLAUDE_CODE_OAUTH_TOKEN` — behind the egress proxy the channel's `sk-ant-oat01-cgph_r…` placeholder, swapped on `api.anthropic.com`; refreshed by a cheap host turn (`src/gateway/claude-token-relay.js`); never a file | behind the egress proxy an ACCESS-ONLY `auth.json` in the channel HOME, written before each run: a JWT-shaped placeholder for a ChatGPT login or an API-key placeholder restricted to `api.openai.com`; no refresh token or real API key in the container. The host login can be gateway-wide or channel-specific. Legacy bridge mode keeps a read-write file mount | the gateway's provider key in `ANTHROPIC_AUTH_TOKEN`, raw (not relayed) | a 0600 copy of the license's own sign-in file in the run home (real, not a placeholder; redacted from replies); a refreshed copy goes back to the license only for the same sign-in with a later expiry |

`nativeFileRead` is a required fact (`src/engines/contract.js`): a harness that declares it false is
offered the gateway's own read-only workspace tools (`src/mcp/tools/workspace-read.js`). Every
shipped harness and license declares it true, so those tools are not offered today.

The Qwen column covers every license generated from the Anthropic-compatible **provider table** in
`src/engines/qwen.js` — today `qwen` (QwenCloud) and `qwen-eu` (Alibaba Cloud Model Studio, EU
region). They share this column because they share the CLI and every guarantee in it; what differs
per entry is the endpoint, the credential, the shipped and discovered model catalog, and the
gateway default model and effort.

Each is **opt-in**: a missing `engineEnabled` entry means OFF, it is terminal in the cross-harness
failover graph in both directions, and its provider credential (its own `…ApiKey` / `…BaseUrl` pair) is gateway
configuration — never a per-channel environment secret, because `ANTHROPIC_*` is reserved there
precisely so a conversation cannot redirect its own provider. Such a spawn removes the whole
Anthropic credential family before applying its own, so the operator's login never leaves with it.
A provider whose endpoint is account-specific ships no default and stays unconfigured — failing
closed with the remedy named — until an operator saves theirs.

## Engine-literal exceptions

Harness names (`claude`, `codex`, `qwen`, `agy`) are compared only inside `src/engines/`, and in
`src/db/migrations.js`, whose append-only migrations rewrite stored engine ids. Everywhere else —
the run orchestrator, the chat systems, the settings layer, the MCP selection, usage accounting
and both dashboards — a difference between harnesses is a fact on the adapter's manifest that the
code reads. `npm run check:static` (`scripts/static-guard-rails.mjs`) refuses a new comparison over
`src/`, `ui/` and the hand-written `public/` files. Engine IDs still appear as data: persisted
configuration, compatibility tests and fixtures, user-facing copy, and the engine-specific protocol
decoders under `src/engines/` (event source names and the Codex rate table).
