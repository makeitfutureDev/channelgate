#!/usr/bin/env bash
# One-command setup for ChannelGate on a fresh Linux machine.
# Usage: bash scripts/install.sh [--no-service] [--with-whisper|--without-whisper] [--skip-image]
#   --no-service   Don't print the systemd service step at the end (you will run the daemon yourself).
#   --with-whisper / --without-whisper   Skip the interactive voice-transcription question.
#   --skip-image   Don't build the channel container image now (CG_BUILD_IMAGE=no is the same);
#                  run `npm run build:image` before the first message instead.
#
# ChannelGate runs on Linux only: the daemon is a systemd unit and every channel runs inside a
# rootless Podman container. Anything else stops here.
set -euo pipefail

# 0. Linux only: checked before anything is printed, so another host gets exactly one plain line
# (the same sentence `npm start` gives, src/platform-gate.js).
if [ "$(uname -s)" != "Linux" ]; then
  echo "ChannelGate runs on Linux only (systemd + rootless Podman); this host is $(uname -s)." >&2
  exit 2
fi

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_DIR"
NO_SERVICE=0
BUILD_IMAGE=1
case "${CG_BUILD_IMAGE:-}" in
  0|n|N|no|NO|false|FALSE|off|OFF) BUILD_IMAGE=0 ;;
esac
WHISPER_ARGS=()
for arg in "$@"; do
  case "$arg" in
    --no-service) NO_SERVICE=1 ;;
    --skip-image) BUILD_IMAGE=0 ;;
    --with-whisper|--without-whisper) WHISPER_ARGS+=("$arg") ;;
    *) echo "Unknown install option: $arg"; exit 2 ;;
  esac
done

say() { printf '\n\033[1m%s\033[0m\n' "$1"; }

say "ChannelGate — install"
echo "repo: $APP_DIR"

# 1. Node.js >= 24.22.3 (a full version: 24.22.3 is a High-rated security release) ---------
if ! command -v node >/dev/null 2>&1; then
  echo "❌ Node.js >= 24.22.3 is required. Install it (https://nodejs.org or your distribution's packages) and re-run."
  exit 1
fi
if ! node -e 'const floor = "24.22.3".split(".").map(Number); const found = /^(\d+)\.(\d+)\.(\d+)/.exec(process.versions.node); if (!found) process.exit(1); for (let i = 0; i < 3; i += 1) { const part = Number(found[i + 1]); if (part !== floor[i]) process.exit(part > floor[i] ? 0 : 1); } process.exit(0)'; then
  echo "❌ Node.js >= 24.22.3 required (found $(node -v)) — install Node.js 24.22.3 or newer (the current Node 24 LTS release) before continuing."
  exit 1
fi
echo "✅ node $(node -v)"

# 2–3. engine CLIs ----------------------------------------------------------------
# Both CLIs ship in the channel image. Host CLI logins are not service credentials.
echo "Claude and Codex are installed in the runtime image."
echo "Configure ANTHROPIC_API_KEY and OPENAI_API_KEY in the daemon environment."

# 4. rootless Podman (the channel runtime) -----------------------------------------
HAVE_PODMAN=0
if command -v podman >/dev/null 2>&1; then
  echo "✅ podman $(podman --version 2>/dev/null | head -1)"
  HAVE_PODMAN=1
else
  echo "⚠️  'podman' not found — every channel runs inside a rootless Podman container:"
  echo "     sudo apt install podman uidmap   (then: npm run build:image)"
fi

# 5. dependencies -----------------------------------------------------------------
say "Installing dependencies…"
if [ -f package-lock.json ]; then npm ci || npm install; else npm install; fi

# 6. local Whisper -----------------------------------------------------------------
say "Voice transcription"
if [ "$NO_SERVICE" -eq 0 ]; then
  # The daemon will run as the service account with its own runtime root: record the choice here
  # and let scripts/install-systemd.sh provision Whisper (and ffmpeg) where the daemon reads it.
  node scripts/configure-whisper.mjs "${WHISPER_ARGS[@]}" --record-only
else
  node scripts/configure-whisper.mjs "${WHISPER_ARGS[@]}"
fi

# 7. host-side Google Drive sync -----------------------------------------------------
say "Google Drive sync"
if [ "$NO_SERVICE" -eq 1 ]; then
  if ! bash scripts/install-rclone.sh; then
    echo "⚠️  rclone setup failed. The gateway still works, but Google Drive sync stays dormant."
    echo "     Install it manually: https://rclone.org/install/"
  fi
else
  echo "The system service installer provisions rclone for the host daemon."
fi

# 8. channel container image ---------------------------------------------------------
# Every conversation runs inside this image, and the daemon fails a run closed without it. The
# image is where the shared toolchain lives (engine CLIs, ffmpeg/ffprobe, OpenCV, faster-whisper and
# its pre-cached speech model) — so building it IS part of the install, not a step to remember later.
say "Channel container image"
IMAGE_BUILT=0
if [ "$NO_SERVICE" -eq 0 ]; then
  echo "The service installer builds the image as the final service account."
  echo "Run: sudo bash scripts/install-systemd.sh"
elif [ "$BUILD_IMAGE" -eq 0 ]; then
  echo "ℹ️  Skipped the channel image build (--skip-image / CG_BUILD_IMAGE=no). Before the first message run:"
  echo "     npm run build:image"
elif [ "$HAVE_PODMAN" -eq 0 ]; then
  echo "⚠️  No container CLI — install rootless Podman first, then build the channel image:"
  echo "     sudo apt install podman uidmap   &&   npm run build:image"
else
  echo "Building the channel image (a Debian toolchain, the pinned engine CLIs, ffmpeg, OpenCV,"
  echo "faster-whisper and its speech model — several minutes on a cold cache)…"
  if node scripts/build-image.mjs; then
    IMAGE_BUILT=1
  else
    echo "⚠️  The channel image build failed. Fix the cause and re-run it before the first message:"
    echo "     npm run build:image"
  fi
fi

# 9. .env scaffold ----------------------------------------------------------------
if [ ! -f .env ]; then
  cp .env.example .env
  echo "✅ created .env (tokens are optional here — you can set them in the admin UI)"
else
  echo "✅ .env already present"
fi

# 10. systemd service (needs root, so it is a separate step) ---------------------------
if [ "$NO_SERVICE" -eq 0 ]; then
  echo "ℹ️  Install the systemd service (starts at boot, restarts on failure):"
  echo "     sudo bash scripts/install-systemd.sh"
else
  echo "ℹ️  Skipped the service step (--no-service). Run 'npm start' to launch manually."
fi

PORT_SHOW="${PORT:-4747}"
if [ "$IMAGE_BUILT" -eq 1 ]; then
  say "✅ Done. Next steps:"
else
  say "✅ Dependencies ready. Build the runtime image as the account that will run the daemon before the first message. Next steps:"
fi
cat <<EOT
  1) Create the Slack app from slack-app-manifest.json
       api.slack.com/apps → Create New App → From a manifest → paste the file → Create → Install.
       Socket Mode: command URLs are placeholders; no command webhook is required.
       Status uses /status-cg; choose engine/model/effort with /model.
       Generate a separate app-level token with connections:write.
  2) Open the admin UI:  http://localhost:${PORT_SHOW}
       → Settings tab → paste the Slack Bot / App-Level / Signing tokens → Save & connect.
  3) Invite the bot to a channel (/invite) or DM it.
  See INSTALL.md for the full walkthrough.
EOT
