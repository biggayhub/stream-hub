// After packaging for Linux, put a small launcher script in front of the real binary.
// The script adds --ozone-platform=x11, which Electron only honours when it is passed at start-up.
const fs = require('fs');
const path = require('path');

const LAUNCHER = `#!/bin/sh
# Stream Hub launcher: runs through XWayland, which works on every KDE setup.
# Set STREAMHUB_WAYLAND=1 to run as a native Wayland app instead.
HERE="$(dirname "$(readlink -f "$0")")"
if [ -z "$STREAMHUB_WAYLAND" ]; then
  set -- --ozone-platform=x11 "$@"
fi
exec "$HERE/streamhub-bin" "$@"
`;

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'linux') return;
  const dir = context.appOutDir;
  const bin = path.join(dir, 'streamhub');
  const real = path.join(dir, 'streamhub-bin');
  if (!fs.existsSync(bin)) throw new Error(`afterPack: ${bin} not found`);
  fs.renameSync(bin, real);
  fs.writeFileSync(bin, LAUNCHER, { mode: 0o755 });
};
