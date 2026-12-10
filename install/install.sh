#!/bin/sh
# WTFlicks server installer for macOS and Linux.
#
#   curl -fsSL https://github.com/smithtopher/omg_tv/releases/latest/download/install.sh | sh
#
# Installs the server for the current user, makes sure ffmpeg is available, starts it now and at
# every login, then opens the setup page. Re-run to update. Uninstall:
#
#   curl -fsSL https://github.com/smithtopher/omg_tv/releases/latest/download/install.sh | sh -s -- --uninstall
set -eu

REPO="${WTFLICKS_REPO:-smithtopher/omg_tv}"
VERSION="${WTFLICKS_VERSION:-latest}"   # or e.g. v0.8.13
PORT="${PORT:-32500}"

say()  { printf '\033[1;33m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;31m!!\033[0m %s\n' "$*" >&2; }
die()  { warn "$*"; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

OS=$(uname -s); ARCH=$(uname -m)
case "$OS" in
  Darwin) os=macos; BIN_DIR="$HOME/Library/Application Support/WTFlicks/bin"; LOG="$HOME/Library/Logs/WTFlicks.log" ;;
  Linux)  os=linux; BIN_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/wtflicks/bin"; LOG="" ;;
  *) die "Unsupported OS: $OS (use install.ps1 on Windows)" ;;
esac
case "$ARCH" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) die "Unsupported CPU: $ARCH" ;;
esac
BIN="$BIN_DIR/wtflicks"
PLIST="$HOME/Library/LaunchAgents/com.wtflicks.server.plist"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT="$UNIT_DIR/wtflicks.service"

stop_service() {
  if [ "$os" = macos ]; then
    launchctl bootout "gui/$(id -u)/com.wtflicks.server" 2>/dev/null || true
  elif have systemctl; then
    systemctl --user stop wtflicks.service 2>/dev/null || true
  fi
  # Copies started by hand / without a service manager
  have pkill && pkill -u "$(id -u)" -x wtflicks 2>/dev/null || true
  sleep 1
}

if [ "${1:-}" = "--uninstall" ]; then
  say "Removing WTFlicks server"
  stop_service
  if [ "$os" = macos ]; then rm -f "$PLIST"; else
    have systemctl && systemctl --user disable wtflicks.service 2>/dev/null || true
    rm -f "$UNIT"; have systemctl && systemctl --user daemon-reload 2>/dev/null || true
  fi
  rm -f "$BIN"
  say "Done. Your settings were kept; delete this folder to remove them too:"
  if [ "$os" = macos ]; then echo "  $HOME/Library/Application Support/WTFlicks"; else echo "  ${XDG_CONFIG_HOME:-$HOME/.config}/wtflicks"; fi
  exit 0
fi

# ---- download ------------------------------------------------------------------------
ASSET="wtflicks-$os-$arch"
if [ -n "${WTFLICKS_URL:-}" ]; then URL="$WTFLICKS_URL/$ASSET"   # mirror / testing
elif [ "$VERSION" = latest ]; then URL="https://github.com/$REPO/releases/latest/download/$ASSET"
else URL="https://github.com/$REPO/releases/download/$VERSION/$ASSET"; fi

say "Downloading $ASSET ($VERSION)"
mkdir -p "$BIN_DIR"
TMP=$(mktemp "${TMPDIR:-/tmp}/wtflicks.XXXXXX")
trap 'rm -f "$TMP"' EXIT
if have curl; then curl -fL --progress-bar -o "$TMP" "$URL" || die "Download failed: $URL"
elif have wget; then wget -q --show-progress -O "$TMP" "$URL" || die "Download failed: $URL"
else die "Need curl or wget"; fi
chmod +x "$TMP"
"$TMP" --version >/dev/null 2>&1 || die "The downloaded file doesn't run on this machine ($os-$arch)."
stop_service
mv -f "$TMP" "$BIN"
trap - EXIT
[ "$os" = macos ] && xattr -d com.apple.quarantine "$BIN" 2>/dev/null || true
say "Installed $("$BIN" --version) to $BIN"

# ---- ffmpeg ----------------------------------------------------------------------------
find_ffmpeg() {
  have ffmpeg && return 0
  for d in /opt/homebrew/bin /usr/local/bin /usr/bin /snap/bin; do [ -x "$d/ffmpeg" ] && return 0; done
  return 1
}
if find_ffmpeg; then
  say "ffmpeg found"
else
  say "Installing ffmpeg (needed to check and convert videos)"
  if [ "$os" = macos ]; then
    if have brew || [ -x /opt/homebrew/bin/brew ] || [ -x /usr/local/bin/brew ]; then
      BREW=$(command -v brew || echo /opt/homebrew/bin/brew); [ -x "$BREW" ] || BREW=/usr/local/bin/brew
      "$BREW" install ffmpeg || warn "brew install ffmpeg failed"
    else
      warn "Homebrew isn't installed. Install it from https://brew.sh, then run: brew install ffmpeg"
    fi
  else
    SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"
    if have apt-get; then $SUDO apt-get update -qq && $SUDO apt-get install -y ffmpeg
    elif have dnf; then $SUDO dnf install -y ffmpeg || $SUDO dnf install -y ffmpeg-free
    elif have pacman; then $SUDO pacman -S --noconfirm ffmpeg
    elif have zypper; then $SUDO zypper --non-interactive install ffmpeg
    elif have apk; then $SUDO apk add ffmpeg
    else warn "Couldn't install ffmpeg automatically. Install it with your package manager."; fi
  fi
  find_ffmpeg || warn "ffmpeg still not found. Streaming of files the TV can't play directly will fail until it's installed."
fi

# ---- start at login -------------------------------------------------------------------
if [ "$os" = macos ]; then
  mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.wtflicks.server</string>
  <key>ProgramArguments</key><array><string>$BIN</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>PORT</key><string>$PORT</string>
  </dict>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict></plist>
EOF
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  say "Running now and at every login (logs: $LOG)"
elif have systemctl && systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT" <<EOF
[Unit]
Description=WTFlicks server
After=network-online.target

[Service]
ExecStart="$BIN"
Environment=PORT=$PORT
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now wtflicks.service
  # Keep running when you're not logged in (e.g. a headless box).
  loginctl enable-linger "$(id -un)" 2>/dev/null || warn "Couldn't enable start-at-boot without login (try: sudo loginctl enable-linger $(id -un))"
  say "Running now and at boot (logs: journalctl --user -u wtflicks -f)"
else
  warn "No systemd user session; start it yourself with: \"$BIN\" &"
  nohup "$BIN" >/dev/null 2>&1 &
fi

# ---- done -------------------------------------------------------------------------------
sleep 2
IP=""
if [ "$os" = macos ]; then IP=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)
else IP=$(hostname -I 2>/dev/null | awk '{print $1}' || true); fi
SETUP="http://${IP:-localhost}:$PORT"
say "Finish setup in a browser: $SETUP"
if [ "$os" = macos ]; then open "http://localhost:$PORT" 2>/dev/null || true
elif [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && have xdg-open; then xdg-open "http://localhost:$PORT" >/dev/null 2>&1 || true; fi
