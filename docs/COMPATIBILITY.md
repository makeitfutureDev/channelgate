# Compatibility matrix

Next release: **0.7.3**, prepared from `beta`. Stable promotion awaits full testing and
explicit organization-admin approval of the exact candidate.
The component matrix below describes this candidate.

## What the GitHub checks prove

Continuous integration (CI) runs automatically on code changes. GitHub creates a disposable Linux
runner, installs the committed dependencies, checks syntax and sign-offs, scans for credentials
and dependency advisories, and runs automated tests and coverage checks on the supported Node
versions. A failed check includes the failing command and log; a green check applies to that
revision and those fixtures.

The nightly compatibility workflow reads its pinned Claude and Codex targets from
`containers/versions.json`, the same manifest used to build the runtime image. It probes the real
CLI interfaces and runs simulated transport tests without provider credentials. Separate latest
version probes report upstream drift. The Antigravity CLI is not on npm: its nightly job downloads
the pinned release tarball, checks ChannelGate's own recorded sha512, and runs `--version`, the
API-key model list and one turn against a local model stub (`scripts/agy-cli-canary.ts`).

Live acceptance uses a deployed gateway, actual chat interactions, authenticated model turns and
operating-system fixtures. Its test registry records setup, prompts, expected evidence, results
and retests. A green CI run is not a substitute for those live cases; their reproducible public
definitions are in `TEST-PLAN.md` and `docs/RELEASE-ACCEPTANCE.md`.

## Supported versions

| Component | Supported | Release gate |
| --- | --- | --- |
| Operating system | Linux (systemd) with rootless Podman; Ubuntu 24.04 tested | CI on Ubuntu |
| Node.js | 24.22.3 minimum (a High-rated security release; the daemon refuses to start below it and the updater refuses a new version whose floor the host Node does not meet); current Node 24 LTS recommended for host and container. The exact minimum and latest 24.x run in CI. The optional SQLite FTS5 index still degrades to a plain scan if absent | Full matrix CI |
| Claude Code | Pinned nightly target `2.1.337` (official installer), the version the gateway host runs. 2.1.319–2.1.337 removed no flag the gateway passes (`--help` surface diffed against 2.1.318; the hidden `--permission-prompt-tool` still parses). 2.1.332 also accepts an `oat02-` OAuth token prefix; the relay placeholder keeps its `sk-ant-oat01-` wrapper, which 2.1.337 still sends as `Authorization: Bearer` to `api.anthropic.com` | Real CLI surface + stub transport |
| Codex CLI | Pinned nightly target `0.177.4`, the version the gateway host runs. Since 0.176, `codex exec --json` names each agent message's phase (commentary or final answer); the runner keeps commentary out of the reply a person keeps only when the phase is there (0.174 sent none, so a container reply began with the commentary sentence). Since 0.175, `-c` is "deprecated" and accepts only the keys the CLI still knows: any other fails the run with "unknown configuration field … for -c/--config" before it starts. Every override the argv builder emits (each recorded set of `test/fixtures/codex-args-argv.json`, which the nightly canary now hands the pinned CLI) and the three provider-license routes (a custom or Azure server reading its key from an environment variable or an `api-key` header, with an `api-version` query; Bedrock with its region; Vertex with its project, location and token command) are accepted by 0.177.4. On 0.177.4 (2026-12-14): `exec`, `exec resume` and `exec fork` keep every flag the argv builder uses (`-C` is still refused after `resume`; 0.175 adds `--cloud`/`--env` and removes the `apply` and `cloud` commands, none used); four real turns recorded in `test/fixtures/codex-recorded-streams.json` (commentary then a shell command, an MCP call and the answer; its resume; an unknown-model failure; a plain ephemeral answer) replay through the runner; a resumed turn's `turn.completed` usage is still the session's running total and the rollout's token-count events are unchanged; a missing login now fails at once with `Error: Not logged in. Run \`codex login\` or set CODEX_API_KEY.` on stderr and no JSON (0.174 retried the 401), which the live stderr check reads as a credential failure; the app-server `mcpServerStatus/list` and `config/read` answer as before (adds `httpUrl`); `skills/list` loads the same folders; the bundled catalog (`codex debug models`) adds `gpt-6.3-astra` as its first entry with efforts low to `ultra` plus a new `persistent`. The container login relay relies on three behaviors verified on 0.156.1 (2026-09-26 spike, `TEST-PLAN.md` P4): a turn runs on an `auth.json` with an access token and an empty refresh token; a valid access token is not refreshed because of `last_refresh` age; `login status` and a turn accept a JWT whose signature segment is a placeholder. `codex exec` needs a closed stdin. Re-run the spike on a Codex bump. On 0.174.0 (2026-12-06, offline): `login status` accepts such an `auth.json` with a stale `last_refresh`, a turn sends the placeholder JWT as `Authorization: Bearer` to `chatgpt.com` without first refreshing it, `exec`/`exec resume` keep every flag the argv builder uses (0.174 only adds `--remote`), and the bundled model catalog (`codex debug models`) lists the same 14 models with the same reasoning efforts; the authenticated turn stays a live check. Re-run on 0.177.4 (2026-12-14, through a scratch TLS-terminating proxy trusting a scratch CA, with a FAKE JWT-shaped placeholder): `login status` accepts the access-only `auth.json` with a 16-day-old `last_refresh`, and every request goes to `chatgpt.com` with the placeholder as `Authorization: Bearer`; only after the proxy answered 401 did the CLI call `auth.openai.com/oauth/token` (with the empty refresh token), exactly as 0.174.0 did in the same run | Real CLI surface + stub transport + recorded real streams; the relay spike before promotion |
| Antigravity CLI | Pinned nightly target `1.5.25` (Beta harness), a standalone Go binary from Google's release bucket, not npm. The image installs it root-owned at `/opt/channelgate/agy/1.5.25/antigravity`, linked as `/opt/channelgate/bin/agy` (the path every runner execs, since `~/.local/bin` in the channel volume comes first on `PATH`), with its self-updater off (`AGY_CLI_DISABLE_AUTO_UPDATE=true` and a non-writable directory). Needs glibc 2.26 or newer (the image has 2.36). Not installed on the host: `/sudo` host threads cannot run it | Pinned release download + sha512, real CLI surface + stub transport (`scripts/agy-cli-canary.ts`) |
| TypeScript (type check only; Node strips the types at run time) | Held at `5.9.3` for 0.7.3. TypeScript 7 is a major rewrite of the compiler, and `tsconfig.json` relies on `erasableSyntaxOnly`, which keeps every source file runnable by Node's type stripping; revisit after 0.7.3 | `npm run check:types` in CI |
| SQLite | Built-in `node:sqlite` | Migrations + backup/restore quick-check |
| VS Code (editor attach) | Any client. Servers for `1.139.0` and `1.138.0` are shared in the channel image (image spec 1.5.0); another version downloads its own into the channel volume as before | Live image test (`npm run test:live-container`) + a real Remote-SSH / attach connection before promotion |
| Slack | Socket Mode Slack app manifest in repository | Real workspace canary before promotion |

