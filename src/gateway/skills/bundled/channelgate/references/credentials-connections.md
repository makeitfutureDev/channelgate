# Credentials and CLI connections

## Keep the three credential classes separate

1. **Environment secrets** are provider tokens injected on every spawn.
2. **Saved CLI sessions** live in the conversation's durable `/home/agent` volume.
3. **Engine credentials** (engine licenses) let the gateway start Claude or Codex and follow
   engine-specific rules.

Do not copy credentials between these classes or silently fall back to an unrelated account.

## Environment secrets (`/secrets`)

A conversation can own credentials such as `VERCEL_TOKEN`, `SUPABASE_ACCESS_TOKEN`,
`SUPABASE_DB_PASSWORD`, or `MAKE_API_TOKEN`. Secrets have three scopes, the most specific winning:
the organization's, a person's own, and the conversation's. A permitted human adds/replaces/removes
a conversation's secrets with `/secrets` (on every chat system), the Settings Secrets page, the
reply's key control, or the Admin UI; the agent has no setter for them by design. The agent's
`add_credential` / `remove_credential` with type `secret` write only the requester's personal scope
or, for an admin, the organization's; `list_credentials` lists the names of all three.

Every listing returns only name, provider, last four characters, and audit metadata. Values have no
reveal route, even for admins. They are filtered against dangerous/reserved environment names both
when stored and immediately before engine spawn, applied with reviewed precedence, and redacted
from streamed/final replies and background output. Ask the human to enter a named variable through
`/secrets`; never ask them to paste its value into chat or a repository file.

Behind the egress proxy a secret with a known or declared destination is only a placeholder in the
container, swapped for the live value on its declared hosts; a web-API-looking secret without one
is hidden too and sent only to servers an admin approved for it (its first request to another
server is refused while an admin approval card is posted). A password, connection string, signing
key or configuration value stays readable (raw). `change_credential` (type `secret`) asks to make a
secret hidden or readable (`mode`) or to approve one server for it (`allow_host`). A rotated raw
value retires the affected warm engine process; a placeholder needs nothing, because the proxy
swaps in the current value. Neither recreates the container.

Write-only is the listing/reveal contract, not a claim that a spawned process cannot read its
environment. When injected, these credentials are usable by the channel's process and CLI;
verify availability with non-secret status checks and never print values.

## Saved CLI sessions and device login

The image ships the supported toolchain, while installs under `~/.npm-global`, `~/.local`, pipx,
uv, cargo, bun, deno, and Go persist in the channel HOME. A login performed there belongs only to
that conversation and survives idle stop, image recreation, daemon restart, and rollback.

When a CLI reports that it is not authenticated:

1. Prefer its documented headless/device authorization mode when available. Inspect credential
   source precedence without displaying values: an injected provider token can override a saved
   CLI login. For a fresh device login, omit only conflicting provider-token variables from the
   login and verification subprocesses; do not unset them globally or delete unrelated secrets.
2. Start the command in a real TTY/session and advance any “open browser” prompt until the CLI is
   actually waiting. Relay the exact HTTPS verification link and one-time code as an interim
   commentary update, never as the final response. Browser-open failure inside a headless container
   is expected. Never claim that ChannelGate opened the browser for the requester.
3. Keep the SAME assistant turn and CLI session alive, polling at intervals no longer than 60
   seconds. A final response ends the turn and may discard the waiting process. Treat “done” as an
   update to the active wait, and finish only after the CLI itself confirms authentication.
4. If the process/session vanished or the code expired before CLI confirmation, start a fresh flow
   and send its NEW code. Never reuse the old code or infer success from the browser page alone.
5. Verify with the CLI's non-secret identity/status command under the same environment precedence;
   if a target account/repository matters, verify that access too without printing credentials.
6. If the CLI requires a real interactive terminal or loopback browser callback, direct an
   operator to `npm run vscode -- <channel id|slug|name>` and authenticate in the attached live
   container, or use the provider's supported environment token through `/secrets`.

