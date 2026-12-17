#!/bin/sh
# Stream Hub installer, run by double-clicking "Install Stream Hub.desktop" (no terminal needed).
# 1. Finds stream-hub-linux-x64.tar.gz in Stream/Tools/downloads (or Downloads, or ~/Downloads)
# 2. Unpacks it into Stream/Tools/StreamHub, keeping Stream Hub's settings if it was installed before
# 3. If a newer Stream Hub has come out since that file was downloaded, fetches just the small
#    update (a few hundred KB) instead of the whole 100 MB again
# 4. Adds Stream Hub to the app menu and opens it
STREAM="${STREAM_DIR:-$HOME/Desktop/projects/Stream}"
TOOLS="$STREAM/Tools"
DEST="$TOOLS/StreamHub"
REL="${STREAMHUB_RELEASE_URL:-https://github.com/biggayhub/stream-hub/releases/latest/download}"

say() {
  if command -v kdialog >/dev/null 2>&1; then kdialog --title "Stream Hub" --msgbox "$1"
  elif command -v notify-send >/dev/null 2>&1; then notify-send "Stream Hub" "$1"
  else printf '%s\n' "$1"; fi
}
fail() {
  if command -v kdialog >/dev/null 2>&1; then kdialog --title "Stream Hub" --error "$1"
  elif command -v notify-send >/dev/null 2>&1; then notify-send -u critical "Stream Hub" "$1"
  else printf '%s\n' "$1" >&2; fi
  exit 1
}
popup() { command -v kdialog >/dev/null 2>&1 && kdialog --title "Stream Hub" --passivepopup "$1" 4 >/dev/null 2>&1 & }

ARCHIVE=""
for f in "$TOOLS/downloads/stream-hub-linux-x64.tar.gz" "$TOOLS/Downloads/stream-hub-linux-x64.tar.gz" \
         "$HOME/Downloads/stream-hub-linux-x64.tar.gz" "$(dirname "$(readlink -f "$0" 2>/dev/null || echo .)")/stream-hub-linux-x64.tar.gz"; do
  if [ -f "$f" ]; then ARCHIVE="$f"; break; fi
done
if [ -z "$ARCHIVE" ]; then
  xdg-open "$REL/stream-hub-linux-x64.tar.gz" >/dev/null 2>&1 &
  fail "I couldn't find stream-hub-linux-x64.tar.gz.

Your browser is downloading it now. Save it in your Downloads folder (or Stream/Tools/downloads), then double-click this installer again."
fi

popup "Installing Stream Hub…"
mkdir -p "$TOOLS" || fail "Couldn't create $TOOLS"
NEW="$TOOLS/.StreamHub.new-$$"
rm -rf "$NEW"; mkdir -p "$NEW"
tar -xzf "$ARCHIVE" -C "$NEW" 2>/dev/null || { rm -rf "$NEW"; fail "The file $ARCHIVE looks damaged or incomplete. Delete it and download it again."; }
TOP="$(find "$NEW" -mindepth 1 -maxdepth 1)"
if [ "$(printf '%s\n' "$TOP" | wc -l)" -eq 1 ] && [ -d "$TOP" ]; then SRC="$TOP"; else SRC="$NEW"; fi
[ -x "$SRC/streamhub" ] || { rm -rf "$NEW"; fail "That file isn't a Stream Hub download."; }

# Small update to the newest version, if the runtime matches (same check as Stream Hub's own updater).
RT="resources.pak:$(stat -c%s "$SRC/resources.pak") icudtl.dat:$(stat -c%s "$SRC/icudtl.dat") v8_context_snapshot.bin:$(stat -c%s "$SRC/v8_context_snapshot.bin") libffmpeg.so:$(stat -c%s "$SRC/libffmpeg.so")"
PATCH="$(curl -fsSL --connect-timeout 15 "$REL/app-patch.json" 2>/dev/null || true)"
if [ -n "$PATCH" ] && printf '%s' "$PATCH" | grep -qF "\"runtime\": \"$RT\""; then
  if curl -fsSL --retry 3 --connect-timeout 15 -o "$SRC/resources/app.asar.new" "$REL/app.asar"; then
    mv "$SRC/resources/app.asar.new" "$SRC/resources/app.asar"
  else
    rm -f "$SRC/resources/app.asar.new"
  fi
fi

# Stop a running copy, keep its settings, swap in the new files.
pkill -f "$DEST/streamhub-bin" 2>/dev/null || true
sleep 1
if [ -d "$DEST/data" ]; then mv "$DEST/data" "$SRC/data"; fi
rm -rf "$DEST"
mv "$SRC" "$DEST" || fail "Couldn't move Stream Hub into $DEST"
rm -rf "$NEW"

nohup "$DEST/streamhub" --install >/dev/null 2>&1 &
say "Stream Hub is installed in Stream/Tools/StreamHub and is opening now.

It's also in your app menu, and starts by itself when you log in. You can delete the downloaded .tar.gz file."