## Channel image toolchain

`containers/versions.json` pins what the channel image installs. Checked for 0.7.3 on 2026-12-06
in a scratch npm prefix and Python virtual environment (never globally): each CLI's version and
help, and, through a local TLS-terminating proxy trusting a scratch CA the way a container trusts
the egress CA, the hosts and `Authorization` header it sends with a placeholder-shaped token.
The live container turns are the `deps-image-pins` cases in `TEST-PLAN.md`.

| Pin | Was → now | Decision and what ChannelGate relies on |
| --- | --- | --- |
| `@anthropic-ai/claude-code` | 2.1.318 → 2.1.337 | Taken: equal to the host, as the manifest's comment requires (see Claude Code above) |
| `@openai/codex` | 0.170.0 → 0.174.0 → 0.177.4 (2026-12-14) | Taken, equal to the host again (see Codex CLI above): the reply-phase fix needs the phases 0.176 added. npm `latest` was 0.177.4 that day; Node engine `>=16`. The host's own Codex is the operator's to upgrade |
| `playwright` | 1.65.0 → 1.65.2 | Taken. Its Chromium moves from revision 1254 (158.0.8127.18) to 1255 (159.0.8154.6); the image build and `npm run test:browser` both resolve the build the installed Playwright names, so nothing is pinned to a revision. agent-browser 0.45.0 opened and read a page with that Chromium through `AGENT_BROWSER_EXECUTABLE_PATH` |
| `agent-browser` | 0.41.2 → 0.45.0 | Taken. `--session`, `--namespace`, `--executable-path` and `AGENT_BROWSER_EXECUTABLE_PATH`/`AGENT_BROWSER_ARGS`/`AGENT_BROWSER_NAMESPACE` are unchanged |
| `perplexity-web-mcp-cli` | 0.16.1 → 0.17.1 | Taken. The modules `cg-perplexity-research` imports (`core`, `http`, `catalog`, `constants`, `config`, `enums`) are byte-identical; `models` only changes its model list, and `Models.BEST`/`Models.DEEP_RESEARCH` are unchanged. Still `Requires-Python <3.14`; the image's Python is 3.11 |
| `vercel` | 65.12.0 → 68.6.0 (majors 66, 67, 68) | Taken. Vercel publishes no notes for 66–68 (its public changelog stops at 65.4.0); checked by behavior. Since 66 the npm package runs only the native binary on Linux (the JavaScript CLI is no longer installed there), and that binary needs glibc 2.28 (the image's Debian bookworm has 2.36). The help of `vercel`, `vercel deploy`, `vercel login`, `vercel whoami`, `vercel link`, `vercel env`, `vercel pull`, `vercel build`, `vercel logout` and `vercel project ls` is unchanged apart from new commands; `--token`, `--scope`, `--prod` and `--yes` remain. The binary still reads `VERCEL_TOKEN`, `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID`, honours `HTTPS_PROXY` and `SSL_CERT_FILE`/`NODE_EXTRA_CA_CERTS`, sends `Authorization: Bearer <token>` to `api.vercel.com`, and keeps its login under `~/.local/share/com.vercel.cli` (in `cli-catalog.js` `credentialHomePaths`). `vercel login` stays interactive (a device link), as before; a channel normally uses `VERCEL_TOKEN`. Node engine `>= 20` |
| `supabase` | 2.122.1 → 3.5.0 (major 3) | Taken. Install is unchanged (the npm package's platform binary, no install script). The access-token check is still `^sbp_(oauth_\|v0_)?[a-f0-9]{40}$`, so the `sbp_` hex placeholder passes; `SUPABASE_ACCESS_TOKEN` and `SUPABASE_DB_PASSWORD` keep their names; the CLI honours the proxy and CA variables and sends `Authorization: Bearer <token>` only to `api.supabase.com`; `supabase login --token` still writes `~/.supabase/access-token`. `functions deploy` without Docker still warns and bundles through the API (`--use-api` remains). What changed for people and agents (v3 notes): commands that can run locally (`db push`, `db pull`, `db dump`, `migration list`, `gen types`, …) target the LOCAL stack unless `--remote` is given; `--linked`/`--project-ref`/`--db-url` still work with a warning until v4; every change to a hosted project (`db push --remote`, `functions deploy`, `secrets set`, …) fails unattended or in an agent with `HostedMutationConsentRequiredError` unless `--yes` is passed; `link --password` is ignored; a `supabase/config.toml` with an `[inbucket]` section must rename it to `[local_smtp]` |
| `opencv-python-headless` | 4.13.0.92 → 5.1.0.95 (majors 5.0, 5.1) | Taken. Every call `analyze_video.py` makes (`VideoCapture`, `CAP_PROP_POS_MSEC`/`FPS`/`FRAME_COUNT`/`FRAME_WIDTH`/`FRAME_HEIGHT`, `cvtColor`/`COLOR_BGR2GRAY`, `resize`, `absdiff`, `imwrite`/`IMWRITE_JPEG_QUALITY`, `hconcat`/`vconcat`) exists unchanged in 5.1, and `test/analyze-video-smoke.test.ts` passes on 5.1.0 and 4.13.0. OpenCV 5 changes nearest-neighbour `resize` rounding (the analyzer uses the default bilinear) and makes `VideoCapture.get()` return `-1`, not `0`, for a property the backend does not support; for a file the backend reads, FPS, frame count and size are supported (checked on MP4 and a streamed WebM). Wheels are `cp37-abi3` for manylinux 2.28 (glibc 2.28) x86_64 and aarch64, needing numpy ≥ 2; `pip download --only-binary=:all: --python-version 3.11` resolves `opencv-python-headless==5.1.0.95` with `faster-whisper==1.2.1` (and with `perplexity-web-mcp-cli==0.17.1`) on both architectures |
| `binaries.agy` (Antigravity CLI) | new → 1.5.25 (image spec 1.6.4 → 1.7.0) | Taken. Release tarballs for `linux-x64` and `linux-arm` from `storage.googleapis.com/antigravity-public/antigravity-cli/<version>-<execution_id>/`; the build verifies ChannelGate's OWN sha512 of each (recorded at pin time: Google's manifest only gives the hash of the latest release) and fails on a mismatch. The official `install.sh` is not used: it writes `~/.local/bin`, inside the per-channel HOME volume. Adds about 109 MB to download and 320 MB to every image. `--version` prints the bare version, which the updater's image smoke compares with the pin |

**Moving the Antigravity pin.** Run `node scripts/agy-cli-canary.ts --target latest` (it reads
`GET https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/releases` and the
manifest, verifies the download against the manifest's sha512, and probes the CLI offline). If it
passes, take the new version's execution id from `/releases`, download both architectures'
tarballs, compute `sha512sum` of each yourself, and record version, `executionId`, URLs and
hashes under `binaries.agy` in `containers/versions.json`. Once the Antigravity runner's model
catalog and tool policy exist, the canary also diffs `agy models` and the turn's `init.tools`
against them: update both (a new tool name stays denied until the policy learns it). Then run
`npm run build:image` and check `podman run --rm --network none <image> /opt/channelgate/bin/agy --version`.

Compatibility is versioned with each Git tag. A CLI version outside the tested target is
best-effort until the nightly canary and full release checklist pass.