Do not move an interactive device-code wait to a daemon background job: the requester needs its
short-lived code in this conversation and the foreground turn must retain the session.

Do not tell the host operator to log in globally for an ordinary provider CLI: that would create
the wrong identity and the container cannot see the host login anyway.

## Claude, Codex and Antigravity authentication

Every engine id is a license of one harness, managed in Settings → Engine licenses: sign-in
licenses (`claude-lic-…`, `codex-lic-…`) and provider licenses (API key or custom server, Amazon
Bedrock, Google Vertex AI, Microsoft Azure). A license can be limited to one conversation; a
conversation's default is a license plus an optional pool of more licenses of the same harness.

The gateway's own Claude login is decided only by `src/gateway/claude-login.js`, first usable
wins: a `claude setup-token` an admin saved, the operator's own `$CLAUDE_CONFIG_DIR`/`~/.claude`
login, a login made in the gateway's engine home, then the daemon's `ANTHROPIC_API_KEY` /
`ANTHROPIC_AUTH_TOKEN`. The login file is never copied, linked or mounted: a run receives a relay
of its current ACCESS token, and a proxy-mode container only the channel's relay placeholder,
which the egress proxy swaps for the live token on the provider's hosts. The daemon refreshes the
login with a cheap turn in that login's own config directory. When nothing usable resolves, a
Claude turn fails closed and names the remedy; never copy host credentials or create a second
refresh chain.

The gateway's own Codex sign-in sits on the shipped Codex license's row (ChatGPT device sign-in or
an OpenAI API key; the operator can also run `codex login --device-auth` or
`codex login --with-api-key` under the displayed home directory). A conversation's own Codex
account is a license limited to that conversation; the former per-channel Runtime → Codex
authentication sign-in was retired and migrated to such licenses at boot. Behind the egress proxy
the runner writes an access-only `auth.json` into the channel's HOME volume: a JWT-shaped
placeholder with an empty refresh token for ChatGPT, or a separate API-key placeholder accepted
only on `api.openai.com`. The daemon refreshes a ChatGPT login in its own host-side `CODEX_HOME`;
neither real credential is mounted in proxy mode. Only the legacy bridge mode mounts the selected
host file. Never ask for a credential in chat or copy it into a channel folder. A license reads
only its own sign-in and never falls back to the gateway's.

Antigravity (Beta) has no gateway-wide sign-in. Its one license kind in this release is a personal
Google sign-in (`agy-lic-…`): an admin adds it on the Licenses page (Google's terms for individual
accounts are shown there) and signs it in on the gateway host, as the gateway's service user with
the gateway's runtime root, with `npm run agy-login -- <license id>` (`--status`, `--logout`).
Nothing is installed on the host: the CLI ships in the channel image. Every conversation that
selects the license uses that one sign-in. Each attempt gets a private copy of the sign-in file in
its run home inside the container — no relay and no placeholder, an accepted trade-off — so never
print, read out, copy or upload it; its values are redacted from replies. A turn on a license that
is not signed in is refused before it starts, naming that command. With the network off, its
Google endpoints are admitted for the channel only while an Antigravity attempt is live there.
API-key and Google Cloud Antigravity licenses come in a later release.

VS Code (`npm run vscode -- <channel>`) attaches to the existing channel container/workdir and
holds an editor lease in daemon metadata. It sees that channel's existing native CLI sessions; its
`claude` gets the same access-token relay a chat turn would (nothing when the channel has no usable
Claude license), behind a channel-local wrapper whose token is removed when the window closes, and no channel secret environment is exported into the editor. The editor attach gets no `agy` session.
A developer with an SSH grant for the channel (`channel_ssh`, the checkout's `docs/SSH-ACCESS.md`)
gets a session prepared like one of that channel's turns. Authenticate other CLIs natively in the
attached terminal.
