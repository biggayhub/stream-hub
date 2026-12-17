#!/bin/sh
# Stream Hub installer. Paste this into a terminal (works from fish, bash or zsh):
#   curl -fsSL https://raw.githubusercontent.com/biggayhub/stream-hub/main/install.sh | sh
# It puts Stream Hub in <Stream>/Tools/StreamHub, adds it to the app menu and opens it.
# Running it again updates Stream Hub and keeps its settings.
set -eu

STREAM="${STREAM_DIR:-$HOME/Desktop/projects/Stream}"
TOOLS="$STREAM/Tools"
DEST="$TOOLS/StreamHub"
DL="$TOOLS/downloads"
URL="https://github.com/biggayhub/stream-hub/releases/latest/download/stream-hub-linux-x64.tar.gz"

echo "Installing Stream Hub into $DEST"
mkdir -p "$DL"
if [ -n "${STREAMHUB_TARBALL:-}" ]; then
  cp "$STREAMHUB_TARBALL" "$DL/stream-hub.tar.gz"
else
  echo "Downloading about 105 MB. If it stops, run the same command again and it carries on where it left off."
  # -C - resumes a part-downloaded file; retries ride out dropped connections.
  curl -fL --progress-bar --retry 5 --retry-delay 3 --retry-all-errors --connect-timeout 20 -C - -o "$DL/stream-hub.tar.gz.part" "$URL"
  mv "$DL/stream-hub.tar.gz.part" "$DL/stream-hub.tar.gz"
fi

NEW="$TOOLS/.StreamHub.new-$$"
rm -rf "$NEW"
mkdir -p "$NEW"
tar -xzf "$DL/stream-hub.tar.gz" -C "$NEW"
# The archive holds one top folder (stream-hub-x.y.z); use what is inside it.
TOP="$(find "$NEW" -mindepth 1 -maxdepth 1)"
if [ "$(printf '%s\n' "$TOP" | wc -l)" -eq 1 ] && [ -d "$TOP" ]; then SRC="$TOP"; else SRC="$NEW"; fi

# Stop a running copy, keep its settings.
pkill -f "$DEST/streamhub-bin" 2>/dev/null || true
if [ -d "$DEST/data" ]; then mv "$DEST/data" "$SRC/data"; fi
if [ -d "$DEST" ]; then rm -rf "$DEST"; fi
mv "$SRC" "$DEST"
rm -rf "$NEW" "$DL/stream-hub.tar.gz"


nohup "$DEST/streamhub" --install >/dev/null 2>&1 &
echo "Done. Stream Hub is opening, and it's in your app menu."
